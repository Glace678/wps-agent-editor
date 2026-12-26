import assert from 'node:assert/strict'
import { pdfCanonicalToViewRect, pdfViewSize } from '../src/lightweight-office/pdf/pdf-coordinates'
import { preparePdfImage } from '../src/lightweight-office/pdf/pdf-image-import'
import type { PdfRotation } from '../src/lightweight-office/pdf/mupdf-protocol'

const EPSILON = 1e-6
const ROTATIONS: readonly PdfRotation[] = [0, 90, 180, 270]
const CANONICAL_PAGE = { width: 600, height: 800 }

function makePngFile(width: number, height: number, name = 'fixture.png'): File {
  const bytes = new Uint8Array(24)
  // PNG signature + 13-byte IHDR chunk header
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52], 0)
  const view = new DataView(bytes.buffer)
  view.setUint32(16, width)
  view.setUint32(20, height)
  return new File([bytes], name, { type: 'image/png' })
}

function assertClose(actual: number, expected: number, label: string): void {
  assert.ok(
    Math.abs(actual - expected) <= EPSILON,
    `${label}: expected ${expected}, got ${actual}`,
  )
}

function assertUnitRect(rect: { x: number; y: number; width: number; height: number }, label: string): void {
  assert.ok(rect.x >= -EPSILON && rect.x <= 1 + EPSILON, `${label}: x out of [0, 1]: ${rect.x}`)
  assert.ok(rect.y >= -EPSILON && rect.y <= 1 + EPSILON, `${label}: y out of [0, 1]: ${rect.y}`)
  assert.ok(rect.width > 0 && rect.width <= 1 + EPSILON, `${label}: width out of (0, 1]: ${rect.width}`)
  assert.ok(rect.height > 0 && rect.height <= 1 + EPSILON, `${label}: height out of (0, 1]: ${rect.height}`)
  assert.ok(rect.x + rect.width <= 1 + EPSILON, `${label}: x + width > 1: ${rect.x + rect.width}`)
  assert.ok(rect.y + rect.height <= 1 + EPSILON, `${label}: y + height > 1: ${rect.y + rect.height}`)
}

async function verifyRotationInvariance(
  label: string,
  imgWidth: number,
  imgHeight: number,
  checkAspect: boolean,
): Promise<void> {
  const baseline = await preparePdfImage(
    makePngFile(imgWidth, imgHeight, `${label}-0.png`),
    'en',
    { pageIndex: 0, width: CANONICAL_PAGE.width, height: CANONICAL_PAGE.height, rotation: 0 },
    () => true,
  )
  assert.ok(baseline, `${label}: baseline preparation returned null`)

  const expectedPixelAspect = imgWidth / imgHeight

  for (const rotation of ROTATIONS) {
    const viewSize = pdfViewSize(CANONICAL_PAGE, rotation)
    const result = await preparePdfImage(
      makePngFile(imgWidth, imgHeight, `${label}-${rotation}.png`),
      'en',
      { pageIndex: 0, width: viewSize.width, height: viewSize.height, rotation },
      () => true,
    )
    assert.ok(result, `${label} (rot=${rotation}): preparation returned null`)

    const canonicalRect = result.record.rect
    assertUnitRect(canonicalRect, `${label} (rot=${rotation}) canonical`)

    // Canonical width/height must be invariant across all viewer rotations.
    assertClose(canonicalRect.width, baseline.record.rect.width, `${label} (rot=${rotation}) canonical width`)
    assertClose(canonicalRect.height, baseline.record.rect.height, `${label} (rot=${rotation}) canonical height`)

    if (checkAspect) {
      const physicalW = canonicalRect.width * CANONICAL_PAGE.width
      const physicalH = canonicalRect.height * CANONICAL_PAGE.height
      assertClose(physicalW / physicalH, expectedPixelAspect, `${label} (rot=${rotation}) physical aspect ratio`)
    }

    // In view space, the image should remain centered horizontally and placed near the top (y = 0.06).
    const viewRect = pdfCanonicalToViewRect(canonicalRect, rotation)
    assertUnitRect(viewRect, `${label} (rot=${rotation}) view`)
    assertClose(viewRect.x, (1 - viewRect.width) / 2, `${label} (rot=${rotation}) view horizontal centering`)
    assertClose(viewRect.y, 0.06, `${label} (rot=${rotation}) view top offset`)
  }
}

async function main(): Promise<void> {
  // 1. Wide 400x100 image (4:1 aspect ratio) on a 600x800 page — matches CHECK 3 Mode B regression case.
  await verifyRotationInvariance('wide-400x100', 400, 100, true)

  // 2. Smaller wide image (200x50) that does not hit the 0.6 max width clamp.
  await verifyRotationInvariance('wide-200x50', 200, 50, true)

  // 3. Tall 100x400 image (1:4 aspect ratio).
  await verifyRotationInvariance('tall-100x400', 100, 400, true)

  // 4. Very tall image (200x2000) that triggers boxH > 0.8 clamping and proportional width scaling.
  await verifyRotationInvariance('very-tall-200x2000', 200, 2000, true)

  // 5. Very thin panoramic image (2000x10) that triggers boxH < 0.04 minimum height clamping.
  await verifyRotationInvariance('panoramic-2000x10', 2000, 10, false)

  // 6. Guard against zero/negative target dimensions (no NaN or Infinity).
  for (const rotation of ROTATIONS) {
    const guarded = await preparePdfImage(
      makePngFile(400, 100, `guarded-${rotation}.png`),
      'en',
      { pageIndex: 0, width: 0, height: -10, rotation },
      () => true,
    )
    assert.ok(guarded, `guarded (rot=${rotation}): preparation returned null`)
    assert.ok(Number.isFinite(guarded.record.rect.x), `guarded (rot=${rotation}) x is finite`)
    assert.ok(Number.isFinite(guarded.record.rect.y), `guarded (rot=${rotation}) y is finite`)
    assert.ok(Number.isFinite(guarded.record.rect.width), `guarded (rot=${rotation}) width is finite`)
    assert.ok(Number.isFinite(guarded.record.rect.height), `guarded (rot=${rotation}) height is finite`)
    assertUnitRect(guarded.record.rect, `guarded (rot=${rotation}) canonical`)
  }

  console.log('test-pdf-rotated-image-import: all rotation and aspect ratio checks passed')
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
