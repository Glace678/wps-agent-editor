import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import JSZip from 'jszip'
import { JSDOM } from 'jsdom'
import { PptxViewer, RECOMMENDED_ZIP_LIMITS } from '@aiden0z/pptx-renderer'
import {
  createPresentationPrintController,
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
      el.textContent = `Slide ${index + 1}`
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

  // 4. Bounded batch preparation renders slides across micro-yields and waits for all batches before printing.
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

  // 5. Mid-batch cancellation via restoreAfterPrint stops subsequent batches and cleans up mounted handles and media.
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

  // 6. Real PptxViewer integration: restoreAfterPrint and dispose evict print-added media buffers and revoke Blob URLs
  //    while keeping pre-existing active-slide media intact and re-loadable on subsequent navigation.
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

      await waitForCondition(() => (realViewer.presentationData?.media.size ?? 0) >= 1 && activeBlobUrls.size >= 1)

      const pres = realViewer.presentationData
      assert.ok(pres, 'presentationData must be populated')
      assert.equal(pres.media.size, 1, 'lazyMedia must only load active slide 1 media initially')
      assert.equal(pres.media.has('ppt/media/image1.png'), true, 'slide 1 media must be loaded')
      assert.equal(pres.mediaResolver?.loadedCount, 1, 'mediaResolver.loadedCount must equal 1 before print')
      const prePrintBlobUrls = new Set(activeBlobUrls)
      assert.equal(prePrintBlobUrls.size, 1, 'exactly 1 Blob URL must be active before print')

      printCallCount = 0
      rafQueue.length = 0
      const controller = createPresentationPrintController({
        getViewer: () => realViewer,
        batchSize: 4,
      })

      try {
        controller.triggerPrint()
        await waitForCondition(() => rafQueue.length === 1)

        assert.equal(pres.media.size, 12, 'all 12 slides media must be loaded at print peak')
        assert.equal(activeBlobUrls.size, 12, 'all 12 Blob URLs must be active at print peak')

        rafQueue.shift()?.()
        assert.equal(printCallCount, 1)

        dom.window.dispatchEvent(new dom.window.Event('afterprint'))

        assert.equal(
          pres.media.size,
          1,
          'afterprint must evict print-added presentation.media buffers back to pre-print count',
        )
        assert.equal(
          pres.media.has('ppt/media/image1.png'),
          true,
          'active slide media buffer must remain intact after restoreAfterPrint',
        )
        assert.equal(
          pres.mediaResolver?.loadedCount,
          1,
          'mediaResolver.loadedCount must return to pre-print baseline',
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
        await realViewer.goToSlide(5)
        await waitForCondition(() => pres.media.has('ppt/media/image6.png'))
        assert.equal(pres.media.has('ppt/media/image6.png'), true, 'evicted media must reload on demand')

        // Disposing mid-print must also evict print-added media and revoke newly created Blob URLs.
        const beforeDisposeMediaSize = pres.media.size
        const beforeDisposeBlobCount = activeBlobUrls.size
        controller.prepareForPrint()
        await waitForCondition(() => pres.media.size === 12)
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

  // 7. Repeated print cycles leave zero DOM node, event listener, or slide handle leaks.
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
