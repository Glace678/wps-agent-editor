import type { MediaCacheSnapshot, SlideHandle } from '@aiden0z/pptx-renderer'
import { hasOpenModalDialog } from '@/lib/use-modal-dialog'
import { isImeComposing } from '@/lib/ime'
import { bindPrintMediaLifecycle, isPrintMediaActive } from './utils/print-media-lifecycle'
import { normalizeRenderedPresentationSpaces } from './utils/presentation-spaces'

export type PresentationPrintOrientation = 'landscape' | 'portrait'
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

export interface PresentationPrintControllerOptions {
  getViewer: () => PresentationPrintViewerLike | null
  flushBeforePrint?: () => Promise<void> | void
  secondaryCleanupGraceMs?: number
  batchSize?: number
  onBeforePrintPrepare?: (viewer: PresentationPrintViewerLike) => (() => void) | null | void
  getIncludeNotes?: () => boolean
  preloadAllNotes?: () => Promise<ReadonlyMap<number, string> | null>
  getSlideNotes?: (slideIndex: number) => string | Promise<string>
  getSlideNotesSync?: (slideIndex: number) => string | undefined
  getNotesHeading?: () => string
}

export interface PresentationPrintController {
  prepareForPrint: () => boolean
  restoreAfterPrint: () => void
  triggerPrint: () => void
  dispose: () => void
}

export const DEFAULT_PRINT_BATCH_SIZE = 6
export const PORTRAIT_NOTES_PRINT_MAX_WIDTH = 680
export const PRESENTATION_PRINT_PAGE_RULES_ATTR = 'data-presentation-print-page-rules'

const DEFAULT_SLIDE_WIDTH = 960
const DEFAULT_SLIDE_HEIGHT = 540
const LANDSCAPE_PRINT_MAX_WIDTH = 960
const LANDSCAPE_PRINT_MAX_HEIGHT = 680
const PORTRAIT_PRINT_MAX_WIDTH = 680
const PORTRAIT_PRINT_MAX_HEIGHT = 960
const MAX_PRINT_SLIDE_HEIGHT_WITH_NOTES = 440
const PRESENTATION_SLIDE_PRINT_PAGE_MARGIN = '0.4in'
const PRESENTATION_NOTES_PRINT_PAGE_MARGIN = '0.45in'
const BASE_PRINT_READY_TIMEOUT_MS = 2000
const PRINT_BATCH_READY_TIMEOUT_MS = 1000
const PER_SLIDE_PRINT_READY_TIMEOUT_MS = 250
const MAX_PRINT_READY_TIMEOUT_MS = 15000
const SECONDARY_CLEANUP_GRACE_MS = 1500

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

export function resolvePrintOrientation(
  slideWidth: number,
  slideHeight: number,
): PresentationPrintOrientation {
  return slideHeight > slideWidth ? 'portrait' : 'landscape'
}

export function buildPresentationPrintPageRuleCss(
  orientation: PresentationPrintOrientation,
  includeNotes: boolean,
): string {
  if (includeNotes) {
    return `@page { size: portrait; margin: ${PRESENTATION_NOTES_PRINT_PAGE_MARGIN}; }`
  }
  return `@page { size: ${orientation}; margin: ${PRESENTATION_SLIDE_PRINT_PAGE_MARGIN}; }`
}

export function computePrintScale(
  slideWidth: number,
  slideHeight: number,
  maxHeightOverride?: number,
  maxWidthOverride?: number,
): number {
  const orientation = resolvePrintOrientation(slideWidth, slideHeight)
  const defaultMaxWidth = orientation === 'portrait'
    ? PORTRAIT_PRINT_MAX_WIDTH
    : LANDSCAPE_PRINT_MAX_WIDTH
  const defaultMaxHeight = orientation === 'portrait'
    ? PORTRAIT_PRINT_MAX_HEIGHT
    : LANDSCAPE_PRINT_MAX_HEIGHT
  const maxWidth = maxWidthOverride ?? defaultMaxWidth
  const maxHeight = maxHeightOverride ?? defaultMaxHeight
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
 * media emulation), this controller mounts a dedicated `.presentation-print-root`
 * container containing every slide in order (one slide per page at the deck's
 * aspect ratio), then disposes all temporary slide handles and removes the
 * container on `afterprint`, fallback timeout, or `dispose`.
 */
