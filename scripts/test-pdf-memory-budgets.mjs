import assert from 'node:assert/strict'
import { clearTimeout as clearRealTimeout, setTimeout as realTimeout } from 'node:timers'
import {
  PDF_RENDERED_BITMAP_BUDGETS,
  PDF_WARM_WORKER_BUDGETS,
  resolveCacheBudget,
} from '../src/lib/memory-tier.ts'
import {
  EXTRACT_TEXT_CHUNK_PAGES,
  MuPdfClientError,
  MuPdfWorkerClient,
  resolveDefaultWarmWorkerLimits,
} from '../src/lightweight-office/pdf/mupdf-client.ts'
import { extractText as unchunkedExtractText } from '../src/lightweight-office/pdf/mupdf-content.ts'
import { getShrinkStoreCalls } from '../src/lightweight-office/pdf/mupdf-engine.ts'
import { INITIAL_EAGER_STAMP_PREVIEW_PAGES } from '../src/lightweight-office/pdf/mupdf-annotations.ts'
import { PdfFontLruCache } from '../src/lightweight-office/pdf/worker/font-cache.ts'
import {
  MAX_STAMP_PREVIEW_URLS,
  evictStampPreviewLru,
  setStampPreviewLru,
  touchStampPreviewLru,
} from '../src/lightweight-office/editors/pdf-stamp-preview-cache.ts'
import { withPdfHandles } from '../src/lightweight-office/pdf/worker/handles.ts'
import { standaloneBuffer } from '../src/lightweight-office/pdf/pdf-viewer-utils.ts'
import {
  DEFAULT_MAX_RENDERED_RGBA_BYTES,
  MAX_PDF_DEVICE_SCALE,
  MAX_RENDERED_PAGES,
  MIN_PDF_DEVICE_SCALE,
  computePdfDeviceScale,
  computeRenderedRgbaBytes,
  dispatchPdfVisibleRenders,
  evictRenderedLru,
  getPdfRenderedBitmapBudget,
  totalRenderedRgbaBytes,
} from '../src/lightweight-office/editors/use-pdf-visible-renders.tsx'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  clearAllRegisteredCaches,
} from '../src/lib/cache-lifecycle.ts'
import {
  computeMountedPdfPages,
  registerPdfViewerCacheEviction,
  releasePdfPageCanvases,
} from '../src/lightweight-office/editors/PdfViewer.tsx'
import {
  clearCachedSystemFonts,
  getCachedSystemFontStats,
  retainPdfFontCache,
} from '../src/lightweight-office/editors/use-pdf-worker-fonts.ts'
import { createCachedFontReader, createWorkerFontTransfer } from '../src/lightweight-office/pdf/worker-font-transfer.ts'

class WorkerPort extends EventTarget {
  static latest = undefined
  static receive = undefined
  requests = []
  terminated = false

  constructor() {
    super()
    WorkerPort.latest = this
  }

  postMessage(request, transfer) {
    const peerRequest = structuredClone(request, { transfer })
    this.requests.push(peerRequest)
    WorkerPort.receive?.(peerRequest)
  }

  respond(data) {
    this.dispatchEvent(new MessageEvent('message', { data }))
  }

  terminate() {
    this.terminated = true
  }
}

function withDeviceMemory(value, fn) {
  const nav = globalThis.navigator
  const prevDesc = Object.getOwnPropertyDescriptor(nav, 'deviceMemory')
  Object.defineProperty(nav, 'deviceMemory', {
    configurable: true,
    writable: true,
    value,
  })
  try {
    return fn()
  } finally {
    if (prevDesc) {
      Object.defineProperty(nav, 'deviceMemory', prevDesc)
    } else {
      delete nav.deviceMemory
    }
  }
}

function deadline(promise, label, timeMs = 5_000) {
  let timer
  const limit = new Promise((_, reject) => {
    timer = realTimeout(() => reject(new Error(`Timed out waiting for ${label}`)), timeMs)
  })
  return Promise.race([promise, limit]).finally(() => clearRealTimeout(timer))
}

