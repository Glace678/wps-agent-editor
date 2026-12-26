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
      getCompilerOptions() { return this._opts },
      setCompilerOptions(opts: Record<string, unknown>) { this._opts = opts; defaultsResetCalls.push('ts') },
      setEagerModelSync(value: boolean) { eagerSyncCalls.push({ target: 'ts', value }) },
    },
    javascriptDefaults: {
      _opts: {},
      getCompilerOptions() { return this._opts },
      setCompilerOptions(opts: Record<string, unknown>) { this._opts = opts; defaultsResetCalls.push('js') },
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
  if (request === 'monaco-editor') {
    return mockMonacoModule
  }
  return originalLoad.call(this, request, parent, isMain)
}

type MonacoEnvModule = {
  configureMonacoEnvironment: () => void
  notifyCodeEditorMounted: () => void
  notifyCodeEditorUnmounted: (timeoutMs?: number) => void
  getActiveCodeEditorCount: () => number
  getActiveMonacoWorkerCount: () => number
  reclaimIdleMonacoWorkers: () => number
}

type MonacoSetupModule = {
  configureMonaco: () => void
}

type MonacoDocModule = {
  MAX_CACHED_MODEL_BYTES: number
  retainMonacoModelRef: (uriKey: string) => number
  getActiveMonacoModelRefCount: (uriKey: string) => number
  getCachedCodeModelCount: () => number
  releaseManagedMonacoModel: (opts: {
    model: unknown
    cacheKey: string
    dirty: boolean
    nonUtf8: boolean
    stat: { size: number; modifiedAt: number } | null
    bytes: number
  }) => 'retained' | 'cached' | 'disposed' | 'already-disposed'
}

const MONACO_ENV_PATH = '../src/lightweight-office/utils/code-monaco-environment'
const MONACO_SETUP_PATH = '../src/lightweight-office/utils/code-monaco-setup'
const MONACO_DOC_PATH = '../src/lightweight-office/editors/use-monaco-document'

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
  await testMonacoModelRefCountingAndDisposal()
  testNotepadHistoryDeltaAndAggregateCap()
  testGetCursorPositionEdgeCases()
  console.log('Monaco worker lifecycle, model refcounting, NotepadHistory deltas, and getCursorPosition regressions passed')
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
