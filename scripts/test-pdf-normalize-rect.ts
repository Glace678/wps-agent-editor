import assert from 'node:assert/strict'
import { denormalizeNoRotateRect, denormalizeRect, normalizeRect } from '../src/lightweight-office/pdf/mupdf-geometry'

type GeometryPage = Parameters<typeof normalizeRect>[0]
type PdfBox = [number, number, number, number]

const CROP_BOX: PdfBox = [50, 100, 550, 700] // width = 500, height = 600
const EPSILON = 1e-9

function makePage(bounds: PdfBox, rotation = 0): GeometryPage {
  return {
    getBounds(box?: string): PdfBox {
      assert.equal(box, 'CropBox')
      return bounds
    },
    getObject() {
      return {
        getInheritable(key: string) {
          assert.equal(key, 'Rotate')
          return {
            isNumber: () => true,
            asNumber: () => rotation,
            destroy() {},
          }
        },
        destroy() {},
      }
    },
  } as unknown as GeometryPage
}

function assertClose(actual: number, expected: number, label: string): void {
  assert.ok(
    Math.abs(actual - expected) <= EPSILON,
    `${label}: expected ${expected}, got ${actual}`,
  )
}

function assertBoxClose(actual: PdfBox, expected: PdfBox, label: string): void {
  for (let i = 0; i < 4; i++) {
    assertClose(actual[i], expected[i], `${label}[${i}]`)
  }
}

const page = makePage(CROP_BOX)

// 1. Right-overflow: [400, 100, 560, 150] clips to [400, 100, 550, 150] instead of shifting 10pt left.
{
  const normalized = normalizeRect(page, [400, 100, 560, 150])
  assertClose(normalized.x, 0.7, 'right-overflow x')
  assertClose(normalized.y, 0, 'right-overflow y')
  assertClose(normalized.width, 0.3, 'right-overflow width')
  assertClose(normalized.height, 50 / 600, 'right-overflow height')
  assert.ok(normalized.x + normalized.width <= 1 + EPSILON, 'right-overflow x + width <= 1')
  assertBoxClose(denormalizeRect(page, normalized), [400, 100, 550, 150], 'right-overflow round-trip')
}

// 2. Left-overflow: [10, 100, 110, 150] clips to [50, 100, 110, 150] instead of widening 40pt right.
{
  const normalized = normalizeRect(page, [10, 100, 110, 150])
  assertClose(normalized.x, 0, 'left-overflow x')
  assertClose(normalized.y, 0, 'left-overflow y')
  assertClose(normalized.width, 0.12, 'left-overflow width')
  assertClose(normalized.height, 50 / 600, 'left-overflow height')
  assertBoxClose(denormalizeRect(page, normalized), [50, 100, 110, 150], 'left-overflow round-trip')
}

// 3. Top-overflow: [100, 40, 200, 160] clips to [100, 100, 200, 160].
{
  const normalized = normalizeRect(page, [100, 40, 200, 160])
  assertClose(normalized.x, 0.1, 'top-overflow x')
  assertClose(normalized.y, 0, 'top-overflow y')
  assertClose(normalized.width, 0.2, 'top-overflow width')
  assertClose(normalized.height, 0.1, 'top-overflow height')
  assertBoxClose(denormalizeRect(page, normalized), [100, 100, 200, 160], 'top-overflow round-trip')
}

// 4. Bottom-overflow: [100, 640, 200, 760] clips to [100, 640, 200, 700].
{
  const normalized = normalizeRect(page, [100, 640, 200, 760])
  assertClose(normalized.x, 0.1, 'bottom-overflow x')
  assertClose(normalized.y, 0.9, 'bottom-overflow y')
  assertClose(normalized.width, 0.2, 'bottom-overflow width')
  assertClose(normalized.height, 0.1, 'bottom-overflow height')
  assert.ok(normalized.y + normalized.height <= 1 + EPSILON, 'bottom-overflow y + height <= 1')
  assertBoxClose(denormalizeRect(page, normalized), [100, 640, 200, 700], 'bottom-overflow round-trip')
}

// 5. Both-sides overflow clips cleanly to the full CropBox.
{
  const normalized = normalizeRect(page, [0, 0, 600, 800])
  assertClose(normalized.x, 0, 'full-overflow x')
  assertClose(normalized.y, 0, 'full-overflow y')
  assertClose(normalized.width, 1, 'full-overflow width')
  assertClose(normalized.height, 1, 'full-overflow height')
  assertBoxClose(denormalizeRect(page, normalized), CROP_BOX, 'full-overflow round-trip')
}

