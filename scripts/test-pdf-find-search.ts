import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { JSDOM } from 'jsdom'
import { initializeMuPdf, mupdf, type OpenDocumentState } from '../src/lightweight-office/pdf/mupdf-engine'
import {
  extractText,
  SEARCH_TEXT_CHUNK_PAGES,
  searchDocumentText,
  searchDocumentTextChunk,
  SELECTABLE_TEXT_PROBE_MAX_PAGES,
} from '../src/lightweight-office/pdf/mupdf-content'
import { MuPdfWorkerClient } from '../src/lightweight-office/pdf/mupdf-client'
import { PdfFontLruCache } from '../src/lightweight-office/pdf/worker/font-cache'
import {
  validPdfResult,
  type PdfOpenResult,
  type PdfRotation,
  type PdfSearchMatch,
  type PdfSearchTextResult,
  type PdfWorkerRequest,
  type PdfWorkerResponse,
} from '../src/lightweight-office/pdf/mupdf-protocol'
import { pdfCanonicalToViewRect, pdfViewToCanonicalRect } from '../src/lightweight-office/pdf/pdf-coordinates'
import {
  computeMatchScrollLeft,
  computeMatchScrollTop,
  findInitialMatchIndex,
  groupPdfMatchesByPage,
  normalizeQuadToRect,
  quadToBBox,
  stepPdfSearchIndex,
} from '../src/lightweight-office/pdf/pdf-search'

const VALID_PNG = Uint8Array.from([
  137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82,
  0, 0, 0, 1, 0, 0, 0, 1, 8, 2, 0, 0, 0, 144, 119, 83, 222,
  0, 0, 0, 12, 73, 68, 65, 84, 8, 215, 99, 248, 207, 192, 0, 0, 3, 1, 1, 0, 24, 221, 141, 176,
  0, 0, 0, 0, 73, 69, 78, 68, 174, 66, 96, 130,
])

function buildMultiPagePdf(pageTexts: Array<string | null>): Uint8Array {
  const pageCount = pageTexts.length
  const fontObjNum = 3
  const objects: string[] = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '', // placeholder for /Pages
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ]
  const kidRefs: string[] = []
  for (let i = 0; i < pageCount; i += 1) {
    const text = pageTexts[i]
    const pageObjNum = objects.length + 1
    kidRefs.push(`${pageObjNum} 0 R`)
    if (text !== null) {
      const contentObjNum = pageObjNum + 1
      const escaped = text.replace(/[()\\]/g, '\\$&')
      const stream = `BT /F1 18 Tf 40 340 Td (${escaped}) Tj ET\n`
      objects.push(
        `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 400] /Resources << /Font << /F1 ${fontObjNum} 0 R >> >> /Contents ${contentObjNum} 0 R >>`,
      )
      objects.push(`<< /Length ${stream.length} >>\nstream\n${stream}endstream`)
    } else {
      objects.push(
        '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 400] /Resources << >> >>',
      )
    }
  }
  objects[1] = `<< /Type /Pages /Kids [${kidRefs.join(' ')}] /Count ${pageCount} >>`

  let pdf = '%PDF-1.4\n'
  const offsets: number[] = []
  objects.forEach((body, index) => {
    offsets[index] = pdf.length
    pdf += `${index + 1} 0 obj\n${body}\nendobj\n`
  })
  const xref = pdf.length
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`
  for (const offset of offsets) pdf += `${String(offset).padStart(10, '0')} 00000 n \n`
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`
  return new TextEncoder().encode(pdf)
}

function makeDocState(bytes: Uint8Array): OpenDocumentState {
  const document = new mupdf.PDFDocument(bytes)
  return {
    documentId: 'test-search-doc',
    document,
    encrypted: false,
    authenticated: true,
    journalEnabled: false,
    savedJournalPosition: 0,
    fonts: new PdfFontLruCache(),
    fontDescriptors: new Map(),
  }
}

