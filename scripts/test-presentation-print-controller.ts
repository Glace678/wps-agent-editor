import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import JSZip from 'jszip'
import { JSDOM } from 'jsdom'
import { PptxViewer, RECOMMENDED_ZIP_LIMITS } from '@aiden0z/pptx-renderer'
import {
  buildPresentationPrintPageRuleCss,
  computePrintReadyTimeoutMs,
  computePrintScale,
  createPresentationPrintController,
  PORTRAIT_NOTES_PRINT_MAX_WIDTH,
  PRESENTATION_PRINT_PAGE_RULES_ATTR,
  resolvePrintOrientation,
  type PresentationPrintViewerLike,
} from '../src/lightweight-office/presentation-print'

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

const TINY_PNG_BYTES = Uint8Array.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
  0x49, 0x48, 0x44, 0x52, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
  0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4, 0x89, 0x00, 0x00, 0x00,
  0x0d, 0x49, 0x44, 0x41, 0x54, 0x78, 0x9c, 0x63, 0xf8, 0xcf, 0xc0, 0xf0,
  0x1f, 0x00, 0x05, 0x00, 0x01, 0xff, 0x89, 0x99, 0x3d, 0x1d, 0x00, 0x00,
  0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82,
])

async function buildSyntheticMediaPptx(slideCount: number): Promise<ArrayBuffer> {
  const zip = new JSZip()
  const slideOverrides: string[] = []
  const presRels: string[] = []
  const sldIds: string[] = []

  for (let i = 1; i <= slideCount; i += 1) {
    slideOverrides.push(
      `<Override PartName="/ppt/slides/slide${i}.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/>`,
    )
    presRels.push(
      `<Relationship Id="rIdSlide${i}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide${i}.xml"/>`,
    )
    sldIds.push(`<p:sldId id="${255 + i}" r:id="rIdSlide${i}"/>`)

    const imgBytes = new Uint8Array(TINY_PNG_BYTES.length + 16)
    imgBytes.set(TINY_PNG_BYTES, 0)
    imgBytes[TINY_PNG_BYTES.length] = i
    zip.file(`ppt/media/image${i}.png`, imgBytes)

    zip.file(
      `ppt/slides/_rels/slide${i}.xml.rels`,
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rIdImg" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="../media/image${i}.png"/>
</Relationships>`,
    )

    zip.file(
      `ppt/slides/slide${i}.xml`,
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:sld xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">
  <p:cSld>
    <p:spTree>
      <p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>
      <p:grpSpPr/>
      <p:pic>
        <p:nvPicPr><p:cNvPr id="2" name="Pic ${i}"/><p:cNvPicPr/><p:nvPr/></p:nvPicPr>
        <p:blipFill><a:blip r:embed="rIdImg"/><a:stretch><a:fillRect/></a:stretch></p:blipFill>
        <p:spPr>
          <a:xfrm><a:off x="457200" y="457200"/><a:ext cx="1828800" cy="1371600"/></a:xfrm>
          <a:prstGeom prst="rect"><a:avLst/></a:prstGeom>
        </p:spPr>
      </p:pic>
    </p:spTree>
  </p:cSld>
</p:sld>`,
    )
  }

  zip.file(
    '[Content_Types].xml',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Default Extension="png" ContentType="image/png"/>
  <Override PartName="/ppt/presentation.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml"/>
  ${slideOverrides.join('\n  ')}
</Types>`,
  )

  zip.file(
    '_rels/.rels',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="ppt/presentation.xml"/>
</Relationships>`,
  )

  zip.file(
    'ppt/_rels/presentation.xml.rels',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  ${presRels.join('\n  ')}
</Relationships>`,
  )

  zip.file(
    'ppt/presentation.xml',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:presentation xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">
  <p:sldIdLst>${sldIds.join('')}</p:sldIdLst>
  <p:sldSz cx="9144000" cy="5143500"/>
</p:presentation>`,
  )

  return zip.generateAsync({ type: 'arraybuffer' })
}

