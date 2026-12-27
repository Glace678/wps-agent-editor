/**
 * Regression test: off-screen forced PDF re-renders must evict stale cached
 * bitmaps (and clear stale in-flight renders) before clearing forcedRerenderRef
 * so scrolling back always dispatches a fresh render, while visible forced pages
 * keep their old bitmap as a placeholder until the fresh render resolves.
 */
import assert from 'node:assert/strict'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import type { PdfPageInfo, PdfRenderResult, PdfRotation } from '../src/lightweight-office/pdf/mupdf-protocol'
import { MuPdfClientError } from '../src/lightweight-office/pdf/mupdf-client'

interface MockBitmap {
  id: string
  width: number
  height: number
  closed: boolean
  close(): void
}

interface RenderedPage {
  bitmap?: ImageBitmap
  rgba?: ArrayBuffer
  renderId: number
  targetWidth: number
  rotation: PdfRotation
  deviceScale: number
  width: number
  height: number
  decodedBytes: number
}

interface InFlightRender {
  width: number
  rotation: PdfRotation
  sequence: number
  priority?: 'high' | 'low'
  forcedTick?: number
  epoch?: number
}

interface PdfRenderClient {
  render(
    pageIndex: number,
    targetWidth: number,
    rotation: PdfRotation,
    options?: { priority?: 'high' | 'low'; epoch?: number },
  ): Promise<PdfRenderResult>
}

interface PdfVisibleRendersDispatchOptions {
  clientRef: { current: PdfRenderClient | null }
  pages: PdfPageInfo[]
  visiblePages?: number[]
  renderTargets: number[]
  renderTargetsRef: { current: Set<number> }
  prevRenderConfigRef: {
    current: {
      client?: PdfRenderClient | null
      devicePixelRatio?: number
      displayWidth: number
      rotation: PdfRotation
      pagesLength: number
      targetsKey: string
    }
  }
  displayWidth: number
  rotation: PdfRotation
  renderEpochRef: { current: number }
  inFlightRendersRef: { current: Map<number, InFlightRender> }
  renderedPagesRef: { current: Map<number, RenderedPage> }
  setRenderRevision: (update: number | ((value: number) => number)) => void
  devicePixelRatio: number
  forcedRerenderRef: { current: Set<number> }
  renderSequenceRef: { current: Map<number, number> }
  renderDispatchTick?: number
}

interface VisibleRendersModule {
  consumeForcedRerenders: (
    forcedRerenders: Set<number>,
    targets: ReadonlySet<number>,
    targetWidthAll: number,
    renderedPages: Map<number, RenderedPage>,
    inFlightRenders: Map<number, InFlightRender>,
    onEvict?: (rendered: RenderedPage) => void,
  ) => { staleWidths: Map<number, number>; evictedCachedBitmap: boolean }
  dispatchPdfVisibleRenders: (
    options: PdfVisibleRendersDispatchOptions,
    client: PdfRenderClient,
  ) => void
}

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const visibleRendersModuleUrl = pathToFileURL(
  path.join(rootDir, 'src', 'lightweight-office', 'editors', 'use-pdf-visible-renders.tsx'),
).href

let consumeForcedRerenders: VisibleRendersModule['consumeForcedRerenders']
let dispatchPdfVisibleRenders: VisibleRendersModule['dispatchPdfVisibleRenders']

interface DeferredRender {
  pageIndex: number
  width: number
  rotation: PdfRotation
  resolveBitmap: (tag: string) => MockBitmap
  resolveRgba: () => void
  reject: (error: unknown) => void
}

function makeFakeClient(closedTags: string[]) {
  const requests: DeferredRender[] = []
  const client: PdfRenderClient = {
    render(pageIndex: number, targetWidth: number, rotation: PdfRotation): Promise<PdfRenderResult> {
      return new Promise<PdfRenderResult>((resolve, reject) => {
        const height = Math.round(targetWidth * 1.4)
        requests.push({
          pageIndex,
          width: targetWidth,
          rotation,
          resolveBitmap(tag: string) {
            const bitmap: MockBitmap = {
              id: tag,
              width: targetWidth,
              height,
              closed: false,
              close() {
                this.closed = true
                closedTags.push(tag)
              },
            }
            resolve({
              pageIndex,
              width: targetWidth,
              height,
              bitmap: bitmap as unknown as ImageBitmap,
            })
            return bitmap
          },
          resolveRgba() {
            resolve({
              pageIndex,
              width: targetWidth,
              height,
              rgba: new ArrayBuffer(targetWidth * height * 4),
            })
          },
          reject(error: unknown) {
            reject(error)
          },
        })
      })
    },
  }
  return { client, requests }
}