function testPureHelpers(): void {
  // Quad to bbox and normalization (including non-zero CropBox offset).
  assert.deepEqual(quadToBBox([10, 20, 60, 20, 10, 40, 60, 40]), [10, 20, 60, 40])
  assert.equal(quadToBBox([10, 20, 30]), null)
  assert.equal(quadToBBox([10, Number.NaN, 60, 20, 10, 40, 60, 40]), null)

  const rect = normalizeQuadToRect([60, 120, 160, 120, 60, 160, 160, 160], [10, 20, 210, 420])
  assert.ok(rect, 'valid quad should normalize')
  assert.ok(Math.abs(rect.x - 0.25) < 1e-6)
  assert.ok(Math.abs(rect.y - 0.25) < 1e-6)
  assert.ok(Math.abs(rect.width - 0.5) < 1e-6)
  assert.ok(Math.abs(rect.height - 0.1) < 1e-6)

  // Degenerate zero-area quad returns null.
  assert.equal(normalizeQuadToRect([50, 50, 50, 50, 50, 50, 50, 50], [0, 0, 200, 400]), null)

  // Rotation roundtrip across 0, 90, 180, 270 degrees.
  for (const rotation of [0, 90, 180, 270] as PdfRotation[]) {
    const view = pdfCanonicalToViewRect(rect, rotation)
    const back = pdfViewToCanonicalRect(view, rotation)
    assert.ok(Math.abs(back.x - rect.x) < 1e-6, `x roundtrip failed for ${rotation}`)
    assert.ok(Math.abs(back.y - rect.y) < 1e-6, `y roundtrip failed for ${rotation}`)
    assert.ok(Math.abs(back.width - rect.width) < 1e-6, `width roundtrip failed for ${rotation}`)
    assert.ok(Math.abs(back.height - rect.height) < 1e-6, `height roundtrip failed for ${rotation}`)
  }

  // Navigation wrapping.
  assert.equal(stepPdfSearchIndex(-1, 0, 1), -1)
  assert.equal(stepPdfSearchIndex(-1, 3, 1), 0)
  assert.equal(stepPdfSearchIndex(-1, 3, -1), 2)
  assert.equal(stepPdfSearchIndex(0, 3, 1), 1)
  assert.equal(stepPdfSearchIndex(2, 3, 1), 0)
  assert.equal(stepPdfSearchIndex(0, 3, -1), 2)
  assert.equal(stepPdfSearchIndex(1, 3, -1), 0)

  // Initial match index selection & grouping.
  const sampleMatches: PdfSearchMatch[] = [
    { pageIndex: 0, rects: [rect] },
    { pageIndex: 2, rects: [rect] },
    { pageIndex: 2, rects: [rect] },
  ]
  assert.equal(findInitialMatchIndex([], 0), -1)
  assert.equal(findInitialMatchIndex(sampleMatches, 0), 0)
  assert.equal(findInitialMatchIndex(sampleMatches, 1), 1)
  assert.equal(findInitialMatchIndex(sampleMatches, 5), 0)

  const grouped = groupPdfMatchesByPage(sampleMatches)
  assert.equal(grouped.get(0)?.length, 1)
  assert.equal(grouped.get(2)?.length, 2)
  assert.equal(grouped.get(2)?.[1]?.matchIndex, 2)

  // Scroll computation stays non-negative across rotations.
  const scrollTop = computeMatchScrollTop(1000, 400, rect, 90, 600)
  assert.ok(Number.isFinite(scrollTop) && scrollTop >= 0)

  // Horizontal scroll computation respects overflow bounds and rotation.
  const rightEdgeRect = { x: 0.85, y: 0.2, width: 0.1, height: 0.05 }
  assert.equal(
    computeMatchScrollLeft(100, 600, rightEdgeRect, 0, 800, 800),
    0,
    'computeMatchScrollLeft must return 0 when there is no horizontal overflow',
  )
  assert.equal(
    computeMatchScrollLeft(24, 1500, rightEdgeRect, 0, 800, 1548),
    748,
    'computeMatchScrollLeft must clamp right-edge match to maxScrollLeft (scrollWidth - viewportWidth)',
  )
  assert.equal(
    computeMatchScrollLeft(24, 1500, { x: 0.6, y: 0.2, width: 0.1, height: 0.05 }, 0, 800, 1548),
    599,
    'computeMatchScrollLeft must center off-screen match horizontally when within overflow bounds',
  )
  const rotatedRightEdge = computeMatchScrollLeft(
    24,
    1500,
    { x: 0.1, y: 0.05, width: 0.2, height: 0.05 },
    90,
    800,
    1548,
  )
  assert.equal(
    rotatedRightEdge,
    748,
    'computeMatchScrollLeft must transform canonical rect under 90-degree rotation',
  )
  for (const rotation of [0, 90, 180, 270] as PdfRotation[]) {
    const left = computeMatchScrollLeft(24, 1500, rect, rotation, 800, 1548)
    assert.ok(Number.isFinite(left) && left >= 0 && left <= 748, `scrollLeft out of bounds for ${rotation}`)
  }
  assert.equal(computeMatchScrollLeft(10, 1500, undefined, 0, 800, 1548), 0)

  // Protocol validation for searchText.
  assert.equal(
    validPdfResult('searchText', {
      query: 'hello',
      matches: sampleMatches,
      truncated: false,
      hasSelectableText: true,
    }),
    true,
  )
  assert.equal(validPdfResult('searchText', { query: 'hello', matches: 'bad' }), false)
  assert.equal(validPdfResult('cancelSearch', {}), false)
}

