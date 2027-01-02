import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { JSDOM } from 'jsdom'
import {
  initializeMuPdf,
  mupdf,
  type OpenDocumentState,
} from '../src/lightweight-office/pdf/mupdf-engine'
import { listAnnotations } from '../src/lightweight-office/pdf/mupdf-annotations'
import { textLayerForPage } from '../src/lightweight-office/pdf/mupdf-content'
import {
  beginJournalBatch,
  createMarkupAnnotation,
  endJournalBatch,
  undoJournalOperation,
  withOperation,
} from '../src/lightweight-office/pdf/mupdf-edits'
import type {
  PdfAnnotationRecord,
  PdfMarkupAnnotationRecord,
  PdfMutationResult,
  PdfOpenResult,
  PdfRotation,
  PdfWorkerRequest,
} from '../src/lightweight-office/pdf/mupdf-protocol'
import { PdfFontLruCache } from '../src/lightweight-office/pdf/worker/font-cache'
import { destroyObject, withPdfHandles } from '../src/lightweight-office/pdf/worker/handles'

const EPSILON = 1e-4

function assertClose(actual: number, expected: number, label: string, tolerance = EPSILON): void {
  assert.ok(
    Math.abs(actual - expected) <= tolerance,
    `${label}: expected ${expected} (±${tolerance}), got ${actual}`,
  )
}

function makeRect(left: number, top: number, width: number, height: number): DOMRect {
  return {
    x: left,
    y: top,
    left,
    top,
    right: left + width,
    bottom: top + height,
    width,
    height,
    toJSON: () => ({}),
  } as DOMRect
}

function makeRectList(rects: DOMRect[]): DOMRectList {
  const list = [...rects] as unknown as DOMRectList
  ;(list as unknown as { item: (index: number) => DOMRect | null }).item = (index: number) =>
    rects[index] ?? null
  return list
}

const TOTAL_PAGES = 4

class MockPdfWorker extends EventTarget {
  static latest: MockPdfWorker | undefined
  readonly requests: PdfWorkerRequest[] = []
  readonly annotations: PdfAnnotationRecord[] = []
  failNextCreateMarkupOnPage: number | null = null

  constructor() {
    super()
    MockPdfWorker.latest = this
  }

  private buildMutationResult(): PdfMutationResult {
    return {
      annotations: structuredClone(this.annotations),
      canUndo: this.annotations.length > 0,
      canRedo: false,
      dirty: this.annotations.length > 0,
    }
  }

  postMessage(request: PdfWorkerRequest): void {
    const req = structuredClone(request)
    this.requests.push(req)
    queueMicrotask(() => {
      if (
        req.type === 'createMarkup'
        && this.failNextCreateMarkupOnPage !== null
        && req.annotation.pageIndex === this.failNextCreateMarkupOnPage
      ) {
        this.failNextCreateMarkupOnPage = null
        this.dispatchEvent(new MessageEvent('message', {
          data: {
            requestId: req.requestId,
            documentId: req.documentId,
            ok: false,
            error: {
              code: 'worker-error',
              message: `Simulated createMarkup failure on page ${req.annotation.pageIndex}`,
            },
          },
        }))
        return
      }

      let result: unknown
      switch (req.type) {
        case 'open': {
          const opened: PdfOpenResult = {
            ...this.buildMutationResult(),
            encrypted: false,
            hasSignatures: false,
            canAnnotate: true,
            canEdit: true,
            canAssemble: true,
            canPrint: true,
            canCopy: true,
            needsPassword: false,
            pages: Array.from({ length: TOTAL_PAGES }, (_, index) => ({
              index,
              width: 600,
              height: 800,
            })),
          }
          result = opened
          break
        }
        case 'render': {
          const w = Math.max(1, Math.round(req.targetWidth))
          const h = Math.max(1, Math.round(w * 4 / 3))
          result = {
            pageIndex: req.pageIndex,
            width: w,
            height: h,
            rgba: new ArrayBuffer(w * h * 4),
          }
          break
        }
        case 'loadTextLayer':
          result = {
            pageIndex: req.pageIndex,
            lines: [
              {
                text: `Page ${req.pageIndex + 1} Line 1`,
                x: 0.08,
                y: 0.1,
                width: 0.6,
                height: 0.04,
              },
              {
                text: `Page ${req.pageIndex + 1} Line 2`,
                x: 0.08,
                y: 0.88,
                width: 0.6,
                height: 0.04,
              },
            ],
            paragraphs: [],
            images: [],
          }
          break
        case 'createMarkup':
          this.annotations.push(req.annotation)
          result = this.buildMutationResult()
          break
        case 'beginBatch':
          result = { active: true }
          break
        case 'endBatch':
          result = this.buildMutationResult()
          break
        case 'loadOutline':
        case 'loadPageLinks':
          result = []
          break
        default:
          result = this.buildMutationResult()
      }
      this.dispatchEvent(new MessageEvent('message', {
        data: { requestId: req.requestId, documentId: req.documentId, ok: true, result },
      }))
    })
  }

