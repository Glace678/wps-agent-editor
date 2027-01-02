import assert from 'node:assert/strict'
import { JSDOM } from 'jsdom'
import {
  PNG_SIGNATURE,
  type PdfAnnotationRecord,
  type PdfImageAnnotationRecord,
  type PdfMutationResult,
  type PdfOpenResult,
  type PdfPageImage,
  type PdfTextAnnotationRecord,
  type PdfTextLayer,
  type PdfTextParagraph,
  type PdfWorkerRequest,
} from '../src/lightweight-office/pdf/mupdf-protocol'

const EXISTING_ANNOT_ID = '22222222-2222-4222-8222-222222222222'
const EXISTING_IMAGE_ANNOT_ID = '33333333-3333-4333-8333-333333333333'
const EXISTING_ANNOTATION: PdfTextAnnotationRecord = {
  id: EXISTING_ANNOT_ID,
  type: 'text',
  pageIndex: 0,
  rect: { x: 0.1, y: 0.72, width: 0.45, height: 0.1 },
  text: 'Existing annotation',
  font: { fontId: 'builtin:Helvetica', familyName: 'Helvetica', faceIndex: 0, weight: 400, style: 'normal' },
  fontSize: 14,
  underline: false,
  color: '#111111',
  align: 'left',
}
const EXISTING_IMAGE_ANNOTATION: PdfImageAnnotationRecord = {
  id: EXISTING_IMAGE_ANNOT_ID,
  type: 'image',
  pageIndex: 0,
  rect: { x: 0.6, y: 0.72, width: 0.25, height: 0.12 },
  mimeType: 'image/png',
}

const SAMPLE_PARAGRAPH: PdfTextParagraph = {
  text: 'Editable body paragraph',
  x: 0.1, y: 0.45, width: 0.7, height: 0.08, fontSize: 12,
  lines: [{ text: 'Editable body paragraph', x: 0.1, y: 0.45, width: 0.7, height: 0.08, fontSize: 12 }],
}
const EMBEDDED_IMAGE: PdfPageImage = { x: 0.1, y: 0.1, width: 0.4, height: 0.25 }
const SCANNED_FULL_PAGE_IMAGE: PdfPageImage = { x: 0, y: 0, width: 1, height: 1 }

interface MockFixture {
  annotations: PdfAnnotationRecord[]
  textLayer: Omit<PdfTextLayer, 'pageIndex'>
}

class MockPdfWorker extends EventTarget {
  static latest: MockPdfWorker | undefined
  static fixture: MockFixture = { annotations: [], textLayer: { lines: [], paragraphs: [], images: [] } }
  readonly requests: PdfWorkerRequest[] = []
  private history: PdfAnnotationRecord[][]
  private historyIndex = 0
  private images: PdfPageImage[]

