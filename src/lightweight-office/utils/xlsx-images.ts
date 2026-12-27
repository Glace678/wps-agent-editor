import type ExcelJS from 'exceljs'
import type { Sheet } from '@fortune-sheet/core'

const EMU_PER_PIXEL = 9525
const COLUMNS = 16_384
const ROWS = 1_048_576

export const MAX_SHEET_IMAGES = 100
export const MAX_IMAGE_BYTES = 10 * 1024 * 1024 // 10 MiB
export const MAX_SHEET_IMAGE_TOTAL_BYTES = 32 * 1024 * 1024 // 32 MiB

type RasterImageFormat = 'png' | 'jpeg' | 'gif'
const DATA_URI_RASTER_PATTERN = /^data:image\/(png|jpe?g|gif);base64,(.+)$/i

/** Excel stores a zero-based cell plus a physical EMU offset, not a fractional index. */
type NativePoint = Pick<ExcelJS.Anchor, 'nativeCol' | 'nativeRow' | 'nativeColOff' | 'nativeRowOff'>
type ImageBounds = { tl: NativePoint; br?: NativePoint; ext?: { width: number; height: number } }

function bytesToBase64(bytes: Uint8Array): string {
  let binary = ''
  const chunk = 0x8000
  for (let index = 0; index < bytes.length; index += chunk) {
    binary += String.fromCharCode(...bytes.subarray(index, index + chunk))
  }
  return btoa(binary)
}

function normalizeRasterExtension(extension: unknown): RasterImageFormat | undefined {
  if (typeof extension !== 'string') return undefined
  const normalized = extension.trim().toLowerCase()
  if (normalized === 'png') return 'png'
  if (normalized === 'jpeg' || normalized === 'jpg') return 'jpeg'
  if (normalized === 'gif') return 'gif'
  return undefined
}

function detectRasterImageFormat(bytes: Uint8Array): RasterImageFormat | undefined {
  if (
    bytes.byteLength >= 8
    && bytes[0] === 0x89
    && bytes[1] === 0x50
    && bytes[2] === 0x4e
    && bytes[3] === 0x47
    && bytes[4] === 0x0d
    && bytes[5] === 0x0a
    && bytes[6] === 0x1a
    && bytes[7] === 0x0a
  ) {
    return 'png'
  }
  if (
    bytes.byteLength >= 3
    && bytes[0] === 0xff
    && bytes[1] === 0xd8
    && bytes[2] === 0xff
  ) {
    return 'jpeg'
  }
  if (
    bytes.byteLength >= 6
    && bytes[0] === 0x47
    && bytes[1] === 0x49
    && bytes[2] === 0x46
    && bytes[3] === 0x38
    && (bytes[4] === 0x37 || bytes[4] === 0x39)
    && bytes[5] === 0x61
  ) {
    return 'gif'
  }
  return undefined
}

function base64ToBytes(encoded: string, maxBytes: number): Uint8Array | undefined {
  const cleaned = encoded.replace(/\s+/g, '')
  if (!cleaned.length) return undefined
  const padding = cleaned.endsWith('==') ? 2 : cleaned.endsWith('=') ? 1 : 0
  const estimatedBytes = Math.floor((cleaned.length * 3) / 4) - padding
  if (estimatedBytes <= 0 || estimatedBytes > maxBytes) return undefined
  try {
    const binary = atob(cleaned)
    if (binary.length === 0 || binary.length > maxBytes) return undefined
    const bytes = new Uint8Array(binary.length)
    for (let index = 0; index < binary.length; index++) {
      bytes[index] = binary.charCodeAt(index)
    }
    return bytes
  } catch {
    return undefined
  }
}

function bufferToBytes(buffer: unknown): Uint8Array | undefined {
  if (buffer instanceof Uint8Array) {
    return new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength)
  }
  if (buffer instanceof ArrayBuffer) {
    return new Uint8Array(buffer)
  }
  if (ArrayBuffer.isView(buffer)) {
    return new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength)
  }
  return undefined
}

