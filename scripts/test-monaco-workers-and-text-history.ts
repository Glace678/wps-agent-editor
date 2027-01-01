import assert from 'node:assert/strict'
import Module from 'node:module'
import { mock } from 'node:test'
import {
  DEFAULT_NOTEPAD_HISTORY_CHAR_BUDGET,
  DEFAULT_TOTAL_NOTEPAD_HISTORY_CHAR_BUDGET,
  NotepadHistory,
  computeTextDelta,
  enforceAggregateHistoryBudget,
  initialNotepadHistory,
  trimNotepadHistorySnapshot,
} from '../src/lightweight-office/editors/text-editor/history'
import { getCursorPosition } from '../src/lightweight-office/editors/text-editor-utils'

interface MockWorkerInstance {
  label: string
  terminated: boolean
  terminate: () => void
}

interface MockTextModel {
  uri: { toString: () => string }
  value: string
  language: string
  disposed: boolean
  isDisposed: () => boolean
  dispose: () => void
  getValue: () => string
  getValueLength: () => number
}

const mockWorkers: MockWorkerInstance[] = []
const mockModels = new Map<string, MockTextModel>()
const eagerSyncCalls: { target: string; value: boolean }[] = []
const diagnosticsOptionsCalls: { target: string; options: Record<string, unknown> }[] = []
const defaultsResetCalls: string[] = []

function createMockWorkerClass(label: string) {
  return class MockWorker implements MockWorkerInstance {
    label = label
    terminated = false
    constructor() {
      mockWorkers.push(this)
    }
    terminate() {
      this.terminated = true
    }
  }
}

function makeMockModel(uriStr: string, value: string, language = 'typescript'): MockTextModel {
  const model: MockTextModel = {
    uri: { toString: () => uriStr },
    value,
    language,
    disposed: false,
    isDisposed() { return this.disposed },
    dispose() {
      this.disposed = true
      mockModels.delete(uriStr)
    },
    getValue() { return this.value },
    getValueLength() { return this.value.length },
  }
  mockModels.set(uriStr, model)
  return model
}

const mockMonacoModule = {
  Uri: { file: (p: string) => ({ toString: () => `file://${p}` }) },
  KeyMod: { CtrlCmd: 1, Shift: 2, Alt: 4 },
  KeyCode: { KeyS: 1, Tab: 2, KeyW: 3, KeyN: 4, F12: 5, KeyH: 6, KeyI: 7, F2: 8, KeyR: 9, F5: 10, F10: 11, F11: 12 },
  editor: {
    defineTheme: () => {},
    getModel: (uri: { toString: () => string }) => mockModels.get(uri.toString()) ?? null,
    getModels: () => [...mockModels.values()],
    createModel: (value: string, language: string, uri: { toString: () => string }) => makeMockModel(uri.toString(), value, language),
    setModelLanguage: (model: MockTextModel, language: string) => { model.language = language },
    MouseTargetType: { GUTTER_GLYPH_MARGIN: 2, GUTTER_LINE_NUMBERS: 3 },
  },
  typescript: {
    ScriptTarget: { ESNext: 99 },
    ModuleKind: { ESNext: 99 },
    ModuleResolutionKind: { NodeJs: 2 },
    JsxEmit: { ReactJSX: 4 },
    typescriptDefaults: {
      _opts: {},
      _diagOpts: { noSemanticValidation: false, noSyntaxValidation: false, onlyVisible: false },
      getCompilerOptions() { return this._opts },
      setCompilerOptions(opts: Record<string, unknown>) { this._opts = opts; defaultsResetCalls.push('ts') },
      getDiagnosticsOptions() { return this._diagOpts },
      setDiagnosticsOptions(opts: Record<string, unknown>) {
        this._diagOpts = { ...this._diagOpts, ...opts }
        diagnosticsOptionsCalls.push({ target: 'ts', options: { ...opts } })
      },
      setEagerModelSync(value: boolean) { eagerSyncCalls.push({ target: 'ts', value }) },
    },
    javascriptDefaults: {
      _opts: {},
      _diagOpts: { noSemanticValidation: true, noSyntaxValidation: false, onlyVisible: false },
      getCompilerOptions() { return this._opts },
      setCompilerOptions(opts: Record<string, unknown>) { this._opts = opts; defaultsResetCalls.push('js') },
      getDiagnosticsOptions() { return this._diagOpts },
      setDiagnosticsOptions(opts: Record<string, unknown>) {
        this._diagOpts = { ...this._diagOpts, ...opts }
        diagnosticsOptionsCalls.push({ target: 'js', options: { ...opts } })
      },
      setEagerModelSync(value: boolean) { eagerSyncCalls.push({ target: 'js', value }) },
    },
  },
  json: {
    jsonDefaults: {
      diagnosticsOptions: {},
      setDiagnosticsOptions() { defaultsResetCalls.push('json') },
    },
  },
  css: {
    cssDefaults: { options: {}, setOptions() { defaultsResetCalls.push('css') } },
    scssDefaults: { options: {}, setOptions() { defaultsResetCalls.push('scss') } },
    lessDefaults: { options: {}, setOptions() { defaultsResetCalls.push('less') } },
  },
  html: {
    htmlDefaults: { options: {}, setOptions() { defaultsResetCalls.push('html') } },
    handlebarDefaults: { options: {}, setOptions() { defaultsResetCalls.push('handlebars') } },
    razorDefaults: { options: {}, setOptions() { defaultsResetCalls.push('razor') } },
  },
}

const g = globalThis as unknown as {
  MonacoEnvironment?: { getWorker: (moduleId: string, label: string) => MockWorkerInstance }
}

