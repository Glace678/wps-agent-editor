import assert from 'node:assert/strict'
import fs from 'node:fs'
import Module from 'node:module'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { JSDOM } from 'jsdom'
import { initializeMuPdf, mupdf, type OpenDocumentState } from '../src/lightweight-office/pdf/mupdf-engine'
import { loadOutline, loadPageLinks } from '../src/lightweight-office/pdf/mupdf-content'
import { MuPdfWorkerClient } from '../src/lightweight-office/pdf/mupdf-client'
import { PdfFontLruCache } from '../src/lightweight-office/pdf/worker/font-cache'
import { isSafePdfExternalUrl, normalizeSafePdfExternalUrl } from '../src/lightweight-office/pdf/pdf-links'
import {
  validPdfResult,
  type PdfOpenResult,
  type PdfOutlineItem,
  type PdfPageLink,
  type PdfWorkerRequest,
} from '../src/lightweight-office/pdf/mupdf-protocol'

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

function readSource(relPath: string): string {
  return fs.readFileSync(path.join(repoRoot, relPath), 'utf8')
}

/**
 * Builds a synthetic 3-page PDF containing:
 * - Nested /Outlines bookmarks:
 *   - Chapter 1 (page 0, open)
 *     - Section 1.1 (page 1)
 *   - Chapter 2 (page 2)
 *   - Appendix Group (no destination)
 * - Page 0 /Annots links:
 *   - Internal GoTo link to page 2
 *   - Safe external https://example.com/spec link
 *   - Safe external mailto:docs@example.com link
 *   - Unsafe javascript:alert(1) link
 *   - Unsafe file:///etc/passwd link
 */
function buildPdfWithOutlineAndLinks(): Uint8Array {
  // Object numbers:
  // 1: Catalog
  // 2: Pages
  // 3: Font
  // 4: Page 0 (with /Annots [7 0 R 8 0 R 9 0 R 10 0 R 11 0 R])
  // 5: Page 1
  // 6: Page 2
  // 7: Link annot -> internal GoTo page 2 (6 0 R)
  // 8: Link annot -> external https://example.com/spec
  // 9: Link annot -> external mailto:docs@example.com
  // 10: Link annot -> unsafe javascript:alert(1)
  // 11: Link annot -> unsafe file:///etc/passwd
  // 12: Outlines root
  // 13: Outline item "Chapter 1" -> page 0, child 14, next 15, /Count 1 (open)
  // 14: Outline item "Section 1.1" -> page 1, parent 13
  // 15: Outline item "Chapter 2" -> page 2, prev 13, next 16
  // 16: Outline item "Appendix Group" -> no Dest, prev 15
  const objects: string[] = [
    '<< /Type /Catalog /Pages 2 0 R /Outlines 12 0 R >>',
    '<< /Type /Pages /Kids [4 0 R 5 0 R 6 0 R] /Count 3 >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 400] /Resources << /Font << /F1 3 0 R >> >> /Annots [7 0 R 8 0 R 9 0 R 10 0 R 11 0 R] >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 400] /Resources << /Font << /F1 3 0 R >> >> >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 400] /Resources << /Font << /F1 3 0 R >> >> >>',
    '<< /Type /Annot /Subtype /Link /Rect [30 300 150 340] /Border [0 0 0] /Dest [6 0 R /Fit] >>',
    '<< /Type /Annot /Subtype /Link /Rect [30 240 180 280] /Border [0 0 0] /A << /S /URI /URI (https://example.com/spec) >> >>',
    '<< /Type /Annot /Subtype /Link /Rect [30 180 180 220] /Border [0 0 0] /A << /S /URI /URI (mailto:docs@example.com) >> >>',
    '<< /Type /Annot /Subtype /Link /Rect [30 120 180 160] /Border [0 0 0] /A << /S /URI /URI (javascript:alert\\(1\\)) >> >>',
    '<< /Type /Annot /Subtype /Link /Rect [30 60 180 100] /Border [0 0 0] /A << /S /URI /URI (file:///etc/passwd) >> >>',
    '<< /Type /Outlines /First 13 0 R /Last 16 0 R /Count 4 >>',
    '<< /Title (Chapter 1) /Parent 12 0 R /Next 15 0 R /First 14 0 R /Last 14 0 R /Count 1 /Dest [4 0 R /Fit] >>',
    '<< /Title (Section 1.1) /Parent 13 0 R /Dest [5 0 R /Fit] >>',
    '<< /Title (Chapter 2) /Parent 12 0 R /Prev 13 0 R /Next 16 0 R /Dest [6 0 R /Fit] >>',
    '<< /Title (Appendix Group) /Parent 12 0 R /Prev 15 0 R >>',
  ]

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
    documentId: 'test-outline-links-doc',
    document,
    encrypted: false,
    authenticated: true,
    journalEnabled: false,
    savedJournalPosition: 0,
    fonts: new PdfFontLruCache(),
    fontDescriptors: new Map(),
  }
}