async function testMuPdfSearchIntegration(): Promise<void> {
  await initializeMuPdf()

  // Multi-page text PDF: hits on page 0 (x2) and page 2 (x1), none on page 1.
  const textState = makeDocState(
    buildMultiPagePdf(['Needle one NEEDLE two', 'Nothing relevant here', 'Third needle on page three']),
  )
  try {
    const res = searchDocumentText(textState, 'needle')
    assert.equal(res.query, 'needle')
    assert.equal(res.hasSelectableText, true)
    assert.equal(res.truncated, false)
    assert.equal(res.matches.length, 3, 'case-insensitive search should find 3 matches across pages')
    assert.deepEqual(res.matches.map((m) => m.pageIndex), [0, 0, 2])
    for (const match of res.matches) {
      assert.ok(match.rects.length >= 1, 'each match should have at least one normalized rect')
      for (const r of match.rects) {
        assert.ok(r.x >= 0 && r.x <= 1 && r.y >= 0 && r.y <= 1)
        assert.ok(r.width > 0 && r.width <= 1 && r.height > 0 && r.height <= 1)
      }
    }

    // Hit cap and truncation flag.
    const capped = searchDocumentText(textState, 'needle', { maxHits: 2 })
    assert.equal(capped.matches.length, 2)
    assert.equal(capped.truncated, true)
    assert.equal(capped.hasSelectableText, true)

    // Non-matching query on a text PDF still reports hasSelectableText = true.
    const miss = searchDocumentText(textState, 'nonexistent-token')
    assert.equal(miss.matches.length, 0)
    assert.equal(miss.hasSelectableText, true)
    assert.equal(miss.truncated, false)

    // Existing extractText remains intact for AI bridge consumers.
    const extracted = extractText(textState, { search: 'needle' })
    assert.ok(extracted.includes('[PDF Search "needle": 2 matching page(s)'), 'extractText contract must stay unchanged')
  } finally {
    textState.document.destroy()
  }

  // Image-only / blank PDF with zero selectable text.
  const scannedState = makeDocState(buildMultiPagePdf([null, null]))
  try {
    const scannedRes = searchDocumentText(scannedState, 'anything')
    assert.equal(scannedRes.matches.length, 0)
    assert.equal(scannedRes.hasSelectableText, false, 'scanned/blank PDF must report hasSelectableText=false')
    assert.equal(scannedRes.truncated, false)
  } finally {
    scannedState.document.destroy()
  }

  // Chunked search parity across >1 chunk (25 pages) and maxHits truncation across chunks.
  const multiChunkTexts = Array.from({ length: 25 }, (_, i) => (
    i === 3 || i === 12 || i === 22 ? `Page ${i + 1} chunked-needle match` : `Page ${i + 1} filler text`
  ))
  const chunkedState = makeDocState(buildMultiPagePdf(multiChunkTexts))
  try {
    const full = searchDocumentText(chunkedState, 'chunked-needle')
    assert.deepEqual(full.matches.map((m) => m.pageIndex), [3, 12, 22])

    const manualMatches: PdfSearchMatch[] = []
    let nextPage = 0
    let hasSelectableText = false
    let probedSelectablePages = 0
    let truncated = false
    let chunkCalls = 0
    while (nextPage < 25) {
      chunkCalls += 1
      const step = searchDocumentTextChunk(chunkedState, 'chunked-needle', {
        startPage: nextPage,
        endPage: Math.min(25, nextPage + SEARCH_TEXT_CHUNK_PAGES),
        maxHits: 100,
        matches: manualMatches,
        hasSelectableText,
        probedSelectablePages,
      })
      nextPage = step.nextPage
      hasSelectableText = step.hasSelectableText
      probedSelectablePages = step.probedSelectablePages
      truncated = step.truncated
      if (truncated) break
    }
    assert.equal(chunkCalls, 3, '25 pages should run in 3 chunks of 10 pages')
    assert.equal(truncated, false)
    assert.equal(hasSelectableText, true)
    assert.deepEqual(manualMatches, full.matches, 'searchDocumentTextChunk must match searchDocumentText output')
  } finally {
    chunkedState.document.destroy()
  }

  // Scanned 35-page PDF: bounded toStructuredText probing on first miss, 0 calls on second miss.
  const scanned35 = makeDocState(buildMultiPagePdf(Array.from({ length: 35 }, () => null)))
  let structuredTextCalls = 0
  const origLoadPage = scanned35.document.loadPage.bind(scanned35.document)
  scanned35.document.loadPage = ((pageIndex: number) => {
    const page = origLoadPage(pageIndex)
    const origToStructuredText = page.toStructuredText.bind(page)
    page.toStructuredText = ((options?: string) => {
      structuredTextCalls += 1
      return origToStructuredText(options)
    }) as typeof page.toStructuredText
    return page
  }) as typeof scanned35.document.loadPage
  try {
    const firstMiss = searchDocumentText(scanned35, 'nonexistent')
    assert.equal(firstMiss.matches.length, 0)
    assert.equal(firstMiss.hasSelectableText, false)
    assert.equal(scanned35.hasSelectableText, false)
    assert.ok(
      structuredTextCalls <= SELECTABLE_TEXT_PROBE_MAX_PAGES,
      `first scanned miss should probe at most ${SELECTABLE_TEXT_PROBE_MAX_PAGES} pages, got ${structuredTextCalls}`,
    )

    structuredTextCalls = 0
    const secondMiss = searchDocumentText(scanned35, 'another-miss')
    assert.equal(secondMiss.matches.length, 0)
    assert.equal(secondMiss.hasSelectableText, false)
    assert.equal(
      structuredTextCalls,
      0,
      'second scanned miss must reuse cached hasSelectableText=false with 0 toStructuredText calls',
    )
  } finally {
    scanned35.document.destroy()
  }
}

