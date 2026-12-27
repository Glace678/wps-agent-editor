import assert from 'node:assert/strict'
import {
  WHEEL_ZOOM_GESTURE_IDLE_MS,
  accumulateWheelZoomDelta,
  consumeWheelZoomGesture,
  consumeWheelZoomSteps,
  createWheelZoomGestureState,
  normalizeWheelZoomDelta,
} from '../src/components/layout/modules/document-zoom-wheel'
import {
  CODE_FONT_LINE_HEIGHT_RATIO,
  CODE_FONT_SIZE_DEFAULT,
  CODE_FONT_SIZE_MAX,
  CODE_FONT_SIZE_MIN,
  computeCodeEditorFontMetrics,
} from '../src/lightweight-office/utils/code-editor-constants'

assert.equal(normalizeWheelZoomDelta(-100, 0), -1)
assert.equal(normalizeWheelZoomDelta(100, 0), 1)
assert.equal(normalizeWheelZoomDelta(-3, 1), -1)
assert.equal(normalizeWheelZoomDelta(3, 1), 1)
assert.equal(normalizeWheelZoomDelta(-1, 1), -1)
assert.equal(normalizeWheelZoomDelta(1, 2), 1)
assert.equal(normalizeWheelZoomDelta(-1, 2), -1)
assert.equal(normalizeWheelZoomDelta(0, 0), 0)
assert.equal(normalizeWheelZoomDelta(Number.NaN, 0), 0)
assert.equal(normalizeWheelZoomDelta(-25, 0), -0.25)

// Single line-mode wheel notch should produce an immediate zoom step.
assert.deepEqual(consumeWheelZoomSteps(normalizeWheelZoomDelta(-3, 1)), { steps: -1, remainder: 0 })
assert.deepEqual(consumeWheelZoomSteps(normalizeWheelZoomDelta(3, 1)), { steps: 1, remainder: 0 })

const trackpadDelta = Array.from({ length: 10 }, () =>
  normalizeWheelZoomDelta(-10, 0),
).reduce((sum, delta) => sum + delta, 0)
assert.deepEqual(consumeWheelZoomSteps(trackpadDelta), { steps: -1, remainder: 0 })

const burst = consumeWheelZoomSteps(5.25)
assert.equal(burst.steps, 5)
assert.ok(Math.abs(burst.remainder - 0.25) < 1e-9)

const reverseBurst = consumeWheelZoomSteps(-3.4)
assert.equal(reverseBurst.steps, -3)
assert.ok(Math.abs(reverseBurst.remainder + 0.4) < 1e-9)

// Fractional trackpad sequence accumulates smoothly and triggers discrete steps without runaway jumps.
{
  let gesture = createWheelZoomGestureState()
  const triggeredSteps: number[] = []
  for (let i = 0; i < 12; i += 1) {
    const delta = normalizeWheelZoomDelta(-15, 0) // -0.15 per event
    gesture = accumulateWheelZoomDelta(gesture, delta)
    const consumed = consumeWheelZoomGesture(gesture)
    gesture = consumed.state
    if (consumed.steps !== 0) triggeredSteps.push(consumed.steps)
  }
  assert.deepEqual(triggeredSteps, [-1])
  assert.equal(gesture.direction, -1)
  assert.ok(Math.abs(gesture.accumulatedDelta + 0.8) < 1e-9)
}

// Direction reversal clears leftover accumulated delta immediately.
{
  let gesture = createWheelZoomGestureState()
  gesture = accumulateWheelZoomDelta(gesture, normalizeWheelZoomDelta(-30, 0)) // -0.3
  gesture = accumulateWheelZoomDelta(gesture, normalizeWheelZoomDelta(-30, 0)) // -0.6
  assert.equal(gesture.direction, -1)
  assert.ok(Math.abs(gesture.accumulatedDelta + 0.6) < 1e-9)

  // Reverse direction: must drop -0.6 rather than netting to -0.45.
  gesture = accumulateWheelZoomDelta(gesture, normalizeWheelZoomDelta(15, 0)) // +0.15
  assert.equal(gesture.direction, 1)
  assert.ok(Math.abs(gesture.accumulatedDelta - 0.15) < 1e-9)
}

// Idle reset clears leftover delta and direction so a new gesture starts fresh.
{
  assert.ok(WHEEL_ZOOM_GESTURE_IDLE_MS >= 100 && WHEEL_ZOOM_GESTURE_IDLE_MS <= 500)
  let gesture = createWheelZoomGestureState()
  gesture = accumulateWheelZoomDelta(gesture, normalizeWheelZoomDelta(-35, 0))
  assert.equal(gesture.direction, -1)
  assert.ok(Math.abs(gesture.accumulatedDelta + 0.35) < 1e-9)

  gesture = createWheelZoomGestureState()
  assert.deepEqual(gesture, { accumulatedDelta: 0, direction: 0 })
  gesture = accumulateWheelZoomDelta(gesture, normalizeWheelZoomDelta(-35, 0))
  const consumed = consumeWheelZoomGesture(gesture)
  assert.equal(consumed.steps, 0)
  assert.ok(Math.abs(consumed.state.accumulatedDelta + 0.35) < 1e-9)
}

// Monaco native fontSize and lineHeight zoom calculations
assert.deepEqual(computeCodeEditorFontMetrics(1), {
  fontSize: CODE_FONT_SIZE_DEFAULT,
  lineHeight: Math.round(CODE_FONT_SIZE_DEFAULT * CODE_FONT_LINE_HEIGHT_RATIO),
})
assert.deepEqual(computeCodeEditorFontMetrics(1.25), {
  fontSize: 18,
  lineHeight: Math.round(18 * CODE_FONT_LINE_HEIGHT_RATIO),
})
assert.deepEqual(computeCodeEditorFontMetrics(1.5), {
  fontSize: 21,
  lineHeight: Math.round(21 * CODE_FONT_LINE_HEIGHT_RATIO),
})
assert.deepEqual(computeCodeEditorFontMetrics(0.1), {
  fontSize: CODE_FONT_SIZE_MIN,
  lineHeight: Math.round(CODE_FONT_SIZE_MIN * CODE_FONT_LINE_HEIGHT_RATIO),
})
assert.deepEqual(computeCodeEditorFontMetrics(5), {
  fontSize: CODE_FONT_SIZE_MAX,
  lineHeight: Math.round(CODE_FONT_SIZE_MAX * CODE_FONT_LINE_HEIGHT_RATIO),
})
assert.deepEqual(computeCodeEditorFontMetrics(Number.NaN), {
  fontSize: CODE_FONT_SIZE_DEFAULT,
  lineHeight: Math.round(CODE_FONT_SIZE_DEFAULT * CODE_FONT_LINE_HEIGHT_RATIO),
})

console.log('document zoom wheel normalization: ok')
