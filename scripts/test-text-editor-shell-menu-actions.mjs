/**
 * Unit tests for TextEditor File menu actions in shell-managed tab mode
 * (showTabBar={false}) and standalone mode (showTabBar={true}).
 */
import assert from 'node:assert/strict'
import { JSDOM } from 'jsdom'
import { configureTauriBindings, desktopApi } from '../src/platform/index.ts'

async function run() {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
    url: 'http://localhost/',
    pretendToBeVisual: true,
  })

  // Polyfill browser APIs used by Radix DropdownMenu / Tooltip / TextEditor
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

  const syntheticFile = '/tmp/synthetic-text-editor-shell/notes.txt'
  const syntheticContents = new Map([
    [syntheticFile, 'initial content'],
  ])
  const savedWrites = []
  let closeWindowCalls = 0
  let quitCalls = 0
  let confirmCalls = 0
  let confirmReturn = false

  dom.window.confirm = () => {
    confirmCalls += 1
    return confirmReturn
  }

  configureTauriBindings({
    invoke: async (command, args) => {
      if (command === 'documents_read_file') {
        const path = String(args?.path ?? '')
        const text = syntheticContents.get(path) ?? ''
        return new TextEncoder().encode(text)
      }
      if (command === 'files_stat') {
        const path = String(args?.path ?? '')
        const text = syntheticContents.get(path)
        if (text === undefined) {
          return { exists: false, isDirectory: false, size: 0, modifiedAt: 0 }
        }
        return { exists: true, isDirectory: false, size: text.length, modifiedAt: 1_788_825_600_000 }
      }
      if (command === 'documents_save_text') {
        const path = String(args?.path ?? '')
        const text = String(args?.text ?? '')
        savedWrites.push({ path, text })
        syntheticContents.set(path, text)
        return { success: true }
      }
      if (command === 'files_get_recent') return []
      if (command === 'files_open') {
        const path = String(args?.path ?? '')
        return { path, grantId: 'synthetic-doc-grant', recent: [] }
      }
      if (command === 'documents_list_fonts') return []
      if (command === 'app_window_close') {
        closeWindowCalls += 1
        return { success: true }
      }
      if (command === 'app_quit') {
        quitCalls += 1
        return { success: true }
      }
      if (command === 'app_dialog_confirm') {
        confirmCalls += 1
        return confirmReturn
      }
      if (command === 'app_dialog_alert') {
        return { success: true }
      }
      if (command === 'files_select_save_file') {
        return { path: '/tmp/synthetic-text-editor-shell/saved-untitled.txt', grantId: 'synthetic-save-grant' }
      }
      return null
    },
  })
  desktopApi.files.registerGrant({ path: syntheticFile, grantId: 'synthetic-doc-grant' }, 'document')

  const { act, createElement } = await import('react')
  const { createRoot } = await import('react-dom/client')
  const { TextEditor } = await import('../src/lightweight-office/editors/TextEditor.tsx')
  const { useEditorStore } = await import('../src/stores/editor.store.ts')

  const host = dom.window.document.getElementById('root')
  let root = null

  async function flushMicrotasks() {
    await act(async () => {
      await new Promise((resolve) => dom.window.setTimeout(resolve, 15))
    })
  }

  async function openFileMenuAndSelect(labelMatchers) {
    const trigger = dom.window.document.querySelector('[data-testid="notepad-menu-file"]')
    assert.ok(trigger, 'File menu trigger should exist')
    await act(async () => {
      trigger.dispatchEvent(new dom.window.PointerEvent('pointerdown', { bubbles: true, button: 0 }))
      trigger.click()
    })
    await flushMicrotasks()
    const items = Array.from(dom.window.document.querySelectorAll('[role="menuitem"]'))
    const target = items.find((item) => {
      const text = (item.textContent ?? '').trim()
      return labelMatchers.some((pattern) => pattern.test(text))
    })
    assert.ok(target, `Expected File menu item matching ${labelMatchers.map(String).join(' | ')}`)
    await act(async () => {
      target.click()
    })
    await flushMicrotasks()
  }

  async function typeIntoEditor(value) {
    const textarea = dom.window.document.querySelector('[data-testid="text-editor-input"]')
    assert.ok(textarea, 'TextEditor textarea should exist')
    const nativeValueSetter = Object.getOwnPropertyDescriptor(dom.window.HTMLTextAreaElement.prototype, 'value')?.set
    assert.ok(nativeValueSetter)
    await act(async () => {
      nativeValueSetter.call(textarea, value)
      textarea.setSelectionRange(value.length, value.length)
      textarea.dispatchEvent(new dom.window.Event('input', { bubbles: true }))
    })
    await flushMicrotasks()
  }

  function findDialogButton(matchers) {
    const dialog = dom.window.document.querySelector('[role="dialog"]')
    assert.ok(dialog, 'SaveConfirmDialog should be open')
    const buttons = Array.from(dialog.querySelectorAll('button'))
    const btn = buttons.find((button) => matchers.some((m) => m.test((button.textContent ?? '').trim())))
    assert.ok(btn, `Expected dialog button matching ${matchers.map(String).join(' | ')}`)
    return btn
  }

  try {
    // 1. Shell mode (showTabBar=false) with onShellCloseTab:
    //    File -> Close Tab delegates to onShellCloseTab; Close Window & Exit skip window.confirm;
    //    File -> New prompts on dirty buffer, does not stack hidden tabs, and preserves onDirty for new draft.
    let shellCloseCount = 0
    let dirtyCount = 0
    let saveSuccessCount = 0
    let readyCount = 0
    let registeredSave = null

    root = createRoot(host)
    await act(async () => {
      root.render(createElement(TextEditor, {
        filePath: syntheticFile,
        showTabBar: false,
        onReady: () => { readyCount += 1 },
        onDirty: () => { dirtyCount += 1 },
        onSaveSuccess: () => { saveSuccessCount += 1 },
        onRegisterSave: (fn) => { registeredSave = fn },
        onShellCloseTab: () => { shellCloseCount += 1 },
      }))
    })
    await flushMicrotasks()
    assert.ok(readyCount >= 1, 'TextEditor should become ready in shell mode')
    assert.ok(registeredSave !== null, 'TextEditor should register save handler')

    // Make buffer dirty
    await typeIntoEditor('dirty edits')
    assert.ok(dirtyCount >= 1, 'Editing should call onDirty')

    // File -> Close Tab must call onShellCloseTab and NOT open internal SaveConfirmDialog
    await openFileMenuAndSelect([/关闭标签页|Close tab/i])
    assert.equal(shellCloseCount, 1, 'File -> Close Tab should invoke onShellCloseTab in shell mode')
    assert.equal(dom.window.document.querySelector('[role="dialog"]'), null, 'Internal SaveConfirmDialog should not open when delegating to onShellCloseTab')

    // File -> Close Window in shell mode skips window.confirm and invokes desktopApi.app.close()
    await openFileMenuAndSelect([/关闭窗口|Close window/i])
    assert.equal(confirmCalls, 0, 'Close Window in shell mode must not call window.confirm')
    assert.equal(closeWindowCalls, 1, 'Close Window in shell mode should call desktopApi.app.close()')

    // File -> Exit in shell mode skips window.confirm and invokes desktopApi.app.quit()
    await openFileMenuAndSelect([/退出|Exit/i])
    assert.equal(confirmCalls, 0, 'Exit in shell mode must not call window.confirm')
    assert.equal(quitCalls, 1, 'Exit in shell mode should call desktopApi.app.quit()')

    // File -> New on dirty buffer opens SaveConfirmDialog; Cancel preserves dirty buffer
    await openFileMenuAndSelect([/新建标签页|New tab/i])
    const cancelBtn = findDialogButton([/取消|Cancel/i])
    await act(async () => { cancelBtn.click() })
    await flushMicrotasks()
    assert.equal(dom.window.document.querySelector('[role="dialog"]'), null)
    const textareaAfterCancel = dom.window.document.querySelector('[data-testid="text-editor-input"]')
    assert.equal(textareaAfterCancel.value, 'dirty edits', 'Cancel should preserve active dirty buffer')

    // File -> New on dirty buffer -> Don't Save discards cleanly and resets to fresh untitled draft
    const saveSuccessBeforeDiscard = saveSuccessCount
    await openFileMenuAndSelect([/新建标签页|New tab/i])
    const dontSaveBtn = findDialogButton([/不保存|Don't Save/i])
    await act(async () => { dontSaveBtn.click() })
    await flushMicrotasks()
    assert.equal(saveSuccessCount, saveSuccessBeforeDiscard + 1, 'Discarding dirty buffer for new draft should clear shell dirty state')
    const textareaAfterNew = dom.window.document.querySelector('[data-testid="text-editor-input"]')
    assert.equal(textareaAfterNew.value, '', 'New draft should start empty')

    // Typing into the fresh untitled draft must trigger onDirty so the shell close guard protects it
    const dirtyBeforeNewEdit = dirtyCount
    await typeIntoEditor('unsaved untitled text')
    assert.ok(dirtyCount > dirtyBeforeNewEdit, 'Typing in fresh untitled draft in shell mode must notify onDirty')

    // File -> New Markdown on dirty untitled draft -> Don't Save resets cleanly without stacking hidden tabs
    await openFileMenuAndSelect([/新建 Markdown 标签页|New Markdown tab/i])
    const dontSaveMdBtn = findDialogButton([/不保存|Don't Save/i])
    await act(async () => { dontSaveMdBtn.click() })
    await flushMicrotasks()
    assert.equal(dom.window.document.querySelector('[data-testid="text-editor-input"]').value, '')

    // Clean File -> New resets immediately without prompting
    await openFileMenuAndSelect([/新建标签页|New tab/i])
    assert.equal(dom.window.document.querySelector('[role="dialog"]'), null, 'Clean buffer should not prompt on File -> New')

    // Verify File -> New on dirty file-backed buffer -> Save writes to disk and resets cleanly
    await act(async () => { root.unmount() })
    root = createRoot(host)
    syntheticContents.set(syntheticFile, 'initial content')
    await act(async () => {
      root.render(createElement(TextEditor, {
        filePath: syntheticFile,
        showTabBar: false,
        onReady: () => {},
        onDirty: () => {},
        onSaveSuccess: () => {},
        onRegisterSave: () => {},
        onShellCloseTab: () => {},
      }))
    })
    await flushMicrotasks()
    await typeIntoEditor('saved before new')
    await openFileMenuAndSelect([/新建标签页|New tab/i])
    const saveBtn = findDialogButton([/保存\(S\)|Save \(S\)/i])
    await act(async () => { saveBtn.click() })
    await flushMicrotasks()
    assert.equal(savedWrites.length, 1, 'Save in prompt should persist dirty buffer')
    assert.equal(savedWrites[0].path, syntheticFile)
    assert.equal(savedWrites[0].text, 'saved before new')
    assert.equal(dom.window.document.querySelector('[data-testid="text-editor-input"]').value, '')

    // 2. Shell mode (showTabBar=false) WITHOUT onShellCloseTab:
    //    File -> Close Tab falls back safely to internal closeDocument.
    await act(async () => { root.unmount() })
    useEditorStore.getState().setCurrentFile(syntheticFile)
    root = createRoot(host)
    await act(async () => {
      root.render(createElement(TextEditor, {
        filePath: syntheticFile,
        showTabBar: false,
        onReady: () => {},
        onDirty: () => {},
        onSaveSuccess: () => {},
        onRegisterSave: () => {},
      }))
    })
    await flushMicrotasks()
    await openFileMenuAndSelect([/关闭标签页|Close tab/i])
    assert.equal(useEditorStore.getState().currentFile, null, 'Without onShellCloseTab, Close Tab should fall back to internal closeDocument')

    // 3. Standalone mode (showTabBar=true):
    //    File -> New stacks a visible tab; Close Window & Exit still call window.confirm when dirty.
    await act(async () => { root.unmount() })
    root = createRoot(host)
    await act(async () => {
      root.render(createElement(TextEditor, {
        filePath: syntheticFile,
        showTabBar: true,
        onReady: () => {},
        onDirty: () => {},
        onSaveSuccess: () => {},
        onRegisterSave: () => {},
      }))
    })
    await flushMicrotasks()
    await typeIntoEditor('standalone dirty')
    await openFileMenuAndSelect([/新建标签页|New tab/i])
    const tabBar = dom.window.document.querySelector('[data-testid="notepad-document-tab-bar"]')
    assert.ok(tabBar, 'Standalone mode should render internal DocumentTabBar')
    assert.equal(tabBar.querySelectorAll('[role="tab"]').length, 2, 'Standalone File -> New should add a second visible tab')

    confirmCalls = 0
    confirmReturn = false
    const closeBeforeStandalone = closeWindowCalls
    await openFileMenuAndSelect([/关闭窗口|Close window/i])
    assert.equal(confirmCalls, 1, 'Standalone Close Window should still call window.confirm when dirty')
    assert.equal(closeWindowCalls, closeBeforeStandalone, 'Cancelled confirm should abort standalone closeWindow')

    confirmReturn = true
    const quitBeforeStandalone = quitCalls
    await openFileMenuAndSelect([/退出|Exit/i])
    assert.equal(confirmCalls, 2, 'Standalone Exit should still call window.confirm when dirty')
    assert.equal(quitCalls, quitBeforeStandalone + 1, 'Confirmed standalone Exit should invoke desktopApi.app.quit()')

    console.log('PASS  TextEditor shell-mode menu actions & standalone compatibility')
  } finally {
    if (root) {
      await act(async () => { root.unmount() })
    }
    desktopApi.files.forgetGrant(syntheticFile)
    configureTauriBindings(undefined)
    for (const [key, descriptor] of savedGlobals) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor)
      else delete globalThis[key]
    }
    dom.window.close()
  }
}

await run()