async function testRgbaByteBudgetedLruEviction() {
  // 2x DPR A4 page: 1654 x 2339 RGBA = 15,474,824 bytes (~14.76 MiB).
  const a4RgbaBytes = computeRenderedRgbaBytes(1654, 2339)
  assert.equal(a4RgbaBytes, 1654 * 2339 * 4)
  assert.equal(computeRenderedRgbaBytes(0, 100), 0)
  assert.equal(computeRenderedRgbaBytes(Number.NaN, 100), 0)
  assert.equal(DEFAULT_MAX_RENDERED_RGBA_BYTES, 96 * 1024 * 1024)
  assert.equal(MAX_RENDERED_PAGES, 20)
  assert.equal(MIN_PDF_DEVICE_SCALE, 2)
  assert.equal(MAX_PDF_DEVICE_SCALE, 2.5)

  // DPR-aware scale budget for an A4 900x1273 page (preserving >= 2.0x crispness floor):
  // 1x-2x DPR -> 2.0x (17.48 MiB), 3x-4x DPR -> 2.5x (27.32 MiB).
  const a4DisplayW = 900
  const a4DisplayH = 1273
  const mib = 1024 * 1024
  for (const [dpr, expectedScale, maxMib] of [
    [1, 2.0, 17.5],
    [1.5, 2.0, 17.5],
    [2, 2.0, 17.5],
    [3, 2.5, 27.35],
    [4, 2.5, 27.35],
  ]) {
    const scale = computePdfDeviceScale(dpr, a4DisplayW, a4DisplayH)
    assert.equal(scale, expectedScale, `expected scale ${expectedScale} at ${dpr}x DPR`)
    const bytes = computeRenderedRgbaBytes(Math.round(a4DisplayW * scale), Math.round(a4DisplayH * scale))
    assert.ok(bytes / mib <= maxMib, `expected <= ${maxMib} MiB at ${dpr}x DPR, got ${(bytes / mib).toFixed(2)} MiB`)
  }
  // Single zoomed page is bounded by DEFAULT_MAX_RENDERED_RGBA_BYTES.
  const extremeZoomScale = computePdfDeviceScale(3, 3200, 4526, DEFAULT_MAX_RENDERED_RGBA_BYTES)
  assert.ok(extremeZoomScale < 2.5, 'extreme zoom must clamp deviceScale under RGBA budget')
  const extremeZoomBytes = computeRenderedRgbaBytes(
    Math.round(3200 * extremeZoomScale),
    Math.round(4526 * extremeZoomScale),
  )
  assert.ok(
    extremeZoomBytes <= DEFAULT_MAX_RENDERED_RGBA_BYTES + 65_536,
    `expected bounded single-page RGBA bytes <= 96 MiB, got ${extremeZoomBytes}`,
  )

  const closedIds = []
  const makeMockBitmap = (id, width, height) => ({
    width,
    height,
    close() {
      closedIds.push(id)
    },
  })

  const cache = new Map()
  // Simulate scrolling through 20 A4 pages at 2x DPR with high-tier 96 MiB ceiling.
  withDeviceMemory(16, () => {
    for (let pageIndex = 0; pageIndex < 20; pageIndex += 1) {
      const visible = new Set([pageIndex])
      const targets = new Set([
        pageIndex,
        Math.min(19, pageIndex + 1),
        Math.min(19, pageIndex + 2),
        Math.max(0, pageIndex - 1),
        Math.max(0, pageIndex - 2),
      ])
      cache.set(pageIndex, {
        bitmap: makeMockBitmap(`page-${pageIndex}`, 1654, 2339),
        renderId: pageIndex + 1,
        targetWidth: 1654,
        rotation: 0,
        deviceScale: 2,
        width: 1654,
        height: 2339,
        decodedBytes: a4RgbaBytes,
      })
      evictRenderedLru(cache, targets, { visibleTargets: visible })
      assert.ok(
        totalRenderedRgbaBytes(cache) <= DEFAULT_MAX_RENDERED_RGBA_BYTES,
        `expected RGBA bytes <= 96 MiB at page ${pageIndex}, got ${totalRenderedRgbaBytes(cache)}`,
      )
      assert.ok(cache.size <= MAX_RENDERED_PAGES)
      assert.ok(cache.has(pageIndex), `visible page ${pageIndex} must never be evicted`)
    }
  })
  // 6 pages * 14.76 MiB = 88.55 MiB <= 96 MiB; 7 pages would exceed 96 MiB.
  assert.equal(cache.size, 6)
  assert.ok(cache.has(19), 'most recently visible page stays cached')
  assert.ok(!cache.has(0), 'oldest off-screen page was evicted')
  assert.ok(closedIds.includes('page-0'), 'evicted page 0 ImageBitmap was closed immediately')
  assert.ok(!closedIds.includes('page-19'), 'retained visible page 19 ImageBitmap remains open')

  // Extreme zoom pass-2 eviction: 32 MiB per page with 48 MiB budget evicts non-visible
  // overscan pages while preserving the currently visible page.
  const highZoomCache = new Map()
  const hugePageBytes = computeRenderedRgbaBytes(2896, 2896) // ~32 MiB
  for (const idx of [0, 1, 2]) {
    highZoomCache.set(idx, {
      bitmap: makeMockBitmap(`zoom-${idx}`, 2896, 2896),
      renderId: 100 + idx,
      targetWidth: 2896,
      rotation: 0,
      deviceScale: 2.5,
      width: 2896,
      height: 2896,
      decodedBytes: hugePageBytes,
    })
  }
  const changed = evictRenderedLru(highZoomCache, new Set([0, 1, 2]), {
    maxBytes: 48 * 1024 * 1024,
    visibleTargets: new Set([1]),
  })
  assert.equal(changed, true)
  assert.equal(highZoomCache.size, 1)
  assert.ok(highZoomCache.has(1), 'currently visible page stays protected under extreme zoom')
  assert.ok(closedIds.includes('zoom-0'), 'evicted overscan zoom page 0 ImageBitmap was closed')
  assert.ok(closedIds.includes('zoom-2'), 'evicted overscan zoom page 2 ImageBitmap was closed')
  assert.ok(!closedIds.includes('zoom-1'), 'visible zoom page 1 ImageBitmap remains open')

  // Two-page spread mode shares DEFAULT_MAX_RENDERED_RGBA_BYTES across visible pages (#492).
  const largePages = [
    { index: 0, width: 1600, height: 2200 },
    { index: 1, width: 1600, height: 2200 },
  ]
  const spreadRendered = new Map()
  const spreadClient = {
    render(pageIndex, targetWidth) {
      const page = largePages[pageIndex]
      const height = Math.round(targetWidth * (page.height / page.width))
      return Promise.resolve({ pageIndex, width: targetWidth, height, rgba: new ArrayBuffer(0) })
    },
  }
  const makeDispatchConfig = (visiblePages, renderTargets, renderedPagesRef) => ({
    clientRef: { current: spreadClient },
    pages: largePages,
    visiblePages,
    renderTargets,
    renderTargetsRef: { current: new Set(renderTargets) },
    prevRenderConfigRef: {
      current: { client: null, devicePixelRatio: 0, displayWidth: 0, rotation: 0, pagesLength: 0, targetsKey: '' },
    },
    displayWidth: 1600,
    rotation: 0,
    renderEpochRef: { current: 0 },
    inFlightRendersRef: { current: new Map() },
    renderedPagesRef,
    setRenderRevision() {},
    devicePixelRatio: 2,
    forcedRerenderRef: { current: new Set() },
    renderSequenceRef: { current: new Map() },
  })
  dispatchPdfVisibleRenders(makeDispatchConfig([0, 1], [0, 1], { current: spreadRendered }), spreadClient)
  await Promise.resolve()
  await Promise.resolve()
  await Promise.resolve()
  assert.equal(spreadRendered.size, 2, 'both spread pages must finish rendering')
  assert.ok(
    totalRenderedRgbaBytes(spreadRendered) <= DEFAULT_MAX_RENDERED_RGBA_BYTES,
    'two-page spread RGBA bytes must stay within DEFAULT_MAX_RENDERED_RGBA_BYTES',
  )

  const singleRendered = new Map()
  dispatchPdfVisibleRenders(makeDispatchConfig([0], [0], { current: singleRendered }), spreadClient)
  await Promise.resolve()
  await Promise.resolve()
  await Promise.resolve()
  assert.equal(singleRendered.get(0)?.deviceScale, 2, 'single-page mode must preserve full 2x deviceScale under budget')
}

