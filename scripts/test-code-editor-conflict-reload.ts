import assert from 'node:assert/strict'
import fs from 'node:fs'
import Module from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { JSDOM } from 'jsdom'

// ---------------------------------------------------------------------------
// 1. Minimal Monaco + CSS mocks for mounting CodeEditor in JSDOM
// ---------------------------------------------------------------------------

interface MockEdit {
  range: {
    startLineNumber: number
    startColumn: number
    endLineNumber: number
    endColumn: number
  }
  text: string
}

interface MockTextModel {
  uri: { toString: () => string }
  value: string
  language: string
  disposed: boolean
  altVersionId: number
  pushEditOperationsCalls: number
  listeners: Set<() => void>
  isDisposed: () => boolean
  dispose: () => void
  getValue: () => string
  setValue: (next: string) => void
  getAlternativeVersionId: () => number
  pushStackElement: () => void
  getValueLength: () => number
  getLineCount: () => number
  getLineMaxColumn: (line: number) => number
  getFullModelRange: () => {
    startLineNumber: number
    startColumn: number
    endLineNumber: number
    endColumn: number
  }
  applyRangeEdit: (edit: MockEdit) => void
  pushEditOperations: () => null
}

const mockModels = new Map<string, MockTextModel>()

function lineColumnToOffset(text: string, lineNumber: number, column: number): number {
  const lines = text.split('\n')
  const clampedLine = Math.max(1, Math.min(lineNumber, lines.length))
  let offset = 0
  for (let i = 0; i < clampedLine - 1; i += 1) {
    offset += (lines[i]?.length ?? 0) + 1
  }
  const lineLen = lines[clampedLine - 1]?.length ?? 0
  return offset + Math.max(0, Math.min(column - 1, lineLen))
}

