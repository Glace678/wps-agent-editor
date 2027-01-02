/**
 * End-to-end JSDOM regression tests for shell-managed new document creation
 * and independent untitled draft tabs in LightweightDocumentEditor + TextEditor.
 */
import assert from 'node:assert/strict'
import { JSDOM } from 'jsdom'
import { configureTauriBindings, desktopApi } from '../src/platform/index.ts'
import { isUntitledDraftPath } from '../src/lib/untitled-draft.ts'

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

  const notesPath = '/tmp/shell-draft-test/notes.txt'
  const draftSavePath = '/tmp/shell-draft-test/draft.txt'
  const otherOpenPath = '/tmp/shell-draft-test/other.txt'
  const files = new Map([
    [notesPath, 'original notes content'],
    [otherOpenPath, 'other file content'],
  ])
  const activeGrants = new Map([
    [notesPath, 'grant-notes'],
    [otherOpenPath, 'grant-other'],
  ])
  const releasedGrants = []
  const savedWrites = []
  const syncedOpenFiles = []
  const alertMessages = []
  let nextSaveAsPath = draftSavePath

  configureTauriBindings({
    listen: async () => () => {},
    invoke: async (command, args) => {
      if (command === 'documents_read_file') {
        const target = String(args?.path ?? '')
        if (!activeGrants.has(target)) {
          throw Object.assign(new Error('access-denied'), { code: 'access-denied' })
        }
        const text = files.get(target) ?? ''
        return new TextEncoder().encode(text)
      }
      if (command === 'files_stat') {
        const target = String(args?.path ?? '')
        const text = files.get(target)
        if (text === undefined) {
          return { exists: false, isDirectory: false, size: 0, modifiedAt: 0 }
        }
        return { exists: true, isDirectory: false, size: text.length, modifiedAt: 1_788_825_600_000 }
      }
      if (command === 'documents_save_text') {
        const target = String(args?.path ?? '')
        if (!activeGrants.has(target)) {
          throw Object.assign(new Error('access-denied'), { code: 'access-denied' })
        }
        const text = String(args?.text ?? '')
        savedWrites.push({ path: target, text })
        files.set(target, text)
        return { success: true }
      }
      if (command === 'files_select_save_file') {
        if (!nextSaveAsPath) {
          return null
        }
        const chosen = nextSaveAsPath
        activeGrants.set(chosen, `grant-save-${chosen}`)
        return { path: chosen, grantId: `grant-save-${chosen}` }
      }
      if (command === 'files_open') {
        const target = String(args?.path ?? '')
        if (!activeGrants.has(target)) {
          activeGrants.set(target, `grant-open-${target}`)
        }
        return { path: target, grantId: activeGrants.get(target), recent: [] }
      }
      if (command === 'files_release_grant') {
        const target = String(args?.path ?? '')
        releasedGrants.push(target)
        activeGrants.delete(target)
        return { success: true }
      }
      if (command === 'documents_set_open_files') {
        const paths = Array.isArray(args?.paths) ? [...args.paths] : []
        syncedOpenFiles.push(paths)
        return { success: true }
      }
      if (command === 'files_get_recent') return []
      if (command === 'documents_list_fonts') return []
      if (command === 'app_dialog_alert') {
        alertMessages.push(String(args?.message ?? ''))
        return { success: true }
      }
      if (command === 'app_dialog_confirm') return false
      return null
    },
  })

  desktopApi.files.registerGrant({ path: notesPath, grantId: 'grant-notes' }, 'document')
  desktopApi.files.registerGrant({ path: otherOpenPath, grantId: 'grant-other' }, 'document')

  const { act, createElement } = await import('react')
  const { createRoot } = await import('react-dom/client')
  const { LightweightDocumentEditor } = await import('../src/lightweight-office/LightweightDocumentEditor.tsx')
  const { useEditorStore } = await import('../src/stores/editor.store.ts')
  const { selectFileSession, useFileSessionStore } = await import('../src/stores/file-session.store.ts')
  const { invokeOfficeAction } = await import('../src/lib/office-shortcuts/index.ts')
  const { runCloseGuard } = await import('../src/lib/close-guard.ts')

  const host = dom.window.document.getElementById('root')
  let root = null

  async function flush(ms = 35) {
    await act(async () => {
      await new Promise((resolve) => dom.window.setTimeout(resolve, ms))
    })
  }

  function getShellTabs() {
    return Array.from(dom.window.document.querySelectorAll('[data-testid="shell-document-tab-bar"] [role="tab"]'))
  }

  function isTabDirty(tabEl) {
    const closeBtn = tabEl.querySelector('button')
    const title = closeBtn?.getAttribute('title') ?? ''
    return /未保存|Unsaved/i.test(title)
  }

  async function openFileMenuAndSelect(labelMatchers) {
    const trigger = dom.window.document.querySelector('[data-testid="notepad-menu-file"]')
    assert.ok(trigger, 'File menu trigger should exist')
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
    await flush()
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
    useFileSessionStore.getState().hydrate({
      mainDirectory: '/tmp/shell-draft-test',
      currentDirectory: '/tmp/shell-draft-test',
      recentDirectories: ['/tmp/shell-draft-test'],
      openFiles: [notesPath],
      activeFile: notesPath,
    })
    useEditorStore.setState({
      currentFile: notesPath,
      fileName: 'notes.txt',
      editorReady: false,
      isDirty: false,
      saveWarning: null,
    })

    root = createRoot(host)
    await act(async () => {
      root.render(createElement(LightweightDocumentEditor))
    })
    await flush(120)

    const initialTextarea = dom.window.document.querySelector('[data-testid="text-editor-input"]')
    assert.ok(initialTextarea, 'TextEditor should mount for notes.txt')
    assert.equal(initialTextarea.value, 'original notes content')
    assert.equal(getShellTabs().length, 1, 'Shell should start with 1 tab (notes.txt)')

    // 1. Trigger Ctrl+N (keyboard new action) while notes.txt is open
    await act(async () => {
      assert.equal(invokeOfficeAction('new', { source: 'keyboard' }), true)
    })
    await flush(60)

    let tabs = getShellTabs()
    assert.equal(tabs.length, 2, 'Ctrl+N should open a second independent shell tab')
    assert.match(tabs[0].textContent ?? '', /notes\.txt/)
    assert.equal(tabs[0].getAttribute('aria-selected'), 'false')
    assert.equal(isTabDirty(tabs[0]), false, 'notes.txt must remain clean after Ctrl+N')
    assert.equal(tabs[1].getAttribute('aria-selected'), 'true')
    assert.equal(tabs[1].getAttribute('data-agent-attachment-path'), null, 'Untitled draft must not expose virtual path as attachment')
    assert.equal(tabs[1].querySelector('[data-file-type]')?.getAttribute('data-file-type'), 'text')
    assert.equal(isUntitledDraftPath(useEditorStore.getState().currentFile), true)
    assert.equal(dom.window.document.querySelector('[data-testid="text-editor-input"]').value, '')

    // Persisted session and desktop open-files must NOT contain the virtual draft path
    const sessionAfterNew = selectFileSession(useFileSessionStore.getState())
    assert.deepEqual(sessionAfterNew.openFiles, [notesPath], 'Untitled draft must not be persisted into openFiles')
    assert.equal(sessionAfterNew.activeFile, null, 'activeFile must not persist a virtual draft path')
    for (const batch of syncedOpenFiles) {
      assert.equal(batch.some((p) => isUntitledDraftPath(p)), false, 'Desktop setOpenFiles must exclude untitled drafts')
    }

    // 2. Edit the untitled draft: ONLY the draft tab becomes dirty; notes.txt stays clean
    await typeIntoEditor('fresh draft body')
    tabs = getShellTabs()
    assert.equal(isTabDirty(tabs[0]), false, 'Editing draft must NOT mark notes.txt dirty')
    assert.equal(isTabDirty(tabs[1]), true, 'Editing draft must mark the draft tab dirty')
    assert.equal(useEditorStore.getState().isDirty, true)

    // 3. Window exit close guard prompts with the draft name (NOT notes.txt) and no fake path
    const guardAbort = new AbortController()
    let guardPromise
    await act(async () => {
      guardPromise = runCloseGuard(guardAbort.signal)
    })
    await flush(40)
    const guardDialog = dom.window.document.querySelector('[role="dialog"]')
    assert.ok(guardDialog, 'Window close guard should open SaveConfirmDialog for dirty draft')
    assert.match(guardDialog.textContent ?? '', /无标题|Untitled/, 'Close guard should prompt for the untitled draft')
    assert.doesNotMatch(guardDialog.textContent ?? '', /notes\.txt/, 'Close guard must NOT prompt for notes.txt')
    assert.equal(guardDialog.querySelector('[data-testid="save-confirm-file-path"]'), null, 'Untitled draft dialog must not show synthetic path')
    await act(async () => {
      findDialogButton([/取消|Cancel/i]).click()
    })
    await flush(40)
    assert.equal(await guardPromise, false, 'Cancelling close guard keeps window open')

    // 4. First save of untitled draft -> /tmp/shell-draft-test/draft.txt
    nextSaveAsPath = draftSavePath
    await act(async () => {
      assert.equal(invokeOfficeAction('save', { source: 'keyboard' }), true)
    })
    await flush(80)

    assert.equal(savedWrites.length, 1, 'First save should write draft.txt')
    assert.equal(savedWrites[0].path, draftSavePath)
    assert.equal(savedWrites[0].text, 'fresh draft body')
    assert.equal(releasedGrants.includes(notesPath), false, 'Saving draft MUST NOT release notes.txt grant')
    assert.equal(releasedGrants.some((p) => isUntitledDraftPath(p)), false, 'Saving draft must not release a virtual draft path')
    assert.equal(activeGrants.has(notesPath), true, 'notes.txt grant must remain active')

    tabs = getShellTabs()
    assert.equal(tabs.length, 2, 'Both notes.txt and draft.txt tabs must remain open')
    assert.match(tabs[0].textContent ?? '', /notes\.txt/)
    assert.equal(isTabDirty(tabs[0]), false)
    assert.match(tabs[1].textContent ?? '', /draft\.txt/)
    assert.equal(isTabDirty(tabs[1]), false)
    assert.equal(tabs[1].getAttribute('aria-selected'), 'true')
    assert.equal(useEditorStore.getState().currentFile, draftSavePath)

    const sessionAfterSave = selectFileSession(useFileSessionStore.getState())
    assert.deepEqual(sessionAfterSave.openFiles, [notesPath, draftSavePath], 'Both real files should be persisted after first save')
    assert.equal(sessionAfterSave.activeFile, draftSavePath)

    // 5. Switch back to notes.txt, verify read, edit, and save succeed with no access-denied
    await act(async () => {
      tabs[0].click()
    })
    await flush(80)
    assert.equal(useEditorStore.getState().currentFile, notesPath)
    assert.equal(dom.window.document.querySelector('[data-testid="text-editor-input"]').value, 'original notes content')

    await typeIntoEditor('updated notes content')
    await act(async () => {
      assert.equal(invokeOfficeAction('save', { source: 'keyboard' }), true)
    })
    await flush(80)
    assert.equal(files.get(notesPath), 'updated notes content', 'Saving notes.txt after draft save must succeed')
    assert.equal(dom.window.document.querySelector('[data-testid="text-save-error"]'), null, 'notes.txt save must not error with access-denied')

    // 6. File -> New Markdown creates an independent Markdown draft tab with MD icon
    await openFileMenuAndSelect([/新建 Markdown 标签页|New Markdown tab/i])
    await flush(60)
    tabs = getShellTabs()
    assert.equal(tabs.length, 3, 'File -> New Markdown should add a third tab')
    assert.equal(tabs[2].getAttribute('aria-selected'), 'true')
    assert.equal(tabs[2].querySelector('[data-file-type]')?.getAttribute('data-file-type'), 'markdown')
    assert.match(tabs[2].textContent ?? '', /\.md/)

    // Edit markdown draft, then close tab -> prompts for untitled markdown draft -> Don't Save
    await typeIntoEditor('# temp markdown')
    const mdCloseBtn = tabs[2].querySelector('button')
    assert.ok(mdCloseBtn)
    await act(async () => {
      mdCloseBtn.click()
    })
    await flush(40)
    const closeMdDialog = dom.window.document.querySelector('[role="dialog"]')
    assert.ok(closeMdDialog, 'Closing dirty Markdown draft should prompt')
    assert.match(closeMdDialog.textContent ?? '', /无标题\.md|Untitled\.md/)
    assert.doesNotMatch(closeMdDialog.textContent ?? '', /notes\.txt/)
    await act(async () => {
      findDialogButton([/不保存|Don't Save/i]).click()
    })
    await flush(60)

    tabs = getShellTabs()
    assert.equal(tabs.length, 2, 'Discarding Markdown draft should close only the draft tab')
    assert.equal(activeGrants.has(notesPath), true, 'Closing untitled draft must not release notes.txt grant')

    // 7. File -> New -> edit -> Close tab -> Save (S) saves the draft and closes only the draft tab
    const closeSavePath = '/tmp/shell-draft-test/saved-on-close.txt'
    nextSaveAsPath = closeSavePath
    await openFileMenuAndSelect([/新建标签页|New tab/i])
    await flush(60)
    await typeIntoEditor('saved when closing draft tab')
    tabs = getShellTabs()
    assert.equal(tabs.length, 3, 'File -> New should add a third independent draft tab')
    const draftCloseBtn = tabs[2].querySelector('button')
    assert.ok(draftCloseBtn)
    await act(async () => {
      draftCloseBtn.click()
    })
    await flush(40)
    await act(async () => {
      findDialogButton([/保存\(S\)|Save \(S\)/i]).click()
    })
    await flush(80)
    assert.equal(files.get(closeSavePath), 'saved when closing draft tab', 'Save in close prompt should write draft to disk')
    tabs = getShellTabs()
    assert.equal(tabs.length, 2, 'Closing draft via Save should remove only the draft tab')
    assert.equal(activeGrants.has(notesPath), true, 'Closing saved draft must keep notes.txt grant active')

    // 8. Save-as conflict guard: saving an untitled draft over an already-open dirty tab is blocked
    const { canSaveAsToPath } = await import('../src/lightweight-office/utils/save-as-guard.ts')
    await act(async () => { tabs[0].click() })
    await flush(60)
    await typeIntoEditor('dirty notes cannot be overwritten')
    const conflictCheck = canSaveAsToPath(notesPath, null)
    assert.equal(conflictCheck.allowed, false, 'Saving an untitled draft over an open dirty file must be blocked')
    assert.equal(conflictCheck.reason, 'dirty-open-tab')

    // Save dirty notes edit cleanly
    await act(async () => {
      assert.equal(invokeOfficeAction('save', { source: 'keyboard' }), true)
    })
    await flush(60)

    console.log('PASS  Shell-managed new document callback and independent untitled draft tabs')
  } finally {
    if (root) {
      await act(async () => { root.unmount() })
    }
    desktopApi.files.forgetGrant(notesPath)
    desktopApi.files.forgetGrant(draftSavePath)
    desktopApi.files.forgetGrant(otherOpenPath)
    desktopApi.files.forgetGrant('/tmp/shell-draft-test/saved-on-close.txt')
    configureTauriBindings(undefined)
    for (const [key, descriptor] of savedGlobals) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor)
      else delete globalThis[key]
    }
    dom.window.close()
  }
}

await run()