function testOffscreenPageImageVirtualization() {
  // 50-page document: mounted pages stay bounded to visible + ±2 overscan.
  const atStart = computeMountedPdfPages([0], [0, 1, 2], 50)
  assert.deepEqual([...atStart].sort((a, b) => a - b), [0, 1, 2])

  const atMiddle = computeMountedPdfPages([24], [24, 25, 23, 26, 22], 50)
  assert.deepEqual([...atMiddle].sort((a, b) => a - b), [22, 23, 24, 25, 26])
  assert.equal(atMiddle.size, 5)
  assert.equal(atMiddle.has(0), false)
  assert.equal(atMiddle.has(49), false)

  // Two-page layout showing pages 24 & 25 -> overscan 22..27 = 6 pages max.
  const twoPage = computeMountedPdfPages([24, 25], [24, 25, 26, 23, 27, 22], 50)
  assert.deepEqual([...twoPage].sort((a, b) => a - b), [22, 23, 24, 25, 26, 27])
  assert.equal(twoPage.size, 6)

  const atEnd = computeMountedPdfPages([49], [49, 48, 47], 50)
  assert.deepEqual([...atEnd].sort((a, b) => a - b), [47, 48, 49])

  // Empty document returns empty mounted set.
  assert.equal(computeMountedPdfPages([], [], 0).size, 0)
}

