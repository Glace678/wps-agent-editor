import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { JSDOM } from 'jsdom'
import {
  createPresentationPrintController,
  type PresentationPrintViewerLike,
} from '../src/lightweight-office/presentation-print'

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

function createDeferred() {
  let resolve!: () => void
  const promise = new Promise<void>((res) => {
    resolve = res
  })
  return { promise, resolve }
}

function createFakeViewer(options: {
  slideCount: number
  slideWidth: number
  slideHeight: number
  readyPromises?: Promise<void>[]
  slideTexts?: string[]
  onRenderSlide?: (index: number, el: HTMLDivElement) => void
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
      el.textContent = options.slideTexts?.[index] ?? `Slide ${index + 1}`
      container.appendChild(el)
      options.onRenderSlide?.(index, el)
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
  let printBehavior: (() => void) | null = null
  let printMediaMatches = false

  const origSetTimeout = dom.window.setTimeout.bind(dom.window)
  const origClearTimeout = dom.window.clearTimeout.bind(dom.window)
  const activeTimers = new Set<number>()

  Object.assign(dom.window, {
    print() {
      printCallCount += 1
      printBehavior?.()
    },
    requestAnimationFrame(cb: () => void) {
      rafQueue.push(cb)
      return rafQueue.length
    },
    cancelAnimationFrame() {},
    matchMedia(query: string) {
      return {
        media: query,
        get matches() {
          return query === 'print' ? printMediaMatches : false
        },
        addEventListener() {},
        removeEventListener() {},
      }
    },
    setTimeout(cb: (...args: unknown[]) => void, delay?: number, ...args: unknown[]) {
      let id = 0
      id = origSetTimeout(() => {
        activeTimers.delete(id)
        cb(...args)
      }, delay)
      activeTimers.add(id)
      return id
    },
    clearTimeout(id?: number) {
      if (typeof id === 'number') {
        activeTimers.delete(id)
      }
      origClearTimeout(id)
    },
  })

  Object.assign(globalThis, {
    window: dom.window,
    document: dom.window.document,
    HTMLElement: dom.window.HTMLElement,
    HTMLDivElement: dom.window.HTMLDivElement,
    Event: dom.window.Event,
    NodeFilter: dom.window.NodeFilter,
    KeyboardEvent: dom.window.KeyboardEvent,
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

      const pages = Array.from(printRoot.querySelectorAll('.presentation-print-page')) as HTMLElement[]
      assert.equal(pages.length, 4, 'all 4 slides must be mounted as individual print pages')
      assert.deepEqual(
        pages.map((p) => p.dataset.slideIndex),
        ['0', '1', '2', '3'],
        'slides must be mounted in order',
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

  // 3. Wiring & CSS contract checks.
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
      /@media print[\s\S]*?\.presentation-print-page\s*\+\s*\.presentation-print-page[\s\S]*?break-before:\s*page/,
      'presentation-viewer.css must define @media print pagination rules for .presentation-print-page',
    )
  }

  // 4. Space normalization on rendered print frames (sync + post-ready async nodes).
  {
    const asyncSlideReady = createDeferred()
    let asyncSlideEl: HTMLDivElement | null = null
    const { viewer } = createFakeViewer({
      slideCount: 2,
      slideWidth: 960,
      slideHeight: 540,
      slideTexts: ['A \u00a0B', 'Initial'],
      readyPromises: [Promise.resolve(), asyncSlideReady.promise],
      onRenderSlide(index, el) {
        if (index === 1) {
          asyncSlideEl = el
        }
      },
    })

    const controller = createPresentationPrintController({
      getViewer: () => viewer,
    })

    try {
      assert.equal(controller.prepareForPrint(), true)
      const frames = Array.from(
        dom.window.document.querySelectorAll('.presentation-print-slide-frame'),
      ) as HTMLElement[]
      assert.equal(frames.length, 2)

      const syncPreserved = frames[0].querySelectorAll('.presentation-preserved-spaces')
      assert.equal(
        syncPreserved.length,
        1,
        'prepareForPrint must normalize preserved space pairs immediately after renderSlideToContainer',
      )
      assert.equal(syncPreserved[0].textContent, '  ')

      // Simulate async content populated before handle.ready resolves.
      assert.ok(asyncSlideEl, 'second slide element must be mounted')
      ;(asyncSlideEl as HTMLDivElement).textContent = 'C \u00a0D'
      asyncSlideReady.resolve()
      await new Promise((resolve) => origSetTimeout(resolve, 0))

      const asyncPreserved = frames[1].querySelectorAll('.presentation-preserved-spaces')
      assert.equal(
        asyncPreserved.length,
        1,
        'prepareForPrint must re-run space normalization after handle.ready resolves',
      )
      assert.equal(asyncPreserved[0].textContent, '  ')
    } finally {
      controller.dispose()
    }
  }

  // 5. Unconsumed Ctrl+P / Cmd+P routes to async triggerPrint() and respects defaultPrevented.
  {
    const lazyReady = createDeferred()
    const { viewer } = createFakeViewer({
      slideCount: 2,
      slideWidth: 960,
      slideHeight: 540,
      readyPromises: [Promise.resolve(), lazyReady.promise],
    })

    printCallCount = 0
    rafQueue.length = 0

    const controller = createPresentationPrintController({
      getViewer: () => viewer,
    })

    try {
      // Pre-consumed Ctrl+P (e.g., handled by outer document-shortcuts) must be ignored.
      const consumedEvent = new dom.window.KeyboardEvent('keydown', {
        key: 'p',
        ctrlKey: true,
        cancelable: true,
      })
      consumedEvent.preventDefault()
      dom.window.dispatchEvent(consumedEvent)
      assert.equal(
        dom.window.document.querySelector('.presentation-print-root'),
        null,
        'already defaultPrevented Ctrl+P must not trigger presentation print controller',
      )

      // Unconsumed Ctrl+P must call preventDefault() and wait for handle.ready before window.print().
      const ctrlPEvent = new dom.window.KeyboardEvent('keydown', {
        key: 'p',
        ctrlKey: true,
        cancelable: true,
      })
      dom.window.dispatchEvent(ctrlPEvent)
      assert.equal(ctrlPEvent.defaultPrevented, true, 'unconsumed Ctrl+P must call preventDefault()')
      assert.ok(
        dom.window.document.querySelector('.presentation-print-root'),
        'unconsumed Ctrl+P must mount .presentation-print-root via triggerPrint()',
      )
      assert.equal(printCallCount, 0, 'Ctrl+P must wait for lazy handle.ready before window.print()')

      lazyReady.resolve()
      await new Promise((resolve) => origSetTimeout(resolve, 0))
      assert.equal(rafQueue.length, 1, 'Ctrl+P must schedule rAF after handle.ready resolves')
      rafQueue.shift()?.()
      assert.equal(printCallCount, 1, 'Ctrl+P must invoke window.print() once ready')

      dom.window.dispatchEvent(new dom.window.Event('afterprint'))
      assert.equal(dom.window.document.querySelector('.presentation-print-root'), null)

      // Unconsumed Cmd+P must also route to triggerPrint().
      const cmdPEvent = new dom.window.KeyboardEvent('keydown', {
        key: 'P',
        metaKey: true,
        cancelable: true,
      })
      dom.window.dispatchEvent(cmdPEvent)
      assert.equal(cmdPEvent.defaultPrevented, true, 'unconsumed Cmd+P must call preventDefault()')
      assert.ok(
        dom.window.document.querySelector('.presentation-print-root'),
        'unconsumed Cmd+P must mount .presentation-print-root via triggerPrint()',
      )
      await new Promise((resolve) => origSetTimeout(resolve, 0))
      rafQueue.shift()?.()
      assert.equal(printCallCount, 2, 'Cmd+P must invoke window.print() once ready')
      dom.window.dispatchEvent(new dom.window.Event('afterprint'))
    } finally {
      controller.dispose()
    }

    // After dispose(), Ctrl+P must not be intercepted.
    const afterDisposeEvent = new dom.window.KeyboardEvent('keydown', {
      key: 'p',
      ctrlKey: true,
      cancelable: true,
    })
    dom.window.dispatchEvent(afterDisposeEvent)
    assert.equal(afterDisposeEvent.defaultPrevented, false, 'disposed controller must remove keydown listener')
  }

  // 6. Non-blocking window.print() must NOT destroy .presentation-print-root after 1000ms
  //    when matchMedia('print').matches is false, and must clean up on afterprint, focus,
  //    visibilitychange, or immediately if window.print() throws.
  {
    const { viewer, disposedSlides } = createFakeViewer({
      slideCount: 2,
      slideWidth: 960,
      slideHeight: 540,
    })

    printCallCount = 0
    printMediaMatches = false
    printBehavior = null
    rafQueue.length = 0

    const controller = createPresentationPrintController({
      getViewer: () => viewer,
    })

    try {
      controller.triggerPrint()
      await new Promise((resolve) => origSetTimeout(resolve, 0))
      rafQueue.shift()?.()
      assert.equal(printCallCount, 1)

      // Wait longer than legacy FALLBACK_RESTORE_MS (1000ms) while print preview is still open.
      await new Promise((resolve) => origSetTimeout(resolve, 1150))
      assert.ok(
        dom.window.document.querySelector('.presentation-print-root'),
        'non-blocking window.print() must keep .presentation-print-root alive past 1000ms',
      )
      assert.equal(disposedSlides.length, 0, 'slide handles must not be prematurely disposed after 1000ms')

      // Returning focus while not in print media must clean up.
      dom.window.dispatchEvent(new dom.window.Event('focus'))
      assert.equal(
        dom.window.document.querySelector('.presentation-print-root'),
        null,
        'focus recovery must remove .presentation-print-root',
      )
      assert.deepEqual(disposedSlides, [0, 1], 'focus recovery must dispose all slide handles')

      // afterprint must also clean up cleanly without leaving stale recovery listeners.
      disposedSlides.length = 0
      controller.triggerPrint()
      await new Promise((resolve) => origSetTimeout(resolve, 0))
      rafQueue.shift()?.()
      assert.ok(dom.window.document.querySelector('.presentation-print-root'))
      dom.window.dispatchEvent(new dom.window.Event('afterprint'))
      assert.equal(dom.window.document.querySelector('.presentation-print-root'), null)
      assert.deepEqual(disposedSlides, [0, 1])

      // Throwing window.print() must immediately restore without leaking .presentation-print-root.
      disposedSlides.length = 0
      printBehavior = () => {
        throw new Error('simulated print failure')
      }
      controller.triggerPrint()
      await new Promise((resolve) => origSetTimeout(resolve, 0))
      rafQueue.shift()?.()
      assert.equal(
        dom.window.document.querySelector('.presentation-print-root'),
        null,
        'failed window.print() must immediately clean up .presentation-print-root',
      )
      assert.deepEqual(disposedSlides, [0, 1], 'failed window.print() must dispose all slide handles')
    } finally {
      printBehavior = null
      controller.dispose()
    }
  }

  // 7. dispose() and restoreAfterPrint() must cancel pending waitForReadyWithTimeout timers (0 leaked timers).
  {
    const neverReady = createDeferred()
    const { viewer } = createFakeViewer({
      slideCount: 1,
      slideWidth: 960,
      slideHeight: 540,
      readyPromises: [neverReady.promise],
    })

    activeTimers.clear()
    rafQueue.length = 0

    const controller = createPresentationPrintController({
      getViewer: () => viewer,
    })

    controller.triggerPrint()
    assert.equal(
      activeTimers.size,
      1,
      'triggerPrint with pending handle.ready should register the ready timeout timer',
    )

    controller.restoreAfterPrint()
    assert.equal(
      activeTimers.size,
      0,
      'restoreAfterPrint() while handle.ready is pending must leave 0 active timers',
    )

    controller.triggerPrint()
    assert.equal(activeTimers.size, 1)

    controller.dispose()
    assert.equal(
      activeTimers.size,
      0,
      'dispose() while handle.ready is pending must leave 0 active timers',
    )
  }

  dom.window.close()
  console.log('presentation print controller lifecycle: ok')
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
