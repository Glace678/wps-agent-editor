import type ExcelJS from 'exceljs'
import type { Sheet } from '@fortune-sheet/core'

const EMU_PER_PIXEL = 9525
const COLUMNS = 16_384
const ROWS = 1_048_576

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

function imageBufferToBase64(buffer: unknown): string | undefined {
  if (buffer instanceof Uint8Array) return bytesToBase64(buffer)
  if (buffer instanceof ArrayBuffer) return bytesToBase64(new Uint8Array(buffer))
  if (typeof Buffer !== 'undefined' && Buffer.isBuffer(buffer)) {
    return bytesToBase64(new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength))
  }
  return undefined
}

/** Only store authored sizes. An image anchored near the last row must not allocate a million edges. */
function axis(lengths: Record<string, number> = {}, defaultPx: number, count: number) {
  let delta = 0
  const overrides = Object.entries(lengths)
    .map(([key, size]) => ({ index: Number(key), size }))
    .filter(({ index, size }) => Number.isInteger(index) && index >= 0 && index < count
      && Number.isFinite(size) && size > 0 && size !== defaultPx)
    .sort((a, b) => a.index - b.index)
    .map(({ index, size }) => {
      delta += size - defaultPx
      return { index, delta }
    })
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
    return { index: lo, offset: Math.round((pixel - start(lo)) * EMU_PER_PIXEL) }
  }
  return { start, point, max: start(count) }
}

function geometry(config: Sheet['config']) {
  return {
    x: axis(config?.columnlen, 73, COLUMNS),
    y: axis(config?.rowlen, 19, ROWS),
  }
}

export function collectFortuneImages(
  workbook: ExcelJS.Workbook, worksheet: ExcelJS.Worksheet, config: Sheet['config'],
): Sheet['images'] {
  const images = worksheet.getImages()
  if (!images.length) return undefined
  const { x, y } = geometry(config)
  const result: NonNullable<Sheet['images']> = []
  for (const [index, entry] of images.entries()) {
    const { tl, br, ext }: ImageBounds = entry.range
    const left = x.start(tl.nativeCol) + (tl.nativeColOff ?? 0) / EMU_PER_PIXEL
    const top = y.start(tl.nativeRow) + (tl.nativeRowOff ?? 0) / EMU_PER_PIXEL
    const width = br ? x.start(br.nativeCol) + (br.nativeColOff ?? 0) / EMU_PER_PIXEL - left : ext?.width
    const height = br ? y.start(br.nativeRow) + (br.nativeRowOff ?? 0) / EMU_PER_PIXEL - top : ext?.height
    if (!width || !height || width <= 0 || height <= 0) continue
    const image = workbook.getImage(Number(entry.imageId))
    const src = image?.base64 || imageBufferToBase64(image?.buffer)
    if (!src) continue
    result.push({
      id: 'img_' + index + '_' + entry.imageId,
      left: Math.round(left), top: Math.round(top),
      width: Math.round(width), height: Math.round(height),
      src: src.startsWith('data:') ? src : 'data:image/' + image.extension + ';base64,' + src,
    })
  }
  return result.length ? result : undefined
}

export function applyFortuneImages(workbook: ExcelJS.Workbook, worksheet: ExcelJS.Worksheet, sheet: Sheet): void {
  if (!sheet.images?.length) return
  const { x, y } = geometry(sheet.config)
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
