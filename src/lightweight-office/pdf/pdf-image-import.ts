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

/** Reading/decoding is asynchronous. The caller supplies the identity of the worker which received the file. */
export async function preparePdfImage(file: File, language: LanguageCode, target: ImageTarget, isCurrent: () => boolean) {
  if (file.size <= 0 || file.size > MAX_IMAGE_BYTES) throw new Error(pdfMessage(language, 'imageTooLarge'))
  const mime = file.type
  if (mime !== 'image/png' && mime !== 'image/jpeg' && mime !== 'image/webp') throw new Error(pdfMessage(language, 'invalidImage'))
  const data = await file.arrayBuffer()
  if (!isCurrent()) return null
  if (detectImageMime(new Uint8Array(data)) !== mime) throw new Error(pdfMessage(language, 'invalidImage'))
  const dimensions = await readImageDimensions(data, mime)
  if (!isCurrent()) return null
  if (dimensions.width <= 0 || dimensions.height <= 0 || dimensions.width * dimensions.height > MAX_IMAGE_PIXELS) {
    throw new Error(pdfMessage(language, 'imageTooLarge'))
  }
  const width = Math.min(0.6, Math.max(0.08, dimensions.width / target.width))
  const height = Math.min(0.8, Math.max(0.04, width * target.width * (dimensions.height / dimensions.width) / target.height))
  const viewRect = normalizePdfRect({ x: (1 - width) / 2, y: 0.06, width, height })
  const record: PdfImageAnnotationRecord = {
    id: crypto.randomUUID(), type: 'image', pageIndex: target.pageIndex, mimeType: mime,
    rect: pdfViewToCanonicalRect(viewRect, target.rotation),
  }
  return { data, record }
}
