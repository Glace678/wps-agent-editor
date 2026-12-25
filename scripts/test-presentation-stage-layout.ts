import assert from 'node:assert/strict'
import { computePresentationStageLayout } from '../src/lightweight-office/editors/use-presentation-stage-layout'

function runPresentationStageLayoutTests() {
  const aspectRatio = 16 / 9
  const viewportWidth = 1280
  const viewportHeight = 720

  // Baseline fitted layout in fullscreen presentation mode at 100% zoom.
  const presenting100 = computePresentationStageLayout({
    viewportWidth,
    viewportHeight,
    aspectRatio,
    isPresenting: true,
    zoom: 100,
  })

  // Presenting from 200% zoom must match 100% fitted dimensions (no clipping).
  const presenting200 = computePresentationStageLayout({
    viewportWidth,
    viewportHeight,
    aspectRatio,
    isPresenting: true,
    zoom: 200,
  })
  assert.deepEqual(presenting200, presenting100)
  assert.ok(presenting200.slideSize.width <= viewportWidth - 24)
  assert.ok(presenting200.slideSize.height <= viewportHeight - 24)

  // Presenting from 50% zoom must also match 100% fitted dimensions (no shrinking).
  const presenting50 = computePresentationStageLayout({
    viewportWidth,
    viewportHeight,
    aspectRatio,
    isPresenting: true,
    zoom: 50,
  })
  assert.deepEqual(presenting50, presenting100)

  // Toggling isPresenting back to false must restore 200% and 50% scaled editor dimensions.
  const editor100 = computePresentationStageLayout({
    viewportWidth,
    viewportHeight,
    aspectRatio,
    isPresenting: false,
    zoom: 100,
  })
  const editor200 = computePresentationStageLayout({
    viewportWidth,
    viewportHeight,
    aspectRatio,
    isPresenting: false,
    zoom: 200,
  })
  const editor50 = computePresentationStageLayout({
    viewportWidth,
    viewportHeight,
    aspectRatio,
    isPresenting: false,
    zoom: 50,
  })

  assert.equal(editor200.slideSize.width, Math.round(editor100.slideSize.fitWidth * 2))
  assert.equal(editor200.slideSize.height, Math.round(editor100.slideSize.fitHeight * 2))
  assert.equal(editor50.slideSize.width, Math.round(editor100.slideSize.fitWidth * 0.5))
  assert.equal(editor50.slideSize.height, Math.round(editor100.slideSize.fitHeight * 0.5))

  // Window resize during fullscreen presentation recalculates fitted dimensions at scale = 1.
  const resizedPresenting100 = computePresentationStageLayout({
    viewportWidth: 1920,
    viewportHeight: 1080,
    aspectRatio,
    isPresenting: true,
    zoom: 100,
  })
  const resizedPresenting200 = computePresentationStageLayout({
    viewportWidth: 1920,
    viewportHeight: 1080,
    aspectRatio,
    isPresenting: true,
    zoom: 200,
  })
  assert.deepEqual(resizedPresenting200, resizedPresenting100)
  assert.ok(resizedPresenting200.slideSize.width > presenting200.slideSize.width)
  assert.ok(resizedPresenting200.slideSize.height > presenting200.slideSize.height)
}

runPresentationStageLayoutTests()
console.log('Presentation stage layout: fullscreen scale=1 and editor zoom restoration passed')