async function waitForCondition(predicate: () => boolean, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() >= deadline) {
      throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`)
    }
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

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
  const nativeEvent = globalThis.Event
  const nativeCustomEvent = globalThis.CustomEvent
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

    const slidesHookSrc = fs.readFileSync(
      path.join(rootDir, 'src/lightweight-office/editors/use-presentation-slides.ts'),
      'utf8',
    )
    assert.match(
      slidesHookSrc,
      /lazyMedia:\s*true/,
      'use-presentation-slides.ts must preserve lazyMedia: true',
    )
    assert.match(
      slidesHookSrc,
      /lazySlides:\s*true/,
      'use-presentation-slides.ts must preserve lazySlides: true',
    )
    assert.match(
      slidesHookSrc,
      /zipLimits:\s*RECOMMENDED_ZIP_LIMITS/,
      'use-presentation-slides.ts must preserve RECOMMENDED_ZIP_LIMITS',
    )
    assert.match(
      slidesHookSrc,
      /beginPrintMediaScope/,
      'use-presentation-slides.ts must expose beginPrintMediaScope',
    )
    assert.match(
      viewerSrc,
      /onBeforePrintPrepare:\s*\(activeViewer\)\s*=>\s*beginPrintMediaScope/,
      'PresentationViewer must wire beginPrintMediaScope into createPresentationPrintController',
    )
  }

  // 10. Bounded batch preparation renders slides across micro-yields and waits for all batches before printing.
  {
    const { viewer, renderedOrder, disposedSlides } = createFakeViewer({
      slideCount: 15,
      slideWidth: 1280,
      slideHeight: 720,
    })

    printCallCount = 0
    rafQueue.length = 0

    const controller = createPresentationPrintController({
      getViewer: () => viewer,
      batchSize: 4,
    })

    try {
      controller.triggerPrint()
      assert.deepEqual(
        renderedOrder,
        [0, 1, 2, 3],
        'triggerPrint must render only the first bounded batch synchronously',
      )
      assert.equal(printCallCount, 0, 'window.print must not fire before remaining batches finish')

      await waitForCondition(() => rafQueue.length === 1)
      assert.deepEqual(
        renderedOrder,
        Array.from({ length: 15 }, (_, i) => i),
        'all 15 slides must render in order across bounded batches',
      )
      assert.equal(
        dom.window.document.querySelectorAll('.presentation-print-page').length,
        15,
        'all 15 print pages must be mounted before window.print',
      )

      rafQueue.shift()?.()
      assert.equal(printCallCount, 1, 'window.print must fire once after all batches settle')

      controller.restoreAfterPrint()
      assert.equal(disposedSlides.length, 15, 'restoreAfterPrint must dispose all 15 slide handles')
      assert.equal(dom.window.document.querySelector('.presentation-print-root'), null)
    } finally {
      controller.dispose()
    }
  }

  // 11. Mid-batch cancellation via restoreAfterPrint stops subsequent batches and cleans up mounted handles and media.
  {
    const batch1Blocker = createDeferred()
    let mediaEvicted = 0
    const { viewer, renderedOrder, disposedSlides } = createFakeViewer({
      slideCount: 16,
      slideWidth: 960,
      slideHeight: 540,
      readyPromises: [Promise.resolve(), batch1Blocker.promise],
    })
    viewer.snapshotMediaCache = () => ({
      mediaKeys: new Set(['ppt/media/image1.png']),
      mediaUrlKeys: new Set(['ppt/media/image1.png']),
    })
    viewer.evictMediaCache = () => {
      mediaEvicted += 1
    }

    printCallCount = 0
    rafQueue.length = 0

    const controller = createPresentationPrintController({
      getViewer: () => viewer,
      batchSize: 4,
    })

    try {
      controller.triggerPrint()
      assert.deepEqual(renderedOrder, [0, 1, 2, 3], 'only batch 1 should render before yield')

      controller.restoreAfterPrint()
      assert.deepEqual(disposedSlides, [0, 1, 2, 3], 'restoreAfterPrint must dispose batch 1 handles immediately')
      assert.equal(mediaEvicted, 1, 'restoreAfterPrint must evict print-added media on cancellation')
      assert.equal(dom.window.document.querySelector('.presentation-print-root'), null)

      batch1Blocker.resolve()
      await new Promise((resolve) => setTimeout(resolve, 25))

      assert.deepEqual(
        renderedOrder,
        [0, 1, 2, 3],
        'cancelled print run must never render subsequent batches',
      )
      assert.equal(rafQueue.length, 0, 'cancelled print run must not schedule rAF')
      assert.equal(printCallCount, 0, 'cancelled print run must not invoke window.print')
    } finally {
      controller.dispose()
    }
  }

  // 12. Real PptxViewer integration: restoreAfterPrint and dispose evict print-added media buffers and revoke Blob URLs
  //     while keeping pre-existing active-slide media intact and re-loadable on subsequent navigation.
  {
    Object.assign(globalThis, {
      Event: nativeEvent,
      CustomEvent: nativeCustomEvent,
      DOMParser: dom.window.DOMParser,
      Node: dom.window.Node,
      Element: dom.window.Element,
      getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
    })

    let nextBlobId = 0
    const activeBlobUrls = new Set<string>()
    const revokedBlobUrls: string[] = []
    const origCreateObjectURL = URL.createObjectURL
    const origRevokeObjectURL = URL.revokeObjectURL
    URL.createObjectURL = () => {
      const url = `blob:test-print-${++nextBlobId}`
      activeBlobUrls.add(url)
      return url
    }
    URL.revokeObjectURL = (url: string) => {
      activeBlobUrls.delete(url)
      revokedBlobUrls.push(url)
    }

    const host = dom.window.document.createElement('div')
    dom.window.document.body.appendChild(host)
    const realViewer = new PptxViewer(host, {
      fitMode: 'contain',
      zoomPercent: 100,
      zipLimits: RECOMMENDED_ZIP_LIMITS,
      lazyMedia: true,
      lazySlides: true,
      pdfjs: false,
    })

    try {
      const pptxBuffer = await buildSyntheticMediaPptx(12)
      await realViewer.open(pptxBuffer, {
        renderMode: 'slide',
        lazyMedia: true,
        lazySlides: true,
      })

      await waitForCondition(() => activeBlobUrls.size >= 1)

      const pres = realViewer.presentationData
      assert.ok(pres, 'presentationData must be populated')
      const prePrintBlobUrls = new Set(activeBlobUrls)
      assert.equal(prePrintBlobUrls.size, 1, 'exactly 1 Blob URL must be active before print')
      assert.equal(pres.media.size, 0, 'PptxMediaLruManager must release raw bytes after creating Blob URL')

      printCallCount = 0
      rafQueue.length = 0
      const controller = createPresentationPrintController({
        getViewer: () => realViewer,
        batchSize: 4,
      })

      try {
        controller.triggerPrint()
        await waitForCondition(() => rafQueue.length === 1)

        assert.equal(activeBlobUrls.size, 12, 'all 12 Blob URLs must be active at print peak')

        rafQueue.shift()?.()
        assert.equal(printCallCount, 1)

        dom.window.dispatchEvent(new dom.window.Event('afterprint'))

        assert.equal(
          pres.media.size,
          0,
          'afterprint must leave no retained raw presentation.media buffers',
        )
        assert.equal(
          pres.mediaResolver?.loadedCount,
          0,
          'mediaResolver.loadedCount must remain at baseline after restoreAfterPrint',
        )
        assert.equal(
          activeBlobUrls.size,
          1,
          'afterprint must revoke print-added mediaUrlCache Blob URLs back to pre-print count',
        )
        for (const preUrl of prePrintBlobUrls) {
          assert.equal(
            activeBlobUrls.has(preUrl),
            true,
            'pre-existing active-slide Blob URL must NOT be revoked',
          )
          assert.equal(
            revokedBlobUrls.includes(preUrl),
            false,
            'pre-existing active-slide Blob URL must not appear in revoked list',
          )
        }
        assert.equal(revokedBlobUrls.length, 11, '11 print-added Blob URLs must be revoked')

        // Navigating to a previously printed slide must seamlessly re-decompress its media on demand.
        const blobCountBeforeNav = activeBlobUrls.size
        await realViewer.goToSlide(5)
        await waitForCondition(() => activeBlobUrls.size > blobCountBeforeNav)
        assert.equal(
          activeBlobUrls.size,
          blobCountBeforeNav + 1,
          'evicted media must reload on demand when navigating to slide 6',
        )

        // Disposing mid-print must also evict print-added media and revoke newly created Blob URLs.
        const beforeDisposeMediaSize = pres.media.size
        const beforeDisposeBlobCount = activeBlobUrls.size
        controller.prepareForPrint()
        await waitForCondition(() => activeBlobUrls.size === 12)
        controller.dispose()
        assert.equal(
          pres.media.size,
          beforeDisposeMediaSize,
          'dispose must evict print-added presentation.media buffers',
        )
        assert.equal(
          activeBlobUrls.size,
          beforeDisposeBlobCount,
          'dispose must revoke print-added Blob URLs',
        )
      } finally {
        controller.dispose()
      }
    } finally {
      realViewer.destroy()
      host.remove()
      URL.createObjectURL = origCreateObjectURL
      URL.revokeObjectURL = origRevokeObjectURL
    }
  }

  // 13. Repeated print cycles leave zero DOM node, event listener, or slide handle leaks.
  {
    const listenerCounts = new Map<string, number>()
    const origAdd = dom.window.addEventListener.bind(dom.window)
    const origRemove = dom.window.removeEventListener.bind(dom.window)
    dom.window.addEventListener = ((type: string, listener: EventListenerOrEventListenerObject, options?: boolean | AddEventListenerOptions) => {
      listenerCounts.set(type, (listenerCounts.get(type) ?? 0) + 1)
      return origAdd(type, listener, options)
    }) as typeof dom.window.addEventListener
    dom.window.removeEventListener = ((type: string, listener: EventListenerOrEventListenerObject, options?: boolean | EventListenerOptions) => {
      listenerCounts.set(type, (listenerCounts.get(type) ?? 0) - 1)
      return origRemove(type, listener, options)
    }) as typeof dom.window.removeEventListener

    try {
      const baselineDomCount = dom.window.document.body.querySelectorAll('*').length
      const { viewer, renderedOrder, disposedSlides } = createFakeViewer({
        slideCount: 10,
        slideWidth: 1280,
        slideHeight: 720,
      })

      const controller = createPresentationPrintController({
        getViewer: () => viewer,
        batchSize: 4,
      })

      assert.equal(listenerCounts.get('beforeprint'), 1)
      assert.equal(listenerCounts.get('afterprint'), 1)

      for (let cycle = 0; cycle < 5; cycle += 1) {
        rafQueue.length = 0
        controller.triggerPrint()
        await waitForCondition(() => rafQueue.length === 1)
        rafQueue.shift()?.()
        dom.window.dispatchEvent(new dom.window.Event('afterprint'))
        assert.equal(
          dom.window.document.body.querySelectorAll('*').length,
          baselineDomCount,
          `cycle ${cycle + 1} must not leak DOM nodes`,
        )
        assert.equal(
          renderedOrder.length - disposedSlides.length,
          0,
          `cycle ${cycle + 1} must not leak slide handles`,
        )
      }

      controller.dispose()
      assert.equal(listenerCounts.get('beforeprint'), 0, 'beforeprint listener must be removed on dispose')
      assert.equal(listenerCounts.get('afterprint'), 0, 'afterprint listener must be removed on dispose')
      assert.equal(
        dom.window.document.body.querySelectorAll('*').length,
        baselineDomCount,
        'DOM node count must return to baseline after dispose',
      )
    } finally {
      dom.window.addEventListener = origAdd
      dom.window.removeEventListener = origRemove
    }
  }

  dom.window.close()
  console.log('presentation print controller lifecycle: ok')
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