  terminate(): void {}
}

async function flushUi(act: (fn: () => Promise<void> | void) => Promise<void>, ticks = 6): Promise<void> {
  for (let i = 0; i < ticks; i += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10))
    })
  }
}

function createMuPdfState(pdfBytes: Uint8Array, id: string): OpenDocumentState {
  const document = new mupdf.PDFDocument(pdfBytes)
  document.enableJournal()
  return {
    documentId: id,
    document,
    encrypted: false,
    authenticated: true,
    journalEnabled: true,
    savedJournalPosition: 0,
    fonts: new PdfFontLruCache(),
    fontDescriptors: new Map(),
    annotationsByPage: new Map(),
    annotationPageById: new Map(),
  }
}

function destroyMuPdfState(state: OpenDocumentState): void {
  state.fonts.clear()
  state.fontDescriptors.clear()
  state.annotationsByPage?.clear()
  state.annotationPageById?.clear()
  destroyObject(state.document)
}

function buildRotatedCropBoxMultiPagePdf(): Uint8Array {
  return withPdfHandles((own) => {
    const doc = own(new mupdf.PDFDocument())
    const font = own(doc.addSimpleFont(own(new mupdf.Font('Helvetica'))))
    const configs: Array<{ rotate: PdfRotation; cropBox?: [number, number, number, number]; text: string }> = [
      { rotate: 0, text: 'Page 1 Normal Text' },
      { rotate: 90, cropBox: [80, 100, 520, 760], text: 'Page 2 Rotate 90 CropBox' },
      { rotate: 180, cropBox: [40, 60, 560, 800], text: 'Page 3 Rotate 180 CropBox' },
      { rotate: 270, cropBox: [60, 90, 540, 780], text: 'Page 4 Rotate 270 CropBox' },
    ]
    for (const cfg of configs) {
      const page = own(
        doc.addPage(
          [0, 0, 600, 840],
          0,
          { Font: { F1: font } },
          `BT /F1 18 Tf 120 420 Td (${cfg.text}) Tj ET`,
        ),
      )
      if (cfg.cropBox) {
        const crop = own(doc.newArray())
        for (const v of cfg.cropBox) {
          crop.push(own(doc.newReal(v)))
        }
        page.put('CropBox', crop)
      }
      if (cfg.rotate !== 0) {
        page.put('Rotate', own(doc.newInteger(cfg.rotate)))
      }
      doc.insertPage(-1, page)
    }
    const buf = own(doc.saveToBuffer(''))
    return Uint8Array.from(buf.asUint8Array())
  })
}

