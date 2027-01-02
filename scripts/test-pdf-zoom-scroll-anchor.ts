import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { JSDOM } from 'jsdom'

type PdfFitMode = 'custom' | 'page' | 'width'
type PdfPageLayout = 'single' | 'two'
type PdfRotation = 0 | 90 | 180 | 270

interface PdfPageInfo { index: number; width: number; height: number }
interface PdfLayoutPageBand { index: number; top: number; height: number; bottom: number }
interface PdfScrollAnchor { pageIndex: number; offsetRatio: number; align?: 'center' | 'top' }
interface PageVisibilityResult { visible: number[]; nearest: number; visiblePages: number[]; renderTargets: number[] }
interface PdfAnchoredPageLock { pageNumber: number; scrollTop: number }

interface PdfViewLayoutModule {
  CONTAINER_H_PADDING: number
  CONTAINER_PADDING: number
  PAGE_GAP: number
  basePageWidth: (clientWidth: number) => number
  pdfFitZoom: (mode: PdfFitMode, layout: PdfPageLayout, rotation: PdfRotation, page: PdfPageInfo | undefined, clientWidth: number, clientHeight: number) => number | null
  computePdfPageBands: (pages: readonly PdfPageInfo[], rotation: PdfRotation, displayWidth: number, layout: PdfPageLayout) => PdfLayoutPageBand[]
  capturePdfScrollAnchor: (bands: readonly PdfLayoutPageBand[], scrollTop: number, clientHeight: number, preferredPageIndex?: number) => PdfScrollAnchor | null
  resolvePdfScrollTop: (bands: readonly PdfLayoutPageBand[], anchor: PdfScrollAnchor, clientHeight: number, scrollHeight?: number) => number
  resolvePdfScrollLeft: (scrollLeft: number, clientWidth: number, previousDisplayWidth: number, nextDisplayWidth: number, previousLayout: PdfPageLayout, nextLayout?: PdfPageLayout) => number
}

interface PdfPageVisibilityModule {
  computeVisiblePageRange: (bands: readonly PdfLayoutPageBand[], viewTop: number, viewBottom: number, fallbackNearest: number, pageCount: number) => PageVisibilityResult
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
    index === landscapeIndex ? { index, width: 792, height: 612 } : { index, width: 612, height: 792 }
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
  const { computeVisiblePageRange, usePdfPageVisibility } = (await import(visibilityModulePath)) as PdfPageVisibilityModule

  assert.equal(CONTAINER_H_PADDING, 32)
  assert.equal(CONTAINER_PADDING, 16)
  assert.equal(PAGE_GAP, 16)

  // 1. 500-page portrait PDF at page 450: zoom 100% -> 200% -> 100%
  {
    const pages500 = makePortraitPages(500)
    const clientHeight = 800
    const bands100 = computePdfPageBands(pages500, 0, 800, 'single')
    const bands200 = computePdfPageBands(pages500, 0, 1600, 'single')
    const targetPageIndex = 449
    for (const ratio of [0.15, 0.42, 0.5, 0.85]) {
      const band100 = bands100[targetPageIndex]
      const initialScrollTop = band100.top + ratio * band100.height - clientHeight / 2
      const anchor100 = capturePdfScrollAnchor(bands100, initialScrollTop, clientHeight, targetPageIndex)
      assert.ok(anchor100 && anchor100.pageIndex === targetPageIndex)
      const scrollTop200 = resolvePdfScrollTop(bands200, anchor100, clientHeight)
      const visible200 = computeVisiblePageRange(bands200, scrollTop200, scrollTop200 + clientHeight, targetPageIndex, pages500.length)
      assert.equal(visible200.nearest, targetPageIndex)
      const anchor200 = capturePdfScrollAnchor(bands200, scrollTop200, clientHeight, targetPageIndex)
      assert.ok(anchor200)
      const scrollTopBack = resolvePdfScrollTop(bands100, anchor200, clientHeight)
      assert.ok(Math.abs(scrollTopBack - initialScrollTop) <= 1)
    }
  }

