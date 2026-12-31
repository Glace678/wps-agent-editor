import { registerCacheEvictionParticipant } from '../../lib/cache-lifecycle'

export const MAX_EXCEL_DEVICE_PIXEL_RATIO = 2
export const FORTUNE_SHEET_MEASURE_TEXT_CACHE_PARTICIPANT_ID = 'fortuneSheetMeasureTextCache'

let activeExcelEditorSessionCount = 0
let fortuneSheetMeasureTextCacheCleaner: (() => void) | null = null

function clearBoundFortuneSheetMeasureTextCache(): void {
  if (fortuneSheetMeasureTextCacheCleaner !== null) {
    fortuneSheetMeasureTextCacheCleaner()
  }
}

/**
 * Binds FortuneSheet's `clearMeasureTextCache()` without statically importing
 * `@fortune-sheet/core` from this utility module (which is also shared by the
 * Word color picker).
 */
export function bindFortuneSheetMeasureTextCacheCleaner(cleaner: (() => void) | null): void {
  fortuneSheetMeasureTextCacheCleaner = cleaner
}

export function getActiveExcelEditorSessionCount(): number {
  return activeExcelEditorSessionCount
}

/**
 * Tracks a mounted `ExcelEditor` instance for FortuneSheet's module-level
 * text measurement caches. Same-kind Excel tab switches keep `<ExcelEditor>`
 * mounted so caches stay warm; cross-kind unmounts and closing all Excel tabs
 * drop the active count to 0 and immediately reclaim FortuneSheet text caches
 * while keeping the module-level `cache-lifecycle.ts` participant registered.
 */
export function retainExcelEditorMeasureTextSession(cleaner?: () => void): () => void {
  if (cleaner) {
    bindFortuneSheetMeasureTextCacheCleaner(cleaner)
  }
  activeExcelEditorSessionCount += 1
  let released = false
  return () => {
    if (released) {
      return
    }
    released = true
    activeExcelEditorSessionCount = Math.max(0, activeExcelEditorSessionCount - 1)
    if (activeExcelEditorSessionCount === 0) {
      clearBoundFortuneSheetMeasureTextCache()
    }
  }
}

registerCacheEvictionParticipant({
  id: FORTUNE_SHEET_MEASURE_TEXT_CACHE_PARTICIPANT_ID,
  evictIdle: () => {
    if (activeExcelEditorSessionCount === 0) {
      clearBoundFortuneSheetMeasureTextCache()
    }
    return 0
  },
  clear: () => {
    clearBoundFortuneSheetMeasureTextCache()
  },
})

export function getCappedExcelDevicePixelRatio(overrideScaleFactor?: number): number {
  const hasValidOverride =
    typeof overrideScaleFactor === 'number'
    && Number.isFinite(overrideScaleFactor)
    && overrideScaleFactor > 0
  const fallbackDpr = typeof window !== 'undefined' ? window.devicePixelRatio : 1
  const candidate = hasValidOverride ? overrideScaleFactor : fallbackDpr
  const normalized = typeof candidate === 'number' && Number.isFinite(candidate) && candidate > 0
    ? candidate
    : 1
  return Math.min(Math.max(normalized, 1), MAX_EXCEL_DEVICE_PIXEL_RATIO)
}

export interface CanvasDimensionsLike {
  width: number
  height: number
}

export interface CanvasContainerLike {
  querySelectorAll(selector: string): ArrayLike<CanvasDimensionsLike>
}

export function releaseExcelCanvases(root: CanvasContainerLike | null | undefined): number {
  if (!root) return 0
  const canvases = root.querySelectorAll('canvas')
  for (let i = 0; i < canvases.length; i += 1) {
    const canvas = canvases[i]
    if (!canvas) continue
    canvas.width = 0
    canvas.height = 0
  }
  return canvases.length
}

export interface ExcelHiddenEvictionControllerOptions {
  onClearTextCaches: () => void
  isSaving: () => boolean
  isWindowHidden: () => boolean
  releaseCanvases: () => number
  onRestoreViewport: () => void
  requestFrame?: (cb: FrameRequestCallback) => number
  cancelFrame?: (id: number) => void
}

