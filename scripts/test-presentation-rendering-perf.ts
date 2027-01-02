import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { JSDOM } from 'jsdom'
import type { PptxViewer } from '@aiden0z/pptx-renderer'
import { PresentationFileSession } from '../src/lightweight-office/utils/presentation-file-session'
import { measureThumbnailPaneScale } from '../src/lightweight-office/utils/presentation-interactions'
import {
  THUMBNAIL_RENDER_WIDTH,
  THUMBNAIL_ROW_CHROME_WIDTH,
} from '../src/lightweight-office/utils/presentation-viewer-constants'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

function extractCssBlock(css: string, header: string): string {
  const start = css.indexOf(header)
  assert.ok(start !== -1, `Expected ${header} block in presentation-viewer.css`)
  const openBrace = css.indexOf('{', start)
  assert.ok(openBrace !== -1, `Expected opening brace for ${header}`)
  let depth = 0
  for (let i = openBrace; i < css.length; i += 1) {
    if (css[i] === '{') depth += 1
    else if (css[i] === '}') {
      depth -= 1
      if (depth === 0) return css.slice(openBrace + 1, i)
    }
  }
  assert.fail(`Unbalanced braces for ${header}`)
}

function testPresentationViewerCssGuards() {
  const css = fs.readFileSync(
    path.join(root, 'src/lightweight-office/editors/presentation-viewer.css'),
    'utf8',
  )

  const thumbnailHostMatch = css.match(/\.presentation-thumbnail-host\s*\{([^}]*)\}/)
  assert.ok(thumbnailHostMatch, 'Expected .presentation-thumbnail-host rule in presentation-viewer.css')
  assert.doesNotMatch(
    thumbnailHostMatch[1],
    /\bwill-change\s*:/,
    '.presentation-thumbnail-host must not declare static will-change',
  )

  const entranceBlock = extractCssBlock(css, '@keyframes presentation-object-entrance')
  assert.doesNotMatch(
    entranceBlock,
    /\bfilter\s*:/,
    '@keyframes presentation-object-entrance must not animate filter',
  )
  assert.match(entranceBlock, /\bopacity\s*:/)
  assert.match(entranceBlock, /\b(?:translate|transform)\s*:/)

  const emphasisBlock = extractCssBlock(css, '@keyframes presentation-object-emphasis')
  assert.doesNotMatch(
    emphasisBlock,
    /\bfilter\s*:/,
    '@keyframes presentation-object-emphasis must not animate filter',
  )
  assert.match(emphasisBlock, /\b(?:scale|transform)\s*:/)

  const reducedMotionStart = css.indexOf('@media (prefers-reduced-motion: reduce)')
  assert.ok(reducedMotionStart !== -1, 'Expected @media (prefers-reduced-motion: reduce) block')
  const reducedMotionSection = css.slice(reducedMotionStart, reducedMotionStart + 800)
  assert.match(reducedMotionSection, /\.presentation-animation-target--entrance/)
  assert.match(reducedMotionSection, /\.presentation-animation-target--emphasis/)
  assert.match(reducedMotionSection, /animation\s*:\s*none/)
  assert.match(reducedMotionSection, /filter\s*:\s*none/)
}

