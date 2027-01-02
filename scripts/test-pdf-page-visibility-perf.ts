import assert from 'node:assert/strict'
import { performance } from 'node:perf_hooks'

interface PdfPageBand {
  index: number
  top: number
  bottom: number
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
}

const visibilityModulePath = '../src/lightweight-office/editors/use-pdf-page-visibility'

async function main() {
const {
  TEXT_VIEWPORT_HYSTERESIS_PX,
  computeRenderTargets,
  computeVisiblePageRange,
  findFirstIntersectingBand,
  measurePageBands,
  shouldUpdateTextViewport,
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
// 6. Analytical computePdfPageBands vs DOM measurePageBands parity (single &
//    two-page, mixed page sizes, 0/90/180/270 rotations)
// ---------------------------------------------------------------------------
{
  const { computePdfPageBands } = (await import('../src/lightweight-office/editors/pdf-view-layout')) as {
    computePdfPageBands: (
      pages: ReadonlyArray<{ index: number; width: number; height: number }>,
      rotation: 0 | 90 | 180 | 270,
      displayWidth: number,
      layout: 'single' | 'two',
    ) => Array<{ index: number; top: number; height: number; bottom: number }>
  }

  const mixedPages = [
    { index: 0, width: 612, height: 792 }, // A4/Letter portrait
    { index: 1, width: 792, height: 612 }, // landscape
    { index: 2, width: 595, height: 842 }, // A4 portrait
    { index: 3, width: 842, height: 595 }, // A4 landscape
    { index: 4, width: 400, height: 900 }, // tall narrow
    { index: 5, width: 900, height: 300 }, // short wide
    { index: 6, width: 612, height: 792 }, // odd trailing page
  ]

  function buildSimulatedDomElement(
    pages: ReadonlyArray<{ index: number; width: number; height: number }>,
    rotation: 0 | 90 | 180 | 270,
    displayWidth: number,
    layout: 'single' | 'two',
    scrollTop: number,
  ): HTMLElement {
    const viewportTop = 48
    const heights = pages.map((page) => {
      const rotatedWidth = rotation === 90 || rotation === 270 ? page.height : page.width
      const rotatedHeight = rotation === 90 || rotation === 270 ? page.width : page.height
      return Math.max(64, Math.round(displayWidth * rotatedHeight / rotatedWidth))
    })
    const domBands = layout === 'two' ? buildTwoPageBands(heights) : buildSinglePageBands(heights)
    const nodes = domBands.map((band) => ({
      dataset: { pageNum: String(band.index + 1) },
      getBoundingClientRect: () => ({
        top: band.top - scrollTop + viewportTop,
        bottom: band.bottom - scrollTop + viewportTop,
        height: band.bottom - band.top,
      }),
    }))
    return {
      scrollTop,
      clientHeight: 800,
      getBoundingClientRect: () => ({ top: viewportTop, bottom: viewportTop + 800, height: 800 }),
      querySelectorAll: () => nodes,
    } as unknown as HTMLElement
  }

  for (const layout of ['single', 'two'] as const) {
    for (const rotation of [0, 90, 180, 270] as const) {
      for (const displayWidth of [640, 960]) {
        const analytical = computePdfPageBands(mixedPages, rotation, displayWidth, layout)
        const simulatedEl = buildSimulatedDomElement(mixedPages, rotation, displayWidth, layout, 320)
        const measured = measurePageBands(simulatedEl)

        assert.equal(analytical.length, measured.length, `${layout}/rot=${rotation}: band count mismatch`)
        for (let i = 0; i < analytical.length; i += 1) {
          assert.equal(analytical[i].index, measured[i].index, `${layout}/rot=${rotation}[${i}]: index mismatch`)
          assert.ok(
            Math.abs(analytical[i].top - measured[i].top) <= 1,
            `${layout}/rot=${rotation}[${i}]: top diff > 1px (${analytical[i].top} vs ${measured[i].top})`,
          )
          assert.ok(
            Math.abs(analytical[i].bottom - measured[i].bottom) <= 1,
            `${layout}/rot=${rotation}[${i}]: bottom diff > 1px (${analytical[i].bottom} vs ${measured[i].bottom})`,
          )
        }

        const maxBottom = Math.max(...measured.map((band) => band.bottom))
        for (let viewTop = 0; viewTop <= maxBottom + 100; viewTop += 150) {
          const expected = computeVisiblePageRange(measured, viewTop, viewTop + 800, 0, mixedPages.length)
          const actual = computeVisiblePageRange(analytical, viewTop, viewTop + 800, 0, mixedPages.length)
          assert.deepEqual(
            actual,
            expected,
            `${layout}/rot=${rotation}/w=${displayWidth}@${viewTop}: computeVisiblePageRange mismatch`,
          )
        }
      }
    }
  }
}

// ---------------------------------------------------------------------------
// 7. React hook test: analytical pageBands triggers 0 DOM queries; mismatched
//    or omitted pageBands falls back to measurePageBands
// ---------------------------------------------------------------------------
{
  const { JSDOM } = await import('jsdom')
  const { computePdfPageBands } = (await import('../src/lightweight-office/editors/pdf-view-layout')) as {
    computePdfPageBands: (
      pages: ReadonlyArray<{ index: number; width: number; height: number }>,
      rotation: 0 | 90 | 180 | 270,
      displayWidth: number,
      layout: 'single' | 'two',
    ) => Array<{ index: number; top: number; height: number; bottom: number }>
  }
  const { usePdfPageVisibility } = (await import(visibilityModulePath)) as {
    usePdfPageVisibility: (options: Record<string, unknown>) => void
  }

  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
    url: 'http://localhost/',
    pretendToBeVisual: true,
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

  const testPages = [
    { index: 0, width: 612, height: 792 },
    { index: 1, width: 792, height: 612 },
    { index: 2, width: 612, height: 792 },
    { index: 3, width: 612, height: 792 },
  ]

  let querySelectorAllCount = 0
  let getBoundingClientRectCount = 0
  let latestCurrentPage = 1
  let latestVisiblePages: number[] = []
  let scrollEl: HTMLDivElement | null = null

  function HookHarness({
    displayWidth,
    layout,
    rotation,
    passedBands,
  }: {
    displayWidth: number
    layout: 'single' | 'two'
    rotation: 0 | 90 | 180 | 270
    passedBands?: readonly PdfPageBand[]
  }) {
    const scrollRef = useRef<HTMLDivElement | null>(null)
    const [currentPage, setCurrentPage] = useState(1)
    const currentPageRef = useRef(currentPage)
    currentPageRef.current = currentPage
    const [, setTextViewport] = useState({ top: 0, bottom: 800 })
    const [visiblePages, setVisiblePages] = useState<number[]>([])
    const [, setRenderTargets] = useState<number[]>([])

    latestCurrentPage = currentPage
    latestVisiblePages = visiblePages

    usePdfPageVisibility({
      scrollRef,
      pages: testPages,
      pageBands: passedBands,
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

    const expectedBands = computePdfPageBands(testPages, rotation, displayWidth, layout)

    return createElement(
      'div',
      {
        ref: (node: HTMLDivElement | null) => {
          scrollRef.current = node
          scrollEl = node
          if (!node) {
            return
          }
          Object.defineProperty(node, 'clientHeight', { configurable: true, value: 800 })
          const origQuerySelectorAll = node.querySelectorAll.bind(node)
          node.querySelectorAll = ((selector: string) => {
            querySelectorAllCount += 1
            return origQuerySelectorAll(selector)
          }) as typeof node.querySelectorAll
          node.getBoundingClientRect = () => {
            getBoundingClientRectCount += 1
            return { top: 0, bottom: 800, left: 0, right: 1000, width: 1000, height: 800, x: 0, y: 0, toJSON: () => ({}) }
          }
        },
      },
      testPages.map((page, index) => {
        const band = expectedBands[index]
        return createElement('div', {
          key: page.index,
          'data-page-num': String(index + 1),
          ref: (el: HTMLDivElement | null) => {
            if (!el) {
              return
            }
            el.getBoundingClientRect = () => {
              getBoundingClientRectCount += 1
              const st = scrollEl?.scrollTop ?? 0
              return {
                top: band.top - st,
                bottom: band.bottom - st,
                left: 0,
                right: displayWidth,
                width: displayWidth,
                height: band.height,
                x: 0,
                y: band.top - st,
                toJSON: () => ({}),
              }
            }
          },
        })
      }),
    )
  }

  try {
    // 7a. Passing valid analytical pageBands: 0 DOM queries across zoom, rotation, layout switch, and scroll
    const bands800 = computePdfPageBands(testPages, 0, 800, 'single')
    await act(async () => {
      root.render(createElement(HookHarness, { displayWidth: 800, layout: 'single', rotation: 0, passedBands: bands800 }))
    })
    assert.equal(querySelectorAllCount, 0, 'analytical pageBands must not call querySelectorAll on mount')
    assert.equal(getBoundingClientRectCount, 0, 'analytical pageBands must not call getBoundingClientRect on mount')
    assert.equal(latestCurrentPage, 1)
    assert.deepEqual(latestVisiblePages, [0])

    // Zoom + rotation + two-page switch
    const bands1200Rot = computePdfPageBands(testPages, 90, 1200, 'two')
    await act(async () => {
      root.render(createElement(HookHarness, { displayWidth: 1200, layout: 'two', rotation: 90, passedBands: bands1200Rot }))
    })
    assert.equal(querySelectorAllCount, 0, 'analytical pageBands must not call querySelectorAll on zoom/rotate/layout')
    assert.equal(getBoundingClientRectCount, 0, 'analytical pageBands must not call getBoundingClientRect on zoom/rotate/layout')
    assert.deepEqual(latestVisiblePages, [0, 1])

    // Scroll to second spread
    await act(async () => {
      scrollEl!.scrollTop = bands1200Rot[2].top
      scrollEl!.dispatchEvent(new dom.window.Event('scroll'))
      await new Promise((resolve) => setTimeout(resolve, 20))
    })
    assert.equal(querySelectorAllCount, 0, 'analytical pageBands must not call querySelectorAll on scroll')
    assert.equal(getBoundingClientRectCount, 0, 'analytical pageBands must not call getBoundingClientRect on scroll')
    assert.equal(latestCurrentPage, 3)

    // 7b. Mismatched length pageBands must safely fall back to measurePageBands
    const staleBands = bands1200Rot.slice(0, 2)
    await act(async () => {
      root.render(createElement(HookHarness, { displayWidth: 900, layout: 'single', rotation: 0, passedBands: staleBands }))
    })
    assert.ok(querySelectorAllCount > 0, 'mismatched pageBands length must fall back to measurePageBands')
    assert.ok(getBoundingClientRectCount > 0, 'mismatched pageBands length must measure DOM rects')

    // 7c. Omitted pageBands preserves backward-compatible fallback
    querySelectorAllCount = 0
    getBoundingClientRectCount = 0
    await act(async () => {
      root.render(createElement(HookHarness, { displayWidth: 700, layout: 'single', rotation: 0, passedBands: undefined }))
    })
    assert.ok(querySelectorAllCount > 0, 'omitted pageBands must fall back to measurePageBands')
    assert.ok(getBoundingClientRectCount > 0, 'omitted pageBands must measure DOM rects')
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
// 8. 5-run A/B zoom benchmark: 200-page PDF x 10 zoom steps
// ---------------------------------------------------------------------------
{
  const { computePdfPageBands } = (await import('../src/lightweight-office/editors/pdf-view-layout')) as {
    computePdfPageBands: (
      pages: ReadonlyArray<{ index: number; width: number; height: number }>,
      rotation: 0 | 90 | 180 | 270,
      displayWidth: number,
      layout: 'single' | 'two',
    ) => Array<{ index: number; top: number; height: number; bottom: number }>
  }

  const ZOOM_PAGE_COUNT = 200
  const ZOOM_STEPS = [600, 680, 760, 840, 920, 1000, 1080, 1160, 1240, 1320]
  const ZOOM_RUNS = 5
  const pages200 = Array.from({ length: ZOOM_PAGE_COUNT }, (_, index) => ({
    index,
    width: index % 5 === 0 ? 792 : 612,
    height: index % 5 === 0 ? 612 : 792,
  }))

  const baselineZoomTimes: number[] = []
  const analyticalZoomTimes: number[] = []
  let baselineZoomDomQueries = 0
  let analyticalZoomDomQueries = 0

  for (let run = 0; run < ZOOM_RUNS; run += 1) {
    const dom = createMock500PageDom(ZOOM_PAGE_COUNT, 1000, VIEWPORT_HEIGHT)
    const t0 = performance.now()
    for (let step = 0; step < ZOOM_STEPS.length; step += 1) {
      const bands = measurePageBands(dom.element)
      computeVisiblePageRange(bands, 2400, 2400 + VIEWPORT_HEIGHT, 0, ZOOM_PAGE_COUNT)
    }
    const t1 = performance.now()
    baselineZoomTimes.push(t1 - t0)
    if (run === 0) {
      baselineZoomDomQueries = dom.getDomQueryCount()
    }

    const precomputedSteps = ZOOM_STEPS.map((width) => computePdfPageBands(pages200, 0, width, 'single'))
    const t2 = performance.now()
    for (let step = 0; step < precomputedSteps.length; step += 1) {
      computeVisiblePageRange(precomputedSteps[step], 2400, 2400 + VIEWPORT_HEIGHT, 0, ZOOM_PAGE_COUNT)
    }
    const t3 = performance.now()
    analyticalZoomTimes.push(t3 - t2)
  }

  baselineZoomTimes.sort((a, b) => a - b)
  analyticalZoomTimes.sort((a, b) => a - b)
  const baseZoomMedian = percentile(baselineZoomTimes, 50)
  const candZoomMedian = percentile(analyticalZoomTimes, 50)

  console.log(
    `[pdf-page-visibility-zoom-perf] ${ZOOM_RUNS} runs x ${ZOOM_STEPS.length} zoom steps (${ZOOM_PAGE_COUNT} pages):\n`
    + `  baseline (measurePageBands): queries=${baselineZoomDomQueries}, median=${baseZoomMedian.toFixed(4)}ms\n`
    + `  analytical (reuse pageBands): queries=${analyticalZoomDomQueries}, median=${candZoomMedian.toFixed(4)}ms`,
  )

  assert.equal(baselineZoomDomQueries, ZOOM_PAGE_COUNT * ZOOM_STEPS.length)
  assert.equal(analyticalZoomDomQueries, 0)
  assert.ok(candZoomMedian < 1, `expected analytical 10-step zoom median < 1ms, got ${candZoomMedian.toFixed(4)}ms`)
}
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
