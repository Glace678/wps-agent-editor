import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { JSDOM } from 'jsdom'

type PdfFitMode = 'custom' | 'page' | 'width'
type PdfPageLayout = 'single' | 'two'
type PdfRotation = 0 | 90 | 180 | 270

interface PdfPageInfo {
  index: number
  width: number
  height: number
}

interface PdfLayoutPageBand {
  index: number
  top: number
  height: number
  bottom: number
}

interface PdfScrollAnchor {
  pageIndex: number
  offsetRatio: number
  align?: 'center' | 'top'
}

interface PageVisibilityResult {
  visible: number[]
  nearest: number
  visiblePages: number[]
  renderTargets: number[]
}

interface PdfAnchoredPageLock {
  pageNumber: number
  scrollTop: number
}

interface PdfViewLayoutModule {
  CONTAINER_H_PADDING: number
  CONTAINER_PADDING: number
  PAGE_GAP: number
  basePageWidth: (clientWidth: number) => number
  pdfFitZoom: (
    mode: PdfFitMode,
    layout: PdfPageLayout,
    rotation: PdfRotation,
    page: PdfPageInfo | undefined,
    clientWidth: number,
    clientHeight: number,
  ) => number | null
  computePdfPageBands: (
    pages: readonly PdfPageInfo[],
    rotation: PdfRotation,
    displayWidth: number,
    layout: PdfPageLayout,
  ) => PdfLayoutPageBand[]
  capturePdfScrollAnchor: (
    bands: readonly PdfLayoutPageBand[],
    scrollTop: number,
    clientHeight: number,
    preferredPageIndex?: number,
  ) => PdfScrollAnchor | null
  resolvePdfScrollTop: (
    bands: readonly PdfLayoutPageBand[],
    anchor: PdfScrollAnchor,
    clientHeight: number,
    scrollHeight?: number,
  ) => number
  resolvePdfScrollLeft: (
    scrollLeft: number,
    clientWidth: number,
    previousDisplayWidth: number,
    nextDisplayWidth: number,
    previousLayout: PdfPageLayout,
    nextLayout?: PdfPageLayout,
  ) => number
}

interface PdfPageVisibilityModule {
  computeVisiblePageRange: (
    bands: readonly PdfLayoutPageBand[],
    viewTop: number,
    viewBottom: number,
    fallbackNearest: number,
    pageCount: number,
  ) => PageVisibilityResult
  usePdfPageVisibility: (options: {
    scrollRef: { current: HTMLDivElement | null }
    pages: PdfPageInfo[]
    currentPageRef: { current: number }
    setCurrentPage: (value: number | ((prev: number) => number)) => void
    setTextViewport: (value: { top: number; bottom: number } | ((prev: { top: number; bottom: number }) => { top: number; bottom: number })) => void
    setVisiblePages: (value: number[] | ((prev: number[]) => number[])) => void
    setRenderTargets: (value: number[] | ((prev: number[]) => number[])) => void
    displayWidth: number
    viewportHeight: number
    layout: string
    rotation: number
    anchoredPageRef?: { current: PdfAnchoredPageLock | null }
  }) => void
}

const layoutModulePath = '../src/lightweight-office/editors/pdf-view-layout'
const visibilityModulePath = '../src/lightweight-office/editors/use-pdf-page-visibility'
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

function makePortraitPages(count: number): PdfPageInfo[] {
  return Array.from({ length: count }, (_, index) => ({ index, width: 612, height: 792 }))
}

function makeMixedPages(count: number, landscapeIndex: number): PdfPageInfo[] {
  return Array.from({ length: count }, (_, index) => (
    index === landscapeIndex
      ? { index, width: 792, height: 612 }
      : { index, width: 612, height: 792 }
  ))
}

