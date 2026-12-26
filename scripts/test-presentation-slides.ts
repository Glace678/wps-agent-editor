import assert from 'node:assert/strict'
import { JSDOM } from 'jsdom'
import type { PptxViewer } from '@aiden0z/pptx-renderer'
import { PresentationFileSession } from '../src/lightweight-office/utils/presentation-file-session'

interface Deferred<T = void> {
  promise: Promise<T>
  resolve: (value: T | PromiseLike<T>) => void
  reject: (reason?: unknown) => void
}

function createDeferred<T = void>(): Deferred<T> {
  let resolve!: (value: T | PromiseLike<T>) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function createDomEnv() {
  const dom = new JSDOM('<div id="root"></div>', { url: 'http://localhost/' })
  let nextRaf = 1
  const globals: Record<string, unknown> = {
    window: dom.window,
    document: dom.window.document,
    navigator: dom.window.navigator,
    HTMLElement: dom.window.HTMLElement,
    HTMLDivElement: dom.window.HTMLDivElement,
    Element: dom.window.Element,
    Node: dom.window.Node,
    Event: dom.window.Event,
    requestAnimationFrame: () => nextRaf++,
    cancelAnimationFrame: () => {},
    IS_REACT_ACT_ENVIRONMENT: true,
  }
  const originals = new Map<string, PropertyDescriptor | undefined>()
  for (const [key, value] of Object.entries(globals)) {
    originals.set(key, Object.getOwnPropertyDescriptor(globalThis, key))
    Object.defineProperty(globalThis, key, { value, configurable: true, writable: true })
  }
  return {
    cleanup() {
      for (const [key, desc] of originals) {
        if (desc) Object.defineProperty(globalThis, key, desc)
        else Reflect.deleteProperty(globalThis, key)
      }
      dom.window.close()
    },
  }
}

interface MockHost {
  dataset: Record<string, string>
  style: {
    props: Record<string, string>
    setProperty: (name: string, value: string) => void
  }
  classList: {
    classes: Set<string>
    remove: (...tokens: string[]) => void
    add: (...tokens: string[]) => void
  }
  offsetWidth: number
  querySelector: () => null
  animateCalls: Array<{ direction: string; transition: string }>
}

function createMockHost(): MockHost {
  const animateCalls: Array<{ direction: string; transition: string }> = []
  const dataset: Record<string, string> = {}
  const classes = new Set<string>()
  const props: Record<string, string> = {}
  return {
    dataset,
    style: {
      props,
      setProperty(name: string, value: string) {
        props[name] = value
      },
    },
    classList: {
      classes,
      remove(...tokens: string[]) {
        for (const t of tokens) classes.delete(t)
      },
      add(...tokens: string[]) {
        for (const t of tokens) classes.add(t)
        if (tokens.includes('presentation-slide-host--changing')) {
          animateCalls.push({
            direction: dataset.slideDirection ?? '',
            transition: dataset.slideTransition ?? '',
          })
        }
      },
    },
    offsetWidth: 0,
    querySelector: () => null,
    animateCalls,
  }
}

interface MockViewerHandle {
  viewer: PptxViewer
  slideXmlReads: number[]
  setCurrentSlideIndex(index: number): void
}

function createMockViewer(
  slideCount: number,
  onGoToSlide: (index: number) => Promise<void>,
): MockViewerHandle {
  let currentIndex = 0
  const slideXmlReads: number[] = []
  const slides = Array.from({ length: slideCount }, (_, slideIdx) => ({
    get sourceXml() {
      slideXmlReads.push(slideIdx)
      return ''
    },
  }))

  const viewer = {
    slideCount,
    get currentSlideIndex() {
      return currentIndex
    },
    presentationData: { slides },
    goToSlide: onGoToSlide,
    destroy: () => {},
  } as unknown as PptxViewer

  return {
    viewer,
    slideXmlReads,
    setCurrentSlideIndex(index: number) {
      currentIndex = index
    },
  }
}

async function mountSlidesHook(file: PresentationFileSession) {
  const { act, createElement } = await import('react')
  const { createRoot } = await import('react-dom/client')
  const { usePresentationSlides } = await import(
    '../src/lightweight-office/editors/use-presentation-slides'
  )

  const isPresentingRef = { current: false }
  const observedSlides: number[] = []
  let latest!: ReturnType<typeof usePresentationSlides>

  function Harness() {
    latest = usePresentationSlides({
      file,
      contentRevision: 0,
      retryToken: 0,
      isPresentingRef,
    })
    observedSlides.push(latest.currentSlide)
    return null
  }

  const container = document.getElementById('root')!
  const root = createRoot(container)
  await act(async () => {
    root.render(createElement(Harness))
  })

  return {
    act,
    observedSlides,
    get current() {
      return latest
    },
    async unmount() {
      await act(async () => {
        root.unmount()
      })
    },
  }
}

async function testOutOfOrderGoToSlideIgnoresStaleResolution() {
  const env = createDomEnv()
  try {
    const harness = await mountSlidesHook(new PresentationFileSession('/mock/deck.pptx'))
    const slide2 = createDeferred<void>()
    const slide5 = createDeferred<void>()
    const mockHost = createMockHost()
    const mockViewer = createMockViewer(10, (index) => {
      if (index === 2) return slide2.promise
      if (index === 5) return slide5.promise
      return Promise.resolve()
    })

    ;(harness.current.slideHostRef as { current: HTMLDivElement | null }).current =
      mockHost as unknown as HTMLDivElement
    harness.current.viewerRef.current = mockViewer.viewer

    let nav2!: Promise<void>
    let nav5!: Promise<void>
    await harness.act(async () => {
      nav2 = harness.current.goToSlide(2)
      nav5 = harness.current.goToSlide(5)
      mockViewer.setCurrentSlideIndex(5)
      slide5.resolve()
      await nav5
    })

    assert.equal(harness.current.currentSlide, 5)
    assert.equal(mockHost.animateCalls.length, 1)
    assert.deepEqual(mockViewer.slideXmlReads.filter((idx) => idx !== 5), [])

    const readsAfterSlide5 = mockViewer.slideXmlReads.length

    await harness.act(async () => {
      slide2.resolve()
      await nav2
    })

    assert.equal(harness.current.currentSlide, 5)
    assert.equal(mockHost.animateCalls.length, 1)
    assert.equal(mockViewer.slideXmlReads.length, readsAfterSlide5)
    assert.ok(!mockViewer.slideXmlReads.includes(2))

    await harness.unmount()
  } finally {
    env.cleanup()
  }
}

async function testStaleRejectionDoesNotCorruptNewerNavigation() {
  const env = createDomEnv()
  try {
    const harness = await mountSlidesHook(new PresentationFileSession('/mock/deck.pptx'))
    const slide2 = createDeferred<void>()
    const slide5 = createDeferred<void>()
    const mockHost = createMockHost()
    const mockViewer = createMockViewer(10, (index) => {
      if (index === 2) return slide2.promise
      if (index === 5) return slide5.promise
      return Promise.resolve()
    })

    ;(harness.current.slideHostRef as { current: HTMLDivElement | null }).current =
      mockHost as unknown as HTMLDivElement
    harness.current.viewerRef.current = mockViewer.viewer

    let nav2!: Promise<void>
    let nav5!: Promise<void>
    await harness.act(async () => {
      nav2 = harness.current.goToSlide(2)
      nav5 = harness.current.goToSlide(5)
      mockViewer.setCurrentSlideIndex(5)
      slide5.resolve()
      await nav5
    })
    assert.equal(harness.current.currentSlide, 5)

    await harness.act(async () => {
      slide2.reject(new Error('stale slide 2 failed'))
      await nav2
    })

    assert.equal(harness.current.currentSlide, 5)
    assert.equal(mockHost.animateCalls.length, 1)

    await harness.unmount()
  } finally {
    env.cleanup()
  }
}

async function testActiveRejectionStillPropagates() {
  const env = createDomEnv()
  try {
    const harness = await mountSlidesHook(new PresentationFileSession('/mock/deck.pptx'))
    const slide3 = createDeferred<void>()
    const mockViewer = createMockViewer(10, () => slide3.promise)
    harness.current.viewerRef.current = mockViewer.viewer

    const nav3 = harness.current.goToSlide(3)
    slide3.reject(new Error('slide 3 render error'))

    await assert.rejects(nav3, /slide 3 render error/)
    assert.equal(harness.current.currentSlide, 0)

    await harness.unmount()
  } finally {
    env.cleanup()
  }
}

async function testSameSlideCallCancelsInFlightNavigation() {
  const env = createDomEnv()
  try {
    const harness = await mountSlidesHook(new PresentationFileSession('/mock/deck.pptx'))
    const slide4 = createDeferred<void>()
    const mockHost = createMockHost()
    const mockViewer = createMockViewer(10, () => slide4.promise)

    ;(harness.current.slideHostRef as { current: HTMLDivElement | null }).current =
      mockHost as unknown as HTMLDivElement
    harness.current.viewerRef.current = mockViewer.viewer

    // Start navigating away to slide 4, then return to current slide 0 before slide 4 finishes.
    let nav4!: Promise<void>
    await harness.act(async () => {
      nav4 = harness.current.goToSlide(4)
      await harness.current.goToSlide(0)
      slide4.resolve()
      await nav4
    })

    assert.equal(harness.current.currentSlide, 0)
    assert.equal(mockHost.animateCalls.length, 0)

    await harness.unmount()
  } finally {
    env.cleanup()
  }
}

async function testUnmountInvalidatesInFlightNavigation() {
  const env = createDomEnv()
  try {
    const harness = await mountSlidesHook(new PresentationFileSession('/mock/deck.pptx'))
    const slide4 = createDeferred<void>()
    const mockHost = createMockHost()
    const mockViewer = createMockViewer(10, () => slide4.promise)

    ;(harness.current.slideHostRef as { current: HTMLDivElement | null }).current =
      mockHost as unknown as HTMLDivElement
    harness.current.viewerRef.current = mockViewer.viewer

    const nav4 = harness.current.goToSlide(4)
    await harness.unmount()

    const rendersBeforeResolve = harness.observedSlides.length
    slide4.resolve()
    await nav4

    assert.equal(harness.observedSlides.length, rendersBeforeResolve)
    assert.equal(mockHost.animateCalls.length, 0)
  } finally {
    env.cleanup()
  }
}

async function main() {
  await testOutOfOrderGoToSlideIgnoresStaleResolution()
  await testStaleRejectionDoesNotCorruptNewerNavigation()
  await testActiveRejectionStillPropagates()
  await testSameSlideCallCancelsInFlightNavigation()
  await testUnmountInvalidatesInFlightNavigation()
  console.log('usePresentationSlides goToSlide navigation token guard: all tests passed')
}

main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
