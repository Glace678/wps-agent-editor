/**
 * Unit tests for Save As dirty tab migration in TextEditor + LightweightDocumentEditor.
 *
 * Covers:
 * 1. Concurrent typing during async Save As in shell-managed mode (showTabBar={false}):
 *    single migrated tab at target path, dirty === true, in-memory edit preserved,
 *    old file grant released once, close guard prompts only once for target path,
 *    and follow-up save writes to target path and clears dirty state.
 * 2. Normal Save As without concurrent typing:
 *    in-place rename to target path, dirty === false, grant released, no close guard prompt.
 * 3. Tab switch during in-flight Save As (both standalone showTabBar={true} and shell mode):
 *    background tab settles safely without polluting the active tab.
 */
import assert from 'node:assert/strict'
import { JSDOM } from 'jsdom'
import { configureTauriBindings, desktopApi } from '../src/platform/index.ts'
import { getFileGrantId } from '../src/platform/grants.ts'
import { runCloseGuard } from '../src/lib/close-guard.ts'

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

  const fileA = '/tmp/synthetic-save-as-migration/a.txt'
  const fileB = '/tmp/synthetic-save-as-migration/b.txt'
  const fileC = '/tmp/synthetic-save-as-migration/c.txt'

  const syntheticContents = new Map()
  const savedWrites = []
  let nextSaveTarget = fileB
  let pendingSaveGate = null
  let saveStartedResolve = null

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
        if (saveStartedResolve) {
          const notify = saveStartedResolve
          saveStartedResolve = null
          notify({ path, text })
        }
        if (pendingSaveGate) {
          const gate = pendingSaveGate
          pendingSaveGate = null
          await gate
        }
        savedWrites.push({ path, text })
        syntheticContents.set(path, text)
        return { success: true }
      }
      if (command === 'files_select_save_file') {
        return { path: nextSaveTarget, grantId: `grant-save:${nextSaveTarget}` }
      }
      if (command === 'files_get_recent') return []
      if (command === 'files_open') {
        const path = String(args?.path ?? '')
        return { path, grantId: `grant-open:${path}`, recent: [] }
      }
      if (command === 'documents_list_fonts') return []
      if (command === 'session_get_state') {
        return { openFiles: [], activeFile: null, mainDirectory: null, currentDirectory: null }
      }
      if (command === 'session_set_documents') return { success: true }
      if (command === 'documents_set_current_file') return { success: true }
      if (command === 'documents_set_open_files') return { success: true }
      return null
    },
  })

  const { act, createElement } = await import('react')
  const { createRoot } = await import('react-dom/client')
  const { LightweightDocumentEditor } = await import('../src/lightweight-office/LightweightDocumentEditor.tsx')
  const { TextEditor } = await import('../src/lightweight-office/editors/TextEditor.tsx')
  const { commitDocumentNavigation, useEditorStore } = await import('../src/stores/editor.store.ts')
  const { useFileSessionStore } = await import('../src/stores/file-session.store.ts')

  const host = dom.window.document.getElementById('root')
  let root = null

  async function flush(ms = 20) {
    await act(async () => {
      await new Promise((resolve) => dom.window.setTimeout(resolve, ms))
    })
  }

  async function waitForSelector(selector, timeoutMs = 3000) {
    const start = Date.now()
    while (Date.now() - start < timeoutMs) {
      const el = dom.window.document.querySelector(selector)
      if (el) return el
      await flush(15)
    }
    throw new Error(`Timed out waiting for selector: ${selector}`)
  }

  async function typeIntoEditor(value) {
    const textarea = await waitForSelector('[data-testid="text-editor-input"]')
    const nativeValueSetter = Object.getOwnPropertyDescriptor(dom.window.HTMLTextAreaElement.prototype, 'value')?.set
    assert.ok(nativeValueSetter)
    await act(async () => {
      nativeValueSetter.call(textarea, value)
      textarea.setSelectionRange(value.length, value.length)
      textarea.dispatchEvent(new dom.window.Event('input', { bubbles: true }))
    })
    await flush()
  }

  async function openFileMenuAndSelect(labelMatchers) {
    const trigger = await waitForSelector('[data-testid="notepad-menu-file"]')
    await act(async () => {
      trigger.dispatchEvent(new dom.window.PointerEvent('pointerdown', { bubbles: true, button: 0 }))
      trigger.click()
    })
    await flush()
    const items = Array.from(dom.window.document.querySelectorAll('[role="menuitem"]'))
    const target = items.find((item) => {
      const text = (item.textContent ?? '').trim()
      return labelMatchers.some((pattern) => pattern.test(text))
    })
    assert.ok(target, `Expected File menu item matching ${labelMatchers.map(String).join(' | ')}`)
    await act(async () => {
      target.click()
    })
    await flush()
  }

  async function triggerSaveAsAndConfirm() {
    await openFileMenuAndSelect([/另存为|Save As/i])
    const dialog = await waitForSelector('[role="dialog"]')
    const buttons = Array.from(dialog.querySelectorAll('button'))
    const confirmBtn = buttons.at(-1)
    assert.ok(confirmBtn, 'SaveAsDialog continue button should exist')
    await act(async () => {
      confirmBtn.click()
    })
  }

  function getShellTabs() {
    const bar = dom.window.document.querySelector('[data-testid="shell-document-tab-bar"]')
    assert.ok(bar, 'Shell document tab bar should be rendered')
    return Array.from(bar.querySelectorAll('[role="tab"]')).map((tabEl) => {
      const label = tabEl.querySelector('span.truncate')?.textContent?.trim() ?? ''
      const dirtyDot = tabEl.querySelector('span.rounded-full')
      return {
        el: tabEl,
        name: label,
        dirty: Boolean(dirtyDot),
        active: tabEl.getAttribute('aria-selected') === 'true',
      }
    })
  }

  function findDialogButton(matchers) {
    const dialog = dom.window.document.querySelector('[role="dialog"]')
    assert.ok(dialog, 'Dialog should be open')
    const buttons = Array.from(dialog.querySelectorAll('button'))
    const btn = buttons.find((button) => matchers.some((m) => m.test((button.textContent ?? '').trim())))
    assert.ok(btn, `Expected dialog button matching ${matchers.map(String).join(' | ')}`)
    return { dialog, btn }
  }

  function resetStores(openFiles, activeFile) {
    useFileSessionStore.setState({
      hydrated: true,
      openFiles,
      activeFile,
      mainDirectory: null,
      currentDirectory: null,
    })
    useEditorStore.setState({
      currentFile: activeFile,
      fileName: activeFile ? activeFile.split('/').pop() ?? null : null,
      editorReady: false,
      isDirty: false,
      saveWarning: null,
    })
  }

  try {
    // =========================================================================
    // Scenario 1: Save As with concurrent input during async saveText
    // =========================================================================
    syntheticContents.clear()
    syntheticContents.set(fileA, 'initial-a')
    savedWrites.length = 0
    nextSaveTarget = fileB
    desktopApi.files.forgetGrant(fileA)
    desktopApi.files.forgetGrant(fileB)
    desktopApi.files.registerGrant({ path: fileA, grantId: 'doc-grant-a' }, 'document')
    resetStores([fileA], fileA)

    root = createRoot(host)
    await act(async () => {
      root.render(createElement(LightweightDocumentEditor))
    })
    await waitForSelector('[data-testid="text-editor-input"]')
    await flush(30)

    // Edit a.txt so it becomes dirty
    await typeIntoEditor('v1-content')
    assert.equal(useEditorStore.getState().isDirty, true, 'Editing a.txt should mark store dirty')
    assert.equal(getShellTabs().length, 1)
    assert.equal(getShellTabs()[0].name, 'a.txt')
    assert.equal(getShellTabs()[0].dirty, true)

    // Suspend documents_save_text to simulate in-flight disk write
    let releaseSave
    pendingSaveGate = new Promise((resolve) => { releaseSave = resolve })
    const saveStarted = new Promise((resolve) => { saveStartedResolve = resolve })

    await triggerSaveAsAndConfirm()
    const inFlightWrite = await saveStarted
    assert.equal(inFlightWrite.path, fileB, 'Save As should write to target path b.txt')
    assert.equal(inFlightWrite.text, 'v1-content', 'In-flight write should capture snapshot before concurrent edit')

    // User continues typing while saveText is suspended
    await typeIntoEditor('v1-content + concurrent-edit')

    // Complete the suspended saveText
    await act(async () => {
      releaseSave()
    })
    await flush(50)

    // Verify migrated shell tab state: single tab at b.txt, dirty === true
    const tabsAfterConcurrentSaveAs = getShellTabs()
    assert.equal(tabsAfterConcurrentSaveAs.length, 1, 'Shell must keep exactly 1 tab (no duplicate b.txt tab)')
    assert.equal(tabsAfterConcurrentSaveAs[0].name, 'b.txt', 'Source tab should migrate in-place to b.txt')
    assert.equal(tabsAfterConcurrentSaveAs[0].dirty, true, 'Migrated b.txt tab must remain dirty due to concurrent edit')
    assert.equal(useEditorStore.getState().currentFile, fileB, 'Store currentFile should point to b.txt')
    assert.equal(useEditorStore.getState().isDirty, true, 'Store isDirty must remain true')

    // Verify TextEditor reused in-memory buffer and did NOT reload from disk
    const textareaAfterSaveAs = dom.window.document.querySelector('[data-testid="text-editor-input"]')
    assert.equal(
      textareaAfterSaveAs.value,
      'v1-content + concurrent-edit',
      'In-memory concurrent edit must survive Save As migration without disk reload',
    )

    // Verify old path document grant was released
    assert.equal(
      getFileGrantId(fileA),
      undefined,
      'Document grant for old path a.txt must be released immediately after Save As',
    )

    // Verify close guard (resolveDirtyDocuments) prompts ONLY ONCE for b.txt, never a.txt
    const promptedDialogs = []
    const guardController = new AbortController()
    let guardPromise
    await act(async () => {
      guardPromise = runCloseGuard(guardController.signal)
    })
    await flush(30)
    {
      const { dialog, btn } = findDialogButton([/不保存|Don't Save/i])
      promptedDialogs.push(dialog.textContent ?? '')
      await act(async () => {
        btn.click()
      })
    }
    const guardResult = await guardPromise
    assert.equal(guardResult, true, 'Close guard should finish after a single prompt')
    assert.equal(promptedDialogs.length, 1, 'Close guard must prompt exactly once')
    assert.match(promptedDialogs[0], /b\.txt/, 'Close guard prompt must refer to migrated target b.txt')
    assert.doesNotMatch(promptedDialogs[0], /a\.txt/, 'Close guard must NOT prompt for migrated old path a.txt')

    // Verify subsequent normal Save persists the concurrent edit to b.txt and clears dirty state
    await openFileMenuAndSelect([/^(?:保存|Save)(?!.*(?:另存为|全部|As|All))/i])
    await flush(40)
    assert.equal(savedWrites.at(-1)?.path, fileB, 'Follow-up Save should write to b.txt')
    assert.equal(savedWrites.at(-1)?.text, 'v1-content + concurrent-edit')
    assert.equal(useEditorStore.getState().isDirty, false, 'Follow-up Save should clear store isDirty')
    assert.equal(getShellTabs().length, 1)
    assert.equal(getShellTabs()[0].dirty, false, 'Follow-up Save should clear tab dirty indicator')

    // =========================================================================
    // Scenario 1B: Save As with concurrent input when target b.txt is already open in another tab
    // =========================================================================
    await act(async () => { root.unmount() })
    syntheticContents.clear()
    syntheticContents.set(fileA, 'initial-a-merge')
    syntheticContents.set(fileB, 'old-b-content')
    savedWrites.length = 0
    nextSaveTarget = fileB
    desktopApi.files.forgetGrant(fileA)
    desktopApi.files.forgetGrant(fileB)
    desktopApi.files.registerGrant({ path: fileA, grantId: 'doc-grant-a-merge' }, 'document')
    desktopApi.files.registerGrant({ path: fileB, grantId: 'doc-grant-b-merge' }, 'document')
    resetStores([fileA, fileB], fileA)

    root = createRoot(host)
    await act(async () => {
      root.render(createElement(LightweightDocumentEditor))
    })
    await waitForSelector('[data-testid="text-editor-input"]')
    await flush(30)
    assert.equal(getShellTabs().length, 2, 'Should start with both a.txt and b.txt open')

    await typeIntoEditor('merge-v1')
    let releaseMergeSave
    pendingSaveGate = new Promise((resolve) => { releaseMergeSave = resolve })
    const mergeSaveStarted = new Promise((resolve) => { saveStartedResolve = resolve })
    await triggerSaveAsAndConfirm()
    await mergeSaveStarted

    await typeIntoEditor('merge-v1 + concurrent')
    await act(async () => { releaseMergeSave() })
    await flush(50)

    const tabsAfterMerge = getShellTabs()
    assert.equal(tabsAfterMerge.length, 1, 'Merging into existing b.txt tab should collapse to 1 tab')
    assert.equal(tabsAfterMerge[0].name, 'b.txt')
    assert.equal(tabsAfterMerge[0].dirty, true, 'Existing b.txt tab should be marked dirty after concurrent Save As')
    assert.equal(useEditorStore.getState().currentFile, fileB)
    assert.equal(useEditorStore.getState().isDirty, true)
    assert.equal(getFileGrantId(fileA), undefined, 'Merged Save As must release old path a.txt grant')
    assert.equal(
      dom.window.document.querySelector('[data-testid="text-editor-input"]').value,
      'merge-v1 + concurrent',
      'Concurrent edits must be preserved when merging into existing target tab',
    )

    // =========================================================================
    // Scenario 2: Normal Save As without concurrent input
    // =========================================================================
    await act(async () => { root.unmount() })
    syntheticContents.clear()
    syntheticContents.set(fileA, 'clean-start')
    savedWrites.length = 0
    nextSaveTarget = fileB
    desktopApi.files.forgetGrant(fileA)
    desktopApi.files.forgetGrant(fileB)
    desktopApi.files.registerGrant({ path: fileA, grantId: 'doc-grant-a-2' }, 'document')
    resetStores([fileA], fileA)

    root = createRoot(host)
    await act(async () => {
      root.render(createElement(LightweightDocumentEditor))
    })
    await waitForSelector('[data-testid="text-editor-input"]')
    await flush(30)

    await typeIntoEditor('clean-save-as-body')
    await triggerSaveAsAndConfirm()
    await flush(50)

    const tabsAfterCleanSaveAs = getShellTabs()
    assert.equal(tabsAfterCleanSaveAs.length, 1, 'Clean Save As should keep 1 tab')
    assert.equal(tabsAfterCleanSaveAs[0].name, 'b.txt', 'Clean Save As should rename tab in-place to b.txt')
    assert.equal(tabsAfterCleanSaveAs[0].dirty, false, 'Clean Save As should clear tab dirty flag')
    assert.equal(useEditorStore.getState().currentFile, fileB)
    assert.equal(useEditorStore.getState().isDirty, false)
    assert.equal(getFileGrantId(fileA), undefined, 'Clean Save As must release old path grant')

    const cleanGuardResult = await runCloseGuard(new AbortController().signal)
    assert.equal(cleanGuardResult, true, 'Clean Save As should allow immediate close without prompting')
    assert.equal(dom.window.document.querySelector('[role="dialog"]'), null)

    // =========================================================================
    // Scenario 3A: Tab switch during in-flight Save As in standalone TextEditor (showTabBar={true})
    //              Exercises the !stillActive early return at L544.
    // =========================================================================
    await act(async () => { root.unmount() })
    syntheticContents.clear()
    syntheticContents.set(fileA, 'standalone-a')
    savedWrites.length = 0
    nextSaveTarget = fileB
    desktopApi.files.registerGrant({ path: fileA, grantId: 'doc-grant-a-3a' }, 'document')
    resetStores([fileA], fileA)

    let standaloneSaveSuccessCalls = 0
    root = createRoot(host)
    await act(async () => {
      root.render(createElement(TextEditor, {
        filePath: fileA,
        showTabBar: true,
        onReady: () => {},
        onDirty: () => {},
        onSaveSuccess: () => { standaloneSaveSuccessCalls += 1 },
        onRegisterSave: () => {},
      }))
    })
    await waitForSelector('[data-testid="text-editor-input"]')
    await flush(30)

    // Create a second internal tab via File -> New
    await openFileMenuAndSelect([/新建标签页|New tab/i])
    const internalBar = await waitForSelector('[data-testid="notepad-document-tab-bar"]')
    const internalTabs = Array.from(internalBar.querySelectorAll('[role="tab"]'))
    assert.equal(internalTabs.length, 2, 'Standalone mode should have 2 internal tabs')

    // Type distinctive text in tab 2, then switch back to tab 1 (a.txt)
    await typeIntoEditor('tab-2-active-content')
    await act(async () => { internalTabs[0].click() })
    await flush(30)
    await typeIntoEditor('tab-1-edited')

    // Start suspended Save As on tab 1
    let releaseStandaloneSave
    pendingSaveGate = new Promise((resolve) => { releaseStandaloneSave = resolve })
    const standaloneSaveStarted = new Promise((resolve) => { saveStartedResolve = resolve })
    await triggerSaveAsAndConfirm()
    await standaloneSaveStarted

    // Switch to tab 2 while tab 1's Save As is still in-flight
    const refreshedTabs = Array.from(internalBar.querySelectorAll('[role="tab"]'))
    await act(async () => { refreshedTabs[1].click() })
    await flush(20)
    assert.equal(
      dom.window.document.querySelector('[data-testid="text-editor-input"]').value,
      'tab-2-active-content',
    )

    // Resolve tab 1's Save As in the background
    await act(async () => { releaseStandaloneSave() })
    await flush(40)

    assert.equal(
      standaloneSaveSuccessCalls,
      0,
      'Background tab Save As must return early without calling onSaveSuccess on the active tab',
    )
    assert.equal(
      dom.window.document.querySelector('[data-testid="text-editor-input"]').value,
      'tab-2-active-content',
      'Background tab Save As must not pollute the active tab content',
    )
    assert.equal(
      useEditorStore.getState().currentFile,
      fileA,
      'Background tab Save As must not hijack editor store currentFile',
    )

    // =========================================================================
    // Scenario 3B: Shell tab switch during in-flight Save As (showTabBar={false})
    // =========================================================================
    await act(async () => { root.unmount() })
    syntheticContents.clear()
    syntheticContents.set(fileA, 'shell-a')
    syntheticContents.set(fileC, 'shell-c')
    savedWrites.length = 0
    nextSaveTarget = fileB
    desktopApi.files.forgetGrant(fileA)
    desktopApi.files.forgetGrant(fileC)
    desktopApi.files.registerGrant({ path: fileA, grantId: 'doc-grant-a-3' }, 'document')
    desktopApi.files.registerGrant({ path: fileC, grantId: 'doc-grant-c-3' }, 'document')
    resetStores([fileA, fileC], fileA)

    root = createRoot(host)
    await act(async () => {
      root.render(createElement(LightweightDocumentEditor))
    })
    await waitForSelector('[data-testid="text-editor-input"]')
    await flush(30)

    await typeIntoEditor('shell-a-edited')
    let releaseShellSwitchSave
    pendingSaveGate = new Promise((resolve) => { releaseShellSwitchSave = resolve })
    const shellSwitchStarted = new Promise((resolve) => { saveStartedResolve = resolve })
    await triggerSaveAsAndConfirm()
    await shellSwitchStarted

    // Switch active shell document to c.txt while Save As of a.txt is in flight
    await act(async () => {
      commitDocumentNavigation(fileC, 'c.txt')
    })
    await flush(40)
    assert.equal(useEditorStore.getState().currentFile, fileC)
    assert.equal(dom.window.document.querySelector('[data-testid="text-editor-input"]').value, 'shell-c')

    // Resolve background Save As of a.txt -> b.txt
    await act(async () => { releaseShellSwitchSave() })
    await flush(40)

    assert.equal(useEditorStore.getState().currentFile, fileC, 'Active shell file must stay c.txt')
    assert.equal(
      dom.window.document.querySelector('[data-testid="text-editor-input"]').value,
      'shell-c',
      'Active c.txt content must remain intact',
    )
    const tabC = getShellTabs().find((tab) => tab.name === 'c.txt')
    assert.ok(tabC, 'c.txt tab should remain present')
    assert.equal(tabC.dirty, false, 'Background Save As must not mark c.txt dirty')

    console.log('PASS  TextEditor Save As dirty tab migration & grant release')
  } finally {
    if (root) {
      await act(async () => { root.unmount() })
    }
    desktopApi.files.forgetGrant(fileA)
    desktopApi.files.forgetGrant(fileB)
    desktopApi.files.forgetGrant(fileC)
    configureTauriBindings(undefined)
    for (const [key, descriptor] of savedGlobals) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor)
      else delete globalThis[key]
    }
    dom.window.close()
  }
}

await run()
