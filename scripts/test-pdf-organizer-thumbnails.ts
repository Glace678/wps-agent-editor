import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { clearTimeout as clearRealTimeout, setTimeout as realTimeout } from 'node:timers'
import { JSDOM } from 'jsdom'
import { act, createElement, useRef, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { MuPdfClientError, MuPdfWorkerClient } from '../src/lightweight-office/pdf/mupdf-client'
import { resolvePdfRenderScope, type PdfPageInfo, type PdfRenderResult, type PdfWorkerRequest } from '../src/lightweight-office/pdf/mupdf-protocol'
import { PdfPageOrganizer } from '../src/lightweight-office/editors/PdfPageOrganizer'
import {
  MAX_ORGANIZER_THUMBNAILS,
  clearOrganizerThumbnailLru,
  deleteOrganizerThumbnailLru,
  evictOrganizerThumbnailLru,
  releaseOrganizerThumbnail,
  setOrganizerThumbnailLru,
  touchOrganizerThumbnailLru,
  type RenderedOrganizerThumbnail,
} from '../src/lightweight-office/editors/pdf-organizer-thumbnails'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

function makeMockBitmap(
  id: string,
  closedIds: string[],
  width = 160,
  height = 226,
): ImageBitmap {
  return {
    width,
    height,
    close() {
      closedIds.push(id)
    },
  } as unknown as ImageBitmap
}

function makeThumbnail(
  id: string,
  renderId: number,
  closedIds: string[],
): RenderedOrganizerThumbnail {
  return {
    bitmap: makeMockBitmap(id, closedIds),
    width: 160,
    height: 226,
    renderId,
  }
}

function testThumbnailLruCapAndLifecycle(): void {
  assert.equal(MAX_ORGANIZER_THUMBNAILS, 40)

  const closedIds: string[] = []
  const cache = new Map<number, RenderedOrganizerThumbnail>()

  // Simulate scrolling through a 200-page PDF in 10-page visible windows.
  for (let start = 0; start < 200; start += 5) {
    const visible = new Set<number>()
    for (let i = start; i < Math.min(200, start + 10); i += 1) {
      visible.add(i)
    }
    for (const idx of visible) {
      if (!cache.has(idx)) {
        setOrganizerThumbnailLru(
          cache,
          idx,
          makeThumbnail(`p-${idx}`, idx + 1, closedIds),
          visible,
          MAX_ORGANIZER_THUMBNAILS,
        )
      } else {
        touchOrganizerThumbnailLru(cache, idx)
      }
    }
    evictOrganizerThumbnailLru(cache, visible, MAX_ORGANIZER_THUMBNAILS)
    assert.ok(
      cache.size <= MAX_ORGANIZER_THUMBNAILS,
      `Expected cache size <= ${MAX_ORGANIZER_THUMBNAILS}, got ${cache.size}`,
    )
    for (const idx of visible) {
      assert.ok(cache.has(idx), `Currently visible page ${idx} must never be evicted`)
    }
  }

  assert.equal(cache.size, MAX_ORGANIZER_THUMBNAILS)
  assert.ok(!cache.has(0), 'Oldest off-screen thumbnail 0 must be evicted')
  assert.ok(closedIds.includes('p-0'), 'Evicted thumbnail 0 ImageBitmap must be closed')
  assert.ok(cache.has(199), 'Most recent visible thumbnail 199 must remain cached')
  assert.ok(!closedIds.includes('p-199'), 'Retained visible thumbnail 199 must remain open')

  // Touching an older cached page promotes it to MRU so a newer untouched page evicts first.
  const keysBeforeTouch = [...cache.keys()]
  const oldestCached = keysBeforeTouch[0]!
  const secondOldestCached = keysBeforeTouch[1]!
  touchOrganizerThumbnailLru(cache, oldestCached)
  setOrganizerThumbnailLru(
    cache,
    500,
    makeThumbnail('p-500', 501, closedIds),
    new Set([500]),
    MAX_ORGANIZER_THUMBNAILS,
  )
  assert.ok(cache.has(oldestCached), 'Touched page should survive LRU eviction')
  assert.ok(!cache.has(secondOldestCached), 'Untouched older page should evict first')
  assert.ok(closedIds.includes(`p-${secondOldestCached}`), 'Evicted untouched page must close bitmap')

  // Replacing an existing entry closes the previous ImageBitmap immediately.
  const prevClosedCount = closedIds.length
  setOrganizerThumbnailLru(
    cache,
    500,
    makeThumbnail('p-500-v2', 502, closedIds),
    new Set([500]),
    MAX_ORGANIZER_THUMBNAILS,
  )
  assert.equal(closedIds.length, prevClosedCount + 1)
  assert.equal(closedIds[closedIds.length - 1], 'p-500')

  // Single-page deletion closes only that page's ImageBitmap and preserves other entries.
  assert.equal(deleteOrganizerThumbnailLru(cache, 500), true)
  assert.equal(cache.has(500), false)
  assert.equal(closedIds[closedIds.length - 1], 'p-500-v2')
  assert.equal(deleteOrganizerThumbnailLru(cache, 500), false)

  // Clear / unmount closes every retained bitmap and empties the cache.
  const retainedBeforeClear = cache.size
  assert.equal(clearOrganizerThumbnailLru(cache), true)
  assert.equal(cache.size, 0)
  assert.equal(closedIds.length, prevClosedCount + 2 + retainedBeforeClear)
  assert.ok(closedIds.includes('p-500-v2'))
  assert.equal(clearOrganizerThumbnailLru(cache), false)

  // releaseOrganizerThumbnail tolerates null/undefined and already-closed bitmaps.
  releaseOrganizerThumbnail(null)
  releaseOrganizerThumbnail(undefined)
  const throwingEntry: RenderedOrganizerThumbnail = {
    bitmap: {
      width: 0,
      height: 0,
      close() {
        throw new Error('already closed')
      },
    } as unknown as ImageBitmap,
    rgba: new ArrayBuffer(4),
    width: 1,
    height: 1,
    renderId: 999,
  }
  releaseOrganizerThumbnail(throwingEntry)
  assert.equal(throwingEntry.bitmap, undefined)
  assert.equal(throwingEntry.rgba, undefined)
}

function testRenderScopeResolution(): void {
  assert.equal(resolvePdfRenderScope({}), 'viewport')
  assert.equal(resolvePdfRenderScope({ scope: 'viewport' }), 'viewport')
  assert.equal(resolvePdfRenderScope({ scope: 'thumbnail', includeWaeAnnotations: true }), 'thumbnail')
  assert.equal(resolvePdfRenderScope({ includeWaeAnnotations: true }), 'exempt')
}

class MockWorkerPort extends EventTarget {
  static latest: MockWorkerPort | undefined
  static receive: ((request: PdfWorkerRequest, port: MockWorkerPort) => void) | undefined
  readonly requests: PdfWorkerRequest[] = []
  terminated = false

  constructor() {
    super()
    MockWorkerPort.latest = this
  }

  postMessage(request: PdfWorkerRequest, transfer: Transferable[]): void {
    const cloned = structuredClone(request, { transfer })
    this.requests.push(cloned)
    MockWorkerPort.receive?.(cloned, this)
  }

  respond(data: unknown): void {
    this.dispatchEvent(new MessageEvent('message', { data }))
  }

  reply(request: PdfWorkerRequest, result: unknown): void {
    this.respond({ requestId: request.requestId, documentId: request.documentId, ok: true, result })
  }

  terminate(): void {
    this.terminated = true
  }
}

function deadline<T>(promise: Promise<T>, label: string, ms = 3_000): Promise<T> {
  let timer: ReturnType<typeof realTimeout>
  const limit = new Promise<never>((_, reject) => {
    timer = realTimeout(() => reject(new Error(`Timed out waiting for ${label}`)), ms)
  })
  return Promise.race([promise, limit]).finally(() => clearRealTimeout(timer))
}

async function testScopedWorkerCancellation(): Promise<void> {
  const originalWorker = globalThis.Worker
  // @ts-expect-error test mock Worker constructor
  globalThis.Worker = MockWorkerPort
  MockWorkerPort.receive = undefined
  try {
    const client = new MuPdfWorkerClient('scoped-cancel-doc')
    const port = MockWorkerPort.latest!
    assert.ok(port)

    const viewportReq = client.render(0, 800, 0, { priority: 'high', epoch: 1 })
    const exportReq = client.render(1, 1200, 0, {
      priority: 'high',
      includeWaeAnnotations: true,
      format: 'png',
    })
    const thumbVisibleReq = client.render(2, 160, 0, {
      priority: 'low',
      epoch: 1,
      includeWaeAnnotations: true,
      format: 'bitmap',
      scope: 'thumbnail',
    })
    const thumbOffscreenReq = client.render(9, 160, 0, {
      priority: 'low',
      epoch: 1,
      includeWaeAnnotations: true,
      format: 'bitmap',
      scope: 'thumbnail',
    })

    // 1. Thumbnail-scoped cancellation cancels off-screen thumbnail (page 9) ONLY;
    //    visible thumbnail (page 2), main viewport (page 0), and PNG export (page 1) stay alive.
    client.cancelRenders({ keepPages: [2], minEpoch: 1, scope: 'thumbnail' })

    await assert.rejects(
      thumbOffscreenReq,
      (error: unknown) => error instanceof MuPdfClientError && error.code === 'render-superseded',
    )

    const cancelMsg = port.requests.find((r) => r.type === 'cancelRenders')
    assert.ok(cancelMsg && cancelMsg.type === 'cancelRenders')
    assert.equal(cancelMsg.scope, 'thumbnail')
    assert.deepEqual(cancelMsg.keepPages, [2])

    // 2. Main viewport cancellation (default scope 'viewport') cancels viewport page 0
    //    WITHOUT cancelling visible thumbnail page 2 or PNG export page 1.
    client.cancelRenders({ keepPages: [5], minEpoch: 2 })
    await assert.rejects(
      viewportReq,
      (error: unknown) => error instanceof MuPdfClientError && error.code === 'render-superseded',
    )

    const pngHeader = Uint8Array.from([137, 80, 78, 71, 13, 10, 26, 10]).buffer
    port.reply(port.requests[1]!, { pageIndex: 1, width: 1, height: 1, png: pngHeader })
    port.reply(port.requests[2]!, { pageIndex: 2, width: 1, height: 1, rgba: new ArrayBuffer(4) })

    const exportRes = await deadline(exportReq, 'export render')
    const thumbRes = await deadline(thumbVisibleReq, 'visible thumbnail render')
    assert.equal(exportRes.pageIndex, 1)
    assert.equal(thumbRes.pageIndex, 2)

    client.dispose()
  } finally {
    globalThis.Worker = originalWorker
  }
}

async function testWorkerQueueScopedCancellation(): Promise<void> {
  // Exercise the real mupdf.worker.ts queue cancellation logic with a mock self scope.
  const scope = new EventTarget()
  const responses: Array<{ requestId: string; ok: boolean; error?: { code: string } }> = []
  let onCloseResponse: (() => void) | undefined
  Object.assign(scope, {
    postMessage(response: { requestId: string; ok: boolean; error?: { code: string } }) {
      responses.push(response)
      if (response.requestId === 'close-doc') {
        onCloseResponse?.()
      }
    },
  })

  const originalSelf = Object.getOwnPropertyDescriptor(globalThis, 'self')
  Object.defineProperty(globalThis, 'self', { value: scope, configurable: true })
  try {
    await import('../src/lightweight-office/pdf/mupdf.worker')

    const docId = 'worker-queue-scope-test'
    // Enqueue a viewport render, an export render, and two thumbnail renders before the macrotask drains.
    const post = (req: PdfWorkerRequest) => scope.dispatchEvent(new MessageEvent('message', { data: req }))
    post({
      type: 'render',
      requestId: 'vp-0',
      documentId: docId,
      pageIndex: 0,
      targetWidth: 800,
      rotation: 0,
      epoch: 1,
    })
    post({
      type: 'render',
      requestId: 'exp-1',
      documentId: docId,
      pageIndex: 1,
      targetWidth: 1200,
      rotation: 0,
      includeWaeAnnotations: true,
      format: 'png',
    })
    post({
      type: 'render',
      requestId: 'thumb-keep',
      documentId: docId,
      pageIndex: 2,
      targetWidth: 160,
      rotation: 0,
      priority: 'low',
      epoch: 1,
      includeWaeAnnotations: true,
      format: 'bitmap',
      scope: 'thumbnail',
    })
    post({
      type: 'render',
      requestId: 'thumb-drop',
      documentId: docId,
      pageIndex: 15,
      targetWidth: 160,
      rotation: 0,
      priority: 'low',
      epoch: 1,
      includeWaeAnnotations: true,
      format: 'bitmap',
      scope: 'thumbnail',
    })

    // Cancel off-screen thumbnail renders synchronously before the worker drains.
    post({
      type: 'cancelRenders',
      requestId: 'cancel-thumb',
      documentId: docId,
      keepPages: [2],
      minEpoch: 1,
      scope: 'thumbnail',
    })

    const cancelledIds = responses
      .filter((r) => !r.ok && r.error?.code === 'render-superseded')
      .map((r) => r.requestId)
    assert.deepEqual(
      cancelledIds,
      ['thumb-drop'],
      'Worker must cancel only off-screen thumbnail render without cancelling viewport or export renders',
    )

    // Clean up queued items and await the barrier close response before restoring self.
    const closed = new Promise<void>((resolve) => {
      onCloseResponse = resolve
    })
    post({
      type: 'close',
      requestId: 'close-doc',
      documentId: docId,
    })
    await deadline(closed, 'worker close-doc')
  } finally {
    if (originalSelf) {
      Object.defineProperty(globalThis, 'self', originalSelf)
    } else {
      delete (globalThis as { self?: unknown }).self
    }
  }
}

type MockRenderOptions = Parameters<MuPdfWorkerClient['render']>[3]

interface DeferredRender {
  pageIndex: number
  options?: MockRenderOptions
  resolve: (result: PdfRenderResult) => void
  reject: (error: unknown) => void
  settled: boolean
}

function createDeferredRender(pageIndex: number, options?: MockRenderOptions): {
  promise: Promise<PdfRenderResult>
  handle: DeferredRender
} {
  let resolve!: (result: PdfRenderResult) => void
  let reject!: (error: unknown) => void
  const handle: DeferredRender = {
    pageIndex,
    options,
    resolve: (result) => {
      if (handle.settled) return
      handle.settled = true
      resolve(result)
    },
    reject: (error) => {
      if (handle.settled) return
      handle.settled = true
      reject(error)
    },
    settled: false,
  }
  const promise = new Promise<PdfRenderResult>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, handle }
}