  constructor() {
    super()
    this.history = [structuredClone(MockPdfWorker.fixture.annotations)]
    this.images = structuredClone(MockPdfWorker.fixture.textLayer.images)
    MockPdfWorker.latest = this
  }
  private mutationResult(): PdfMutationResult {
    return {
      annotations: structuredClone(this.history[this.historyIndex]!),
      canUndo: this.historyIndex > 0,
      canRedo: this.historyIndex < this.history.length - 1,
      dirty: this.historyIndex > 0,
    }
  }
  private pushSnapshot(next: PdfAnnotationRecord[]): PdfMutationResult {
    this.history = this.history.slice(0, this.historyIndex + 1)
    this.history.push(structuredClone(next))
    this.historyIndex = this.history.length - 1
    return this.mutationResult()
  }
  postMessage(request: PdfWorkerRequest): void {
    const req = structuredClone(request)
    this.requests.push(req)
    queueMicrotask(() => {
      let result: unknown
      switch (req.type) {
        case 'open': {
          this.history = [structuredClone(MockPdfWorker.fixture.annotations)]
          this.historyIndex = 0
          this.images = structuredClone(MockPdfWorker.fixture.textLayer.images)
          const opened: PdfOpenResult = {
            ...this.mutationResult(),
            encrypted: false, hasSignatures: false, canAnnotate: true, canEdit: true, canAssemble: true, canPrint: true, canCopy: true, needsPassword: false,
            pages: [{ index: 0, width: 595, height: 842 }],
          }
          result = opened
          break
        }
        case 'render': {
          const w = Math.max(1, Math.round(req.targetWidth))
          const h = Math.max(1, Math.round(w * 842 / 595))
          result = { pageIndex: req.pageIndex, width: w, height: h, rgba: new ArrayBuffer(w * h * 4) }
          break
        }
        case 'loadTextLayer':
          result = {
            pageIndex: req.pageIndex,
            lines: structuredClone(MockPdfWorker.fixture.textLayer.lines),
            paragraphs: structuredClone(MockPdfWorker.fixture.textLayer.paragraphs),
            images: structuredClone(this.images),
          }
          break
        case 'renderStampPreview':
          result = {
            annotationId: req.annotationId,
            previewPng: Uint8Array.from(PNG_SIGNATURE).buffer,
          }
          break
        case 'loadOutline':
        case 'loadPageLinks':
          result = []
          break
        case 'upsertText': {
          const current = structuredClone(this.history[this.historyIndex]!)
          const idx = current.findIndex((item) => item.id === req.annotation.id)
          if (idx >= 0) current[idx] = structuredClone(req.annotation)
          else current.push(structuredClone(req.annotation))
          result = this.pushSnapshot(current)
          break
        }
        case 'createMarkup': {
          const current = structuredClone(this.history[this.historyIndex]!)
          current.push(structuredClone(req.annotation))
          result = this.pushSnapshot(current)
          break
        }
        case 'deleteAnnotation': {
          const current = structuredClone(this.history[this.historyIndex]!).filter((item) => item.id !== req.annotationId)
          result = this.pushSnapshot(current)
          break
        }
        case 'deletePageImage': {
          this.images = this.images.filter((img) => !(
            Math.abs(img.x - req.rect.x) < 1e-4 && Math.abs(img.y - req.rect.y) < 1e-4
            && Math.abs(img.width - req.rect.width) < 1e-4 && Math.abs(img.height - req.rect.height) < 1e-4
          ))
          result = this.pushSnapshot(structuredClone(this.history[this.historyIndex]!))
          break
        }
        default:
          result = this.mutationResult()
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
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 10)) })
  }
}

function mockPageRect(el: HTMLElement): void {
  el.getBoundingClientRect = () => ({ left: 0, top: 0, width: 595, height: 842, right: 595, bottom: 842, x: 0, y: 0, toJSON: () => ({}) })
}

