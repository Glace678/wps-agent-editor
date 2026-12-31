import { PDF_BASE_FONT, PDF_MESSAGES, pdfMessage, type PdfMessageKey } from '../src/lightweight-office/pdf/pdf-messages'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { mock } from 'node:test'
import { clearTimeout as clearRealTimeout, setTimeout as realTimeout } from 'node:timers'
import { MuPdfClientError, MuPdfWorkerClient } from '../src/lightweight-office/pdf/mupdf-client'
import type {
  PdfAnnotationRecord,
  PdfBatchReplaceStep,
  PdfImageAnnotationRecord,
  PdfMutationResult,
  PdfOpenResult,
  PdfTextAnnotationRecord,
  PdfTextLayer,
  PdfTextParagraph,
  PdfWorkerRequest,
  PdfWorkerResponse,
} from '../src/lightweight-office/pdf/mupdf-protocol'
import { mutationResult, openResult } from '../src/lightweight-office/pdf/mupdf-annotations'
import { batchReplaceText, upsertTextAnnotation, withOperation } from '../src/lightweight-office/pdf/mupdf-edits'
import { initializeMuPdf, mupdf, PdfWorkerError, type OpenDocumentState } from '../src/lightweight-office/pdf/mupdf-engine'
import { PdfFontLruCache } from '../src/lightweight-office/pdf/worker/font-cache'
import { buildPdfExportBytes, enqueuePdfSaveStep } from '../src/lightweight-office/editors/use-pdf-save'
import { withPdfHandles } from '../src/lightweight-office/pdf/worker/handles'
import { renderLineSpansHtml, rgbCssToHex } from '../src/lightweight-office/pdf/pdf-inline-edit-dom'
import { readImageHeaderDimensions } from '../src/lightweight-office/pdf/pdf-image-header'
import { preparePdfImage } from '../src/lightweight-office/pdf/pdf-image-import'
import { rotateResizeCorner } from '../src/lightweight-office/pdf/pdf-coordinates'
import { textParagraphs } from '../src/lightweight-office/pdf/pdf-text-paragraphs'
import { scheduleBlobUrlRevoke } from '../src/lightweight-office/pdf/pdf-viewer-utils'
import { createCachedFontReader, createWorkerFontTransfer } from '../src/lightweight-office/pdf/worker-font-transfer'
import { createPdfWorkerTextFontHelpers } from '../src/lightweight-office/editors/use-pdf-worker-fonts'
import { PDF_FONT_CACHE_BUDGETS } from '../src/lib/memory-tier'
import {
  createPdfBridgeAdapter,
  replacePdfBridgeText,
  type UsePdfBridgeAdapterOptions,
} from '../src/lightweight-office/editors/use-pdf-bridge-adapter'
import {
  canCommitTextLayerResponse,
  invalidateAndRefreshPdfTextLayer,
  invalidateTextLayersForStructureChange,
  type TextLayerRefreshClient,
  type TextLayerRefreshState,
} from '../src/lightweight-office/editors/pdf-text-layer-refresh'
import {
  canCommitStampPreview,
  reconcileInstalledStampPreviews,
  setStampPreviewLru,
  stampRectDimsKey,
  type StampPreviewInFlightToken,
} from '../src/lightweight-office/editors/pdf-stamp-preview-cache'
import type { SystemFontFace } from '../src/lightweight-office/utils/system-fonts'

class WorkerPort extends EventTarget {
  static latest: WorkerPort | undefined
  static receive: ((request: PdfWorkerRequest, port?: WorkerPort) => void) | undefined
  readonly requests: PdfWorkerRequest[] = []
  terminated = false

  constructor() {
    super()
    WorkerPort.latest = this
  }

  postMessage(request: PdfWorkerRequest, transfer: Transferable[]): void {
    const peerRequest = structuredClone(request, { transfer })
    this.requests.push(peerRequest)
    WorkerPort.receive?.(peerRequest, this)
  }

  respond(data: unknown): void {
    this.dispatchEvent(new MessageEvent('message', { data }))
  }

  reply(request: PdfWorkerRequest, result: unknown): void {
    this.respond({ requestId: request.requestId, documentId: request.documentId, ok: true, result })
  }

  requestAt(index: number): PdfWorkerRequest {
    const request = this.requests[index]
    assert.ok(request, `missing worker request at index ${index}`)
    return request
  }

  terminate(): void {
    this.terminated = true
  }
}

function workerFor(client: MuPdfWorkerClient): WorkerPort {
  assert.ok(WorkerPort.latest, `worker not created for ${client.documentId}`)
  return WorkerPort.latest
}

function pendingResult(dirty = false, annotations: PdfMutationResult['annotations'] = []): PdfMutationResult {
  return { annotations, canUndo: dirty, canRedo: false, dirty }
}

function openedResult(): PdfOpenResult {
  return {
    ...pendingResult(),
    encrypted: false, hasSignatures: false, canAnnotate: true, canEdit: true, canAssemble: true, canPrint: true, canCopy: true, needsPassword: false,
    pages: [{ index: 0, width: 300, height: 400 }],
  }
}

function pdfBytes(): ArrayBuffer {
  return new TextEncoder().encode('%PDF-1.7\nminimal test header').buffer
}

function matchesCode(code: string): (error: unknown) => boolean {
  return (error) => error instanceof Error && 'code' in error && error.code === code
}

function deadline<T>(promise: Promise<T>, label: string, timeMs = 2_000): Promise<T> {
  let timer: ReturnType<typeof realTimeout>
  const limit = new Promise<never>((_, reject) => {
    timer = realTimeout(() => reject(new Error(`Timed out waiting for ${label}`)), timeMs)
  })
  return Promise.race([promise, limit]).finally(() => clearRealTimeout(timer))
}

async function invalidWorkerSaveCannotReachPersistence(): Promise<void> {
  for (const [label, result] of [
    ['missing data', {}],
    ['numeric array', { data: [37, 80, 68, 70, 45] }],
    ['empty data', { data: new ArrayBuffer(0) }],
    ['not a PDF', { data: new TextEncoder().encode('ordinary local text').buffer }],
  ] as const) {
    const client = new MuPdfWorkerClient(`invalid-save-${label}`)
    const worker = workerFor(client)
    try {
      const persisted: ArrayBuffer[] = []
      const save = client.save().then((response) => persisted.push(response.data))
      const queued = client.render(0, 120, 0)
      const settled = Promise.all([
        assert.rejects(save, matchesCode('message-error')),
        assert.rejects(queued, matchesCode('message-error')),
      ])
      worker.reply(worker.requestAt(0), result)
      await deadline(settled, label)
      assert.deepEqual(persisted, [], label)
      assert.equal(client.isDegraded, true)
      await assert.rejects(client.save(), matchesCode('worker-degraded'))
    } finally {
      client.dispose()
      assert.equal(worker.terminated, true)
    }
  }

  const envelopeClient = new MuPdfWorkerClient('invalid-envelope')
  try {
    const pending = assert.rejects(envelopeClient.extractText(), matchesCode('message-error'))
    workerFor(envelopeClient).respond(null)
    await deadline(pending, 'invalid envelope')
  } finally {
    envelopeClient.dispose()
  }

  const renderClient = new MuPdfWorkerClient('invalid-render')
  const renderWorker = workerFor(renderClient)
  try {
    const pending = assert.rejects(renderClient.render(0, 120, 0), matchesCode('message-error'))
    renderWorker.reply(renderWorker.requestAt(0), { pageIndex: 0, width: 1, height: 1, rgba: new ArrayBuffer(3) })
    await deadline(pending, 'truncated RGBA render result')
  } finally {
    renderClient.dispose()
  }
}

const rect = { x: 0.1, y: 0.2, width: 0.6, height: 0.25 }
const annotation: PdfTextAnnotationRecord = {
  id: '774d0f64-5d44-4baa-9af4-3b5dd078e156',
  type: 'text',
  text: 'Right-aligned note',
  pageIndex: 0,
  rect,
  font: { fontId: 'builtin:Helvetica', familyName: 'Helvetica', faceIndex: 0, weight: 400, style: 'normal' },
  fontSize: 14,
  underline: false,
  color: '#222222',
  align: 'right',
}

async function readTimeoutKeepsAllPostedEditResults(): Promise<void> {
  const client = new MuPdfWorkerClient('late-edits')
  const worker = workerFor(client)
  mock.timers.enable({ apis: ['setTimeout'] })
  try {
    const eventOrder: string[] = []
    let latestDirty = false
    const lateTypes: string[] = []
    client.onDegraded((fatal) => eventOrder.push(fatal ? 'fatal' : 'degraded'))
    client.onRecovered(() => eventOrder.push('recovered'))
    client.onLateMutation(({ requestId, type, result }) => {
      latestDirty = result.dirty
      lateTypes.push(type)
      eventOrder.push(requestId)
    })
    const rejected = Promise.all([
      assert.rejects(client.render(0, 120, 0), matchesCode('request-timeout')),
      assert.rejects(client.upsertText(annotation), matchesCode('worker-degraded')),
      assert.rejects(client.updateGeometry({ ...annotation, rect: { ...rect, y: 0.4 } }), matchesCode('worker-degraded')),
    ])
    const [render, inserted, moved] = [worker.requestAt(0), worker.requestAt(1), worker.requestAt(2)]
    assert.equal(client.hasUnsettledEdits, true)
    mock.timers.tick(120_000)
    await rejected
    assert.equal(client.isDegraded, true)
    await assert.rejects(client.save(), matchesCode('worker-degraded'))
    worker.reply(render, { pageIndex: 0, width: 1, height: 1, rgba: new ArrayBuffer(4) })
    worker.reply(inserted, pendingResult(true, [annotation]))
    assert.deepEqual(eventOrder, ['degraded', inserted.requestId])
    assert.equal(latestDirty, true)
    assert.equal(client.hasUnsettledEdits, true)
    assert.equal(client.isDegraded, true)
    worker.reply(moved, pendingResult(true, [{ ...annotation, rect: { ...rect, y: 0.4 } }]))
    assert.deepEqual(eventOrder, ['degraded', inserted.requestId, moved.requestId, 'recovered'])
    assert.deepEqual(lateTypes, ['upsertText', 'updateGeometry'])
    assert.equal(client.isDegraded, false)
    assert.equal(client.isFatal, false)
    assert.equal(client.hasUnsettledEdits, false)
    assert.equal(latestDirty, true)
    const save = client.save()
    const saveRequest = worker.requestAt(3)
    assert.equal(saveRequest.type, 'save')
    const data = pdfBytes()
    worker.reply(saveRequest, { data })
    assert.equal((await save).data, data)
  } finally {
    client.dispose()
    mock.timers.reset()
  }
}

function textLayer(pageIndex: number, text: string): PdfTextLayer {
  return { pageIndex, lines: [{ text, x: 0.1, y: 0.1, width: 0.1, height: 0.1 }], paragraphs: [], images: [] }
}

async function textLayersRespectRecentUsageAndDocumentChanges(): Promise<void> {
  const client = new MuPdfWorkerClient('cache-doc')
  const worker = workerFor(client)
  try {
    for (let page = 0; page < 24; page++) {
      const layer = client.loadTextLayer(page)
      assert.equal(client.loadTextLayer(page), layer, 'concurrent subscribers share the worker request')
      worker.reply(worker.requestAt(page), textLayer(page, `old page ${page}`))
      await layer
    }
    assert.equal((await client.loadTextLayer(0)).lines[0]?.text, 'old page 0')
    const next = client.loadTextLayer(24)
    worker.reply(worker.requestAt(24), textLayer(24, 'newly visited page'))
    await next
    assert.equal((await client.loadTextLayer(0)).lines[0]?.text, 'old page 0')
    assert.equal(worker.requests.length, 25, 'the recently accessed page remained cached')
    const evicted = client.loadTextLayer(1)
    worker.reply(worker.requestAt(25), textLayer(1, 'reloaded evicted page'))
    assert.equal((await evicted).lines[0]?.text, 'reloaded evicted page')

    // An open posted on the same port is ordered before later layer reads.
    // Its old cache must not satisfy a read requested for the incoming file.
    const opening = client.open(pdfBytes())
    const layer = client.loadTextLayer(0)
    const layerRequest = worker.requestAt(27)
    assert.equal(layerRequest.type, 'loadTextLayer')
    worker.reply(worker.requestAt(26), openedResult())
    await opening
    worker.reply(layerRequest, textLayer(0, 'new document'))
    assert.equal((await layer).lines[0]?.text, 'new document')
    assert.equal(client.loadTextLayer(0), layer, 'the new layer remains cached after open completes')
  } finally {
    client.dispose()
  }
}

function ownedHandlesReleaseInReverseOnAllPaths(): void {
  const released: string[] = []
  const make = (name: string) => ({ name, destroy() { released.push(name) } })
  const constructionFault = new Error('later construction failed')
  const failConstruction = (): never => { throw constructionFault }
  assert.throws(() => withPdfHandles((own) => {
    own(make('first'))
    own(make('second'))
    own(failConstruction())
  }), (failure) => failure === constructionFault)
  assert.deepEqual(released.splice(0), ['second', 'first'])
  const readFault = new Error('reading a native result failed')
  assert.throws(() => withPdfHandles((own) => {
    own(make('clip'))
    own(make('device'))
    throw readFault
  }), (failure) => failure === readFault)
  assert.deepEqual(released.splice(0), ['device', 'clip'])
  const value = withPdfHandles((own) => {
    const owned = own(make('document'))
    own(make('page'))
    return owned.name
  })
  assert.equal(value, 'document')
  assert.deepEqual(released, ['page', 'document'])
}

for (const locale of Object.keys(PDF_MESSAGES)) {
  for (const key of Object.keys(PDF_MESSAGES.en) as PdfMessageKey[]) {
    assert.ok(pdfMessage(locale, key).length > 0)
    if (locale !== 'en') assert.notEqual(pdfMessage(locale, key), PDF_MESSAGES.en[key])
  }
}
assert.equal(pdfMessage('pt-BR', 'conflict'), PDF_MESSAGES.pt.conflict)
assert.equal(pdfMessage('zh-CN', 'conflict'), PDF_MESSAGES.zh.conflict)
assert.equal(pdfMessage('unsupported', 'conflict'), PDF_MESSAGES.en.conflict)

async function workerCrashAndEscalationAreFatal(): Promise<void> {
  // 1. Worker error event notifies degraded listeners as fatal and preserves uncertainEdits.
  const crashClient = new MuPdfWorkerClient('crash-doc')
  const crashWorker = workerFor(crashClient)
  try {
    const flags: boolean[] = []
    crashClient.onDegraded((fatal) => flags.push(fatal))
    const pendingEdit = assert.rejects(crashClient.upsertText(annotation), matchesCode('pdf-worker-crashed'))
    crashWorker.dispatchEvent(new Event('error'))
    await deadline(pendingEdit, 'worker crash rejection')
    assert.deepEqual(flags, [true])
    assert.equal(crashClient.isDegraded, true)
    assert.equal(crashClient.isFatal, true)
    assert.equal(crashClient.hasUnsettledEdits, true)
    await assert.rejects(crashClient.save(), matchesCode('pdf-worker-crashed'))
  } finally {
    crashClient.dispose()
  }

  // 2. A recoverable timeout followed by a corrupted worker message escalates to fatal.
  const escClient = new MuPdfWorkerClient('escalate-doc')
  const escWorker = workerFor(escClient)
  mock.timers.enable({ apis: ['setTimeout'] })
  try {
    const flags: boolean[] = []
    escClient.onDegraded((fatal) => flags.push(fatal))
    const timedOut = assert.rejects(escClient.upsertText(annotation), matchesCode('request-timeout'))
    mock.timers.tick(120_000)
    await timedOut
    assert.deepEqual(flags, [false])
    assert.equal(escClient.isFatal, false)
    // Reply with an invalid color payload to trigger handleMessageError during recoverable timeout.
    escWorker.reply(escWorker.requestAt(0), pendingResult(true, [{ ...annotation, color: '"><img src=x onerror=alert(1)>' }]))
    assert.deepEqual(flags, [false, true])
    assert.equal(escClient.isFatal, true)
    assert.equal(escClient.hasUnsettledEdits, true)
  } finally {
    escClient.dispose()
    mock.timers.reset()
  }
}

