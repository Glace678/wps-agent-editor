import assert from 'node:assert/strict'
import fs from 'node:fs'
import Module from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { JSDOM } from 'jsdom'

// ---------------------------------------------------------------------------
// 1. Minimal Monaco + CSS mocks for mounting CodeEditor in JSDOM
// ---------------------------------------------------------------------------

const mockModels = new Map()

function makeMockModel(uriStr, value, language = 'typescript') {
  const model = {
    uri: { toString: () => uriStr },
    value,
    language,
    disposed: false,
    listeners: new Set(),
    isDisposed() { return this.disposed },
    dispose() {
      this.disposed = true
      mockModels.delete(uriStr)
    },
    getValue() { return this.value },
    setValue(next) {
      this.value = next
      for (const listener of this.listeners) listener()
    },
    getValueLength() { return this.value.length },
    getLineCount() { return this.value.split('\n').length },
    getLineMaxColumn(line) {
      const lines = this.value.split('\n')
      return (lines[line - 1]?.length ?? 0) + 1
    },
    getFullModelRange() {
      const lines = this.value.split('\n')
      return {
        startLineNumber: 1,
        startColumn: 1,
        endLineNumber: lines.length,
        endColumn: (lines[lines.length - 1]?.length ?? 0) + 1,
      }
    },
    pushEditOperations() { return null },
  }
  mockModels.set(uriStr, model)
  return model
}

function makeMockEditor(model) {
  const domNode = document.createElement('div')
  return {
    getDomNode: () => domNode,
    getModel: () => model,
    getPosition: () => ({ lineNumber: 1, column: 1 }),
    setPosition: () => {},
    revealLineInCenter: () => {},
    revealPositionInCenter: () => {},
    focus: () => {},
    saveViewState: () => null,
    restoreViewState: () => {},
    createDecorationsCollection: () => ({ set: () => {}, clear: () => {} }),
    onDidChangeModelContent: (listener) => {
      model.listeners.add(listener)
      return { dispose: () => { model.listeners.delete(listener) } }
    },
    onDidChangeCursorPosition: () => ({ dispose: () => {} }),
    onDidBlurEditorWidget: () => ({ dispose: () => {} }),
    onDidFocusEditorWidget: () => ({ dispose: () => {} }),
    onContextMenu: () => ({ dispose: () => {} }),
    onMouseDown: () => ({ dispose: () => {} }),
    onDidScrollChange: () => ({ dispose: () => {} }),
    onDidLayoutChange: () => ({ dispose: () => {} }),
    getScrollHeight: () => 100,
    getScrollTop: () => 0,
    getLayoutInfo: () => ({ height: 100 }),
    setScrollTop: () => {},
    updateOptions: () => {},
    addAction: () => ({ dispose: () => {} }),
    addCommand: () => '',
    executeEdits: () => true,
    dispose: () => {},
  }
}

const mockMonacoModule = {
  Uri: { file: (p) => ({ toString: () => `file://${p}` }) },
  KeyMod: { CtrlCmd: 1, Shift: 2, Alt: 4 },
  KeyCode: { KeyS: 1, Tab: 2, KeyW: 3, KeyN: 4, F12: 5, KeyH: 6, KeyI: 7, F2: 8, KeyR: 9, F5: 10, F10: 11, F11: 12 },
  editor: {
    defineTheme: () => {},
    setTheme: () => {},
    getModel: (uri) => mockModels.get(uri.toString()) ?? null,
    getModels: () => [...mockModels.values()],
    createModel: (value, language, uri) => makeMockModel(uri.toString(), value, language),
    setModelLanguage: (model, language) => { model.language = language },
    create: (_host, options) => makeMockEditor(options.model),
    MouseTargetType: { GUTTER_GLYPH_MARGIN: 2, GUTTER_LINE_NUMBERS: 3 },
  },
  languages: {
    register: () => {},
    setMonarchTokensProvider: () => ({ dispose() {} }),
    setLanguageConfiguration: () => ({ dispose() {} }),
  },
  typescript: {
    ScriptTarget: { ESNext: 99 },
    ModuleKind: { ESNext: 99 },
    ModuleResolutionKind: { NodeJs: 2 },
    JsxEmit: { ReactJSX: 4 },
    typescriptDefaults: { getCompilerOptions: () => ({}), setCompilerOptions: () => {}, setEagerModelSync: () => {} },
    javascriptDefaults: { getCompilerOptions: () => ({}), setCompilerOptions: () => {}, setEagerModelSync: () => {} },
  },
  json: { jsonDefaults: { setDiagnosticsOptions: () => {} } },
  css: {
    cssDefaults: { setOptions: () => {} },
    scssDefaults: { setOptions: () => {} },
    lessDefaults: { setOptions: () => {} },
  },
  html: {
    htmlDefaults: { setOptions: () => {} },
    handlebarDefaults: { setOptions: () => {} },
    razorDefaults: { setOptions: () => {} },
  },
}

const originalLoad = Module._load
Module._load = function patchedLoad(request, parent, isMain) {
  if (request.endsWith('?worker')) {
    return { __esModule: true, default: class MockWorker { terminate() {} } }
  }
  if (request.endsWith('.css')) {
    return {}
  }
  if (request === 'monaco-editor' || request === 'monaco-editor/editor/editor.api') {
    return mockMonacoModule
  }
  if (request === 'monaco-editor/languages/features/typescript/register') {
    return mockMonacoModule.typescript
  }
  if (request === 'monaco-editor/languages/features/json/register') {
    return mockMonacoModule.json
  }
  if (request === 'monaco-editor/languages/features/css/register') {
    return mockMonacoModule.css
  }
  if (request === 'monaco-editor/languages/features/html/register') {
    return mockMonacoModule.html
  }
  if (
    request.startsWith('monaco-editor/features/')
    || request.startsWith('monaco-editor/editor/contrib/')
    || request.startsWith('monaco-editor/editor/common/services/')
  ) {
    return {}
  }
  if (request.startsWith('monaco-editor/languages/definitions/')) {
    return { conf: {}, language: { tokenizer: {} } }
  }
  return originalLoad.call(this, request, parent, isMain)
}

// ---------------------------------------------------------------------------
// 2. DOM + synthetic filesystem helpers
// ---------------------------------------------------------------------------

function createDomEnv() {
  const dom = new JSDOM('<div id="root"></div>', { url: 'http://localhost/' })
  let nextRaf = 1
  const globals = {
    window: dom.window,
    document: dom.window.document,
    navigator: dom.window.navigator,
    localStorage: dom.window.localStorage,
    HTMLElement: dom.window.HTMLElement,
    HTMLDivElement: dom.window.HTMLDivElement,
    HTMLTextAreaElement: dom.window.HTMLTextAreaElement,
    HTMLInputElement: dom.window.HTMLInputElement,
    Element: dom.window.Element,
    Node: dom.window.Node,
    Event: dom.window.Event,
    CustomEvent: dom.window.CustomEvent,
    MouseEvent: dom.window.MouseEvent,
    KeyboardEvent: dom.window.KeyboardEvent,
    MutationObserver: dom.window.MutationObserver,
    getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
    ResizeObserver: class { observe() {} unobserve() {} disconnect() {} },
    requestAnimationFrame: (cb) => {
      const id = nextRaf++
      queueMicrotask(cb)
      return id
    },
    cancelAnimationFrame: () => {},
    IS_REACT_ACT_ENVIRONMENT: true,
  }
  const originals = new Map()
  for (const [key, value] of Object.entries(globals)) {
    originals.set(key, Object.getOwnPropertyDescriptor(globalThis, key))
    Object.defineProperty(globalThis, key, { value, configurable: true, writable: true })
  }
  return {
    window: dom.window,
    cleanup() {
      for (const [key, desc] of originals) {
        if (desc) Object.defineProperty(globalThis, key, desc)
        else Reflect.deleteProperty(globalThis, key)
      }
      dom.window.close()
    },
  }
}

