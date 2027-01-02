import assert from 'node:assert/strict'
import { performance } from 'node:perf_hooks'
import { JSDOM } from 'jsdom'

type PdfPageLayout = 'single' | 'two'
type PdfRotation = 0 | 90 | 180 | 270

interface PdfPageInfo {
  index: number
  width: number
  height: number
}

interface PdfPageBand {
  index: number
  top: number
  bottom: number
}

interface PdfLayoutPageBand extends PdfPageBand {
  height: number
}

interface TextViewportBand {
  top: number
  bottom: number
}

interface PageVisibilityResult {
  visible: number[]
  nearest: number
  visiblePages: number[]
  renderTargets: number[]
}

interface PdfViewLayoutModule {
  computePdfPageBands: (
    pages: readonly PdfPageInfo[],
    rotation: PdfRotation,
    displayWidth: number,
    layout: PdfPageLayout,
  ) => PdfLayoutPageBand[]
}

interface PdfPageVisibilityModule {
  TEXT_VIEWPORT_HYSTERESIS_PX: number
  computeRenderTargets: (activeVisible: readonly number[], pageCount: number) => number[]
  computeVisiblePageRange: (
    bands: readonly PdfPageBand[],
    viewTop: number,
    viewBottom: number,
    fallbackNearest: number,
    pageCount: number,
  ) => PageVisibilityResult
  findFirstIntersectingBand: (bands: readonly PdfPageBand[], viewTop: number) => number
  measurePageBands: (element: HTMLElement) => PdfPageBand[]
  shouldUpdateTextViewport: (
    previous: TextViewportBand | null,
    nextTop: number,
    nextBottom: number,
    hysteresis?: number,
  ) => boolean
  usePdfPageVisibility: (options: {
    scrollRef: { current: HTMLDivElement | null }
    pages: PdfPageInfo[]
    pageBands?: readonly PdfPageBand[]
    currentPageRef: { current: number }
    setCurrentPage: (value: number | ((prev: number) => number)) => void
    setTextViewport: (
      value: TextViewportBand | ((prev: TextViewportBand) => TextViewportBand),
    ) => void
    setVisiblePages: (value: number[] | ((prev: number[]) => number[])) => void
    setRenderTargets: (value: number[] | ((prev: number[]) => number[])) => void
    displayWidth: number
    viewportHeight: number
    layout: string
    rotation: number
  }) => void
}

const layoutModulePath = '../src/lightweight-office/editors/pdf-view-layout'
const visibilityModulePath = '../src/lightweight-office/editors/use-pdf-page-visibility'

