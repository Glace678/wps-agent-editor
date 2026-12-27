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
  if (request === 'monaco-editor') {
    return mockMonacoModule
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
    MutationObserver: dom.window.MutationObserver,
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

    // Case 5: Legacy .ppt/.odp with an existing sibling .pptx skips false conflict prompt and routes through Save As.
    desktopApi.files.stat = async (p) => statRealFile(p)
    for (const legacyExt of ['ppt', 'odp']) {
      const legacyFile = path.join(tmpDir, `legacy-deck-${legacyExt}.${legacyExt}`)
      const siblingPptx = path.join(tmpDir, `legacy-deck-${legacyExt}.pptx`)
      const promotedPptx = path.join(tmpDir, `legacy-deck-${legacyExt}-saved.pptx`)
      fs.writeFileSync(legacyFile, Uint8Array.from([1, 2, 3]))
      fs.writeFileSync(siblingPptx, Uint8Array.from([9, 9, 9, 9, 9, 9, 9, 9]))

      const legacySession = new PresentationFileSession(legacyFile)
      legacySession.open()
      legacySession.bytes = Uint8Array.from([55, 66, 77]).buffer
      const legacyStat = statRealFile(legacyFile)
      legacySession.baselineStat = { size: legacyStat.size, modifiedAt: legacyStat.modifiedAt }

      let legacySave = null
      const savedPaths = []
      function LegacyHarness() {
        usePresentationFileActions({
          file: legacySession,
          adoptEditedSlide: () => {},
          contentChanged: () => {},
          onSaveSuccess: (savedPath) => { savedPaths.push(savedPath) },
          onRegisterSave: (fn) => { legacySave = fn },
        })
        return null
      }

      await act(async () => {
        root.render(createElement(LegacyHarness))
        await flushTicks(2)
      })

      const confirmsBefore = confirmCalls.length
      nextSaveAsPath = promotedPptx
      await act(async () => { await legacySave() })
      assert.equal(
        confirmCalls.length,
        confirmsBefore,
        `Legacy .${legacyExt} with sibling .pptx must not trigger a false external conflict prompt`,
      )
      assert.deepEqual(
        new Uint8Array(fs.readFileSync(siblingPptx)),
        Uint8Array.from([9, 9, 9, 9, 9, 9, 9, 9]),
        `Sibling .pptx must not be overwritten when saving legacy .${legacyExt}`,
      )
      assert.deepEqual(new Uint8Array(fs.readFileSync(promotedPptx)), Uint8Array.from([55, 66, 77]))
      assert.deepEqual(savedPaths, [promotedPptx])
      legacySession.close()
    }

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