async function flushAsyncTicks(rounds = 4): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    await new Promise((resolve) => realTimeout(resolve, 0))
  }
}

async function testOrganizerInFlightDedupAndErrorHandling(): Promise<void> {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
    url: 'http://localhost/',
  })
  const observedElements = new Map<number, HTMLElement>()
  let observerCallback: ((entries: Array<{ target: Element; isIntersecting: boolean }>) => void) | null = null

  class FakeIntersectionObserver {
    constructor(cb: (entries: Array<{ target: Element; isIntersecting: boolean }>) => void) {
      observerCallback = cb
    }
    observe(el: Element): void {
      const raw = (el as HTMLElement).dataset.organizerPageIndex
      if (raw !== undefined) {
        observedElements.set(Number.parseInt(raw, 10), el as HTMLElement)
      }
    }
    disconnect(): void {
      observedElements.clear()
      observerCallback = null
    }
  }

  const keys = [
    'window',
    'document',
    'HTMLElement',
    'Element',
    'Node',
    'Event',
    'KeyboardEvent',
    'MouseEvent',
    'IntersectionObserver',
    'requestAnimationFrame',
    'cancelAnimationFrame',
    'IS_REACT_ACT_ENVIRONMENT',
  ] as const
  const previous = new Map<string, PropertyDescriptor | undefined>(
    keys.map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]),
  )

  dom.window.HTMLElement.prototype.scrollIntoView = () => {}
  // Stub canvas 2d context so PdfOrganizerThumbnailCanvas blits without JSDOM canvas errors.
  const origGetContext = dom.window.HTMLCanvasElement.prototype.getContext
  dom.window.HTMLCanvasElement.prototype.getContext = (() => ({
    clearRect() {},
    drawImage() {},
    putImageData() {},
  })) as unknown as typeof origGetContext

  Object.assign(globalThis, {
    window: dom.window,
    document: dom.window.document,
    HTMLElement: dom.window.HTMLElement,
    Element: dom.window.Element,
    Node: dom.window.Node,
    Event: dom.window.Event,
    KeyboardEvent: dom.window.KeyboardEvent,
    MouseEvent: dom.window.MouseEvent,
    IntersectionObserver: FakeIntersectionObserver,
    requestAnimationFrame: (cb: FrameRequestCallback) => realTimeout(() => cb(performance.now()), 0) as unknown as number,
    cancelAnimationFrame: (id: number) => clearRealTimeout(id as unknown as ReturnType<typeof realTimeout>),
    IS_REACT_ACT_ENVIRONMENT: true,
  })

  const closedBitmaps: string[] = []
  const renderCallsByPage = new Map<number, number>()
  const pendingByPage = new Map<number, DeferredRender[]>()
  const activeHandles = new Set<DeferredRender>()
  let bitmapSeq = 0

  const mockClient = {
    render(pageIndex: number, _width: number, _rotation: number, options?: MockRenderOptions) {
      renderCallsByPage.set(pageIndex, (renderCallsByPage.get(pageIndex) ?? 0) + 1)
      const { promise, handle } = createDeferredRender(pageIndex, options)
      const list = pendingByPage.get(pageIndex) ?? []
      list.push(handle)
      pendingByPage.set(pageIndex, list)
      activeHandles.add(handle)
      return promise
    },
    cancelRenders(options?: { keepPages?: number[]; minEpoch?: number; scope?: string }) {
      if (options?.scope && options.scope !== 'thumbnail') return
      const keep = options?.keepPages !== undefined ? new Set(options.keepPages) : null
      const minEpoch = options?.minEpoch
      for (const handle of [...activeHandles]) {
        if (handle.settled) {
          activeHandles.delete(handle)
          continue
        }
        const outside = keep !== null && !keep.has(handle.pageIndex)
        const stale = minEpoch !== undefined && handle.options?.epoch !== undefined && handle.options.epoch < minEpoch
        if (outside || stale) {
          activeHandles.delete(handle)
          handle.reject(new MuPdfClientError('render-superseded', 'Superseded'))
        }
      }
    },
  } as unknown as MuPdfWorkerClient

  const pages: PdfPageInfo[] = Array.from({ length: 30 }, (_, index) => ({
    index,
    width: 595,
    height: 842,
    rotation: 0,
  }))

  let bumpPageVersion!: (pageIndex: number) => void
  function Harness() {
    const clientRef = useRef<MuPdfWorkerClient | null>(mockClient)
    const [thumbnailVersion] = useState(0)
    const [thumbnailPageVersions, setThumbnailPageVersions] = useState<ReadonlyMap<number, number>>(() => new Map())
    bumpPageVersion = (pageIndex: number) => {
      setThumbnailPageVersions((prev) => {
        const next = new Map(prev)
        next.set(pageIndex, (prev.get(pageIndex) ?? 0) + 1)
        return next
      })
    }
    return createElement(PdfPageOrganizer, {
      pages,
      currentPage: 1,
      selectedPages: [0],
      canAssemble: true,
      busy: false,
      clientRef,
      thumbnailVersion,
      thumbnailPageVersions,
      rotation: 0,
      onSelectPages: () => {},
      onGoToPage: () => {},
      onInsertBlankPage: () => {},
      onMergePdf: () => {},
      onRotatePages: () => {},
      onDeletePages: () => {},
      onReorderPages: () => {},
      onExportPages: () => {},
    })
  }

  const originalWarn = console.warn
  const warnCalls: unknown[][] = []
  console.warn = (...args: unknown[]) => {
    warnCalls.push(args)
  }

  const container = dom.window.document.getElementById('root')!
  const rootHandle = createRoot(container)

  const resolvePage = (pageIndex: number) => {
    const list = pendingByPage.get(pageIndex)
    const handle = list?.shift()
    assert.ok(handle, `Expected pending render handle for page ${pageIndex}`)
    activeHandles.delete(handle)
    const id = `bmp-${pageIndex}-${++bitmapSeq}`
    handle.resolve({
      pageIndex,
      width: 160,
      height: 226,
      bitmap: makeMockBitmap(id, closedBitmaps),
    })
    return id
  }

  const rejectPage = (pageIndex: number, error: unknown) => {
    const list = pendingByPage.get(pageIndex)
    const handle = list?.shift()
    assert.ok(handle, `Expected pending render handle for page ${pageIndex}`)
    activeHandles.delete(handle)
    handle.reject(error)
  }

  try {
    await act(async () => {
      rootHandle.render(createElement(Harness))
      await flushAsyncTicks()
    })

    // Initial render starts sequentially at page 0 (in-flight).
    assert.equal(renderCallsByPage.get(0), 1, 'Page 0 render should be dispatched once initially')
    assert.equal(renderCallsByPage.get(1) ?? 0, 0, 'Page 1 should wait until page 0 finishes in sequential loop')

    // 1. Micro-scroll adds page 12 to visibleIndices while page 0 is still in-flight.
    //    Page 0 must NOT be dispatched a second time; the new loop skips in-flight page 0 and starts page 1.
    const page12El = observedElements.get(12)
    assert.ok(page12El, 'IntersectionObserver must observe page 12 card')
    await act(async () => {
      observerCallback?.([{ target: page12El, isIntersecting: true }])
      await flushAsyncTicks()
    })

    assert.equal(
      renderCallsByPage.get(0),
      1,
      'Micro-scrolling visibleIndices must NOT re-dispatch client.render for already in-flight page 0',
    )
    assert.equal(
      renderCallsByPage.get(1),
      1,
      'After skipping in-flight page 0, the new effect loop should start rendering page 1',
    )

    // Completing the original in-flight page 0 render must commit its bitmap to the canvas (not discard it).
    const page0BmpId = resolvePage(0)
    await act(async () => {
      await flushAsyncTicks()
    })
    assert.ok(
      container.querySelector('[data-pdf-organizer-canvas="1"]'),
      'In-flight page 0 render must commit its thumbnail canvas after micro-scroll',
    )
    assert.equal(closedBitmaps.includes(page0BmpId), false, 'Committed page 0 bitmap must remain open')

    // Complete page 1 as well, which advances the sequential loop to page 2.
    resolvePage(1)
    await act(async () => {
      await flushAsyncTicks()
    })
    assert.ok(container.querySelector('[data-pdf-organizer-canvas="2"]'), 'Page 1 thumbnail canvas must render')
    assert.equal(renderCallsByPage.get(2), 1, 'Sequential loop should advance to page 2')

    // 2. Non-cancellation error on page 2 must be logged via console.warn and mark failed placeholder state,
    //    while continuing to render subsequent visible page 3.
    const nonCancelErr = new MuPdfClientError('render-failed', 'Simulated corrupt stream on page 2')
    rejectPage(2, nonCancelErr)
    await act(async () => {
      await flushAsyncTicks()
    })

    assert.equal(warnCalls.length, 1, 'Non-cancellation render error must call console.warn once')
    assert.ok(
      String(warnCalls[0]?.[0] ?? '').includes('[PdfPageOrganizer]'),
      'console.warn must include PdfPageOrganizer context prefix',
    )
    const warnMeta = warnCalls[0]?.[1] as { pageIndex?: number; cause?: unknown } | undefined
    assert.equal(warnMeta?.pageIndex, 2, 'console.warn metadata must record failing pageIndex')
    assert.equal(warnMeta?.cause, nonCancelErr, 'console.warn metadata must include the error cause')

    const page3Placeholder = container.querySelector('[data-testid="pdf-organizer-page-placeholder-3"]')
    assert.ok(page3Placeholder, 'Failed page 2 must keep placeholder element')
    assert.equal(
      page3Placeholder.getAttribute('data-thumbnail-error'),
      'true',
      'Failed page 2 placeholder must expose data-thumbnail-error="true"',
    )
    assert.equal(renderCallsByPage.get(3), 1, 'Non-cancellation error on page 2 must not block page 3 from rendering')

    // Micro-scrolling while page 2 stays visible must NOT immediately retry failed page 2.
    const page13El = observedElements.get(13)
    assert.ok(page13El)
    await act(async () => {
      observerCallback?.([{ target: page13El, isIntersecting: true }])
      await flushAsyncTicks()
    })
    assert.equal(
      renderCallsByPage.get(2),
      1,
      'Failed page 2 must not infinite-retry while remaining continuously visible',
    )

    // 3. Targeted per-page invalidation on page 0 must re-render ONLY page 0 (not cached page 1).
    const page1CallsBefore = renderCallsByPage.get(1) ?? 0
    await act(async () => {
      bumpPageVersion(0)
      await flushAsyncTicks()
    })
    assert.ok(closedBitmaps.includes(page0BmpId), 'Invalidated page 0 must close its previous ImageBitmap')
    assert.equal(renderCallsByPage.get(0), 2, 'Targeted invalidation must re-render page 0')
    assert.equal(renderCallsByPage.get(1), page1CallsBefore, 'Targeted invalidation of page 0 must NOT re-render page 1')
    resolvePage(0)
    await act(async () => {
      await flushAsyncTicks()
    })

    // 4. Scrolling failed page 2 out of viewport and back into viewport must clear its failed state and retry.
    const page2El = observedElements.get(2)
    assert.ok(page2El)
    await act(async () => {
      observerCallback?.([{ target: page2El, isIntersecting: false }])
      await flushAsyncTicks()
    })
    await act(async () => {
      observerCallback?.([{ target: page2El, isIntersecting: true }])
      await flushAsyncTicks()
    })
    // Complete page 3 (if still pending) so the loop reaches retried page 2.
    if ((pendingByPage.get(3)?.length ?? 0) > 0) {
      resolvePage(3)
      await act(async () => {
        await flushAsyncTicks()
      })
    }
    assert.equal(
      renderCallsByPage.get(2),
      2,
      'Failed page 2 must retry after leaving and re-entering visibleIndices',
    )
    resolvePage(2)
    await act(async () => {
      await flushAsyncTicks()
    })
    assert.ok(
      container.querySelector('[data-pdf-organizer-canvas="3"]'),
      'Retried page 2 must render its thumbnail canvas on recovery',
    )

    // 5. Cancellation error codes must remain silent (no additional console.warn calls).
    const warnsBeforeCancel = warnCalls.length
    const nextPendingPage = [...pendingByPage.entries()].find(([, list]) => list.length > 0)?.[0]
    if (nextPendingPage !== undefined) {
      rejectPage(nextPendingPage, new MuPdfClientError('render-superseded', 'Cancelled'))
      await act(async () => {
        await flushAsyncTicks()
      })
      assert.equal(warnCalls.length, warnsBeforeCancel, 'render-superseded must not trigger console.warn')
    }
  } finally {
    console.warn = originalWarn
    await act(async () => {
      rootHandle.unmount()
    })
    for (const [key, desc] of previous) {
      if (desc) Object.defineProperty(globalThis, key, desc)
      else Reflect.deleteProperty(globalThis, key)
    }
    dom.window.close()
  }
}

