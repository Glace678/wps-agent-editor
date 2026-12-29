import assert from 'node:assert/strict'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { JSDOM } from 'jsdom'
import type {
  PdfMutationResult,
  PdfOpenResult,
  PdfWorkerRequest,
} from '../src/lightweight-office/pdf/mupdf-protocol'

const TOTAL_PAGES = 6
const FULL_EXTRACTED_TEXT = Array.from(
  { length: TOTAL_PAGES },
  (_, idx) => `Page ${idx + 1} extracted body text`,
).join('\n\n')

class MockPdfWorker extends EventTarget {
  static latest: MockPdfWorker | undefined
  readonly requests: PdfWorkerRequest[] = []

  constructor() {
    super()
    MockPdfWorker.latest = this
  }

  private emptyMutation(): PdfMutationResult {
    return {
      annotations: [],
      canUndo: false,
      canRedo: false,
      dirty: false,
    }
  }

  postMessage(request: PdfWorkerRequest): void {
    const req = structuredClone(request)
    this.requests.push(req)
    queueMicrotask(() => {
      let result: unknown
      switch (req.type) {
        case 'open': {
          const opened: PdfOpenResult = {
            ...this.emptyMutation(),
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
                y: 0.08,
                width: 0.6,
                height: 0.04,
              },
              {
                text: `Page ${req.pageIndex + 1} Line 2`,
                x: 0.08,
                y: 0.16,
                width: 0.6,
                height: 0.04,
              },
            ],
            paragraphs: [],
            images: [],
          }
          break
        case 'extractText':
          result = FULL_EXTRACTED_TEXT
          break
        case 'loadOutline':
        case 'loadPageLinks':
          result = []
          break
        default:
          result = this.emptyMutation()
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

function makeRect(top: number, height: number, width = 600): DOMRect {
  return {
    x: 0,
    y: top,
    left: 0,
    top,
    right: width,
    bottom: top + height,
    width,
    height,
    toJSON: () => ({}),
  } as DOMRect
}

async function run(): Promise<void> {
  const dom = new JSDOM(
    '<!doctype html><html><body><div id="chrome" data-testid="app-chrome">App Toolbar Chrome</div><div role="menubar"><button type="button" role="menuitem" data-testid="menu-copy-btn">Copy</button></div><div id="root"></div></body></html>',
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
  const origFocus = dom.window.HTMLElement.prototype.focus
  dom.window.HTMLElement.prototype.focus = function focusWithContentEditable(options?: FocusOptions) {
    if (this.isContentEditable && !this.hasAttribute('tabindex')) {
      this.setAttribute('tabindex', '-1')
    }
    return origFocus.call(this, options)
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
  const execCommandCalls: string[] = []
  Object.defineProperty(dom.window.document, 'execCommand', {
    configurable: true,
    writable: true,
    value: (command: string) => {
      execCommandCalls.push(command)
      return true
    },
  })
  const copiedTexts: string[] = []
  Object.defineProperty(dom.window.navigator, 'clipboard', {
    configurable: true,
    value: {
      writeText: async (text: string) => {
        copiedTexts.push(text)
      },
      readText: async () => copiedTexts[copiedTexts.length - 1] ?? '',
    },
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
  const { act, createElement, useCallback, useRef } = await import('react')
  const { createRoot } = await import('react-dom/client')
  const viewerModulePath = '../src/lightweight-office/editors/PdfViewer'
  const shortcutsModulePath = '../src/lightweight-office/document-shortcuts'
  const officeShortcutsModulePath = '../src/lib/office-shortcuts'
  const {
    PdfViewer,
    MAX_PINNED_SELECTION_PAGES,
    clampPinnedSelectionSpan,
    computeMountedPdfPages,
  } = await import(viewerModulePath)
  const { useBinaryDocShortcuts } = await import(shortcutsModulePath)
  const { invokeOfficeAction, useGlobalOfficeShortcutListener } = await import(officeShortcutsModulePath)

  // 1. Unit tests for selection span clamping & mounted-page pinning
  assert.equal(MAX_PINNED_SELECTION_PAGES, 30, 'MAX_PINNED_SELECTION_PAGES should be bounded to 30')
  assert.deepEqual(
    clampPinnedSelectionSpan(0, 2, 10),
    { minPage: 0, maxPage: 2 },
    '3-page drag should pin pages 0..2',
  )
  assert.deepEqual(
    clampPinnedSelectionSpan(0, 120, 500),
    { minPage: 0, maxPage: 29 },
    'extreme forward drag across 500 pages should cap pinned pages at 30 while preserving anchor page 0',
  )
  assert.deepEqual(
    clampPinnedSelectionSpan(200, 10, 500),
    { minPage: 171, maxPage: 200 },
    'extreme backward drag across 500 pages should cap pinned pages at 30 while preserving anchor page 200',
  )
  assert.equal(clampPinnedSelectionSpan(null, null, 50), null, 'outside-PDF selection should return null span')

  const idleMounted = computeMountedPdfPages([5], [5, 4, 3], 10)
  assert.equal(idleMounted.has(0), false, 'idle virtualization should not mount page 0 while viewing page 6')
  const pinnedMounted = computeMountedPdfPages([5], [5, 4, 3], 10, 2, { minPage: 0, maxPage: 2 })
  assert.equal(pinnedMounted.has(0), true, 'pinned selection span should keep anchor page 0 mounted')
  assert.equal(pinnedMounted.has(1), true, 'pinned selection span should keep intermediate page 1 mounted')
  assert.equal(pinnedMounted.has(2), true, 'pinned selection span should keep end page 2 mounted')
  assert.equal(pinnedMounted.has(5), true, 'current visible page should also stay mounted')

  // 2. Mounted PdfViewer + useBinaryDocShortcuts tests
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
  desktopApi.files.registerGrant({ path: '/mock/multipage.pdf', grantId: 'mock-multipage-grant' })

  const host = dom.window.document.getElementById('root')!
  const root = createRoot(host)
  let ready = false

  function PdfHarness({ kind = 'pdf' }: { kind?: 'pdf' | 'word' | 'excel' }) {
    const saveRef = useRef<(() => Promise<void>) | null>(null)
    const selectAllRef = useRef<(() => boolean) | null>(null)
    const copyRef = useRef<(() => boolean) | null>(null)
    const onRegisterSelectAll = useCallback((fn: (() => boolean) | null) => {
      selectAllRef.current = fn
    }, [])
    const onRegisterCopy = useCallback((fn: (() => boolean) | null) => {
      copyRef.current = fn
    }, [])
    useGlobalOfficeShortcutListener(true)
    useBinaryDocShortcuts(
      kind,
      saveRef,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      selectAllRef,
      copyRef,
    )
    return createElement(PdfViewer, {
      filePath: '/mock/multipage.pdf',
      onReady: () => { ready = true },
      onDirty: () => {},
      onSaveSuccess: () => {},
      onRegisterSave: () => {},
      onRegisterSelectAll,
      onRegisterCopy,
    })
  }

  try {
    await act(async () => {
      root.render(createElement(PdfHarness, { kind: 'pdf' }))
    })
    await flushUi(act, 12)
    assert.equal(ready, true, 'PdfViewer should open the 6-page mock PDF')

    const scroller = host.querySelector('[data-pdf-scroll-container]') as HTMLDivElement | null
    assert.ok(scroller, 'PDF scroll container should exist')

    // Provide realistic layout geometry for virtualization & >1200px scroll testing.
    const PAGE_HEIGHT = 800
    const PAGE_GAP = 16
    let currentScrollTop = 0
    Object.defineProperty(scroller, 'clientWidth', { configurable: true, value: 640 })
    Object.defineProperty(scroller, 'clientHeight', { configurable: true, value: 600 })
    Object.defineProperty(scroller, 'scrollHeight', {
      configurable: true,
      value: 16 + TOTAL_PAGES * (PAGE_HEIGHT + PAGE_GAP),
    })
    Object.defineProperty(scroller, 'scrollTop', {
      configurable: true,
      get: () => currentScrollTop,
      set: (value: number) => { currentScrollTop = value },
    })
    scroller.getBoundingClientRect = () => makeRect(0, 600, 640)

    const wirePageRects = () => {
      scroller.querySelectorAll('[data-page-num]').forEach((node: Element) => {
        const pageEl = node as HTMLElement
        const idx = Number(pageEl.dataset.pageNum) - 1
        const pageTop = 16 + idx * (PAGE_HEIGHT + PAGE_GAP)
        pageEl.getBoundingClientRect = () => makeRect(pageTop - currentScrollTop, PAGE_HEIGHT, 600)
      })
    }
    wirePageRects()

    // Trigger initial visibility pass at scrollTop = 0 so page 1 text layer renders.
    await act(async () => {
      scroller.dispatchEvent(new dom.window.Event('scroll'))
    })
    await flushUi(act, 10)
    wirePageRects()

    const page1Layer = host.querySelector('[data-testid="pdf-text-layer-0"]') as HTMLElement | null
    assert.ok(page1Layer, 'page 1 text layer should be mounted at scrollTop = 0')
    const page1LineContent = page1Layer.querySelector('[data-pdf-text-line-content]') as HTMLElement | null
    assert.ok(page1LineContent && page1LineContent.firstChild, 'page 1 text line should be mounted')

    // Start a non-collapsed native Selection anchored on page 1.
    const selection = dom.window.getSelection()!
    const range = dom.window.document.createRange()
    range.setStart(page1LineContent.firstChild, 0)
    range.setEnd(page1LineContent.firstChild, 6)
    selection.removeAllRanges()
    selection.addRange(range)
    await act(async () => {
      dom.window.document.dispatchEvent(new dom.window.Event('selectionchange'))
    })
    await flushUi(act, 4)

    // Scroll more than 1200 px downward (past 800 px TEXT_LAYER_BUFFER + 400 px hysteresis).
    currentScrollTop = 2600
    wirePageRects()
    await act(async () => {
      scroller.dispatchEvent(new dom.window.Event('scroll'))
    })
    await flushUi(act, 8)

    const page1LinesWhilePinned = host.querySelectorAll('[data-testid="pdf-text-layer-0"] [data-pdf-text-line]')
    assert.ok(
      page1LinesWhilePinned.length > 0,
      'anchor page [data-pdf-text-line] nodes must remain mounted after scrolling > 1200 px during active selection',
    )
    assert.equal(
      selection.anchorNode?.isConnected,
      true,
      'Selection.anchorNode must stay connected to the document while pinned',
    )
    assert.equal(
      host.querySelector('[data-pdf-page-placeholder="1"]'),
      null,
      'anchor page 1 should remain mounted instead of collapsing to a placeholder',
    )

    // Collapse the selection and verify off-buffer page 1 immediately unpins and virtualizes.
    selection.removeAllRanges()
    await act(async () => {
      dom.window.document.dispatchEvent(new dom.window.Event('selectionchange'))
    })
    await flushUi(act, 6)

    const page1LinesAfterCollapse = host.querySelectorAll('[data-testid="pdf-text-layer-0"] [data-pdf-text-line]')
    assert.equal(
      page1LinesAfterCollapse.length,
      0,
      'collapsing selection must immediately unpin off-buffer page 1 and restore 800 px TEXT_LAYER_BUFFER virtualization',
    )

    // Scroll back to top so page 1 text lines are visible for Select All assertions.
    currentScrollTop = 0
    wirePageRects()
    await act(async () => {
      scroller.dispatchEvent(new dom.window.Event('scroll'))
    })
    await flushUi(act, 8)

    // 3. Ctrl+A in PDF mode selects PDF text only and prevents default (no chrome selection).
    scroller.focus()
    execCommandCalls.length = 0
    const ctrlA = new dom.window.KeyboardEvent('keydown', {
      key: 'a',
      code: 'KeyA',
      ctrlKey: true,
      bubbles: true,
      cancelable: true,
    })
    await act(async () => {
      scroller.dispatchEvent(ctrlA)
    })
    await flushUi(act, 4)

    assert.equal(ctrlA.defaultPrevented, true, 'Ctrl+A in PDF viewer must be handled and prevent browser global select-all')
    assert.equal(execCommandCalls.length, 0, 'Ctrl+A in PDF must not invoke document.execCommand("selectAll")')
    const highlightedLines = host.querySelectorAll('[data-pdf-text-line][data-pdf-selected-all="true"]')
    assert.ok(highlightedLines.length > 0, 'mounted PDF text lines should highlight when documentSelectAllActive is true')
    assert.equal(dom.window.getSelection()?.toString() ?? '', '', 'app chrome must remain unselected after PDF Select All')

    // 4. Clicking menu chrome before menu:copy preserves documentSelectAllActive and copies full PDF text.
    const menuBtn = dom.window.document.querySelector('[data-testid="menu-copy-btn"]') as HTMLElement
    await act(async () => {
      menuBtn.dispatchEvent(new dom.window.MouseEvent('pointerdown', { bubbles: true }))
    })
    await flushUi(act, 2)
    assert.ok(
      host.querySelectorAll('[data-pdf-text-line][data-pdf-selected-all="true"]').length > 0,
      'pointerdown on menu chrome must not clear documentSelectAllActive before menu:copy executes',
    )

    copiedTexts.length = 0
    let menuCopyHandled = false
    await act(async () => {
      menuCopyHandled = invokeOfficeAction('copy', { source: 'menu' })
    })
    await flushUi(act, 6)
    assert.equal(menuCopyHandled, true, 'menu:copy while documentSelectAllActive is true must return true')
    assert.equal(
      copiedTexts[copiedTexts.length - 1],
      FULL_EXTRACTED_TEXT,
      'menu:copy after PDF Select All must copy full document text from worker extractText',
    )

    // 5. Ctrl+C while documentSelectAllActive is true also copies full document text.
    copiedTexts.length = 0
    const ctrlC = new dom.window.KeyboardEvent('keydown', {
      key: 'c',
      code: 'KeyC',
      ctrlKey: true,
      bubbles: true,
      cancelable: true,
    })
    await act(async () => {
      scroller.dispatchEvent(ctrlC)
    })
    await flushUi(act, 6)
    assert.equal(ctrlC.defaultPrevented, true, 'Ctrl+C while documentSelectAllActive is true must be handled')
    assert.equal(
      copiedTexts[copiedTexts.length - 1],
      FULL_EXTRACTED_TEXT,
      'Ctrl+C after PDF Select All must write full extracted PDF text to clipboard',
    )

    // 6. Escape clears documentSelectAllActive.
    await act(async () => {
      scroller.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
    })
    await flushUi(act, 4)
    assert.equal(
      host.querySelectorAll('[data-pdf-selected-all="true"]').length,
      0,
      'Escape must clear documentSelectAllActive',
    )

    // 7. menu:select-all returns true from useBinaryDocShortcuts without calling execCommand('selectAll').
    execCommandCalls.length = 0
    let menuSelectAllHandled = false
    await act(async () => {
      menuSelectAllHandled = invokeOfficeAction('selectAll', { source: 'menu' })
    })
    await flushUi(act, 4)
    assert.equal(menuSelectAllHandled, true, 'menu:select-all in PDF must return true from useBinaryDocShortcuts')
    assert.equal(execCommandCalls.length, 0, 'menu:select-all in PDF must not fall back to document.execCommand("selectAll")')
    assert.ok(
      host.querySelectorAll('[data-pdf-selected-all="true"]').length > 0,
      'menu:select-all must highlight mounted PDF text lines',
    )

    // 8. Non-menu pointerdown clears documentSelectAllActive.
    await act(async () => {
      scroller.dispatchEvent(new dom.window.MouseEvent('pointerdown', { bubbles: true }))
    })
    await flushUi(act, 4)
    assert.equal(
      host.querySelectorAll('[data-pdf-selected-all="true"]').length,
      0,
      'pointerdown on PDF surface must clear documentSelectAllActive',
    )

    // 9. selectionchange outside the PDF clears documentSelectAllActive.
    await act(async () => {
      invokeOfficeAction('selectAll', { source: 'menu' })
    })
    await flushUi(act, 4)
    const chromeNode = dom.window.document.getElementById('chrome')!.firstChild!
    const chromeRange = dom.window.document.createRange()
    chromeRange.setStart(chromeNode, 0)
    chromeRange.setEnd(chromeNode, 3)
    selection.removeAllRanges()
    selection.addRange(chromeRange)
    await act(async () => {
      dom.window.document.dispatchEvent(new dom.window.Event('selectionchange'))
    })
    await flushUi(act, 4)
    assert.equal(
      host.querySelectorAll('[data-pdf-selected-all="true"]').length,
      0,
      'selectionchange outside PDF must clear documentSelectAllActive',
    )
    selection.removeAllRanges()

    // 10. Focus inside editable inputs (page jump input / inline annotation editor) must NOT be intercepted.
    const pageInput = host.querySelector('input') as HTMLInputElement | null
    assert.ok(pageInput, 'PDF toolbar page jump input should exist')
    pageInput.focus()
    assert.equal(
      invokeOfficeAction('selectAll', { source: 'menu' }),
      false,
      'selectAll must not intercept when focus is inside the page jump input',
    )
    assert.equal(
      invokeOfficeAction('copy', { source: 'menu' }),
      false,
      'copy must not intercept when focus is inside an editable input',
    )

    const inlineAnnot = dom.window.document.createElement('div')
    inlineAnnot.className = 'pdf-annot-text'
    inlineAnnot.setAttribute('contenteditable', 'true')
    scroller.appendChild(inlineAnnot)
    inlineAnnot.focus()
    assert.equal(
      invokeOfficeAction('selectAll', { source: 'menu' }),
      false,
      'selectAll must not intercept when focus is inside an inline PDF text annotation editor',
    )
    inlineAnnot.remove()

    // 11. Non-PDF kinds (excel) keep original selectAll = false behavior.
    await act(async () => {
      root.render(createElement(PdfHarness, { kind: 'excel' }))
    })
    await flushUi(act, 4)
    scroller.focus()
    assert.equal(
      invokeOfficeAction('selectAll', { source: 'keyboard' }),
      false,
      'Excel selectAll behavior in useBinaryDocShortcuts must remain unchanged (returns false)',
    )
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

  console.log('pdf multipage selection pinning and select all: ok')
}

run().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