async function testWorkerChunkedSearchPreemptionAndCancellation(): Promise<void> {
  const responses: PdfWorkerResponse[] = []
  const waiters = new Map<string, { resolve: (res: PdfWorkerResponse) => void }>()
  const workerSelf = new EventTarget() as EventTarget & {
    postMessage: (message: PdfWorkerResponse, options?: { transfer?: Transferable[] }) => void
  }
  workerSelf.postMessage = (message: PdfWorkerResponse) => {
    responses.push(message)
    const waiter = waiters.get(message.requestId)
    if (waiter) {
      waiters.delete(message.requestId)
      waiter.resolve(message)
    }
  }

  const prevSelfDesc = Object.getOwnPropertyDescriptor(globalThis, 'self')
  Object.defineProperty(globalThis, 'self', { configurable: true, writable: true, value: workerSelf })

  const waitForResponse = (requestId: string, timeoutMs = 10_000): Promise<PdfWorkerResponse> => {
    const existing = responses.find((r) => r.requestId === requestId)
    if (existing) return Promise.resolve(existing)
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        waiters.delete(requestId)
        reject(new Error(`Timed out waiting for worker response ${requestId}`))
      }, timeoutMs)
      waiters.set(requestId, {
        resolve: (res) => {
          clearTimeout(timer)
          resolve(res)
        },
      })
    })
  }

  const send = (req: PdfWorkerRequest): void => {
    workerSelf.dispatchEvent(new MessageEvent('message', { data: req }))
  }

  const docId = 'worker-chunked-search-doc'
  try {
    await import('../src/lightweight-office/pdf/mupdf.worker')
    const pdf60 = buildMultiPagePdf(
      Array.from({ length: 60 }, (_, i) => (
        i === 5 || i === 25 || i === 55
          ? `Page ${i + 1} target-needle value`
          : `Page ${i + 1} body content without hit`
      )),
    )

    send({ type: 'open', requestId: 'open-1', documentId: docId, data: pdf60.slice().buffer })
    const openRes = await waitForResponse('open-1')
    assert.equal(openRes.ok, true, 'worker open should succeed')

    // 1. Preemption: high-priority render enqueued mid-search completes before search finishes.
    send({ type: 'searchText', requestId: 'search-preempt', documentId: docId, query: 'target-needle', epoch: 1 })
    await new Promise((r) => setTimeout(r, 0))
    send({
      type: 'render',
      requestId: 'render-high',
      documentId: docId,
      pageIndex: 0,
      targetWidth: 100,
      rotation: 0,
      priority: 'high',
      format: 'png',
    })
    const [renderRes, searchRes] = await Promise.all([
      waitForResponse('render-high'),
      waitForResponse('search-preempt'),
    ])
    assert.equal(renderRes.ok, true, 'preempting high-priority render should succeed')
    assert.equal(searchRes.ok, true, 'preempted chunked search should still complete')
    const renderOrder = responses.findIndex((r) => r.requestId === 'render-high')
    const searchOrder = responses.findIndex((r) => r.requestId === 'search-preempt')
    assert.ok(
      renderOrder >= 0 && searchOrder >= 0 && renderOrder < searchOrder,
      `high-priority render (idx ${renderOrder}) must preempt and complete before multi-chunk search (idx ${searchOrder})`,
    )
    const searchResult = (searchRes as { ok: true; result: PdfSearchTextResult }).result
    assert.deepEqual(searchResult.matches.map((m) => m.pageIndex), [5, 25, 55])

    // 2. Mid-run cancelSearch with minEpoch aborts active search without posting a late success.
    send({ type: 'searchText', requestId: 'search-cancel-epoch', documentId: docId, query: 'nonexistent', epoch: 2 })
    await new Promise((r) => setTimeout(r, 0))
    send({ type: 'cancelSearch', requestId: 'cancel-1', documentId: docId, minEpoch: 3 })
    const cancelledRes = await waitForResponse('search-cancel-epoch')
    assert.equal(cancelledRes.ok, false)
    assert.equal((cancelledRes as { ok: false; error: { code: string } }).error.code, 'search-cancelled')
    await new Promise((r) => setTimeout(r, 40))
    assert.equal(
      responses.filter((r) => r.requestId === 'search-cancel-epoch').length,
      1,
      'cancelled search must never post a late success response',
    )

    // 3. Mid-run cancelSearch without minEpoch (Find bar close) aborts active search immediately.
    send({ type: 'searchText', requestId: 'search-cancel-all', documentId: docId, query: 'nonexistent', epoch: 3 })
    await new Promise((r) => setTimeout(r, 0))
    send({ type: 'cancelSearch', requestId: 'cancel-2', documentId: docId })
    const cancelledAllRes = await waitForResponse('search-cancel-all')
    assert.equal(cancelledAllRes.ok, false)
    assert.equal((cancelledAllRes as { ok: false; error: { code: string } }).error.code, 'search-cancelled')

    // 4. Newer searchText supersedes an active in-flight searchText.
    send({ type: 'searchText', requestId: 'search-old', documentId: docId, query: 'nonexistent', epoch: 4 })
    await new Promise((r) => setTimeout(r, 0))
    send({ type: 'searchText', requestId: 'search-new', documentId: docId, query: 'target-needle', epoch: 5 })
    const [oldRes, newRes] = await Promise.all([
      waitForResponse('search-old'),
      waitForResponse('search-new'),
    ])
    assert.equal(oldRes.ok, false)
    assert.equal((oldRes as { ok: false; error: { code: string } }).error.code, 'search-cancelled')
    assert.equal(newRes.ok, true)
    assert.deepEqual(
      (newRes as { ok: true; result: PdfSearchTextResult }).result.matches.map((m) => m.pageIndex),
      [5, 25, 55],
    )

    // 5. Closing document aborts active search with stale-document and posts no late success.
    send({ type: 'searchText', requestId: 'search-before-close', documentId: docId, query: 'nonexistent', epoch: 6 })
    await new Promise((r) => setTimeout(r, 0))
    send({ type: 'close', requestId: 'close-1', documentId: docId })
    const [staleRes, closeRes] = await Promise.all([
      waitForResponse('search-before-close'),
      waitForResponse('close-1'),
    ])
    assert.equal(staleRes.ok, false)
    assert.equal((staleRes as { ok: false; error: { code: string } }).error.code, 'stale-document')
    assert.equal(closeRes.ok, true)
    await new Promise((r) => setTimeout(r, 40))
    assert.equal(
      responses.filter((r) => r.requestId === 'search-before-close').length,
      1,
      'search aborted by close must never post a late success response',
    )
  } finally {
    if (prevSelfDesc) Object.defineProperty(globalThis, 'self', prevSelfDesc)
    else delete (globalThis as Record<string, unknown>).self
  }
}

