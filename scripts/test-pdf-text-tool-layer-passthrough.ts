import assert from 'node:assert/strict'
import { JSDOM } from 'jsdom'
import type {
  PdfAnnotationRecord,
  PdfMutationResult,
  PdfOpenResult,
  PdfPageImage,
  PdfTextAnnotationRecord,
  PdfTextLayer,
  PdfTextParagraph,
  PdfWorkerRequest,
} from '../src/lightweight-office/pdf/mupdf-protocol'

const EXISTING_ANNOT_ID = '22222222-2222-4222-8222-222222222222'
const EXISTING_ANNOTATION: PdfTextAnnotationRecord = {
  id: EXISTING_ANNOT_ID,
  type: 'text',
  pageIndex: 0,
  rect: { x: 0.1, y: 0.72, width: 0.45, height: 0.1 },
  text: 'Existing annotation',
  font: {
    fontId: 'builtin:Helvetica',
    familyName: 'Helvetica',
    faceIndex: 0,
    weight: 400,
    style: 'normal',
  },
  fontSize: 14,
  underline: false,
  color: '#111111',
  align: 'left',
}

const SAMPLE_PARAGRAPH: PdfTextParagraph = {
  text: 'Editable body paragraph',
  x: 0.1,
  y: 0.45,
  width: 0.7,
  height: 0.08,
  fontSize: 12,
  lines: [{
    text: 'Editable body paragraph',
    x: 0.1,
    y: 0.45,
    width: 0.7,
    height: 0.08,
    fontSize: 12,
  }],
}

const EMBEDDED_IMAGE: PdfPageImage = {
  x: 0.1,
  y: 0.1,
  width: 0.4,
  height: 0.25,
}

const SCANNED_FULL_PAGE_IMAGE: PdfPageImage = {
  x: 0,
  y: 0,
  width: 1,
  height: 1,
}

interface MockFixture {
  annotations: PdfAnnotationRecord[]
  textLayer: Omit<PdfTextLayer, 'pageIndex'>
}

function cloneAnnotations(list: PdfAnnotationRecord[]): PdfAnnotationRecord[] {
  return structuredClone(list)
}

class MockPdfWorker extends EventTarget {
  static latest: MockPdfWorker | undefined
  static fixture: MockFixture = {
    annotations: [],
    textLayer: { lines: [], paragraphs: [], images: [] },
  }

  readonly requests: PdfWorkerRequest[] = []
  private history: PdfAnnotationRecord[][]
  private historyIndex = 0
  private images: PdfPageImage[]

  constructor() {
    super()
    this.history = [cloneAnnotations(MockPdfWorker.fixture.annotations)]
    this.images = structuredClone(MockPdfWorker.fixture.textLayer.images)
    MockPdfWorker.latest = this
  }

  private mutationResult(): PdfMutationResult {
    return {
      annotations: cloneAnnotations(this.history[this.historyIndex]!),
      canUndo: this.historyIndex > 0,
      canRedo: this.historyIndex < this.history.length - 1,
      dirty: this.historyIndex > 0,
    }
  }

