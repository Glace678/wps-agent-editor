import { PDF_MESSAGES, pdfMessage, type PdfMessageKey } from '../src/lightweight-office/pdf/pdf-messages'
import assert from 'node:assert/strict'
import { mock } from 'node:test'
import { clearTimeout as clearRealTimeout, setTimeout as realTimeout } from 'node:timers'
import { MuPdfWorkerClient } from '../src/lightweight-office/pdf/mupdf-client'
import type {
  PdfMutationResult,
  PdfOpenResult,
  PdfTextAnnotationRecord,
  PdfTextLayer,
  PdfWorkerRequest,
  PdfWorkerResponse,
} from '../src/lightweight-office/pdf/mupdf-protocol'
import { withPdfHandles } from '../src/lightweight-office/pdf/worker/handles'

class WorkerPort extends EventTarget {
  static latest: WorkerPort | undefined
  static receive: ((request: PdfWorkerRequest) => void) | undefined
  readonly requests: PdfWorkerRequest[] = []
  terminated = false

  constructor() {
    super()
    WorkerPort.latest = this
  }

  postMessage(request: PdfWorkerRequest, transfer: Transferable[]): void {
    const peerRequest = structuredClone(request, { transfer })
    this.requests.push(peerRequest)
    WorkerPort.receive?.(peerRequest)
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
    encrypted: false, hasSignatures: false, canAnnotate: true, needsPassword: false,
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

  const renderClient = new MuPdfWorkerClient('non-png-render')
  const renderWorker = workerFor(renderClient)
  try {
    const pending = assert.rejects(renderClient.render(0, 120, 0), matchesCode('message-error'))
    renderWorker.reply(renderWorker.requestAt(0), { pageIndex: 0, width: 1, height: 1, png: pdfBytes() })
    await deadline(pending, 'non-PNG render result')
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
    client.onDegraded(() => eventOrder.push('degraded'))
    client.onRecovered(() => eventOrder.push('recovered'))
    client.onLateMutation(({ requestId, result }) => {
      latestDirty = result.dirty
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
    worker.reply(render, { pageIndex: 0, width: 1, height: 1, png: Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10).buffer })
    worker.reply(inserted, pendingResult(true, [annotation]))
    assert.deepEqual(eventOrder, ['degraded', inserted.requestId])
    assert.equal(latestDirty, true)
    assert.equal(client.hasUnsettledEdits, true)
    assert.equal(client.isDegraded, true)
    worker.reply(moved, pendingResult(true, [{ ...annotation, rect: { ...rect, y: 0.4 } }]))
    assert.deepEqual(eventOrder, ['degraded', inserted.requestId, moved.requestId, 'recovered'])
    assert.equal(client.isDegraded, false)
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
  Object.assign(scope, {
    postMessage(response: PdfWorkerResponse, options: { transfer: Transferable[] }) {
      const reply = structuredClone(response, options)
      if (acknowledgeClose) acknowledgeClose(reply)
      else WorkerPort.latest?.respond(reply)
    },
  })
  const originalSelf = Object.getOwnPropertyDescriptor(globalThis, 'self')
  Object.defineProperty(globalThis, 'self', { value: scope, configurable: true })
  WorkerPort.receive = (request) => scope.dispatchEvent(new MessageEvent('message', { data: request }))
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
    const rendered = await deadline(client.render(0, 150, 0), 'render PNG')
    assert.equal(rendered.width, 150)
    assert.equal(rendered.height, 200)
    assert.deepEqual([...new Uint8Array(rendered.png).slice(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10])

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
      needsPassword: true, encrypted: true, canAnnotate: false, hasSignatures: false,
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

async function main(): Promise<void> {
  const originalWorker = Object.getOwnPropertyDescriptor(globalThis, 'Worker')
  Object.defineProperty(globalThis, 'Worker', { value: WorkerPort, configurable: true })
  try {
    await invalidWorkerSaveCannotReachPersistence()
    await readTimeoutKeepsAllPostedEditResults()
    await textLayersRespectRecentUsageAndDocumentChanges()
    ownedHandlesReleaseInReverseOnAllPaths()
    await productionWorkerRoundTrip()
  } finally {
    if (originalWorker) Object.defineProperty(globalThis, 'Worker', originalWorker)
    else Reflect.deleteProperty(globalThis, 'Worker')
  }
}

void main().catch((error: unknown) => {
  console.error(error)
  process.exitCode = 1
})
