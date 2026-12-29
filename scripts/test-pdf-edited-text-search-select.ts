import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import Module from 'node:module'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { JSDOM } from 'jsdom'
import { initializeMuPdf, mupdf, type OpenDocumentState } from '../src/lightweight-office/pdf/mupdf-engine'
import { openResult } from '../src/lightweight-office/pdf/mupdf-annotations'
import { extractText, searchDocumentText, textLayerForPage } from '../src/lightweight-office/pdf/mupdf-content'
import { replaceBodyText, upsertTextAnnotation, withOperation } from '../src/lightweight-office/pdf/mupdf-edits'
import { PdfFontLruCache } from '../src/lightweight-office/pdf/worker/font-cache'
import type {
  PdfAnnotationRecord,
  PdfOpenResult,
  PdfTextAnnotationRecord,
  PdfWorkerRequest,
} from '../src/lightweight-office/pdf/mupdf-protocol'

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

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
    '',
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

function makeDocState(bytes: Uint8Array, id: string): OpenDocumentState {
  const document = new mupdf.PDFDocument(bytes)
  const state: OpenDocumentState = {
    documentId: id,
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

function makeTextRecord(
  pageIndex: number,
  text: string,
  rect: PdfTextAnnotationRecord['rect'],
  baseline?: number,
): PdfTextAnnotationRecord {
  return {
    id: crypto.randomUUID(),
    type: 'text',
    pageIndex,
    rect,
    text,
    font: { fontId: 'builtin:Helvetica', familyName: 'Helvetica', faceIndex: 0, weight: 400, style: 'normal' },
    fontSize: 16,
    baseline,
    underline: false,
    color: '#111111',
    align: 'left',
  }
}

async function testEditedAndAddedTextSearch(): Promise<void> {
  await initializeMuPdf()

  const state = makeDocState(buildMultiPagePdf(['Original body alpha', 'Second page token']), 'test-edited-search')
  try {
    const layer = textLayerForPage(state, 0)
    assert.equal(layer.lines.length, 1, 'expected 1 original line on page 0')
    const line = layer.lines[0]!
    const lineRect = { x: line.x, y: line.y, width: line.width, height: line.height }

    const replacedRecord = makeTextRecord(
      0,
      'Replaced body BETA phrase',
      { x: lineRect.x, y: lineRect.y, width: 0.7, height: Math.max(lineRect.height, 0.08) },
      line.baseline ?? 14,
    )
    withOperation(state, 'Replace body text', () => {
      replaceBodyText(state, 0, lineRect, replacedRecord, undefined, [lineRect])
    })

    const addedRecord = makeTextRecord(
      0,
      'Added box GAMMA and gamma twice',
      { x: 0.12, y: 0.45, width: 0.65, height: 0.12 },
    )
    withOperation(state, 'Add free text box', () => {
      upsertTextAnnotation(state, addedRecord)
    })

    const extracted = extractText(state)
    assert.ok(extracted.includes('Replaced body BETA phrase'), 'extractText should contain replaced body text')
    assert.ok(extracted.includes('Added box GAMMA and gamma twice'), 'extractText should contain added text box')

    // Replaced body text must be found case-insensitively with valid normalized rects.
    const replacedRes = searchDocumentText(state, 'beta')
    assert.equal(replacedRes.hasSelectableText, true)
    assert.equal(replacedRes.truncated, false)
    assert.equal(replacedRes.matches.length, 1, 'searchDocumentText should match replaced body text')
    assert.equal(replacedRes.matches[0]?.pageIndex, 0)
    assert.equal(replacedRes.matches[0]?.rects.length, 1)
    const replacedHit = replacedRes.matches[0]!.rects[0]!
    assert.ok(replacedHit.width > 0 && replacedHit.width <= 1)
    assert.ok(replacedHit.height > 0 && replacedHit.height <= 1)
    assert.ok(Math.abs(replacedHit.x - replacedRecord.rect.x) < 0.02, 'replaced hit x should align with annotation rect')
    assert.ok(Math.abs(replacedHit.y - replacedRecord.rect.y) < 0.02, 'replaced hit y should align with annotation rect')

    // Added text box must be found case-insensitively across multiple occurrences.
    const addedRes = searchDocumentText(state, 'gamma')
    assert.equal(addedRes.hasSelectableText, true)
    assert.equal(addedRes.truncated, false)
    assert.equal(addedRes.matches.length, 2, 'searchDocumentText should match both occurrences in added text box')
    assert.deepEqual(addedRes.matches.map((m) => m.pageIndex), [0, 0])

    // Redacted original text must return zero matches.
    const originalRes = searchDocumentText(state, 'Original')
    assert.equal(originalRes.matches.length, 0, 'redacted original body text must return zero matches')
    assert.equal(originalRes.hasSelectableText, true)

    // maxHits must cap annotation matches and mark truncated = true.
    const cappedRes = searchDocumentText(state, 'gamma', { maxHits: 1 })
    assert.equal(cappedRes.matches.length, 1, 'maxHits should cap annotation matches')
    assert.equal(cappedRes.truncated, true, 'truncated should be true when maxHits is exceeded')
    assert.equal(cappedRes.hasSelectableText, true)
  } finally {
    state.document.destroy()
  }

  // Blank page with no content stream text: hasSelectableText becomes true once a WAE text annotation exists.
  const blankState = makeDocState(buildMultiPagePdf([null]), 'test-blank-annot-search')
  try {
    const beforeAnnot = searchDocumentText(blankState, 'anything')
    assert.equal(beforeAnnot.matches.length, 0)
    assert.equal(beforeAnnot.hasSelectableText, false, 'empty page without annotations must report hasSelectableText=false')

    const noteRecord = makeTextRecord(0, 'Note on scanned page', { x: 0.1, y: 0.2, width: 0.5, height: 0.1 })
    withOperation(blankState, 'Add note on blank page', () => {
      upsertTextAnnotation(blankState, noteRecord)
    })

    const missOnAnnotated = searchDocumentText(blankState, 'nonexistent')
    assert.equal(missOnAnnotated.matches.length, 0)
    assert.equal(
      missOnAnnotated.hasSelectableText,
      true,
      'page with non-empty WAE text annotation must report hasSelectableText=true even on miss',
    )

    const hitOnAnnotated = searchDocumentText(blankState, 'scanned')
    assert.equal(hitOnAnnotated.matches.length, 1)
    assert.equal(hitOnAnnotated.hasSelectableText, true)

    // Undoing the annotation restores hasSelectableText = false (mirroring worker undo cache reset).
    blankState.document.undo()
    blankState.hasSelectableText = 'unknown'
    blankState.selectableTextProbedThroughPage = 0
    const afterUndo = searchDocumentText(blankState, 'scanned')
    assert.equal(afterUndo.matches.length, 0)
    assert.equal(afterUndo.hasSelectableText, false)
  } finally {
    blankState.document.destroy()
  }
}

function installAtAliasFallback(): () => void {
  const internalModule = Module as unknown as {
    _resolveFilename: (
      request: string,
      parent: unknown,
      isMain: boolean,
      options?: unknown,
    ) => string
  }
  const originalResolve = internalModule._resolveFilename
  const srcRoot = path.join(REPO_ROOT, 'src')
  internalModule._resolveFilename = function resolveWithAtAlias(
    request: string,
    parent: unknown,
    isMain: boolean,
    options?: unknown,
  ): string {
    if (typeof request === 'string' && request.startsWith('@/')) {
      return originalResolve.call(this, path.join(srcRoot, request.slice(2)), parent, isMain, options)
    }
    return originalResolve.call(this, request, parent, isMain, options)
  }
  return () => {
    internalModule._resolveFilename = originalResolve
  }
}

async function flushUi(act: (fn: () => Promise<void> | void) => Promise<void>, ticks = 6): Promise<void> {
  for (let i = 0; i < ticks; i += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 25))
    })
  }
}