async function testClientCancellation(): Promise<void> {
  class StubWorker extends EventTarget {
    readonly posted: PdfWorkerRequest[] = []
    postMessage(req: PdfWorkerRequest): void {
      this.posted.push(structuredClone(req))
    }
    terminate(): void {}
  }
  const worker = new StubWorker()
  const client = new MuPdfWorkerClient('cancel-search-doc', { worker: worker as unknown as Worker })
  try {
    const p1 = client.searchText('first', { epoch: 1 })
    const p2 = client.searchText('second', { epoch: 2 })
    client.cancelSearch({ minEpoch: 2 })
    await assert.rejects(
      p1,
      (error: unknown) => error instanceof Error && 'code' in error && error.code === 'search-cancelled',
      'older epoch search should be rejected with search-cancelled',
    )
    assert.equal(client.isDegraded, false, 'cancelSearch must not degrade the worker client')
    const req2 = worker.posted.find((r) => r.type === 'searchText' && r.query === 'second')!
    const expected: PdfSearchTextResult = {
      query: 'second',
      matches: [{ pageIndex: 0, rects: [{ x: 0.1, y: 0.2, width: 0.3, height: 0.05 }] }],
      truncated: false,
      hasSelectableText: true,
    }
    worker.dispatchEvent(new MessageEvent('message', {
      data: { requestId: req2.requestId, documentId: 'cancel-search-doc', ok: true, result: expected },
    }))
    const resolved = await p2
    assert.deepEqual(resolved, expected)
  } finally {
    client.dispose()
  }
}

async function flushUi(act: (fn: () => Promise<void> | void) => Promise<void>, ticks = 6): Promise<void> {
  for (let i = 0; i < ticks; i += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 25))
    })
  }
}

