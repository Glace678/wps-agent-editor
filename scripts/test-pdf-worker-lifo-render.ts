import assert from 'node:assert/strict'
import { performance } from 'node:perf_hooks'
import type * as MuPdfModule from 'mupdf'
import type {
  PdfTextAnnotationRecord,
  PdfWorkerRequest,
  PdfWorkerResponse,
} from '../src/lightweight-office/pdf/mupdf-protocol'
import { renderPage } from '../src/lightweight-office/pdf/mupdf-content'
import { initializeMuPdf, type OpenDocumentState } from '../src/lightweight-office/pdf/mupdf-engine'
import { withPdfHandles } from '../src/lightweight-office/pdf/worker/handles'

const PAGE_COUNT = 30
const TARGET_WIDTH = 1200
const BENCHMARK_RUNS = 5

function isBarrierRequestRef(request: PdfWorkerRequest): boolean {
  return request.type !== 'render'
    && request.type !== 'loadTextLayer'
    && request.type !== 'extractText'
    && request.type !== 'warmup'
}

function readRequestPriorityRef(request: PdfWorkerRequest): number {
  if (request.type === 'render') return request.priority === 'low' ? 2 : 0
  if (request.type === 'loadTextLayer') return request.priority === 'low' ? 3 : 1
  if (request.type === 'extractText') return 4
  return 5
}

/** Pre-change strict FIFO selector used as the A/B baseline and regression contrast. */
function dequeueNextRequestFifo(queue: PdfWorkerRequest[]): PdfWorkerRequest | undefined {
  if (queue.length === 0) return undefined
  const firstBarrier = queue.findIndex(isBarrierRequestRef)
  if (firstBarrier === 0) return queue.shift()
  const readWindowEnd = firstBarrier === -1 ? queue.length : firstBarrier
  let bestIndex = 0
  let bestPriority = readRequestPriorityRef(queue[0])
  for (let i = 1; i < readWindowEnd; i += 1) {
    const prio = readRequestPriorityRef(queue[i])
    if (prio < bestPriority) {
      bestPriority = prio
      bestIndex = i
      if (bestPriority === 0) break
    }
  }
  return queue.splice(bestIndex, 1)[0]
}

function buildMultiPagePdf(mupdf: typeof MuPdfModule, pageCount: number): ArrayBuffer {
  return withPdfHandles((own) => {
    const outBuf = own(new mupdf.Buffer())
    const writer = own(new mupdf.DocumentWriter(outBuf, 'pdf', 'compress'))
    const helv = own(new mupdf.Font('Helvetica'))
    for (let pageIndex = 0; pageIndex < pageCount; pageIndex += 1) {
      const device = writer.beginPage([0, 0, 400, 500])
      // Draw several lines of body text so each page takes realistic raster time.
      const text = own(new mupdf.Text())
      text.showString(helv, [14, 0, 0, -14, 32, 48], `Fast-Scroll Benchmark Page ${pageIndex + 1} / ${pageCount}`)
      for (let line = 0; line < 12; line += 1) {
        const y = 80 + line * 30
        text.showString(
          helv,
          [10, 0, 0, -10, 32, y],
          `Page ${pageIndex + 1} line ${line + 1}: MuPDF worker LIFO render scheduling check.`,
        )
      }
      device.fillText(text, mupdf.Matrix.identity, mupdf.ColorSpace.DeviceRGB, [0.1, 0.1, 0.1], 1)
      writer.endPage()
    }
    writer.close()
    return Uint8Array.from(outBuf.asUint8Array()).buffer
  })
}

class WorkerHarness {
  private readonly scope = new EventTarget()
  private readonly waiters = new Map<string, {
    resolve: (response: PdfWorkerResponse) => void
  }>()
  private readonly originalSelf: PropertyDescriptor | undefined
  readonly completedIds: string[] = []

  constructor() {
    this.originalSelf = Object.getOwnPropertyDescriptor(globalThis, 'self')
    Object.assign(this.scope, {
      postMessage: (response: PdfWorkerResponse, options?: { transfer?: Transferable[] }) => {
        const reply = structuredClone(response, options)
        this.completedIds.push(reply.requestId)
        const waiter = this.waiters.get(reply.requestId)
        if (waiter) {
          this.waiters.delete(reply.requestId)
          waiter.resolve(reply)
        }
      },
    })
    Object.defineProperty(globalThis, 'self', { value: this.scope, configurable: true })
  }

  async start(): Promise<void> {
    await import('../src/lightweight-office/pdf/mupdf.worker')
  }

