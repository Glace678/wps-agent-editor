import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import { clearTimeout as clearRealTimeout, setTimeout as realTimeout } from 'node:timers'
import JSZip from 'jszip'
import { MuPdfClientError, MuPdfWorkerClient } from '../src/lightweight-office/pdf/mupdf-client'
import { extractPages, extractText, optimizeSavedPdfBuffer, saveDocument, textLayerForPage } from '../src/lightweight-office/pdf/mupdf-content'
import { openResult } from '../src/lightweight-office/pdf/mupdf-annotations'
import {
  deletePageImage,
  deletePages,
  insertBlankPage,
  mergePdf,
  reorderPages,
  replaceBodyText,
  replacePageImage,
  rotatePages,
  upsertTextAnnotation,
  withOperation,
} from '../src/lightweight-office/pdf/mupdf-edits'
import { initializeMuPdf, mupdf, PdfWorkerError, type OpenDocumentState } from '../src/lightweight-office/pdf/mupdf-engine'
import type { PdfMutationResult, PdfOpenResult, PdfRenderScope, PdfTextAnnotationRecord, PdfWorkerRequest } from '../src/lightweight-office/pdf/mupdf-protocol'
import { PdfFontLruCache } from '../src/lightweight-office/pdf/worker/font-cache'
import { destroyObject, withPdfHandles } from '../src/lightweight-office/pdf/worker/handles'
import { DEFAULT_EPHEMERAL_SAVE_THRESHOLD_BYTES, MAX_SAVE_BYTES } from '../src/lightweight-office/pdf/worker/wae-limits'
import { buildPdfExportBytes, EXPORT_PNG_MAX_TOTAL_BYTES } from '../src/lightweight-office/editors/use-pdf-save'

class MockWorkerPort extends EventTarget {
  static instances: MockWorkerPort[] = []
  static latest: MockWorkerPort | undefined
  readonly requests: PdfWorkerRequest[] = []
  terminated = false

  constructor() {
    super()
    MockWorkerPort.instances.push(this)
    MockWorkerPort.latest = this
  }

