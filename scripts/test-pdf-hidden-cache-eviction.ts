import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { JSDOM } from 'jsdom'
import React, { createElement } from 'react'
import { createRoot } from 'react-dom/client'
import {
  clearAllRegisteredCaches,
  evictIdleCaches,
  getRegisteredCacheParticipantIds,
  notifyFileMutated,
} from '../src/lib/cache-lifecycle'
import { handleWindowOccludedEvent, resetWindowEventStateForTest } from '../src/lib/window-events'
import { DESKTOP_COMMANDS } from '../src/platform/commands'
import { desktopApi } from '../src/platform/desktop'
import { forgetFileGrant, registerFileGrant } from '../src/platform/grants'
import { configureTauriBindings } from '../src/platform/transport'
import { MuPdfClientError, MuPdfWorkerClient } from '../src/lightweight-office/pdf/mupdf-client'
import {
  validPdfResult,
  type PdfAnnotationRecord,
  type PdfOpenResult,
  type PdfPageInfo,
  type PdfPageLink,
  type PdfTextLayer,
  type PdfWorkerRequest,
} from '../src/lightweight-office/pdf/mupdf-protocol'
import {
  PdfViewStateCache,
  createDefaultPdfViewState,
  pdfViewStateCache,
} from '../src/lightweight-office/editors/pdf-view-state-cache'
import {
  PdfViewer,
  addInteractivePdfPages,
  registerPdfViewerCacheEviction,
  type PdfUiAnnotation,
  type RenderedPage,
} from '../src/lightweight-office/editors/PdfViewer'
import { PdfPageOrganizer } from '../src/lightweight-office/editors/PdfPageOrganizer'

const { act } = React
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

class MockWorkerPort extends EventTarget {
  readonly requests: PdfWorkerRequest[] = []
  terminated = false

  postMessage(request: PdfWorkerRequest): void {
    this.requests.push(request)
  }

  respond(data: unknown): void {
    this.dispatchEvent(new MessageEvent('message', { data }))
  }

  terminate(): void {
    this.terminated = true
  }
}

function makeMockBitmap(id: string, closedIds: string[], width = 800, height = 1100): ImageBitmap {
  return {
    width,
    height,
    close() {
      closedIds.push(id)
    },
  } as unknown as ImageBitmap
}

function makeRenderedPage(pageIndex: number, closedIds: string[]): RenderedPage {
  return {
    bitmap: makeMockBitmap(`page-${pageIndex}`, closedIds),
    renderId: pageIndex + 1,
    targetWidth: 800,
    rotation: 0,
    deviceScale: 2,
    width: 800,
    height: 1100,
    decodedBytes: 800 * 1100 * 4,
  }
}

function makeTextLayer(pageIndex: number): PdfTextLayer {
  return {
    pageIndex,
    lines: [],
    paragraphs: [],
    images: [],
  }
}

async function testPdfViewStateCacheMutationAndLifecycle(): Promise<void> {
  pdfViewStateCache.clear()
  assert.ok(
    getRegisteredCacheParticipantIds().includes('pdfViewStateCache'),
    'pdfViewStateCache must register with cache-lifecycle',
  )

  const snapA = { ...createDefaultPdfViewState(), currentPage: 12, scrollTop: 4800, zoom: 1.5 }
  const snapB = { ...createDefaultPdfViewState(), currentPage: 4, scrollTop: 900, zoom: 1.25 }
  pdfViewStateCache.set('/workspace/report.pdf', snapA, 1_000)
  pdfViewStateCache.set('/workspace/other.pdf', snapB, 1_000)

  // External file mutation invalidates only the affected path (normalized).
  notifyFileMutated('/workspace//report.pdf')
  assert.equal(pdfViewStateCache.peek('/workspace/report.pdf'), undefined, 'mutated path must be evicted immediately')
  assert.equal(pdfViewStateCache.peek('/workspace/other.pdf')?.currentPage, 4, 'unrelated path must remain cached')

  // Desktop file mutations (rename/delete/historyRestore) propagate via subscribeDesktopFileMutation bridge.
  configureTauriBindings({
    invoke: async <T>(command: string) => {
      if (command === DESKTOP_COMMANDS.files.rename) {
        return { success: true, path: '/workspace/renamed.pdf', grantId: 'grant-pdf-renamed' } as T
      }
      if (
        command === DESKTOP_COMMANDS.files.delete
        || command === DESKTOP_COMMANDS.files.historyRestore
      ) {
        return { success: true } as T
      }
      throw new Error(`Unexpected command: ${command}`)
    },
  })
  try {
    pdfViewStateCache.set('/workspace/src.pdf', snapA, 1_000)
    pdfViewStateCache.set('/workspace/renamed.pdf', snapB, 1_000)
    registerFileGrant({ path: '/workspace/src.pdf', grantId: 'grant-pdf-src' }, 'document')
    await desktopApi.files.rename('/workspace/src.pdf', 'renamed.pdf')
    assert.equal(pdfViewStateCache.peek('/workspace/src.pdf'), undefined, 'desktopApi.files.rename must evict source pdfViewStateCache')
    assert.equal(pdfViewStateCache.peek('/workspace/renamed.pdf'), undefined, 'desktopApi.files.rename must evict target pdfViewStateCache')
    forgetFileGrant('/workspace/renamed.pdf')

    pdfViewStateCache.set('/workspace/delete-me.pdf', snapA, 1_000)
    registerFileGrant({ path: '/workspace/delete-me.pdf', grantId: 'grant-pdf-del' }, 'document')
    await desktopApi.files.delete('/workspace/delete-me.pdf')
    assert.equal(pdfViewStateCache.peek('/workspace/delete-me.pdf'), undefined, 'desktopApi.files.delete must evict pdfViewStateCache')

    pdfViewStateCache.set('/workspace/restore-me.pdf', snapA, 1_000)
    registerFileGrant({ path: '/workspace/restore-me.pdf', grantId: 'grant-pdf-rest' }, 'document')
    await desktopApi.files.historyRestore('/workspace/restore-me.pdf', 'v1')
    assert.equal(pdfViewStateCache.peek('/workspace/restore-me.pdf'), undefined, 'desktopApi.files.historyRestore must evict pdfViewStateCache')
    forgetFileGrant('/workspace/restore-me.pdf')
  } finally {
    configureTauriBindings(undefined)
  }

  // Idle sweep evicts entries older than TTL while keeping recently accessed entries.
  pdfViewStateCache.set('/workspace/fresh.pdf', snapA, 50_000)
  const evicted = evictIdleCaches(10_000, 55_000)
  assert.ok(evicted >= 1, 'evictIdleCaches should evict stale pdfViewStateCache entries')
  assert.equal(pdfViewStateCache.peek('/workspace/other.pdf'), undefined, 'stale entry must be evicted by TTL')
  assert.equal(pdfViewStateCache.peek('/workspace/fresh.pdf')?.currentPage, 12, 'fresh entry must survive TTL sweep')

  // Hidden eviction clears remaining entries.
  clearAllRegisteredCaches()
  assert.equal(pdfViewStateCache.size, 0, 'clearAllRegisteredCaches must clear pdfViewStateCache')

  // Direct unit check on PdfViewStateCache.evictIdle touching lastAccessedAt via get().
  const localCache = new PdfViewStateCache(4)
  localCache.set('/a.pdf', snapA, 1_000)
  localCache.set('/b.pdf', snapB, 1_000)
  assert.equal(localCache.get('/a.pdf', 8_000)?.currentPage, 12)
  assert.equal(localCache.evictIdle(5_000, 10_000), 1)
  assert.equal(localCache.peek('/b.pdf'), undefined)
  assert.equal(localCache.peek('/a.pdf')?.currentPage, 12)
}