  send(request: PdfWorkerRequest): Promise<PdfWorkerResponse> {
    const promise = new Promise<PdfWorkerResponse>((resolve) => {
      this.waiters.set(request.requestId, { resolve })
    })
    this.scope.dispatchEvent(new MessageEvent('message', { data: request }))
    return promise
  }

  resetCompleted(): void {
    this.completedIds.length = 0
  }

  restore(): void {
    if (this.originalSelf) Object.defineProperty(globalThis, 'self', this.originalSelf)
    else Reflect.deleteProperty(globalThis, 'self')
  }
}

function makeRenderRequest(
  documentId: string,
  requestId: string,
  pageIndex: number,
  priority: 'high' | 'low' = 'high',
  targetWidth = 240,
  epoch = 1,
): PdfWorkerRequest {
  return {
    type: 'render',
    requestId,
    documentId,
    pageIndex,
    targetWidth,
    rotation: 0,
    priority,
    epoch,
  }
}

function makeTextAnnotation(id: string, pageIndex: number, text: string): PdfTextAnnotationRecord {
  return {
    id,
    type: 'text',
    pageIndex,
    rect: { x: 0.1, y: 0.1, width: 0.5, height: 0.08 },
    text,
    font: {
      fontId: 'builtin:Helvetica',
      familyName: 'Helvetica',
      faceIndex: 0,
      weight: 400,
      style: 'normal',
    },
    fontSize: 12,
    underline: false,
    color: '#000000',
  }
}

function percentile(values: number[], p: number): number {
  const sorted = [...values].sort((a, b) => a - b)
  if (sorted.length === 0) return 0
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))
  return sorted[idx]
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  return sorted.length % 2 === 1
    ? sorted[mid]
    : (sorted[mid - 1] + sorted[mid]) / 2
}

async function runFifoBaselineBenchmark(mupdf: typeof MuPdfModule, pdfBytes: ArrayBuffer): Promise<number[]> {
  await initializeMuPdf()
  const document = new mupdf.PDFDocument(new Uint8Array(pdfBytes))
  const state: OpenDocumentState = {
    documentId: 'bench-fifo',
    document,
    encrypted: false,
    authenticated: true,
    journalEnabled: false,
    fonts: new Map(),
    fontDescriptors: new Map(),
  }
  const latencies: number[] = []
  try {
    // Warm up MuPDF rendering once before timed runs.
    renderPage(state, 0, TARGET_WIDTH, 0)

    for (let run = 0; run < BENCHMARK_RUNS; run += 1) {
      const queue: PdfWorkerRequest[] = []
      for (let pageIndex = 0; pageIndex < PAGE_COUNT; pageIndex += 1) {
        queue.push(makeRenderRequest('bench-fifo', `fifo-${run}-${pageIndex}`, pageIndex, 'high', TARGET_WIDTH, run + 1))
      }
      const startMs = performance.now()
      const targetLatencyMs = await new Promise<number>((resolve) => {
        const step = (): void => {
          const next = dequeueNextRequestFifo(queue)
          if (!next || next.type !== 'render') return
          renderPage(state, next.pageIndex, next.targetWidth, next.rotation)
          if (next.pageIndex === PAGE_COUNT - 1) {
            resolve(performance.now() - startMs)
            return
          }
          if (queue.length > 0) setTimeout(step, 0)
        }
        void Promise.resolve().then(step)
      })
      latencies.push(targetLatencyMs)
    }
  } finally {
    document.destroy()
  }
  return latencies
}

async function runLifoWorkerBenchmark(harness: WorkerHarness, pdfBytes: ArrayBuffer): Promise<number[]> {
  const latencies: number[] = []
  const docId = 'bench-lifo'
  const openResp = await harness.send({
    type: 'open',
    requestId: 'bench-lifo-open',
    documentId: docId,
    data: pdfBytes.slice(0),
  })
  assert.equal(openResp.ok, true)
  // Warm up worker render path once before timed runs (matching FIFO baseline).
  const warmRender = await harness.send(makeRenderRequest(docId, 'bench-lifo-warm-0', 0, 'high', TARGET_WIDTH, 1))
  assert.equal(warmRender.ok, true)

  for (let run = 0; run < BENCHMARK_RUNS; run += 1) {
    const epoch = run * 2 + 10
    const startMs = performance.now()
    const pending: Array<Promise<PdfWorkerResponse>> = []
    for (let pageIndex = 0; pageIndex < PAGE_COUNT; pageIndex += 1) {
      pending.push(harness.send(
        makeRenderRequest(docId, `lifo-${run}-p${pageIndex}`, pageIndex, 'high', TARGET_WIDTH, epoch),
      ))
    }
    const targetResp = await pending[PAGE_COUNT - 1]
    const targetLatencyMs = performance.now() - startMs
    assert.equal(targetResp.ok, true, 'target page 29 render must succeed')
    latencies.push(targetLatencyMs)

    // Supersede remaining queued off-screen renders cleanly with a higher epoch before next run.
    const flushResp = await harness.send(
      makeRenderRequest(docId, `lifo-${run}-flush`, 0, 'high', 64, epoch + 1),
    )
    assert.equal(flushResp.ok, true)
    await Promise.all(pending)
  }

  const closeResp = await harness.send({
    type: 'close',
    requestId: 'bench-lifo-close',
    documentId: docId,
  })
  assert.equal(closeResp.ok, true)
  return latencies
}

