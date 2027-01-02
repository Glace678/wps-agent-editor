import assert from 'node:assert/strict'
import fs from 'node:fs'
import Module from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { JSDOM } from 'jsdom'
import type { DocumentOperationResult } from '@/types/document'

interface MockRange {
  startLineNumber: number
  startColumn: number
  endLineNumber: number
  endColumn: number
}

interface MockEdit {
  range: MockRange
  text: string
}

interface MockModel {
  uri: { toString: () => string }
  value: string
  language: string
  versionId: number
  disposed: boolean
  listeners: Set<() => void>
  isDisposed: () => boolean
  dispose: () => void
  getValue: () => string
  setValue: (next: string) => void
  getAlternativeVersionId: () => number
  getValueLength: () => number
  getLineCount: () => number
  getLineMaxColumn: (line: number) => number
  getFullModelRange: () => MockRange
  pushEditOperations: (_before: unknown, edits: MockEdit[]) => null
  pushStackElement: () => void
}

const mockModels = new Map<string, MockModel>()

function lineColToOffset(text: string, lineNumber: number, column: number): number {
  const lines = text.split('\n')
  let offset = 0
  for (let i = 0; i < lineNumber - 1 && i < lines.length; i += 1) {
    offset += lines[i].length + 1
  }
  return offset + Math.max(0, column - 1)
}

function applyEditsToValue(value: string, edits: MockEdit[]): string {
  let next = value
  for (const edit of edits) {
    const start = lineColToOffset(next, edit.range.startLineNumber, edit.range.startColumn)
    const end = lineColToOffset(next, edit.range.endLineNumber, edit.range.endColumn)
    next = next.slice(0, start) + edit.text + next.slice(end)
  }
  return next
}

function makeMockModel(uriStr: string, value: string, language = 'typescript'): MockModel {
  const model: MockModel = {
    uri: { toString: () => uriStr },
    value,
    language,
    versionId: 1,
    disposed: false,
    listeners: new Set(),
    isDisposed() {
      return this.disposed
    },
    dispose() {
      this.disposed = true
      mockModels.delete(uriStr)
    },
    getValue() {
      return this.value
    },
    setValue(next: string) {
      this.value = next
      this.versionId += 1
      for (const listener of this.listeners) listener()
    },
    getAlternativeVersionId() {
      return this.versionId
    },
    getValueLength() {
      return this.value.length
    },
    getLineCount() {
      return this.value.split('\n').length
    },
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
    pushEditOperations(_before: unknown, edits: MockEdit[]) {
      const next = applyEditsToValue(this.value, edits)
      this.setValue(next)
      return null
    },
    pushStackElement() {},
  }
  mockModels.set(uriStr, model)
  return model
}

