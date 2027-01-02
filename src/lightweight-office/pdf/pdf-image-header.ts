import { PNG_SIGNATURE, type PdfImageAnnotationRecord } from './mupdf-protocol'

// 图片字节/像素上限的唯一出处在 worker/wae-limits（worker 侧 WAE 校验与 UI 预检必须一致），
// 这里仅 re-export 以兼容既有从本模块引入的调用方。
export { MAX_IMAGE_BYTES, MAX_IMAGE_PIXELS } from './worker/wae-limits'

export function detectImageMime(bytes: Uint8Array): PdfImageAnnotationRecord['mimeType'] | null {
  if (
    bytes.length >= PNG_SIGNATURE.length
    && PNG_SIGNATURE.every((byte, index) => bytes[index] === byte)
  ) return 'image/png'
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return 'image/jpeg'
  }
  if (
    bytes.length >= 12
    && String.fromCharCode(...bytes.subarray(0, 4)) === 'RIFF'
    && String.fromCharCode(...bytes.subarray(8, 12)) === 'WEBP'
  ) return 'image/webp'
  return null
}

/**
 * Parse the EXIF Orientation tag (0x0112) from a JPEG APP1 segment payload.
 * Supports both little-endian ("II") and big-endian ("MM") TIFF headers.
 * Returns a value in 1..8, or null when the segment is not EXIF, malformed, or lacks the tag.
 */
function readJpegExifOrientation(
  bytes: Uint8Array,
  segmentStart: number,
  segmentLength: number,
): number | null {
  const segmentEnd = segmentStart + segmentLength
  if (segmentStart < 0 || segmentLength < 14 || segmentEnd > bytes.length) return null
  if (
    bytes[segmentStart] !== 0x45
    || bytes[segmentStart + 1] !== 0x78
    || bytes[segmentStart + 2] !== 0x69
    || bytes[segmentStart + 3] !== 0x66
    || bytes[segmentStart + 4] !== 0x00
    || bytes[segmentStart + 5] !== 0x00
  ) {
    return null
  }

  const tiffStart = segmentStart + 6
  const b0 = bytes[tiffStart]
  const b1 = bytes[tiffStart + 1]
  let littleEndian: boolean
  if (b0 === 0x49 && b1 === 0x49) {
    littleEndian = true
  } else if (b0 === 0x4d && b1 === 0x4d) {
    littleEndian = false
  } else {
    return null
  }

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  if (view.getUint16(tiffStart + 2, littleEndian) !== 0x002a) return null

  const ifd0Offset = view.getUint32(tiffStart + 4, littleEndian)
  const ifdStart = tiffStart + ifd0Offset
  if (ifd0Offset < 8 || ifdStart + 2 > segmentEnd) return null

  const entryCount = view.getUint16(ifdStart, littleEndian)
  const entriesStart = ifdStart + 2
  for (let i = 0; i < entryCount; i++) {
    const entryOffset = entriesStart + i * 12
    if (entryOffset + 12 > segmentEnd) return null
    const tag = view.getUint16(entryOffset, littleEndian)
    if (tag !== 0x0112) continue
    const type = view.getUint16(entryOffset + 2, littleEndian)
    const count = view.getUint32(entryOffset + 4, littleEndian)
    if (type !== 3 || count !== 1) return null
    const orientation = view.getUint16(entryOffset + 8, littleEndian)
    return orientation >= 1 && orientation <= 8 ? orientation : null
  }
  return null
}

/**
 * Scan a JPEG byte stream and return the EXIF Orientation tag (1..8) from the first
 * valid APP1 EXIF segment, or null if the buffer is not a JPEG or lacks an EXIF orientation.
 */
export function readJpegExifOrientationFromBytes(bytes: Uint8Array): number | null {
  if (bytes.length < 2 || bytes[0] !== 0xff || bytes[1] !== 0xd8) {
    return null
  }
  let offset = 2
  while (offset < bytes.length) {
    if (bytes[offset] !== 0xff) {
      return null
    }
    while (offset < bytes.length && bytes[offset] === 0xff) {
      offset += 1
    }
    const marker = bytes[offset++]
    if (marker === undefined || marker === 0xda || marker === 0xd9) {
      return null
    }
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      continue
    }
    if (offset + 2 > bytes.length) {
      return null
    }
    const length = (bytes[offset] << 8) | bytes[offset + 1]
    if (length < 2 || offset + length > bytes.length) {
      return null
    }
    if (marker === 0xe1) {
      const orientation = readJpegExifOrientation(bytes, offset + 2, length - 2)
      if (orientation !== null) {
        return orientation
      }
    }
    offset += length
  }
  return null
}

/**
 * Read pixel dimensions straight from the image header without decoding pixels.
 * Lets callers reject decompression-bomb-sized images before the expensive
 * createImageBitmap decode ever runs. Returns null when the header cannot be parsed.
 */
