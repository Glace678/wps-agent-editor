import type { SlideHandle } from '@aiden0z/pptx-renderer'
import { normalizeRenderedPresentationSpaces } from './utils/presentation-spaces'

export type PresentationPrintOrientation = 'landscape' | 'portrait'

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

export interface PresentationPrintControllerOptions {
  getViewer: () => PresentationPrintViewerLike | null
  flushBeforePrint?: () => Promise<void> | void
  secondaryCleanupGraceMs?: number
}

export interface PresentationPrintController {
  prepareForPrint: () => boolean
  restoreAfterPrint: () => void
  triggerPrint: () => void
  dispose: () => void
}

const DEFAULT_SLIDE_WIDTH = 960
const DEFAULT_SLIDE_HEIGHT = 540
const LANDSCAPE_PRINT_MAX_WIDTH = 960
const LANDSCAPE_PRINT_MAX_HEIGHT = 680
const PORTRAIT_PRINT_MAX_WIDTH = 680
const PORTRAIT_PRINT_MAX_HEIGHT = 960
const BASE_PRINT_READY_TIMEOUT_MS = 2000
const PER_SLIDE_PRINT_READY_TIMEOUT_MS = 250
const MAX_PRINT_READY_TIMEOUT_MS = 15000
const SECONDARY_CLEANUP_GRACE_MS = 1500

function isPrintMediaActive(): boolean {
  try {
    return typeof window !== 'undefined'
      && typeof window.matchMedia === 'function'
      && window.matchMedia('print').matches
  } catch {
    return false
  }
}

export function resolvePrintOrientation(
  slideWidth: number,
  slideHeight: number,
): PresentationPrintOrientation {
  return slideHeight > slideWidth ? 'portrait' : 'landscape'
}

export function computePrintScale(slideWidth: number, slideHeight: number): number {
  const orientation = resolvePrintOrientation(slideWidth, slideHeight)
  const maxWidth = orientation === 'portrait' ? PORTRAIT_PRINT_MAX_WIDTH : LANDSCAPE_PRINT_MAX_WIDTH
  const maxHeight = orientation === 'portrait' ? PORTRAIT_PRINT_MAX_HEIGHT : LANDSCAPE_PRINT_MAX_HEIGHT
  const scaleX = maxWidth / slideWidth
  const scaleY = maxHeight / slideHeight
  const scale = Math.min(scaleX, scaleY)
  return Number.isFinite(scale) && scale > 0 ? scale : 1
}

export function computePrintReadyTimeoutMs(slideCount: number): number {
  const normalizedCount = Number.isFinite(slideCount) && slideCount > 0
    ? Math.floor(slideCount)
    : 0
  return Math.min(
    MAX_PRINT_READY_TIMEOUT_MS,
    BASE_PRINT_READY_TIMEOUT_MS + normalizedCount * PER_SLIDE_PRINT_READY_TIMEOUT_MS,
  )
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
 * media emulation), this controller flushes pending inline edits (for async
 * `triggerPrint`), mounts a dedicated `.presentation-print-root` container
 * containing every slide in order (one slide per page at the deck's aspect
 * ratio and orientation), normalizes rendered spaces, then disposes all
 * temporary slide handles and removes the container on `afterprint`,
 * `matchMedia('print')` exit, post-grace `focus`/`visibilitychange`, or
 * `dispose`.
 */