function testUrlAndProtocolValidation(): void {
  // Allowed external schemes.
  assert.equal(normalizeSafePdfExternalUrl('https://example.com/spec'), 'https://example.com/spec')
  assert.equal(normalizeSafePdfExternalUrl('http://example.org/docs'), 'http://example.org/docs')
  assert.equal(normalizeSafePdfExternalUrl('mailto:docs@example.com'), 'mailto:docs@example.com')

  // Disallowed external schemes and control characters.
  assert.equal(isSafePdfExternalUrl('javascript:alert(1)'), false)
  assert.equal(isSafePdfExternalUrl('file:///etc/passwd'), false)
  assert.equal(isSafePdfExternalUrl('data:text/html,<script>alert(1)</script>'), false)
  assert.equal(isSafePdfExternalUrl('https://example.com/\nnewline'), false)
  assert.equal(isSafePdfExternalUrl('mailto:'), false)
  assert.equal(isSafePdfExternalUrl(''), false)

  // validPdfResult for loadOutline.
  const sampleOutline: PdfOutlineItem[] = [
    {
      title: 'Chapter 1',
      pageIndex: 0,
      destY: 0,
      open: true,
      children: [{ title: 'Section 1.1', pageIndex: 1, destY: 0.62, children: [] }],
    },
    { title: 'Group', pageIndex: null, children: [] },
  ]
  assert.equal(validPdfResult('loadOutline', sampleOutline), true)
  assert.equal(validPdfResult('loadOutline', [{ title: 'Bad', pageIndex: -1, children: [] }]), false)
  assert.equal(validPdfResult('loadOutline', [{ title: 123, pageIndex: 0, children: [] }]), false)
  assert.equal(validPdfResult('loadOutline', [{ title: 'BadDestYLow', pageIndex: 0, destY: -0.1, children: [] }]), false)
  assert.equal(validPdfResult('loadOutline', [{ title: 'BadDestYHigh', pageIndex: 0, destY: 1.05, children: [] }]), false)
  assert.equal(validPdfResult('loadOutline', [{ title: 'BadDestYNaN', pageIndex: 0, destY: Number.NaN, children: [] }]), false)

  // validPdfResult for loadPageLinks.
  const validLinks: PdfPageLink[] = [
    { kind: 'internal', rect: { x: 0.1, y: 0.2, width: 0.3, height: 0.05 }, pageIndex: 2, destY: 0.62 },
    { kind: 'external', rect: { x: 0.1, y: 0.3, width: 0.4, height: 0.05 }, url: 'https://example.com/spec' },
    { kind: 'external', rect: { x: 0.1, y: 0.4, width: 0.4, height: 0.05 }, url: 'mailto:docs@example.com' },
  ]
  assert.equal(validPdfResult('loadPageLinks', validLinks), true)
  assert.equal(
    validPdfResult('loadPageLinks', [
      { kind: 'internal', rect: { x: 0.1, y: 0.2, width: 0.2, height: 0.05 }, pageIndex: 1, destY: 1.2 },
    ]),
    false,
    'validPdfResult must reject out-of-range destY on internal links',
  )
  assert.equal(
    validPdfResult('loadPageLinks', [
      { kind: 'internal', rect: { x: 0.1, y: 0.2, width: 0.2, height: 0.05 }, pageIndex: 1, destY: -0.01 },
    ]),
    false,
    'validPdfResult must reject negative destY on internal links',
  )
  assert.equal(
    validPdfResult('loadPageLinks', [
      { kind: 'external', rect: { x: 0.1, y: 0.2, width: 0.2, height: 0.05 }, url: 'javascript:alert(1)' },
    ]),
    false,
    'validPdfResult must reject javascript: external links',
  )
  assert.equal(
    validPdfResult('loadPageLinks', [
      { kind: 'external', rect: { x: 0.1, y: 0.2, width: 0.2, height: 0.05 }, url: 'file:///etc/passwd' },
    ]),
    false,
    'validPdfResult must reject file: external links',
  )
  assert.equal(
    validPdfResult('loadPageLinks', [
      { kind: 'internal', rect: { x: 0.1, y: 0.2, width: 0.2, height: 0.05 }, pageIndex: -1 },
    ]),
    false,
  )
}