async function xssSanitizationGeometryAndHeaders(): Promise<void> {
  // P0-1: rgbCssToHex & renderLineSpansHtml never emit raw HTML or attribute breakout even on hostile fallback colors.
  assert.equal(rgbCssToHex(undefined, '"><img src=x onerror=alert(1)>'), '#000000')
  assert.equal(rgbCssToHex('javascript:alert(1)', 'not-a-color'), '#000000')
  assert.equal(rgbCssToHex('rgb(15, 108, 189)', '#000000'), '#0f6cbd')
  const hostileHtml = renderLineSpansHtml({
    ...annotation,
    color: '"><img src=x onerror=alert(1)>',
    lineSpans: [[{ text: '<b>safe</b>', bold: true }]],
  })
  assert.doesNotMatch(hostileHtml, /<img/i)
  assert.doesNotMatch(hostileHtml, /onerror/i)
  assert.match(hostileHtml, /color:#000000/)
  assert.match(hostileHtml, /&lt;b&gt;safe&lt;\/b&gt;/)

  // P1-4: Canonical resize handles map accurately into view directions for all 4 rotations.
  assert.equal(rotateResizeCorner('e', 0), 'e')
  assert.equal(rotateResizeCorner('e', 90), 's')
  assert.equal(rotateResizeCorner('s', 90), 'w')
  assert.equal(rotateResizeCorner('nw', 90), 'ne')
  assert.equal(rotateResizeCorner('nw', 180), 'se')
  assert.equal(rotateResizeCorner('nw', 270), 'sw')
  assert.equal(rotateResizeCorner('se', 270), 'ne')

  // P2-3: WebP VP8L and VP8 signature validation rejects malformed chunks.
  const validVp8l = new Uint8Array(25)
  validVp8l.set([0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50, 0x56, 0x50, 0x38, 0x4c], 0)
  validVp8l[20] = 0x2f
  validVp8l[21] = 15 // width = 16
  validVp8l[22] = 0xc0 // height low bits = 3 -> height = 4
  assert.deepEqual(readImageHeaderDimensions(validVp8l, 'image/webp'), { width: 16, height: 4 })
  const badVp8l = validVp8l.slice()
  badVp8l[20] = 0x00
  assert.equal(readImageHeaderDimensions(badVp8l, 'image/webp'), null)

  const validVp8 = new Uint8Array(30)
  validVp8.set([0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50, 0x56, 0x50, 0x38, 0x20], 0)
  validVp8[20] = 0x00 // keyframe bit 0 = 0
  validVp8.set([0x9d, 0x01, 0x2a], 23)
  validVp8[26] = 32; validVp8[27] = 0 // width = 32
  validVp8[28] = 24; validVp8[29] = 0 // height = 24
  assert.deepEqual(readImageHeaderDimensions(validVp8, 'image/webp'), { width: 32, height: 24 })
  const badVp8 = validVp8.slice()
  badVp8[23] = 0x00
  assert.equal(readImageHeaderDimensions(badVp8, 'image/webp'), null)

  // P2-2: Tall image aspect ratio is preserved when height clamps to 0.8.
  const tallPng = new Uint8Array(24)
  tallPng.set([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82], 0)
  const tallView = new DataView(tallPng.buffer)
  tallView.setUint32(16, 200)
  tallView.setUint32(20, 2000)
  const prepared = await preparePdfImage(
    new File([tallPng], 'tall.png', { type: 'image/png' }),
    'en',
    { pageIndex: 0, width: 800, height: 800, rotation: 0 },
    () => true,
  )
  assert.ok(prepared)
  assert.equal(prepared.record.rect.height, 0.8)
  assert.ok(Math.abs(prepared.record.rect.width - 0.08) < 1e-6, `expected proportional width 0.08, got ${prepared.record.rect.width}`)

  // WebP transcode resets temporary canvas dimensions to 0 and closes bitmap in finally (success & error).
  const origCreateImageBitmap = Object.getOwnPropertyDescriptor(globalThis, 'createImageBitmap')
  const origDocument = Object.getOwnPropertyDescriptor(globalThis, 'document')
  try {
    let bitmapClosed = 0
    const createdCanvases: Array<{ width: number; height: number }> = []
    Object.defineProperty(globalThis, 'createImageBitmap', {
      configurable: true,
      value: async () => ({
        width: 16,
        height: 4,
        close() { bitmapClosed += 1 },
      }),
    })
    Object.defineProperty(globalThis, 'document', {
      configurable: true,
      value: {
        createElement(tag: string) {
          assert.equal(tag, 'canvas')
          const stub = {
            width: 0,
            height: 0,
            getContext() {
              return { drawImage() {} }
            },
            toBlob(cb: (blob: Blob | null) => void) {
              cb(new Blob([tallPng], { type: 'image/png' }))
            },
          }
          createdCanvases.push(stub)
          return stub
        },
      },
    })
    const transcoded = await preparePdfImage(
      new File([validVp8l], 'sample.webp', { type: 'image/webp' }),
      'en',
      { pageIndex: 0, width: 800, height: 800, rotation: 0 },
      () => true,
    )
    assert.ok(transcoded)
    assert.equal(transcoded.record.mimeType, 'image/png')
    assert.equal(bitmapClosed, 1, 'WebP ImageBitmap must be closed in finally')
    assert.equal(createdCanvases.length, 1)
    assert.equal(createdCanvases[0]!.width, 0, 'WebP transcode canvas width must be reset to 0 in finally')
    assert.equal(createdCanvases[0]!.height, 0, 'WebP transcode canvas height must be reset to 0 in finally')
  } finally {
    if (origCreateImageBitmap) Object.defineProperty(globalThis, 'createImageBitmap', origCreateImageBitmap)
    else Reflect.deleteProperty(globalThis, 'createImageBitmap')
    if (origDocument) Object.defineProperty(globalThis, 'document', origDocument)
    else Reflect.deleteProperty(globalThis, 'document')
  }
}

async function productionWorkerRoundTrip(): Promise<void> {
  const module = await import('mupdf')
  const fixturePassword = crypto.randomUUID()
  const ownerPassword = crypto.randomUUID()
  const longLine = 'A'.repeat(4_200)
  const normalLine = 'Nearby line stays editable'
  const makePdf = (options = '', text?: string) => withPdfHandles((own) => {
    const pdf = own(new module.PDFDocument())
    const font = text ? own(pdf.addSimpleFont(own(new module.Font('Helvetica')))) : undefined
    const page = own(pdf.addPage(
      [0, 0, text ? 2_200 : 300, 400],
      0,
      font ? { Font: { F1: font } } : {},
      text ?? '',
    ))
    pdf.insertPage(-1, page)
    return Uint8Array.from(own(pdf.saveToBuffer(options)).asUint8Array()).buffer
  })
  const bytes = makePdf()
  const lockedBytes = makePdf(
    `encrypt=aes-256,user-password=${fixturePassword},owner-password=${ownerPassword}`,
  )
  // A legal single line with over 4,096 characters, alongside ordinary editable text.
  // Horizontal text scaling fits the entire line on the page rather than clipping it.
  const longLineBytes = makePdf(
    '',
    `BT /F1 12 Tf 5 Tz 30 320 Td (${longLine}) Tj 100 Tz 0 -90 Td (${normalLine}) Tj ET`,
  )
  const scope = new EventTarget()
  let acknowledgeClose: ((response: PdfWorkerResponse) => void) | undefined
  let lastTransferCount = 0
  const replyPorts = new Map<string, WorkerPort>()
  Object.assign(scope, {
    postMessage(response: PdfWorkerResponse, options: { transfer: Transferable[] }) {
      lastTransferCount = options?.transfer?.length ?? 0
      const reply = structuredClone(response, options)
      if (acknowledgeClose) {
        acknowledgeClose(reply)
        return
      }
      const targetPort = replyPorts.get(reply.requestId) ?? WorkerPort.latest
      replyPorts.delete(reply.requestId)
      targetPort?.respond(reply)
    },
  })
  const originalSelf = Object.getOwnPropertyDescriptor(globalThis, 'self')
  Object.defineProperty(globalThis, 'self', { value: scope, configurable: true })
  WorkerPort.receive = (request, port) => {
    if (port) replyPorts.set(request.requestId, port)
    scope.dispatchEvent(new MessageEvent('message', { data: request }))
  }
  const client = new MuPdfWorkerClient('actual-pdf')
  let workerLoaded = false
  try {
    await import('../src/lightweight-office/pdf/mupdf.worker')
    workerLoaded = true
    const opened = await deadline(client.open(bytes), 'open real PDF')
    assert.equal(opened.pages.length, 1)
    assert.equal(opened.canAnnotate, true)
    assert.equal(opened.encrypted, false, 'MuPDF reports the string None for an ordinary PDF')

    const authenticated = await deadline(client.authenticate('not required'), 'authenticate unencrypted PDF')
    assert.equal(authenticated.authenticated, true)
    assert.equal(authenticated.document?.encrypted, false)
    assert.deepEqual(authenticated.document?.pages, opened.pages)

    const inserted = await deadline(client.upsertText(annotation), 'add text annotation')
    assert.equal(inserted.dirty, true)
    assert.equal(inserted.canUndo, true)
    assert.match(JSON.stringify(inserted.annotations), /"align":"right"/)
    const rendered = await deadline(client.render(0, 150, 0), 'render RGBA')
    assert.equal(rendered.width, 150)
    assert.equal(rendered.height, 200)
    assert.ok(rendered.rgba instanceof ArrayBuffer, 'Node worker fallback must transfer raw RGBA ArrayBuffer')
    assert.equal(rendered.png, undefined, 'default interactive render must not encode PNG')
    assert.equal(rendered.rgba.byteLength, 150 * 200 * 4)

    const renderedPng = await deadline(client.render(0, 150, 0, { format: 'png' }), 'render explicit PNG')
    assert.equal(renderedPng.width, 150)
    assert.equal(renderedPng.height, 200)
    assert.ok(renderedPng.png instanceof ArrayBuffer, 'explicit format=png must return PNG ArrayBuffer for print/export/thumbs')
    assert.deepEqual([...new Uint8Array(renderedPng.png).slice(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10])

    await assert.rejects(
      deadline(client.open(new ArrayBuffer(0)), 'reject replacing dirty PDF with empty input'),
      matchesCode('invalid-pdf'),
    )
    const undone = await deadline(client.undo(), 'undo edit after rejected open')
    assert.equal(undone.annotations.length, 0)
    assert.equal(undone.canRedo, true)
    const redone = await deadline(client.redo(), 'redo edit after rejected open')
    assert.equal(redone.annotations[0]?.id, annotation.id)
    const { data } = await deadline(client.save(), 'save current dirty PDF after rejected open')
    assert.equal(new TextDecoder().decode(data.slice(0, 5)), '%PDF-')
    const reopened = await deadline(client.open(data), 'reopen saved PDF')
    assert.match(JSON.stringify(reopened.annotations), /"align":"right"/)
    assert.equal(reopened.annotations[0]?.id, annotation.id)
    assert.equal(reopened.annotations[0]?.type === 'text' && reopened.annotations[0].text, annotation.text)
    assert.equal(reopened.dirty, false)
    assert.equal(reopened.encrypted, false)

    await deadline(client.open(longLineBytes), 'open long-line PDF')
    const fullText = await deadline(client.extractText(), 'extract complete non-editable long line')
    assert.ok(fullText.includes(longLine), 'the complete line remains in the underlying document')
    const layer = await deadline(client.loadTextLayer(0), 'get editable text from the long-line PDF')
    assert.deepEqual(layer.lines.map(({ text }) => text), [normalLine])
    assert.deepEqual(layer.paragraphs.map(({ text }) => text), [normalLine])

    const locked = await deadline(client.open(lockedBytes), 'open password-protected PDF')
    assert.deepEqual(locked, {
      needsPassword: true, encrypted: true, canAnnotate: false, canEdit: false, canAssemble: false, canPrint: false, canCopy: false, hasSignatures: false,
      pages: [], annotations: [], canUndo: false, canRedo: false, dirty: false,
    })
    await assert.rejects(deadline(client.extractText(), 'read locked PDF'), matchesCode('password-required'))
    const badPassword = await deadline(client.authenticate(crypto.randomUUID()), 'reject incorrect password')
    assert.deepEqual(badPassword, { authenticated: false })
    await assert.rejects(deadline(client.render(0, 150, 0), 'render locked PDF'), matchesCode('password-required'))
    const unlocked = await deadline(client.authenticate(fixturePassword), 'unlock password-protected PDF')
    assert.equal(unlocked.authenticated, true)
    assert.equal(unlocked.document?.encrypted, true)
    assert.equal(unlocked.document?.needsPassword, false)
    assert.equal(unlocked.document?.pages.length, 1)
    const unlockedPage = await deadline(client.render(0, 150, 0), 'render after authenticating')
    assert.equal(unlockedPage.width, 150)
    assert.equal(unlockedPage.height, 200)
    const lockedEdited = await deadline(client.upsertText(annotation), 'edit unlocked encrypted PDF')
    assert.equal(lockedEdited.annotations.length, 1)
    assert.equal(lockedEdited.canUndo, true)
    const lockedSaved = await deadline(client.save(), 'save unlocked encrypted PDF')
    assert.equal(new TextDecoder().decode(lockedSaved.data.slice(0, 5)), '%PDF-')
    const lockedUndone = await deadline(client.undo(), 'undo after saving encrypted PDF')
    assert.equal(lockedUndone.annotations.length, 0)
    assert.equal(lockedUndone.canRedo, true)
    const lockedRedone = await deadline(client.redo(), 'redo after saving encrypted PDF')
    assert.equal(lockedRedone.annotations.length, 1)
    const lockedReopened = await deadline(client.open(lockedSaved.data), 'reopen saved encrypted PDF')
    assert.equal(lockedReopened.needsPassword, true)
    assert.equal(lockedReopened.encrypted, true)
    const lockedBadRetry = await deadline(client.authenticate(crypto.randomUUID()), 'reject wrong password on saved encrypted PDF')
    assert.deepEqual(lockedBadRetry, { authenticated: false })
    const lockedReunlocked = await deadline(client.authenticate(fixturePassword), 'unlock saved encrypted PDF with original password')
    assert.equal(lockedReunlocked.authenticated, true)
    assert.equal(lockedReunlocked.document?.annotations.length, 1)
    assert.equal(lockedReunlocked.document?.annotations[0]?.id, annotation.id)

    // P0-1: Malicious WAE payload with XSS color & malformed lineSpans is sanitized on open.
    const hostilePdf = withPdfHandles((own) => {
      const pdf = own(new module.PDFDocument())
      const page = own(pdf.addPage([0, 0, 300, 400], 0, {}, ''))
      pdf.insertPage(-1, page)
      const livePage = own(pdf.loadPage(0))
      const annot = own(livePage.createAnnotation('FreeText'))
      const id = '11111111-1111-4111-8111-111111111111'
      annot.setName(`WAE:${id}`)
      annot.setRect([20, 20, 180, 60])
      annot.setContents('Safe text')
      annot.update()
      const meta = own(pdf.newDictionary())
      meta.put('Version', own(pdf.newInteger(1)))
      meta.put('Kind', own(pdf.newName('Text')))
      meta.put('Payload', own(pdf.newString(JSON.stringify({
        id,
        rect: { x: 0.1, y: 0.1, width: 0.5, height: 0.1 },
        font: { fontId: 'builtin:Helvetica', familyName: 'Helvetica', faceIndex: 0, weight: 400, style: 'normal' },
        fontSize: 12,
        color: '"><img src=x onerror=alert(1)>',
        lineSpans: ['malformed-row'],
      }))))
      own(annot.getObject()).put('WAE', meta)
      // Spoofed well-formed lineSpans whose text disagrees with Contents must also be dropped.
      const spoofed = own(livePage.createAnnotation('FreeText'))
      const spoofId = '22222222-2222-4222-8222-222222222222'
      spoofed.setName(`WAE:${spoofId}`)
      spoofed.setRect([20, 80, 180, 120])
      spoofed.setContents('Authentic visible text')
      spoofed.update()
      const spoofMeta = own(pdf.newDictionary())
      spoofMeta.put('Version', own(pdf.newInteger(1)))
      spoofMeta.put('Kind', own(pdf.newName('Text')))
      spoofMeta.put('Payload', own(pdf.newString(JSON.stringify({
        id: spoofId,
        rect: { x: 0.1, y: 0.2, width: 0.5, height: 0.1 },
        font: { fontId: 'builtin:Helvetica', familyName: 'Helvetica', faceIndex: 0, weight: 400, style: 'normal' },
        fontSize: 12,
        color: '#111111',
        lineSpans: [[{ text: 'Spoofed hidden payload', bold: true }]],
      }))))
      own(spoofed.getObject()).put('WAE', spoofMeta)
      return Uint8Array.from(own(pdf.saveToBuffer('')).asUint8Array()).buffer
    })
    const openedHostile = await deadline(client.open(hostilePdf), 'open hostile WAE PDF')
    assert.equal(openedHostile.annotations.length, 2)
    assert.equal(openedHostile.annotations[0]?.type === 'text' && openedHostile.annotations[0].color, '#000000')
    assert.equal(openedHostile.annotations[0]?.type === 'text' && openedHostile.annotations[0].lineSpans, undefined)
    assert.equal(openedHostile.annotations[1]?.type === 'text' && openedHostile.annotations[1].text, 'Authentic visible text')
    assert.equal(openedHostile.annotations[1]?.type === 'text' && openedHostile.annotations[1].lineSpans, undefined)

    // Phase 3 live QA regression: enlarging font size on a short FreeText box auto-expands height and never emits a blank appearance.
    await deadline(client.open(makePdf()), 'open blank PDF for short FreeText height growth')
    const shortBoxId = crypto.randomUUID()
    const shortCommitted = await deadline(client.upsertText({
      id: shortBoxId,
      type: 'text',
      pageIndex: 0,
      rect: { x: 0.1, y: 0.1, width: 0.6, height: 0.035 }, // 14pt tall on 400pt page (< 16pt font + padding)
      text: 'Visible Expanded Box',
      font: { fontId: 'builtin:Helvetica', familyName: 'Helvetica', faceIndex: 0, weight: 400, style: 'normal' },
      fontSize: 16,
      underline: false,
      color: '#000000',
    }), 'commit short FreeText box with 16pt font')
    assert.ok(shortCommitted.annotations[0]!.rect.height > 0.035, 'expected short FreeText box height to auto-expand for 16pt font')
    const shortSaved = await deadline(client.save(), 'save expanded short FreeText box')
    const shortAppearanceText = withPdfHandles((own) => {
      const doc = own(new module.PDFDocument(new Uint8Array(shortSaved.data)))
      const page = own(doc.loadPage(0))
      const annots = page.getAnnotations()
      try {
        const list = own(annots[0].toDisplayList())
        const stext = own(list.toStructuredText({}))
        return stext.asText()
      } finally {
        for (const a of annots) a.destroy()
      }
    })
    assert.ok(shortAppearanceText.includes('Visible Expanded Box'), `expected non-blank appearance, got: ${JSON.stringify(shortAppearanceText)}`)

    // Phase 3 live QA regression: multi-column MuPDF text blocks infer alignment independently per split group.
    const splitColumns = textParagraphs([
      { text: '400549: mov %rax,(%rbx)', x: 0.46, y: 0.18, width: 0.22, height: 0.02, fontFamily: 'Courier', fontSize: 13, baseline: 10 },
      { text: '987.65', x: 0.85, y: 0.18, width: 0.06, height: 0.02, fontFamily: 'Helvetica', fontSize: 14, baseline: 11 },
    ], 842, 920)
    assert.equal(splitColumns.length, 2)
    assert.equal(splitColumns[0]!.align, 'left')
    assert.equal(splitColumns[1]!.align, 'right')

    // CI regression (#80/#81): scheduleBlobUrlRevoke must never revoke synchronously before React commits DOM updates,
    // deduplicates repeated calls for the same URL, and completes revocation asynchronously.
    const revokedUrls: string[] = []
    const originalRevoke = URL.revokeObjectURL
    URL.revokeObjectURL = (target: string) => { revokedUrls.push(target) }
    try {
      const testBlobUrl = 'blob:http://127.0.0.1/pdf-deferred-revoke-test'
      scheduleBlobUrlRevoke(testBlobUrl, 10)
      scheduleBlobUrlRevoke(testBlobUrl, 10)
      assert.equal(revokedUrls.length, 0, 'blob URL must not be revoked synchronously before DOM commit')
      await new Promise<void>((resolve) => realTimeout(resolve, 40))
      assert.deepEqual(revokedUrls, [testBlobUrl], 'blob URL must be revoked exactly once after grace delay')
    } finally {
      URL.revokeObjectURL = originalRevoke
    }

    // P1-3: Large multi-line styled paragraph (>250 JSON keys previously) survives commit + save + reopen.
    await deadline(client.open(makePdf()), 'open blank PDF for styled paragraph')
    const manyLineSpans = Array.from({ length: 15 }, (_, lineIdx) => ([
      { text: '•', color: '#222222', bold: false, italic: false },
      { text: ' ', color: '#222222', bold: false, italic: false, spaceWidthPt: 8.5 },
      { text: `Item ${lineIdx + 1} `, color: '#222222', bold: false, italic: false },
      { text: 'KEY', color: '#eb1414', bold: true, italic: false },
    ]))
    const largeStyledAnnot: PdfTextAnnotationRecord = {
      id: crypto.randomUUID(),
      type: 'text',
      pageIndex: 0,
      rect: { x: 0.05, y: 0.05, width: 0.85, height: 0.7 },
      text: manyLineSpans.map((row) => row.map((s) => s.text).join('')).join('\n'),
      font: { fontId: 'builtin:Helvetica', familyName: 'Helvetica', faceIndex: 0, weight: 400, style: 'normal' },
      fontSize: 11,
      baseline: 11,
      lineHeight: 15,
      paragraph: true,
      lineSpans: manyLineSpans,
      underline: false,
      color: '#222222',
    }
    const largeCommitted = await deadline(client.upsertText(largeStyledAnnot), 'commit large styled paragraph')
    assert.equal(largeCommitted.annotations.length, 1, 'large styled paragraph must not exceed WAE key limit')
    const largeSaved = await deadline(client.save(), 'save large styled paragraph')
    const largeReopened = await deadline(client.open(largeSaved.data), 'reopen large styled paragraph')
    assert.equal(largeReopened.annotations.length, 1)
    assert.equal(largeReopened.annotations[0]?.type === 'text' && largeReopened.annotations[0].lineSpans?.length, 15)

    // P0-4 & P1-2: CJK fallback via auxFonts + astral char span slicing + right-aligned expansion.
    const cjkFontPath = ['C:/Windows/Fonts/Deng.ttf', 'C:/Windows/Fonts/msyh.ttc', 'C:/Windows/Fonts/simsun.ttc']
      .find((candidate) => fs.existsSync(candidate))
    if (cjkFontPath) {
      await deadline(client.open(makePdf()), 'open blank PDF for CJK fallback')
      const cjkBytes = Uint8Array.from(fs.readFileSync(cjkFontPath)).buffer
      const cjkAnnot: PdfTextAnnotationRecord = {
        id: crypto.randomUUID(),
        type: 'text',
        pageIndex: 0,
        rect: { x: 0.5, y: 0.15, width: 0.2, height: 0.08 },
        text: 'Hello 😀 中文测试 RED',
        font: { fontId: 'builtin:Helvetica', familyName: 'Helvetica', faceIndex: 0, weight: 400, style: 'normal' },
        fontSize: 14,
        baseline: 14,
        align: 'right',
        lineSpans: [[
          { text: 'Hello 😀 中文测试 ', color: '#000000' },
          { text: 'RED', color: '#ff0000', bold: true },
        ]],
        underline: false,
        color: '#000000',
      }
      const cjkCommitted = await deadline(
        client.upsertText(cjkAnnot, undefined, [{
          descriptor: { fontId: 'sys:cjk-fallback', familyName: 'DengXian', faceIndex: 0, weight: 400, style: 'normal' },
          data: cjkBytes,
        }]),
        'commit CJK fallback annotation',
      )
      assert.equal(cjkCommitted.annotations.length, 1)
      const savedRect = cjkCommitted.annotations[0]!.rect
      // Right-aligned single-line expansion keeps the right edge anchored (~0.70) while growing leftward.
      assert.ok(Math.abs((savedRect.x + savedRect.width) - 0.7) < 0.02, `right edge drifted: ${JSON.stringify(savedRect)}`)
      const cjkSaved = await deadline(client.save(), 'save CJK fallback PDF')
      // Inspect saved appearance text in MuPDF to verify real CJK glyphs were embedded (not tofu).
      const appearanceText = withPdfHandles((own) => {
        const doc = own(new module.PDFDocument(new Uint8Array(cjkSaved.data)))
        const page = own(doc.loadPage(0))
        const annots = page.getAnnotations()
        try {
          const list = own(annots[0].toDisplayList())
          const stext = own(list.toStructuredText({}))
          return stext.asText()
        } finally {
          for (const a of annots) a.destroy()
        }
      })
      assert.ok(appearanceText.includes('中文测试'), `expected CJK glyphs in PDF appearance, got: ${JSON.stringify(appearanceText)}`)
      assert.ok(appearanceText.includes('RED'), `expected trailing span after emoji, got: ${JSON.stringify(appearanceText)}`)

      // P1-2 cross-review: Multi-line CJK free-text box using Latin primary font + CJK auxFonts wraps accurately (does not clip past box width).
      const wrapCjkAnnot: PdfTextAnnotationRecord = {
        id: crypto.randomUUID(),
        type: 'text',
        pageIndex: 0,
        rect: { x: 0.1, y: 0.4, width: 0.25, height: 0.3 }, // 75pt wide x 120pt tall -> ~4-5 CJK chars per line at 14pt
        text: '这是一段需要自动换行的中文测试文本',
        font: { fontId: 'builtin:Helvetica', familyName: 'Helvetica', faceIndex: 0, weight: 400, style: 'normal' },
        fontSize: 14,
        underline: false,
        color: '#000000',
      }
      await deadline(
        client.upsertText(wrapCjkAnnot, undefined, [{
          descriptor: { fontId: 'sys:cjk-fallback', familyName: 'DengXian', faceIndex: 0, weight: 400, style: 'normal' },
          data: Uint8Array.from(fs.readFileSync(cjkFontPath)).buffer,
        }]),
        'commit multi-line wrapped CJK box',
      )
      const wrappedSaved = await deadline(client.save(), 'save wrapped CJK PDF')
      const wrappedLineCount = withPdfHandles((own) => {
        const doc = own(new module.PDFDocument(new Uint8Array(wrappedSaved.data)))
        const page = own(doc.loadPage(0))
        const annots = page.getAnnotations()
        try {
          const target = annots.find((a) => a.getContents().includes('自动换行'))!
          const list = own(target.toDisplayList())
          const stext = own(list.toStructuredText({}))
          return stext.asText().trim().split(/\r?\n/).filter(Boolean).length
        } finally {
          for (const a of annots) a.destroy()
        }
      })
      assert.ok(wrappedLineCount >= 3, `expected multi-line CJK wrap (>=3 lines in 75pt box), got ${wrappedLineCount}`)
    }

    // P2-3: open() transfers image annotation previewPng buffers zero-copy.
    await deadline(client.open(makePdf()), 'open blank PDF for image transfer')
    const png1x1 = Uint8Array.from([
      137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82,
      0, 0, 0, 1, 0, 0, 0, 1, 8, 2, 0, 0, 0, 144, 119, 83, 222,
      0, 0, 0, 12, 73, 68, 65, 84, 8, 215, 99, 248, 207, 192, 0, 0, 3, 1, 1, 0, 24, 221, 141, 176,
      0, 0, 0, 0, 73, 69, 78, 68, 174, 66, 96, 130,
    ])
    await deadline(client.createImage({
      id: crypto.randomUUID(),
      type: 'image',
      pageIndex: 0,
      rect: { x: 0.1, y: 0.1, width: 0.2, height: 0.2 },
      mimeType: 'image/png',
    }, png1x1.buffer.slice(0)), 'create image annotation')
    const imgSaved = await deadline(client.save(), 'save image PDF')
    lastTransferCount = 0
    const imgReopened = await deadline(client.open(imgSaved.data), 'reopen image PDF')
    assert.equal(imgReopened.annotations.length, 1)
    assert.ok(lastTransferCount >= 1, `expected open() to transfer previewPng buffers, got transfer count ${lastTransferCount}`)

    // Phase 2 optimization regressions:
    // 1. Single-pass openResult() + structured page-marked extractText() w/ scanned-page flag + WAE annotations + search/range.
    const multiPageBuf = withPdfHandles((own) => {
      const outBuf = own(new module.Buffer())
      const writer = own(new module.DocumentWriter(outBuf, 'pdf', 'compress'))
      const helv = own(new module.Font('Helvetica'))
      // Page 1: selectable text
      const d1 = writer.beginPage([0, 0, 400, 500])
      const t1 = own(new module.Text())
      t1.showString(helv, [14, 0, 0, -14, 40, 60], 'Chapter One Overview')
      d1.fillText(t1, module.Matrix.identity, module.ColorSpace.DeviceRGB, [0, 0, 0], 1)
      writer.endPage()
      // Page 2: image-only scanned page (no selectable text)
      const d2 = writer.beginPage([0, 0, 400, 500])
      const img = own(new module.Image(png1x1))
      d2.fillImage(img, [200, 0, 0, 200, 50, 50], 1)
      writer.endPage()
      // Page 3: selectable text with search needle
      const d3 = writer.beginPage([0, 0, 400, 500])
      const t3 = own(new module.Text())
      t3.showString(helv, [14, 0, 0, -14, 40, 60], 'Quarterly Needle Metric 42')
      d3.fillText(t3, module.Matrix.identity, module.ColorSpace.DeviceRGB, [0, 0, 0], 1)
      writer.endPage()
      writer.close()
      return Uint8Array.from(outBuf.asUint8Array()).buffer
    })
    const openedMulti = await deadline(client.open(multiPageBuf), 'open 3-page PDF single-pass')
    assert.equal(openedMulti.pages.length, 3)
    assert.equal(openedMulti.hasSignatures, false)
    await deadline(client.upsertText({
      id: crypto.randomUUID(),
      type: 'text',
      pageIndex: 2,
      rect: { x: 0.1, y: 0.3, width: 0.6, height: 0.1 },
      text: 'Reviewer Note On Page 3',
      font: { fontId: 'builtin:Helvetica', familyName: 'Helvetica', faceIndex: 0, weight: 400, style: 'normal' },
      fontSize: 12,
      underline: false,
      color: '#000000',
    }), 'add annotation on page 3 for extractText')
    const fullStructured = await deadline(client.extractText(), 'structured extractText')
    assert.ok(fullStructured.includes('[PDF Document: 3 pages]'), `missing PDF header: ${fullStructured}`)
    assert.ok(fullStructured.includes('--- Page 1 / 3 ---') && fullStructured.includes('Chapter One Overview'))
    assert.ok(fullStructured.includes('[Page 2: no selectable text; image-only/scanned]'), `missing scanned flag: ${fullStructured}`)
    assert.ok(fullStructured.includes('--- Page 3 / 3 ---') && fullStructured.includes('Reviewer Note On Page 3'))
    const page1Only = await deadline(client.extractText({ startPage: 1, endPage: 1 }), 'page-range extractText')
    assert.ok(page1Only.includes('Chapter One Overview') && !page1Only.includes('Quarterly Needle Metric'))
    const searchOnly = await deadline(client.extractText({ search: 'needle' }), 'search extractText')
    assert.ok(searchOnly.includes('1 matching page(s)') && searchOnly.includes('Page 3 / 3') && !searchOnly.includes('Chapter One'))

    // 2. Cooperative priority queue & stale render supersession in mupdf.worker.ts.
    const order: string[] = []
    const blocker = client.render(1, 220, 0, { priority: 'low', epoch: 1 })
    const staleSamePage = client.render(0, 220, 0, { priority: 'low', epoch: 1 })
    const staleOldEpoch = client.render(2, 220, 0, { priority: 'low', epoch: 1 })
    const lowLayer = client.loadTextLayer(2, 'low').then((layer) => { order.push('low-layer'); return layer })
    const highRender = client.render(0, 260, 0, { priority: 'high', epoch: 2 }).then((res) => { order.push('high-render'); return res })
    await assert.rejects(staleSamePage, (err: unknown) => (err as { code?: string })?.code === 'render-superseded')
    await assert.rejects(staleOldEpoch, (err: unknown) => (err as { code?: string })?.code === 'render-superseded')
    // blocker may either complete (already started) or be superseded depending on tick; handle both cleanly.
    await blocker.catch((err: unknown) => {
      assert.equal((err as { code?: string })?.code, 'render-superseded')
    })
    const [freshRender, loadedLayer] = await deadline(Promise.all([highRender, lowLayer]), 'priority render + layer')
    assert.equal(freshRender.pageIndex, 0)
    assert.equal(loadedLayer.pageIndex, 2)
    assert.equal(order[0], 'high-render', `expected high-priority render ahead of low-priority textLayer, got ${order.join(' -> ')}`)

    // 3. Viewport-scoped cancelRenders + cancelTextLayers evict off-screen queued jobs
    // before WASM execution, preserve center-out FIFO within equal priority/epoch,
    // and preserve FIFO barriers.
    client.invalidateTextLayer(2)
    const burstOrder: string[] = []
    const burstBlocker = client.render(0, 200, 0, { priority: 'high', epoch: 3 })
    const offscreenRender = client.render(1, 200, 0, { priority: 'high', epoch: 3 })
    const offscreenLayer = client.loadTextLayer(1, 'high')
    client.cancelRenders({ keepPages: [2], minEpoch: 3 })
    client.cancelTextLayers({ pages: [1] })
    const finalVisibleRender = client.render(2, 200, 0, { priority: 'high', epoch: 3 }).then((res) => {
      burstOrder.push('render-2')
      return res
    })
    const finalVisibleLayer = client.loadTextLayer(2, 'high').then((layer) => {
      burstOrder.push('layer-2')
      return layer
    })
    const barrierSave = client.save().then((saved) => {
      burstOrder.push('save')
      return saved
    })
    await assert.rejects(offscreenRender, (err: unknown) => (err as { code?: string })?.code === 'render-superseded')
    await assert.rejects(offscreenLayer, (err: unknown) => (err as { code?: string })?.code === 'text-layer-cancelled')
    await burstBlocker.catch((err: unknown) => {
      assert.equal((err as { code?: string })?.code, 'render-superseded')
    })
    const [finalRes, finalLayer, savedAfterBurst] = await deadline(
      Promise.all([finalVisibleRender, finalVisibleLayer, barrierSave]),
      'final visible page + barrier save after scroll burst',
    )
    assert.equal(finalRes.pageIndex, 2)
    assert.equal(finalLayer.pageIndex, 2)
    assert.ok(savedAfterBurst.data.byteLength > 0)
    assert.equal(burstOrder[0], 'render-2', `expected active visible render first, got ${burstOrder.join(' -> ')}`)
    assert.equal(burstOrder[burstOrder.length - 1], 'save', `expected FIFO barrier save last, got ${burstOrder.join(' -> ')}`)
    // Revisiting canceled page 1 text layer must retry cleanly (textLayerCache not poisoned).
    const retriedLayer = await deadline(client.loadTextLayer(1, 'high'), 'retry canceled text layer')
    assert.equal(retriedLayer.pageIndex, 1)
    assert.equal(client.isDegraded, false, 'cancellation must never degrade the worker')

    // 4. Equal-priority, equal-epoch renders keep FIFO order so center-out renderTargets
    // ([visible0, visible1, +1, -1]) are not inverted.
    const sameEpochOrder: number[] = []
    await deadline(Promise.all([
      client.render(0, 200, 0, { priority: 'high', epoch: 4 }).then(() => { sameEpochOrder.push(0) }),
      client.render(1, 200, 0, { priority: 'high', epoch: 4 }).then(() => { sameEpochOrder.push(1) }),
      client.render(2, 200, 0, { priority: 'high', epoch: 4 }).then(() => { sameEpochOrder.push(2) }),
    ]), 'same-epoch FIFO render order')
    assert.deepEqual(sameEpochOrder, [0, 1, 2], 'equal-priority equal-epoch renders must preserve center-out FIFO order')

    // 4b. Worker cancelRenders({ scope: 'all' }) cancels queued viewport/thumbnail/export renders
    //     while preserving unscoped exempt renders, and open/close clear export render epochs.
    const allScopeBlocker = client.render(0, 180, 0, { priority: 'high', epoch: 5, scope: 'viewport' })
    const queuedThumb = client.render(1, 140, 0, { priority: 'low', epoch: 5, scope: 'thumbnail', includeWaeAnnotations: true, format: 'png' })
    const queuedExport = client.render(2, 160, 0, { priority: 'low', epoch: 5, scope: 'export', includeWaeAnnotations: true, format: 'png' })
    const queuedExempt = client.render(0, 120, 0, { priority: 'low', includeWaeAnnotations: true, format: 'png' })
    client.cancelRenders({ scope: 'all' })
    await assert.rejects(queuedThumb, matchesCode('render-superseded'))
    await assert.rejects(queuedExport, matchesCode('render-superseded'))
    await allScopeBlocker.catch((err: unknown) => {
      assert.equal((err as { code?: string })?.code, 'render-superseded')
    })
    const exemptRes = await deadline(queuedExempt, 'exempt render survives worker cancelRenders({ scope: "all" })')
    assert.ok(exemptRes.png instanceof ArrayBuffer)

    // Record a high export epoch, then verify open() clears latestRenderEpochByScope.export
    // so a subsequent lower-epoch export render is not evicted as stale.
    const highExport = await deadline(
      client.render(0, 160, 0, { priority: 'high', epoch: 50, scope: 'export', includeWaeAnnotations: true, format: 'png' }),
      'high-epoch export render before reopen',
    )
    assert.ok(highExport.png instanceof ArrayBuffer)
    await deadline(client.open(makePdf()), 'reopen PDF to clear export render epoch')
    const lowExportAfterOpen = await deadline(
      client.render(0, 160, 0, { priority: 'high', epoch: 1, scope: 'export', includeWaeAnnotations: true, format: 'png' }),
      'low-epoch export render after open must not be evicted',
    )
    assert.ok(lowExportAfterOpen.png instanceof ArrayBuffer)

    // Also verify close clears latestRenderEpochByScope.export for the closed documentId.
    const highExportBeforeClose = await deadline(
      client.render(0, 160, 0, { priority: 'high', epoch: 80, scope: 'export', includeWaeAnnotations: true, format: 'png' }),
      'high-epoch export render before close',
    )
    assert.ok(highExportBeforeClose.png instanceof ArrayBuffer)
    const closeAck = new Promise<PdfWorkerResponse>((resolve) => {
      acknowledgeClose = (response) => {
        if (response.documentId === client.documentId) {
          acknowledgeClose = undefined
          resolve(response)
        }
      }
    })
    scope.dispatchEvent(new MessageEvent('message', {
      data: {
        type: 'close',
        requestId: crypto.randomUUID(),
        documentId: client.documentId,
      } satisfies PdfWorkerRequest,
    }))
    const closedExportResp = await deadline(closeAck, 'close ack clearing export render epoch')
    assert.equal(closedExportResp.ok, true)
    await deadline(client.open(makePdf()), 'reopen PDF after close')
    const lowExportAfterClose = await deadline(
      client.render(0, 160, 0, { priority: 'high', epoch: 2, scope: 'export', includeWaeAnnotations: true, format: 'png' }),
      'low-epoch export render after close must not be evicted',
    )
    assert.ok(lowExportAfterClose.png instanceof ArrayBuffer)

    // 5. Concurrent deletePages during chunked extractText must shrink page bounds and never repeat the last page.
    const twentyFivePagePdf = withPdfHandles((own) => {
      const outBuf = own(new module.Buffer())
      const writer = own(new module.DocumentWriter(outBuf, 'pdf', 'compress'))
      const helv = own(new module.Font('Helvetica'))
      for (let i = 0; i < 25; i += 1) {
        const dev = writer.beginPage([0, 0, 400, 500])
        const txt = own(new module.Text())
        txt.showString(helv, [12, 0, 0, -12, 40, 60], `UniquePageMarker${i + 1} End`)
        dev.fillText(txt, module.Matrix.identity, module.ColorSpace.DeviceRGB, [0, 0, 0], 1)
        writer.endPage()
      }
      writer.close()
      return Uint8Array.from(outBuf.asUint8Array())
    })
    const deleteTailIndices = Array.from({ length: 15 }, (_, idx) => idx + 10)
    const countOccurrences = (haystack: string, needle: string): number => haystack.split(needle).length - 1

    // 5a. Structured mode: concurrent extractText + deletePages(10..24) must include page 10 exactly once.
    await deadline(client.open(twentyFivePagePdf.slice().buffer), 'open 25-page PDF for concurrent deletePages structured extractText')
    const [concurrentStructured, deletedStructured] = await deadline(
      Promise.all([client.extractText(), client.deletePages(deleteTailIndices)]),
      'concurrent structured extractText + deletePages',
    )
    assert.equal(deletedStructured.pages?.length, 10)
    assert.equal(
      countOccurrences(concurrentStructured, 'UniquePageMarker10 End'),
      1,
      `expected page 10 exactly once in structured extractText, got:\n${concurrentStructured}`,
    )
    assert.ok(concurrentStructured.startsWith('[PDF Document: 10 pages]'), `expected 10-page header, got:\n${concurrentStructured.slice(0, 120)}`)
    assert.equal(countOccurrences(concurrentStructured, 'UniquePageMarker11 End'), 0)

    // 5b. Plain mode: concurrent extractText({ plain: true }) + deletePages(10..24) must include page 10 exactly once.
    await deadline(client.open(twentyFivePagePdf.slice().buffer), 'open 25-page PDF for concurrent deletePages plain extractText')
    const [concurrentPlain, deletedPlain] = await deadline(
      Promise.all([client.extractText({ plain: true }), client.deletePages(deleteTailIndices)]),
      'concurrent plain extractText + deletePages',
    )
    assert.equal(deletedPlain.pages?.length, 10)
    assert.equal(
      countOccurrences(concurrentPlain, 'UniquePageMarker10 End'),
      1,
      `expected page 10 exactly once in plain extractText, got:\n${concurrentPlain}`,
    )
    assert.equal(countOccurrences(concurrentPlain, 'UniquePageMarker11 End'), 0)

    // 5c. Search mode: concurrent extractText({ search }) + deletePages(10..24) must not duplicate last-page match count.
    await deadline(client.open(twentyFivePagePdf.slice().buffer), 'open 25-page PDF for concurrent deletePages search extractText')
    const [concurrentSearch, deletedSearch] = await deadline(
      Promise.all([client.extractText({ search: 'UniquePageMarker10' }), client.deletePages(deleteTailIndices)]),
      'concurrent search extractText + deletePages',
    )
    assert.equal(deletedSearch.pages?.length, 10)
    assert.ok(
      concurrentSearch.startsWith('[PDF Search "UniquePageMarker10": 1 matching page(s) in pages 1-10 of 10]'),
      `expected 1 matching page in 1-10 of 10, got:\n${concurrentSearch}`,
    )
    assert.equal(countOccurrences(concurrentSearch, 'UniquePageMarker10 End'), 1)

    // 5d. Explicit out-of-bounds startPage > totalPages returns empty without re-scanning the last page.
    const oobPlain = await deadline(client.extractText({ startPage: 15, plain: true }), 'out-of-bounds plain extractText')
    assert.equal(oobPlain, '')
    const oobStructured = await deadline(client.extractText({ startPage: 15 }), 'out-of-bounds structured extractText')
    assert.equal(oobStructured, '[PDF Document: 0 pages of 10]')
    const oobSearch = await deadline(client.extractText({ startPage: 15, search: 'UniquePageMarker10' }), 'out-of-bounds search extractText')
    assert.equal(oobSearch, '[PDF Search "UniquePageMarker10": 0 matching page(s) in 0 pages of 10]')

    // 6. cancelPageLinks evicts queued loadPageLinks outside keepPages, worker deduplicates
    // same-page loadPageLinks, and loadTextLayer('high') runs ahead of backlogged loadPageLinks('high').
    client.invalidateAllTextLayers()
    const staleLinks0 = client.loadPageLinks(0, 'high')
    const staleLinks1 = client.loadPageLinks(1, 'high')
    const keptLinks2 = client.loadPageLinks(2, 'high')
    client.cancelPageLinks({ keepPages: [2] })
    await assert.rejects(staleLinks0, matchesCode('page-links-cancelled'))
    await assert.rejects(staleLinks1, matchesCode('page-links-cancelled'))
    assert.ok(Array.isArray(await deadline(keptLinks2, 'kept page 2 links')))
    // Retrying a cancelled page must succeed without cache poisoning or worker degradation.
    assert.ok(Array.isArray(await deadline(client.loadPageLinks(1, 'high'), 'retry cancelled page 1 links')))
    assert.equal(client.isDegraded, false, 'cancelPageLinks must never degrade the worker')

    // 5b. Worker-side deduplication for same (documentId, pageIndex) loadPageLinks in onmessage.
    const dedupReq1Id = crypto.randomUUID()
    const dedupReq2Id = crypto.randomUUID()
    const dedupReplies = new Map<string, PdfWorkerResponse>()
    let resolveDedupDone: (() => void) | undefined
    const dedupDone = new Promise<void>((resolve) => { resolveDedupDone = resolve })
    const dedupPort = {
      respond(data: unknown) {
        const msg = data as PdfWorkerResponse
        if (msg.requestId === dedupReq1Id || msg.requestId === dedupReq2Id) {
          dedupReplies.set(msg.requestId, msg)
          if (dedupReplies.size === 2) resolveDedupDone?.()
        }
      },
    } as unknown as WorkerPort
    WorkerPort.receive?.({ type: 'loadPageLinks', requestId: dedupReq1Id, documentId: client.documentId, pageIndex: 0, priority: 'low' }, dedupPort)
    WorkerPort.receive?.({ type: 'loadPageLinks', requestId: dedupReq2Id, documentId: client.documentId, pageIndex: 0, priority: 'high' }, dedupPort)
    await deadline(dedupDone, 'worker loadPageLinks dedup')
    const firstDedupReply = dedupReplies.get(dedupReq1Id)
    const secondDedupReply = dedupReplies.get(dedupReq2Id)
    assert.ok(firstDedupReply && !firstDedupReply.ok && firstDedupReply.error.code === 'page-links-cancelled',
      `expected first duplicate loadPageLinks to be cancelled, got ${JSON.stringify(firstDedupReply)}`)
    assert.ok(secondDedupReply && secondDedupReply.ok && Array.isArray(secondDedupReply.result),
      `expected latest duplicate loadPageLinks to succeed, got ${JSON.stringify(secondDedupReply)}`)

    // 5c. loadTextLayer('high') executes ahead of backlogged loadPageLinks('high').
    client.invalidateAllTextLayers()
    const linkVsTextOrder: string[] = []
    await deadline(Promise.all([
      client.loadPageLinks(0, 'high').then(() => { linkVsTextOrder.push('links-0') }),
      client.loadPageLinks(1, 'high').then(() => { linkVsTextOrder.push('links-1') }),
      client.loadPageLinks(2, 'high').then(() => { linkVsTextOrder.push('links-2') }),
      client.loadTextLayer(2, 'high').then(() => { linkVsTextOrder.push('textLayer-2') }),
    ]), 'loadTextLayer high ahead of loadPageLinks high')
    assert.equal(
      linkVsTextOrder[0],
      'textLayer-2',
      `expected loadTextLayer('high') ahead of backlogged loadPageLinks('high'), got ${linkVsTextOrder.join(' -> ')}`,
    )
  } finally {
    // The actual worker owns one WASM document; close the protocol before
    // dropping the simulated ports so the live PDF handle is destroyed.
    try {
      if (workerLoaded) {
        const req = { type: 'close', requestId: crypto.randomUUID(), documentId: client.documentId } as const
        const ack = new Promise<PdfWorkerResponse>((resolve) => { acknowledgeClose = resolve })
        WorkerPort.receive?.(req)
        assert.deepEqual(await deadline(ack, 'close real PDF'), {
          requestId: req.requestId, documentId: req.documentId, ok: true, result: { closed: true },
        })
      }
    } finally {
      client.dispose()
      WorkerPort.receive = undefined
      if (originalSelf) Object.defineProperty(globalThis, 'self', originalSelf)
      else Reflect.deleteProperty(globalThis, 'self')
    }
  }
}

async function warmWorkerPoolAndFontLru(): Promise<void> {
  MuPdfWorkerClient.clearWarmPool()
  // 1. Healthy pooled client recycles its worker and sends close() when opened; next acquire() reuses it without spawning a 2nd Worker.
  const c1 = MuPdfWorkerClient.acquire('pool-doc-1')
  const w1 = WorkerPort.latest!
  const open1 = c1.open(new ArrayBuffer(8))
  w1.reply(w1.requests.at(-1)!, {
    needsPassword: false, encrypted: false, canAnnotate: true, canEdit: true, canAssemble: true, canPrint: true, canCopy: true, hasSignatures: false,
    pages: [{ index: 0, width: 300, height: 400 }], annotations: [], canUndo: false, canRedo: false, dirty: false,
  })
  await open1
  c1.dispose()
  assert.equal(w1.terminated, false, 'healthy pooled worker must be recycled, not terminated')
  assert.equal(MuPdfWorkerClient.hasWarmWorker, true)
  assert.equal(w1.requests.at(-1)?.type, 'close')

  const c2 = MuPdfWorkerClient.acquire('pool-doc-2')
  assert.equal(WorkerPort.latest, w1, 'second acquire() must reuse the warm standby worker')
  assert.equal(MuPdfWorkerClient.hasWarmWorker, false)
  // 2. Unsettled mutation or crash MUST terminate immediately (never recycle dirty/degraded worker).
  const unsettled = c2.undo()
  c2.dispose()
  await assert.rejects(unsettled, /closed/)
  assert.equal(w1.terminated, true, 'worker with unsettled mutation must be terminated, never recycled')
  assert.equal(MuPdfWorkerClient.hasWarmWorker, false)

  const c3 = MuPdfWorkerClient.acquire('pool-doc-3')
  const w3 = WorkerPort.latest!
  assert.notEqual(w3, w1)
  w3.dispatchEvent(new Event('error'))
  c3.dispose()
  assert.equal(w3.terminated, true, 'crashed worker must be terminated, never recycled')
  assert.equal(MuPdfWorkerClient.hasWarmWorker, false)

  // 2b. In-flight non-cancellable request (e.g. pending open) MUST terminate, never park busy worker.
  const c4 = MuPdfWorkerClient.acquire('pool-doc-4')
  const w4 = WorkerPort.latest!
  const pendingOpen = c4.open(new ArrayBuffer(8))
  c4.dispose()
  await assert.rejects(pendingOpen, /closed/)
  assert.equal(w4.terminated, true, 'worker with in-flight open must be terminated, never recycled')
  assert.equal(MuPdfWorkerClient.hasWarmWorker, false)

  // 2c. Fuzzy PDF bridge replacement maps offsets back to raw indices, preserving untouched typography.
  const fuzzyPreserved = replacePdfBridgeText('“Hello” — draft\u00A0\u00A0text & “footer”', 'draft text', 'final copy', false)
  assert.equal(fuzzyPreserved.count, 1)
  assert.equal(fuzzyPreserved.next, '“Hello” — final copy & “footer”')
  const fuzzyAll = replacePdfBridgeText('“A” — “B” — “A”', '"A"', 'X', true)
  assert.equal(fuzzyAll.count, 2)
  assert.equal(fuzzyAll.next, 'X — “B” — X')

  // 3. warmup() creates standby worker and posts warmup; clearWarmPool() terminates cleanly.
  MuPdfWorkerClient.warmup()
  const warm = WorkerPort.latest!
  assert.equal(MuPdfWorkerClient.hasWarmWorker, true)
  assert.equal(warm.requests[0]?.type, 'warmup')
  MuPdfWorkerClient.clearWarmPool()
  assert.equal(warm.terminated, true)
  assert.equal(MuPdfWorkerClient.hasWarmWorker, false)

  // 4. createCachedFontReader enforces bounded LRU eviction, concurrent dedup, and non-caching of failures.
  let reads = 0
  let failOnce = true
  const readFont = createCachedFontReader(async (fontId) => {
    reads += 1
    if (fontId === 'flaky' && failOnce) {
      failOnce = false
      throw new Error('transient font read failure')
    }
    return new Uint8Array(6).fill(fontId.charCodeAt(0))
  }, { maxEntries: 2, maxBytes: 12 })
  const [a1, a2] = await Promise.all([readFont('A'), readFont('A')])
  assert.equal(reads, 1, 'concurrent reads for same fontId must deduplicate')
  assert.equal(a1.byteLength, 6)
  assert.equal(a2.byteLength, 6)
  await readFont('B')
  assert.equal(reads, 2)
  assert.equal(readFont.size, 2)
  // Touch A so B is LRU, then insert C -> B evicted, A stays cached!
  await readFont('A')
  assert.equal(reads, 2)
  await readFont('C')
  assert.equal(reads, 3)
  assert.equal(readFont.size, 2)
  await readFont('A')
  assert.equal(reads, 3, 'MRU font A should still be cached')
  await readFont('B')
  assert.equal(reads, 4, 'evicted font B should re-read')
  await assert.rejects(readFont('flaky'), /transient/)
  const recovered = await readFont('flaky')
  assert.equal(recovered.byteLength, 6, 'failed font read must not be cached')

  // 5. Low/medium tier batch font preparation avoids LRU self-thrashing and post-eviction IPC reads.
  const mib = 1024 * 1024
  for (const tier of [
    { name: 'low', budget: PDF_FONT_CACHE_BUDGETS.low, byteLen: 4 * mib },
    { name: 'medium', budget: PDF_FONT_CACHE_BUDGETS.medium, byteLen: 18 * mib },
  ] as const) {
    let tierReads = 0
    const tierReader = createCachedFontReader(async (fontId) => {
      tierReads += 1
      const buf = new Uint8Array(tier.byteLen)
      buf[0] = fontId.charCodeAt(fontId.length - 1)
      return buf
    }, tier.budget)
    const tierTransfer = createWorkerFontTransfer(tierReader)
    const auxDesc = { fontId: `sys:tierAux-${tier.name}`, familyName: 'TierAux', faceIndex: 0, weight: 700, style: 'normal' as const }
    const { withWorkerBatchTextFonts } = createPdfWorkerTextFontHelpers(tierTransfer, () => [auxDesc])
    const owner = {}
    const batchRecord: PdfTextAnnotationRecord = {
      ...annotation,
      id: `tier-batch-${tier.name}`,
      font: { fontId: `sys:tierPrimary-${tier.name}`, familyName: 'TierPrimary', faceIndex: 0, weight: 400, style: 'normal' },
    }
    await withWorkerBatchTextFonts(owner, [batchRecord], async (bytesByFontId) => {
      assert.equal(bytesByFontId.size, 2)
    })
    assert.equal(tierReads, 2, `${tier.name}: cold batch edit must read each custom font once`)

    // Evict all idle frontend cache entries and repeat batch edit on same worker owner -> 0 IPC reads.
    const evicted = tierReader.evictIdle(0, Date.now() + 1)
    assert.ok(evicted >= 1)
    assert.equal(tierReader.size, 0)
    await withWorkerBatchTextFonts(owner, [batchRecord], async (bytesByFontId) => {
      assert.equal(bytesByFontId.size, 0)
    })
    assert.equal(tierReads, 2, `${tier.name}: post-idle-eviction batch edit must not re-read installed fonts`)
  }
}

async function cancelRendersAndTextLayersClearTimersAndCache(): Promise<void> {
  mock.timers.enable({ apis: ['setTimeout'] })
  let degradedEvents = 0
  const client = new MuPdfWorkerClient('cancel-timers-doc')
  const worker = WorkerPort.latest!
  client.onDegraded(() => { degradedEvents += 1 })
  try {
    const resolvedPromise = client.loadTextLayer(0, 'high')
    const resolvedReq = worker.requests.at(-1)!
    worker.reply(resolvedReq, { pageIndex: 0, lines: [{ text: 'page 0', x: 0, y: 0, width: 0.5, height: 0.1 }], paragraphs: [], images: [] })
    await resolvedPromise

    const resolvedLinksPromise = client.loadPageLinks(0, 'high')
    const resolvedLinksReq = worker.requests.at(-1)!
    worker.reply(resolvedLinksReq, [{ kind: 'internal', rect: { x: 0.1, y: 0.1, width: 0.2, height: 0.05 }, pageIndex: 1 }])
    await resolvedLinksPromise

    const canceledRender = client.render(5, 300, 0, { priority: 'high', epoch: 1 })
    const canceledLayer = client.loadTextLayer(5, 'high')
    const canceledLinks = client.loadPageLinks(5, 'high')
    client.cancelRenders({ keepPages: [20], minEpoch: 1 })
    client.cancelTextLayers({ pages: [0, 5] })
    client.cancelPageLinks({ pages: [0, 5] })

    await assert.rejects(canceledRender, (err: unknown) => (err as { code?: string })?.code === 'render-superseded')
    await assert.rejects(canceledLayer, (err: unknown) => (err as { code?: string })?.code === 'text-layer-cancelled')
    await assert.rejects(canceledLinks, (err: unknown) => (err as { code?: string })?.code === 'page-links-cancelled')

    mock.timers.tick(150_000)
    assert.equal(degradedEvents, 0, 'canceled requests must never degrade the worker')
    assert.equal(client.isDegraded, false)

    const requestCountBefore = worker.requests.length
    assert.equal((await client.loadTextLayer(0)).lines[0]?.text, 'page 0')
    assert.equal((await client.loadPageLinks(0)).length, 1)
    assert.equal(worker.requests.length, requestCountBefore, 'already-resolved text layer and page links should remain cached')

    const retryLayer = client.loadTextLayer(5, 'high')
    assert.equal(worker.requests.length, requestCountBefore + 1)
    const retryReq = worker.requests.at(-1)!
    assert.equal(retryReq.type, 'loadTextLayer')
    worker.reply(retryReq, { pageIndex: 5, lines: [{ text: 'page 5 retry', x: 0, y: 0, width: 0.5, height: 0.1 }], paragraphs: [], images: [] })
    assert.equal((await retryLayer).lines[0]?.text, 'page 5 retry')

    const retryLinks = client.loadPageLinks(5, 'high')
    assert.equal(worker.requests.length, requestCountBefore + 2)
    const retryLinksReq = worker.requests.at(-1)!
    assert.equal(retryLinksReq.type, 'loadPageLinks')
    worker.reply(retryLinksReq, [])
    assert.deepEqual(await retryLinks, [])
  } finally {
    client.dispose()
    mock.timers.reset()
  }
}

async function pdfBridgeConcurrencyAmbiguityRollbackAndRetry(): Promise<void> {
  // 1. Source guard: PdfViewer.tsx queueMutation must report user edits via
  //    deferredUserEditTrackerRef (recording immediately or deferring until agent mutation settles).
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
  const pdfViewerSource = fs.readFileSync(
    path.join(repoRoot, 'src/lightweight-office/editors/PdfViewer.tsx'),
    'utf8',
  )
  assert.match(pdfViewerSource, /import\s+\{\s*documentBridge\s*\}\s+from\s+['"]\.\.\/agent\/document-bridge['"]/)
  const queueMutationMatch = pdfViewerSource.match(/const queueMutation = useCallback\([\s\S]*?\n  \}, \[/)
  assert.ok(queueMutationMatch, 'expected queueMutation callback in PdfViewer.tsx')
  assert.match(
    queueMutationMatch[0],
    /deferredUserEditTrackerRef\.current\?\.recordUserEdit\(\)/,
    'queueMutation must record user edits via deferredUserEditTrackerRef',
  )
  assert.match(
    queueMutationMatch[0],
    /deferredUserEditTrackerRef\.current\?\.flush\(\)/,
    'queueMutation must flush deferred user edits after operation resolves',
  )

  const makeParagraph = (text: string, y = 0.1): PdfTextParagraph => ({
    x: 0.1,
    y,
    width: 0.8,
    height: 0.05,
    text,
    fontSize: 12,
    baseline: y + 0.04,
    lineHeight: 14,
    firstLineIndent: 0,
    align: 'left',
    fontMono: false,
    color: '#000000',
    lines: [{ x: 0.1, y, width: 0.8, height: 0.05, text, spans: [] }],
  })
  const makeLayer = (pageIndex: number, paragraphs: PdfTextParagraph[]): PdfTextLayer => ({
    pageIndex,
    lines: paragraphs.flatMap((p) => p.lines),
    paragraphs,
    images: [],
  })
  const makeAnnotation = (id: string, pageIndex: number, text: string): PdfTextAnnotationRecord => ({
    id,
    type: 'text',
    pageIndex,
    rect: { x: 0.1, y: 0.2, width: 0.5, height: 0.05 },
    text,
    font: { fontId: 'builtin:Helvetica', familyName: 'Helvetica', faceIndex: 0, weight: 400, style: 'normal' },
    fontSize: 12,
    underline: false,
    color: '#000000',
  })
  const fallbackFace: SystemFontFace = {
    fontId: 'builtin:Helvetica',
    familyName: 'Helvetica',
    displayName: 'Helvetica',
    faceName: 'Regular',
    faceIndex: 0,
    weight: 400,
    style: 'normal',
    stretch: 100,
    embedding: 'installable',
    subsetAllowed: true,
    outlineEmbeddingAllowed: true,
  }

  const createHarness = (config: {
    layers: PdfTextLayer[]
    annotations?: PdfTextAnnotationRecord[]
    failBodyOnCall?: number
    cancelLayerOncePage?: number
    swapClientDuringBatch?: boolean
  }) => {
    const upsertCalls: PdfTextAnnotationRecord[] = []
    const bodyCalls: Array<{ pageIndex: number; text: string }> = []
    const batchCalls: PdfBatchReplaceStep[][] = []
    let undoCalls = 0
    let cancelTriggered = false
    let annotations = [...(config.annotations ?? [])]
    const makeRes = (): PdfMutationResult => ({
      annotations: [...annotations],
      canUndo: true,
      canRedo: false,
      dirty: true,
    })
    const client = {
      async extractText() { return '' },
      async loadTextLayer(pageIndex: number) {
        if (config.cancelLayerOncePage === pageIndex && !cancelTriggered) {
          cancelTriggered = true
          throw new MuPdfClientError('text-layer-cancelled', 'Cancelled by a newer viewport')
        }
        return config.layers[pageIndex] ?? makeLayer(pageIndex, [])
      },
      invalidateTextLayer() {},
      async batchReplaceText(steps: PdfBatchReplaceStep[]) {
        batchCalls.push(steps)
        const nextAnnotations = [...annotations]
        let seenBodySteps = 0
        for (const step of steps) {
          if (step.kind === 'annotation') {
            const idx = nextAnnotations.findIndex((a) => a.id === step.annotation.id)
            if (idx >= 0) nextAnnotations[idx] = step.annotation
            else nextAnnotations.push(step.annotation)
          } else if (step.kind === 'delete') {
            const idx = nextAnnotations.findIndex((a) => a.id === step.annotationId)
            if (idx >= 0) nextAnnotations.splice(idx, 1)
          } else {
            seenBodySteps += 1
            if (config.failBodyOnCall === seenBodySteps) {
              throw new Error('simulated worker batchReplaceText failure')
            }
            nextAnnotations.push(step.annotation)
          }
        }
        annotations = nextAnnotations
        if (config.swapClientDuringBatch) {
          clientRef.current = replacementClient
          editEpochRef.current = 100
        }
        return makeRes()
      },
      async replaceBodyText(pageIndex: number, _rect: unknown, record: PdfTextAnnotationRecord) {
        bodyCalls.push({ pageIndex, text: record.text })
        annotations.push(record)
        return makeRes()
      },
      async undo() {
        undoCalls += 1
        annotations.pop()
        return makeRes()
      },
    } as unknown as MuPdfWorkerClient
    const replacementClient = { ...client } as unknown as MuPdfWorkerClient
    const clientRef = { current: client as MuPdfWorkerClient | null }
    const editEpochRef = { current: 10 }
    const options: UsePdfBridgeAdapterOptions = {
      filePath: 'sample.pdf',
      pages: config.layers.map((l) => ({ index: l.pageIndex, width: 612, height: 792 })),
      canAnnotate: true,
      clientRef,
      pagesRef: { current: config.layers.map((l) => ({ index: l.pageIndex, width: 612, height: 792 })) },
      currentPageRef: { current: 1 },
      annotationsRef: { current: annotations },
      editEpochRef,
      queuedEditsRef: { current: 0 },
      mutationQueueRef: { current: Promise.resolve() },
      bodyEditedPagesRef: { current: new Set() },
      forcedRerenderRef: { current: new Set() },
      textLayersRef: { current: new Map() },
      setTextLayerVersion: () => {},
      setRenderDispatchTick: () => {},
      applyMutationResult: (res) => {
        annotations = res.annotations.filter((r): r is PdfTextAnnotationRecord => r.type === 'text')
        options.annotationsRef.current = annotations
      },
      eligibleFontFaces: [fallbackFace],
      selectFontFace: () => fallbackFace,
      upsertText: async (_c, record) => {
        upsertCalls.push(record)
        annotations = annotations.map((a) => (a.id === record.id ? record : a))
        return makeRes()
      },
      withWorkerTextFonts: async (_o, _r, apply) => apply(undefined, undefined),
    }
    return {
      adapter: createPdfBridgeAdapter(() => options),
      batchCalls,
      upsertCalls,
      bodyCalls,
      getUndoCalls: () => undoCalls,
      getAnnotations: () => [...annotations],
      editEpochRef,
    }
  }

  // 2. Ambiguous match rejects with zero mutations when all=false.
  const ambig = createHarness({
    annotations: [makeAnnotation('a1', 0, 'Total due: $100')],
    layers: [makeLayer(0, [makeParagraph('Total due: $200')])],
  })
  const ambigRes = await ambig.adapter.replaceText!('Total due', 'Paid', false)
  assert.equal(ambigRes.success, false)
  assert.equal(ambigRes.error, 'AMBIGUOUS_MATCH')
  assert.equal(ambigRes.matchCount, 2)
  assert.equal(ambig.batchCalls.length, 0)
  assert.equal(ambig.upsertCalls.length, 0)
  assert.equal(ambig.bodyCalls.length, 0)

  // 3. Mid-batch failure aborts atomically in the worker without calling client.undo().
  const rollback = createHarness({
    annotations: [makeAnnotation('a1', 0, 'Target one')],
    layers: [
      makeLayer(0, [makeParagraph('Target two')]),
      makeLayer(1, [makeParagraph('Target three')]),
    ],
    failBodyOnCall: 2,
  })
  const rbRes = await rollback.adapter.replaceText!('Target', 'Updated', true)
  assert.equal(rbRes.success, false)
  assert.equal(rbRes.changed, false)
  assert.match(rbRes.error ?? '', /simulated worker batchReplaceText failure/)
  assert.equal(rollback.batchCalls.length, 1, 'must dispatch a single atomic batchReplaceText call')
  assert.equal(rollback.batchCalls[0]?.length, 3, 'batch must contain 1 annotation step + 2 body steps')
  assert.equal(rollback.getUndoCalls(), 0, 'worker abandonOperation handles rollback; adapter must not call client.undo()')
  assert.equal(rollback.getAnnotations()[0]?.text, 'Target one', 'failed batch must leave annotations unchanged')

  // 4. Mid-edit client swap must NOT mutate the replacement document's editEpochRef.
  const swap = createHarness({
    annotations: [makeAnnotation('a1', 0, 'Swap token')],
    layers: [makeLayer(0, [])],
    swapClientDuringBatch: true,
  })
  const swapRes = await swap.adapter.replaceText!('Swap token', 'Next', false)
  assert.equal(swapRes.success, false)
  assert.equal(swapRes.changed, false)
  assert.equal(swapRes.error, 'PDF changed during edit')
  assert.equal(swap.editEpochRef.current, 100, 'client swap during batch must not bump replacement document editEpochRef')

  // 5. Concurrent scroll cancel (text-layer-cancelled) during Phase 1 retries cleanly.
  const retry = createHarness({
    layers: [makeLayer(0, [makeParagraph('Retryable text')])],
    cancelLayerOncePage: 0,
  })
  const retryRes = await retry.adapter.replaceText!('Retryable', 'Replaced', false)
  assert.equal(retryRes.success, true)
  assert.equal(retryRes.replaced, 1)
}

async function verifyPdfBatchReplaceAndSaveQueue(): Promise<void> {
  // 1. Atomic batchReplaceText dispatch via createPdfBridgeAdapter (annotation + multi-page body + font deduplication).
  const batchCalls: PdfBatchReplaceStep[][] = []
  let singleStepCalls = 0
  let undoCalls = 0
  const appliedResults: PdfMutationResult[] = []
  const invalidatedPages: number[] = []

  const existingAnnot: PdfTextAnnotationRecord = {
    id: 'annot-1',
    type: 'text',
    pageIndex: 0,
    rect: { x: 0.1, y: 0.1, width: 0.4, height: 0.08 },
    text: 'Alpha note',
    font: { fontId: 'sys:CustomSans', familyName: 'CustomSans', faceIndex: 0, weight: 400, style: 'normal' },
    fontSize: 12,
    underline: false,
    color: '#000000',
  }

  const pageLayers = new Map<number, PdfTextLayer>([
    [0, {
      pageIndex: 0,
      lines: [],
      images: [],
      paragraphs: [{
        text: 'Page 1 Alpha paragraph',
        x: 0.1,
        y: 0.3,
        width: 0.5,
        height: 0.06,
        fontSize: 12,
        lines: [{ text: 'Page 1 Alpha paragraph', x: 0.1, y: 0.3, width: 0.5, height: 0.06 }],
      }],
    }],
    [1, {
      pageIndex: 1,
      lines: [],
      images: [],
      paragraphs: [{
        text: 'Page 2 Alpha paragraph',
        x: 0.1,
        y: 0.4,
        width: 0.5,
        height: 0.06,
        fontSize: 12,
        lines: [{ text: 'Page 2 Alpha paragraph', x: 0.1, y: 0.4, width: 0.5, height: 0.06 }],
      }],
    }],
  ])

  let failNextBatch = false
  const mockClient = {
    async extractText() { return 'Alpha' },
    async loadTextLayer(pageIndex: number) {
      return pageLayers.get(pageIndex) ?? { pageIndex, lines: [], paragraphs: [], images: [] }
    },
    invalidateTextLayer(pageIndex: number) { invalidatedPages.push(pageIndex) },
    async batchReplaceText(steps: PdfBatchReplaceStep[]): Promise<PdfMutationResult> {
      batchCalls.push(steps)
      if (failNextBatch) {
        failNextBatch = false
        throw new Error('SIMULATED_MID_BATCH_FAILURE')
      }
      return { annotations: [], canUndo: true, canRedo: false, dirty: true }
    },
    async replaceBodyText(): Promise<PdfMutationResult> {
      singleStepCalls += 1
      return { annotations: [], canUndo: true, canRedo: false, dirty: true }
    },
    async upsertText(): Promise<PdfMutationResult> {
      singleStepCalls += 1
      return { annotations: [], canUndo: true, canRedo: false, dirty: true }
    },
    async undo(): Promise<PdfMutationResult> {
      undoCalls += 1
      return { annotations: [], canUndo: false, canRedo: true, dirty: false }
    },
  }

  const mutationQueueRef = { current: Promise.resolve() }
  const clientRef = { current: mockClient as never }
  const pages = [
    { index: 0, width: 300, height: 400 },
    { index: 1, width: 300, height: 400 },
  ]
  const customFace: SystemFontFace = {
    ...PDF_BASE_FONT,
    fontId: 'sys:CustomSans',
    familyName: 'CustomSans',
    displayName: 'CustomSans',
    faceName: 'CustomSans',
    faceIndex: 0,
    weight: 400,
    style: 'normal',
  }

  const adapter = createPdfBridgeAdapter(() => ({
    filePath: '/mock/atomic.pdf',
    pages,
    canAnnotate: true,
    clientRef,
    pagesRef: { current: pages },
    currentPageRef: { current: 1 },
    annotationsRef: { current: [existingAnnot] },
    editEpochRef: { current: 0 },
    queuedEditsRef: { current: 0 },
    mutationQueueRef,
    bodyEditedPagesRef: { current: new Set<number>() },
    forcedRerenderRef: { current: new Set<number>() },
    textLayersRef: { current: new Map<number, PdfTextLayer>() },
    setTextLayerVersion: () => {},
    setRenderDispatchTick: () => {},
    applyMutationResult: (res) => { appliedResults.push(res) },
    eligibleFontFaces: [customFace, PDF_BASE_FONT],
    selectFontFace: () => customFace,
    upsertText: async () => {
      singleStepCalls += 1
      return { annotations: [], canUndo: true, canRedo: false, dirty: true }
    },
    withWorkerTextFonts: async (_owner, record, apply) => {
      const bytes = record.font.fontId.startsWith('builtin:') ? undefined : new Uint8Array([1, 2, 3, 4]).buffer
      return apply(bytes, undefined)
    },
  }))

  assert.ok(adapter.replaceText, 'PDF bridge adapter must expose replaceText')
  const batchResult = await adapter.replaceText('Alpha', 'Beta', true)
  assert.equal(batchResult.success, true)
  assert.equal(batchResult.changed, true)
  assert.equal(batchResult.replaced, 3)
  assert.deepEqual(batchResult.updatedPages, [1, 2])
  assert.equal(batchCalls.length, 1, 'replaceText(all: true) must dispatch exactly one batchReplaceText request')
  assert.equal(singleStepCalls, 0, 'replaceText(all: true) must not fall back to per-match upsertText/replaceBodyText')
  assert.equal(batchCalls[0]!.length, 3)
  assert.equal(batchCalls[0]![0]!.kind, 'annotation')
  assert.equal(batchCalls[0]![1]!.kind, 'body')
  assert.equal(batchCalls[0]![2]!.kind, 'body')
  const attachedByteSteps = batchCalls[0]!.filter((step) => step.kind !== 'delete' && step.fontData !== undefined)
  assert.equal(attachedByteSteps.length, 1, 'shared non-builtin font bytes should be attached once per batch')
  assert.equal(appliedResults.length, 1)
  assert.deepEqual(invalidatedPages.sort(), [0, 1])

  // Mid-batch rejection must NOT call client.undo() (worker abandonOperation handles rollback cleanly).
  failNextBatch = true
  const failedBatch = await adapter.replaceText('Alpha', 'Gamma', true)
  assert.equal(failedBatch.success, false)
  assert.equal(failedBatch.changed, false)
  assert.match(failedBatch.error ?? '', /SIMULATED_MID_BATCH_FAILURE/)
  assert.equal(undoCalls, 0, 'failed batchReplaceText must rely on abandonOperation rather than client.undo()')

  // 2. Real MuPDF verification: atomic multi-step batchReplaceText, savedJournalPosition checkpoint,
  //    redo-truncation reset, and mid-batch abandonOperation leaving canRedo === false.
  await initializeMuPdf()
  const buildMinimalTwoPagePdf = (): Uint8Array => {
    const doc = new mupdf.PDFDocument()
    try {
      for (let i = 0; i < 2; i += 1) {
        const page = doc.addPage([0, 0, 300, 400], 0, {}, `BT /F1 12 Tf 40 340 Td (Page ${i + 1} Alpha) Tj ET`)
        doc.insertPage(-1, page)
        page.destroy()
      }
      const buf = doc.saveToBuffer('compress=yes')
      try {
        return buf.asUint8Array().slice()
      } finally {
        buf.destroy()
      }
    } finally {
      doc.destroy()
    }
  }

  const createOpenState = (bytes: Uint8Array): OpenDocumentState => {
    const document = new mupdf.PDFDocument(bytes)
    const state: OpenDocumentState = {
      documentId: `batch-test-${crypto.randomUUID()}`,
      document,
      encrypted: false,
      authenticated: true,
      journalEnabled: false,
      savedJournalPosition: 0,
      fonts: new PdfFontLruCache(),
      fontDescriptors: new Map(),
    }
    openResult(state)
    return state
  }

  const makeAnnot = (id: string, pageIndex: number, text: string): PdfTextAnnotationRecord => ({
    id,
    type: 'text',
    pageIndex,
    rect: { x: 0.1, y: 0.15, width: 0.5, height: 0.1 },
    text,
    font: { fontId: 'builtin:Helvetica', familyName: 'Helvetica', faceIndex: 0, weight: 400, style: 'normal' },
    fontSize: 12,
    underline: false,
    color: '#000000',
  })

  const twoPagePdfBytes = buildMinimalTwoPagePdf()
  const state = createOpenState(twoPagePdfBytes)
  const seedId = crypto.randomUUID()
  const bodyId = crypto.randomUUID()
  try {
    withOperation(state, 'Seed annotation', () => {
      upsertTextAnnotation(state, makeAnnot(seedId, 0, 'Alpha seed'))
    })
    assert.equal(state.document.getJournal().position, 1)

    withOperation(state, 'Replace PDF text', () => {
      batchReplaceText(state, [
        { kind: 'annotation', annotation: makeAnnot(seedId, 0, 'Beta seed') },
        {
          kind: 'body',
          pageIndex: 1,
          redactionRect: { x: 0.1, y: 0.1, width: 0.6, height: 0.1 },
          annotation: makeAnnot(bodyId, 1, 'Page 2 Beta'),
        },
      ])
    })
    assert.equal(state.document.getJournal().position, 2, 'multi-step batchReplaceText must create one journal entry')
    const afterBatch = mutationResult(state)
    assert.equal(afterBatch.annotations.length, 2)
    assert.equal(afterBatch.dirty, true)

    state.savedJournalPosition = state.document.getJournal().position
    assert.equal(mutationResult(state).dirty, false)

    state.document.undo()
    const afterUndo = mutationResult(state)
    assert.equal(afterUndo.annotations.length, 1)
    assert.equal(afterUndo.annotations[0]?.type === 'text' ? afterUndo.annotations[0].text : '', 'Alpha seed')
    assert.equal(afterUndo.dirty, true, 'undoing past savedJournalPosition must mark document dirty')
    assert.equal(afterUndo.canRedo, true)

    state.document.redo()
    const afterRedo = mutationResult(state)
    assert.equal(afterRedo.annotations.length, 2)
    assert.equal(afterRedo.dirty, false, 'redoing back to savedJournalPosition must clear dirty')

    state.document.undo()
    withOperation(state, 'Divergent edit', () => {
      upsertTextAnnotation(state, makeAnnot(seedId, 0, 'Divergent branch'))
    })
    assert.equal(state.savedJournalPosition, null, 'truncating redo history past saved position must reset savedJournalPosition')
    assert.equal(mutationResult(state).dirty, true)
  } finally {
    for (const font of state.fonts.values()) font.destroy()
    state.document.destroy()
  }

  // Mid-batch failure triggers abandonOperation() and leaves canRedo === false.
  const rollbackState = createOpenState(twoPagePdfBytes)
  try {
    assert.throws(
      () => {
        withOperation(rollbackState, 'Replace PDF text', () => {
          batchReplaceText(rollbackState, [
            { kind: 'annotation', annotation: makeAnnot(crypto.randomUUID(), 0, 'Should be abandoned') },
            {
              kind: 'body',
              pageIndex: 99,
              redactionRect: { x: 0.1, y: 0.1, width: 0.5, height: 0.1 },
              annotation: makeAnnot(crypto.randomUUID(), 99, 'Invalid page'),
            },
          ])
        })
      },
      /out of range/,
    )
    const afterFailure = mutationResult(rollbackState)
    assert.equal(afterFailure.annotations.length, 0, 'abandoned batch must not leave partial edits')
    assert.equal(afterFailure.canUndo, false)
    assert.equal(afterFailure.canRedo, false, 'abandoned batch must leave zero entries on Redo stack')
    assert.equal(afterFailure.dirty, false)
  } finally {
    for (const font of rollbackState.fonts.values()) font.destroy()
    rollbackState.document.destroy()
  }

  // 3. Serialized save queuing: concurrent AI edit arriving during an in-place save waits behind mutationQueueRef.
  const order: string[] = []
  let releaseSaveWrite!: () => void
  const saveWriteGate = new Promise<void>((resolve) => { releaseSaveWrite = resolve })
  const sharedQueueRef = { current: Promise.resolve() }
  const queuedAdapter = createPdfBridgeAdapter(() => ({
    filePath: '/mock/queued.pdf',
    pages,
    canAnnotate: true,
    clientRef,
    pagesRef: { current: pages },
    currentPageRef: { current: 1 },
    annotationsRef: { current: [] },
    editEpochRef: { current: 0 },
    queuedEditsRef: { current: 0 },
    mutationQueueRef: sharedQueueRef,
    bodyEditedPagesRef: { current: new Set<number>() },
    forcedRerenderRef: { current: new Set<number>() },
    textLayersRef: { current: new Map<number, PdfTextLayer>() },
    setTextLayerVersion: () => {},
    setRenderDispatchTick: () => {},
    applyMutationResult: () => {},
    eligibleFontFaces: [PDF_BASE_FONT],
    selectFontFace: () => PDF_BASE_FONT,
    upsertText: async () => {
      order.push('ai:insert')
      return { annotations: [], canUndo: true, canRedo: false, dirty: true }
    },
    withWorkerTextFonts: async (_owner, _record, apply) => apply(undefined, undefined),
  }))

  const savePromise = enqueuePdfSaveStep(sharedQueueRef, async () => {
    order.push('save:start')
    await saveWriteGate
    order.push('save:end')
    return { saved: true }
  })
  const concurrentAiPromise = queuedAdapter.insertText!('Concurrent AI note', 'end')

  await Promise.resolve()
  await Promise.resolve()
  assert.deepEqual(order, ['save:start'])

  releaseSaveWrite()
  const [saveOutcome, aiOutcome] = await Promise.all([savePromise, concurrentAiPromise])
  assert.deepEqual(saveOutcome, { saved: true })
  assert.equal(aiOutcome.success, true)
  assert.deepEqual(order, ['save:start', 'save:end', 'ai:insert'])
}

async function verifyPdfBatchFontRetryAndEmptyDelete(): Promise<void> {
  const customFaceA: SystemFontFace = {
    ...PDF_BASE_FONT, fontId: 'sys:CustomA', familyName: 'CustomA', displayName: 'CustomA', faceName: 'CustomA',
  }
  const customFaceB: SystemFontFace = {
    ...PDF_BASE_FONT, fontId: 'sys:CustomB', familyName: 'CustomB', displayName: 'CustomB', faceName: 'CustomB',
  }
  const auxFaceBold: SystemFontFace = {
    ...PDF_BASE_FONT, fontId: 'sys:CustomAuxBold', familyName: 'CustomAuxBold', displayName: 'CustomAuxBold', faceName: 'CustomAuxBold', weight: 700,
  }
  const transferBatchSteps = (steps: PdfBatchReplaceStep[]): PdfBatchReplaceStep[] => {
    const seen = new Set<ArrayBuffer>()
    const transfer: Transferable[] = []
    for (const step of steps) {
      if (step.kind === 'delete') continue
      if (step.fontData && !seen.has(step.fontData)) { seen.add(step.fontData); transfer.push(step.fontData) }
      if (step.auxFonts) {
        for (const aux of step.auxFonts) {
          if (aux.data && !seen.has(aux.data)) { seen.add(aux.data); transfer.push(aux.data) }
        }
      }
    }
    return structuredClone(steps, { transfer })
  }

  // Case A: Empty-string body deletion must NOT mark custom font installed.
  {
    const workerInstalled = new Set<string>()
    const dispatchedBatches: PdfBatchReplaceStep[][] = []
    const fontTransfer = createWorkerFontTransfer(async (fontId) => Uint8Array.from([fontId.length, 1, 2, 3]))
    const fontHelpers = createPdfWorkerTextFontHelpers(fontTransfer, () => [])
    const pageLayers = new Map<number, PdfTextLayer>([[0, {
      pageIndex: 0, lines: [], images: [],
      paragraphs: [
        { text: 'DELETE_ME', x: 0.1, y: 0.2, width: 0.4, height: 0.05, fontSize: 12, fontFamily: 'CustomA', lines: [{ text: 'DELETE_ME', x: 0.1, y: 0.2, width: 0.4, height: 0.05 }] },
        { text: 'KEEP_AND_REPLACE', x: 0.1, y: 0.4, width: 0.5, height: 0.05, fontSize: 12, fontFamily: 'CustomA', lines: [{ text: 'KEEP_AND_REPLACE', x: 0.1, y: 0.4, width: 0.5, height: 0.05 }] },
      ],
    }]])
    const mockClient = {
      async extractText() { return 'DELETE_ME\nKEEP_AND_REPLACE' },
      async loadTextLayer(pageIndex: number) { return pageLayers.get(pageIndex) ?? { pageIndex, lines: [], paragraphs: [], images: [] } },
      invalidateTextLayer() {},
      async batchReplaceText(steps: PdfBatchReplaceStep[]): Promise<PdfMutationResult> {
        const cloned = transferBatchSteps(steps)
        dispatchedBatches.push(cloned)
        for (const step of cloned) {
          if (step.kind === 'delete' || (step.kind === 'body' && step.annotation.text.length === 0)) continue
          const fontId = step.annotation.font.fontId
          if (!fontId.startsWith('builtin:')) {
            if (step.fontData) workerInstalled.add(fontId)
            else if (!workerInstalled.has(fontId)) throw new PdfWorkerError('font-data-required', `Font ${fontId} not installed`)
          }
        }
        return { annotations: [], canUndo: true, canRedo: false, dirty: true }
      },
      async undo(): Promise<PdfMutationResult> { return { annotations: [], canUndo: false, canRedo: true, dirty: false } },
    }
    const pages = [{ index: 0, width: 300, height: 400 }]
    const adapter = createPdfBridgeAdapter(() => ({
      filePath: '/mock/empty-delete.pdf', pages, canAnnotate: true,
      clientRef: { current: mockClient as never }, pagesRef: { current: pages }, currentPageRef: { current: 1 },
      annotationsRef: { current: [] }, editEpochRef: { current: 0 }, queuedEditsRef: { current: 0 },
      mutationQueueRef: { current: Promise.resolve() }, bodyEditedPagesRef: { current: new Set<number>() },
      forcedRerenderRef: { current: new Set<number>() }, textLayersRef: { current: new Map<number, PdfTextLayer>() },
      setTextLayerVersion: () => {}, setRenderDispatchTick: () => {}, applyMutationResult: () => {},
      eligibleFontFaces: [customFaceA, PDF_BASE_FONT], selectFontFace: () => customFaceA,
      upsertText: async () => ({ annotations: [], canUndo: true, canRedo: false, dirty: true }),
      withWorkerTextFonts: fontHelpers.withWorkerTextFonts,
      withWorkerBatchTextFonts: fontHelpers.withWorkerBatchTextFonts,
    }))
    const deleteRes = await adapter.replaceText!('DELETE_ME', '', false)
    assert.equal(deleteRes.success, true)
    assert.equal(workerInstalled.has('sys:CustomA'), false)
    const replaceRes = await adapter.replaceText!('KEEP_AND_REPLACE', 'UPDATED_TEXT', false)
    assert.equal(replaceRes.success, true)
    assert.equal(dispatchedBatches.length, 2)
  }

  // Case B & C: Primary batch path + legacy fallback retry cleanly on font-data-required without duplicating steps.
  for (const useBatchHelper of [true, false]) {
    const workerInstalled = new Set<string>()
    const dispatchedBatches: PdfBatchReplaceStep[][] = []
    let fontReadCount = 0
    const fontTransfer = createWorkerFontTransfer(async (fontId) => {
      fontReadCount += 1
      return Uint8Array.from([fontId.length, fontReadCount, 5, 6])
    })
    const fontHelpers = createPdfWorkerTextFontHelpers(fontTransfer, (record) => (
      record.id === 'annot-batch-retry'
        ? [{ fontId: auxFaceBold.fontId, familyName: auxFaceBold.familyName, faceIndex: 0, weight: 700, style: 'normal' }]
        : []
    ))
    const existingAnnot: PdfTextAnnotationRecord = {
      id: 'annot-batch-retry', type: 'text', pageIndex: 0,
      rect: { x: 0.1, y: 0.1, width: 0.4, height: 0.08 }, text: 'BatchTarget note',
      font: { fontId: 'sys:CustomA', familyName: 'CustomA', faceIndex: 0, weight: 400, style: 'normal' },
      fontSize: 12, underline: false, color: '#000000',
    }
    const pageLayers = new Map<number, PdfTextLayer>([[0, {
      pageIndex: 0, lines: [], images: [],
      paragraphs: [{
        text: 'BatchTarget body', x: 0.1, y: 0.3, width: 0.5, height: 0.06, fontSize: 12, fontFamily: 'CustomB',
        lines: [{ text: 'BatchTarget body', x: 0.1, y: 0.3, width: 0.5, height: 0.06 }],
      }],
    }]])
    const mockClient = {
      async extractText() { return 'BatchTarget note\nBatchTarget body' },
      async loadTextLayer(pageIndex: number) { return pageLayers.get(pageIndex) ?? { pageIndex, lines: [], paragraphs: [], images: [] } },
      invalidateTextLayer() {},
      async batchReplaceText(steps: PdfBatchReplaceStep[]): Promise<PdfMutationResult> {
        const cloned = transferBatchSteps(steps)
        dispatchedBatches.push(cloned)
        for (const step of cloned) {
          if (step.kind === 'delete' || (step.kind === 'body' && step.annotation.text.length === 0)) continue
          const fontId = step.annotation.font.fontId
          if (!fontId.startsWith('builtin:')) {
            if (step.fontData) workerInstalled.add(fontId)
            else if (!workerInstalled.has(fontId)) throw new PdfWorkerError('font-data-required', `Font ${fontId} evicted`)
          }
          if (step.auxFonts) {
            for (const aux of step.auxFonts) {
              if (!aux.descriptor.fontId.startsWith('builtin:')) {
                if (aux.data) workerInstalled.add(aux.descriptor.fontId)
                else if (!workerInstalled.has(aux.descriptor.fontId)) throw new PdfWorkerError('font-data-required', `Aux ${aux.descriptor.fontId} evicted`)
              }
            }
          }
        }
        return { annotations: [], canUndo: true, canRedo: false, dirty: true }
      },
      async undo(): Promise<PdfMutationResult> { return { annotations: [], canUndo: false, canRedo: true, dirty: false } },
    }
    await fontTransfer.withFonts(mockClient, ['sys:CustomA'], async () => {})
    workerInstalled.clear()
    const editEpochRef = { current: 5 }
    const pages = [{ index: 0, width: 300, height: 400 }]
    const adapter = createPdfBridgeAdapter(() => ({
      filePath: '/mock/batch-retry.pdf', pages, canAnnotate: true,
      clientRef: { current: mockClient as never }, pagesRef: { current: pages }, currentPageRef: { current: 1 },
      annotationsRef: { current: [existingAnnot] }, editEpochRef, queuedEditsRef: { current: 0 },
      mutationQueueRef: { current: Promise.resolve() }, bodyEditedPagesRef: { current: new Set<number>() },
      forcedRerenderRef: { current: new Set<number>() }, textLayersRef: { current: new Map<number, PdfTextLayer>() },
      setTextLayerVersion: () => {}, setRenderDispatchTick: () => {}, applyMutationResult: () => {},
      eligibleFontFaces: [customFaceB, customFaceA, auxFaceBold, PDF_BASE_FONT], selectFontFace: () => customFaceB,
      upsertText: async () => ({ annotations: [], canUndo: true, canRedo: false, dirty: true }),
      withWorkerTextFonts: fontHelpers.withWorkerTextFonts,
      ...(useBatchHelper ? { withWorkerBatchTextFonts: fontHelpers.withWorkerBatchTextFonts } : {}),
    }))
    const retryRes = await adapter.replaceText!('BatchTarget', 'UpdatedBatch', true)
    assert.equal(retryRes.success, true, `retry failed: ${retryRes.error}`)
    assert.equal(editEpochRef.current, 6, 'editEpochRef must increment once per logical batch even on retry')
    assert.equal(dispatchedBatches.length, 2, 'must dispatch initial attempt + 1 clean retry')
    assert.equal(dispatchedBatches[0]!.length, 2)
    assert.equal(dispatchedBatches[1]!.length, 2)
  }
}

async function ephemeralSaveWorkerFallbackAndTelemetry(): Promise<void> {
  MuPdfWorkerClient.clearWarmPool()
  MuPdfWorkerClient.configureWarmPoolLimits(null)
  MuPdfWorkerClient.configureEphemeralSaveThreshold(0)
  const originalWorker = globalThis.Worker
  try {
    // 1. Happy path: live worker returns needsOptimization=true, client spawns ephemeral
    //    worker, transfers optimizeSavedPdf, terminates ephemeral worker, and records telemetry.
    const client = MuPdfWorkerClient.acquire('ephemeral-happy')
    const liveWorker = WorkerPort.latest!
    const rawData = new TextEncoder().encode('%PDF-1.7\nraw-unoptimized').buffer
    const optData = new TextEncoder().encode('%PDF-1.7\nsubsetted-dedup').buffer
    const savePromise = client.save()
    const saveReq = liveWorker.requestAt(0)
    assert.equal(saveReq.type, 'save')
    assert.equal(saveReq.ephemeralThresholdBytes, 0)
    liveWorker.respond({
      requestId: saveReq.requestId,
      documentId: saveReq.documentId,
      ok: true,
      result: { data: rawData, needsOptimization: true },
      telemetry: { wasmMemoryBytes: 50 * 1024 * 1024, shrinkStoreCalls: 6 },
    })
    await new Promise((resolve) => realTimeout(resolve, 0))
    const ephemeralWorker = WorkerPort.latest!
    assert.notEqual(ephemeralWorker, liveWorker, 'expected a fresh ephemeral worker to be spawned')
    const optReq = ephemeralWorker.requestAt(0)
    assert.equal(optReq.type, 'optimizeSavedPdf')
    ephemeralWorker.reply(optReq, { data: optData })
    const saved = await deadline(savePromise, 'ephemeral happy-path save')
    assert.equal(new TextDecoder().decode(saved.data), '%PDF-1.7\nsubsetted-dedup')
    assert.equal(saved.needsOptimization, undefined)
    assert.equal(ephemeralWorker.terminated, true, 'ephemeral worker must terminate immediately on success')
    assert.equal(liveWorker.terminated, false, 'live worker must stay alive after ephemeral save')
    assert.equal(client.memoryStats.lastSaveWasmMemoryBytes, 50 * 1024 * 1024)
    assert.equal(client.memoryStats.wasmMemoryBytes, 50 * 1024 * 1024)
    assert.equal(client.exceedsWarmCap, false)
    client.dispose()
    assert.equal(MuPdfWorkerClient.hasWarmWorker, true, 'sub-cap worker recycles into warm pool')
    MuPdfWorkerClient.clearWarmPool()

    // 2. Ephemeral worker crash -> terminates ephemeral worker and falls back to staged in-worker save.
    const crashClient = new MuPdfWorkerClient('ephemeral-crash-fallback')
    const crashLive = WorkerPort.latest!
    try {
      const crashSave = crashClient.save()
      const firstReq = crashLive.requestAt(0)
      assert.equal(firstReq.type, 'save')
      crashLive.reply(firstReq, { data: pdfBytes(), needsOptimization: true })
      await new Promise((resolve) => realTimeout(resolve, 0))
      const doomedEphemeral = WorkerPort.latest!
      assert.notEqual(doomedEphemeral, crashLive)
      doomedEphemeral.dispatchEvent(new Event('error'))
      await new Promise((resolve) => realTimeout(resolve, 0))
      assert.equal(doomedEphemeral.terminated, true, 'crashed ephemeral worker must terminate')
      const fallbackReq = crashLive.requestAt(1)
      assert.equal(fallbackReq.type, 'save')
      assert.equal(fallbackReq.ephemeralThresholdBytes, undefined, 'fallback save must run in-worker without threshold')
      const fallbackData = new TextEncoder().encode('%PDF-1.7\nfallback-in-worker').buffer
      crashLive.reply(fallbackReq, { data: fallbackData })
      const res = await deadline(crashSave, 'ephemeral crash fallback')
      assert.equal(new TextDecoder().decode(res.data), '%PDF-1.7\nfallback-in-worker')
    } finally {
      crashClient.dispose()
    }

    // 3. font-subset-failed falls back to safe skipSubsetting save; pdf-too-large still propagates.
    {
      const subsetClient = new MuPdfWorkerClient('ephemeral-err-font-subset-failed')
      const subsetLive = WorkerPort.latest!
      try {
        const subsetSave = subsetClient.save()
        subsetLive.reply(subsetLive.requestAt(0), { data: pdfBytes(), needsOptimization: true })
        await new Promise((resolve) => realTimeout(resolve, 0))
        const errEphemeral = WorkerPort.latest!
        const optReq = errEphemeral.requestAt(0)
        errEphemeral.respond({
          requestId: optReq.requestId,
          documentId: optReq.documentId,
          ok: false,
          error: { code: 'font-subset-failed', message: 'simulated font-subset-failed' },
        })
        await new Promise((resolve) => realTimeout(resolve, 0))
        const fallbackReq = subsetLive.requestAt(1)
        assert.equal(fallbackReq.type, 'save')
        assert.equal(fallbackReq.skipSubsetting, true)
        subsetLive.reply(fallbackReq, { data: pdfBytes() })
        const saved = await deadline(subsetSave, 'ephemeral font-subset-failed fallback')
        assert.equal(saved.data.byteLength > 0, true)
        assert.equal(errEphemeral.terminated, true)
      } finally {
        subsetClient.dispose()
      }
    }
    for (const code of ['pdf-too-large'] as const) {
      const errClient = new MuPdfWorkerClient(`ephemeral-err-${code}`)
      const errLive = WorkerPort.latest!
      try {
        const errSave = assert.rejects(errClient.save(), matchesCode(code))
        errLive.reply(errLive.requestAt(0), { data: pdfBytes(), needsOptimization: true })
        await new Promise((resolve) => realTimeout(resolve, 0))
        const errEphemeral = WorkerPort.latest!
        const optReq = errEphemeral.requestAt(0)
        errEphemeral.respond({
          requestId: optReq.requestId,
          documentId: optReq.documentId,
          ok: false,
          error: { code, message: `simulated ${code}` },
        })
        await deadline(errSave, `ephemeral ${code} propagation`)
        assert.equal(errEphemeral.terminated, true, `ephemeral worker must terminate on ${code}`)
        assert.equal(errLive.requests.length, 1, `${code} must not trigger fallback retry`)
      } finally {
        errClient.dispose()
      }
    }

    // 4. Spawn failure (new Worker throws) falls back to staged in-worker save cleanly.
    const spawnClient = new MuPdfWorkerClient('ephemeral-spawn-throw')
    const spawnLive = WorkerPort.latest!
    try {
      Object.defineProperty(globalThis, 'Worker', {
        value: class ThrowingWorker {
          constructor() {
            throw new Error('simulated worker spawn failure')
          }
        },
        configurable: true,
      })
      const spawnSave = spawnClient.save()
      spawnLive.reply(spawnLive.requestAt(0), { data: pdfBytes(), needsOptimization: true })
      await new Promise((resolve) => realTimeout(resolve, 0))
      const fallbackReq = spawnLive.requestAt(1)
      assert.equal(fallbackReq.type, 'save')
      assert.equal(fallbackReq.ephemeralThresholdBytes, undefined)
      const fallbackBytes = new TextEncoder().encode('%PDF-1.7\nspawn-fallback').buffer
      spawnLive.reply(fallbackReq, { data: fallbackBytes })
      const res = await deadline(spawnSave, 'spawn failure fallback')
      assert.equal(new TextDecoder().decode(res.data), '%PDF-1.7\nspawn-fallback')
    } finally {
      Object.defineProperty(globalThis, 'Worker', { value: originalWorker, configurable: true })
      spawnClient.dispose()
    }

    // 5. Disposing client mid-ephemeral-save immediately terminates ephemeral worker.
    const disposeClient = new MuPdfWorkerClient('ephemeral-dispose-mid-save')
    const disposeLive = WorkerPort.latest!
    const disposeSave = assert.rejects(disposeClient.save(), matchesCode('pdf-worker-closed'))
    disposeLive.reply(disposeLive.requestAt(0), { data: pdfBytes(), needsOptimization: true })
    await new Promise((resolve) => realTimeout(resolve, 0))
    const inFlightEphemeral = WorkerPort.latest!
    assert.notEqual(inFlightEphemeral, disposeLive)
    assert.equal(inFlightEphemeral.terminated, false)
    disposeClient.dispose()
    await deadline(disposeSave, 'dispose mid-ephemeral-save')
    assert.equal(inFlightEphemeral.terminated, true, 'dispose() must terminate in-flight ephemeral save worker')

    // 6. Post-save wasmMemoryBytes telemetry enforces exceedsWarmWorkerCap on dispose() even after save failure.
    MuPdfWorkerClient.clearWarmPool()
    MuPdfWorkerClient.configureWarmPoolLimits({ maxWasmBytes: 64 * 1024 * 1024 })
    const capClient = MuPdfWorkerClient.acquire('post-save-cap')
    const capLive = WorkerPort.latest!
    const openReqPromise = capClient.open(pdfBytes())
    capLive.respond({
      requestId: capLive.requestAt(0).requestId,
      documentId: capClient.documentId,
      ok: true,
      result: openedResult(),
      telemetry: { wasmMemoryBytes: 44 * 1024 * 1024, shrinkStoreCalls: 1 },
    })
    await openReqPromise
    assert.equal(capClient.exceedsWarmCap, false)
    const failedSave = assert.rejects(capClient.save(), matchesCode('save-failed'))
    const capSaveReq = capLive.requestAt(1)
    capLive.respond({
      requestId: capSaveReq.requestId,
      documentId: capClient.documentId,
      ok: false,
      error: { code: 'save-failed', message: 'simulated post-ratchet failure' },
      telemetry: { wasmMemoryBytes: 72 * 1024 * 1024, shrinkStoreCalls: 3 },
    })
    await failedSave
    assert.equal(capClient.memoryStats.lastSaveWasmMemoryBytes, 72 * 1024 * 1024)
    assert.equal(capClient.exceedsWarmCap, true)
    capClient.dispose()
    assert.equal(capLive.terminated, true, 'worker exceeding maxWasmBytes after save must terminate on dispose')
    assert.equal(MuPdfWorkerClient.hasWarmWorker, false)
  } finally {
    Object.defineProperty(globalThis, 'Worker', { value: originalWorker, configurable: true })
    MuPdfWorkerClient.configureEphemeralSaveThreshold(null)
    MuPdfWorkerClient.configureWarmPoolLimits(null)
    MuPdfWorkerClient.clearWarmPool()
  }
}

async function ephemeralExtractPagesWorkerLifecycleAndDispose(): Promise<void> {
  MuPdfWorkerClient.clearWarmPool()
  MuPdfWorkerClient.configureWarmPoolLimits(null)
  MuPdfWorkerClient.configureEphemeralSaveThreshold(0)
  const originalWorker = globalThis.Worker
  try {
    // 1. Small/in-worker path: when live worker does not set needsEphemeralExtract, no ephemeral worker spawns.
    const smallClient = new MuPdfWorkerClient('ephemeral-extract-small')
    const smallLive = WorkerPort.latest!
    try {
      const smallPromise = smallClient.extractPages([0])
      const smallReq = smallLive.requestAt(0)
      assert.equal(smallReq.type, 'extractPages')
      assert.deepEqual(smallReq.pageIndices, [0])
      assert.equal(smallReq.ephemeralThresholdBytes, 0)
      const directData = new TextEncoder().encode('%PDF-1.7\ndirect-extract').buffer
      smallLive.reply(smallReq, { data: directData })
      const smallRes = await deadline(smallPromise, 'small in-worker extractPages')
      assert.equal(new TextDecoder().decode(smallRes.data), '%PDF-1.7\ndirect-extract')
      assert.equal(WorkerPort.latest, smallLive, 'small extractPages must not spawn an ephemeral worker')
    } finally {
      smallClient.dispose()
    }

    // 2. Large document happy path: spawns ephemeral worker with extractPagesFromBuffer and terminates immediately.
    const happyClient = new MuPdfWorkerClient('ephemeral-extract-happy')
    const happyLive = WorkerPort.latest!
    try {
      const snapshotData = new TextEncoder().encode('%PDF-1.7\nfull-snapshot').buffer
      const extractedData = new TextEncoder().encode('%PDF-1.7\nextracted-subset').buffer
      const extractPromise = happyClient.extractPages([0, 2])
      const extractReq = happyLive.requestAt(0)
      assert.equal(extractReq.type, 'extractPages')
      assert.deepEqual(extractReq.pageIndices, [0, 2])
      happyLive.reply(extractReq, { data: snapshotData, needsEphemeralExtract: true })
      await new Promise((resolve) => realTimeout(resolve, 0))
      const ephemeralWorker = WorkerPort.latest!
      assert.notEqual(ephemeralWorker, happyLive, 'large extractPages must spawn an ephemeral worker')
      const ephReq = ephemeralWorker.requestAt(0)
      assert.equal(ephReq.type, 'extractPagesFromBuffer')
      assert.deepEqual(ephReq.pageIndices, [0, 2])
      assert.equal(ephReq.encrypted, undefined)
      assert.equal(ephReq.password, undefined)
      ephemeralWorker.reply(ephReq, { data: extractedData })
      const result = await deadline(extractPromise, 'ephemeral happy-path extractPages')
      assert.equal(new TextDecoder().decode(result.data), '%PDF-1.7\nextracted-subset')
      assert.equal(result.needsEphemeralExtract, undefined)
      assert.equal(ephemeralWorker.terminated, true, 'ephemeral extract worker must terminate immediately on success')
      assert.equal(happyLive.terminated, false, 'resident worker must stay alive after ephemeral extract')
    } finally {
      happyClient.dispose()
    }

    // 3. Encrypted document forwards encrypted=true and unlocked password to ephemeral worker.
    const encClient = new MuPdfWorkerClient('ephemeral-extract-encrypted')
    const encLive = WorkerPort.latest!
    const secretToken = crypto.randomUUID()
    try {
      const openPromise = encClient.open(pdfBytes())
      encLive.reply(encLive.requestAt(0), {
        ...openedResult(),
        encrypted: true,
        needsPassword: true,
        canAnnotate: false,
        pages: [],
      })
      await deadline(openPromise, 'open encrypted doc for extract')
      const authPromise = encClient.authenticate(secretToken)
      encLive.reply(encLive.requestAt(1), {
        authenticated: true,
        document: { ...openedResult(), encrypted: true, needsPassword: false },
      })
      await deadline(authPromise, 'authenticate encrypted doc for extract')

      const encExtractPromise = encClient.extractPages([0])
      const encReq = encLive.requestAt(2)
      assert.equal(encReq.type, 'extractPages')
      encLive.reply(encReq, { data: pdfBytes(), needsEphemeralExtract: true, encrypted: true })
      await new Promise((resolve) => realTimeout(resolve, 0))
      const encEphemeral = WorkerPort.latest!
      assert.notEqual(encEphemeral, encLive)
      const encEphReq = encEphemeral.requestAt(0)
      assert.equal(encEphReq.type, 'extractPagesFromBuffer')
      assert.equal(encEphReq.encrypted, true)
      assert.equal(encEphReq.password, secretToken)
      const encOut = new TextEncoder().encode('%PDF-1.7\nencrypted-extracted').buffer
      encEphemeral.reply(encEphReq, { data: encOut })
      const encResult = await deadline(encExtractPromise, 'encrypted ephemeral extractPages')
      assert.equal(new TextDecoder().decode(encResult.data), '%PDF-1.7\nencrypted-extracted')
      assert.equal(encEphemeral.terminated, true, 'encrypted ephemeral extract worker must terminate immediately')
    } finally {
      encClient.dispose()
    }

    // 4. Ephemeral worker crash falls back to in-worker extractPages without threshold.
    const crashClient = new MuPdfWorkerClient('ephemeral-extract-crash-fallback')
    const crashLive = WorkerPort.latest!
    try {
      const crashExtract = crashClient.extractPages([1])
      crashLive.reply(crashLive.requestAt(0), { data: pdfBytes(), needsEphemeralExtract: true })
      await new Promise((resolve) => realTimeout(resolve, 0))
      const doomedEphemeral = WorkerPort.latest!
      assert.notEqual(doomedEphemeral, crashLive)
      doomedEphemeral.dispatchEvent(new Event('error'))
      await new Promise((resolve) => realTimeout(resolve, 0))
      assert.equal(doomedEphemeral.terminated, true, 'crashed ephemeral extract worker must terminate')
      const fallbackReq = crashLive.requestAt(1)
      assert.equal(fallbackReq.type, 'extractPages')
      assert.deepEqual(fallbackReq.pageIndices, [1])
      assert.equal(fallbackReq.ephemeralThresholdBytes, undefined, 'fallback extract must omit threshold')
      const fallbackData = new TextEncoder().encode('%PDF-1.7\nfallback-extract').buffer
      crashLive.reply(fallbackReq, { data: fallbackData })
      const res = await deadline(crashExtract, 'ephemeral extract crash fallback')
      assert.equal(new TextDecoder().decode(res.data), '%PDF-1.7\nfallback-extract')
    } finally {
      crashClient.dispose()
    }

    // 5. Deterministic PDF errors propagate without fallback retry and terminate ephemeral worker.
    for (const code of ['pdf-too-large', 'copy-not-permitted', 'password-required'] as const) {
      const errClient = new MuPdfWorkerClient(`ephemeral-extract-err-${code}`)
      const errLive = workerFor(errClient)
      try {
        const errExtract = assert.rejects(errClient.extractPages([0]), matchesCode(code))
        errLive.reply(errLive.requestAt(0), { data: pdfBytes(), needsEphemeralExtract: true })
        await new Promise((resolve) => realTimeout(resolve, 0))
        const errEphemeral: WorkerPort = WorkerPort.latest!
        const ephReq = errEphemeral.requestAt(0)
        errEphemeral.respond({
          requestId: ephReq.requestId,
          documentId: ephReq.documentId,
          ok: false,
          error: { code, message: `simulated ${code}` },
        })
        await deadline(errExtract, `ephemeral extract ${code} propagation`)
        assert.equal(errEphemeral.terminated, true, `ephemeral extract worker must terminate on ${code}`)
        assert.equal(errLive.requests.length, 1, `${code} must not trigger fallback retry`)
      } finally {
        errClient.dispose()
      }
    }

    // 6. Disposing client mid-ephemeral-extract synchronously aborts and terminates ephemeral worker.
    const disposeClient = new MuPdfWorkerClient('ephemeral-extract-dispose')
    const disposeLive = WorkerPort.latest!
    const disposeExtract = assert.rejects(disposeClient.extractPages([0, 1]), matchesCode('pdf-worker-closed'))
    disposeLive.reply(disposeLive.requestAt(0), { data: pdfBytes(), needsEphemeralExtract: true })
    await new Promise((resolve) => realTimeout(resolve, 0))
    const inFlightEphemeral = WorkerPort.latest!
    assert.notEqual(inFlightEphemeral, disposeLive)
    assert.equal(inFlightEphemeral.terminated, false)
    disposeClient.dispose()
    assert.equal(inFlightEphemeral.terminated, true, 'dispose() must synchronously terminate in-flight ephemeral extract worker')
    await deadline(disposeExtract, 'dispose mid-ephemeral-extract')
    assert.equal(disposeLive.requests.length, 1, 'disposed client must not issue fallback extractPages')
  } finally {
    Object.defineProperty(globalThis, 'Worker', { value: originalWorker, configurable: true })
    MuPdfWorkerClient.configureEphemeralSaveThreshold(null)
    MuPdfWorkerClient.configureWarmPoolLimits(null)
    MuPdfWorkerClient.clearWarmPool()
  }
}

async function warmPoolDrainsLateBitmapsAndRecoveryClearsTextLayerCache(): Promise<void> {
  // Case B: cancelRenders + immediate dispose() parks healthy worker; warm pool must drain late ImageBitmap
  // responses and detach the idle listener once the worker is re-acquired.
  MuPdfWorkerClient.clearWarmPool()
  MuPdfWorkerClient.configureWarmPoolLimits(null)
  const originalImageBitmap = Object.getOwnPropertyDescriptor(globalThis, 'ImageBitmap')
  class FakeImageBitmap {
    closed = 0
    constructor(readonly width: number, readonly height: number) {}
    close(): void {
      this.closed += 1
    }
  }
  Object.defineProperty(globalThis, 'ImageBitmap', { value: FakeImageBitmap, configurable: true })
  try {
    const firstClient = MuPdfWorkerClient.acquire('warm-drain-doc-1')
    const sharedWorker = WorkerPort.latest!
    const canceledRender = assert.rejects(firstClient.render(0, 120, 0), matchesCode('render-superseded'))
    const canceledReq = sharedWorker.requestAt(0)
    assert.equal(canceledReq.type, 'render')
    const canceledLinks = assert.rejects(firstClient.loadPageLinks(0, 'high'), matchesCode('page-links-cancelled'))
    firstClient.cancelRenders({ keepPages: [5] })
    firstClient.cancelPageLinks()
    await canceledRender
    await canceledLinks
    firstClient.dispose()
    assert.equal(sharedWorker.terminated, false, 'pooled healthy worker should enter warm pool')
    assert.equal(MuPdfWorkerClient.hasWarmWorker, true, 'warm pool should hold the recycled worker')

    // Deliver a late render response while the worker is parked idle in the warm pool.
    const lateBitmap = new FakeImageBitmap(16, 16)
    sharedWorker.reply(canceledReq, { pageIndex: 0, width: 16, height: 16, bitmap: lateBitmap })
    assert.equal(lateBitmap.closed, 1, 'warm pool idle listener must close late in-flight ImageBitmap once')

    // Re-acquire the warm worker: idle listener must be detached so active bitmaps stay open.
    const secondClient = MuPdfWorkerClient.acquire('warm-drain-doc-2')
    try {
      const activeRender = secondClient.render(0, 120, 0)
      const activeReq = sharedWorker.requests[sharedWorker.requests.length - 1]
      assert.ok(activeReq && activeReq.type === 'render')
      const activeBitmap = new FakeImageBitmap(32, 32)
      sharedWorker.reply(activeReq, { pageIndex: 0, width: 32, height: 32, bitmap: activeBitmap })
      const rendered = await deadline(activeRender, 'reacquired warm worker render')
      assert.equal(rendered.bitmap, activeBitmap as unknown as ImageBitmap)
      assert.equal(activeBitmap.closed, 0, 'active session ImageBitmap must not be closed by detached idle listener')
    } finally {
      secondClient.dispose()
    }
  } finally {
    MuPdfWorkerClient.clearWarmPool()
    if (originalImageBitmap) Object.defineProperty(globalThis, 'ImageBitmap', originalImageBitmap)
    else Reflect.deleteProperty(globalThis, 'ImageBitmap')
  }

  // Case C: Recovering from a timeout (and receiving late mutations) must clear textLayerCache
  // before recovery listeners fire so subsequent loadTextLayer issues a fresh worker request.
  const recoveryClient = new MuPdfWorkerClient('timeout-recovery-text-cache')
  const recoveryWorker = workerFor(recoveryClient)
  mock.timers.enable({ apis: ['setTimeout'] })
  try {
    const initialLayerPromise = recoveryClient.loadTextLayer(0)
    const initialLayerReq = recoveryWorker.requestAt(0)
    assert.equal(initialLayerReq.type, 'loadTextLayer')
    recoveryWorker.reply(initialLayerReq, textLayer(0, 'stale cached text'))
    assert.equal((await initialLayerPromise).lines[0]?.text, 'stale cached text')
    assert.equal(recoveryClient.loadTextLayer(0), initialLayerPromise, 'textLayerCache should hit before timeout')
    assert.equal(recoveryWorker.requests.length, 1)

    let requestCountInRecoveredCallback = -1
    const refreshedInRecoveredCallback: { promise?: Promise<PdfTextLayer> } = {}
    recoveryClient.onRecovered(() => {
      refreshedInRecoveredCallback.promise = recoveryClient.loadTextLayer(0)
      requestCountInRecoveredCallback = recoveryWorker.requests.length
    })

    const timedOutMutation = assert.rejects(recoveryClient.upsertText(annotation), matchesCode('request-timeout'))
    const mutationReq = recoveryWorker.requestAt(1)
    assert.equal(mutationReq.type, 'upsertText')
    mock.timers.tick(120_000)
    await timedOutMutation
    assert.equal(recoveryClient.isDegraded, true)

    recoveryWorker.reply(mutationReq, pendingResult(true, [annotation]))
    assert.equal(recoveryClient.isDegraded, false)
    assert.equal(requestCountInRecoveredCallback, 3, 'loadTextLayer inside onRecovered must dispatch a new worker request')
    assert.ok(refreshedInRecoveredCallback.promise, 'expected refreshed text layer promise in onRecovered')
    assert.notEqual(refreshedInRecoveredCallback.promise, initialLayerPromise)
    const refreshedReq = recoveryWorker.requestAt(2)
    assert.equal(refreshedReq.type, 'loadTextLayer')
    recoveryWorker.reply(refreshedReq, textLayer(0, 'fresh post-recovery text'))
    assert.equal((await refreshedInRecoveredCallback.promise).lines[0]?.text, 'fresh post-recovery text')
  } finally {
    recoveryClient.dispose()
    mock.timers.reset()
  }
}

async function textLayerRefreshAndStampPreviewGuardsDropStaleReceipts(): Promise<void> {
  // 1a. Real MuPdfWorkerClient: consecutive refreshes cancel the in-flight page request
  //     and commit only the latest text layer.
  {
    const client = new MuPdfWorkerClient('text-layer-refresh-cancel')
    const worker = workerFor(client)
    try {
      let pageCount = 3
      const renderTargets = new Set<number>([0, 1, 2])
      const textLayers = new Map<number, PdfTextLayer>()
      const requestSeqByPage = new Map<number, number>()
      let structureVersion = 0
      let updatedCount = 0
      const errors: unknown[] = []
      const state: TextLayerRefreshState<MuPdfWorkerClient> = {
        getActiveClient: () => client,
        getPageCount: () => pageCount,
        getRenderTargets: () => renderTargets,
        textLayers,
        requestSeqByPage,
        getStructureVersion: () => structureVersion,
        bumpStructureVersion: () => {
          structureVersion += 1
          return structureVersion
        },
        upsertTextLayer: (pageIndex, layer) => {
          textLayers.set(pageIndex, layer)
        },
        onTextLayerUpdated: () => {
          updatedCount += 1
        },
        onError: (_pageIndex, cause) => {
          errors.push(cause)
        },
      }

      const firstRefresh = invalidateAndRefreshPdfTextLayer(state, client, 0, 'high')
      const firstCancelReq = worker.requestAt(0)
      assert.equal(firstCancelReq.type, 'cancelTextLayers')
      assert.deepEqual(firstCancelReq.pages, [0])
      const firstReq = worker.requestAt(1)
      assert.equal(firstReq.type, 'loadTextLayer')

      const secondRefresh = invalidateAndRefreshPdfTextLayer(state, client, 0, 'high')
      const secondCancelReq = worker.requestAt(2)
      assert.equal(secondCancelReq.type, 'cancelTextLayers', 'second refresh must cancel in-flight text layer')
      assert.deepEqual(secondCancelReq.pages, [0])

      const secondReq = worker.requestAt(3)
      assert.ok(secondReq.type === 'loadTextLayer' && secondReq.requestId !== firstReq.requestId)

      // Reply to second request, then late-reply to first; only the second layer may commit.
      worker.reply(secondReq, textLayer(0, 'second fresh layer'))
      worker.reply(firstReq, textLayer(0, 'first stale layer'))
      const [firstCommitted, secondCommitted] = await Promise.all([firstRefresh, secondRefresh])
      assert.equal(firstCommitted, false, 'cancelled first refresh must not commit')
      assert.equal(secondCommitted, true, 'latest refresh must commit')
      assert.equal(textLayers.get(0)?.lines[0]?.text, 'second fresh layer')
      assert.equal(updatedCount, 1)
      assert.deepEqual(errors, [], 'cancelled refresh must not log an error')

      // Trigger deletePages structure change while page 2 refresh is in flight.
      const deletingRefresh = invalidateAndRefreshPdfTextLayer(state, client, 2, 'high')
      const page2Req = worker.requests[worker.requests.length - 1]
      assert.ok(page2Req && page2Req.type === 'loadTextLayer' && page2Req.pageIndex === 2)
      pageCount = 2
      renderTargets.delete(2)
      invalidateTextLayersForStructureChange(state, client)
      worker.reply(page2Req, textLayer(2, 'deleted page 2 layer'))
      assert.equal(await deletingRefresh, false, 'refresh invalidated by structure change must not commit')
      assert.equal(textLayers.has(2), false, 'out-of-bounds page index must never be written')
    } finally {
      client.dispose()
    }
  }

  // 1b. Out-of-order resolution even when an earlier promise resolves after a newer one
  //     (or after deletePages shrinks pagesRef without rejecting the promise).
  {
    const deferred: Array<{ pageIndex: number; resolve: (layer: PdfTextLayer) => void }> = []
    const cancelledCalls: Array<{ pages?: number[]; keepPages?: number[] } | undefined> = []
    const mockClient: TextLayerRefreshClient = {
      cancelTextLayers: (options) => {
        cancelledCalls.push(options)
      },
      invalidateTextLayer: () => {},
      invalidateAllTextLayers: () => {},
      loadTextLayer: (pageIndex) => new Promise<PdfTextLayer>((resolve) => {
        deferred.push({ pageIndex, resolve })
      }),
    }
    let pageCount = 3
    let renderTargets = new Set<number>([0, 1, 2])
    const textLayers = new Map<number, PdfTextLayer>()
    const requestSeqByPage = new Map<number, number>()
    let structureVersion = 0
    let updatedCount = 0
    const state: TextLayerRefreshState<TextLayerRefreshClient> = {
      getActiveClient: () => mockClient,
      getPageCount: () => pageCount,
      getRenderTargets: () => renderTargets,
      textLayers,
      requestSeqByPage,
      getStructureVersion: () => structureVersion,
      bumpStructureVersion: () => {
        structureVersion += 1
        return structureVersion
      },
      upsertTextLayer: (pageIndex, layer) => {
        textLayers.set(pageIndex, layer)
      },
      onTextLayerUpdated: () => {
        updatedCount += 1
      },
    }

    const r1 = invalidateAndRefreshPdfTextLayer(state, mockClient, 1)
    const r2 = invalidateAndRefreshPdfTextLayer(state, mockClient, 1)
    assert.equal(deferred.length, 2)
    assert.deepEqual(cancelledCalls[1], { pages: [1] })

    // Resolve r2 first, then stale r1 out-of-order.
    deferred[1]!.resolve(textLayer(1, 'v2'))
    assert.equal(await r2, true)
    assert.equal(textLayers.get(1)?.lines[0]?.text, 'v2')
    assert.equal(updatedCount, 1)

    deferred[0]!.resolve(textLayer(1, 'v1-stale'))
    assert.equal(await r1, false, 'out-of-order earlier refresh must be dropped by per-page sequence')
    assert.equal(textLayers.get(1)?.lines[0]?.text, 'v2', 'newer layer must not be overwritten')
    assert.equal(updatedCount, 1)

    // Delete page 2 while refresh for page 2 is in flight and resolves later.
    const rPage2 = invalidateAndRefreshPdfTextLayer(state, mockClient, 2)
    assert.equal(deferred.length, 3)
    pageCount = 2
    renderTargets = new Set<number>([0, 1])
    invalidateTextLayersForStructureChange(state, mockClient)
    deferred[2]!.resolve(textLayer(2, 'deleted-page-2'))
    assert.equal(await rPage2, false, 'late response after deletePages must be dropped')
    assert.equal(textLayers.has(2), false, 'deleted out-of-bounds page must not be cached')

    // Page scrolled out of renderTargets before response arrives must also be dropped.
    const rPage1 = invalidateAndRefreshPdfTextLayer(state, mockClient, 1)
    assert.equal(deferred.length, 4)
    renderTargets = new Set<number>([0])
    deferred[3]!.resolve(textLayer(1, 'offscreen-page-1'))
    assert.equal(await rPage1, false, 'response for page no longer in renderTargets must be dropped')
    assert.equal(textLayers.has(1), false)

    // Direct check for canCommitTextLayerResponse on out-of-bounds index even with matching seq/version.
    requestSeqByPage.set(5, 1)
    assert.equal(
      canCommitTextLayerResponse(state, {
        client: mockClient,
        pageIndex: 5,
        requestSeq: 1,
        requestStructureVersion: structureVersion,
      }),
      false,
      'out-of-bounds pageIndex must never pass commit guard',
    )
  }

  // 2. Stamp preview guards: installAnnotations replacement & resize during flight
  //    must drop stale receipts without revoking the new Blob URL or locking stale dims.
  {
    const client = { id: 'client-1' }
    let nextBlobId = 0
    const createdUrls: string[] = []
    const revokedUrls: string[] = []
    const createObjectUrl = (_png: ArrayBuffer) => {
      nextBlobId += 1
      const url = `blob:stamp-${nextBlobId}`
      createdUrls.push(url)
      return url
    }
    const revokeBlobUrl = (url: string) => {
      revokedUrls.push(url)
    }

    const rectSmall = { x: 0.1, y: 0.1, width: 0.2, height: 0.2 }
    const rectLarge = { x: 0.1, y: 0.1, width: 0.45, height: 0.35 }
    const pngBytes = new Uint8Array([137, 80, 78, 71]).buffer

    let previewUrls = new Map<string, string>()
    let previewRectDims = new Map<string, string>()
    const versions = new Map<string, number>()
    const inFlight = new Map<string, StampPreviewInFlightToken>()
    const mountedPages = new Set<number>([0])
    const previewEpoch = 0

    // Case A: Lazy renderStampPreview is in flight for stamp-1 while installAnnotations
    //         installs a brand-new previewPng for stamp-1.
    const requestVersionA = versions.get('stamp-1') ?? 0
    const requestDimsKeyA = stampRectDimsKey(rectSmall)
    const tokenA: StampPreviewInFlightToken = {
      epoch: previewEpoch,
      version: requestVersionA,
      dimsKey: requestDimsKeyA,
    }
    inFlight.set('stamp-1', tokenA)

    const replacedStamp: PdfImageAnnotationRecord = {
      id: 'stamp-1',
      type: 'image',
      pageIndex: 0,
      rect: rectSmall,
      mimeType: 'image/png',
      previewPng: pngBytes,
    }
    const installed = reconcileInstalledStampPreviews({
      records: [replacedStamp],
      mountedPages,
      previousUrls: previewUrls,
      previousDims: previewRectDims,
      versions,
      inFlight,
      createObjectUrl,
      revokeBlobUrl,
    })
    previewUrls = installed.nextUrls
    previewRectDims = installed.nextDims

    const freshUrl = previewUrls.get('stamp-1')
    assert.equal(freshUrl, 'blob:stamp-1', 'installAnnotations must install the new preview URL')
    assert.equal(versions.get('stamp-1'), 1, 'installAnnotations must increment per-stamp version')
    assert.equal(inFlight.has('stamp-1'), false, 'installAnnotations must clear stale in-flight token')

    // Old renderStampPreview receipt arrives after installAnnotations replaced the image.
    const canCommitOld = canCommitStampPreview({
      activeClient: client,
      requestClient: client,
      currentEpoch: previewEpoch,
      requestEpoch: previewEpoch,
      versions,
      stampId: 'stamp-1',
      requestVersion: requestVersionA,
      requestDimsKey: requestDimsKeyA,
      liveStamp: replacedStamp,
    })
    assert.equal(canCommitOld, false, 'stale stamp preview receipt must be dropped after installAnnotations replacement')
    assert.equal(previewUrls.get('stamp-1'), freshUrl, 'new preview URL must remain intact')
    assert.deepEqual(revokedUrls, [], 'new preview Blob URL must NOT be revoked')

    // Case B: Stamp is resized while a lazy renderStampPreview is in flight.
    //         First: installAnnotations updates rect without previewPng -> cached small URL is dropped
    //         and version bumps so lazy effect requests the new dimensions.
    const resizedRecords: PdfAnnotationRecord[] = [{
      id: 'stamp-1',
      type: 'image',
      pageIndex: 0,
      rect: rectLarge,
      mimeType: 'image/png',
    }]
    const afterResizeInstall = reconcileInstalledStampPreviews({
      records: resizedRecords,
      mountedPages,
      previousUrls: previewUrls,
      previousDims: previewRectDims,
      versions,
      inFlight,
      createObjectUrl,
      revokeBlobUrl,
    })
    previewUrls = afterResizeInstall.nextUrls
    previewRectDims = afterResizeInstall.nextDims
    assert.equal(previewUrls.has('stamp-1'), false, 'old-dimension preview must be evicted on resize')
    assert.equal(versions.get('stamp-1'), 2, 'dimension change invalidating cached preview must bump version')
    assert.deepEqual(revokedUrls, ['blob:stamp-1'], 'superseded small URL should be scheduled for revoke')

    // Suppose a lazy request starts for rectLarge, then stamp is resized again in-memory to rectSmall
    // before the receipt arrives (without installAnnotations running yet).
    const requestVersionB = versions.get('stamp-1') ?? 0
    const requestDimsKeyB = stampRectDimsKey(rectLarge)
    inFlight.set('stamp-1', { epoch: previewEpoch, version: requestVersionB, dimsKey: requestDimsKeyB })

    const liveResizedStamp = { id: 'stamp-1', rect: rectSmall }
    assert.equal(
      canCommitStampPreview({
        activeClient: client,
        requestClient: client,
        currentEpoch: previewEpoch,
        requestEpoch: previewEpoch,
        versions,
        stampId: 'stamp-1',
        requestVersion: requestVersionB,
        requestDimsKey: requestDimsKeyB,
        liveStamp: liveResizedStamp,
      }),
      false,
      'receipt whose requestDimsKey does not match liveStamp.rect must be dropped',
    )
    assert.equal(previewRectDims.has('stamp-1'), false, 'dropped receipt must not lock liveStamp dims key')

    // When a matching-dimension request returns, it commits cleanly under requestDimsKey.
    const matchingDimsKey = stampRectDimsKey(rectSmall)
    assert.equal(
      canCommitStampPreview({
        activeClient: client,
        requestClient: client,
        currentEpoch: previewEpoch,
        requestEpoch: previewEpoch,
        versions,
        stampId: 'stamp-1',
        requestVersion: requestVersionB,
        requestDimsKey: matchingDimsKey,
        liveStamp: liveResizedStamp,
      }),
      true,
    )
    const committedUrl = createObjectUrl(pngBytes)
    setStampPreviewLru(previewUrls, 'stamp-1', committedUrl, new Set(['stamp-1']), 24, revokeBlobUrl)
    previewRectDims.set('stamp-1', matchingDimsKey)
    assert.equal(previewUrls.get('stamp-1'), committedUrl)
    assert.equal(previewRectDims.get('stamp-1'), matchingDimsKey)

    // Case C: Deleting the stamp via installAnnotations bumps version and rejects in-flight receipt.
    const versionBeforeDelete = versions.get('stamp-1') ?? 0
    const afterDelete = reconcileInstalledStampPreviews({
      records: [],
      mountedPages,
      previousUrls: previewUrls,
      previousDims: previewRectDims,
      versions,
      inFlight,
      createObjectUrl,
      revokeBlobUrl,
    })
    previewUrls = afterDelete.nextUrls
    previewRectDims = afterDelete.nextDims
    assert.equal(versions.get('stamp-1'), versionBeforeDelete + 1, 'deleting stamp must bump its preview version')
    assert.equal(inFlight.has('stamp-1'), false, 'deleting stamp must clear in-flight token')
    assert.equal(
      canCommitStampPreview({
        activeClient: client,
        requestClient: client,
        currentEpoch: previewEpoch,
        requestEpoch: previewEpoch,
        versions,
        stampId: 'stamp-1',
        requestVersion: versionBeforeDelete,
        requestDimsKey: matchingDimsKey,
        liveStamp: undefined,
      }),
      false,
    )
  }

  // 3. Source guard: PdfViewer.tsx wires the text-layer and stamp-preview guards.
  {
    const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
    const viewerSrc = fs.readFileSync(
      path.join(repoRoot, 'src/lightweight-office/editors/PdfViewer.tsx'),
      'utf8',
    )
    assert.match(viewerSrc, /textLayerRequestSeqRef\s*=\s*useRef/, 'PdfViewer.tsx must track per-page text layer request sequence')
    assert.match(viewerSrc, /structureVersionRef\s*=\s*useRef/, 'PdfViewer.tsx must track structureVersionRef for async callbacks')
    assert.match(viewerSrc, /stampPreviewVersionRef\s*=\s*useRef/, 'PdfViewer.tsx must track per-stamp preview version')
    assert.match(viewerSrc, /invalidateAndRefreshPdfTextLayer\(/, 'PdfViewer.tsx must delegate refresh to guarded invalidateAndRefreshPdfTextLayer')
    assert.match(viewerSrc, /invalidateTextLayersForStructureChange\(/, 'PdfViewer.tsx must invalidate text layer seq/structureVersion on structure change')
    assert.match(viewerSrc, /reconcileInstalledStampPreviews\(/, 'PdfViewer.tsx installAnnotations must reconcile stamp preview versions')
    assert.match(viewerSrc, /canCommitStampPreview\(/, 'PdfViewer.tsx stamp lazy loader must validate version and requestDimsKey')
    assert.match(viewerSrc, /previewRectDimsRef\.current\.set\(stamp\.id,\s*requestDimsKey\)/, 'PdfViewer.tsx must store requestDimsKey rather than liveStamp.rect')
  }
}

async function cancelRendersScopeAllAndExportCleanup(): Promise<void> {
  MuPdfWorkerClient.clearWarmPool()
  MuPdfWorkerClient.configureWarmPoolLimits(null)

  const originalWorker = Object.getOwnPropertyDescriptor(globalThis, 'Worker')
  let createdWorkerCount = 0
  class CountingWorkerPort extends WorkerPort {
    constructor() {
      super()
      createdWorkerCount += 1
    }
  }
  Object.defineProperty(globalThis, 'Worker', { value: CountingWorkerPort, configurable: true })

  try {
    // 1. Concurrent viewport + thumbnail + print + export renders followed by
    //    cancelRenders({ scope: 'all' }) + dispose() must park and reuse the warm worker.
    const firstClient = MuPdfWorkerClient.acquire('scope-all-warm-doc-1')
    const firstWorker = WorkerPort.latest!
    assert.equal(createdWorkerCount, 1)

    const openPromise = firstClient.open(pdfBytes())
    firstWorker.reply(firstWorker.requestAt(0), openedResult())
    await openPromise

    const viewportRender = firstClient.render(0, 400, 0, { priority: 'high', epoch: 1, scope: 'viewport' })
    const thumbnailRender = firstClient.render(0, 120, 0, {
      priority: 'low',
      epoch: 1,
      scope: 'thumbnail',
      includeWaeAnnotations: true,
      format: 'png',
    })
    const printRender = firstClient.render(0, 800, 0, {
      priority: 'high',
      scope: 'print',
      includeWaeAnnotations: true,
      format: 'png',
    })
    const exportRender = firstClient.render(0, 1600, 0, {
      priority: 'high',
      scope: 'export',
      includeWaeAnnotations: true,
      format: 'png',
    })

    firstClient.cancelRenders({ scope: 'all' })
    await Promise.all([
      assert.rejects(viewportRender, matchesCode('render-superseded')),
      assert.rejects(thumbnailRender, matchesCode('render-superseded')),
      assert.rejects(printRender, matchesCode('render-superseded')),
      assert.rejects(exportRender, matchesCode('render-superseded')),
    ])
    const cancelAllReq = firstWorker.requests.find((req) => req.type === 'cancelRenders')
    assert.ok(cancelAllReq && cancelAllReq.type === 'cancelRenders')
    assert.equal(cancelAllReq.scope, 'all')

    firstClient.dispose()
    assert.equal(firstWorker.terminated, false, 'cancelRenders({ scope: "all" }) must empty pending so healthy worker enters warm pool')
    assert.equal(MuPdfWorkerClient.hasWarmWorker, true)

    const secondClient = MuPdfWorkerClient.acquire('scope-all-warm-doc-2')
    try {
      assert.equal(createdWorkerCount, 1, 'MuPdfWorkerClient.acquire must reuse the parked warm worker without creating a new one')
    } finally {
      secondClient.dispose()
    }
    MuPdfWorkerClient.clearWarmPool()

    // 2. Omitted scope still defaults to 'viewport'; scope: 'all' keeps unscoped exempt renders intact.
    const compatClient = new MuPdfWorkerClient('scope-compat-doc')
    const compatWorker = WorkerPort.latest!
    try {
      const vp = compatClient.render(0, 300, 0, { priority: 'high', scope: 'viewport' })
      const thumb = compatClient.render(1, 120, 0, { priority: 'low', scope: 'thumbnail', includeWaeAnnotations: true, format: 'png' })
      const exp = compatClient.render(2, 1600, 0, { priority: 'high', scope: 'export', includeWaeAnnotations: true, format: 'png' })
      const exempt = compatClient.render(3, 800, 0, { priority: 'high', includeWaeAnnotations: true, format: 'png' })
      const exemptReq = compatWorker.requests[3]!

      let thumbSettled = false
      let expSettled = false
      let exemptSettled = false
      void thumb.then(() => { thumbSettled = true }, () => { thumbSettled = true })
      void exp.then(() => { expSettled = true }, () => { expSettled = true })
      void exempt.then(() => { exemptSettled = true }, () => { exemptSettled = true })

      compatClient.cancelRenders()
      await assert.rejects(vp, matchesCode('render-superseded'))
      await Promise.resolve()
      assert.equal(thumbSettled, false, 'default cancelRenders() must not cancel thumbnail scope')
      assert.equal(expSettled, false, 'default cancelRenders() must not cancel export scope')
      assert.equal(exemptSettled, false, 'default cancelRenders() must not cancel exempt renders')

      compatClient.cancelRenders({ scope: 'all' })
      await assert.rejects(thumb, matchesCode('render-superseded'))
      await assert.rejects(exp, matchesCode('render-superseded'))
      await Promise.resolve()
      assert.equal(exemptSettled, false, 'cancelRenders({ scope: "all" }) must preserve unscoped exempt renders')

      const pngBytes = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]).buffer
      compatWorker.reply(exemptReq, { pageIndex: 3, width: 100, height: 100, png: pngBytes })
      const exemptResult = await deadline(exempt, 'exempt render completion after cancelRenders({ scope: "all" })')
      assert.equal(exemptResult.pageIndex, 3)
    } finally {
      compatClient.dispose()
    }

    // 3. buildPdfExportBytes abort invokes client.cancelRenders({ scope: 'export' })
    //    for both single-page and multi-page PNG export.
    {
      const exportClient = MuPdfWorkerClient.acquire('export-abort-single-doc')
      const exportWorker = WorkerPort.latest!
      try {
        const controller = new AbortController()
        const singleExport = buildPdfExportBytes({
          client: exportClient,
          format: 'png',
          pageIndices: [0],
          language: 'en',
          isCurrent: () => true,
          signal: controller.signal,
        })
        controller.abort()
        await assert.rejects(singleExport, matchesCode('export-cancelled'))
        const cancelExportReq = exportWorker.requests.find(
          (req) => req.type === 'cancelRenders' && req.scope === 'export',
        )
        assert.ok(cancelExportReq, 'single-page PNG export abort must send cancelRenders({ scope: "export" })')
      } finally {
        exportClient.dispose()
        assert.equal(exportWorker.terminated, false, 'aborted export client with cancelled pending render can still recycle')
        MuPdfWorkerClient.clearWarmPool()
      }
    }

    {
      const exportClient = MuPdfWorkerClient.acquire('export-abort-multi-doc')
      const exportWorker = WorkerPort.latest!
      try {
        const controller = new AbortController()
        const multiExport = buildPdfExportBytes({
          client: exportClient,
          format: 'png',
          pageIndices: [0, 1],
          language: 'en',
          isCurrent: () => true,
          signal: controller.signal,
        })
        // Wait for JSZip dynamic import + page 0 render request.
        await deadline(
          new Promise<void>((resolve) => {
            const check = () => {
              if (exportWorker.requests.some((req) => req.type === 'render' && req.pageIndex === 0)) {
                resolve()
                return
              }
              realTimeout(check, 5)
            }
            check()
          }),
          'multi-page export page 0 render request',
        )
        const page0Req = exportWorker.requests.find((req) => req.type === 'render' && req.pageIndex === 0)!
        const pngHeader = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]).buffer
        exportWorker.reply(page0Req, { pageIndex: 0, width: 100, height: 100, png: pngHeader })
        await deadline(
          new Promise<void>((resolve) => {
            const check = () => {
              if (exportWorker.requests.some((req) => req.type === 'render' && req.pageIndex === 1)) {
                resolve()
                return
              }
              realTimeout(check, 5)
            }
            check()
          }),
          'multi-page export page 1 render request',
        )
        controller.abort()
        await assert.rejects(multiExport, matchesCode('export-cancelled'))
        const cancelExportReq = exportWorker.requests.find(
          (req) => req.type === 'cancelRenders' && req.scope === 'export',
        )
        assert.ok(cancelExportReq, 'multi-page PNG export abort must send cancelRenders({ scope: "export" })')
      } finally {
        exportClient.dispose()
        MuPdfWorkerClient.clearWarmPool()
      }
    }

    // 4. Source guard: use-pdf-document-session.ts uses cancelRenders({ scope: 'all' })
    //    on both session switch/reload and unmount cleanup.
    {
      const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
      const sessionSrc = fs.readFileSync(
        path.join(repoRoot, 'src/lightweight-office/editors/use-pdf-document-session.ts'),
        'utf8',
      )
      const scopeAllMatches = sessionSrc.match(/cancelRenders\?\.\(\{\s*scope:\s*['"]all['"]\s*\}\)/g) ?? []
      assert.equal(scopeAllMatches.length, 2, 'use-pdf-document-session.ts must cancel all render scopes on both switch and unmount')
      assert.doesNotMatch(sessionSrc, /cancelRenders\?\.\(\s*\)/, 'use-pdf-document-session.ts must not call bare cancelRenders()')
    }
  } finally {
    MuPdfWorkerClient.clearWarmPool()
    if (originalWorker) {
      Object.defineProperty(globalThis, 'Worker', originalWorker)
    } else {
      Reflect.deleteProperty(globalThis, 'Worker')
    }
  }
}

async function main(): Promise<void> {
  const originalWorker = Object.getOwnPropertyDescriptor(globalThis, 'Worker')
  Object.defineProperty(globalThis, 'Worker', { value: WorkerPort, configurable: true })
  try {
    await invalidWorkerSaveCannotReachPersistence()
    await readTimeoutKeepsAllPostedEditResults()
    await workerCrashAndEscalationAreFatal()
    await warmWorkerPoolAndFontLru()
    await ephemeralSaveWorkerFallbackAndTelemetry()
    await ephemeralExtractPagesWorkerLifecycleAndDispose()
    await warmPoolDrainsLateBitmapsAndRecoveryClearsTextLayerCache()
    await cancelRendersAndTextLayersClearTimersAndCache()
    await cancelRendersScopeAllAndExportCleanup()
    await pdfBridgeConcurrencyAmbiguityRollbackAndRetry()
    await verifyPdfBatchReplaceAndSaveQueue()
    await verifyPdfBatchFontRetryAndEmptyDelete()
    await xssSanitizationGeometryAndHeaders()
    await textLayersRespectRecentUsageAndDocumentChanges()
    await textLayerRefreshAndStampPreviewGuardsDropStaleReceipts()
    ownedHandlesReleaseInReverseOnAllPaths()
    await productionWorkerRoundTrip()
  } finally {
    MuPdfWorkerClient.clearWarmPool()
    if (originalWorker) Object.defineProperty(globalThis, 'Worker', originalWorker)
    else Reflect.deleteProperty(globalThis, 'Worker')
  }
}

void main().catch((error: unknown) => {
  console.error(error)
  process.exitCode = 1
})
