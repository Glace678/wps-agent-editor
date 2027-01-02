import assert from 'node:assert/strict'
import { pdfCanonicalToViewRect, pdfViewSize } from '../src/lightweight-office/pdf/pdf-coordinates'
import {
  MAX_IMAGE_BYTES,
  readImageHeaderDimensions,
  readJpegExifOrientationFromBytes,
} from '../src/lightweight-office/pdf/pdf-image-header'
import { preparePdfImage, preparePdfImageBytes } from '../src/lightweight-office/pdf/pdf-image-import'
import { initializeMuPdf, mupdf, type OpenDocumentState } from '../src/lightweight-office/pdf/mupdf-engine'
import { createImageAnnotation, withOperation } from '../src/lightweight-office/pdf/mupdf-edits'
import { denormalizeRect } from '../src/lightweight-office/pdf/mupdf-geometry'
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

  // Verify readJpegExifOrientationFromBytes directly across orientations, byte orders, and edge cases.
  for (const orientation of [1, 2, 3, 4, 5, 6, 7, 8] as const) {
    assert.equal(
      readJpegExifOrientationFromBytes(makeJpegBytes(200, 100, [makeApp1Segment(makeExifPayload(orientation, 'II'))])),
      orientation,
      `readJpegExifOrientationFromBytes(II) must return ${orientation}`,
    )
    assert.equal(
      readJpegExifOrientationFromBytes(makeJpegBytes(200, 100, [makeApp1Segment(makeExifPayload(orientation, 'MM'))])),
      orientation,
      `readJpegExifOrientationFromBytes(MM) must return ${orientation}`,
    )
  }
  assert.equal(
    readJpegExifOrientationFromBytes(padded.subarray(7, 7 + jpegOrient6LE.length)),
    6,
    'readJpegExifOrientationFromBytes must handle non-zero byteOffset subarrays',
  )
  assert.equal(readJpegExifOrientationFromBytes(xmpOnlyJpeg), null, 'XMP-only APP1 must return null')
  assert.equal(readJpegExifOrientationFromBytes(xmpThenExif), 6, 'XMP followed by EXIF APP1 must return EXIF orientation')
  assert.equal(readJpegExifOrientationFromBytes(makeJpegBytes(200, 100)), null, 'JPEG without APP1 must return null')
  assert.equal(
    readJpegExifOrientationFromBytes(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])),
    null,
    'Non-JPEG bytes must return null',
  )
}

interface DecodedRgbBitmap {
  width: number
  height: number
  pixels: Uint8Array
  close(): void
}

function buildTopRedBottomBlueJpeg(width: number, height: number, orientation: number): Uint8Array<ArrayBuffer> {
  const baseJpeg = withPdfHandles((own) => {
    const pm = own(new mupdf.Pixmap(mupdf.ColorSpace.DeviceRGB, [0, 0, width, height], false))
    const px = pm.getPixels()
    for (let y = 0; y < height; y += 1) {
      const isTop = y < height / 2
      for (let x = 0; x < width; x += 1) {
        const i = (y * width + x) * 3
        px[i] = isTop ? 255 : 0
        px[i + 1] = 0
        px[i + 2] = isTop ? 0 : 255
      }
    }
    return Uint8Array.from(pm.asJPEG(95, false))
  })
  const app1 = makeApp1Segment(makeExifPayload(orientation, 'II'))
  const out = new Uint8Array(baseJpeg.length + app1.length)
  // Insert APP1 EXIF segment right after SOI (FF D8).
  out.set(baseJpeg.subarray(0, 2), 0)
  out.set(app1, 2)
  out.set(baseJpeg.subarray(2), 2 + app1.length)
  return out
}