async function runMuPdfBatchUndoAndRotationTest(
  partitionPdfSelectionRectsByPage: typeof import('../src/lightweight-office/editors/PdfViewer').partitionPdfSelectionRectsByPage,
): Promise<void> {
  await initializeMuPdf()
  const pdfBytes = buildRotatedCropBoxMultiPagePdf()
  const state = createMuPdfState(pdfBytes, 'cross-page-markup-mupdf')
  try {
    const pageRects = [
      makeRect(0, 0, 600, 840),
      makeRect(0, 856, 660, 440),
      makeRect(0, 1312, 520, 740),
      makeRect(0, 2068, 690, 480),
    ]
    const candidates = pageRects.map((rect, pageIndex) => ({
      pageIndex,
      rect,
      textLines: textLayerForPage(state, pageIndex).lines,
    }))

    // Select a region on every page (pages 0..3 with Rotate 0/90/180/270 + non-zero CropBox)
    const clientRects = [
      makeRect(100, 380, 200, 28),
      makeRect(120, 920, 180, 32),
      makeRect(90, 1500, 210, 30),
      makeRect(140, 2150, 190, 28),
    ]

    const partitioned = partitionPdfSelectionRectsByPage(clientRects, candidates, 0)
    assert.equal(partitioned.length, 4, 'should partition rects across all 4 rotated/CropBox pages')

    const records: PdfMarkupAnnotationRecord[] = partitioned.map((entry) => ({
      id: crypto.randomUUID(),
      type: 'highlight',
      pageIndex: entry.pageIndex,
      rect: entry.rect,
      quadPoints: entry.quadPoints,
      color: '#facc15',
      opacity: 0.4,
      contents: '',
      origin: 'wae',
    }))

    // Commit all 4 markups inside a single MuPDF journal batch
    beginJournalBatch(state)
    try {
      for (const record of records) {
        withOperation(state, 'Create PDF markup annotation', () => {
          createMarkupAnnotation(state, record)
        }, 'annotate')
      }
    } finally {
      endJournalBatch(state)
    }

    const created = listAnnotations(state)
    assert.equal(created.length, 4, 'all 4 cross-page markups should be persisted in MuPDF')
    for (const record of records) {
      const persisted = created.find((a) => a.id === record.id) as PdfMarkupAnnotationRecord | undefined
      assert.ok(persisted, `annotation on page ${record.pageIndex} should be persisted`)
      assert.equal(persisted.pageIndex, record.pageIndex)
      assert.equal(persisted.quadPoints.length, record.quadPoints.length)
      for (let i = 0; i < 8; i++) {
        assertClose(
          persisted.quadPoints[0][i],
          record.quadPoints[0][i],
          `page ${record.pageIndex} quadPoints[0][${i}]`,
          0.01,
        )
      }
    }

    // Single undo must remove all 4 cross-page markups
    undoJournalOperation(state)
    const afterUndo = listAnnotations(state)
    assert.equal(afterUndo.length, 0, 'single undo must revert all batched cross-page markups')

    // Single redo must restore all 4 cross-page markups
    assert.equal(state.document.canRedo(), true, 'document should be redoable after undoing batch')
    state.document.redo()
    const afterRedo = listAnnotations(state)
    assert.equal(afterRedo.length, 4, 'single redo must restore all batched cross-page markups')
  } finally {
    destroyMuPdfState(state)
  }
}

