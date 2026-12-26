/**
 * Regression test: off-screen forced PDF re-renders must evict stale cached
 * bitmaps (and clear stale in-flight renders) before clearing forcedRerenderRef
 * so scrolling back always dispatches a fresh render, while visible forced pages
 * keep their old bitmap as a placeholder until the fresh render resolves.
 */
import assert from 'node:assert/strict'
import path from 'node:path'
import { mock } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import type { PdfPageInfo, PdfRenderResult, PdfRotation } from '../src/lightweight-office/pdf/mupdf-protocol'

interface RenderedPage {
  url: string
  targetWidth: number
  rotation: PdfRotation
  deviceScale: number
}

interface InFlightRender {
  width: number
  rotation: PdfRotation
  sequence: number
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
}

interface VisibleRendersModule {
  consumeForcedRerenders: (
    forcedRerenders: Set<number>,
    targets: ReadonlySet<number>,
    targetWidthAll: number,
    renderedPages: Map<number, RenderedPage>,
    inFlightRenders: Map<number, InFlightRender>,
    revokeBlobUrl?: (url: string) => void,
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
  resolve: (pngByte: number) => void
}

function makeFakeClient() {
  const requests: DeferredRender[] = []
  const client: PdfRenderClient = {
    render(pageIndex: number, targetWidth: number, rotation: PdfRotation): Promise<PdfRenderResult> {
      return new Promise<PdfRenderResult>((resolve) => {
        requests.push({
          pageIndex,
          width: targetWidth,
          rotation,
          resolve(pngByte: number) {
            resolve({
              pageIndex,
              width: targetWidth,
              height: Math.round(targetWidth * 1.4),
              png: Uint8Array.of(137, 80, 78, 71, pngByte).buffer,
            })
          },
        })
      })
    },
  }
  return { client, requests }
}

function makeHarness(pageCount = 12) {
  const { client, requests } = makeFakeClient()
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
  const createdUrls: string[] = []
  const revokedUrls: string[] = []
  let urlSeq = 0
  const originalCreate = URL.createObjectURL
  const originalRevoke = URL.revokeObjectURL
  URL.createObjectURL = () => {
    const url = `blob:pdf-test/${++urlSeq}`
    createdUrls.push(url)
    return url
  }
  URL.revokeObjectURL = (url: string) => {
    revokedUrls.push(url)
  }
  mock.timers.enable({ apis: ['setTimeout'] })
  try {
    const harness = makeHarness(12)

    // 1. Render initial visible range [0, 1] and cache page 0's bitmap.
    harness.dispatch([0, 1], [0])
    assert.equal(harness.requests.length, 2)
    harness.requests[0]!.resolve(1)
    harness.requests[1]!.resolve(2)
    await flushMicrotasks()
    const stalePage0Url = harness.state.renderedPagesRef.current.get(0)?.url
    assert.equal(stalePage0Url, 'blob:pdf-test/1')

    // 2. Scroll away to [10, 11]; page 0 stays cached in the 20-page LRU cache.
    harness.dispatch([10, 11], [10])
    assert.equal(harness.requests.length, 4)
    harness.requests[2]!.resolve(10)
    harness.requests[3]!.resolve(11)
    await flushMicrotasks()
    assert.equal(harness.state.renderedPagesRef.current.get(0)?.url, stalePage0Url)

    // 3. Edit / undo off-screen page 0 while viewing [10, 11].
    const revisionBeforeEvict = harness.getRevision()
    harness.state.forcedRerenderRef.current.add(0)
    harness.dispatch([10, 11], [10])

    // Page 0's stale bitmap must be evicted, its blob URL scheduled for revoke,
    // renderRevision incremented, and forcedRerenderRef cleared.
    assert.equal(harness.state.renderedPagesRef.current.has(0), false, 'off-screen forced page must be evicted from renderedPagesRef')
    assert.equal(harness.state.forcedRerenderRef.current.size, 0, 'forcedRerenderRef must be cleared after dispatch')
    assert.equal(harness.getRevision(), revisionBeforeEvict + 1, 'setRenderRevision must increment when cached bitmap is evicted')
    mock.timers.tick(500)
    assert.deepEqual(revokedUrls, [stalePage0Url], 'evicted off-screen blob URL must be scheduled for revocation')

    // 4. Scroll back to [0, 1]; page 0 must dispatch a fresh render (not reuse stale cache).
    const requestCountBeforeReturn = harness.requests.length
    harness.dispatch([0, 1], [0])
    const returnedRequests = harness.requests.slice(requestCountBeforeReturn)
    assert.deepEqual(
      returnedRequests.map((req) => req.pageIndex),
      [0],
      'scrolling back to evicted off-screen page must dispatch a fresh render (while unedited page 1 hits cache)',
    )
    returnedRequests[0]!.resolve(99)
    await flushMicrotasks()
    const freshPage0Url = harness.state.renderedPagesRef.current.get(0)?.url
    assert.ok(freshPage0Url && freshPage0Url !== stalePage0Url, 'fresh bitmap must replace evicted off-screen page')
  } finally {
    mock.timers.reset()
    URL.createObjectURL = originalCreate
    URL.revokeObjectURL = originalRevoke
  }
}

async function testOffscreenStaleInFlightRenderCannotRepopulateCache(): Promise<void> {
  const originalCreate = URL.createObjectURL
  const originalRevoke = URL.revokeObjectURL
  let urlSeq = 0
  URL.createObjectURL = () => `blob:pdf-inflight/${++urlSeq}`
  URL.revokeObjectURL = () => {}
  try {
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

    // Resolving the stale pre-edit render must be ignored and must not populate renderedPagesRef.
    staleInFlight.resolve(1)
    await flushMicrotasks()
    assert.equal(harness.state.renderedPagesRef.current.has(0), false, 'stale pre-edit in-flight render must not repopulate cache')

    // Resolving the fresh post-edit render populates renderedPagesRef.
    freshInFlight.resolve(2)
    await flushMicrotasks()
    assert.equal(harness.state.renderedPagesRef.current.get(0)?.url, 'blob:pdf-inflight/1')
  } finally {
    URL.createObjectURL = originalCreate
    URL.revokeObjectURL = originalRevoke
  }
}

async function testVisibleForcedPageKeepsPlaceholderUntilNewBitmapArrives(): Promise<void> {
  const revokedUrls: string[] = []
  let urlSeq = 0
  const originalCreate = URL.createObjectURL
  const originalRevoke = URL.revokeObjectURL
  URL.createObjectURL = () => `blob:pdf-visible/${++urlSeq}`
  URL.revokeObjectURL = (url: string) => {
    revokedUrls.push(url)
  }
  mock.timers.enable({ apis: ['setTimeout'] })
  try {
    const harness = makeHarness(4)

    // Render and cache visible page 0.
    harness.dispatch([0, 1], [0])
    harness.requests[0]!.resolve(1)
    harness.requests[1]!.resolve(2)
    await flushMicrotasks()
    const oldUrl = harness.state.renderedPagesRef.current.get(0)?.url
    assert.equal(oldUrl, 'blob:pdf-visible/1')

    // Force re-render of currently visible page 0 (e.g. inline text commit / blur).
    harness.state.forcedRerenderRef.current.add(0)
    harness.dispatch([0, 1], [0])

    // Old bitmap MUST remain in renderedPagesRef as placeholder while new render is in-flight.
    assert.equal(harness.state.renderedPagesRef.current.get(0)?.url, oldUrl, 'visible forced page must keep old bitmap placeholder until fresh render resolves')
    mock.timers.tick(500)
    assert.deepEqual(revokedUrls, [], 'visible placeholder blob URL must not be revoked before new bitmap arrives')
    assert.equal(harness.requests.length, 3)
    assert.equal(harness.requests[2]!.pageIndex, 0)

    // Once the fresh render resolves, replace placeholder and schedule revoke of old URL.
    harness.requests[2]!.resolve(99)
    await flushMicrotasks()
    const newUrl = harness.state.renderedPagesRef.current.get(0)?.url
    assert.equal(newUrl, 'blob:pdf-visible/3')
    mock.timers.tick(500)
    assert.deepEqual(revokedUrls, [oldUrl], 'old placeholder blob URL must be revoked after new bitmap replaces it')
  } finally {
    mock.timers.reset()
    URL.createObjectURL = originalCreate
    URL.revokeObjectURL = originalRevoke
  }
}

function testConsumeForcedRerendersUnit(): void {
  const revoked: string[] = []
  const forced = new Set([0, 2, 5])
  const targets = new Set([0, 1])
  const renderedPages = new Map<number, RenderedPage>([
    [0, { url: 'blob:page-0', targetWidth: 1000, rotation: 0, deviceScale: 2 }],
    [2, { url: 'blob:page-2', targetWidth: 1000, rotation: 0, deviceScale: 2 }],
  ])
  const inFlight = new Map<number, InFlightRender>([
    [0, { width: 1000, rotation: 0, sequence: 1 }],
    [2, { width: 1000, rotation: 0, sequence: 2 }],
    [5, { width: 1000, rotation: 0, sequence: 3 }],
  ])

  const result = consumeForcedRerenders(forced, targets, 1000, renderedPages, inFlight, (url) => revoked.push(url))

  assert.equal(forced.size, 0)
  assert.equal(result.evictedCachedBitmap, true)
  assert.deepEqual([...result.staleWidths.entries()], [[0, 1000]])
  assert.equal(renderedPages.has(0), true, 'visible page keeps placeholder bitmap')
  assert.equal(renderedPages.has(2), false, 'off-screen cached page is evicted')
  assert.deepEqual(revoked, ['blob:page-2'])
  assert.equal(inFlight.has(0), true, 'visible page in-flight entry is preserved for sequence bumping')
  assert.equal(inFlight.has(2), false, 'off-screen cached page in-flight entry is cleared')
  assert.equal(inFlight.has(5), false, 'off-screen uncached page in-flight entry is cleared')
}

async function main(): Promise<void> {
  const loaded = (await import(visibleRendersModuleUrl)) as VisibleRendersModule
  consumeForcedRerenders = loaded.consumeForcedRerenders
  dispatchPdfVisibleRenders = loaded.dispatchPdfVisibleRenders
  testConsumeForcedRerendersUnit()
  await testOffscreenForcedRerenderEvictsAndRerendersOnScrollBack()
  await testOffscreenStaleInFlightRenderCannotRepopulateCache()
  await testVisibleForcedPageKeepsPlaceholderUntilNewBitmapArrives()
  console.log('PASS  PDF off-screen forced re-renders evict stale bitmaps while visible pages keep placeholders')
}

main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
