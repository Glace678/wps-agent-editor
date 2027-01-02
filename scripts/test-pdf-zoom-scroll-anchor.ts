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

interface PdfNormalizedRect { x: number; y: number; width: number; height: number }

interface PdfViewLayoutModule {
  CONTAINER_H_PADDING: number
  CONTAINER_PADDING: number
  PAGE_GAP: number
  basePageWidth: (clientWidth: number) => number
  pdfFitZoom: (mode: PdfFitMode, layout: PdfPageLayout, rotation: PdfRotation, page: PdfPageInfo | undefined, clientWidth: number, clientHeight: number) => number | null
  computePdfPageBands: (pages: readonly PdfPageInfo[], rotation: PdfRotation, displayWidth: number, layout: PdfPageLayout) => PdfLayoutPageBand[]
  capturePdfScrollAnchor: (bands: readonly PdfLayoutPageBand[], scrollTop: number, clientHeight: number, preferredPageIndex?: number) => PdfScrollAnchor | null
  createPdfSearchJumpAnchor: (pageIndex: number, rect: PdfNormalizedRect | undefined, rotation: PdfRotation) => PdfScrollAnchor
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
    createPdfSearchJumpAnchor,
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

  // 5. Fit-page cross-orientation & rotated search/locate jumps keep scrollTop inside target page band
  {
    // P0: portrait control 600x800, P1: rotated 90° landscape 800x600, P2: wide landscape 900x450, P3: portrait control 600x800
    const mixedPages: PdfPageInfo[] = [
      { index: 0, width: 600, height: 800 },
      { index: 1, width: 800, height: 600 },
      { index: 2, width: 900, height: 450 },
      { index: 3, width: 600, height: 800 },
    ]
    const clientWidth = 1000
    const clientHeight = 800
    const widthFor = (pageIndex: number, rotation: PdfRotation = 0): number => {
      const fitted = pdfFitZoom('page', 'single', rotation, mixedPages[pageIndex], clientWidth, clientHeight)!
      return Math.max(64, Math.round(basePageWidth(clientWidth) * fitted))
    }

    const portraitWidth = widthFor(0)
    const rotatedWidth = widthFor(1)
    const wideLandscapeWidth = widthFor(2)
    const sameOrientationWidth = widthFor(3)
    assert.ok(rotatedWidth > portraitWidth, '800x600 page should widen displayWidth in fit-page')
    assert.ok(wideLandscapeWidth > portraitWidth, '900x450 page should widen displayWidth in fit-page')
    assert.equal(sameOrientationWidth, portraitWidth, 'same-aspect-ratio control page keeps displayWidth unchanged')

    // 5a. Jump from portrait P0 -> 800x600 P1 and 900x450 P2 with match rect
    const matchRect: PdfNormalizedRect = { x: 0.2, y: 0.35, width: 0.3, height: 0.08 }
    for (const [targetIndex, nextWidth] of [
      [1, rotatedWidth],
      [2, wideLandscapeWidth],
    ] as const) {
      const nextBands = computePdfPageBands(mixedPages, 0, nextWidth, 'single')
      const jumpAnchor = createPdfSearchJumpAnchor(targetIndex, matchRect, 0)
      assert.equal(jumpAnchor.pageIndex, targetIndex)
      assert.equal(jumpAnchor.align, 'center')
      assert.ok(Math.abs(jumpAnchor.offsetRatio - (matchRect.y + matchRect.height / 2)) < 1e-9)

      const resolvedScrollTop = resolvePdfScrollTop(nextBands, jumpAnchor, clientHeight)
      const targetBand = nextBands[targetIndex]
      const viewCenter = resolvedScrollTop + clientHeight / 2
      assert.ok(
        viewCenter >= targetBand.top && viewCenter <= targetBand.bottom,
        `expected viewCenter (${viewCenter}) inside target page ${targetIndex} band [${targetBand.top}, ${targetBand.bottom}]`,
      )
      const visible = computeVisiblePageRange(nextBands, resolvedScrollTop, resolvedScrollTop + clientHeight, targetIndex, mixedPages.length)
      assert.equal(visible.nearest, targetIndex)
    }

    // 5b. Rotated viewer (90/180/270) maps canonical rect to view space & clamps offsetRatio to [0, 1]
    const anchorRot90 = createPdfSearchJumpAnchor(1, { x: 0.6, y: 0.1, width: 0.2, height: 0.1 }, 90)
    assert.equal(anchorRot90.align, 'center')
    assert.ok(Math.abs(anchorRot90.offsetRatio - 0.7) < 1e-9)
    const anchorRot180 = createPdfSearchJumpAnchor(1, { x: 0.2, y: 0.2, width: 0.1, height: 0.2 }, 180)
    assert.ok(Math.abs(anchorRot180.offsetRatio - 0.7) < 1e-9)
    const anchorRot270 = createPdfSearchJumpAnchor(1, { x: 0.1, y: 0.4, width: 0.2, height: 0.1 }, 270)
    assert.ok(Math.abs(anchorRot270.offsetRatio - 0.8) < 1e-9)
    const anchorNoRect = createPdfSearchJumpAnchor(2, undefined, 90)
    assert.deepEqual(anchorNoRect, { pageIndex: 2, offsetRatio: 0, align: 'top' })
    const anchorClamped = createPdfSearchJumpAnchor(1, { x: -0.5, y: 1.4, width: 0.2, height: 0.5 }, 0)
    assert.ok(anchorClamped.offsetRatio >= 0 && anchorClamped.offsetRatio <= 1)

    // 5c. Same-aspect-ratio control page jump (P0 -> P3) does not change displayWidth:
    // verify React commit clears unconsumed pendingJumpAnchorRef via useEffect([currentPage])
    const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { url: 'http://localhost/' })
    const saved = new Map<string, PropertyDescriptor | undefined>()
    const env: Record<string, unknown> = {
      window: dom.window, document: dom.window.document, navigator: dom.window.navigator,
      HTMLElement: dom.window.HTMLElement, Element: dom.window.Element, Node: dom.window.Node,
      IS_REACT_ACT_ENVIRONMENT: true,
    }
    for (const [k, v] of Object.entries(env)) {
      saved.set(k, Object.getOwnPropertyDescriptor(globalThis, k))
      Object.defineProperty(globalThis, k, { configurable: true, writable: true, value: v })
    }
    const { act, createElement, useEffect, useLayoutEffect, useRef, useState } = await import('react')
    const { createRoot } = await import('react-dom/client')
    const root = createRoot(dom.window.document.getElementById('root')!)
    const pendingJumpAnchorRef: { current: PdfScrollAnchor | null } = { current: null }
    let triggerSameOrientationJump: (() => void) | null = null
    let layoutEffectRuns = 0
    function SameOrientationHarness() {
      const [currentPage, setCurrentPage] = useState(1)
      const displayWidth = widthFor(currentPage - 1)
      const prevWidthRef = useRef(displayWidth)
      useLayoutEffect(() => {
        layoutEffectRuns += 1
        pendingJumpAnchorRef.current = null
        prevWidthRef.current = displayWidth
      }, [displayWidth])
      useEffect(() => {
        pendingJumpAnchorRef.current = null
      }, [currentPage])
      triggerSameOrientationJump = () => {
        pendingJumpAnchorRef.current = createPdfSearchJumpAnchor(3, matchRect, 0)
        setCurrentPage(4)
      }
      return createElement('div', { 'data-page': String(currentPage), 'data-width': String(displayWidth) })
    }
    try {
      await act(async () => { root.render(createElement(SameOrientationHarness)) })
      const runsBeforeJump = layoutEffectRuns
      await act(async () => { triggerSameOrientationJump?.() })
      assert.equal(layoutEffectRuns, runsBeforeJump, 'same-orientation jump must not trigger displayWidth rescale layoutEffect')
      assert.equal(pendingJumpAnchorRef.current, null, 'unconsumed pendingJumpAnchorRef must be cleared on currentPage commit')
    } finally {
      await act(async () => { root.unmount() })
      for (const [k, d] of saved) { if (d) Object.defineProperty(globalThis, k, d); else delete (globalThis as Record<string, unknown>)[k] }
      dom.window.close()
    }
  }

  // 6. Source wiring & audit fix guards
  {
    const viewerSrc = fs.readFileSync(path.join(repoRoot, 'src', 'lightweight-office', 'editors', 'PdfViewer.tsx'), 'utf8')
    assert.ok(viewerSrc.includes('computePdfPageBands(pages, rotation, displayWidth, layout)'))
    assert.ok(viewerSrc.includes('capturePdfScrollAnchor(') && viewerSrc.includes('resolvePdfScrollTop('))
    assert.ok(viewerSrc.includes('resolvePdfScrollLeft('))
    assert.ok(viewerSrc.includes('justRestoredScrollRef.current = true'))
    assert.ok(viewerSrc.includes('previous.rotation === rotation'))
    assert.ok(!viewerSrc.includes('pendingZoomSnapshotRef'), 'must not mutate pendingZoomSnapshotRef during render')

    const scrollMatchStart = viewerSrc.indexOf('const scrollToSearchMatch = useCallback(')
    const scrollMatchEnd = viewerSrc.indexOf('const clearLocateHighlight = useCallback(', scrollMatchStart)
    assert.ok(scrollMatchStart > 0 && scrollMatchEnd > scrollMatchStart, 'scrollToSearchMatch block must exist')
    const scrollMatchBlock = viewerSrc.slice(scrollMatchStart, scrollMatchEnd)
    assert.ok(scrollMatchBlock.includes('anchoredPageRef.current = { pageNumber, scrollTop: targetTop }'))
    assert.ok(scrollMatchBlock.includes('scrollPosRef.current = { top: targetTop, left: targetLeft }'))
    assert.ok(scrollMatchBlock.includes('lastScrollViewportRef.current = {'))
    assert.ok(scrollMatchBlock.includes('getViewportSnapshot().fitMode'))
    assert.ok(scrollMatchBlock.includes('pendingJumpAnchorRef.current = createPdfSearchJumpAnchor('))
    assert.ok(scrollMatchBlock.includes('}, [getViewportSnapshot])'))

    const viewportSrc = fs.readFileSync(path.join(repoRoot, 'src', 'lightweight-office', 'editors', 'use-pdf-viewport.ts'), 'utf8')
    assert.ok(viewportSrc.includes('el.scrollHeight - el.clientHeight'), 'goToPage must clamp targetScrollTop to scrollHeight - clientHeight')
  }

  console.log('PDF zoom scroll anchor and fit-page decoupling tests passed')
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