export interface ExcelHiddenEvictionController {
  evictIdle: () => number
  clear: () => void
  handleVisibilityChange: () => void
  isCanvasesReleased: () => boolean
  dispose: () => void
}

export function createExcelHiddenEvictionController({
  onClearTextCaches,
  isSaving,
  isWindowHidden,
  releaseCanvases,
  onRestoreViewport,
  requestFrame = (cb) => requestAnimationFrame(cb),
  cancelFrame = (id) => cancelAnimationFrame(id),
}: ExcelHiddenEvictionControllerOptions): ExcelHiddenEvictionController {
  let canvasesReleased = false
  let restoreFrameId: number | null = null
  let disposed = false

  const cancelPendingRestore = () => {
    if (restoreFrameId !== null) {
      cancelFrame(restoreFrameId)
      restoreFrameId = null
    }
  }

  return {
    evictIdle(): number {
      if (disposed) {
        return 0
      }
      onClearTextCaches()
      return 0
    },
    clear(): void {
      if (disposed) {
        return
      }
      onClearTextCaches()
      if (isSaving()) {
        return
      }
      if (!isWindowHidden()) {
        return
      }
      cancelPendingRestore()
      const releasedCount = releaseCanvases()
      if (releasedCount > 0) {
        canvasesReleased = true
      }
    },
    handleVisibilityChange(): void {
      if (disposed) {
        return
      }
      if (isWindowHidden()) {
        cancelPendingRestore()
        return
      }
      if (!canvasesReleased) {
        return
      }
      if (restoreFrameId !== null) {
        return
      }
      restoreFrameId = requestFrame(() => {
        restoreFrameId = null
        if (disposed || isWindowHidden() || !canvasesReleased) {
          return
        }
        canvasesReleased = false
        onRestoreViewport()
      })
    },
    isCanvasesReleased(): boolean {
      return canvasesReleased
    },
    dispose(): void {
      disposed = true
      cancelPendingRestore()
      canvasesReleased = false
    },
  }
}

export interface ExcelLayoutSyncRequest {
  toolbar?: boolean
  viewport?: boolean
}

export interface ExcelLayoutSyncSchedulerOptions {
  resizeToolbar: () => void
  syncViewport: () => void
  requestFrame?: (cb: FrameRequestCallback) => number
  cancelFrame?: (id: number) => void
}

export interface ExcelLayoutSyncScheduler {
  schedule: (request: ExcelLayoutSyncRequest) => void
  cancel: () => void
  hasPendingFrame: () => boolean
}

export function createExcelLayoutSyncScheduler({
  resizeToolbar,
  syncViewport,
  requestFrame = (cb) => requestAnimationFrame(cb),
  cancelFrame = (id) => cancelAnimationFrame(id),
}: ExcelLayoutSyncSchedulerOptions): ExcelLayoutSyncScheduler {
  let frameId: number | null = null
  let pendingToolbar = false
  let pendingViewport = false

  const flush = () => {
    frameId = null
    const shouldResizeToolbar = pendingToolbar
    const shouldSyncViewport = pendingViewport
    pendingToolbar = false
    pendingViewport = false
    if (shouldResizeToolbar) resizeToolbar()
    if (shouldSyncViewport) syncViewport()
  }

  return {
    schedule(request) {
      if (request.toolbar) pendingToolbar = true
      if (request.viewport) pendingViewport = true
      if (!pendingToolbar && !pendingViewport) return
      if (frameId !== null) return
      frameId = requestFrame(flush)
    },
    cancel() {
      if (frameId !== null) {
        cancelFrame(frameId)
        frameId = null
      }
      pendingToolbar = false
      pendingViewport = false
    },
    hasPendingFrame() {
      return frameId !== null
    },
  }
}

export interface ClickableButtonLike {
  click: () => void
}

export interface ZoomButtonListLike {
  readonly length: number
  item(index: number): ClickableButtonLike | null
}

export interface WheelZoomEventLike {
  ctrlKey: boolean
  metaKey: boolean
  deltaY: number
  preventDefault: () => void
  stopPropagation: () => void
}