function normalizeImagePayload(image: ExcelJS.Image | undefined): {
  bytes: Uint8Array
  declaredFormat?: RasterImageFormat
} | undefined {
  if (!image) return undefined
  const rawExtension = typeof image.extension === 'string' ? image.extension.trim() : ''
  const extensionFormat = rawExtension ? normalizeRasterExtension(rawExtension) : undefined
  if (rawExtension && !extensionFormat) return undefined

  const bufferBytes = bufferToBytes(image.buffer)
  if (bufferBytes) {
    return { bytes: bufferBytes, declaredFormat: extensionFormat }
  }

  if (typeof image.base64 === 'string' && image.base64.length > 0) {
    const trimmed = image.base64.trim()
    if (trimmed.toLowerCase().startsWith('data:')) {
      const match = DATA_URI_RASTER_PATTERN.exec(trimmed)
      if (!match) return undefined
      const uriFormat = normalizeRasterExtension(match[1])
      if (!uriFormat) return undefined
      if (extensionFormat && extensionFormat !== uriFormat) return undefined
      const bytes = base64ToBytes(match[2], MAX_IMAGE_BYTES)
      if (!bytes) return undefined
      return { bytes, declaredFormat: uriFormat }
    }
    const bytes = base64ToBytes(trimmed, MAX_IMAGE_BYTES)
    if (!bytes) return undefined
    return { bytes, declaredFormat: extensionFormat }
  }

  return undefined
}

type SheetAxisDefaults = {
  defaultColWidth?: number
  defaultRowHeight?: number
}

/** Only store authored sizes. An image anchored near the last row must not allocate a million edges. */
function axis(
  lengths: Record<string, number> = {},
  defaultPx: number,
  count: number,
  hidden: Record<string, number> = {},
) {
  const hiddenIndices = new Set<number>()
  for (const [key, flag] of Object.entries(hidden)) {
    if (flag == null || key.trim().length === 0) continue
    const index = Number(key)
    if (Number.isInteger(index) && index >= 0 && index < count) {
      hiddenIndices.add(index)
    }
  }

  const effectiveSizes = new Map<number, number>()
  for (const [key, size] of Object.entries(lengths)) {
    if (key.trim().length === 0) continue
    const index = Number(key)
    if (
      Number.isInteger(index)
      && index >= 0
      && index < count
      && Number.isFinite(size)
      && size > 0
      && size !== defaultPx
      && !hiddenIndices.has(index)
    ) {
      effectiveSizes.set(index, size)
    }
  }
  for (const index of hiddenIndices) {
    effectiveSizes.set(index, 0)
  }

  let delta = 0
  const overrides = Array.from(effectiveSizes.entries())
    .sort((a, b) => a[0] - b[0])
    .map(([index, size]) => {
      delta += size - defaultPx
      return { index, delta }
    })

  function isHidden(index: number): boolean {
    return hiddenIndices.has(index)
  }

  function start(index: number): number {
    let lo = 0
    let hi = overrides.length
    while (lo < hi) {
      const mid = Math.floor((lo + hi) / 2)
      if (overrides[mid].index < index) lo = mid + 1
      else hi = mid
    }
    return index * defaultPx + (lo ? overrides[lo - 1].delta : 0)
  }

  function point(pixel: number) {
    let lo = 0
    let hi = count
    while (lo + 1 < hi) {
      const mid = Math.floor((lo + hi) / 2)
      if (start(mid) <= pixel) lo = mid
      else hi = mid
    }
    while (lo + 1 < count && start(lo) === start(lo + 1)) {
      lo += 1
    }
    const offset = start(lo) === start(lo + 1)
      ? 0
      : Math.max(0, Math.round((pixel - start(lo)) * EMU_PER_PIXEL))
    return { index: lo, offset }
  }

  return { start, point, isHidden, max: start(count) }
}

function geometry(config: Sheet['config'], defaults?: SheetAxisDefaults) {
  const defaultColWidth = typeof defaults?.defaultColWidth === 'number'
    && Number.isFinite(defaults.defaultColWidth)
    && defaults.defaultColWidth > 0
    ? defaults.defaultColWidth
    : 73
  const defaultRowHeight = typeof defaults?.defaultRowHeight === 'number'
    && Number.isFinite(defaults.defaultRowHeight)
    && defaults.defaultRowHeight > 0
    ? defaults.defaultRowHeight
    : 19
  return {
    x: axis(config?.columnlen, defaultColWidth, COLUMNS, config?.colhidden),
    y: axis(config?.rowlen, defaultRowHeight, ROWS, config?.rowhidden),
  }
}

