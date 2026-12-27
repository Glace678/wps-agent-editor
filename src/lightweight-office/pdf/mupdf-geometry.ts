import type { PdfNormalizedRect, PdfRotation } from './mupdf-protocol'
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

export function rotationMatrix(rotation: PdfRotation, scale: number): [number, number, number, number, number, number] {
  return mupdf.Matrix.concat(mupdf.Matrix.rotate(rotation), mupdf.Matrix.scale(scale, scale))
}
