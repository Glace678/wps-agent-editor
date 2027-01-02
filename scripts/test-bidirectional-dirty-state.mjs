/**
 * Integration & structural tests for bidirectional onDirtyChange(dirty) across
 * LightweightDocumentEditor shell, TextEditor, CodeEditor (useMonacoDocument),
 * ExcelEditor, WordEditor, and PresentationViewer.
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
  console.log('PASS  Shell and ExcelEditor bidirectional dirty contracts')
}

function testPresentationDirtyContracts() {
  const presentationViewerSrc = fs.readFileSync(
    path.join(rootDir, 'src/lightweight-office/editors/PresentationViewer.tsx'),
    'utf8',
  )
  const presentationActionsSrc = fs.readFileSync(
    path.join(rootDir, 'src/lightweight-office/editors/use-presentation-file-actions.ts'),
    'utf8',
  )

  const propsDestructureMatch = presentationViewerSrc.match(
    /export function PresentationViewer\(\{([\s\S]*?)\}:\s*PresentationViewerProps\)/,
  )
  assert.ok(propsDestructureMatch, 'PresentationViewer must destructure PresentationViewerProps')
  assert.match(
    propsDestructureMatch[1],
    /\bonDirtyChange\b/,
    'PresentationViewer must destructure onDirtyChange from props',
  )

  const actionsCallMatch = presentationViewerSrc.match(
    /usePresentationFileActions\(\{([\s\S]*?)\}\)/,
  )
  assert.ok(actionsCallMatch, 'PresentationViewer must call usePresentationFileActions')
  assert.match(
    actionsCallMatch[1],
    /\bonDirtyChange\b/,
    'PresentationViewer must pass onDirtyChange to usePresentationFileActions',
  )

  const syncDirtyMatch = presentationActionsSrc.match(
    /const syncDirtyState = useCallback\(\(\) => \{([\s\S]*?)\},\s*\[([^\]]*)\]\)/,
  )
  assert.ok(syncDirtyMatch, 'use-presentation-file-actions must define syncDirtyState')
  assert.match(
    syncDirtyMatch[1],
    /onDirtyChange\(file\.isDirty\)/,
    'syncDirtyState must report bidirectional file.isDirty via onDirtyChange',
  )
  assert.doesNotMatch(
    syncDirtyMatch[1],
    /onSaveSuccess/,
    'syncDirtyState must never call onSaveSuccess when returning to clean state',
  )
  assert.match(
    syncDirtyMatch[2],
    /\bonDirtyChange\b/,
    'syncDirtyState dependency array must include onDirtyChange',
  )

  console.log('PASS  PresentationViewer and usePresentationFileActions bidirectional dirty contracts')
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
// 5. PresentationViewer file-actions undo/redo dirty state & external notice
// ---------------------------------------------------------------------------

async function testPresentationFileActionsUndoRedoDirtyState() {
  const env = createDomEnv()
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wae-pptx-dirty-'))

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

  const origStat = desktopApi.files.stat
  const origGetGrantId = desktopApi.files.getGrantId
  const origEditPresentation = desktopApi.documents.editPresentation
  const origSaveBinary = desktopApi.documents.saveBinary

  let diskSaves = 0
  let editSeq = 1
  const makeBytes = (tag) => {
    const arr = new Uint8Array(16)
    arr.fill(tag)
    return arr
  }

  desktopApi.files.stat = async (p) => statRealFile(p)
  desktopApi.files.getGrantId = () => 'grant-pptx-test'
  desktopApi.documents.editPresentation = async () => {
    editSeq += 1
    return {
      data: makeBytes(editSeq),
      slideCount: editSeq,
      currentSlideIndex: editSeq - 1,
      converter: 'powerpoint',
      normalizedWmfCount: 0,
    }
  }
  desktopApi.documents.saveBinary = async (p, bytes) => {
    diskSaves += 1
    fs.writeFileSync(p, Buffer.from(bytes))
    return { success: true }
  }

  try {
    const pptxPath = path.join(tmpDir, 'deck.pptx')
    fs.writeFileSync(pptxPath, Buffer.from(makeBytes(1)))

    const container = document.getElementById('root')
    const root = createRoot(container)

    // --- 5A. Full shell wiring: onDirtyChange + onDirty + onSaveSuccess ---
    const session = new PresentationFileSession(pptxPath)
    session.open()
    session.bytes = makeBytes(1).buffer
    session.setSlideState(0, 1)

    const tab = { id: 'tab-pptx', path: pptxPath, dirty: false }
    let notices = recordExternalChangeNotice(new Map(), tab.id, {
      path: pptxPath,
      sourceWindow: 'external',
      source: 'disk-watcher',
      action: 'modified',
    })
    const dirtyEvents = []
    let saveSuccessCalls = 0
    let cacheInvalidations = 0
    let actionsApi = null

    const updateDirty = (dirty) => {
      dirtyEvents.push(dirty)
      tab.dirty = dirty
    }
    const handleSaveSuccess = () => {
      saveSuccessCalls += 1
      cacheInvalidations += 1
      notices = clearExternalChangeNotice(notices, tab.id)
      tab.dirty = false
    }

    function Harness({ withDirtyChange }) {
      actionsApi = usePresentationFileActions({
        file: session,
        adoptEditedSlide: () => {},
        contentChanged: () => {},
        onDirty: () => updateDirty(true),
        ...(withDirtyChange ? { onDirtyChange: updateDirty } : {}),
        onSaveSuccess: handleSaveSuccess,
      })
      return null
    }

    await act(async () => {
      root.render(createElement(Harness, { withDirtyChange: true }))
      await flushTicks(2)
    })

    // Edit 1 & Edit 2 -> dirty, no save, external notice preserved
    await act(async () => {
      await actionsApi.executeEditOperation({ type: 'add', afterSlideIndex: 0 })
      await actionsApi.executeEditOperation({ type: 'add', afterSlideIndex: 1 })
      await flushTicks(2)
    })
    assert.equal(tab.dirty, true, 'Presentation edits must mark shell tab dirty')
    assert.equal(diskSaves, 0)
    assert.equal(saveSuccessCalls, 0)
    assert.equal(cacheInvalidations, 0)
    assert.equal(getExternalChangeBannerMode(tab, notices), 'dirty')

    // Partial undo (still dirty) -> onDirtyChange(true), no onSaveSuccess
    await act(async () => {
      const ok = await actionsApi.undo()
      assert.equal(ok, true)
      await flushTicks(2)
    })
    assert.equal(tab.dirty, true, 'Partial undo must keep tab dirty')
    assert.equal(dirtyEvents.at(-1), true)
    assert.equal(saveSuccessCalls, 0)
    assert.equal(cacheInvalidations, 0)
    assert.equal(notices.has(tab.id), true)

    // Undo back to clean -> tab dirty=false, 0 disk saves, 0 cache invalidations, banner preserved
    await act(async () => {
      const ok = await actionsApi.undo()
      assert.equal(ok, true)
      await flushTicks(2)
    })
    assert.equal(tab.dirty, false, 'Undoing to base must clear shell tab dirty via onDirtyChange(false)')
    assert.equal(dirtyEvents.at(-1), false)
    assert.equal(diskSaves, 0, 'Undo back to clean must not write to disk')
    assert.equal(saveSuccessCalls, 0, 'Undo back to clean must not invoke onSaveSuccess')
    assert.equal(cacheInvalidations, 0, 'Undo back to clean must not invalidate prepared file cache')
    assert.equal(notices.has(tab.id), true, 'Undo back to clean must preserve externalChangeNotices')
    assert.equal(getExternalChangeBannerMode(tab, notices), 'clean')

    // Redo -> dirty again, then real save -> clears notice & invalidates cache
    await act(async () => {
      const ok = await actionsApi.redo()
      assert.equal(ok, true)
      await flushTicks(2)
    })
    assert.equal(tab.dirty, true)
    assert.equal(notices.has(tab.id), true)

    await act(async () => {
      await actionsApi.save()
      await flushTicks(2)
    })
    assert.equal(tab.dirty, false, 'Real save must clear dirty state')
    assert.equal(diskSaves, 1, 'Real save must write to disk once')
    assert.equal(saveSuccessCalls, 1, 'Real save must invoke onSaveSuccess')
    assert.equal(cacheInvalidations, 1, 'Real save must invalidate prepared file cache')
    assert.equal(notices.has(tab.id), false, 'Real save must clear externalChangeNotices')

    // Post-save external change -> undo past save -> redo back to saved cursor -> clean, banner preserved
    notices = recordExternalChangeNotice(notices, tab.id, {
      path: pptxPath,
      sourceWindow: 'external',
      source: 'disk-watcher',
      action: 'modified',
    })
    await act(async () => {
      const ok = await actionsApi.undo()
      assert.equal(ok, true)
      await flushTicks(2)
    })
    assert.equal(tab.dirty, true, 'Undoing past saved cursor must mark tab dirty')
    assert.equal(getExternalChangeBannerMode(tab, notices), 'dirty')

    await act(async () => {
      const ok = await actionsApi.redo()
      assert.equal(ok, true)
      await flushTicks(2)
    })
    assert.equal(tab.dirty, false, 'Redoing back to saved cursor must clear tab dirty')
    assert.equal(diskSaves, 1, 'Redo back to saved cursor must not write to disk')
    assert.equal(saveSuccessCalls, 1, 'Redo back to saved cursor must not invoke onSaveSuccess')
    assert.equal(cacheInvalidations, 1, 'Redo back to saved cursor must not invalidate cache')
    assert.equal(notices.has(tab.id), true, 'Redo back to saved cursor must preserve externalChangeNotices')
    assert.equal(getExternalChangeBannerMode(tab, notices), 'clean')

    session.close()

    // --- 5B. Degraded caller without onDirtyChange: undo to clean stays silent, never calls onSaveSuccess ---
    const degradedSession = new PresentationFileSession(pptxPath)
    degradedSession.open()
    degradedSession.bytes = makeBytes(1).buffer
    degradedSession.setSlideState(0, 1)

    let degradedDirtyCalls = 0
    let degradedSaveSuccessCalls = 0
    let degradedApi = null

    function DegradedHarness() {
      degradedApi = usePresentationFileActions({
        file: degradedSession,
        adoptEditedSlide: () => {},
        contentChanged: () => {},
        onDirty: () => { degradedDirtyCalls += 1 },
        onSaveSuccess: () => { degradedSaveSuccessCalls += 1 },
      })
      return null
    }

    await act(async () => {
      root.render(createElement(DegradedHarness))
      await flushTicks(2)
    })

    await act(async () => {
      await degradedApi.executeEditOperation({ type: 'add', afterSlideIndex: 0 })
      await flushTicks(2)
    })
    assert.equal(degradedDirtyCalls, 1, 'Degraded caller should still receive onDirty on edit')

    await act(async () => {
      const ok = await degradedApi.undo()
      assert.equal(ok, true)
      await flushTicks(2)
    })
    assert.equal(degradedSession.isDirty, false)
    assert.equal(degradedSaveSuccessCalls, 0, 'Degraded caller without onDirtyChange must never receive onSaveSuccess on undo')

    degradedSession.close()
    await act(async () => {
      root.unmount()
      await flushTicks(2)
    })
    console.log('PASS  PresentationViewer undo/redo bidirectional dirty state preserves external change notice')
  } finally {
    desktopApi.files.stat = origStat
    desktopApi.files.getGrantId = origGetGrantId
    desktopApi.documents.editPresentation = origEditPresentation
    desktopApi.documents.saveBinary = origSaveBinary
    fs.rmSync(tmpDir, { recursive: true, force: true })
    env.cleanup()
  }
}

testShellAndExcelContracts()
testPresentationDirtyContracts()
await testExcelBidirectionalDirtyBehavior()
await testCodeAndTextEditorsInDom()
await testPresentationFileActionsUndoRedoDirtyState()
console.log('PASS  All bidirectional dirty-state tests passed')