async function testWorkerClientTrimStoreAndCancelPageLinks(): Promise<void> {
  assert.equal(validPdfResult('trimStore', { trimmed: true }), true)
  assert.equal(validPdfResult('trimStore', { trimmed: false }), true)
  assert.equal(validPdfResult('trimStore', {}), false)
  assert.equal(validPdfResult('cancelPageLinks', {}), false)

  const port = new MockWorkerPort()
  const client = new MuPdfWorkerClient('doc-trim', { worker: port as unknown as Worker })

  // Queue two page-link loads (visible page 2, off-screen page 9) and cancel off-screen.
  const keepLinksPromise = client.loadPageLinks(2, 'high')
  const offscreenLinksPromise = client.loadPageLinks(9, 'low')
  const offscreenTextPromise = client.loadTextLayer(9, 'low')

  client.cancelPageLinks({ keepPages: [2] })
  await assert.rejects(
    offscreenLinksPromise,
    (error: unknown) => error instanceof MuPdfClientError && error.code === 'page-links-cancelled',
    'off-screen loadPageLinks must reject with page-links-cancelled',
  )
  const cancelLinksReq = port.requests.find((req) => req.type === 'cancelPageLinks')
  assert.ok(cancelLinksReq, 'client must forward cancelPageLinks to worker')
  assert.deepEqual(cancelLinksReq.keepPages, [2])

  // Complete remaining page-2 links and page-9 text layer, then prune off-screen client caches.
  const page2LinksReq = port.requests.find((req) => req.type === 'loadPageLinks' && req.pageIndex === 2)
  assert.ok(page2LinksReq)
  port.respond({
    requestId: page2LinksReq.requestId,
    documentId: 'doc-trim',
    ok: true,
    result: [],
  })
  assert.deepEqual(await keepLinksPromise, [])

  const page9TextReq = port.requests.find((req) => req.type === 'loadTextLayer' && req.pageIndex === 9)
  assert.ok(page9TextReq)
  port.respond({
    requestId: page9TextReq.requestId,
    documentId: 'doc-trim',
    ok: true,
    result: makeTextLayer(9),
  })
  await offscreenTextPromise

  const pruned = client.evictOffscreenCaches([2])
  assert.equal(pruned, 1, 'evictOffscreenCaches must prune off-screen page 9 metadata while keeping page 2')

  // Trigger trimStore and verify shrinkStoreCalls telemetry increments.
  assert.equal(client.memoryStats.shrinkStoreCalls, 0)
  const trimPromise = client.trimStore(0)
  const trimReq = port.requests.find((req) => req.type === 'trimStore')
  assert.ok(trimReq, 'client.trimStore must post a trimStore worker request')
  assert.equal(trimReq.percent, 0)
  port.respond({
    requestId: trimReq.requestId,
    documentId: 'doc-trim',
    ok: true,
    result: { trimmed: true },
    telemetry: { shrinkStoreCalls: 1 },
  })
  const trimResult = await trimPromise
  assert.deepEqual(trimResult, { trimmed: true })
  assert.equal(client.memoryStats.shrinkStoreCalls, 1, 'shrinkStoreCalls must increment after trimStore')

  client.dispose()
  // Calling trimStore on a disposed client resolves safely without throwing.
  assert.deepEqual(await client.trimStore(0), { trimmed: false })

  // Verify worker scheduling contract: trimStore is non-barrier and low priority.
  const workerSrc = fs.readFileSync(
    path.join(root, 'src/lightweight-office/pdf/mupdf.worker.ts'),
    'utf8',
  )
  assert.ok(
    workerSrc.includes("request.type !== 'trimStore'"),
    'trimStore must be excluded from isBarrierRequest in mupdf.worker.ts',
  )
  assert.ok(
    /if \(request\.type === 'trimStore'\) return [67]/.test(workerSrc),
    'trimStore must run at low read priority in mupdf.worker.ts',
  )
}

