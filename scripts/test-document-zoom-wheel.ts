import assert from 'node:assert/strict'
import {
  consumeWheelZoomSteps,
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