async function testMuPdfOutlineAndLinksIntegration(): Promise<void> {
  await initializeMuPdf()
  const state = makeDocState(buildPdfWithOutlineAndLinks())
  try {
    const outline = loadOutline(state)
    assert.equal(validPdfResult('loadOutline', outline), true, 'MuPDF outline output must pass validPdfResult')
    assert.equal(outline.length, 3, 'Expected 3 top-level outline nodes')
    assert.equal(outline[0]!.title, 'Chapter 1')
    assert.equal(outline[0]!.pageIndex, 0)
    assert.equal(outline[0]!.children.length, 1)
    assert.equal(outline[0]!.children[0]!.title, 'Section 1.1')
    assert.equal(outline[0]!.children[0]!.pageIndex, 1)
    assert.equal(outline[1]!.title, 'Chapter 2')
    assert.equal(outline[1]!.pageIndex, 2)
    assert.equal(outline[2]!.title, 'Appendix Group')
    assert.equal(outline[2]!.pageIndex, null)

    const links = loadPageLinks(state, 0)
    assert.equal(validPdfResult('loadPageLinks', links), true, 'MuPDF page links output must pass validPdfResult')
    assert.equal(links.length, 3, 'Unsafe javascript: and file: links must be filtered out')

    const internal = links.find((l) => l.kind === 'internal')
    assert.ok(internal && internal.kind === 'internal', 'Expected internal GoTo link')
    assert.equal(internal.pageIndex, 2)
    assert.ok(internal.rect.x >= 0 && internal.rect.x <= 1)
    assert.ok(internal.rect.y >= 0 && internal.rect.y <= 1)
    assert.ok(internal.rect.width > 0 && internal.rect.width <= 1)
    assert.ok(internal.rect.height > 0 && internal.rect.height <= 1)

    const externalUrls = links
      .filter((l): l is Extract<PdfPageLink, { kind: 'external' }> => l.kind === 'external')
      .map((l) => l.url)
    assert.deepEqual(externalUrls, ['https://example.com/spec', 'mailto:docs@example.com'])

    // Page 1 has no link annotations.
    assert.deepEqual(loadPageLinks(state, 1), [])

    // Out-of-range page index throws invalid-page.
    assert.throws(() => loadPageLinks(state, 99), /out of range/i)
  } finally {
    state.document.destroy()
  }
}