async function run(): Promise<void> {
  const dom = new JSDOM(
    '<!doctype html><html><body><div id="outside-sidebar">Outside Sidebar Text</div><div id="root"></div></body></html>',
    {
      url: 'http://localhost/',
      pretendToBeVisual: true,
    },
  )

  Object.defineProperty(dom.window.HTMLElement.prototype, 'isContentEditable', {
    configurable: true,
    get(this: HTMLElement) {
      return this.contentEditable === 'true' || this.getAttribute('contenteditable') === 'true'
    },
  })
  class NoopResizeObserver {
    observe() {}
    unobserve() {}
    disconnect() {}
  }
  class NoopIntersectionObserver {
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
  const origCreateObjectURL = URL.createObjectURL
  const origRevokeObjectURL = URL.revokeObjectURL
  URL.createObjectURL = () => 'blob:http://localhost/mock-pdf-page'
  URL.revokeObjectURL = () => {}

  const env: Record<string, unknown> = {
    window: dom.window,
    document: dom.window.document,
    navigator: dom.window.navigator,
    HTMLElement: dom.window.HTMLElement,
    HTMLInputElement: dom.window.HTMLInputElement,
    HTMLTextAreaElement: dom.window.HTMLTextAreaElement,
    HTMLSelectElement: dom.window.HTMLSelectElement,
    Element: dom.window.Element,
    Node: dom.window.Node,
    Text: dom.window.Text,
    MouseEvent: dom.window.MouseEvent,
    PointerEvent: dom.window.MouseEvent,
    KeyboardEvent: dom.window.KeyboardEvent,
    FocusEvent: dom.window.FocusEvent,
    ResizeObserver: NoopResizeObserver,
    IntersectionObserver: NoopIntersectionObserver,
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

  if (!process.env.TSX_TSCONFIG_PATH) {
    process.env.TSX_TSCONFIG_PATH = path.resolve(
      path.dirname(fileURLToPath(import.meta.url)),
      '../tsconfig.web.json',
    )
    const tsxCjs = await import('tsx/cjs/api')
    tsxCjs.register()
  }

  const { desktopApi } = await import('../src/platform/desktop')
  const { configureTauriBindings } = await import('../src/platform/transport')
  const { act, createElement } = await import('react')
  const { createRoot } = await import('react-dom/client')
  const {
    PdfViewer,
    partitionPdfSelectionRectsByPage,
  } = await import('../src/lightweight-office/editors/PdfViewer')

  // 1. Pure unit tests for partitionPdfSelectionRectsByPage
  {
    const p0Rect = makeRect(20, 16, 600, 800)
    const p1Rect = makeRect(20, 832, 600, 800)
    const p2Rect = makeRect(20, 1648, 600, 800)

    // 3-page span where middle page has no rects -> only pages 0 and 2 returned, sorted ascending
    const partitioned = partitionPdfSelectionRectsByPage(
      [
        makeRect(80, 740, 300, 24),
        makeRect(80, 1700, 260, 24),
      ],
      [
        { pageIndex: 2, rect: p2Rect },
        { pageIndex: 0, rect: p0Rect },
        { pageIndex: 1, rect: p1Rect },
      ],
      0,
    )
    assert.deepEqual(
      partitioned.map((p) => p.pageIndex),
      [0, 2],
      '3-page span with empty middle page must only produce markups for pages 0 and 2 in ascending order',
    )

    // Sub-1px rects are ignored
    const empty = partitionPdfSelectionRectsByPage(
      [makeRect(80, 740, 0.5, 20), makeRect(80, 740, 20, 0.4)],
      [{ pageIndex: 0, rect: p0Rect }],
      0,
    )
    assert.equal(empty.length, 0, 'sub-1px rects must produce 0 partitioned markups')
  }

  // 2. Real MuPDF engine integration: batch undo/redo + Rotate 90/180/270 + CropBox
  await runMuPdfBatchUndoAndRotationTest(partitionPdfSelectionRectsByPage)

  // 3. Mounted PdfViewer JSDOM tests
  const pdfBytes = new TextEncoder().encode('%PDF-1.7\nminimal mock')
  configureTauriBindings({
    invoke: async <T,>(command: string): Promise<T> => {
      if (command === 'documents_read_file') return pdfBytes as T
      if (command === 'files_stat') {
        return {
          exists: true,
          size: pdfBytes.byteLength,
          modifiedAt: 1_700_000_000_000,
          createdAt: 1_700_000_000_000,
          extension: 'pdf',
        } as T
      }
      if (command === 'documents_list_fonts') return [] as T
      return null as T
    },
  })
  desktopApi.files.registerGrant({ path: '/mock/cross-page.pdf', grantId: 'mock-cross-page-grant' })

  const host = dom.window.document.getElementById('root')!
  const root = createRoot(host)
  let ready = false

  try {
    await act(async () => {
      root.render(createElement(PdfViewer, {
        filePath: '/mock/cross-page.pdf',
        onReady: () => { ready = true },
        onDirty: () => {},
        onSaveSuccess: () => {},
        onRegisterSave: () => {},
      }))
    })
    await flushUi(act, 12)
    assert.equal(ready, true, 'PdfViewer should open mock PDF')

    const worker = MockPdfWorker.latest!
    assert.ok(worker, 'MockPdfWorker should be instantiated')

    const scroller = host.querySelector('[data-pdf-scroll-container]') as HTMLDivElement
    assert.ok(scroller, 'PDF scroll container should exist')

    const PAGE_WIDTH = 600
    const PAGE_HEIGHT = 800
    const PAGE_GAP = 16
    let twoPageLayout = false

    Object.defineProperty(scroller, 'clientWidth', { configurable: true, value: 1280 })
    Object.defineProperty(scroller, 'clientHeight', { configurable: true, value: 2600 })
    Object.defineProperty(scroller, 'scrollHeight', {
      configurable: true,
      value: 16 + TOTAL_PAGES * (PAGE_HEIGHT + PAGE_GAP),
    })
    scroller.getBoundingClientRect = () => makeRect(0, 0, 1280, 2600)

    const getPageRect = (idx: number): DOMRect => {
      if (twoPageLayout) {
        const col = idx % 2
        const row = Math.floor(idx / 2)
        const left = 20 + col * (PAGE_WIDTH + PAGE_GAP)
        const top = 16 + row * (PAGE_HEIGHT + PAGE_GAP)
        return makeRect(left, top, PAGE_WIDTH, PAGE_HEIGHT)
      }
      return makeRect(20, 16 + idx * (PAGE_HEIGHT + PAGE_GAP), PAGE_WIDTH, PAGE_HEIGHT)
    }

    const wirePageRects = () => {
      scroller.querySelectorAll('[data-page-num]').forEach((node: Element) => {
        const pageEl = node as HTMLElement
        const idx = Number(pageEl.dataset.pageNum) - 1
        pageEl.getBoundingClientRect = () => getPageRect(idx)
      })
      scroller.querySelectorAll('[data-edit-page]').forEach((node: Element) => {
        const editEl = node as HTMLElement
        const idx = Number(editEl.dataset.editPage)
        editEl.getBoundingClientRect = () => getPageRect(idx)
      })
    }

    wirePageRects()
    await act(async () => {
      scroller.dispatchEvent(new dom.window.Event('scroll'))
    })
    await flushUi(act, 10)
    wirePageRects()

    // Enter edit mode, open organizer (to observe thumbnail invalidation), and activate Highlight tool
    const editBtn = host.querySelector('[data-testid="pdf-edit-mode"]') as HTMLButtonElement
    assert.ok(editBtn, 'edit mode button should exist')
    await act(async () => { editBtn.click() })
    await flushUi(act, 6)

    const organizerBtn = host.querySelector('[data-testid="pdf-toggle-organizer"]') as HTMLButtonElement
    assert.ok(organizerBtn, 'organizer toggle button should exist')
    await act(async () => { organizerBtn.click() })
    await flushUi(act, 6)

    const highlightBtn = host.querySelector('[data-testid="pdf-tool-highlight"]') as HTMLButtonElement
    assert.ok(highlightBtn, 'highlight tool button should exist')
    await act(async () => { highlightBtn.click() })
    await flushUi(act, 6)
    wirePageRects()

    const getTextNodeOnPage = (pageIndex: number, lineIndex = 0): Text => {
      const layer = host.querySelector(`[data-testid="pdf-text-layer-${pageIndex}"]`)
      assert.ok(layer, `text layer for page ${pageIndex} should be mounted`)
      const lines = layer.querySelectorAll('[data-pdf-text-line-content]')
      const lineEl = lines[lineIndex]
      assert.ok(lineEl && lineEl.firstChild, `line ${lineIndex} on page ${pageIndex} should exist`)
      return lineEl.firstChild as Text
    }

    const setMockSelection = (
      startNode: Node,
      startOffset: number,
      endNode: Node,
      endOffset: number,
      rects: DOMRect[],
    ) => {
      const selection = dom.window.getSelection()!
      const range = dom.window.document.createRange()
      range.setStart(startNode, startOffset)
      range.setEnd(endNode, endOffset)
      range.getClientRects = () => makeRectList(rects)
      selection.removeAllRanges()
      selection.addRange(range)
      return selection
    }

    const firePointerUp = async (target: EventTarget) => {
      await act(async () => {
        target.dispatchEvent(new dom.window.MouseEvent('pointerup', { bubbles: true }))
      })
      await flushUi(act, 8)
    }

    // Scenario A: Single-page selection at bottom of page 0, pointerup drifts onto page 1 top margin
    {
      worker.requests.length = 0
      const p0Line = getTextNodeOnPage(0, 1)
      const selection = setMockSelection(p0Line, 0, p0Line, 8, [
        makeRect(70, 740, 260, 24),
      ])
      const page1Edit = scroller.querySelector('[data-edit-page="1"]') as HTMLElement
      assert.ok(page1Edit, 'page 1 edit overlay should exist')
      await firePointerUp(page1Edit)

      const mutTypes = worker.requests
        .filter((r) => r.type === 'beginBatch' || r.type === 'createMarkup' || r.type === 'endBatch')
        .map((r) => r.type)
      assert.deepEqual(
        mutTypes,
        ['createMarkup'],
        'single-page selection with drift onto page 1 must send exactly 1 createMarkup and NO beginBatch/endBatch',
      )
      const createdReq = worker.requests.find((r) => r.type === 'createMarkup')
      assert.ok(createdReq && createdReq.type === 'createMarkup')
      assert.equal(createdReq.annotation.pageIndex, 0, 'markup must be created on original page 0')
      assert.equal(selection.isCollapsed, true, 'selection should be cleared after creating markup')
    }

    // Scenario B: Cross-2-page forward selection (page 0 -> page 1), releasing on page 1
    {
      worker.requests.length = 0
      const p0Line = getTextNodeOnPage(0, 1)
      const p1Line = getTextNodeOnPage(1, 0)
      const selection = setMockSelection(p0Line, 0, p1Line, 6, [
        makeRect(70, 740, 300, 24), // inside page 0 [16..816]
        makeRect(70, 912, 240, 24), // inside page 1 [832..1632]
      ])
      const page1Edit = scroller.querySelector('[data-edit-page="1"]') as HTMLElement
      await firePointerUp(page1Edit)

      const mutReqs = worker.requests.filter(
        (r) => r.type === 'beginBatch' || r.type === 'createMarkup' || r.type === 'endBatch',
      )
      assert.deepEqual(
        mutReqs.map((r) => r.type),
        ['beginBatch', 'createMarkup', 'createMarkup', 'endBatch'],
        'cross-2-page selection must wrap 2 createMarkup calls in beginBatch..endBatch',
      )
      const markups = mutReqs
        .filter((r): r is Extract<PdfWorkerRequest, { type: 'createMarkup' }> => r.type === 'createMarkup')
        .map((r) => r.annotation as PdfMarkupAnnotationRecord)
      assert.deepEqual(markups.map((m) => m.pageIndex), [0, 1], 'markups must be created in ascending page order')
      assert.equal(markups[0].quadPoints.length, 1)
      assert.equal(markups[1].quadPoints.length, 1)
      assert.equal(selection.isCollapsed, true, 'selection should be cleared after cross-page batch commit')

      const thumbRenders = worker.requests
        .filter((r): r is Extract<PdfWorkerRequest, { type: 'render' }> => r.type === 'render' && r.scope === 'thumbnail')
        .map((r) => r.pageIndex)
      assert.ok(thumbRenders.includes(0) && thumbRenders.includes(1), 'thumbnail invalidation must cover both affected pages 0 and 1')
    }

    // Scenario C: Cross-2-page backward selection (page 1 -> page 0), releasing on gray margin (scroller)
    {
      worker.requests.length = 0
      const p0Line = getTextNodeOnPage(0, 1)
      const p1Line = getTextNodeOnPage(1, 0)
      // Simulate backward drag: range still has start=page0, end=page1, while anchor/focus are reversed
      const selection = setMockSelection(p0Line, 0, p1Line, 6, [
        makeRect(70, 912, 240, 24),
        makeRect(70, 740, 300, 24),
      ])
      await firePointerUp(scroller)

      const mutReqs = worker.requests.filter(
        (r) => r.type === 'beginBatch' || r.type === 'createMarkup' || r.type === 'endBatch',
      )
      assert.deepEqual(
        mutReqs.map((r) => r.type),
        ['beginBatch', 'createMarkup', 'createMarkup', 'endBatch'],
        'backward cross-page selection released on gray margin must create batched markups',
      )
      const pages = mutReqs
        .filter((r): r is Extract<PdfWorkerRequest, { type: 'createMarkup' }> => r.type === 'createMarkup')
        .map((r) => r.annotation.pageIndex)
      assert.deepEqual(pages, [0, 1], 'backward cross-page selection must still emit markups in page order [0, 1]')
      assert.equal(selection.isCollapsed, true)
    }

    // Scenario D: 0 valid rects -> selection NOT cleared, no createMarkup sent
    {
      worker.requests.length = 0
      const p0Line = getTextNodeOnPage(0, 0)
      const selection = setMockSelection(p0Line, 0, p0Line, 6, [
        makeRect(70, 820, 200, 8), // strictly inside the 16px gap between page 0 [16..816] and page 1 [832..1632]
      ])
      await firePointerUp(scroller)

      const mutReqs = worker.requests.filter(
        (r) => r.type === 'beginBatch' || r.type === 'createMarkup' || r.type === 'endBatch',
      )
      assert.equal(mutReqs.length, 0, '0 valid rects must not send any createMarkup or batch requests')
      assert.equal(selection.isCollapsed, false, '0 valid rects must preserve current browser selection')
      selection.removeAllRanges()
    }

    // Scenario E: Selection outside scrollRef (e.g. sidebar) -> selection NOT cleared, no createMarkup sent
    {
      worker.requests.length = 0
      const outsideNode = dom.window.document.getElementById('outside-sidebar')!.firstChild!
      const selection = setMockSelection(outsideNode, 0, outsideNode, 7, [
        makeRect(70, 100, 200, 24),
      ])
      await firePointerUp(dom.window)

      const mutReqs = worker.requests.filter(
        (r) => r.type === 'beginBatch' || r.type === 'createMarkup' || r.type === 'endBatch',
      )
      assert.equal(mutReqs.length, 0, 'selection outside PDF scroll container must not create markups')
      assert.equal(selection.isCollapsed, false, 'selection outside PDF scroll container must not be cleared')
      selection.removeAllRanges()
    }

    // Scenario F: Cross-3-page selection (page 0 -> page 2) with empty middle page 1 -> only pages 0 & 2 created
    {
      worker.requests.length = 0
      const p0Line = getTextNodeOnPage(0, 1)
      const p2Line = getTextNodeOnPage(2, 0)
      setMockSelection(p0Line, 0, p2Line, 6, [
        makeRect(70, 740, 260, 24),  // page 0
        makeRect(70, 1720, 260, 24), // page 2 [1648..2448], page 1 [832..1632] has no rects
      ])
      await firePointerUp(scroller)

      const createdPages = worker.requests
        .filter((r): r is Extract<PdfWorkerRequest, { type: 'createMarkup' }> => r.type === 'createMarkup')
        .map((r) => r.annotation.pageIndex)
      assert.deepEqual(createdPages, [0, 2], '3-page span with empty middle page must only create markups on pages 0 and 2')
    }

    // Scenario G: Mid-batch error still closes batch with endBatch() to prevent journal depth leak
    {
      worker.requests.length = 0
      worker.failNextCreateMarkupOnPage = 1
      const p0Line = getTextNodeOnPage(0, 1)
      const p1Line = getTextNodeOnPage(1, 0)
      setMockSelection(p0Line, 0, p1Line, 6, [
        makeRect(70, 740, 260, 24),
        makeRect(70, 912, 240, 24),
      ])
      await firePointerUp(scroller)

      const mutTypes = worker.requests
        .filter((r) => r.type === 'beginBatch' || r.type === 'createMarkup' || r.type === 'endBatch')
        .map((r) => r.type)
      assert.deepEqual(
        mutTypes,
        ['beginBatch', 'createMarkup', 'createMarkup', 'endBatch'],
        'when second createMarkup fails mid-batch, finally must still call endBatch()',
      )
    }

    // Scenario H: Two-page spread layout ('two') - single-page selection with horizontal drift onto adjacent spread page
    {
      const twoPageBtn = host.querySelector('[data-testid="pdf-layout-two"]') as HTMLButtonElement
      assert.ok(twoPageBtn, 'two-page layout button should exist')
      twoPageLayout = true
      await act(async () => { twoPageBtn.click() })
      await flushUi(act, 6)
      wirePageRects()

      worker.requests.length = 0
      const p0Line = getTextNodeOnPage(0, 0)
      // Page 0 is at left=20..620, page 1 is at left=636..1236
      const selection = setMockSelection(p0Line, 0, p0Line, 8, [
        makeRect(80, 100, 240, 24),
      ])
      const page1Edit = scroller.querySelector('[data-edit-page="1"]') as HTMLElement
      await firePointerUp(page1Edit)

      const mutTypes = worker.requests
        .filter((r) => r.type === 'beginBatch' || r.type === 'createMarkup' || r.type === 'endBatch')
        .map((r) => r.type)
      assert.deepEqual(
        mutTypes,
        ['createMarkup'],
        'two-page spread single-page selection with horizontal drift onto adjacent page must create 1 markup on page 0 only',
      )
      const createdReq = worker.requests.find((r) => r.type === 'createMarkup')
      assert.ok(createdReq && createdReq.type === 'createMarkup')
      assert.equal(createdReq.annotation.pageIndex, 0)
      assert.equal(selection.isCollapsed, true)
    }
  } finally {
    await act(async () => {
      root.unmount()
    })
    URL.createObjectURL = origCreateObjectURL
    URL.revokeObjectURL = origRevokeObjectURL
    for (const [key, desc] of saved.entries()) {
      if (desc) Object.defineProperty(globalThis, key, desc)
      else delete (globalThis as Record<string, unknown>)[key]
    }
    dom.window.close()
  }

  console.log('test-pdf-cross-page-markup: ok')
}

run().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