async function testPdfViewerFindFlow(): Promise<void> {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div><div data-testid="terminal-view"><input id="term-input" /></div><div class="monaco-editor"><textarea id="monaco-input"></textarea></div></body></html>', {
    url: 'http://localhost/',
    pretendToBeVisual: true,
  })

  class NoopObserver {
    observe() {}
    unobserve() {}
    disconnect() {}
  }
  Object.defineProperty(dom.window, 'matchMedia', {
    configurable: true,
    writable: true,
    value: (query: string) => ({
      matches: false,
      media: query,
      onchange: null,
      addEventListener() {},
      removeEventListener() {},
      addListener() {},
      removeListener() {},
      dispatchEvent: () => false,
    }),
  })
  dom.window.HTMLElement.prototype.scrollTo = function scrollToStub(options?: ScrollToOptions | number, y?: number) {
    if (typeof options === 'object' && options !== null) {
      if (typeof options.top === 'number') this.scrollTop = options.top
      if (typeof options.left === 'number') this.scrollLeft = options.left
    } else if (typeof options === 'number') {
      this.scrollLeft = options
      if (typeof y === 'number') this.scrollTop = y
    }
  }
  const origCreateObjectURL = URL.createObjectURL
  const origRevokeObjectURL = URL.revokeObjectURL
  URL.createObjectURL = () => 'blob:http://localhost/mock-pdf-page'
  URL.revokeObjectURL = () => {}

  let mockSearchResponse: PdfSearchTextResult = {
    query: 'needle',
    matches: [
      { pageIndex: 0, rects: [{ x: 0.1, y: 0.2, width: 0.2, height: 0.05 }] },
      { pageIndex: 0, rects: [{ x: 0.4, y: 0.5, width: 0.2, height: 0.05 }] },
      { pageIndex: 2, rects: [{ x: 0.2, y: 0.3, width: 0.25, height: 0.05 }] },
    ],
    truncated: false,
    hasSelectableText: true,
  }

  class MockPdfWorker extends EventTarget {
    static latest: MockPdfWorker | undefined
    readonly requests: PdfWorkerRequest[] = []
    constructor() {
      super()
      MockPdfWorker.latest = this
    }
    postMessage(request: PdfWorkerRequest): void {
      const req = structuredClone(request)
      this.requests.push(req)
      if (req.type === 'cancelRenders' || req.type === 'cancelTextLayers' || req.type === 'cancelPageLinks' || req.type === 'cancelSearch') {
        return
      }
      queueMicrotask(() => {
        let result: unknown
        switch (req.type) {
          case 'open': {
            const opened: PdfOpenResult = {
              annotations: [],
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
              pages: [
                { index: 0, width: 300, height: 400 },
                { index: 1, width: 300, height: 400 },
                { index: 2, width: 300, height: 400 },
              ],
            }
            result = opened
            break
          }
          case 'render':
            result = req.format === 'png'
              ? {
                  pageIndex: req.pageIndex,
                  width: 300,
                  height: 400,
                  png: VALID_PNG.buffer.slice(0),
                }
              : {
                  pageIndex: req.pageIndex,
                  width: 1,
                  height: 1,
                  rgba: new Uint8Array([255, 255, 255, 255]).buffer,
                }
            break
          case 'loadTextLayer':
            result = { pageIndex: req.pageIndex, lines: [], paragraphs: [], images: [] }
            break
          case 'loadOutline':
          case 'loadPageLinks':
            result = []
            break
          case 'searchText':
            result = { ...mockSearchResponse, query: req.query }
            break
          case 'rotatePages':
            result = {
              annotations: [],
              canUndo: true,
              canRedo: false,
              dirty: true,
              pages: [
                { index: 0, width: 400, height: 300 },
                { index: 1, width: 300, height: 400 },
                { index: 2, width: 300, height: 400 },
              ],
            }
            break
          case 'reorderPages':
            result = {
              annotations: [],
              canUndo: true,
              canRedo: false,
              dirty: true,
              pages: [
                { index: 0, width: 300, height: 400 },
                { index: 1, width: 300, height: 400 },
                { index: 2, width: 300, height: 400 },
              ],
            }
            break
          case 'close':
            result = { closed: true }
            break
          default:
            result = { annotations: [], canUndo: false, canRedo: false, dirty: false }
        }
        this.dispatchEvent(new MessageEvent('message', {
          data: { requestId: req.requestId, documentId: req.documentId, ok: true, result },
        }))
      })
    }
    terminate(): void {}
  }

  const env: Record<string, unknown> = {
    window: dom.window,
    document: dom.window.document,
    navigator: dom.window.navigator,
    HTMLElement: dom.window.HTMLElement,
    Element: dom.window.Element,
    Node: dom.window.Node,
    Text: dom.window.Text,
    MouseEvent: dom.window.MouseEvent,
    PointerEvent: dom.window.MouseEvent,
    KeyboardEvent: dom.window.KeyboardEvent,
    FocusEvent: dom.window.FocusEvent,
    ResizeObserver: NoopObserver,
    IntersectionObserver: NoopObserver,
    Worker: MockPdfWorker,
    requestAnimationFrame: (cb: FrameRequestCallback) => setTimeout(() => cb(Date.now()), 0),
    cancelAnimationFrame: (id: number) => clearTimeout(id),
    IS_REACT_ACT_ENVIRONMENT: true,
  }
  const saved = new Map<string, PropertyDescriptor | undefined>()
  for (const [key, value] of Object.entries(env)) {
    saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key))
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value })
  }

  const { configureTauriBindings, desktopApi } = await import('../src/platform')
  const { act, createElement } = await import('react')
  const { createRoot } = await import('react-dom/client')
  const viewerModulePath = '../src/lightweight-office/editors/PdfViewer'
  const { PdfViewer } = await import(viewerModulePath)

  const pdfBytes = new TextEncoder().encode('%PDF-1.7\nminimal mock')
  configureTauriBindings({
    invoke: async <T,>(command: string): Promise<T> => {
      if (command === 'documents_read_file') return pdfBytes as T
      if (command === 'files_stat') {
        return { exists: true, size: pdfBytes.byteLength, modifiedAt: 1_700_000_000_000, createdAt: 1_700_000_000_000, extension: 'pdf' } as T
      }
      if (command === 'documents_list_fonts') return [] as T
      return null as T
    },
  })
  desktopApi.files.registerGrant({ path: '/mock/find-bar.pdf', grantId: 'mock-find-grant' })

  const host = dom.window.document.getElementById('root')!
  const root = createRoot(host)
  try {
    let ready = false
    await act(async () => {
      root.render(createElement(PdfViewer, {
        filePath: '/mock/find-bar.pdf',
        onReady: () => { ready = true },
        onDirty: () => {},
        onSaveSuccess: () => {},
        onRegisterSave: () => {},
      }))
    })
    await flushUi(act, 8)
    assert.equal(ready, true, 'PdfViewer should open')

    // 1. Blocked targets (terminal, Monaco, modal dialog) must NOT open PDF find bar on Ctrl+F.
    for (const id of ['term-input', 'monaco-input']) {
      const target = dom.window.document.getElementById(id)!
      await act(async () => {
        target.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'f', code: 'KeyF', ctrlKey: true, bubbles: true, cancelable: true }))
      })
      assert.equal(host.querySelector('[data-testid="pdf-find-bar"]'), null, `Ctrl+F must be blocked in #${id}`)
    }
    const modalDialog = dom.window.document.createElement('div')
    modalDialog.setAttribute('role', 'dialog')
    modalDialog.setAttribute('aria-modal', 'true')
    const modalInput = dom.window.document.createElement('input')
    modalInput.id = 'modal-input'
    modalDialog.appendChild(modalInput)
    dom.window.document.body.appendChild(modalDialog)
    try {
      await act(async () => {
        modalInput.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'f', code: 'KeyF', ctrlKey: true, bubbles: true, cancelable: true }))
      })
      assert.equal(host.querySelector('[data-testid="pdf-find-bar"]'), null, 'Ctrl+F must be blocked in #modal-input')
      await act(async () => {
        dom.window.document.body.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'f', code: 'KeyF', ctrlKey: true, bubbles: true, cancelable: true }))
      })
      assert.equal(host.querySelector('[data-testid="pdf-find-bar"]'), null, 'Ctrl+F on body must be blocked while modal dialog is open')
    } finally {
      modalDialog.remove()
    }

    // 2. Ctrl+F on body opens and focuses the PDF find bar and calls preventDefault.
    const ctrlFEvent = new dom.window.KeyboardEvent('keydown', {
      key: 'f',
      code: 'KeyF',
      ctrlKey: true,
      bubbles: true,
      cancelable: true,
    })
    await act(async () => {
      dom.window.document.body.dispatchEvent(ctrlFEvent)
    })
    await flushUi(act, 2)
    assert.equal(ctrlFEvent.defaultPrevented, true, 'Ctrl+F must prevent native browser find')
    const findInput = host.querySelector('[data-testid="pdf-find-input"]') as HTMLInputElement | null
    assert.ok(findInput, 'Ctrl+F must open the find bar')
    assert.equal(dom.window.document.activeElement, findInput, 'Ctrl+F must focus the find input')

    // 3. Typing a query runs searchText, displays 1 / 3, and mounts highlight overlays.
    const nativeSetter = Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, 'value')!.set!
    await act(async () => {
      nativeSetter.call(findInput, 'needle')
      findInput.dispatchEvent(new dom.window.Event('input', { bubbles: true }))
    })
    await flushUi(act, 8)
    assert.equal(host.querySelector('[data-testid="pdf-find-count"]')?.textContent?.trim(), '1 / 3')
    const page0Highlights = host.querySelectorAll('[data-testid="pdf-search-highlights-0"] [data-pdf-search-match]')
    assert.equal(page0Highlights.length, 2, 'page 0 should render 2 highlight overlays')
    assert.equal(page0Highlights[0]?.getAttribute('data-pdf-search-active'), 'true')

    // 4. Enter advances to 2 / 3; Shift+Enter returns to 1 / 3; Shift+Enter again wraps to 3 / 3 (page 3).
    await act(async () => {
      findInput.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
    })
    assert.equal(host.querySelector('[data-testid="pdf-find-count"]')?.textContent?.trim(), '2 / 3')

    await act(async () => {
      findInput.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Enter', shiftKey: true, bubbles: true, cancelable: true }))
    })
    assert.equal(host.querySelector('[data-testid="pdf-find-count"]')?.textContent?.trim(), '1 / 3')

    await act(async () => {
      findInput.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Enter', shiftKey: true, bubbles: true, cancelable: true }))
    })
    assert.equal(host.querySelector('[data-testid="pdf-find-count"]')?.textContent?.trim(), '3 / 3')
    const pageInput = host.querySelector('[data-testid="pdf-page-input"]') as HTMLInputElement | null
    assert.equal(pageInput?.value, '3', 'wrapping to match 3 should jump to page 3')

    // 5. Horizontal scroll brings off-screen right-edge match into view at high zoom.
    const scroller = host.querySelector('[data-pdf-pages-list]')?.parentElement as HTMLElement | null
    const page0El = host.querySelector('[data-page-num="1"]') as HTMLElement | null
    assert.ok(scroller && page0El, 'scroller and page 1 element should exist')
    Object.defineProperty(scroller, 'clientWidth', { configurable: true, value: 400 })
    Object.defineProperty(scroller, 'scrollWidth', { configurable: true, value: 1200 })
    Object.defineProperty(scroller, 'clientHeight', { configurable: true, value: 600 })
    scroller.getBoundingClientRect = () => ({ left: 0, top: 0, right: 400, bottom: 600, width: 400, height: 600, x: 0, y: 0, toJSON() {} })
    page0El.getBoundingClientRect = () => ({ left: 20, top: 20, right: 1180, bottom: 1620, width: 1160, height: 1600, x: 20, y: 20, toJSON() {} })
    mockSearchResponse = {
      query: 'right-edge',
      matches: [{ pageIndex: 0, rects: [{ x: 0.85, y: 0.2, width: 0.1, height: 0.05 }] }],
      truncated: false,
      hasSelectableText: true,
    }
    await act(async () => {
      nativeSetter.call(findInput, 'right-edge')
      findInput.dispatchEvent(new dom.window.Event('input', { bubbles: true }))
    })
    await flushUi(act, 8)
    assert.ok(
      scroller.scrollLeft > 0,
      `scrollToSearchMatch must scroll horizontally to reveal right-edge match, got scrollLeft=${scroller.scrollLeft}`,
    )

    // Restore original mockSearchResponse and re-query before rotation check.
    mockSearchResponse = {
      query: 'needle',
      matches: [
        { pageIndex: 0, rects: [{ x: 0.1, y: 0.2, width: 0.2, height: 0.05 }] },
        { pageIndex: 0, rects: [{ x: 0.4, y: 0.5, width: 0.2, height: 0.05 }] },
        { pageIndex: 2, rects: [{ x: 0.2, y: 0.3, width: 0.25, height: 0.05 }] },
      ],
      truncated: false,
      hasSelectableText: true,
    }
    await act(async () => {
      nativeSetter.call(findInput, 'needle')
      findInput.dispatchEvent(new dom.window.Event('input', { bubbles: true }))
    })
    await flushUi(act, 8)

    // 6. Rotating page 90 deg updates highlight view-space coordinates via pdfCanonicalToViewRect.
    const rotateRightBtn = host.querySelector('[data-testid="pdf-rotate-right"]') as HTMLButtonElement | null
    assert.ok(rotateRightBtn, 'rotate right button should exist')
    await act(async () => {
      rotateRightBtn.click()
    })
    await flushUi(act, 2)
    const rotatedFirst = host.querySelector('[data-testid="pdf-search-highlights-0"] [data-pdf-search-match="0"]') as HTMLElement | null
    assert.ok(rotatedFirst, 'rotated highlight should still render on mounted page 0')
    // Canonical { x: 0.1, y: 0.2, width: 0.2, height: 0.05 } rotated 90deg -> left = (1 - 0.2 - 0.05)*100 = 75%, top = 10%.
    assert.equal(rotatedFirst.style.left, '75%')
    assert.equal(rotatedFirst.style.top, '10%')

    // 6. Scanned PDF notice appears when hasSelectableText is false and matches is empty.
    mockSearchResponse = { query: 'scan', matches: [], truncated: false, hasSelectableText: false }
    await act(async () => {
      nativeSetter.call(findInput, 'scan')
      findInput.dispatchEvent(new dom.window.Event('input', { bubbles: true }))
    })
    await flushUi(act, 8)
    assert.equal(host.querySelector('[data-testid="pdf-find-count"]')?.textContent?.trim(), '0 / 0')
    assert.ok(
      host.querySelector('[data-testid="pdf-find-no-text-notice"]'),
      'scanned PDF with no selectable text should display notice',
    )

    // 7. Escape closes the find bar and clears all highlights.
    await act(async () => {
      findInput.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
    })
    await flushUi(act, 2)
    assert.equal(host.querySelector('[data-testid="pdf-find-bar"]'), null, 'Escape should dismiss find bar')
    assert.equal(host.querySelectorAll('[data-pdf-search-match]').length, 0, 'Escape should remove all highlight overlays')

    // 8. Toolbar Find button opens and toggles the find bar.
    const findBtn = host.querySelector('[data-testid="pdf-find-button"]') as HTMLButtonElement | null
    assert.ok(findBtn, 'toolbar find button should exist')
    await act(async () => {
      findBtn.click()
    })
    await flushUi(act, 2)
    assert.ok(host.querySelector('[data-testid="pdf-find-bar"]'), 'toolbar find button should open find bar')

    // 9. Equal-page-count structural mutations (persistent rotate & reorder) must reload visible
    //    text layers and re-run active search without scrolling or looping on textLayerVersion (#487).
    const worker = MockPdfWorker.latest
    assert.ok(worker, 'MockPdfWorker instance should be captured')

    const activeFindInput = host.querySelector('[data-testid="pdf-find-input"]') as HTMLInputElement | null
    assert.ok(activeFindInput, 'find input should be mounted when find bar is open')
    mockSearchResponse = {
      query: 'needle',
      matches: [{ pageIndex: 0, rects: [{ x: 0.1, y: 0.2, width: 0.2, height: 0.05 }] }],
      truncated: false,
      hasSelectableText: true,
    }
    await act(async () => {
      nativeSetter.call(activeFindInput, 'needle')
      activeFindInput.dispatchEvent(new dom.window.Event('input', { bubbles: true }))
    })
    await flushUi(act, 8)
    assert.equal(host.querySelector('[data-testid="pdf-find-count"]')?.textContent?.trim(), '1 / 1')

    const organizerBtn = host.querySelector('[data-testid="pdf-toggle-organizer"]') as HTMLButtonElement | null
    assert.ok(organizerBtn, 'organizer toggle button should exist')
    await act(async () => {
      organizerBtn.click()
    })
    await flushUi(act, 4)

    const baselineLoadTextLayerCount = worker.requests.filter((r) => r.type === 'loadTextLayer').length
    const baselineSearchCount = worker.requests.filter((r) => r.type === 'searchText').length
    await flushUi(act, 6)
    assert.equal(worker.requests.filter((r) => r.type === 'loadTextLayer').length, baselineLoadTextLayerCount)
    assert.equal(worker.requests.filter((r) => r.type === 'searchText').length, baselineSearchCount)

    mockSearchResponse = {
      query: 'needle',
      matches: [
        { pageIndex: 1, rects: [{ x: 0.3, y: 0.4, width: 0.2, height: 0.05 }] },
        { pageIndex: 2, rects: [{ x: 0.2, y: 0.3, width: 0.25, height: 0.05 }] },
      ],
      truncated: false,
      hasSelectableText: true,
    }
    const organizerRotate1 = host.querySelector('[data-testid="pdf-organizer-rotate-1"]') as HTMLButtonElement | null
    assert.ok(organizerRotate1, 'organizer page 1 rotate button should exist')
    await act(async () => {
      organizerRotate1.click()
    })
    await flushUi(act, 10)
    assert.ok(worker.requests.filter((r) => r.type === 'loadTextLayer').length > baselineLoadTextLayerCount)
    assert.ok(worker.requests.filter((r) => r.type === 'searchText').length > baselineSearchCount)
    assert.equal(host.querySelector('[data-testid="pdf-find-count"]')?.textContent?.trim(), '1 / 2')

    await act(async () => {
      activeFindInput.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
    })
    await flushUi(act, 4)
    assert.equal(host.querySelector('[data-testid="pdf-find-bar"]'), null)
    const closedLoadCount = worker.requests.filter((r) => r.type === 'loadTextLayer').length
    const closedSearchCount = worker.requests.filter((r) => r.type === 'searchText').length
    const moveDown1 = host.querySelector('[data-testid="pdf-organizer-move-down-1"]') as HTMLButtonElement | null
    assert.ok(moveDown1, 'organizer page 1 move-down button should exist')
    await act(async () => {
      moveDown1.click()
    })
    await flushUi(act, 10)
    assert.ok(worker.requests.filter((r) => r.type === 'loadTextLayer').length > closedLoadCount)
    assert.equal(worker.requests.filter((r) => r.type === 'searchText').length, closedSearchCount)
  } finally {
    await act(async () => {
      root.unmount()
    })
    desktopApi.files.forgetGrant('/mock/find-bar.pdf')
    configureTauriBindings(undefined)
    URL.createObjectURL = origCreateObjectURL
    URL.revokeObjectURL = origRevokeObjectURL
    for (const [key, desc] of saved) {
      if (desc) Object.defineProperty(globalThis, key, desc)
      else delete (globalThis as Record<string, unknown>)[key]
    }
    dom.window.close()
  }
}