function makeHarness(pageCount = 12) {
  const closedTags: string[] = []
  const { client, requests } = makeFakeClient(closedTags)
  const pages: PdfPageInfo[] = Array.from({ length: pageCount }, (_, index) => ({
    index,
    width: 600,
    height: 840,
  }))
  let revision = 0
  const state: PdfVisibleRendersDispatchOptions = {
    clientRef: { current: client },
    pages,
    visiblePages: [0],
    renderTargets: [0, 1],
    renderTargetsRef: { current: new Set([0, 1]) },
    prevRenderConfigRef: {
      current: {
        client: null,
        devicePixelRatio: 0,
        displayWidth: 0,
        rotation: 0,
        pagesLength: 0,
        targetsKey: '',
      },
    },
    displayWidth: 500,
    rotation: 0,
    renderEpochRef: { current: 0 },
    inFlightRendersRef: { current: new Map<number, InFlightRender>() },
    renderedPagesRef: { current: new Map<number, RenderedPage>() },
    setRenderRevision(update) {
      revision = typeof update === 'function' ? update(revision) : update
    },
    devicePixelRatio: 1,
    forcedRerenderRef: { current: new Set<number>() },
    renderSequenceRef: { current: new Map<number, number>() },
  }
  const dispatch = (renderTargets: number[], visiblePages = renderTargets.slice(0, 1)) => {
    state.renderTargets = renderTargets
    state.visiblePages = visiblePages
    dispatchPdfVisibleRenders(state, client)
  }
  return {
    state,
    requests,
    closedTags,
    dispatch,
    getRevision: () => revision,
  }
}

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve()
  await Promise.resolve()
  await Promise.resolve()
}

async function testOffscreenForcedRerenderEvictsAndRerendersOnScrollBack(): Promise<void> {
  const harness = makeHarness(12)

  // 1. Render initial visible range [0, 1] and cache page 0's bitmap.
  harness.dispatch([0, 1], [0])
  assert.equal(harness.requests.length, 2)
  // At DPR=1 and displayWidth=500, preserved MIN_PDF_DEVICE_SCALE=2 -> requiredWidth = 1000.
  assert.equal(harness.requests[0]!.width, 1000)
  const firstPage0Bitmap = harness.requests[0]!.resolveBitmap('page-0-v1')
  harness.requests[1]!.resolveBitmap('page-1-v1')
  await flushMicrotasks()
  const stalePage0RenderId = harness.state.renderedPagesRef.current.get(0)?.renderId
  assert.ok(stalePage0RenderId !== undefined)
  assert.equal(harness.state.renderedPagesRef.current.get(0)?.bitmap, firstPage0Bitmap as unknown as ImageBitmap)

  // 2. Scroll away to [10, 11]; page 0 stays cached in the 20-page LRU cache.
  harness.dispatch([10, 11], [10])
  assert.equal(harness.requests.length, 4)
  harness.requests[2]!.resolveBitmap('page-10-v1')
  harness.requests[3]!.resolveBitmap('page-11-v1')
  await flushMicrotasks()
  assert.equal(harness.state.renderedPagesRef.current.get(0)?.renderId, stalePage0RenderId)
  assert.equal(firstPage0Bitmap.closed, false)

  // 3. Edit / undo off-screen page 0 while viewing [10, 11].
  const revisionBeforeEvict = harness.getRevision()
  harness.state.forcedRerenderRef.current.add(0)
  harness.dispatch([10, 11], [10])

  // Page 0's stale bitmap must be evicted, closed immediately, renderRevision incremented, and forcedRerenderRef cleared.
  assert.equal(harness.state.renderedPagesRef.current.has(0), false, 'off-screen forced page must be evicted from renderedPagesRef')
  assert.equal(harness.state.forcedRerenderRef.current.size, 0, 'forcedRerenderRef must be cleared after dispatch')
  assert.equal(harness.getRevision(), revisionBeforeEvict + 1, 'setRenderRevision must increment when cached bitmap is evicted')
  assert.deepEqual(harness.closedTags, ['page-0-v1'], 'evicted off-screen ImageBitmap must be closed immediately')

  // 4. Scroll back to [0, 1]; page 0 must dispatch a fresh render (not reuse stale cache).
  const requestCountBeforeReturn = harness.requests.length
  harness.dispatch([0, 1], [0])
  const returnedRequests = harness.requests.slice(requestCountBeforeReturn)
  assert.deepEqual(
    returnedRequests.map((req) => req.pageIndex),
    [0],
    'scrolling back to evicted off-screen page must dispatch a fresh render (while unedited page 1 hits cache)',
  )
  returnedRequests[0]!.resolveBitmap('page-0-v2')
  await flushMicrotasks()
  const freshPage0RenderId = harness.state.renderedPagesRef.current.get(0)?.renderId
  assert.ok(freshPage0RenderId && freshPage0RenderId !== stalePage0RenderId, 'fresh bitmap must replace evicted off-screen page')
}

