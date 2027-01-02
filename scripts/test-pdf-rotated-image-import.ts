import assert from 'node:assert/strict'
import { initializeMuPdf, mupdf, type OpenDocumentState } from '../src/lightweight-office/pdf/mupdf-engine'
import { createImageAnnotation, withOperation } from '../src/lightweight-office/pdf/mupdf-edits'
import { pdfCanonicalToViewRect, pdfViewSize } from '../src/lightweight-office/pdf/pdf-coordinates'
import { detectImageMime, MAX_IMAGE_BYTES, readImageHeaderDimensions, readJpegExifOrientationFromBytes } from '../src/lightweight-office/pdf/pdf-image-header'
import { preparePdfImage, preparePdfImageBytes } from '../src/lightweight-office/pdf/pdf-image-import'
import type { PdfRotation } from '../src/lightweight-office/pdf/mupdf-protocol'
import { PdfFontLruCache } from '../src/lightweight-office/pdf/worker/font-cache'
import { withPdfHandles } from '../src/lightweight-office/pdf/worker/handles'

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
  view.setUint32(tiffStart + 4, 8, littleEndian)
  const ifdStart = tiffStart + 8
  view.setUint16(ifdStart, entryCount, littleEndian)

  for (let i = 0; i < leadingEntries; i++) {
    const off = ifdStart + 2 + i * 12
    view.setUint16(off, 0x010f + i, littleEndian)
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
  const padded = new Uint8Array(jpegOrient6LE.length + 10)
  padded.set(jpegOrient6LE, 7)
  assert.deepEqual(
    readImageHeaderDimensions(padded.subarray(7, 7 + jpegOrient6LE.length), 'image/jpeg'),
    { width: 3024, height: 4032 },
    'EXIF Orientation=6 on subarray with non-zero byteOffset must swap width and height',
  )
  for (const orientation of [5, 7, 8] as const) {
    const jpeg = makeJpegBytes(4032, 3024, [makeApp1Segment(makeExifPayload(orientation, 'II'))])
    assert.deepEqual(readImageHeaderDimensions(jpeg, 'image/jpeg'), { width: 3024, height: 4032 })
  }
  for (const orientation of [1, 2, 3, 4] as const) {
    const jpeg = makeJpegBytes(4032, 3024, [makeApp1Segment(makeExifPayload(orientation, 'MM'))])
    assert.deepEqual(readImageHeaderDimensions(jpeg, 'image/jpeg'), { width: 4032, height: 3024 })
  }
  const xmpPayload = new TextEncoder().encode('http://ns.adobe.com/xap/1.0/\0<x:xmpmeta/>')
  const xmpOnlyJpeg = makeJpegBytes(4032, 3024, [makeApp1Segment(xmpPayload)])
  assert.deepEqual(readImageHeaderDimensions(xmpOnlyJpeg, 'image/jpeg'), { width: 4032, height: 3024 })
  const xmpThenExif = makeJpegBytes(4032, 3024, [makeApp1Segment(xmpPayload), makeApp1Segment(makeExifPayload(6, 'II'))])
  assert.deepEqual(readImageHeaderDimensions(xmpThenExif, 'image/jpeg'), { width: 3024, height: 4032 })
  const badByteOrder = makeExifPayload(6, 'II')
  badByteOrder[6] = 0x49
  badByteOrder[7] = 0x4d
  for (const payload of [makeExifPayload(6, 'II').slice(0, 12), badByteOrder, makeExifPayload(9, 'II')]) {
    assert.deepEqual(
      readImageHeaderDimensions(makeJpegBytes(4032, 3024, [makeApp1Segment(payload)]), 'image/jpeg'),
      { width: 4032, height: 3024 },
    )
  }
  const prepared = await preparePdfImage(
    new File([jpegOrient6LE], 'portrait-photo.jpg', { type: 'image/jpeg' }),
    'en',
    { pageIndex: 0, width: CANONICAL_PAGE.width, height: CANONICAL_PAGE.height, rotation: 0 },
    () => true,
  )
  assert.ok(prepared, 'preparePdfImage for EXIF Orientation=6 JPEG returned null')
  const physicalW = prepared.record.rect.width * CANONICAL_PAGE.width
  const physicalH = prepared.record.rect.height * CANONICAL_PAGE.height
  assertClose(physicalW / physicalH, 3024 / 4032, 'EXIF Orientation=6 physical aspect ratio')

  // Verify exported readJpegExifOrientationFromBytes helper directly
  assert.equal(readJpegExifOrientationFromBytes(jpegOrient6LE), 6)
  assert.equal(readJpegExifOrientationFromBytes(jpegOrient6BE), 6)
  assert.equal(readJpegExifOrientationFromBytes(padded.subarray(7, 7 + jpegOrient6LE.length)), 6)
  assert.equal(readJpegExifOrientationFromBytes(xmpOnlyJpeg), null)
  assert.equal(readJpegExifOrientationFromBytes(xmpThenExif), 6)
  assert.equal(readJpegExifOrientationFromBytes(makeJpegBytes(200, 100)), null)
  assert.equal(readJpegExifOrientationFromBytes(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])), null)
  for (const orientation of [1, 2, 3, 4, 5, 6, 7, 8] as const) {
    const jpeg = makeJpegBytes(200, 100, [makeApp1Segment(makeExifPayload(orientation, 'II'))])
    assert.equal(readJpegExifOrientationFromBytes(jpeg), orientation)
  }
}