export function createPresentationPrintController(
  options: PresentationPrintControllerOptions,
): PresentationPrintController {
  let printRoot: HTMLDivElement | null = null
  let slideHandles: SlideHandle[] = []
  let mountedSlideCount = 0
  let pendingReady: Promise<void> | null = null
  let pendingRaf: number | null = null
  let secondaryGraceTimer: number | null = null
  let secondaryListenersAttached = false
  let printInFlight = false
  let activeRunId = 0
  let disposed = false

  const secondaryCleanupGraceMs = Math.max(
    0,
    options.secondaryCleanupGraceMs ?? SECONDARY_CLEANUP_GRACE_MS,
  )

  const detachSecondaryCleanup = () => {
    if (secondaryGraceTimer !== null) {
      window.clearTimeout(secondaryGraceTimer)
      secondaryGraceTimer = null
    }
    if (secondaryListenersAttached) {
      secondaryListenersAttached = false
      window.removeEventListener('focus', onSecondaryReturn)
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', onVisibilityReturn)
      }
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
    detachSecondaryCleanup()
    if (printRoot !== null) return true

    if (typeof document === 'undefined' || !document.body) return false
    const viewer = options.getViewer()
    if (!viewer || viewer.slideCount <= 0) return false

    const slideWidth = viewer.slideWidth > 0 ? viewer.slideWidth : DEFAULT_SLIDE_WIDTH
    const slideHeight = viewer.slideHeight > 0 ? viewer.slideHeight : DEFAULT_SLIDE_HEIGHT
    const orientation = resolvePrintOrientation(slideWidth, slideHeight)
    const scale = computePrintScale(slideWidth, slideHeight)
    const scaledWidth = Math.round(slideWidth * scale * 100) / 100
    const scaledHeight = Math.round(slideHeight * scale * 100) / 100
    const aspectRatio = slideWidth / slideHeight

    const root = document.createElement('div')
    root.className = 'presentation-print-root'
    root.setAttribute('data-presentation-print-root', 'true')
    root.dataset.printOrientation = orientation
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
      page.dataset.printOrientation = orientation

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
          normalizeRenderedPresentationSpaces(frame)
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
    mountedSlideCount = handles.length
    pendingReady = Promise.all(readyPromises).then(() => undefined)
    return true
  }

  const restoreAfterPrint = () => {
    clearPendingRaf()
    detachSecondaryCleanup()
    activeRunId += 1
    printInFlight = false
    mountedSlideCount = 0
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

  const onSecondaryReturn = () => {
    if (disposed || printRoot === null || isPrintMediaActive()) return
    restoreAfterPrint()
  }

  const onVisibilityReturn = () => {
    if (typeof document !== 'undefined' && document.visibilityState !== 'visible') return
    onSecondaryReturn()
  }

  const armSecondaryCleanup = () => {
    detachSecondaryCleanup()
    if (disposed || printRoot === null) return
    secondaryGraceTimer = window.setTimeout(() => {
      secondaryGraceTimer = null
      if (disposed || printRoot === null) return
      secondaryListenersAttached = true
      window.addEventListener('focus', onSecondaryReturn)
      if (typeof document !== 'undefined') {
        document.addEventListener('visibilitychange', onVisibilityReturn)
      }
    }, secondaryCleanupGraceMs)
  }

  const continuePrint = (runId: number) => {
    if (disposed || runId !== activeRunId) return
    if (!prepareForPrint()) {
      if (runId === activeRunId) {
        printInFlight = false
      }
      return
    }

    const ready = pendingReady ?? Promise.resolve()
    const timeoutMs = computePrintReadyTimeoutMs(mountedSlideCount)

    void waitForReadyWithTimeout(ready, timeoutMs).then(() => {
      if (disposed || runId !== activeRunId || printRoot === null) return
      pendingRaf = window.requestAnimationFrame(() => {
        pendingRaf = null
        if (disposed || runId !== activeRunId || printRoot === null) return
        try {
          window.print()
        } finally {
          printInFlight = false
          if (!disposed && runId === activeRunId && printRoot !== null) {
            armSecondaryCleanup()
          }
        }
      })
    })
  }

  const triggerPrint = () => {
    if (disposed || printInFlight) return
    if (printRoot !== null) {
      restoreAfterPrint()
    }
    clearPendingRaf()
    detachSecondaryCleanup()

    printInFlight = true
    const runId = ++activeRunId

    if (!options.flushBeforePrint) {
      continuePrint(runId)
      return
    }

    let flushResult: Promise<void> | void
    try {
      flushResult = options.flushBeforePrint()
    } catch (err) {
      console.warn('[PresentationPrint] flushBeforePrint failed, aborting print:', err)
      if (runId === activeRunId) {
        printInFlight = false
      }
      return
    }

    if (flushResult && typeof (flushResult as PromiseLike<void>).then === 'function') {
      void Promise.resolve(flushResult).then(
        () => {
          continuePrint(runId)
        },
        (err) => {
          console.warn('[PresentationPrint] flushBeforePrint failed, aborting print:', err)
          if (runId === activeRunId) {
            printInFlight = false
          }
        },
      )
      return
    }

    continuePrint(runId)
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
