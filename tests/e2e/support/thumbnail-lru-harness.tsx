import React from 'react'
import { createRoot } from 'react-dom/client'
import { PresentationSlideNavigator } from '@/lightweight-office/editors/PresentationSlideNavigator'

type Deferred = {
  promise: Promise<void>
  resolve: () => void
  reject: (err: Error) => void
}

function deferred(): Deferred {
  let resolve!: () => void
  let reject!: (err: Error) => void
  const promise = new Promise<void>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

export async function runThumbnailLruComponentTest() {
  const NativeIO = window.IntersectionObserver
  const createdObservers: Array<{
    callback: IntersectionObserverCallback
    options: IntersectionObserverInit | undefined
    observed: Set<Element>
    disconnected: boolean
  }> = []

  class FakeIO {
    private state: (typeof createdObservers)[number]
    readonly root: Element | Document | null
    readonly rootMargin: string
    readonly thresholds: ReadonlyArray<number>
    constructor(callback: IntersectionObserverCallback, options?: IntersectionObserverInit) {
      this.root = options?.root ?? null
      this.rootMargin = options?.rootMargin ?? '0px'
      this.thresholds = [0]
      this.state = { callback, options, observed: new Set(), disconnected: false }
      createdObservers.push(this.state)
    }
    observe(target: Element) {
      this.state.observed.add(target)
    }
    unobserve(target: Element) {
      this.state.observed.delete(target)
    }
    disconnect() {
      this.state.disconnected = true
      this.state.observed.clear()
    }
    takeRecords(): IntersectionObserverEntry[] {
      return []
    }
  }

  window.IntersectionObserver = FakeIO as unknown as typeof IntersectionObserver

  const mountRoot = document.createElement('div')
  mountRoot.style.cssText = 'position:fixed;inset:0;width:240px;height:400px;z-index:99999;background:#fff;'
  document.body.appendChild(mountRoot)
  const root = createRoot(mountRoot)

  const disposedIndices: number[] = []
  const handlesByIndex = new Map<number, { deferred: Deferred; disposed: boolean; host: HTMLElement }>()

  const fakeViewer = {
    renderThumbnailToContainer(index: number, host: HTMLElement) {
      const d = deferred()
      const marker = document.createElement('div')
      marker.dataset.pptxThumbnail = 'true'
      marker.textContent = `  Slide ${index + 1}`
      host.replaceChildren(marker)
      const record = { deferred: d, disposed: false, host }
      handlesByIndex.set(index, record)
      return {
        element: marker,
        ready: d.promise,
        dispose() {
          record.disposed = true
          disposedIndices.push(index)
        },
      }
    },
  }

  const flush = () => new Promise((r) => setTimeout(r, 20))

  try {
    const paneRef = { current: null as HTMLElement | null }
    root.render(
      React.createElement(PresentationSlideNavigator, {
        thumbnailPaneRef: paneRef,
        thumbnailPaneStyle: { width: '200px', height: '400px' },
        sidebarView: 'slides',
        setSidebarView: () => {},
        presentationOutline: [],
        viewer: fakeViewer as never,
        slideCount: 100,
        currentSlide: 0,
        aspectRatio: 16 / 9,
        goToSlide: () => {},
        maxRenderedThumbnails: 6,
      }),
    )
    await flush()

    const observerCountFor100 = createdObservers.length
    const observedCount = createdObservers[0]?.observed.size ?? 0
    const observer = createdObservers[0]

    const emitIntersection = (visibleIndices: number[], hiddenIndices: number[]) => {
      const entries: IntersectionObserverEntry[] = []
      for (const idx of visibleIndices) {
        const el = mountRoot.querySelector(`[data-testid="presentation-thumbnail-${idx + 1}"]`)
        if (el) entries.push({ target: el, isIntersecting: true } as IntersectionObserverEntry)
      }
      for (const idx of hiddenIndices) {
        const el = mountRoot.querySelector(`[data-testid="presentation-thumbnail-${idx + 1}"]`)
        if (el) entries.push({ target: el, isIntersecting: false } as IntersectionObserverEntry)
      }
      observer.callback(entries, observer as unknown as IntersectionObserver)
    }

    // Make slides 0..5 visible (6 total = capacity).
    emitIntersection([0, 1, 2, 3, 4, 5], [])
    await flush()

    const slide2Handle = handlesByIndex.get(2)
    const slide3Handle = handlesByIndex.get(3)

    // Scroll down: slides 0..5 leave viewport, slides 20..24 enter viewport.
    // Active slide 0 stays pinned + 20..24 intersecting = 6 => slides 1..5 must be evicted.
    emitIntersection([20, 21, 22, 23, 24], [0, 1, 2, 3, 4, 5])
    await flush()

    const slide2Disposed = slide2Handle?.disposed ?? false
    const slide3Disposed = slide3Handle?.disposed ?? false
    const slide2HostCleared = (slide2Handle?.host.childNodes.length ?? -1) === 0
    const activeSlide0StillRendered =
      mountRoot.querySelector('[data-testid="presentation-thumbnail-1"] [data-pptx-thumbnail="true"]') !== null

    // Late-reject slide 2 and late-resolve slide 3 AFTER eviction.
    slide2Handle?.deferred.reject(new Error('stale eviction rejection'))
    slide3Handle?.deferred.resolve()
    await flush()

    const slide2HasErrorIconAfterStaleReject =
      mountRoot.querySelector('[data-testid="presentation-thumbnail-3"] svg') !== null
    const slide3HostStillEmptyAfterStaleResolve = (slide3Handle?.host.childNodes.length ?? -1) === 0

    // Unmount and late-reject slide 20.
    const slide20Handle = handlesByIndex.get(20)
    root.unmount()
    await flush()

    const observerDisconnectedOnUnmount = observer.disconnected
    const slide20DisposedOnUnmount = slide20Handle?.disposed ?? false
    slide20Handle?.deferred.reject(new Error('stale unmount rejection'))
    await flush()

    return {
      observerCountFor100,
      observedCount,
      slide2Disposed,
      slide3Disposed,
      slide2HostCleared,
      activeSlide0StillRendered,
      slide2HasErrorIconAfterStaleReject,
      slide3HostStillEmptyAfterStaleResolve,
      observerDisconnectedOnUnmount,
      slide20DisposedOnUnmount,
      disposedCount: disposedIndices.length,
    }
  } finally {
    window.IntersectionObserver = NativeIO
    mountRoot.remove()
  }
}