async function run(): Promise<void> {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { url: 'http://localhost/', pretendToBeVisual: true })
  Object.defineProperty(dom.window.HTMLElement.prototype, 'isContentEditable', {
    configurable: true,
    get(this: HTMLElement) { return this.contentEditable === 'true' || this.getAttribute('contenteditable') === 'true' },
  })
  const origFocus = dom.window.HTMLElement.prototype.focus
  dom.window.HTMLElement.prototype.focus = function focusWithContentEditable(options?: FocusOptions) {
    if (this.isContentEditable && !this.hasAttribute('tabindex')) this.setAttribute('tabindex', '-1')
    return origFocus.call(this, options)
  }
  if (!Object.getOwnPropertyDescriptor(dom.window.HTMLElement.prototype, 'innerText')) {
    Object.defineProperty(dom.window.HTMLElement.prototype, 'innerText', {
      configurable: true,
      get(this: HTMLElement) { return this.textContent ?? '' },
      set(this: HTMLElement, value: string) { this.textContent = value },
    })
  }
  if (!dom.window.Range.prototype.getClientRects) dom.window.Range.prototype.getClientRects = () => ([] as unknown as DOMRectList)
  if (!dom.window.Range.prototype.getBoundingClientRect) dom.window.Range.prototype.getBoundingClientRect = () => ({ left: 0, top: 0, width: 0, height: 0, right: 0, bottom: 0, x: 0, y: 0, toJSON: () => ({}) })
  class NoopObserver { observe() {} unobserve() {} disconnect() {} }
  Object.defineProperty(dom.window, 'matchMedia', {
    configurable: true, writable: true,
    value: (query: string) => ({ matches: false, media: query, onchange: null, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}, dispatchEvent: () => false }),
  })
  const origCreateObjectURL = URL.createObjectURL
  const origRevokeObjectURL = URL.revokeObjectURL
  URL.createObjectURL = () => 'blob:http://localhost/mock-pdf-page'
  URL.revokeObjectURL = () => {}

  const env: Record<string, unknown> = {
    window: dom.window, document: dom.window.document, navigator: dom.window.navigator,
    HTMLElement: dom.window.HTMLElement, Element: dom.window.Element, Node: dom.window.Node,
    NodeFilter: dom.window.NodeFilter, Text: dom.window.Text, MouseEvent: dom.window.MouseEvent,
    PointerEvent: dom.window.MouseEvent, KeyboardEvent: dom.window.KeyboardEvent, FocusEvent: dom.window.FocusEvent,
    ResizeObserver: NoopObserver, IntersectionObserver: NoopObserver, Worker: MockPdfWorker,
    requestAnimationFrame: (cb: FrameRequestCallback) => setTimeout(() => cb(Date.now()), 0),
    cancelAnimationFrame: (id: number) => clearTimeout(id), IS_REACT_ACT_ENVIRONMENT: true,
  }
  const saved = new Map<string, PropertyDescriptor | undefined>()
  for (const [k, v] of Object.entries(env)) {
    saved.set(k, Object.getOwnPropertyDescriptor(globalThis, k))
    Object.defineProperty(globalThis, k, { configurable: true, writable: true, value: v })
  }

  const { desktopApi } = await import('../src/platform/desktop')
  const { configureTauriBindings } = await import('../src/platform/transport')
  const { act, createElement } = await import('react')
  const { createRoot } = await import('react-dom/client')
  const { PdfViewer } = await import('../src/lightweight-office/editors/PdfViewer')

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

  async function mountScenario(
    filePath: string,
    fixture: MockFixture,
    callback: (ctx: { host: HTMLElement; worker: MockPdfWorker }) => Promise<void>,
  ): Promise<void> {
    MockPdfWorker.fixture = fixture
    desktopApi.files.registerGrant({ path: filePath, grantId: `grant-${filePath}` })
    const host = dom.window.document.getElementById('root')!
    const root = createRoot(host)
    try {
      let ready = false
      await act(async () => {
        root.render(createElement(PdfViewer, {
          filePath, onReady: () => { ready = true }, onDirty: () => {}, onSaveSuccess: () => {}, onRegisterSave: () => {},
        }))
      })
      await flushUi(act, 10)
      assert.equal(ready, true)
      const worker = MockPdfWorker.latest!
      const editToggle = host.querySelector('[data-testid="pdf-edit-mode"]') as HTMLButtonElement
      await act(async () => { editToggle.click() })
      await flushUi(act, 6)
      const editPage = host.querySelector('[data-edit-page="0"]') as HTMLElement
      mockPageRect(editPage)
      const pageContainer = host.querySelector('[data-page-num="1"]') as HTMLElement | null
      if (pageContainer) mockPageRect(pageContainer)
      await callback({ host, worker })
    } finally {
      await act(async () => { root.unmount() })
      desktopApi.files.forgetGrant(filePath)
    }
  }

  try {
    // Scenario 1: Scanned PDF with full-page image
    await mountScenario(
      '/mock/scanned.pdf',
      { annotations: [], textLayer: { lines: [], paragraphs: [], images: [SCANNED_FULL_PAGE_IMAGE] } },
      async ({ host, worker }) => {
        const imageNode = host.querySelector('[data-pdf-page-image="0-0"]') as HTMLElement
        assert.equal(imageNode.style.pointerEvents, 'auto')
        const textToolBtn = host.querySelector('[data-testid="pdf-tool-text"]') as HTMLButtonElement
        await act(async () => { textToolBtn.click() })
        await flushUi(act, 4)
        assert.equal(imageNode.style.pointerEvents, 'none')
        assert.equal(imageNode.tabIndex, -1)
        const beforeCount = worker.requests.length
        await act(async () => {
          imageNode.dispatchEvent(new dom.window.MouseEvent('pointerdown', { bubbles: true, cancelable: true, button: 0, clientX: 220, clientY: 310 }))
        })
        await flushUi(act, 6)
        assert.equal(worker.requests.slice(beforeCount).some((r) => r.type === 'upsertText'), true)
        assert.equal(host.querySelector('[data-testid="pdf-page-image-delete-btn"]'), null)
        assert.ok(host.querySelector('[data-annot-id]'))
      },
    )

    // Scenarios 2, 3 & 4: Embedded image, body paragraph, and existing committed annotation
    await mountScenario(
      '/mock/regular-mixed.pdf',
      { annotations: [EXISTING_ANNOTATION], textLayer: { lines: SAMPLE_PARAGRAPH.lines, paragraphs: [SAMPLE_PARAGRAPH], images: [EMBEDDED_IMAGE] } },
      async ({ host, worker }) => {
        const textToolBtn = host.querySelector('[data-testid="pdf-tool-text"]') as HTMLButtonElement
        const imageNode = host.querySelector('[data-pdf-page-image="0-0"]') as HTMLElement
        const paragraphNode = host.querySelector('[data-pdf-body-paragraph]') as HTMLButtonElement

        await act(async () => {
          imageNode.dispatchEvent(new dom.window.MouseEvent('pointerdown', { bubbles: true, cancelable: true, button: 0, clientX: 120, clientY: 140 }))
        })
        await flushUi(act, 4)
        assert.ok(host.querySelector('[data-testid="pdf-page-image-delete-btn"]'))
        assert.ok(host.querySelector('[data-testid="pdf-page-image-replace-btn"]'))

        await act(async () => { textToolBtn.click() })
        await flushUi(act, 4)
        assert.equal(host.querySelector('[data-testid="pdf-page-image-delete-btn"]'), null)
        assert.equal(host.querySelector('[data-testid="pdf-page-image-replace-btn"]'), null)
        assert.equal(imageNode.style.pointerEvents, 'none')
        assert.equal(imageNode.tabIndex, -1)
        assert.equal(paragraphNode.style.pointerEvents, 'none')
        assert.equal(paragraphNode.tabIndex, -1)

        // Also verify #391 onKeyDown is gated when text tool is active
        await act(async () => {
          imageNode.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
        })
        await flushUi(act, 2)
        assert.equal(host.querySelector('[data-testid="pdf-page-image-delete-btn"]'), null)

        // Scenario 2a & 2b: Clicking over embedded image or body paragraph in text tool creates a text box.
        for (const [label, node, x, y] of [
          ['image', imageNode, 150, 150],
          ['paragraph', paragraphNode, 200, 400],
        ] as const) {
          const before = worker.requests.length
          await act(async () => {
            node.dispatchEvent(new dom.window.MouseEvent('pointerdown', { bubbles: true, cancelable: true, button: 0, clientX: x, clientY: y }))
            if (label === 'paragraph') node.click()
          })
          await flushUi(act, 6)
          assert.equal(worker.requests.slice(before).some((r) => r.type === 'upsertText'), true, `${label} passthrough must emit upsertText`)
          assert.equal(host.querySelector('[data-pdf-body-draft="true"]'), null)
        }

        // Scenario 2c: Clicking existing [data-annot-id] selects it without creating a new text box.
        const existingBox = host.querySelector(`[data-annot-id="${EXISTING_ANNOT_ID}"]`) as HTMLElement
        const beforeExisting = worker.requests.length
        await act(async () => {
          existingBox.dispatchEvent(new dom.window.MouseEvent('pointerdown', { bubbles: true, cancelable: true, button: 0, clientX: 120, clientY: 630 }))
          dom.window.dispatchEvent(new dom.window.MouseEvent('pointerup', { bubbles: true }))
        })
        await flushUi(act, 6)
        assert.equal(worker.requests.slice(beforeExisting).some((r) => r.type === 'upsertText'), false)
        assert.equal(existingBox.className.includes('ring-2'), true)

        // Scenario 3: Toggle text tool off restores image & body paragraph interaction.
        await act(async () => { textToolBtn.click() })
        await flushUi(act, 4)
        assert.equal(imageNode.style.pointerEvents, 'auto')
        assert.equal(imageNode.tabIndex, 0)
        assert.equal(paragraphNode.style.pointerEvents, 'auto')
        assert.equal(paragraphNode.tabIndex, 0)

        await act(async () => {
          paragraphNode.dispatchEvent(new dom.window.MouseEvent('pointerdown', { bubbles: true, cancelable: true, button: 0, clientX: 200, clientY: 400 }))
          paragraphNode.click()
        })
        await flushUi(act, 6)
        assert.ok(host.querySelector('[data-pdf-body-draft="true"]'))

        await act(async () => {
          imageNode.dispatchEvent(new dom.window.MouseEvent('pointerdown', { bubbles: true, cancelable: true, button: 0, clientX: 120, clientY: 140 }))
        })
        await flushUi(act, 4)
        const replaceBtn = host.querySelector('[data-testid="pdf-page-image-replace-btn"]') as HTMLButtonElement
        const deleteBtn = host.querySelector('[data-testid="pdf-page-image-delete-btn"]') as HTMLButtonElement
        const replaceInput = host.querySelector('[data-testid="pdf-replace-image-input"]') as HTMLInputElement
        let replaceClicked = false
        replaceInput.click = () => { replaceClicked = true }
        await act(async () => { replaceBtn.click() })
        assert.equal(replaceClicked, true)

        const beforeDel = worker.requests.length
        await act(async () => { deleteBtn.click() })
        await flushUi(act, 8)
        assert.equal(worker.requests.slice(beforeDel).some((r) => r.type === 'deletePageImage'), true)
      },
    )

    // Scenario 5: Review tools (highlight/underline/strikeout/note) must not let WAE text/image annotations intercept drag or edit
    await mountScenario(
      '/mock/review-over-wae.pdf',
      {
        annotations: [EXISTING_ANNOTATION, EXISTING_IMAGE_ANNOTATION],
        textLayer: { lines: SAMPLE_PARAGRAPH.lines, paragraphs: [SAMPLE_PARAGRAPH], images: [] },
      },
      async ({ host, worker }) => {
        const textBox = host.querySelector(`[data-annot-id="${EXISTING_ANNOT_ID}"]`) as HTMLElement
        const imageBox = host.querySelector(`[data-annot-id="${EXISTING_IMAGE_ANNOT_ID}"]`) as HTMLElement
        assert.ok(textBox, 'expected WAE text annotation element')
        assert.ok(imageBox, 'expected WAE image annotation element')

        // Default edit mode (select tool): both WAE annotations accept pointer events and allow drag/selection.
        assert.equal(textBox.style.pointerEvents, 'auto')
        assert.equal(imageBox.style.pointerEvents, 'auto')

        // Markup tools (highlight / underline / strikeout):
        // - WAE image annotation must have pointerEvents: none (never draggable)
        // - WAE text annotation must keep pointerEvents: auto and cursor: text,
        //   must NOT preventDefault on pointerdown (allows native text selection),
        //   must NOT drag/select, and must NOT enter contentEditable on dblclick.
        for (const toolTestId of ['pdf-tool-highlight', 'pdf-tool-underline', 'pdf-tool-strikeout'] as const) {
          const toolBtn = host.querySelector(`[data-testid="${toolTestId}"]`) as HTMLButtonElement
          assert.ok(toolBtn, `expected toolbar button ${toolTestId}`)
          await act(async () => { toolBtn.click() })
          await flushUi(act, 4)

          assert.equal(imageBox.style.pointerEvents, 'none', `${toolTestId}: WAE image must be pointer-events: none`)
          assert.equal(textBox.style.pointerEvents, 'auto', `${toolTestId}: WAE text must keep pointer-events: auto for text selection`)
          assert.equal(textBox.style.cursor, 'text', `${toolTestId}: WAE text must show text cursor`)
          assert.equal(textBox.className.includes('cursor-move'), false, `${toolTestId}: WAE text must not show move cursor`)

          const beforeMarkupPointer = worker.requests.length
          const textDown = new dom.window.MouseEvent('pointerdown', {
            bubbles: true, cancelable: true, button: 0, clientX: 120, clientY: 630,
          })
          await act(async () => {
            textBox.dispatchEvent(textDown)
            dom.window.dispatchEvent(new dom.window.MouseEvent('pointermove', { bubbles: true, clientX: 180, clientY: 630 }))
            dom.window.dispatchEvent(new dom.window.MouseEvent('pointerup', { bubbles: true, clientX: 180, clientY: 630 }))
          })
          await flushUi(act, 4)
          assert.equal(textDown.defaultPrevented, false, `${toolTestId}: pointerdown on WAE text must not call preventDefault`)
          assert.equal(textBox.className.includes('ring-2'), false, `${toolTestId}: WAE text must not be selected by drag handler`)
          assert.equal(worker.requests.slice(beforeMarkupPointer).some((r) => r.type === 'upsertText'), false)

          await act(async () => {
            textBox.dispatchEvent(new dom.window.MouseEvent('dblclick', { bubbles: true, cancelable: true }))
          })
          await flushUi(act, 4)
          const editableText = textBox.querySelector('.pdf-annot-text') as HTMLElement | null
          assert.equal(editableText?.isContentEditable ?? false, false, `${toolTestId}: dblclick must not enter WAE text edit mode`)

          const imgDown = new dom.window.MouseEvent('pointerdown', {
            bubbles: true, cancelable: true, button: 0, clientX: 390, clientY: 630,
          })
          await act(async () => {
            imageBox.dispatchEvent(imgDown)
            dom.window.dispatchEvent(new dom.window.MouseEvent('pointermove', { bubbles: true, clientX: 430, clientY: 650 }))
            dom.window.dispatchEvent(new dom.window.MouseEvent('pointerup', { bubbles: true, clientX: 430, clientY: 650 }))
          })
          await flushUi(act, 4)
          assert.equal(imgDown.defaultPrevented, false, `${toolTestId}: pointerdown on WAE image must not call preventDefault`)
          assert.equal(imageBox.className.includes('ring-2'), false, `${toolTestId}: WAE image must not be selected`)
        }

        // Note tool: both WAE text and image annotations must have pointerEvents: none,
        // and clicking over either must place a sticky note without selecting/dragging the WAE annotation.
        const noteToolBtn = host.querySelector('[data-testid="pdf-tool-note"]') as HTMLButtonElement
        assert.ok(noteToolBtn, 'expected toolbar button pdf-tool-note')
        await act(async () => { noteToolBtn.click() })
        await flushUi(act, 4)

        assert.equal(textBox.style.pointerEvents, 'none', 'note tool: WAE text must be pointer-events: none')
        assert.equal(imageBox.style.pointerEvents, 'none', 'note tool: WAE image must be pointer-events: none')

        for (const [label, targetBox, x, y] of [
          ['text', textBox, 120, 630],
          ['image', imageBox, 390, 630],
        ] as const) {
          const beforeNote = worker.requests.length
          await act(async () => {
            targetBox.dispatchEvent(new dom.window.MouseEvent('pointerdown', {
              bubbles: true, cancelable: true, button: 0, clientX: x, clientY: y,
            }))
          })
          await flushUi(act, 6)
          const noteReq = worker.requests.slice(beforeNote).find(
            (r) => r.type === 'createMarkup' && r.annotation.type === 'note',
          )
          assert.ok(noteReq, `note tool: clicking over WAE ${label} annotation must create a note`)
          assert.equal(targetBox.className.includes('ring-2'), false, `note tool: WAE ${label} annotation must not be selected`)
        }

        // Toggling note tool off restores WAE text & image annotation pointer events and drag/selection.
        await act(async () => { noteToolBtn.click() })
        await flushUi(act, 4)
        assert.equal(textBox.style.pointerEvents, 'auto', 'select tool: WAE text pointer-events restored')
        assert.equal(imageBox.style.pointerEvents, 'auto', 'select tool: WAE image pointer-events restored')
        await act(async () => {
          textBox.dispatchEvent(new dom.window.MouseEvent('pointerdown', {
            bubbles: true, cancelable: true, button: 0, clientX: 120, clientY: 630,
          }))
          dom.window.dispatchEvent(new dom.window.MouseEvent('pointerup', { bubbles: true }))
        })
        await flushUi(act, 4)
        assert.equal(textBox.className.includes('ring-2'), true, 'select tool: clicking WAE text selects it again')
      },
    )
    console.log('PDF text tool layer passthrough regression tests passed')
  } finally {
    configureTauriBindings(undefined)
    URL.createObjectURL = origCreateObjectURL
    URL.revokeObjectURL = origRevokeObjectURL
    for (const [k, d] of saved) { if (d) Object.defineProperty(globalThis, k, d); else delete (globalThis as Record<string, unknown>)[k] }
    dom.window.close()
  }
}

run().catch((error) => { console.error(error); process.exit(1) })
