import type { LanguageCode } from '@/lib/i18n'
import { detectImageMime, MAX_IMAGE_BYTES, MAX_IMAGE_PIXELS, readImageDimensions, readJpegExifOrientationFromBytes } from './pdf-image-header'
import { normalizePdfRect, pdfViewToCanonicalRect } from './pdf-coordinates'
import { pdfMessage } from './pdf-messages'
import { isPdfImageMimeType, type PdfImageAnnotationRecord, type PdfRotation } from './mupdf-protocol'

interface ImageTarget {
  pageIndex: number
  width: number
  height: number
  rotation: PdfRotation
}

async function transcodeWebpToPng(data: ArrayBuffer): Promise<ArrayBuffer> {
  if (typeof createImageBitmap !== 'function' || typeof document === 'undefined') return data
  const bitmap = await createImageBitmap(new Blob([data], { type: 'image/webp' }))
  let canvas: HTMLCanvasElement | null = null
  try {
    canvas = document.createElement('canvas')
    canvas.width = bitmap.width
    canvas.height = bitmap.height
    const ctx = canvas.getContext('2d')
    if (!ctx) throw new Error('Could not convert the WebP image to PNG')
    ctx.drawImage(bitmap, 0, 0)
    const pngBlob = await new Promise<Blob | null>((resolve) => canvas!.toBlob(resolve, 'image/png'))
    if (!pngBlob) throw new Error('Could not encode the WebP image as PNG')
    return await pngBlob.arrayBuffer()
  } finally {
    if (canvas) {
      canvas.width = 0
      canvas.height = 0
    }
    bitmap.close()
  }
}

/**
 * Bake non-upright JPEG EXIF orientation (2..8) into upright pixels without EXIF orientation tags.
 * PDF /DCTDecode streams ignore JPEG EXIF orientation, so raw pixels must match display orientation.
 * Requires a browser DOM environment (createImageBitmap + HTMLCanvasElement); in headless Node
 * runtimes without DOM globals, returns the input bytes unchanged so header-only tests remain runnable.
 */
async function normalizeJpegExifOrientation(data: ArrayBuffer, orientation: number): Promise<ArrayBuffer> {
  if (orientation < 2 || orientation > 8) return data
  if (typeof createImageBitmap !== 'function' || typeof document === 'undefined') return data
  const bitmap = await createImageBitmap(
    new Blob([data], { type: 'image/jpeg' }),
    { imageOrientation: 'from-image' },
  )
  let canvas: HTMLCanvasElement | null = null
  try {
    canvas = document.createElement('canvas')
    canvas.width = bitmap.width
    canvas.height = bitmap.height
    const ctx = canvas.getContext('2d')
    if (!ctx) throw new Error('Could not normalize the JPEG image orientation')
    ctx.drawImage(bitmap, 0, 0)
    const encodeJpeg = async (quality: number): Promise<ArrayBuffer> => {
      const jpegBlob = await new Promise<Blob | null>((resolve) => canvas!.toBlob(resolve, 'image/jpeg', quality))
      if (!jpegBlob) throw new Error('Could not encode the normalized JPEG image')
      return await jpegBlob.arrayBuffer()
    }
    let normalized = await encodeJpeg(0.92)
    if (normalized.byteLength > MAX_IMAGE_BYTES) {
      normalized = await encodeJpeg(0.85)
    }
    return normalized
  } finally {
    if (canvas) {
      canvas.width = 0
      canvas.height = 0
    }
    bitmap.close()
  }
}

export interface PreparedPdfImageBytes {
  data: ArrayBuffer
  mimeType: PdfImageAnnotationRecord['mimeType']
  width: number
  height: number
}

/** Validate, read, and normalize (WebP -> PNG, EXIF-rotated JPEG -> upright JPEG) an image file without computing placement geometry. */
export async function preparePdfImageBytes(
  file: File,
  language: LanguageCode,
  isCurrent: () => boolean,
): Promise<PreparedPdfImageBytes | null> {
  if (file.size <= 0 || file.size > MAX_IMAGE_BYTES) throw new Error(pdfMessage(language, 'imageTooLarge'))
  const mime = file.type
  if (!isPdfImageMimeType(mime)) throw new Error(pdfMessage(language, 'invalidImage'))
  const rawData = await file.arrayBuffer()
  if (!isCurrent()) return null
  if (detectImageMime(new Uint8Array(rawData)) !== mime) throw new Error(pdfMessage(language, 'invalidImage'))
  const dimensions = await readImageDimensions(rawData, mime)
  if (!isCurrent()) return null
  if (dimensions.width <= 0 || dimensions.height <= 0 || dimensions.width * dimensions.height > MAX_IMAGE_PIXELS) {
    throw new Error(pdfMessage(language, 'imageTooLarge'))
  }
  // MuPDF WASM is compiled without libwebp; transcode validated WebP images to lossless PNG before embedding.
  let data = rawData
  let outputMime: PdfImageAnnotationRecord['mimeType'] = mime
  if (mime === 'image/webp') {
    data = await transcodeWebpToPng(rawData)
    if (!isCurrent()) return null
    if (data.byteLength <= 0 || data.byteLength > MAX_IMAGE_BYTES) throw new Error(pdfMessage(language, 'imageTooLarge'))
    if (detectImageMime(new Uint8Array(data)) === 'image/png') outputMime = 'image/png'
  } else if (mime === 'image/jpeg') {
    const orientation = readJpegExifOrientationFromBytes(new Uint8Array(rawData))
    if (orientation !== null && orientation !== 1) {
      data = await normalizeJpegExifOrientation(rawData, orientation)
      if (!isCurrent()) return null
      if (data.byteLength <= 0 || data.byteLength > MAX_IMAGE_BYTES) throw new Error(pdfMessage(language, 'imageTooLarge'))
      if (detectImageMime(new Uint8Array(data)) !== 'image/jpeg') throw new Error(pdfMessage(language, 'invalidImage'))
    }
  }
  return {
    data,
    mimeType: outputMime,
    width: dimensions.width,
    height: dimensions.height,
  }
}

/** Reading/decoding is asynchronous. The caller supplies the identity of the worker which received the file. */
export async function preparePdfImage(file: File, language: LanguageCode, target: ImageTarget, isCurrent: () => boolean) {
  const prepared = await preparePdfImageBytes(file, language, isCurrent)
  if (!prepared) return null
  const swapped = target.rotation === 90 || target.rotation === 270
  const canonicalWidth = Math.max(swapped ? target.height : target.width, 1)
  const canonicalHeight = Math.max(swapped ? target.width : target.height, 1)
  const aspect = prepared.height / prepared.width
  let boxW = Math.min(0.6, Math.max(0.08, prepared.width / canonicalWidth))
  let boxH = boxW * canonicalWidth * aspect / canonicalHeight
  if (boxH > 0.8) {
    boxH = 0.8
    boxW = Math.min(0.6, Math.max(0.04, boxH * canonicalHeight / (aspect * canonicalWidth)))
  } else if (boxH < 0.04) {
    boxH = 0.04
  }
  const viewWidth = swapped ? boxH : boxW
  const viewHeight = swapped ? boxW : boxH
  const viewRect = normalizePdfRect({ x: (1 - viewWidth) / 2, y: 0.06, width: viewWidth, height: viewHeight })
  const record: PdfImageAnnotationRecord = {
    id: crypto.randomUUID(), type: 'image', pageIndex: target.pageIndex, mimeType: prepared.mimeType,
    rect: pdfViewToCanonicalRect(viewRect, target.rotation),
  }
  return { data: prepared.data, record }
}
