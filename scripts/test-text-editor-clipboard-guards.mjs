/**
 * Deterministic regression tests for TextEditor async clipboard identity & mount guards:
 * 1. Same-tab happy path: copySelection, cutSelection, and paste work normally
 *    (content, selection, dirty state, undo stack).
 * 2. Tab switch while cutSelection is pending (shell-managed showTabBar={false}):
 *    switching A -> B discards stale cut resumption; Tab B text, selection, dirty
 *    state, and undo stack remain completely untouched.
 * 3. Tab switch while paste is pending (shell-managed showTabBar={false}):
 *    switching A -> B discards stale paste resumption; Tab B text, dirty state,
 *    and undo stack remain untouched.
 * 4. Clipboard rejection settling after tab switch (copySelection / cutSelection / paste):
 *    Tab B does NOT display the stale clipboardIssue error banner.
 * 5. Same-path close-and-reopen in showTabBar={false} (a.md -> b.md -> a.md):
 *    stale clipboard resolution from the first open cycle of a.md is discarded even
 *    though currentPathRef matches a.md (activeTabId & generation changed).
 * 6. Internal multi-tab switch in showTabBar={true}:
 *    pending cut/paste on Tab A is discarded after switching to Tab B.
 * 7. Markdown view mode switch (syntax <-> formatted) while cutSelection / paste is pending:
 *    stale resumption is discarded and does not mutate the current view.
 * 8. Unmount while clipboard promise is pending:
 *    resolving or rejecting after unmount safely no-ops without throwing.
 */
import assert from 'node:assert/strict'
import { JSDOM } from 'jsdom'
import { configureTauriBindings, desktopApi } from '../src/platform/index.ts'

