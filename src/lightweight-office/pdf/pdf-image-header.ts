import type { PdfImageAnnotationRecord } from './mupdf-protocol'

// 图片字节/像素上限的唯一出处在 worker/wae-limits（worker 侧 WAE 校验与 UI 预检必须一致），
// 这里仅 re-export 以兼容既有从本模块引入的调用方。
export { MAX_IMAGE_BYTES, MAX_IMAGE_PIXELS } from './worker/wae-limits'

export function detectImageMime(bytes: Uint8Array): PdfImageAnnotationRecord['mimeType'] | null {
  if (
    bytes.length >= 8
    && bytes[0] === 0x89
    && bytes[1] === 0x50
    && bytes[2] === 0x4e
    && bytes[3] === 0x47
    && bytes[4] === 0x0d
    && bytes[5] === 0x0a
    && bytes[6] === 0x1a
    && bytes[7] === 0x0a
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
  // Need at least 6-byte "Exif\0\0" header + 8-byte TIFF header.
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
    if (bytes.length < 16) return null
    const fourcc = String.fromCharCode(bytes[12], bytes[13], bytes[14], bytes[15])
    if (fourcc === 'VP8X') {
      if (bytes.length < 30) return null
      const width = 1 + bytes[24] + (bytes[25] << 8) + (bytes[26] << 16)
      const height = 1 + bytes[27] + (bytes[28] << 8) + (bytes[29] << 16)
      return { width, height }
    }
    if (fourcc === 'VP8L') {
      if (bytes.length < 25 || bytes[20] !== 0x2f) return null
      const b1 = bytes[21], b2 = bytes[22], b3 = bytes[23], b4 = bytes[24]
      const width = 1 + (((b2 & 0x3f) << 8) | b1)
      const height = 1 + (((b4 & 0x0f) << 10) | (b3 << 2) | ((b2 & 0xc0) >> 6))
      return { width, height }
    }
    if (fourcc === 'VP8 ') {
      if (
        bytes.length < 30
        || (bytes[20] & 1) !== 0
        || bytes[23] !== 0x9d
        || bytes[24] !== 0x01
        || bytes[25] !== 0x2a
      ) return null
      const width = bytes[26] | ((bytes[27] & 0x3f) << 8)
      const height = bytes[28] | ((bytes[29] & 0x3f) << 8)
      return { width, height }
    }
    return null
  }
  return null
}

export async function readImageDimensions(data: ArrayBuffer, mimeType: string): Promise<{ width: number; height: number }> {
  // Prefer cheap header parsing so oversized images are rejected before decoding.
  const header = readImageHeaderDimensions(new Uint8Array(data), mimeType)
  if (header && header.width > 0 && header.height > 0) return header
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
