import assert from 'node:assert/strict'
import { performance } from 'node:perf_hooks'
import { deflateSync } from 'node:zlib'
import { initializeMuPdf, mupdf, type OpenDocumentState } from '../src/lightweight-office/pdf/mupdf-engine'
import { mutationResult, mutationTransfer, openResult } from '../src/lightweight-office/pdf/mupdf-annotations'
import {
  createImageAnnotation,
  deleteAnnotation,
  updateAnnotationGeometry,
  upsertTextAnnotation,
  withOperation,
} from '../src/lightweight-office/pdf/mupdf-edits'
import { saveDocument } from '../src/lightweight-office/pdf/mupdf-content'
import { destroyObject, withPdfHandles } from '../src/lightweight-office/pdf/worker/handles'
import type { PdfImageAnnotationRecord, PdfTextAnnotationRecord } from '../src/lightweight-office/pdf/mupdf-protocol'

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256)
  for (let i = 0; i < 256; i += 1) {
    let c = i
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1)
    }
    table[i] = c >>> 0
  }
  return table
})()

function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff
  for (let i = 0; i < bytes.length; i += 1) {
    c = CRC32_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8)
  }
  return (c ^ 0xffffffff) >>> 0
}

function pngChunk(type: string, data: Uint8Array): Uint8Array {
  const chunk = new Uint8Array(12 + data.length)
  const view = new DataView(chunk.buffer)
  view.setUint32(0, data.length)
  for (let i = 0; i < 4; i += 1) chunk[4 + i] = type.charCodeAt(i)
  chunk.set(data, 8)
  view.setUint32(8 + data.length, crc32(chunk.subarray(4, 8 + data.length)))
  return chunk
}

function makeNoisyPng(width: number, height: number, seed: number): ArrayBuffer {
  const stride = 1 + width * 3
  const raw = new Uint8Array(stride * height)
  let state = (seed >>> 0) || 1
  for (let y = 0; y < height; y += 1) {
    const rowOffset = y * stride
    raw[rowOffset] = 0 // Filter type: None
    for (let x = 0; x < width * 3; x += 1) {
      state ^= state << 13
      state ^= state >>> 17
      state ^= state << 5
      raw[rowOffset + 1 + x] = state & 0xff
    }
  }
  const ihdr = new Uint8Array(13)
  const ihdrView = new DataView(ihdr.buffer)
  ihdrView.setUint32(0, width)
  ihdrView.setUint32(4, height)
  ihdr[8] = 8 // bit depth
  ihdr[9] = 2 // color type: RGB
  ihdr[10] = 0
  ihdr[11] = 0
  ihdr[12] = 0

  const compressed = deflateSync(raw, { level: 1 })
  const signature = Uint8Array.from([137, 80, 78, 71, 13, 10, 26, 10])
  const chunks = [
    signature,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', compressed),
    pngChunk('IEND', new Uint8Array(0)),
  ]
  const totalLen = chunks.reduce((sum, part) => sum + part.byteLength, 0)
  const out = new Uint8Array(totalLen)
  let offset = 0
  for (const part of chunks) {
    out.set(part, offset)
    offset += part.byteLength
  }
  return out.buffer
}

function makeBlankPdf(pageCount: number): ArrayBuffer {
  return withPdfHandles((own) => {
    const pdf = own(new mupdf.PDFDocument())
    for (let i = 0; i < pageCount; i += 1) {
      const page = own(pdf.addPage([0, 0, 595, 842], 0, {}, ''))
      pdf.insertPage(-1, page)
    }
    return Uint8Array.from(own(pdf.saveToBuffer('')).asUint8Array()).buffer
  })
}

function openState(bytes: ArrayBuffer, documentId: string): OpenDocumentState {
  const document = new mupdf.PDFDocument(new Uint8Array(bytes))
  return {
    documentId,
    document,
    encrypted: false,
    authenticated: true,
    journalEnabled: false,
    fonts: new Map(),
    fontDescriptors: new Map(),
  }
}

function disposeState(state: OpenDocumentState): void {
  for (const font of state.fonts.values()) destroyObject(font)
  destroyObject(state.document)
}

function transferredPreviewBytes(result: ReturnType<typeof mutationResult>): number {
  let total = 0
  for (const item of mutationTransfer(result)) {
    if (item instanceof ArrayBuffer) total += item.byteLength
  }
  return total
}