async function main() {
const { computePdfPageBands } = (await import(layoutModulePath)) as PdfViewLayoutModule
const {
  TEXT_VIEWPORT_HYSTERESIS_PX,
  computeRenderTargets,
  computeVisiblePageRange,
  findFirstIntersectingBand,
  measurePageBands,
  shouldUpdateTextViewport,
  usePdfPageVisibility,
} = (await import(visibilityModulePath)) as PdfPageVisibilityModule

const PAGE_GAP = 16
const CONTAINER_PADDING = 16

function buildSinglePageBands(heights: readonly number[]): PdfPageBand[] {
  const bands: PdfPageBand[] = []
  let cursor = CONTAINER_PADDING
  for (let index = 0; index < heights.length; index += 1) {
    const height = heights[index]
    bands.push({ index, top: cursor, bottom: cursor + height })
    cursor += height + PAGE_GAP
  }
  return bands
}

function buildTwoPageBands(heights: readonly number[]): PdfPageBand[] {
  const bands: PdfPageBand[] = []
  let cursor = CONTAINER_PADDING
  for (let index = 0; index < heights.length; index += 2) {
    const leftHeight = heights[index]
    const rightHeight = heights[index + 1]
    bands.push({ index, top: cursor, bottom: cursor + leftHeight })
    if (rightHeight !== undefined) {
      bands.push({ index: index + 1, top: cursor, bottom: cursor + rightHeight })
    }
    const rowHeight = Math.max(leftHeight, rightHeight ?? 0)
    cursor += rowHeight + PAGE_GAP
  }
  return bands
}

function linearReference(
  bands: readonly PdfPageBand[],
  viewTop: number,
  viewBottom: number,
  fallbackNearest: number,
  pageCount: number,
) {
  const visible: number[] = []
  let nearest = fallbackNearest
  let nearestDistance = Number.POSITIVE_INFINITY
  const viewCenter = (viewTop + viewBottom) / 2
  for (const band of bands) {
    if (band.bottom >= viewTop && band.top <= viewBottom) {
      visible.push(band.index)
    }
    const distance = Math.abs((band.top + band.bottom) / 2 - viewCenter)
    if (distance < nearestDistance) {
      nearest = band.index
      nearestDistance = distance
    }
  }
  const visiblePages = visible.length > 0 ? visible : [nearest]
  return {
    visible,
    nearest,
    currentPage: nearest + 1,
    visiblePages,
    renderTargets: computeRenderTargets(visiblePages, pageCount),
  }
}

function assertParity(
  label: string,
  bands: readonly PdfPageBand[],
  scrollPositions: readonly number[],
  viewportHeight: number,
) {
  const pageCount = bands.length
  let currentPage = 1
  for (const viewTop of scrollPositions) {
    const viewBottom = viewTop + viewportHeight
    const expected = linearReference(bands, viewTop, viewBottom, currentPage - 1, pageCount)
    const actual = computeVisiblePageRange(bands, viewTop, viewBottom, currentPage - 1, pageCount)
    assert.deepEqual(
      actual.visiblePages,
      expected.visiblePages,
      `${label} @ scrollTop=${viewTop}: visiblePages mismatch`,
    )
    assert.equal(
      actual.nearest + 1,
      expected.currentPage,
      `${label} @ scrollTop=${viewTop}: currentPage mismatch`,
    )
    assert.deepEqual(
      actual.renderTargets,
      expected.renderTargets,
      `${label} @ scrollTop=${viewTop}: renderTargets mismatch`,
    )
    currentPage = actual.nearest + 1
  }
}

// ---------------------------------------------------------------------------
// 1. Unit parity tests: single-page layout (uniform & variable heights)
// ---------------------------------------------------------------------------
{
  const heights500 = Array.from({ length: 500 }, () => 1000)
  const singleBands = buildSinglePageBands(heights500)
  const lastBand = singleBands[singleBands.length - 1]
  const midBand = singleBands[250]

  assertParity(
    'single-page-500',
    singleBands,
    [
      -200, // above top
      0, // top
      16, // exact first page top
      500, // mid first page
      1016, // exact first page bottom / gap start
      1024, // inside gap
      midBand.top - 400, // middle
      midBand.top,
      midBand.top + 500,
      lastBand.top - 300, // near bottom
      lastBand.top,
      lastBand.bottom - 800, // bottom
      lastBand.bottom + 500, // below bottom
    ],
    800,
  )

  // Tiny viewport strictly inside a 16px page gap
  assertParity('single-page-gap-only', singleBands, [1017, 1020, 1024, 1028], 4)

  // Variable heights including extreme tall-next-to-short pages
  const variableHeights = [10000, 100, 1200, 400, 900, 2500, 300, 800]
  const variableBands = buildSinglePageBands(variableHeights)
  assertParity(
    'single-page-variable',
    variableBands,
    [0, 5000, 9990, 10020, 10150, 11500, 15000, 20000],
    20,
  )
}

// ---------------------------------------------------------------------------
// 2. Unit parity tests: two-page spread layout (equal, mixed heights, odd)
// ---------------------------------------------------------------------------
{
  const heights500 = Array.from({ length: 500 }, () => 1000)
  const twoBands = buildTwoPageBands(heights500)
  const lastBand = twoBands[twoBands.length - 1]
  const midBand = twoBands[250]

  assertParity(
    'two-page-500-uniform',
    twoBands,
    [
      -100,
      0,
      16,
      500,
      1020,
      midBand.top - 200,
      midBand.top,
      midBand.top + 600,
      lastBand.top - 400,
      lastBand.top,
      lastBand.bottom - 800,
      lastBand.bottom + 500, // below bottom: verifies left page wins tie
    ],
    800,
  )

  // Mixed heights within the same two-page row (left taller than right, and right taller than left)
  const mixedHeights = [1000, 500, 500, 1000, 1200, 400, 700] // odd count (7 pages)
  const mixedTwoBands = buildTwoPageBands(mixedHeights)
  const maxBottom = Math.max(...mixedTwoBands.map((b) => b.bottom))
  const sweepPositions: number[] = []
  for (let y = -50; y <= maxBottom + 100; y += 75) sweepPositions.push(y)
  assertParity('two-page-mixed-odd', mixedTwoBands, sweepPositions, 600)
}

// ---------------------------------------------------------------------------
// 3. Unit tests: empty bands, findFirstIntersectingBand, and hysteresis
// ---------------------------------------------------------------------------
{
  const emptyResult = computeVisiblePageRange([], 0, 800, 0, 0)
  assert.deepEqual(emptyResult.visible, [])
  assert.equal(emptyResult.nearest, 0)
  assert.deepEqual(emptyResult.visiblePages, [0])
  assert.deepEqual(emptyResult.renderTargets, [])
  assert.equal(findFirstIntersectingBand([], 100), 0)

  // Hysteresis behavior
  assert.equal(shouldUpdateTextViewport(null, 0, 800), true, 'initial measurement must update')
  const committed: TextViewportBand = { top: 0, bottom: 800 }
  assert.equal(shouldUpdateTextViewport(committed, 0, 800), false, 'identical viewport must not update')
  assert.equal(
    shouldUpdateTextViewport(committed, TEXT_VIEWPORT_HYSTERESIS_PX - 1, 800 + TEXT_VIEWPORT_HYSTERESIS_PX - 1),
    false,
    'scroll within hysteresis buffer must not update',
  )
  assert.equal(
    shouldUpdateTextViewport(committed, TEXT_VIEWPORT_HYSTERESIS_PX, 800 + TEXT_VIEWPORT_HYSTERESIS_PX),
    true,
    'scroll reaching hysteresis threshold must update',
  )
  assert.equal(
    shouldUpdateTextViewport({ top: 1000, bottom: 1800 }, 1000 - TEXT_VIEWPORT_HYSTERESIS_PX, 1800 - TEXT_VIEWPORT_HYSTERESIS_PX),
    true,
    'upward scroll reaching hysteresis threshold must update',
  )
  assert.equal(
    shouldUpdateTextViewport(committed, 0, 900),
    true,
    'clientHeight change must update immediately',
  )
}

// ---------------------------------------------------------------------------
// 4. Unit test: measurePageBands with mock DOM container (non-zero scrollTop)
// ---------------------------------------------------------------------------
{
  const viewportTop = 48
  const currentScrollTop = 1200
  const mockPages = [
    { dataset: { pageNum: '2' }, getBoundingClientRect: () => ({ top: 1032 - currentScrollTop + viewportTop, bottom: 2032 - currentScrollTop + viewportTop }) },
    { dataset: { pageNum: '1' }, getBoundingClientRect: () => ({ top: 16 - currentScrollTop + viewportTop, bottom: 1016 - currentScrollTop + viewportTop }) },
  ]
  const mockElement = {
    scrollTop: currentScrollTop,
    clientHeight: 800,
    getBoundingClientRect: () => ({ top: viewportTop, bottom: viewportTop + 800, height: 800 }),
    querySelectorAll: () => mockPages,
  } as unknown as HTMLElement

  const measured = measurePageBands(mockElement)
  assert.deepEqual(measured, [
    { index: 0, top: 16, bottom: 1016 },
    { index: 1, top: 1032, bottom: 2032 },
  ])
}

// ---------------------------------------------------------------------------
// 5. 7-run A/B benchmark: 500-page PDF, 60 frames, 20px per frame
// ---------------------------------------------------------------------------
interface MockDomContainer {
  element: HTMLElement
  setScrollTop: (value: number) => void
  getDomQueryCount: () => number
  resetDomQueryCount: () => void
}

function createMock500PageDom(pageCount: number, pageHeight: number, clientHeight: number): MockDomContainer {
  const viewportTop = 48
  let scrollTop = 0
  let domQueryCount = 0
  const pageNodes = Array.from({ length: pageCount }, (_, index) => {
    const bandTop = CONTAINER_PADDING + index * (pageHeight + PAGE_GAP)
    const bandBottom = bandTop + pageHeight
    return {
      dataset: { pageNum: String(index + 1) },
      getBoundingClientRect() {
        domQueryCount += 1
        return {
          top: bandTop - scrollTop + viewportTop,
          bottom: bandBottom - scrollTop + viewportTop,
          height: pageHeight,
        }
      },
    }
  })

  const element = {
    get scrollTop() {
      return scrollTop
    },
    get clientHeight() {
      return clientHeight
    },
    getBoundingClientRect() {
      return { top: viewportTop, bottom: viewportTop + clientHeight, height: clientHeight }
    },
    querySelectorAll() {
      return pageNodes
    },
  } as unknown as HTMLElement

  return {
    element,
    setScrollTop(value: number) {
      scrollTop = value
    },
    getDomQueryCount: () => domQueryCount,
    resetDomQueryCount() {
      domQueryCount = 0
    },
  }
}

function percentile(sorted: readonly number[], p: number): number {
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))
  return sorted[idx]
}