async function testIncrementalStampPreviewsAndPasswordRetry() {
  const mupdf = await import('mupdf')
  const png1x1 = Uint8Array.from([
    137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82,
    0, 0, 0, 1, 0, 0, 0, 1, 8, 2, 0, 0, 0, 144, 119, 83, 222,
    0, 0, 0, 12, 73, 68, 65, 84, 8, 215, 99, 248, 207, 192, 0, 0, 3, 1, 1, 0, 24, 221, 141, 176,
    0, 0, 0, 0, 73, 69, 78, 68, 174, 66, 96, 130,
  ])
  const makeTwoPagePdf = (options = '') => withPdfHandles((own) => {
    const pdf = own(new mupdf.PDFDocument())
    for (let i = 0; i < 2; i += 1) {
      const page = own(pdf.addPage([0, 0, 300, 400], 0, {}, ''))
      pdf.insertPage(-1, page)
    }
    return Uint8Array.from(own(pdf.saveToBuffer(options)).asUint8Array())
  })

  const scope = new EventTarget()
  let lastTransferCount = 0
  let acknowledgeClose
  Object.assign(scope, {
    postMessage(response, options) {
      lastTransferCount = options?.transfer?.length ?? 0
      const reply = structuredClone(response, options)
      if (acknowledgeClose) acknowledgeClose(reply)
      else WorkerPort.latest?.respond(reply)
    },
  })

  const originalSelf = Object.getOwnPropertyDescriptor(globalThis, 'self')
  Object.defineProperty(globalThis, 'self', { value: scope, configurable: true })
  WorkerPort.receive = (request) => scope.dispatchEvent(new MessageEvent('message', { data: request }))

  const client = new MuPdfWorkerClient('stamp-incremental-doc')
  let workerLoaded = false
  try {
    await import('../src/lightweight-office/pdf/mupdf.worker.ts')
    workerLoaded = true

    // Zero-copy open of fresh standalone Uint8Array.
    const freshBytes = makeTwoPagePdf()
    const openBuf = standaloneBuffer(freshBytes, { allowTransfer: true })
    assert.equal(openBuf, freshBytes.buffer, 'fresh standalone Uint8Array must hand off zero-copy')
    await deadline(client.open(openBuf), 'open 2-page PDF')
    assert.equal(freshBytes.byteLength, 0, 'transferred ArrayBuffer should be detached after postMessage')

    const stampA = {
      id: crypto.randomUUID(),
      type: 'image',
      pageIndex: 0,
      rect: { x: 0.1, y: 0.1, width: 0.2, height: 0.2 },
      mimeType: 'image/png',
    }
    const stampB = {
      id: crypto.randomUUID(),
      type: 'image',
      pageIndex: 1,
      rect: { x: 0.2, y: 0.2, width: 0.2, height: 0.2 },
      mimeType: 'image/png',
    }

    lastTransferCount = 0
    const createdA = await deadline(client.createImage(stampA, png1x1.buffer.slice(0)), 'create stamp A')
    const recA1 = createdA.annotations.find((a) => a.id === stampA.id)
    assert.ok(recA1.previewPng instanceof ArrayBuffer, 'newly created stamp A must include previewPng')
    assert.equal(lastTransferCount, 1)

    lastTransferCount = 0
    const createdB = await deadline(client.createImage(stampB, png1x1.buffer.slice(0)), 'create stamp B')
    const recA2 = createdB.annotations.find((a) => a.id === stampA.id)
    const recB2 = createdB.annotations.find((a) => a.id === stampB.id)
    assert.equal(recA2.previewPng, undefined, 'untouched stamp A must not be re-rasterized when creating stamp B')
    assert.ok(recB2.previewPng instanceof ArrayBuffer, 'newly created stamp B must include previewPng')
    assert.equal(lastTransferCount, 1)

    // Text annotation edit triggers ZERO Stamp image re-rasterizations.
    const textAnnot = {
      id: crypto.randomUUID(),
      type: 'text',
      pageIndex: 0,
      rect: { x: 0.1, y: 0.5, width: 0.5, height: 0.1 },
      text: 'Note without touching stamps',
      font: { fontId: 'builtin:Helvetica', familyName: 'Helvetica', faceIndex: 0, weight: 400, style: 'normal' },
      fontSize: 12,
      underline: false,
      color: '#111111',
    }
    lastTransferCount = 0
    const afterText = await deadline(client.upsertText(textAnnot), 'upsert text annotation')
    assert.equal(lastTransferCount, 0, 'text mutation must transfer zero Stamp previewPng buffers')
    for (const item of afterText.annotations) {
      if (item.type === 'image') {
        assert.equal(item.previewPng, undefined, `untouched stamp ${item.id} must not be re-rasterized on text edit`)
      }
    }

    // Moving a text annotation triggers ZERO Stamp re-rasterizations.
    lastTransferCount = 0
    await deadline(client.updateGeometry({ ...textAnnot, rect: { ...textAnnot.rect, y: 0.6 } }), 'move text annotation')
    assert.equal(lastTransferCount, 0, 'text geometry update must transfer zero Stamp previewPng buffers')

    // Moving Stamp A re-rasterizes ONLY Stamp A, not Stamp B.
    lastTransferCount = 0
    const afterMoveA = await deadline(
      client.updateGeometry({ ...stampA, rect: { ...stampA.rect, x: 0.15 } }),
      'move stamp A',
    )
    const recA3 = afterMoveA.annotations.find((a) => a.id === stampA.id)
    const recB3 = afterMoveA.annotations.find((a) => a.id === stampB.id)
    assert.ok(recA3.previewPng instanceof ArrayBuffer, 'modified stamp A includes previewPng')
    assert.equal(recB3.previewPng, undefined, 'untouched stamp B omits previewPng')
    assert.equal(lastTransferCount, 1)

    // Deleting Stamp B transfers zero previews; undoing restores Stamp B metadata
    // without re-rasterizing Stamps, and renderStampPreview lazily restores its PNG.
    lastTransferCount = 0
    await deadline(client.deleteAnnotation(stampB.id), 'delete stamp B')
    assert.equal(lastTransferCount, 0, 'deleteAnnotation must transfer zero Stamp previewPng buffers')

    lastTransferCount = 0
    const afterUndo = await deadline(client.undo(), 'undo delete stamp B')
    const restoredB = afterUndo.annotations.find((a) => a.id === stampB.id)
    assert.ok(restoredB, 'undo must restore resurrected stamp B metadata')
    assert.equal(restoredB.previewPng, undefined, 'undo must not eagerly rasterize stamp B with previewImageIds: all')
    assert.equal(lastTransferCount, 0, 'undo must transfer zero Stamp previewPng buffers')

    lastTransferCount = 0
    const lazyPreviewB = await deadline(
      client.renderStampPreview(stampB.id, stampB.pageIndex),
      'lazy renderStampPreview for resurrected stamp B',
    )
    assert.equal(lazyPreviewB.annotationId, stampB.id)
    assert.ok(lazyPreviewB.previewPng instanceof ArrayBuffer, 'renderStampPreview must return PNG ArrayBuffer')
    assert.equal(lastTransferCount, 1, 'renderStampPreview must transfer PNG buffer zero-copy')

    // Redo also transfers zero Stamp previewPng buffers.
    lastTransferCount = 0
    const afterRedo = await deadline(client.redo(), 'redo delete stamp B')
    assert.equal(lastTransferCount, 0, 'redo must transfer zero Stamp previewPng buffers')
    assert.equal(afterRedo.annotations.some((a) => a.id === stampB.id), false)

    // openResult caps eager Stamp previews to initial visible pages (pageIndex < 3).
    const fivePageBytes = withPdfHandles((own) => {
      const pdf = own(new mupdf.PDFDocument())
      for (let i = 0; i < 5; i += 1) {
        const page = own(pdf.addPage([0, 0, 300, 400], 0, {}, ''))
        pdf.insertPage(-1, page)
      }
      return Uint8Array.from(own(pdf.saveToBuffer('')).asUint8Array())
    })
    await deadline(client.open(fivePageBytes.slice().buffer), 'open 5-page PDF for eager cap test')
    const visibleStampId = crypto.randomUUID()
    const offscreenStampId = crypto.randomUUID()
    await deadline(client.createImage({
      id: visibleStampId,
      type: 'image',
      pageIndex: 0,
      rect: { x: 0.1, y: 0.1, width: 0.2, height: 0.2 },
      mimeType: 'image/png',
    }, png1x1.buffer.slice(0)), 'create visible stamp on page 0')
    await deadline(client.createImage({
      id: offscreenStampId,
      type: 'image',
      pageIndex: INITIAL_EAGER_STAMP_PREVIEW_PAGES + 1,
      rect: { x: 0.1, y: 0.1, width: 0.2, height: 0.2 },
      mimeType: 'image/png',
    }, png1x1.buffer.slice(0)), 'create off-screen stamp on page 4')
    const savedFivePage = await deadline(client.save(), 'save 5-page PDF with visible and offscreen stamps')
    lastTransferCount = 0
    const reopenedFivePage = await deadline(client.open(savedFivePage.data), 'reopen 5-page PDF')
    const reopenedVisible = reopenedFivePage.annotations.find((a) => a.id === visibleStampId)
    const reopenedOffscreen = reopenedFivePage.annotations.find((a) => a.id === offscreenStampId)
    assert.ok(reopenedVisible?.previewPng instanceof ArrayBuffer, 'initial visible page stamp gets eager preview on open')
    assert.equal(reopenedOffscreen?.previewPng, undefined, 'off-screen stamp must not be eagerly rasterized on open')
    assert.equal(lastTransferCount, 1, 'open() must transfer only initial visible stamp preview')
    const lazyOffscreen = await deadline(
      client.renderStampPreview(offscreenStampId, INITIAL_EAGER_STAMP_PREVIEW_PAGES + 1),
      'lazy renderStampPreview for off-screen stamp',
    )
    assert.equal(lazyOffscreen.annotationId, offscreenStampId)
    assert.ok(lazyOffscreen.previewPng instanceof ArrayBuffer)

    // Chunked extractText parity (full, ranged, search), AbortSignal cancellation, and render preemption.
    const pageCount25 = 25
    const multiPage25 = withPdfHandles((own) => {
      const outBuf = own(new mupdf.Buffer())
      const writer = own(new mupdf.DocumentWriter(outBuf, 'pdf', 'compress'))
      const helv = own(new mupdf.Font('Helvetica'))
      for (let i = 0; i < pageCount25; i += 1) {
        const dev = writer.beginPage([0, 0, 400, 500])
        const txt = own(new mupdf.Text())
        const marker = (i + 1) % 7 === 0 ? 'NEEDLE_TOKEN' : 'REGULAR_BODY'
        txt.showString(helv, [12, 0, 0, -12, 40, 60], `ChunkPage ${i + 1} ${marker}`)
        dev.fillText(txt, mupdf.Matrix.identity, mupdf.ColorSpace.DeviceRGB, [0, 0, 0], 1)
        writer.endPage()
      }
      writer.close()
      return Uint8Array.from(outBuf.asUint8Array())
    })
    await deadline(client.open(multiPage25.slice().buffer), 'open 25-page PDF for chunked extractText')
    // Build direct unchunked reference via mupdf-content.ts on an identical document state.
    const refDoc = new mupdf.PDFDocument(multiPage25.slice().buffer)
    refDoc.enableJournal()
    const refState = {
      documentId: 'ref',
      document: refDoc,
      encrypted: false,
      authenticated: true,
      journalEnabled: true,
      savedJournalPosition: 0,
      fonts: new PdfFontLruCache(),
      fontDescriptors: new Map(),
    }
    try {
      WorkerPort.latest.requests.length = 0
      const chunkedFull = await deadline(client.extractText(), 'chunked full extractText')
      const extractReqs = WorkerPort.latest.requests.filter((r) => r.type === 'extractText')
      assert.equal(
        extractReqs.length,
        Math.ceil(pageCount25 / EXTRACT_TEXT_CHUNK_PAGES),
        '25-page full extractText must dispatch ceil(25/10)=3 chunks',
      )
      assert.equal(chunkedFull, unchunkedExtractText(refState), 'chunked full extractText must match unchunked output exactly')

      const chunkedRange = await deadline(client.extractText({ startPage: 4, endPage: 19 }), 'chunked ranged extractText')
      assert.equal(
        chunkedRange,
        unchunkedExtractText(refState, { startPage: 4, endPage: 19 }),
        'chunked ranged extractText must match unchunked output exactly',
      )

      const chunkedSearch = await deadline(client.extractText({ search: 'needle_token' }), 'chunked search extractText')
      assert.equal(
        chunkedSearch,
        unchunkedExtractText(refState, { search: 'needle_token' }),
        'chunked search extractText must match unchunked output exactly',
      )

      const chunkedSearchZero = await deadline(client.extractText({ search: 'no_such_token' }), 'chunked zero-match search')
      assert.equal(
        chunkedSearchZero,
        unchunkedExtractText(refState, { search: 'no_such_token' }),
        'chunked zero-match search must match unchunked output exactly',
      )

      // Tail trimStore(0) contract for extractText:
      // - 3 pages (< 10) must trigger 1 tail trimStore(0) call.
      // - 10 pages (exact multiple) must trigger 1 in-loop trimStore(0) call (no double-trim).
      // - 13 pages (10 + 3 tail) must trigger 2 trimStore(0) calls.
      const before3 = getShrinkStoreCalls()
      unchunkedExtractText(refState, { startPage: 1, endPage: 3 })
      assert.equal(
        getShrinkStoreCalls() - before3,
        1,
        'extractText on 3 pages (< 10) must call tail trimStore(0) once',
      )
      const before10 = getShrinkStoreCalls()
      unchunkedExtractText(refState, { startPage: 1, endPage: 10 })
      assert.equal(
        getShrinkStoreCalls() - before10,
        1,
        'extractText on 10 pages (exact interval) must call trimStore(0) once without double-trim',
      )
      const before13 = getShrinkStoreCalls()
      unchunkedExtractText(refState, { startPage: 1, endPage: 13 })
      assert.equal(
        getShrinkStoreCalls() - before13,
        2,
        'extractText on 13 pages must call trimStore(0) at page 10 and tail',
      )

      // Worker telemetry shrinkStoreCalls also increments for a 3-page extractText via client.
      const telemetryBefore3 = client.memoryStats.shrinkStoreCalls
      await deadline(client.extractText({ startPage: 1, endPage: 3 }), '3-page client extractText telemetry')
      assert.ok(
        client.memoryStats.shrinkStoreCalls > telemetryBefore3,
        `expected client shrinkStoreCalls to increment on 3-page extractText (before=${telemetryBefore3}, after=${client.memoryStats.shrinkStoreCalls})`,
      )
    } finally {
      refDoc.destroy()
    }

    // AbortSignal cancels chunked extractText cleanly between chunks.
    const controller = new AbortController()
    let seenExtractChunks = 0
    const origReceive = WorkerPort.receive
    WorkerPort.receive = (req) => {
      if (req.type === 'extractText') {
        seenExtractChunks += 1
        if (seenExtractChunks === 1) {
          controller.abort()
        }
      }
      origReceive?.(req)
    }
    try {
      await assert.rejects(
        deadline(client.extractText({ signal: controller.signal }), 'aborted extractText'),
        (err) => err instanceof MuPdfClientError && err.code === 'extract-text-aborted',
      )
      assert.equal(seenExtractChunks, 1, 'aborted extractText must stop after first chunk')
    } finally {
      WorkerPort.receive = origReceive
    }

    // High-priority render overtakes remaining extractText chunks.
    const completionOrder = []
    const extractPromise = client.extractText().then((text) => {
      completionOrder.push('extractText-done')
      return text
    })
    const highRenderPromise = client.render(0, 320, 0, { priority: 'high', epoch: 1 }).then((res) => {
      completionOrder.push('high-render-done')
      return res
    })
    await deadline(Promise.all([extractPromise, highRenderPromise]), 'render overtaking extractText chunks')
    assert.equal(
      completionOrder[0],
      'high-render-done',
      `high-priority render must complete before 25-page chunked extractText, got ${completionOrder.join(' -> ')}`,
    )

    // Encrypted PDF opened with zero-copy buffer passes wrong-password + right-password retry.
    const fixturePassword = crypto.randomUUID()
    const ownerPassword = crypto.randomUUID()
    const lockedBytes = makeTwoPagePdf(`encrypt=aes-256,user-password=${fixturePassword},owner-password=${ownerPassword}`)
    const lockedBuf = standaloneBuffer(lockedBytes, { allowTransfer: true })
    assert.equal(lockedBuf, lockedBytes.buffer)
    const lockedOpen = await deadline(client.open(lockedBuf), 'open encrypted PDF zero-copy')
    assert.equal(lockedOpen.needsPassword, true)
    assert.equal(lockedBytes.byteLength, 0, 'encrypted PDF buffer transferred zero-copy before password prompts')
    const wrong = await deadline(client.authenticate(crypto.randomUUID()), 'authenticate wrong password')
    assert.equal(wrong.authenticated, false)
    const right = await deadline(client.authenticate(fixturePassword), 'authenticate right password')
    assert.equal(right.authenticated, true)
    assert.equal(right.document?.pages.length, 2)
  } finally {
    try {
      if (workerLoaded) {
        const req = { type: 'close', requestId: crypto.randomUUID(), documentId: client.documentId }
        const ack = new Promise((resolve) => { acknowledgeClose = resolve })
        WorkerPort.receive?.(req)
        await deadline(ack, 'close worker')
      }
    } finally {
      client.dispose()
      WorkerPort.receive = undefined
      if (originalSelf) Object.defineProperty(globalThis, 'self', originalSelf)
      else Reflect.deleteProperty(globalThis, 'self')
    }
  }
}