function applyExifOrientationToRgb(
  src: Uint8Array,
  srcW: number,
  srcH: number,
  orientation: number,
): { width: number; height: number; pixels: Uint8Array } {
  const swapped = orientation >= 5 && orientation <= 8
  const dstW = swapped ? srcH : srcW
  const dstH = swapped ? srcW : srcH
  const dst = new Uint8Array(dstW * dstH * 3)
  for (let y = 0; y < srcH; y += 1) {
    for (let x = 0; x < srcW; x += 1) {
      let dx = x
      let dy = y
      if (orientation === 3) {
        dx = srcW - 1 - x
        dy = srcH - 1 - y
      } else if (orientation === 6) {
        // 90° clockwise: top edge moves to right edge.
        dx = srcH - 1 - y
        dy = x
      } else if (orientation === 8) {
        // 90° counter-clockwise: top edge moves to left edge.
        dx = y
        dy = srcW - 1 - x
      }
      const si = (y * srcW + x) * 3
      const di = (dy * dstW + dx) * 3
      dst[di] = src[si]!
      dst[di + 1] = src[si + 1]!
      dst[di + 2] = src[si + 2]!
    }
  }
  return { width: dstW, height: dstH, pixels: dst }
}

function encodeRgbPixelsAsJpeg(pixels: Uint8Array, width: number, height: number, quality: number): Uint8Array<ArrayBuffer> {
  return withPdfHandles((own) => {
    const pm = own(new mupdf.Pixmap(mupdf.ColorSpace.DeviceRGB, [0, 0, width, height], false))
    pm.getPixels().set(pixels)
    return Uint8Array.from(pm.asJPEG(Math.max(1, Math.min(100, Math.round(quality * 100))), false))
  })
}

function sampleAnnotationPixel(
  pixmap: InstanceType<typeof mupdf.Pixmap>,
  rect: [number, number, number, number],
  fx: number,
  fy: number,
): [number, number, number] {
  const w = pixmap.getWidth()
  const h = pixmap.getHeight()
  const n = pixmap.getNumberOfComponents()
  const data = pixmap.getPixels()
  const x = Math.min(w - 1, Math.max(0, Math.floor(rect[0] + (rect[2] - rect[0]) * fx)))
  const y = Math.min(h - 1, Math.max(0, Math.floor(rect[1] + (rect[3] - rect[1]) * fy)))
  const i = (y * w + x) * n
  return [data[i]!, data[i + 1]!, data[i + 2]!]
}

function assertRgbNear(actual: [number, number, number], expected: [number, number, number], label: string): void {
  const tolerance = 30
  for (let c = 0; c < 3; c += 1) {
    assert.ok(
      Math.abs(actual[c]! - expected[c]!) <= tolerance,
      `${label}: channel ${c} mismatch (actual=${JSON.stringify(actual)}, expected=${JSON.stringify(expected)})`,
    )
  }
}