async function testPdfViewerHiddenCacheEviction(): Promise<void> {
  const closedIds: string[] = []
  const revokedUrls: string[] = []
  const port = new MockWorkerPort()
  const client = new MuPdfWorkerClient('doc-viewer', { worker: port as unknown as Worker })

  const renderedPagesRef = {
    current: new Map<number, RenderedPage>([
      [0, makeRenderedPage(0, closedIds)],
      [4, makeRenderedPage(4, closedIds)],
      [5, makeRenderedPage(5, closedIds)],
      [10, makeRenderedPage(10, closedIds)],
    ]),
  }
  const inFlightRendersRef = {
    current: new Map<number, unknown>([
      [4, { width: 800, rotation: 0, sequence: 1 }],
      [6, { width: 800, rotation: 0, sequence: 2 }],
    ]),
  }
  const textLayersRef = {
    current: new Map<number, PdfTextLayer>([
      [0, makeTextLayer(0)],
      [4, makeTextLayer(4)],
      [5, makeTextLayer(5)],
      [10, makeTextLayer(10)],
    ]),
  }
  const pageLinksRef = {
    current: new Map<number, PdfPageLink[]>([
      [0, []],
      [4, []],
      [5, []],
      [10, []],
    ]),
  }
  const previewUrlsRef = {
    current: new Map<string, string>([
      ['stamp-visible', 'blob:visible'],
      ['stamp-offscreen', 'blob:offscreen'],
    ]),
  }
  const previewRectDimsRef = {
    current: new Map<string, string>([
      ['stamp-visible', '10x10'],
      ['stamp-offscreen', '20x20'],
    ]),
  }
  const annotations: PdfUiAnnotation[] = [
    {
      id: 'stamp-visible',
      type: 'image',
      pageIndex: 4,
      rect: { x: 0.1, y: 0.1, width: 0.2, height: 0.2 },
      mimeType: 'image/png',
    },
    {
      id: 'stamp-offscreen',
      type: 'image',
      pageIndex: 10,
      rect: { x: 0.1, y: 0.1, width: 0.2, height: 0.2 },
      mimeType: 'image/png',
    },
  ]

  let renderRevBumps = 0
  let textRevBumps = 0
  let linksRevBumps = 0
  let previewRevBumps = 0
  const hiddenClearEvictedCounts: number[] = []

  const unregister = registerPdfViewerCacheEviction({
    filePath: '/docs/60-pages.pdf',
    clientRef: { current: client },
    getVisiblePages: () => new Set([4]),
    getIdleProtectedPages: () => new Set([4, 5]),
    getPinnedSelectionSpan: () => null,
    getAnnotations: () => annotations,
    renderedPagesRef,
    inFlightRendersRef,
    textLayersRef,
    pageLinksRef,
    previewUrlsRef,
    previewRectDimsRef,
    onRenderedPagesChanged: () => { renderRevBumps += 1 },
    onTextLayersChanged: () => { textRevBumps += 1 },
    onPageLinksChanged: () => { linksRevBumps += 1 },
    onPreviewUrlsChanged: () => { previewRevBumps += 1 },
    onHiddenClear: (evictedPreviews) => { hiddenClearEvictedCounts.push(evictedPreviews) },
    revokeBlobUrl: (url) => { revokedUrls.push(url) },
  })

  try {
    // 1. Periodic idle sweep evicts pages outside renderTargets ([4, 5]), keeping [4, 5].
    evictIdleCaches(60_000, Date.now())
    assert.deepEqual([...renderedPagesRef.current.keys()].sort((a, b) => a - b), [4, 5])
    assert.ok(closedIds.includes('page-0') && closedIds.includes('page-10'))
    assert.ok(!closedIds.includes('page-4') && !closedIds.includes('page-5'))
    assert.deepEqual([...textLayersRef.current.keys()].sort((a, b) => a - b), [4, 5])
    assert.deepEqual([...pageLinksRef.current.keys()].sort((a, b) => a - b), [4, 5])
    assert.deepEqual(revokedUrls, ['blob:offscreen'])
    assert.equal(previewUrlsRef.current.has('stamp-visible'), true)
    assert.equal(previewRectDimsRef.current.has('stamp-offscreen'), false)
    assert.equal(
      port.requests.some((req) => req.type === 'trimStore'),
      false,
      'idle sweep should not trigger worker trimStore',
    )

    // 2. Hidden eviction (clearAllRegisteredCaches) evicts non-visible overscan page 5,
    // preserves visible page 4, cancels off-screen requests, and invokes trimStore.
    clearAllRegisteredCaches()

    assert.deepEqual([...renderedPagesRef.current.keys()], [4], 'only visible page 4 must remain in renderedPagesRef')
    assert.ok(closedIds.includes('page-5'), 'evicted overscan page 5 ImageBitmap must be closed')
    assert.ok(!closedIds.includes('page-4'), 'visible page 4 ImageBitmap must remain open')
    assert.deepEqual([...inFlightRendersRef.current.keys()], [4], 'off-screen in-flight render 6 must be dropped')
    assert.deepEqual([...textLayersRef.current.keys()], [4], 'non-visible textLayersRef must be cleared')
    assert.deepEqual([...pageLinksRef.current.keys()], [4], 'non-visible pageLinksRef must be cleared')
    assert.equal(renderRevBumps, 2)
    assert.equal(textRevBumps, 2)
    assert.equal(linksRevBumps, 2)
    assert.equal(previewRevBumps, 1)
    assert.deepEqual(hiddenClearEvictedCounts, [0], 'onHiddenClear must report 0 evicted previews when only visible stamp remained')

    const cancelRendersReq = port.requests.find((req) => req.type === 'cancelRenders')
    const cancelTextReq = port.requests.find((req) => req.type === 'cancelTextLayers')
    const cancelLinksReq = port.requests.find((req) => req.type === 'cancelPageLinks')
    const trimReq = port.requests.find((req) => req.type === 'trimStore')
    assert.ok(cancelRendersReq && cancelRendersReq.scope === 'viewport')
    assert.deepEqual(cancelRendersReq.keepPages, [4])
    assert.ok(cancelTextReq)
    assert.deepEqual(cancelTextReq.keepPages, [4])
    assert.ok(cancelLinksReq)
    assert.deepEqual(cancelLinksReq.keepPages, [4])
    assert.ok(trimReq, 'hidden eviction must trigger worker trimStore')

    port.respond({
      requestId: trimReq.requestId,
      documentId: 'doc-viewer',
      ok: true,
      result: { trimmed: true },
      telemetry: { shrinkStoreCalls: 1 },
    })
    await new Promise((resolve) => setTimeout(resolve, 0))
    assert.equal(client.memoryStats.shrinkStoreCalls, 1, 'shrinkStoreCalls must increment on hidden eviction')
  } finally {
    unregister()
    client.dispose()
  }
}