async function testMuPdfDestYExtraction(): Promise<void> {
  await initializeMuPdf()
  // Page height = 792pt.
  // PDF /XYZ 0 300 null -> MuPDF top-down y = 792 - 300 = 492 -> #page=2&zoom=nan,0,492 -> destY = 492 / 792
  // PDF /FitH 200 -> MuPDF top-down y = 792 - 200 = 592 -> #page=2&view=FitH,592 -> destY = 592 / 792
  // PDF /Fit -> no vertical coordinate -> destY omitted
  const objects: string[] = [
    '<< /Type /Catalog /Pages 2 0 R /Outlines 8 0 R >>',
    '<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Annots [5 0 R 6 0 R 7 0 R] >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] >>',
    '<< /Type /Annot /Subtype /Link /Rect [40 700 220 740] /Dest [4 0 R /XYZ 0 300 null] >>',
    '<< /Type /Annot /Subtype /Link /Rect [40 640 220 680] /Dest [4 0 R /FitH 200] >>',
    '<< /Type /Annot /Subtype /Link /Rect [40 580 220 620] /Dest [4 0 R /Fit] >>',
    '<< /Type /Outlines /First 9 0 R /Last 11 0 R /Count 3 >>',
    '<< /Title (Section XYZ 492) /Parent 8 0 R /Next 10 0 R /Dest [4 0 R /XYZ 0 300 null] >>',
    '<< /Title (Section FitH 592) /Parent 8 0 R /Prev 9 0 R /Next 11 0 R /Dest [4 0 R /FitH 200] >>',
    '<< /Title (Section Fit) /Parent 8 0 R /Prev 10 0 R /Dest [4 0 R /Fit] >>',
  ]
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

  const state = makeDocState(new TextEncoder().encode(pdf))
  try {
    const outline = loadOutline(state)
    assert.equal(validPdfResult('loadOutline', outline), true)
    assert.equal(outline.length, 3)
    assert.equal(outline[0]!.pageIndex, 1)
    assert.ok(typeof outline[0]!.destY === 'number' && outline[0]!.destY > 0 && outline[0]!.destY < 1)
    assert.ok(Math.abs(outline[0]!.destY - (492 / 792)) < 1e-4, `expected ~${492 / 792}, got ${outline[0]!.destY}`)
    assert.ok(typeof outline[1]!.destY === 'number' && Math.abs(outline[1]!.destY - (592 / 792)) < 1e-4)
    assert.equal(outline[2]!.destY, undefined, '/Fit outline item should omit destY')
    assert.equal('destY' in outline[2]!, false)

    const links = loadPageLinks(state, 0)
    assert.equal(validPdfResult('loadPageLinks', links), true)
    assert.equal(links.length, 3)
    const [xyzLink, fitHLink, fitLink] = links
    assert.equal(xyzLink!.kind, 'internal')
    if (xyzLink!.kind === 'internal') {
      assert.equal(xyzLink.pageIndex, 1)
      assert.ok(typeof xyzLink.destY === 'number' && xyzLink.destY > 0 && xyzLink.destY < 1)
      assert.ok(Math.abs(xyzLink.destY - (492 / 792)) < 1e-4, `expected ~${492 / 792}, got ${xyzLink.destY}`)
    }
    assert.equal(fitHLink!.kind, 'internal')
    if (fitHLink!.kind === 'internal') {
      assert.ok(typeof fitHLink.destY === 'number' && Math.abs(fitHLink.destY - (592 / 792)) < 1e-4)
    }
    assert.equal(fitLink!.kind, 'internal')
    if (fitLink!.kind === 'internal') {
      assert.equal(fitLink.destY, undefined, '/Fit internal link should omit destY')
      assert.equal('destY' in fitLink, false)
    }
  } finally {
    state.document.destroy()
  }
}

