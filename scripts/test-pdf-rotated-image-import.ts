import assert from 'node:assert/strict'
import { pdfCanonicalToViewRect, pdfViewSize } from '../src/lightweight-office/pdf/pdf-coordinates'
import { readImageHeaderDimensions } from '../src/lightweight-office/pdf/pdf-image-header'
import { preparePdfImage } from '../src/lightweight-office/pdf/pdf-image-import'
import type { PdfRotation } from '../src/lightweight-office/pdf/mupdf-protocol'

const EPSILON = 1e-6
const ROTATIONS: readonly PdfRotation[] = [0, 90, 180, 270]
const CANONICAL_PAGE = { width: 600, height: 800 }

function makePngFile(width: number, height: number, name = 'fixture.png'): File {
  const bytes = new Uint8Array(24)
  // PNG signature + 13-byte IHDR chunk header
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52], 0)
  const view = new DataView(bytes.buffer)
  view.setUint32(16, width)
  view.setUint32(20, height)
  return new File([bytes], name, { type: 'image/png' })
}

function assertClose(actual: number, expected: number, label: string): void {
  assert.ok(
    Math.abs(actual - expected) <= EPSILON,
    `${label}: expected ${expected}, got ${actual}`,
  )
}

function assertUnitRect(rect: { x: number; y: number; width: number; height: number }, label: string): void {
  assert.ok(rect.x >= -EPSILON && rect.x <= 1 + EPSILON, `${label}: x out of [0, 1]: ${rect.x}`)
  assert.ok(rect.y >= -EPSILON && rect.y <= 1 + EPSILON, `${label}: y out of [0, 1]: ${rect.y}`)
  assert.ok(rect.width > 0 && rect.width <= 1 + EPSILON, `${label}: width out of (0, 1]: ${rect.width}`)
  assert.ok(rect.height > 0 && rect.height <= 1 + EPSILON, `${label}: height out of (0, 1]: ${rect.height}`)
  assert.ok(rect.x + rect.width <= 1 + EPSILON, `${label}: x + width > 1: ${rect.x + rect.width}`)
  assert.ok(rect.y + rect.height <= 1 + EPSILON, `${label}: y + height > 1: ${rect.y + rect.height}`)
}

async function verifyRotationInvariance(
  label: string,
  imgWidth: number,
  imgHeight: number,
  checkAspect: boolean,
): Promise<void> {
  const baseline = await preparePdfImage(
    makePngFile(imgWidth, imgHeight, `${label}-0.png`),
    'en',
    { pageIndex: 0, width: CANONICAL_PAGE.width, height: CANONICAL_PAGE.height, rotation: 0 },
    () => true,
  )
  assert.ok(baseline, `${label}: baseline preparation returned null`)

  const expectedPixelAspect = imgWidth / imgHeight

  for (const rotation of ROTATIONS) {
    const viewSize = pdfViewSize(CANONICAL_PAGE, rotation)
    const result = await preparePdfImage(
      makePngFile(imgWidth, imgHeight, `${label}-${rotation}.png`),
      'en',
      { pageIndex: 0, width: viewSize.width, height: viewSize.height, rotation },
      () => true,
    )
    assert.ok(result, `${label} (rot=${rotation}): preparation returned null`)

    const canonicalRect = result.record.rect
    assertUnitRect(canonicalRect, `${label} (rot=${rotation}) canonical`)

    // Canonical width/height must be invariant across all viewer rotations.
    assertClose(canonicalRect.width, baseline.record.rect.width, `${label} (rot=${rotation}) canonical width`)
    assertClose(canonicalRect.height, baseline.record.rect.height, `${label} (rot=${rotation}) canonical height`)

    if (checkAspect) {
      const physicalW = canonicalRect.width * CANONICAL_PAGE.width
      const physicalH = canonicalRect.height * CANONICAL_PAGE.height
      assertClose(physicalW / physicalH, expectedPixelAspect, `${label} (rot=${rotation}) physical aspect ratio`)
    }

    // In view space, the image should remain centered horizontally and placed near the top (y = 0.06).
    const viewRect = pdfCanonicalToViewRect(canonicalRect, rotation)
    assertUnitRect(viewRect, `${label} (rot=${rotation}) view`)
    assertClose(viewRect.x, (1 - viewRect.width) / 2, `${label} (rot=${rotation}) view horizontal centering`)
    assertClose(viewRect.y, 0.06, `${label} (rot=${rotation}) view top offset`)
  }
}

