/**
 * Regression tests for cross-tab load-retry identity/mount guards across
 * WordEditor, ExcelEditor, and PresentationViewer, plus path-scoped Excel
 * workbook cache bypass.
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  consumeExcelCacheBypass,
  runGuardedEditorRetry,
  type MutableRefLike,
} from '../src/lightweight-office/utils/editor-retry-guard'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

interface Deferred {
  promise: Promise<void>
  resolve: () => void
  reject: (err: unknown) => void
}

function createDeferred(): Deferred {
  let resolve!: () => void
  let reject!: (err: unknown) => void
  const promise = new Promise<void>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

async function testWordRetryCrossTabAndRoundTrip(): Promise<void> {
  const activeLoadKeyRef: MutableRefLike<string | null> = { current: '/docs/a.docx:0' }
  const loadGenerationRef: MutableRefLike<number> = { current: 1 }
  const mountedRef: MutableRefLike<boolean> = { current: true }
  const retryingLoadRef: MutableRefLike<string | null> = { current: null }

  let reloadToken = 0
  let tabBDirty = false
  let tabBUnsavedText = 'initial'
  let errorCleared = 0
  const probeErrors: unknown[] = []

  // Scenario 1: Tab A clicks retry, switches to Tab B and edits before probe resolves.
  const probeA = createDeferred()
  const capturedKeyA = activeLoadKeyRef.current
  const capturedGenA = loadGenerationRef.current
  const retryPromiseA = runGuardedEditorRetry({
    capturedKey: `${capturedKeyA}#${capturedGenA}`,
    retryingKeyRef: retryingLoadRef,
    onBeforeProbe: () => {
      errorCleared += 1
    },
    probeDependencies: () => probeA.promise,
    onProbeError: (err) => {
      probeErrors.push(err)
    },
    isMounted: () => mountedRef.current,
    isIdentityCurrent: () => (
      activeLoadKeyRef.current === capturedKeyA
      && loadGenerationRef.current === capturedGenA
    ),
    onCommitReload: () => {
      reloadToken += 1
      tabBDirty = false
      tabBUnsavedText = ''
    },
  })

  // Switch to Tab B and make unsaved edits while probeA is pending.
  loadGenerationRef.current += 1
  activeLoadKeyRef.current = '/docs/b.docx:0'
  tabBDirty = true
  tabBUnsavedText = 'unsaved-word-edit'

  probeA.resolve()
  const committedA = await retryPromiseA

  assert.equal(committedA, false, 'stale Word probe after tab switch must not commit reload')
  assert.equal(errorCleared, 1)
  assert.equal(reloadToken, 0, 'Tab B must not be reloaded by Tab A stale probe')
  assert.equal(tabBDirty, true, 'Tab B dirty state must be preserved')
  assert.equal(tabBUnsavedText, 'unsaved-word-edit', 'Tab B unsaved edit must be preserved')
  assert.equal(probeErrors.length, 0)

  // Scenario 2: Tab A -> Tab B -> Tab A while probe is pending must still discard stale closure.
  loadGenerationRef.current += 1
  activeLoadKeyRef.current = '/docs/a.docx:0'
  const probeRoundTrip = createDeferred()
  const capturedKeyRT = activeLoadKeyRef.current
  const capturedGenRT = loadGenerationRef.current
  const retryRoundTrip = runGuardedEditorRetry({
    capturedKey: `${capturedKeyRT}#${capturedGenRT}`,
    retryingKeyRef: retryingLoadRef,
    probeDependencies: () => probeRoundTrip.promise,
    onProbeError: (err) => {
      probeErrors.push(err)
    },
    isMounted: () => mountedRef.current,
    isIdentityCurrent: () => (
      activeLoadKeyRef.current === capturedKeyRT
      && loadGenerationRef.current === capturedGenRT
    ),
    onCommitReload: () => {
      reloadToken += 1
    },
  })

  // Switch away to B, then back to A (same filePath + reloadToken, new generation).
  loadGenerationRef.current += 1
  activeLoadKeyRef.current = '/docs/b.docx:0'
  loadGenerationRef.current += 1
  activeLoadKeyRef.current = '/docs/a.docx:0'

  probeRoundTrip.resolve()
  const committedRT = await retryRoundTrip
  assert.equal(committedRT, false, 'A -> B -> A during pending probe must discard stale closure')
  assert.equal(reloadToken, 0)
}

async function testExcelRetryCrossTabAndScopedCacheBypass(): Promise<void> {
  const targetIdentityRef: MutableRefLike<{ filePath: string; reloadToken: number }> = {
    current: { filePath: '/sheets/a.xlsx', reloadToken: 0 },
  }
  const loadGenerationRef: MutableRefLike<number> = { current: 1 }
  const mountedRef: MutableRefLike<boolean> = { current: true }
  const retryingLoadRef: MutableRefLike<string | null> = { current: null }
  const bypassCachePathRef: MutableRefLike<string | null> = { current: null }

  let reloadToken = 0
  let tabBDirty = false
  let tabBCellValue = 'original'
  const probeErrors: unknown[] = []

  // Scenario 1: Failed Tab A clicks retry -> switches to Tab B and edits -> probe resolves.
  const probeCrossTab = createDeferred()
  const capturedIdA = targetIdentityRef.current
  const capturedGenA = loadGenerationRef.current
  const retryCrossTab = runGuardedEditorRetry({
    capturedKey: `${capturedIdA.filePath}:${capturedIdA.reloadToken}#${capturedGenA}`,
    retryingKeyRef: retryingLoadRef,
    probeDependencies: () => probeCrossTab.promise,
    onProbeError: (err) => {
      probeErrors.push(err)
    },
    isMounted: () => mountedRef.current,
    isIdentityCurrent: () => (
      targetIdentityRef.current.filePath === capturedIdA.filePath
      && targetIdentityRef.current.reloadToken === capturedIdA.reloadToken
      && loadGenerationRef.current === capturedGenA
    ),
    onCommitReload: () => {
      bypassCachePathRef.current = capturedIdA.filePath
      reloadToken += 1
      tabBDirty = false
      tabBCellValue = ''
    },
  })

  loadGenerationRef.current += 1
  targetIdentityRef.current = { filePath: '/sheets/b.xlsx', reloadToken }
  tabBDirty = true
  tabBCellValue = 'unsaved-excel-edit'

  probeCrossTab.resolve()
  const committedCrossTab = await retryCrossTab

  assert.equal(committedCrossTab, false, 'stale Excel probe after tab switch must not reload Tab B')
  assert.equal(reloadToken, 0)
  assert.equal(bypassCachePathRef.current, null, 'stale Excel probe must not arm cache bypass')
  assert.equal(tabBDirty, true)
  assert.equal(tabBCellValue, 'unsaved-excel-edit')

  // Scenario 2: Single-tab retry succeeds (even if probe throws) and bypasses cache ONCE for that path only.
  loadGenerationRef.current += 1
  targetIdentityRef.current = { filePath: '/sheets/a.xlsx', reloadToken }
  const capturedSingle = targetIdentityRef.current
  const capturedSingleGen = loadGenerationRef.current
  const probeFail = createDeferred()
  const retrySingle = runGuardedEditorRetry({
    capturedKey: `${capturedSingle.filePath}:${capturedSingle.reloadToken}#${capturedSingleGen}`,
    retryingKeyRef: retryingLoadRef,
    probeDependencies: () => probeFail.promise,
    onProbeError: (err) => {
      probeErrors.push(err)
    },
    isMounted: () => mountedRef.current,
    isIdentityCurrent: () => (
      targetIdentityRef.current.filePath === capturedSingle.filePath
      && targetIdentityRef.current.reloadToken === capturedSingle.reloadToken
      && loadGenerationRef.current === capturedSingleGen
    ),
    onCommitReload: () => {
      bypassCachePathRef.current = capturedSingle.filePath
      reloadToken += 1
    },
  })

  probeFail.reject(new Error('probe timeout'))
  const committedSingle = await retrySingle

  assert.equal(committedSingle, true, 'single-tab retry must still reload after caught probe error')
  assert.equal(probeErrors.length, 1)
  assert.equal(reloadToken, 1)
  assert.equal(bypassCachePathRef.current, '/sheets/a.xlsx')

  // Explicit reload of /sheets/a.xlsx consumes the one-shot bypass marker.
  const cachedFiles = new Set(['/sheets/a.xlsx', '/sheets/b.xlsx'])
  const bypassA = consumeExcelCacheBypass(bypassCachePathRef, '/sheets/a.xlsx')
  const mayHitCacheA = !bypassA && cachedFiles.has('/sheets/a.xlsx')
  assert.equal(bypassA, true, 'explicit retry must bypass cache for /sheets/a.xlsx')
  assert.equal(mayHitCacheA, false)
  assert.equal(bypassCachePathRef.current, null, 'bypass marker must clear immediately after load reads it')

  // Switching to cached /sheets/b.xlsx with reloadToken === 1 must still hit xlsxWorkbookCache.
  const bypassB = consumeExcelCacheBypass(bypassCachePathRef, '/sheets/b.xlsx')
  const mayHitCacheB = !bypassB && cachedFiles.has('/sheets/b.xlsx')
  assert.equal(bypassB, false, 'switching to another cached Excel tab must hit cache even when reloadToken > 0')
  assert.equal(mayHitCacheB, true)

  // Scenario 3: Conflict reload sets bypass for /sheets/a.xlsx, then user switches to /sheets/b.xlsx before load runs.
  bypassCachePathRef.current = '/sheets/a.xlsx'
  const bypassBWhenStaleA = consumeExcelCacheBypass(bypassCachePathRef, '/sheets/b.xlsx')
  assert.equal(bypassBWhenStaleA, false, 'bypass for /sheets/a.xlsx must not disable cache for /sheets/b.xlsx')
  assert.equal(bypassCachePathRef.current, null, 'stale bypass marker must be cleared on path mismatch')
  assert.equal(
    consumeExcelCacheBypass(bypassCachePathRef, '/sheets/a.xlsx'),
    false,
    'returning later to /sheets/a.xlsx must not spuriously bypass cache',
  )
}

async function testPresentationRetryCrossTabAndSessionIdentity(): Promise<void> {
  interface FakeSession {
    filePath: string
    bytes: Uint8Array | null
  }

  const sessionA: FakeSession = { filePath: '/slides/a.pptx', bytes: new Uint8Array([1]) }
  const sessionB: FakeSession = { filePath: '/slides/b.pptx', bytes: new Uint8Array([2]) }
  const activeFileRef: MutableRefLike<FakeSession> = { current: sessionA }
  const mountedRef: MutableRefLike<boolean> = { current: true }
  const retryingFileRef: MutableRefLike<FakeSession | null> = { current: null }

  let retryToken = 0
  let viewerBAlive = true
  const invalidated: string[] = []

  const probeA = createDeferred()
  const capturedA = activeFileRef.current
  const retryA = runGuardedEditorRetry({
    capturedKey: capturedA,
    retryingKeyRef: retryingFileRef,
    onBeforeProbe: () => {
      capturedA.bytes = null
      invalidated.push(capturedA.filePath)
    },
    probeDependencies: () => probeA.promise,
    onProbeError: () => {},
    isMounted: () => mountedRef.current,
    isIdentityCurrent: () => activeFileRef.current === capturedA,
    onCommitReload: () => {
      retryToken += 1
      viewerBAlive = false
    },
  })

  // Switch to Tab B while probeA is pending.
  activeFileRef.current = sessionB
  probeA.resolve()
  const committed = await retryA

  assert.equal(committed, false, 'stale Presentation probe after tab switch must not bump retryToken')
  assert.equal(retryToken, 0)
  assert.equal(viewerBAlive, true, 'Tab B PptxViewer must not be destroyed by Tab A stale probe')
  assert.equal(sessionA.bytes, null)
  assert.deepEqual(sessionB.bytes, new Uint8Array([2]))
  assert.deepEqual(invalidated, ['/slides/a.pptx'])

  // Switching back to /slides/a.pptx creates a new PresentationFileSession object.
  const sessionA2: FakeSession = { filePath: '/slides/a.pptx', bytes: new Uint8Array([3]) }
  activeFileRef.current = sessionA2
  const probeA2 = createDeferred()
  const retryA2 = runGuardedEditorRetry({
    capturedKey: sessionA2,
    retryingKeyRef: retryingFileRef,
    probeDependencies: () => probeA2.promise,
    onProbeError: () => {},
    isMounted: () => mountedRef.current,
    isIdentityCurrent: () => activeFileRef.current === sessionA2,
    onCommitReload: () => {
      retryToken += 1
    },
  })
  probeA2.resolve()
  assert.equal(await retryA2, true, 'retry on current Presentation session must bump retryToken')
  assert.equal(retryToken, 1)
}

async function testUnmountAndReentryGuards(): Promise<void> {
  const mountedRef: MutableRefLike<boolean> = { current: true }
  const activeKeyRef: MutableRefLike<string> = { current: 'tab-a#1' }
  const retryingKeyRef: MutableRefLike<string | null> = { current: null }

  let probeCalls = 0
  let commitCalls = 0
  const probe1 = createDeferred()

  const firstClick = runGuardedEditorRetry({
    capturedKey: 'tab-a#1',
    retryingKeyRef,
    probeDependencies: () => {
      probeCalls += 1
      return probe1.promise
    },
    onProbeError: () => {},
    isMounted: () => mountedRef.current,
    isIdentityCurrent: () => activeKeyRef.current === 'tab-a#1',
    onCommitReload: () => {
      commitCalls += 1
    },
  })

  // Double-clicking retry on the same failed tab is ignored while probe1 is in flight.
  const duplicateClick = await runGuardedEditorRetry({
    capturedKey: 'tab-a#1',
    retryingKeyRef,
    probeDependencies: async () => {
      probeCalls += 1
    },
    onProbeError: () => {},
    isMounted: () => mountedRef.current,
    isIdentityCurrent: () => activeKeyRef.current === 'tab-a#1',
    onCommitReload: () => {
      commitCalls += 1
    },
  })
  assert.equal(duplicateClick, false, 'duplicate click on same failed load must be ignored')
  assert.equal(probeCalls, 1)

  // Switching to another failed tab B while tab A probe is pending must NOT be blocked by tab A.
  activeKeyRef.current = 'tab-b#2'
  const probeB = createDeferred()
  const clickB = runGuardedEditorRetry({
    capturedKey: 'tab-b#2',
    retryingKeyRef,
    probeDependencies: () => {
      probeCalls += 1
      return probeB.promise
    },
    onProbeError: () => {},
    isMounted: () => mountedRef.current,
    isIdentityCurrent: () => activeKeyRef.current === 'tab-b#2',
    onCommitReload: () => {
      commitCalls += 1
    },
  })
  assert.equal(probeCalls, 2, 'retry on a newly switched failed tab must not be blocked by stale tab probe')

  probeB.resolve()
  assert.equal(await clickB, true)
  assert.equal(commitCalls, 1)

  probe1.resolve()
  assert.equal(await firstClick, false)
  assert.equal(commitCalls, 1)

  // Unmount while probe is pending must not trigger state updates on resolve OR reject.
  activeKeyRef.current = 'tab-c#3'
  const probeUnmount = createDeferred()
  const unmountRetry = runGuardedEditorRetry({
    capturedKey: 'tab-c#3',
    retryingKeyRef,
    probeDependencies: () => probeUnmount.promise,
    onProbeError: () => {},
    isMounted: () => mountedRef.current,
    isIdentityCurrent: () => activeKeyRef.current === 'tab-c#3',
    onCommitReload: () => {
      commitCalls += 1
    },
  })

  mountedRef.current = false
  probeUnmount.resolve()
  assert.equal(await unmountRetry, false, 'unmounted component must not commit reload after probe settles')
  assert.equal(commitCalls, 1)
}

function testSourceWiringInAllThreeEditors(): void {
  const wordSrc = readFileSync(
    path.join(root, 'src/lightweight-office/editors/WordEditor.tsx'),
    'utf8',
  )
  const excelSrc = readFileSync(
    path.join(root, 'src/lightweight-office/editors/ExcelEditor.tsx'),
    'utf8',
  )
  const pptSrc = readFileSync(
    path.join(root, 'src/lightweight-office/editors/PresentationViewer.tsx'),
    'utf8',
  )

  // WordEditor wiring
  assert.match(wordSrc, /const mountedRef = useRef\(true\)/, 'WordEditor must declare mountedRef')
  assert.match(wordSrc, /const loadGenerationRef = useRef\(0\)/, 'WordEditor must declare loadGenerationRef')
  assert.match(wordSrc, /loadGenerationRef\.current \+= 1/, 'WordEditor cleanup must increment loadGenerationRef')
  assert.match(wordSrc, /mountedRef\.current = false/, 'WordEditor unmount cleanup must set mountedRef.current = false')
  assert.match(wordSrc, /runGuardedEditorRetry\(/, 'WordEditor retry must use runGuardedEditorRetry')
  assert.match(
    wordSrc,
    /activeLoadKeyRef\.current === capturedLoadKey[\s\S]*?loadGenerationRef\.current === capturedGeneration/,
    'WordEditor retry must check activeLoadKeyRef and loadGenerationRef after probeDependencies()',
  )

  // ExcelEditor wiring
  assert.match(excelSrc, /const bypassCachePathRef = useRef<string \| null>\(null\)/, 'ExcelEditor must declare bypassCachePathRef')
  assert.match(excelSrc, /const mountedRef = useRef\(true\)/, 'ExcelEditor must declare mountedRef')
  assert.match(excelSrc, /mountedRef\.current = false/, 'ExcelEditor unmount cleanup must set mountedRef.current = false')
  assert.doesNotMatch(
    excelSrc,
    /reloadToken === 0 && hasCachedWorkbookSheets/,
    'ExcelEditor must not gate xlsxWorkbookCache on global reloadToken === 0',
  )
  assert.match(
    excelSrc,
    /const bypassCache = consumeExcelCacheBypass\(bypassCachePathRef, filePath\)[\s\S]*?const mayHitCache = !bypassCache && hasCachedWorkbookSheets\(filePath\)/,
    'ExcelEditor load() must use consumeExcelCacheBypass(bypassCachePathRef, filePath)',
  )
  const conflictBypassMatches = excelSrc.match(/bypassCachePathRef\.current = filePath\r?\n\s*setReloadToken/g) ?? []
  assert.equal(
    conflictBypassMatches.length,
    2,
    'ExcelEditor must arm bypassCachePathRef before both conflict-reload setReloadToken calls',
  )
  assert.match(
    excelSrc,
    /bypassCachePathRef\.current = capturedIdentity\.filePath\r?\n\s*setReloadToken/,
    'ExcelEditor retry must arm bypassCachePathRef before setReloadToken',
  )
  assert.match(
    excelSrc,
    /targetIdentityRef\.current\.filePath === capturedIdentity\.filePath[\s\S]*?targetIdentityRef\.current\.reloadToken === capturedIdentity\.reloadToken[\s\S]*?loadGenerationRef\.current === capturedGeneration/,
    'ExcelEditor retry must check targetIdentityRef and loadGenerationRef after probeDependencies()',
  )

  // PresentationViewer wiring
  assert.match(pptSrc, /const mountedRef = useRef\(true\)/, 'PresentationViewer must declare mountedRef')
  assert.match(pptSrc, /mountedRef\.current = false/, 'PresentationViewer unmount cleanup must set mountedRef.current = false')
  assert.match(pptSrc, /runGuardedEditorRetry\(/, 'PresentationViewer retry must use runGuardedEditorRetry')
  assert.match(
    pptSrc,
    /isIdentityCurrent:\s*\(\)\s*=>\s*activeFileRef\.current === capturedFile/,
    'PresentationViewer retry must check activeFileRef.current === capturedFile after probeDependencies()',
  )
}

async function run(): Promise<void> {
  await testWordRetryCrossTabAndRoundTrip()
  await testExcelRetryCrossTabAndScopedCacheBypass()
  await testPresentationRetryCrossTabAndSessionIdentity()
  await testUnmountAndReentryGuards()
  testSourceWiringInAllThreeEditors()
  console.log('test-editor-retry-guards: all assertions passed')
}

run().catch((err) => {
  console.error(err)
  process.exit(1)
})