async function withMuPdfCanvasAdapter(
  fn: (stats: {
    bitmapCalls: number
    bitmapCloses: number
    canvases: Array<{ width: number; height: number }>
    qualities: number[]
    setOversizeFirstBlob: (enabled: boolean) => void
  }) => Promise<void>,
): Promise<void> {
  const origCreateImageBitmap = Object.getOwnPropertyDescriptor(globalThis, 'createImageBitmap')
  const origDocument = Object.getOwnPropertyDescriptor(globalThis, 'document')
  let oversizeFirstBlob = false
  const stats = {
    bitmapCalls: 0,
    bitmapCloses: 0,
    canvases: [] as Array<{ width: number; height: number }>,
    qualities: [] as number[],
    setOversizeFirstBlob(enabled: boolean) {
      oversizeFirstBlob = enabled
    },
  }
  try {
    Object.defineProperty(globalThis, 'createImageBitmap', {
      configurable: true,
      value: async (blob: Blob, options?: ImageBitmapOptions): Promise<DecodedRgbBitmap> => {
        stats.bitmapCalls += 1
        assert.equal(
          options?.imageOrientation,
          'from-image',
          'normalizeJpegExifOrientation must decode with imageOrientation: "from-image"',
        )
        const bytes = new Uint8Array(await blob.arrayBuffer())
        const orientation = readJpegExifOrientationFromBytes(bytes) ?? 1
        const decoded = withPdfHandles((own) => {
          const img = own(new mupdf.Image(bytes))
          const pm = own(img.toPixmap())
          const rgb = pm.getNumberOfComponents() === 3
            ? Uint8Array.from(pm.getPixels())
            : (() => {
                const n = pm.getNumberOfComponents()
                const src = pm.getPixels()
                const out = new Uint8Array(pm.getWidth() * pm.getHeight() * 3)
                for (let p = 0; p < pm.getWidth() * pm.getHeight(); p += 1) {
                  out[p * 3] = src[p * n]!
                  out[p * 3 + 1] = src[p * n + 1]!
                  out[p * 3 + 2] = src[p * n + 2]!
                }
                return out
              })()
          return applyExifOrientationToRgb(rgb, pm.getWidth(), pm.getHeight(), orientation)
        })
        return {
          width: decoded.width,
          height: decoded.height,
          pixels: decoded.pixels,
          close() {
            stats.bitmapCloses += 1
          },
        }
      },
    })
    Object.defineProperty(globalThis, 'document', {
      configurable: true,
      value: {
        createElement(tag: string) {
          assert.equal(tag, 'canvas')
          let drawn: DecodedRgbBitmap | null = null
          const canvasStub = {
            width: 0,
            height: 0,
            getContext(kind: string) {
              assert.equal(kind, '2d')
              return {
                drawImage(bitmap: DecodedRgbBitmap) {
                  drawn = bitmap
                },
              }
            },
            toBlob(cb: (blob: Blob | null) => void, mimeType?: string, quality?: number) {
              assert.equal(mimeType, 'image/jpeg')
              const q = quality ?? 0.92
              stats.qualities.push(q)
              if (oversizeFirstBlob && q > 0.9) {
                const fakeBigBlob = {
                  size: MAX_IMAGE_BYTES + 1,
                  async arrayBuffer() {
                    return new ArrayBuffer(MAX_IMAGE_BYTES + 1)
                  },
                } as unknown as Blob
                cb(fakeBigBlob)
                return
              }
              assert.ok(drawn, 'drawImage must be called before toBlob')
              const jpegBytes = encodeRgbPixelsAsJpeg(drawn.pixels, canvasStub.width, canvasStub.height, q)
              cb(new Blob([jpegBytes], { type: 'image/jpeg' }))
            },
          }
          stats.canvases.push(canvasStub)
          return canvasStub
        },
      },
    })
    await fn(stats)
  } finally {
    if (origCreateImageBitmap) {
      Object.defineProperty(globalThis, 'createImageBitmap', origCreateImageBitmap)
    } else {
      Reflect.deleteProperty(globalThis, 'createImageBitmap')
    }
    if (origDocument) {
      Object.defineProperty(globalThis, 'document', origDocument)
    } else {
      Reflect.deleteProperty(globalThis, 'document')
    }
  }
}

function renderPreparedImageIntoPdfAndSample(
  prepared: NonNullable<Awaited<ReturnType<typeof preparePdfImage>>>,
  samples: Array<{ fx: number; fy: number; expected: [number, number, number]; label: string }>,
): void {
  withPdfHandles((own) => {
    const doc = own(new mupdf.PDFDocument())
    const pageObj = own(doc.addPage([0, 0, CANONICAL_PAGE.width, CANONICAL_PAGE.height], 0, {}, ''))
    doc.insertPage(-1, pageObj)
    doc.enableJournal()
    const state: OpenDocumentState = {
      documentId: 'exif-orientation-test',
      document: doc,
      encrypted: false,
      authenticated: true,
      journalEnabled: true,
      savedJournalPosition: 0,
      fonts: new PdfFontLruCache(),
      fontDescriptors: new Map(),
    }
    try {
      withOperation(state, 'Insert EXIF-normalized JPEG', () => {
        createImageAnnotation(state, prepared.record, prepared.data)
      })
      const page = own(doc.loadPage(0))
      const rect = denormalizeRect(page, prepared.record.rect)
      const pixmap = own(page.toPixmap(mupdf.Matrix.identity, mupdf.ColorSpace.DeviceRGB, false, true))
      for (const sample of samples) {
        const rgb = sampleAnnotationPixel(pixmap, rect, sample.fx, sample.fy)
        assertRgbNear(rgb, sample.expected, sample.label)
      }
    } finally {
      state.fonts.clear()
      state.fontDescriptors.clear()
    }
  })
}