function makeMockModel(uriStr: string, value: string, language = 'typescript'): MockTextModel {
  const model: MockTextModel = {
    uri: { toString: () => uriStr },
    value,
    language,
    disposed: false,
    altVersionId: 1,
    pushEditOperationsCalls: 0,
    listeners: new Set(),
    isDisposed() { return this.disposed },
    dispose() {
      this.disposed = true
      mockModels.delete(uriStr)
    },
    getValue() { return this.value },
    setValue(next: string) {
      this.value = next
      this.altVersionId += 1
      for (const listener of this.listeners) listener()
    },
    getAlternativeVersionId() { return this.altVersionId },
    pushStackElement() {},
    getValueLength() { return this.value.length },
    getLineCount() { return this.value.split('\n').length },
    getLineMaxColumn(line: number) {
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
    applyRangeEdit(edit: MockEdit) {
      const start = lineColumnToOffset(this.value, edit.range.startLineNumber, edit.range.startColumn)
      const end = lineColumnToOffset(this.value, edit.range.endLineNumber, edit.range.endColumn)
      const next = `${this.value.slice(0, start)}${edit.text}${this.value.slice(end)}`
      this.setValue(next)
    },
    pushEditOperations() {
      this.pushEditOperationsCalls += 1
      return null
    },
  }
  mockModels.set(uriStr, model)
  return model
}

function makeMockEditor(model: MockTextModel) {
  const domNode = document.createElement('div')
  let position = { lineNumber: 1, column: 1 }
  return {
    getDomNode: () => domNode,
    getModel: () => model,
    getPosition: () => position,
    setPosition: (next: { lineNumber: number; column: number }) => { position = next },
    revealLineInCenter: () => {},
    revealPositionInCenter: () => {},
    getScrolledVisiblePosition: () => null,
    focus: () => {},
    saveViewState: () => null,
    restoreViewState: () => {},
    createDecorationsCollection: () => ({ set: () => {}, clear: () => {} }),
    onDidChangeModelContent: (listener: () => void) => {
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
    trigger: () => {},
    executeEdits: (_source: string, edits: MockEdit[]) => {
      for (const edit of edits) {
        model.applyRangeEdit(edit)
      }
      return true
    },
    dispose: () => {},
  }
}

const mockMonacoModule = {
  Uri: { file: (p: string) => ({ toString: () => `file://${p}` }) },
  KeyMod: { CtrlCmd: 1, Shift: 2, Alt: 4 },
  KeyCode: { KeyS: 1, Tab: 2, KeyW: 3, KeyN: 4, F12: 5, KeyH: 6, KeyI: 7, F2: 8, KeyR: 9, F5: 10, F10: 11, F11: 12 },
  editor: {
    defineTheme: () => {},
    setTheme: () => {},
    getModel: (uri: { toString: () => string }) => mockModels.get(uri.toString()) ?? null,
    getModels: () => [...mockModels.values()],
    createModel: (value: string, language: string, uri: { toString: () => string }) => makeMockModel(uri.toString(), value, language),
    setModelLanguage: (model: MockTextModel, language: string) => { model.language = language },
    create: (_host: unknown, options: { model: MockTextModel }) => makeMockEditor(options.model),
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

const moduleWithLoad = Module as unknown as {
  _load: (request: string, parent: unknown, isMain: boolean) => unknown
}
const originalLoad = moduleWithLoad._load
moduleWithLoad._load = function patchedLoad(request: string, parent: unknown, isMain: boolean) {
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
  const globals: Record<string, unknown> = {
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
    requestAnimationFrame: (cb: () => void) => {
      const id = nextRaf++
      queueMicrotask(cb)
      return id
    },
    cancelAnimationFrame: () => {},
    IS_REACT_ACT_ENVIRONMENT: true,
  }
  const originals = new Map<string, PropertyDescriptor | undefined>()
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

function statRealFile(filePath: string) {
  try {
    const info = fs.statSync(filePath)
    return {
      exists: true,
      isDirectory: info.isDirectory(),
      size: info.size,
      modifiedAt: Math.trunc(info.mtimeMs),
      createdAt: Math.trunc(info.birthtimeMs),
      extension: path.extname(filePath).replace(/^\./, '').toLowerCase(),
    }
  } catch {
    return {
      exists: false,
      isDirectory: false,
      size: 0,
      modifiedAt: 0,
      createdAt: 0,
      extension: path.extname(filePath).replace(/^\./, '').toLowerCase(),
    }
  }
}

function writeExternalFile(filePath: string, content: string, mtimeShiftMs = 5_000): void {
  fs.writeFileSync(filePath, content, 'utf8')
  const future = new Date(Date.now() + mtimeShiftMs)
  fs.utimesSync(filePath, future, future)
}

async function flushTicks(count = 8): Promise<void> {
  for (let i = 0; i < count; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

// ---------------------------------------------------------------------------
// 3. Regression tests for CodeEditor conflict reload -> documentBridge revision
// ---------------------------------------------------------------------------

async function runTests(): Promise<void> {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'code-editor-conflict-reload-'))
  const env = createDomEnv()

  const { desktopApi } = await import('../src/platform/index')
  const { documentBridge } = await import('../src/lightweight-office/agent/document-bridge')
  const { invalidatePreparedFileCache } = await import('../src/lightweight-office/utils/file-io')
  const { clearCachedCodeModels } = await import('../src/lightweight-office/editors/use-monaco-document')
  const { act, createElement } = await import('react')
  const { createRoot } = await import('react-dom/client')
  const { CodeEditor } = await import('../src/lightweight-office/editors/CodeEditor')

  const origFiles = { ...desktopApi.files }
  const origDocs = { ...desktopApi.documents }

  let confirmResponse = true
  let failSaveWithConflictOnce = false

  env.window.confirm = () => confirmResponse
  desktopApi.files.stat = async (p: string) => statRealFile(p)
  desktopApi.documents.readFile = async (p: string) => new Uint8Array(fs.readFileSync(p))
  desktopApi.documents.saveText = async (p: string, content: string) => {
    if (failSaveWithConflictOnce) {
      failSaveWithConflictOnce = false
      const err = new Error('FILE_CONFLICT: file changed on disk') as Error & { code?: string }
      err.code = 'FILE_CONFLICT'
      throw err
    }
    fs.writeFileSync(p, content, 'utf8')
    return { success: true }
  }

  try {
    invalidatePreparedFileCache()
    clearCachedCodeModels()
    mockModels.clear()
    documentBridge.clear()

    const codeFile = path.join(tmpDir, 'app.ts')
    const initialText = 'const a = 1\nconst b = 2\n'
    fs.writeFileSync(codeFile, initialText, 'utf8')

    let registeredSave: (() => Promise<void>) | null = null
    let isDirty = false
    let dirtyCalls = 0
    let saveSuccessCalls = 0
    let readyCalls = 0

    const container = document.getElementById('root')!
    const root = createRoot(container)

    await act(async () => {
      root.render(createElement(CodeEditor, {
        filePath: codeFile,
        onReady: () => { readyCalls += 1 },
        onDirty: () => {
          dirtyCalls += 1
          isDirty = true
        },
        onDirtyChange: (dirty: boolean) => {
          if (dirty) dirtyCalls += 1
          isDirty = dirty
        },
        onSaveSuccess: () => {
          saveSuccessCalls += 1
          isDirty = false
        },
        onRegisterSave: (fn) => { registeredSave = fn },
      }))
      await flushTicks()
    })

    assert.ok(readyCalls >= 1, 'CodeEditor should finish mounting')
    assert.ok(registeredSave, 'CodeEditor should register saveCurrent')
    const model = mockModels.get(`file://${codeFile}`)
    assert.ok(model, 'Monaco model should be created for codeFile')

    // Case 1: Pre-write conflict reload must bump documentBridge revision and reject stale Agent edits
    const runId = 'run-code-conflict-reload'
    documentBridge.beginRun(runId, codeFile)
    const initialRead = await documentBridge.execute({
      action: 'readDocument',
      runId,
    }) as { success: boolean; content?: string; revision?: number }
    assert.equal(initialRead.success, true)
    assert.equal(initialRead.content, initialText)
    assert.equal(initialRead.revision, 0, 'Initial documentBridge revision should be 0')

    // External modification on disk -> save detects conflict -> user chooses reload
    const reloadedText = 'const a = 100\nconst b = 200\n'
    writeExternalFile(codeFile, reloadedText, 10_000)
    confirmResponse = true
    const dirtyBeforeReload = dirtyCalls
    const saveSuccessBeforeReload = saveSuccessCalls
    const pushOpsBeforeReload = model.pushEditOperationsCalls

    await act(async () => {
      await registeredSave!()
    })

    assert.equal(model.getValue(), reloadedText, 'Model should reflect reloaded disk text')
    assert.equal(
      documentBridge.getState().plainText,
      model.getValue(),
      'documentBridge plainText must match model.getValue() after reload',
    )
    assert.equal(isDirty, false, 'CodeEditor dirty state must remain false after reload')
    assert.equal(dirtyCalls, dirtyBeforeReload, 'Reload must not trigger onDirty')
    assert.equal(saveSuccessCalls, saveSuccessBeforeReload + 1, 'Reload must call onSaveSuccess')
    assert.equal(
      model.pushEditOperationsCalls,
      pushOpsBeforeReload,
      'Reload must not re-trigger pushEditOperations loop via subscribePlainText',
    )

    const reloadedRevision = documentBridge.getState().revision
    assert.ok(
      reloadedRevision > 0,
      `documentBridge revision must advance after conflict reload (got ${reloadedRevision})`,
    )

    // Stale Agent edit using pre-reload baseRevision=0 must be rejected with REVISION_CONFLICT
    const staleEdit = await documentBridge.execute({
      action: 'replaceCodeRange',
      runId,
      operationId: 'op-stale-after-reload',
      baseRevision: 0,
      line: 1,
      column: 1,
      endLine: 1,
      endColumn: 12,
      replace: 'const a = 999',
    }) as { success: boolean; errorCode?: string; revision?: number }
    assert.equal(staleEdit.success, false, 'Stale Agent edit after reload must fail')
    assert.equal(staleEdit.errorCode, 'REVISION_CONFLICT', 'Stale Agent edit must return REVISION_CONFLICT')
    assert.equal(model.getValue(), reloadedText, 'Rejected stale edit must not mutate model')

    // Fresh Agent read + edit using new revision must succeed
    const freshRead = await documentBridge.execute({
      action: 'readDocument',
      runId,
    }) as { success: boolean; content?: string; revision?: number }
    assert.equal(freshRead.success, true)
    assert.equal(freshRead.content, reloadedText)
    assert.equal(freshRead.revision, reloadedRevision)

    const freshEdit = await documentBridge.execute({
      action: 'replaceCodeRange',
      runId,
      operationId: 'op-fresh-after-reload',
      baseRevision: freshRead.revision,
      line: 1,
      column: 1,
      endLine: 1,
      endColumn: 14,
      replace: 'const a = 999',
    }) as { success: boolean; revision?: number }
    assert.equal(freshEdit.success, true, 'Agent edit with refreshed baseRevision must succeed')
    assert.equal(model.getValue(), 'const a = 999\nconst b = 200\n')

    // Case 2: Edge case — external mtime conflict with identical content still advances revision and stays clean
    const sameContent = model.getValue()
    writeExternalFile(codeFile, sameContent, 20_000)
    const revBeforeSameReload = documentBridge.getState().revision
    const dirtyBeforeSameReload = dirtyCalls
    const pushOpsBeforeSameReload = model.pushEditOperationsCalls

    await act(async () => {
      await registeredSave!()
    })

    assert.equal(isDirty, false, 'Same-content conflict reload must keep dirty state false')
    assert.equal(dirtyCalls, dirtyBeforeSameReload, 'Same-content conflict reload must not trigger onDirty')
    assert.equal(model.pushEditOperationsCalls, pushOpsBeforeSameReload, 'Same-content reload must not loop')
    assert.ok(
      documentBridge.getState().revision > revBeforeSameReload,
      'Same-content conflict reload should still advance revision',
    )
    const staleAfterSameReload = await documentBridge.execute({
      action: 'replaceCodeRange',
      runId,
      operationId: 'op-stale-same-content-reload',
      baseRevision: revBeforeSameReload,
      line: 1,
      column: 1,
      endLine: 1,
      endColumn: 14,
      replace: 'const a = 555',
    }) as { success: boolean; errorCode?: string }
    assert.equal(staleAfterSameReload.success, false)
    assert.equal(staleAfterSameReload.errorCode, 'REVISION_CONFLICT')

    // Case 3: Write-time FILE_CONFLICT reload path must also advance revision and stay clean
    const writeConflictText = 'const a = 777\nconst b = 888\n'
    fs.writeFileSync(codeFile, writeConflictText, 'utf8')
    // Keep mtime equal to baseline by failing at saveText (write-time conflict)
    const revBeforeWriteConflict = documentBridge.getState().revision
    const dirtyBeforeWriteConflict = dirtyCalls
    failSaveWithConflictOnce = true
    confirmResponse = true

    await act(async () => {
      await registeredSave!()
    })

    assert.equal(model.getValue(), writeConflictText)
    assert.equal(documentBridge.getState().plainText, writeConflictText)
    assert.equal(isDirty, false, 'Write-time conflict reload must keep dirty state false')
    assert.equal(dirtyCalls, dirtyBeforeWriteConflict, 'Write-time conflict reload must not trigger onDirty')
    assert.ok(
      documentBridge.getState().revision > revBeforeWriteConflict,
      'Write-time conflict reload must advance documentBridge revision',
    )
    const staleAfterWriteConflict = await documentBridge.execute({
      action: 'replaceCodeRange',
      runId,
      operationId: 'op-stale-write-conflict',
      baseRevision: revBeforeWriteConflict,
      line: 1,
      column: 1,
      endLine: 1,
      endColumn: 14,
      replace: 'const a = 111',
    }) as { success: boolean; errorCode?: string }
    assert.equal(staleAfterWriteConflict.success, false)
    assert.equal(staleAfterWriteConflict.errorCode, 'REVISION_CONFLICT')

    documentBridge.endRun(runId)
    await act(async () => { root.unmount() })
    console.log('PASS  CodeEditor conflict reload advances documentBridge revision and rejects stale Agent edits')
  } finally {
    Object.assign(desktopApi.files, origFiles)
    Object.assign(desktopApi.documents, origDocs)
    documentBridge.clear()
    env.cleanup()
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
}

runTests().catch((error) => {
  console.error(error)
  process.exit(1)
})