async function testFontCacheCleanupAndBufferSafety() {
  // 1. standaloneBuffer safety: default copies (protects shared font cache), allowTransfer zero-copies only standalone buffers.
  const full = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8])
  const copied = standaloneBuffer(full)
  assert.notEqual(copied, full.buffer, 'default standaloneBuffer must copy to protect shared caches')
  assert.equal(copied.byteLength, 8)

  const transferred = standaloneBuffer(full, { allowTransfer: true })
  assert.equal(transferred, full.buffer, 'allowTransfer must return exact ArrayBuffer for standalone Uint8Array')

  const slice = full.subarray(2, 6)
  const sliceBuf = standaloneBuffer(slice, { allowTransfer: true })
  assert.notEqual(sliceBuf, full.buffer, 'allowTransfer must copy subarrays instead of transferring parent buffer')
  assert.deepEqual([...new Uint8Array(sliceBuf)], [3, 4, 5, 6])

  // 2. Shared font reader + worker font transfer never detaches cached font bytes.
  const fontCache = createCachedFontReader(async () => new Uint8Array([10, 20, 30, 40]), {
    maxEntries: 2,
    maxBytes: 1024,
  })
  const withFont = createWorkerFontTransfer(fontCache)
  const workerOwner1 = {}
  const workerOwner2 = {}
  await withFont(workerOwner1, 'sys:cjk', async (buf) => {
    assert.ok(buf instanceof ArrayBuffer)
    structuredClone(buf, { transfer: [buf] })
  })
  await withFont(workerOwner2, 'sys:cjk', async (buf) => {
    assert.ok(buf instanceof ArrayBuffer)
    assert.deepEqual([...new Uint8Array(buf)], [10, 20, 30, 40], 'cached font must stay intact after worker transfer')
  })
  assert.equal(fontCache.size, 1)
  assert.equal(fontCache.totalBytes, 4)
  fontCache.clear()
  assert.equal(fontCache.size, 0)
  assert.equal(fontCache.totalBytes, 0)

  // 3. Module-level PDF viewer font cache retention clears when the last viewer unmounts.
  clearCachedSystemFonts()
  const release1 = retainPdfFontCache()
  const release2 = retainPdfFontCache()
  assert.equal(getCachedSystemFontStats().activeViewers, 2)
  release1()
  release1() // idempotent
  assert.equal(getCachedSystemFontStats().activeViewers, 1)
  release2()
  assert.equal(getCachedSystemFontStats().activeViewers, 0)
  assert.equal(getCachedSystemFontStats().size, 0)
  assert.equal(getCachedSystemFontStats().totalBytes, 0)
}