function percentile(values: number[], p: number): number {
  const sorted = [...values].sort((a, b) => a - b)
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))
  return sorted[index]
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2
}

async function runRegressionChecks(): Promise<void> {
  const smallPng1 = makeNoisyPng(32, 24, 101)
  const smallPng2 = makeNoisyPng(32, 24, 202)
  const smallPng3 = makeNoisyPng(32, 24, 303)

  const img1: PdfImageAnnotationRecord = {
    id: '11111111-1111-4111-8111-111111111111',
    type: 'image',
    pageIndex: 0,
    rect: { x: 0.1, y: 0.1, width: 0.25, height: 0.2 },
    mimeType: 'image/png',
  }
  const img2: PdfImageAnnotationRecord = {
    id: '22222222-2222-4222-8222-222222222222',
    type: 'image',
    pageIndex: 1,
    rect: { x: 0.2, y: 0.2, width: 0.25, height: 0.2 },
    mimeType: 'image/png',
  }
  const img3: PdfImageAnnotationRecord = {
    id: '33333333-3333-4333-8333-333333333333',
    type: 'image',
    pageIndex: 0,
    rect: { x: 0.5, y: 0.5, width: 0.2, height: 0.15 },
    mimeType: 'image/png',
  }
  const textNote: PdfTextAnnotationRecord = {
    id: '44444444-4444-4444-8444-444444444444',
    type: 'text',
    pageIndex: 0,
    rect: { x: 0.1, y: 0.6, width: 0.4, height: 0.1 },
    text: 'Initial note',
    font: { fontId: 'builtin:Helvetica', familyName: 'Helvetica', faceIndex: 0, weight: 400, style: 'normal' },
    fontSize: 12,
    underline: false,
    color: '#111111',
  }

  // Build a saved PDF containing 2 WAE image annotations so we can verify initial open behavior.
  const seedState = openState(makeBlankPdf(2), 'seed-doc')
  let savedBytes: ArrayBuffer
  try {
    openResult(seedState)
    withOperation(seedState, 'Insert image 1', () => createImageAnnotation(seedState, img1, smallPng1))
    withOperation(seedState, 'Insert image 2', () => createImageAnnotation(seedState, img2, smallPng2))
    savedBytes = saveDocument(seedState).data
  } finally {
    disposeState(seedState)
  }

  const state = openState(savedBytes, 'regression-doc')
  try {
    // 1. Initial open emits previewPng for all image annotations and records their IDs.
    const opened = openResult(state)
    const openedImages = opened.annotations.filter((r): r is PdfImageAnnotationRecord => r.type === 'image')
    assert.equal(openedImages.length, 2)
    for (const record of openedImages) {
      assert.ok(record.previewPng instanceof ArrayBuffer && record.previewPng.byteLength > 0,
        `expected initial open to emit previewPng for ${record.id}`)
    }
    assert.equal(state.sentImagePreviews?.has(img1.id), true)
    assert.equal(state.sentImagePreviews?.has(img2.id), true)

    // 2. Subsequent text edit omits previewPng for unchanged images (0 transferred bytes).
    withOperation(state, 'Insert text', () => upsertTextAnnotation(state, textNote))
    const afterText = mutationResult(state)
    const afterTextImages = afterText.annotations.filter((r): r is PdfImageAnnotationRecord => r.type === 'image')
    assert.equal(afterTextImages.length, 2)
    for (const record of afterTextImages) {
      assert.equal(record.previewPng, undefined, `expected unchanged image ${record.id} to omit previewPng after text edit`)
    }
    assert.equal(transferredPreviewBytes(afterText), 0, 'expected 0 transferred preview bytes after text edit')

    // 3. Subsequent geometry edit on an image also omits previewPng for unchanged images.
    withOperation(state, 'Move image 1', () => updateAnnotationGeometry(state, {
      ...img1,
      rect: { ...img1.rect, x: 0.15, y: 0.15 },
    }))
    const afterGeom = mutationResult(state)
    const afterGeomImages = afterGeom.annotations.filter((r): r is PdfImageAnnotationRecord => r.type === 'image')
    assert.equal(afterGeomImages.length, 2)
    for (const record of afterGeomImages) {
      assert.equal(record.previewPng, undefined, `expected unchanged image ${record.id} to omit previewPng after geometry edit`)
    }
    assert.equal(transferredPreviewBytes(afterGeom), 0, 'expected 0 transferred preview bytes after geometry edit')

    // 4. Inserting a new image emits previewPng ONLY for the newly created image.
    withOperation(state, 'Insert image 3', () => createImageAnnotation(state, img3, smallPng3))
    const afterInsert = mutationResult(state)
    const byIdAfterInsert = new Map(
      afterInsert.annotations
        .filter((r): r is PdfImageAnnotationRecord => r.type === 'image')
        .map((r) => [r.id, r]),
    )
    assert.equal(byIdAfterInsert.get(img1.id)?.previewPng, undefined)
    assert.equal(byIdAfterInsert.get(img2.id)?.previewPng, undefined)
    assert.ok(byIdAfterInsert.get(img3.id)?.previewPng instanceof ArrayBuffer
      && byIdAfterInsert.get(img3.id)!.previewPng!.byteLength > 0,
      'expected newly inserted image to emit previewPng')
    assert.equal(state.sentImagePreviews?.has(img3.id), true)

    // 5. Deleting an image prunes its ID from sentImagePreviews.
    withOperation(state, 'Delete image 1', () => deleteAnnotation(state, img1.id))
    const afterDelete = mutationResult(state)
    assert.equal(afterDelete.annotations.some((r) => r.id === img1.id), false)
    assert.equal(state.sentImagePreviews?.has(img1.id), false, 'deleted image ID must be pruned from sentImagePreviews')
    assert.equal(state.sentImagePreviews?.has(img2.id), true)
    assert.equal(state.sentImagePreviews?.has(img3.id), true)
    assert.equal(transferredPreviewBytes(afterDelete), 0)

    // 6. Undoing the delete re-emits previewPng for the restored image (while others stay omitted).
    state.document.undo()
    const afterUndoDelete = mutationResult(state)
    const byIdAfterUndo = new Map(
      afterUndoDelete.annotations
        .filter((r): r is PdfImageAnnotationRecord => r.type === 'image')
        .map((r) => [r.id, r]),
    )
    assert.ok(byIdAfterUndo.get(img1.id)?.previewPng instanceof ArrayBuffer
      && byIdAfterUndo.get(img1.id)!.previewPng!.byteLength > 0,
      'undo-restored image must re-emit previewPng because viewer revokes removed Blob URLs')
    assert.equal(byIdAfterUndo.get(img2.id)?.previewPng, undefined)
    assert.equal(byIdAfterUndo.get(img3.id)?.previewPng, undefined)
    assert.equal(state.sentImagePreviews?.has(img1.id), true)

    // 7. Redoing the delete prunes img1 again, and undoing the insert prunes img3; redoing restores it.
    state.document.redo()
    const afterRedoDelete = mutationResult(state)
    assert.equal(afterRedoDelete.annotations.some((r) => r.id === img1.id), false)
    assert.equal(state.sentImagePreviews?.has(img1.id), false)

    // Undo delete (restores img1), then undo insert (removes img3).
    state.document.undo()
    mutationResult(state)
    state.document.undo()
    const afterUndoInsert = mutationResult(state)
    assert.equal(afterUndoInsert.annotations.some((r) => r.id === img3.id), false)
    assert.equal(state.sentImagePreviews?.has(img3.id), false, 'undoing createImage must prune its ID')

    // Redo insert (restores img3) -> must re-emit previewPng for img3.
    state.document.redo()
    const afterRedoInsert = mutationResult(state)
    const restoredImg3 = afterRedoInsert.annotations.find(
      (r): r is PdfImageAnnotationRecord => r.type === 'image' && r.id === img3.id,
    )
    assert.ok(restoredImg3?.previewPng instanceof ArrayBuffer && restoredImg3.previewPng.byteLength > 0,
      'redoing createImage must re-emit previewPng')
  } finally {
    disposeState(state)
  }

  console.log('Regression checks passed.')
}

