import type { SlideHandle } from '@aiden0z/pptx-renderer'
import { normalizeRenderedPresentationSpaces } from './utils/presentation-spaces'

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

function waitForReadyWithTimeout(
  ready: Promise<void>,
  timeoutMs: number,
): { promise: Promise<void>; cancel: () => void } {
  let settled = false
  let timer = 0
  let resolvePromise!: () => void

  const finish = () => {
    if (settled) return
    settled = true
    window.clearTimeout(timer)
    resolvePromise()
  }

  const promise = new Promise<void>((resolve) => {
    resolvePromise = resolve
    timer = window.setTimeout(finish, timeoutMs)
    void ready.then(finish, finish)
  })

  const cancel = () => {
    if (settled) return
    settled = true
    window.clearTimeout(timer)
  }

  return { promise, cancel }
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
 * container on `afterprint`, print-media exit, post-dialog focus/visibility
 * recovery, or `dispose`.
 */
export function createPresentationPrintController(options: {
  getViewer: () => PresentationPrintViewerLike | null
}): PresentationPrintController {
  let printRoot: HTMLDivElement | null = null
  let slideHandles: SlideHandle[] = []
  let pendingReady: Promise<void> | null = null
  let cancelPendingReady: (() => void) | null = null
  let pendingRaf: number | null = null
  let recoveryAttached = false
  let printInFlight = false
  let activeRunId = 0
  let disposed = false

  const clearPendingReady = () => {
    if (cancelPendingReady) {
      const cancel = cancelPendingReady
      cancelPendingReady = null
      cancel()
    }
  }

  const clearPendingRaf = () => {
    if (pendingRaf !== null) {
      window.cancelAnimationFrame(pendingRaf)
      pendingRaf = null
    }
  }

  const onPostDialogRecovery = () => {
    if (disposed || printRoot === null || isPrintMediaActive()) return
    restoreAfterPrint()
  }

  const onVisibilityRecovery = () => {
    if (typeof document !== 'undefined' && document.visibilityState !== 'visible') return
    onPostDialogRecovery()
  }

  const detachPostDialogRecovery = () => {
    if (!recoveryAttached) return
    recoveryAttached = false
    window.removeEventListener('focus', onPostDialogRecovery)
    if (typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', onVisibilityRecovery)
    }
  }

  const attachPostDialogRecovery = () => {
    if (recoveryAttached || disposed || printRoot === null) return
    recoveryAttached = true
    window.addEventListener('focus', onPostDialogRecovery)
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', onVisibilityRecovery)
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
    detachPostDialogRecovery()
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
          normalizeRenderedPresentationSpaces(frame)
          if (handle.ready) {
            readyPromises.push(
              Promise.resolve(handle.ready)
                .then(() => {
                  if (!disposed && printRoot === root) {
                    normalizeRenderedPresentationSpaces(frame)
                  }
                })
                .catch((err) => {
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
    clearPendingReady()
    clearPendingRaf()
    detachPostDialogRecovery()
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

  const triggerPrint = () => {
    if (disposed || printInFlight) return
    clearPendingReady()
    clearPendingRaf()
    detachPostDialogRecovery()

    if (!prepareForPrint()) return

    printInFlight = true
    const runId = ++activeRunId
    const ready = pendingReady ?? Promise.resolve()
    const { promise: readyWithTimeout, cancel } = waitForReadyWithTimeout(
      ready,
      PRINT_READY_TIMEOUT_MS,
    )
    cancelPendingReady = cancel

    void readyWithTimeout.then(() => {
      if (cancelPendingReady === cancel) {
        cancelPendingReady = null
      }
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
          } else if (!disposed && printRoot !== null) {
            attachPostDialogRecovery()
          }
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

  const onKeyDown = (event: KeyboardEvent) => {
    if (
      event.defaultPrevented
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
  window.addEventListener('keydown', onKeyDown)
  printMediaQuery?.addEventListener?.('change', onPrintMediaChange)

  if (printMediaQuery?.matches) {
    prepareForPrint()
  }

  const dispose = () => {
    if (disposed) return
    disposed = true
    clearPendingReady()
    clearPendingRaf()
    detachPostDialogRecovery()
    window.removeEventListener('beforeprint', onBeforePrint)
    window.removeEventListener('afterprint', onAfterPrint)
    window.removeEventListener('keydown', onKeyDown)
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