async function testOffscreenStaleInFlightRenderCannotRepopulateCache(): Promise<void> {
  const harness = makeHarness(12)

  // Start rendering page 0, but leave it in-flight when user scrolls away.
  harness.dispatch([0], [0])
  assert.equal(harness.requests.length, 1)
  const staleInFlight = harness.requests[0]!
  assert.equal(harness.state.inFlightRendersRef.current.has(0), true)

  // Scroll to [10] and force re-render of off-screen page 0 (not cached yet, only in-flight).
  const revisionBefore = harness.getRevision()
  harness.state.forcedRerenderRef.current.add(0)
  harness.dispatch([10], [10])
  assert.equal(harness.state.inFlightRendersRef.current.has(0), false, 'stale in-flight entry for off-screen forced page must be cleared')
  assert.equal(harness.getRevision(), revisionBefore, 'no-op eviction of uncached page must not bump renderRevision')

  // Scroll back quickly while the old render is still unresolved: must dispatch a NEW render.
  harness.dispatch([0], [0])
  assert.equal(harness.requests.length, 3, 'quick scroll-back must not deduplicate against cleared stale in-flight render')
  const freshInFlight = harness.requests[2]!
  assert.equal(freshInFlight.pageIndex, 0)

  // Resolving the stale pre-edit render must close its ImageBitmap and not populate renderedPagesRef.
  const staleBitmap = staleInFlight.resolveBitmap('stale-inflight')
  await flushMicrotasks()
  assert.equal(harness.state.renderedPagesRef.current.has(0), false, 'stale pre-edit in-flight render must not repopulate cache')
  assert.equal(staleBitmap.closed, true, 'dropped stale in-flight ImageBitmap must be closed')

  // Resolving the fresh post-edit render with RGBA fallback populates renderedPagesRef.
  freshInFlight.resolveRgba()
  await flushMicrotasks()
  const populated = harness.state.renderedPagesRef.current.get(0)
  assert.ok(populated?.rgba instanceof ArrayBuffer, 'JSDOM/Node RGBA fallback must populate renderedPagesRef')
  assert.equal(populated.bitmap, undefined)
}

async function testVisibleForcedPageKeepsPlaceholderUntilNewBitmapArrives(): Promise<void> {
  const harness = makeHarness(4)

  // Render and cache visible page 0.
  harness.dispatch([0, 1], [0])
  const oldBitmap = harness.requests[0]!.resolveBitmap('visible-old')
  harness.requests[1]!.resolveBitmap('visible-1')
  await flushMicrotasks()
  const oldRenderId = harness.state.renderedPagesRef.current.get(0)?.renderId
  assert.ok(oldRenderId !== undefined)

  // Force re-render of currently visible page 0 (e.g. inline text commit / blur).
  harness.state.forcedRerenderRef.current.add(0)
  harness.dispatch([0, 1], [0])

  // Old bitmap MUST remain in renderedPagesRef as placeholder while new render is in-flight.
  assert.equal(harness.state.renderedPagesRef.current.get(0)?.renderId, oldRenderId, 'visible forced page must keep old bitmap placeholder until fresh render resolves')
  assert.equal(oldBitmap.closed, false, 'visible placeholder ImageBitmap must not be closed before new bitmap arrives')
  assert.equal(harness.requests.length, 3)
  assert.equal(harness.requests[2]!.pageIndex, 0)

  // Once the fresh render resolves, replace placeholder and close old bitmap.
  const newBitmap = harness.requests[2]!.resolveBitmap('visible-new')
  await flushMicrotasks()
  const newEntry = harness.state.renderedPagesRef.current.get(0)
  assert.equal(newEntry?.bitmap, newBitmap as unknown as ImageBitmap)
  assert.equal(oldBitmap.closed, true, 'old placeholder ImageBitmap must be closed after new bitmap replaces it')
  assert.deepEqual(harness.closedTags, ['visible-old'])
}