  postMessage(request: PdfWorkerRequest, transfer: Transferable[] = []): void {
    const cloned = structuredClone(request, { transfer })
    this.requests.push(cloned)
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

function deadline<T>(promise: Promise<T>, label: string, timeMs = 5_000): Promise<T> {
  let timer: ReturnType<typeof realTimeout>
  const limit = new Promise<never>((_, reject) => {
    timer = realTimeout(() => reject(new Error(`Timed out waiting for ${label}`)), timeMs)
  })
  return Promise.race([promise, limit]).finally(() => clearRealTimeout(timer))
}

function makeTextAnnotation(text: string): PdfTextAnnotationRecord {
  return {
    id: crypto.randomUUID(),
    type: 'text',
    pageIndex: 0,
    rect: { x: 0.1, y: 0.2, width: 0.5, height: 0.12 },
    text,
    font: { fontId: 'builtin:Helvetica', familyName: 'Helvetica', faceIndex: 0, weight: 400, style: 'normal' },
    fontSize: 12,
    underline: false,
    color: '#111111',
    align: 'left',
  }
}

function createLargePdf(targetBytes: number, saveOptions = ''): ArrayBuffer {
  return withPdfHandles((own) => {
    const doc = own(new mupdf.PDFDocument())
    const font = own(doc.addSimpleFont(own(new mupdf.Font('Helvetica'))))
    // Embed incompressible pseudo-random payload stream so compressed PDF exceeds targetBytes (>= 2 MiB).
    const payload = crypto.randomBytes(targetBytes)
    const streamObj = own(doc.addRawStream(payload, {}))
    const page = own(doc.addPage([0, 0, 300, 400], 0, { Font: { F1: font }, XObject: { Pad: streamObj } }, 'BT /F1 12 Tf 30 350 Td (Large PDF) Tj ET'))
    doc.insertPage(-1, page)
    const out = own(doc.saveToBuffer(saveOptions))
    return Uint8Array.from(out.asUint8Array()).buffer
  })
}

async function testEncryptedLargePdfEphemeralSaveAndFallback(): Promise<void> {
  const userSecret = crypto.randomUUID()
  const ownerSecret = crypto.randomUUID()
  const encryptedBytes = createLargePdf(
    DEFAULT_EPHEMERAL_SAVE_THRESHOLD_BYTES + 64 * 1024,
    `encrypt=aes-256,user-password=${userSecret},owner-password=${ownerSecret}`,
  )
  assert.ok(
    encryptedBytes.byteLength >= DEFAULT_EPHEMERAL_SAVE_THRESHOLD_BYTES,
    `expected encrypted fixture >= 2 MiB, got ${encryptedBytes.byteLength}`,
  )

  // 1a. saveDocument routes encrypted >= 2 MiB PDF to ephemeral worker and preserves live undo history.
  const doc = new mupdf.PDFDocument(new Uint8Array(encryptedBytes))
  const state: OpenDocumentState = {
    documentId: 'enc-large-doc',
    document: doc,
    encrypted: true,
    authenticated: false,
    journalEnabled: false,
    savedJournalPosition: 0,
    fonts: new PdfFontLruCache(),
    fontDescriptors: new Map(),
  }
  let rawDeferredBytes: ArrayBuffer
  try {
    assert.equal(doc.needsPassword(), true)
    assert.ok(doc.authenticatePassword(userSecret) > 0)
    state.authenticated = true
    state.password = userSecret
    openResult(state)
    withOperation(state, 'Add encrypted note', () => {
      upsertTextAnnotation(state, makeTextAnnotation('Encrypted ephemeral note'))
    })

    const saved = saveDocument(state, { ephemeralThresholdBytes: DEFAULT_EPHEMERAL_SAVE_THRESHOLD_BYTES })
    assert.equal(saved.needsOptimization, true, 'encrypted PDF >= 2 MiB must return needsOptimization=true')
    assert.equal(saved.encrypted, true, 'encrypted PDF >= 2 MiB must return encrypted=true')
    assert.equal(saved.canUndo, true, 'live undo journal must remain intact')
    assert.ok(saved.data.byteLength >= DEFAULT_EPHEMERAL_SAVE_THRESHOLD_BYTES)
    rawDeferredBytes = saved.data

    // Live undo/redo still works after deferred encrypted save.
    assert.equal(state.document.canUndo(), true)
    state.document.undo()
    assert.equal(state.document.canRedo(), true)
    state.document.redo()

    // 1b. optimizeSavedPdfBuffer authenticates scratch copy, keeps encryption, and clears secret in finally.
    const optOptions = { encrypted: true, password: userSecret }
    const optimized = optimizeSavedPdfBuffer(rawDeferredBytes, optOptions)
    assert.equal(optOptions.password, undefined, 'optimizeSavedPdfBuffer must clear password option in finally')
    withPdfHandles((own) => {
      const reopened = own(new mupdf.PDFDocument(new Uint8Array(optimized.data)))
      assert.equal(reopened.needsPassword(), true, 'optimized encrypted PDF must retain encryption')
      assert.ok(reopened.authenticatePassword(crypto.randomUUID()) <= 0, 'wrong password must fail')
      assert.ok(reopened.authenticatePassword(userSecret) > 0, 'original password must unlock')
      assert.equal(reopened.countPages(), 1)
    })

    // 1c. Wrong password during optimizeSavedPdfBuffer throws optimize-auth-failed and clears password in finally.
    const badOptions = { encrypted: true, password: crypto.randomUUID() }
    assert.throws(
      () => optimizeSavedPdfBuffer(rawDeferredBytes, badOptions),
      (err: unknown) => err instanceof PdfWorkerError && err.code === 'optimize-auth-failed',
    )
    assert.equal(badOptions.password, undefined, 'failed optimizeSavedPdfBuffer must still clear password in finally')
  } finally {
    for (const font of state.fonts.values()) destroyObject(font)
    destroyObject(state.document)
  }

  // 1d. Client-level encrypted ephemeral save forwards encrypted+password and falls back to rawBuffer on font-subset-failed.
  MuPdfWorkerClient.clearWarmPool()
  MuPdfWorkerClient.configureEphemeralSaveThreshold(DEFAULT_EPHEMERAL_SAVE_THRESHOLD_BYTES)
  const client = new MuPdfWorkerClient('enc-client-ephemeral')
  const liveWorker = MockWorkerPort.latest!
  try {
    const openPromise = client.open(encryptedBytes.slice(0))
    const openReq = liveWorker.requests[0]!
    assert.equal(openReq.type, 'open')
    const lockedOpen: PdfOpenResult = {
      needsPassword: true,
      encrypted: true,
      canAnnotate: false,
      canEdit: false,
      canAssemble: false,
      canPrint: false,
      canCopy: false,
      hasSignatures: false,
      pages: [],
      annotations: [],
      canUndo: false,
      canRedo: false,
      dirty: false,
    }
    liveWorker.reply(openReq, lockedOpen)
    await deadline(openPromise, 'encrypted open')

    const authPromise = client.authenticate(userSecret)
    const authReq = liveWorker.requests[1]!
    assert.equal(authReq.type, 'authenticate')
    liveWorker.reply(authReq, {
      authenticated: true,
      document: {
        ...lockedOpen,
        needsPassword: false,
        canAnnotate: true,
        canEdit: true,
        canAssemble: true,
        canPrint: true,
        canCopy: true,
        pages: [{ index: 0, width: 300, height: 400 }],
      },
    })
    await deadline(authPromise, 'encrypted authenticate')

    // Ephemeral worker receives encrypted=true and unlock password, then fails with font-subset-failed -> client returns rawBuffer!
    const savePromise = client.save()
    const saveReq = liveWorker.requests[2]!
    assert.equal(saveReq.type, 'save')
    liveWorker.reply(saveReq, {
      data: rawDeferredBytes.slice(0),
      needsOptimization: true,
      encrypted: true,
      canUndo: true,
      canRedo: false,
      dirty: true,
      checkpointed: false,
    })
    await new Promise((resolve) => realTimeout(resolve, 0))
    const ephemeralWorker = MockWorkerPort.latest!
    assert.notEqual(ephemeralWorker, liveWorker, 'encrypted >= 2 MiB save must spawn ephemeral worker')
    const optReq = ephemeralWorker.requests[0]!
    assert.equal(optReq.type, 'optimizeSavedPdf')
    assert.equal(optReq.encrypted, true)
    assert.equal(optReq.password, userSecret)
    ephemeralWorker.respond({
      requestId: optReq.requestId,
      documentId: optReq.documentId,
      ok: false,
      error: { code: 'font-subset-failed', message: 'simulated subsetting failure on encrypted PDF' },
    })

    await new Promise((resolve) => realTimeout(resolve, 0))
    const fallbackReq = liveWorker.requests[3]!
    assert.equal(fallbackReq.type, 'save')
    assert.equal(fallbackReq.skipSubsetting, true)
    liveWorker.reply(fallbackReq, { data: rawDeferredBytes.slice(0) })

    const fallbackSaved = await deadline(savePromise, 'encrypted font-subset-failed fallback')
    assert.equal(ephemeralWorker.terminated, true, 'ephemeral worker must terminate on error')
    assert.equal(liveWorker.requests.length, 4, 'fallback must use safe skipSubsetting main-worker save')
    assert.equal(fallbackSaved.data.byteLength, rawDeferredBytes.byteLength)
    withPdfHandles((own) => {
      const reopened = own(new mupdf.PDFDocument(new Uint8Array(fallbackSaved.data)))
      assert.equal(reopened.needsPassword(), true, 'fallback rawBuffer must remain encrypted')
      assert.ok(reopened.authenticatePassword(userSecret) > 0)
    })
  } finally {
    client.dispose()
    MuPdfWorkerClient.configureEphemeralSaveThreshold(null)
  }
}

async function testUnencryptedLargePdfFontSubsetFallbackAndMaxBytes(): Promise<void> {
  MuPdfWorkerClient.clearWarmPool()
  MuPdfWorkerClient.configureEphemeralSaveThreshold(DEFAULT_EPHEMERAL_SAVE_THRESHOLD_BYTES)
  const rawLarge = new Uint8Array(DEFAULT_EPHEMERAL_SAVE_THRESHOLD_BYTES + 1024)
  rawLarge.set(new TextEncoder().encode('%PDF-1.7\n'), 0)

  const client = new MuPdfWorkerClient('unenc-subset-fallback')
  const liveWorker = MockWorkerPort.latest!
  try {
    const savePromise = client.save()
    const saveReq = liveWorker.requests[0]!
    assert.equal(saveReq.type, 'save')
    liveWorker.reply(saveReq, {
      data: rawLarge.buffer.slice(0),
      needsOptimization: true,
      canUndo: true,
      canRedo: false,
      dirty: true,
      checkpointed: false,
    })
    await new Promise((resolve) => realTimeout(resolve, 0))
    const ephemeralWorker = MockWorkerPort.latest!
    assert.notEqual(ephemeralWorker, liveWorker)
    const optReq = ephemeralWorker.requests[0]!
    assert.equal(optReq.type, 'optimizeSavedPdf')
    assert.equal(optReq.encrypted, undefined)
    assert.equal(optReq.password, undefined)
    ephemeralWorker.respond({
      requestId: optReq.requestId,
      documentId: optReq.documentId,
      ok: false,
      error: { code: 'font-subset-failed', message: 'simulated subsetFonts failure' },
    })
    await new Promise((resolve) => realTimeout(resolve, 0))
    const fallbackReq1 = liveWorker.requests[1]!
    assert.equal(fallbackReq1.type, 'save')
    assert.equal(fallbackReq1.skipSubsetting, true)
    liveWorker.reply(fallbackReq1, { data: rawLarge.buffer.slice(0) })

    const result = await deadline(savePromise, 'unencrypted font-subset-failed fallback')
    assert.equal(ephemeralWorker.terminated, true)
    assert.equal(result.data.byteLength, rawLarge.byteLength)
    assert.equal(new TextDecoder().decode(result.data.slice(0, 5)), '%PDF-')
    assert.equal(liveWorker.requests.length, 2, 'must fall back to skipSubsetting save')

    // Enforces MAX_SAVE_BYTES on fallback raw buffer.
    const oversized = new Uint8Array(MAX_SAVE_BYTES + 16)
    oversized.set(new TextEncoder().encode('%PDF-1.7\n'), 0)
    const oversizedPromise = assert.rejects(
      client.save(),
      (err: unknown) => err instanceof MuPdfClientError && err.code === 'pdf-too-large',
    )
    const saveReq2 = liveWorker.requests[2]!
    liveWorker.reply(saveReq2, { data: oversized.buffer, needsOptimization: true })
    await new Promise((resolve) => realTimeout(resolve, 0))
    const ephemeral2 = MockWorkerPort.latest!
    const optReq2 = ephemeral2.requests[0]!
    ephemeral2.respond({
      requestId: optReq2.requestId,
      documentId: optReq2.documentId,
      ok: false,
      error: { code: 'font-subset-failed', message: 'simulated subset failure on >100 MiB raw buffer' },
    })
    await new Promise((resolve) => realTimeout(resolve, 0))
    const fallbackReq2 = liveWorker.requests[3]!
    assert.equal(fallbackReq2.type, 'save')
    assert.equal(fallbackReq2.skipSubsetting, true)
    liveWorker.respond({
      requestId: fallbackReq2.requestId,
      documentId: fallbackReq2.documentId,
      ok: false,
      error: { code: 'pdf-too-large', message: 'exceeds MAX_SAVE_BYTES' },
    })
    await deadline(oversizedPromise, 'oversized fallback rejection')
    assert.equal(ephemeral2.terminated, true)
  } finally {
    client.dispose()
    MuPdfWorkerClient.configureEphemeralSaveThreshold(null)
  }
}

async function testMergePdfUpdatesWarmWorkerStatsAndBlocksPooling(): Promise<void> {
  MuPdfWorkerClient.clearWarmPool()
  MuPdfWorkerClient.configureWarmPoolLimits({
    maxWasmBytes: 128 * 1024 * 1024,
    maxCumulativeDocumentBytes: 8 * 1024 * 1024,
    maxCumulativePages: 20,
    maxRecycles: 8,
  })

  // Case A: mergePdf pushes cumulativeDocumentBytes over maxCumulativeDocumentBytes.
  {
    const client = MuPdfWorkerClient.acquire('merge-bytes-cap')
    const worker = MockWorkerPort.latest!
    const openBuf = new Uint8Array(1024 * 1024)
    openBuf.set(new TextEncoder().encode('%PDF-1.7\n'), 0)
    const openPromise = client.open(openBuf.buffer)
    worker.reply(worker.requests[0]!, {
      needsPassword: false,
      encrypted: false,
      canAnnotate: true,
      canEdit: true,
      canAssemble: true,
      canPrint: true,
      canCopy: true,
      hasSignatures: false,
      pages: [{ index: 0, width: 300, height: 400 }, { index: 1, width: 300, height: 400 }],
      annotations: [],
      canUndo: false,
      canRedo: false,
      dirty: false,
    } satisfies PdfOpenResult)
    await deadline(openPromise, 'open before merge bytes test')
    assert.equal(client.exceedsWarmCap, false)
    assert.equal(client.memoryStats.cumulativeDocumentBytes, 1024 * 1024)
    assert.equal(client.memoryStats.cumulativePageCount, 2)

    const mergeBuf = new Uint8Array(8 * 1024 * 1024)
    mergeBuf.set(new TextEncoder().encode('%PDF-1.7\n'), 0)
    const mergePromise = client.mergePdf(mergeBuf.buffer)
    const mergeReq = worker.requests[1]!
    assert.equal(mergeReq.type, 'mergePdf')
    const mergedPages = Array.from({ length: 5 }, (_, index) => ({ index, width: 300, height: 400 }))
    worker.reply(mergeReq, {
      annotations: [],
      pages: mergedPages,
      canUndo: true,
      canRedo: false,
      dirty: true,
    } satisfies PdfMutationResult)
    await deadline(mergePromise, 'mergePdf bytes test')

    assert.equal(client.memoryStats.cumulativeDocumentBytes, 9 * 1024 * 1024)
    assert.equal(client.memoryStats.cumulativePageCount, 5, '2 initial + 3 added pages = 5')
    assert.equal(client.exceedsWarmCap, true, 'merged bytes over cap must trigger exceedsWarmCap')
    client.dispose()
    assert.equal(worker.terminated, true, 'worker exceeding byte cap after mergePdf must terminate on dispose')
    assert.equal(MuPdfWorkerClient.hasWarmWorker, false, 'bloated merged worker must not enter warmWorker pool')
  }

  // Case B: mergePdf pushes cumulativePageCount over maxCumulativePages.
  {
    const client = MuPdfWorkerClient.acquire('merge-pages-cap')
    const worker = MockWorkerPort.latest!
    const openBuf = new Uint8Array(64 * 1024)
    openBuf.set(new TextEncoder().encode('%PDF-1.7\n'), 0)
    const openPromise = client.open(openBuf.buffer)
    worker.reply(worker.requests[0]!, {
      needsPassword: false,
      encrypted: false,
      canAnnotate: true,
      canEdit: true,
      canAssemble: true,
      canPrint: true,
      canCopy: true,
      hasSignatures: false,
      pages: Array.from({ length: 5 }, (_, index) => ({ index, width: 300, height: 400 })),
      annotations: [],
      canUndo: false,
      canRedo: false,
      dirty: false,
    } satisfies PdfOpenResult)
    await deadline(openPromise, 'open before merge pages test')
    assert.equal(client.exceedsWarmCap, false)

    const mergeBuf = new Uint8Array(64 * 1024)
    mergeBuf.set(new TextEncoder().encode('%PDF-1.7\n'), 0)
    const mergePromise = client.mergePdf(mergeBuf.buffer)
    worker.reply(worker.requests[1]!, {
      annotations: [],
      pages: Array.from({ length: 25 }, (_, index) => ({ index, width: 300, height: 400 })),
      canUndo: true,
      canRedo: false,
      dirty: true,
    } satisfies PdfMutationResult)
    await deadline(mergePromise, 'mergePdf pages test')

    assert.equal(client.memoryStats.cumulativePageCount, 25, '5 initial + 20 added pages = 25')
    assert.equal(client.exceedsWarmCap, true, 'merged pages over cap must trigger exceedsWarmCap')
    client.dispose()
    assert.equal(worker.terminated, true, 'worker exceeding page cap after mergePdf must terminate on dispose')
    assert.equal(MuPdfWorkerClient.hasWarmWorker, false)
  }

  MuPdfWorkerClient.configureWarmPoolLimits(null)
  MuPdfWorkerClient.clearWarmPool()
}

async function testExportDocumentPngCapStoreAndCancellation(): Promise<void> {
  assert.equal(EXPORT_PNG_MAX_TOTAL_BYTES, 100 * 1024 * 1024)
  const pngHeader = Uint8Array.from([
    137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82,
    0, 0, 0, 1, 0, 0, 0, 1, 8, 2, 0, 0, 0, 144, 119, 83, 222,
    0, 0, 0, 12, 73, 68, 65, 84, 8, 215, 99, 248, 207, 192, 0, 0, 3, 1, 1, 0, 24, 221, 141, 176,
    0, 0, 0, 0, 73, 69, 78, 68, 174, 66, 96, 130,
  ])

  // 4a. Multi-page PNG ZIP uses STORE compression (method 0) and produces a valid archive.
  {
    const renderedPages: number[] = []
    const zipBytes = await buildPdfExportBytes({
      client: {
        extractPages: async () => { throw new Error('unexpected extractPages') },
        render: async (pageIndex) => {
          renderedPages.push(pageIndex)
          const buf = new Uint8Array(pngHeader.length + 128)
          buf.set(pngHeader, 0)
          buf.fill(pageIndex + 1, pngHeader.length)
          return { pageIndex, width: 1600, height: 2200, png: buf.buffer }
        },
      },
      format: 'png',
      pageIndices: [0, 2, 4],
      language: 'en',
      isCurrent: () => true,
    })
    assert.deepEqual(renderedPages, [0, 2, 4])
    // ZIP local file header signature PK\x03\x04, compression method at bytes 8..9 (little-endian uint16) === 0 (STORE).
    const view = new DataView(zipBytes.buffer, zipBytes.byteOffset, zipBytes.byteLength)
    assert.equal(view.getUint32(0, true), 0x04034b50, 'expected valid ZIP local file header')
    assert.equal(view.getUint16(8, true), 0, 'expected STORE compression method (0) in ZIP entry')
    const unzipped = await JSZip.loadAsync(zipBytes)
    assert.deepEqual(Object.keys(unzipped.files).sort(), ['page-1.png', 'page-3.png', 'page-5.png'])
  }

  // 4b. Default 100 MiB cumulative PNG cap rejects immediately and stops rendering further pages.
  {
    const renderedPages: number[] = []
    const chunkBytes = 40 * 1024 * 1024 // 40 MiB per page -> page 3 hits 120 MiB > 100 MiB
    await assert.rejects(
      buildPdfExportBytes({
        client: {
          extractPages: async () => { throw new Error('unexpected extractPages') },
          render: async (pageIndex) => {
            renderedPages.push(pageIndex)
            const buf = new Uint8Array(chunkBytes)
            buf.set(pngHeader, 0)
            return { pageIndex, width: 1600, height: 2200, png: buf.buffer }
          },
        },
        format: 'png',
        pageIndices: [0, 1, 2, 3, 4],
        language: 'en',
        isCurrent: () => true,
      }),
      (err: unknown) => err instanceof MuPdfClientError && err.code === 'export-too-large',
    )
    assert.deepEqual(renderedPages, [0, 1, 2], 'export must stop immediately once cumulative PNG bytes exceed 100 MiB')
  }

  // 4c. AbortSignal cancels cleanly both before starting and mid-export between pages.
  {
    const preAborted = new AbortController()
    preAborted.abort()
    let renderCalls = 0
    await assert.rejects(
      buildPdfExportBytes({
        client: {
          extractPages: async () => { throw new Error('unexpected extractPages') },
          render: async (pageIndex) => {
            renderCalls += 1
            return { pageIndex, width: 1600, height: 2200, png: pngHeader.slice().buffer }
          },
        },
        format: 'png',
        pageIndices: [0, 1, 2],
        language: 'en',
        isCurrent: () => true,
        signal: preAborted.signal,
      }),
      (err: unknown) => err instanceof MuPdfClientError && err.code === 'export-cancelled',
    )
    assert.equal(renderCalls, 0, 'pre-aborted export must render zero pages')

    const midController = new AbortController()
    const midPages: number[] = []
    await assert.rejects(
      buildPdfExportBytes({
        client: {
          extractPages: async () => { throw new Error('unexpected extractPages') },
          render: async (pageIndex) => {
            midPages.push(pageIndex)
            if (midPages.length === 2) midController.abort()
            return { pageIndex, width: 1600, height: 2200, png: pngHeader.slice().buffer }
          },
        },
        format: 'png',
        pageIndices: [0, 1, 2, 3, 4],
        language: 'en',
        isCurrent: () => true,
        signal: midController.signal,
      }),
      (err: unknown) => err instanceof MuPdfClientError && err.code === 'export-cancelled',
    )
    assert.deepEqual(midPages, [0, 1], 'mid-export abort must stop rendering remaining pages immediately')
  }
}

async function testPermissionMatrixGating(): Promise<void> {
  const createMultiPagePdf = (pageCount: number, saveOptions = ''): ArrayBuffer => {
    return withPdfHandles((own) => {
      const doc = own(new mupdf.PDFDocument())
      const font = own(doc.addSimpleFont(own(new mupdf.Font('Helvetica'))))
      for (let i = 0; i < pageCount; i += 1) {
        const page = own(
          doc.addPage(
            [0, 0, 300, 400],
            0,
            { Font: { F1: font } },
            `BT /F1 12 Tf 30 350 Td (Restricted Page ${i + 1}) Tj ET`,
          ),
        )
        doc.insertPage(-1, page)
      }
      const out = own(doc.saveToBuffer(saveOptions))
      return Uint8Array.from(out.asUint8Array()).buffer
    })
  }

  // 5a. Unencrypted PDF exposes all 5 permissions as true.
  {
    const plainBytes = createMultiPagePdf(2)
    const doc = new mupdf.PDFDocument(new Uint8Array(plainBytes))
    const state: OpenDocumentState = {
      documentId: 'perm-plain-doc',
      document: doc,
      encrypted: false,
      authenticated: true,
      journalEnabled: false,
      savedJournalPosition: 0,
      fonts: new PdfFontLruCache(),
      fontDescriptors: new Map(),
    }
    try {
      const info = openResult(state)
      assert.equal(info.canAnnotate, true)
      assert.equal(info.canEdit, true)
      assert.equal(info.canAssemble, true)
      assert.equal(info.canPrint, true)
      assert.equal(info.canCopy, true)
    } finally {
      for (const font of state.fonts.values()) destroyObject(font)
      destroyObject(state.document)
    }
  }

  // 5b. AES-256 PDF with permissions=32 (annotate-only: bit 6 set, all other bits cleared).
  const userSecret = crypto.randomUUID()
  const ownerSecret = crypto.randomUUID()
  const restrictedBytes = createMultiPagePdf(
    3,
    `encrypt=aes-256,permissions=32,user-password=${userSecret},owner-password=${ownerSecret}`,
  )
  const extraPageBytes = createMultiPagePdf(1)

  {
    const doc = new mupdf.PDFDocument(new Uint8Array(restrictedBytes))
    const state: OpenDocumentState = {
      documentId: 'perm-restricted-doc',
      document: doc,
      encrypted: true,
      authenticated: false,
      journalEnabled: false,
      savedJournalPosition: 0,
      fonts: new PdfFontLruCache(),
      fontDescriptors: new Map(),
    }
    try {
      assert.equal(doc.needsPassword(), true)
      assert.ok(doc.authenticatePassword(userSecret) > 0)
      state.authenticated = true
      state.password = userSecret

      const info = openResult(state)
      assert.equal(info.canAnnotate, true, 'permissions=32 must allow annotate')
      assert.equal(info.canEdit, false, 'permissions=32 must forbid edit')
      assert.equal(info.canAssemble, false, 'permissions=32 must forbid assemble')
      assert.equal(info.canPrint, false, 'permissions=32 must forbid print')
      assert.equal(info.canCopy, false, 'permissions=32 must forbid copy')

      // Annotate operations remain allowed.
      withOperation(
        state,
        'Add note on annotate-only PDF',
        () => upsertTextAnnotation(state, makeTextAnnotation('Allowed note')),
        'annotate',
      )
      const afterAnnotate = openResult(state)
      assert.equal(afterAnnotate.annotations.length, 1)
      assert.equal(afterAnnotate.dirty, true)

      // Assemble operations are rejected with assemble-denied and do not mutate the document.
      const assertAssembleDenied = (fn: () => unknown, label: string) => {
        assert.throws(
          fn,
          (err: unknown) => err instanceof PdfWorkerError && err.code === 'assemble-denied',
          `${label} must throw assemble-denied`,
        )
      }
      assertAssembleDenied(
        () => withOperation(state, 'Rotate', () => rotatePages(state, [0], 90), 'assemble'),
        'rotatePages',
      )
      assertAssembleDenied(
        () => withOperation(state, 'Delete', () => deletePages(state, [0]), 'assemble'),
        'deletePages',
      )
      assertAssembleDenied(
        () => withOperation(state, 'Insert', () => insertBlankPage(state, 1), 'assemble'),
        'insertBlankPage',
      )
      assertAssembleDenied(
        () => withOperation(state, 'Reorder', () => reorderPages(state, [2, 1, 0]), 'assemble'),
        'reorderPages',
      )
      assertAssembleDenied(
        () => withOperation(state, 'Merge', () => mergePdf(state, extraPageBytes), 'assemble'),
        'mergePdf',
      )
      assert.equal(state.document.countPages(), 3, 'failed assemble operations must not change page count')
      assert.equal(
        state.document.findPage(0).getInheritable('Rotate')?.asNumber() ?? 0,
        0,
        'failed rotatePages must not mutate /Rotate',
      )

      // Body/page-image edit operations are rejected with edit-denied.
      const assertEditDenied = (fn: () => unknown, label: string) => {
        assert.throws(
          fn,
          (err: unknown) => err instanceof PdfWorkerError && err.code === 'edit-denied',
          `${label} must throw edit-denied`,
        )
      }
      assertEditDenied(
        () =>
          withOperation(
            state,
            'Edit body',
            () =>
              replaceBodyText(
                state,
                0,
                { x: 0.1, y: 0.1, width: 0.5, height: 0.1 },
                makeTextAnnotation('Modified'),
              ),
            'edit',
          ),
        'replaceBodyText',
      )
      assertEditDenied(
        () => withOperation(state, 'Delete page image', () => deletePageImage(state, 0, { x: 0.1, y: 0.1, width: 0.2, height: 0.2 }), 'edit'),
        'deletePageImage',
      )
      assertEditDenied(
        () =>
          withOperation(
            state,
            'Replace page image',
            () =>
              replacePageImage(
                state,
                0,
                { x: 0.1, y: 0.1, width: 0.2, height: 0.2 },
                {
                  id: crypto.randomUUID(),
                  type: 'image',
                  pageIndex: 0,
                  rect: { x: 0.1, y: 0.1, width: 0.2, height: 0.2 },
                  mimeType: 'image/png',
                },
                new ArrayBuffer(8),
              ),
            'edit',
          ),
        'replacePageImage',
      )
      assertEditDenied(
        () => withOperation(state, 'Batch body edit', () => undefined, ['edit']),
        'batchReplaceText with body step',
      )

      // Copy/extract operations are rejected with copy-not-permitted.
      assert.throws(
        () => extractPages(state, [0]),
        (err: unknown) => err instanceof PdfWorkerError && err.code === 'copy-not-permitted',
        'extractPages must throw copy-not-permitted',
      )
      assert.throws(
        () => extractText(state),
        (err: unknown) => err instanceof PdfWorkerError && err.code === 'copy-not-permitted',
        'extractText must throw copy-not-permitted',
      )
      const emptyLayer = textLayerForPage(state, 0)
      assert.deepEqual(emptyLayer, { pageIndex: 0, lines: [], paragraphs: [], images: [] })
    } finally {
      for (const font of state.fonts.values()) destroyObject(font)
      destroyObject(state.document)
    }
  }

  // 5c. buildPdfExportBytes blocks export when canCopy=false and passes scope='export' for PNG when allowed.
  {
    const pngHeader = Uint8Array.from([
      137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82,
      0, 0, 0, 1, 0, 0, 0, 1, 8, 2, 0, 0, 0, 144, 119, 83, 222,
      0, 0, 0, 12, 73, 68, 65, 84, 8, 215, 99, 248, 207, 192, 0, 0, 3, 1, 1, 0, 24, 221, 141, 176,
      0, 0, 0, 0, 73, 69, 78, 68, 174, 66, 96, 130,
    ])
    let renderCalls = 0
    let extractCalls = 0
    await assert.rejects(
      buildPdfExportBytes({
        client: {
          extractPages: async () => {
            extractCalls += 1
            return { data: new ArrayBuffer(0) }
          },
          render: async (pageIndex) => {
            renderCalls += 1
            return { pageIndex, width: 100, height: 100, png: pngHeader.slice().buffer }
          },
        },
        format: 'png',
        pageIndices: [0],
        language: 'en',
        canCopy: false,
        isCurrent: () => true,
      }),
      (err: unknown) => err instanceof MuPdfClientError && err.code === 'copy-not-permitted',
    )
    assert.equal(renderCalls, 0, 'blocked PNG export must not call client.render')
    assert.equal(extractCalls, 0, 'blocked PNG export must not call client.extractPages')

    const seenScopes: Array<PdfRenderScope | undefined> = []
    await buildPdfExportBytes({
      client: {
        extractPages: async () => ({ data: new ArrayBuffer(0) }),
        render: async (pageIndex, _targetWidth, _rotation, options) => {
          seenScopes.push(options?.scope)
          return { pageIndex, width: 100, height: 100, png: pngHeader.slice().buffer }
        },
      },
      format: 'png',
      pageIndices: [0],
      language: 'en',
      canCopy: true,
      isCurrent: () => true,
    })
    assert.deepEqual(seenScopes, ['export'], 'PNG export must tag render requests with scope="export"')
  }
}

function createEncryptedAcroFormDagPdf(dagDepth: number, dagLeafOnPage0: boolean, ownerSecret: string): ArrayBuffer {
  return withPdfHandles((own) => {
    const doc = own(new mupdf.PDFDocument())
    const font = own(doc.addSimpleFont(own(new mupdf.Font('Helvetica'))))
    const page0 = own(doc.addPage([0, 0, 300, 400], 0, { Font: { F1: font } }, 'BT /F1 12 Tf 30 350 Td (Page 0) Tj ET'))
    const page1 = own(doc.addPage([0, 0, 300, 400], 0, { Font: { F1: font } }, 'BT /F1 12 Tf 30 350 Td (Page 1) Tj ET'))
    doc.insertPage(-1, page0)
    doc.insertPage(-1, page1)

    const pageRefs = [own(doc.findPage(0)), own(doc.findPage(1))]
    const pageAnnots = [own(doc.newArray()), own(doc.newArray())]

    const makeTextWidget = (pageIdx: number, name: string, value: string, y: number) => {
      const widget = own(doc.addObject(own(doc.newDictionary())))
      widget.put('Type', own(doc.newName('Annot')))
      widget.put('Subtype', own(doc.newName('Widget')))
      widget.put('FT', own(doc.newName('Tx')))
      widget.put('T', own(doc.newString(name)))
      widget.put('V', own(doc.newString(value)))
      const rect = own(doc.newArray())
      rect.push(own(doc.newInteger(36)))
      rect.push(own(doc.newInteger(y)))
      rect.push(own(doc.newInteger(220)))
      rect.push(own(doc.newInteger(y + 24)))
      widget.put('Rect', rect)
      widget.put('P', pageRefs[pageIdx]!)
      pageAnnots[pageIdx]!.push(widget)
      return widget
    }

    // Build an acyclic binary-branching /Kids DAG of depth `dagDepth` (< MAX_ACROFORM_DEPTH=64).
    // Without memoization/budget, traversing this DAG visits 2^dagDepth - 1 nodes.
    let child = makeTextWidget(dagLeafOnPage0 ? 0 : 1, 'DagLeaf', 'DAG Value', 120)
    for (let level = dagDepth - 1; level >= 0; level -= 1) {
      const node = own(doc.addObject(own(doc.newDictionary())))
      node.put('T', own(doc.newString(`DagNode_${level}`)))
      const kids = own(doc.newArray())
      kids.push(child)
      kids.push(child)
      node.put('Kids', kids)
      child = node
    }
    const dagRoot = child

    const keptField = makeTextWidget(0, 'NormalKeptField', 'Kept Value', 180)
    const droppedField = makeTextWidget(1, 'NormalDroppedField', 'Dropped Value', 180)

    pageRefs[0]!.put('Annots', pageAnnots[0]!)
    pageRefs[1]!.put('Annots', pageAnnots[1]!)

    const root = own(doc.getTrailer().get('Root'))
    const acroForm = own(doc.addObject(own(doc.newDictionary())))
    const fields = own(doc.newArray())
    fields.push(dagRoot)
    fields.push(keptField)
    fields.push(droppedField)
    acroForm.put('Fields', fields)
    root.put('AcroForm', acroForm)

    const out = own(doc.saveToBuffer(`encrypt=aes-256,permissions=-1,owner-password=${ownerSecret}`))
    return Uint8Array.from(out.asUint8Array()).buffer
  })
}

async function testEncryptedAcroFormDagPruneBudgetAndFidelity(): Promise<void> {
  const ownerSecret = crypto.randomUUID()
  const dagDepth = 24

  // 6a. Pruned 24-level binary /Kids DAG on owner-encrypted PDF completes rapidly and preserves normal fields.
  {
    const pdfBytes = createEncryptedAcroFormDagPdf(dagDepth, false, ownerSecret)
    const doc = new mupdf.PDFDocument(new Uint8Array(pdfBytes))
    const state: OpenDocumentState = {
      documentId: 'enc-dag-pruned',
      document: doc,
      encrypted: true,
      authenticated: true,
      journalEnabled: false,
      savedJournalPosition: 0,
      fonts: new PdfFontLruCache(),
      fontDescriptors: new Map(),
    }
    try {
      assert.equal(doc.needsPassword(), false, 'owner-encrypted PDF with empty user password must not need password')
      const startMs = performance.now()
      const extracted = extractPages(state, [0])
      const elapsedMs = performance.now() - startMs
      assert.ok(
        elapsedMs < 5_000,
        `extractPages on 24-level encrypted AcroForm DAG must finish quickly, took ${elapsedMs.toFixed(1)}ms`,
      )

      withPdfHandles((own) => {
        const outDoc = own(new mupdf.PDFDocument(new Uint8Array(extracted.data)))
        assert.equal(outDoc.countPages(), 1, 'extracted PDF must contain 1 page')
        const outRoot = own(outDoc.getTrailer().get('Root'))
        const outAcroForm = own(outRoot.get('AcroForm'))
        assert.equal(outAcroForm.isDictionary(), true, 'extracted PDF must preserve /AcroForm')
        const outFields = own(outAcroForm.get('Fields'))
        assert.equal(outFields.isArray(), true, 'extracted /AcroForm /Fields must be an array')
        const fieldNames: string[] = []
        let keptValue = ''
        for (let i = 0; i < outFields.length; i += 1) {
          const f = own(outFields.get(i))
          const name = own(f.get('T')).asString()
          fieldNames.push(name)
          if (name === 'NormalKeptField') {
            keptValue = own(f.get('V')).asString()
          }
        }
        assert.deepEqual(fieldNames, ['NormalKeptField'], 'pruned DAG and page-1 field must be dropped while normal page-0 field is kept')
        assert.equal(keptValue, 'Kept Value', 'normal page-0 field value must remain intact')
      })
    } finally {
      for (const font of state.fonts.values()) destroyObject(font)
      destroyObject(state.document)
    }
  }

  // 6b. Retained 24-level binary /Kids DAG (memoized true path) also completes rapidly without duplicating work.
  {
    const pdfBytes = createEncryptedAcroFormDagPdf(dagDepth, true, ownerSecret)
    const doc = new mupdf.PDFDocument(new Uint8Array(pdfBytes))
    const state: OpenDocumentState = {
      documentId: 'enc-dag-retained',
      document: doc,
      encrypted: true,
      authenticated: true,
      journalEnabled: false,
      savedJournalPosition: 0,
      fonts: new PdfFontLruCache(),
      fontDescriptors: new Map(),
    }
    try {
      const startMs = performance.now()
      const extracted = extractPages(state, [0])
      const elapsedMs = performance.now() - startMs
      assert.ok(
        elapsedMs < 5_000,
        `extractPages on retained 24-level encrypted AcroForm DAG must finish quickly, took ${elapsedMs.toFixed(1)}ms`,
      )

      withPdfHandles((own) => {
        const outDoc = own(new mupdf.PDFDocument(new Uint8Array(extracted.data)))
        assert.equal(outDoc.countPages(), 1, 'extracted PDF must contain 1 page')
        const outRoot = own(outDoc.getTrailer().get('Root'))
        const outAcroForm = own(outRoot.get('AcroForm'))
        assert.equal(outAcroForm.isDictionary(), true, 'extracted PDF must preserve /AcroForm')
        const outFields = own(outAcroForm.get('Fields'))
        const fieldNames: string[] = []
        for (let i = 0; i < outFields.length; i += 1) {
          const f = own(outFields.get(i))
          fieldNames.push(own(f.get('T')).asString())
        }
        assert.deepEqual(
          fieldNames,
          ['DagNode_0', 'NormalKeptField'],
          'retained DAG root and normal page-0 field must both be preserved while page-1 field is dropped',
        )
      })
    } finally {
      for (const font of state.fonts.values()) destroyObject(font)
      destroyObject(state.document)
    }
  }
}

async function main(): Promise<void> {
  await initializeMuPdf()
  const originalWorker = Object.getOwnPropertyDescriptor(globalThis, 'Worker')
  Object.defineProperty(globalThis, 'Worker', { value: MockWorkerPort, configurable: true })
  try {
    await testEncryptedLargePdfEphemeralSaveAndFallback()
    await testUnencryptedLargePdfFontSubsetFallbackAndMaxBytes()
    await testMergePdfUpdatesWarmWorkerStatsAndBlocksPooling()
    await testExportDocumentPngCapStoreAndCancellation()
    await testPermissionMatrixGating()
    await testEncryptedAcroFormDagPruneBudgetAndFidelity()
  } finally {
    MuPdfWorkerClient.clearWarmPool()
    MuPdfWorkerClient.configureWarmPoolLimits(null)
    MuPdfWorkerClient.configureEphemeralSaveThreshold(null)
    if (originalWorker) Object.defineProperty(globalThis, 'Worker', originalWorker)
    else Reflect.deleteProperty(globalThis, 'Worker')
  }
}

void main().catch((error: unknown) => {
  console.error(error)
  process.exitCode = 1
})