const PAGE_COUNT = 500
const PAGE_HEIGHT = 1000
const VIEWPORT_HEIGHT = 800
const FRAMES = 60
const STEP_PX = 20
const RUNS = 7

const baselineFrameTimes: number[] = []
const candidateFrameTimes: number[] = []
let baselineTotalQueries = 0
let candidateTotalQueries = 0
let baselineViewportUpdates = 0
let candidateViewportUpdates = 0

// Warm up JIT before timed runs
for (let warmup = 0; warmup < 2; warmup += 1) {
  const dom = createMock500PageDom(PAGE_COUNT, PAGE_HEIGHT, VIEWPORT_HEIGHT)
  const bands = measurePageBands(dom.element)
  for (let frame = 0; frame < FRAMES; frame += 1) {
    const viewTop = frame * STEP_PX
    computeVisiblePageRange(bands, viewTop, viewTop + VIEWPORT_HEIGHT, 0, PAGE_COUNT)
  }
}

for (let run = 0; run < RUNS; run += 1) {
  // --- Baseline: linear DOM scan + per-frame setTextViewport ---
  const baseDom = createMock500PageDom(PAGE_COUNT, PAGE_HEIGHT, VIEWPORT_HEIGHT)
  let baseCurrentPage = 1
  let basePrevViewport: TextViewportBand = { top: -1, bottom: -1 }
  let baseUpdates = 0
  const baseResults: Array<{ currentPage: number; visiblePages: number[]; renderTargets: number[] }> = []

  for (let frame = 0; frame < FRAMES; frame += 1) {
    baseDom.setScrollTop(frame * STEP_PX)
    const t0 = performance.now()
    const viewport = baseDom.element.getBoundingClientRect()
    const visible: number[] = []
    let nearest = baseCurrentPage - 1
    let nearestDistance = Number.POSITIVE_INFINITY
    baseDom.element.querySelectorAll<HTMLElement>('[data-page-num]').forEach((page) => {
      const index = Math.max(0, Number(page.dataset.pageNum) - 1)
      const rect = page.getBoundingClientRect()
      if (rect.bottom >= viewport.top && rect.top <= viewport.bottom) visible.push(index)
      const distance = Math.abs((rect.top + rect.bottom) / 2 - (viewport.top + viewport.height / 2))
      if (distance < nearestDistance) {
        nearest = index
        nearestDistance = distance
      }
    })
    baseCurrentPage = nearest + 1
    const viewTop = baseDom.element.scrollTop
    const viewBottom = viewTop + baseDom.element.clientHeight
    if (basePrevViewport.top !== viewTop || basePrevViewport.bottom !== viewBottom) {
      basePrevViewport = { top: viewTop, bottom: viewBottom }
      baseUpdates += 1
    }
    const visiblePages = visible.length > 0 ? visible : [nearest]
    const renderTargets = computeRenderTargets(visiblePages, PAGE_COUNT)
    const t1 = performance.now()
    baselineFrameTimes.push(t1 - t0)
    if (run === 0) {
      baseResults.push({ currentPage: baseCurrentPage, visiblePages, renderTargets })
    }
  }

  // --- Candidate: precomputed pageBands + binary search + hysteresis ---
  const candDom = createMock500PageDom(PAGE_COUNT, PAGE_HEIGHT, VIEWPORT_HEIGHT)
  let candCurrentPage = 1
  let candCommittedViewport: TextViewportBand | null = null
  let candUpdates = 0
  const pageBands = measurePageBands(candDom.element)

  for (let frame = 0; frame < FRAMES; frame += 1) {
    candDom.setScrollTop(frame * STEP_PX)
    const t0 = performance.now()
    const viewTop = candDom.element.scrollTop
    const viewBottom = viewTop + candDom.element.clientHeight
    const result = computeVisiblePageRange(
      pageBands,
      viewTop,
      viewBottom,
      candCurrentPage - 1,
      PAGE_COUNT,
    )
    candCurrentPage = result.nearest + 1
    if (shouldUpdateTextViewport(candCommittedViewport, viewTop, viewBottom)) {
      candCommittedViewport = { top: viewTop, bottom: viewBottom }
      candUpdates += 1
    }
    const t1 = performance.now()
    candidateFrameTimes.push(t1 - t0)

    if (run === 0) {
      assert.equal(candCurrentPage, baseResults[frame].currentPage, `benchmark frame ${frame}: currentPage parity`)
      assert.deepEqual(result.visiblePages, baseResults[frame].visiblePages, `benchmark frame ${frame}: visiblePages parity`)
      assert.deepEqual(result.renderTargets, baseResults[frame].renderTargets, `benchmark frame ${frame}: renderTargets parity`)
    }
  }

  if (run === 0) {
    baselineTotalQueries = baseDom.getDomQueryCount()
    candidateTotalQueries = candDom.getDomQueryCount()
    baselineViewportUpdates = baseUpdates
    candidateViewportUpdates = candUpdates
  }
}