function testOrganizerSourceContracts(): void {
  const src = fs.readFileSync(
    path.join(root, 'src/lightweight-office/editors/PdfPageOrganizer.tsx'),
    'utf8',
  )
  assert.ok(src.includes("format: 'bitmap'"), 'PdfPageOrganizer must request format: bitmap')
  assert.ok(src.includes('includeWaeAnnotations: true'), 'PdfPageOrganizer must bake WAE annotations')
  assert.ok(src.includes("scope: 'thumbnail'"), 'PdfPageOrganizer must use thumbnail render scope')
  assert.ok(src.includes('inFlightThumbnailsRef'), 'PdfPageOrganizer must track in-flight renders in inFlightThumbnailsRef')
  assert.ok(src.includes('console.warn'), 'PdfPageOrganizer must log non-cancellation render errors via console.warn')
  assert.equal(src.includes("format: 'png'"), false, 'PdfPageOrganizer must not request PNG format')
  assert.equal(src.includes('URL.createObjectURL'), false, 'PdfPageOrganizer must not create Blob URLs')
  assert.equal(src.includes('setTimeout(resolve, 60)'), false, 'PdfPageOrganizer must not poll 60ms on render-superseded')
  assert.ok(src.includes('canvas.width = 0') && src.includes('canvas.height = 0'), 'Thumbnail canvas must release backing store on unmount')
  assert.ok(src.includes("contentVisibility: 'auto'"), 'Organizer cards must apply content-visibility: auto')
  assert.ok(src.includes('containIntrinsicSize'), 'Organizer cards must set explicit contain-intrinsic-size')
  assert.ok(src.includes('role="img"'), 'Thumbnail canvas must preserve role="img"')

  const viewerSrc = fs.readFileSync(
    path.join(root, 'src/lightweight-office/editors/PdfViewer.tsx'),
    'utf8',
  )
  assert.ok(
    viewerSrc.includes('thumbnailPageVersions={thumbnailPageVersions}'),
    'PdfViewer must pass thumbnailPageVersions to PdfPageOrganizer',
  )
  for (const fnName of [
    'commitText',
    'updateSelectedText',
    'createMarkupFromSelection',
    'addNoteAnnotation',
    'handleUpdateReviewAnnotation',
    'handleDeleteReviewAnnotation',
    'handleImageFile',
    'removeSelectedAnnotation',
  ]) {
    const start = viewerSrc.indexOf(`const ${fnName} = useCallback`)
    assert.ok(start >= 0, `PdfViewer.tsx must define ${fnName}`)
    const end = viewerSrc.indexOf('  }, [', start)
    assert.ok(end > start, `PdfViewer.tsx must close useCallback for ${fnName}`)
    const slice = viewerSrc.slice(start, end + 6)
    assert.ok(
      slice.includes('invalidateThumbnailPages'),
      `${fnName} in PdfViewer.tsx must invalidate thumbnails after mutation commit`,
    )
  }

  const dragSrc = fs.readFileSync(
    path.join(root, 'src/lightweight-office/editors/use-pdf-annotation-drag.tsx'),
    'utf8',
  )
  assert.ok(
    dragSrc.includes('onAnnotationCommitted?.(committed.pageIndex)'),
    'usePdfAnnotationDrag must notify onAnnotationCommitted on pointerup commit',
  )
}

async function main(): Promise<void> {
  testThumbnailLruCapAndLifecycle()
  testRenderScopeResolution()
  await testScopedWorkerCancellation()
  await testWorkerQueueScopedCancellation()
  await testOrganizerInFlightDedupAndErrorHandling()
  testOrganizerSourceContracts()
  console.log('PDF organizer ImageBitmap LRU and scoped cancellation tests passed')
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