async function testWorkerClientOutlineAndLinkCaching(): Promise<void> {
  class StubWorker extends EventTarget {
    readonly posted: PdfWorkerRequest[] = []
    postMessage(req: PdfWorkerRequest): void {
      const cloned = structuredClone(req)
      this.posted.push(cloned)
      queueMicrotask(() => {
        if (cloned.type === 'loadOutline') {
          this.dispatchEvent(new MessageEvent('message', {
            data: {
              requestId: cloned.requestId,
              documentId: cloned.documentId,
              ok: true,
              result: [{ title: 'Intro', pageIndex: 0, children: [] }],
            },
          }))
        } else if (cloned.type === 'loadPageLinks') {
          this.dispatchEvent(new MessageEvent('message', {
            data: {
              requestId: cloned.requestId,
              documentId: cloned.documentId,
              ok: true,
              result: [{ kind: 'internal', rect: { x: 0.1, y: 0.1, width: 0.2, height: 0.05 }, pageIndex: 1 }],
            },
          }))
        } else if (cloned.type === 'rotatePages') {
          this.dispatchEvent(new MessageEvent('message', {
            data: {
              requestId: cloned.requestId,
              documentId: cloned.documentId,
              ok: true,
              result: { annotations: [], canUndo: true, canRedo: false, dirty: true },
            },
          }))
        }
      })
    }
    terminate(): void {}
  }

  const worker = new StubWorker()
  const client = new MuPdfWorkerClient('outline-cache-doc', { worker: worker as unknown as Worker })
  try {
    const [o1, o2] = await Promise.all([client.loadOutline(), client.loadOutline()])
    assert.deepEqual(o1, o2)
    assert.equal(worker.posted.filter((r) => r.type === 'loadOutline').length, 1, 'loadOutline should memoize in-flight/cached requests')

    const [l1, l2] = await Promise.all([client.loadPageLinks(0, 'high'), client.loadPageLinks(0, 'high')])
    assert.deepEqual(l1, l2)
    assert.equal(worker.posted.filter((r) => r.type === 'loadPageLinks').length, 1, 'loadPageLinks should memoize per page')

    await client.rotatePages([0], 90)
    await client.loadOutline()
    await client.loadPageLinks(0, 'high')
    assert.equal(worker.posted.filter((r) => r.type === 'loadOutline').length, 2, 'rotatePages must invalidate outline cache')
    assert.equal(worker.posted.filter((r) => r.type === 'loadPageLinks').length, 2, 'rotatePages must invalidate page links cache')
  } finally {
    client.dispose()
  }
}

async function flushUi(act: (fn: () => Promise<void> | void) => Promise<void>, ticks = 6): Promise<void> {
  for (let i = 0; i < ticks; i += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20))
    })
  }
}