export function createPresentationPrintController(
  options: PresentationPrintControllerOptions,
): PresentationPrintController {
  const batchSize = normalizeBatchSize(options.batchSize)
  let printRoot: HTMLDivElement | null = null
  let printPageStyleEl: HTMLStyleElement | null = null
  let slideHandles: SlideHandle[] = []
  let mountedSlideCount = 0
  let pendingReady: Promise<void> | null = null
  let pendingMediaCleanup: (() => void) | null = null
  let pendingRaf: number | null = null
  let secondaryGraceTimer: number | null = null
  let secondaryListenersAttached = false
  let printLifecycleObserved = false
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

  const prepareForPrint = (): boolean => {
    if (disposed) return false
    detachSecondaryCleanup()
    if (printRoot !== null) return true

    if (typeof document === 'undefined' || !document.body) return false
    const viewer = options.getViewer()
    if (!viewer || viewer.slideCount <= 0) return false

    const totalSlides = viewer.slideCount
    const includeNotes = Boolean(options.getIncludeNotes?.())
    const notesHeading = includeNotes ? (options.getNotesHeading?.() ?? '') : ''
    const slideWidth = viewer.slideWidth > 0 ? viewer.slideWidth : DEFAULT_SLIDE_WIDTH
    const slideHeight = viewer.slideHeight > 0 ? viewer.slideHeight : DEFAULT_SLIDE_HEIGHT
    const orientation = resolvePrintOrientation(slideWidth, slideHeight)
    const scale = computePrintScale(
      slideWidth,
      slideHeight,
      includeNotes ? MAX_PRINT_SLIDE_HEIGHT_WITH_NOTES : undefined,
      includeNotes ? PORTRAIT_NOTES_PRINT_MAX_WIDTH : undefined,
    )
    const scaledWidth = Math.round(slideWidth * scale * 100) / 100
    const scaledHeight = Math.round(slideHeight * scale * 100) / 100
    const aspectRatio = slideWidth / slideHeight

    const mediaCleanup = captureMediaCleanup(viewer)

    if (printPageStyleEl) {
      printPageStyleEl.remove()
      printPageStyleEl = null
    }
    const pageStyleEl = document.createElement('style')
    pageStyleEl.setAttribute(PRESENTATION_PRINT_PAGE_RULES_ATTR, 'true')
    pageStyleEl.textContent = buildPresentationPrintPageRuleCss(orientation, includeNotes)
    const styleHost = document.head ?? document.documentElement
    if (styleHost) {
      styleHost.appendChild(pageStyleEl)
      printPageStyleEl = pageStyleEl
    }

    const root = document.createElement('div')
    root.className = includeNotes
      ? 'presentation-print-root presentation-print-root--with-notes'
      : 'presentation-print-root'
    root.setAttribute('data-presentation-print-root', 'true')
    if (includeNotes) root.setAttribute('data-print-notes', 'true')
    root.setAttribute('aria-hidden', 'true')
    root.dataset.printOrientation = orientation
    root.style.setProperty('--presentation-print-slide-width', `${scaledWidth}px`)
    root.style.setProperty('--presentation-print-slide-height', `${scaledHeight}px`)
    root.style.setProperty('--presentation-print-aspect-ratio', String(aspectRatio))
    document.body.appendChild(root)

    const runId = activeRunId
    const handles: SlideHandle[] = []
    const notesBodies = new Map<number, HTMLDivElement>()
    const syncPopulatedSlides = new Set<number>()
    printRoot = root
    slideHandles = handles
    pendingMediaCleanup = mediaCleanup
    mountedSlideCount = totalSlides

    const isNotesTargetActive = () => !disposed && runId === activeRunId && root.isConnected
    const hasPreloadNotes = Boolean(includeNotes && options.preloadAllNotes)

    // Preload all speaker notes once (avoids N sequential full-PPTX IPC copies racing PRINT_READY_TIMEOUT_MS).
    const preloadedNotesPromise = hasPreloadNotes
      ? Promise.resolve().then(() => options.preloadAllNotes?.() ?? null).catch((err) => {
          console.warn('[PresentationPrint] Failed to preload speaker notes:', err)
          return null
        })
      : null

    const renderBatch = (startIndex: number, endIndex: number): Promise<void>[] => {
      const batchReadyPromises: Promise<void>[] = []
      for (let index = startIndex; index < endIndex; index += 1) {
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
              batchReadyPromises.push(
                Promise.resolve(handle.ready)
                  .then(() => {
                    if (!disposed && printRoot === root) normalizeRenderedPresentationSpaces(frame)
                  })
                  .catch((err) => {
                    console.warn(`[PresentationPrint] Slide ${index + 1} async resources failed:`, err)
                  }),
              )
            }
            if (includeNotes) {
              const notesSection = document.createElement('div')
              notesSection.className = 'presentation-print-notes'
              notesSection.dataset.slideIndex = String(index)
              if (notesHeading) {
                const headingEl = document.createElement('div')
                headingEl.className = 'presentation-print-notes-heading'
                headingEl.textContent = notesHeading
                notesSection.appendChild(headingEl)
              }
              const notesBody = document.createElement('div')
              notesBody.className = 'presentation-print-notes-body'
              const syncNotes = options.getSlideNotesSync?.(index)
              if (typeof syncNotes === 'string') {
                notesBody.textContent = syncNotes
                syncPopulatedSlides.add(index)
              }
              notesSection.appendChild(notesBody)
              page.appendChild(notesSection)
              notesBodies.set(index, notesBody)

              if (!hasPreloadNotes && options.getSlideNotes) {
                try {
                  const resolved = options.getSlideNotes(index)
                  if (typeof resolved === 'string') {
                    notesBody.textContent = resolved
                  } else {
                    batchReadyPromises.push(
                      Promise.resolve(resolved)
                        .then((text) => {
                          if (isNotesTargetActive()) {
                            notesBody.textContent = text
                          }
                        })
                        .catch((err) => {
                          console.warn(`[PresentationPrint] Slide ${index + 1} notes failed:`, err)
                        }),
                    )
                  }
                } catch (err) {
                  console.warn(`[PresentationPrint] Slide ${index + 1} notes failed:`, err)
                }
              }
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

    const applyPreloadedNotes = (notesMap: ReadonlyMap<number, string> | null): number[] => {
      if (!isNotesTargetActive()) {
        return []
      }
      const missingSlides: number[] = []
      for (const [slideIndex, bodyEl] of notesBodies) {
        const text = notesMap?.get(slideIndex)
        if (typeof text === 'string') {
          bodyEl.textContent = text
        } else if (!syncPopulatedSlides.has(slideIndex)) {
          missingSlides.push(slideIndex)
        }
      }
      return missingSlides
    }

    const applyPreloadedNotesWithFallback = async (
      notesMap: ReadonlyMap<number, string> | null,
    ): Promise<void> => {
      const missingSlides = applyPreloadedNotes(notesMap)
      if (missingSlides.length === 0 || !options.getSlideNotes || !isNotesTargetActive()) {
        return
      }
      const fallbackConcurrency = Math.max(1, Math.min(batchSize, missingSlides.length))
      for (let offset = 0; offset < missingSlides.length; offset += fallbackConcurrency) {
        if (!isNotesTargetActive()) {
          return
        }
        const chunk = missingSlides.slice(offset, offset + fallbackConcurrency)
        await Promise.all(
          chunk.map(async (slideIndex) => {
            if (!isNotesTargetActive()) {
              return
            }
            const bodyEl = notesBodies.get(slideIndex)
            if (!bodyEl) {
              return
            }
            try {
              const text = await options.getSlideNotes?.(slideIndex)
              if (typeof text === 'string' && isNotesTargetActive()) {
                bodyEl.textContent = text
              }
            } catch (err) {
              console.warn(`[PresentationPrint] Slide ${slideIndex + 1} notes fallback failed:`, err)
            }
          }),
        )
      }
    }

    const firstBatchEnd = Math.min(totalSlides, batchSize)
    const firstBatchReady = renderBatch(0, firstBatchEnd)

    if (firstBatchEnd >= totalSlides) {
      if (handles.length === 0) {
        restoreAfterPrint()
        return false
      }
      const notesReady = preloadedNotesPromise
        ? preloadedNotesPromise.then((map) => applyPreloadedNotesWithFallback(map))
        : Promise.resolve()
      pendingReady = Promise.all([...firstBatchReady, notesReady]).then(() => undefined)
      return true
    }

    const isRunActive = () => !disposed && runId === activeRunId && printRoot === root
    pendingReady = (async () => {
      const notesTask = preloadedNotesPromise
        ? preloadedNotesPromise.then((map) => map)
        : Promise.resolve(null)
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
      if (preloadedNotesPromise && isRunActive()) {
        await applyPreloadedNotesWithFallback(await notesTask)
      }
      if (isRunActive() && handles.length === 0) {
        restoreAfterPrint()
      }
    })()

    return true
  }

  const restoreAfterPrint = () => {
    clearPendingRaf()
    detachSecondaryCleanup()
    activeRunId += 1
    printInFlight = false
    printLifecycleObserved = false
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

    const styleEl = printPageStyleEl
    printPageStyleEl = null
    if (styleEl) {
      styleEl.remove()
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

  const onSecondaryReturn = () => {
    if (disposed || printRoot === null || isPrintMediaActive() || printLifecycleObserved) return
    restoreAfterPrint()
  }

  const onVisibilityReturn = () => {
    if (typeof document !== 'undefined' && document.visibilityState !== 'visible') return
    onSecondaryReturn()
  }

  const armSecondaryCleanup = () => {
    detachSecondaryCleanup()
    if (disposed || printRoot === null || printLifecycleObserved) return
    secondaryGraceTimer = window.setTimeout(() => {
      secondaryGraceTimer = null
      if (disposed || printRoot === null || printLifecycleObserved) return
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
      if (runId === activeRunId) printInFlight = false
      return
    }
    const ready = pendingReady ?? Promise.resolve()
    const timeoutMs = computePrintReadyTimeoutMs(mountedSlideCount)
    void waitForReadyWithTimeout(ready, timeoutMs).then(() => {
      if (disposed || runId !== activeRunId || printRoot === null) return
      pendingRaf = window.requestAnimationFrame(() => {
        pendingRaf = null
        if (disposed || runId !== activeRunId || printRoot === null) return
        let printThrew = false
        try {
          window.print()
        } catch (err) {
          printThrew = true
          console.warn('[PresentationPrint] window.print() failed:', err)
        } finally {
          printInFlight = false
          if (printThrew) {
            restoreAfterPrint()
          } else if (!disposed && runId === activeRunId && printRoot !== null) {
            armSecondaryCleanup()
          }
        }
      })
    })
  }

  const triggerPrint = () => {
    if (disposed || printInFlight) return
    if (printRoot !== null) restoreAfterPrint()
    clearPendingRaf()
    detachSecondaryCleanup()
    printLifecycleObserved = false
    printInFlight = true
    const runId = ++activeRunId
    if (!options.flushBeforePrint) { continuePrint(runId); return }
    let flushResult: Promise<void> | void
    try {
      flushResult = options.flushBeforePrint()
    } catch (err) {
      console.warn('[PresentationPrint] flushBeforePrint failed, aborting print:', err)
      if (runId === activeRunId) printInFlight = false
      return
    }
    if (flushResult && typeof (flushResult as PromiseLike<void>).then === 'function') {
      void Promise.resolve(flushResult).then(
        () => continuePrint(runId),
        (err) => {
          console.warn('[PresentationPrint] flushBeforePrint failed, aborting print:', err)
          if (runId === activeRunId) printInFlight = false
        },
      )
      return
    }
    continuePrint(runId)
  }

  const onKeyDown = (event: KeyboardEvent) => {
    if (
      event.defaultPrevented
      || isImeComposing(event)
      || hasOpenModalDialog()
      || !(event.ctrlKey || event.metaKey)
      || event.altKey
      || event.shiftKey
      || event.key.toLowerCase() !== 'p'
    ) {
      return
    }
    event.preventDefault()
    triggerPrint()
  }

  if (typeof window !== 'undefined') {
    window.addEventListener('keydown', onKeyDown)
  }

  const onEnterPrintRun = () => {
    printLifecycleObserved = true
    detachSecondaryCleanup()
    if (printRoot === null) activeRunId += 1
    prepareForPrint()
  }

  const unbindPrintMedia = bindPrintMediaLifecycle({
    onEnterPrint: onEnterPrintRun,
    onExitPrint: restoreAfterPrint,
  })

  const dispose = () => {
    if (disposed) return
    disposed = true
    if (typeof window !== 'undefined') {
      window.removeEventListener('keydown', onKeyDown)
    }
    unbindPrintMedia()
    restoreAfterPrint()
  }

  return {
    prepareForPrint,
    restoreAfterPrint,
    triggerPrint,
    dispose,
  }
}
