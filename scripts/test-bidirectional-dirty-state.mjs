/**
 * Integration & structural tests for bidirectional onDirtyChange(dirty) across
 * LightweightDocumentEditor shell, TextEditor, CodeEditor (useMonacoDocument),
 * ExcelEditor, WordEditor, and PresentationViewer (usePresentationFileActions).
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import Module from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { JSDOM } from 'jsdom'

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

// ---------------------------------------------------------------------------
// 1. Minimal Monaco mock implementing getAlternativeVersionId() undo/redo
// ---------------------------------------------------------------------------

const mockModels = new Map()

function makeMockModel(uriStr, initialValue, language = 'typescript') {
  const undoStack = []
  const redoStack = []
  let nextAltVersionId = 2
  const model = {
    uri: { toString: () => uriStr },
    value: initialValue,
    altVersionId: 1,
    language,
    disposed: false,
    listeners: new Set(),
    isDisposed() { return this.disposed },
    dispose() {
      this.disposed = true
      mockModels.delete(uriStr)
    },
    getValue() { return this.value },
    getAlternativeVersionId() { return this.altVersionId },
    applyEdit(nextValue) {
      undoStack.push({ value: this.value, altVersionId: this.altVersionId })
      redoStack.length = 0
      this.value = nextValue
      this.altVersionId = nextAltVersionId++
      for (const listener of this.listeners) listener()
    },
    undo() {
      const prev = undoStack.pop()
      if (!prev) return
      redoStack.push({ value: this.value, altVersionId: this.altVersionId })
      this.value = prev.value
      this.altVersionId = prev.altVersionId
      for (const listener of this.listeners) listener()
    },
    redo() {
      const next = redoStack.pop()
      if (!next) return
      undoStack.push({ value: this.value, altVersionId: this.altVersionId })
      this.value = next.value
      this.altVersionId = next.altVersionId
      for (const listener of this.listeners) listener()
    },
    setValue(next) {
      undoStack.length = 0
      redoStack.length = 0
      this.value = next
      this.altVersionId = nextAltVersionId++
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

async function flushTicks(count = 6) {
  for (let i = 0; i < count; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

// ---------------------------------------------------------------------------
// 2. Shell & Excel source-contract assertions
// ---------------------------------------------------------------------------

function testShellAndExcelContracts() {
  const shellSrc = fs.readFileSync(
    path.join(rootDir, 'src/lightweight-office/LightweightDocumentEditor.tsx'),
    'utf8',
  )
  const excelSrc = fs.readFileSync(
    path.join(rootDir, 'src/lightweight-office/editors/ExcelEditor.tsx'),
    'utf8',
  )

  // Shell passes onDirtyChange={updateDirty} to all 6 child editors
  const matches = shellSrc.match(/onDirtyChange=\{updateDirty\}/g) ?? []
  assert.equal(matches.length, 6, 'LightweightDocumentEditor must pass onDirtyChange={updateDirty} to all 6 child editors')
  assert.match(shellSrc, /probeDocumentDirty\(path\)/, 'syncActiveDirty must use bidirectional probeDocumentDirty')

  // Excel removes permanent dirtyReportedRef short-circuits
  assert.doesNotMatch(
    excelSrc,
    /if \(suppressDirtyRef\.current \|\| dirtyReportedRef\.current\) return/,
    'Excel scheduleDirtyCheck must not short-circuit when dirtyReportedRef is true',
  )
  assert.doesNotMatch(
    excelSrc,
    /registerDocumentDirtyProbe\(filePath,\s*\(\)\s*=>\s*\{\s*if \(dirtyReportedRef\.current\) return true/,
    'Excel registerDocumentDirtyProbe must not short-circuit on dirtyReportedRef',
  )
  assert.doesNotMatch(
    excelSrc,
    /documentBridge\.markUserEdit\(\)\s*\}\s*if \(dirtyReportedRef\.current\) return/,
    'Excel handleChange must not short-circuit when dirtyReportedRef is true',
  )
  assert.match(excelSrc, /onDirtyChangeRef\.current\(nextDirty\)/, 'Excel must report bidirectional nextDirty')

  // PresentationViewer destructures onDirtyChange and forwards it to usePresentationFileActions
  const presentationViewerSrc = fs.readFileSync(
    path.join(rootDir, 'src/lightweight-office/editors/PresentationViewer.tsx'),
    'utf8',
  )
  const presentationActionsSrc = fs.readFileSync(
    path.join(rootDir, 'src/lightweight-office/editors/use-presentation-file-actions.ts'),
    'utf8',
  )
  const viewerDestructureMatch = presentationViewerSrc.match(
    /export function PresentationViewer\(\{([\s\S]*?)\}: PresentationViewerProps\)/,
  )
  assert.ok(viewerDestructureMatch, 'PresentationViewer must destructure PresentationViewerProps')
  assert.match(
    viewerDestructureMatch[1],
    /\bonDirtyChange\b/,
    'PresentationViewer must destructure onDirtyChange',
  )
  const actionsCallMatch = presentationViewerSrc.match(
    /usePresentationFileActions\(\{([\s\S]*?)\}\)/,
  )
  assert.ok(actionsCallMatch, 'PresentationViewer must call usePresentationFileActions')
  assert.match(
    actionsCallMatch[1],
    /\bonDirtyChange\b/,
    'PresentationViewer must forward onDirtyChange to usePresentationFileActions',
  )

  const syncDirtyMatch = presentationActionsSrc.match(
    /const syncDirtyState = useCallback\(\(\) => \{([\s\S]*?)\}, \[([\s\S]*?)\]\)/,
  )
  assert.ok(syncDirtyMatch, 'use-presentation-file-actions must define syncDirtyState')
  assert.match(
    syncDirtyMatch[1],
    /onDirtyChange\(file\.isDirty\)/,
    'syncDirtyState must report bidirectional file.isDirty via onDirtyChange',
  )
  assert.doesNotMatch(
    syncDirtyMatch[1],
    /\bonSaveSuccess\b/,
    'syncDirtyState must never call onSaveSuccess when returning to clean state',
  )
  assert.doesNotMatch(
    syncDirtyMatch[2],
    /\bonSaveSuccess\b/,
    'syncDirtyState dependency array must not depend on onSaveSuccess',
  )

  console.log('PASS  Shell, ExcelEditor, and PresentationViewer bidirectional dirty contracts')
}

// ---------------------------------------------------------------------------
// 3. Excel bidirectional fingerprint + dirty-probe behavior
// ---------------------------------------------------------------------------

async function testExcelBidirectionalDirtyBehavior() {
  const { fingerprintExcelSheets } = await import('../src/lightweight-office/utils/excel-dirty.ts')
  const { probeDocumentDirty, registerDocumentDirtyProbe } = await import('../src/stores/editor.store.ts')

  const baseSheet = [{
    name: 'Sheet1',
    id: 's1',
    order: 0,
    status: 1,
    celldata: [{ r: 0, c: 0, v: { v: 'Original', m: 'Original' } }],
  }]
  const editedSheet = [{
    name: 'Sheet1',
    id: 's1',
    order: 0,
    status: 1,
    celldata: [{ r: 0, c: 0, v: { v: 'Edited', m: 'Edited' } }],
  }]

  const baselineFp = fingerprintExcelSheets(baseSheet)
  let currentSheets = baseSheet
  let dirtyReported = false
  const dirtyEvents = []
  let tabDirty = false

  const onDirtyChange = (dirty) => {
    dirtyEvents.push(dirty)
    tabDirty = dirty
  }

  const runDebouncedCheck = () => {
    const nextFp = fingerprintExcelSheets(currentSheets)
    const nextDirty = !(nextFp === baselineFp)
    if (nextDirty === dirtyReported) return
    dirtyReported = nextDirty
    onDirtyChange(nextDirty)
  }

  const sheetPath = '/tmp/excel-bidirectional-test.xlsx'
  const unregister = registerDocumentDirtyProbe(sheetPath, () => {
    const nextDirty = fingerprintExcelSheets(currentSheets) !== baselineFp
    if (nextDirty !== dirtyReported) {
      dirtyReported = nextDirty
      onDirtyChange(nextDirty)
    }
    return nextDirty
  })

  try {
    // Unregistered path returns null from probeDocumentDirty
    assert.equal(probeDocumentDirty('/tmp/unregistered-path.txt'), null)

    // Edit -> dirty
    currentSheets = editedSheet
    runDebouncedCheck()
    assert.equal(dirtyReported, true)
    assert.equal(tabDirty, true)
    assert.equal(probeDocumentDirty(sheetPath), true)
    assert.deepEqual(dirtyEvents, [true])

    // Undo back to original -> clean
    currentSheets = baseSheet
    runDebouncedCheck()
    assert.equal(dirtyReported, false)
    assert.equal(tabDirty, false)
    assert.equal(probeDocumentDirty(sheetPath), false)
    assert.deepEqual(dirtyEvents, [true, false])

    // Redo -> dirty again (no one-way lock)
    currentSheets = editedSheet
    runDebouncedCheck()
    assert.equal(dirtyReported, true)
    assert.equal(tabDirty, true)
    assert.deepEqual(dirtyEvents, [true, false, true])

    // Undo immediately followed by close probe before debounce fires -> probe clears dirty
    currentSheets = baseSheet
    assert.equal(probeDocumentDirty(sheetPath), false)
    assert.equal(dirtyReported, false)
    assert.equal(tabDirty, false)
    assert.deepEqual(dirtyEvents, [true, false, true, false])
  } finally {
    unregister()
  }
  console.log('PASS  Excel bidirectional dirty fingerprint and probe behavior')
}

// ---------------------------------------------------------------------------
// 4. Real CodeEditor & TextEditor JSDOM integration tests
// ---------------------------------------------------------------------------

async function testCodeAndTextEditorsInDom() {
  const env = createDomEnv()
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wae-bidir-dirty-'))

  const { act, createElement } = await import('react')
  const { createRoot } = await import('react-dom/client')
  const { desktopApi } = await import('../src/platform/index.ts')
  const { invalidatePreparedFileCache } = await import('../src/lightweight-office/utils/file-io.ts')
  const { evictCachedCodeModel, getCachedCodeModelCount } = await import('../src/lightweight-office/editors/use-monaco-document.tsx')
  const { CodeEditor } = await import('../src/lightweight-office/editors/CodeEditor.tsx')
  const { TextEditor } = await import('../src/lightweight-office/editors/TextEditor.tsx')

  const origStat = desktopApi.files.stat
  const origReadFile = desktopApi.documents.readFile
  const origSaveText = desktopApi.documents.saveText
  const origGetRecent = desktopApi.files.getRecent

  desktopApi.files.stat = async (p) => statRealFile(p)
  desktopApi.files.getRecent = async () => []
  desktopApi.documents.readFile = async (p) => new Uint8Array(fs.readFileSync(p))
  desktopApi.documents.saveText = async (p, content) => {
    fs.writeFileSync(p, content, 'utf8')
    return { success: true }
  }

  try {
    invalidatePreparedFileCache()
    const container = document.getElementById('root')
    const root = createRoot(container)

    // --- 4A. CodeEditor: edit -> undo -> clean + clean model cached on unmount; save updates baseline ---
    const codeFile = path.join(tmpDir, 'sample.ts')
    fs.writeFileSync(codeFile, 'const x = 1\n', 'utf8')
    evictCachedCodeModel(codeFile)

    let tabDirty = false
    const codeDirtyEvents = []
    let registeredCodeSave = null

    await act(async () => {
      root.render(createElement(CodeEditor, {
        filePath: codeFile,
        onReady: () => {},
        onDirty: () => {
          codeDirtyEvents.push(true)
          tabDirty = true
        },
        onDirtyChange: (dirty) => {
          codeDirtyEvents.push(dirty)
          tabDirty = dirty
        },
        onSaveSuccess: () => {
          tabDirty = false
        },
        onRegisterSave: (fn) => { registeredCodeSave = fn },
      }))
      await flushTicks()
    })

    const codeModel = mockModels.get(`file://${codeFile}`)
    assert.ok(codeModel, 'CodeEditor should create a Monaco model')

    // Edit -> dirty
    await act(async () => {
      codeModel.applyEdit('const x = 2\n')
      await flushTicks(2)
    })
    assert.equal(tabDirty, true, 'CodeEditor edit must mark shell tab dirty')
    assert.deepEqual(codeDirtyEvents, [true])

    // Undo back to saved alternativeVersionId -> clean
    await act(async () => {
      codeModel.undo()
      await flushTicks(2)
    })
    assert.equal(tabDirty, false, 'CodeEditor undo to saved version must clear shell tab dirty')
    assert.deepEqual(codeDirtyEvents, [true, false])

    // Unmount while clean after undo -> model should be cached (not disposed!)
    await act(async () => {
      root.render(null)
      await flushTicks(2)
    })
    assert.equal(codeModel.isDisposed(), false, 'Clean undone Monaco model must be cached for reuse on unmount')
    assert.ok(getCachedCodeModelCount() >= 1, 'Cached code model count must include the undone clean model')

    // Remount -> edit -> save -> edit -> undo back to saved version -> clean
    codeDirtyEvents.length = 0
    await act(async () => {
      root.render(createElement(CodeEditor, {
        filePath: codeFile,
        onReady: () => {},
        onDirty: () => {
          codeDirtyEvents.push(true)
          tabDirty = true
        },
        onDirtyChange: (dirty) => {
          codeDirtyEvents.push(dirty)
          tabDirty = dirty
        },
        onSaveSuccess: () => {
          tabDirty = false
        },
        onRegisterSave: (fn) => { registeredCodeSave = fn },
      }))
      await flushTicks()
    })

    await act(async () => {
      codeModel.applyEdit('const x = 10\n')
      await flushTicks(2)
    })
    assert.equal(tabDirty, true)
    assert.ok(registeredCodeSave, 'CodeEditor save handler should be registered')

    await act(async () => {
      await registeredCodeSave()
      await flushTicks(2)
    })
    assert.equal(tabDirty, false, 'Save must clear dirty state')

    await act(async () => {
      codeModel.applyEdit('const x = 20\n')
      await flushTicks(2)
    })
    assert.equal(tabDirty, true, 'Post-save edit must mark dirty')

    await act(async () => {
      codeModel.undo()
      await flushTicks(2)
    })
    assert.equal(tabDirty, false, 'Undo back to post-save alternativeVersionId must clear dirty')
    assert.deepEqual(codeDirtyEvents, [true, true, false])

    await act(async () => {
      root.render(null)
      await flushTicks(2)
    })
    evictCachedCodeModel(codeFile)
    console.log('PASS  CodeEditor bidirectional dirty state and clean model cache reuse')

    // --- 4B. TextEditor: edit -> undo back to saved text -> onDirtyChange(false) ---
    const textFile = path.join(tmpDir, 'notes.txt')
    fs.writeFileSync(textFile, 'hello world', 'utf8')

    tabDirty = false
    const textDirtyEvents = []

    await act(async () => {
      root.render(createElement(TextEditor, {
        filePath: textFile,
        showTabBar: false,
        onReady: () => {},
        onDirty: () => {
          textDirtyEvents.push(true)
          tabDirty = true
        },
        onDirtyChange: (dirty) => {
          textDirtyEvents.push(dirty)
          tabDirty = dirty
        },
        onSaveSuccess: () => {
          tabDirty = false
        },
        onRegisterSave: () => {},
      }))
      await flushTicks()
    })

    const setTextareaValue = async (nextValue) => {
      const textarea = container.querySelector('textarea')
      assert.ok(textarea, 'TextEditor textarea must be mounted')
      const nativeSetter = Object.getOwnPropertyDescriptor(
        env.window.HTMLTextAreaElement.prototype,
        'value',
      ).set
      await act(async () => {
        nativeSetter.call(textarea, nextValue)
        textarea.dispatchEvent(new env.window.Event('input', { bubbles: true }))
        await flushTicks(2)
      })
    }

    await setTextareaValue('hello world edited')
    assert.equal(tabDirty, true, 'TextEditor edit must mark shell tab dirty')
    assert.equal(textDirtyEvents.at(-1), true)

    // Restore original text (equivalent to undo/rollback back to savedTextRef)
    await setTextareaValue('hello world')
    assert.equal(tabDirty, false, 'TextEditor restoring saved text must clear shell tab dirty')
    assert.equal(textDirtyEvents.at(-1), false)

    await act(async () => {
      root.unmount()
      await flushTicks(2)
    })
    console.log('PASS  TextEditor bidirectional dirty state')
  } finally {
    desktopApi.files.stat = origStat
    desktopApi.files.getRecent = origGetRecent
    desktopApi.documents.readFile = origReadFile
    desktopApi.documents.saveText = origSaveText
    fs.rmSync(tmpDir, { recursive: true, force: true })
    env.cleanup()
  }
}

// ---------------------------------------------------------------------------
// 5. Real PresentationFileSession + usePresentationFileActions JSDOM tests
// ---------------------------------------------------------------------------

async function testPresentationBidirectionalDirtyBehavior() {
  const env = createDomEnv()
  const { act, createElement } = await import('react')
  const { createRoot } = await import('react-dom/client')
  const { desktopApi } = await import('../src/platform/index.ts')
  const { PresentationFileSession } = await import('../src/lightweight-office/utils/presentation-file-session.ts')
  const { usePresentationFileActions } = await import('../src/lightweight-office/editors/use-presentation-file-actions.ts')
  const {
    clearExternalChangeNotice,
    getExternalChangeBannerMode,
    recordExternalChangeNotice,
  } = await import('../src/lightweight-office/utils/external-change.ts')

  const origEditPresentation = desktopApi.documents.editPresentation
  const origSaveBinary = desktopApi.documents.saveBinary
  const origGetGrantId = desktopApi.files.getGrantId
  const origStat = desktopApi.files.stat

  const deckPath = '/workspace/deck-undo-dirty.pptx'
  const tabId = 'tab-deck-1'
  let editCounter = 1
  let diskSaveCount = 0

  desktopApi.documents.editPresentation = async () => {
    editCounter += 1
    const nextBytes = new Uint8Array(16).fill(editCounter)
    return {
      data: nextBytes,
      slideCount: 3,
      currentSlideIndex: 0,
      converter: 'powerpoint',
      normalizedWmfCount: 0,
    }
  }
  desktopApi.files.getGrantId = () => 'grant-deck-1'
  desktopApi.files.stat = async () => ({
    exists: true,
    isDirectory: false,
    size: 16,
    modifiedAt: 1000,
  })
  desktopApi.documents.saveBinary = async () => {
    diskSaveCount += 1
    return { success: true }
  }

  try {
    const container = document.getElementById('root')
    const root = createRoot(container)

    const session = new PresentationFileSession(deckPath)
    session.open()
    session.bytes = new Uint8Array(16).fill(1).buffer
    session.setBaselineStat({ size: 16, modifiedAt: 1000 })
    session.setSlideState(0, 3)

    let tabDirty = false
    let cacheInvalidationCount = 0
    let saveSuccessCount = 0
    const dirtyEvents = []
    let externalChangeNotices = new Map()
    let actionsRef = null

    const updateDirty = (dirty) => {
      dirtyEvents.push(dirty)
      tabDirty = dirty
    }
    const handleSaveSuccess = () => {
      saveSuccessCount += 1
      cacheInvalidationCount += 1
      tabDirty = false
      externalChangeNotices = clearExternalChangeNotice(externalChangeNotices, tabId)
    }

    function Harness({ provideOnDirtyChange = true, onDirtyCb, onDirtyChangeCb, onSaveSuccessCb }) {
      actionsRef = usePresentationFileActions({
        file: session,
        adoptEditedSlide: () => {},
        contentChanged: () => {},
        onDirty: onDirtyCb,
        onDirtyChange: provideOnDirtyChange ? onDirtyChangeCb : undefined,
        onSaveSuccess: onSaveSuccessCb,
      })
      return null
    }

    await act(async () => {
      root.render(createElement(Harness, {
        provideOnDirtyChange: true,
        onDirtyCb: () => updateDirty(true),
        onDirtyChangeCb: updateDirty,
        onSaveSuccessCb: handleSaveSuccess,
      }))
      await flushTicks(2)
    })

    // 5A. Edit -> external change notice arrives -> Undo back to clean
    await act(async () => {
      await actionsRef.executeEditOperation({ type: 'add', afterSlideIndex: 0 })
      await flushTicks(2)
    })
    assert.equal(session.isDirty, true)
    assert.equal(tabDirty, true)

    externalChangeNotices = recordExternalChangeNotice(externalChangeNotices, tabId, {
      path: deckPath,
      sourceWindow: 'other-window',
      source: 'filesystem',
      action: 'modified',
    })
    assert.equal(
      getExternalChangeBannerMode({ id: tabId, dirty: tabDirty }, externalChangeNotices),
      'dirty',
      'External change banner should be visible in dirty mode before undo',
    )

    await act(async () => {
      const undone = await actionsRef.undo()
      assert.equal(undone, true)
      await flushTicks(2)
    })
    assert.equal(session.isDirty, false, 'Presentation session must be clean after undoing back to baseline')
    assert.equal(tabDirty, false, 'Tab dirty flag must return to false after undoing to clean')
    assert.equal(diskSaveCount, 0, 'Undoing back to clean must not write to disk')
    assert.equal(cacheInvalidationCount, 0, 'Undoing back to clean must not trigger shell cache invalidation')
    assert.equal(saveSuccessCount, 0, 'Undoing back to clean must not invoke onSaveSuccess')
    assert.equal(
      externalChangeNotices.has(tabId),
      true,
      'External change notice must be preserved after undoing back to clean',
    )
    assert.equal(
      getExternalChangeBannerMode({ id: tabId, dirty: tabDirty }, externalChangeNotices),
      'clean',
      'External change banner should transition to clean mode rather than disappearing',
    )

    // 5B. Redo -> Save -> real onSaveSuccess clears external change notice
    await act(async () => {
      const redone = await actionsRef.redo()
      assert.equal(redone, true)
      await flushTicks(2)
    })
    assert.equal(tabDirty, true, 'Redo must restore dirty state')

    await act(async () => {
      await actionsRef.save()
      await flushTicks(2)
    })
    assert.equal(diskSaveCount, 1, 'Explicit save must write to disk once')
    assert.equal(saveSuccessCount, 1, 'Explicit save must invoke onSaveSuccess once')
    assert.equal(cacheInvalidationCount, 1, 'Explicit save must trigger shell cache invalidation')
    assert.equal(tabDirty, false, 'Explicit save must clear tab dirty state')
    assert.equal(
      externalChangeNotices.has(tabId),
      false,
      'Explicit save must clear external change notice',
    )

    // 5C. Post-save external change -> Undo past save (dirty) -> Redo back to savedCursor (clean)
    externalChangeNotices = recordExternalChangeNotice(externalChangeNotices, tabId, {
      path: deckPath,
      sourceWindow: 'other-window',
      source: 'filesystem',
      action: 'modified',
    })

    await act(async () => {
      const undonePastSave = await actionsRef.undo()
      assert.equal(undonePastSave, true)
      await flushTicks(2)
    })
    assert.equal(session.isDirty, true)
    assert.equal(tabDirty, true)
    assert.equal(externalChangeNotices.has(tabId), true)

    await act(async () => {
      const redoneToSaved = await actionsRef.redo()
      assert.equal(redoneToSaved, true)
      await flushTicks(2)
    })
    assert.equal(session.isDirty, false, 'Redoing back to savedCursor must return to clean state')
    assert.equal(tabDirty, false, 'Tab dirty flag must clear when redoing back to savedCursor')
    assert.equal(diskSaveCount, 1, 'Redoing back to savedCursor must not perform an extra disk save')
    assert.equal(saveSuccessCount, 1, 'Redoing back to savedCursor must not invoke onSaveSuccess')
    assert.equal(cacheInvalidationCount, 1, 'Redoing back to savedCursor must not invalidate shell cache')
    assert.equal(
      externalChangeNotices.has(tabId),
      true,
      'External change notice must remain visible when redoing back to savedCursor',
    )

    // 5D. Fallback caller providing only onDirty + onSaveSuccess (without onDirtyChange)
    let fallbackDirtyCalls = 0
    let fallbackSaveSuccessCalls = 0
    await act(async () => {
      root.render(createElement(Harness, {
        provideOnDirtyChange: false,
        onDirtyCb: () => { fallbackDirtyCalls += 1 },
        onDirtyChangeCb: undefined,
        onSaveSuccessCb: () => { fallbackSaveSuccessCalls += 1 },
      }))
      await flushTicks(2)
    })

    await act(async () => {
      await actionsRef.undo()
      await flushTicks(2)
    })
    assert.equal(fallbackDirtyCalls, 1, 'Fallback caller must still receive onDirty when undo leaves session dirty')
    assert.equal(fallbackSaveSuccessCalls, 0)

    await act(async () => {
      await actionsRef.redo()
      await flushTicks(2)
    })
    assert.equal(session.isDirty, false)
    assert.equal(
      fallbackSaveSuccessCalls,
      0,
      'Fallback caller without onDirtyChange must never receive onSaveSuccess on clean sync',
    )

    await act(async () => {
      root.unmount()
      await flushTicks(2)
    })
    session.close()
    assert.deepEqual(dirtyEvents, [true, false, true, true, false])
    console.log('PASS  PresentationViewer usePresentationFileActions bidirectional dirty state and external-change notice preservation')
  } finally {
    desktopApi.documents.editPresentation = origEditPresentation
    desktopApi.documents.saveBinary = origSaveBinary
    desktopApi.files.getGrantId = origGetGrantId
    desktopApi.files.stat = origStat
    env.cleanup()
  }
}

testShellAndExcelContracts()
await testExcelBidirectionalDirtyBehavior()
await testCodeAndTextEditorsInDom()
await testPresentationBidirectionalDirtyBehavior()
console.log('PASS  All bidirectional dirty-state tests passed')