async function testPdfViewerIdleProtectedPagesAlignment(): Promise<void> {
  const annotations: PdfUiAnnotation[] = [
    {
      id: 'stamp-visible',
      type: 'image',
      pageIndex: 0,
      rect: { x: 0.1, y: 0.1, width: 0.2, height: 0.2 },
      mimeType: 'image/png',
    },
    {
      id: 'stamp-selected',
      type: 'image',
      pageIndex: 7,
      rect: { x: 0.1, y: 0.1, width: 0.2, height: 0.2 },
      mimeType: 'image/png',
    },
    {
      id: 'stamp-draft-page',
      type: 'image',
      pageIndex: 9,
      rect: { x: 0.1, y: 0.1, width: 0.2, height: 0.2 },
      mimeType: 'image/png',
    },
    {
      id: 'stamp-pinned-span',
      type: 'image',
      pageIndex: 12,
      rect: { x: 0.1, y: 0.1, width: 0.2, height: 0.2 },
      mimeType: 'image/png',
    },
    {
      id: 'stamp-drag-page',
      type: 'image',
      pageIndex: 15,
      rect: { x: 0.1, y: 0.1, width: 0.2, height: 0.2 },
      mimeType: 'image/png',
    },
    {
      id: 'stamp-unmounted-offscreen',
      type: 'image',
      pageIndex: 18,
      rect: { x: 0.1, y: 0.1, width: 0.2, height: 0.2 },
      mimeType: 'image/png',
    },
  ]

  const protectedPages = addInteractivePdfPages(new Set([0, 1, 2]), {
    totalPages: 20,
    pinnedSelectionSpan: { minPage: 11, maxPage: 13 },
    activeDragPage: 15,
    bodyDrafts: [{ annotation: { pageIndex: 9 } }, { annotation: { pageIndex: 99 } }],
    selectedAnnotationId: 'stamp-selected',
    annotations,
  })
  assert.deepEqual(
    [...protectedPages].sort((a, b) => a - b),
    [0, 1, 2, 7, 9, 11, 12, 13, 15],
    'addInteractivePdfPages must include visible/prefetch pages plus selected, draft, pinned span, and drag pages within bounds',
  )

  const revokedUrls: string[] = []
  const previewUrlsRef = {
    current: new Map<string, string>([
      ['stamp-visible', 'blob:visible'],
      ['stamp-selected', 'blob:selected'],
      ['stamp-draft-page', 'blob:draft'],
      ['stamp-pinned-span', 'blob:pinned'],
      ['stamp-drag-page', 'blob:drag'],
      ['stamp-unmounted-offscreen', 'blob:offscreen'],
    ]),
  }
  const previewRectDimsRef = {
    current: new Map<string, string>([
      ['stamp-visible', '2000x2000'],
      ['stamp-selected', '2000x2000'],
      ['stamp-draft-page', '2000x2000'],
      ['stamp-pinned-span', '2000x2000'],
      ['stamp-drag-page', '2000x2000'],
      ['stamp-unmounted-offscreen', '2000x2000'],
    ]),
  }
  const hiddenClearCounts: number[] = []
  const unregister = registerPdfViewerCacheEviction({
    filePath: '/docs/idle-interactive.pdf',
    clientRef: { current: null },
    getVisiblePages: () => new Set([0]),
    getIdleProtectedPages: () => protectedPages,
    getPinnedSelectionSpan: () => ({ minPage: 11, maxPage: 13 }),
    getAnnotations: () => annotations,
    renderedPagesRef: { current: new Map() },
    inFlightRendersRef: { current: new Map() },
    textLayersRef: { current: new Map() },
    pageLinksRef: { current: new Map() },
    previewUrlsRef,
    previewRectDimsRef,
    onRenderedPagesChanged: () => {},
    onTextLayersChanged: () => {},
    onPageLinksChanged: () => {},
    onPreviewUrlsChanged: () => {},
    onHiddenClear: (evictedPreviews) => {
      hiddenClearCounts.push(evictedPreviews)
    },
    revokeBlobUrl: (url) => {
      revokedUrls.push(url)
    },
  })

  try {
    evictIdleCaches(60_000, Date.now())
    assert.deepEqual(
      revokedUrls,
      ['blob:offscreen'],
      'evictIdleCaches must protect mounted interactive pages and evict only unmounted offscreen stamp previews',
    )
    assert.equal(previewUrlsRef.current.has('stamp-selected'), true)
    assert.equal(previewUrlsRef.current.has('stamp-draft-page'), true)
    assert.equal(previewUrlsRef.current.has('stamp-pinned-span'), true)
    assert.equal(previewUrlsRef.current.has('stamp-drag-page'), true)
    assert.equal(previewUrlsRef.current.has('stamp-unmounted-offscreen'), false)
    assert.equal(hiddenClearCounts.length, 0, 'evictIdleCaches must not invoke onHiddenClear')

    clearAllRegisteredCaches()
    assert.deepEqual(
      hiddenClearCounts,
      [4],
      'clearAllRegisteredCaches must evict non-visible interactive stamp previews and report evicted count to onHiddenClear',
    )
    assert.equal(previewUrlsRef.current.has('stamp-visible'), true)
    assert.equal(previewUrlsRef.current.has('stamp-selected'), false)
  } finally {
    unregister()
  }
}