function readJpegRawSofDimensions(bytes: Uint8Array): { width: number; height: number } | null {
  if (bytes.length < 3 || bytes[0] !== 0xff || bytes[1] !== 0xd8 || bytes[2] !== 0xff) return null
  let offset = 2
  while (offset < bytes.length) {
    if (bytes[offset] !== 0xff) return null
    while (bytes[offset] === 0xff) offset++
    const marker = bytes[offset++]
    if (marker === undefined || marker === 0xda || marker === 0xd9) return null
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue
    if (offset + 2 > bytes.length) return null
    const length = (bytes[offset] << 8) | bytes[offset + 1]
    if (length < 2 || offset + length > bytes.length) return null
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
      if (length < 7) return null
      const height = (bytes[offset + 3] << 8) | bytes[offset + 4]
      const width = (bytes[offset + 5] << 8) | bytes[offset + 6]
      return { width, height }
    }
    offset += length
  }
  return null
}

function buildTopRedBottomBlueJpeg(width: number, height: number, orientation: number): Uint8Array<ArrayBuffer> {
  const rawJpeg = withPdfHandles((own) => {
    const pm = own(new mupdf.Pixmap(mupdf.ColorSpace.DeviceRGB, [0, 0, width, height], false))
    const px = pm.getPixels()
    for (let y = 0; y < height; y += 1) {
      const isTop = y < height / 2
      for (let x = 0; x < width; x += 1) {
        const idx = (y * width + x) * 3
        px[idx] = isTop ? 255 : 0
        px[idx + 1] = 0
        px[idx + 2] = isTop ? 0 : 255
      }
    }
    return Uint8Array.from(pm.asJPEG(95, false))
  })
  const app1 = makeApp1Segment(makeExifPayload(orientation, 'II'))
  const out = new Uint8Array(rawJpeg.length + app1.length)
  out.set(rawJpeg.subarray(0, 2), 0) // SOI
  out.set(app1, 2)
  out.set(rawJpeg.subarray(2), 2 + app1.length)
  return out
}

function applyExifOrientationRgb(
  src: Uint8Array,
  srcW: number,
  srcH: number,
  orientation: number,
): { pixels: Uint8Array; width: number; height: number } {
  const swapped = orientation >= 5 && orientation <= 8
  const dstW = swapped ? srcH : srcW
  const dstH = swapped ? srcW : srcH
  const dst = new Uint8Array(dstW * dstH * 3)
  for (let y = 0; y < srcH; y += 1) {
    for (let x = 0; x < srcW; x += 1) {
      let dx = x
      let dy = y
      switch (orientation) {
        case 2: dx = srcW - 1 - x; dy = y; break
        case 3: dx = srcW - 1 - x; dy = srcH - 1 - y; break
        case 4: dx = x; dy = srcH - 1 - y; break
        case 5: dx = y; dy = x; break
        case 6: dx = srcH - 1 - y; dy = x; break
        case 7: dx = srcH - 1 - y; dy = srcW - 1 - x; break
        case 8: dx = y; dy = srcW - 1 - x; break
        default: break
      }
      const sIdx = (y * srcW + x) * 3
      const dIdx = (dy * dstW + dx) * 3
      dst[dIdx] = src[sIdx]!
      dst[dIdx + 1] = src[sIdx + 1]!
      dst[dIdx + 2] = src[sIdx + 2]!
    }
  }
  return { pixels: dst, width: dstW, height: dstH }
}

