import type { PdfNormalizedRect, PdfRotation } from './mupdf-protocol'
import { PdfWorkerError, mupdf } from './mupdf-engine'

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
  const x = (rect[0] - bounds[0]) / pageWidth
  const y = (rect[1] - bounds[1]) / pageHeight
  const width = (rect[2] - rect[0]) / pageWidth
  const height = (rect[3] - rect[1]) / pageHeight
  return {
    x: Math.min(Math.max(x, 0), 1),
    y: Math.min(Math.max(y, 0), 1),
    width: Math.min(Math.max(width, 0), 1),
    height: Math.min(Math.max(height, 0), 1),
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