export function readImageHeaderDimensions(
  bytes: Uint8Array,
  mimeType: string,
): { width: number; height: number } | null {
  if (mimeType === 'image/png') {
    // 8-byte signature | 4-byte length | "IHDR" | 4-byte width (BE) | 4-byte height (BE)
    if (bytes.length < 24) return null
    if (bytes[12] !== 0x49 || bytes[13] !== 0x48 || bytes[14] !== 0x44 || bytes[15] !== 0x52) return null
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    return { width: view.getUint32(16), height: view.getUint32(20) }
  }
  if (mimeType === 'image/jpeg') {
    let offset = 2 // skip SOI
    let exifOrientation: number | null = null
    while (offset < bytes.length) {
      if (bytes[offset] !== 0xff) return null
      while (bytes[offset] === 0xff) offset++
      const marker = bytes[offset++]
      if (marker === undefined || marker === 0xda || marker === 0xd9) return null
      if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue
      if (offset + 2 > bytes.length) return null
      const length = (bytes[offset] << 8) | bytes[offset + 1]
      if (length < 2 || offset + length > bytes.length) return null
      if (marker === 0xe1 && exifOrientation === null) {
        exifOrientation = readJpegExifOrientation(bytes, offset + 2, length - 2)
      }
      if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
        if (length < 7) return null
        const height = (bytes[offset + 3] << 8) | bytes[offset + 4]
        const width = (bytes[offset + 5] << 8) | bytes[offset + 6]
        return exifOrientation !== null && exifOrientation >= 5 && exifOrientation <= 8
          ? { width: height, height: width }
          : { width, height }
      }
      offset += length
    }
    return null
  }
  if (mimeType === 'image/webp') {
    if (
      bytes.length < 20
      || bytes[0] !== 0x52 || bytes[1] !== 0x49 || bytes[2] !== 0x46 || bytes[3] !== 0x46
      || bytes[8] !== 0x57 || bytes[9] !== 0x45 || bytes[10] !== 0x42 || bytes[11] !== 0x50
    ) return null
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    let offset = 12
    while (offset + 8 <= bytes.length) {
      const fourcc = String.fromCharCode(
        bytes[offset],
        bytes[offset + 1],
        bytes[offset + 2],
        bytes[offset + 3],
      )
      const chunkSize = view.getUint32(offset + 4, true)
      const dataStart = offset + 8
      if (chunkSize > bytes.length - dataStart) return null
      if (fourcc === 'VP8X') {
        if (bytes.length - dataStart < 10 || (chunkSize > 0 && chunkSize < 10)) return null
        const width = 1 + bytes[dataStart + 4] + (bytes[dataStart + 5] << 8) + (bytes[dataStart + 6] << 16)
        const height = 1 + bytes[dataStart + 7] + (bytes[dataStart + 8] << 8) + (bytes[dataStart + 9] << 16)
        return { width, height }
      }
      if (fourcc === 'VP8L') {
        if (bytes.length - dataStart < 5 || (chunkSize > 0 && chunkSize < 5) || bytes[dataStart] !== 0x2f) return null
        const b1 = bytes[dataStart + 1]
        const b2 = bytes[dataStart + 2]
        const b3 = bytes[dataStart + 3]
        const b4 = bytes[dataStart + 4]
        const width = 1 + (((b2 & 0x3f) << 8) | b1)
        const height = 1 + (((b4 & 0x0f) << 10) | (b3 << 2) | ((b2 & 0xc0) >> 6))
        return { width, height }
      }
      if (fourcc === 'VP8 ') {
        if (
          bytes.length - dataStart < 10
          || (chunkSize > 0 && chunkSize < 10)
          || (bytes[dataStart] & 1) !== 0
          || bytes[dataStart + 3] !== 0x9d
          || bytes[dataStart + 4] !== 0x01
          || bytes[dataStart + 5] !== 0x2a
        ) return null
        const width = bytes[dataStart + 6] | ((bytes[dataStart + 7] & 0x3f) << 8)
        const height = bytes[dataStart + 8] | ((bytes[dataStart + 9] & 0x3f) << 8)
        return { width, height }
      }
      const paddedChunkSize = chunkSize + (chunkSize & 1)
      if (paddedChunkSize > bytes.length - dataStart) return null
      offset = dataStart + paddedChunkSize
    }
    return null
  }
  return null
}

const SUPPORTED_HEADER_IMAGE_MIMES = new Set(['image/png', 'image/jpeg', 'image/webp'])

export async function readImageDimensions(data: ArrayBuffer, mimeType: string): Promise<{ width: number; height: number }> {
  // Prefer cheap header parsing so oversized images are rejected before decoding.
  const header = readImageHeaderDimensions(new Uint8Array(data), mimeType)
  if (header && header.width > 0 && header.height > 0) return header
  if (SUPPORTED_HEADER_IMAGE_MIMES.has(mimeType)) {
    throw new Error(`Could not read valid image dimensions from ${mimeType} header`)
  }
  const blob = new Blob([data], { type: mimeType })
  if (typeof createImageBitmap === 'function') {
    const bitmap = await createImageBitmap(blob)
    try {
      return { width: bitmap.width, height: bitmap.height }
    } finally {
      bitmap.close()
    }
  }
  const url = URL.createObjectURL(blob)
  try {
    return await new Promise((resolve, reject) => {
      const image = new Image()
      image.onload = () => resolve({ width: image.naturalWidth, height: image.naturalHeight })
      image.onerror = () => reject(new Error('Could not decode the image'))
      image.src = url
    })
  } finally {
    URL.revokeObjectURL(url)
  }
}