baselineFrameTimes.sort((a, b) => a - b)
candidateFrameTimes.sort((a, b) => a - b)

const baseMedian = percentile(baselineFrameTimes, 50)
const baseP95 = percentile(baselineFrameTimes, 95)
const candMedian = percentile(candidateFrameTimes, 50)
const candP95 = percentile(candidateFrameTimes, 95)

console.log(
  `[pdf-page-visibility-perf] ${RUNS} runs x ${FRAMES} frames (${PAGE_COUNT} pages, ${STEP_PX}px/frame):\n`
  + `  baseline : queries=${baselineTotalQueries} (${(baselineTotalQueries / FRAMES).toFixed(1)}/frame), `
  + `textViewportUpdates=${baselineViewportUpdates}/${FRAMES}, median=${baseMedian.toFixed(4)}ms, p95=${baseP95.toFixed(4)}ms\n`
  + `  candidate: queries=${candidateTotalQueries} (${(candidateTotalQueries / FRAMES).toFixed(1)}/frame), `
  + `textViewportUpdates=${candidateViewportUpdates}/${FRAMES}, median=${candMedian.toFixed(4)}ms, p95=${candP95.toFixed(4)}ms`,
)

// Acceptance criteria assertions
assert.equal(baselineTotalQueries, PAGE_COUNT * FRAMES, 'baseline should execute 500 DOM queries per frame')
assert.ok(candidateTotalQueries < 1000, `expected candidate total queries < 1000, got ${candidateTotalQueries}`)
assert.ok(
  candidateTotalQueries / FRAMES < 16,
  `expected candidate queries/frame < 16, got ${(candidateTotalQueries / FRAMES).toFixed(2)}`,
)
assert.equal(baselineViewportUpdates, FRAMES, 'baseline should update textViewport on every frame')
assert.ok(
  candidateViewportUpdates <= 5,
  `expected candidate textViewport updates <= 5, got ${candidateViewportUpdates}`,
)