async function testBoundedStampPreviewLru() {
  assert.equal(MAX_STAMP_PREVIEW_URLS, 24)
  const revoked = []
  const originalRevoke = URL.revokeObjectURL
  URL.revokeObjectURL = (url) => { revoked.push(url) }
  try {
    const cache = new Map()
    // Insert 30 Stamp previews while keeping stamp-0 and stamp-1 protected (visible).
    const protectedIds = new Set(['stamp-0', 'stamp-1'])
    for (let i = 0; i < 30; i += 1) {
      setStampPreviewLru(cache, `stamp-${i}`, `blob:http://127.0.0.1/stamp-${i}`, protectedIds)
      assert.ok(cache.size <= MAX_STAMP_PREVIEW_URLS, `cache size ${cache.size} must stay <= ${MAX_STAMP_PREVIEW_URLS}`)
    }
    assert.equal(cache.size, MAX_STAMP_PREVIEW_URLS)
    assert.ok(cache.has('stamp-0'), 'visible stamp-0 must be protected from LRU eviction')
    assert.ok(cache.has('stamp-1'), 'visible stamp-1 must be protected from LRU eviction')
    assert.ok(!cache.has('stamp-2'), 'oldest unprotected off-screen stamp-2 must be evicted')
    assert.ok(!cache.has('stamp-7'), 'unprotected off-screen stamp-7 must be evicted')
    assert.ok(cache.has('stamp-29'), 'most recently added stamp-29 must stay cached')

    // Touching stamp-8 moves it to MRU so stamp-9 is evicted next.
    assert.equal(touchStampPreviewLru(cache, 'stamp-8'), 'blob:http://127.0.0.1/stamp-8')
    setStampPreviewLru(cache, 'stamp-30', 'blob:http://127.0.0.1/stamp-30', protectedIds)
    assert.ok(cache.has('stamp-8'), 'touched MRU stamp-8 must stay cached')
    assert.ok(!cache.has('stamp-9'), 'next oldest unprotected stamp-9 must be evicted')

    // Standalone eviction when protected set shrinks.
    assert.equal(evictStampPreviewLru(cache, new Set(['stamp-30']), 10), true)
    assert.equal(cache.size, 10)
    assert.ok(cache.has('stamp-30'))

    // Evicted Blob URLs are revoked asynchronously via scheduleBlobUrlRevoke.
    assert.equal(revoked.length, 0, 'evicted Stamp Blob URLs must not revoke synchronously')
    await new Promise((resolve) => realTimeout(resolve, 350))
    assert.ok(revoked.includes('blob:http://127.0.0.1/stamp-2'), 'evicted stamp-2 Blob URL was revoked')
    assert.ok(revoked.includes('blob:http://127.0.0.1/stamp-9'), 'evicted stamp-9 Blob URL was revoked')
  } finally {
    URL.revokeObjectURL = originalRevoke
  }
}

