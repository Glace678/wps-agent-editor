import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { JSDOM } from 'jsdom'
import {
  computePrintTargetWidth,
  createPdfPrintController,
  DEFAULT_FALLBACK_CLEANUP_MS,
  DEFAULT_PRINT_DPI,
  MAX_PRINT_PAGE_PIXELS,
  MAX_PRINT_PAGE_SIDE,
  PDF_PRINT_PAGE_ATTR,
  PDF_PRINT_PAGE_RULES_ATTR,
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
      sheets.forEach((sheet, idx) => {
        assert.equal(sheet.getAttribute(PDF_PRINT_PAGE_ATTR), String(idx + 1))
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

  // 7. Dynamic @page rules for 5-page mixed portrait/landscape PDF (0.01pt rounding) & rotation (90°/270°)
  {
    assert.ok(
      DEFAULT_FALLBACK_CLEANUP_MS >= 60_000,
      `default safety-net timeout must be >= 60000 ms (got ${DEFAULT_FALLBACK_CLEANUP_MS})`,
    )

    const mixedPages: PdfPageInfo[] = [
      { index: 0, width: 595.2756, height: 841.8898 },
      { index: 1, width: 841.8898, height: 595.2756 },
      { index: 2, width: 595.2756, height: 841.8898 },
      { index: 3, width: 841.8898, height: 595.2756 },
      { index: 4, width: 595.2756, height: 841.8898 },
    ]
    let currentPages: PdfPageInfo[] = mixedPages
    let currentRotation: PdfRotation = 0
    const createdUrls: string[] = []
    const revokedUrls: string[] = []
    let styleMountedAtPrint = false

    const controller = createPdfPrintController({
      getClient: () => ({
        render: async (pageIndex, targetWidth, rotation) => {
          const p = currentPages[pageIndex]
          const aspect = rotation === 90 || rotation === 270 ? p.width / p.height : p.height / p.width
          return {
            pageIndex,
            width: targetWidth,
            height: Math.round(targetWidth * aspect),
            png: new Uint8Array([137, 80, 78, 71, pageIndex]).buffer,
          }
        },
      }),
      getPages: () => currentPages,
      getRotation: () => currentRotation,
      createObjectURL: () => {
        const url = `blob:page-rules-${createdUrls.length}`
        createdUrls.push(url)
        return url
      },
      revokeObjectURL: (url) => revokedUrls.push(url),
      decodeImage: async () => undefined,
      print: () => {
        const styleEl = dom.window.document.head.querySelector(`style[${PDF_PRINT_PAGE_RULES_ATTR}="true"]`)
        styleMountedAtPrint = Boolean(styleEl)
      },
    })

    try {
      // 5-page mixed portrait (3) & landscape (2) at 0° rotation
      assert.equal(await controller.prepareAndPrint(), true)
      assert.equal(styleMountedAtPrint, true, '<style> must be mounted in document.head before window.print()')
      const styleEl = dom.window.document.head.querySelector(`style[${PDF_PRINT_PAGE_RULES_ATTR}="true"]`)
      assert.ok(styleEl, 'dynamic @page <style> must exist in document.head')
      const css = styleEl?.textContent ?? ''
      assert.match(css, /@page\s*\{\s*size:\s*595\.28pt\s+841\.89pt;\s*margin:\s*0;\s*\}/)
      assert.match(css, /@page\s+wae-pdf-page-1\s*\{\s*size:\s*841\.89pt\s+595\.28pt;\s*margin:\s*0;\s*\}/)
      assert.equal((css.match(/@page\b/g) ?? []).length, 2, 'must emit exactly 1 default and 1 named @page rule')

      const sheets = Array.from(
        dom.window.document.querySelectorAll(`[${PDF_PRINT_ROOT_ATTR}] [${PDF_PRINT_PAGE_ATTR}]`),
      ) as HTMLElement[]
      assert.equal(sheets.length, 5)
      assert.equal(sheets[0].style.getPropertyValue('page'), '')
      assert.equal(sheets[1].style.getPropertyValue('page'), 'wae-pdf-page-1')
      assert.equal(sheets[2].style.getPropertyValue('page'), '')
      assert.equal(sheets[3].style.getPropertyValue('page'), 'wae-pdf-page-1')
      assert.equal(sheets[4].style.getPropertyValue('page'), '')

      controller.cleanupAfterPrint()
      assert.equal(dom.window.document.querySelector(`style[${PDF_PRINT_PAGE_RULES_ATTR}]`), null)
      assert.equal(revokedUrls.length, 5)

      // Portrait page rotated 90° and 270° swaps @page width and height to landscape
      currentPages = [{ index: 0, width: 612, height: 792 }]
      for (const rot of [90, 270] as const) {
        currentRotation = rot
        assert.equal(await controller.prepareAndPrint(), true)
        const rotStyle = dom.window.document.head.querySelector(`style[${PDF_PRINT_PAGE_RULES_ATTR}="true"]`)
        assert.ok(rotStyle)
        assert.match(
          rotStyle?.textContent ?? '',
          /@page\s*\{\s*size:\s*792pt\s+612pt;\s*margin:\s*0;\s*\}/,
          `rotation ${rot}° must swap portrait 612x792 to landscape 792x612`,
        )
        controller.cleanupAfterPrint()
        assert.equal(dom.window.document.querySelector(`style[${PDF_PRINT_PAGE_RULES_ATTR}]`), null)
      }
    } finally {
      controller.dispose()
    }
  }

  // 8. Non-blocking window.print() stays alive past 1000ms and cleans up via matchMedia('print'),
  //    post-dialog focus, and visible visibilitychange (revoking every blob URL exactly once).
  {
    const origMatchMedia = dom.window.matchMedia
    let printMediaMatches = false
    const mediaListeners = new Set<(event: MediaQueryListEvent) => void>()
    const fakeMediaQuery = {
      get matches() {
        return printMediaMatches
      },
      media: 'print',
      addEventListener: (_type: string, listener: (event: MediaQueryListEvent) => void) => {
        mediaListeners.add(listener)
      },
      removeEventListener: (_type: string, listener: (event: MediaQueryListEvent) => void) => {
        mediaListeners.delete(listener)
      },
    }
    dom.window.matchMedia = ((query: string) => {
      if (query === 'print') return fakeMediaQuery as unknown as MediaQueryList
      return {
        matches: false,
        media: query,
        addEventListener: () => undefined,
        removeEventListener: () => undefined,
      } as unknown as MediaQueryList
    }) as typeof window.matchMedia

    const pages: PdfPageInfo[] = [
      { index: 0, width: 612, height: 792 },
      { index: 1, width: 792, height: 612 },
    ]
    const createdUrls: string[] = []
    const revokedUrls: string[] = []

    const controller = createPdfPrintController({
      getClient: () => ({
        render: async (pageIndex, targetWidth) => ({
          pageIndex,
          width: targetWidth,
          height: targetWidth,
          png: new Uint8Array([1, 2, pageIndex]).buffer,
        }),
      }),
      getPages: () => pages,
      getRotation: () => 0,
      createObjectURL: () => {
        const url = `blob:multi-signal-${createdUrls.length}`
        createdUrls.push(url)
        return url
      },
      revokeObjectURL: (url) => revokedUrls.push(url),
      decodeImage: async () => undefined,
      print: () => undefined,
    })

    try {
      // 8a. Non-blocking print stays intact past 1000ms, then cleans up on window focus.
      assert.equal(await controller.prepareAndPrint(), true)
      await sleep(1100)
      assert.equal(controller.isPrinting(), true, 'must remain active past 1000ms')
      assert.ok(dom.window.document.querySelector(`[${PDF_PRINT_ROOT_ATTR}]`), 'print root must remain past 1000ms')
      assert.ok(dom.window.document.querySelector(`style[${PDF_PRINT_PAGE_RULES_ATTR}]`), '<style> must remain past 1000ms')
      assert.equal(revokedUrls.length, 0, 'blob URLs must not be revoked past 1000ms')

      // While print media is active, focus must NOT clean up prematurely.
      printMediaMatches = true
      dom.window.dispatchEvent(new dom.window.Event('focus'))
      assert.equal(controller.isPrinting(), true, 'focus while print media active must not clean up')
      assert.equal(revokedUrls.length, 0)

      // Once print media is inactive, focus cleans up and revokes each URL once.
      printMediaMatches = false
      dom.window.dispatchEvent(new dom.window.Event('focus'))
      assert.equal(controller.isPrinting(), false)
      assert.equal(dom.window.document.querySelector(`[${PDF_PRINT_ROOT_ATTR}]`), null)
      assert.equal(dom.window.document.querySelector(`style[${PDF_PRINT_PAGE_RULES_ATTR}]`), null)
      assert.equal(revokedUrls.length, 2)

      // Firing afterprint + focus again must not double-revoke any URL.
      dom.window.dispatchEvent(new dom.window.Event('afterprint'))
      dom.window.dispatchEvent(new dom.window.Event('focus'))
      assert.equal(revokedUrls.length, 2)

      // 8b. matchMedia('print') active -> inactive transition cleans up.
      assert.equal(await controller.prepareAndPrint(), true)
      printMediaMatches = true
      for (const listener of mediaListeners) {
        listener({ matches: true } as MediaQueryListEvent)
      }
      assert.equal(controller.isPrinting(), true)
      printMediaMatches = false
      for (const listener of mediaListeners) {
        listener({ matches: false } as MediaQueryListEvent)
      }
      assert.equal(controller.isPrinting(), false)
      assert.equal(dom.window.document.querySelector(`[${PDF_PRINT_ROOT_ATTR}]`), null)
      assert.equal(dom.window.document.querySelector(`style[${PDF_PRINT_PAGE_RULES_ATTR}]`), null)
      assert.equal(revokedUrls.length, 4)

      // 8c. visibilitychange only cleans up when document.visibilityState === 'visible'.
      const origVisDesc = Object.getOwnPropertyDescriptor(dom.window.document, 'visibilityState')
      let visState: DocumentVisibilityState = 'hidden'
      Object.defineProperty(dom.window.document, 'visibilityState', {
        configurable: true,
        get: () => visState,
      })
      try {
        assert.equal(await controller.prepareAndPrint(), true)
        visState = 'hidden'
        dom.window.document.dispatchEvent(new dom.window.Event('visibilitychange'))
        assert.equal(controller.isPrinting(), true, 'hidden visibilitychange must not clean up')

        visState = 'visible'
        dom.window.document.dispatchEvent(new dom.window.Event('visibilitychange'))
        assert.equal(controller.isPrinting(), false)
        assert.equal(dom.window.document.querySelector(`[${PDF_PRINT_ROOT_ATTR}]`), null)
        assert.equal(dom.window.document.querySelector(`style[${PDF_PRINT_PAGE_RULES_ATTR}]`), null)
        assert.equal(revokedUrls.length, 6)
      } finally {
        if (origVisDesc) {
          Object.defineProperty(dom.window.document, 'visibilityState', origVisDesc)
        } else {
          delete (dom.window.document as unknown as Record<string, unknown>).visibilityState
        }
      }

      // Verify every created URL was revoked exactly once.
      assert.equal(revokedUrls.length, createdUrls.length)
      assert.deepEqual([...revokedUrls].sort(), [...createdUrls].sort())
    } finally {
      controller.dispose()
      assert.equal(mediaListeners.size, 0, 'dispose() must detach matchMedia listener')
      dom.window.matchMedia = origMatchMedia
    }
  }

  // 9. @media print CSS & source wiring guards
  {
    const pdfPrintCss = fs.readFileSync(
      path.join(root, 'src', 'lightweight-office', 'pdf-print.css'),
      'utf8',
    )
    assert.match(pdfPrintCss, /@media\s+print/, 'pdf-print.css must define @media print rules')
    assert.match(pdfPrintCss, /\[data-pdf-print-root\]/, 'pdf-print.css must style [data-pdf-print-root]')
    assert.match(pdfPrintCss, /visibility:\s*visible\s*!important/, 'pdf-print.css must override global visibility: hidden !important')
    assert.match(pdfPrintCss, /break-after:\s*page/, 'pdf-print.css must enforce one page per sheet')
    assert.match(pdfPrintCss, /:last-child[\s\S]*?break-after:\s*auto/, 'pdf-print.css must avoid trailing blank page')
    assert.doesNotMatch(pdfPrintCss, /max-height:\s*100vh/, 'pdf-print.css must not clamp page images with 100vh')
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
