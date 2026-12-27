import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { JSDOM } from 'jsdom'
import {
  computePrintPageOrientation,
  computePrintTargetWidth,
  createPdfPrintController,
  DEFAULT_PRINT_DPI,
  FALLBACK_CLEANUP_MS,
  MAX_PRINT_PAGE_PIXELS,
  MAX_PRINT_PAGE_SIDE,
  PDF_PRINT_ORIENTATION_ATTR,
  PDF_PRINT_PAGE_ATTR,
  PDF_PRINT_ROOT_ATTR,
  type PdfPrintProgress,
} from '../src/lightweight-office/pdf-print'
import type { PdfPageInfo, PdfRenderFormat, PdfRenderResult, PdfRotation } from '../src/lightweight-office/pdf/mupdf-protocol'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

async function main() {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"><div class="pdf-viewer-panel"><div data-pdf-scroll-container></div></div></div></body></html>')
  Object.assign(globalThis, {
    window: dom.window,
    document: dom.window.document,
    HTMLElement: dom.window.HTMLElement,
    HTMLImageElement: dom.window.HTMLImageElement,
    Event: dom.window.Event,
  })
  // JSDOM does not define requestAnimationFrame by default on window.
  dom.window.requestAnimationFrame = (cb: FrameRequestCallback) => {
    cb(0)
    return 1
  }
  dom.window.cancelAnimationFrame = () => undefined

  // 1. Print target width calculation (150 DPI, rotation, dimension/pixel caps, large page count)
  {
    const letter: PdfPageInfo = { index: 0, width: 612, height: 792 }
    assert.equal(computePrintTargetWidth(letter, 0), Math.round(612 * (DEFAULT_PRINT_DPI / 72)))
    assert.equal(computePrintTargetWidth(letter, 90), Math.round(792 * (DEFAULT_PRINT_DPI / 72)))
    assert.equal(computePrintTargetWidth(letter, 180), Math.round(612 * (DEFAULT_PRINT_DPI / 72)))
    assert.equal(computePrintTargetWidth(letter, 270), Math.round(792 * (DEFAULT_PRINT_DPI / 72)))

    const blueprint: PdfPageInfo = { index: 0, width: 2592, height: 1728 }
    const cappedWidth = computePrintTargetWidth(blueprint, 0)
    assert.ok(cappedWidth <= MAX_PRINT_PAGE_SIDE, `expected ${cappedWidth} <= ${MAX_PRINT_PAGE_SIDE}`)
    const cappedHeight = Math.round(cappedWidth * (blueprint.height / blueprint.width))
    assert.ok(
      cappedWidth * cappedHeight <= MAX_PRINT_PAGE_PIXELS * 1.02,
      `expected pixel area ${cappedWidth * cappedHeight} within cap`,
    )

    const longDocWidth = computePrintTargetWidth(letter, 0, { pageCount: 500 })
    const singlePageWidth = computePrintTargetWidth(letter, 0, { pageCount: 1 })
    assert.ok(longDocWidth < singlePageWidth, 'very long PDFs must scale down per-page raster width to stay bounded')
    assert.ok(longDocWidth >= 400, 'scaled-down width must remain legible')
  }

  // 2. Full print lifecycle: flush -> sequential render with rotation, PNG format & WAE annotations ->
  //    progress reporting -> mount [data-pdf-print-root] -> print() -> afterprint cleanup + blob revocation + scroll restore.
  {
    const pages: PdfPageInfo[] = [
      { index: 0, width: 612, height: 792 },
      { index: 1, width: 612, height: 792 },
      { index: 2, width: 792, height: 612 },
    ]
    const scrollEl = dom.window.document.querySelector('[data-pdf-scroll-container]') as HTMLElement
    scrollEl.scrollTop = 420
    scrollEl.scrollLeft = 35

    const events: string[] = []
    const progressLog: Array<PdfPrintProgress | null> = []
    let activeRenders = 0
    let maxConcurrentRenders = 0
    const createdUrls: string[] = []
    const revokedUrls: string[] = []
    let printCalls = 0
    const renderedCalls: Array<{
      pageIndex: number
      targetWidth: number
      rotation: PdfRotation
      includeWaeAnnotations?: boolean
      format?: PdfRenderFormat
    }> = []

    const fakeClient = {
      render: async (
        pageIndex: number,
        targetWidth: number,
        rotation: PdfRotation,
        options?: { priority?: 'high' | 'low'; epoch?: number; includeWaeAnnotations?: boolean; format?: PdfRenderFormat },
      ): Promise<PdfRenderResult> => {
        activeRenders += 1
        maxConcurrentRenders = Math.max(maxConcurrentRenders, activeRenders)
        events.push(`render-start:${pageIndex}`)
        renderedCalls.push({
          pageIndex,
          targetWidth,
          rotation,
          includeWaeAnnotations: options?.includeWaeAnnotations,
          format: options?.format,
        })
        await sleep(5)
        events.push(`render-end:${pageIndex}`)
        activeRenders -= 1
        const aspect = rotation === 90 || rotation === 270
          ? pages[pageIndex].width / pages[pageIndex].height
          : pages[pageIndex].height / pages[pageIndex].width
        return {
          pageIndex,
          width: targetWidth,
          height: Math.round(targetWidth * aspect),
          png: new Uint8Array([137, 80, 78, 71, pageIndex]).buffer,
        }
      },
    }

    const controller = createPdfPrintController({
      getClient: () => fakeClient,
      getPages: () => pages,
      getRotation: () => 90,
      getScrollElement: () => scrollEl,
      onProgress: (p) => progressLog.push(p ? { ...p } : null),
      flushBeforePrint: async () => {
        events.push('flush-start')
        await sleep(5)
        events.push('flush-end')
      },
      createObjectURL: () => {
        const url = `blob:pdf-print-${createdUrls.length}`
        createdUrls.push(url)
        return url
      },
      revokeObjectURL: (url) => {
        revokedUrls.push(url)
      },
      decodeImage: async () => undefined,
      print: () => {
        printCalls += 1
        events.push('print')
        // Simulate browser resetting scroll position while #root is hidden during print.
        scrollEl.scrollTop = 0
        scrollEl.scrollLeft = 0
      },
    })

    try {
      const ok = await controller.prepareAndPrint()
      assert.equal(ok, true)
      assert.equal(printCalls, 1)
      assert.equal(maxConcurrentRenders, 1, 'pages must render sequentially to bound worker memory')
      assert.deepEqual(events, [
        'flush-start',
        'flush-end',
        'render-start:0',
        'render-end:0',
        'render-start:1',
        'render-end:1',
        'render-start:2',
        'render-end:2',
        'print',
      ])
      assert.deepEqual(progressLog, [
        { completed: 0, total: 3 },
        { completed: 1, total: 3 },
        { completed: 2, total: 3 },
        { completed: 3, total: 3 },
        null,
      ])
      assert.equal(renderedCalls.length, 3)
      assert.ok(renderedCalls.every((call) => call.rotation === 90))
      assert.ok(renderedCalls.every((call) => call.includeWaeAnnotations === true))
      assert.ok(renderedCalls.every((call) => call.format === 'png'))

      const printRoot = dom.window.document.querySelector(`[${PDF_PRINT_ROOT_ATTR}]`)
      assert.ok(printRoot, 'print root container must be mounted during print')
      const sheets = Array.from(printRoot.querySelectorAll(`[${PDF_PRINT_PAGE_ATTR}]`)) as HTMLElement[]
      assert.equal(sheets.length, 3)
      const expectedOrientations = ['landscape', 'landscape', 'portrait']
      sheets.forEach((sheet, idx) => {
        assert.equal(sheet.getAttribute(PDF_PRINT_PAGE_ATTR), String(idx + 1))
        assert.equal(sheet.getAttribute(PDF_PRINT_ORIENTATION_ATTR), expectedOrientations[idx])
        const img = sheet.querySelector('img')
        assert.ok(img, `page ${idx + 1} must contain an <img>`)
        assert.equal(img.getAttribute('src'), `blob:pdf-print-${idx}`)
        assert.ok(img.width > 0 && img.height > 0)
      })

      // Re-entrancy guard while print is active
      assert.equal(controller.isPrinting(), true)
      const reentrant = await controller.prepareAndPrint()
      assert.equal(reentrant, false, 're-entrant print while active must be ignored')
      assert.equal(printCalls, 1)

      // Fire afterprint and verify complete cleanup + scroll restoration
      dom.window.dispatchEvent(new dom.window.Event('afterprint'))
      assert.equal(controller.isPrinting(), false)
      assert.equal(dom.window.document.querySelector(`[${PDF_PRINT_ROOT_ATTR}]`), null)
      assert.equal(revokedUrls.length, 3)
      assert.deepEqual([...revokedUrls].sort(), [...createdUrls].sort())
      assert.equal(scrollEl.scrollTop, 420)
      assert.equal(scrollEl.scrollLeft, 35)
    } finally {
      controller.dispose()
    }
  }

  // 3. Fallback timer cleanup when afterprint never fires
  {
    const pages: PdfPageInfo[] = [{ index: 0, width: 612, height: 792 }]
    const revokedUrls: string[] = []
    let urlCounter = 0

    const controller = createPdfPrintController({
      getClient: () => ({
        render: async (pageIndex, targetWidth) => ({
          pageIndex,
          width: targetWidth,
          height: Math.round(targetWidth * 1.29),
          png: new Uint8Array([1, 2, 3]).buffer,
        }),
      }),
      getPages: () => pages,
      getRotation: () => 0,
      fallbackCleanupMs: 25,
      createObjectURL: () => `blob:fallback-${++urlCounter}`,
      revokeObjectURL: (url) => revokedUrls.push(url),
      decodeImage: async () => undefined,
      print: () => undefined,
    })

    try {
      const ok = await controller.prepareAndPrint()
      assert.equal(ok, true)
      assert.ok(dom.window.document.querySelector(`[${PDF_PRINT_ROOT_ATTR}]`))
      await sleep(60)
      assert.equal(controller.isPrinting(), false)
      assert.equal(dom.window.document.querySelector(`[${PDF_PRINT_ROOT_ATTR}]`), null)
      assert.deepEqual(revokedUrls, ['blob:fallback-1'])
    } finally {
      controller.dispose()
    }
  }

  // 4. Cancellation on dispose() mid-render aborts remaining pages and revokes created URLs
  {
    const pages: PdfPageInfo[] = [
      { index: 0, width: 612, height: 792 },
      { index: 1, width: 612, height: 792 },
    ]
    const revokedUrls: string[] = []
    const renderedIndices: number[] = []
    let printCalls = 0
    let resolvePage0!: (value: PdfRenderResult) => void

    const controller = createPdfPrintController({
      getClient: () => ({
        render: (pageIndex) => {
          renderedIndices.push(pageIndex)
          return new Promise<PdfRenderResult>((resolve) => {
            resolvePage0 = resolve
          })
        },
      }),
      getPages: () => pages,
      getRotation: () => 0,
      createObjectURL: () => 'blob:cancel-test',
      revokeObjectURL: (url) => revokedUrls.push(url),
      decodeImage: async () => undefined,
      print: () => {
        printCalls += 1
      },
    })

    const promise = controller.prepareAndPrint()
    await sleep(5)
    assert.deepEqual(renderedIndices, [0])
    controller.dispose()
    resolvePage0({
      pageIndex: 0,
      width: 1000,
      height: 1200,
      png: new Uint8Array([1]).buffer,
    })
    const ok = await promise
    assert.equal(ok, false)
    assert.deepEqual(renderedIndices, [0], 'page 1 must not render after dispose')
    assert.equal(printCalls, 0, 'window.print must not be called after dispose')
    assert.equal(dom.window.document.querySelector(`[${PDF_PRINT_ROOT_ATTR}]`), null)
    assert.equal(revokedUrls.length, 0)
  }

  // 5. User cancelPrint() mid-render aborts cleanly, clears progress, revokes URLs, and allows retry (#321)
  {
    const pages: PdfPageInfo[] = [
      { index: 0, width: 612, height: 792 },
      { index: 1, width: 612, height: 792 },
      { index: 2, width: 612, height: 792 },
    ]
    const revokedUrls: string[] = []
    const progressLog: Array<PdfPrintProgress | null> = []
    let urlCounter = 0
    let printCalls = 0
    let resolvePage1!: (value: PdfRenderResult) => void
    let stallPage1 = true

    const controller = createPdfPrintController({
      getClient: () => ({
        render: (pageIndex, targetWidth) => {
          if (stallPage1 && pageIndex === 1) {
            return new Promise<PdfRenderResult>((resolve) => {
              resolvePage1 = resolve
            })
          }
          return Promise.resolve({
            pageIndex,
            width: targetWidth,
            height: Math.round(targetWidth * 1.29),
            png: new Uint8Array([pageIndex]).buffer,
          })
        },
      }),
      getPages: () => pages,
      getRotation: () => 0,
      onProgress: (p) => progressLog.push(p ? { ...p } : null),
      createObjectURL: () => `blob:user-cancel-${++urlCounter}`,
      revokeObjectURL: (url) => revokedUrls.push(url),
      decodeImage: async () => undefined,
      print: () => {
        printCalls += 1
      },
    })

    try {
      const promise = controller.prepareAndPrint()
      await sleep(10)
      assert.equal(controller.isPrinting(), true)
      controller.cancelPrint()
      assert.equal(controller.isPrinting(), false)
      assert.deepEqual(revokedUrls, ['blob:user-cancel-1'])
      assert.equal(progressLog[progressLog.length - 1], null)
      resolvePage1({
        pageIndex: 1,
        width: 1000,
        height: 1290,
        png: new Uint8Array([1]).buffer,
      })
      const cancelledOk = await promise
      assert.equal(cancelledOk, false)
      assert.equal(printCalls, 0)

      // Subsequent print after cancelPrint() must succeed normally.
      stallPage1 = false
      const retryOk = await controller.prepareAndPrint()
      assert.equal(retryOk, true)
      assert.equal(printCalls, 1)
      controller.cleanupAfterPrint()
    } finally {
      controller.dispose()
    }
  }

  // 6. Render error cleans up earlier page blob URLs and unlocks subsequent prints
  {
    const pages: PdfPageInfo[] = [
      { index: 0, width: 612, height: 792 },
      { index: 1, width: 612, height: 792 },
    ]
    const revokedUrls: string[] = []
    let shouldFail = true
    let printCalls = 0
    let urlCounter = 0

    const controller = createPdfPrintController({
      getClient: () => ({
        render: async (pageIndex, targetWidth) => {
          if (shouldFail && pageIndex === 1) {
            throw new Error('simulated worker render failure')
          }
          return {
            pageIndex,
            width: targetWidth,
            height: Math.round(targetWidth * 1.29),
            png: new Uint8Array([pageIndex]).buffer,
          }
        },
      }),
      getPages: () => pages,
      getRotation: () => 0,
      createObjectURL: () => `blob:err-recovery-${++urlCounter}`,
      revokeObjectURL: (url) => revokedUrls.push(url),
      decodeImage: async () => undefined,
      print: () => {
        printCalls += 1
      },
    })

    try {
      const firstOk = await controller.prepareAndPrint()
      assert.equal(firstOk, false)
      assert.equal(printCalls, 0)
      assert.equal(controller.isPrinting(), false)
      assert.deepEqual(revokedUrls, ['blob:err-recovery-1'])
      assert.equal(dom.window.document.querySelector(`[${PDF_PRINT_ROOT_ATTR}]`), null)

      shouldFail = false
      const secondOk = await controller.prepareAndPrint()
      assert.equal(secondOk, true)
      assert.equal(printCalls, 1)
      controller.cleanupAfterPrint()
      assert.equal(revokedUrls.length, 3)
    } finally {
      controller.dispose()
    }
  }

  // 7. Per-page orientation attributes across portrait, landscape, 90°/270° rotated, and mixed-orientation documents
  {
    const portraitPage: PdfPageInfo = { index: 0, width: 612, height: 792 }
    const landscapePage: PdfPageInfo = { index: 1, width: 792, height: 612 }
    const squarePage: PdfPageInfo = { index: 2, width: 600, height: 600 }

    assert.equal(computePrintPageOrientation(portraitPage, 0), 'portrait')
    assert.equal(computePrintPageOrientation(portraitPage, 90), 'landscape')
    assert.equal(computePrintPageOrientation(portraitPage, 180), 'portrait')
    assert.equal(computePrintPageOrientation(portraitPage, 270), 'landscape')
    assert.equal(computePrintPageOrientation(landscapePage, 0), 'landscape')
    assert.equal(computePrintPageOrientation(landscapePage, 90), 'portrait')
    assert.equal(computePrintPageOrientation(landscapePage, 180), 'landscape')
    assert.equal(computePrintPageOrientation(landscapePage, 270), 'portrait')
    assert.equal(computePrintPageOrientation(squarePage, 0), 'portrait')
    assert.equal(computePrintPageOrientation(squarePage, 90), 'portrait')

    const mixedPages: PdfPageInfo[] = [portraitPage, landscapePage, portraitPage]
    let currentRotation: PdfRotation = 0
    let urlCounter = 0

    const controller = createPdfPrintController({
      getClient: () => ({
        render: async (pageIndex, targetWidth) => ({
          pageIndex,
          width: targetWidth,
          height: targetWidth,
          png: new Uint8Array([pageIndex]).buffer,
        }),
      }),
      getPages: () => mixedPages,
      getRotation: () => currentRotation,
      createObjectURL: () => `blob:orient-${++urlCounter}`,
      revokeObjectURL: () => undefined,
      decodeImage: async () => undefined,
      print: () => undefined,
    })

    try {
      currentRotation = 0
      assert.equal(await controller.prepareAndPrint(), true)
      const sheets0 = Array.from(
        dom.window.document.querySelectorAll(`[${PDF_PRINT_ROOT_ATTR}] [${PDF_PRINT_PAGE_ATTR}]`),
      ) as HTMLElement[]
      assert.deepEqual(
        sheets0.map((el) => el.getAttribute(PDF_PRINT_ORIENTATION_ATTR)),
        ['portrait', 'landscape', 'portrait'],
      )
      controller.cleanupAfterPrint()

      currentRotation = 90
      assert.equal(await controller.prepareAndPrint(), true)
      const sheets90 = Array.from(
        dom.window.document.querySelectorAll(`[${PDF_PRINT_ROOT_ATTR}] [${PDF_PRINT_PAGE_ATTR}]`),
      ) as HTMLElement[]
      assert.deepEqual(
        sheets90.map((el) => el.getAttribute(PDF_PRINT_ORIENTATION_ATTR)),
        ['landscape', 'portrait', 'landscape'],
      )
      controller.cleanupAfterPrint()

      currentRotation = 270
      assert.equal(await controller.prepareAndPrint(), true)
      const sheets270 = Array.from(
        dom.window.document.querySelectorAll(`[${PDF_PRINT_ROOT_ATTR}] [${PDF_PRINT_PAGE_ATTR}]`),
      ) as HTMLElement[]
      assert.deepEqual(
        sheets270.map((el) => el.getAttribute(PDF_PRINT_ORIENTATION_ATTR)),
        ['landscape', 'portrait', 'landscape'],
      )
      controller.cleanupAfterPrint()
    } finally {
      controller.dispose()
    }
  }

  // 8. Guarded non-blocking WebView cleanup: stays mounted past 1000 ms, gates on print media exit,
  //    cleans up on matchMedia('print') change, focus, or visible visibilitychange without leaking listeners
  {
    assert.equal(FALLBACK_CLEANUP_MS, 30_000, 'default fallback safety timeout must be 30000 ms')

    let printMediaMatches = false
    const mediaListeners = new Set<(event: MediaQueryListEvent) => void>()
    const originalMatchMedia = dom.window.matchMedia
    dom.window.matchMedia = ((query: string) => ({
      matches: query === 'print' ? printMediaMatches : false,
      media: query,
      onchange: null,
      addEventListener: (_type: string, listener: EventListenerOrEventListenerObject) => {
        if (typeof listener === 'function') {
          mediaListeners.add(listener as (event: MediaQueryListEvent) => void)
        }
      },
      removeEventListener: (_type: string, listener: EventListenerOrEventListenerObject) => {
        if (typeof listener === 'function') {
          mediaListeners.delete(listener as (event: MediaQueryListEvent) => void)
        }
      },
      addListener: () => undefined,
      removeListener: () => undefined,
      dispatchEvent: () => true,
    })) as unknown as typeof dom.window.matchMedia

    let visibilityState: DocumentVisibilityState = 'visible'
    Object.defineProperty(dom.window.document, 'visibilityState', {
      configurable: true,
      get: () => visibilityState,
    })

    let activeFocusListeners = 0
    let activeVisibilityListeners = 0
    const origWinAdd = dom.window.addEventListener.bind(dom.window)
    const origWinRemove = dom.window.removeEventListener.bind(dom.window)
    const origDocAdd = dom.window.document.addEventListener.bind(dom.window.document)
    const origDocRemove = dom.window.document.removeEventListener.bind(dom.window.document)

    dom.window.addEventListener = ((type: string, listener: EventListenerOrEventListenerObject, opts?: boolean | AddEventListenerOptions) => {
      if (type === 'focus') activeFocusListeners += 1
      return origWinAdd(type, listener, opts)
    }) as typeof dom.window.addEventListener
    dom.window.removeEventListener = ((type: string, listener: EventListenerOrEventListenerObject, opts?: boolean | EventListenerOptions) => {
      if (type === 'focus') activeFocusListeners -= 1
      return origWinRemove(type, listener, opts)
    }) as typeof dom.window.removeEventListener
    dom.window.document.addEventListener = ((type: string, listener: EventListenerOrEventListenerObject, opts?: boolean | AddEventListenerOptions) => {
      if (type === 'visibilitychange') activeVisibilityListeners += 1
      return origDocAdd(type, listener, opts)
    }) as typeof dom.window.document.addEventListener
    dom.window.document.removeEventListener = ((type: string, listener: EventListenerOrEventListenerObject, opts?: boolean | EventListenerOptions) => {
      if (type === 'visibilitychange') activeVisibilityListeners -= 1
      return origDocRemove(type, listener, opts)
    }) as typeof dom.window.document.removeEventListener

    const pages: PdfPageInfo[] = [{ index: 0, width: 792, height: 612 }]
    const revokedUrls: string[] = []
    let urlCounter = 0

    const controller = createPdfPrintController({
      getClient: () => ({
        render: async (pageIndex, targetWidth) => ({
          pageIndex,
          width: targetWidth,
          height: Math.round(targetWidth * 0.77),
          png: new Uint8Array([9, 8, 7]).buffer,
        }),
      }),
      getPages: () => pages,
      getRotation: () => 0,
      createObjectURL: () => `blob:guarded-${++urlCounter}`,
      revokeObjectURL: (url) => revokedUrls.push(url),
      decodeImage: async () => undefined,
      print: () => undefined,
    })

    try {
      // 8a. Remains mounted past 1000 ms when window.print() returns non-blocking without afterprint
      printMediaMatches = false
      assert.equal(await controller.prepareAndPrint(), true)
      assert.equal(activeFocusListeners, 1)
      assert.equal(activeVisibilityListeners, 1)
      await sleep(1100)
      assert.equal(controller.isPrinting(), true, 'must remain active past 1000 ms in non-blocking WebView')
      assert.ok(dom.window.document.querySelector(`[${PDF_PRINT_ROOT_ATTR}]`), 'print root must remain mounted past 1000 ms')
      assert.equal(revokedUrls.length, 0, 'blob URLs must not be revoked at 1000 ms')

      // 8b. While print media is active, focus and visibilitychange must not tear down
      printMediaMatches = true
      dom.window.dispatchEvent(new dom.window.Event('focus'))
      visibilityState = 'visible'
      dom.window.document.dispatchEvent(new dom.window.Event('visibilitychange'))
      assert.equal(controller.isPrinting(), true)
      assert.ok(dom.window.document.querySelector(`[${PDF_PRINT_ROOT_ATTR}]`))
      assert.equal(revokedUrls.length, 0)

      // 8c. matchMedia('print') change exit cleans up and removes fallback listeners
      printMediaMatches = false
      for (const listener of mediaListeners) {
        listener({ matches: false } as MediaQueryListEvent)
      }
      assert.equal(controller.isPrinting(), false)
      assert.equal(dom.window.document.querySelector(`[${PDF_PRINT_ROOT_ATTR}]`), null)
      assert.deepEqual(revokedUrls, ['blob:guarded-1'])
      assert.equal(activeFocusListeners, 0, 'focus listener must be removed after cleanup')
      assert.equal(activeVisibilityListeners, 0, 'visibilitychange listener must be removed after cleanup')

      // 8d. Window focus return cleans up when print media is inactive
      assert.equal(await controller.prepareAndPrint(), true)
      assert.equal(activeFocusListeners, 1)
      assert.equal(activeVisibilityListeners, 1)
      dom.window.dispatchEvent(new dom.window.Event('focus'))
      assert.equal(controller.isPrinting(), false)
      assert.equal(dom.window.document.querySelector(`[${PDF_PRINT_ROOT_ATTR}]`), null)
      assert.deepEqual(revokedUrls, ['blob:guarded-1', 'blob:guarded-2'])
      assert.equal(activeFocusListeners, 0)
      assert.equal(activeVisibilityListeners, 0)

      // 8e. visibilitychange ignores 'hidden' and cleans up on return to 'visible' when print media is inactive
      assert.equal(await controller.prepareAndPrint(), true)
      visibilityState = 'hidden'
      dom.window.document.dispatchEvent(new dom.window.Event('visibilitychange'))
      assert.equal(controller.isPrinting(), true, 'hidden visibilitychange must not clean up')
      assert.ok(dom.window.document.querySelector(`[${PDF_PRINT_ROOT_ATTR}]`))

      visibilityState = 'visible'
      dom.window.document.dispatchEvent(new dom.window.Event('visibilitychange'))
      assert.equal(controller.isPrinting(), false)
      assert.equal(dom.window.document.querySelector(`[${PDF_PRINT_ROOT_ATTR}]`), null)
      assert.deepEqual(revokedUrls, ['blob:guarded-1', 'blob:guarded-2', 'blob:guarded-3'])
      assert.equal(activeFocusListeners, 0)
      assert.equal(activeVisibilityListeners, 0)
    } finally {
      controller.dispose()
      dom.window.matchMedia = originalMatchMedia
      dom.window.addEventListener = origWinAdd
      dom.window.removeEventListener = origWinRemove
      dom.window.document.addEventListener = origDocAdd
      dom.window.document.removeEventListener = origDocRemove
    }
    assert.equal(activeFocusListeners, 0)
    assert.equal(activeVisibilityListeners, 0)
  }

  // 9. @media print CSS & source wiring guards
  {
    const pdfPrintCss = fs.readFileSync(
      path.join(root, 'src', 'lightweight-office', 'pdf-print.css'),
      'utf8',
    )
    assert.match(pdfPrintCss, /@media\s+print/, 'pdf-print.css must define @media print rules')
    assert.match(
      pdfPrintCss,
      /@media\s+print[\s\S]*@page\s+pdf-portrait\s*\{[\s\S]*size:\s*portrait;[\s\S]*margin:\s*0;[\s\S]*\}/,
      'pdf-print.css must define named @page pdf-portrait rule inside @media print',
    )
    assert.match(
      pdfPrintCss,
      /@media\s+print[\s\S]*@page\s+pdf-landscape\s*\{[\s\S]*size:\s*landscape;[\s\S]*margin:\s*0;[\s\S]*\}/,
      'pdf-print.css must define named @page pdf-landscape rule inside @media print',
    )
    assert.doesNotMatch(
      pdfPrintCss,
      /@page\s*\{/,
      'pdf-print.css must scope @page rules to named pages so other editors stay unaffected',
    )
    assert.match(
      pdfPrintCss,
      /\[data-pdf-print-root\]\s+\[data-pdf-print-page\]\[data-pdf-print-orientation="portrait"\]\s*\{[\s\S]*page:\s*pdf-portrait;/,
      'pdf-print.css must bind portrait sheets to @page pdf-portrait',
    )
    assert.match(
      pdfPrintCss,
      /\[data-pdf-print-root\]\s+\[data-pdf-print-page\]\[data-pdf-print-orientation="landscape"\]\s*\{[\s\S]*page:\s*pdf-landscape;/,
      'pdf-print.css must bind landscape sheets to @page pdf-landscape',
    )
    assert.match(pdfPrintCss, /\[data-pdf-print-root\]/, 'pdf-print.css must style [data-pdf-print-root]')
    assert.match(pdfPrintCss, /visibility:\s*visible\s*!important/, 'pdf-print.css must override global visibility: hidden !important')
    assert.match(pdfPrintCss, /break-after:\s*page/, 'pdf-print.css must enforce one page per sheet')
    assert.match(pdfPrintCss, /:last-child[\s\S]*?break-after:\s*auto/, 'pdf-print.css must avoid trailing blank page')
    assert.match(pdfPrintCss, /\.pdf-viewer-panel/, 'pdf-print.css must include fallback print visibility for .pdf-viewer-panel')

    const editorSource = fs.readFileSync(
      path.join(root, 'src', 'lightweight-office', 'LightweightDocumentEditor.tsx'),
      'utf8',
    )
    assert.match(
      editorSource,
      /<PdfViewer[\s\S]*?onRegisterPrint=\{handleRegisterPrint\}/,
      'LightweightDocumentEditor.tsx must pass onRegisterPrint={handleRegisterPrint} to PdfViewer',
    )

    assert.match(
      editorSource,
      /import\('\.\/pdf-print\.css'\)/,
      'LightweightDocumentEditor.tsx must load pdf-print.css with the PdfViewer chunk',
    )

    const viewerSource = fs.readFileSync(
      path.join(root, 'src', 'lightweight-office', 'editors', 'PdfViewer.tsx'),
      'utf8',
    )
    assert.match(viewerSource, /createPdfPrintController/, 'PdfViewer.tsx must mount createPdfPrintController')
    assert.match(viewerSource, /onRegisterPrint\?\.\(controller\.triggerPrint\)/, 'PdfViewer.tsx must register controller.triggerPrint')
    assert.match(viewerSource, /data-testid="pdf-print-progress"/, 'PdfViewer.tsx must render print progress overlay')
    assert.match(viewerSource, /cancelPrint\(\)/, 'PdfViewer.tsx must wire cancelPrint()')
  }

  dom.window.close()
  console.log('pdf print controller lifecycle and CSS guards: ok')
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