function testPdfViewerRevisionDepsContract(): void {
  const viewerPath = path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    '../src/lightweight-office/editors/PdfViewer.tsx',
  )
  const source = fs.readFileSync(viewerPath, 'utf8')
  assert.match(source, /const \[structureVersion, setStructureVersion\] = useState\(0\)/)
  assert.match(source, /const \[searchRevision, setSearchRevision\] = useState\(0\)/)
  const textLayerEffectMatch = source.match(/\/\/ 可见页的结构化文字层懒加载[\s\S]*?client\.loadTextLayer\(pageIndex, priority\)[\s\S]*?\}, \[([^\]]+)\]\)/)
  assert.ok(textLayerEffectMatch)
  assert.ok(textLayerEffectMatch[1].includes('structureVersion'))
  assert.ok(!textLayerEffectMatch[1].includes('textLayerVersion'))
  const searchEffectMatch = source.match(/client\.searchText\(trimmed,[\s\S]*?\}, \[([^\]]+)\]\)/)
  assert.ok(searchEffectMatch)
  assert.ok(searchEffectMatch[1].includes('searchRevision'))
  const searchRevisionBumps = source.match(/setSearchRevision\(\(value\) => value \+ 1\)/g) ?? []
  assert.ok(searchRevisionBumps.length >= 6, `expected >= 6 setSearchRevision increments, got ${searchRevisionBumps.length}`)
}

async function main(): Promise<void> {
  testPureHelpers()
  testPdfViewerRevisionDepsContract()
  await testMuPdfSearchIntegration()
  await testWorkerChunkedSearchPreemptionAndCancellation()
  await testClientCancellation()
  await testPdfViewerFindFlow()
  console.log('PDF find bar & MuPDF worker search regression tests passed')
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