function statRealFile(filePath) {
  try {
    const info = fs.statSync(filePath)
    return {
      exists: true,
      isDirectory: info.isDirectory(),
      size: info.size,
      modifiedAt: Math.trunc(info.mtimeMs),
    }
  } catch {
    return { exists: false, isDirectory: false, size: 0, modifiedAt: 0 }
  }
}

function writeExternalFile(filePath, content, bumpMs = 5_000) {
  fs.writeFileSync(filePath, content)
  const stat = fs.statSync(filePath)
  const nextSec = (stat.mtimeMs + bumpMs) / 1000
  fs.utimesSync(filePath, nextSec, nextSec)
}

async function flushTicks(count = 6) {
  for (let i = 0; i < count; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

// ---------------------------------------------------------------------------
// 3. Test suites using synthetic temp directories and files
// ---------------------------------------------------------------------------

async function testTextEditorSaveConflict(tmpDir) {
  const env = createDomEnv()
  const { desktopApi } = await import('../src/platform/index.ts')
  const { invalidatePreparedFileCache } = await import('../src/lightweight-office/utils/file-io.ts')
  const { useEditorStore } = await import('../src/stores/editor.store.ts')
  const { act, createElement } = await import('react')
  const { createRoot } = await import('react-dom/client')
  const { TextEditor } = await import('../src/lightweight-office/editors/TextEditor.tsx')

  const origFiles = { ...desktopApi.files }
  const origDocs = { ...desktopApi.documents }

  let confirmResponse = false
  const confirmCalls = []
  let nextSaveAsPath = null
  let failReadForPath = null
  let statCallCount = 0

  env.window.confirm = (message) => {
    confirmCalls.push(String(message ?? ''))
    return confirmResponse
  }

  desktopApi.files.stat = async (p) => {
    statCallCount += 1
    return statRealFile(p)
  }
  desktopApi.files.selectSaveFile = async () => (
    nextSaveAsPath ? { path: nextSaveAsPath, name: path.basename(nextSaveAsPath), grantId: 'tmp' } : null
  )
  desktopApi.files.open = async (p) => ({ path: p, grantId: 'tmp', recent: [] })
  desktopApi.files.getRecent = async () => []
  desktopApi.documents.readFile = async (p) => {
    if (failReadForPath && p === failReadForPath) {
      throw new Error('simulated disk read failure')
    }
    return new Uint8Array(fs.readFileSync(p))
  }
  desktopApi.documents.saveText = async (p, content) => {
    fs.writeFileSync(p, content, 'utf8')
    return { success: true }
  }

  try {
    invalidatePreparedFileCache()
    const fileA = path.join(tmpDir, 'note-a.txt')
    const fileB = path.join(tmpDir, 'note-b.txt')
    const fileCopy = path.join(tmpDir, 'note-a-copy.txt')
    fs.writeFileSync(fileA, 'initial-a', 'utf8')
    fs.writeFileSync(fileB, 'initial-b', 'utf8')

    let registeredSave = null
    let dirtyCount = 0
    let saveSuccessCount = 0
    let lastSavedPath = undefined
    let readyCount = 0
    const container = document.getElementById('root')
    const root = createRoot(container)

    const renderText = async (filePath, showTabBar = false) => {
      await act(async () => {
        root.render(createElement(TextEditor, {
          filePath,
          showTabBar,
          onReady: () => { readyCount += 1 },
          onDirty: () => { dirtyCount += 1 },
          onSaveSuccess: (savedPath) => {
            saveSuccessCount += 1
            lastSavedPath = savedPath
          },
          onRegisterSave: (fn) => { registeredSave = fn },
        }))
        await flushTicks()
      })
    }

    const editTextarea = async (nextValue) => {
      const textarea = container.querySelector('textarea')
      assert.ok(textarea, 'TextEditor textarea should be mounted')
      const nativeSetter = Object.getOwnPropertyDescriptor(
        env.window.HTMLTextAreaElement.prototype,
        'value',
      )?.set
      await act(async () => {
        nativeSetter?.call(textarea, nextValue)
        textarea.dispatchEvent(new env.window.Event('input', { bubbles: true }))
        await flushTicks(2)
      })
    }

    await renderText(fileA, false)
    assert.ok(readyCount >= 1, 'TextEditor should become ready')
    assert.ok(registeredSave, 'TextEditor should register save handler')

    // Case 1: Two consecutive saves without external changes -> no conflict prompt.
    await editTextarea('local-edit-1')
    await act(async () => { await registeredSave() })
    assert.equal(confirmCalls.length, 0, 'First normal save must not prompt')
    assert.equal(fs.readFileSync(fileA, 'utf8'), 'local-edit-1')

    await editTextarea('local-edit-2')
    await act(async () => { await registeredSave() })
    assert.equal(confirmCalls.length, 0, 'Second consecutive save must not false-prompt after baseline refresh')
    assert.equal(fs.readFileSync(fileA, 'utf8'), 'local-edit-2')

    // Case 2: External edit + Save As -> writes to new path, leaves original untouched, passes target to onSaveSuccess.
    await editTextarea('unsaved-before-external')
    writeExternalFile(fileA, 'external-agent-change')
    confirmResponse = false
    nextSaveAsPath = fileCopy
    await act(async () => { await registeredSave() })
    assert.equal(confirmCalls.length, 1, 'External edit must trigger checkSaveConflict confirm')
    assert.equal(fs.readFileSync(fileA, 'utf8'), 'external-agent-change', 'Original externally modified file must remain untouched')
    assert.equal(fs.readFileSync(fileCopy, 'utf8'), 'unsaved-before-external', 'Save As must write local edits to new path')
    assert.equal(lastSavedPath, fileCopy, 'TextEditor Save As must pass new path to onSaveSuccess')

    // Case 3: Reload failure keeps dirty state intact, then successful Reload loads disk content and clears dirty.
    await renderText(fileA, false)
    await editTextarea('local-edit-before-reload')
    writeExternalFile(fileA, 'external-v2', 10_000)
    confirmResponse = true
    failReadForPath = fileA
    const saveSuccessBeforeFailedReload = saveSuccessCount
    await assert.rejects(
      async () => { await act(async () => { await registeredSave() }) },
      /simulated disk read failure/,
      'Failed reload must reject',
    )
    assert.equal(saveSuccessCount, saveSuccessBeforeFailedReload, 'Failed reload must not clear dirty state')
    assert.equal(useEditorStore.getState().isDirty, true, 'Editor store must remain dirty when reload fails')

    failReadForPath = null
    await act(async () => { await registeredSave() })
    assert.equal(saveSuccessCount, saveSuccessBeforeFailedReload + 1, 'Successful reload must clear dirty state')
    assert.equal(container.querySelector('textarea').value, 'external-v2')
    assert.equal(useEditorStore.getState().isDirty, false)

    // Case 4: Post-save stat failure clears baseline to null without failing save.
    await editTextarea('saved-with-stat-error')
    let statCallsForPostSave = 0
    desktopApi.files.stat = async (p) => {
      statCallsForPostSave += 1
      if (p === fileA && statCallsForPostSave === 2) {
        throw new Error('simulated post-save stat failure')
      }
      return statRealFile(p)
    }
    await act(async () => { await registeredSave() })
    assert.equal(fs.readFileSync(fileA, 'utf8'), 'saved-with-stat-error')

    desktopApi.files.stat = async (p) => statRealFile(p)
    const confirmsBeforeClearedBaseline = confirmCalls.length
    writeExternalFile(fileA, 'external-after-null-baseline', 15_000)
    await editTextarea('overwrite-after-null-baseline')
    await act(async () => { await registeredSave() })
    assert.equal(confirmCalls.length, confirmsBeforeClearedBaseline, 'Cleared baseline (null) must skip conflict prompt')

    // Case 5: Multi-tab isolation (showTabBar=true) — external edit on tab A does not affect tab B.
    await act(async () => { root.unmount() })
    const rootMulti = createRoot(container)
    const renderMulti = async (filePath) => {
      await act(async () => {
        rootMulti.render(createElement(TextEditor, {
          filePath,
          showTabBar: true,
          onReady: () => {},
          onDirty: () => {},
          onSaveSuccess: () => { saveSuccessCount += 1 },
          onRegisterSave: (fn) => { registeredSave = fn },
        }))
        await flushTicks()
      })
    }
    await renderMulti(fileA)
    await renderMulti(fileB)
    writeExternalFile(fileA, 'external-tab-a-only', 20_000)
    const confirmsBeforeTabB = confirmCalls.length
    await editTextarea('tab-b-clean-edit')
    await act(async () => { await registeredSave() })
    assert.equal(confirmCalls.length, confirmsBeforeTabB, 'Tab B save must not conflict when only Tab A changed externally')
    assert.equal(fs.readFileSync(fileB, 'utf8'), 'tab-b-clean-edit')

    await renderMulti(fileA)
    confirmResponse = true
    await act(async () => { await registeredSave() })
    assert.equal(confirmCalls.length, confirmsBeforeTabB + 1, 'Tab A must independently detect its own external change')
    assert.equal(container.querySelector('textarea').value, 'external-tab-a-only')

    assert.ok(statCallCount > 0)
    assert.ok(dirtyCount > 0)
    await act(async () => { rootMulti.unmount() })

    // Cases 6-7: Shell-hosted TextEditor Save As with and without in-flight concurrent edits.
    const { applySaveAsTabTransition } = await import('../src/lightweight-office/utils/save-as-guard.ts')
    const { forgetFileGrant, getFileGrantId, registerFileGrant } = await import('../src/platform/grants.ts')
    const { t: translate } = await import('../src/lib/i18n/translate.ts')

    const saveAsSource = path.join(tmpDir, 'text-save-as-source.txt')
    const saveAsTargetInflight = path.join(tmpDir, 'text-save-as-inflight.txt')
    const saveAsTargetClean = path.join(tmpDir, 'text-save-as-clean.txt')
    const saveAsTargetBg = path.join(tmpDir, 'text-save-as-bg.txt')
    fs.writeFileSync(saveAsSource, 'initial-text', 'utf8')
    registerFileGrant({ path: saveAsSource, grantId: 'text-grant-source' }, 'document')

    let shellTabs = [
      { id: 'tab-text-save-as', path: saveAsSource, name: path.basename(saveAsSource), kind: 'text', dirty: false },
    ]
    const shellDraftRevisions = new Map()
    useEditorStore.getState().setCurrentFile(saveAsSource, path.basename(saveAsSource))
    useEditorStore.getState().setIsDirty(false)

    function TextSaveAsShellHarness() {
      const currentFile = useEditorStore((state) => state.currentFile)
      const setIsDirty = useEditorStore((state) => state.setIsDirty)
      // Mirror LightweightDocumentEditor.tsx:900-917: navigating to an unknown path without
      // onSaveSuccess creates a second tab instead of migrating the existing tab.
      if (currentFile && !shellTabs.some((tab) => tab.path === currentFile)) {
        shellTabs = [
          ...shellTabs,
          { id: `tab-split-${shellTabs.length}`, path: currentFile, name: path.basename(currentFile), kind: 'text', dirty: false },
        ]
      }
      const handleDirty = () => {
        if (!currentFile) return
        shellTabs = shellTabs.map((tab) => (
          tab.path === currentFile ? { ...tab, dirty: true } : tab
        ))
        if (useEditorStore.getState().currentFile === currentFile) {
          setIsDirty(true)
        }
      }
      const handleSaveSuccess = (savedPath) => {
        if (savedPath && currentFile && savedPath !== currentFile) {
          const transition = applySaveAsTabTransition({
            tabs: shellTabs,
            currentFile,
            savedPath,
            draftRevisions: shellDraftRevisions,
          })
          shellTabs = transition.tabs
          setIsDirty(false)
          return
        }
        shellTabs = shellTabs.map((tab) => (
          tab.path === currentFile ? { ...tab, dirty: false } : tab
        ))
        setIsDirty(false)
      }
      if (!currentFile) return null
      return createElement(TextEditor, {
        filePath: currentFile,
        showTabBar: false,
        onReady: () => {},
        onDirty: handleDirty,
        onSaveSuccess: handleSaveSuccess,
        onRegisterSave: (fn) => { registeredSave = fn },
      })
    }

    const triggerSaveAsDialogConfirm = async () => {
      const fileMenuTrigger = container.querySelector('[data-testid="notepad-menu-file"]')
      assert.ok(fileMenuTrigger, 'File menu trigger should exist')
      await act(async () => {
        fileMenuTrigger.dispatchEvent(new env.window.MouseEvent('pointerdown', { bubbles: true, button: 0 }))
        fileMenuTrigger.click()
        await flushTicks(2)
      })
      const saveAsLabel = translate('notepad.saveAs')
      const saveAsItem = [...document.querySelectorAll('[role="menuitem"]')].find(
        (item) => (item.textContent ?? '').includes(saveAsLabel),
      )
      assert.ok(saveAsItem, `File menu item "${saveAsLabel}" should be rendered`)
      await act(async () => {
        saveAsItem.click()
        await flushTicks(2)
      })
      const continueText = translate('notepad.continue')
      const continueBtn = [...container.querySelectorAll('button')].find(
        (btn) => btn.textContent?.trim() === continueText,
      )
      assert.ok(continueBtn, 'Save As dialog Continue button should be rendered')
      await act(async () => {
        continueBtn.dispatchEvent(new env.window.MouseEvent('click', { bubbles: true }))
        await flushTicks(2)
      })
    }

    const saveAsRoot = createRoot(container)
    await act(async () => {
      saveAsRoot.render(createElement(TextSaveAsShellHarness))
      await flushTicks()
    })

    desktopApi.files.selectSaveFile = async () => {
      if (!nextSaveAsPath) return null
      const grantId = nextSaveAsPath === saveAsSource ? 'text-grant-source' : 'text-grant-target'
      registerFileGrant({ path: nextSaveAsPath, grantId }, 'document')
      return { path: nextSaveAsPath, name: path.basename(nextSaveAsPath), grantId }
    }

    // Case 6: In-flight edit during Save As to a different path keeps single dirty tab A,
    // writes snapshot to B, releases B's grant, and shows notice.
    await editTextarea('snapshot-text')
    assert.equal(shellTabs.length, 1)
    assert.equal(shellTabs[0].dirty, true)
    assert.equal(useEditorStore.getState().isDirty, true)

    nextSaveAsPath = saveAsTargetInflight
    let releaseSaveAsWrite = null
    let saveAsWriteStarted = null
    const saveAsWriteStartedPromise = new Promise((resolve) => { saveAsWriteStarted = resolve })
    desktopApi.documents.saveText = async (p, content) => {
      if (p === saveAsTargetInflight) {
        saveAsWriteStarted()
        await new Promise((resolve) => { releaseSaveAsWrite = resolve })
      }
      fs.writeFileSync(p, content, 'utf8')
      return { success: true }
    }

    await triggerSaveAsDialogConfirm()
    await saveAsWriteStartedPromise
    // User continues typing while Save As write to B is still in flight.
    await editTextarea('snapshot-text + inflight-edit')
    releaseSaveAsWrite()
    await act(async () => { await flushTicks(8) })

    assert.equal(fs.readFileSync(saveAsTargetInflight, 'utf8'), 'snapshot-text', 'Target B must contain the snapshot written at Save As time')
    assert.equal(fs.readFileSync(saveAsSource, 'utf8'), 'initial-text', 'Source A on disk must remain untouched')
    assert.equal(shellTabs.length, 1, 'In-flight edit during Save As must NOT split into two shell tabs')
    assert.equal(shellTabs[0].path, saveAsSource, 'Single tab must remain bound to source A')
    assert.equal(shellTabs[0].dirty, true, 'Single tab must remain dirty after in-flight Save As edit')
    assert.equal(useEditorStore.getState().currentFile, saveAsSource, 'Store currentFile must remain on source A')
    assert.equal(useEditorStore.getState().isDirty, true, 'Store isDirty must remain true after in-flight Save As edit')
    assert.equal(container.querySelector('textarea').value, 'snapshot-text + inflight-edit', 'In-flight edits must be preserved in textarea')
    assert.equal(getFileGrantId(saveAsTargetInflight), undefined, 'Unused Save As target document grant B must be released')
    assert.equal(getFileGrantId(saveAsSource), 'text-grant-source', 'Source document grant A must remain intact')
    const noticeEl = container.querySelector('[data-testid="text-save-notice"]')
    assert.ok(noticeEl, 'Status notice banner must render when Save As kept in-flight edits')
    assert.ok(
      noticeEl.textContent.includes(translate('codeEditor.saveAsKeptEdits', { name: path.basename(saveAsTargetInflight) })),
      'Status notice must inform user that snapshot was saved and newer edits were kept',
    )

    // Case 7: Clean Save As to a different path migrates single tab A -> C, clears dirty and notice.
    desktopApi.documents.saveText = async (p, content) => {
      fs.writeFileSync(p, content, 'utf8')
      return { success: true }
    }
    nextSaveAsPath = saveAsTargetClean
    await triggerSaveAsDialogConfirm()
    await act(async () => { await flushTicks(8) })

    assert.equal(fs.readFileSync(saveAsTargetClean, 'utf8'), 'snapshot-text + inflight-edit')
    assert.equal(shellTabs.length, 1, 'Clean Save As must migrate in place without creating a second tab')
    assert.equal(shellTabs[0].path, saveAsTargetClean, 'Clean Save As must migrate tab path to target C')
    assert.equal(shellTabs[0].dirty, false, 'Clean Save As must clear tab dirty state')
    assert.equal(useEditorStore.getState().currentFile, saveAsTargetClean, 'Clean Save As must update store currentFile to target C')
    assert.equal(useEditorStore.getState().isDirty, false, 'Clean Save As must clear store isDirty')
    assert.equal(getFileGrantId(saveAsTargetClean), 'text-grant-target', 'Active target grant C must remain registered')
    assert.equal(container.querySelector('[data-testid="text-save-notice"]'), null, 'Clean Save As must clear prior notice')

    await act(async () => { saveAsRoot.unmount() })

    // Case 8: Multi-tab mode (!stillActive) — switching away during Save As with concurrent edit
    // keeps background tab bound to original file with dirty=true and releases target grant.
    const rootBg = createRoot(container)
    const renderBg = async (filePath) => {
      await act(async () => {
        rootBg.render(createElement(TextEditor, {
          filePath,
          showTabBar: true,
          onReady: () => {},
          onDirty: () => {},
          onSaveSuccess: () => {},
          onRegisterSave: (fn) => { registeredSave = fn },
        }))
        await flushTicks()
      })
    }
    await renderBg(saveAsSource)
    await renderBg(fileB)
    await renderBg(saveAsSource)
    await editTextarea('bg-snapshot')

    nextSaveAsPath = saveAsTargetBg
    let releaseBgWrite = null
    let bgWriteStarted = null
    const bgWriteStartedPromise = new Promise((resolve) => { bgWriteStarted = resolve })
    desktopApi.documents.saveText = async (p, content) => {
      if (p === saveAsTargetBg) {
        bgWriteStarted()
        await new Promise((resolve) => { releaseBgWrite = resolve })
      }
      fs.writeFileSync(p, content, 'utf8')
      return { success: true }
    }

    await triggerSaveAsDialogConfirm()
    await bgWriteStartedPromise
    // Edit tab A while write is in flight, then switch to tab B before write finishes.
    await editTextarea('bg-snapshot + edited-before-switch')
    await renderBg(fileB)
    releaseBgWrite()
    await act(async () => { await flushTicks(8) })

    assert.equal(fs.readFileSync(saveAsTargetBg, 'utf8'), 'bg-snapshot', 'Background Save As target D must contain snapshot')
    assert.equal(getFileGrantId(saveAsTargetBg), undefined, 'Unused background Save As target grant D must be released')
    // Switch back to saveAsSource tab: it must still be bound to saveAsSource with the in-flight edits intact.
    await renderBg(saveAsSource)
    assert.equal(
      container.querySelector('textarea').value,
      'bg-snapshot + edited-before-switch',
      'Background tab must stay bound to original file and preserve in-flight edits',
    )

    await act(async () => { rootBg.unmount() })
    useEditorStore.getState().setCurrentFile(null)
    useEditorStore.getState().setIsDirty(false)
    forgetFileGrant(saveAsSource)
    forgetFileGrant(saveAsTargetInflight)
    forgetFileGrant(saveAsTargetClean)
    forgetFileGrant(saveAsTargetBg)
  } finally {
    Object.assign(desktopApi.files, origFiles)
    Object.assign(desktopApi.documents, origDocs)
    env.cleanup()
  }
}

async function testCodeEditorSaveConflict(tmpDir) {
  const env = createDomEnv()
  const { desktopApi } = await import('../src/platform/index.ts')
  const { invalidatePreparedFileCache } = await import('../src/lightweight-office/utils/file-io.ts')
  const { clearCachedCodeModels } = await import('../src/lightweight-office/editors/use-monaco-document.tsx')
  const { act, createElement } = await import('react')
  const { createRoot } = await import('react-dom/client')
  const { CodeEditor } = await import('../src/lightweight-office/editors/CodeEditor.tsx')
  const { executeActiveEditorSaveAs } = await import('../src/lightweight-office/document-shortcuts.tsx')
  const { applySaveAsTabTransition } = await import('../src/lightweight-office/utils/save-as-guard.ts')
  const { forgetFileGrant, getFileGrantId, registerFileGrant } = await import('../src/platform/grants.ts')
  const { useEditorStore } = await import('../src/stores/editor.store.ts')
  const { t: translate } = await import('../src/lib/i18n/translate.ts')

  const origFiles = { ...desktopApi.files }
  const origDocs = { ...desktopApi.documents }

  let confirmResponse = false
  const confirmCalls = []
  let nextSaveAsPath = null
  let failReadForPath = null

  env.window.confirm = (message) => {
    confirmCalls.push(String(message ?? ''))
    return confirmResponse
  }

  desktopApi.files.stat = async (p) => statRealFile(p)
  desktopApi.files.selectSaveFile = async () => (
    nextSaveAsPath ? { path: nextSaveAsPath, name: path.basename(nextSaveAsPath), grantId: 'tmp' } : null
  )
  desktopApi.documents.readFile = async (p) => {
    if (failReadForPath && p === failReadForPath) {
      throw new Error('simulated code read failure')
    }
    return new Uint8Array(fs.readFileSync(p))
  }
  desktopApi.documents.saveText = async (p, content) => {
    fs.writeFileSync(p, content, 'utf8')
    return { success: true }
  }

  try {
    invalidatePreparedFileCache()
    clearCachedCodeModels()
    mockModels.clear()

    const codeFile = path.join(tmpDir, 'app.ts')
    const codeCopy = path.join(tmpDir, 'app-copy.ts')
    const nonUtf8File = path.join(tmpDir, 'legacy.ts')
    fs.writeFileSync(codeFile, 'export const v = 1\n', 'utf8')
    fs.writeFileSync(nonUtf8File, Buffer.from([0xff, 0xfe, 0x80, 0x81]))

    let registeredSave = null
    let dirtyCount = 0
    let saveSuccessCount = 0
    let lastSavedPath = undefined
    let codeReadyCount = 0
    const container = document.getElementById('root')
    const root = createRoot(container)

    const mountCode = async (filePath) => {
      await act(async () => {
        root.render(createElement(CodeEditor, {
          filePath,
          onReady: () => { codeReadyCount += 1 },
          onDirty: () => { dirtyCount += 1 },
          onSaveSuccess: (savedPath) => {
            saveSuccessCount += 1
            lastSavedPath = savedPath
          },
          onRegisterSave: (fn) => { registeredSave = fn },
        }))
        await flushTicks()
      })
    }

    await mountCode(codeFile)
    assert.ok(codeReadyCount >= 1, 'CodeEditor should finish mounting and call onReady')
    const model = mockModels.get(`file://${codeFile}`)
    assert.ok(model, 'Monaco model should be created for codeFile')
    assert.ok(registeredSave, 'CodeEditor should register saveCurrent')

    // Case 1: Two consecutive saves without external changes -> no conflict prompt.
    model.setValue('export const v = 2\n')
    await act(async () => { await registeredSave() })
    assert.equal(confirmCalls.length, 0)
    assert.equal(fs.readFileSync(codeFile, 'utf8'), 'export const v = 2\n')

    model.setValue('export const v = 3\n')
    await act(async () => { await registeredSave() })
    assert.equal(confirmCalls.length, 0, 'Consecutive CodeEditor save must not false-prompt')
    assert.equal(fs.readFileSync(codeFile, 'utf8'), 'export const v = 3\n')

    // Case 2: External change + Save As -> writes to new path, leaves original untouched, passes writePath to onSaveSuccess.
    model.setValue('export const v = 4 // local\n')
    writeExternalFile(codeFile, 'export const v = 99 // external\n')
    confirmResponse = false
    nextSaveAsPath = codeCopy
    await act(async () => { await registeredSave() })
    assert.equal(confirmCalls.length, 1, 'CodeEditor must call checkSaveConflict on external change')
    assert.equal(fs.readFileSync(codeFile, 'utf8'), 'export const v = 99 // external\n')
    assert.equal(fs.readFileSync(codeCopy, 'utf8'), 'export const v = 4 // local\n')
    assert.equal(lastSavedPath, codeCopy, 'CodeEditor Save As must pass writePath to onSaveSuccess')

    // Case 3: Reload failure keeps dirty state & model intact; successful reload loads disk & clears dirty without re-triggering onDirty.
    await mountCode(codeFile)
    const reloadedModel = mockModels.get(`file://${codeFile}`)
    reloadedModel.setValue('export const v = 5 // local-dirty\n')
    writeExternalFile(codeFile, 'export const v = 100 // external-v2\n', 10_000)
    confirmResponse = true
    failReadForPath = codeFile
    const saveSuccessBeforeFail = saveSuccessCount
    await assert.rejects(
      async () => { await act(async () => { await registeredSave() }) },
      /simulated code read failure/,
    )
    assert.equal(saveSuccessCount, saveSuccessBeforeFail, 'Failed reload must not clear dirty state')
    assert.equal(reloadedModel.getValue(), 'export const v = 5 // local-dirty\n')

    failReadForPath = null
    const dirtyBeforeReload = dirtyCount
    await act(async () => { await registeredSave() })
    assert.equal(saveSuccessCount, saveSuccessBeforeFail + 1, 'Successful reload must call onSaveSuccess')
    assert.equal(dirtyCount, dirtyBeforeReload, 'Reloading model content must not re-fire onDirty')
    assert.equal(reloadedModel.getValue(), 'export const v = 100 // external-v2\n')

    // Case 4: Post-save stat failure clears baseline to null without failing save.
    reloadedModel.setValue('export const v = 101\n')
    let codeStatCount = 0
    desktopApi.files.stat = async (p) => {
      codeStatCount += 1
      if (p === codeFile && codeStatCount === 2) {
        throw new Error('simulated post-save stat failure')
      }
      return statRealFile(p)
    }
    await act(async () => { await registeredSave() })
    assert.equal(fs.readFileSync(codeFile, 'utf8'), 'export const v = 101\n')

    desktopApi.files.stat = async (p) => statRealFile(p)
    const confirmsBeforeNull = confirmCalls.length
    writeExternalFile(codeFile, 'export const v = 102 // external\n', 15_000)
    reloadedModel.setValue('export const v = 103\n')
    await act(async () => { await registeredSave() })
    assert.equal(confirmCalls.length, confirmsBeforeNull, 'Cleared baseline (null) must skip conflict prompt')

    // Case 5: Non-UTF-8 fail-closed protection stays intact.
    await mountCode(nonUtf8File)
    const confirmsBeforeNonUtf8 = confirmCalls.length
    await assert.rejects(
      async () => { await act(async () => { await registeredSave() }) },
      /non-UTF-8/,
      'Non-UTF-8 file must fail closed before conflict check or save',
    )
    assert.equal(confirmCalls.length, confirmsBeforeNonUtf8)
    assert.deepEqual(fs.readFileSync(nonUtf8File), Buffer.from([0xff, 0xfe, 0x80, 0x81]))

    await act(async () => { root.unmount() })

    // Fresh mount for Cases 6-9 so status banner starts clean.
    const freshRoot = createRoot(container)
    const mountFreshCode = async (filePath) => {
      await act(async () => {
        freshRoot.render(createElement(CodeEditor, {
          filePath,
          onReady: () => { codeReadyCount += 1 },
          onDirty: () => { dirtyCount += 1 },
          onSaveSuccess: (savedPath) => {
            saveSuccessCount += 1
            lastSavedPath = savedPath
          },
          onRegisterSave: (fn) => { registeredSave = fn },
        }))
        await flushTicks()
      })
    }

    const serialFile = path.join(tmpDir, 'serial.ts')
    const otherFile = path.join(tmpDir, 'other.ts')
    const midWriteCopy = path.join(tmpDir, 'serial-midwrite-copy.ts')
    const afterCancelCopy = path.join(tmpDir, 'serial-after-cancel.ts')
    fs.writeFileSync(serialFile, 'export const s = 1\n', 'utf8')
    fs.writeFileSync(otherFile, 'export const other = 1\n', 'utf8')
    useEditorStore.getState().setCurrentFile(serialFile, path.basename(serialFile))
    await mountFreshCode(serialFile)
    const serialModel = mockModels.get(`file://${serialFile}`)
    assert.ok(serialModel, 'Monaco model should be created for serialFile')

    // Case 6: Overlapping concurrent saves are serialized so older writes cannot overwrite newer content.
    let activeWrites = 0
    let maxConcurrentWrites = 0
    const writeHistory = []
    let releaseFirstWrite = null
    let firstWriteStarted = null
    const firstWriteStartedPromise = new Promise((resolve) => { firstWriteStarted = resolve })
    let holdNextWrite = true

    desktopApi.documents.saveText = async (p, content) => {
      activeWrites += 1
      maxConcurrentWrites = Math.max(maxConcurrentWrites, activeWrites)
      writeHistory.push({ path: p, content })
      if (holdNextWrite) {
        holdNextWrite = false
        firstWriteStarted()
        await new Promise((resolve) => { releaseFirstWrite = resolve })
      }
      fs.writeFileSync(p, content, 'utf8')
      activeWrites -= 1
      return { success: true }
    }

    const confirmsBeforeSerial = confirmCalls.length
    const saveSuccessBeforeSerial = saveSuccessCount
    serialModel.setValue('export const s = 2 // first\n')
    const save1 = registeredSave()
    await firstWriteStartedPromise
    serialModel.setValue('export const s = 3 // second\n')
    const save2 = registeredSave()
    await flushTicks()
    assert.equal(writeHistory.length, 1, 'Second save must wait in saveChainRef until first write finishes')
    releaseFirstWrite()
    await act(async () => { await Promise.all([save1, save2]) })

    assert.equal(maxConcurrentWrites, 1, 'CodeEditor saves must never overlap')
    assert.equal(writeHistory.length, 2, 'Both queued saves should execute in order')
    assert.equal(fs.readFileSync(serialFile, 'utf8'), 'export const s = 3 // second\n', 'Final disk content must be the newer save')
    assert.equal(confirmCalls.length, confirmsBeforeSerial, 'Serialized consecutive saves must not trigger false conflict prompts')
    assert.equal(saveSuccessCount, saveSuccessBeforeSerial + 1, 'Only the final non-superseded save should report onSaveSuccess')

    // Case 7: Mid-write edits during conflict Save As stay dirty, do not switch file, and preserve original baseline.
    writeExternalFile(serialFile, 'export const s = 99 // external-conflict\n', 20_000)
    serialModel.setValue('export const s = 200 // before-save-as-write\n')
    confirmResponse = false
    nextSaveAsPath = midWriteCopy
    useEditorStore.getState().setCurrentFile(serialFile, path.basename(serialFile))

    let releaseMidWrite = null
    let midWriteStarted = null
    const midWriteStartedPromise = new Promise((resolve) => { midWriteStarted = resolve })
    desktopApi.documents.saveText = async (p, content) => {
      if (p === midWriteCopy) {
        midWriteStarted()
        await new Promise((resolve) => { releaseMidWrite = resolve })
      }
      fs.writeFileSync(p, content, 'utf8')
      return { success: true }
    }

    const saveSuccessBeforeMidWrite = saveSuccessCount
    const dirtyBeforeMidWrite = dirtyCount
    const midWriteSavePromise = registeredSave()
    await midWriteStartedPromise
    // Edit the model while Save As write is still in flight.
    serialModel.setValue('export const s = 201 // mid-write-edit\n')
    releaseMidWrite()
    await act(async () => { await midWriteSavePromise })

    assert.equal(fs.readFileSync(midWriteCopy, 'utf8'), 'export const s = 200 // before-save-as-write\n')
    assert.equal(fs.readFileSync(serialFile, 'utf8'), 'export const s = 99 // external-conflict\n')
    assert.equal(saveSuccessCount, saveSuccessBeforeMidWrite, 'Mid-write edit during Save As must not call onSaveSuccess')
    assert.equal(useEditorStore.getState().currentFile, serialFile, 'Mid-write edit during Save As must not switch currentFile')
    assert.ok(dirtyCount > dirtyBeforeMidWrite, 'Mid-write edit during Save As must report dirty')
    assert.equal(serialModel.getValue(), 'export const s = 201 // mid-write-edit\n', 'Mid-write edit must remain in the Monaco model')

    // Case 8: Cancelling Save As rejects without flashing error status banner, and does not block subsequent saves.
    // Note: original baseline was preserved in Case 7, so saving again must still detect the conflict on serialFile.
    desktopApi.documents.saveText = async (p, content) => {
      fs.writeFileSync(p, content, 'utf8')
      return { success: true }
    }
    const confirmsBeforeCancel = confirmCalls.length
    const errorBannerText = translate('recentFiles.errorOperationFailed')
    assert.ok(!container.textContent.includes(errorBannerText), 'Status bar should start without error banner')
    confirmResponse = false
    nextSaveAsPath = null
    await assert.rejects(
      async () => { await act(async () => { await registeredSave() }) },
      new RegExp(translate('errors.cancelled').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')),
      'Cancelled Save As must reject so close-save guard keeps dirty tab open',
    )
    assert.equal(confirmCalls.length, confirmsBeforeCancel + 1, 'Preserved baseline must still detect external conflict on original file')
    assert.ok(!container.textContent.includes(errorBannerText), 'Cancelled Save As must not flash error status banner')

    // Subsequent save after cancellation must still run through saveChainRef.
    nextSaveAsPath = afterCancelCopy
    await act(async () => { await registeredSave() })
    assert.equal(fs.readFileSync(afterCancelCopy, 'utf8'), 'export const s = 201 // mid-write-edit\n')
    assert.equal(lastSavedPath, afterCancelCopy)
    assert.equal(useEditorStore.getState().currentFile, afterCancelCopy)

    // Case 9: A queued save exits cleanly without writing if the editor switches files before it runs.
    await mountFreshCode(serialFile)
    const switchModel = mockModels.get(`file://${serialFile}`)
    let switchWrites = 0
    let releaseSwitchWrite = null
    let switchWriteStarted = null
    const switchWriteStartedPromise = new Promise((resolve) => { switchWriteStarted = resolve })
    desktopApi.documents.saveText = async (p, content) => {
      switchWrites += 1
      if (switchWrites === 1) {
        switchWriteStarted()
        await new Promise((resolve) => { releaseSwitchWrite = resolve })
      }
      fs.writeFileSync(p, content, 'utf8')
      return { success: true }
    }
    switchModel.setValue('export const s = 300 // before-switch\n')
    const switchSave1 = registeredSave()
    await switchWriteStartedPromise
    const switchSave2 = registeredSave()
    await mountFreshCode(otherFile)
    const saveSuccessBeforeRelease = saveSuccessCount
    releaseSwitchWrite()
    await act(async () => { await Promise.all([switchSave1, switchSave2]) })
    assert.equal(switchWrites, 1, 'Queued save must skip writing after switching to another file')
    assert.equal(saveSuccessCount, saveSuccessBeforeRelease, 'Stale saves must not call onSaveSuccess for the new file')
    assert.equal(fs.readFileSync(otherFile, 'utf8'), 'export const other = 1\n')

    await act(async () => { freshRoot.unmount() })

    // Cases 10-12: Direct Save As (saveAsCurrent) with and without in-flight edits.
    const saveAsSource = path.join(tmpDir, 'save-as-source.ts')
    const saveAsTargetInflight = path.join(tmpDir, 'save-as-inflight.ts')
    const saveAsTargetClean = path.join(tmpDir, 'save-as-clean.ts')
    fs.writeFileSync(saveAsSource, 'export const a = 0\n', 'utf8')
    registerFileGrant({ path: saveAsSource, grantId: 'grant-source' }, 'document')

    let shellTabs = [
      { id: 'tab-save-as', path: saveAsSource, name: path.basename(saveAsSource), kind: 'code', dirty: false },
    ]
    const shellDraftRevisions = new Map()
    useEditorStore.getState().setCurrentFile(saveAsSource, path.basename(saveAsSource))
    useEditorStore.getState().setIsDirty(false)

    function SaveAsShellHarness() {
      const currentFile = useEditorStore((state) => state.currentFile)
      const setIsDirty = useEditorStore((state) => state.setIsDirty)
      const handleDirty = () => {
        if (!currentFile) return
        shellTabs = shellTabs.map((tab) => (
          tab.path === currentFile ? { ...tab, dirty: true } : tab
        ))
        if (useEditorStore.getState().currentFile === currentFile) {
          setIsDirty(true)
        }
      }
      const handleSaveSuccess = (savedPath) => {
        if (savedPath && currentFile && savedPath !== currentFile) {
          const transition = applySaveAsTabTransition({
            tabs: shellTabs,
            currentFile,
            savedPath,
            draftRevisions: shellDraftRevisions,
          })
          shellTabs = transition.tabs
          setIsDirty(false)
          return
        }
        shellTabs = shellTabs.map((tab) => (
          tab.path === currentFile ? { ...tab, dirty: false } : tab
        ))
        setIsDirty(false)
      }
      if (!currentFile) return null
      return createElement(CodeEditor, {
        filePath: currentFile,
        onReady: () => { codeReadyCount += 1 },
        onDirty: handleDirty,
        onSaveSuccess: handleSaveSuccess,
        onRegisterSave: (fn) => { registeredSave = fn },
      })
    }

    const saveAsRoot = createRoot(container)
    await act(async () => {
      saveAsRoot.render(createElement(SaveAsShellHarness))
      await flushTicks()
    })

    const sourceModel = mockModels.get(`file://${saveAsSource}`)
    assert.ok(sourceModel, 'Monaco model should be created for saveAsSource')

    desktopApi.files.selectSaveFile = async () => {
      if (!nextSaveAsPath) return null
      const grantId = nextSaveAsPath === saveAsSource ? 'grant-source' : 'grant-target'
      registerFileGrant({ path: nextSaveAsPath, grantId }, 'document')
      return { path: nextSaveAsPath, name: path.basename(nextSaveAsPath), grantId }
    }

    // Case 10: In-flight edit during Save As to a different path keeps currentFile=A, dirty=true, latest model text, and releases target grant B.
    await act(async () => {
      sourceModel.setValue('export const a = 1 // snapshot\n')
      await flushTicks(2)
    })
    assert.equal(shellTabs[0].dirty, true)
    assert.equal(useEditorStore.getState().isDirty, true)

    nextSaveAsPath = saveAsTargetInflight
    let releaseSaveAsWrite = null
    let saveAsWriteStarted = null
    const saveAsWriteStartedPromise = new Promise((resolve) => { saveAsWriteStarted = resolve })
    desktopApi.documents.saveText = async (p, content) => {
      if (p === saveAsTargetInflight) {
        saveAsWriteStarted()
        await new Promise((resolve) => { releaseSaveAsWrite = resolve })
      }
      fs.writeFileSync(p, content, 'utf8')
      return { success: true }
    }

    let saveAsError = null
    assert.equal(executeActiveEditorSaveAs((err) => { saveAsError = err }), true, 'Active CodeEditor should handle saveAs')
    await saveAsWriteStartedPromise
    // User continues typing while Save As write to B is still in flight.
    await act(async () => {
      sourceModel.setValue('export const a = 2 // inflight-edit\n')
      await flushTicks(2)
    })
    releaseSaveAsWrite()
    await act(async () => { await flushTicks(8) })

    assert.equal(saveAsError, null, 'Save As with in-flight edits should not reject')
    assert.equal(fs.readFileSync(saveAsTargetInflight, 'utf8'), 'export const a = 1 // snapshot\n', 'Target B must contain the snapshot written at Save As time')
    assert.equal(fs.readFileSync(saveAsSource, 'utf8'), 'export const a = 0\n', 'Source A on disk must remain untouched')
    assert.equal(useEditorStore.getState().currentFile, saveAsSource, 'In-flight edit during Save As must keep currentFile on A')
    assert.equal(useEditorStore.getState().isDirty, true, 'Store isDirty must remain true after in-flight Save As edit')
    assert.equal(shellTabs[0].path, saveAsSource, 'Tab must remain bound to source A')
    assert.equal(shellTabs[0].dirty, true, 'Tab must remain dirty after in-flight Save As edit')
    assert.equal(sourceModel.getValue(), 'export const a = 2 // inflight-edit\n', 'In-flight edits must be preserved in Monaco model')
    assert.equal(getFileGrantId(saveAsTargetInflight), undefined, 'Unused target document grant B must be released')
    assert.equal(getFileGrantId(saveAsSource), 'grant-source', 'Source document grant A must remain intact')
    assert.ok(
      container.textContent.includes(translate('codeEditor.saveAsKeptEdits', { name: path.basename(saveAsTargetInflight) })),
      'Status bar must notify user that snapshot was saved and newer edits were kept',
    )

    // Case 11: Clean Save As to a different path switches tab & store to C and clears dirty.
    desktopApi.documents.saveText = async (p, content) => {
      fs.writeFileSync(p, content, 'utf8')
      return { success: true }
    }
    nextSaveAsPath = saveAsTargetClean
    assert.equal(executeActiveEditorSaveAs((err) => { saveAsError = err }), true)
    await act(async () => { await flushTicks(8) })

    assert.equal(saveAsError, null, 'Clean Save As should not reject')
    assert.equal(fs.readFileSync(saveAsTargetClean, 'utf8'), 'export const a = 2 // inflight-edit\n')
    assert.equal(useEditorStore.getState().currentFile, saveAsTargetClean, 'Clean Save As must switch currentFile to target C')
    assert.equal(useEditorStore.getState().isDirty, false, 'Clean Save As must clear store isDirty')
    assert.equal(shellTabs[0].path, saveAsTargetClean, 'Clean Save As must switch tab path to target C')
    assert.equal(shellTabs[0].dirty, false, 'Clean Save As must clear tab dirty state')
    assert.equal(getFileGrantId(saveAsTargetClean), 'grant-target', 'Active target grant C must remain registered')

    // Case 12: Same-path Save As preserves existing clean save behavior.
    const cleanModel = mockModels.get(`file://${saveAsTargetClean}`)
    assert.ok(cleanModel, 'Monaco model should exist for saveAsTargetClean')
    await act(async () => {
      cleanModel.setValue('export const a = 3 // same-path\n')
      await flushTicks(2)
    })
    assert.equal(shellTabs[0].dirty, true)
    assert.equal(useEditorStore.getState().isDirty, true)
    nextSaveAsPath = saveAsTargetClean
    assert.equal(executeActiveEditorSaveAs((err) => { saveAsError = err }), true)
    await act(async () => { await flushTicks(8) })

    assert.equal(saveAsError, null)
    assert.equal(fs.readFileSync(saveAsTargetClean, 'utf8'), 'export const a = 3 // same-path\n')
    assert.equal(useEditorStore.getState().currentFile, saveAsTargetClean)
    assert.equal(useEditorStore.getState().isDirty, false)
    assert.equal(shellTabs[0].dirty, false)

    await act(async () => { saveAsRoot.unmount() })
    forgetFileGrant(saveAsSource)
    forgetFileGrant(saveAsTargetInflight)
    forgetFileGrant(saveAsTargetClean)
  } finally {
    Object.assign(desktopApi.files, origFiles)
    Object.assign(desktopApi.documents, origDocs)
    mockModels.clear()
    env.cleanup()
  }
}

async function testPresentationSaveConflict(tmpDir) {
  const env = createDomEnv()
  const { desktopApi } = await import('../src/platform/index.ts')
  const { invalidatePreparedFileCache } = await import('../src/lightweight-office/utils/file-io.ts')
  const { PresentationFileSession } = await import('../src/lightweight-office/utils/presentation-file-session.ts')
  const { usePresentationFileActions } = await import('../src/lightweight-office/editors/use-presentation-file-actions.ts')
  const { act, createElement } = await import('react')
  const { createRoot } = await import('react-dom/client')

  const origFiles = { ...desktopApi.files }
  const origDocs = { ...desktopApi.documents }

  let confirmResponse = false
  const confirmCalls = []
  let nextSaveAsPath = null
  let failPrepareForPath = null

  env.window.confirm = (message) => {
    confirmCalls.push(String(message ?? ''))
    return confirmResponse
  }

  desktopApi.files.stat = async (p) => statRealFile(p)
  desktopApi.files.getGrantId = () => 'granted'
  desktopApi.files.selectSaveFile = async () => (
    nextSaveAsPath ? { path: nextSaveAsPath, name: path.basename(nextSaveAsPath), grantId: 'tmp' } : null
  )
  desktopApi.documents.saveBinary = async (p, data) => {
    fs.writeFileSync(p, data instanceof Uint8Array ? data : new Uint8Array(data))
    return { success: true }
  }
  desktopApi.documents.preparePresentation = async (p) => {
    if (failPrepareForPath && p === failPrepareForPath) {
      throw new Error('simulated presentation reload failure')
    }
    return {
      data: new Uint8Array(fs.readFileSync(p)),
      encoding: 'binary',
      convertedFromLegacy: false,
      converter: null,
      normalizedWmfCount: 0,
    }
  }

  try {
    invalidatePreparedFileCache()
    const deckFile = path.join(tmpDir, 'deck.pptx')
    const deckCopy = path.join(tmpDir, 'deck-copy.pptx')
    fs.writeFileSync(deckFile, Uint8Array.from([1, 2, 3, 4]))

    const session = new PresentationFileSession(deckFile)
    session.open()
    session.bytes = Uint8Array.from([10, 20, 30]).buffer
    const initialStat = statRealFile(deckFile)
    session.baselineStat = { size: initialStat.size, modifiedAt: initialStat.modifiedAt }

    let registeredSave = null
    let saveSuccessCount = 0
    let contentChangedCount = 0

    function Harness() {
      usePresentationFileActions({
        file: session,
        adoptEditedSlide: () => {},
        contentChanged: () => { contentChangedCount += 1 },
        onSaveSuccess: () => { saveSuccessCount += 1 },
        onRegisterSave: (fn) => { registeredSave = fn },
      })
      return null
    }

    const container = document.getElementById('root')
    const root = createRoot(container)
    await act(async () => {
      root.render(createElement(Harness))
      await flushTicks(2)
    })
    assert.ok(registeredSave, 'usePresentationFileActions should register save handler')

    // Case 1: Two consecutive saves without external changes -> no conflict prompt.
    await act(async () => { await registeredSave() })
    assert.equal(confirmCalls.length, 0)
    assert.deepEqual(new Uint8Array(fs.readFileSync(deckFile)), Uint8Array.from([10, 20, 30]))

    session.bytes = Uint8Array.from([11, 22, 33, 44]).buffer
    await act(async () => { await registeredSave() })
    assert.equal(confirmCalls.length, 0, 'Consecutive presentation save must not false-prompt after baseline refresh')
    assert.deepEqual(new Uint8Array(fs.readFileSync(deckFile)), Uint8Array.from([11, 22, 33, 44]))

    // Case 2: External modification + Save As -> writes to new path, leaves original untouched.
    session.bytes = Uint8Array.from([55, 66]).buffer
    writeExternalFile(deckFile, Uint8Array.from([99, 98, 97, 96, 95]))
    confirmResponse = false
    nextSaveAsPath = deckCopy
    await act(async () => { await registeredSave() })
    assert.equal(confirmCalls.length, 1, 'Presentation save must trigger checkSaveConflict on external modification')
    assert.deepEqual(new Uint8Array(fs.readFileSync(deckFile)), Uint8Array.from([99, 98, 97, 96, 95]))
    assert.deepEqual(new Uint8Array(fs.readFileSync(deckCopy)), Uint8Array.from([55, 66]))

    // Case 3: Reload failure preserves session.bytes and dirty state; successful Reload updates bytes and clears dirty.
    const reloadSession = new PresentationFileSession(deckFile)
    reloadSession.open()
    const statBeforeEdit = statRealFile(deckFile)
    reloadSession.baselineStat = { size: statBeforeEdit.size, modifiedAt: statBeforeEdit.modifiedAt }
    reloadSession.bytes = Uint8Array.from([7, 8, 9]).buffer

    function ReloadHarness() {
      usePresentationFileActions({
        file: reloadSession,
        adoptEditedSlide: () => {},
        contentChanged: () => { contentChangedCount += 1 },
        onSaveSuccess: () => { saveSuccessCount += 1 },
        onRegisterSave: (fn) => { registeredSave = fn },
      })
      return null
    }
    await act(async () => {
      root.render(createElement(ReloadHarness))
      await flushTicks(2)
    })

    writeExternalFile(deckFile, Uint8Array.from([42, 43, 44, 45, 46, 47]), 10_000)
    confirmResponse = true
    failPrepareForPath = deckFile
    const successBeforeFail = saveSuccessCount
    const changedBeforeFail = contentChangedCount
    await assert.rejects(
      async () => { await act(async () => { await registeredSave() }) },
      /simulated presentation reload failure/,
    )
    assert.equal(saveSuccessCount, successBeforeFail, 'Failed presentation reload must not clear dirty state')
    assert.equal(contentChangedCount, changedBeforeFail)
    assert.deepEqual(new Uint8Array(reloadSession.bytes), Uint8Array.from([7, 8, 9]))

    failPrepareForPath = null
    await act(async () => { await registeredSave() })
    assert.equal(saveSuccessCount, successBeforeFail + 1, 'Successful presentation reload must clear dirty state')
    assert.equal(contentChangedCount, changedBeforeFail + 1, 'Successful presentation reload must trigger contentChanged')
    assert.deepEqual(new Uint8Array(reloadSession.bytes), Uint8Array.from([42, 43, 44, 45, 46, 47]))

    // Case 4: Post-save stat failure clears baselineStat to null without failing save.
    let presStatCount = 0
    desktopApi.files.stat = async (p) => {
      presStatCount += 1
      if (p === deckFile && presStatCount === 2) {
        throw new Error('simulated post-save stat failure')
      }
      return statRealFile(p)
    }
    reloadSession.bytes = Uint8Array.from([1, 3, 5]).buffer
    await act(async () => { await registeredSave() })
    assert.equal(reloadSession.baselineStat, null, 'Post-save stat failure must clear baselineStat to null')
    assert.deepEqual(new Uint8Array(fs.readFileSync(deckFile)), Uint8Array.from([1, 3, 5]))

    session.close()
    reloadSession.close()
    await act(async () => { root.unmount() })
  } finally {
    Object.assign(desktopApi.files, origFiles)
    Object.assign(desktopApi.documents, origDocs)
    env.cleanup()
  }
}

async function main() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wae-save-conflict-'))
  try {
    await testTextEditorSaveConflict(tmpDir)
    await testCodeEditorSaveConflict(tmpDir)
    await testPresentationSaveConflict(tmpDir)
    console.log('PASS  TextEditor, CodeEditor, and PresentationViewer save-conflict detection, reload, Save As, and baseline refresh')
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
}

main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