function testConsumeForcedRerendersUnit(): void {
  const evictedIds: number[] = []
  const forced = new Set([0, 2, 5])
  const targets = new Set([0, 1])
  const renderedPages = new Map<number, RenderedPage>([
    [0, { renderId: 1, targetWidth: 1000, rotation: 0, deviceScale: 2, width: 1000, height: 1400, decodedBytes: 1000 * 1400 * 4 }],
    [2, { renderId: 2, targetWidth: 1000, rotation: 0, deviceScale: 2, width: 1000, height: 1400, decodedBytes: 1000 * 1400 * 4 }],
  ])
  const inFlight = new Map<number, InFlightRender>([
    [0, { width: 1000, rotation: 0, sequence: 1 }],
    [2, { width: 1000, rotation: 0, sequence: 2 }],
    [5, { width: 1000, rotation: 0, sequence: 3 }],
  ])

  const result = consumeForcedRerenders(forced, targets, 1000, renderedPages, inFlight, (rendered) => evictedIds.push(rendered.renderId))

  assert.deepEqual([...forced], [0], 'visible target forced page remains marked until new bitmap commits while off-screen pages are cleared')
  assert.equal(result.evictedCachedBitmap, true)
  assert.deepEqual([...result.staleWidths.entries()], [[0, 1000]])
  assert.equal(renderedPages.has(0), true, 'visible page keeps placeholder bitmap')
  assert.equal(renderedPages.has(2), false, 'off-screen cached page is evicted')
  assert.deepEqual(evictedIds, [2])
  assert.equal(inFlight.has(0), true, 'visible page in-flight entry is preserved for sequence bumping')
  assert.equal(inFlight.has(2), false, 'off-screen cached page in-flight entry is cleared')
  assert.equal(inFlight.has(5), false, 'off-screen uncached page in-flight entry is cleared')
}