function testMemoryTierPdfBitmapAndWarmPoolBudgets() {
  const mib = 1024 * 1024
  assert.deepEqual(PDF_RENDERED_BITMAP_BUDGETS.low, { maxEntries: 10, maxBytes: 32 * mib })
  assert.deepEqual(PDF_RENDERED_BITMAP_BUDGETS.medium, { maxEntries: 16, maxBytes: 64 * mib })
  assert.deepEqual(PDF_RENDERED_BITMAP_BUDGETS.high, { maxEntries: 20, maxBytes: 96 * mib })

  assert.deepEqual(PDF_WARM_WORKER_BUDGETS.low, { maxEntries: 4, maxBytes: 64 * mib })
  assert.deepEqual(PDF_WARM_WORKER_BUDGETS.medium, { maxEntries: 6, maxBytes: 96 * mib })
  assert.deepEqual(PDF_WARM_WORKER_BUDGETS.high, { maxEntries: 8, maxBytes: 128 * mib })

  for (const table of [PDF_RENDERED_BITMAP_BUDGETS, PDF_WARM_WORKER_BUDGETS]) {
    assert.ok(table.low.maxBytes < table.medium.maxBytes)
    assert.ok(table.medium.maxBytes < table.high.maxBytes)
    assert.ok(table.low.maxEntries < table.medium.maxEntries)
    assert.ok(table.medium.maxEntries < table.high.maxEntries)
  }

  const a4RgbaBytes = computeRenderedRgbaBytes(1654, 2339) // ~14.76 MiB
  const tierCases = [
    { deviceMemoryGb: 2, tier: 'low', expectedA4Pages: 2, expectedSmallPages: 10, expectedWarmWasmBytes: 64 * mib, expectedRecycles: 4 },
    { deviceMemoryGb: 6, tier: 'medium', expectedA4Pages: 4, expectedSmallPages: 16, expectedWarmWasmBytes: 96 * mib, expectedRecycles: 6 },
    { deviceMemoryGb: 16, tier: 'high', expectedA4Pages: 6, expectedSmallPages: 20, expectedWarmWasmBytes: 128 * mib, expectedRecycles: 8 },
  ]

  for (const testCase of tierCases) {
    withDeviceMemory(testCase.deviceMemoryGb, () => {
      const bitmapBudget = getPdfRenderedBitmapBudget()
      assert.deepEqual(bitmapBudget, resolveCacheBudget(PDF_RENDERED_BITMAP_BUDGETS, testCase.deviceMemoryGb))

      // Byte ceiling scales by memory tier when options.maxBytes is omitted.
      const byteCache = new Map()
      for (let pageIndex = 0; pageIndex < 12; pageIndex += 1) {
        byteCache.set(pageIndex, {
          renderId: pageIndex + 1,
          targetWidth: 1654,
          rotation: 0,
          deviceScale: 2,
          width: 1654,
          height: 2339,
          decodedBytes: a4RgbaBytes,
        })
        evictRenderedLru(byteCache, new Set([pageIndex]), { visibleTargets: new Set([pageIndex]) })
        assert.ok(
          totalRenderedRgbaBytes(byteCache) <= bitmapBudget.maxBytes,
          `${testCase.tier} tier RGBA bytes must stay <= ${bitmapBudget.maxBytes}`,
        )
      }
      assert.equal(byteCache.size, testCase.expectedA4Pages, `${testCase.tier} tier must retain ${testCase.expectedA4Pages} A4 pages`)

      // Page count ceiling scales by memory tier when options.maxPages is omitted.
      const pageCache = new Map()
      for (let pageIndex = 0; pageIndex < 25; pageIndex += 1) {
        pageCache.set(pageIndex, {
          renderId: pageIndex + 1,
          targetWidth: 200,
          rotation: 0,
          deviceScale: 2,
          width: 200,
          height: 200,
          decodedBytes: 200 * 200 * 4,
        })
        evictRenderedLru(pageCache, new Set([pageIndex]), { visibleTargets: new Set([pageIndex]) })
      }
      assert.equal(pageCache.size, testCase.expectedSmallPages, `${testCase.tier} tier must cap small pages at ${testCase.expectedSmallPages}`)

      // Warm Pool default limits scale by memory tier.
      const resolvedWarm = resolveDefaultWarmWorkerLimits()
      assert.equal(resolvedWarm.maxWasmBytes, testCase.expectedWarmWasmBytes)
      assert.equal(resolvedWarm.maxRecycles, testCase.expectedRecycles)
      MuPdfWorkerClient.configureWarmPoolLimits(null)
      assert.equal(MuPdfWorkerClient.warmPoolLimits.maxWasmBytes, testCase.expectedWarmWasmBytes)
      assert.equal(MuPdfWorkerClient.warmPoolLimits.maxRecycles, testCase.expectedRecycles)
    })
  }
  MuPdfWorkerClient.configureWarmPoolLimits(null)
}

