import type { SlideHandle } from '@aiden0z/pptx-renderer'

export interface PresentationPrintViewerLike {
  readonly slideCount: number
  readonly slideWidth: number
  readonly slideHeight: number
  renderSlideToContainer: (
    index: number,
    container: HTMLElement,
    scale?: number,
  ) => SlideHandle | null
}

export interface PresentationPrintController {
  prepareForPrint: () => boolean
  restoreAfterPrint: () => void
  triggerPrint: () => void
  dispose: () => void
}

const DEFAULT_SLIDE_WIDTH = 960
const DEFAULT_SLIDE_HEIGHT = 540
const MAX_PRINT_SLIDE_WIDTH = 960
const MAX_PRINT_SLIDE_HEIGHT = 680
const PRINT_READY_TIMEOUT_MS = 2000
const FALLBACK_RESTORE_MS = 1000

function isPrintMediaActive(): boolean {
  try {
    return typeof window !== 'undefined'
      && typeof window.matchMedia === 'function'
      && window.matchMedia('print').matches
  } catch {
    return false
  }
}

function computePrintScale(slideWidth: number, slideHeight: number): number {
  const scaleX = MAX_PRINT_SLIDE_WIDTH / slideWidth
  const scaleY = MAX_PRINT_SLIDE_HEIGHT / slideHeight
  const scale = Math.min(scaleX, scaleY)
  return Number.isFinite(scale) && scale > 0 ? scale : 1
}

function waitForReadyWithTimeout(ready: Promise<void>, timeoutMs: number): Promise<void> {
  return new Promise((resolve) => {
    let settled = false
    const finish = () => {
      if (settled) return
      settled = true
      window.clearTimeout(timer)
      resolve()
    }
    const timer = window.setTimeout(finish, timeoutMs)
    void ready.then(finish, finish)
  })
}

/**
 * Coordinates full-deck presentation printing without mutating PPTX bytes or
 * altering the interactive viewer's active slide index or zoom state.
 *
 * PresentationViewer mounts only the active slide via `renderMode: 'slide'`.
 * Before printing (via File -> Print, Ctrl+P, native `beforeprint`, or print
 * media emulation), this controller mounts a dedicated `.presentation-print-root`
 * container containing every slide in order (one slide per page at the deck's
 * aspect ratio), then disposes all temporary slide handles and removes the
 * container on `afterprint`, fallback timeout, or `dispose`.
 */
