import type { PdfNormalizedQuad, PdfNormalizedRect, PdfRotation } from './mupdf-protocol'
import { withPdfHandles } from './worker/handles'
import { PdfWorkerError, mupdf } from './mupdf-engine'

export function normalizePdfRotation(value: number): PdfRotation {
  if (!Number.isFinite(value)) return 0
  const normalized = ((Math.round(value / 90) * 90) % 360 + 360) % 360
  if (normalized === 90 || normalized === 180 || normalized === 270) return normalized
  return 0
}

export function getPageRotation(page: InstanceType<typeof mupdf.PDFPage>): PdfRotation {
  return withPdfHandles((own) => {
    const rotateObj = own(own(page.getObject()).getInheritable('Rotate'))
    const rawRotate = rotateObj.isNumber() ? rotateObj.asNumber() : 0
    return normalizePdfRotation(rawRotate)
  })
}

export function pageBounds(page: InstanceType<typeof mupdf.PDFPage>): [number, number, number, number] {
  const bounds = page.getBounds('CropBox')
  const width = bounds[2] - bounds[0]
  const height = bounds[3] - bounds[1]
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
    throw new PdfWorkerError('invalid-page', 'The PDF page has an invalid CropBox')
  }
  return bounds
}

export function normalizeRect(
  page: InstanceType<typeof mupdf.PDFPage>,
  rect: [number, number, number, number],
): PdfNormalizedRect {
  const bounds = pageBounds(page)
  const pageWidth = bounds[2] - bounds[0]
  const pageHeight = bounds[3] - bounds[1]
  const rawX0 = (Math.min(rect[0], rect[2]) - bounds[0]) / pageWidth
  const rawY0 = (Math.min(rect[1], rect[3]) - bounds[1]) / pageHeight
  const rawX1 = (Math.max(rect[0], rect[2]) - bounds[0]) / pageWidth
  const rawY1 = (Math.max(rect[1], rect[3]) - bounds[1]) / pageHeight
  const x0 = Math.min(Math.max(rawX0, 0), 1)
  const y0 = Math.min(Math.max(rawY0, 0), 1)
  const x1 = Math.min(Math.max(rawX1, 0), 1)
  const y1 = Math.min(Math.max(rawY1, 0), 1)
  return {
    x: x0,
    y: y0,
    width: Math.max(0, x1 - x0),
    height: Math.max(0, y1 - y0),
  }
}

export function denormalizeRect(
  page: InstanceType<typeof mupdf.PDFPage>,
  rect: PdfNormalizedRect,
): [number, number, number, number] {
  const bounds = pageBounds(page)
  const pageWidth = bounds[2] - bounds[0]
  const pageHeight = bounds[3] - bounds[1]
  const width = Math.min(Math.max(rect.width, 0.002), 1)
  const height = Math.min(Math.max(rect.height, 0.002), 1)
  const x = Math.min(Math.max(rect.x, 0), 1 - width)
  const y = Math.min(Math.max(rect.y, 0), 1 - height)
  return [
    bounds[0] + x * pageWidth,
    bounds[1] + y * pageHeight,
    bounds[0] + (x + width) * pageWidth,
    bounds[1] + (y + height) * pageHeight,
  ]
}

export function normalizeQuad(
  page: InstanceType<typeof mupdf.PDFPage>,
  quad: readonly number[],
): PdfNormalizedQuad {
  const bounds = pageBounds(page)
  const pageWidth = bounds[2] - bounds[0]
  const pageHeight = bounds[3] - bounds[1]
  const nx = (value: number) => Math.min(Math.max((value - bounds[0]) / pageWidth, 0), 1)
  const ny = (value: number) => Math.min(Math.max((value - bounds[1]) / pageHeight, 0), 1)
  return [
    nx(quad[0] ?? 0), ny(quad[1] ?? 0),
    nx(quad[2] ?? 0), ny(quad[3] ?? 0),
    nx(quad[4] ?? 0), ny(quad[5] ?? 0),
    nx(quad[6] ?? 0), ny(quad[7] ?? 0),
  ]
}

export function denormalizeQuad(
  page: InstanceType<typeof mupdf.PDFPage>,
  quad: PdfNormalizedQuad,
): [number, number, number, number, number, number, number, number] {
  const bounds = pageBounds(page)
  const pageWidth = bounds[2] - bounds[0]
  const pageHeight = bounds[3] - bounds[1]
  const dx = (value: number) => bounds[0] + Math.min(Math.max(value, 0), 1) * pageWidth
  const dy = (value: number) => bounds[1] + Math.min(Math.max(value, 0), 1) * pageHeight
  return [
    dx(quad[0]), dy(quad[1]),
    dx(quad[2]), dy(quad[3]),
    dx(quad[4]), dy(quad[5]),
    dx(quad[6]), dy(quad[7]),
  ]
}

export function rotationMatrix(rotation: PdfRotation, scale: number): [number, number, number, number, number, number] {
  const positive = scale === 0 ? 0 : scale
  const negative = positive === 0 ? 0 : -positive
  switch (rotation) {
    case 90:
      return [0, positive, negative, 0, 0, 0]
    case 180:
      return [negative, 0, 0, negative, 0, 0]
    case 270:
      return [0, negative, positive, 0, 0, 0]
    default:
      return [positive, 0, 0, positive, 0, 0]
  }
}