function testResizeObserverRafBatchingAndCleanupSource() {
  const source = fs.readFileSync(
    path.join(root, 'src/lightweight-office/editors/PresentationViewer.tsx'),
    'utf8',
  )

  const observerMatches = Array.from(source.matchAll(/new ResizeObserver\(/g))
  assert.equal(
    observerMatches.length,
    2,
    'Expected two ResizeObserver instances in PresentationViewer.tsx',
  )

  for (const match of observerMatches) {
    const idx = match.index ?? 0
    const windowStart = Math.max(0, idx - 800)
    const windowEnd = Math.min(source.length, idx + 300)
    const snippet = source.slice(windowStart, windowEnd)
    assert.match(
      snippet,
      /requestAnimationFrame\(/,
      'ResizeObserver effect must coalesce updates with requestAnimationFrame',
    )
    assert.match(
      snippet,
      /cancelAnimationFrame\(/,
      'ResizeObserver effect must cancel pending animation frames on cleanup',
    )
  }

  assert.match(
    source,
    /Math\.abs\(nextScale\s*-\s*lastAppliedScale\)\s*<\s*0\.001/,
    'Thumbnail scale updates must skip writes when delta is below 0.001',
  )
}

function testMeasureThumbnailPaneScaleUsesResizeEntryWithoutReflow() {
  const mockPane = {
    querySelector() {
      throw new Error('querySelector must not be called when ResizeObserverEntry provides width')
    },
    get clientWidth() {
      throw new Error('clientWidth must not be read when ResizeObserverEntry provides width')
    },
  } as unknown as HTMLElement

  const entryFromContentBox = {
    contentBoxSize: [{ inlineSize: 280, blockSize: 600 }],
    contentRect: { width: 200 },
  } as unknown as ResizeObserverEntry
  const expectedFromBox = (280 - THUMBNAIL_ROW_CHROME_WIDTH) / THUMBNAIL_RENDER_WIDTH
  assert.equal(
    measureThumbnailPaneScale(mockPane, 200, entryFromContentBox),
    expectedFromBox,
  )

  const entryFromContentRect = {
    contentBoxSize: [],
    contentRect: { width: 240 },
  } as unknown as ResizeObserverEntry
  const expectedFromRect = (240 - THUMBNAIL_ROW_CHROME_WIDTH) / THUMBNAIL_RENDER_WIDTH
  assert.equal(
    measureThumbnailPaneScale(mockPane, 200, entryFromContentRect),
    expectedFromRect,
  )
}

function testWheelCoalescingAndPassiveNavigationSource() {
  const source = fs.readFileSync(
    path.join(root, 'src/lightweight-office/editors/PresentationViewer.tsx'),
    'utf8',
  )

  assert.match(
    source,
    /addEventListener\('wheel',\s*onStageNavigateWheel,\s*\{\s*passive:\s*true\s*\}\)/,
    'Normal stage wheel navigation listener should be registered passively',
  )
  assert.match(
    source,
    /pendingZoomDeltaRef\.current\s*\+=/,
    'Ctrl/Meta wheel zoom should accumulate deltas for frame coalescing',
  )
  assert.match(
    source,
    /zoomRafRef\.current\s*=\s*requestAnimationFrame\(/,
    'Ctrl/Meta wheel zoom should flush inside requestAnimationFrame',
  )
  assert.match(
    source,
    /cancelAnimationFrame\(zoomRafRef\.current\)/,
    'Pending wheel zoom rAF callback should be cancelled on cleanup/unmount',
  )
}

async function testAnimateSlideRestartsWithoutOffsetWidthReflow() {
  const dom = new JSDOM('<div id="root"></div>', { url: 'http://localhost/' })
  let nextRafId = 1
  const pendingRafs = new Map<number, FrameRequestCallback>()
  const cancelledRafIds: number[] = []

  const globals: Record<string, unknown> = {
    window: dom.window,
    document: dom.window.document,
    navigator: dom.window.navigator,
    HTMLElement: dom.window.HTMLElement,
    HTMLDivElement: dom.window.HTMLDivElement,
    Element: dom.window.Element,
    Node: dom.window.Node,
    Event: dom.window.Event,
    requestAnimationFrame: (cb: FrameRequestCallback) => {
      const id = nextRafId++
      pendingRafs.set(id, cb)
      return id
    },
    cancelAnimationFrame: (id: number) => {
      cancelledRafIds.push(id)
      pendingRafs.delete(id)
    },
    IS_REACT_ACT_ENVIRONMENT: true,
  }
  const originals = new Map<string, PropertyDescriptor | undefined>()
  for (const [key, value] of Object.entries(globals)) {
    originals.set(key, Object.getOwnPropertyDescriptor(globalThis, key))
    Object.defineProperty(globalThis, key, { value, configurable: true, writable: true })
  }

  try {
    const { act, createElement } = await import('react')
    const { createRoot } = await import('react-dom/client')
    const { usePresentationSlides } = await import(
      '../src/lightweight-office/editors/use-presentation-slides'
    )

    const isPresentingRef = { current: false }
    let latest!: ReturnType<typeof usePresentationSlides>
    const file = new PresentationFileSession('/mock/perf-deck.pptx')

    function Harness() {
      latest = usePresentationSlides({
        file,
        contentRevision: 0,
        retryToken: 0,
        isPresentingRef,
      })
      return null
    }

    const container = document.getElementById('root')!
    const root = createRoot(container)
    await act(async () => {
      root.render(createElement(Harness))
    })

    const animEvents: string[] = []
    const mockAnimation = {
      cancel: () => animEvents.push('cancel'),
      play: () => animEvents.push('play'),
    }
    const dataset: Record<string, string> = {}
    const classes = new Set<string>()
    const mockHost = {
      dataset,
      style: {
        setProperty() {},
      },
      classList: {
        add(...tokens: string[]) {
          for (const t of tokens) classes.add(t)
        },
        remove(...tokens: string[]) {
          for (const t of tokens) classes.delete(t)
        },
      },
      firstElementChild: {
        getAnimations: () => [mockAnimation],
      },
      get offsetWidth() {
        throw new Error('offsetWidth must not be read during animateSlide')
      },
      querySelector: () => null,
    }

    let currentIndex = 0
    const mockViewer = {
      slideCount: 5,
      get currentSlideIndex() {
        return currentIndex
      },
      presentationData: {
        slides: Array.from({ length: 5 }, () => ({ sourceXml: '' })),
      },
      goToSlide: async (index: number) => {
        currentIndex = index
      },
      destroy: () => {},
    } as unknown as PptxViewer

    ;(latest.slideHostRef as { current: HTMLDivElement | null }).current =
      mockHost as unknown as HTMLDivElement
    latest.viewerRef.current = mockViewer

    // First slide change: applies class without touching offsetWidth.
    await act(async () => {
      await latest.goToSlide(1)
    })
    assert.ok(classes.has('presentation-slide-host--changing'))
    assert.equal(pendingRafs.size, 1)
    for (const [id, cb] of Array.from(pendingRafs.entries())) {
      pendingRafs.delete(id)
      cb(16)
    }
    assert.deepEqual(animEvents, [], 'First transition starts via CSS class without forced restart')

    // Second consecutive slide change: restarts animation via Web Animations in rAF without offsetWidth.
    await act(async () => {
      await latest.goToSlide(2)
    })
    assert.equal(pendingRafs.size, 1)
    for (const [id, cb] of Array.from(pendingRafs.entries())) {
      pendingRafs.delete(id)
      cb(32)
    }
    assert.deepEqual(animEvents, ['cancel', 'play'])

    // Third slide change followed by unmount before rAF fires cancels the pending frame.
    await act(async () => {
      await latest.goToSlide(3)
    })
    const pendingIds = Array.from(pendingRafs.keys())
    assert.equal(pendingIds.length, 1)
    await act(async () => {
      root.unmount()
    })
    assert.ok(cancelledRafIds.includes(pendingIds[0]))
  } finally {
    for (const [key, desc] of originals) {
      if (desc) Object.defineProperty(globalThis, key, desc)
      else Reflect.deleteProperty(globalThis, key)
    }
    dom.window.close()
  }
}

async function main() {
  testPresentationViewerCssGuards()
  testResizeObserverRafBatchingAndCleanupSource()
  testMeasureThumbnailPaneScaleUsesResizeEntryWithoutReflow()
  testWheelCoalescingAndPassiveNavigationSource()
  await testAnimateSlideRestartsWithoutOffsetWidthReflow()
  console.log('presentation rendering performance guards: all tests passed')
}

main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
