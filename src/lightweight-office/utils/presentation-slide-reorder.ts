export type SlideDropPlacement = 'before' | 'after'

export interface SlideDropTarget {
  index: number
  placement: SlideDropPlacement
}

export const DRAG_AUTOSCROLL_EDGE_PX = 44
export const DRAG_AUTOSCROLL_MAX_STEP_PX = 16

/**
 * Determine whether a pointer at `clientY` over an item spanning `[rectTop, rectTop + rectHeight]`
 * targets the insertion slot before or after that item.
 */
export function computeDropPlacement(
  clientY: number,
  rectTop: number,
  rectHeight: number,
): SlideDropPlacement {
  if (rectHeight <= 0) return 'before'
  return clientY < rectTop + rectHeight / 2 ? 'before' : 'after'
}

/**
 * Convert a drag source index and a visual drop target (`before` or `after` `target.index`)
 * into the final destination index for `MoveSlide { fromIndex, toIndex }`.
 * Returns `null` when dropping would leave the slide order unchanged or inputs are invalid.
 */
export function computeMoveTargetIndex(
  fromIndex: number,
  target: SlideDropTarget | null,
  slideCount: number,
): number | null {
  if (!target || slideCount <= 1) return null
  if (!Number.isInteger(fromIndex) || !Number.isInteger(target.index)) return null
  if (fromIndex < 0 || fromIndex >= slideCount) return null
  if (target.index < 0 || target.index >= slideCount) return null

  const insertionSlot = target.placement === 'before' ? target.index : target.index + 1
  if (insertionSlot === fromIndex || insertionSlot === fromIndex + 1) {
    return null
  }
  const toIndex = fromIndex < insertionSlot ? insertionSlot - 1 : insertionSlot
  if (toIndex < 0 || toIndex >= slideCount || toIndex === fromIndex) {
    return null
  }
  return toIndex
}

/**
 * Compute vertical scroll delta when dragging near the top or bottom edge of a scrollable list.
 */
export function computeDragAutoScrollDelta(
  clientY: number,
  containerTop: number,
  containerBottom: number,
  edgePx = DRAG_AUTOSCROLL_EDGE_PX,
  maxStepPx = DRAG_AUTOSCROLL_MAX_STEP_PX,
): number {
  if (edgePx <= 0 || maxStepPx <= 0 || containerBottom <= containerTop) return 0
  const topDistance = clientY - containerTop
  if (topDistance < edgePx) {
    const intensity = Math.min(1, Math.max(0, (edgePx - topDistance) / edgePx))
    return -Math.max(1, Math.round(intensity * maxStepPx))
  }
  const bottomDistance = containerBottom - clientY
  if (bottomDistance < edgePx) {
    const intensity = Math.min(1, Math.max(0, (edgePx - bottomDistance) / edgePx))
    return Math.max(1, Math.round(intensity * maxStepPx))
  }
  return 0
}
