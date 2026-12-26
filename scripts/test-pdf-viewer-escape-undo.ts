import assert from 'node:assert/strict'
import { JSDOM } from 'jsdom'
import type {
  PdfAnnotationRecord,
  PdfMutationResult,
  PdfOpenResult,
  PdfTextAnnotationRecord,
  PdfWorkerRequest,
} from '../src/lightweight-office/pdf/mupdf-protocol'

const VALID_PNG = Uint8Array.from([
  137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82,
  0, 0, 0, 1, 0, 0, 0, 1, 8, 2, 0, 0, 0, 144, 119, 83, 222,
  0, 0, 0, 12, 73, 68, 65, 84, 8, 215, 99, 248, 207, 192, 0, 0, 3, 1, 1, 0, 24, 221, 141, 176,
  0, 0, 0, 0, 73, 69, 78, 68, 174, 66, 96, 130,
])

const COMMITTED_ID = '11111111-1111-4111-8111-111111111111'
const INITIAL_ANNOTATION: PdfTextAnnotationRecord = {
  id: COMMITTED_ID,
  type: 'text',
  pageIndex: 0,
  rect: { x: 0.1, y: 0.15, width: 0.5, height: 0.12 },
  text: 'Committed original text',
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

function cloneAnnotations(list: PdfAnnotationRecord[]): PdfAnnotationRecord[] {
  return structuredClone(list)
}

class MockPdfWorker extends EventTarget {
  static latest: MockPdfWorker | undefined
  readonly requests: PdfWorkerRequest[] = []
  private history: PdfAnnotationRecord[][] = [cloneAnnotations([INITIAL_ANNOTATION])]
  private historyIndex = 0

  constructor() {
    super()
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
          const opened: PdfOpenResult = {
            ...this.mutationResult(),
            encrypted: false,
            hasSignatures: false,
            canAnnotate: true,
            needsPassword: false,
            pages: [{ index: 0, width: 300, height: 400 }],
          }
          result = opened
          break
        }
        case 'render': {
          const w = Math.max(1, Math.round(req.targetWidth))
          result = {
            pageIndex: req.pageIndex,
            width: w,
            height: Math.max(1, Math.round(w * 4 / 3)),
            png: VALID_PNG.buffer.slice(0),
          }
          break
        }
        case 'loadTextLayer':
          result = { pageIndex: req.pageIndex, lines: [], paragraphs: [], images: [] }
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
        case 'undo': {
          if (this.historyIndex > 0) this.historyIndex -= 1
          result = this.mutationResult()
          break
        }
        case 'redo': {
          if (this.historyIndex < this.history.length - 1) this.historyIndex += 1
          result = this.mutationResult()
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

async function run(): Promise<void> {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
    url: 'http://localhost/',
    pretendToBeVisual: true,
  })

  // Polyfill JSDOM gaps for contentEditable / focus / ResizeObserver / IntersectionObserver / URL.createObjectURL.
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
        return { exists: true, size: pdfBytes.byteLength, modifiedAt: 1_700_000_000_000, createdAt: 1_700_000_000_000, extension: 'pdf' } as T
      }
      if (command === 'documents_list_fonts') return [] as T
      return null as T
    },
  })
  desktopApi.files.registerGrant({ path: '/mock/escape-undo.pdf', grantId: 'mock-pdf-grant' })

  const host = dom.window.document.getElementById('root')!
  const root = createRoot(host)
  try {
    let ready = false
    await act(async () => {
      root.render(createElement(PdfViewer, {
        filePath: '/mock/escape-undo.pdf',
        onReady: () => { ready = true },
        onDirty: () => {},
        onSaveSuccess: () => {},
        onRegisterSave: () => {},
      }))
    })
    await flushUi(act, 10)
    assert.equal(ready, true, 'PdfViewer should open the mock PDF')

    const worker = MockPdfWorker.latest!
    assert.ok(worker, 'MockPdfWorker should be instantiated')

    // Enter edit mode via toolbar toggle.
    const editToggle = host.querySelector('[data-testid="pdf-edit-mode"]') as HTMLButtonElement | null
    assert.ok(editToggle, 'edit mode toggle button should exist')
    await act(async () => {
      editToggle.click()
    })
    await flushUi(act, 4)

    // -----------------------------------------------------------------------
    // Case 1: Escape on a cleared committed text annotation restores text
    //         and must NOT delete the annotation.
    // -----------------------------------------------------------------------
    const annotBox = host.querySelector(`[data-annot-id="${COMMITTED_ID}"]`) as HTMLElement
    const textEl = annotBox.querySelector('.pdf-annot-text') as HTMLElement
    assert.equal(textEl.textContent, 'Committed original text')

    // Double-click to enter inline editing.
    await act(async () => {
      annotBox.dispatchEvent(new dom.window.MouseEvent('dblclick', { bubbles: true }))
    })
    assert.equal(textEl.isContentEditable, true, 'double-click should enable contentEditable')

    // Clear all text and press Escape.
    const reqCountBeforeEscape = worker.requests.length
    await act(async () => {
      textEl.textContent = ''
      textEl.dispatchEvent(new dom.window.Event('input', { bubbles: true }))
      textEl.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    })
    await flushUi(act, 6)

    const escapeRequests = worker.requests.slice(reqCountBeforeEscape)
    assert.equal(
      escapeRequests.some((r) => r.type === 'deleteAnnotation'),
      false,
      'pressing Escape on a cleared committed annotation must not queue deleteAnnotation',
    )
    assert.equal(textEl.isContentEditable, false, 'Escape should exit contentEditable')
    assert.equal(
      textEl.textContent,
      'Committed original text',
      'Escape should restore original annotation.text in the DOM',
    )
    assert.ok(
      host.querySelector(`[data-annot-id="${COMMITTED_ID}"]`),
      'committed annotation must still exist in the DOM after Escape',
    )

    // -----------------------------------------------------------------------
    // Case 2: Escape on a fresh placeholder annotation still deletes it.
    // -----------------------------------------------------------------------
    const textToolBtn = host.querySelector('[data-testid="pdf-tool-text"]') as HTMLButtonElement | null
    assert.ok(textToolBtn, 'text tool button should exist')
    await act(async () => {
      textToolBtn.click()
    })
    const editPage = host.querySelector('[data-edit-page="0"]') as HTMLElement | null
    assert.ok(editPage, 'edit page overlay should exist')
    editPage.getBoundingClientRect = () => ({
      left: 0, top: 0, width: 300, height: 400, right: 300, bottom: 400, x: 0, y: 0, toJSON: () => ({}),
    })
    await act(async () => {
      editPage.dispatchEvent(new dom.window.MouseEvent('pointerdown', {
        bubbles: true,
        clientX: 120,
        clientY: 200,
      }))
    })
    await flushUi(act, 6)

    const freshBox = (Array.from(host.querySelectorAll('[data-annot-id]')) as HTMLElement[])
      .find((el) => el.getAttribute('data-annot-id') !== COMMITTED_ID)
    assert.ok(freshBox, 'fresh placeholder text annotation should be created')
    const freshId = freshBox.getAttribute('data-annot-id')!
    const freshTextEl = freshBox.querySelector('.pdf-annot-text') as HTMLElement
    assert.equal(freshTextEl.isContentEditable, true, 'fresh placeholder should be focused for editing')

    const reqCountBeforeFreshEsc = worker.requests.length
    await act(async () => {
      freshTextEl.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    })
    await flushUi(act, 6)

    const freshEscRequests = worker.requests.slice(reqCountBeforeFreshEsc)
    assert.equal(
      freshEscRequests.some((r) => r.type === 'deleteAnnotation' && r.annotationId === freshId),
      true,
      'pressing Escape on an unchanged fresh placeholder must delete it',
    )
    assert.equal(
      host.querySelector(`[data-annot-id="${freshId}"]`),
      null,
      'fresh placeholder should be removed from DOM after Escape',
    )

    // -----------------------------------------------------------------------
    // Case 3: Toolbar Undo while .pdf-annot-text holds focus must blur the
    //         editor, commit the pending edit in FIFO order before undo, and
    //         sync the undone text into the DOM.
    // -----------------------------------------------------------------------
    const committedBox = host.querySelector(`[data-annot-id="${COMMITTED_ID}"]`) as HTMLElement
    const committedTextEl = committedBox.querySelector('.pdf-annot-text') as HTMLElement

    // First commit one edit ("Edit V1") so canUndo is true before we start editing "Edit V2".
    await act(async () => {
      committedBox.dispatchEvent(new dom.window.MouseEvent('dblclick', { bubbles: true }))
    })
    await act(async () => {
      committedTextEl.textContent = 'Edit V1'
      committedTextEl.dispatchEvent(new dom.window.Event('input', { bubbles: true }))
      committedTextEl.blur()
    })
    await flushUi(act, 6)
    assert.equal(committedTextEl.textContent, 'Edit V1')

    // Now re-enter edit mode on the committed annotation and type "Edit V2" WITHOUT blurring.
    await act(async () => {
      committedBox.dispatchEvent(new dom.window.MouseEvent('dblclick', { bubbles: true }))
    })
    assert.equal(committedTextEl.isContentEditable, true)
    assert.equal(dom.window.document.activeElement, committedTextEl)
    await act(async () => {
      committedTextEl.textContent = 'Edit V2'
      committedTextEl.dispatchEvent(new dom.window.Event('input', { bubbles: true }))
    })

    // Simulate clicking toolbar Undo (mousedown calls preventDefault so focus stays in textEl).
    const undoBtn = host.querySelector('[data-testid="pdf-edit-undo"]') as HTMLButtonElement | null
    assert.ok(undoBtn, 'toolbar undo button should exist')
    const reqCountBeforeUndo = worker.requests.length
    await act(async () => {
      undoBtn.dispatchEvent(new dom.window.MouseEvent('mousedown', { bubbles: true, cancelable: true }))
      undoBtn.click()
    })
    await flushUi(act, 8)

    assert.equal(
      committedTextEl.isContentEditable,
      false,
      'toolbar undo must blur the active .pdf-annot-text editor and exit contentEditable',
    )
    const undoSlice = worker.requests.slice(reqCountBeforeUndo).map((r) => r.type)
    const upsertIdx = undoSlice.indexOf('upsertText')
    const undoIdx = undoSlice.indexOf('undo')
    assert.ok(upsertIdx >= 0 && undoIdx > upsertIdx, `expected upsertText before undo in FIFO order, got: ${JSON.stringify(undoSlice)}`)
    assert.equal(
      committedTextEl.textContent,
      'Edit V1',
      'DOM text must sync to the undone text ("Edit V1") instead of keeping stale "Edit V2"',
    )

    // -----------------------------------------------------------------------
    // Case 4: Toolbar Redo while .pdf-annot-text holds focus must blur the
    //         editor, exit contentEditable, and sync the redone text into DOM.
    // -----------------------------------------------------------------------
    await act(async () => {
      committedBox.dispatchEvent(new dom.window.MouseEvent('dblclick', { bubbles: true }))
    })
    assert.equal(committedTextEl.isContentEditable, true)
    assert.equal(dom.window.document.activeElement, committedTextEl)

    const redoBtn = host.querySelector('[data-testid="pdf-edit-redo"]') as HTMLButtonElement | null
    assert.ok(redoBtn, 'toolbar redo button should exist')
    const reqCountBeforeRedo = worker.requests.length
    await act(async () => {
      redoBtn.dispatchEvent(new dom.window.MouseEvent('mousedown', { bubbles: true, cancelable: true }))
      redoBtn.click()
    })
    await flushUi(act, 8)

    assert.equal(
      committedTextEl.isContentEditable,
      false,
      'toolbar redo must blur the active .pdf-annot-text editor and exit contentEditable',
    )
    const redoSlice = worker.requests.slice(reqCountBeforeRedo).map((r) => r.type)
    assert.ok(redoSlice.includes('redo'), `expected redo worker request, got: ${JSON.stringify(redoSlice)}`)
    assert.equal(
      committedTextEl.textContent,
      'Edit V2',
      'DOM text must sync to the redone text ("Edit V2")',
    )

    // -----------------------------------------------------------------------
    // Case 5: Normal blur (not Escape) on a cleared committed annotation still
    //         deletes the annotation.
    // -----------------------------------------------------------------------
    await act(async () => {
      committedBox.dispatchEvent(new dom.window.MouseEvent('dblclick', { bubbles: true }))
    })
    const reqCountBeforeClearBlur = worker.requests.length
    await act(async () => {
      committedTextEl.textContent = ''
      committedTextEl.dispatchEvent(new dom.window.Event('input', { bubbles: true }))
      committedTextEl.blur()
    })
    await flushUi(act, 6)

    const clearBlurRequests = worker.requests.slice(reqCountBeforeClearBlur)
    assert.equal(
      clearBlurRequests.some((r) => r.type === 'deleteAnnotation' && r.annotationId === COMMITTED_ID),
      true,
      'normal blur after clearing a committed annotation must still delete it',
    )

    console.log('PDF viewer Escape & toolbar undo/redo regression tests passed')
  } finally {
    await act(async () => {
      root.unmount()
    })
    desktopApi.files.forgetGrant('/mock/escape-undo.pdf')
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