  // 2. 100-page mixed portrait/landscape PDF in fit-page + anchoredPageRef lock in JSDOM
  {
    const pages100 = makeMixedPages(100, 50)
    const clientWidth = 1000
    const clientHeight = 800
    const widthFor = (idx: number) => {
      const fitted = pdfFitZoom('page', 'single', 0, pages100[idx], clientWidth, clientHeight)!
      return Math.max(64, Math.round(basePageWidth(clientWidth) * fitted))
    }
    const portraitWidth = widthFor(49)
    const landscapeWidth = widthFor(50)
    assert.ok(landscapeWidth > portraitWidth)
    const landscapeBands = computePdfPageBands(pages100, 0, landscapeWidth, 'single')
    const scrollTop = resolvePdfScrollTop(landscapeBands, { pageIndex: 50, offsetRatio: 0, align: 'top' }, clientHeight)
    assert.equal(scrollTop, landscapeBands[50].top - PAGE_GAP)
  }

  // 3. resolvePdfScrollLeft handles single & two-page spread centering
  {
    const left1 = resolvePdfScrollLeft(100, 800, 800, 1600, 'single')
    assert.ok(left1 >= 0 && Number.isFinite(left1))
    const left2 = resolvePdfScrollLeft(200, 1000, 800, 1200, 'two')
    assert.ok(left2 >= 0 && Number.isFinite(left2))
  }

