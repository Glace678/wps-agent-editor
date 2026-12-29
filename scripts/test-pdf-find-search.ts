import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { JSDOM } from 'jsdom'
import { getShrinkStoreCalls, initializeMuPdf, mupdf, type OpenDocumentState } from '../src/lightweight-office/pdf/mupdf-engine'
import { extractText, searchDocumentText } from '../src/lightweight-office/pdf/mupdf-content'
import { upsertTextAnnotation, withOperation } from '../src/lightweight-office/pdf/mupdf-edits'
import { MuPdfWorkerClient, SEARCH_TEXT_CHUNK_PAGES } from '../src/lightweight-office/pdf/mupdf-client'
import { PdfFontLruCache } from '../src/lightweight-office/pdf/worker/font-cache'
import {
  validPdfResult,
  type PdfOpenResult,
  type PdfRotation,
  type PdfSearchMatch,
  type PdfSearchTextResult,
  type PdfWorkerRequest,
} from '../src/lightweight-office/pdf/mupdf-protocol'
import { pdfCanonicalToViewRect, pdfViewToCanonicalRect } from '../src/lightweight-office/pdf/pdf-coordinates'
import {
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

  // Image-only / blank PDF with zero selectable text + cached probe & mutation invalidation.
  const scannedState = makeDocState(buildMultiPagePdf([null, null, null]))
  try {
    let structuredTextCalls = 0
    const origLoadPage = scannedState.document.loadPage.bind(scannedState.document)
    scannedState.document.loadPage = ((pageIndex: number) => {
      const page = origLoadPage(pageIndex)
      const origToStructured = page.toStructuredText.bind(page)
      page.toStructuredText = ((options?: string) => {
        structuredTextCalls += 1
        return origToStructured(options)
      }) as typeof page.toStructuredText
      return page
    }) as typeof scannedState.document.loadPage

    const shrinkBefore = getShrinkStoreCalls()
    const scannedRes = searchDocumentText(scannedState, 'anything')
    assert.equal(scannedRes.matches.length, 0)
    assert.equal(scannedRes.hasSelectableText, false, 'scanned/blank PDF must report hasSelectableText=false')
    assert.equal(scannedRes.truncated, false)
    assert.equal(structuredTextCalls, 3, 'initial scan of 3-page scanned PDF should probe each page once')
    assert.equal(scannedState.hasSelectableText, false, 'full scanned pass should cache hasSelectableText=false')
    assert.ok(getShrinkStoreCalls() > shrinkBefore, 'partial search chunk must call trimStore(0) at chunk end')

    // Subsequent searches on the same scanned document must NOT re-run toStructuredText('').
    const secondScannedRes = searchDocumentText(scannedState, 'another-query')
    assert.equal(secondScannedRes.matches.length, 0)
    assert.equal(secondScannedRes.hasSelectableText, false)
    assert.equal(structuredTextCalls, 3, 'cached scanned PDF must not re-run toStructuredText on repeated searches')

    // Document mutation invalidates cached hasSelectableText so newly added text is discoverable.
    scannedState.document.enableJournal()
    scannedState.journalEnabled = true
    withOperation(scannedState, 'Add text to scanned PDF', () => {
      upsertTextAnnotation(scannedState, {
        id: crypto.randomUUID(),
        type: 'text',
        pageIndex: 1,
        rect: { x: 0.1, y: 0.1, width: 0.5, height: 0.1 },
        text: 'Newly Added Selectable Token',
        font: { fontId: 'builtin:Helvetica', familyName: 'Helvetica', faceIndex: 0, weight: 400, style: 'normal' },
        fontSize: 12,
        underline: false,
        color: '#000000',
      })
    })
    assert.equal(scannedState.hasSelectableText, 'unknown', 'mutation must invalidate cached hasSelectableText')
    const afterEditRes = searchDocumentText(scannedState, 'other-miss')
    assert.ok(structuredTextCalls > 3, 'post-mutation search must re-probe selectable text')
    assert.equal(afterEditRes.matches.length, 0)
  } finally {
    scannedState.document.destroy()
  }

  // Chunked searchText via MuPdfWorkerClient: 25-page parity, exact maxHits truncation boundary,
  // and scanned-document probe caching across multi-chunk searches.
  const pageTexts25 = Array.from({ length: 25 }, (_, i) => {
    if (i === 0) return 'Alpha needle one and needle two'
    if (i === 14) return 'Middle chunk needle three'
    if (i === 23) return 'Final chunk needle four'
    return `Ordinary body text on page ${i + 1}`
  })
  const pdf25Bytes = buildMultiPagePdf(pageTexts25)
  const singlePassState = makeDocState(pdf25Bytes)
  const chunkedWorkerState = makeDocState(pdf25Bytes)
  try {
    class LocalSearchWorker extends EventTarget {
      readonly posted: PdfWorkerRequest[] = []
      postMessage(req: PdfWorkerRequest): void {
        const cloned = structuredClone(req)
        this.posted.push(cloned)
        if (cloned.type === 'cancelSearch') return
        queueMicrotask(() => {
          if (cloned.type === 'open') {
            const pages = Array.from({ length: chunkedWorkerState.document.countPages() }, (_, index) => ({
              index,
              width: 300,
              height: 400,
            }))
            this.dispatchEvent(new MessageEvent('message', {
              data: {
                requestId: cloned.requestId,
                documentId: cloned.documentId,
                ok: true,
                result: {
                  needsPassword: false,
                  encrypted: false,
                  canAnnotate: true,
                  canEdit: true,
                  canAssemble: true,
                  canPrint: true,
                  canCopy: true,
                  hasSignatures: false,
                  pages,
                  annotations: [],
                  canUndo: false,
                  canRedo: false,
                  dirty: false,
                },
              },
            }))
            return
          }
          if (cloned.type === 'searchText') {
            const result = searchDocumentText(chunkedWorkerState, cloned.query, {
              maxHits: cloned.maxHits,
              epoch: cloned.epoch,
              startPage: cloned.startPage,
              endPage: cloned.endPage,
              skipSelectableTextProbe: cloned.skipSelectableTextProbe,
            })
            this.dispatchEvent(new MessageEvent('message', {
              data: { requestId: cloned.requestId, documentId: cloned.documentId, ok: true, result },
            }))
          }
        })
      }
      terminate(): void {}
    }

    const worker = new LocalSearchWorker()
    const client = new MuPdfWorkerClient('chunked-search-parity', { worker: worker as unknown as Worker })
    try {
      await client.open(pdf25Bytes.slice().buffer)
      worker.posted.length = 0

      // 1. Full 25-page search dispatches ceil(25/10)=3 chunks and matches single-pass output identically.
      const chunkedAll = await client.searchText('needle', { epoch: 1 })
      const singleAll = searchDocumentText(singlePassState, 'needle')
      const searchReqs = worker.posted.filter((r) => r.type === 'searchText')
      assert.equal(searchReqs.length, Math.ceil(25 / SEARCH_TEXT_CHUNK_PAGES), '25-page search must split into 3 chunks')
      assert.deepEqual(
        searchReqs.map((r) => [r.startPage, r.endPage]),
        [[1, 10], [11, 20], [21, 25]],
      )
      assert.deepEqual(chunkedAll, singleAll, 'chunked search result must match single-pass search identically')
      assert.equal(searchReqs[1]?.skipSelectableTextProbe, true, 'subsequent chunks should skip probe once selectable text is found')

      // 2. Exact maxHits boundary across chunks (2 matches on chunk 1, 3rd match on chunk 2 -> truncated=true).
      const chunkedExactCap = await client.searchText('needle', { maxHits: 2, epoch: 2 })
      const singleExactCap = searchDocumentText(singlePassState, 'needle', { maxHits: 2 })
      assert.deepEqual(chunkedExactCap, singleExactCap, 'maxHits boundary across chunks must match single-pass truncation')
      assert.equal(chunkedExactCap.matches.length, 2)
      assert.equal(chunkedExactCap.truncated, true)

      // 3. maxHits equal to total matches (4) -> truncated=false.
      const chunkedExactTotal = await client.searchText('needle', { maxHits: 4, epoch: 3 })
      const singleExactTotal = searchDocumentText(singlePassState, 'needle', { maxHits: 4 })
      assert.deepEqual(chunkedExactTotal, singleExactTotal)
      assert.equal(chunkedExactTotal.truncated, false)
    } finally {
      client.dispose()
    }
  } finally {
    singlePassState.document.destroy()
    chunkedWorkerState.document.destroy()
  }

  // Multi-chunk scanned PDF caches hasSelectableText=false after scanning all chunks.
  const scanned25State = makeDocState(buildMultiPagePdf(Array.from({ length: 25 }, () => null)))
  try {
    let scanned25ProbeCalls = 0
    const origLoadPage = scanned25State.document.loadPage.bind(scanned25State.document)
    scanned25State.document.loadPage = ((pageIndex: number) => {
      const page = origLoadPage(pageIndex)
      const origToStructured = page.toStructuredText.bind(page)
      page.toStructuredText = ((options?: string) => {
        scanned25ProbeCalls += 1
        return origToStructured(options)
      }) as typeof page.toStructuredText
      return page
    }) as typeof scanned25State.document.loadPage

    for (const [startPage, endPage] of [[1, 10], [11, 20], [21, 25]] as const) {
      const chunk = searchDocumentText(scanned25State, 'missing', { startPage, endPage })
      assert.equal(chunk.hasSelectableText, false)
    }
    assert.equal(scanned25ProbeCalls, 25)
    assert.equal(scanned25State.hasSelectableText, false, 'completing all chunks on scanned PDF should cache false')

    for (const [startPage, endPage] of [[1, 10], [11, 20], [21, 25]] as const) {
      const chunk = searchDocumentText(scanned25State, 'second-missing', { startPage, endPage })
      assert.equal(chunk.hasSelectableText, false)
    }
    assert.equal(scanned25ProbeCalls, 25, 'second chunked search on scanned PDF must perform 0 toStructuredText calls')
  } finally {
    scanned25State.document.destroy()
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

    // Mid-chunk cancellation via cancelSearch AND higher-epoch supersession on a 25-page document.
    const openPromise = client.open(new ArrayBuffer(8))
    const openReq = [...worker.posted].reverse().find((r) => r.type === 'open')!
    worker.dispatchEvent(new MessageEvent('message', {
      data: {
        requestId: openReq.requestId,
        documentId: 'cancel-search-doc',
        ok: true,
        result: {
          needsPassword: false,
          encrypted: false,
          canAnnotate: true,
          canEdit: true,
          canAssemble: true,
          canPrint: true,
          canCopy: true,
          hasSignatures: false,
          pages: Array.from({ length: 25 }, (_, index) => ({ index, width: 300, height: 400 })),
          annotations: [],
          canUndo: false,
          canRedo: false,
          dirty: false,
        },
      },
    }))
    await openPromise
    worker.posted.length = 0

    // Case A: cancelSearch({ minEpoch }) stops chunk 2 and rejects stale search with search-cancelled.
    const chunkedA = client.searchText('alpha', { epoch: 10 })
    const chunkA1 = worker.posted.find((r): r is Extract<PdfWorkerRequest, { type: 'searchText' }> => r.type === 'searchText' && r.query === 'alpha')!
    assert.equal(chunkA1.startPage, 1)
    assert.equal(chunkA1.endPage, 10)
    client.cancelSearch({ minEpoch: 11 })
    await assert.rejects(
      chunkedA,
      (error: unknown) => error instanceof Error && 'code' in error && error.code === 'search-cancelled',
    )
    const alphaChunks = worker.posted.filter((r) => r.type === 'searchText' && r.query === 'alpha')
    assert.equal(alphaChunks.length, 1, 'cancelSearch must stop subsequent chunks')

    // Case B: Issuing a higher epoch during chunk 1 stops chunk 2 even without explicit cancelSearch.
    const chunkedB1 = client.searchText('beta', { epoch: 20 })
    const chunkB1Req = worker.posted.find((r) => r.type === 'searchText' && r.query === 'beta')!
    const chunkedB2 = client.searchText('gamma', { epoch: 21 })
    // Resolve chunk 1 of beta AFTER epoch 21 was issued -> beta must reject with search-cancelled and never send chunk 2.
    worker.dispatchEvent(new MessageEvent('message', {
      data: {
        requestId: chunkB1Req.requestId,
        documentId: 'cancel-search-doc',
        ok: true,
        result: { query: 'beta', matches: [], truncated: false, hasSelectableText: true },
      },
    }))
    await assert.rejects(
      chunkedB1,
      (error: unknown) => error instanceof Error && 'code' in error && error.code === 'search-cancelled',
      'higher epoch must stop subsequent chunks and reject stale promise with search-cancelled',
    )
    const betaChunks = worker.posted.filter((r) => r.type === 'searchText' && r.query === 'beta')
    assert.equal(betaChunks.length, 1, 'stale higher-epoch search must not dispatch chunk 2')
    client.cancelSearch()
    await assert.rejects(
      chunkedB2,
      (error: unknown) => error instanceof Error && 'code' in error && error.code === 'search-cancelled',
    )
    assert.equal(client.isDegraded, false, 'chunk cancellation must never degrade the client')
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
    if (typeof options === 'object' && options !== null && typeof options.top === 'number') {
      this.scrollTop = options.top
    } else if (typeof y === 'number') {
      this.scrollTop = y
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

    // 5. Rotating page 90 deg updates highlight view-space coordinates via pdfCanonicalToViewRect.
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
  await testClientCancellation()
  await testPdfViewerFindFlow()
  console.log('PDF find bar & MuPDF worker search regression tests passed')
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