function makeApp1Segment(payload: Uint8Array): Uint8Array {
  const segmentLength = payload.length + 2
  const out = new Uint8Array(2 + segmentLength)
  out[0] = 0xff
  out[1] = 0xe1
  out[2] = (segmentLength >> 8) & 0xff
  out[3] = segmentLength & 0xff
  out.set(payload, 4)
  return out
}

function makeExifPayload(
  orientation: number,
  endian: 'II' | 'MM',
  options?: { leadingEntries?: number; tagType?: number; tagCount?: number },
): Uint8Array {
  const littleEndian = endian === 'II'
  const leadingEntries = options?.leadingEntries ?? 0
  const entryCount = leadingEntries + 1
  // 6 ("Exif\0\0") + 8 (TIFF header) + 2 (entry count) + entryCount * 12 + 4 (next IFD offset)
  const totalLen = 6 + 8 + 2 + entryCount * 12 + 4
  const buf = new Uint8Array(totalLen)
  buf.set([0x45, 0x78, 0x69, 0x66, 0x00, 0x00], 0)
  const tiffStart = 6
  if (littleEndian) {
    buf[tiffStart] = 0x49
    buf[tiffStart + 1] = 0x49
  } else {
    buf[tiffStart] = 0x4d
    buf[tiffStart + 1] = 0x4d
  }
  const view = new DataView(buf.buffer)
  view.setUint16(tiffStart + 2, 0x002a, littleEndian)
  view.setUint32(tiffStart + 4, 8, littleEndian) // IFD0 immediately after TIFF header
  const ifdStart = tiffStart + 8
  view.setUint16(ifdStart, entryCount, littleEndian)

  for (let i = 0; i < leadingEntries; i++) {
    const off = ifdStart + 2 + i * 12
    view.setUint16(off, 0x010f + i, littleEndian) // dummy non-orientation tag (e.g., Make)
    view.setUint16(off + 2, 3, littleEndian)
    view.setUint32(off + 4, 1, littleEndian)
    view.setUint16(off + 8, 1, littleEndian)
  }

  const orientOff = ifdStart + 2 + leadingEntries * 12
  view.setUint16(orientOff, 0x0112, littleEndian)
  view.setUint16(orientOff + 2, options?.tagType ?? 3, littleEndian)
  view.setUint32(orientOff + 4, options?.tagCount ?? 1, littleEndian)
  view.setUint16(orientOff + 8, orientation, littleEndian)
  return buf
}

function makeJpegBytes(width: number, height: number, extraSegments: Uint8Array[] = []): Uint8Array<ArrayBuffer> {
  const soi = new Uint8Array([0xff, 0xd8])
  // SOF0 marker: FF C0, length = 11 (2 + 1 precision + 2 height + 2 width + 1 components + 3 comp info)
  const sof0 = new Uint8Array([
    0xff, 0xc0, 0x00, 0x0b, 0x08,
    (height >> 8) & 0xff, height & 0xff,
    (width >> 8) & 0xff, width & 0xff,
    0x01, 0x01, 0x11, 0x00,
  ])
  const eoi = new Uint8Array([0xff, 0xd9])
  const parts = [soi, ...extraSegments, sof0, eoi]
  const total = parts.reduce((sum, part) => sum + part.length, 0)
  const out = new Uint8Array(total)
  let pos = 0
  for (const part of parts) {
    out.set(part, pos)
    pos += part.length
  }
  return out
}