async function testPreemptedOrSupersededForcedRerenderRetriesUntilCommitted(): Promise<void> {
  const harness = makeHarness(4)

  // 1. Render and cache initial visible page 0.
  harness.state.renderDispatchTick = 0
  harness.dispatch([0, 1], [0])
  const v1Bitmap = harness.requests[0]!.resolveBitmap('page-0-v1')
  harness.requests[1]!.resolveBitmap('page-1-v1')
  await flushMicrotasks()
  const v1RenderId = harness.state.renderedPagesRef.current.get(0)?.renderId
  assert.ok(v1RenderId !== undefined)

  // 2. Mark visible page 0 for forced re-render (edit batch tick = 1) and dispatch.
  harness.state.forcedRerenderRef.current.add(0)
  harness.state.renderDispatchTick = 1
  harness.dispatch([0, 1], [0])
  assert.equal(harness.requests.length, 3)
  assert.equal(harness.requests[2]!.pageIndex, 0)
  assert.equal(
    harness.state.forcedRerenderRef.current.has(0),
    true,
    'visible forced page must remain in forcedRerenderRef while render is in-flight',
  )

  // 3. Scrolling within the same edit batch (same renderDispatchTick) must not duplicate page 0's forced render.
  harness.dispatch([0, 1, 2], [0])
  assert.deepEqual(
    harness.requests.slice(3).map((req) => req.pageIndex),
    [2],
    'same-tick scroll must deduplicate in-flight forced render for page 0',
  )
  harness.requests[3]!.resolveBitmap('page-2-v1')
  await flushMicrotasks()

  // 4. Preempt the first forced render by incrementing renderEpochRef; stale resolve must drop and keep forced mark.
  harness.state.renderEpochRef.current += 1
  const preemptedBitmap = harness.requests[2]!.resolveBitmap('page-0-preempted')
  await flushMicrotasks()
  assert.equal(preemptedBitmap.closed, true, 'preempted forced bitmap must be closed')
  assert.equal(harness.state.renderedPagesRef.current.get(0)?.renderId, v1RenderId, 'placeholder bitmap remains after preemption')
  assert.equal(
    harness.state.forcedRerenderRef.current.has(0),
    true,
    'forcedRerenderRef must still contain page 0 after epoch preemption',
  )

  // 5. Next dispatch must re-trigger client.render for page 0 instead of permanently serving stale v1 bitmap.
  const countBeforeRetry1 = harness.requests.length
  harness.dispatch([0, 1], [0])
  assert.deepEqual(
    harness.requests.slice(countBeforeRetry1).map((req) => req.pageIndex),
    [0],
    'dispatch after epoch preemption must retry forced render for page 0',
  )

  // 6. Rejecting with render-superseded must also keep page 0 in forcedRerenderRef.
  harness.requests[countBeforeRetry1]!.reject(new MuPdfClientError('render-superseded', 'superseded'))
  await flushMicrotasks()
  assert.equal(
    harness.state.forcedRerenderRef.current.has(0),
    true,
    'forcedRerenderRef must still contain page 0 after render-superseded rejection',
  )

  // 7. Next dispatch retries again; a newer edit batch (tick = 2) supersedes the in-flight forced render.
  const countBeforeRetry2 = harness.requests.length
  harness.dispatch([0, 1], [0])
  assert.deepEqual(
    harness.requests.slice(countBeforeRetry2).map((req) => req.pageIndex),
    [0],
    'dispatch after render-superseded must retry forced render for page 0',
  )
  const retry2Request = harness.requests[countBeforeRetry2]!

  harness.state.forcedRerenderRef.current.add(0)
  harness.state.renderDispatchTick = 2
  const countBeforeEdit2 = harness.requests.length
  harness.dispatch([0, 1], [0])
  assert.deepEqual(
    harness.requests.slice(countBeforeEdit2).map((req) => req.pageIndex),
    [0],
    'new edit batch tick must re-dispatch forced render even while prior forced render is in-flight',
  )
  const edit2Request = harness.requests[countBeforeEdit2]!

  // Stale retry2 resolving must drop its bitmap and NOT clear forcedRerenderRef for edit2.
  const staleRetry2Bitmap = retry2Request.resolveBitmap('page-0-stale-retry2')
  await flushMicrotasks()
  assert.equal(staleRetry2Bitmap.closed, true)
  assert.equal(harness.state.forcedRerenderRef.current.has(0), true)

  // Only once edit2's fresh bitmap commits should forcedRerenderRef remove page 0 and close v1.
  const finalBitmap = edit2Request.resolveBitmap('page-0-v2-final')
  await flushMicrotasks()
  assert.equal(harness.state.renderedPagesRef.current.get(0)?.bitmap, finalBitmap as unknown as ImageBitmap)
  assert.equal(v1Bitmap.closed, true)
  assert.equal(
    harness.state.forcedRerenderRef.current.has(0),
    false,
    'forcedRerenderRef must remove page 0 once the new bitmap commits',
  )
}

async function main(): Promise<void> {
  const loaded = (await import(visibleRendersModuleUrl)) as VisibleRendersModule
  consumeForcedRerenders = loaded.consumeForcedRerenders
  dispatchPdfVisibleRenders = loaded.dispatchPdfVisibleRenders
  testConsumeForcedRerendersUnit()
  await testOffscreenForcedRerenderEvictsAndRerendersOnScrollBack()
  await testOffscreenStaleInFlightRenderCannotRepopulateCache()
  await testVisibleForcedPageKeepsPlaceholderUntilNewBitmapArrives()
  await testPreemptedOrSupersededForcedRerenderRetriesUntilCommitted()
  console.log('PASS  PDF off-screen forced re-renders evict stale bitmaps while visible pages keep placeholders')
}

main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
