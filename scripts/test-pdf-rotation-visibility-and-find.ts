import assert from 'node:assert/strict'
import { JSDOM } from 'jsdom'
import type {
  PdfOpenResult,
  PdfPageInfo,
  PdfSearchTextResult,
  PdfWorkerRequest,
} from '../src/lightweight-office/pdf/mupdf-protocol'

const visibilityModulePath = '../src/lightweight-office/editors/use-pdf-page-visibility'
const viewerModulePath = '../src/lightweight-office/editors/PdfViewer'

const VALID_PNG = Uint8Array.from([
  137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82,
  0, 0, 0, 1, 0, 0, 0, 1, 8, 2, 0, 0, 0, 144, 119, 83, 222,
  0, 0, 0, 12, 73, 68, 65, 84, 8, 215, 99, 248, 207, 192, 0, 0, 3, 1, 1, 0, 24, 221, 141, 176,
  0, 0, 0, 0, 73, 69, 78, 68, 174, 66, 96, 130,
])

async function flushUi(act: (fn: () => Promise<void> | void) => Promise<void>, ticks = 6): Promise<void> {
  for (let i = 0; i < ticks; i += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 25))
    })
  }
}

async function testComputePagesGeometryKey(): Promise<void> {
  const { computePagesGeometryKey } = (await import(visibilityModulePath)) as {
    computePagesGeometryKey: (pages: readonly PdfPageInfo[]) => string
  }
  const initial: PdfPageInfo[] = [
    { index: 0, width: 300, height: 600 },
    { index: 1, width: 600, height: 300 },
    { index: 2, width: 300, height: 600 },
  ]
  const same: PdfPageInfo[] = [
    { index: 0, width: 300, height: 600 },
    { index: 1, width: 600, height: 300 },
    { index: 2, width: 300, height: 600 },
  ]
  const rotatedPage0: PdfPageInfo[] = [
    { index: 0, width: 600, height: 300 },
    { index: 1, width: 600, height: 300 },
    { index: 2, width: 300, height: 600 },
  ]
  const reorderedMixed: PdfPageInfo[] = [
    { index: 0, width: 600, height: 300 },
    { index: 1, width: 300, height: 600 },
    { index: 2, width: 300, height: 600 },
  ]

  assert.equal(computePagesGeometryKey([]), '')
  assert.equal(
    computePagesGeometryKey(initial),
    computePagesGeometryKey(same),
    'identical page geometry must produce the same key',
  )
  assert.notEqual(
    computePagesGeometryKey(initial),
    computePagesGeometryKey(rotatedPage0),
    'persistent 90/270 rotation must change the geometry key even when pages.length is unchanged',
  )
  assert.notEqual(
    computePagesGeometryKey(initial),
    computePagesGeometryKey(reorderedMixed),
    'reordering mixed-orientation pages must change the geometry key even when pages.length is unchanged',
  )
}

function installDomGlobals(dom: InstanceType<typeof JSDOM>, extra: Record<string, unknown> = {}): () => void {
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
    requestAnimationFrame: (cb: FrameRequestCallback) => setTimeout(() => cb(Date.now()), 0),
    cancelAnimationFrame: (id: number) => clearTimeout(id),
    IS_REACT_ACT_ENVIRONMENT: true,
    ...extra,
  }
  const saved = new Map<string, PropertyDescriptor | undefined>()
  for (const [key, value] of Object.entries(env)) {
    saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key))
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value })
  }
  return () => {
    for (const [key, desc] of saved) {
      if (desc) Object.defineProperty(globalThis, key, desc)
      else delete (globalThis as Record<string, unknown>)[key]
    }
  }
}

