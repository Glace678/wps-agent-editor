import assert from 'node:assert/strict'
import { clearTimeout as clearRealTimeout, setTimeout as realTimeout } from 'node:timers'
import { MuPdfWorkerClient } from '../src/lightweight-office/pdf/mupdf-client.ts'
import { withPdfHandles } from '../src/lightweight-office/pdf/worker/handles.ts'
import { standaloneBuffer } from '../src/lightweight-office/pdf/pdf-viewer-utils.ts'
import {
  DEFAULT_MAX_RENDERED_RGBA_BYTES,
  MAX_PDF_DEVICE_SCALE,
  MAX_RENDERED_PAGES,
  MIN_PDF_DEVICE_SCALE,
  computePdfDeviceScale,
  computeRenderedRgbaBytes,
  evictRenderedLru,
  totalRenderedRgbaBytes,
} from '../src/lightweight-office/editors/use-pdf-visible-renders.tsx'
import { computeMountedPdfPages } from '../src/lightweight-office/editors/PdfViewer.tsx'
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
  assert.equal(MIN_PDF_DEVICE_SCALE, 1.5)
  assert.equal(MAX_PDF_DEVICE_SCALE, 2.5)

  // DPR-aware scale budget for an A4 900x1273 page:
  // 1x DPR -> 1.5x (9.84 MiB), 2x DPR -> 2.0x (17.48 MiB), 3x-4x DPR -> 2.5x (27.32 MiB).
  const a4DisplayW = 900
  const a4DisplayH = 1273
  const mib = 1024 * 1024
  for (const [dpr, expectedScale, maxMib] of [
    [1, 1.5, 9.85],
    [1.5, 1.5, 9.85],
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
  // Simulate scrolling through 20 A4 pages at 2x DPR with default 96 MiB ceiling.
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

    // Deleting Stamp B transfers zero previews; undoing restores Stamp B with its previewPng.
    lastTransferCount = 0
    await deadline(client.deleteAnnotation(stampB.id), 'delete stamp B')
    assert.equal(lastTransferCount, 0, 'deleteAnnotation must transfer zero Stamp previewPng buffers')

    lastTransferCount = 0
    const afterUndo = await deadline(client.undo(), 'undo delete stamp B')
    const restoredB = afterUndo.annotations.find((a) => a.id === stampB.id)
    assert.ok(restoredB?.previewPng instanceof ArrayBuffer, 'undo must restore previewPng for resurrected stamp B')
    assert.ok(lastTransferCount >= 1)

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

async function main() {
  const originalWorker = Object.getOwnPropertyDescriptor(globalThis, 'Worker')
  Object.defineProperty(globalThis, 'Worker', { value: WorkerPort, configurable: true })
  try {
    await testRgbaByteBudgetedLruEviction()
    testOffscreenPageImageVirtualization()
    await testIncrementalStampPreviewsAndPasswordRetry()
    await testFontCacheCleanupAndBufferSafety()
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
