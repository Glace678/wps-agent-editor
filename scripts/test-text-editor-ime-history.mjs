/**
 * Unit regression tests for TextEditor IME composition history transaction guard:
 * 1. Main <textarea> Chinese IME composition spanning >600ms records a single atomic
 *    history entry (one undo restores pre-composition baseline), does not mark dirty
 *    or sync documentBridge during composition, and deduplicates Safari trailing input.
 * 2. Cancelling IME composition (Escape / compositionend with unchanged baseline)
 *    leaves canUndo === false, dirty === false, and never calls onDirty.
 * 3. Blur during composition resets composingRef so subsequent typing records normally.
 * 4. Formatted Markdown preview (<article>) IME composition & cancellation follow the same guard.
 */
import assert from 'node:assert/strict'
import { JSDOM } from 'jsdom'
import { configureTauriBindings, desktopApi } from '../src/platform/index.ts'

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
  if (!dom.window.CompositionEvent) {
    class CompositionEventPolyfill extends dom.window.Event {
      constructor(type, params = {}) {
        super(type, params)
        this.data = params.data ?? ''
      }
    }
    Object.defineProperty(dom.window, 'CompositionEvent', {
      value: CompositionEventPolyfill,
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
    CompositionEvent: dom.window.CompositionEvent,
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

  const txtFile = '/tmp/synthetic-text-editor-ime/note.txt'
  const mdFile = '/tmp/synthetic-text-editor-ime/doc.md'
  const syntheticContents = new Map([
    [txtFile, 'Hello '],
    [mdFile, 'Hello '],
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
  desktopApi.files.registerGrant({ path: txtFile, grantId: 'ime-txt-grant' }, 'document')
  desktopApi.files.registerGrant({ path: mdFile, grantId: 'ime-md-grant' }, 'document')

  const { act, createElement } = await import('react')
  const { createRoot } = await import('react-dom/client')
  const { TextEditor } = await import('../src/lightweight-office/editors/TextEditor.tsx')
  const { documentBridge } = await import('../src/lightweight-office/agent/document-bridge.ts')
  const { invokeOfficeAction } = await import('../src/lib/office-shortcuts/index.ts')
  const { useEditorStore } = await import('../src/stores/editor.store.ts')

  const host = dom.window.document.getElementById('root')
  let root = null

  const setTextareaValue = (textarea, value) => {
    const setter = Object.getOwnPropertyDescriptor(dom.window.HTMLTextAreaElement.prototype, 'value').set
    setter.call(textarea, value)
    textarea.setSelectionRange(value.length, value.length)
  }

  const fireInput = (el, isComposing = false) => {
    const ev = new dom.window.Event('input', { bubbles: true })
    Object.defineProperty(ev, 'isComposing', { value: isComposing })
    el.dispatchEvent(ev)
  }

  const pressCtrlZ = () => {
    invokeOfficeAction('undo')
  }

  const waitForTextarea = async () => {
    for (let i = 0; i < 40; i += 1) {
      const el = host.querySelector('[data-testid="text-editor-input"]')
      if (el) return el
      await act(async () => {
        await new Promise((r) => setTimeout(r, 15))
      })
    }
    throw new Error('Timed out waiting for text-editor-input')
  }

  const originalDateNow = Date.now
  let fakeNow = 1_700_000_000_000
  Date.now = () => fakeNow

  try {
    // --- Test 1: Escape/cancel IME composition leaves canUndo=false and dirty=false ---
    let dirtyCalls = 0
    root = createRoot(host)
    await act(async () => {
      root.render(createElement(TextEditor, {
        filePath: txtFile,
        showTabBar: false,
        onReady: () => {},
        onDirty: () => { dirtyCalls += 1 },
        onSaveSuccess: () => {},
        onRegisterSave: () => {},
      }))
    })

    const textarea = await waitForTextarea()
    assert.equal(textarea.value, 'Hello ')
    assert.equal(dirtyCalls, 0)
    assert.equal(useEditorStore.getState().isDirty, false)

    await act(async () => {
      textarea.dispatchEvent(new dom.window.CompositionEvent('compositionstart', { bubbles: true, data: '' }))
      setTextareaValue(textarea, 'Hello zhong')
      fireInput(textarea, true)
    })
    fakeNow += 800
    await act(async () => {
      setTextareaValue(textarea, 'Hello zhongwen')
      fireInput(textarea, true)
    })

    // During composition: UI shows preedit, but bridge & dirty state must NOT have changed.
    assert.equal(textarea.value, 'Hello zhongwen')
    assert.equal(dirtyCalls, 0, 'IME preedit must not trigger onDirty')
    assert.equal(useEditorStore.getState().isDirty, false, 'IME preedit must not set store isDirty')
    assert.equal(documentBridge.getState().plainText, 'Hello ', 'IME preedit must not sync to documentBridge')

    // Cancel composition (Escape reverts value to baseline and fires compositionend + optional Safari trailing input)
    await act(async () => {
      setTextareaValue(textarea, 'Hello ')
      textarea.dispatchEvent(new dom.window.CompositionEvent('compositionend', { bubbles: true, data: '' }))
      fireInput(textarea, false)
    })

    assert.equal(textarea.value, 'Hello ')
    assert.equal(dirtyCalls, 0, 'cancelled IME composition must not trigger onDirty')
    assert.equal(useEditorStore.getState().isDirty, false, 'cancelled IME composition must not mark dirty')

    // Ctrl+Z should be a no-op (canUndo === false)
    await act(async () => {
      pressCtrlZ(textarea)
    })
    assert.equal(textarea.value, 'Hello ', 'undo after cancelled IME must remain at baseline')

    // --- Test 2: >600ms Chinese IME composition records a single atomic history entry + Safari trailing input dedup ---
    fakeNow += 1000
    await act(async () => {
      textarea.dispatchEvent(new dom.window.CompositionEvent('compositionstart', { bubbles: true, data: '' }))
      setTextareaValue(textarea, 'Hello z')
      fireInput(textarea, true)
    })
    fakeNow += 700
    await act(async () => {
      setTextareaValue(textarea, 'Hello zhong')
      fireInput(textarea, true)
    })
    fakeNow += 700
    await act(async () => {
      setTextareaValue(textarea, 'Hello 中文')
      // Chromium order: input before compositionend
      fireInput(textarea, true)
      textarea.dispatchEvent(new dom.window.CompositionEvent('compositionend', { bubbles: true, data: '中文' }))
      // Safari/WKWebView order: trailing input after compositionend with same value
      fireInput(textarea, false)
    })

    assert.equal(textarea.value, 'Hello 中文')
    assert.equal(dirtyCalls, 1, 'committed IME word must mark dirty once')
    assert.equal(useEditorStore.getState().isDirty, true)
    assert.equal(documentBridge.getState().plainText, 'Hello 中文', 'committed IME word must sync to documentBridge')

    // Single Ctrl+Z must undo the entire "中文" back to "Hello "
    await act(async () => {
      pressCtrlZ(textarea)
    })
    assert.equal(textarea.value, 'Hello ', 'single Ctrl+Z must undo entire >600ms IME composition in one step')

    // --- Test 3: Blur during composition resets composingRef so subsequent typing works ---
    fakeNow += 1000
    await act(async () => {
      textarea.dispatchEvent(new dom.window.CompositionEvent('compositionstart', { bubbles: true, data: '' }))
      setTextareaValue(textarea, 'Hello x')
      fireInput(textarea, true)
      textarea.dispatchEvent(new dom.window.FocusEvent('focusout', { bubbles: true }))
    })
    assert.equal(textarea.value, 'Hello x')
    assert.equal(documentBridge.getState().plainText, 'Hello x', 'blur during composition must flush committed text')

    fakeNow += 1000
    await act(async () => {
      setTextareaValue(textarea, 'Hello xy')
      fireInput(textarea, false)
    })
    assert.equal(documentBridge.getState().plainText, 'Hello xy', 'typing after blur-reset composition must record normally')
    await act(async () => {
      pressCtrlZ(textarea)
    })
    assert.equal(textarea.value, 'Hello x', 'undo after post-blur typing must restore blur-committed text')

    await act(async () => {
      root.unmount()
    })
    root = null

    // --- Test 4: Formatted Markdown view (<article>) IME composition & cancellation ---
    dirtyCalls = 0
    root = createRoot(host)
    await act(async () => {
      root.render(createElement(TextEditor, {
        filePath: mdFile,
        showTabBar: false,
        onReady: () => {},
        onDirty: () => { dirtyCalls += 1 },
        onSaveSuccess: () => {},
        onRegisterSave: () => {},
      }))
    })
    await waitForTextarea()

    // Switch Markdown view to formatted mode via the statusbar mode select
    const modeSelect = host.querySelector('select')
    if (modeSelect) {
      await act(async () => {
        modeSelect.value = 'formatted'
        modeSelect.dispatchEvent(new dom.window.Event('change', { bubbles: true }))
      })
    }
    const formattedView = host.querySelector('[data-testid="text-editor-formatted-view"]')
    if (formattedView) {
      const region = formattedView.querySelector('[data-notepad-markdown-region]')
      assert.ok(region, 'markdown formatted view should have an editable region')

      // Cancel composition in formatted view -> must not dirty or sync bridge
      await act(async () => {
        region.dispatchEvent(new dom.window.CompositionEvent('compositionstart', { bubbles: true, data: '' }))
        region.textContent = 'Hello pinyin'
        fireInput(region, true)
      })
      assert.equal(dirtyCalls, 0, 'formatted view IME preedit must not mark dirty')
      assert.equal(documentBridge.getState().plainText, 'Hello ', 'formatted view IME preedit must not sync bridge')

      await act(async () => {
        region.textContent = 'Hello '
        region.dispatchEvent(new dom.window.CompositionEvent('compositionend', { bubbles: true, data: '' }))
      })
      assert.equal(dirtyCalls, 0, 'formatted view cancelled IME must not mark dirty')

      // Commit composition in formatted view (>600ms) -> single atomic history step
      fakeNow += 1000
      await act(async () => {
        region.dispatchEvent(new dom.window.CompositionEvent('compositionstart', { bubbles: true, data: '' }))
        region.textContent = 'Hello zhong'
        fireInput(region, true)
      })
      fakeNow += 800
      await act(async () => {
        region.textContent = 'Hello 中文'
        fireInput(region, true)
        region.dispatchEvent(new dom.window.CompositionEvent('compositionend', { bubbles: true, data: '中文' }))
        fireInput(region, false)
      })
      assert.equal(dirtyCalls, 1, 'formatted view committed IME must mark dirty once')
      assert.equal(documentBridge.getState().plainText.trim(), 'Hello 中文')

      await act(async () => {
        pressCtrlZ(formattedView)
      })
      assert.equal(documentBridge.getState().plainText.trim(), 'Hello', 'single Ctrl+Z in formatted view must undo whole IME commit')
    }

    await act(async () => {
      root.unmount()
    })
    root = null

    // --- Test 5: Concurrent Agent writes during IME composition ---
    const secondTxtFile = '/tmp/synthetic-text-editor-ime/other.txt'
    syntheticContents.set(secondTxtFile, 'Second file')
    desktopApi.files.registerGrant({ path: secondTxtFile, grantId: 'ime-txt-grant-2' }, 'document')

    dirtyCalls = 0
    root = createRoot(host)
    await act(async () => {
      root.render(createElement(TextEditor, {
        filePath: txtFile,
        showTabBar: false,
        onReady: () => {},
        onDirty: () => { dirtyCalls += 1 },
        onSaveSuccess: () => {},
        onRegisterSave: () => {},
      }))
    })

    const guardedTextarea = await waitForTextarea()
    assert.equal(guardedTextarea.value, 'Hello ')
    assert.equal(documentBridge.getState().plainText, 'Hello ')
    const preCompositionRevision = documentBridge.getState().revision

    // 5a: Entering IME composition notifies documentBridge so stale baseRevision Agent writes hit REVISION_CONFLICT.
    fakeNow += 1000
    await act(async () => {
      guardedTextarea.dispatchEvent(new dom.window.CompositionEvent('compositionstart', { bubbles: true, data: '' }))
      setTextareaValue(guardedTextarea, 'Hello zhong')
      fireInput(guardedTextarea, true)
    })

    const conflictResult = await documentBridge.execute({
      action: 'insertText',
      text: 'WPS',
      baseRevision: preCompositionRevision,
    })
    assert.equal(conflictResult.success, false, 'stale baseRevision Agent write during IME composition must fail')
    assert.equal(conflictResult.errorCode, 'REVISION_CONFLICT', 'stale Agent write during IME must report REVISION_CONFLICT')
    assert.equal(guardedTextarea.value, 'Hello zhong', 'conflicted Agent write must not disturb IME preedit')

    // 5b: Unguarded bridge push without baseRevision during IME composition must not overwrite preedit or pollute history.
    fakeNow += 700
    await act(async () => {
      const unguardedResult = await documentBridge.execute({
        action: 'insertText',
        text: 'WPS',
      })
      assert.equal(unguardedResult.success, true)
    })
    assert.equal(documentBridge.getState().plainText, 'Hello WPS')
    assert.equal(guardedTextarea.value, 'Hello zhong', 'bridge push during IME must not overwrite controlled textarea preedit')
    assert.equal(dirtyCalls, 0, 'deferred bridge push during IME must not trigger onDirty mid-composition')

    // Committing IME composition converges textarea, bridge, and atomic undo baseline.
    fakeNow += 700
    await act(async () => {
      setTextareaValue(guardedTextarea, 'Hello 中文')
      fireInput(guardedTextarea, true)
      guardedTextarea.dispatchEvent(new dom.window.CompositionEvent('compositionend', { bubbles: true, data: '中文' }))
      fireInput(guardedTextarea, false)
    })
    assert.equal(guardedTextarea.value, 'Hello 中文')
    assert.equal(documentBridge.getState().plainText, 'Hello 中文', 'committed IME text must converge documentBridge')
    await act(async () => {
      pressCtrlZ(guardedTextarea)
    })
    assert.equal(guardedTextarea.value, 'Hello ', 'single Ctrl+Z must restore pre-composition baseline without mid-composition bridge history')
    assert.equal(documentBridge.getState().plainText, 'Hello ')

    // 5c: Cancelling IME composition (Escape) after a pending bridge push applies the deferred bridge update cleanly.
    fakeNow += 1000
    await act(async () => {
      guardedTextarea.dispatchEvent(new dom.window.CompositionEvent('compositionstart', { bubbles: true, data: '' }))
      setTextareaValue(guardedTextarea, 'Hello pin')
      fireInput(guardedTextarea, true)
    })
    fakeNow += 700
    await act(async () => {
      const deferredResult = await documentBridge.execute({
        action: 'insertText',
        text: 'WPS',
      })
      assert.equal(deferredResult.success, true)
    })
    assert.equal(guardedTextarea.value, 'Hello pin', 'pending bridge update must remain deferred while composing')

    fakeNow += 700
    await act(async () => {
      setTextareaValue(guardedTextarea, 'Hello ')
      guardedTextarea.dispatchEvent(new dom.window.CompositionEvent('compositionend', { bubbles: true, data: '' }))
      fireInput(guardedTextarea, false)
    })
    assert.equal(guardedTextarea.value, 'Hello WPS', 'cancelled IME composition must apply deferred bridge update')
    assert.equal(documentBridge.getState().plainText, 'Hello WPS')
    await act(async () => {
      pressCtrlZ(guardedTextarea)
    })
    assert.equal(guardedTextarea.value, 'Hello ', 'single Ctrl+Z after deferred bridge convergence must restore baseline')
    assert.equal(documentBridge.getState().plainText, 'Hello ')

    // 5d: Blur during IME composition with a pending bridge push settles preedit and converges bridge & undo baseline.
    fakeNow += 1000
    await act(async () => {
      guardedTextarea.dispatchEvent(new dom.window.CompositionEvent('compositionstart', { bubbles: true, data: '' }))
      setTextareaValue(guardedTextarea, 'Hello x')
      fireInput(guardedTextarea, true)
    })
    fakeNow += 700
    await act(async () => {
      const deferredBlurResult = await documentBridge.execute({
        action: 'insertText',
        text: 'AGENT',
      })
      assert.equal(deferredBlurResult.success, true)
    })
    assert.equal(guardedTextarea.value, 'Hello x', 'pending bridge update must not overwrite preedit before blur')

    fakeNow += 700
    await act(async () => {
      guardedTextarea.dispatchEvent(new dom.window.FocusEvent('focusout', { bubbles: true }))
    })
    assert.equal(guardedTextarea.value, 'Hello x', 'blur during IME must settle committed preedit')
    assert.equal(documentBridge.getState().plainText, 'Hello x', 'blur settlement must converge documentBridge')
    await act(async () => {
      pressCtrlZ(guardedTextarea)
    })
    assert.equal(guardedTextarea.value, 'Hello ', 'single Ctrl+Z after blur settlement must restore baseline')

    // 5e: Switching files / unmounting mid-composition clears pending bridge state without cross-file contamination.
    fakeNow += 1000
    await act(async () => {
      guardedTextarea.dispatchEvent(new dom.window.CompositionEvent('compositionstart', { bubbles: true, data: '' }))
      setTextareaValue(guardedTextarea, 'Hello mid')
      fireInput(guardedTextarea, true)
    })
    await act(async () => {
      await documentBridge.execute({
        action: 'insertText',
        text: 'LEAK',
      })
    })
    await act(async () => {
      root.render(createElement(TextEditor, {
        filePath: secondTxtFile,
        showTabBar: false,
        onReady: () => {},
        onDirty: () => {},
        onSaveSuccess: () => {},
        onRegisterSave: () => {},
      }))
    })
    for (let i = 0; i < 40; i += 1) {
      const switched = host.querySelector('[data-testid="text-editor-input"]')
      if (switched && switched.value === 'Second file') break
      await act(async () => {
        await new Promise((r) => setTimeout(r, 15))
      })
    }
    const switchedTextarea = await waitForTextarea()
    assert.equal(switchedTextarea.value, 'Second file', 'file switch mid-composition must load new file cleanly')
    assert.equal(documentBridge.getState().plainText, 'Second file')
    // Normal bridge update on new file must apply immediately (composingRef was reset).
    await act(async () => {
      await documentBridge.execute({
        action: 'insertText',
        text: '!',
      })
    })
    assert.equal(switchedTextarea.value, 'Second file!', 'bridge updates on switched file must not be stuck in composing state')

    await act(async () => {
      root.unmount()
    })
    root = null

    console.log('TextEditor IME composition history regressions passed')
  } finally {
    Date.now = originalDateNow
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
