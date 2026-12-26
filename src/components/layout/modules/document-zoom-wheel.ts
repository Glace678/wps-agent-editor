const PIXEL_DELTA_PER_STEP = 100
const STANDARD_WHEEL_DELTA = 40
const STEP_EPSILON = 1e-6

export const WHEEL_ZOOM_GESTURE_IDLE_MS = 160

export interface WheelZoomGestureState {
  accumulatedDelta: number
  direction: -1 | 0 | 1
}

export function createWheelZoomGestureState(): WheelZoomGestureState {
  return { accumulatedDelta: 0, direction: 0 }
}

/**
 * Convert browser/device-specific wheel deltas into logical 10% zoom steps.
 * A mouse-wheel notch is one step, while high-resolution trackpad deltas are
 * accumulated until they amount to a full step.
 */
export function normalizeWheelZoomDelta(
  deltaY: number,
  deltaMode: number,
): number {
  if (!Number.isFinite(deltaY) || deltaY === 0) return 0

  if (deltaMode === 1 || deltaMode === 2) {
    return Math.sign(deltaY)
  }

  if (Math.abs(deltaY) >= STANDARD_WHEEL_DELTA) {
    return Math.sign(deltaY)
  }

  return deltaY / PIXEL_DELTA_PER_STEP
}

export function accumulateWheelZoomDelta(
  state: WheelZoomGestureState,
  delta: number,
): WheelZoomGestureState {
  if (!Number.isFinite(delta) || delta === 0) return state
  const direction = Math.sign(delta) as -1 | 1
  const base = state.direction !== 0 && state.direction !== direction
    ? 0
    : state.accumulatedDelta
  return {
    accumulatedDelta: base + delta,
    direction,
  }
}

export function consumeWheelZoomSteps(accumulatedDelta: number): {
  steps: number
  remainder: number
} {
  const rawSteps = accumulatedDelta > 0
    ? Math.floor(accumulatedDelta + STEP_EPSILON)
    : Math.ceil(accumulatedDelta - STEP_EPSILON)
  const steps = rawSteps === 0 ? 0 : rawSteps
  const remainder = accumulatedDelta - steps
  return { steps, remainder: Math.abs(remainder) < STEP_EPSILON ? 0 : remainder }
}

export function consumeWheelZoomGesture(
  state: WheelZoomGestureState,
): {
  steps: number
  state: WheelZoomGestureState
} {
  const { steps, remainder } = consumeWheelZoomSteps(state.accumulatedDelta)
  return {
    steps,
    state: {
      accumulatedDelta: remainder,
      direction: remainder === 0 ? 0 : state.direction,
    },
  }
}