interface MockBitmap {
  width: number
  height: number
  pixels: Uint8Array
  close(): void
}

async function withMuPdfBrowserCanvasAdapter<T>(
  fn: (stats: {
    bitmapCalls: number
    bitmapClosed: number
    canvases: Array<{ width: number; height: number }>
    encodedQualities: number[]
    setForceOversizeFirstEncode: (oversize: boolean) => void
  }) => Promise<T>,
): Promise<T> {
  const origCreateImageBitmap = Object.getOwnPropertyDescriptor(globalThis, 'createImageBitmap')
  const origDocument = Object.getOwnPropertyDescriptor(globalThis, 'document')
  const stats = {
    bitmapCalls: 0,
    bitmapClosed: 0,
    canvases: [] as Array<{ width: number; height: number }>,
    encodedQualities: [] as number[],
    forceOversizeFirstEncode: false,
    setForceOversizeFirstEncode(oversize: boolean) {
      stats.forceOversizeFirstEncode = oversize
    },
  }
  try {
    Object.defineProperty(globalThis, 'createImageBitmap', {
      configurable: true,
      value: async (blob: Blob, options?: { imageOrientation?: string }): Promise<MockBitmap> => {
        stats.bitmapCalls += 1
        assert.equal(
          options?.imageOrientation,
          'from-image',
          'createImageBitmap must request imageOrientation: "from-image"',
        )
        const bytes = new Uint8Array(await blob.arrayBuffer())
        const orientation = readJpegExifOrientationFromBytes(bytes) ?? 1
        const decoded = withPdfHandles((own) => {
          const img = own(new mupdf.Image(bytes))
          const pm = own(img.toPixmap())
          const rgbPm = pm.getNumberOfComponents() === 3 && !pm.getAlpha()
            ? pm
            : own(pm.convertToColorSpace(mupdf.ColorSpace.DeviceRGB))
          return {
            width: rgbPm.getWidth(),
            height: rgbPm.getHeight(),
            pixels: Uint8Array.from(rgbPm.getPixels()),
          }
        })
        const oriented = applyExifOrientationRgb(decoded.pixels, decoded.width, decoded.height, orientation)
        return {
          width: oriented.width,
          height: oriented.height,
          pixels: oriented.pixels,
          close() {
            stats.bitmapClosed += 1
          },
        }
      },
    })
    Object.defineProperty(globalThis, 'document', {
      configurable: true,
      value: {
        createElement(tag: string) {
          assert.equal(tag, 'canvas')
          let drawn: MockBitmap | null = null
          const canvas = {
            width: 0,
            height: 0,
            getContext(kind: string) {
              assert.equal(kind, '2d')
              return {
                drawImage(bitmap: MockBitmap) {
                  drawn = bitmap
                },
              }
            },
            toBlob(cb: (blob: Blob | null) => void, type?: string, quality?: number) {
              assert.equal(type, 'image/jpeg')
              const q = quality ?? 0.92
              stats.encodedQualities.push(q)
              if (stats.forceOversizeFirstEncode && stats.encodedQualities.length === 1) {
                cb(new Blob([new Uint8Array(MAX_IMAGE_BYTES + 1)], { type: 'image/jpeg' }))
                return
              }
              if (!drawn) {
                cb(null)
                return
              }
              const jpegBytes = withPdfHandles((own) => {
                const pm = own(new mupdf.Pixmap(mupdf.ColorSpace.DeviceRGB, [0, 0, drawn!.width, drawn!.height], false))
                pm.getPixels().set(drawn!.pixels)
                return Uint8Array.from(pm.asJPEG(Math.round(q * 100), false))
              })
              cb(new Blob([jpegBytes], { type: 'image/jpeg' }))
            },
          }
          stats.canvases.push(canvas)
          return canvas
        },
      },
    })
    return await fn(stats)
  } finally {
    if (origCreateImageBitmap) Object.defineProperty(globalThis, 'createImageBitmap', origCreateImageBitmap)
    else Reflect.deleteProperty(globalThis, 'createImageBitmap')
    if (origDocument) Object.defineProperty(globalThis, 'document', origDocument)
    else Reflect.deleteProperty(globalThis, 'document')
  }
}