// ---------------------------------------------------------------------------
// 6. Parity: computePdfPageBands vs simulated DOM measurePageBands
//    (single/two-page layouts, mixed portrait/landscape sizes, 0/90/180/270 rot)
// ---------------------------------------------------------------------------
{
  const mixedPages: PdfPageInfo[] = [
    { index: 0, width: 595, height: 842 }, // A4 portrait
    { index: 1, width: 842, height: 595 }, // A4 landscape
    { index: 2, width: 612, height: 792 }, // Letter portrait
    { index: 3, width: 792, height: 300 }, // Short wide banner
    { index: 4, width: 595, height: 842 }, // A4 portrait
    { index: 5, width: 595, height: 842 }, // A4 portrait
    { index: 6, width: 842, height: 595 }, // Odd trailing landscape page
  ]

  function buildSimulatedDomForLayout(
    pages: readonly PdfPageInfo[],
    rotation: PdfRotation,
    displayWidth: number,
    layout: PdfPageLayout,
    scrollTop: number,
  ): HTMLElement {
    const viewportTop = 48
    const heights = pages.map((page) => {
      const rotated = rotation === 90 || rotation === 270
      const viewWidth = rotated ? page.height : page.width
      const viewHeight = rotated ? page.width : page.height
      return Math.max(64, Math.round((displayWidth * viewHeight) / viewWidth))
    })
    const expectedBands = layout === 'two' ? buildTwoPageBands(heights) : buildSinglePageBands(heights)
    const mockNodes = expectedBands.map((band) => ({
      dataset: { pageNum: String(band.index + 1) },
      getBoundingClientRect: () => ({
        top: band.top - scrollTop + viewportTop,
        bottom: band.bottom - scrollTop + viewportTop,
      }),
    }))
    return {
      scrollTop,
      clientHeight: 800,
      getBoundingClientRect: () => ({ top: viewportTop, bottom: viewportTop + 800, height: 800 }),
      querySelectorAll: () => mockNodes,
    } as unknown as HTMLElement
  }

  const rotations: readonly PdfRotation[] = [0, 90, 180, 270]
  const layouts: readonly PdfPageLayout[] = ['single', 'two']
  const displayWidths = [640, 896, 1280]

  for (const layout of layouts) {
    for (const rotation of rotations) {
      for (const displayWidth of displayWidths) {
        const analyticalBands = computePdfPageBands(mixedPages, rotation, displayWidth, layout)
        const mockEl = buildSimulatedDomForLayout(mixedPages, rotation, displayWidth, layout, 320)
        const measuredBands = measurePageBands(mockEl)
        assert.equal(analyticalBands.length, measuredBands.length)
        for (let i = 0; i < analyticalBands.length; i += 1) {
          assert.equal(analyticalBands[i].index, measuredBands[i].index)
          assert.ok(
            Math.abs(analyticalBands[i].top - measuredBands[i].top) <= 1,
            `${layout}/rot=${rotation}/w=${displayWidth} page ${i} top mismatch`,
          )
          assert.ok(
            Math.abs(analyticalBands[i].bottom - measuredBands[i].bottom) <= 1,
            `${layout}/rot=${rotation}/w=${displayWidth} page ${i} bottom mismatch`,
          )
        }
        const maxBottom = Math.max(...analyticalBands.map((band) => band.bottom))
        for (let scrollTop = 0; scrollTop <= maxBottom + 100; scrollTop += 240) {
          const expected = computeVisiblePageRange(
            measuredBands,
            scrollTop,
            scrollTop + 800,
            0,
            mixedPages.length,
          )
          const actual = computeVisiblePageRange(
            analyticalBands,
            scrollTop,
            scrollTop + 800,
            0,
            mixedPages.length,
          )
          assert.deepEqual(actual, expected, `${layout}/rot=${rotation}/w=${displayWidth} @ ${scrollTop}`)
        }
      }
    }
  }
}