export interface ExcelZoomWheelCoalescerOptions {
  getZoomButtons: () => ZoomButtonListLike
  requestFrame?: (cb: FrameRequestCallback) => number
  cancelFrame?: (id: number) => void
  /**
   * When true, commit the first wheel step (or direction reversal) immediately
   * on the leading edge and coalesce any further ticks in the same animation
   * frame into at most one trailing rAF commit.
   */
  leading?: boolean
}

export interface ExcelZoomWheelCoalescer {
  handleWheel: (event: WheelZoomEventLike) => boolean
  cancel: () => void
  hasPendingFrame: () => boolean
}

export function createExcelZoomWheelCoalescer({
  getZoomButtons,
  requestFrame = (cb) => requestAnimationFrame(cb),
  cancelFrame = (id) => cancelAnimationFrame(id),
  leading = false,
}: ExcelZoomWheelCoalescerOptions): ExcelZoomWheelCoalescer {
  let frameId: number | null = null
  let pendingDeltaY = 0
  let lastCommittedSign = 0

  const resolveZoomButton = (deltaY: number): ClickableButtonLike | null => {
    if (deltaY === 0) return null
    const buttons = getZoomButtons()
    if (buttons.length === 0) return null
    return deltaY < 0
      ? buttons.item(buttons.length - 1)
      : buttons.item(0)
  }

  const flush = () => {
    frameId = null
    lastCommittedSign = 0
    const deltaY = pendingDeltaY
    pendingDeltaY = 0
    const button = resolveZoomButton(deltaY)
    button?.click()
  }

  return {
    handleWheel(event) {
      if (!(event.ctrlKey || event.metaKey) || event.deltaY === 0) return false
      const button = resolveZoomButton(event.deltaY)
      if (!button) return false

      event.preventDefault()
      event.stopPropagation()

      const sign = event.deltaY < 0 ? -1 : 1
      if (leading && (frameId === null || (lastCommittedSign !== 0 && sign !== lastCommittedSign))) {
        pendingDeltaY = 0
        lastCommittedSign = sign
        button.click()
        if (frameId === null) {
          frameId = requestFrame(flush)
        }
        return true
      }

      pendingDeltaY += event.deltaY
      if (frameId === null) {
        frameId = requestFrame(flush)
      }
      return true
    },
    cancel() {
      if (frameId !== null) {
        cancelFrame(frameId)
        frameId = null
      }
      pendingDeltaY = 0
      lastCommittedSign = 0
    },
    hasPendingFrame() {
      return frameId !== null
    },
  }
}

export interface LatestFrameCoalescerOptions<T> {
  commit: (value: T) => void
  requestFrame?: (cb: FrameRequestCallback) => number
  cancelFrame?: (id: number) => void
}

export interface LatestFrameCoalescer<T> {
  schedule: (value: T) => void
  flush: () => boolean
  cancel: () => void
  hasPendingFrame: () => boolean
}

export function createLatestFrameCoalescer<T>({
  commit,
  requestFrame = (cb) => requestAnimationFrame(cb),
  cancelFrame = (id) => cancelAnimationFrame(id),
}: LatestFrameCoalescerOptions<T>): LatestFrameCoalescer<T> {
  let frameId: number | null = null
  let hasPendingValue = false
  let pendingValue: T | undefined

  const runCommit = (): boolean => {
    if (!hasPendingValue) return false
    const next = pendingValue as T
    hasPendingValue = false
    pendingValue = undefined
    commit(next)
    return true
  }

  const onFrame = () => {
    frameId = null
    runCommit()
  }

  return {
    schedule(value) {
      pendingValue = value
      hasPendingValue = true
      if (frameId === null) {
        frameId = requestFrame(onFrame)
      }
    },
    flush() {
      if (frameId !== null) {
        cancelFrame(frameId)
        frameId = null
      }
      return runCommit()
    },
    cancel() {
      if (frameId !== null) {
        cancelFrame(frameId)
        frameId = null
      }
      hasPendingValue = false
      pendingValue = undefined
    },
    hasPendingFrame() {
      return frameId !== null
    },
  }
}