async function runUnitTests(harness: WorkerHarness, pdfBytes: ArrayBuffer): Promise<void> {
  const docId = 'unit-lifo-doc'

  // 1. Verify FIFO baseline fails the LIFO expectation on equal-priority renders,
  //    while the real mupdf.worker.ts passes with strict LIFO order.
  const fifoQueue: PdfWorkerRequest[] = [
    makeRenderRequest(docId, 'r-p0', 0, 'high', 240, 1),
    makeRenderRequest(docId, 'r-p1', 1, 'high', 240, 1),
    makeRenderRequest(docId, 'r-p2', 2, 'high', 240, 1),
    makeRenderRequest(docId, 'r-p3', 3, 'high', 240, 1),
  ]
  const fifoOrder: string[] = []
  while (fifoQueue.length > 0) {
    fifoOrder.push(dequeueNextRequestFifo(fifoQueue)!.requestId)
  }
  assert.deepEqual(fifoOrder, ['r-p0', 'r-p1', 'r-p2', 'r-p3'], 'FIFO baseline must dequeue oldest-first')
  assert.throws(
    () => assert.deepEqual(fifoOrder, ['r-p3', 'r-p2', 'r-p1', 'r-p0']),
    'LIFO assertion must fail under strict FIFO',
  )

  const openResp = await harness.send({
    type: 'open',
    requestId: 'unit-open',
    documentId: docId,
    data: pdfBytes.slice(0),
  })
  assert.equal(openResp.ok, true)

  // 1a. High-priority renders execute in LIFO order.
  harness.resetCompleted()
  const highResponses = await Promise.all([
    harness.send(makeRenderRequest(docId, 'high-p0', 0, 'high', 240, 1)),
    harness.send(makeRenderRequest(docId, 'high-p1', 1, 'high', 240, 1)),
    harness.send(makeRenderRequest(docId, 'high-p2', 2, 'high', 240, 1)),
    harness.send(makeRenderRequest(docId, 'high-p3', 3, 'high', 240, 1)),
  ])
  assert.ok(highResponses.every((r) => r.ok), 'all high-priority renders should succeed')
  assert.deepEqual(
    harness.completedIds,
    ['high-p3', 'high-p2', 'high-p1', 'high-p0'],
    'equal-priority high renders must execute in LIFO order',
  )

  // 1b. Low-priority renders also execute in LIFO order.
  harness.resetCompleted()
  const lowResponses = await Promise.all([
    harness.send(makeRenderRequest(docId, 'low-p0', 0, 'low', 240, 1)),
    harness.send(makeRenderRequest(docId, 'low-p1', 1, 'low', 240, 1)),
    harness.send(makeRenderRequest(docId, 'low-p2', 2, 'low', 240, 1)),
  ])
  assert.ok(lowResponses.every((r) => r.ok), 'all low-priority renders should succeed')
  assert.deepEqual(
    harness.completedIds,
    ['low-p2', 'low-p1', 'low-p0'],
    'equal-priority low renders must execute in LIFO order',
  )

  // 2. Non-render read requests keep strict FIFO ordering when their priority matches.
  harness.resetCompleted()
  const nonRenderResponses = await Promise.all([
    harness.send({ type: 'loadTextLayer', requestId: 'tl-hi-0', documentId: docId, pageIndex: 0, priority: 'high' }),
    harness.send({ type: 'loadTextLayer', requestId: 'tl-hi-1', documentId: docId, pageIndex: 1, priority: 'high' }),
    harness.send({ type: 'loadTextLayer', requestId: 'tl-hi-2', documentId: docId, pageIndex: 2, priority: 'high' }),
    harness.send({ type: 'loadTextLayer', requestId: 'tl-lo-0', documentId: docId, pageIndex: 3, priority: 'low' }),
    harness.send({ type: 'loadTextLayer', requestId: 'tl-lo-1', documentId: docId, pageIndex: 4, priority: 'low' }),
    harness.send({ type: 'extractText', requestId: 'et-0', documentId: docId, startPage: 1, endPage: 1 }),
    harness.send({ type: 'extractText', requestId: 'et-1', documentId: docId, startPage: 2, endPage: 2 }),
    harness.send({ type: 'warmup', requestId: 'wu-0', documentId: docId }),
    harness.send({ type: 'warmup', requestId: 'wu-1', documentId: docId }),
  ])
  assert.ok(nonRenderResponses.every((r) => r.ok), 'all non-render read requests should succeed')
  assert.deepEqual(
    harness.completedIds,
    ['tl-hi-0', 'tl-hi-1', 'tl-hi-2', 'tl-lo-0', 'tl-lo-1', 'et-0', 'et-1', 'wu-0', 'wu-1'],
    'non-render read requests must preserve strict FIFO ordering within each priority tier',
  )

  // 3. Priority tiers remain intact: high render (0) > high loadTextLayer (1) > low render (2) > low loadTextLayer (3) > extractText (4) > warmup (5).
  harness.resetCompleted()
  const mixedResponses = await Promise.all([
    harness.send({ type: 'warmup', requestId: 'mix-wu', documentId: docId }),
    harness.send({ type: 'extractText', requestId: 'mix-et', documentId: docId, startPage: 1, endPage: 1 }),
    harness.send({ type: 'loadTextLayer', requestId: 'mix-tl-lo', documentId: docId, pageIndex: 5, priority: 'low' }),
    harness.send(makeRenderRequest(docId, 'mix-r-lo-0', 0, 'low', 240, 1)),
    harness.send(makeRenderRequest(docId, 'mix-r-lo-1', 1, 'low', 240, 1)),
    harness.send({ type: 'loadTextLayer', requestId: 'mix-tl-hi-0', documentId: docId, pageIndex: 6, priority: 'high' }),
    harness.send({ type: 'loadTextLayer', requestId: 'mix-tl-hi-1', documentId: docId, pageIndex: 7, priority: 'high' }),
    harness.send(makeRenderRequest(docId, 'mix-r-hi-0', 2, 'high', 240, 1)),
    harness.send(makeRenderRequest(docId, 'mix-r-hi-1', 3, 'high', 240, 1)),
  ])
  assert.ok(mixedResponses.every((r) => r.ok), 'all mixed-priority read requests should succeed')
  assert.deepEqual(
    harness.completedIds,
    [
      'mix-r-hi-1',
      'mix-r-hi-0',
      'mix-tl-hi-0',
      'mix-tl-hi-1',
      'mix-r-lo-1',
      'mix-r-lo-0',
      'mix-tl-lo',
      'mix-et',
      'mix-wu',
    ],
    'priority tiers must keep high renders ahead of low renders and text layers, with LIFO for renders and FIFO for non-renders',
  )

  // 4. Barrier requests block any newer render request from overtaking them.
  const barrierCases: Array<{ name: string; request: PdfWorkerRequest }> = [
    {
      name: 'upsertText',
      request: {
        type: 'upsertText',
        requestId: 'barrier-upsertText',
        documentId: docId,
        annotation: makeTextAnnotation('11111111-1111-4111-8111-111111111111', 0, 'Barrier upsert'),
      },
    },
    {
      name: 'replaceBodyText',
      request: {
        type: 'replaceBodyText',
        requestId: 'barrier-replaceBodyText',
        documentId: docId,
        pageIndex: 0,
        redactionRect: { x: 0.08, y: 0.08, width: 0.4, height: 0.04 },
        annotation: makeTextAnnotation('22222222-2222-4222-8222-222222222222', 0, 'Replaced body'),
      },
    },
    {
      name: 'undo',
      request: {
        type: 'undo',
        requestId: 'barrier-undo',
        documentId: docId,
      },
    },
    {
      name: 'redo',
      request: {
        type: 'redo',
        requestId: 'barrier-redo',
        documentId: docId,
      },
    },
    {
      name: 'save',
      request: {
        type: 'save',
        requestId: 'barrier-save',
        documentId: docId,
      },
    },
  ]

  for (const barrierCase of barrierCases) {
    harness.resetCompleted()
    const responses = await Promise.all([
      harness.send(makeRenderRequest(docId, `${barrierCase.name}-before-0`, 0, 'high', 240, 1)),
      harness.send(makeRenderRequest(docId, `${barrierCase.name}-before-1`, 1, 'high', 240, 1)),
      harness.send(barrierCase.request),
      harness.send(makeRenderRequest(docId, `${barrierCase.name}-after-0`, 2, 'high', 240, 1)),
      harness.send(makeRenderRequest(docId, `${barrierCase.name}-after-1`, 3, 'high', 240, 1)),
    ])
    assert.ok(responses.every((r) => r.ok), `all requests around ${barrierCase.name} barrier must succeed`)
    assert.deepEqual(
      harness.completedIds,
      [
        `${barrierCase.name}-before-1`,
        `${barrierCase.name}-before-0`,
        barrierCase.request.requestId,
        `${barrierCase.name}-after-1`,
        `${barrierCase.name}-after-0`,
      ],
      `${barrierCase.name} barrier must block newer renders from overtaking it while preserving LIFO within each read window`,
    )
  }

  // 4b. `close` barrier cancels queued pre-close non-barrier reads and blocks post-close renders from overtaking it.
  harness.resetCompleted()
  const closeResponses = await Promise.all([
    harness.send({
      type: 'close',
      requestId: 'barrier-close',
      documentId: docId,
    }),
    harness.send(makeRenderRequest(docId, 'close-after-render', 0, 'high', 240, 1)),
  ])
  assert.equal(closeResponses[0].ok, true, 'close barrier must succeed')
  assert.equal(closeResponses[1].ok, false, 'render queued after close must fail with stale-document rather than overtaking close')
  if (!closeResponses[1].ok) {
    assert.equal(closeResponses[1].error.code, 'stale-document')
  }
  assert.deepEqual(
    harness.completedIds,
    ['barrier-close', 'close-after-render'],
    'close barrier must execute strictly before any newer render request',
  )
}