function testPdfHiddenVisibleEvictionAndSaveGuard() {
  const closedBitmaps = []
  const makeRendered = (pageIndex) => ({
    bitmap: {
      width: 1654,
      height: 2339,
      close() {
        closedBitmaps.push(pageIndex)
      },
    },
    renderId: pageIndex + 1,
    targetWidth: 1654,
    rotation: 0,
    deviceScale: 2,
    width: 1654,
    height: 2339,
    decodedBytes: 1654 * 2339 * 4,
  })

  const renderedPagesRef = {
    current: new Map([
      [0, makeRendered(0)],
      [1, makeRendered(1)],
      [2, makeRendered(2)],
    ]),
  }
  const inFlightRendersRef = { current: new Map([[1, { sequence: 1 }]]) }
  const textLayersRef = {
    current: new Map([
      [0, { pageIndex: 0, lines: [] }],
      [1, { pageIndex: 1, lines: [] }],
      [2, { pageIndex: 2, lines: [] }],
    ]),
  }
  const pageLinksRef = { current: new Map([[0, []], [1, []]]) }
  const previewUrlsRef = { current: new Map() }
  const previewRectDimsRef = { current: new Map() }
  const cancelCalls = []
  const clientRef = {
    current: {
      cancelRenders(opts) {
        cancelCalls.push(opts)
      },
      cancelTextLayers() {},
      cancelPageLinks() {},
      evictOffscreenCaches() {
        return 0
      },
      trimStore() {
        return Promise.resolve()
      },
    },
  }
  const fakeCanvases = [
    { width: 1654, height: 2339 },
    { width: 1654, height: 2339 },
  ]
  const fakeScrollRoot = {
    querySelectorAll(selector) {
      assert.equal(selector, 'canvas[data-pdf-page-canvas]')
      return fakeCanvases
    },
  }
  let hidden = true
  let saving = true
  let renderedChanged = 0
  let hiddenEvictedCount = 0

  const unregister = registerPdfViewerCacheEviction({
    filePath: '/tmp/hidden-evict.pdf',
    clientRef,
    getVisiblePages: () => new Set([0, 1]),
    getIdleProtectedPages: () => new Set([0, 1, 2]),
    getPinnedSelectionSpan: () => ({ minPage: 1, maxPage: 1 }),
    getAnnotations: () => [],
    renderedPagesRef,
    inFlightRendersRef,
    textLayersRef,
    pageLinksRef,
    previewUrlsRef,
    previewRectDimsRef,
    onRenderedPagesChanged: () => {
      renderedChanged += 1
    },
    onTextLayersChanged: () => {},
    onPageLinksChanged: () => {},
    onPreviewUrlsChanged: () => {},
    isWindowHidden: () => hidden,
    isSaving: () => saving,
    releasePageCanvases: () => releasePdfPageCanvases(fakeScrollRoot),
    onHiddenVisibleEvicted: () => {
      hiddenEvictedCount += 1
    },
  })

  try {
    // 1. In-flight save/export while hidden must NOT cancel renders or evict visible pages/canvases.
    clearAllRegisteredCaches()
    assert.equal(cancelCalls.length, 0, 'in-flight save/export must not cancel renders')
    assert.equal(renderedPagesRef.current.has(0), true, 'visible page 0 stays during active save')
    assert.equal(renderedPagesRef.current.has(1), true, 'visible page 1 stays during active save')
    assert.equal(renderedPagesRef.current.has(2), false, 'offscreen page 2 can still be evicted')
    assert.equal(fakeCanvases[0].width, 1654, 'canvas must not be zeroed during active save')
    assert.equal(hiddenEvictedCount, 0)

    // 2. Visible window clear() still protects visiblePages.
    saving = false
    hidden = false
    clearAllRegisteredCaches()
    assert.equal(renderedPagesRef.current.size, 2, 'visible window clear() keeps visiblePages')
    assert.equal(fakeCanvases[0].width, 1654)
    assert.equal(hiddenEvictedCount, 0)

    // 3. Hidden window with no save releases visiblePages ImageBitmaps & zeroes canvases while keeping pinnedSelectionSpan.
    hidden = true
    clearAllRegisteredCaches()
    assert.equal(renderedPagesRef.current.size, 0, 'hidden clear() must release all renderedPages including visiblePages')
    assert.equal(inFlightRendersRef.current.size, 0)
    assert.ok(closedBitmaps.includes(0) && closedBitmaps.includes(1), 'visible ImageBitmaps must be closed')
    assert.equal(fakeCanvases[0].width, 0)
    assert.equal(fakeCanvases[0].height, 0)
    assert.equal(fakeCanvases[1].width, 0)
    assert.equal(fakeCanvases[1].height, 0)
    assert.equal(textLayersRef.current.has(1), true, 'pinnedSelectionSpan text layer must remain protected')
    assert.equal(textLayersRef.current.has(0), false)
    assert.equal(hiddenEvictedCount, 1)
    assert.ok(renderedChanged >= 2)
  } finally {
    unregister()
  }

  // Source guard: PdfViewer wires evictedWhileHiddenRef + rAF restore + savingRef + occlusion subscription.
  const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
  const pdfViewerSrc = readFileSync(path.join(rootDir, 'src/lightweight-office/editors/PdfViewer.tsx'), 'utf8')
  assert.match(pdfViewerSrc, /evictedWhileHiddenRef/)
  assert.match(pdfViewerSrc, /savingRef\.current = saving/)
  assert.match(pdfViewerSrc, /subscribeWindowOccluded/)
  assert.match(pdfViewerSrc, /requestAnimationFrame/)
  assert.match(pdfViewerSrc, /setRenderDispatchTick/)
}

async function main() {
  const originalWorker = Object.getOwnPropertyDescriptor(globalThis, 'Worker')
  Object.defineProperty(globalThis, 'Worker', { value: WorkerPort, configurable: true })
  try {
    await testRgbaByteBudgetedLruEviction()
    testMemoryTierPdfBitmapAndWarmPoolBudgets()
    testOffscreenPageImageVirtualization()
    await testBoundedStampPreviewLru()
    await testIncrementalStampPreviewsAndPasswordRetry()
    await testFontCacheCleanupAndBufferSafety()
    testPdfHiddenVisibleEvictionAndSaveGuard()
  } finally {
    MuPdfWorkerClient.clearWarmPool()
    if (originalWorker) Object.defineProperty(globalThis, 'Worker', originalWorker)
    else Reflect.deleteProperty(globalThis, 'Worker')
  }
}

void main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