// ---------------------------------------------------------------------------
// 7. Hook test: passing analytical pageBands avoids DOM queries (0 calls)
//    and omitting / mismatched pageBands safely falls back to measurePageBands
// ---------------------------------------------------------------------------
{
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
    url: 'http://localhost/',
  })
  const saved = new Map<string, PropertyDescriptor | undefined>()
  const env: Record<string, unknown> = {
    window: dom.window,
    document: dom.window.document,
    navigator: dom.window.navigator,
    HTMLElement: dom.window.HTMLElement,
    Element: dom.window.Element,
    Node: dom.window.Node,
    requestAnimationFrame: (cb: FrameRequestCallback) => setTimeout(() => cb(0), 0),
    cancelAnimationFrame: (id: number) => clearTimeout(id),
    IS_REACT_ACT_ENVIRONMENT: true,
  }
  for (const [key, value] of Object.entries(env)) {
    saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key))
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value })
  }

  const { act, createElement, useRef, useState } = await import('react')
  const { createRoot } = await import('react-dom/client')
  const root = createRoot(dom.window.document.getElementById('root')!)

  const pages20: PdfPageInfo[] = Array.from({ length: 20 }, (_, index) => ({
    index,
    width: index % 3 === 0 ? 842 : 595,
    height: index % 3 === 0 ? 595 : 842,
  }))

  let querySelectorAllCount = 0
  let getBoundingClientRectCount = 0
  let latestCurrentPage = 1
  let latestVisiblePages: number[] = []
  let latestRenderTargets: number[] = []
  let scrollEl: HTMLDivElement | null = null
  let activeFallbackBands: readonly PdfPageBand[] = []

  interface HarnessProps {
    displayWidth: number
    layout: PdfPageLayout
    rotation: PdfRotation
    pageBands?: readonly PdfPageBand[]
  }

  function HookHarness({ displayWidth, layout, rotation, pageBands }: HarnessProps) {
    const scrollRef = useRef<HTMLDivElement | null>(null)
    const [currentPage, setCurrentPage] = useState(1)
    const currentPageRef = useRef(currentPage)
    currentPageRef.current = currentPage
    const [, setTextViewport] = useState<TextViewportBand>({ top: 0, bottom: 0 })
    const [visiblePages, setVisiblePages] = useState<number[]>([])
    const [renderTargets, setRenderTargets] = useState<number[]>([])
    latestCurrentPage = currentPage
    latestVisiblePages = visiblePages
    latestRenderTargets = renderTargets

    usePdfPageVisibility({
      scrollRef,
      pages: pages20,
      pageBands,
      currentPageRef,
      setCurrentPage,
      setTextViewport,
      setVisiblePages,
      setRenderTargets,
      displayWidth,
      viewportHeight: 800,
      layout,
      rotation,
    })

    return createElement(
      'div',
      {
        ref: (node: HTMLDivElement | null) => {
          scrollRef.current = node
          scrollEl = node
        },
      },
      pages20.map((page) =>
        createElement('div', {
          key: page.index,
          'data-page-num': String(page.index + 1),
        }),
      ),
    )
  }

  function instrumentScroller(element: HTMLDivElement) {
    Object.defineProperty(element, 'clientHeight', { configurable: true, value: 800 })
    element.getBoundingClientRect = () => {
      getBoundingClientRectCount += 1
      return {
        top: 0,
        bottom: 800,
        left: 0,
        right: 1000,
        width: 1000,
        height: 800,
        x: 0,
        y: 0,
        toJSON: () => ({}),
      }
    }
    const origQuerySelectorAll = element.querySelectorAll.bind(element)
    element.querySelectorAll = ((selector: string) => {
      querySelectorAllCount += 1
      const list = origQuerySelectorAll(selector)
      list.forEach((node) => {
        const el = node as HTMLElement
        const idx = Math.max(0, Number(el.dataset.pageNum) - 1)
        const band = activeFallbackBands[idx]
        if (band) {
          el.getBoundingClientRect = () => {
            getBoundingClientRectCount += 1
            return {
              top: band.top - element.scrollTop,
              bottom: band.bottom - element.scrollTop,
              left: 0,
              right: 800,
              width: 800,
              height: band.bottom - band.top,
              x: 0,
              y: band.top - element.scrollTop,
              toJSON: () => ({}),
            }
          }
        }
      })
      return list
    }) as typeof element.querySelectorAll
  }

  try {
    const initialBands = computePdfPageBands(pages20, 0, 800, 'single')
    activeFallbackBands = initialBands
    await act(async () => {
      root.render(
        createElement(HookHarness, {
          displayWidth: 800,
          layout: 'single',
          rotation: 0,
          pageBands: initialBands,
        }),
      )
    })
    const scroller = scrollEl as HTMLDivElement | null
    if (!scroller) {
      throw new Error('expected scroll container element to be mounted')
    }
    instrumentScroller(scroller)
    scroller.scrollTop = initialBands[5].top

    // 10 zoom steps + rotation + two-page toggle with analytical pageBands -> 0 DOM queries
    querySelectorAllCount = 0
    getBoundingClientRectCount = 0
    const zoomWidths = [840, 880, 920, 960, 1000, 1040, 1080, 1120, 1160, 1200]
    for (const width of zoomWidths) {
      const bands = computePdfPageBands(pages20, 0, width, 'single')
      await act(async () => {
        root.render(
          createElement(HookHarness, {
            displayWidth: width,
            layout: 'single',
            rotation: 0,
            pageBands: bands,
          }),
        )
      })
    }
    const twoPageRotatedBands = computePdfPageBands(pages20, 90, 900, 'two')
    scroller.scrollTop = twoPageRotatedBands[6].top
    await act(async () => {
      root.render(
        createElement(HookHarness, {
          displayWidth: 900,
          layout: 'two',
          rotation: 90,
          pageBands: twoPageRotatedBands,
        }),
      )
    })
    assert.equal(querySelectorAllCount, 0, 'analytical pageBands must make 0 querySelectorAll calls')
    assert.equal(
      getBoundingClientRectCount,
      0,
      'analytical pageBands must make 0 getBoundingClientRect calls',
    )
    const expectedTwoPage = computeVisiblePageRange(
      twoPageRotatedBands,
      scroller.scrollTop,
      scroller.scrollTop + 800,
      latestCurrentPage - 1,
      pages20.length,
    )
    assert.equal(latestCurrentPage, expectedTwoPage.nearest + 1)
    assert.deepEqual(latestVisiblePages, expectedTwoPage.visiblePages)
    assert.deepEqual(latestRenderTargets, expectedTwoPage.renderTargets)

    // Fallback when pageBands length mismatches pages.length -> falls back to measurePageBands
    activeFallbackBands = twoPageRotatedBands
    querySelectorAllCount = 0
    getBoundingClientRectCount = 0
    await act(async () => {
      root.render(
        createElement(HookHarness, {
          displayWidth: 904,
          layout: 'two',
          rotation: 90,
          pageBands: twoPageRotatedBands.slice(0, 3),
        }),
      )
    })
    assert.equal(querySelectorAllCount, 1, 'mismatched pageBands must fall back to measurePageBands')
    assert.equal(
      getBoundingClientRectCount,
      pages20.length + 1,
      'fallback must measure container + all pages',
    )

    // Fallback when pageBands is omitted (undefined) -> falls back to measurePageBands
    querySelectorAllCount = 0
    getBoundingClientRectCount = 0
    await act(async () => {
      root.render(
        createElement(HookHarness, {
          displayWidth: 908,
          layout: 'two',
          rotation: 90,
        }),
      )
    })
    assert.equal(querySelectorAllCount, 1, 'omitted pageBands must fall back to measurePageBands')
    assert.equal(getBoundingClientRectCount, pages20.length + 1)
  } finally {
    await act(async () => {
      root.unmount()
    })
    for (const [key, desc] of saved) {
      if (desc) {
        Object.defineProperty(globalThis, key, desc)
      } else {
        delete (globalThis as Record<string, unknown>)[key]
      }
    }
    dom.window.close()
  }
}