function makeMockEditor(model: MockModel) {
  const domNode = document.createElement('div')
  let position = { lineNumber: 1, column: 1 }
  return {
    getDomNode: () => domNode,
    getModel: () => model,
    getPosition: () => position,
    getScrolledVisiblePosition: () => ({ top: 0, left: 0, height: 18 }),
    setPosition: (next: { lineNumber: number; column: number }) => {
      position = { ...next }
    },
    revealLineInCenter: () => {},
    revealPositionInCenter: () => {},
    focus: () => {},
    saveViewState: () => null,
    restoreViewState: () => {},
    createDecorationsCollection: () => ({ set: () => {}, clear: () => {} }),
    onDidChangeModelContent: (listener: () => void) => {
      model.listeners.add(listener)
      return {
        dispose: () => {
          model.listeners.delete(listener)
        },
      }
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
      const next = applyEditsToValue(model.getValue(), edits)
      model.setValue(next)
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
    createModel: (value: string, language: string, uri: { toString: () => string }) =>
      makeMockModel(uri.toString(), value, language),
    setModelLanguage: (model: MockModel, language: string) => {
      model.language = language
    },
    create: (_host: unknown, options: { model: MockModel }) => makeMockEditor(options.model),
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
    typescriptDefaults: {
      getCompilerOptions: () => ({}),
      setCompilerOptions: () => {},
      setEagerModelSync: () => {},
    },
    javascriptDefaults: {
      getCompilerOptions: () => ({}),
      setCompilerOptions: () => {},
      setEagerModelSync: () => {},
    },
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
    return {
      __esModule: true,
      default: class MockWorker {
        terminate() {}
      },
    }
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
    ResizeObserver: class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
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

function writeExternalFile(filePath: string, content: string, bumpMs = 5_000): void {
  fs.writeFileSync(filePath, content, 'utf8')
  const stat = fs.statSync(filePath)
  const nextSec = (stat.mtimeMs + bumpMs) / 1000
  fs.utimesSync(filePath, nextSec, nextSec)
}

async function flushTicks(count = 6): Promise<void> {
  for (let i = 0; i < count; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

async function testCodeEditorConflictReloadAdvancesRevision(): Promise<void> {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wae-code-conflict-reload-'))
  const env = createDomEnv()

  const { desktopApi } = await import('../src/platform/index')
  const { documentBridge } = await import('../src/lightweight-office/agent/document-bridge')
  const { invalidatePreparedFileCache } = await import('../src/lightweight-office/utils/file-io')
  const { clearCachedCodeModels } = await import('../src/lightweight-office/editors/use-monaco-document')
  const { useEditorStore } = await import('../src/stores/editor.store')
  const { act, createElement } = await import('react')
  const { createRoot } = await import('react-dom/client')
  const { CodeEditor } = await import('../src/lightweight-office/editors/CodeEditor')

  const origFiles = { ...desktopApi.files }
  const origDocs = { ...desktopApi.documents }

  let confirmResponse = true
  const confirmCalls: string[] = []
  env.window.confirm = (message?: string) => {
    confirmCalls.push(String(message ?? ''))
    return confirmResponse
  }

  desktopApi.files.stat = async (p: string) => statRealFile(p)
  desktopApi.documents.readFile = async (p: string) => new Uint8Array(fs.readFileSync(p))
  desktopApi.documents.saveText = async (p: string, content: string) => {
    fs.writeFileSync(p, content, 'utf8')
    return { success: true }
  }

  try {
    invalidatePreparedFileCache()
    clearCachedCodeModels()
    mockModels.clear()
    documentBridge.clear()

    const codeFile = path.join(tmpDir, 'conflict-reload.ts')
    const initialText = 'export const count = 1\n'
    const externalText = 'export const count = 42 // external\n'
    fs.writeFileSync(codeFile, initialText, 'utf8')

    useEditorStore.getState().setCurrentFile(codeFile, path.basename(codeFile))
    useEditorStore.getState().setIsDirty(false)

    let registeredSave: (() => Promise<void>) | null = null
    let dirtyCalls = 0
    const dirtyChangeHistory: boolean[] = []
    let saveSuccessCalls = 0
    let readyCalls = 0
    const container = document.getElementById('root')!
    const root = createRoot(container)

    await act(async () => {
      root.render(createElement(CodeEditor, {
        filePath: codeFile,
        onReady: () => {
          readyCalls += 1
        },
        onDirty: () => {
          dirtyCalls += 1
          useEditorStore.getState().setIsDirty(true)
        },
        onDirtyChange: (dirty: boolean) => {
          dirtyChangeHistory.push(dirty)
          useEditorStore.getState().setIsDirty(dirty)
        },
        onSaveSuccess: () => {
          saveSuccessCalls += 1
          useEditorStore.getState().setIsDirty(false)
        },
        onRegisterSave: (fn) => {
          registeredSave = fn
        },
      }))
      await flushTicks()
    })

    assert.ok(readyCalls >= 1, 'CodeEditor should become ready')
    assert.ok(registeredSave, 'CodeEditor should register saveCurrent')
    const model = mockModels.get(`file://${codeFile}`)
    assert.ok(model, 'Monaco model should be mounted')
    assert.equal(model.getValue(), initialText)
    assert.equal(documentBridge.getState().plainText, initialText)
    assert.equal(documentBridge.getState().revision, 0)

    // Agent reads document before conflict reload and captures baseRevision = 0.
    const initialRead = (await documentBridge.execute({
      action: 'readDocument',
    })) as DocumentOperationResult
    assert.equal(initialRead.success, true)
    const staleBaseRevision = initialRead.revision ?? documentBridge.getState().revision
    assert.equal(staleBaseRevision, 0)

    // External change on disk, user triggers save and chooses Reload (decision === 'reload').
    writeExternalFile(codeFile, externalText, 5_000)
    const dirtyCallsBeforeReload = dirtyCalls
    const dirtyChangeLenBeforeReload = dirtyChangeHistory.length
    const saveSuccessBeforeReload = saveSuccessCalls
    confirmResponse = true

    await act(async () => {
      await registeredSave!()
    })

    assert.equal(confirmCalls.length, 1, 'External disk modification should prompt save conflict')
    assert.equal(saveSuccessCalls, saveSuccessBeforeReload + 1, 'Conflict reload should invoke onSaveSuccess')
    assert.equal(dirtyCalls, dirtyCallsBeforeReload, 'Conflict reload must not fire onDirty')
    assert.equal(
      dirtyChangeHistory.slice(dirtyChangeLenBeforeReload).includes(true),
      false,
      'Conflict reload must not mark editor dirty via onDirtyChange(true)',
    )
    assert.equal(useEditorStore.getState().isDirty, false, 'Editor store must remain clean after reload')
    assert.equal(model.getValue(), externalText, 'Monaco model should reflect reloaded disk content')
    assert.equal(
      documentBridge.getState().plainText,
      externalText,
      'documentBridge plainText must match reloaded model content',
    )

    const revisionAfterReload = documentBridge.getState().revision
    assert.ok(
      revisionAfterReload > staleBaseRevision,
      `documentBridge revision must advance after conflict reload (expected > ${staleBaseRevision}, got ${revisionAfterReload})`,
    )

    // Stale Agent edit using pre-reload baseRevision MUST fail with REVISION_CONFLICT.
    const staleEdit = (await documentBridge.execute({
      action: 'replaceCodeRange',
      baseRevision: staleBaseRevision,
      line: 1,
      column: 1,
      endLine: 1,
      endColumn: 23,
      replace: 'export const count = 999',
    })) as DocumentOperationResult
    assert.equal(staleEdit.success, false, 'Stale Agent edit must be rejected after conflict reload')
    assert.equal(staleEdit.errorCode, 'REVISION_CONFLICT')
    assert.equal(model.getValue(), externalText, 'Rejected stale edit must not mutate model content')

    // After re-reading, Agent edit with the fresh revision MUST succeed.
    const freshRead = (await documentBridge.execute({
      action: 'readDocument',
    })) as DocumentOperationResult
    assert.equal(freshRead.success, true)
    assert.equal(freshRead.revision, revisionAfterReload)

    const freshEdit = (await documentBridge.execute({
      action: 'replaceCodeRange',
      baseRevision: freshRead.revision,
      line: 1,
      column: 22,
      endLine: 1,
      endColumn: 24,
      replace: '100',
    })) as DocumentOperationResult
    assert.equal(freshEdit.success, true, 'Fresh Agent edit after re-read must succeed')
    assert.equal(model.getValue(), 'export const count = 100 // external\n')
    assert.equal(documentBridge.getState().plainText, 'export const count = 100 // external\n')
    assert.equal(documentBridge.getState().revision, revisionAfterReload + 1)

    // Edge case: conflict reload with identical text content keeps editor clean, advances revision, and does not loop.
    const identicalText = model.getValue()
    writeExternalFile(codeFile, identicalText, 10_000)
    const revBeforeIdenticalReload = documentBridge.getState().revision
    const dirtyCallsBeforeIdentical = dirtyCalls
    const dirtyChangeLenBeforeIdentical = dirtyChangeHistory.length

    await act(async () => {
      await registeredSave!()
    })

    assert.equal(model.getValue(), identicalText)
    assert.equal(documentBridge.getState().plainText, identicalText)
    assert.equal(dirtyCalls, dirtyCallsBeforeIdentical, 'Identical-content reload must not fire onDirty')
    assert.equal(
      dirtyChangeHistory.slice(dirtyChangeLenBeforeIdentical).includes(true),
      false,
      'Identical-content reload must not mark editor dirty',
    )
    assert.equal(useEditorStore.getState().isDirty, false)
    assert.ok(
      documentBridge.getState().revision > revBeforeIdenticalReload,
      'Identical-content conflict reload must still advance revision cleanly',
    )

    await act(async () => {
      root.unmount()
    })
  } finally {
    documentBridge.clear()
    Object.assign(desktopApi.files, origFiles)
    Object.assign(desktopApi.documents, origDocs)
    env.cleanup()
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
}

testCodeEditorConflictReloadAdvancesRevision()
  .then(() => {
    console.log('CodeEditor conflict reload revision regression passed')
  })
  .catch((error) => {
    console.error(error)
    process.exit(1)
  })