function createBlankPdfState(width: number, height: number): OpenDocumentState {
  const pdfBytes = withPdfHandles((own) => {
    const doc = own(new mupdf.PDFDocument())
    const pageObj = own(doc.addPage([0, 0, width, height], 0, {}, ''))
    doc.insertPage(-1, pageObj)
    return Uint8Array.from(own(doc.saveToBuffer('')).asUint8Array())
  })
  const document = new mupdf.PDFDocument(pdfBytes)
  document.enableJournal()
  return {
    documentId: 'exif-orientation-test',
    document,
    encrypted: false,
    authenticated: true,
    journalEnabled: true,
    savedJournalPosition: 0,
    fonts: new PdfFontLruCache(),
    fontDescriptors: new Map(),
  }
}

function sampleAnnotationColors(
  state: OpenDocumentState,
  rect: { x: number; y: number; width: number; height: number },
  pageWidth: number,
  pageHeight: number,
): {
  leftCenter: [number, number, number]
  rightCenter: [number, number, number]
  topCenter: [number, number, number]
  bottomCenter: [number, number, number]
} {
  return withPdfHandles((own) => {
    const page = own(state.document.loadPage(0))
    const pm = own(page.toPixmap(mupdf.Matrix.identity, mupdf.ColorSpace.DeviceRGB, false, true))
    const pmW = pm.getWidth()
    const pmH = pm.getHeight()
    const px = pm.getPixels()
    const sample = (fx: number, fy: number): [number, number, number] => {
      const pxX = Math.min(pmW - 1, Math.max(0, Math.round((rect.x + rect.width * fx) * pageWidth)))
      const pxY = Math.min(pmH - 1, Math.max(0, Math.round((rect.y + rect.height * fy) * pageHeight)))
      const idx = (pxY * pmW + pxX) * 3
      return [px[idx]!, px[idx + 1]!, px[idx + 2]!]
    }
    return {
      leftCenter: sample(0.25, 0.5),
      rightCenter: sample(0.75, 0.5),
      topCenter: sample(0.5, 0.25),
      bottomCenter: sample(0.5, 0.75),
    }
  })
}

function assertMostlyRed(rgb: [number, number, number], label: string): void {
  assert.ok(rgb[0] > 200 && rgb[1] < 50 && rgb[2] < 50, `${label}: expected red, got rgb(${rgb.join(', ')})`)
}

function assertMostlyBlue(rgb: [number, number, number], label: string): void {
  assert.ok(rgb[0] < 50 && rgb[1] < 50 && rgb[2] > 200, `${label}: expected blue, got rgb(${rgb.join(', ')})`)
}