async function verifyJpegExifBakingEndToEnd(): Promise<void> {
  await initializeMuPdf()

  await withMuPdfCanvasAdapter(async (stats) => {
    // 1. EXIF Orientation=6 (90° CW): 200x100 top-red/bottom-blue -> 100x200 left-blue/right-red.
    const jpeg6 = buildTopRedBottomBlueJpeg(200, 100, 6)
    const prepared6 = await preparePdfImage(
      new File([jpeg6], 'orient-6.jpg', { type: 'image/jpeg' }),
      'en',
      { pageIndex: 0, width: CANONICAL_PAGE.width, height: CANONICAL_PAGE.height, rotation: 0 },
      () => true,
    )
    assert.ok(prepared6, 'Orientation=6 preparePdfImage returned null')
    assert.equal(prepared6.record.mimeType, 'image/jpeg')
    assert.equal(
      readJpegExifOrientationFromBytes(new Uint8Array(prepared6.data)),
      null,
      'Orientation=6 output JPEG must not retain a non-1 EXIF orientation tag',
    )
    withPdfHandles((own) => {
      const img = own(new mupdf.Image(new Uint8Array(prepared6.data)))
      assert.equal(img.getWidth(), 100, 'Orientation=6 output JPEG raw width must be 100')
      assert.equal(img.getHeight(), 200, 'Orientation=6 output JPEG raw height must be 200')
    })
    assertClose(
      (prepared6.record.rect.width * CANONICAL_PAGE.width) / (prepared6.record.rect.height * CANONICAL_PAGE.height),
      100 / 200,
      'Orientation=6 placement box aspect ratio',
    )
    renderPreparedImageIntoPdfAndSample(prepared6, [
      { fx: 0.2, fy: 0.5, expected: [0, 0, 255], label: 'Orientation=6 left-middle must be blue' },
      { fx: 0.8, fy: 0.5, expected: [255, 0, 0], label: 'Orientation=6 right-middle must be red' },
    ])
    assert.equal(stats.bitmapCloses, 1, 'Orientation=6 bitmap must be closed in finally')
    assert.equal(stats.canvases[0]!.width, 0, 'Orientation=6 canvas width must be reset to 0 in finally')
    assert.equal(stats.canvases[0]!.height, 0, 'Orientation=6 canvas height must be reset to 0 in finally')

    // 2. EXIF Orientation=8 (90° CCW): 200x100 top-red/bottom-blue -> 100x200 left-red/right-blue.
    const jpeg8 = buildTopRedBottomBlueJpeg(200, 100, 8)
    const prepared8 = await preparePdfImage(
      new File([jpeg8], 'orient-8.jpg', { type: 'image/jpeg' }),
      'en',
      { pageIndex: 0, width: CANONICAL_PAGE.width, height: CANONICAL_PAGE.height, rotation: 0 },
      () => true,
    )
    assert.ok(prepared8, 'Orientation=8 preparePdfImage returned null')
    assert.equal(readJpegExifOrientationFromBytes(new Uint8Array(prepared8.data)), null)
    withPdfHandles((own) => {
      const img = own(new mupdf.Image(new Uint8Array(prepared8.data)))
      assert.equal(img.getWidth(), 100, 'Orientation=8 output JPEG raw width must be 100')
      assert.equal(img.getHeight(), 200, 'Orientation=8 output JPEG raw height must be 200')
    })
    renderPreparedImageIntoPdfAndSample(prepared8, [
      { fx: 0.2, fy: 0.5, expected: [255, 0, 0], label: 'Orientation=8 left-middle must be red' },
      { fx: 0.8, fy: 0.5, expected: [0, 0, 255], label: 'Orientation=8 right-middle must be blue' },
    ])

    // 3. EXIF Orientation=3 (180°): 200x100 top-red/bottom-blue -> 200x100 top-blue/bottom-red.
    const jpeg3 = buildTopRedBottomBlueJpeg(200, 100, 3)
    const prepared3 = await preparePdfImage(
      new File([jpeg3], 'orient-3.jpg', { type: 'image/jpeg' }),
      'en',
      { pageIndex: 0, width: CANONICAL_PAGE.width, height: CANONICAL_PAGE.height, rotation: 0 },
      () => true,
    )
    assert.ok(prepared3, 'Orientation=3 preparePdfImage returned null')
    assert.equal(readJpegExifOrientationFromBytes(new Uint8Array(prepared3.data)), null)
    withPdfHandles((own) => {
      const img = own(new mupdf.Image(new Uint8Array(prepared3.data)))
      assert.equal(img.getWidth(), 200, 'Orientation=3 output JPEG raw width must be 200')
      assert.equal(img.getHeight(), 100, 'Orientation=3 output JPEG raw height must be 100')
    })
    renderPreparedImageIntoPdfAndSample(prepared3, [
      { fx: 0.5, fy: 0.2, expected: [0, 0, 255], label: 'Orientation=3 top-middle must be blue' },
      { fx: 0.5, fy: 0.8, expected: [255, 0, 0], label: 'Orientation=3 bottom-middle must be red' },
    ])

    // 4. EXIF Orientation=1: zero re-encoding pass-through (returns original ArrayBuffer reference).
    const callsBeforeOrient1 = stats.bitmapCalls
    const jpeg1 = buildTopRedBottomBlueJpeg(200, 100, 1)
    const originalBuffer = jpeg1.buffer.slice(0)
    const file1 = new File([jpeg1], 'orient-1.jpg', { type: 'image/jpeg' })
    Object.defineProperty(file1, 'arrayBuffer', {
      value: async () => originalBuffer,
    })
    const prepared1 = await preparePdfImageBytes(file1, 'en', () => true)
    assert.ok(prepared1, 'Orientation=1 preparePdfImageBytes returned null')
    assert.equal(stats.bitmapCalls, callsBeforeOrient1, 'Orientation=1 must not invoke createImageBitmap')
    assert.equal(prepared1.data, originalBuffer, 'Orientation=1 must return original ArrayBuffer reference')

    // 5. Quality fallback when 0.92 output exceeds MAX_IMAGE_BYTES.
    stats.qualities.length = 0
    stats.setOversizeFirstBlob(true)
    const preparedFallback = await preparePdfImageBytes(
      new File([jpeg6], 'orient-6-large.jpg', { type: 'image/jpeg' }),
      'en',
      () => true,
    )
    stats.setOversizeFirstBlob(false)
    assert.ok(preparedFallback, 'Quality fallback preparePdfImageBytes returned null')
    assert.deepEqual(stats.qualities, [0.92, 0.85], 'Oversized 0.92 JPEG must retry once at 0.85')
  })
}

async function main(): Promise<void> {
  await verifyRotationInvariance('wide-400x100', 400, 100, true)
  await verifyRotationInvariance('wide-200x50', 200, 50, true)
  await verifyRotationInvariance('tall-100x400', 100, 400, true)
  await verifyRotationInvariance('very-tall-200x2000', 200, 2000, true)
  await verifyRotationInvariance('panoramic-2000x10', 2000, 10, false)
  await verifyJpegExifOrientation()
  await verifyJpegExifBakingEndToEnd()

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