async function testVisibilityReMeasuresOnRotationAndReorder(): Promise<void> {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
    url: 'http://localhost/',
    pretendToBeVisual: true,
  })
  const restoreGlobals = installDomGlobals(dom)

  try {
    const { act, createElement, useRef, useState } = await import('react')
    const { createRoot } = await import('react-dom/client')
    const { usePdfPageVisibility } = (await import(visibilityModulePath)) as {
      usePdfPageVisibility: (options: Record<string, unknown>) => void
    }

    const DISPLAY_WIDTH = 600
    const PAGE_GAP = 16
    const PADDING = 16
    const VIEWPORT_HEIGHT = 400
    const FIXED_SCROLL_TOP = 900

    let latestState = {
      currentPage: 1,
      visiblePages: [] as number[],
      renderTargets: [] as number[],
    }
    let setPagesExternal: ((next: PdfPageInfo[]) => void) | null = null

    function computeMockRects(pages: PdfPageInfo[]): Array<{ top: number; bottom: number }> {
      const rects: Array<{ top: number; bottom: number }> = []
      let cursor = PADDING
      for (const page of pages) {
        const height = Math.round(DISPLAY_WIDTH * page.height / page.width)
        rects.push({ top: cursor, bottom: cursor + height })
        cursor += height + PAGE_GAP
      }
      return rects
    }

    function Harness({ initialPages }: { initialPages: PdfPageInfo[] }) {
      const [pages, setPages] = useState<PdfPageInfo[]>(initialPages)
      const [currentPage, setCurrentPage] = useState(1)
      const [, setTextViewport] = useState({ top: 0, bottom: VIEWPORT_HEIGHT })
      const [visiblePages, setVisiblePages] = useState<number[]>([0])
      const [renderTargets, setRenderTargets] = useState<number[]>([0])
      const currentPageRef = useRef(1)
      const scrollRef = useRef<HTMLDivElement>(null)

      setPagesExternal = setPages
      latestState = { currentPage, visiblePages, renderTargets }

      const pageRects = computeMockRects(pages)
      usePdfPageVisibility({
        scrollRef,
        pages,
        currentPageRef,
        setCurrentPage,
        setTextViewport,
        setVisiblePages,
        setRenderTargets,
        displayWidth: DISPLAY_WIDTH,
        viewportHeight: VIEWPORT_HEIGHT,
        layout: 'single',
        rotation: 0,
      })

      return createElement(
        'div',
        {
          ref: (node: HTMLDivElement | null) => {
            ;(scrollRef as { current: HTMLDivElement | null }).current = node
            if (!node) return
            Object.defineProperty(node, 'clientHeight', { configurable: true, value: VIEWPORT_HEIGHT })
            node.scrollTop = FIXED_SCROLL_TOP
            node.getBoundingClientRect = () => ({
              top: 0,
              bottom: VIEWPORT_HEIGHT,
              left: 0,
              right: DISPLAY_WIDTH,
              width: DISPLAY_WIDTH,
              height: VIEWPORT_HEIGHT,
              x: 0,
              y: 0,
              toJSON: () => ({}),
            })
          },
        },
        pages.map((page, index) => {
          const rect = pageRects[index]
          return createElement('div', {
            key: page.index,
            'data-page-num': String(index + 1),
            ref: (el: HTMLDivElement | null) => {
              if (!el) return
              el.getBoundingClientRect = () => ({
                top: rect.top - FIXED_SCROLL_TOP,
                bottom: rect.bottom - FIXED_SCROLL_TOP,
                left: 0,
                right: DISPLAY_WIDTH,
                width: DISPLAY_WIDTH,
                height: rect.bottom - rect.top,
                x: 0,
                y: rect.top - FIXED_SCROLL_TOP,
                toJSON: () => ({}),
              })
            },
          })
        }),
      )
    }

    const host = dom.window.document.getElementById('root')!
    const root = createRoot(host)
    try {
      // Initial: 3 tall portrait pages (height 1200px each at displayWidth 600).
      // Band 0: [16, 1216], Band 1: [1232, 2432], Band 2: [2448, 3648].
      // At scrollTop=900, view=[900, 1300], center=1100 -> nearest is page 0 (currentPage=1), visible=[0, 1].
      const initialPages: PdfPageInfo[] = [
        { index: 0, width: 300, height: 600 },
        { index: 1, width: 300, height: 600 },
        { index: 2, width: 300, height: 600 },
      ]
      await act(async () => {
        root.render(createElement(Harness, { initialPages }))
      })
      assert.equal(latestState.currentPage, 1, 'initial portrait pages should put viewport on page 1')
      assert.deepEqual(latestState.visiblePages, [0, 1])

      // Persistent 90° rotation of pages 0 and 1 (same pages.length === 3):
      // Landscape 600x300 -> height 300px each.
      // Band 0: [16, 316], Band 1: [332, 632], Band 2: [648, 1848].
      // At scrollTop=900, view=[900, 1300] -> ONLY page 2 is visible (currentPage=3)!
      await act(async () => {
        setPagesExternal!([
          { index: 0, width: 600, height: 300 },
          { index: 1, width: 600, height: 300 },
          { index: 2, width: 300, height: 600 },
        ])
      })
      assert.equal(
        latestState.currentPage,
        3,
        'persistent rotation shrinking earlier pages must re-measure pageBands and update currentPage',
      )
      assert.deepEqual(latestState.visiblePages, [2])
      assert.deepEqual(latestState.renderTargets, [2, 1, 0])

      // Mixed-orientation reorder (same pages.length === 3): move tall page to index 0.
      // Band 0: [16, 1216], Band 1: [1232, 1532], Band 2: [1548, 1848].
      // At scrollTop=900, view=[900, 1300], center=1100 -> page 0 & page 1 visible, nearest is page 1 (currentPage=2) or page 0 (center 616 vs 1382 -> 1382-1100=282 < 1100-616=484 -> page 1).
      await act(async () => {
        setPagesExternal!([
          { index: 0, width: 300, height: 600 },
          { index: 1, width: 600, height: 300 },
          { index: 2, width: 600, height: 300 },
        ])
      })
      assert.equal(
        latestState.currentPage,
        2,
        'reordering mixed-orientation pages must re-measure pageBands and update currentPage',
      )
      assert.deepEqual(latestState.visiblePages, [0, 1])
    } finally {
      await act(async () => {
        root.unmount()
      })
    }
  } finally {
    restoreGlobals()
    dom.window.close()
  }
}