  private pushSnapshot(next: PdfAnnotationRecord[]): PdfMutationResult {
    this.history = this.history.slice(0, this.historyIndex + 1)
    this.history.push(cloneAnnotations(next))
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
          this.history = [cloneAnnotations(MockPdfWorker.fixture.annotations)]
          this.historyIndex = 0
          this.images = structuredClone(MockPdfWorker.fixture.textLayer.images)
          const opened: PdfOpenResult = {
            ...this.mutationResult(),
            encrypted: false,
            hasSignatures: false,
            canAnnotate: true,
            needsPassword: false,
            pages: [{ index: 0, width: 595, height: 842 }],
          }
          result = opened
          break
        }
        case 'render': {
          const w = Math.max(1, Math.round(req.targetWidth))
          const h = Math.max(1, Math.round(w * 842 / 595))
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
            lines: structuredClone(MockPdfWorker.fixture.textLayer.lines),
            paragraphs: structuredClone(MockPdfWorker.fixture.textLayer.paragraphs),
            images: structuredClone(this.images),
          }
          break
        case 'upsertText': {
          const current = cloneAnnotations(this.history[this.historyIndex]!)
          const idx = current.findIndex((item) => item.id === req.annotation.id)
          if (idx >= 0) current[idx] = structuredClone(req.annotation)
          else current.push(structuredClone(req.annotation))
          result = this.pushSnapshot(current)
          break
        }
        case 'deleteAnnotation': {
          const current = cloneAnnotations(this.history[this.historyIndex]!)
            .filter((item) => item.id !== req.annotationId)
          result = this.pushSnapshot(current)
          break
        }
        case 'deletePageImage': {
          this.images = this.images.filter((img) => !(
            Math.abs(img.x - req.rect.x) < 1e-4
            && Math.abs(img.y - req.rect.y) < 1e-4
            && Math.abs(img.width - req.rect.width) < 1e-4
            && Math.abs(img.height - req.rect.height) < 1e-4
          ))
          result = this.pushSnapshot(cloneAnnotations(this.history[this.historyIndex]!))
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
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10))
    })
  }
}

function mockPageRect(el: HTMLElement): void {
  el.getBoundingClientRect = () => ({
    left: 0,
    top: 0,
    width: 595,
    height: 842,
    right: 595,
    bottom: 842,
    x: 0,
    y: 0,
    toJSON: () => ({}),
  })
}