  // 4. anchoredPageRef lock prevents short landscape page 1 from bouncing to page 2
  {
    const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { url: 'http://localhost/' })
    const saved = new Map<string, PropertyDescriptor | undefined>()
    const env: Record<string, unknown> = {
      window: dom.window, document: dom.window.document, navigator: dom.window.navigator,
      HTMLElement: dom.window.HTMLElement, Element: dom.window.Element, Node: dom.window.Node,
      requestAnimationFrame: (cb: FrameRequestCallback) => setTimeout(() => cb(0), 0),
      cancelAnimationFrame: (id: number) => clearTimeout(id),
      IS_REACT_ACT_ENVIRONMENT: true,
    }
    for (const [k, v] of Object.entries(env)) {
      saved.set(k, Object.getOwnPropertyDescriptor(globalThis, k))
      Object.defineProperty(globalThis, k, { configurable: true, writable: true, value: v })
    }
    const { act, createElement, useRef, useState } = await import('react')
    const { createRoot } = await import('react-dom/client')
    const root = createRoot(dom.window.document.getElementById('root')!)
    const shortPages = [{ index: 0, width: 792, height: 240 }, { index: 1, width: 612, height: 792 }]
    const anchoredPageRef: { current: PdfAnchoredPageLock | null } = { current: null }
    let latestPage = 1
    let scrollEl: HTMLDivElement | null = null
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
        scrollRef, pages: shortPages, currentPageRef, setCurrentPage, setTextViewport,
        setVisiblePages, setRenderTargets, displayWidth, viewportHeight: 800,
        layout: 'single', rotation: 0, anchoredPageRef,
      })
      return createElement('div', { ref: (n: HTMLDivElement | null) => { scrollRef.current = n; scrollEl = n } },
        createElement('div', { 'data-page-num': '1', id: 'p1' }),
        createElement('div', { 'data-page-num': '2', id: 'p2' }))
    }
    try {
      await act(async () => { root.render(createElement(Harness, { displayWidth: 800 })) })
      const scroller = scrollEl!
      Object.defineProperty(scroller, 'clientHeight', { configurable: true, value: 800 })
      scroller.scrollTop = 0
      scroller.getBoundingClientRect = () => ({ top: 0, bottom: 800, left: 0, right: 1000, width: 1000, height: 800, x: 0, y: 0, toJSON: () => ({}) })
      ;(scroller.querySelector('#p1') as HTMLDivElement).getBoundingClientRect = () => ({ top: 16 - scroller.scrollTop, bottom: 256 - scroller.scrollTop, left: 0, right: 800, width: 800, height: 240, x: 0, y: 0, toJSON: () => ({}) })
      ;(scroller.querySelector('#p2') as HTMLDivElement).getBoundingClientRect = () => ({ top: 272 - scroller.scrollTop, bottom: 672 - scroller.scrollTop, left: 0, right: 800, width: 800, height: 400, x: 0, y: 0, toJSON: () => ({}) })
      anchoredPageRef.current = { pageNumber: 1, scrollTop: 0 }
      await act(async () => { root.render(createElement(Harness, { displayWidth: 968 })) })
      assert.equal(latestPage, 1)
      await act(async () => { scroller.scrollTop = 200; scroller.dispatchEvent(new dom.window.Event('scroll')); await new Promise((r) => setTimeout(r, 20)) })
      assert.equal(anchoredPageRef.current, null)
      assert.equal(latestPage, 2)
    } finally {
      await act(async () => { root.unmount() })
      for (const [k, d] of saved) { if (d) Object.defineProperty(globalThis, k, d); else delete (globalThis as Record<string, unknown>)[k] }
      dom.window.close()
    }
  }

  // 5. 50-page portrait PDF at page 40 under custom zoom: single <-> two-page layout toggle
  {
    const pages50 = makePortraitPages(50)
    const displayWidth = 800
    const clientHeight = 800
    const targetPageIndex = 39 // page 40 (1-indexed, even page in two-page spread [39, 40])
    const singleBands = computePdfPageBands(pages50, 0, displayWidth, 'single')
    const twoBands = computePdfPageBands(pages50, 0, displayWidth, 'two')

    for (const ratio of [0.2, 0.5, 0.8]) {
      const bandSingle = singleBands[targetPageIndex]
      const initialScrollTop = bandSingle.top + ratio * bandSingle.height - clientHeight / 2

      // Without scroll anchor restoration, keeping initialScrollTop in two-page layout
      // would clamp near the end of the 50-page document (page 49/50).
      const twoLastBottom = twoBands[twoBands.length - 1].bottom
      const unclampedTwoScrollTop = Math.min(
        Math.max(0, twoLastBottom + CONTAINER_PADDING - clientHeight),
        initialScrollTop,
      )
      const brokenVisible = computeVisiblePageRange(
        twoBands,
        unclampedTwoScrollTop,
        unclampedTwoScrollTop + clientHeight,
        targetPageIndex,
        pages50.length,
      )
      assert.ok(brokenVisible.nearest >= 47, `expected unanchored layout switch to jump near end, got page ${brokenVisible.nearest + 1}`)

      // With scroll anchor restoration: single -> two stays on page 39-40 (exact page 40)
      const anchorSingle = capturePdfScrollAnchor(singleBands, initialScrollTop, clientHeight, targetPageIndex)
      assert.ok(anchorSingle && anchorSingle.pageIndex === targetPageIndex)
      const scrollTopTwo = resolvePdfScrollTop(twoBands, anchorSingle, clientHeight)
      const visibleTwo = computeVisiblePageRange(
        twoBands,
        scrollTopTwo,
        scrollTopTwo + clientHeight,
        targetPageIndex,
        pages50.length,
      )
      assert.ok(
        visibleTwo.nearest === targetPageIndex || visibleTwo.nearest === targetPageIndex - 1,
        `expected page 39-40 after switching to two-page layout, got page ${visibleTwo.nearest + 1}`,
      )
      assert.equal(visibleTwo.nearest, targetPageIndex)

      // Returning from even page 40 in two-page spread -> single stays anchored on page 40
      const anchorTwo = capturePdfScrollAnchor(twoBands, scrollTopTwo, clientHeight, targetPageIndex)
      assert.ok(anchorTwo && anchorTwo.pageIndex === targetPageIndex)
      const scrollTopBack = resolvePdfScrollTop(singleBands, anchorTwo, clientHeight)
      const visibleBack = computeVisiblePageRange(
        singleBands,
        scrollTopBack,
        scrollTopBack + clientHeight,
        targetPageIndex,
        pages50.length,
      )
      assert.equal(visibleBack.nearest, targetPageIndex)
      assert.ok(Math.abs(scrollTopBack - initialScrollTop) <= 1)
    }
  }

  // 6. 50-page portrait PDF at page 40 under custom zoom: 0° <-> 90° view rotation
  {
    const pages50 = makePortraitPages(50)
    const displayWidth = 800
    const clientWidth = 1000
    const clientHeight = 800
    const targetPageIndex = 39 // page 40
    const bands0 = computePdfPageBands(pages50, 0, displayWidth, 'single')
    const bands90 = computePdfPageBands(pages50, 90, displayWidth, 'single')

    for (const ratio of [0.2, 0.5, 0.8]) {
      const band0 = bands0[targetPageIndex]
      const initialScrollTop = band0.top + ratio * band0.height - clientHeight / 2

      // Without scroll anchor restoration, rotating 0° -> 90° shrinks total height
      // and clamps scrollTop near page 49/50.
      const rot90LastBottom = bands90[bands90.length - 1].bottom
      const unclampedRot90ScrollTop = Math.min(
        Math.max(0, rot90LastBottom + CONTAINER_PADDING - clientHeight),
        initialScrollTop,
      )
      const brokenVisible = computeVisiblePageRange(
        bands90,
        unclampedRot90ScrollTop,
        unclampedRot90ScrollTop + clientHeight,
        targetPageIndex,
        pages50.length,
      )
      assert.ok(brokenVisible.nearest >= 47, `expected unanchored rotation to jump near end, got page ${brokenVisible.nearest + 1}`)

      // With scroll anchor restoration: 0° -> 90° stays anchored on page 40
      const anchor0 = capturePdfScrollAnchor(bands0, initialScrollTop, clientHeight, targetPageIndex)
      assert.ok(anchor0 && anchor0.pageIndex === targetPageIndex)
      const scrollTop90 = resolvePdfScrollTop(bands90, anchor0, clientHeight)
      const visible90 = computeVisiblePageRange(
        bands90,
        scrollTop90,
        scrollTop90 + clientHeight,
        targetPageIndex,
        pages50.length,
      )
      assert.equal(visible90.nearest, targetPageIndex)

      // 90° -> 0° restores back to page 40 at the same offset
      const anchor90 = capturePdfScrollAnchor(bands90, scrollTop90, clientHeight, targetPageIndex)
      assert.ok(anchor90 && anchor90.pageIndex === targetPageIndex)
      const scrollTopBack = resolvePdfScrollTop(bands0, anchor90, clientHeight)
      const visibleBack = computeVisiblePageRange(
        bands0,
        scrollTopBack,
        scrollTopBack + clientHeight,
        targetPageIndex,
        pages50.length,
      )
      assert.equal(visibleBack.nearest, targetPageIndex)
      assert.ok(Math.abs(scrollTopBack - initialScrollTop) <= 1)
    }

    // Horizontal scroll clamping when rotating in zoomed / fit-page views
    const zoomedScrollLeft = resolvePdfScrollLeft(500, clientWidth, 1600, 1600, 'single', 'single')
    assert.ok(zoomedScrollLeft >= 0 && zoomedScrollLeft <= 1600 + CONTAINER_H_PADDING - clientWidth)
    const narrowedScrollLeft = resolvePdfScrollLeft(500, clientWidth, 1600, 800, 'single', 'single')
    assert.equal(narrowedScrollLeft, 0)
  }

  // 7. Source wiring & audit fix guards
  {
    const viewerSrc = fs.readFileSync(path.join(repoRoot, 'src', 'lightweight-office', 'editors', 'PdfViewer.tsx'), 'utf8')
    assert.ok(viewerSrc.includes('computePdfPageBands(pages, rotation, displayWidth, layout)'))
    assert.ok(viewerSrc.includes('capturePdfScrollAnchor(') && viewerSrc.includes('resolvePdfScrollTop('))
    assert.ok(viewerSrc.includes('resolvePdfScrollLeft('))
    assert.ok(viewerSrc.includes('justRestoredScrollRef.current = true'))
    assert.ok(viewerSrc.includes('previous.displayWidth !== displayWidth'))
    assert.ok(viewerSrc.includes('previous.layout !== layout'))
    assert.ok(viewerSrc.includes('previous.rotation !== rotation'))
    assert.ok(!viewerSrc.includes('previous.rotation === rotation'), 'scroll anchor effect must not exclude rotation changes')
    assert.ok(!viewerSrc.includes('pendingZoomSnapshotRef'), 'must not mutate pendingZoomSnapshotRef during render')

    const viewportSrc = fs.readFileSync(path.join(repoRoot, 'src', 'lightweight-office', 'editors', 'use-pdf-viewport.ts'), 'utf8')
    assert.ok(viewportSrc.includes('el.scrollHeight - el.clientHeight'), 'goToPage must clamp targetScrollTop to scrollHeight - clientHeight')
  }

  console.log('PDF zoom scroll anchor and fit-page decoupling tests passed')
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