async function testUiSidebarTabsAndLinkOverlay(): Promise<void> {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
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

  const openedExternalUrls: string[] = []
  const mockOutline: PdfOutlineItem[] = [
    {
      title: 'Chapter 1',
      pageIndex: 0,
      open: false,
      children: [{ title: 'Section 1.1', pageIndex: 1, destY: 0.55, children: [] }],
    },
    { title: 'Chapter 4', pageIndex: 3, destY: 0.62, children: [] },
  ]
  const mockLinksByPage = new Map<number, PdfPageLink[]>([
    [0, [
      { kind: 'internal', rect: { x: 0.1, y: 0.2, width: 0.3, height: 0.05 }, pageIndex: 2, destY: 0.6 },
      { kind: 'external', rect: { x: 0.1, y: 0.4, width: 0.3, height: 0.05 }, url: 'https://example.com/spec' },
    ]],
  ])

  class MockPdfWorker extends EventTarget {
    postMessage(request: PdfWorkerRequest): void {
      const req = structuredClone(request)
      if (req.type === 'cancelRenders' || req.type === 'cancelTextLayers' || req.type === 'cancelPageLinks' || req.type === 'cancelSearch') return
      queueMicrotask(() => {
        let result: unknown
        switch (req.type) {
          case 'open': {
            const open: PdfOpenResult = {
              needsPassword: false,
              encrypted: false,
              canAnnotate: true,
              canEdit: true,
              canAssemble: true,
              canPrint: true,
              canCopy: true,
              hasSignatures: false,
              pages: [
                { index: 0, width: 612, height: 792 },
                { index: 1, width: 612, height: 792 },
                { index: 2, width: 612, height: 792 },
                { index: 3, width: 612, height: 792 },
              ],
              annotations: [],
              canUndo: false,
              canRedo: false,
              dirty: false,
            }
            result = open
            break
          }
          case 'render':
            result = req.format === 'png'
              ? {
                  pageIndex: req.pageIndex,
                  width: 1,
                  height: 1,
                  png: Uint8Array.from([
                    137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82,
                    0, 0, 0, 1, 0, 0, 0, 1, 8, 2, 0, 0, 0, 144, 119, 83, 222,
                    0, 0, 0, 12, 73, 68, 65, 84, 8, 215, 99, 248, 207, 192, 0, 0, 3, 1, 1, 0, 24, 221, 141, 176,
                    0, 0, 0, 0, 73, 69, 78, 68, 174, 66, 96, 130,
                  ]).buffer,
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
            result = mockOutline
            break
          case 'loadPageLinks':
            result = mockLinksByPage.get(req.pageIndex) ?? []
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

  const nodeModule = Module as unknown as {
    _resolveFilename: (request: string, parent: unknown, isMain: boolean, options: unknown) => string
  }
  const origResolveFilename = nodeModule._resolveFilename
  nodeModule._resolveFilename = function resolveWithAtAlias(request, parent, isMain, options) {
    if (typeof request === 'string' && request.startsWith('@/')) {
      return origResolveFilename.call(this, path.join(repoRoot, 'src', request.slice(2)), parent, isMain, options)
    }
    return origResolveFilename.call(this, request, parent, isMain, options)
  }

  const { configureTauriBindings, desktopApi } = await import('../src/platform')
  const React = await import('react')
  const { act, createElement } = React
  saved.set('React', Object.getOwnPropertyDescriptor(globalThis, 'React'))
  Object.defineProperty(globalThis, 'React', { configurable: true, writable: true, value: React })
  const { createRoot } = await import('react-dom/client')
  const viewerModulePath = '../src/lightweight-office/editors/PdfViewer'
  const outlineModulePath = '../src/lightweight-office/editors/PdfOutlinePanel'
  const { PdfViewer } = await import(viewerModulePath)
  const { PdfOutlinePanel } = await import(outlineModulePath)

  const pdfBytes = new TextEncoder().encode('%PDF-1.7\nminimal mock')
  configureTauriBindings({
    invoke: async <T,>(command: string, args?: unknown): Promise<T> => {
      if (command === 'documents_read_file') return pdfBytes as T
      if (command === 'files_stat') {
        return { exists: true, size: pdfBytes.byteLength, modifiedAt: 1_700_000_000_000, createdAt: 1_700_000_000_000, extension: 'pdf' } as T
      }
      if (command === 'documents_list_fonts') return [] as T
      if (command === 'app_open_url' && args && typeof args === 'object' && 'url' in args && typeof (args as { url?: unknown }).url === 'string') {
        openedExternalUrls.push((args as { url: string }).url)
        return { success: true } as T
      }
      return null as T
    },
  })
  desktopApi.files.registerGrant({ path: '/mock/outline-links.pdf', grantId: 'mock-outline-grant' })

  const host = dom.window.document.getElementById('root')!
  const root = createRoot(host)
  try {
    let ready = false
    await act(async () => {
      root.render(createElement(PdfViewer, {
        filePath: '/mock/outline-links.pdf',
        onReady: () => { ready = true },
        onDirty: () => {},
        onSaveSuccess: () => {},
        onRegisterSave: () => {},
      }))
    })
    await flushUi(act, 8)
    assert.equal(ready, true, 'PdfViewer should open cleanly')

    // 1. Browse mode renders PdfPageLinkLayer for page 0 with both internal and external hotspots.
    const linkLayer = host.querySelector('[data-testid="pdf-link-layer-0"]')
    assert.ok(linkLayer, 'PdfPageLinkLayer must mount in Browse mode')
    const textLayer0 = host.querySelector('[data-testid="pdf-text-layer-0"]')
    assert.ok(textLayer0, 'PdfSelectableTextLayer must mount in Browse mode')
    assert.ok(
      (linkLayer.compareDocumentPosition(textLayer0) & dom.window.Node.DOCUMENT_POSITION_FOLLOWING) !== 0,
      'PdfPageLinkLayer must be placed before PdfSelectableTextLayer so it does not intercept text drag',
    )
    const internalBtn = linkLayer.querySelector('[data-pdf-link-kind="internal"]') as HTMLElement | null
    const externalAnchor = linkLayer.querySelector('[data-pdf-link-kind="external"]') as HTMLElement | null
    assert.ok(internalBtn, 'Internal link button should render')
    assert.ok(externalAnchor, 'External link anchor should render')
    assert.equal(internalBtn.style.pointerEvents, 'none', 'Internal link hotspot must be pointerEvents: none')
    assert.equal(externalAnchor.style.pointerEvents, 'none', 'External link hotspot must be pointerEvents: none')

    // Non-blocking collapsed click on page 1 container hits link coordinates; drag (>4px) suppresses it.
    const page1El = host.querySelector('[data-page-num="1"]') as HTMLElement | null
    const scrollContainer = host.querySelector('[data-pdf-scroll-container]') as HTMLElement | null
    assert.ok(page1El && scrollContainer, 'Page 1 container and scroll container must render')
    page1El.getBoundingClientRect = () => ({
      x: 0, y: 0, left: 0, top: 0, right: 400, bottom: 500, width: 400, height: 500, toJSON() { return {} },
    }) as DOMRect

    // Hover over internal link (x=0.2*400=80, y=0.22*500=110) updates hover highlight and cursor.
    await act(async () => {
      page1El.dispatchEvent(new dom.window.MouseEvent('pointermove', { bubbles: true, clientX: 80, clientY: 110, buttons: 0 }))
    })
    assert.equal(internalBtn.getAttribute('data-pdf-link-hovered'), 'true', 'Hovering over link rect should highlight it')
    assert.equal(page1El.style.cursor, 'pointer', 'Hovering over link rect should show pointer cursor')

    // Drag (>4px) across external link rect (y=0.42*500=210) must NOT open external link.
    await act(async () => {
      page1El.dispatchEvent(new dom.window.MouseEvent('pointerdown', { bubbles: true, button: 0, clientX: 80, clientY: 210 }))
      page1El.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, button: 0, detail: 1, clientX: 110, clientY: 210 }))
    })
    await flushUi(act, 2)
    assert.deepEqual(openedExternalUrls, [], 'Dragging > 4px across a link must not open it')

    // Collapsed click (<=4px) on external link rect opens external link.
    await act(async () => {
      page1El.dispatchEvent(new dom.window.MouseEvent('pointerdown', { bubbles: true, button: 0, clientX: 80, clientY: 210 }))
      page1El.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, button: 0, detail: 1, clientX: 82, clientY: 211 }))
    })
    await flushUi(act, 2)
    assert.deepEqual(openedExternalUrls, ['https://example.com/spec'])

    // Keyboard / programmatic activation on internal link jumps to page 3 with destY offset.
    await act(async () => {
      internalBtn.click()
    })
    await flushUi(act, 3)
    const pageInput = host.querySelector('[data-testid="pdf-page-input"]') as { value?: string } | null
    assert.equal(pageInput?.value, '3', 'Clicking internal link should navigate to page 3')
    assert.ok(scrollContainer.scrollTop > 0, `Expected non-zero scrollTop for destY=0.6, got ${scrollContainer.scrollTop}`)

    // 2. Entering Edit mode hides/disables PdfPageLinkLayer so links cannot intercept editing.
    const editBtn = host.querySelector('[data-testid="pdf-edit-mode"]') as { click(): void } | null
    assert.ok(editBtn, 'Edit mode button should render')
    await act(async () => {
      editBtn.click()
    })
    await flushUi(act, 3)
    assert.equal(host.querySelector('[data-testid="pdf-link-layer-0"]'), null, 'PdfPageLinkLayer must not mount in Edit mode')

    // Exit Edit mode.
    await act(async () => {
      editBtn.click()
    })
    await flushUi(act, 3)
    assert.ok(host.querySelector('[data-testid="pdf-link-layer-0"]'), 'PdfPageLinkLayer should re-mount when returning to Browse mode')

    // 3. Open left sidebar -> starts on Thumbnails tab (PdfPageOrganizer visible) -> switch to Outline tab.
    const organizerBtn = host.querySelector('[data-testid="pdf-toggle-organizer"]') as { click(): void } | null
    assert.ok(organizerBtn, 'Organizer toggle button should render')
    await act(async () => {
      organizerBtn.click()
    })
    await flushUi(act, 3)
    assert.ok(host.querySelector('[data-testid="pdf-page-organizer"]'), 'Thumbnails tab should show PdfPageOrganizer by default')

    const outlineTab = host.querySelector('[data-testid="pdf-sidebar-tab-outline"]') as { click(): void } | null
    assert.ok(outlineTab, 'Outline sidebar tab should render')
    await act(async () => {
      outlineTab.click()
    })
    await flushUi(act, 6)
    assert.ok(host.querySelector('[data-testid="pdf-outline-panel"]'), 'Switching to Outline tab should show PdfOutlinePanel')
    assert.equal(host.querySelector('[data-testid="pdf-outline-item-0.0"]'), null, 'Collapsed child Section 1.1 should initially be hidden')

    // Expand Chapter 1 -> Section 1.1 becomes visible.
    const toggleBtn = host.querySelector('[data-testid="pdf-outline-toggle-0"]') as { click(): void } | null
    assert.ok(toggleBtn, 'Outline toggle button should render')
    await act(async () => {
      toggleBtn.click()
    })
    await flushUi(act, 2)
    assert.ok(host.querySelector('[data-testid="pdf-outline-item-0.0"]'), 'Expanding Chapter 1 should reveal Section 1.1')

    // Click Chapter 4 (with destY=0.62) -> navigates to page 4 with vertical offset.
    scrollContainer.scrollTop = 0
    const chapter4Btn = host.querySelector('[data-testid="pdf-outline-item-1"]') as { click(): void } | null
    assert.ok(chapter4Btn, 'Chapter 4 outline item should render')
    await act(async () => {
      chapter4Btn.click()
    })
    await flushUi(act, 3)
    assert.equal(pageInput?.value, '4', 'Clicking Chapter 4 outline item should navigate to page 4')
    assert.ok(scrollContainer.scrollTop > 0, `Expected non-zero scrollTop for outline destY=0.62, got ${scrollContainer.scrollTop}`)

    // 4. Empty state feedback in PdfOutlinePanel.
    await act(async () => {
      root.render(createElement(PdfOutlinePanel, {
        items: [],
        loading: false,
        currentPage: 1,
        onGoToPage: () => {},
      }))
    })
    await flushUi(act, 2)
    assert.ok(host.querySelector('[data-testid="pdf-outline-empty"]'), 'Empty outline should render empty-state message')
  } finally {
    await act(async () => {
      root.unmount()
    })
    URL.createObjectURL = origCreateObjectURL
    URL.revokeObjectURL = origRevokeObjectURL
    nodeModule._resolveFilename = origResolveFilename
    for (const [key, desc] of saved.entries()) {
      if (desc) Object.defineProperty(globalThis, key, desc)
      else delete (globalThis as Record<string, unknown>)[key]
    }
    dom.window.close()
  }
}