async function testPdfViewerStampPreviewEvictAndVisibilityRestore(): Promise<void> {
  const dom = new JSDOM('<!doctype html><html><body><div id="viewer-root"></div></body></html>', {
    url: 'http://localhost/',
  })
  const keys = [
    'window',
    'document',
    'Element',
    'HTMLElement',
    'HTMLCanvasElement',
    'Node',
    'Event',
    'CustomEvent',
    'MessageEvent',
    'DOMRect',
    'ResizeObserver',
    'IntersectionObserver',
    'requestAnimationFrame',
    'cancelAnimationFrame',
    'Worker',
    'IS_REACT_ACT_ENVIRONMENT',
  ] as const
  const previous = new Map(
    keys.map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]),
  )
  const originalCreateObjectURL = URL.createObjectURL
  const originalRevokeObjectURL = URL.revokeObjectURL

  let visibilityState: DocumentVisibilityState = 'visible'
  Object.defineProperty(dom.window.document, 'visibilityState', {
    configurable: true,
    get: () => visibilityState,
  })
  Object.defineProperty(dom.window.document, 'hidden', {
    configurable: true,
    get: () => visibilityState === 'hidden',
  })
  Object.defineProperty(dom.window.HTMLCanvasElement.prototype, 'getContext', {
    configurable: true,
    value: () => ({
      clearRect() {},
      drawImage() {},
      putImageData() {},
    }),
  })
  Object.defineProperty(dom.window, 'matchMedia', {
    configurable: true,
    writable: true,
    value: () => ({
      matches: false,
      media: '',
      onchange: null,
      addListener() {},
      removeListener() {},
      addEventListener() {},
      removeEventListener() {},
      dispatchEvent: () => false,
    }),
  })

  class MockResizeObserver {
    observe(): void {}
    unobserve(): void {}
    disconnect(): void {}
  }
  class MockIntersectionObserver {
    observe(): void {}
    unobserve(): void {}
    disconnect(): void {}
  }

  const stampAnnotations: PdfAnnotationRecord[] = [
    {
      id: 'stamp-p0',
      type: 'image',
      pageIndex: 0,
      rect: { x: 0.1, y: 0.1, width: 0.2, height: 0.2 },
      mimeType: 'image/png',
    },
    {
      id: 'stamp-p1',
      type: 'image',
      pageIndex: 1,
      rect: { x: 0.1, y: 0.1, width: 0.2, height: 0.2 },
      mimeType: 'image/png',
    },
    {
      id: 'stamp-p2',
      type: 'image',
      pageIndex: 2,
      rect: { x: 0.1, y: 0.1, width: 0.2, height: 0.2 },
      mimeType: 'image/png',
    },
    {
      id: 'stamp-p5',
      type: 'image',
      pageIndex: 5,
      rect: { x: 0.1, y: 0.1, width: 0.2, height: 0.2 },
      mimeType: 'image/png',
    },
  ]

  const renderStampRequests: Array<{ annotationId: string; pageIndex?: number }> = []
  let trimStoreCalls = 0
  let deferredStampResolver: (() => void) | null = null
  let holdNextStampResponse = false

  class MockPdfWorker extends dom.window.EventTarget {
    postMessage(request: PdfWorkerRequest): void {
      const req = structuredClone(request)
      const respond = (result: unknown) => {
        this.dispatchEvent(new dom.window.MessageEvent('message', {
          data: { requestId: req.requestId, documentId: req.documentId, ok: true, result },
        }))
      }
      if (req.type === 'renderStampPreview') {
        renderStampRequests.push({ annotationId: req.annotationId, pageIndex: req.pageIndex })
        const finish = () => {
          respond({
            annotationId: req.annotationId,
            previewPng: new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).buffer,
          })
        }
        if (holdNextStampResponse) {
          holdNextStampResponse = false
          deferredStampResolver = finish
          return
        }
        queueMicrotask(finish)
        return
      }
      queueMicrotask(() => {
        if (req.type === 'open') {
          const pages: PdfPageInfo[] = Array.from({ length: 8 }, (_, index) => ({
            index,
            width: 600,
            height: 800,
          }))
          const opened: PdfOpenResult = {
            annotations: structuredClone(stampAnnotations),
            canUndo: false,
            canRedo: false,
            dirty: false,
            encrypted: false,
            hasSignatures: false,
            canAnnotate: true,
            canEdit: true,
            canAssemble: true,
            canPrint: true,
            canCopy: true,
            needsPassword: false,
            pages,
          }
          respond(opened)
          return
        }
        if (req.type === 'render') {
          const w = Math.max(1, Math.round(req.targetWidth))
          const h = Math.max(1, Math.round((w * 4) / 3))
          respond({
            pageIndex: req.pageIndex,
            width: w,
            height: h,
            rgba: new ArrayBuffer(w * h * 4),
          })
          return
        }
        if (req.type === 'loadTextLayer') {
          respond(makeTextLayer(req.pageIndex))
          return
        }
        if (req.type === 'loadOutline' || req.type === 'loadPageLinks') {
          respond([])
          return
        }
        if (req.type === 'trimStore') {
          trimStoreCalls += 1
          respond({ trimmed: true })
          return
        }
        respond({ ok: true })
      })
    }

    terminate(): void {}
  }

  let blobSeq = 0
  const createdBlobUrls: string[] = []
  URL.createObjectURL = () => {
    blobSeq += 1
    const url = `blob:mock-stamp-${blobSeq}`
    createdBlobUrls.push(url)
    return url
  }
  URL.revokeObjectURL = () => {}

  const overrides: Record<string, unknown> = {
    window: dom.window,
    document: dom.window.document,
    Element: dom.window.Element,
    HTMLElement: dom.window.HTMLElement,
    HTMLCanvasElement: dom.window.HTMLCanvasElement,
    Node: dom.window.Node,
    Event: dom.window.Event,
    CustomEvent: dom.window.CustomEvent,
    MessageEvent: dom.window.MessageEvent,
    DOMRect: class MockDOMRect {
      x: number
      y: number
      width: number
      height: number
      top: number
      left: number
      right: number
      bottom: number
      constructor(x = 0, y = 0, width = 0, height = 0) {
        this.x = x
        this.y = y
        this.width = width
        this.height = height
        this.top = y
        this.left = x
        this.right = x + width
        this.bottom = y + height
      }
      toJSON() {
        return {
          x: this.x,
          y: this.y,
          width: this.width,
          height: this.height,
          top: this.top,
          left: this.left,
          right: this.right,
          bottom: this.bottom,
        }
      }
    },
    ResizeObserver: MockResizeObserver,
    IntersectionObserver: MockIntersectionObserver,
    requestAnimationFrame: (cb: FrameRequestCallback) => setTimeout(() => cb(0), 0),
    cancelAnimationFrame: (id: number) => clearTimeout(id),
    Worker: MockPdfWorker,
    IS_REACT_ACT_ENVIRONMENT: true,
  }
  for (const [key, value] of Object.entries(overrides)) {
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value })
  }

  const origGetBCR = dom.window.HTMLElement.prototype.getBoundingClientRect
  dom.window.HTMLElement.prototype.getBoundingClientRect = function (this: HTMLElement) {
    const pageNumAttr = this.getAttribute('data-page-num')
    if (pageNumAttr) {
      const idx = Number(pageNumAttr) - 1
      return new globalThis.DOMRect(0, idx * 900, 600, 800)
    }
    if (this.hasAttribute('data-pdf-pages-list')) {
      return new globalThis.DOMRect(0, 0, 600, 8 * 900)
    }
    return origGetBCR.call(this)
  }
  Object.defineProperty(dom.window.HTMLElement.prototype, 'clientHeight', {
    configurable: true,
    get() {
      return 800
    },
  })

  const pdfBytes = new TextEncoder().encode('%PDF-1.7\nminimal stamp mock')
  const testFilePath = '/tmp/test-stamp-hidden-eviction.pdf'
  configureTauriBindings({
    invoke: async <T,>(command: string): Promise<T> => {
      if (command === 'documents_read_file') {
        return pdfBytes as T
      }
      if (command === 'files_stat') {
        return {
          exists: true,
          size: pdfBytes.byteLength,
          modifiedAt: 1_700_000_000_000,
          createdAt: 1_700_000_000_000,
          extension: 'pdf',
        } as T
      }
      if (command === 'documents_list_fonts') {
        return [] as T
      }
      return null as T
    },
  })
  registerFileGrant({ path: testFilePath, grantId: 'mock-stamp-hidden-grant' }, 'document')
  MuPdfWorkerClient.clearWarmPool()

  const container = dom.window.document.getElementById('viewer-root')!
  const reactRoot = createRoot(container)
  let ready = false

  const flushViewer = async (passes = 4) => {
    for (let i = 0; i < passes; i += 1) {
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 15))
      })
    }
  }

  try {
    await act(async () => {
      reactRoot.render(
        createElement(PdfViewer, {
          filePath: testFilePath,
          onReady: () => { ready = true },
          onSaveSuccess: () => {},
          onRegisterSave: () => {},
        }),
      )
    })
    await flushViewer(6)

    assert.equal(ready, true, 'PdfViewer must finish opening mock PDF')
    const initialIds = renderStampRequests.map((req) => req.annotationId).sort()
    assert.deepEqual(
      initialIds,
      ['stamp-p0', 'stamp-p1', 'stamp-p2'],
      'initial mount must lazily render stamps on mounted pages 0, 1, 2 and skip offscreen page 5',
    )

    // 1. Hidden eviction via visibilityState = 'hidden' must NOT trigger any renderStampPreview refetch.
    visibilityState = 'hidden'
    const requestsBeforeHiddenClear = renderStampRequests.length
    const blobsBeforeHiddenClear = createdBlobUrls.length
    await act(async () => {
      clearAllRegisteredCaches()
    })
    await flushViewer(3)

    assert.ok(trimStoreCalls >= 1, 'hidden eviction must invoke trimStore(0)')
    assert.equal(
      renderStampRequests.length,
      requestsBeforeHiddenClear,
      'hidden clearAllRegisteredCaches must not refetch evicted overscan stamp previews while document is hidden',
    )
    assert.equal(
      createdBlobUrls.length,
      blobsBeforeHiddenClear,
      'hidden clearAllRegisteredCaches must not allocate new stamp Blob URLs while document is hidden',
    )

    // 2. Restoring visibility via visibilitychange must automatically refetch evicted mounted stamps (pages 1 & 2).
    visibilityState = 'visible'
    await act(async () => {
      dom.window.document.dispatchEvent(new dom.window.Event('visibilitychange'))
    })
    await flushViewer(4)

    const restoredAfterVisibility = renderStampRequests
      .slice(requestsBeforeHiddenClear)
      .map((req) => req.annotationId)
      .sort()
    assert.deepEqual(
      restoredAfterVisibility,
      ['stamp-p1', 'stamp-p2'],
      'returning to visible via visibilitychange must automatically refetch evicted overscan stamp previews',
    )

    // 3. Occluded eviction via handleWindowOccludedEvent({ occluded: true }) must NOT refetch while occluded.
    await act(async () => {
      handleWindowOccludedEvent({ occluded: true })
    })
    const requestsBeforeOccludedClear = renderStampRequests.length
    await act(async () => {
      clearAllRegisteredCaches()
    })
    await flushViewer(3)

    assert.equal(
      renderStampRequests.length,
      requestsBeforeOccludedClear,
      'occluded clearAllRegisteredCaches must not refetch evicted overscan stamp previews while window is occluded',
    )

    // 4. Un-occluding via handleWindowOccludedEvent({ occluded: false }) must restore evicted mounted stamps.
    // Also verify in-flight response racing with occlusion does not commit a Blob URL while hidden.
    holdNextStampResponse = true
    await act(async () => {
      handleWindowOccludedEvent({ occluded: false })
    })
    await flushViewer(2)
    assert.ok(deferredStampResolver !== null, 'expected an in-flight renderStampPreview to hold')
    const blobsBeforeInFlightHidden = createdBlobUrls.length
    await act(async () => {
      handleWindowOccludedEvent({ occluded: true })
      deferredStampResolver?.()
      deferredStampResolver = null
    })
    await flushViewer(2)
    assert.equal(
      createdBlobUrls.length,
      blobsBeforeInFlightHidden,
      'in-flight offscreen stamp response completing while hidden must not allocate a Blob URL',
    )

    const requestsBeforeUnocclude = renderStampRequests.length
    await act(async () => {
      handleWindowOccludedEvent({ occluded: false })
    })
    await flushViewer(4)
    assert.ok(
      renderStampRequests.length > requestsBeforeUnocclude,
      'un-occluding after dropped in-flight stamp response must refetch the missing mounted stamp preview',
    )

    // 5. Structural guard: retryForUpdatedDims uses stampPreviewFetchTick and stamp effect does not depend on previewRevision.
    const viewerSrc = fs.readFileSync(
      path.join(root, 'src/lightweight-office/editors/PdfViewer.tsx'),
      'utf8',
    )
    assert.match(
      viewerSrc,
      /if \(retryForUpdatedDims\)\s*\{\s*setStampPreviewFetchTick\(\(value\) => value \+ 1\)\s*\}/,
      'retryForUpdatedDims must trigger stamp preview retry via setStampPreviewFetchTick',
    )
    assert.match(
      viewerSrc,
      /\}, \[annotations, mountedPages, pages\.length, stampPreviewFetchTick\]\)/,
      'stamp preview lazy-load useEffect must depend on stampPreviewFetchTick rather than previewRevision',
    )
  } finally {
    await act(async () => {
      reactRoot.unmount()
    })
    forgetFileGrant(testFilePath)
    configureTauriBindings(undefined)
    MuPdfWorkerClient.clearWarmPool()
    resetWindowEventStateForTest()
    URL.createObjectURL = originalCreateObjectURL
    URL.revokeObjectURL = originalRevokeObjectURL
    for (const [key, desc] of previous) {
      if (desc) {
        Object.defineProperty(globalThis, key, desc)
      } else {
        Reflect.deleteProperty(globalThis, key)
      }
    }
    dom.window.close()
  }
}