export function collectFortuneImages(
  workbook: ExcelJS.Workbook,
  worksheet: ExcelJS.Worksheet,
  config: Sheet['config'],
  defaults?: SheetAxisDefaults,
): Sheet['images'] {
  const images = worksheet.getImages()
  if (!images.length) return undefined
  const { x, y } = geometry(config, defaults)
  const result: NonNullable<Sheet['images']> = []
  let totalImageBytes = 0
  for (const [index, entry] of images.entries()) {
    if (result.length >= MAX_SHEET_IMAGES) break
    const { tl, br, ext }: ImageBounds = entry.range
    const tlColOff = x.isHidden(tl.nativeCol) ? 0 : (tl.nativeColOff ?? 0)
    const tlRowOff = y.isHidden(tl.nativeRow) ? 0 : (tl.nativeRowOff ?? 0)
    const left = x.start(tl.nativeCol) + tlColOff / EMU_PER_PIXEL
    const top = y.start(tl.nativeRow) + tlRowOff / EMU_PER_PIXEL
    const brColOff = br ? (x.isHidden(br.nativeCol) ? 0 : (br.nativeColOff ?? 0)) : 0
    const brRowOff = br ? (y.isHidden(br.nativeRow) ? 0 : (br.nativeRowOff ?? 0)) : 0
    const width = br ? x.start(br.nativeCol) + brColOff / EMU_PER_PIXEL - left : ext?.width
    const height = br ? y.start(br.nativeRow) + brRowOff / EMU_PER_PIXEL - top : ext?.height
    if (!width || !height || width <= 0 || height <= 0) continue
    const image = workbook.getImage(Number(entry.imageId))
    const payload = normalizeImagePayload(image)
    if (!payload) continue
    const { bytes, declaredFormat } = payload
    if (bytes.byteLength === 0 || bytes.byteLength > MAX_IMAGE_BYTES) continue
    if (totalImageBytes + bytes.byteLength > MAX_SHEET_IMAGE_TOTAL_BYTES) continue
    const verifiedFormat = detectRasterImageFormat(bytes)
    if (!verifiedFormat) continue
    if (declaredFormat && declaredFormat !== verifiedFormat) continue
    totalImageBytes += bytes.byteLength
    result.push({
      id: 'img_' + index + '_' + entry.imageId,
      left: Math.round(left), top: Math.round(top),
      width: Math.round(width), height: Math.round(height),
      src: 'data:image/' + verifiedFormat + ';base64,' + bytesToBase64(bytes),
    })
  }
  return result.length ? result : undefined
}

export function applyFortuneImages(workbook: ExcelJS.Workbook, worksheet: ExcelJS.Worksheet, sheet: Sheet): void {
  if (!sheet.images?.length) return
  const { x, y } = geometry(sheet.config, {
    defaultColWidth: sheet.defaultColWidth,
    defaultRowHeight: sheet.defaultRowHeight,
  })
  function anchor(left: number, top: number): ExcelJS.Anchor {
    const horizontal = x.point(left)
    const vertical = y.point(top)
    // ExcelJS consumes this native model at addImage(), then constructs its Anchor class.
    return { nativeCol: horizontal.index, nativeColOff: horizontal.offset,
      nativeRow: vertical.index, nativeRowOff: vertical.offset } as ExcelJS.Anchor
  }
  for (const { src, left, top, width, height } of sheet.images) {
    const match = /^data:image\/(png|jpe?g|gif);base64,(.+)$/i.exec(src)
    const right = left + width
    const bottom = top + height
    if (!match || ![left, top, right, bottom].every(Number.isFinite)
      || left < 0 || top < 0 || width <= 0 || height <= 0 || right > x.max || bottom > y.max) continue
    const format = match[1].toLowerCase()
    const extension = format === 'jpg' ? 'jpeg' : format
    if (extension !== 'png' && extension !== 'gif' && extension !== 'jpeg') continue
    const id = workbook.addImage({ extension, base64: match[2] })
    worksheet.addImage(id, { tl: anchor(left, top), br: anchor(right, bottom), editAs: 'oneCell' })
  }
}