function createDeferred() {
  let resolve
  let reject
  const promise = new Promise((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

async function flushMicrotasks(turns = 6) {
  for (let i = 0; i < turns; i += 1) {
    await Promise.resolve()
  }
}

async function run() {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
    url: 'http://localhost/',
    pretendToBeVisual: true,
  })

  class ResizeObserverStub {
    observe() {}
    unobserve() {}
    disconnect() {}
  }
  if (!dom.window.PointerEvent) {
    class PointerEventPolyfill extends dom.window.MouseEvent {
      constructor(type, params = {}) {
        super(type, params)
        this.pointerId = params.pointerId ?? 1
        this.pointerType = params.pointerType ?? 'mouse'
      }
    }
    Object.defineProperty(dom.window, 'PointerEvent', {
      value: PointerEventPolyfill,
      configurable: true,
    })
  }
  dom.window.HTMLElement.prototype.scrollIntoView = () => {}
  dom.window.HTMLElement.prototype.hasPointerCapture = () => false
  dom.window.HTMLElement.prototype.setPointerCapture = () => {}
  dom.window.HTMLElement.prototype.releasePointerCapture = () => {}
  Object.defineProperty(dom.window, 'matchMedia', {
    configurable: true,
    value: () => ({
      matches: false,
      media: '',
      onchange: null,
      addListener() {},
      removeListener() {},
      addEventListener() {},
      removeEventListener() {},
      dispatchEvent() { return false },
    }),
  })
  Object.defineProperty(dom.window, 'ResizeObserver', {
    configurable: true,
    value: ResizeObserverStub,
  })

  const clipboardMock = {
    writeText: async () => {},
    readText: async () => '',
  }
  Object.defineProperty(dom.window.navigator, 'clipboard', {
    configurable: true,
    writable: true,
    value: clipboardMock,
  })

  const globalMap = {
    window: dom.window,
    document: dom.window.document,
    navigator: dom.window.navigator,
    HTMLElement: dom.window.HTMLElement,
    HTMLTextAreaElement: dom.window.HTMLTextAreaElement,
    HTMLInputElement: dom.window.HTMLInputElement,
    HTMLSelectElement: dom.window.HTMLSelectElement,
    HTMLButtonElement: dom.window.HTMLButtonElement,
    Element: dom.window.Element,
    Node: dom.window.Node,
    Range: dom.window.Range,
    Event: dom.window.Event,
    InputEvent: dom.window.InputEvent,
    FocusEvent: dom.window.FocusEvent,
    MouseEvent: dom.window.MouseEvent,
    PointerEvent: dom.window.PointerEvent,
    KeyboardEvent: dom.window.KeyboardEvent,
    CustomEvent: dom.window.CustomEvent,
    DOMRect: dom.window.DOMRect,
    ResizeObserver: ResizeObserverStub,
    localStorage: dom.window.localStorage,
    getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
    requestAnimationFrame: (cb) => dom.window.setTimeout(() => cb(Date.now()), 0),
    cancelAnimationFrame: (id) => dom.window.clearTimeout(id),
    IS_REACT_ACT_ENVIRONMENT: true,
  }

  const savedGlobals = new Map()
  for (const [key, value] of Object.entries(globalMap)) {
    savedGlobals.set(key, Object.getOwnPropertyDescriptor(globalThis, key))
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value })
  }

  const fileA = '/tmp/synthetic-text-clipboard/a.md'
  const fileB = '/tmp/synthetic-text-clipboard/b.md'
  const syntheticContents = new Map([
    [fileA, 'Alpha secret content'],
    [fileB, 'Beta untouched document'],
  ])

  configureTauriBindings({
    invoke: async (command, args) => {
      if (command === 'documents_read_file') {
        const path = String(args?.path ?? '')
        return new TextEncoder().encode(syntheticContents.get(path) ?? '')
      }
      if (command === 'files_stat') {
        const path = String(args?.path ?? '')
        const text = syntheticContents.get(path)
        if (text === undefined) return { exists: false, isDirectory: false, size: 0, modifiedAt: 0 }
        return { exists: true, isDirectory: false, size: text.length, modifiedAt: 1_788_825_600_000 }
      }
      if (command === 'files_get_recent' || command === 'documents_list_fonts') return []
      return null
    },
  })
  desktopApi.files.registerGrant({ path: fileA, grantId: 'clip-a-grant' }, 'document')
  desktopApi.files.registerGrant({ path: fileB, grantId: 'clip-b-grant' }, 'document')

  const { act, createElement } = await import('react')
  const { createRoot } = await import('react-dom/client')
  const { TextEditor } = await import('../src/lightweight-office/editors/TextEditor.tsx')
  const { invokeOfficeAction } = await import('../src/lib/office-shortcuts/index.ts')

  const host = dom.window.document.getElementById('root')
  let root = null

  const waitForTextareaText = async (expected) => {
    for (let i = 0; i < 40; i += 1) {
      const textarea = host.querySelector('textarea')
      if (textarea && textarea.value === expected) return textarea
      await act(async () => {
        await new Promise((r) => dom.window.setTimeout(r, 5))
      })
    }
    const textarea = host.querySelector('textarea')
    assert.equal(textarea?.value, expected, `expected textarea value "${expected}"`)
    return textarea
  }

  const selectRange = async (textarea, start, end) => {
    await act(async () => {
      textarea.focus()
      textarea.setSelectionRange(start, end)
      textarea.dispatchEvent(new dom.window.Event('select', { bubbles: true }))
    })
  }

  try {
    // -------------------------------------------------------------------------
    // Case 1: Same-tab happy path (copy, cut, paste, undo)
    // -------------------------------------------------------------------------
    {
      let dirtyState = false
      let writtenText = null
      clipboardMock.writeText = async (text) => { writtenText = text }
      clipboardMock.readText = async () => 'PASTED'

      root = createRoot(host)
      await act(async () => {
        root.render(createElement(TextEditor, {
          filePath: fileA,
          showTabBar: false,
          onReady: () => {},
          onDirty: () => { dirtyState = true },
          onDirtyChange: (d) => { dirtyState = d },
          onSaveSuccess: () => {},
          onRegisterSave: () => {},
        }))
      })

      const textarea = await waitForTextareaText('Alpha secret content')
      await selectRange(textarea, 0, 5) // "Alpha"

      await act(async () => {
        invokeOfficeAction('copy', { source: 'menu' })
        await flushMicrotasks()
      })
      assert.equal(writtenText, 'Alpha', 'same-tab copy writes selected text')
      assert.equal(textarea.value, 'Alpha secret content', 'copy does not alter text')
      assert.equal(dirtyState, false, 'copy does not mark dirty')

      await selectRange(textarea, 0, 6) // "Alpha "
      await act(async () => {
        invokeOfficeAction('cut', { source: 'menu' })
        await flushMicrotasks()
      })
      assert.equal(writtenText, 'Alpha ', 'same-tab cut writes selected text')
      assert.equal(textarea.value, 'secret content', 'same-tab cut deletes selection')
      assert.equal(dirtyState, true, 'same-tab cut marks document dirty')

      await act(async () => {
        invokeOfficeAction('undo')
        await flushMicrotasks()
      })
      assert.equal(textarea.value, 'Alpha secret content', 'undo reverts same-tab cut')

      await selectRange(textarea, 0, 0)
      await act(async () => {
        invokeOfficeAction('paste', { source: 'menu' })
        await flushMicrotasks()
      })
      assert.equal(textarea.value, 'PASTEDAlpha secret content', 'same-tab paste inserts clipboard text')
      assert.equal(host.querySelector('[data-testid="text-clipboard-error"]'), null, 'no error banner on success')

      await act(async () => {
        invokeOfficeAction('undo')
        await flushMicrotasks()
      })
      assert.equal(textarea.value, 'Alpha secret content', 'undo reverts same-tab paste')

      await act(async () => { root.unmount() })
      root = null
    }

    // -------------------------------------------------------------------------
    // Case 2: Pending cutSelection on Tab A -> switch to Tab B (showTabBar={false})
    // -------------------------------------------------------------------------
    {
      const dirtyEvents = []
      const deferredCut = createDeferred()
      clipboardMock.writeText = () => deferredCut.promise
      clipboardMock.readText = async () => ''

      root = createRoot(host)
      const renderFile = async (filePath) => {
        await act(async () => {
          root.render(createElement(TextEditor, {
            filePath,
            showTabBar: false,
            onReady: () => {},
            onDirty: () => { dirtyEvents.push(filePath) },
            onDirtyChange: (d) => { if (d) dirtyEvents.push(filePath) },
            onSaveSuccess: () => {},
            onRegisterSave: () => {},
          }))
        })
      }

      await renderFile(fileA)
      const textareaA = await waitForTextareaText('Alpha secret content')
      await selectRange(textareaA, 0, 5)

      await act(async () => {
        invokeOfficeAction('cut', { source: 'menu' })
      })

      // Switch to Tab B while Tab A's clipboard write is still pending
      await renderFile(fileB)
      const textareaB = await waitForTextareaText('Beta untouched document')
      await selectRange(textareaB, 0, 4) // "Beta" selected in Tab B

      // Resolve stale Tab A cut write
      await act(async () => {
        deferredCut.resolve()
        await flushMicrotasks()
      })

      assert.equal(textareaB.value, 'Beta untouched document', 'stale cut from Tab A must not delete Tab B selection')
      assert.equal(dirtyEvents.length, 0, 'stale cut from Tab A must not mark Tab B dirty')
      // Undo must be a no-op because nothing was recorded in Tab B's history
      await act(async () => {
        invokeOfficeAction('undo')
        await flushMicrotasks()
      })
      assert.equal(textareaB.value, 'Beta untouched document', 'Tab B undo stack must remain unpolluted')

      await act(async () => { root.unmount() })
      root = null
    }

    // -------------------------------------------------------------------------
    // Case 3: Pending paste on Tab A -> switch to Tab B (showTabBar={false})
    // -------------------------------------------------------------------------
    {
      const dirtyEvents = []
      const deferredPaste = createDeferred()
      clipboardMock.readText = () => deferredPaste.promise
      clipboardMock.writeText = async () => {}

      root = createRoot(host)
      const renderFile = async (filePath) => {
        await act(async () => {
          root.render(createElement(TextEditor, {
            filePath,
            showTabBar: false,
            onReady: () => {},
            onDirty: () => { dirtyEvents.push(filePath) },
            onDirtyChange: (d) => { if (d) dirtyEvents.push(filePath) },
            onSaveSuccess: () => {},
            onRegisterSave: () => {},
          }))
        })
      }

      await renderFile(fileA)
      const textareaA = await waitForTextareaText('Alpha secret content')
      await selectRange(textareaA, 0, 0)

      await act(async () => {
        invokeOfficeAction('paste', { source: 'menu' })
      })

      await renderFile(fileB)
      const textareaB = await waitForTextareaText('Beta untouched document')
      await selectRange(textareaB, 0, 0)

      await act(async () => {
        deferredPaste.resolve('STALE_PASTE_FROM_A')
        await flushMicrotasks()
      })

      assert.equal(textareaB.value, 'Beta untouched document', 'stale paste from Tab A must not write into Tab B')
      assert.equal(dirtyEvents.length, 0, 'stale paste from Tab A must not mark Tab B dirty')

      await act(async () => { root.unmount() })
      root = null
    }

    // -------------------------------------------------------------------------
    // Case 4: Clipboard rejection settling after tab switch must not pollute clipboardIssue
    // -------------------------------------------------------------------------
    {
      const deferredCopyErr = createDeferred()
      const deferredCutErr = createDeferred()
      const deferredPasteErr = createDeferred()
      let writeCall = 0
      clipboardMock.writeText = () => {
        writeCall += 1
        return writeCall === 1 ? deferredCopyErr.promise : deferredCutErr.promise
      }
      clipboardMock.readText = () => deferredPasteErr.promise

      root = createRoot(host)
      const renderFile = async (filePath) => {
        await act(async () => {
          root.render(createElement(TextEditor, {
            filePath,
            showTabBar: false,
            onReady: () => {},
            onDirty: () => {},
            onSaveSuccess: () => {},
            onRegisterSave: () => {},
          }))
        })
      }

      await renderFile(fileA)
      const textareaA = await waitForTextareaText('Alpha secret content')
      await selectRange(textareaA, 0, 5)

      await act(async () => {
        invokeOfficeAction('copy', { source: 'menu' })
        invokeOfficeAction('cut', { source: 'menu' })
        invokeOfficeAction('paste', { source: 'menu' })
      })

      await renderFile(fileB)
      await waitForTextareaText('Beta untouched document')

      await act(async () => {
        deferredCopyErr.reject(new Error('copy denied'))
        deferredCutErr.reject(new Error('cut denied'))
        deferredPasteErr.reject(new Error('paste denied'))
        await flushMicrotasks()
      })

      assert.equal(
        host.querySelector('[data-testid="text-clipboard-error"]'),
        null,
        'stale clipboard errors from Tab A must not display clipboardIssue banner on Tab B',
      )

      await act(async () => { root.unmount() })
      root = null
    }

    // -------------------------------------------------------------------------
    // Case 5: Same-path close-and-reopen (a.md -> b.md -> a.md in showTabBar={false})
    // -------------------------------------------------------------------------
    {
      const deferredPaste = createDeferred()
      clipboardMock.readText = () => deferredPaste.promise
      clipboardMock.writeText = async () => {}

      root = createRoot(host)
      const renderFile = async (filePath) => {
        await act(async () => {
          root.render(createElement(TextEditor, {
            filePath,
            showTabBar: false,
            onReady: () => {},
            onDirty: () => {},
            onSaveSuccess: () => {},
            onRegisterSave: () => {},
          }))
        })
      }

      await renderFile(fileA)
      const textareaA1 = await waitForTextareaText('Alpha secret content')
      await selectRange(textareaA1, 0, 0)

      // Start paste on first open cycle of fileA
      await act(async () => {
        invokeOfficeAction('paste', { source: 'menu' })
      })

      // Close/switch away to fileB then reopen the exact same path fileA
      await renderFile(fileB)
      await waitForTextareaText('Beta untouched document')
      await renderFile(fileA)
      const textareaA2 = await waitForTextareaText('Alpha secret content')

      // Resolve paste from the first open cycle
      await act(async () => {
        deferredPaste.resolve('FROM_FIRST_CYCLE')
        await flushMicrotasks()
      })

      assert.equal(
        textareaA2.value,
        'Alpha secret content',
        'stale paste from previous open cycle of same path must be discarded',
      )

      await act(async () => { root.unmount() })
      root = null
    }

    // -------------------------------------------------------------------------
    // Case 6: Internal multi-tab switch in showTabBar={true}
    // -------------------------------------------------------------------------
    {
      const deferredCut = createDeferred()
      clipboardMock.writeText = () => deferredCut.promise
      clipboardMock.readText = async () => ''

      root = createRoot(host)
      const renderFile = async (filePath) => {
        await act(async () => {
          root.render(createElement(TextEditor, {
            filePath,
            showTabBar: true,
            onReady: () => {},
            onDirty: () => {},
            onSaveSuccess: () => {},
            onRegisterSave: () => {},
          }))
        })
      }

      await renderFile(fileA)
      const textareaA = await waitForTextareaText('Alpha secret content')
      await selectRange(textareaA, 0, 5)

      await act(async () => {
        invokeOfficeAction('cut', { source: 'menu' })
      })

      // Open Tab B in showTabBar={true} mode
      await renderFile(fileB)
      const textareaB = await waitForTextareaText('Beta untouched document')
      await selectRange(textareaB, 0, 4)

      await act(async () => {
        deferredCut.resolve()
        await flushMicrotasks()
      })

      assert.equal(
        textareaB.value,
        'Beta untouched document',
        'stale cut in showTabBar={true} mode must not delete Tab B selection',
      )

      await act(async () => { root.unmount() })
      root = null
    }

    // -------------------------------------------------------------------------
    // Case 7: Markdown view mode switch (syntax -> formatted) while paste is pending
    // -------------------------------------------------------------------------
    {
      const deferredPaste = createDeferred()
      clipboardMock.readText = () => deferredPaste.promise
      clipboardMock.writeText = async () => {}

      root = createRoot(host)
      await act(async () => {
        root.render(createElement(TextEditor, {
          filePath: fileA,
          showTabBar: false,
          onReady: () => {},
          onDirty: () => {},
          onSaveSuccess: () => {},
          onRegisterSave: () => {},
        }))
      })

      const textarea = await waitForTextareaText('Alpha secret content')
      await selectRange(textarea, 0, 0)

      await act(async () => {
        invokeOfficeAction('paste', { source: 'menu' })
      })

      // Switch Markdown view from syntax to formatted via the status bar view mode selector
      const viewTrigger = host.querySelector('[data-testid="notepad-status-view-mode"]')
      assert.ok(viewTrigger, 'markdown view mode trigger should exist')
      await act(async () => {
        viewTrigger.dispatchEvent(new dom.window.PointerEvent('pointerdown', { bubbles: true, button: 0, ctrlKey: false }))
        await flushMicrotasks()
      })
      const menuItems = Array.from(dom.window.document.querySelectorAll('[role="menuitemcheckbox"]'))
      assert.ok(menuItems.length >= 1, 'formatted view menu item should render in dropdown')
      await act(async () => {
        menuItems[0].click()
        await flushMicrotasks()
      })

      await act(async () => {
        deferredPaste.resolve('SHOULD_NOT_APPLY_AFTER_VIEW_SWITCH')
        await flushMicrotasks()
      })

      const preview = host.querySelector('article')
      assert.ok(preview, 'formatted preview article should be mounted')
      assert.ok(
        !(preview.textContent ?? '').includes('SHOULD_NOT_APPLY_AFTER_VIEW_SWITCH'),
        'stale paste initiated in syntax mode must not mutate formatted view after mode switch',
      )

      await act(async () => { root.unmount() })
      root = null
    }

    // -------------------------------------------------------------------------
    // Case 8: Unmount while cut/paste/copy are pending
    // -------------------------------------------------------------------------
    {
      const deferredCut = createDeferred()
      const deferredPaste = createDeferred()
      clipboardMock.writeText = () => deferredCut.promise
      clipboardMock.readText = () => deferredPaste.promise

      root = createRoot(host)
      await act(async () => {
        root.render(createElement(TextEditor, {
          filePath: fileA,
          showTabBar: false,
          onReady: () => {},
          onDirty: () => {},
          onSaveSuccess: () => {},
          onRegisterSave: () => {},
        }))
      })

      const textarea = await waitForTextareaText('Alpha secret content')
      await selectRange(textarea, 0, 5)

      await act(async () => {
        invokeOfficeAction('cut', { source: 'menu' })
        invokeOfficeAction('paste', { source: 'menu' })
      })

      await act(async () => {
        root.unmount()
      })
      root = null

      await act(async () => {
        deferredCut.resolve()
        deferredPaste.reject(new Error('unmounted rejection'))
        await flushMicrotasks()
      })
      assert.equal(host.innerHTML, '', 'unmounted container remains empty without errors')
    }

    console.log('TextEditor async clipboard identity and mount guard tests passed')
  } finally {
    if (root) {
      await act(async () => {
        root.unmount()
      })
    }
    for (const [key, desc] of savedGlobals) {
      if (desc) Object.defineProperty(globalThis, key, desc)
      else delete globalThis[key]
    }
    dom.window.close()
  }
}

run().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