// 6. Completely out-of-bounds rectangles collapse to zero width or height within [0, 1].
for (const [label, rect, expected] of [
  ['far-left', [-100, 200, 10, 320] as PdfBox, { x: 0, y: 100 / 600, width: 0, height: 120 / 600 }],
  ['far-right', [600, 200, 700, 320] as PdfBox, { x: 1, y: 100 / 600, width: 0, height: 120 / 600 }],
  ['far-top', [100, 10, 200, 50] as PdfBox, { x: 0.1, y: 0, width: 0.2, height: 0 }],
  ['far-bottom', [100, 750, 200, 850] as PdfBox, { x: 0.1, y: 1, width: 0.2, height: 0 }],
] as const) {
  const normalized = normalizeRect(page, rect)
  assertClose(normalized.x, expected.x, `${label} x`)
  assertClose(normalized.y, expected.y, `${label} y`)
  assertClose(normalized.width, expected.width, `${label} width`)
  assertClose(normalized.height, expected.height, `${label} height`)
  assert.ok(normalized.x + normalized.width <= 1 + EPSILON, `${label} x + width <= 1`)
  assert.ok(normalized.y + normalized.height <= 1 + EPSILON, `${label} y + height <= 1`)
}

// 7. Inverted input rects normalize min/max endpoints before clamping.
{
  const invertedInBounds = normalizeRect(page, [300, 350, 100, 200])
  assertClose(invertedInBounds.x, 0.1, 'inverted in-bounds x')
  assertClose(invertedInBounds.y, 100 / 600, 'inverted in-bounds y')
  assertClose(invertedInBounds.width, 0.4, 'inverted in-bounds width')
  assertClose(invertedInBounds.height, 150 / 600, 'inverted in-bounds height')
  assertBoxClose(denormalizeRect(page, invertedInBounds), [100, 200, 300, 350], 'inverted in-bounds round-trip')

  const invertedOverflow = normalizeRect(page, [560, 150, 400, 100])
  assertClose(invertedOverflow.x, 0.7, 'inverted overflow x')
  assertClose(invertedOverflow.y, 0, 'inverted overflow y')
  assertClose(invertedOverflow.width, 0.3, 'inverted overflow width')
  assertClose(invertedOverflow.height, 50 / 600, 'inverted overflow height')
  assertBoxClose(denormalizeRect(page, invertedOverflow), [400, 100, 550, 150], 'inverted overflow round-trip')
}

// 8. In-bounds identity round-trips preserve exact coordinates.
for (const [label, rect] of [
  ['interior', [100, 200, 300, 350] as PdfBox],
  ['top-left-corner', [50, 100, 150, 220] as PdfBox],
  ['bottom-right-corner', [450, 580, 550, 700] as PdfBox],
  ['full-page', [50, 100, 550, 700] as PdfBox],
] as const) {
  const normalized = normalizeRect(page, rect)
  assert.ok(normalized.x >= 0 && normalized.x <= 1, `${label} x in [0, 1]`)
  assert.ok(normalized.y >= 0 && normalized.y <= 1, `${label} y in [0, 1]`)
  assert.ok(normalized.x + normalized.width <= 1 + EPSILON, `${label} x + width <= 1`)
  assert.ok(normalized.y + normalized.height <= 1 + EPSILON, `${label} y + height <= 1`)
  assertBoxClose(denormalizeRect(page, normalized), rect, `${label} identity round-trip`)
}

// 9. denormalizeNoRotateRect applies IS_NO_ROTATE upper-left anchor compensation per /Rotate angle.
{
  const target = { x: 0.3, y: 0.25, width: 0.1, height: 0.05 }
  // CROP_BOX = [50, 100, 550, 700] -> width = 500, height = 600
  // r = [200, 250, 250, 280], w = 50, h = 30
  assertBoxClose(denormalizeNoRotateRect(makePage(CROP_BOX, 0), target), [200, 250, 250, 280], 'no-rotate R0')
  assertBoxClose(denormalizeNoRotateRect(makePage(CROP_BOX, 90), target), [150, 250, 200, 280], 'no-rotate R90')
  assertBoxClose(denormalizeNoRotateRect(makePage(CROP_BOX, 180), target), [150, 220, 200, 250], 'no-rotate R180')
  assertBoxClose(denormalizeNoRotateRect(makePage(CROP_BOX, 270), target), [200, 220, 250, 250], 'no-rotate R270')
}