async function run(): Promise<void> {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
    url: 'http://localhost/',
    pretendToBeVisual: true,
  })

  Object.defineProperty(dom.window.HTMLElement.prototype, 'isContentEditable', {
    configurable: true,
    get(this: HTMLElement) {
      return this.contentEditable === 'true' || this.getAttribute('contenteditable') === 'true'
    },
  })
  const origFocus = dom.window.HTMLElement.prototype.focus
  dom.window.HTMLElement.prototype.focus = function focusWithContentEditable(options?: FocusOptions) {
    if (this.isContentEditable && !this.hasAttribute('tabindex')) {
      this.setAttribute('tabindex', '-1')
    }
    return origFocus.call(this, options)
  }
  if (!Object.getOwnPropertyDescriptor(dom.window.HTMLElement.prototype, 'innerText')) {
    Object.defineProperty(dom.window.HTMLElement.prototype, 'innerText', {
      configurable: true,
      get(this: HTMLElement) {
        return this.textContent ?? ''
      },
      set(this: HTMLElement, value: string) {
        this.textContent = value
      },
    })
  }
  if (!dom.window.Range.prototype.getClientRects) {
    dom.window.Range.prototype.getClientRects = () => ([] as unknown as DOMRectList)
  }
  if (!dom.window.Range.prototype.getBoundingClientRect) {
    dom.window.Range.prototype.getBoundingClientRect = () => ({
      left: 0,
      top: 0,
      width: 0,
      height: 0,
      right: 0,
      bottom: 0,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    })
  }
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
    Element: dom.window.Element,
    Node: dom.window.Node,
    NodeFilter: dom.window.NodeFilter,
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

  const { desktopApi } = await import('../src/platform/desktop')
  const { configureTauriBindings } = await import('../src/platform/transport')
  const { act, createElement } = await import('react')
  const { createRoot } = await import('react-dom/client')
  const viewerModulePath = '../src/lightweight-office/editors/PdfViewer'
  const { PdfViewer } = await import(viewerModulePath)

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
          filePath,
          onReady: () => { ready = true },
          onDirty: () => {},
          onSaveSuccess: () => {},
          onRegisterSave: () => {},
        }))
      })
      await flushUi(act, 10)
      assert.equal(ready, true, `PdfViewer should open ${filePath}`)
      const worker = MockPdfWorker.latest!
      assert.ok(worker, 'MockPdfWorker should be instantiated')

      const editToggle = host.querySelector('[data-testid="pdf-edit-mode"]') as HTMLButtonElement | null
      assert.ok(editToggle, 'edit mode toggle button should exist')
      await act(async () => {
        editToggle.click()
      })
      await flushUi(act, 6)

      const editPage = host.querySelector('[data-edit-page="0"]') as HTMLElement | null
      assert.ok(editPage, 'edit page overlay should exist')
      mockPageRect(editPage)
      const pageContainer = host.querySelector('[data-page-num="1"]') as HTMLElement | null
      if (pageContainer) mockPageRect(pageContainer)

      await callback({ host, worker })
    } finally {
      await act(async () => {
        root.unmount()
      })
      desktopApi.files.forgetGrant(filePath)
    }
  }

  try {
    // -------------------------------------------------------------------------
    // Scenario 1: Scanned PDF with full-page image { x: 0, y: 0, width: 1, height: 1 }
    //             Under currentTool === 'text', clicking anywhere on the scanned
    //             page image must pass through and emit upsertText.
    // -------------------------------------------------------------------------
    await mountScenario(
      '/mock/scanned.pdf',
      {
        annotations: [],
        textLayer: { lines: [], paragraphs: [], images: [SCANNED_FULL_PAGE_IMAGE] },
      },
      async ({ host, worker }) => {
        const imageNode = host.querySelector('[data-pdf-page-image="0-0"]') as HTMLElement | null
        assert.ok(imageNode, 'scanned PDF should render full-page [data-pdf-page-image="0-0"]')
        assert.equal(imageNode.style.pointerEvents, 'auto', 'image layer is interactive before selecting text tool')

        // Select text tool.
        const textToolBtn = host.querySelector('[data-testid="pdf-tool-text"]') as HTMLButtonElement | null
        assert.ok(textToolBtn, 'text tool button should exist')
        await act(async () => {
          textToolBtn.click()
        })
        await flushUi(act, 4)

        assert.equal(imageNode.style.pointerEvents, 'none', 'full-page image layer must disable pointerEvents in text tool')
        assert.equal(imageNode.tabIndex, -1, 'full-page image layer must set tabIndex=-1 in text tool')

        const beforeCount = worker.requests.length
        await act(async () => {
          imageNode.dispatchEvent(new dom.window.MouseEvent('pointerdown', {
            bubbles: true,
            cancelable: true,
            button: 0,
            clientX: 220,
            clientY: 310,
          }))
        })
        await flushUi(act, 6)

        const newRequests = worker.requests.slice(beforeCount)
        assert.equal(
          newRequests.some((r) => r.type === 'upsertText'),
          true,
          'clicking scanned full-page image in text tool mode must emit upsertText',
        )
        assert.equal(
          host.querySelector('[data-testid="pdf-page-image-delete-btn"]'),
          null,
          'clicking scanned page in text tool mode must not select the page image',
        )
        assert.ok(
          host.querySelector('[data-annot-id]'),
          'a new text annotation should be mounted on the scanned page',
        )
      },
    )

    // -------------------------------------------------------------------------
    // Scenarios 2, 3 & 4: Regular PDF with embedded image, body paragraph,
    //                     and an existing committed annotation.
    // -------------------------------------------------------------------------
    await mountScenario(
      '/mock/regular-mixed.pdf',
      {
        annotations: [EXISTING_ANNOTATION],
        textLayer: {
          lines: SAMPLE_PARAGRAPH.lines,
          paragraphs: [SAMPLE_PARAGRAPH],
          images: [EMBEDDED_IMAGE],
        },
      },
      async ({ host, worker }) => {
        const textToolBtn = host.querySelector('[data-testid="pdf-tool-text"]') as HTMLButtonElement | null
        assert.ok(textToolBtn, 'text tool button should exist')
        const imageNode = host.querySelector('[data-pdf-page-image="0-0"]') as HTMLElement | null
        const paragraphNode = host.querySelector('[data-pdf-body-paragraph]') as HTMLButtonElement | null
        assert.ok(imageNode, 'embedded image node should render')
        assert.ok(paragraphNode, 'body paragraph node should render')

        // Pre-select embedded image in non-text mode, then switch to text tool
        // to verify onSetTool clears selectedPageImage and toolbar state.
        await act(async () => {
          imageNode.dispatchEvent(new dom.window.MouseEvent('pointerdown', {
            bubbles: true,
            cancelable: true,
            button: 0,
            clientX: 120,
            clientY: 140,
          }))
        })
        await flushUi(act, 4)
        assert.ok(
          host.querySelector('[data-testid="pdf-page-image-delete-btn"]'),
          'selecting embedded image in non-text mode should show floating delete button',
        )
        assert.ok(
          host.querySelector('[data-testid="pdf-page-image-replace-btn"]'),
          'selecting embedded image in non-text mode should show floating replace button',
        )

        // Activate text tool: must clear selectedPageImage and disable layer interception.
        await act(async () => {
          textToolBtn.click()
        })
        await flushUi(act, 4)

        assert.equal(
          host.querySelector('[data-testid="pdf-page-image-delete-btn"]'),
          null,
          'switching to text tool must clear selectedPageImage floating delete button',
        )
        assert.equal(
          host.querySelector('[data-testid="pdf-page-image-replace-btn"]'),
          null,
          'switching to text tool must clear selectedPageImage floating replace button',
        )
        assert.equal(imageNode.style.pointerEvents, 'none', 'embedded image node must set pointerEvents=none in text tool')
        assert.equal(imageNode.tabIndex, -1, 'embedded image node must set tabIndex=-1 in text tool')
        assert.equal(paragraphNode.style.pointerEvents, 'none', 'body paragraph node must set pointerEvents=none in text tool')
        assert.equal(paragraphNode.tabIndex, -1, 'body paragraph node must set tabIndex=-1 in text tool')

        // Scenario 2a: Clicking over embedded image in text tool creates a text box.
        const beforeImageClick = worker.requests.length
        await act(async () => {
          imageNode.dispatchEvent(new dom.window.MouseEvent('pointerdown', {
            bubbles: true,
            cancelable: true,
            button: 0,
            clientX: 150,
            clientY: 150,
          }))
        })
        await flushUi(act, 6)
        assert.equal(
          worker.requests.slice(beforeImageClick).some((r) => r.type === 'upsertText'),
          true,
          'clicking embedded image in text tool mode must emit upsertText',
        )
        assert.equal(
          host.querySelector('[data-testid="pdf-page-image-delete-btn"]'),
          null,
          'clicking embedded image in text tool mode must not select the image',
        )

        // Scenario 2b: Clicking over body paragraph in text tool creates a text box
        // and does NOT start body paragraph inline editing.
        const beforeParaClick = worker.requests.length
        await act(async () => {
          paragraphNode.dispatchEvent(new dom.window.MouseEvent('pointerdown', {
            bubbles: true,
            cancelable: true,
            button: 0,
            clientX: 200,
            clientY: 400,
          }))
          paragraphNode.click()
        })
        await flushUi(act, 6)
        assert.equal(
          worker.requests.slice(beforeParaClick).some((r) => r.type === 'upsertText'),
          true,
          'clicking body paragraph in text tool mode must emit upsertText',
        )
        assert.equal(
          host.querySelector('[data-pdf-body-draft="true"]'),
          null,
          'clicking body paragraph in text tool mode must not start body paragraph draft editing',
        )

        // Scenario 4: Under currentTool === 'text', clicking an existing [data-annot-id]
        // annotation selects it without creating a new overlapping text box.
        const existingBox = host.querySelector(`[data-annot-id="${EXISTING_ANNOT_ID}"]`) as HTMLElement | null
        assert.ok(existingBox, 'existing committed annotation should exist')
        const beforeExistingClick = worker.requests.length
        await act(async () => {
          existingBox.dispatchEvent(new dom.window.MouseEvent('pointerdown', {
            bubbles: true,
            cancelable: true,
            button: 0,
            clientX: 120,
            clientY: 630,
          }))
          dom.window.dispatchEvent(new dom.window.MouseEvent('pointerup', { bubbles: true }))
        })
        await flushUi(act, 6)
        assert.equal(
          worker.requests.slice(beforeExistingClick).some((r) => r.type === 'upsertText'),
          false,
          'clicking existing [data-annot-id] in text tool mode must not create a new text annotation',
        )
        assert.equal(
          existingBox.className.includes('ring-2'),
          true,
          'clicking existing [data-annot-id] in text tool mode must select that annotation',
        )

        // Scenario 3: Toggle text tool off (currentTool === null) and verify
        // body paragraph editing and embedded image select/replace/delete are restored.
        await act(async () => {
          textToolBtn.click()
        })
        await flushUi(act, 4)

        assert.equal(imageNode.style.pointerEvents, 'auto', 'embedded image pointerEvents must restore to auto after leaving text tool')
        assert.equal(imageNode.tabIndex, 0, 'embedded image tabIndex must restore to 0 after leaving text tool')
        assert.equal(paragraphNode.style.pointerEvents, 'auto', 'body paragraph pointerEvents must restore to auto after leaving text tool')
        assert.equal(paragraphNode.tabIndex, 0, 'body paragraph tabIndex must restore to 0 after leaving text tool')

        // 3a: Clicking body paragraph starts inline body paragraph draft editing.
        await act(async () => {
          paragraphNode.dispatchEvent(new dom.window.MouseEvent('pointerdown', {
            bubbles: true,
            cancelable: true,
            button: 0,
            clientX: 200,
            clientY: 400,
          }))
          paragraphNode.click()
        })
        await flushUi(act, 6)
        assert.ok(
          host.querySelector('[data-pdf-body-draft="true"]'),
          'clicking body paragraph after leaving text tool must start body paragraph editing',
        )

        // 3b: Selecting embedded image works, replace button triggers file input,
        // and delete button emits deletePageImage.
        await act(async () => {
          imageNode.dispatchEvent(new dom.window.MouseEvent('pointerdown', {
            bubbles: true,
            cancelable: true,
            button: 0,
            clientX: 120,
            clientY: 140,
          }))
        })
        await flushUi(act, 4)

        const replaceBtn = host.querySelector('[data-testid="pdf-page-image-replace-btn"]') as HTMLButtonElement | null
        const deleteBtn = host.querySelector('[data-testid="pdf-page-image-delete-btn"]') as HTMLButtonElement | null
        assert.ok(replaceBtn, 'floating replace button should appear when image is selected in non-text mode')
        assert.ok(deleteBtn, 'floating delete button should appear when image is selected in non-text mode')

        const replaceInput = host.querySelector('[data-testid="pdf-replace-image-input"]') as HTMLInputElement | null
        assert.ok(replaceInput, 'replace image file input should exist')
        let replaceInputClicked = false
        replaceInput.click = () => { replaceInputClicked = true }
        await act(async () => {
          replaceBtn.click()
        })
        assert.equal(replaceInputClicked, true, 'clicking replace button in non-text mode should trigger replace file input')

        const beforeDeleteImage = worker.requests.length
        await act(async () => {
          deleteBtn.click()
        })
        await flushUi(act, 8)
        assert.equal(
          worker.requests.slice(beforeDeleteImage).some((r) => r.type === 'deletePageImage'),
          true,
          'clicking delete button on selected embedded image must emit deletePageImage',
        )
      },
    )

    console.log('PDF text tool layer passthrough regression tests passed')
  } finally {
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

run().catch((error) => {
  console.error(error)
  process.exit(1)
})