async function runBenchmark(): Promise<void> {
  const PAGE_COUNT = 20
  const IMAGE_COUNT = 10
  const RUNS = 7

  const seedState = openState(makeBlankPdf(PAGE_COUNT), 'bench-seed')
  let benchPdfBytes: ArrayBuffer
  try {
    openResult(seedState)
    for (let i = 0; i < IMAGE_COUNT; i += 1) {
      const png = makeNoisyPng(800, 600, 1000 + i * 37)
      const record: PdfImageAnnotationRecord = {
        id: `00000000-0000-4000-8000-${String(i + 1).padStart(12, '0')}`,
        type: 'image',
        pageIndex: i * 2,
        rect: { x: 0.1, y: 0.1, width: 0.6, height: 0.45 },
        mimeType: 'image/png',
      }
      withOperation(seedState, `Insert bench image ${i + 1}`, () => {
        createImageAnnotation(seedState, record, png)
      })
    }
    benchPdfBytes = saveDocument(seedState).data
  } finally {
    disposeState(seedState)
  }

  const state = openState(benchPdfBytes, 'bench-doc')
  try {
    const opened = openResult(state)
    const openedImages = opened.annotations.filter((r): r is PdfImageAnnotationRecord => r.type === 'image')
    assert.equal(openedImages.length, IMAGE_COUNT)

    const note: PdfTextAnnotationRecord = {
      id: '99999999-9999-4999-8999-999999999999',
      type: 'text',
      pageIndex: 0,
      rect: { x: 0.1, y: 0.7, width: 0.4, height: 0.1 },
      text: 'Benchmark edit 0',
      font: { fontId: 'builtin:Helvetica', familyName: 'Helvetica', faceIndex: 0, weight: 400, style: 'normal' },
      fontSize: 12,
      underline: false,
      color: '#000000',
    }
    withOperation(state, 'Seed note', () => upsertTextAnnotation(state, note))
    mutationResult(state)

    // Baseline (A): clear sentImagePreviews before each mutationResult to simulate unconditional re-rasterization.
    const baselineMs: number[] = []
    const baselineBytes: number[] = []
    for (let run = 0; run < RUNS; run += 1) {
      state.sentImagePreviews?.clear()
      const t0 = performance.now()
      const res = mutationResult(state)
      const dt = performance.now() - t0
      baselineMs.push(dt)
      baselineBytes.push(transferredPreviewBytes(res))
    }

    // Optimized (B): steady-state edits with sentImagePreviews populated.
    const cachedMs: number[] = []
    const cachedBytes: number[] = []
    for (let run = 0; run < RUNS; run += 1) {
      withOperation(state, `Edit note ${run + 1}`, () => {
        upsertTextAnnotation(state, { ...note, text: `Benchmark edit ${run + 1}` })
      })
      const t0 = performance.now()
      const res = mutationResult(state)
      const dt = performance.now() - t0
      cachedMs.push(dt)
      cachedBytes.push(transferredPreviewBytes(res))
    }

    const baseMed = median(baselineMs)
    const baseP95 = percentile(baselineMs, 95)
    const optMed = median(cachedMs)
    const optP95 = percentile(cachedMs, 95)
    const baseBytesMed = median(baselineBytes)
    const optBytesMax = Math.max(...cachedBytes)
    const speedup = baseMed / Math.max(optMed, 0.001)

    console.log(
      `A/B benchmark (${RUNS} runs, ${PAGE_COUNT} pages, ${IMAGE_COUNT}x 800x600 noisy PNGs):\n` +
      `  Baseline:  median=${baseMed.toFixed(2)} ms, p95=${baseP95.toFixed(2)} ms, transferred=${baseBytesMed.toLocaleString()} bytes/edit\n` +
      `  Optimized: median=${optMed.toFixed(2)} ms, p95=${optP95.toFixed(2)} ms, transferred=${optBytesMax} bytes/edit\n` +
      `  Speedup:   ${speedup.toFixed(1)}x median`,
    )

    assert.ok(baseBytesMed > 1_000_000, `expected baseline to transfer >1MB of previews, got ${baseBytesMed}`)
    assert.equal(optBytesMax, 0, `expected 0 transferred preview bytes on steady-state edits, got ${optBytesMax}`)
    assert.ok(optMed * 10 < baseMed, `expected >=10x median latency reduction (${optMed.toFixed(2)}ms vs ${baseMed.toFixed(2)}ms)`)
    assert.ok(optP95 * 10 < baseP95, `expected >=10x p95 latency reduction (${optP95.toFixed(2)}ms vs ${baseP95.toFixed(2)}ms)`)
  } finally {
    disposeState(state)
  }
}

async function main(): Promise<void> {
  await initializeMuPdf()
  await runRegressionChecks()
  await runBenchmark()
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