async function testPdfPageOrganizerHiddenEvictionAndRestore(): Promise<void> {
  const dom = new JSDOM('<!doctype html><html><body><div id="org"></div></body></html>', {
    url: 'http://localhost/',
  })
  const keys = [
    'window',
    'document',
    'Element',
    'HTMLElement',
    'HTMLCanvasElement',
    'Node',
    'Event',
    'requestAnimationFrame',
    'cancelAnimationFrame',
    'IS_REACT_ACT_ENVIRONMENT',
  ] as const
  const previous = new Map(
    keys.map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]),
  )
  let visibilityState: DocumentVisibilityState = 'visible'
  Object.defineProperty(dom.window.document, 'visibilityState', {
    configurable: true,
    get: () => visibilityState,
  })
  Object.defineProperty(dom.window.document, 'hidden', {
    configurable: true,
    get: () => visibilityState === 'hidden',
  })
  Object.defineProperty(dom.window.HTMLCanvasElement.prototype, 'getContext', {
    configurable: true,
    value: () => ({
      clearRect() {},
      drawImage() {},
      putImageData() {},
    }),
  })
  const overrides: Record<string, unknown> = {
    window: dom.window,
    document: dom.window.document,
    Element: dom.window.Element,
    HTMLElement: dom.window.HTMLElement,
    HTMLCanvasElement: dom.window.HTMLCanvasElement,
    Node: dom.window.Node,
    Event: dom.window.Event,
    requestAnimationFrame: (cb: FrameRequestCallback) => setTimeout(() => cb(0), 0),
    cancelAnimationFrame: (id: number) => clearTimeout(id),
    IS_REACT_ACT_ENVIRONMENT: true,
  }
  for (const [key, value] of Object.entries(overrides)) {
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value })
  }

  const closedIds: string[] = []
  const renderedPages: number[] = []
  const cancelCalls: Array<{ keepPages?: number[]; scope?: string }> = []
  const mockClient = {
    render(pageIndex: number) {
      renderedPages.push(pageIndex)
      return Promise.resolve({
        pageIndex,
        width: 160,
        height: 226,
        bitmap: makeMockBitmap(`thumb-${pageIndex}-v${renderedPages.length}`, closedIds, 160, 226),
      })
    },
    cancelRenders(options?: { keepPages?: number[]; scope?: string }) {
      cancelCalls.push(options ?? {})
    },
  } as unknown as MuPdfWorkerClient

  const pages: PdfPageInfo[] = [
    { index: 0, width: 612, height: 792 },
    { index: 1, width: 612, height: 792 },
    { index: 2, width: 612, height: 792 },
  ]
  const container = dom.window.document.getElementById('org')!
  const reactRoot = createRoot(container)
  const clientRef = { current: mockClient }

  try {
    await act(async () => {
      reactRoot.render(
        createElement(PdfPageOrganizer, {
          pages,
          currentPage: 1,
          selectedPages: [0],
          canAssemble: true,
          busy: false,
          clientRef,
          thumbnailVersion: 0,
          rotation: 0,
          onSelectPages: () => {},
          onGoToPage: () => {},
          onInsertBlankPage: () => {},
          onMergePdf: () => {},
          onRotatePages: () => {},
          onDeletePages: () => {},
          onReorderPages: () => {},
          onExportPages: () => {},
        }),
      )
      await new Promise((resolve) => setTimeout(resolve, 25))
    })

    assert.deepEqual(renderedPages, [0, 1, 2], 'organizer must render visible thumbnails on mount')
    assert.equal(closedIds.length, 0, 'rendered thumbnails must stay open while visible')

    // Simulate hidden eviction via cache-lifecycle.
    visibilityState = 'hidden'
    cancelCalls.length = 0
    await act(async () => {
      clearAllRegisteredCaches()
      await new Promise((resolve) => setTimeout(resolve, 10))
    })

    assert.equal(closedIds.length, 3, 'hidden eviction must close all 3 organizer thumbnail ImageBitmaps')
    assert.ok(
      cancelCalls.some((call) => call.scope === 'thumbnail' && Array.isArray(call.keepPages) && call.keepPages.length === 0),
      'hidden eviction must cancel all queued thumbnail renders',
    )

    // Returning to visible must re-render the visible thumbnails.
    const countBeforeRestore = renderedPages.length
    visibilityState = 'visible'
    await act(async () => {
      dom.window.document.dispatchEvent(new dom.window.Event('visibilitychange'))
      await new Promise((resolve) => setTimeout(resolve, 25))
    })
    assert.equal(
      renderedPages.length,
      countBeforeRestore + 3,
      'returning to visible must re-render visible organizer thumbnails after hidden eviction',
    )
  } finally {
    await act(async () => {
      reactRoot.unmount()
    })
    resetWindowEventStateForTest()
    for (const [key, desc] of previous) {
      if (desc) Object.defineProperty(globalThis, key, desc)
      else Reflect.deleteProperty(globalThis, key)
    }
    dom.window.close()
  }
}

