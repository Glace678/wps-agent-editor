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

const COMMITTED_ID = '22222222-2222-4222-8222-222222222222'
const INITIAL_ANNOTATION: PdfTextAnnotationRecord = {
  id: COMMITTED_ID,
  type: 'text',
  pageIndex: 0,
  rect: { x: 0.1, y: 0.15, width: 0.5, height: 0.12 },
  text: 'Initial annotation',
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
            height: Math.max(1, Math.round((w * 4) / 3)),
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
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div><textarea id="external-chat"></textarea></body></html>', {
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
    localStorage: dom.window.localStorage,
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
    CustomEvent: dom.window.CustomEvent,
    getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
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
  const { act, createElement, useCallback, useRef } = await import('react')
  const { createRoot } = await import('react-dom/client')
  const { invokeOfficeAction, useGlobalOfficeShortcutListener } = await import('../src/lib/office-shortcuts')
  const shortcutsModulePath = '../src/lightweight-office/document-shortcuts'
  const { useBinaryDocShortcuts } = await import(shortcutsModulePath)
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
  desktopApi.files.registerGrant({ path: '/mock/menu-undo-redo.pdf', grantId: 'mock-menu-undo-grant' })

  let ready = false
  function Harness({ showPdf, kind }: { showPdf: boolean; kind: 'pdf' | 'word' }) {
    const saveRef = useRef<(() => Promise<void>) | null>(null)
    const printRef = useRef<(() => void) | null>(null)
    const undoRef = useRef<(() => boolean) | null>(null)
    const redoRef = useRef<(() => boolean) | null>(null)

    const onRegisterSave = useCallback((fn: (() => Promise<void>) | null) => {
      saveRef.current = fn
    }, [])
    const onRegisterUndo = useCallback((fn: (() => boolean) | null) => {
      undoRef.current = fn
    }, [])
    const onRegisterRedo = useCallback((fn: (() => boolean) | null) => {
      redoRef.current = fn
    }, [])

    useGlobalOfficeShortcutListener(true)
    useBinaryDocShortcuts(
      kind,
      saveRef,
      undefined,
      printRef,
      kind === 'pdf' ? undoRef : undefined,
      kind === 'pdf' ? redoRef : undefined,
    )

    if (!showPdf) return createElement('div', { 'data-testid': 'non-pdf-view' })
    return createElement(PdfViewer, {
      filePath: '/mock/menu-undo-redo.pdf',
      onReady: () => { ready = true },
      onDirty: () => {},
      onSaveSuccess: () => {},
      onRegisterSave,
      onRegisterUndo,
      onRegisterRedo,
    })
  }

  const host = dom.window.document.getElementById('root')!
  const root = createRoot(host)
  try {
    await act(async () => {
      root.render(createElement(Harness, { showPdf: true, kind: 'pdf' }))
    })
    await flushUi(act, 10)
    assert.equal(ready, true, 'PdfViewer should open the mock PDF')

    const worker = MockPdfWorker.latest!
    assert.ok(worker, 'MockPdfWorker should be instantiated')

    // 1. View Mode (editMode off): invokeOfficeAction('undo' | 'redo') must return false.
    const reqBeforeViewUndo = worker.requests.length
    assert.equal(invokeOfficeAction('undo'), false, 'undo must return false when Edit Mode is off')
    assert.equal(invokeOfficeAction('redo'), false, 'redo must return false when Edit Mode is off')
    await flushUi(act, 4)
    const viewModeReqs = worker.requests.slice(reqBeforeViewUndo).map((r) => r.type)
    assert.equal(viewModeReqs.includes('undo'), false, 'View Mode undo must not send worker undo')
    assert.equal(viewModeReqs.includes('redo'), false, 'View Mode redo must not send worker redo')

    // Enter Edit Mode.
    const editToggle = host.querySelector('[data-testid="pdf-edit-mode"]') as HTMLButtonElement | null
    assert.ok(editToggle, 'edit mode toggle button should exist')
    await act(async () => {
      editToggle.click()
    })
    await flushUi(act, 4)

    const annotBox = host.querySelector(`[data-annot-id="${COMMITTED_ID}"]`) as HTMLElement
    const textEl = annotBox.querySelector('.pdf-annot-text') as HTMLElement
    assert.equal(textEl.textContent, 'Initial annotation')

    // Commit Edit V1.
    await act(async () => {
      annotBox.dispatchEvent(new dom.window.MouseEvent('dblclick', { bubbles: true }))
    })
    await act(async () => {
      textEl.textContent = 'Edit V1'
      textEl.dispatchEvent(new dom.window.Event('input', { bubbles: true }))
      textEl.blur()
    })
    await flushUi(act, 6)
    assert.equal(textEl.textContent, 'Edit V1')

    // Start Edit V2 inside live .pdf-annot-text without blurring.
    await act(async () => {
      annotBox.dispatchEvent(new dom.window.MouseEvent('dblclick', { bubbles: true }))
    })
    assert.equal(textEl.isContentEditable, true)
    assert.equal(dom.window.document.activeElement, textEl)
    await act(async () => {
      textEl.textContent = 'Edit V2'
      textEl.dispatchEvent(new dom.window.Event('input', { bubbles: true }))
    })

    // 2. Edit menu Undo while typing in .pdf-annot-text must flush draft, blur, undo, and sync DOM.
    const reqBeforeMenuUndo = worker.requests.length
    let undoHandled = false
    await act(async () => {
      undoHandled = invokeOfficeAction('undo')
    })
    await flushUi(act, 8)

    assert.equal(undoHandled, true, 'invokeOfficeAction("undo") must return true in Edit Mode')
    assert.equal(textEl.isContentEditable, false, 'menu undo must blur active .pdf-annot-text editor')
    const menuUndoSlice = worker.requests.slice(reqBeforeMenuUndo).map((r) => r.type)
    const upsertIdx = menuUndoSlice.indexOf('upsertText')
    const undoIdx = menuUndoSlice.indexOf('undo')
    assert.ok(
      upsertIdx >= 0 && undoIdx > upsertIdx,
      `expected upsertText before undo in FIFO order, got: ${JSON.stringify(menuUndoSlice)}`,
    )
    assert.equal(textEl.textContent, 'Edit V1', 'DOM text must sync to undone "Edit V1"')

    // 3. Edit menu Redo must trigger worker redo and restore "Edit V2".
    const reqBeforeMenuRedo = worker.requests.length
    let redoHandled = false
    await act(async () => {
      redoHandled = invokeOfficeAction('redo')
    })
    await flushUi(act, 8)

    assert.equal(redoHandled, true, 'invokeOfficeAction("redo") must return true in Edit Mode')
    const menuRedoSlice = worker.requests.slice(reqBeforeMenuRedo).map((r) => r.type)
    assert.ok(menuRedoSlice.includes('redo'), `expected redo worker request, got: ${JSON.stringify(menuRedoSlice)}`)
    assert.equal(textEl.textContent, 'Edit V2', 'DOM text must sync to redone "Edit V2"')

    // 4. Focus inside a non-PDF editable input (external textarea & toolbar page input) must return false.
    const externalChat = dom.window.document.getElementById('external-chat') as HTMLTextAreaElement
    externalChat.focus()
    assert.equal(dom.window.document.activeElement, externalChat)
    const reqBeforeExternalUndo = worker.requests.length
    assert.equal(invokeOfficeAction('undo'), false, 'undo must return false when external textarea is focused')
    assert.equal(invokeOfficeAction('redo'), false, 'redo must return false when external textarea is focused')
    await flushUi(act, 4)
    assert.equal(worker.requests.length, reqBeforeExternalUndo, 'external textarea focus must not queue PDF history requests')

    const toolbarInput = host.querySelector('input') as HTMLInputElement | null
    assert.ok(toolbarInput, 'PDF toolbar should contain an input element (e.g., page input)')
    await act(async () => {
      toolbarInput.focus()
    })
    assert.equal(dom.window.document.activeElement, toolbarInput)
    const reqBeforeToolbarInput = worker.requests.length
    assert.equal(invokeOfficeAction('undo'), false, 'undo must return false when PDF toolbar input is focused')
    assert.equal(invokeOfficeAction('redo'), false, 'redo must return false when PDF toolbar input is focused')
    await flushUi(act, 4)
    assert.equal(worker.requests.length, reqBeforeToolbarInput, 'PDF toolbar input focus must not queue PDF history requests')
    await act(async () => {
      toolbarInput.blur()
    })

    // 5. Keyboard Ctrl+Z / Ctrl+Y with both global shortcut listener and usePdfEditShortcuts must fire ONCE.
    const reqBeforeKeyUndo = worker.requests.length
    await act(async () => {
      dom.window.dispatchEvent(new dom.window.KeyboardEvent('keydown', {
        key: 'z',
        code: 'KeyZ',
        ctrlKey: true,
        bubbles: true,
        cancelable: true,
      }))
    })
    await flushUi(act, 8)
    const keyUndoCount = worker.requests.slice(reqBeforeKeyUndo).filter((r) => r.type === 'undo').length
    assert.equal(keyUndoCount, 1, `Ctrl+Z must trigger exactly 1 undo request, got ${keyUndoCount}`)
    assert.equal(textEl.textContent, 'Edit V1', 'Ctrl+Z should undo once from Edit V2 to Edit V1')

    const reqBeforeKeyRedo = worker.requests.length
    await act(async () => {
      dom.window.dispatchEvent(new dom.window.KeyboardEvent('keydown', {
        key: 'y',
        code: 'KeyY',
        ctrlKey: true,
        bubbles: true,
        cancelable: true,
      }))
    })
    await flushUi(act, 8)
    const keyRedoCount = worker.requests.slice(reqBeforeKeyRedo).filter((r) => r.type === 'redo').length
    assert.equal(keyRedoCount, 1, `Ctrl+Y must trigger exactly 1 redo request, got ${keyRedoCount}`)
    assert.equal(textEl.textContent, 'Edit V2', 'Ctrl+Y should redo once from Edit V1 to Edit V2')

    // 6. Exiting Edit Mode makes invokeOfficeAction return false again.
    await act(async () => {
      editToggle.click()
    })
    await flushUi(act, 4)
    assert.equal(invokeOfficeAction('undo'), false, 'undo must return false after exiting Edit Mode')
    assert.equal(invokeOfficeAction('redo'), false, 'redo must return false after exiting Edit Mode')

    // Re-enter Edit Mode then unmount PdfViewer: cleanup must clear undo/redo refs.
    await act(async () => {
      editToggle.click()
    })
    await flushUi(act, 4)
    await act(async () => {
      root.render(createElement(Harness, { showPdf: false, kind: 'pdf' }))
    })
    await flushUi(act, 4)
    const reqBeforeUnmounted = worker.requests.length
    assert.equal(invokeOfficeAction('undo'), false, 'undo must return false after PdfViewer unmounts')
    assert.equal(invokeOfficeAction('redo'), false, 'redo must return false after PdfViewer unmounts')
    assert.equal(worker.requests.length, reqBeforeUnmounted, 'unmounted PdfViewer must not receive worker requests')

    // 7. Non-PDF binary editor (word) without undo/redo refs continues returning false.
    await act(async () => {
      root.render(createElement(Harness, { showPdf: false, kind: 'word' }))
    })
    await flushUi(act, 2)
    assert.equal(invokeOfficeAction('undo'), false, 'word binary shortcut handler must return false for undo')
    assert.equal(invokeOfficeAction('redo'), false, 'word binary shortcut handler must return false for redo')

    console.log('PDF edit menu undo/redo shortcut bridge regression tests passed')
  } finally {
    await act(async () => {
      root.unmount()
    })
    desktopApi.files.forgetGrant('/mock/menu-undo-redo.pdf')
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
