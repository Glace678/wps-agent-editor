import assert from 'node:assert/strict'
import fs from 'node:fs'
import Module from 'node:module'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { JSDOM } from 'jsdom'
import { initializeMuPdf, mupdf, type OpenDocumentState } from '../src/lightweight-office/pdf/mupdf-engine'
import { openResult } from '../src/lightweight-office/pdf/mupdf-annotations'
import { loadOutline, loadPageLinks, saveDocument } from '../src/lightweight-office/pdf/mupdf-content'
import { deletePages, undoJournalOperation, withOperation } from '../src/lightweight-office/pdf/mupdf-edits'
import { withPdfHandles } from '../src/lightweight-office/pdf/worker/handles'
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
      open: true,
      children: [{ title: 'Section 1.1', pageIndex: 1, children: [] }],
    },
    { title: 'Group', pageIndex: null, children: [] },
  ]
  assert.equal(validPdfResult('loadOutline', sampleOutline), true)
  assert.equal(validPdfResult('loadOutline', [{ title: 'Bad', pageIndex: -1, children: [] }]), false)
  assert.equal(validPdfResult('loadOutline', [{ title: 123, pageIndex: 0, children: [] }]), false)

  // validPdfResult for loadPageLinks.
  const validLinks: PdfPageLink[] = [
    { kind: 'internal', rect: { x: 0.1, y: 0.2, width: 0.3, height: 0.05 }, pageIndex: 2 },
    { kind: 'external', rect: { x: 0.1, y: 0.3, width: 0.4, height: 0.05 }, url: 'https://example.com/spec' },
    { kind: 'external', rect: { x: 0.1, y: 0.4, width: 0.4, height: 0.05 }, url: 'mailto:docs@example.com' },
  ]
  assert.equal(validPdfResult('loadPageLinks', validLinks), true)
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
      children: [{ title: 'Section 1.1', pageIndex: 1, children: [] }],
    },
    { title: 'Chapter 4', pageIndex: 3, children: [] },
  ]
  const mockLinksByPage = new Map<number, PdfPageLink[]>([
    [0, [
      { kind: 'internal', rect: { x: 0.1, y: 0.2, width: 0.3, height: 0.05 }, pageIndex: 2 },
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
    const internalBtn = linkLayer.querySelector('[data-pdf-link-kind="internal"]') as { click(): void } | null
    const externalAnchor = linkLayer.querySelector('[data-pdf-link-kind="external"]') as { click(): void } | null
    assert.ok(internalBtn, 'Internal link button should render')
    assert.ok(externalAnchor, 'External link anchor should render')

    // Clicking external link routes through desktopApi.app.openUrl.
    await act(async () => {
      externalAnchor.click()
    })
    await flushUi(act, 2)
    assert.deepEqual(openedExternalUrls, ['https://example.com/spec'])

    // Clicking internal link jumps to page 3 via goToPage.
    await act(async () => {
      internalBtn.click()
    })
    await flushUi(act, 3)
    const pageInput = host.querySelector('[data-testid="pdf-page-input"]') as { value?: string } | null
    assert.equal(pageInput?.value, '3', 'Clicking internal link should navigate to page 3')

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

    // Click Chapter 4 -> navigates to page 4.
    const chapter4Btn = host.querySelector('[data-testid="pdf-outline-item-1"]') as { click(): void } | null
    assert.ok(chapter4Btn, 'Chapter 4 outline item should render')
    await act(async () => {
      chapter4Btn.click()
    })
    await flushUi(act, 3)
    assert.equal(pageInput?.value, '4', 'Clicking Chapter 4 outline item should navigate to page 4')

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

function buildFourPagePdfWithNestedOutlinesNamedDestsAndLinks(): Uint8Array {
  // Object numbers:
  // 1: Catalog (with /Outlines 15 0 R and /Names << /Dests 22 0 R >>)
  // 2: Pages (4 pages: 4, 5, 6, 7)
  // 3: Font
  // 4: Page 0 (with /Annots [8..14])
  // 5: Page 1
  // 6: Page 2 (target for deletion: 3rd page)
  // 7: Page 3 (surviving 4th page -> shifts to index 2 after deleting page 2)
  // 8: Link -> direct /Dest [6 0 R /Fit] (deleted page 2)
  // 9: Link -> /A /GoTo /D [6 0 R /Fit] (deleted page 2)
  // 10: Link -> named /Dest (destPage3) (deleted page 2)
  // 11: Link -> direct /Dest [7 0 R /Fit] (surviving page 3 -> index 2)
  // 12: Link -> /A /GoTo /D (destPage4) (surviving page 3 -> index 2)
  // 13: Link -> external /A /URI (https://example.com/keep)
  // 14: Non-Link /Text annotation (must remain untouched)
  // 15: Outlines root
  // 16: "Chapter 1" -> page 0 (4 0 R)
  // 17: "Deleted Leaf" -> named (destPage3) (page 2 -> must be pruned)
  // 18: "Deleted Parent Group" -> /A /GoTo /D [6 0 R /Fit] (page 2), child 19 ("Surviving Child" -> page 3)
  // 19: "Surviving Child" -> page 3 (7 0 R), parent 18
  // 20: "Chapter 4" -> named (destPage4) (page 3 -> must shift to index 2)
  // 21: "Chapter 2" -> page 1 (5 0 R)
  // 22: /Names /Dests name tree
  const objects: string[] = [
    '<< /Type /Catalog /Pages 2 0 R /Outlines 15 0 R /Names << /Dests 22 0 R >> >>',
    '<< /Type /Pages /Kids [4 0 R 5 0 R 6 0 R 7 0 R] /Count 4 >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 400] /Resources << /Font << /F1 3 0 R >> >> /Annots [8 0 R 9 0 R 10 0 R 11 0 R 12 0 R 13 0 R 14 0 R] >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 400] /Resources << /Font << /F1 3 0 R >> >> >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 400] /Resources << /Font << /F1 3 0 R >> >> >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 400] /Resources << /Font << /F1 3 0 R >> >> >>',
    '<< /Type /Annot /Subtype /Link /Rect [20 340 120 370] /Border [0 0 0] /Dest [6 0 R /Fit] >>',
    '<< /Type /Annot /Subtype /Link /Rect [20 300 120 330] /Border [0 0 0] /A << /S /GoTo /D [6 0 R /Fit] >> >>',
    '<< /Type /Annot /Subtype /Link /Rect [20 260 120 290] /Border [0 0 0] /Dest (destPage3) >>',
    '<< /Type /Annot /Subtype /Link /Rect [20 220 120 250] /Border [0 0 0] /Dest [7 0 R /Fit] >>',
    '<< /Type /Annot /Subtype /Link /Rect [20 180 120 210] /Border [0 0 0] /A << /S /GoTo /D (destPage4) >> >>',
    '<< /Type /Annot /Subtype /Link /Rect [20 140 180 170] /Border [0 0 0] /A << /S /URI /URI (https://example.com/keep) >> >>',
    '<< /Type /Annot /Subtype /Text /Rect [20 80 50 110] /Contents (Sticky note preserved) >>',
    '<< /Type /Outlines /First 16 0 R /Last 20 0 R /Count 6 >>',
    '<< /Title (Chapter 1) /Parent 15 0 R /Next 21 0 R /Dest [4 0 R /Fit] >>',
    '<< /Title (Deleted Leaf) /Parent 15 0 R /Prev 21 0 R /Next 18 0 R /Dest (destPage3) >>',
    '<< /Title (Deleted Parent Group) /Parent 15 0 R /Prev 17 0 R /Next 20 0 R /First 19 0 R /Last 19 0 R /Count 1 /A << /S /GoTo /D [6 0 R /Fit] >> >>',
    '<< /Title (Surviving Child) /Parent 18 0 R /Dest [7 0 R /Fit] >>',
    '<< /Title (Chapter 4) /Parent 15 0 R /Prev 18 0 R /Dest (destPage4) >>',
    '<< /Title (Chapter 2) /Parent 15 0 R /Prev 16 0 R /Next 17 0 R /Dest [5 0 R /Fit] >>',
    '<< /Names [(destPage3) [6 0 R /Fit] (destPage4) << /D [7 0 R /Fit] >>] >>',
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

function buildTwoPagePdfWithOnlyDeletedPageOutlines(): Uint8Array {
  const objects: string[] = [
    '<< /Type /Catalog /Pages 2 0 R /Outlines 6 0 R >>',
    '<< /Type /Pages /Kids [4 0 R 5 0 R] /Count 2 >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 400] >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 400] >>',
    '<< /Type /Outlines /First 7 0 R /Last 7 0 R /Count 1 >>',
    '<< /Title (Only Page 2) /Parent 6 0 R /Dest [5 0 R /Fit] >>',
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

function assertPrunedOutlineAndLinks(state: OpenDocumentState, label: string): void {
  assert.equal(state.document.countPages(), 3, `${label}: expected 3 pages after deleting page 2`)

  const outline = loadOutline(state)
  assert.equal(validPdfResult('loadOutline', outline), true, `${label}: outline must pass validPdfResult`)
  assert.deepEqual(
    outline.map((item) => ({
      title: item.title,
      pageIndex: item.pageIndex,
      children: item.children.map((c) => ({ title: c.title, pageIndex: c.pageIndex })),
    })),
    [
      { title: 'Chapter 1', pageIndex: 0, children: [] },
      { title: 'Chapter 2', pageIndex: 1, children: [] },
      {
        title: 'Deleted Parent Group',
        pageIndex: null,
        children: [{ title: 'Surviving Child', pageIndex: 2 }],
      },
      { title: 'Chapter 4', pageIndex: 2, children: [] },
    ],
    `${label}: outline must prune deleted leaf, keep parent group with shifted child, and shift Chapter 4 to pageIndex 2`,
  )

  const links = loadPageLinks(state, 0)
  assert.equal(validPdfResult('loadPageLinks', links), true, `${label}: links must pass validPdfResult`)
  const internalPages = links
    .filter((l): l is Extract<PdfPageLink, { kind: 'internal' }> => l.kind === 'internal')
    .map((l) => l.pageIndex)
  const externalUrls = links
    .filter((l): l is Extract<PdfPageLink, { kind: 'external' }> => l.kind === 'external')
    .map((l) => l.url)
  assert.deepEqual(
    internalPages,
    [2, 2],
    `${label}: links to deleted page 3 must be removed and links to page 4 must shift to pageIndex 2`,
  )
  assert.deepEqual(
    externalUrls,
    ['https://example.com/keep'],
    `${label}: external URI link must be preserved`,
  )

  // Non-/Link /Text annotation on page 0 must remain untouched.
  const hasTextAnnot = withPdfHandles((own) => {
    const pageObj = own(state.document.findPage(0))
    const annots = own(pageObj.get('Annots'))
    if (!annots.isArray()) return false
    for (let i = 0; i < annots.length; i += 1) {
      const annot = own(annots.get(i))
      const subtype = own(annot.get('Subtype'))
      if (subtype.isName() && subtype.asName() === 'Text') {
        return true
      }
    }
    return false
  })
  assert.equal(hasTextAnnot, true, `${label}: non-Link /Text annotation must be preserved`)
}

async function testDeletePagesPrunesOutlinesAndInternalLinks(): Promise<void> {
  await initializeMuPdf()
  const state = makeDocState(buildFourPagePdfWithNestedOutlinesNamedDestsAndLinks())
  openResult(state)
  try {
    // Baseline before deletion.
    assert.equal(state.document.countPages(), 4)
    const beforeOutline = loadOutline(state)
    assert.equal(beforeOutline.length, 5)
    assert.equal(beforeOutline[2]!.title, 'Deleted Leaf')
    assert.equal(beforeOutline[2]!.pageIndex, 2)
    assert.equal(beforeOutline[3]!.title, 'Deleted Parent Group')
    assert.equal(beforeOutline[3]!.pageIndex, 2)
    assert.equal(beforeOutline[3]!.children[0]!.pageIndex, 3)
    assert.equal(beforeOutline[4]!.title, 'Chapter 4')
    assert.equal(beforeOutline[4]!.pageIndex, 3)

    const beforeLinks = loadPageLinks(state, 0)
    const beforeInternal = beforeLinks
      .filter((l): l is Extract<PdfPageLink, { kind: 'internal' }> => l.kind === 'internal')
      .map((l) => l.pageIndex)
    assert.deepEqual(beforeInternal, [2, 2, 2, 3, 3])

    // 1. Delete page index 2 (3rd page) inside a journal transaction.
    withOperation(state, 'Delete PDF pages', () => {
      deletePages(state, [2])
    }, 'assemble')
    assertPrunedOutlineAndLinks(state, 'in-memory after deletePages([2])')

    // 2. Save (with garbage=deduplicate) and reopen: outline & links must match.
    const saved = saveDocument(state)
    const reopened = makeDocState(new Uint8Array(saved.data))
    try {
      assertPrunedOutlineAndLinks(reopened, 'reopened after saveDocument')
    } finally {
      reopened.document.destroy()
    }

    // 3. Undo must atomically restore page count, original bookmarks, and original internal links.
    undoJournalOperation(state)
    assert.equal(state.document.countPages(), 4, 'undo must restore 4 pages')
    const undoneOutline = loadOutline(state)
    assert.equal(undoneOutline.length, 5, 'undo must restore all 5 top-level bookmarks')
    assert.equal(undoneOutline[2]!.title, 'Deleted Leaf')
    assert.equal(undoneOutline[2]!.pageIndex, 2, 'undo must restore Deleted Leaf to pageIndex 2')
    assert.equal(undoneOutline[3]!.title, 'Deleted Parent Group')
    assert.equal(undoneOutline[3]!.pageIndex, 2, 'undo must restore Deleted Parent Group to pageIndex 2')
    assert.equal(undoneOutline[3]!.children[0]!.pageIndex, 3, 'undo must restore Surviving Child to pageIndex 3')
    assert.equal(undoneOutline[4]!.title, 'Chapter 4')
    assert.equal(undoneOutline[4]!.pageIndex, 3, 'undo must restore Chapter 4 to pageIndex 3')

    const undoneLinks = loadPageLinks(state, 0)
    const undoneInternal = undoneLinks
      .filter((l): l is Extract<PdfPageLink, { kind: 'internal' }> => l.kind === 'internal')
      .map((l) => l.pageIndex)
    assert.deepEqual(undoneInternal, [2, 2, 2, 3, 3], 'undo must restore all internal links to page 3 and page 4')

    // 4. Redo must re-apply pruning.
    assert.equal(state.document.canRedo(), true, 'redo must be available after undo')
    state.document.redo()
    assertPrunedOutlineAndLinks(state, 'after redo')
  } finally {
    state.document.destroy()
  }

  // 5. Deleting the only page referenced by all bookmarks deletes Catalog /Outlines.
  const allPrunedState = makeDocState(buildTwoPagePdfWithOnlyDeletedPageOutlines())
  openResult(allPrunedState)
  try {
    assert.equal(loadOutline(allPrunedState).length, 1)
    withOperation(allPrunedState, 'Delete PDF pages', () => {
      deletePages(allPrunedState, [1])
    }, 'assemble')
    assert.deepEqual(loadOutline(allPrunedState), [], 'loadOutline must be empty when all bookmarks are pruned')
    const hasOutlinesKey = withPdfHandles((own) => {
      const root = own(allPrunedState.document.getTrailer().get('Root'))
      return !own(root.get('Outlines')).isNull()
    })
    assert.equal(hasOutlinesKey, false, 'Catalog /Outlines must be deleted when all bookmarks are pruned')

    undoJournalOperation(allPrunedState)
    const restored = loadOutline(allPrunedState)
    assert.equal(restored.length, 1)
    assert.equal(restored[0]!.pageIndex, 1)
  } finally {
    allPrunedState.document.destroy()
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
  await testDeletePagesPrunesOutlinesAndInternalLinks()
  await testWorkerClientOutlineAndLinkCaching()
  await testUiSidebarTabsAndLinkOverlay()
  testSourceGuards()
  console.log('test-pdf-outline-and-links: OK')
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