async function testWarmPoolHiddenEvictionAndActiveWorkerIsolation(): Promise<void> {
  assert.ok(
    getRegisteredCacheParticipantIds().includes('mupdfWarmPool'),
    'mupdfWarmPool must register with cache-lifecycle on module load',
  )

  const createdPorts: MockWorkerPort[] = []
  class TrackedMockWorker extends MockWorkerPort {
    constructor() {
      super()
      createdPorts.push(this)
    }
  }

  const originalWorkerDesc = Object.getOwnPropertyDescriptor(globalThis, 'Worker')
  Object.defineProperty(globalThis, 'Worker', {
    configurable: true,
    writable: true,
    value: TrackedMockWorker,
  })
  MuPdfWorkerClient.clearWarmPool()

  try {
    // 1. Idle TTL sweep leaves freshly parked warm worker alive, then evicts once past TTL.
    MuPdfWorkerClient.warmup()
    assert.equal(MuPdfWorkerClient.hasWarmWorker, true, 'warmup must park a standby warm worker')
    const idleWarmPort = createdPorts[createdPorts.length - 1]
    assert.ok(idleWarmPort, 'warmup must spawn a worker')
    assert.equal(idleWarmPort.terminated, false)

    const now = Date.now()
    evictIdleCaches(60_000, now + 5_000)
    assert.equal(MuPdfWorkerClient.hasWarmWorker, true, 'freshly parked warm worker must survive short idle sweep')
    assert.equal(idleWarmPort.terminated, false)

    const evictedCount = evictIdleCaches(60_000, now + 65_000)
    assert.ok(evictedCount >= 1, 'expired warm worker must be counted by evictIdleCaches')
    assert.equal(MuPdfWorkerClient.hasWarmWorker, false, 'expired warm worker must be evicted by idle TTL')
    assert.equal(idleWarmPort.terminated, true, 'expired warm worker must be terminated')

    // 2. Window-hidden clearAllRegisteredCaches() terminates only the parked warm worker
    //    and never terminates an active document worker executing a save or extractPages job.
    MuPdfWorkerClient.warmup()
    assert.equal(MuPdfWorkerClient.hasWarmWorker, true)
    const parkedPort = createdPorts[createdPorts.length - 1]
    assert.ok(parkedPort)

    const activePort = new MockWorkerPort()
    const activeClient = new MuPdfWorkerClient('active-save-doc', {
      worker: activePort as unknown as Worker,
    })
    try {
      const savePromise = activeClient.save()
      const saveReq = activePort.requests.find((req) => req.type === 'save')
      assert.ok(saveReq, 'active client must post save request')

      clearAllRegisteredCaches()

      assert.equal(MuPdfWorkerClient.hasWarmWorker, false, 'hidden eviction must immediately clear parked warm pool')
      assert.equal(parkedPort.terminated, true, 'parked standby worker must be terminated on hidden eviction')
      assert.equal(activePort.terminated, false, 'active worker executing save must never be terminated by warm pool clear')

      const savedPayload = new TextEncoder().encode('%PDF-1.7\nsaved').buffer
      activePort.respond({
        requestId: saveReq.requestId,
        documentId: 'active-save-doc',
        ok: true,
        result: { data: savedPayload },
      })
      const saved = await savePromise
      assert.equal(saved.data.byteLength, savedPayload.byteLength, 'in-flight save must complete after hidden warm pool clear')
    } finally {
      activeClient.dispose()
    }
  } finally {
    MuPdfWorkerClient.clearWarmPool()
    if (originalWorkerDesc) {
      Object.defineProperty(globalThis, 'Worker', originalWorkerDesc)
    } else {
      Reflect.deleteProperty(globalThis, 'Worker')
    }
  }
}

async function main(): Promise<void> {
  await testPdfViewStateCacheMutationAndLifecycle()
  await testWorkerClientTrimStoreAndCancelPageLinks()
  await testPdfViewerHiddenCacheEviction()
  await testPdfViewerIdleProtectedPagesAlignment()
  await testPdfViewerStampPreviewEvictAndVisibilityRestore()
  await testPdfPageOrganizerHiddenEvictionAndRestore()
  await testWarmPoolHiddenEvictionAndActiveWorkerIsolation()
  console.log('PDF hidden cache eviction, warm pool lifecycle, worker trimStore, and pdfViewStateCache lifecycle tests passed')
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