function testSourceGuards(): void {
  const contentSrc = readSource('src/lightweight-office/pdf/mupdf-content.ts')
  assert.ok(contentSrc.includes('links.forEach(destroyObject)'), 'loadPageLinks must destroy every MuPDF Link handle')
  assert.ok(contentSrc.includes('destroyObject(page)'), 'loadPageLinks must destroy MuPDF page handle')

  const workerSrc = readSource('src/lightweight-office/pdf/mupdf.worker.ts')
  assert.ok(workerSrc.includes("request.type !== 'loadOutline'"), 'loadOutline must be non-barrier in mupdf.worker.ts')
  assert.ok(workerSrc.includes("request.type !== 'loadPageLinks'"), 'loadPageLinks must be non-barrier in mupdf.worker.ts')
  assert.ok(workerSrc.includes("if (request.type === 'loadOutline')"), 'handleRequest must handle loadOutline')
  assert.ok(workerSrc.includes("if (request.type === 'loadPageLinks')"), 'handleRequest must handle loadPageLinks')

  const viewerSrc = readSource('src/lightweight-office/editors/PdfViewer.tsx')
  assert.ok(viewerSrc.includes('<PdfOutlinePanel'), 'PdfViewer must render PdfOutlinePanel')
  assert.ok(viewerSrc.includes('<PdfPageLinkLayer'), 'PdfViewer must render PdfPageLinkLayer')
}

async function main(): Promise<void> {
  testUrlAndProtocolValidation()
  await testMuPdfOutlineAndLinksIntegration()
  await testMuPdfDestYExtraction()
  await testWorkerClientOutlineAndLinkCaching()
  await testUiSidebarTabsAndLinkOverlay()
  testSourceGuards()
  console.log('test-pdf-outline-and-links: OK')
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