// ---------------------------------------------------------------------------
// 8. 5-run A/B benchmark: 200-page PDF x 10 zoom steps
//    (DOM measurePageBands vs reusing analytical computePdfPageBands)
// ---------------------------------------------------------------------------
{
  const ZOOM_PAGE_COUNT = 200
  const ZOOM_RUNS = 5
  const zoomSteps = [640, 704, 768, 832, 896, 960, 1024, 1088, 1152, 1216]
  const zoomPages: PdfPageInfo[] = Array.from({ length: ZOOM_PAGE_COUNT }, (_, index) => ({
    index,
    width: index % 5 === 0 ? 792 : 612,
    height: index % 5 === 0 ? 612 : 792,
  }))
  const precomputedZoomBands = zoomSteps.map((width) =>
    computePdfPageBands(zoomPages, 0, width, 'single'),
  )

  const domZoomTotals: number[] = []
  const analyticalZoomTotals: number[] = []
  let domZoomQueries = 0
  let analyticalZoomQueries = 0

  for (let run = 0; run < ZOOM_RUNS; run += 1) {
    const domContainer = createMock500PageDom(ZOOM_PAGE_COUNT, 1000, VIEWPORT_HEIGHT)
    domContainer.setScrollTop(24000)
    const t0 = performance.now()
    for (let step = 0; step < zoomSteps.length; step += 1) {
      const bands = measurePageBands(domContainer.element)
      computeVisiblePageRange(bands, 24000, 24000 + VIEWPORT_HEIGHT, 24, ZOOM_PAGE_COUNT)
    }
    domZoomTotals.push(performance.now() - t0)
    if (run === 0) {
      domZoomQueries = domContainer.getDomQueryCount()
    }

    const candContainer = createMock500PageDom(ZOOM_PAGE_COUNT, 1000, VIEWPORT_HEIGHT)
    candContainer.setScrollTop(24000)
    const t1 = performance.now()
    for (let step = 0; step < zoomSteps.length; step += 1) {
      const bands = precomputedZoomBands[step]
      computeVisiblePageRange(bands, 24000, 24000 + VIEWPORT_HEIGHT, 24, ZOOM_PAGE_COUNT)
    }
    analyticalZoomTotals.push(performance.now() - t1)
    if (run === 0) {
      analyticalZoomQueries = candContainer.getDomQueryCount()
    }
  }

  domZoomTotals.sort((a, b) => a - b)
  analyticalZoomTotals.sort((a, b) => a - b)
  const domMedian = percentile(domZoomTotals, 50)
  const analyticalMedian = percentile(analyticalZoomTotals, 50)
  const analyticalP95 = percentile(analyticalZoomTotals, 95)

  console.log(
    `[pdf-page-visibility-zoom-perf] ${ZOOM_RUNS} runs x ${zoomSteps.length} zoom steps (${ZOOM_PAGE_COUNT} pages):\n`
    + `  baseline (measurePageBands): queries=${domZoomQueries}, median=${domMedian.toFixed(4)}ms\n`
    + `  candidate (reused bands)   : queries=${analyticalZoomQueries}, median=${analyticalMedian.toFixed(4)}ms, p95=${analyticalP95.toFixed(4)}ms`,
  )

  assert.equal(domZoomQueries, ZOOM_PAGE_COUNT * zoomSteps.length)
  assert.equal(analyticalZoomQueries, 0, 'analytical pageBands reuse must execute 0 DOM queries')
  assert.ok(
    analyticalMedian < 1,
    `expected analytical 10-step zoom median < 1ms, got ${analyticalMedian.toFixed(4)}ms`,
  )
}
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
