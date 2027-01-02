/**
 * Integration & structural tests for bidirectional onDirtyChange(dirty) across
 * LightweightDocumentEditor shell, TextEditor, CodeEditor (useMonacoDocument),
 * ExcelEditor, and WordEditor.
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

const mockPptxModule = {
  RECOMMENDED_ZIP_LIMITS: {},
  PptxViewer: class MockPptxViewer {
    constructor(host) {
      this.host = host
      this.slideCount = 1
      this.currentSlideIndex = 0
      this.slideWidth = 960
      this.slideHeight = 540
      this.presentationData = {
        width: 960,
        height: 540,
        slides: [
          {
            index: 0,
            nodes: [
              {
                id: 'shape-1',
                nodeType: 'shape',
                position: { x: 20, y: 20 },
                size: { w: 240, h: 100 },
                textBody: { paragraphs: [{ runs: [{ text: 'Initial title' }] }] },
              },
            ],
          },
        ],
        masters: new Map(),
        layouts: new Map(),
        themes: new Map(),
        slideToLayout: new Map(),
        layoutToMaster: new Map(),
        masterToTheme: new Map(),
        media: new Map(),
        charts: new Map(),
        isWps: false,
      }
    }
    async open(buffer) {
      const bytes = new Uint8Array(buffer)
      const count = Math.max(1, bytes[0] || 1)
      this.slideCount = count
      this.presentationData.slides = Array.from({ length: count }, (_, index) => ({
        index,
        nodes: [
          {
            id: `shape-${index + 1}`,
            nodeType: 'shape',
            position: { x: 20, y: 20 },
            size: { w: 240, h: 100 },
            textBody: { paragraphs: [{ runs: [{ text: `Slide ${index + 1} title` }] }] },
          },
        ],
      }))
      if (this.host) {
        this.host.innerHTML = ''
        const wrapper = document.createElement('div')
        const slideEl = document.createElement('div')
        slideEl.className = 'pptx-slide'
        slideEl.getBoundingClientRect = () => ({
          left: 0, top: 0, width: 960, height: 540, right: 960, bottom: 540, x: 0, y: 0, toJSON() {},
        })
        wrapper.appendChild(slideEl)
        this.host.appendChild(wrapper)
      }
    }
    async goToSlide(index) {
      this.currentSlideIndex = index
    }
    async renderSlideToContainer(_index, container) {
      if (container) {
        container.innerHTML = '<div class="pptx-thumb"></div>'
      }
    }
    renderThumbnailToContainer(_index, container) {
      if (container) {
        container.innerHTML = '<div class="pptx-thumb"></div>'
      }
      return { ready: Promise.resolve(), dispose() {} }
    }
    evictUnpinnedMedia() { return 0 }
    destroy() {}
  },
}

const originalLoad = Module._load
Module._load = function patchedLoad(request, parent, isMain) {
  if (request === '@aiden0z/pptx-renderer') {
    const real = originalLoad.call(this, request, parent, isMain)
    return { ...real, PptxViewer: mockPptxModule.PptxViewer }
  }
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
    HTMLButtonElement: dom.window.HTMLButtonElement,
    HTMLTextAreaElement: dom.window.HTMLTextAreaElement,
    HTMLInputElement: dom.window.HTMLInputElement,
    Element: dom.window.Element,
    Node: dom.window.Node,
    Event: dom.window.Event,
    MouseEvent: dom.window.MouseEvent,
    KeyboardEvent: dom.window.KeyboardEvent,
    MutationObserver: dom.window.MutationObserver,
    IntersectionObserver: class { observe() {} unobserve() {} disconnect() {} },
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

  const presentationSrc = fs.readFileSync(
    path.join(rootDir, 'src/lightweight-office/editors/PresentationViewer.tsx'),
    'utf8',
  )
  assert.match(
    presentationSrc,
    /registerDocumentDirtyProbe\(\s*filePath,\s*\(\)\s*=>\s*file\.isDirty\s*\|\|\s*editBusyRef\.current\s*\|\|\s*inline\.hasDraft\(\)\s*\|\|\s*notes\.hasDraft\(\)/,
    'PresentationViewer dirty probe must include file.isDirty, editBusyRef.current, inline.hasDraft(), and notes.hasDraft()',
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

async function testPresentationViewerDirtyProbeInDom() {
  const env = createDomEnv()
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wae-ppt-dirty-probe-'))
  env.window.HTMLElement.prototype.scrollIntoView = () => {}

  const { act, createElement } = await import('react')
  const { createRoot } = await import('react-dom/client')
  const { desktopApi } = await import('../src/platform/index.ts')
  const { invalidatePreparedFileCache } = await import('../src/lightweight-office/utils/file-io.ts')
  const { probeDocumentDirty, useEditorStore } = await import('../src/stores/editor.store.ts')
  const { PresentationViewer } = await import('../src/lightweight-office/editors/PresentationViewer.tsx')

  const origStat = desktopApi.files.stat
  const origGetGrantId = desktopApi.files.getGrantId
  const origReadFile = desktopApi.documents.readFile
  const origPreparePresentation = desktopApi.documents.preparePresentation
  const origSaveBinary = desktopApi.documents.saveBinary
  const origEditPresentation = desktopApi.documents.editPresentation

  const pptFile = path.join(tmpDir, 'deck.pptx')
  fs.writeFileSync(pptFile, Buffer.from([1, 2, 3, 4]))

  let pendingEditResolve = null
  desktopApi.files.stat = async (p) => statRealFile(p)
  desktopApi.files.getGrantId = () => 'grant-ppt-test'
  desktopApi.documents.readFile = async (p) => new Uint8Array(fs.readFileSync(p))
  desktopApi.documents.preparePresentation = async (p) => ({
    data: new Uint8Array(fs.readFileSync(p)),
    convertedFromLegacy: false,
    converter: 'powerpoint',
    normalizedWmfCount: 0,
  })
  desktopApi.documents.saveBinary = async (p, data) => {
    fs.writeFileSync(p, Buffer.from(data))
    return { success: true }
  }
  desktopApi.documents.editPresentation = async (request) => {
    if (request.operation.type === 'inspect') {
      return {
        slideCount: 1,
        currentSlideIndex: 0,
        slide: { title: 'Slide 1 title', body: '', notes: 'Initial notes' },
        converter: 'powerpoint',
        normalizedWmfCount: 0,
      }
    }
    return new Promise((resolve) => {
      pendingEditResolve = () => resolve({
        data: new Uint8Array([2, 9, 9, 9]),
        slideCount: 2,
        currentSlideIndex: 1,
        converter: 'powerpoint',
        normalizedWmfCount: 0,
      })
    })
  }

  try {
    invalidatePreparedFileCache()
    const container = document.getElementById('root')
    const root = createRoot(container)

    let tabDirty = false
    let registeredUndo = null
    let registeredSave = null

    useEditorStore.setState({ currentFile: pptFile, fileName: 'deck.pptx', isDirty: false })

    // Mirrors LightweightDocumentEditor.syncActiveDirty()
    const syncActiveDirty = () => {
      const activePath = useEditorStore.getState().currentFile
      if (!activePath) {
        return
      }
      const probed = probeDocumentDirty(activePath)
      if (probed === null || tabDirty === probed) {
        return
      }
      tabDirty = probed
      useEditorStore.getState().setIsDirty(probed)
    }

    await act(async () => {
      root.render(createElement(PresentationViewer, {
        filePath: pptFile,
        onReady: () => {},
        onDirty: () => {
          tabDirty = true
          useEditorStore.getState().setIsDirty(true)
        },
        onSaveSuccess: () => {
          tabDirty = false
          useEditorStore.getState().setIsDirty(false)
        },
        onRegisterUndo: (fn) => { registeredUndo = fn },
        onRegisterSave: (fn) => { registeredSave = fn },
      }))
      await flushTicks(8)
    })

    // 1. Clean initial state -> probe returns false
    assert.equal(probeDocumentDirty(pptFile), false, 'Clean PresentationViewer must probe false')

    // 2. Start an async edit (addSlide): editBusy=true before file.isDirty is committed -> probe returns true
    const newSlideBtn = container.querySelector('[data-testid="presentation-new-slide"]')
    assert.ok(newSlideBtn, 'New slide button must be rendered')
    await act(async () => {
      newSlideBtn.click()
      await flushTicks(3)
    })
    assert.ok(pendingEditResolve, 'Async editPresentation request must be in-flight')
    assert.equal(probeDocumentDirty(pptFile), true, 'In-flight editBusy must cause dirty probe to return true')

    // 3. Complete edit -> file.isDirty=true, editBusy=false, no inline/notes draft -> probe stays true and syncActiveDirty preserves tab.dirty
    await act(async () => {
      const resolveEdit = pendingEditResolve
      pendingEditResolve = null
      resolveEdit()
      await flushTicks(8)
    })
    assert.equal(tabDirty, true, 'Committed slide edit must mark tab dirty')
    assert.equal(probeDocumentDirty(pptFile), true, 'Committed file.isDirty must cause dirty probe to return true')
    syncActiveDirty()
    assert.equal(tabDirty, true, 'syncActiveDirty must preserve tab.dirty=true after committed slide edit')
    assert.equal(useEditorStore.getState().isDirty, true, 'syncActiveDirty must preserve store.isDirty=true')

    // 4. Undo back to initial clean state -> probe returns false (no false positive)
    assert.ok(registeredUndo, 'PresentationViewer must register undo handler')
    await act(async () => {
      const handled = registeredUndo()
      assert.equal(handled, true, 'Undo handler must execute when file.canUndo is true')
      await flushTicks(8)
    })
    assert.equal(tabDirty, false, 'Undoing back to initial state must clear tabDirty')
    assert.equal(probeDocumentDirty(pptFile), false, 'Undoing back to clean state must probe false without false positives')

    // 5. Uncommitted notes.hasDraft() -> probe returns true; restoring notes clears it
    const notesToggleBtn = container.querySelector('[data-testid="presentation-notes-toggle"]')
    assert.ok(notesToggleBtn, 'Notes toggle button must be rendered')
    await act(async () => {
      notesToggleBtn.click()
      await flushTicks(6)
    })
    const notesTextarea = container.querySelector('textarea')
    assert.ok(notesTextarea, 'Notes textarea must mount when notes pane is opened')
    const nativeTextareaSetter = Object.getOwnPropertyDescriptor(
      env.window.HTMLTextAreaElement.prototype,
      'value',
    ).set
    await act(async () => {
      nativeTextareaSetter.call(notesTextarea, 'Initial notes + draft')
      notesTextarea.dispatchEvent(new env.window.Event('input', { bubbles: true }))
      await flushTicks(2)
    })
    assert.equal(probeDocumentDirty(pptFile), true, 'Uncommitted notes draft must cause dirty probe to return true')
    await act(async () => {
      nativeTextareaSetter.call(notesTextarea, 'Initial notes')
      notesTextarea.dispatchEvent(new env.window.Event('input', { bubbles: true }))
      await flushTicks(2)
    })
    assert.equal(probeDocumentDirty(pptFile), false, 'Reverting uncommitted notes draft must probe false')

    // 6. Uncommitted inline.hasDraft() -> probe returns true; Escape cancels draft and probes false
    const slideHost = container.querySelector('[data-testid="presentation-slide-host"]')
    assert.ok(slideHost, 'Slide host must be rendered')
    await act(async () => {
      slideHost.dispatchEvent(new env.window.MouseEvent('mousedown', {
        bubbles: true,
        cancelable: true,
        clientX: 60,
        clientY: 60,
      }))
      await flushTicks(4)
    })
    const inlineTextarea = container.querySelector('[data-presentation-inline-edit] textarea')
    assert.ok(inlineTextarea, 'Inline edit textarea must open on shape mousedown')
    await act(async () => {
      nativeTextareaSetter.call(inlineTextarea, 'Draft inline edit')
      inlineTextarea.dispatchEvent(new env.window.Event('input', { bubbles: true }))
      await flushTicks(2)
    })
    assert.equal(probeDocumentDirty(pptFile), true, 'Uncommitted inline draft must cause dirty probe to return true')
    await act(async () => {
      inlineTextarea.dispatchEvent(new env.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
      await flushTicks(3)
    })
    assert.equal(probeDocumentDirty(pptFile), false, 'Cancelling uncommitted inline draft must probe false')

    // 7. Edit and save -> probe returns false after save
    await act(async () => {
      newSlideBtn.click()
      await flushTicks(3)
    })
    await act(async () => {
      const resolveEdit = pendingEditResolve
      pendingEditResolve = null
      resolveEdit()
      await flushTicks(8)
    })
    assert.equal(probeDocumentDirty(pptFile), true, 'Edited presentation before save must probe true')
    assert.ok(registeredSave, 'PresentationViewer must register save handler')
    await act(async () => {
      await registeredSave()
      await flushTicks(6)
    })
    assert.equal(tabDirty, false, 'Saved presentation must clear tabDirty')
    assert.equal(probeDocumentDirty(pptFile), false, 'Saved presentation must probe false')

    await act(async () => {
      root.unmount()
      await flushTicks(2)
    })
    assert.equal(probeDocumentDirty(pptFile), null, 'Unmounted PresentationViewer must unregister dirty probe')
    console.log('PASS  PresentationViewer dirty probe covers file.isDirty, editBusy, undo, save, and inline/notes drafts')
  } finally {
    desktopApi.files.stat = origStat
    desktopApi.files.getGrantId = origGetGrantId
    desktopApi.documents.readFile = origReadFile
    desktopApi.documents.preparePresentation = origPreparePresentation
    desktopApi.documents.saveBinary = origSaveBinary
    desktopApi.documents.editPresentation = origEditPresentation
    useEditorStore.setState({ currentFile: null, fileName: null, isDirty: false })
    fs.rmSync(tmpDir, { recursive: true, force: true })
    env.cleanup()
  }
}

testShellAndExcelContracts()
await testExcelBidirectionalDirtyBehavior()
await testCodeAndTextEditorsInDom()
await testPresentationViewerDirtyProbeInDom()
console.log('PASS  All bidirectional dirty-state tests passed')