export function createPresentationPrintController(options: {
  getViewer: () => PresentationPrintViewerLike | null
}): PresentationPrintController {
  let printRoot: HTMLDivElement | null = null
  let slideHandles: SlideHandle[] = []
  let pendingReady: Promise<void> | null = null
  let pendingRaf: number | null = null
  let fallbackTimer: number | null = null
  let printInFlight = false
  let activeRunId = 0
  let disposed = false

  const clearFallbackTimer = () => {
    if (fallbackTimer !== null) {
      window.clearTimeout(fallbackTimer)
      fallbackTimer = null
    }
  }

  const clearPendingRaf = () => {
    if (pendingRaf !== null) {
      window.cancelAnimationFrame(pendingRaf)
      pendingRaf = null
    }
  }

  const disposeSlideHandles = (handles: SlideHandle[]) => {
    for (const handle of handles) {
      try {
        handle.dispose()
      } catch (err) {
        console.warn('[PresentationPrint] Failed to dispose print slide handle:', err)
      }
    }
  }

  const prepareForPrint = (): boolean => {
    if (disposed) return false
    clearFallbackTimer()
    if (printRoot !== null) return true

    if (typeof document === 'undefined' || !document.body) return false
    const viewer = options.getViewer()
    if (!viewer || viewer.slideCount <= 0) return false

    const slideWidth = viewer.slideWidth > 0 ? viewer.slideWidth : DEFAULT_SLIDE_WIDTH
    const slideHeight = viewer.slideHeight > 0 ? viewer.slideHeight : DEFAULT_SLIDE_HEIGHT
    const scale = computePrintScale(slideWidth, slideHeight)
    const scaledWidth = Math.round(slideWidth * scale * 100) / 100
    const scaledHeight = Math.round(slideHeight * scale * 100) / 100
    const aspectRatio = slideWidth / slideHeight

    const root = document.createElement('div')
    root.className = 'presentation-print-root'
    root.setAttribute('data-presentation-print-root', 'true')
    root.setAttribute('aria-hidden', 'true')
    root.style.setProperty('--presentation-print-slide-width', `${scaledWidth}px`)
    root.style.setProperty('--presentation-print-slide-height', `${scaledHeight}px`)
    root.style.setProperty('--presentation-print-aspect-ratio', String(aspectRatio))
    document.body.appendChild(root)

    const handles: SlideHandle[] = []
    const readyPromises: Promise<void>[] = []

    for (let index = 0; index < viewer.slideCount; index += 1) {
      const page = document.createElement('section')
      page.className = 'presentation-print-page'
      page.dataset.slideIndex = String(index)

      const frame = document.createElement('div')
      frame.className = 'presentation-print-slide-frame'
      frame.style.width = `${scaledWidth}px`
      frame.style.height = `${scaledHeight}px`
      frame.style.aspectRatio = `${slideWidth} / ${slideHeight}`

      page.appendChild(frame)
      root.appendChild(page)

      try {
        const handle = viewer.renderSlideToContainer(index, frame, scale)
        if (handle) {
          handles.push(handle)
          if (handle.ready) {
            readyPromises.push(
              Promise.resolve(handle.ready).catch((err) => {
                console.warn(`[PresentationPrint] Slide ${index + 1} async resources failed:`, err)
              }),
            )
          }
        } else {
          page.remove()
        }
      } catch (err) {
        console.warn(`[PresentationPrint] Failed to render slide ${index + 1} for print:`, err)
        page.remove()
      }
    }

    if (handles.length === 0) {
      root.remove()
      return false
    }

    printRoot = root
    slideHandles = handles
    pendingReady = Promise.all(readyPromises).then(() => undefined)
    return true
  }

  const restoreAfterPrint = () => {
    clearPendingRaf()
    clearFallbackTimer()
    activeRunId += 1
    printInFlight = false
    pendingReady = null

    const handles = slideHandles
    slideHandles = []
    disposeSlideHandles(handles)

    const root = printRoot
    printRoot = null
    if (root) {
      root.remove()
    }
  }

  const scheduleFallbackRestore = () => {
    clearFallbackTimer()
    fallbackTimer = window.setTimeout(() => {
      fallbackTimer = null
      if (disposed || isPrintMediaActive()) return
      restoreAfterPrint()
    }, FALLBACK_RESTORE_MS)
  }

  const triggerPrint = () => {
    if (disposed || printInFlight) return
    clearPendingRaf()
    clearFallbackTimer()

    if (!prepareForPrint()) return

    printInFlight = true
    const runId = ++activeRunId
    const ready = pendingReady ?? Promise.resolve()

    void waitForReadyWithTimeout(ready, PRINT_READY_TIMEOUT_MS).then(() => {
      if (disposed || runId !== activeRunId || printRoot === null) return
      pendingRaf = window.requestAnimationFrame(() => {
        pendingRaf = null
        if (disposed || runId !== activeRunId || printRoot === null) return
        try {
          window.print()
        } finally {
          printInFlight = false
          scheduleFallbackRestore()
        }
      })
    })
  }

  const onBeforePrint = () => {
    prepareForPrint()
  }

  const onAfterPrint = () => {
    restoreAfterPrint()
  }

  const printMediaQuery = typeof window !== 'undefined' && typeof window.matchMedia === 'function'
    ? window.matchMedia('print')
    : null

  const onPrintMediaChange = (event: MediaQueryListEvent) => {
    if (event.matches) {
      prepareForPrint()
    } else {
      restoreAfterPrint()
    }
  }

  window.addEventListener('beforeprint', onBeforePrint)
  window.addEventListener('afterprint', onAfterPrint)
  printMediaQuery?.addEventListener?.('change', onPrintMediaChange)

  if (printMediaQuery?.matches) {
    prepareForPrint()
  }

  const dispose = () => {
    if (disposed) return
    disposed = true
    window.removeEventListener('beforeprint', onBeforePrint)
    window.removeEventListener('afterprint', onAfterPrint)
    printMediaQuery?.removeEventListener?.('change', onPrintMediaChange)
    restoreAfterPrint()
  }

  return {
    prepareForPrint,
    restoreAfterPrint,
    triggerPrint,
    dispose,
  }
}