async function verifyJpegExifOrientation(): Promise<void> {
  // 1. Orientation=6 (90 deg CW): little-endian "II" and big-endian "MM" swap 4032x3024 -> 3024x4032.
  const jpegOrient6LE = makeJpegBytes(4032, 3024, [makeApp1Segment(makeExifPayload(6, 'II'))])
  assert.deepEqual(
    readImageHeaderDimensions(jpegOrient6LE, 'image/jpeg'),
    { width: 3024, height: 4032 },
    'EXIF Orientation=6 (II) must swap width and height',
  )

  const jpegOrient6BE = makeJpegBytes(4032, 3024, [makeApp1Segment(makeExifPayload(6, 'MM', { leadingEntries: 2 }))])
  assert.deepEqual(
    readImageHeaderDimensions(jpegOrient6BE, 'image/jpeg'),
    { width: 3024, height: 4032 },
    'EXIF Orientation=6 (MM) with preceding IFD entries must swap width and height',
  )

  // Verify subarray with non-zero byteOffset parses EXIF accurately.
  const padded = new Uint8Array(jpegOrient6LE.length + 10)
  padded.set(jpegOrient6LE, 7)
  assert.deepEqual(
    readImageHeaderDimensions(padded.subarray(7, 7 + jpegOrient6LE.length), 'image/jpeg'),
    { width: 3024, height: 4032 },
    'EXIF Orientation=6 on subarray with non-zero byteOffset must swap width and height',
  )

  // 2. Orientations 5, 7, 8 also swap dimensions; 1..4 preserve raw SOF dimensions.
  for (const orientation of [5, 7, 8] as const) {
    const jpeg = makeJpegBytes(4032, 3024, [makeApp1Segment(makeExifPayload(orientation, 'II'))])
    assert.deepEqual(
      readImageHeaderDimensions(jpeg, 'image/jpeg'),
      { width: 3024, height: 4032 },
      `EXIF Orientation=${orientation} must swap width and height`,
    )
  }
  for (const orientation of [1, 2, 3, 4] as const) {
    const jpeg = makeJpegBytes(4032, 3024, [makeApp1Segment(makeExifPayload(orientation, 'MM'))])
    assert.deepEqual(
      readImageHeaderDimensions(jpeg, 'image/jpeg'),
      { width: 4032, height: 3024 },
      `EXIF Orientation=${orientation} must keep raw width and height`,
    )
  }

  // 3. No EXIF segment -> raw SOF dimensions.
  const plainJpeg = makeJpegBytes(4032, 3024)
  assert.deepEqual(
    readImageHeaderDimensions(plainJpeg, 'image/jpeg'),
    { width: 4032, height: 3024 },
    'JPEG without EXIF must keep raw SOF dimensions',
  )

  // 4. Non-EXIF APP1 (XMP) alone -> raw SOF dimensions; XMP before EXIF -> still parses subsequent EXIF.
  const xmpPayload = new TextEncoder().encode('http://ns.adobe.com/xap/1.0/\0<x:xmpmeta/>')
  const xmpOnlyJpeg = makeJpegBytes(4032, 3024, [makeApp1Segment(xmpPayload)])
  assert.deepEqual(
    readImageHeaderDimensions(xmpOnlyJpeg, 'image/jpeg'),
    { width: 4032, height: 3024 },
    'JPEG with non-EXIF APP1 (XMP) only must keep raw SOF dimensions',
  )

  const xmpThenExifJpeg = makeJpegBytes(4032, 3024, [
    makeApp1Segment(xmpPayload),
    makeApp1Segment(makeExifPayload(6, 'II')),
  ])
  assert.deepEqual(
    readImageHeaderDimensions(xmpThenExifJpeg, 'image/jpeg'),
    { width: 3024, height: 4032 },
    'JPEG with XMP APP1 followed by EXIF APP1 must continue scanning and apply EXIF Orientation=6',
  )

  // 5. Truncated or malformed APP1 EXIF segments safely fall back to raw SOF dimensions without throwing.
  const truncatedExif = makeExifPayload(6, 'II').slice(0, 12) // shorter than 14-byte header
  const truncatedIfd = makeExifPayload(6, 'II').slice(0, 22) // cuts inside IFD0 entry
  const badByteOrder = makeExifPayload(6, 'II')
  badByteOrder[6] = 0x49
  badByteOrder[7] = 0x4d // invalid "IM"
  const badMagic = makeExifPayload(6, 'II')
  badMagic[8] = 0x2b
  badMagic[9] = 0x00 // invalid magic != 0x002a
  const badIfdOffset = makeExifPayload(6, 'II')
  new DataView(badIfdOffset.buffer).setUint32(10, 9999, true) // out of segment bounds
  const wrongTagType = makeExifPayload(6, 'II', { tagType: 4 }) // LONG instead of SHORT
  const invalidOrientation = makeExifPayload(9, 'II') // out of 1..8 range

  for (const [label, payload] of [
    ['truncated-header', truncatedExif],
    ['truncated-ifd', truncatedIfd],
    ['bad-byte-order', badByteOrder],
    ['bad-magic', badMagic],
    ['oob-ifd-offset', badIfdOffset],
    ['wrong-tag-type', wrongTagType],
    ['invalid-orientation', invalidOrientation],
  ] as const) {
    const jpeg = makeJpegBytes(4032, 3024, [makeApp1Segment(payload)])
    assert.deepEqual(
      readImageHeaderDimensions(jpeg, 'image/jpeg'),
      { width: 4032, height: 3024 },
      `malformed EXIF (${label}) must safely fall back to raw SOF dimensions`,
    )
  }

  // 6. End-to-end preparePdfImage check: Orientation=6 4032x3024 JPEG produces portrait box matching 3024 / 4032.
  const prepared = await preparePdfImage(
    new File([jpegOrient6LE], 'portrait-photo.jpg', { type: 'image/jpeg' }),
    'en',
    { pageIndex: 0, width: CANONICAL_PAGE.width, height: CANONICAL_PAGE.height, rotation: 0 },
    () => true,
  )
  assert.ok(prepared, 'preparePdfImage for EXIF Orientation=6 JPEG returned null')
  const physicalW = prepared.record.rect.width * CANONICAL_PAGE.width
  const physicalH = prepared.record.rect.height * CANONICAL_PAGE.height
  assertClose(
    physicalW / physicalH,
    3024 / 4032,
    'preparePdfImage physical aspect ratio for EXIF Orientation=6 4032x3024 JPEG',
  )
}

