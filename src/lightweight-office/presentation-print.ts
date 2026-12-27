import type { MediaCacheSnapshot, SlideHandle } from '@aiden0z/pptx-renderer'

export type PresentationPrintMediaSnapshot = MediaCacheSnapshot

export interface PresentationPrintViewerLike {
  readonly slideCount: number
  readonly slideWidth: number
  readonly slideHeight: number
  renderSlideToContainer: (
    index: number,
    container: HTMLElement,
    scale?: number,
  ) => SlideHandle | null
  snapshotMediaCache?: () => PresentationPrintMediaSnapshot
  evictMediaCache?: (snapshot: PresentationPrintMediaSnapshot) => unknown
}

export interface PresentationPrintController {
  prepareForPrint: () => boolean
  restoreAfterPrint: () => void
  triggerPrint: () => void
  dispose: () => void
}

export const DEFAULT_PRINT_BATCH_SIZE = 6

const DEFAULT_SLIDE_WIDTH = 960
const DEFAULT_SLIDE_HEIGHT = 540
const MAX_PRINT_SLIDE_WIDTH = 960
const MAX_PRINT_SLIDE_HEIGHT = 680
const PRINT_READY_TIMEOUT_MS = 2000
const PRINT_BATCH_READY_TIMEOUT_MS = 1000
const MAX_PRINT_READY_TIMEOUT_MS = 15000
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

function normalizeBatchSize(batchSize: number | undefined): number {
  if (typeof batchSize === 'number' && Number.isInteger(batchSize) && batchSize >= 1) {
    return batchSize
  }
  return DEFAULT_PRINT_BATCH_SIZE
}

function yieldBetweenBatches(): Promise<void> {
  return new Promise((resolve) => {
    window.setTimeout(resolve, 0)
  })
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
 * container in bounded batches (one slide per page at the deck's aspect ratio),
 * then disposes all temporary slide handles, removes the container, and evicts
 * print-only media cache entries on `afterprint`, fallback timeout, or `dispose`.
 */
export function createPresentationPrintController(options: {
  getViewer: () => PresentationPrintViewerLike | null
  batchSize?: number
  onBeforePrintPrepare?: (viewer: PresentationPrintViewerLike) => (() => void) | null | void
}): PresentationPrintController {
  const batchSize = normalizeBatchSize(options.batchSize)
  let printRoot: HTMLDivElement | null = null
  let slideHandles: SlideHandle[] = []
  let pendingReady: Promise<void> | null = null
  let pendingSlideCount = 0
  let pendingMediaCleanup: (() => void) | null = null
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

  const captureMediaCleanup = (viewer: PresentationPrintViewerLike): (() => void) | null => {
    if (options.onBeforePrintPrepare) {
      try {
        const cleanup = options.onBeforePrintPrepare(viewer)
        return typeof cleanup === 'function' ? cleanup : null
      } catch (err) {
        console.warn('[PresentationPrint] Failed to initialize print media cleanup hook:', err)
        return null
      }
    }
    if (typeof viewer.snapshotMediaCache === 'function' && typeof viewer.evictMediaCache === 'function') {
      const snapshot = viewer.snapshotMediaCache()
      return () => {
        viewer.evictMediaCache?.(snapshot)
      }
    }
    return null
  }

  const restoreAfterPrint = () => {
    clearPendingRaf()
    clearFallbackTimer()
    activeRunId += 1
    printInFlight = false
    pendingReady = null
    pendingSlideCount = 0

    const handles = slideHandles
    slideHandles = []
    disposeSlideHandles(handles)

    const root = printRoot
    printRoot = null
    if (root) {
      root.remove()
    }

    const mediaCleanup = pendingMediaCleanup
    pendingMediaCleanup = null
    if (mediaCleanup) {
      try {
        mediaCleanup()
      } catch (err) {
        console.warn('[PresentationPrint] Failed to evict print media cache:', err)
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

    const totalSlides = viewer.slideCount
    const slideWidth = viewer.slideWidth > 0 ? viewer.slideWidth : DEFAULT_SLIDE_WIDTH
    const slideHeight = viewer.slideHeight > 0 ? viewer.slideHeight : DEFAULT_SLIDE_HEIGHT
    const scale = computePrintScale(slideWidth, slideHeight)
    const scaledWidth = Math.round(slideWidth * scale * 100) / 100
    const scaledHeight = Math.round(slideHeight * scale * 100) / 100
    const aspectRatio = slideWidth / slideHeight

    const mediaCleanup = captureMediaCleanup(viewer)

    const root = document.createElement('div')
    root.className = 'presentation-print-root'
    root.setAttribute('data-presentation-print-root', 'true')
    root.setAttribute('aria-hidden', 'true')
    root.style.setProperty('--presentation-print-slide-width', `${scaledWidth}px`)
    root.style.setProperty('--presentation-print-slide-height', `${scaledHeight}px`)
    root.style.setProperty('--presentation-print-aspect-ratio', String(aspectRatio))
    document.body.appendChild(root)

    const runId = ++activeRunId
    const handles: SlideHandle[] = []
    printRoot = root
    slideHandles = handles
    pendingMediaCleanup = mediaCleanup
    pendingSlideCount = totalSlides

    const renderBatch = (startIndex: number, endIndex: number): Promise<void>[] => {
      const batchReadyPromises: Promise<void>[] = []
      for (let index = startIndex; index < endIndex; index += 1) {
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
              batchReadyPromises.push(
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
      return batchReadyPromises
    }

    const firstBatchEnd = Math.min(totalSlides, batchSize)
    const firstBatchReady = renderBatch(0, firstBatchEnd)

    if (firstBatchEnd >= totalSlides) {
      if (handles.length === 0) {
        restoreAfterPrint()
        return false
      }
      pendingReady = Promise.all(firstBatchReady).then(() => undefined)
      return true
    }

    const isRunActive = () => !disposed && runId === activeRunId && printRoot === root

    pendingReady = (async () => {
      if (firstBatchReady.length > 0) {
        await waitForReadyWithTimeout(
          Promise.all(firstBatchReady).then(() => undefined),
          PRINT_BATCH_READY_TIMEOUT_MS,
        )
      }
      for (let start = firstBatchEnd; start < totalSlides; start += batchSize) {
        if (!isRunActive()) return
        await yieldBetweenBatches()
        if (!isRunActive()) return
        const end = Math.min(totalSlides, start + batchSize)
        const batchReady = renderBatch(start, end)
        if (batchReady.length > 0) {
          await waitForReadyWithTimeout(
            Promise.all(batchReady).then(() => undefined),
            PRINT_BATCH_READY_TIMEOUT_MS,
          )
        }
      }
      if (isRunActive() && handles.length === 0) {
        restoreAfterPrint()
      }
    })()

    return true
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
    const runId = activeRunId
    const ready = pendingReady ?? Promise.resolve()
    const batchCount = Math.max(1, Math.ceil(pendingSlideCount / batchSize))
    const readyTimeoutMs = Math.min(
      MAX_PRINT_READY_TIMEOUT_MS,
      Math.max(PRINT_READY_TIMEOUT_MS, batchCount * PRINT_BATCH_READY_TIMEOUT_MS),
    )

    void waitForReadyWithTimeout(ready, readyTimeoutMs).then(() => {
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
