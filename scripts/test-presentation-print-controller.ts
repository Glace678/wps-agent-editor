import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { JSDOM } from 'jsdom'
import {
  buildPresentationPrintPageRuleCss,
  computePrintReadyTimeoutMs,
  computePrintScale,
  createPresentationPrintController,
  DEFAULT_PRINT_BATCH_SIZE,
  PORTRAIT_NOTES_PRINT_MAX_WIDTH,
  PRESENTATION_PRINT_PAGE_RULES_ATTR,
  resolvePrintOrientation,
  type PresentationPrintViewerLike,
} from '../src/lightweight-office/presentation-print'

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

function createDeferred() {
  let resolve!: () => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<void>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function createFakeViewer(options: {
  slideCount: number
  slideWidth: number
  slideHeight: number
  readyPromises?: Promise<void>[]
  renderContent?: (index: number, el: HTMLDivElement) => void
}) {
  const renderedOrder: number[] = []
  const renderedScales: Array<number | undefined> = []
  const disposedSlides: number[] = []

  const viewer: PresentationPrintViewerLike = {
    slideCount: options.slideCount,
    slideWidth: options.slideWidth,
    slideHeight: options.slideHeight,
    renderSlideToContainer(index, container, scale) {
      renderedOrder.push(index)
      renderedScales.push(scale)
      const el = document.createElement('div')
      el.className = 'mock-rendered-slide'
      el.dataset.renderedSlide = String(index)
      if (options.renderContent) {
        options.renderContent(index, el)
      } else {
        el.textContent = `Slide ${index + 1}`
      }
      container.appendChild(el)
      return {
        element: el,
        ready: options.readyPromises?.[index] ?? Promise.resolve(),
        dispose() {
          disposedSlides.push(index)
          el.remove()
        },
        [Symbol.dispose]() {
          this.dispose()
        },
      }
    },
  }

  return { viewer, renderedOrder, renderedScales, disposedSlides }
}

async function main() {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"><div class="presentation-viewer"></div></div></body></html>')
  const rafQueue: Array<() => void> = []
  let printCallCount = 0

  Object.assign(dom.window, {
    print() {
      printCallCount += 1
    },
    requestAnimationFrame(cb: () => void) {
      rafQueue.push(cb)
      return rafQueue.length
    },
    cancelAnimationFrame() {},
  })

  Object.assign(globalThis, {
    window: dom.window,
    document: dom.window.document,
    HTMLElement: dom.window.HTMLElement,
    HTMLDivElement: dom.window.HTMLDivElement,
    NodeFilter: dom.window.NodeFilter,
    Event: dom.window.Event,
  })

  // 1. Multi-slide print container creation in order, aspect ratio preserved, and afterprint cleanup.
  {
    const { viewer, renderedOrder, renderedScales, disposedSlides } = createFakeViewer({
      slideCount: 4,
      slideWidth: 1280,
      slideHeight: 720,
    })

    const controller = createPresentationPrintController({
      getViewer: () => viewer,
    })

    try {
      dom.window.dispatchEvent(new dom.window.Event('beforeprint'))

      const printRoot = dom.window.document.querySelector('.presentation-print-root') as HTMLElement | null
      assert.ok(printRoot, 'beforeprint must create .presentation-print-root')
      assert.equal(printRoot.getAttribute('data-presentation-print-root'), 'true')
      assert.equal(printRoot.dataset.printOrientation, 'landscape', '1280x720 deck must tag landscape orientation')

      const pages = Array.from(printRoot.querySelectorAll('.presentation-print-page')) as HTMLElement[]
      assert.equal(pages.length, 4, 'all 4 slides must be mounted as individual print pages')
      assert.deepEqual(
        pages.map((p) => p.dataset.slideIndex),
        ['0', '1', '2', '3'],
        'slides must be mounted in order',
      )
      assert.deepEqual(
        pages.map((p) => p.dataset.printOrientation),
        ['landscape', 'landscape', 'landscape', 'landscape'],
        'each landscape print page must tag landscape orientation',
      )
      assert.deepEqual(renderedOrder, [0, 1, 2, 3], 'renderSlideToContainer must be called in slide order')
      for (const scale of renderedScales) {
        assert.equal(scale, 0.75, '1280x720 slide must scale uniformly to fit 960x680 print bounds')
      }

      const firstFrame = pages[0].querySelector('.presentation-print-slide-frame') as HTMLElement | null
      assert.ok(firstFrame, 'each print page must contain a slide frame')
      assert.equal(firstFrame.style.width, '960px')
      assert.equal(firstFrame.style.height, '540px')
      assert.equal(firstFrame.style.aspectRatio, '1280 / 720')

      // Calling prepareForPrint again while already mounted must be idempotent.
      assert.equal(controller.prepareForPrint(), true)
      assert.equal(
        dom.window.document.querySelectorAll('.presentation-print-root').length,
        1,
        'repeated prepareForPrint must not duplicate .presentation-print-root',
      )

      // afterprint must dispose every slide handle and remove .presentation-print-root.
      dom.window.dispatchEvent(new dom.window.Event('afterprint'))
      assert.equal(
        dom.window.document.querySelector('.presentation-print-root'),
        null,
        'afterprint must remove .presentation-print-root',
      )
      assert.deepEqual(disposedSlides, [0, 1, 2, 3], 'afterprint must dispose all slide handles')
    } finally {
      controller.dispose()
    }
  }

  // 2. triggerPrint prevents concurrent runs, waits for slide ready + rAF, invokes window.print(),
  //    and dispose() cleans up DOM and listeners cleanly.
  {
    const slide1Ready = createDeferred()
    const slide2Ready = createDeferred()
    const { viewer, renderedOrder, disposedSlides } = createFakeViewer({
      slideCount: 2,
      slideWidth: 960,
      slideHeight: 720,
      readyPromises: [slide1Ready.promise, slide2Ready.promise],
    })

    printCallCount = 0
    rafQueue.length = 0

    const controller = createPresentationPrintController({
      getViewer: () => viewer,
    })

    controller.triggerPrint()
    // Second concurrent triggerPrint while in-flight must be ignored.
    controller.triggerPrint()

    assert.deepEqual(renderedOrder, [0, 1], 'concurrent triggerPrint must not re-render slides')
    assert.equal(printCallCount, 0, 'window.print must wait for slide ready promises')

    slide1Ready.resolve()
    slide2Ready.resolve()
    await new Promise((resolve) => setTimeout(resolve, 0))

    assert.equal(rafQueue.length, 1, 'triggerPrint must schedule a single rAF before window.print')
    rafQueue.shift()?.()
    assert.equal(printCallCount, 1, 'window.print must be invoked once after slides are ready')

    // Disposing while print root is still mounted must remove DOM, dispose handles, and detach listeners.
    controller.dispose()
    assert.equal(
      dom.window.document.querySelector('.presentation-print-root'),
      null,
      'dispose must remove .presentation-print-root',
    )
    assert.deepEqual(disposedSlides, [0, 1], 'dispose must dispose all slide handles')

    // After dispose, beforeprint and triggerPrint must be no-ops.
    dom.window.dispatchEvent(new dom.window.Event('beforeprint'))
    controller.triggerPrint()
    assert.equal(
      dom.window.document.querySelector('.presentation-print-root'),
      null,
      'disposed controller must not recreate .presentation-print-root',
    )
  }

  // 3. Async flushBeforePrint with viewer swap and clean abort/recovery on rejection.
  {
    const staleViewer = createFakeViewer({
      slideCount: 1,
      slideWidth: 960,
      slideHeight: 540,
      renderContent: (_index, el) => {
        el.textContent = 'Stale inline draft'
      },
    })
    const reloadedViewer = createFakeViewer({
      slideCount: 1,
      slideWidth: 960,
      slideHeight: 540,
      renderContent: (_index, el) => {
        el.textContent = 'Committed inline text'
      },
    })

    let activeViewer: PresentationPrintViewerLike | null = staleViewer.viewer
    const flushDeferred = createDeferred()
    let flushCalls = 0
    printCallCount = 0
    rafQueue.length = 0

    const controller = createPresentationPrintController({
      getViewer: () => activeViewer,
      flushBeforePrint: async () => {
        flushCalls += 1
        // Simulate viewer transitioning through null while reloading.
        activeViewer = null
        await flushDeferred.promise
        activeViewer = reloadedViewer.viewer
      },
    })

    try {
      controller.triggerPrint()
      // Concurrent triggerPrint while flush is in-flight must be ignored.
      controller.triggerPrint()

      assert.equal(flushCalls, 1, 'concurrent triggerPrint during flushBeforePrint must be ignored')
      assert.deepEqual(staleViewer.renderedOrder, [], 'stale viewer must not be rendered while flushing')
      assert.equal(printCallCount, 0, 'window.print must not fire before flushBeforePrint settles')

      flushDeferred.resolve()
      await new Promise((resolve) => setTimeout(resolve, 0))

      assert.deepEqual(staleViewer.renderedOrder, [], 'stale viewer must never be rendered after swap')
      assert.deepEqual(reloadedViewer.renderedOrder, [0], 'reloaded viewer must render after flush')
      const printRoot = dom.window.document.querySelector('.presentation-print-root')
      assert.ok(printRoot, 'print root must mount after flushBeforePrint resolves')
      assert.match(printRoot.textContent ?? '', /Committed inline text/)
      assert.doesNotMatch(printRoot.textContent ?? '', /Stale inline draft/)

      assert.equal(rafQueue.length, 1, 'rAF must be scheduled once after reloaded slides are ready')
      rafQueue.shift()?.()
      assert.equal(printCallCount, 1, 'window.print must run after flush + reload')
    } finally {
      controller.dispose()
    }

    // Rejection in flushBeforePrint must abort cleanly and reset printInFlight for subsequent prints.
    const { viewer } = createFakeViewer({
      slideCount: 1,
      slideWidth: 960,
      slideHeight: 540,
    })
    let shouldFail = true
    printCallCount = 0
    rafQueue.length = 0

    const abortController = createPresentationPrintController({
      getViewer: () => viewer,
      flushBeforePrint: async () => {
        if (shouldFail) {
          shouldFail = false
          throw new Error('inline commit failed')
        }
      },
    })

    try {
      abortController.triggerPrint()
      await new Promise((resolve) => setTimeout(resolve, 0))
      assert.equal(
        dom.window.document.querySelector('.presentation-print-root'),
        null,
        'failed flushBeforePrint must not mount .presentation-print-root',
      )
      assert.equal(printCallCount, 0, 'failed flushBeforePrint must not open print dialog')

      // Subsequent triggerPrint must succeed after printInFlight was reset.
      abortController.triggerPrint()
      await new Promise((resolve) => setTimeout(resolve, 0))
      assert.ok(
        dom.window.document.querySelector('.presentation-print-root'),
        'subsequent triggerPrint must succeed after a failed flush',
      )
      rafQueue.shift()?.()
      assert.equal(printCallCount, 1)
    } finally {
      abortController.dispose()
    }
  }

  // 4. Printed slides normalize CJK leading spaces and consecutive spaces.
  {
    const { viewer } = createFakeViewer({
      slideCount: 1,
      slideWidth: 960,
      slideHeight: 540,
      renderContent: (_index, el) => {
        const p1 = document.createElement('p')
        p1.textContent = '  中文首行缩进'
        const p2 = document.createElement('p')
        p2.textContent = '甲 \u00a0乙'
        el.appendChild(p1)
        el.appendChild(p2)
      },
    })

    const controller = createPresentationPrintController({
      getViewer: () => viewer,
    })

    try {
      assert.equal(controller.prepareForPrint(), true)
      const frame = dom.window.document.querySelector('.presentation-print-slide-frame') as HTMLElement | null
      assert.ok(frame, 'print slide frame must exist')
      const preservedSpans = Array.from(frame.querySelectorAll('.presentation-preserved-spaces'))
      assert.equal(
        preservedSpans.length,
        2,
        'CJK leading spaces and consecutive spaces must produce 2 .presentation-preserved-spaces spans',
      )
      assert.equal(preservedSpans[0].textContent, '  ')
      assert.equal(preservedSpans[1].textContent, '  ')
    } finally {
      controller.dispose()
    }
  }

  // 5. Portrait 540x960 deck uses portrait bounds (680x960, scale 1.0) and portrait orientation attribute.
  {
    assert.equal(resolvePrintOrientation(540, 960), 'portrait')
    assert.equal(resolvePrintOrientation(1280, 720), 'landscape')
    assert.equal(computePrintScale(540, 960), 1)
    assert.equal(computePrintScale(1280, 720), 0.75)

    const { viewer, renderedScales } = createFakeViewer({
      slideCount: 2,
      slideWidth: 540,
      slideHeight: 960,
    })

    const controller = createPresentationPrintController({
      getViewer: () => viewer,
    })

    try {
      assert.equal(controller.prepareForPrint(), true)
      const printRoot = dom.window.document.querySelector('.presentation-print-root') as HTMLElement | null
      assert.ok(printRoot, 'portrait deck must mount .presentation-print-root')
      assert.equal(printRoot.dataset.printOrientation, 'portrait')

      const pages = Array.from(printRoot.querySelectorAll('.presentation-print-page')) as HTMLElement[]
      assert.equal(pages.length, 2)
      for (const page of pages) {
        assert.equal(page.dataset.printOrientation, 'portrait')
      }
      assert.deepEqual(renderedScales, [1, 1], '540x960 portrait slide must render at scale 1.0 instead of 0.7083')

      const frame = pages[0].querySelector('.presentation-print-slide-frame') as HTMLElement | null
      assert.ok(frame)
      assert.equal(frame.style.width, '540px')
      assert.equal(frame.style.height, '960px')
      assert.equal(frame.style.aspectRatio, '540 / 960')
    } finally {
      controller.dispose()
    }
  }

  // 6. Adaptive ready timeout scales with slide count up to the 15000ms cap.
  {
    assert.equal(computePrintReadyTimeoutMs(1), 2250)
    assert.equal(computePrintReadyTimeoutMs(10), 4500)
    assert.equal(computePrintReadyTimeoutMs(52), 15000)
    assert.equal(computePrintReadyTimeoutMs(200), 15000)

    const pendingSlide = createDeferred()
    const readyPromises = Array.from({ length: 10 }, (_, idx) => (idx === 9 ? pendingSlide.promise : Promise.resolve()))
    const { viewer } = createFakeViewer({
      slideCount: 10,
      slideWidth: 960,
      slideHeight: 540,
      readyPromises,
    })

    const observedTimeouts: number[] = []
    const originalSetTimeout = dom.window.setTimeout.bind(dom.window)
    dom.window.setTimeout = ((handler: TimerHandler, timeout?: number, ...args: unknown[]) => {
      if (typeof timeout === 'number') observedTimeouts.push(timeout)
      return originalSetTimeout(handler, timeout, ...args)
    }) as typeof dom.window.setTimeout

    const controller = createPresentationPrintController({
      getViewer: () => viewer,
    })

    try {
      controller.triggerPrint()
      assert.ok(
        observedTimeouts.includes(4500),
        `10-slide deck must use adaptive 4500ms ready timeout, observed: ${JSON.stringify(observedTimeouts)}`,
      )
      pendingSlide.resolve()
      await new Promise((resolve) => setTimeout(resolve, 0))
    } finally {
      controller.dispose()
      dom.window.setTimeout = originalSetTimeout
    }
  }

  // 7. Non-blocking print retains .presentation-print-root past 1200ms and cleans up on
  //    afterprint, matchMedia('print') exit, or post-grace focus / visibilitychange.
  {
    // 7a. Stays mounted past 1200ms without immediate afterprint, then cleans up on afterprint.
    const { viewer, disposedSlides } = createFakeViewer({
      slideCount: 2,
      slideWidth: 960,
      slideHeight: 540,
    })
    printCallCount = 0
    rafQueue.length = 0

    const controller = createPresentationPrintController({
      getViewer: () => viewer,
    })

    try {
      controller.triggerPrint()
      await new Promise((resolve) => setTimeout(resolve, 0))
      rafQueue.shift()?.()
      assert.equal(printCallCount, 1)

      await new Promise((resolve) => setTimeout(resolve, 1250))
      assert.ok(
        dom.window.document.querySelector('.presentation-print-root'),
        '.presentation-print-root must stay mounted past 1200ms on non-blocking print',
      )
      assert.equal(disposedSlides.length, 0, 'slide handles must not be disposed at 1250ms before dialog closes')

      dom.window.dispatchEvent(new dom.window.Event('afterprint'))
      assert.equal(dom.window.document.querySelector('.presentation-print-root'), null)
      assert.deepEqual(disposedSlides, [0, 1])
    } finally {
      controller.dispose()
    }

    // 7e. When beforeprint fires (non-blocking dialog with print lifecycle), post-grace focus must NOT tear down prematurely.
    const lifecycleFake = createFakeViewer({
      slideCount: 1,
      slideWidth: 960,
      slideHeight: 540,
    })
    printCallCount = 0
    rafQueue.length = 0
    const lifecycleController = createPresentationPrintController({
      getViewer: () => lifecycleFake.viewer,
      secondaryCleanupGraceMs: 40,
    })
    try {
      lifecycleController.triggerPrint()
      await new Promise((resolve) => setTimeout(resolve, 0))
      dom.window.dispatchEvent(new dom.window.Event('beforeprint'))
      rafQueue.shift()?.()
      await new Promise((resolve) => setTimeout(resolve, 80))
      dom.window.dispatchEvent(new dom.window.Event('focus'))
      assert.ok(
        dom.window.document.querySelector('.presentation-print-root'),
        'post-grace focus must not tear down .presentation-print-root once beforeprint fired',
      )
      assert.equal(lifecycleFake.disposedSlides.length, 0)
      dom.window.dispatchEvent(new dom.window.Event('afterprint'))
      assert.equal(dom.window.document.querySelector('.presentation-print-root'), null)
      assert.deepEqual(lifecycleFake.disposedSlides, [0])
    } finally {
      lifecycleController.dispose()
    }

    // 7b. matchMedia('print') exit cleans up immediately.
    const mediaListeners = new Set<(event: MediaQueryListEvent) => void>()
    let mediaMatches = false
    const originalMatchMedia = dom.window.matchMedia
    dom.window.matchMedia = ((query: string) => ({
      matches: query === 'print' ? mediaMatches : false,
      media: query,
      onchange: null,
      addEventListener: (_type: string, listener: (event: MediaQueryListEvent) => void) => {
        if (query === 'print') mediaListeners.add(listener)
      },
      removeEventListener: (_type: string, listener: (event: MediaQueryListEvent) => void) => {
        if (query === 'print') mediaListeners.delete(listener)
      },
      addListener() {},
      removeListener() {},
      dispatchEvent() { return true },
    })) as typeof dom.window.matchMedia

    const mediaFake = createFakeViewer({
      slideCount: 1,
      slideWidth: 960,
      slideHeight: 540,
    })
    const mediaController = createPresentationPrintController({
      getViewer: () => mediaFake.viewer,
    })

    try {
      mediaMatches = true
      for (const listener of mediaListeners) {
        listener({ matches: true, media: 'print' } as MediaQueryListEvent)
      }
      assert.ok(dom.window.document.querySelector('.presentation-print-root'))

      mediaMatches = false
      for (const listener of mediaListeners) {
        listener({ matches: false, media: 'print' } as MediaQueryListEvent)
      }
      assert.equal(
        dom.window.document.querySelector('.presentation-print-root'),
        null,
        'matchMedia(print) exit must immediately remove .presentation-print-root',
      )
      assert.deepEqual(mediaFake.disposedSlides, [0])
    } finally {
      mediaController.dispose()
      dom.window.matchMedia = originalMatchMedia
    }

    // 7c. Secondary focus cleanup ignores pre-grace focus and cleans up after grace period.
    const focusFake = createFakeViewer({
      slideCount: 1,
      slideWidth: 960,
      slideHeight: 540,
    })
    printCallCount = 0
    rafQueue.length = 0
    const focusController = createPresentationPrintController({
      getViewer: () => focusFake.viewer,
      secondaryCleanupGraceMs: 60,
    })

    try {
      focusController.triggerPrint()
      await new Promise((resolve) => setTimeout(resolve, 0))
      rafQueue.shift()?.()
      assert.equal(printCallCount, 1)

      // Spurious focus right after window.print() returns must not tear down prematurely.
      dom.window.dispatchEvent(new dom.window.Event('focus'))
      assert.ok(
        dom.window.document.querySelector('.presentation-print-root'),
        'pre-grace window focus must not tear down .presentation-print-root',
      )

      await new Promise((resolve) => setTimeout(resolve, 80))
      dom.window.dispatchEvent(new dom.window.Event('focus'))
      assert.equal(
        dom.window.document.querySelector('.presentation-print-root'),
        null,
        'post-grace window focus must clean up .presentation-print-root',
      )
      assert.deepEqual(focusFake.disposedSlides, [0])
    } finally {
      focusController.dispose()
    }

    // 7d. Secondary visibilitychange cleanup ignores 'hidden' and cleans up on 'visible' after grace period.
    const visFake = createFakeViewer({
      slideCount: 1,
      slideWidth: 960,
      slideHeight: 540,
    })
    printCallCount = 0
    rafQueue.length = 0
    const visController = createPresentationPrintController({
      getViewer: () => visFake.viewer,
      secondaryCleanupGraceMs: 60,
    })
    const originalVisibilityDesc = Object.getOwnPropertyDescriptor(dom.window.document, 'visibilityState')

    try {
      visController.triggerPrint()
      await new Promise((resolve) => setTimeout(resolve, 0))
      rafQueue.shift()?.()
      assert.equal(printCallCount, 1)

      await new Promise((resolve) => setTimeout(resolve, 80))
      Object.defineProperty(dom.window.document, 'visibilityState', {
        configurable: true,
        get: () => 'hidden',
      })
      dom.window.document.dispatchEvent(new dom.window.Event('visibilitychange'))
      assert.ok(
        dom.window.document.querySelector('.presentation-print-root'),
        'visibilitychange while hidden must not tear down .presentation-print-root',
      )

      Object.defineProperty(dom.window.document, 'visibilityState', {
        configurable: true,
        get: () => 'visible',
      })
      dom.window.document.dispatchEvent(new dom.window.Event('visibilitychange'))
      assert.equal(
        dom.window.document.querySelector('.presentation-print-root'),
        null,
        'post-grace visibilitychange (visible) must clean up .presentation-print-root',
      )
      assert.deepEqual(visFake.disposedSlides, [0])
    } finally {
      if (originalVisibilityDesc) {
        Object.defineProperty(dom.window.document, 'visibilityState', originalVisibilityDesc)
      } else {
        Reflect.deleteProperty(dom.window.document, 'visibilityState')
      }
      visController.dispose()
    }
  }

  // 8. Notes print mode caps 16:9 width to <= 680px and dynamically injects/removes default @page rules.
  {
    assert.equal(PORTRAIT_NOTES_PRINT_MAX_WIDTH, 680)
    assert.equal(
      computePrintScale(1280, 720, 440, PORTRAIT_NOTES_PRINT_MAX_WIDTH),
      680 / 1280,
      '1280x720 slide with notes must scale to fit 680px portrait printable width',
    )
    assert.equal(
      computePrintScale(960, 540, 440, PORTRAIT_NOTES_PRINT_MAX_WIDTH),
      680 / 960,
      '960x540 slide with notes must scale to fit 680px portrait printable width',
    )
    assert.equal(
      buildPresentationPrintPageRuleCss('landscape', false),
      '@page { size: landscape; margin: 0.4in; }',
    )
    assert.equal(
      buildPresentationPrintPageRuleCss('portrait', false),
      '@page { size: portrait; margin: 0.4in; }',
    )
    assert.equal(
      buildPresentationPrintPageRuleCss('landscape', true),
      '@page { size: portrait; margin: 0.45in; }',
    )

    const styleSelector = `style[${PRESENTATION_PRINT_PAGE_RULES_ATTR}="true"]`

    // 8a. 16:9 deck with includeNotes=true renders at 680x382.5px and injects portrait default @page.
    const notesFake = createFakeViewer({
      slideCount: 2,
      slideWidth: 1280,
      slideHeight: 720,
    })
    const notesController = createPresentationPrintController({
      getViewer: () => notesFake.viewer,
      getIncludeNotes: () => true,
      getSlideNotesSync: (idx) => `Speaker note ${idx + 1}`,
      getNotesHeading: () => 'Notes',
    })

    try {
      assert.equal(dom.window.document.querySelector(styleSelector), null)
      assert.equal(notesController.prepareForPrint(), true)

      const frame = dom.window.document.querySelector('.presentation-print-slide-frame') as HTMLElement | null
      assert.ok(frame, 'notes print mode must mount slide frame')
      const renderedWidth = Number.parseFloat(frame.style.width)
      const renderedHeight = Number.parseFloat(frame.style.height)
      assert.ok(renderedWidth <= 680, `notes slide width must be <= 680px, got ${renderedWidth}px`)
      assert.equal(renderedWidth, 680)
      assert.equal(renderedHeight, 382.5)
      assert.deepEqual(notesFake.renderedScales, [0.53125, 0.53125])

      const styleEl = dom.window.document.head.querySelector(styleSelector)
      assert.ok(styleEl, 'prepareForPrint must inject default @page style into document.head')
      assert.equal(styleEl.textContent, '@page { size: portrait; margin: 0.45in; }')

      // Repeated prepareForPrint must not duplicate the injected @page style element.
      assert.equal(notesController.prepareForPrint(), true)
      assert.equal(dom.window.document.querySelectorAll(styleSelector).length, 1)

      dom.window.dispatchEvent(new dom.window.Event('afterprint'))
      assert.equal(
        dom.window.document.querySelector(styleSelector),
        null,
        'afterprint must remove injected presentation default @page style element',
      )
    } finally {
      notesController.dispose()
    }

    // 8b. Regular landscape 16:9 deck injects landscape default @page and cleans up on dispose.
    const landscapeFake = createFakeViewer({
      slideCount: 1,
      slideWidth: 1280,
      slideHeight: 720,
    })
    const landscapeController = createPresentationPrintController({
      getViewer: () => landscapeFake.viewer,
      getIncludeNotes: () => false,
    })
    try {
      assert.equal(landscapeController.prepareForPrint(), true)
      const styleEl = dom.window.document.head.querySelector(styleSelector)
      assert.ok(styleEl, 'landscape slide print must inject default @page style into document.head')
      assert.equal(styleEl.textContent, '@page { size: landscape; margin: 0.4in; }')
    } finally {
      landscapeController.dispose()
    }
    assert.equal(
      dom.window.document.querySelector(styleSelector),
      null,
      'dispose must remove injected presentation default @page style element',
    )

    // 8c. Portrait deck without notes injects portrait default @page with 0.4in margin.
    const portraitFake = createFakeViewer({
      slideCount: 1,
      slideWidth: 540,
      slideHeight: 960,
    })
    const portraitController = createPresentationPrintController({
      getViewer: () => portraitFake.viewer,
      getIncludeNotes: () => false,
    })
    try {
      assert.equal(portraitController.prepareForPrint(), true)
      const styleEl = dom.window.document.head.querySelector(styleSelector)
      assert.ok(styleEl, 'portrait slide print must inject default @page style into document.head')
      assert.equal(styleEl.textContent, '@page { size: portrait; margin: 0.4in; }')
      portraitController.restoreAfterPrint()
      assert.equal(
        dom.window.document.querySelector(styleSelector),
        null,
        'restoreAfterPrint must remove injected presentation default @page style element',
      )
    } finally {
      portraitController.dispose()
    }
  }

  // 9. Wiring & CSS contract checks.
  {
    const editorSrc = fs.readFileSync(
      path.join(rootDir, 'src/lightweight-office/LightweightDocumentEditor.tsx'),
      'utf8',
    )
    const viewerSrc = fs.readFileSync(
      path.join(rootDir, 'src/lightweight-office/editors/PresentationViewer.tsx'),
      'utf8',
    )
    const indexCss = fs.readFileSync(path.join(rootDir, 'src/index.css'), 'utf8')
    const viewerCss = fs.readFileSync(
      path.join(rootDir, 'src/lightweight-office/editors/presentation-viewer.css'),
      'utf8',
    )

    assert.match(
      editorSrc,
      /<PresentationViewer[\s\S]*?onRegisterPrint=\{handleRegisterPrint\}/,
      'LightweightDocumentEditor must pass onRegisterPrint={handleRegisterPrint} to PresentationViewer',
    )
    assert.match(
      viewerSrc,
      /createPresentationPrintController/,
      'PresentationViewer must wire createPresentationPrintController',
    )
    assert.match(
      viewerSrc,
      /createPresentationPrintController\(\{[\s\S]*?flushBeforePrint:/,
      'PresentationViewer must pass flushBeforePrint into createPresentationPrintController',
    )
    assert.match(
      viewerSrc,
      /onRegisterPrint\?\.\(controller\.triggerPrint\)/,
      'PresentationViewer must register controller.triggerPrint via onRegisterPrint',
    )
    assert.match(
      indexCss,
      /\.presentation-print-root,\s*\.presentation-print-root \*\s*\{\s*visibility:\s*visible !important;/,
      'src/index.css must unhide .presentation-print-root and its descendants in @media print',
    )
    assert.match(
      viewerCss,
      /@page\s+presentation-slide-landscape\s*\{[\s\S]*?size:\s*landscape;/,
      'presentation-viewer.css must define @page presentation-slide-landscape with size: landscape',
    )
    assert.match(
      viewerCss,
      /@page\s+presentation-slide-portrait\s*\{[\s\S]*?size:\s*portrait;/,
      'presentation-viewer.css must define @page presentation-slide-portrait with size: portrait',
    )
    assert.match(
      viewerCss,
      /\[data-print-orientation='portrait'\][\s\S]*?page:\s*presentation-slide-portrait;/,
      'presentation-viewer.css must map portrait print pages to @page presentation-slide-portrait',
    )
    assert.match(
      viewerCss,
      /@media print[\s\S]*?\.presentation-print-page\s*\+\s*\.presentation-print-page[\s\S]*?break-before:\s*page/,
      'presentation-viewer.css must define @media print pagination rules for .presentation-print-page',
    )
  }

  // 10. Native print events (beforeprint / matchMedia('print')) synchronously mount all slides
  //     beyond DEFAULT_PRINT_BATCH_SIZE, remain idempotent across duplicate events, flush
  //     remaining slides mid-batch, and preserve async batching for normal triggerPrint().
  {
    const expectedOrder = Array.from({ length: 12 }, (_, idx) => idx)
    const expectedIndexAttrs = expectedOrder.map(String)
    assert.ok(expectedOrder.length > DEFAULT_PRINT_BATCH_SIZE)

    const createMockMatchMedia = () => {
      const listeners = new Set<(event: MediaQueryListEvent) => void>()
      let matches = false
      const original = dom.window.matchMedia
      dom.window.matchMedia = ((query: string) => ({
        matches: query === 'print' ? matches : false,
        media: query,
        onchange: null,
        addEventListener: (_type: string, listener: (event: MediaQueryListEvent) => void) => {
          if (query === 'print') {
            listeners.add(listener)
          }
        },
        removeEventListener: (_type: string, listener: (event: MediaQueryListEvent) => void) => {
          if (query === 'print') {
            listeners.delete(listener)
          }
        },
        addListener() {},
        removeListener() {},
        dispatchEvent() { return true },
      })) as typeof dom.window.matchMedia

      const emit = (nextMatches: boolean) => {
        matches = nextMatches
        for (const listener of listeners) {
          listener({ matches: nextMatches, media: 'print' } as MediaQueryListEvent)
        }
      }

      const restore = () => {
        dom.window.matchMedia = original
      }

      return { emit, restore }
    }

    // 10a. Direct beforeprint on a 12-slide deck synchronously mounts all 12 slides,
    //      ignores duplicate beforeprint + matchMedia('print'), and disposes all 12 on afterprint.
    {
      const media = createMockMatchMedia()
      const { viewer, renderedOrder, disposedSlides } = createFakeViewer({
        slideCount: 12,
        slideWidth: 1280,
        slideHeight: 720,
      })
      const controller = createPresentationPrintController({
        getViewer: () => viewer,
      })

      try {
        dom.window.dispatchEvent(new dom.window.Event('beforeprint'))

        const printRoot = dom.window.document.querySelector('.presentation-print-root') as HTMLElement | null
        assert.ok(printRoot, 'beforeprint on 12-slide deck must mount .presentation-print-root')
        const pages = Array.from(printRoot.querySelectorAll('.presentation-print-page')) as HTMLElement[]
        assert.equal(pages.length, 12, 'beforeprint must synchronously mount all 12 slides before returning')
        assert.deepEqual(
          pages.map((page) => page.dataset.slideIndex),
          expectedIndexAttrs,
          'beforeprint must mount slide indices 0..11 in order',
        )
        assert.deepEqual(renderedOrder, expectedOrder)

        // Consecutive beforeprint and matchMedia('print') must be idempotent without re-rendering.
        dom.window.dispatchEvent(new dom.window.Event('beforeprint'))
        media.emit(true)
        assert.equal(dom.window.document.querySelectorAll('.presentation-print-root').length, 1)
        assert.equal(printRoot.querySelectorAll('.presentation-print-page').length, 12)
        assert.deepEqual(renderedOrder, expectedOrder, 'duplicate native print events must not re-render slides')

        dom.window.dispatchEvent(new dom.window.Event('afterprint'))
        assert.equal(dom.window.document.querySelector('.presentation-print-root'), null)
        assert.deepEqual(disposedSlides, expectedOrder, 'afterprint must dispose all 12 slide handles')
      } finally {
        controller.dispose()
        media.restore()
      }
    }

    // 10b. Direct matchMedia('print') on a 12-slide deck synchronously mounts all 12 slides.
    {
      const media = createMockMatchMedia()
      const { viewer, renderedOrder, disposedSlides } = createFakeViewer({
        slideCount: 12,
        slideWidth: 1280,
        slideHeight: 720,
      })
      const controller = createPresentationPrintController({
        getViewer: () => viewer,
      })

      try {
        media.emit(true)

        const printRoot = dom.window.document.querySelector('.presentation-print-root') as HTMLElement | null
        assert.ok(printRoot, 'matchMedia(print) on 12-slide deck must mount .presentation-print-root')
        const pages = Array.from(printRoot.querySelectorAll('.presentation-print-page')) as HTMLElement[]
        assert.equal(pages.length, 12, 'matchMedia(print) must synchronously mount all 12 slides before returning')
        assert.deepEqual(pages.map((page) => page.dataset.slideIndex), expectedIndexAttrs)
        assert.deepEqual(renderedOrder, expectedOrder)

        media.emit(false)
        assert.equal(dom.window.document.querySelector('.presentation-print-root'), null)
        assert.deepEqual(disposedSlides, expectedOrder, 'matchMedia(print) exit must dispose all 12 slide handles')
      } finally {
        controller.dispose()
        media.restore()
      }
    }

    // 10c. beforeprint arriving mid-batch during triggerPrint() synchronously flushes slides 6..11
    //      without duplicating them when the background batch loop resumes.
    {
      const { viewer, renderedOrder, disposedSlides } = createFakeViewer({
        slideCount: 12,
        slideWidth: 1280,
        slideHeight: 720,
      })
      printCallCount = 0
      rafQueue.length = 0
      const controller = createPresentationPrintController({
        getViewer: () => viewer,
      })

      try {
        controller.triggerPrint()
        assert.equal(
          renderedOrder.length,
          DEFAULT_PRINT_BATCH_SIZE,
          'triggerPrint() must synchronously mount only the first batch initially',
        )

        dom.window.dispatchEvent(new dom.window.Event('beforeprint'))

        const printRoot = dom.window.document.querySelector('.presentation-print-root') as HTMLElement | null
        assert.ok(printRoot)
        const pages = Array.from(printRoot.querySelectorAll('.presentation-print-page')) as HTMLElement[]
        assert.equal(pages.length, 12, 'mid-batch beforeprint must synchronously flush remaining slides')
        assert.deepEqual(pages.map((page) => page.dataset.slideIndex), expectedIndexAttrs)
        assert.deepEqual(renderedOrder, expectedOrder, 'mid-batch flush must render each slide once in order')

        // Let the suspended async batch loop wake up and confirm no duplicate renders occur.
        await new Promise((resolve) => setTimeout(resolve, 20))
        assert.equal(printRoot.querySelectorAll('.presentation-print-page').length, 12)
        assert.deepEqual(renderedOrder, expectedOrder, 'resumed async batch loop must not duplicate flushed slides')

        dom.window.dispatchEvent(new dom.window.Event('afterprint'))
        assert.equal(dom.window.document.querySelector('.presentation-print-root'), null)
        assert.deepEqual(disposedSlides, expectedOrder, 'afterprint must dispose all 12 slide handles after mid-batch flush')
      } finally {
        controller.dispose()
      }
    }

    // 10d. Normal triggerPrint() on a 12-slide deck still batches 6 slides at a time,
    //      waits for pendingReady before window.print(), and stays idempotent on beforeprint.
    {
      const batch2Ready = createDeferred()
      const readyPromises = expectedOrder.map((idx) => (idx === 11 ? batch2Ready.promise : Promise.resolve()))
      const { viewer, renderedOrder, disposedSlides } = createFakeViewer({
        slideCount: 12,
        slideWidth: 1280,
        slideHeight: 720,
        readyPromises,
      })
      printCallCount = 0
      rafQueue.length = 0
      const controller = createPresentationPrintController({
        getViewer: () => viewer,
      })

      try {
        controller.triggerPrint()
        assert.deepEqual(
          renderedOrder,
          [0, 1, 2, 3, 4, 5],
          'normal triggerPrint() must keep synchronous rendering limited to DEFAULT_PRINT_BATCH_SIZE',
        )
        assert.equal(printCallCount, 0)
        assert.equal(rafQueue.length, 0)

        // Allow batch 2 to mount via yieldBetweenBatches(), while slide 12 ready is still pending.
        await new Promise((resolve) => setTimeout(resolve, 20))
        assert.deepEqual(renderedOrder, expectedOrder, 'async batch loop must mount remaining slides 6..11')
        assert.equal(rafQueue.length, 0, 'triggerPrint() must wait for pendingReady before scheduling rAF')
        assert.equal(printCallCount, 0, 'triggerPrint() must not call window.print() before pendingReady resolves')

        batch2Ready.resolve()
        await new Promise((resolve) => setTimeout(resolve, 20))
        assert.equal(rafQueue.length, 1, 'triggerPrint() must schedule rAF once pendingReady resolves')

        rafQueue.shift()?.()
        assert.equal(printCallCount, 1, 'window.print() must be called after rAF')

        // Simulate browser firing beforeprint when window.print() opens.
        dom.window.dispatchEvent(new dom.window.Event('beforeprint'))
        assert.deepEqual(renderedOrder, expectedOrder, 'beforeprint after full async mount must be idempotent')

        dom.window.dispatchEvent(new dom.window.Event('afterprint'))
        assert.equal(dom.window.document.querySelector('.presentation-print-root'), null)
        assert.deepEqual(disposedSlides, expectedOrder)
      } finally {
        controller.dispose()
      }
    }
  }

  dom.window.close()
  console.log('presentation print controller lifecycle: ok')
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