async function testPdfViewerSearchRefreshOnRotationAndReorder(): Promise<void> {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
    url: 'http://localhost/',
    pretendToBeVisual: true,
  })

  let scrollToCalls = 0
  dom.window.HTMLElement.prototype.scrollTo = function scrollToStub(options?: ScrollToOptions | number, y?: number) {
    scrollToCalls += 1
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

  let currentPages: PdfPageInfo[] = [
    { index: 0, width: 300, height: 400 },
    { index: 1, width: 300, height: 400 },
    { index: 2, width: 300, height: 400 },
  ]
  let currentSearchMatches: PdfSearchTextResult['matches'] = [
    { pageIndex: 0, rects: [{ x: 0.1, y: 0.2, width: 0.2, height: 0.05 }] },
  ]
  let searchCallCount = 0

  class MockPdfWorker extends EventTarget {
    readonly requests: PdfWorkerRequest[] = []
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
              pages: currentPages.map((p) => ({ ...p })),
            }
            result = opened
            break
          }
          case 'render':
            result = req.format === 'png'
              ? {
                  pageIndex: req.pageIndex,
                  width: currentPages[req.pageIndex]?.width ?? 300,
                  height: currentPages[req.pageIndex]?.height ?? 400,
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
            searchCallCount += 1
            result = {
              query: req.query,
              matches: structuredClone(currentSearchMatches),
              truncated: false,
              hasSelectableText: true,
            } satisfies PdfSearchTextResult
            break
          case 'rotatePages': {
            const rotated = new Set(req.pageIndices)
            currentPages = currentPages.map((p) => (
              rotated.has(p.index) ? { index: p.index, width: p.height, height: p.width } : { ...p }
            ))
            // Simulate MuPDF returning updated canonical coordinates after persistent 90° rotation.
            currentSearchMatches = [
              { pageIndex: 0, rects: [{ x: 0.75, y: 0.1, width: 0.05, height: 0.2 }] },
            ]
            result = {
              annotations: [],
              pages: currentPages.map((p) => ({ ...p })),
              canUndo: true,
              canRedo: false,
              dirty: true,
            }
            break
          }
          case 'reorderPages': {
            currentPages = req.order.map((oldIdx, newIdx) => ({
              index: newIdx,
              width: currentPages[oldIdx].width,
              height: currentPages[oldIdx].height,
            }))
            // Page 0 moved to page 1.
            currentSearchMatches = [
              { pageIndex: 1, rects: [{ x: 0.75, y: 0.1, width: 0.05, height: 0.2 }] },
            ]
            result = {
              annotations: [],
              pages: currentPages.map((p) => ({ ...p })),
              canUndo: true,
              canRedo: false,
              dirty: true,
            }
            break
          }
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

  const restoreGlobals = installDomGlobals(dom, { Worker: MockPdfWorker })
  const { configureTauriBindings, desktopApi } = await import('../src/platform')
  const { act, createElement } = await import('react')
  const { createRoot } = await import('react-dom/client')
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
  desktopApi.files.registerGrant({ path: '/mock/rotate-sync.pdf', grantId: 'mock-rotate-sync-grant' })

  const host = dom.window.document.getElementById('root')!
  const root = createRoot(host)
  try {
    let ready = false
    await act(async () => {
      root.render(createElement(PdfViewer, {
        filePath: '/mock/rotate-sync.pdf',
        onReady: () => { ready = true },
        onDirty: () => {},
        onSaveSuccess: () => {},
        onRegisterSave: () => {},
      }))
    })
    await flushUi(act, 8)
    assert.equal(ready, true, 'PdfViewer should open')

    // 1. Open find bar and search for "needle".
    await act(async () => {
      dom.window.document.body.dispatchEvent(
        new dom.window.KeyboardEvent('keydown', { key: 'f', code: 'KeyF', ctrlKey: true, bubbles: true, cancelable: true }),
      )
    })
    await flushUi(act, 2)
    const findInput = host.querySelector('[data-testid="pdf-find-input"]') as HTMLInputElement | null
    assert.ok(findInput, 'find input should be mounted')

    const nativeSetter = Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, 'value')!.set!
    await act(async () => {
      nativeSetter.call(findInput, 'needle')
      findInput.dispatchEvent(new dom.window.Event('input', { bubbles: true }))
    })
    await flushUi(act, 8)
    assert.equal(searchCallCount, 1, 'initial search should run once')
    const initialHighlight = host.querySelector('[data-testid="pdf-search-highlights-0"] [data-pdf-search-match="0"]') as HTMLElement | null
    assert.ok(initialHighlight, 'initial highlight should be on page 0')
    assert.equal(initialHighlight.style.left, '10%')
    assert.equal(initialHighlight.style.top, '20%')

    // 2. Open page organizer drawer and persistently rotate page 1 by 90°.
    const toggleOrgBtn = host.querySelector('[data-testid="pdf-toggle-organizer"]') as HTMLButtonElement | null
    assert.ok(toggleOrgBtn, 'organizer toggle button should exist')
    await act(async () => {
      toggleOrgBtn.click()
    })
    await flushUi(act, 4)

    const rotatePage1Btn = host.querySelector('[data-testid="pdf-organizer-rotate-1"]') as HTMLButtonElement | null
    assert.ok(rotatePage1Btn, 'organizer rotate page 1 button should exist')
    const scrollCallsBeforeRotate = scrollToCalls
    await act(async () => {
      rotatePage1Btn.focus()
      rotatePage1Btn.click()
    })
    await flushUi(act, 10)

    assert.equal(
      searchCallCount,
      2,
      'persistent page rotation with active find query must re-run client.searchText even though pages.length is unchanged',
    )
    const rotatedHighlight = host.querySelector('[data-testid="pdf-search-highlights-0"] [data-pdf-search-match="0"]') as HTMLElement | null
    assert.ok(rotatedHighlight, 'rotated highlight should still render on page 0')
    assert.equal(rotatedHighlight.style.left, '75%', 'highlight x coordinate must refresh after persistent rotation')
    assert.equal(rotatedHighlight.style.top, '10%', 'highlight y coordinate must refresh after persistent rotation')
    assert.notEqual(
      dom.window.document.activeElement,
      findInput,
      're-running search after persistent rotation must not steal focus from the organizer drawer',
    )
    assert.equal(
      scrollToCalls,
      scrollCallsBeforeRotate,
      're-running search after persistent rotation must not unexpectedly scroll the viewport',
    )

    // 3. Reorder page 1 down to page 2 in the organizer drawer.
    const moveDownPage1Btn = host.querySelector('[data-testid="pdf-organizer-move-down-1"]') as HTMLButtonElement | null
    assert.ok(moveDownPage1Btn, 'organizer move-down page 1 button should exist')
    const scrollCallsBeforeReorder = scrollToCalls
    await act(async () => {
      moveDownPage1Btn.focus()
      moveDownPage1Btn.click()
    })
    await flushUi(act, 10)

    assert.equal(
      searchCallCount,
      3,
      'reordering pages with active find query must re-run client.searchText even though pages.length is unchanged',
    )
    assert.equal(
      host.querySelector('[data-testid="pdf-search-highlights-0"] [data-pdf-search-match]'),
      null,
      'stale highlight on page 0 must be cleared after reorder',
    )
    assert.ok(
      host.querySelector('[data-testid="pdf-search-highlights-1"] [data-pdf-search-match="0"]'),
      'highlight must move to page 1 after reorder',
    )
    assert.equal(
      scrollToCalls,
      scrollCallsBeforeReorder,
      're-running search after page reorder must not unexpectedly scroll the viewport',
    )

    // 4. Close find bar and rotate again: searchText must NOT be invoked when findOpen is false.
    await act(async () => {
      findInput.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
    })
    await flushUi(act, 3)
    assert.equal(host.querySelector('[data-testid="pdf-find-bar"]'), null, 'find bar should close on Escape')

    const rotateAfterCloseBtn = host.querySelector('[data-testid="pdf-organizer-rotate-1"]') as HTMLButtonElement | null
    assert.ok(rotateAfterCloseBtn)
    await act(async () => {
      rotateAfterCloseBtn.click()
    })
    await flushUi(act, 10)
    assert.equal(
      searchCallCount,
      3,
      'mutating pages while findOpen is false must not invoke client.searchText',
    )
  } finally {
    await act(async () => {
      root.unmount()
    })
    desktopApi.files.forgetGrant('/mock/rotate-sync.pdf')
    configureTauriBindings(undefined)
    URL.createObjectURL = origCreateObjectURL
    URL.revokeObjectURL = origRevokeObjectURL
    restoreGlobals()
    dom.window.close()
  }
}

async function main(): Promise<void> {
  await testComputePagesGeometryKey()
  await testVisibilityReMeasuresOnRotationAndReorder()
  await testPdfViewerSearchRefreshOnRotationAndReorder()
  console.log('PDF rotation/reorder visibility and search sync regression tests passed')
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