const moduleWithLoad = Module as unknown as {
  _load: (request: string, parent: unknown, isMain: boolean) => unknown
}
const originalLoad = moduleWithLoad._load
moduleWithLoad._load = function patchedLoad(request: string, parent: unknown, isMain: boolean) {
  if (request.endsWith('?worker')) {
    const label = request.includes('json.worker') ? 'json'
      : request.includes('css.worker') ? 'css'
      : request.includes('html.worker') ? 'html'
      : request.includes('ts.worker') ? 'typescript'
      : 'editor'
    return { __esModule: true, default: createMockWorkerClass(label) }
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

type MonacoEnvModule = {
  configureMonacoEnvironment: () => void
  notifyCodeEditorMounted: (languageId?: string) => void
  notifyCodeEditorUnmounted: (timeoutMs?: number, languageId?: string) => void
  getActiveCodeEditorCount: () => number
  getActiveMonacoLanguageEditorCount: (languageId: string) => number
  getActiveMonacoWorkerCount: (languageId?: string) => number
  reclaimIdleMonacoWorkers: () => number
  reclaimIdleMonacoLanguageWorkers: (languageId: string) => number
  reclaimAllIdleMonacoLanguageWorkers: () => number
}

type CacheLifecycleModule = {
  evictIdleCaches: (maxAgeMs?: number, now?: number) => number
  clearAllRegisteredCaches: () => void
  getRegisteredCacheParticipantIds: () => string[]
}

type MonacoSetupModule = {
  configureMonaco: () => void
}

type MonacoDocModule = {
  MAX_CACHED_MODEL_BYTES: number
  retainMonacoModelRef: (uriKey: string) => number
  getActiveMonacoModelRefCount: (uriKey: string) => number
  getCachedCodeModelCount: () => number
  clearCachedCodeModels: () => void
  getCodeModelCacheInvalidationSnapshot: (cacheKey: string) => {
    globalEpoch: number
    pathEpoch: number
  }
  releaseManagedMonacoModel: (opts: {
    model: unknown
    cacheKey: string
    dirty: boolean
    nonUtf8: boolean
    stat: { size: number; modifiedAt: number } | null
    bytes: number
    skipCache?: boolean
    invalidationSnapshot?: { globalEpoch: number; pathEpoch: number }
  }) => 'retained' | 'cached' | 'disposed' | 'already-disposed'
}

type FileIoModule = {
  invalidatePreparedFileCache: (filePath?: string) => void
}

const MONACO_ENV_PATH = '../src/lightweight-office/utils/code-monaco-environment'
const MONACO_SETUP_PATH = '../src/lightweight-office/utils/code-monaco-setup'
const MONACO_DOC_PATH = '../src/lightweight-office/editors/use-monaco-document'
const FILE_IO_PATH = '../src/lightweight-office/utils/file-io'
const CACHE_LIFECYCLE_PATH = '../src/lib/cache-lifecycle'

// ---------------------------------------------------------------------------
// 1. Monaco worker tracking, idle teardown, cancellation, and recreation
// ---------------------------------------------------------------------------
async function testMonacoWorkerLifecycleAndEagerSync(): Promise<void> {
  const env = (await import(MONACO_ENV_PATH)) as MonacoEnvModule
  const setup = (await import(MONACO_SETUP_PATH)) as MonacoSetupModule

  env.configureMonacoEnvironment()
  setup.configureMonaco()

  // Requirement 2: eager model sync is disabled for both TS and JS defaults.
  assert.deepEqual(eagerSyncCalls, [
    { target: 'ts', value: false },
    { target: 'js', value: false },
  ])

  // onlyVisible: true is enabled for both TS and JS defaults while preserving
  // TS noSemanticValidation: false and JS noSemanticValidation: true.
  assert.deepEqual(diagnosticsOptionsCalls, [
    { target: 'ts', options: { noSemanticValidation: false, noSyntaxValidation: false, onlyVisible: true } },
    { target: 'js', options: { noSemanticValidation: true, noSyntaxValidation: false, onlyVisible: true } },
  ])
  assert.equal(mockMonacoModule.typescript.typescriptDefaults.getDiagnosticsOptions().onlyVisible, true)
  assert.equal(mockMonacoModule.typescript.typescriptDefaults.getDiagnosticsOptions().noSemanticValidation, false)
  assert.equal(mockMonacoModule.typescript.javascriptDefaults.getDiagnosticsOptions().onlyVisible, true)
  assert.equal(mockMonacoModule.typescript.javascriptDefaults.getDiagnosticsOptions().noSemanticValidation, true)

  const getWorker = g.MonacoEnvironment!.getWorker
  mock.timers.enable({ apis: ['setTimeout'] })
  try {
    // Open two code tabs and spawn all 5 worker kinds.
    env.notifyCodeEditorMounted()
    env.notifyCodeEditorMounted()
    assert.equal(env.getActiveCodeEditorCount(), 2)

    const wJson = getWorker('m', 'json')
    const wCss = getWorker('m', 'css')
    const wHtml = getWorker('m', 'html')
    const wTs = getWorker('m', 'typescript')
    const wEditor = getWorker('m', 'plaintext')
    // Only the 4 resettable language workers are tracked for idle termination;
    // the singleton EditorWorker must stay alive for Monaco's EditorWorkerClient.
    assert.equal(env.getActiveMonacoWorkerCount(), 4)

    // Direct termination (e.g., by Monaco) decrements active count idempotently.
    wHtml.terminate()
    wHtml.terminate()
    assert.equal(env.getActiveMonacoWorkerCount(), 3)

    // Closing 1 of 2 tabs must NOT terminate workers even after timeout.
    env.notifyCodeEditorUnmounted(5_000)
    assert.equal(env.getActiveCodeEditorCount(), 1)
    mock.timers.tick(10_000)
    assert.equal(env.getActiveMonacoWorkerCount(), 3)

    // Closing the last tab starts the idle timer; reopening before timeout cancels it.
    env.notifyCodeEditorUnmounted(5_000)
    assert.equal(env.getActiveCodeEditorCount(), 0)
    mock.timers.tick(2_500)
    assert.equal(env.getActiveMonacoWorkerCount(), 3)
    env.notifyCodeEditorMounted()
    mock.timers.tick(10_000)
    assert.equal(env.getActiveMonacoWorkerCount(), 3)

    // Closing the last tab and letting idle grace period elapse terminates all
    // language workers and notifies Monaco's language defaults so WorkerManagers
    // reset cleanly, while preserving the singleton EditorWorker.
    defaultsResetCalls.length = 0
    env.notifyCodeEditorUnmounted(5_000)
    mock.timers.tick(5_000)
    assert.equal(env.getActiveMonacoWorkerCount(), 0)
    assert.equal(wJson.terminated, true)
    assert.equal(wCss.terminated, true)
    assert.equal(wTs.terminated, true)
    assert.equal(wEditor.terminated, false)
    assert.ok(defaultsResetCalls.includes('ts'))
    assert.ok(defaultsResetCalls.includes('js'))
    assert.ok(defaultsResetCalls.includes('json'))
    assert.ok(defaultsResetCalls.includes('css'))
    assert.ok(defaultsResetCalls.includes('html'))

    // Re-opening a code tab cleanly spawns new workers.
    env.notifyCodeEditorMounted()
    const wTsReborn = getWorker('m', 'typescript')
    assert.equal(wTsReborn.terminated, false)
    assert.equal(env.getActiveMonacoWorkerCount(), 1)
    env.notifyCodeEditorUnmounted(1_000)
    mock.timers.tick(1_000)
    assert.equal(env.getActiveMonacoWorkerCount(), 0)
    assert.equal(wTsReborn.terminated, true)
  } finally {
    mock.timers.reset()
  }
}

// ---------------------------------------------------------------------------
// 1b. Per-language worker refcounting, tab-switch reclaim & cache-lifecycle
// ---------------------------------------------------------------------------
async function testPerLanguageWorkerReclaimAndCacheLifecycle(): Promise<void> {
  const env = (await import(MONACO_ENV_PATH)) as MonacoEnvModule
  const docMod = (await import(MONACO_DOC_PATH)) as MonacoDocModule
  const cacheLifecycle = (await import(CACHE_LIFECYCLE_PATH)) as CacheLifecycleModule

  assert.ok(
    cacheLifecycle.getRegisteredCacheParticipantIds().includes('monacoLanguageWorkers'),
    'monacoLanguageWorkers must be registered with cache-lifecycle',
  )

  const getWorker = g.MonacoEnvironment!.getWorker
  mock.timers.enable({ apis: ['setTimeout'] })
  try {
    // 1. Switch from .ts tab to .py tab while keeping a warm cached .ts model:
    //    unmount('typescript') + mount('python') keeps activeCodeEditorCount === 1.
    //    After 5000ms grace period, only typescript worker is terminated,
    //    defaultsResetCalls contains only 'ts', EditorWorker stays alive, and
    //    cachedCodeModels retains the offscreen .ts model.
    env.notifyCodeEditorMounted('typescript')
    assert.equal(env.getActiveCodeEditorCount(), 1)
    assert.equal(env.getActiveMonacoLanguageEditorCount('typescript'), 1)

    const wTs = getWorker('m', 'typescript')
    const wJson = getWorker('m', 'json')
    const wEditor = getWorker('m', 'plaintext')
    assert.equal(env.getActiveMonacoWorkerCount('typescript'), 1)
    assert.equal(env.getActiveMonacoWorkerCount('json'), 1)

    // Keep json active too so we verify only typescript is reclaimed on TS->Python switch.
    env.notifyCodeEditorMounted('json')

    const tsUri = 'file:///workspace/switch-tab.ts'
    const tsModel = makeMockModel(tsUri, 'export const v: number = 1', 'typescript')
    docMod.retainMonacoModelRef(tsUri)
    const cacheOutcome = docMod.releaseManagedMonacoModel({
      model: tsModel as never,
      cacheKey: '/workspace/switch-tab.ts',
      dirty: false,
      nonUtf8: false,
      stat: { size: 26, modifiedAt: 1000 },
      bytes: 26,
    })
    assert.equal(cacheOutcome, 'cached')
    assert.equal(docMod.getCachedCodeModelCount(), 1)

    defaultsResetCalls.length = 0
    // Close json first so we test the exact 1->0->1 React commit switch (.ts -> .py)
    env.notifyCodeEditorUnmounted(5_000, 'json')
    // Re-mount json to keep json active while testing .ts -> .py? No, test exact activeCodeEditorCount === 1:
    // Reclaim json first so state is purely 1 active .ts editor.
    mock.timers.tick(5_000)
    assert.equal(wJson.terminated, true)
    assert.equal(wTs.terminated, false)
    assert.equal(env.getActiveCodeEditorCount(), 1)
    assert.equal(env.getActiveMonacoLanguageEditorCount('typescript'), 1)

    // Now simulate .ts -> .py switch (activeCodeEditorCount: 1 -> 0 -> 1).
    defaultsResetCalls.length = 0
    env.notifyCodeEditorUnmounted(5_000, 'typescript')
    env.notifyCodeEditorMounted('python')
    assert.equal(env.getActiveCodeEditorCount(), 1)
    assert.equal(env.getActiveMonacoLanguageEditorCount('typescript'), 0)

    mock.timers.tick(5_000)
    assert.equal(wTs.terminated, true)
    assert.equal(wEditor.terminated, false)
    assert.equal(env.getActiveMonacoWorkerCount('typescript'), 0)
    assert.deepEqual(defaultsResetCalls, ['ts'])
    // Offscreen cached model must remain alive during single-language worker reclaim.
    assert.equal(docMod.getCachedCodeModelCount(), 1)
    assert.equal(tsModel.isDisposed(), false)

    // Closing the last (.py) tab triggers full reclaim and clears cachedCodeModels.
    env.notifyCodeEditorUnmounted(5_000, 'python')
    mock.timers.tick(5_000)
    assert.equal(env.getActiveCodeEditorCount(), 0)
    assert.equal(docMod.getCachedCodeModelCount(), 0)
    assert.equal(tsModel.isDisposed(), true)
    assert.equal(wEditor.terminated, false)

    // 2. Two .ts tabs open simultaneously: closing one decrements count 2 -> 1;
    //    advancing 10_000ms must NOT terminate ts.worker.
    env.notifyCodeEditorMounted('typescript')
    env.notifyCodeEditorMounted('typescript')
    assert.equal(env.getActiveMonacoLanguageEditorCount('typescript'), 2)
    const wTsMulti = getWorker('m', 'typescript')

    defaultsResetCalls.length = 0
    env.notifyCodeEditorUnmounted(5_000, 'typescript')
    assert.equal(env.getActiveMonacoLanguageEditorCount('typescript'), 1)
    mock.timers.tick(10_000)
    assert.equal(wTsMulti.terminated, false)
    assert.equal(env.getActiveMonacoWorkerCount('typescript'), 1)
    assert.deepEqual(defaultsResetCalls, [])

    // 3. Closing the last .ts tab and remounting .ts within the grace period
    //    cancels the per-language timer; advancing 10_000ms keeps ts.worker alive.
    env.notifyCodeEditorMounted('python')
    env.notifyCodeEditorUnmounted(5_000, 'typescript')
    assert.equal(env.getActiveMonacoLanguageEditorCount('typescript'), 0)
    mock.timers.tick(2_500)
    assert.equal(wTsMulti.terminated, false)
    env.notifyCodeEditorMounted('typescript')
    assert.equal(env.getActiveMonacoLanguageEditorCount('typescript'), 1)
    mock.timers.tick(10_000)
    assert.equal(wTsMulti.terminated, false)
    assert.equal(env.getActiveMonacoWorkerCount('typescript'), 1)

    // 4. While a .ts editor is active, reclaimIdleMonacoLanguageWorkers('typescript'),
    //    evictIdleCaches(), and clearAllRegisteredCaches() must NOT terminate ts.worker
    //    or trigger defaultsResetCalls.
    defaultsResetCalls.length = 0
    assert.equal(env.reclaimIdleMonacoLanguageWorkers('typescript'), 0)
    assert.equal(cacheLifecycle.evictIdleCaches(0, Date.now() + 60_000), 0)
    cacheLifecycle.clearAllRegisteredCaches()
    assert.equal(wTsMulti.terminated, false)
    assert.equal(wEditor.terminated, false)
    assert.deepEqual(defaultsResetCalls, [])

    // 5. When typescript becomes idle (count 0) while python stays active,
    //    evictIdleCaches() immediately reclaims the idle ts.worker without
    //    clearing the active python editor count.
    env.notifyCodeEditorUnmounted(15_000, 'typescript')
    assert.equal(env.getActiveCodeEditorCount(), 1)
    assert.equal(env.getActiveMonacoLanguageEditorCount('typescript'), 0)
    defaultsResetCalls.length = 0
    const evictedCount = cacheLifecycle.evictIdleCaches(0, Date.now() + 60_000)
    assert.ok(evictedCount >= 1)
    assert.equal(wTsMulti.terminated, true)
    assert.equal(env.getActiveMonacoWorkerCount('typescript'), 0)
    assert.equal(env.getActiveCodeEditorCount(), 1)
    assert.deepEqual(defaultsResetCalls, ['ts'])
    assert.equal(wEditor.terminated, false)

    // 6. Similarly, clearAllRegisteredCaches() while python is active immediately
    //    reclaims an idle javascript worker without disturbing active editor count.
    env.notifyCodeEditorMounted('javascript')
    const wJs = getWorker('m', 'javascript')
    env.notifyCodeEditorUnmounted(15_000, 'javascript')
    assert.equal(env.getActiveCodeEditorCount(), 1)
    assert.equal(env.getActiveMonacoLanguageEditorCount('javascript'), 0)
    defaultsResetCalls.length = 0
    cacheLifecycle.clearAllRegisteredCaches()
    assert.equal(wJs.terminated, true)
    assert.equal(env.getActiveMonacoWorkerCount('javascript'), 0)
    assert.equal(env.getActiveCodeEditorCount(), 1)
    assert.deepEqual(defaultsResetCalls, ['js'])
    assert.equal(wEditor.terminated, false)

    // Clean up remaining active python editor.
    env.notifyCodeEditorUnmounted(0, 'python')
    mock.timers.tick(0)
    assert.equal(env.getActiveCodeEditorCount(), 0)
    assert.equal(env.getActiveMonacoWorkerCount(), 0)
    assert.equal(wEditor.terminated, false)
  } finally {
    mock.timers.reset()
  }
}

// ---------------------------------------------------------------------------
// 2. Reused Monaco model refcounting & zero global registry leaks
// ---------------------------------------------------------------------------
async function testMonacoModelRefCountingAndDisposal(): Promise<void> {
  const docMod = (await import(MONACO_DOC_PATH)) as MonacoDocModule
  const env = (await import(MONACO_ENV_PATH)) as MonacoEnvModule

  // Case A: Reused model (already in Monaco global registry, outside cachedCodeModels)
  // that is dirty or lacks stat -> must be disposed on unmount (zero leak).
  const uriA = 'file:///workspace/reused-dirty.ts'
  const modelA = makeMockModel(uriA, 'const x = 1')
  docMod.retainMonacoModelRef(uriA)
  assert.equal(docMod.getActiveMonacoModelRefCount(uriA), 1)
  const outcomeA = docMod.releaseManagedMonacoModel({
    model: modelA as never,
    cacheKey: '/workspace/reused-dirty.ts',
    dirty: true,
    nonUtf8: false,
    stat: { size: 11, modifiedAt: 100 },
    bytes: 11,
  })
  assert.equal(outcomeA, 'disposed')
  assert.equal(modelA.isDisposed(), true)
  assert.equal(mockModels.size, 0)
  assert.equal(docMod.getActiveMonacoModelRefCount(uriA), 0)

  // Case B: Two overlapping mounts share the same URI; first unmount retains model,
  // second unmount caches it (clean + within MAX_CACHED_MODEL_BYTES), and idle teardown
  // disposes the cached model leaving zero models in Monaco's global registry.
  const uriB = 'file:///workspace/shared.ts'
  const modelB = makeMockModel(uriB, 'export const shared = true')
  docMod.retainMonacoModelRef(uriB)
  docMod.retainMonacoModelRef(uriB)
  assert.equal(docMod.getActiveMonacoModelRefCount(uriB), 2)

  const outcomeB1 = docMod.releaseManagedMonacoModel({
    model: modelB as never,
    cacheKey: '/workspace/shared.ts',
    dirty: false,
    nonUtf8: false,
    stat: { size: 26, modifiedAt: 200 },
    bytes: 26,
  })
  assert.equal(outcomeB1, 'retained')
  assert.equal(modelB.isDisposed(), false)
  assert.equal(docMod.getActiveMonacoModelRefCount(uriB), 1)
  assert.equal(docMod.getCachedCodeModelCount(), 0)

  const outcomeB2 = docMod.releaseManagedMonacoModel({
    model: modelB as never,
    cacheKey: '/workspace/shared.ts',
    dirty: false,
    nonUtf8: false,
    stat: { size: 26, modifiedAt: 200 },
    bytes: 26,
  })
  assert.equal(outcomeB2, 'cached')
  assert.equal(modelB.isDisposed(), false)
  assert.equal(docMod.getActiveMonacoModelRefCount(uriB), 0)
  assert.equal(docMod.getCachedCodeModelCount(), 1)

  // Idle worker teardown clears cached models and disposes them cleanly.
  env.reclaimIdleMonacoWorkers()
  assert.equal(docMod.getCachedCodeModelCount(), 0)
  assert.equal(modelB.isDisposed(), true)
  assert.equal(mockModels.size, 0)

  // Case C: Oversized reused model (> MAX_CACHED_MODEL_BYTES) is disposed immediately.
  const uriC = 'file:///workspace/huge.ts'
  const modelC = makeMockModel(uriC, 'x')
  docMod.retainMonacoModelRef(uriC)
  const outcomeC = docMod.releaseManagedMonacoModel({
    model: modelC as never,
    cacheKey: '/workspace/huge.ts',
    dirty: false,
    nonUtf8: false,
    stat: { size: docMod.MAX_CACHED_MODEL_BYTES + 1, modifiedAt: 300 },
    bytes: docMod.MAX_CACHED_MODEL_BYTES + 1,
  })
  assert.equal(outcomeC, 'disposed')
  assert.equal(modelC.isDisposed(), true)
  assert.equal(mockModels.size, 0)

  // Case D: Tab close calls invalidatePreparedFileCache(filePath) before unmount
  // calls releaseManagedMonacoModel -> model must be disposed with 0 cached entries,
  // while switching tabs without invalidation still caches the model.
  const fileIo = (await import(FILE_IO_PATH)) as FileIoModule
  const closedPath = '/workspace/closed-tab.ts'
  const closedUri = `file://${closedPath}`
  const closedSnapshot = docMod.getCodeModelCacheInvalidationSnapshot(closedPath)
  const closedModel = makeMockModel(closedUri, 'export const closed = 1')
  docMod.retainMonacoModelRef(closedUri)

  fileIo.invalidatePreparedFileCache(closedPath)
  const closedOutcome = docMod.releaseManagedMonacoModel({
    model: closedModel as never,
    cacheKey: closedPath,
    dirty: false,
    nonUtf8: false,
    stat: { size: 23, modifiedAt: 400 },
    bytes: 23,
    invalidationSnapshot: closedSnapshot,
  })
  assert.equal(closedOutcome, 'disposed')
  assert.equal(closedModel.isDisposed(), true)
  assert.equal(docMod.getCachedCodeModelCount(), 0)
  assert.equal(mockModels.size, 0)

  // Reopening the same path captures the new invalidation epoch and resumes normal
  // warm caching when switching away without invalidation.
  const reopenedSnapshot = docMod.getCodeModelCacheInvalidationSnapshot(closedPath)
  const reopenedModel = makeMockModel(closedUri, 'export const closed = 2')
  docMod.retainMonacoModelRef(closedUri)
  const switchedOutcome = docMod.releaseManagedMonacoModel({
    model: reopenedModel as never,
    cacheKey: closedPath,
    dirty: false,
    nonUtf8: false,
    stat: { size: 23, modifiedAt: 401 },
    bytes: 23,
    invalidationSnapshot: reopenedSnapshot,
  })
  assert.equal(switchedOutcome, 'cached')
  assert.equal(reopenedModel.isDisposed(), false)
  assert.equal(docMod.getCachedCodeModelCount(), 1)
  docMod.clearCachedCodeModels()
  assert.equal(docMod.getCachedCodeModelCount(), 0)
  assert.equal(mockModels.size, 0)

  // Case E: Global cache invalidation (invalidatePreparedFileCache()) also skips
  // recaching on unmount, and shared multi-tab models remain retained until last ref.
  const globalPath = '/workspace/global-inv.ts'
  const globalUri = `file://${globalPath}`
  const globalSnapshot = docMod.getCodeModelCacheInvalidationSnapshot(globalPath)
  const globalModel = makeMockModel(globalUri, 'export const g = true')
  docMod.retainMonacoModelRef(globalUri)
  docMod.retainMonacoModelRef(globalUri)

  fileIo.invalidatePreparedFileCache()
  const sharedRetained = docMod.releaseManagedMonacoModel({
    model: globalModel as never,
    cacheKey: globalPath,
    dirty: false,
    nonUtf8: false,
    stat: { size: 21, modifiedAt: 500 },
    bytes: 21,
    invalidationSnapshot: globalSnapshot,
  })
  assert.equal(sharedRetained, 'retained')
  assert.equal(globalModel.isDisposed(), false)
  assert.equal(docMod.getCachedCodeModelCount(), 0)

  const globalDisposed = docMod.releaseManagedMonacoModel({
    model: globalModel as never,
    cacheKey: globalPath,
    dirty: false,
    nonUtf8: false,
    stat: { size: 21, modifiedAt: 500 },
    bytes: 21,
    invalidationSnapshot: globalSnapshot,
  })
  assert.equal(globalDisposed, 'disposed')
  assert.equal(globalModel.isDisposed(), true)
  assert.equal(docMod.getCachedCodeModelCount(), 0)
  assert.equal(mockModels.size, 0)

  // Case F: Explicit skipCache: true bypasses cache even without invalidation.
  const skipPath = '/workspace/skip-cache.ts'
  const skipUri = `file://${skipPath}`
  const skipModel = makeMockModel(skipUri, 'export const skip = true')
  docMod.retainMonacoModelRef(skipUri)
  const skipOutcome = docMod.releaseManagedMonacoModel({
    model: skipModel as never,
    cacheKey: skipPath,
    dirty: false,
    nonUtf8: false,
    stat: { size: 24, modifiedAt: 600 },
    bytes: 24,
    skipCache: true,
  })
  assert.equal(skipOutcome, 'disposed')
  assert.equal(skipModel.isDisposed(), true)
  assert.equal(docMod.getCachedCodeModelCount(), 0)
  assert.equal(mockModels.size, 0)
}

// ---------------------------------------------------------------------------
// 3. NotepadHistory delta equivalence, coalescing, multi-tab & aggregate cap
// ---------------------------------------------------------------------------
function testNotepadHistoryDeltaAndAggregateCap(): void {
  // Verify computeTextDelta round-trip across diverse edits including emoji & CJK.
  const pairs: [string, string][] = [
    ['', 'hello'],
    ['hello', ''],
    ['hello world', 'hello brave world'],
    ['same', 'same'],
    ['prefix 🚀 middle 中文 suffix', 'prefix 🎉 middle 汉字 suffix'],
    ['aaa', 'aaaa'],
    ['aaaa', 'aaa'],
  ]
  for (const [before, after] of pairs) {
    const d = computeTextDelta(before, after)
    const forward = before.slice(0, d.offset) + d.inserted + before.slice(d.offset + d.removed.length)
    const backward = after.slice(0, d.offset) + d.removed + after.slice(d.offset + d.inserted.length)
    assert.equal(forward, after)
    assert.equal(backward, before)
  }

  // Verify exact Undo/Redo/coalescing/branching parity with a reference full-snapshot history.
  const history = new NotepadHistory(100_000, 600)
  const expected: { text: string; start: number; end: number; at: number }[] = [
    { text: 'line1\nline2\nline3', start: 0, end: 0, at: 0 },
  ]
  let expPos = 0
  history.reset(expected[0].text)

  const recordBoth = (text: string, start: number, end: number, at: number) => {
    history.record(text, start, end, at)
    expected.length = expPos + 1
    const last = expected[expPos]
    if (at - last.at <= 600) {
      expected[expPos] = { ...last, text }
    } else {
      expected.push({ text, start, end, at })
      expPos = expected.length - 1
    }
    assert.deepEqual(history.current, expected[expPos])
  }

  recordBoth('line1!\nline2\nline3', 5, 6, 1000)
  recordBoth('line1!!\nline2\nline3', 6, 7, 1200) // coalesced into 1000
  recordBoth('line1!!\nline2-edit\nline3', 18, 18, 2000)
  recordBoth('line1!!\nline2-edit\nline3-end', 27, 27, 3000)

  // Undo all the way to initial state and verify every entry.
  while (expPos > 0) {
    expPos -= 1
    assert.deepEqual(history.move(-1), expected[expPos])
  }
  assert.equal(history.move(-1), undefined)

  // Redo all the way to latest state.
  while (expPos < expected.length - 1) {
    expPos += 1
    assert.deepEqual(history.move(1), expected[expPos])
  }
  assert.equal(history.move(1), undefined)

  // Multi-tab parking and large-file delta memory reduction.
  const largeBase = '0123456789'.repeat(50_000) // 500,000 chars
  const tabHistory = new NotepadHistory()
  assert.ok(DEFAULT_NOTEPAD_HISTORY_CHAR_BUDGET < 20_000_000)
  assert.ok(DEFAULT_TOTAL_NOTEPAD_HISTORY_CHAR_BUDGET <= 8_000_000)
  tabHistory.reset(largeBase)
  let current = largeBase
  for (let i = 0; i < 40; i += 1) {
    current = current.slice(0, 100 + i) + 'X' + current.slice(100 + i)
    tabHistory.record(current, 101 + i, 101 + i, (i + 1) * 1000)
  }
  // 40 single-char edits on a 500 KiB file retain 40 delta chars, not 20,000,000+ snapshot chars.
  assert.equal(tabHistory.snapshot.characters, 40)
  assert.equal(tabHistory.snapshot.deltas.length, 40)

  // Undo all 40 edits and verify exact base text restoration.
  for (let i = 0; i < 40; i += 1) {
    assert.ok(tabHistory.move(-1))
  }
  assert.equal(tabHistory.current?.text, largeBase)
  assert.equal(tabHistory.canUndo, false)

  // Redo back to latest and verify aggregate cross-tab cap enforcement.
  for (let i = 0; i < 40; i += 1) {
    assert.ok(tabHistory.move(1))
  }
  assert.equal(tabHistory.current?.text, current)

  const tabA = new NotepadHistory(1_000, 600)
  tabA.reset('A')
  tabA.record('A' + '1'.repeat(200), 201, 201, 1000)
  tabA.record('A' + '1'.repeat(200) + '2'.repeat(200), 401, 401, 2000)

  const tabB = new NotepadHistory(1_000, 600)
  tabB.reset('B')
  tabB.record('B' + '3'.repeat(200), 201, 201, 1000)
  tabB.record('B' + '3'.repeat(200) + '4'.repeat(200), 401, 401, 2000)

  const tabC = new NotepadHistory(1_000, 600)
  tabC.reset('C')
  tabC.record('C' + '5'.repeat(300), 301, 301, 1000)

  const tabs = [
    { id: 'tab-a', history: tabA.snapshot },
    { id: 'tab-b', history: tabB.snapshot },
    { id: 'tab-c', history: tabC.snapshot },
  ]
  const bounded = enforceAggregateHistoryBudget(tabs, 'tab-c', 500, tabC.snapshot.characters)
  const totalAfter = bounded.reduce((sum, t) => sum + t.history.characters, 0)
  assert.ok(totalAfter <= 500, `expected aggregate <= 500, got ${totalAfter}`)
  // Active tab C is preserved untouched, and trimmed tabs still keep exact currentText.
  assert.equal(bounded[2].history, tabC.snapshot)
  assert.equal(bounded[0].history.currentText, tabA.snapshot.currentText)
  assert.equal(bounded[1].history.currentText, tabB.snapshot.currentText)

  // trimNotepadHistorySnapshot trims redo tail before undo history.
  tabA.move(-1)
  const trimmedWithRedo = trimNotepadHistorySnapshot(tabA.snapshot, 200)
  assert.equal(trimmedWithRedo.characters, 200)
  assert.equal(trimmedWithRedo.position, 1)
  assert.equal(trimmedWithRedo.deltas.length, 1)
  assert.equal(trimmedWithRedo.currentText, tabA.snapshot.currentText)

  // initialNotepadHistory starts at 0 retained delta chars.
  const initSnap = initialNotepadHistory(largeBase)
  assert.equal(initSnap.characters, 0)
  assert.equal(initSnap.currentText, largeBase)

  // Regression coverage for detached SlicedString deltas (>= 13 chars), emoji/CJK,
  // lone UTF-16 surrogates, large (> chunk size) paste/delete, and trimmed multi-tab undo/redo.
  const loneHigh = '\uD800'
  const loneLow = '\uDC00'
  const detachedPairs: [string, string][] = [
    [
      'header-' + 'a'.repeat(40) + '-tail',
      'header-' + 'b'.repeat(40) + '-tail',
    ],
    [
      'prefix-🚀🎉中文字符测试片段甲乙丙丁戊己-suffix',
      'prefix-🔥✨汉字替换内容子丑寅卯辰巳-suffix',
    ],
    [
      `before-boundary-${loneHigh}孤立高代理甲乙丙${loneLow}孤立低代理丁戊己-after-boundary`,
      `before-boundary-${loneLow}替换低代理子丑寅${loneHigh}替换高代理卯辰巳-after-boundary`,
    ],
    [
      'start-' + 'X'.repeat(25_000) + '-end',
      'start-' + 'Y'.repeat(25_000) + '-end',
    ],
    [
      'start-' + 'Z'.repeat(25_000) + '-end',
      'start--end',
    ],
    [
      'start--end',
      'start-' + `W${loneHigh}中🚀${loneLow}`.repeat(5_000) + '-end',
    ],
  ]
  for (const [before, after] of detachedPairs) {
    const d = computeTextDelta(before, after)
    assert.ok(d.removed.length >= 13 || d.inserted.length >= 13)
    const forward = before.slice(0, d.offset) + d.inserted + before.slice(d.offset + d.removed.length)
    const backward = after.slice(0, d.offset) + d.removed + after.slice(d.offset + d.inserted.length)
    assert.equal(forward, after)
    assert.equal(backward, before)
    // Verify lone UTF-16 surrogates are preserved verbatim without U+FFFD replacement.
    if (before.includes(loneHigh) || after.includes(loneHigh)) {
      assert.equal(forward.includes('\uFFFD'), false)
      assert.equal(backward.includes('\uFFFD'), false)
    }
  }

  // NotepadHistory undo/redo & coalescing with lone surrogates and >20,000-char paste/delete.
  const edgeHistory = new NotepadHistory(200_000, 600)
  const edgeBase = `doc-start-${loneHigh}alpha-beta-gamma${loneLow}-doc-end`
  const edgeStep1 = `doc-start-${loneLow}delta-epsilon-zeta-🚀中文${loneHigh}-doc-end`
  const edgeStep1Coalesced = `doc-start-${loneLow}delta-epsilon-zeta-🚀中文-coalesced-burst${loneHigh}-doc-end`
  const largePaste = 'P'.repeat(24_576) + loneHigh + '🚀中文' + loneLow
  const edgeStep2 = `doc-start-${largePaste}-doc-end`
  const edgeStep3 = 'doc-start--doc-end'

  edgeHistory.reset(edgeBase)
  edgeHistory.record(edgeStep1, 10, 10, 1000)
  edgeHistory.record(edgeStep1Coalesced, 20, 20, 1200) // coalesced
  edgeHistory.record(edgeStep2, 30, 30, 2000) // > 20,000 char paste
  edgeHistory.record(edgeStep3, 10, 10, 3000) // > 20,000 char delete

  assert.equal(edgeHistory.current?.text, edgeStep3)
  assert.equal(edgeHistory.move(-1)?.text, edgeStep2)
  assert.equal(edgeHistory.move(-1)?.text, edgeStep1Coalesced)
  assert.equal(edgeHistory.move(-1)?.text, edgeBase)
  assert.equal(edgeHistory.move(-1), undefined)
  assert.equal(edgeHistory.move(1)?.text, edgeStep1Coalesced)
  assert.equal(edgeHistory.move(1)?.text, edgeStep2)
  assert.equal(edgeHistory.move(1)?.text, edgeStep3)
  assert.equal(edgeHistory.move(1), undefined)

  // Multi-tab enforceAggregateHistoryBudget + trimNotepadHistorySnapshot undo/redo consistency
  // when deltas are detached strings >= 13 chars.
  const detachedTab1 = new NotepadHistory(5_000, 600)
  const dt1Base = 'prefix-' + 'A'.repeat(64) + '-suffix'
  const dt1Step1 = 'prefix-' + 'B'.repeat(64) + '-suffix'
  const dt1Step2 = 'prefix-' + 'C'.repeat(64) + '-suffix'
  detachedTab1.reset(dt1Base)
  detachedTab1.record(dt1Step1, 71, 71, 1000) // 128 chars
  detachedTab1.record(dt1Step2, 71, 71, 2000) // 128 chars, total 256

  const detachedTab2 = new NotepadHistory(5_000, 600)
  const dt2Base = 'header-' + 'D'.repeat(64) + '-footer'
  const dt2Step1 = 'header-' + 'E'.repeat(64) + '-footer'
  detachedTab2.reset(dt2Base)
  detachedTab2.record(dt2Step1, 71, 71, 1000) // 128 chars

  const boundedDetached = enforceAggregateHistoryBudget(
    [
      { id: 'dt-1', history: detachedTab1.snapshot },
      { id: 'dt-2', history: detachedTab2.snapshot },
    ],
    'dt-2',
    256,
    detachedTab2.snapshot.characters,
  )
  assert.equal(boundedDetached[0].history.characters, 128)
  assert.equal(boundedDetached[0].history.deltas.length, 1)
  assert.equal(boundedDetached[0].history.position, 1)
  // Restoring trimmed snapshot still undoes cleanly to dt1Step1 and redoes to dt1Step2.
  const restoredTab1 = new NotepadHistory(5_000, 600)
  restoredTab1.restore(boundedDetached[0].history)
  assert.equal(restoredTab1.current?.text, dt1Step2)
  assert.equal(restoredTab1.move(-1)?.text, dt1Step1)
  assert.equal(restoredTab1.move(-1), undefined)
  assert.equal(restoredTab1.move(1)?.text, dt1Step2)

  // trimNotepadHistorySnapshot drops redo tail first while keeping undo chain valid.
  const dt1ForTrim = new NotepadHistory(5_000, 600)
  dt1ForTrim.restore(detachedTab1.snapshot)
  assert.equal(dt1ForTrim.move(-1)?.text, dt1Step1)
  const trimmedDetached = trimNotepadHistorySnapshot(dt1ForTrim.snapshot, 128)
  assert.equal(trimmedDetached.characters, 128)
  assert.equal(trimmedDetached.position, 1)
  assert.equal(trimmedDetached.deltas.length, 1)
  const restoredTrimmed = new NotepadHistory(5_000, 600)
  restoredTrimmed.restore(trimmedDetached)
  assert.equal(restoredTrimmed.canRedo, false)
  assert.equal(restoredTrimmed.move(-1)?.text, dt1Base)
  assert.equal(restoredTrimmed.move(1)?.text, dt1Step1)
}

// ---------------------------------------------------------------------------
// 4. getCursorPosition equivalence across edge cases
// ---------------------------------------------------------------------------
function baselineGetCursorPosition(text: string, offset: number): { line: number; column: number } {
  const safeOffset = Math.max(0, Math.min(offset, text.length))
  const before = text.slice(0, safeOffset)
  const lastBreak = before.lastIndexOf('\n')
  return {
    line: before.split('\n').length,
    column: safeOffset - lastBreak,
  }
}

function testGetCursorPositionEdgeCases(): void {
  const samples = [
    '',
    'single line without newline',
    '\n',
    '\n\n\n',
    'a\nb\nc\n',
    'line1\r\nline2\r\nline3\r\n',
    'emoji 🚀\n中文行\nend',
    'a\rb\rc',
  ]
  for (const sample of samples) {
    const offsets = [-10, -1, 0, 1, 2, 3, Math.floor(sample.length / 2), sample.length - 1, sample.length, sample.length + 1, sample.length + 50]
    for (const offset of offsets) {
      assert.deepEqual(
        getCursorPosition(sample, offset),
        baselineGetCursorPosition(sample, offset),
        `mismatch for ${JSON.stringify(sample)} at offset ${offset}`,
      )
    }
  }

  // 8,192-line file verification at start, middle, and end.
  const bigLines = Array.from({ length: 8192 }, (_, i) => `log-entry-${i}: payload=ok`).join('\n')
  for (const offset of [0, 12345, Math.floor(bigLines.length / 2), bigLines.length - 1, bigLines.length]) {
    assert.deepEqual(getCursorPosition(bigLines, offset), baselineGetCursorPosition(bigLines, offset))
  }
}

async function main(): Promise<void> {
  await testMonacoWorkerLifecycleAndEagerSync()
  await testPerLanguageWorkerReclaimAndCacheLifecycle()
  await testMonacoModelRefCountingAndDisposal()
  testNotepadHistoryDeltaAndAggregateCap()
  testGetCursorPositionEdgeCases()
  console.log('Monaco worker lifecycle, model refcounting, NotepadHistory deltas, and getCursorPosition regressions passed')
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