async function main(): Promise<void> {
  await verifyRotationInvariance('wide-400x100', 400, 100, true)
  await verifyRotationInvariance('wide-200x50', 200, 50, true)
  await verifyRotationInvariance('tall-100x400', 100, 400, true)
  await verifyRotationInvariance('very-tall-200x2000', 200, 2000, true)
  await verifyRotationInvariance('panoramic-2000x10', 2000, 10, false)
  await verifyJpegExifOrientation()

  for (const rotation of ROTATIONS) {
    const guarded = await preparePdfImage(
      makePngFile(400, 100, `guarded-${rotation}.png`),
      'en',
      { pageIndex: 0, width: 0, height: -10, rotation },
      () => true,
    )
    assert.ok(guarded, `guarded (rot=${rotation}): preparation returned null`)
    assert.ok(Number.isFinite(guarded.record.rect.x), `guarded (rot=${rotation}) x is finite`)
    assert.ok(Number.isFinite(guarded.record.rect.y), `guarded (rot=${rotation}) y is finite`)
    assert.ok(Number.isFinite(guarded.record.rect.width), `guarded (rot=${rotation}) width is finite`)
    assert.ok(Number.isFinite(guarded.record.rect.height), `guarded (rot=${rotation}) height is finite`)
    assertUnitRect(guarded.record.rect, `guarded (rot=${rotation}) canonical`)
  }

  console.log('test-pdf-rotated-image-import: all rotation and aspect ratio checks passed')
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