async function main(): Promise<void> {
  const {
    CONTAINER_H_PADDING,
    CONTAINER_PADDING,
    PAGE_GAP,
    basePageWidth,
    pdfFitZoom,
    computePdfPageBands,
    capturePdfScrollAnchor,
    resolvePdfScrollTop,
    resolvePdfScrollLeft,
  } = (await import(layoutModulePath)) as PdfViewLayoutModule

  const {
    computeVisiblePageRange,
    usePdfPageVisibility,
  } = (await import(visibilityModulePath)) as PdfPageVisibilityModule

  assert.equal(CONTAINER_H_PADDING, 32)
  assert.equal(CONTAINER_PADDING, 16)
  assert.equal(PAGE_GAP, 16)

  // -------------------------------------------------------------------------
  // 1. 500-page portrait PDF at page 450: zoom 100% -> 200% -> 100%
  // -------------------------------------------------------------------------
  {
    const pages500 = makePortraitPages(500)
    const clientHeight = 800
    const width100 = 800
    const width200 = 1600
    const bands100 = computePdfPageBands(pages500, 0, width100, 'single')
    const bands200 = computePdfPageBands(pages500, 0, width200, 'single')
    const targetPageIndex = 449 // page 450

    for (const ratio of [0.15, 0.42, 0.5, 0.85]) {
      const band100 = bands100[targetPageIndex]
      const initialScrollTop = band100.top + ratio * band100.height - clientHeight / 2

      // Confirm old naive linear scaling would have drifted by > 7,000px (~3 pages).
      const naiveScrollTop = (initialScrollTop + clientHeight / 2) * (width200 / width100) - clientHeight / 2
      const naiveVisible = computeVisiblePageRange(
        bands200,
        naiveScrollTop,
        naiveScrollTop + clientHeight,
        targetPageIndex,
        pages500.length,
      )
      assert.ok(
        naiveVisible.nearest > targetPageIndex,
        'naive linear scaling must reproduce multi-page drift on 500-page PDF',
      )

      // New page-relative anchor: 100% -> 200%
      const anchor100 = capturePdfScrollAnchor(bands100, initialScrollTop, clientHeight, targetPageIndex)
      assert.ok(anchor100, 'anchor at 100% must be captured')
      assert.equal(anchor100.pageIndex, targetPageIndex, 'anchor must stay on page 450')
      assert.ok(Math.abs(anchor100.offsetRatio - ratio) < 1e-6)

      const scrollTop200 = resolvePdfScrollTop(bands200, anchor100, clientHeight)
      const visible200 = computeVisiblePageRange(
        bands200,
        scrollTop200,
        scrollTop200 + clientHeight,
        targetPageIndex,
        pages500.length,
      )
      assert.equal(visible200.nearest, targetPageIndex, `zoom 100%->200% (ratio=${ratio}) must stay on page 450`)

      const band200 = bands200[targetPageIndex]
      const expectedCenter200 = band200.top + ratio * band200.height
      const actualCenter200 = scrollTop200 + clientHeight / 2
      assert.ok(
        Math.abs(actualCenter200 - expectedCenter200) <= 1,
        `zoom 100%->200% offset error must be <= 1px, got ${Math.abs(actualCenter200 - expectedCenter200)}`,
      )

      // Zoom back: 200% -> 100%
      const anchor200 = capturePdfScrollAnchor(bands200, scrollTop200, clientHeight, targetPageIndex)
      assert.ok(anchor200)
      assert.equal(anchor200.pageIndex, targetPageIndex)

      const scrollTopBack = resolvePdfScrollTop(bands100, anchor200, clientHeight)
      const visibleBack = computeVisiblePageRange(
        bands100,
        scrollTopBack,
        scrollTopBack + clientHeight,
        targetPageIndex,
        pages500.length,
      )
      assert.equal(visibleBack.nearest, targetPageIndex, `zoom 200%->100% (ratio=${ratio}) must stay on page 450`)
      assert.ok(
        Math.abs(scrollTopBack - initialScrollTop) <= 1,
        `round-trip scrollTop error must be <= 1px, got ${Math.abs(scrollTopBack - initialScrollTop)}`,
      )
    }
  }

  // -------------------------------------------------------------------------
  // 2. 100-page mixed portrait/landscape PDF (page 51 landscape) in fit-page
  // -------------------------------------------------------------------------
  {
    const pages100 = makeMixedPages(100, 50) // index 50 = page 51 landscape
    const clientWidth = 1000
    const clientHeight = 800

    const displayWidthForPage = (pageIndex: number) => {
      const fitted = pdfFitZoom('page', 'single', 0, pages100[pageIndex], clientWidth, clientHeight)
      assert.ok(fitted !== null)
      return Math.max(64, Math.round(basePageWidth(clientWidth) * fitted))
    }

    const portraitWidth = displayWidthForPage(49)
    const landscapeWidth = displayWidthForPage(50)
    assert.ok(
      landscapeWidth > portraitWidth,
      `landscape fit width (${landscapeWidth}) should exceed portrait fit width (${portraitWidth})`,
    )

    const portraitBands = computePdfPageBands(pages100, 0, portraitWidth, 'single')
    const landscapeBands = computePdfPageBands(pages100, 0, landscapeWidth, 'single')

    // 2a. Explicit goToPage(51): top-aligned jump anchor converges immediately with zero oscillation
    {
      let currentPage = 51
      let displayWidth = landscapeWidth
      let bands = landscapeBands
      let scrollTop = resolvePdfScrollTop(
        bands,
        { pageIndex: 50, offsetRatio: 0, align: 'top' },
        clientHeight,
      )
      assert.equal(scrollTop, landscapeBands[50].top - PAGE_GAP, 'goToPage(51) must align to new band top - PAGE_GAP')

      for (let step = 0; step < 6; step += 1) {
        const result = computeVisiblePageRange(
          bands,
          scrollTop,
          scrollTop + clientHeight,
          currentPage - 1,
          pages100.length,
        )
        const nextPage = result.nearest + 1
        assert.equal(nextPage, 51, `goToPage(51) step ${step}: must remain on page 51 without oscillating`)
        const nextWidth = displayWidthForPage(nextPage - 1)
        assert.equal(nextWidth, displayWidth, `goToPage(51) step ${step}: displayWidth must stay stable`)
        currentPage = nextPage
        displayWidth = nextWidth
        bands = computePdfPageBands(pages100, 0, displayWidth, 'single')
      }
    }

    // 2b. Free scroll from page 50 into page 51 under portrait width, then fit-page width switch
    {
      const scrollEntering51 = portraitBands[50].top + portraitBands[50].height * 0.25 - clientHeight / 2
      const enteringResult = computeVisiblePageRange(
        portraitBands,
        scrollEntering51,
        scrollEntering51 + clientHeight,
        49,
        pages100.length,
      )
      assert.equal(enteringResult.nearest, 50, 'free scroll into page 51 must detect page 51')

      const anchor = capturePdfScrollAnchor(portraitBands, scrollEntering51, clientHeight, 50)
      assert.ok(anchor)
      assert.equal(anchor.pageIndex, 50)

      let currentPage = 51
      let displayWidth = landscapeWidth
      let bands = landscapeBands
      let scrollTop = resolvePdfScrollTop(bands, anchor, clientHeight)

      for (let step = 0; step < 6; step += 1) {
        const result = computeVisiblePageRange(
          bands,
          scrollTop,
          scrollTop + clientHeight,
          currentPage - 1,
          pages100.length,
        )
        const nextPage = result.nearest + 1
        assert.equal(nextPage, 51, `free-scroll page 51 step ${step}: must remain on page 51 without oscillating`)
        const nextWidth = displayWidthForPage(nextPage - 1)
        assert.equal(nextWidth, displayWidth, `free-scroll page 51 step ${step}: displayWidth must stay stable`)
        currentPage = nextPage
      }
    }
  }

  // -------------------------------------------------------------------------
  // 3. Two-page spread (layout === 'two') with unequal left/right page heights
  // -------------------------------------------------------------------------
  {
    const mixedSpreadPages: PdfPageInfo[] = [
      { index: 0, width: 612, height: 792 }, // row 0 left (tall)
      { index: 1, width: 792, height: 612 }, // row 0 right (short)
      { index: 2, width: 792, height: 612 }, // row 1 left (short)
      { index: 3, width: 612, height: 792 }, // row 1 right (tall)
      { index: 4, width: 612, height: 792 }, // row 2 left (tall)
      { index: 5, width: 612, height: 400 }, // row 2 right (very short)
      { index: 6, width: 612, height: 792 }, // row 3 odd trailing page
    ]
    const clientHeight = 600
    const bands100 = computePdfPageBands(mixedSpreadPages, 0, 500, 'two')
    const bands180 = computePdfPageBands(mixedSpreadPages, 0, 900, 'two')

    // Verify two-page row top sharing and tallest-page row advancement
    assert.equal(bands100[0].top, bands100[1].top)
    assert.equal(bands100[2].top, bands100[0].bottom + PAGE_GAP, 'row 1 must advance past taller left page')
    assert.equal(bands100[2].top, bands100[3].top)
    assert.equal(bands100[4].top, bands100[3].bottom + PAGE_GAP, 'row 2 must advance past taller right page')

    // Anchor on shorter right page (index 1) while viewCenter is inside index 1
    {
      const ratio = 0.5
      const scrollTop100 = bands100[1].top + ratio * bands100[1].height - clientHeight / 2
      const anchor = capturePdfScrollAnchor(bands100, scrollTop100, clientHeight, 1)
      assert.ok(anchor)
      assert.equal(anchor.pageIndex, 1, 'preferred shorter page in spread stays anchored when viewCenter is inside it')
      const scrollTop180 = resolvePdfScrollTop(bands180, anchor, clientHeight)
      const actualCenter180 = scrollTop180 + clientHeight / 2
      const expectedCenter180 = bands180[1].top + ratio * bands180[1].height
      assert.ok(Math.abs(actualCenter180 - expectedCenter180) <= 1)
    }

    // ViewCenter below shorter right page (index 5) but still inside taller left partner (index 4)
    {
      const scrollTop100 = bands100[4].top + bands100[4].height * 0.85 - clientHeight / 2
      assert.ok(scrollTop100 + clientHeight / 2 > bands100[5].bottom)
      const anchor = capturePdfScrollAnchor(bands100, scrollTop100, clientHeight, 5)
      assert.ok(anchor)
      assert.equal(anchor.pageIndex, 4, 'must fall back to taller partner when viewCenter is below shorter page bottom')
      const scrollTop180 = resolvePdfScrollTop(bands180, anchor, clientHeight)
      const actualCenter180 = scrollTop180 + clientHeight / 2
      const expectedCenter180 = bands180[4].top + anchor.offsetRatio * bands180[4].height
      assert.ok(Math.abs(actualCenter180 - expectedCenter180) <= 1)
    }
  }

  // -------------------------------------------------------------------------
  // 4. 90° / 180° / 270° rotated pages zoom anchoring
  // -------------------------------------------------------------------------
  {
    const pages60 = makeMixedPages(60, 39)
    const clientHeight = 760
    const targetIdx = 39
    const targetRatio = 0.37

    for (const rotation of [90, 180, 270] as const) {
      const bands100 = computePdfPageBands(pages60, rotation, 700, 'single')
      const bands200 = computePdfPageBands(pages60, rotation, 1400, 'single')
      const initialScrollTop = bands100[targetIdx].top + targetRatio * bands100[targetIdx].height - clientHeight / 2

      const anchor100 = capturePdfScrollAnchor(bands100, initialScrollTop, clientHeight, targetIdx)
      assert.ok(anchor100)
      assert.equal(anchor100.pageIndex, targetIdx, `rotation=${rotation}: anchor must stay on page ${targetIdx + 1}`)

      const scrollTop200 = resolvePdfScrollTop(bands200, anchor100, clientHeight)
      const actualCenter200 = scrollTop200 + clientHeight / 2
      const expectedCenter200 = bands200[targetIdx].top + targetRatio * bands200[targetIdx].height
      assert.ok(
        Math.abs(actualCenter200 - expectedCenter200) <= 1,
        `rotation=${rotation}: zoom 100%->200% offset error <= 1px`,
      )

      const anchor200 = capturePdfScrollAnchor(bands200, scrollTop200, clientHeight, targetIdx)
      assert.ok(anchor200)
      const roundTripScrollTop = resolvePdfScrollTop(bands100, anchor200, clientHeight)
      assert.ok(
        Math.abs(roundTripScrollTop - initialScrollTop) <= 1,
        `rotation=${rotation}: round-trip error <= 1px`,
      )
    }
  }

  // -------------------------------------------------------------------------
  // 5. Horizontal scroll anchoring (padding + mx-auto centering margin)
  // -------------------------------------------------------------------------
  {
    // Centered 800px page in 1000px viewport (scrollLeft=0) zoomed to 1600px -> exact center 316px
    const centeredZoomIn = resolvePdfScrollLeft(0, 1000, 800, 1600, 'single')
    assert.equal(centeredZoomIn, 316, 'centered page zoomed to overflow must stay horizontally centered')

    // Wide page scrolled off-center: preserve content-relative horizontal ratio
    const wideZoomIn = resolvePdfScrollLeft(232, 1000, 1200, 2400, 'single')
    // prevContentLeft=16, viewCenterX=732, ratioX=(732-16)/1200=716/1200 -> nextCenterX=16+1432=1448 -> scrollLeft=948
    assert.ok(Math.abs(wideZoomIn - 948) < 1e-6, `expected 948, got ${wideZoomIn}`)

    // Zooming out so content fits inside viewport clamps scrollLeft to 0
    const zoomedOutToFit = resolvePdfScrollLeft(500, 1000, 1600, 600, 'single')
    assert.equal(zoomedOutToFit, 0)

    // Two-page layout horizontal centering: 2 * 400 + 16 = 816 fits in 1000; zoomed to 2 * 800 + 16 = 1616
    // maxScrollLeft = 1616 + 32 - 1000 = 648 -> exact center = 324
    const twoPageCentered = resolvePdfScrollLeft(0, 1000, 400, 800, 'two')
    assert.equal(twoPageCentered, 324)
  }

  // -------------------------------------------------------------------------
  // 6. Gap boundary handling and scroll range clamping
  // -------------------------------------------------------------------------
  {
    const pages20 = makePortraitPages(20)
    const bands = computePdfPageBands(pages20, 0, 800, 'single')
    const clientHeight = 800

    // Inside PAGE_GAP between page 10 (index 9) and page 11 (index 10)
    const gapTop = bands[9].bottom
    const nearPrevScrollTop = gapTop + 3 - clientHeight / 2
    const nearPrevAnchor = capturePdfScrollAnchor(bands, nearPrevScrollTop, clientHeight)
    assert.deepEqual(nearPrevAnchor, { pageIndex: 9, offsetRatio: 1, align: 'center' })

    const nearNextScrollTop = gapTop + 13 - clientHeight / 2
    const nearNextAnchor = capturePdfScrollAnchor(bands, nearNextScrollTop, clientHeight)
    assert.deepEqual(nearNextAnchor, { pageIndex: 10, offsetRatio: 0, align: 'center' })

    // Above first page & below last page
    assert.deepEqual(capturePdfScrollAnchor(bands, -500, 100), { pageIndex: 0, offsetRatio: 0, align: 'center' })
    const lastBottom = bands[19].bottom
    assert.deepEqual(capturePdfScrollAnchor(bands, lastBottom + 500, 100), { pageIndex: 19, offsetRatio: 1, align: 'center' })

    // Scroll clamping at top and bottom bounds
    assert.equal(resolvePdfScrollTop(bands, { pageIndex: 0, offsetRatio: 0, align: 'center' }, clientHeight), 0)
    const maxScrollTop = lastBottom + CONTAINER_PADDING - clientHeight
    assert.equal(
      resolvePdfScrollTop(bands, { pageIndex: 19, offsetRatio: 1, align: 'center' }, clientHeight),
      maxScrollTop,
    )
  }

  // -------------------------------------------------------------------------
  // 7. JSDOM hook test: usePdfPageVisibility anchoredPageRef convergence lock
  // -------------------------------------------------------------------------
  {
    const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
      url: 'http://localhost/',
      pretendToBeVisual: true,
    })
    const env: Record<string, unknown> = {
      window: dom.window,
      document: dom.window.document,
      HTMLElement: dom.window.HTMLElement,
      Element: dom.window.Element,
      Node: dom.window.Node,
      Event: dom.window.Event,
      requestAnimationFrame: (cb: FrameRequestCallback) => setTimeout(() => cb(performance.now()), 0),
      cancelAnimationFrame: (id: number) => clearTimeout(id),
      IS_REACT_ACT_ENVIRONMENT: true,
    }
    const saved = new Map<string, PropertyDescriptor | undefined>()
    for (const [key, value] of Object.entries(env)) {
      saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key))
      Object.defineProperty(globalThis, key, { configurable: true, writable: true, value })
    }

    const { act, createElement, useRef, useState } = await import('react')
    const { createRoot } = await import('react-dom/client')
    const host = dom.window.document.getElementById('root')!
    const root = createRoot(host)

    // Short banner landscape page (index 0: height 240) followed by short page (index 1: height 400)
    // In an 800px viewport aligned at top=0, viewCenter=400 is closer to page 2 mid (472) than page 1 mid (136).
    const shortPages: PdfPageInfo[] = [
      { index: 0, width: 1200, height: 240 },
      { index: 1, width: 612, height: 400 },
    ]
    let latestPage = 1
    let scrollEl: HTMLDivElement | null = null
    const anchoredPageRef: { current: PdfAnchoredPageLock | null } = {
      current: { pageNumber: 1, scrollTop: 0 },
    }

    function Harness({ displayWidth }: { displayWidth: number }) {
      const scrollRef = useRef<HTMLDivElement | null>(null)
      const [currentPage, setCurrentPage] = useState(1)
      const currentPageRef = useRef(currentPage)
      currentPageRef.current = currentPage
      latestPage = currentPage
      const [, setTextViewport] = useState({ top: 0, bottom: 0 })
      const [, setVisiblePages] = useState<number[]>([])
      const [, setRenderTargets] = useState<number[]>([])

      usePdfPageVisibility({
        scrollRef,
        pages: shortPages,
        currentPageRef,
        setCurrentPage,
        setTextViewport,
        setVisiblePages,
        setRenderTargets,
        displayWidth,
        viewportHeight: 800,
        layout: 'single',
        rotation: 0,
        anchoredPageRef,
      })

      return createElement(
        'div',
        {
          ref: (node: HTMLDivElement | null) => {
            scrollRef.current = node
            scrollEl = node
          },
          id: 'scroller',
        },
        createElement('div', { 'data-page-num': '1', id: 'p1' }),
        createElement('div', { 'data-page-num': '2', id: 'p2' }),
      )
    }

    try {
      await act(async () => {
        root.render(createElement(Harness, { displayWidth: 800 }))
      })
      assert.ok(scrollEl)
      const scroller = scrollEl as HTMLDivElement
      Object.defineProperty(scroller, 'clientHeight', { configurable: true, value: 800 })
      scroller.scrollTop = 0
      scroller.getBoundingClientRect = () => ({ top: 0, bottom: 800, left: 0, right: 1000, width: 1000, height: 800, x: 0, y: 0, toJSON: () => ({}) })
      const p1 = scroller.querySelector('#p1') as HTMLDivElement
      const p2 = scroller.querySelector('#p2') as HTMLDivElement
      p1.getBoundingClientRect = () => ({ top: 16 - scroller.scrollTop, bottom: 256 - scroller.scrollTop, left: 0, right: 800, width: 800, height: 240, x: 0, y: 0, toJSON: () => ({}) })
      p2.getBoundingClientRect = () => ({ top: 272 - scroller.scrollTop, bottom: 672 - scroller.scrollTop, left: 0, right: 800, width: 800, height: 400, x: 0, y: 0, toJSON: () => ({}) })

      // Trigger displayWidth change -> usePdfPageVisibility re-runs update() with anchoredPageRef locked at page 1, scrollTop=0
      anchoredPageRef.current = { pageNumber: 1, scrollTop: 0 }
      await act(async () => {
        root.render(createElement(Harness, { displayWidth: 968 }))
      })
      assert.equal(latestPage, 1, 'anchoredPageRef must keep short landscape page 1 from bouncing to page 2')

      // Programmatic scroll event at the same scrollTop must also stay on page 1
      await act(async () => {
        scroller.dispatchEvent(new dom.window.Event('scroll'))
        await new Promise((resolve) => setTimeout(resolve, 20))
      })
      assert.equal(latestPage, 1, 'programmatic scroll event at anchored scrollTop must stay on page 1')

      // User scrolls down by 200px (> 2px) -> lock clears and currentPage advances to page 2
      await act(async () => {
        scroller.scrollTop = 200
        scroller.dispatchEvent(new dom.window.Event('scroll'))
        await new Promise((resolve) => setTimeout(resolve, 20))
      })
      assert.equal(anchoredPageRef.current, null, 'user scroll must clear anchoredPageRef lock')
      assert.equal(latestPage, 2, 'user scroll must advance currentPage to page 2')
    } finally {
      await act(async () => {
        root.unmount()
      })
      for (const [key, desc] of saved) {
        if (desc) Object.defineProperty(globalThis, key, desc)
        else delete (globalThis as Record<string, unknown>)[key]
      }
      dom.window.close()
    }
  }

  // -------------------------------------------------------------------------
  // 8. Source wiring guards
  // -------------------------------------------------------------------------
  {
    const viewerSrc = fs.readFileSync(
      path.join(repoRoot, 'src', 'lightweight-office', 'editors', 'PdfViewer.tsx'),
      'utf8',
    )
    assert.ok(
      viewerSrc.includes('computePdfPageBands(pages, rotation, displayWidth, layout)'),
      'PdfViewer must compute pageBands via shared computePdfPageBands',
    )
    assert.ok(
      viewerSrc.includes('capturePdfScrollAnchor(') && viewerSrc.includes('resolvePdfScrollTop('),
      'PdfViewer must reposition scrollTop via capturePdfScrollAnchor and resolvePdfScrollTop',
    )
    assert.ok(
      viewerSrc.includes('resolvePdfScrollLeft('),
      'PdfViewer must reposition scrollLeft via resolvePdfScrollLeft',
    )
    assert.ok(
      viewerSrc.includes('justRestoredScrollRef.current = true'),
      'PdfViewer must preserve pendingScrollRestoreRef priority over zoom anchoring',
    )
    assert.ok(
      viewerSrc.includes('previous.rotation !== rotation || previous.pages !== pages'),
      'PdfViewer must skip old-width anchoring on rotation or document/pages change',
    )
  }

  console.log('PDF zoom scroll anchor and fit-page decoupling tests passed')
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