async function testBrowseSelectionAndEditGuard(): Promise<void> {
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

  const initialAnnotations: PdfAnnotationRecord[] = [
    {
      id: 'body-edit-1',
      type: 'text',
      pageIndex: 0,
      rect: { x: 0.1, y: 0.12, width: 0.55, height: 0.08 },
      text: 'Edited body paragraph text',
      font: { fontId: 'builtin:Helvetica', familyName: 'Helvetica', faceIndex: 0, weight: 400, style: 'normal' },
      fontSize: 14,
      baseline: 12,
      underline: false,
      color: '#111111',
      align: 'left',
    },
    {
      id: 'free-text-1',
      type: 'text',
      pageIndex: 0,
      rect: { x: 0.1, y: 0.35, width: 0.5, height: 0.1 },
      text: 'Added free text box',
      font: { fontId: 'builtin:Helvetica', familyName: 'Helvetica', faceIndex: 0, weight: 400, style: 'normal' },
      fontSize: 14,
      underline: false,
      color: '#111111',
      align: 'left',
    },
    {
      id: 'img-stamp-1',
      type: 'image',
      pageIndex: 0,
      rect: { x: 0.6, y: 0.6, width: 0.25, height: 0.2 },
      mimeType: 'image/png',
      previewPng: VALID_PNG.buffer.slice(0),
    },
  ]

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
              annotations: initialAnnotations,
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
              pages: [{ index: 0, width: 300, height: 400 }],
            }
            result = opened
            break
          }
          case 'render':
            result = req.format === 'png'
              ? { pageIndex: req.pageIndex, width: 300, height: 400, png: VALID_PNG.buffer.slice(0) }
              : { pageIndex: req.pageIndex, width: 1, height: 1, rgba: new Uint8Array([255, 255, 255, 255]).buffer }
            break
          case 'loadTextLayer':
            result = { pageIndex: req.pageIndex, lines: [], paragraphs: [], images: [] }
            break
          case 'loadOutline':
          case 'loadPageLinks':
            result = []
            break
          case 'close':
            result = { closed: true }
            break
          default:
            result = { annotations: initialAnnotations, canUndo: false, canRedo: false, dirty: false }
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

  const restoreAlias = installAtAliasFallback()
  const reactNamespace = await import('react')
  const { act, createElement } = reactNamespace
  const prevGlobalReact = Object.getOwnPropertyDescriptor(globalThis, 'React')
  Object.defineProperty(globalThis, 'React', {
    configurable: true,
    writable: true,
    value: reactNamespace.default ?? reactNamespace,
  })
  const { configureTauriBindings, desktopApi } = await import('../src/platform')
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
  desktopApi.files.registerGrant({ path: '/mock/browse-select.pdf', grantId: 'mock-browse-grant' })

  const host = dom.window.document.getElementById('root')!
  const root = createRoot(host)
  try {
    let ready = false
    await act(async () => {
      root.render(createElement(PdfViewer, {
        filePath: '/mock/browse-select.pdf',
        onReady: () => { ready = true },
        onDirty: () => {},
        onSaveSuccess: () => {},
        onRegisterSave: () => {},
      }))
    })
    await flushUi(act, 8)
    assert.equal(ready, true, 'PdfViewer should open')

    const bodyWrapper = host.querySelector('[data-annot-id="body-edit-1"]') as HTMLElement | null
    const freeWrapper = host.querySelector('[data-annot-id="free-text-1"]') as HTMLElement | null
    const imgWrapper = host.querySelector('[data-annot-id="img-stamp-1"]') as HTMLElement | null
    assert.ok(bodyWrapper, 'edited body text wrapper should render')
    assert.ok(freeWrapper, 'free text annotation wrapper should render')
    assert.ok(imgWrapper, 'image annotation wrapper should render')

    // 1. Browse mode styles: text annotations allow pointer events & text selection; image stays pointer-events: none.
    assert.equal(bodyWrapper.style.pointerEvents, 'auto', 'text annotation must accept pointer events in Browse mode')
    assert.equal(bodyWrapper.style.cursor, 'text', 'text annotation must show text cursor in Browse mode')
    assert.ok(!bodyWrapper.className.includes('cursor-move'), 'text annotation must not show move cursor in Browse mode')
    assert.equal(freeWrapper.style.pointerEvents, 'auto', 'free text box must accept pointer events in Browse mode')
    assert.equal(freeWrapper.style.cursor, 'text', 'free text box must show text cursor in Browse mode')
    assert.equal(imgWrapper.style.pointerEvents, 'none', 'image stamp must keep pointerEvents: none in Browse mode')

    const bodyTextNode = bodyWrapper.querySelector('.pdf-annot-text') as HTMLElement | null
    const freeTextNode = freeWrapper.querySelector('.pdf-annot-text') as HTMLElement | null
    assert.ok(bodyTextNode && freeTextNode, 'PdfAnnotationText nodes should render')
    assert.equal(bodyTextNode.style.userSelect, 'text', 'PdfAnnotationText must have userSelect: text in Browse mode')
    assert.equal(freeTextNode.style.userSelect, 'text', 'free text PdfAnnotationText must have userSelect: text in Browse mode')

    // 2. Browse mode interactions: pointerdown/move and double-click must NOT start drag, select, or inline editing.
    const beforeRequests = MockPdfWorker.latest?.requests.length ?? 0
    await act(async () => {
      freeWrapper.dispatchEvent(new dom.window.MouseEvent('pointerdown', { button: 0, clientX: 50, clientY: 150, bubbles: true, cancelable: true }))
      dom.window.document.dispatchEvent(new dom.window.MouseEvent('pointermove', { button: 0, clientX: 90, clientY: 180, bubbles: true }))
      dom.window.document.dispatchEvent(new dom.window.MouseEvent('pointerup', { button: 0, clientX: 90, clientY: 180, bubbles: true }))
      freeWrapper.dispatchEvent(new dom.window.MouseEvent('dblclick', { bubbles: true, cancelable: true }))
    })
    await flushUi(act, 3)
    assert.equal(host.querySelectorAll('[data-pdf-resize-handle]').length, 0, 'Browse-mode pointerdown must not select annotation')
    assert.notEqual(freeTextNode.contentEditable, 'true', 'Browse-mode double-click must not enter inline editing')
    const afterBrowseRequests = (MockPdfWorker.latest?.requests ?? []).slice(beforeRequests)
    assert.equal(
      afterBrowseRequests.some((r) => r.type === 'upsertText' || r.type === 'updateGeometry'),
      false,
      'Browse-mode pointer drag must not trigger annotation mutation',
    )

    // 3. Edit mode: text & image annotations are interactive, userSelect remains text, and double-click enters inline edit.
    const editBtn = host.querySelector('[data-testid="pdf-edit-mode"]') as HTMLButtonElement | null
    assert.ok(editBtn, 'edit mode toggle button should exist')
    await act(async () => {
      editBtn.click()
    })
    await flushUi(act, 3)
    assert.equal(freeWrapper.style.pointerEvents, 'auto', 'text annotation must remain interactive in Edit mode')
    assert.equal(imgWrapper.style.pointerEvents, 'auto', 'image annotation must be interactive in Edit mode')
    assert.equal(freeTextNode.style.userSelect, 'text', 'PdfAnnotationText must keep userSelect: text in Edit mode')
    assert.ok(freeWrapper.className.includes('cursor-move'), 'text annotation should show move cursor in Edit mode')

    await act(async () => {
      freeWrapper.dispatchEvent(new dom.window.MouseEvent('dblclick', { bubbles: true, cancelable: true }))
    })
    await flushUi(act, 2)
    assert.equal(freeTextNode.contentEditable, 'true', 'Edit-mode double-click must enter inline editing')
  } finally {
    await act(async () => {
      root.unmount()
    })
    restoreAlias()
    if (prevGlobalReact) Object.defineProperty(globalThis, 'React', prevGlobalReact)
    else delete (globalThis as Record<string, unknown>).React
    desktopApi.files.forgetGrant('/mock/browse-select.pdf')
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

async function main(): Promise<void> {
  await testEditedAndAddedTextSearch()
  await testBrowseSelectionAndEditGuard()
  console.log('PDF edited text search & browse selection regression tests passed')
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