async function verifyJpegExifBakingAndMuPdfRendering(): Promise<void> {
  await initializeMuPdf()

  await withMuPdfBrowserCanvasAdapter(async (stats) => {
    // 1. Orientation=6 (90° CW): 200×100 top-red / bottom-blue -> 100×200 left-blue / right-red
    {
      const sample = buildTopRedBottomBlueJpeg(200, 100, 6)
      assert.equal(readJpegExifOrientationFromBytes(sample), 6)
      assert.deepEqual(readJpegRawSofDimensions(sample), { width: 200, height: 100 })

      const prepared = await preparePdfImage(
        new File([sample], 'orient6.jpg', { type: 'image/jpeg' }),
        'en',
        { pageIndex: 0, width: CANONICAL_PAGE.width, height: CANONICAL_PAGE.height, rotation: 0 },
        () => true,
      )
      assert.ok(prepared, 'Orientation=6 preparePdfImage returned null')
      const outBytes = new Uint8Array(prepared.data)
      assert.equal(detectImageMime(outBytes), 'image/jpeg')
      assert.deepEqual(readJpegRawSofDimensions(outBytes), { width: 100, height: 200 }, 'Orientation=6 baked JPEG must have 100×200 raw pixels')
      assert.equal(readJpegExifOrientationFromBytes(outBytes), null, 'Orientation=6 baked JPEG must not retain EXIF orientation')
      assertClose(
        (prepared.record.rect.width * CANONICAL_PAGE.width) / (prepared.record.rect.height * CANONICAL_PAGE.height),
        100 / 200,
        'Orientation=6 physical aspect ratio',
      )

      const state = createBlankPdfState(CANONICAL_PAGE.width, CANONICAL_PAGE.height)
      try {
        withOperation(state, 'Insert Orientation=6 JPEG', () => {
          createImageAnnotation(state, prepared.record, prepared.data.slice(0))
        })
        const colors = sampleAnnotationColors(state, prepared.record.rect, CANONICAL_PAGE.width, CANONICAL_PAGE.height)
        assertMostlyBlue(colors.leftCenter, 'Orientation=6 rendered left-center')
        assertMostlyRed(colors.rightCenter, 'Orientation=6 rendered right-center')
      } finally {
        state.fonts.clear()
        state.fontDescriptors.clear()
        state.document.destroy()
      }
    }

    // 2. Orientation=8 (90° CCW): 200×100 top-red / bottom-blue -> 100×200 left-red / right-blue
    {
      const sample = buildTopRedBottomBlueJpeg(200, 100, 8)
      const prepared = await preparePdfImage(
        new File([sample], 'orient8.jpg', { type: 'image/jpeg' }),
        'en',
        { pageIndex: 0, width: CANONICAL_PAGE.width, height: CANONICAL_PAGE.height, rotation: 0 },
        () => true,
      )
      assert.ok(prepared, 'Orientation=8 preparePdfImage returned null')
      const outBytes = new Uint8Array(prepared.data)
      assert.deepEqual(readJpegRawSofDimensions(outBytes), { width: 100, height: 200 }, 'Orientation=8 baked JPEG must have 100×200 raw pixels')
      assert.equal(readJpegExifOrientationFromBytes(outBytes), null, 'Orientation=8 baked JPEG must not retain EXIF orientation')

      const state = createBlankPdfState(CANONICAL_PAGE.width, CANONICAL_PAGE.height)
      try {
        withOperation(state, 'Insert Orientation=8 JPEG', () => {
          createImageAnnotation(state, prepared.record, prepared.data.slice(0))
        })
        const colors = sampleAnnotationColors(state, prepared.record.rect, CANONICAL_PAGE.width, CANONICAL_PAGE.height)
        assertMostlyRed(colors.leftCenter, 'Orientation=8 rendered left-center')
        assertMostlyBlue(colors.rightCenter, 'Orientation=8 rendered right-center')
      } finally {
        state.fonts.clear()
        state.fontDescriptors.clear()
        state.document.destroy()
      }
    }

    // 3. Orientation=3 (180°): 200×100 top-red / bottom-blue -> 200×100 top-blue / bottom-red
    {
      const sample = buildTopRedBottomBlueJpeg(200, 100, 3)
      const prepared = await preparePdfImage(
        new File([sample], 'orient3.jpg', { type: 'image/jpeg' }),
        'en',
        { pageIndex: 0, width: CANONICAL_PAGE.width, height: CANONICAL_PAGE.height, rotation: 0 },
        () => true,
      )
      assert.ok(prepared, 'Orientation=3 preparePdfImage returned null')
      const outBytes = new Uint8Array(prepared.data)
      assert.deepEqual(readJpegRawSofDimensions(outBytes), { width: 200, height: 100 }, 'Orientation=3 baked JPEG must keep 200×100 raw pixels')
      assert.equal(readJpegExifOrientationFromBytes(outBytes), null, 'Orientation=3 baked JPEG must not retain EXIF orientation')

      const state = createBlankPdfState(CANONICAL_PAGE.width, CANONICAL_PAGE.height)
      try {
        withOperation(state, 'Insert Orientation=3 JPEG', () => {
          createImageAnnotation(state, prepared.record, prepared.data.slice(0))
        })
        const colors = sampleAnnotationColors(state, prepared.record.rect, CANONICAL_PAGE.width, CANONICAL_PAGE.height)
        assertMostlyBlue(colors.topCenter, 'Orientation=3 rendered top-center')
        assertMostlyRed(colors.bottomCenter, 'Orientation=3 rendered bottom-center')
      } finally {
        state.fonts.clear()
        state.fontDescriptors.clear()
        state.document.destroy()
      }
    }

    // 4. Orientation=1 (upright): zero-reencode passthrough returning exact original bytes
    {
      const bitmapCallsBefore = stats.bitmapCalls
      const canvasesBefore = stats.canvases.length
      const sample = buildTopRedBottomBlueJpeg(200, 100, 1)
      const file = new File([sample], 'orient1.jpg', { type: 'image/jpeg' })
      const originalBuf = await file.arrayBuffer()
      // Spy on arrayBuffer() to verify exact reference passthrough without re-encoding
      const passthroughFile = Object.assign(
        new File([sample], 'orient1-ref.jpg', { type: 'image/jpeg' }),
        { arrayBuffer: async () => originalBuf },
      )
      const preparedBytes = await preparePdfImageBytes(passthroughFile, 'en', () => true)
      assert.ok(preparedBytes, 'Orientation=1 preparePdfImageBytes returned null')
      assert.equal(preparedBytes.data, originalBuf, 'Orientation=1 JPEG must pass through original ArrayBuffer reference without re-encoding')
      assert.equal(stats.bitmapCalls, bitmapCallsBefore, 'Orientation=1 JPEG must not invoke createImageBitmap')
      assert.equal(stats.canvases.length, canvasesBefore, 'Orientation=1 JPEG must not allocate a canvas')
    }

    // Verify all temporary bitmaps were closed and canvases were zeroed in finally
    assert.equal(stats.bitmapClosed, stats.bitmapCalls, 'Every normalized ImageBitmap must be closed in finally')
    for (const canvas of stats.canvases) {
      assert.equal(canvas.width, 0, 'Normalized canvas width must be reset to 0 in finally')
      assert.equal(canvas.height, 0, 'Normalized canvas height must be reset to 0 in finally')
    }
  })

  // 5. Verify quality fallback (0.92 -> 0.85) when 0.92 re-encoded output exceeds MAX_IMAGE_BYTES
  await withMuPdfBrowserCanvasAdapter(async (stats) => {
    stats.setForceOversizeFirstEncode(true)
    const sample = buildTopRedBottomBlueJpeg(200, 100, 6)
    const preparedBytes = await preparePdfImageBytes(
      new File([sample], 'orient6-oversize.jpg', { type: 'image/jpeg' }),
      'en',
      () => true,
    )
    assert.ok(preparedBytes, 'Oversize retry preparePdfImageBytes returned null')
    assert.deepEqual(stats.encodedQualities, [0.92, 0.85], 'Must retry once at quality 0.85 when 0.92 exceeds MAX_IMAGE_BYTES')
    assert.equal(detectImageMime(new Uint8Array(preparedBytes.data)), 'image/jpeg')
  })
}

async function main(): Promise<void> {
  await verifyRotationInvariance('wide-400x100', 400, 100, true)
  await verifyRotationInvariance('wide-200x50', 200, 50, true)
  await verifyRotationInvariance('tall-100x400', 100, 400, true)
  await verifyRotationInvariance('very-tall-200x2000', 200, 2000, true)
  await verifyRotationInvariance('panoramic-2000x10', 2000, 10, false)
  await verifyJpegExifOrientation()
  await verifyJpegExifBakingAndMuPdfRendering()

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

  console.log('test-pdf-rotated-image-import: all rotation, EXIF baking, and aspect ratio checks passed')
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