async function main(): Promise<void> {
  const mupdf = await import('mupdf')
  const pdfBytes = buildMultiPagePdf(mupdf, PAGE_COUNT)
  const harness = new WorkerHarness()
  try {
    await harness.start()
    await runUnitTests(harness, pdfBytes)
    console.log('Unit tests passed: LIFO render order, FIFO non-render reads, priority tiers, and barrier preservation.')

    const fifoLatencies = await runFifoBaselineBenchmark(mupdf, pdfBytes)
    const lifoLatencies = await runLifoWorkerBenchmark(harness, pdfBytes)

    const fifoMedian = median(fifoLatencies)
    const fifoP95 = percentile(fifoLatencies, 95)
    const lifoMedian = median(lifoLatencies)
    const lifoP95 = percentile(lifoLatencies, 95)
    const medianSpeedup = fifoMedian / lifoMedian
    const p95Speedup = fifoP95 / lifoP95

    console.log(JSON.stringify({
      runs: BENCHMARK_RUNS,
      pages: PAGE_COUNT,
      targetWidth: TARGET_WIDTH,
      fifoMs: fifoLatencies.map((v) => Number(v.toFixed(2))),
      lifoMs: lifoLatencies.map((v) => Number(v.toFixed(2))),
      fifoMedianMs: Number(fifoMedian.toFixed(2)),
      fifoP95Ms: Number(fifoP95.toFixed(2)),
      lifoMedianMs: Number(lifoMedian.toFixed(2)),
      lifoP95Ms: Number(lifoP95.toFixed(2)),
      medianSpeedup: Number(medianSpeedup.toFixed(2)),
      p95Speedup: Number(p95Speedup.toFixed(2)),
    }, null, 2))

    assert.ok(lifoMedian < 100, `expected LIFO median latency < 100 ms, got ${lifoMedian.toFixed(2)} ms`)
    assert.ok(lifoP95 < 150, `expected LIFO p95 latency < 150 ms, got ${lifoP95.toFixed(2)} ms`)
    assert.ok(medianSpeedup >= 10, `expected >= 10x median speedup, got ${medianSpeedup.toFixed(2)}x`)
    assert.ok(p95Speedup >= 10, `expected >= 10x p95 speedup, got ${p95Speedup.toFixed(2)}x`)
    console.log('Benchmark passed all latency and speedup thresholds.')
  } finally {
    harness.restore()
  }
}

void main().catch((error: unknown) => {
  console.error(error)
  process.exitCode = 1
})
