import type { LanguageCode } from '@/lib/i18n'
import { detectImageMime, MAX_IMAGE_BYTES, MAX_IMAGE_PIXELS, readImageDimensions } from './pdf-image-header'
import { normalizePdfRect, pdfViewToCanonicalRect } from './pdf-coordinates'
import { pdfMessage } from './pdf-messages'
import type { PdfImageAnnotationRecord, PdfRotation } from './mupdf-protocol'

interface ImageTarget {
  pageIndex: number
  width: number
  height: number
  rotation: PdfRotation
}

function normalizeRotation(rotation: number): PdfRotation {
  const normalized = ((Math.trunc(rotation) % 360) + 360) % 360
  return normalized === 90 || normalized === 180 || normalized === 270 ? normalized : 0
}

async function transformImageForPdf(
  data: ArrayBuffer,
  sourceMime: PdfImageAnnotationRecord['mimeType'],
  cwDegrees: PdfRotation,
  language: LanguageCode,
): Promise<{ data: ArrayBuffer; mimeType: PdfImageAnnotationRecord['mimeType'] }> {
  if (typeof createImageBitmap !== 'function' || typeof document === 'undefined') {
    return { data, mimeType: sourceMime }
  }
  const targetMime: PdfImageAnnotationRecord['mimeType'] = sourceMime === 'image/jpeg'
    ? 'image/jpeg'
    : 'image/png'
  const bitmap = await createImageBitmap(new Blob([data], { type: sourceMime }))
  try {
    const swapped = cwDegrees === 90 || cwDegrees === 270
    const outWidth = swapped ? bitmap.height : bitmap.width
    const outHeight = swapped ? bitmap.width : bitmap.height
    if (outWidth <= 0 || outHeight <= 0 || outWidth * outHeight > MAX_IMAGE_PIXELS) {
      throw new Error(pdfMessage(language, 'imageTooLarge'))
    }
    const canvas = document.createElement('canvas')
    canvas.width = outWidth
    canvas.height = outHeight
    const ctx = canvas.getContext('2d')
    if (!ctx) throw new Error('Could not transform the image for PDF embedding')
    if (cwDegrees === 90) {
      ctx.translate(outWidth, 0)
      ctx.rotate(Math.PI / 2)
    } else if (cwDegrees === 180) {
      ctx.translate(outWidth, outHeight)
      ctx.rotate(Math.PI)
    } else if (cwDegrees === 270) {
      ctx.translate(0, outHeight)
      ctx.rotate(-Math.PI / 2)
    }
    ctx.drawImage(bitmap, 0, 0)
    const encodedBlob = await new Promise<Blob | null>((resolve) => (
      targetMime === 'image/jpeg'
        ? canvas.toBlob(resolve, targetMime, 0.95)
        : canvas.toBlob(resolve, targetMime)
    ))
    if (!encodedBlob) throw new Error('Could not encode the transformed image')
    const encoded = await encodedBlob.arrayBuffer()
    if (encoded.byteLength <= 0 || encoded.byteLength > MAX_IMAGE_BYTES) {
      throw new Error(pdfMessage(language, 'imageTooLarge'))
    }
    const detected = detectImageMime(new Uint8Array(encoded))
    if (!detected) throw new Error(pdfMessage(language, 'invalidImage'))
    return { data: encoded, mimeType: detected }
  } finally {
    bitmap.close()
  }
}

/** Reading/decoding is asynchronous. The caller supplies the identity of the worker which received the file. */
export async function preparePdfImage(file: File, language: LanguageCode, target: ImageTarget, isCurrent: () => boolean) {
  if (file.size <= 0 || file.size > MAX_IMAGE_BYTES) throw new Error(pdfMessage(language, 'imageTooLarge'))
  const mime = file.type
  if (mime !== 'image/png' && mime !== 'image/jpeg' && mime !== 'image/webp') throw new Error(pdfMessage(language, 'invalidImage'))
  const rawData = await file.arrayBuffer()
  if (!isCurrent()) return null
  if (detectImageMime(new Uint8Array(rawData)) !== mime) throw new Error(pdfMessage(language, 'invalidImage'))
  const dimensions = await readImageDimensions(rawData, mime)
  if (!isCurrent()) return null
  if (dimensions.width <= 0 || dimensions.height <= 0 || dimensions.width * dimensions.height > MAX_IMAGE_PIXELS) {
    throw new Error(pdfMessage(language, 'imageTooLarge'))
  }
  const viewRotation = normalizeRotation(target.rotation)
  const counterRotate = ((360 - viewRotation) % 360) as PdfRotation
  // MuPDF WASM is compiled without libwebp; transcode validated WebP images to lossless PNG
  // and counter-rotate view-rotated imports so the canonical bitmap matches pdfViewToCanonicalRect.
  let data = rawData
  let outputMime: PdfImageAnnotationRecord['mimeType'] = mime
  if (mime === 'image/webp' || counterRotate !== 0) {
    const transformed = await transformImageForPdf(rawData, mime, counterRotate, language)
    if (!isCurrent()) return null
    data = transformed.data
    outputMime = transformed.mimeType
  }
  const aspect = dimensions.height / dimensions.width
  let width = Math.min(0.6, Math.max(0.08, dimensions.width / target.width))
  let height = width * target.width * aspect / target.height
  if (height > 0.8) {
    height = 0.8
    width = Math.min(0.6, Math.max(0.04, height * target.height / (aspect * target.width)))
  } else if (height < 0.04) {
    height = 0.04
  }
  const viewRect = normalizePdfRect({ x: (1 - width) / 2, y: 0.06, width, height })
  const record: PdfImageAnnotationRecord = {
    id: crypto.randomUUID(), type: 'image', pageIndex: target.pageIndex, mimeType: outputMime,
    rect: pdfViewToCanonicalRect(viewRect, viewRotation),
  }
  return { data, record }
}
