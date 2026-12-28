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

  // 2b. Optional print-with-speaker-notes mode renders notes under each slide in order,
  //     waits for async notes before window.print, preserves slide-only behavior when disabled,
  //     and cleans up completely on afterprint / dispose.
  {
    const { viewer, disposedSlides } = createFakeViewer({
      slideCount: 2,
      slideWidth: 1280,
      slideHeight: 720,
    })
    const notesDeferred = [createDeferred(), createDeferred()]
    const slideNotes = ['First slide\nSpeaker bullet', 'Second slide notes']
    let includeNotes = false
    printCallCount = 0
    rafQueue.length = 0

    const controller = createPresentationPrintController({
      getViewer: () => viewer,
      getIncludeNotes: () => includeNotes,
      getSlideNotes: async (index) => {
        await notesDeferred[index].promise
        return slideNotes[index]
      },
      getNotesHeading: () => 'Speaker notes',
    })

    try {
      // Disabled: behaves identically to slide-only mode with no .presentation-print-notes.
      assert.equal(controller.prepareForPrint(), true)
      const disabledRoot = dom.window.document.querySelector('.presentation-print-root') as HTMLElement | null
      assert.ok(disabledRoot, 'slide-only mode must create .presentation-print-root')
      assert.equal(disabledRoot.classList.contains('presentation-print-root--with-notes'), false)
      assert.equal(disabledRoot.querySelectorAll('.presentation-print-notes').length, 0)
      controller.restoreAfterPrint()
      assert.equal(dom.window.document.querySelector('.presentation-print-root'), null)

      // Enabled: mounts slide frames + .presentation-print-notes and waits for async notes.
      includeNotes = true
      controller.triggerPrint()

      const notesRoot = dom.window.document.querySelector('.presentation-print-root') as HTMLElement | null
      assert.ok(notesRoot, 'notes print mode must create .presentation-print-root')
      assert.equal(notesRoot.classList.contains('presentation-print-root--with-notes'), true)
      assert.equal(notesRoot.getAttribute('data-print-notes'), 'true')

      const pages = Array.from(notesRoot.querySelectorAll('.presentation-print-page')) as HTMLElement[]
      assert.equal(pages.length, 2, 'notes print mode must mount every slide page')
      assert.equal(printCallCount, 0, 'window.print must wait for async slide notes')

      notesDeferred[0].resolve()
      notesDeferred[1].resolve()
      await new Promise((resolve) => setTimeout(resolve, 0))

      assert.equal(rafQueue.length, 1, 'notes print mode must schedule rAF after notes resolve')
      rafQueue.shift()?.()
      assert.equal(printCallCount, 1, 'window.print must be invoked once after notes resolve')

      const bodies = pages.map((page) => page.querySelector('.presentation-print-notes-body')?.textContent)
      assert.deepEqual(bodies, slideNotes, 'each print page must display its corresponding speaker notes')
      assert.equal(
        pages[0].querySelector('.presentation-print-notes-heading')?.textContent,
        'Speaker notes',
      )

      dom.window.dispatchEvent(new dom.window.Event('afterprint'))
      assert.equal(
        dom.window.document.querySelector('.presentation-print-root'),
        null,
        'afterprint must remove .presentation-print-root in notes mode',
      )
      assert.equal(disposedSlides.length, 4, 'all slide handles across both print runs must be disposed')
    } finally {
      controller.dispose()
    }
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

  dom.window.close()
  console.log('presentation print controller lifecycle: ok')
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
