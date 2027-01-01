import assert from 'node:assert/strict'
import { deflateRawSync } from 'node:zlib'
import ExcelJS from 'exceljs'
import JSZip from 'jszip'
import {
  sheetsToXlsxBuffer,
  validateXlsxZipArchive,
  xlsxBufferToSheets,
  xlsxBufferToSheetsWithMetadata,
} from '../src/lightweight-office/utils/xlsx-convert'
import { fingerprintExcelSheets } from '../src/lightweight-office/utils/excel-dirty'
import { importXlsxWorkbook } from '../src/lightweight-office/utils/xlsx-import-client'
import {
  classifyXlsxImportError,
  countSheetCells,
  decodeXlsxImportPayload,
  encodeXlsxImportPayload,
  type XlsxImportWorkerRequest,
  type XlsxImportWorkerResponse,
} from '../src/lightweight-office/utils/xlsx-import-protocol'
import { extractWorkbookMetadataFromSheets } from '../src/lightweight-office/utils/xlsx-defined-names'
import { AppError } from '../src/platform/app-error'
import { applyFortuneImages, collectFortuneImages } from '../src/lightweight-office/utils/xlsx-images'

// Valid 1x1 raster payloads (magic-byte verified).
const PNG_1X1_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='
const GIF_1X1_BASE64 =
  'R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7'
const JPEG_1X1_BASE64 =
  '/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/wAALCAABAAEBAREA/8QAFAABAAAAAAAAAAAAAAAAAAAACf/EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAD8AVN//2Q=='

const PNG_1X1_BYTES = new Uint8Array(Buffer.from(PNG_1X1_BASE64, 'base64'))
const GIF_1X1_BYTES = new Uint8Array(Buffer.from(GIF_1X1_BASE64, 'base64'))
const JPEG_1X1_BYTES = new Uint8Array(Buffer.from(JPEG_1X1_BASE64, 'base64'))

async function buildMinimalXlsxBuffer(): Promise<ArrayBuffer> {
  const wb = new ExcelJS.Workbook()
  const ws = wb.addWorksheet('Sheet1')
  ws.getCell('A1').value = 'ok'
  const raw = await wb.xlsx.writeBuffer()
  const bytes = new Uint8Array(raw as ArrayBuffer | Uint8Array)
  return bytes.slice().buffer
}

function concatBytes(chunks: Uint8Array[]): Uint8Array {
  let total = 0
  for (const chunk of chunks) total += chunk.byteLength
  const out = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    out.set(chunk, offset)
    offset += chunk.byteLength
  }
  return out
}

interface SyntheticZipEntry {
  name: string
  compressedSize: number
  uncompressedSize: number
  compressionMethod?: number
  useZip64Sizes?: boolean
}

/**
 * Builds a minimal valid-structure ZIP (local headers + central directory + EOCD)
 * without allocating multi-megabyte uncompressed payloads in RAM.
 */
function buildSyntheticCentralDirectoryZip(
  entries: SyntheticZipEntry[],
  options?: { comment?: Uint8Array },
): ArrayBuffer {
  const encoder = new TextEncoder()
  const localParts: Uint8Array[] = []
  const cdParts: Uint8Array[] = []
  let localOffset = 0

  for (const entry of entries) {
    const nameBytes = encoder.encode(entry.name)
    const method = entry.compressionMethod ?? 8
    const lfh = new Uint8Array(30 + nameBytes.byteLength)
    const lfhView = new DataView(lfh.buffer)
    lfhView.setUint32(0, 0x04034b50, true)
    lfhView.setUint16(4, 20, true)
    lfhView.setUint16(8, method, true)
    lfhView.setUint32(18, Math.min(entry.compressedSize, 0xffffffff), true)
    lfhView.setUint32(22, Math.min(entry.uncompressedSize, 0xffffffff), true)
    lfhView.setUint16(26, nameBytes.byteLength, true)
    lfh.set(nameBytes, 30)
    localParts.push(lfh)

    let extra = new Uint8Array(0)
    let cdComp = entry.compressedSize
    let cdUncomp = entry.uncompressedSize
    if (entry.useZip64Sizes || entry.uncompressedSize > 0xffffffff || entry.compressedSize > 0xffffffff) {
      extra = new Uint8Array(4 + 16)
      const exView = new DataView(extra.buffer)
      exView.setUint16(0, 0x0001, true)
      exView.setUint16(2, 16, true)
      exView.setUint32(4, entry.uncompressedSize >>> 0, true)
      exView.setUint32(8, Math.floor(entry.uncompressedSize / 0x100000000), true)
      exView.setUint32(12, entry.compressedSize >>> 0, true)
      exView.setUint32(16, Math.floor(entry.compressedSize / 0x100000000), true)
      cdUncomp = 0xffffffff
      cdComp = 0xffffffff
    }

    const cdh = new Uint8Array(46 + nameBytes.byteLength + extra.byteLength)
    const cdView = new DataView(cdh.buffer)
    cdView.setUint32(0, 0x02014b50, true)
    cdView.setUint16(4, 45, true)
    cdView.setUint16(6, 45, true)
    cdView.setUint16(10, method, true)
    cdView.setUint32(20, cdComp, true)
    cdView.setUint32(24, cdUncomp, true)
    cdView.setUint16(28, nameBytes.byteLength, true)
    cdView.setUint16(30, extra.byteLength, true)
    cdView.setUint32(42, localOffset, true)
    cdh.set(nameBytes, 46)
    cdh.set(extra, 46 + nameBytes.byteLength)
    cdParts.push(cdh)

    localOffset += lfh.byteLength
  }

  const cdBytes = concatBytes(cdParts)
  const comment = options?.comment ?? new Uint8Array(0)
  const eocd = new Uint8Array(22 + comment.byteLength)
  const eocdView = new DataView(eocd.buffer)
  eocdView.setUint32(0, 0x06054b50, true)
  eocdView.setUint16(8, Math.min(entries.length, 0xffff), true)
  eocdView.setUint16(10, Math.min(entries.length, 0xffff), true)
  eocdView.setUint32(12, cdBytes.byteLength, true)
  eocdView.setUint32(16, localOffset, true)
  eocdView.setUint16(20, comment.byteLength, true)
  eocd.set(comment, 22)

  return concatBytes([...localParts, cdBytes, eocd]).slice().buffer
}

function appendZipComment(zipBuffer: ArrayBuffer, comment: Uint8Array): ArrayBuffer {
  const bytes = new Uint8Array(zipBuffer)
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  let eocdOffset = -1
  for (let pos = bytes.byteLength - 22; pos >= Math.max(0, bytes.byteLength - 22 - 65535); pos--) {
    if (view.getUint32(pos, true) === 0x06054b50) {
      const existingLen = view.getUint16(pos + 20, true)
      if (pos + 22 + existingLen === bytes.byteLength) {
        eocdOffset = pos
        break
      }
    }
  }
  assert.ok(eocdOffset >= 0, 'Expected EOCD in source XLSX')
  const out = new Uint8Array(eocdOffset + 22 + comment.byteLength)
  out.set(bytes.subarray(0, eocdOffset + 22), 0)
  out.set(comment, eocdOffset + 22)
  new DataView(out.buffer).setUint16(eocdOffset + 20, comment.byteLength, true)
  return out.buffer
}

function createMockWorkbookAndSheet(
  entries: Array<{
    imageId: number
    extension?: string
    buffer?: ArrayBuffer | ArrayBufferView
    base64?: string
    width?: number
    height?: number
  }>,
) {
  const byId = new Map<number, { extension?: string; buffer?: ArrayBuffer | ArrayBufferView; base64?: string }>()
  const sheetImages = entries.map((item) => {
    byId.set(item.imageId, {
      extension: item.extension,
      buffer: item.buffer,
      base64: item.base64,
    })
    return {
      imageId: String(item.imageId),
      range: {
        tl: { nativeCol: 0, nativeRow: 0, nativeColOff: 0, nativeRowOff: 0 },
        ext: { width: item.width ?? 64, height: item.height ?? 64 },
      },
    }
  })
  const workbook = {
    getImage(id: number) {
      return byId.get(id)
    },
  } as unknown as ExcelJS.Workbook
  const worksheet = {
    getImages() {
      return sheetImages
    },
  } as unknown as ExcelJS.Worksheet
  return { workbook, worksheet }
}

async function run() {
  // 1. ZIP entry-count overflow (> 4,096 entries) on a valid XLSX base
  {
    const baseZip = await JSZip.loadAsync(await buildMinimalXlsxBuffer())
    for (let i = 0; i < 4_100; i++) {
      baseZip.file(`xl/extra/e${i}.txt`, '')
    }
    const overflowEntriesBuf = await baseZip.generateAsync({ type: 'arraybuffer' })
    await assert.rejects(
      () => xlsxBufferToSheets(overflowEntriesBuf),
      /entries|entry count|too many/i,
      'XLSX with > 4,096 ZIP entries must be rejected before decompression',
    )
  }

  // 2. Single-entry uncompressed-size overflow (> 32 MiB) & ZIP64 extended size overflow
  {
    const singleOverflow = buildSyntheticCentralDirectoryZip([
      {
        name: 'xl/worksheets/sheet1.xml',
        compressedSize: 2 * 1024 * 1024,
        uncompressedSize: 33 * 1024 * 1024,
      },
    ])
    await assert.rejects(
      () => xlsxBufferToSheets(singleOverflow),
      /uncompressed|entry.*size|too large/i,
      'ZIP entry > 32 MiB uncompressed must be rejected',
    )

    const zip64Overflow = buildSyntheticCentralDirectoryZip([
      {
        name: 'xl/worksheets/sheet1.xml',
        compressedSize: 4 * 1024 * 1024,
        uncompressedSize: 50 * 1024 * 1024,
        useZip64Sizes: true,
      },
    ])
    await assert.rejects(
      () => xlsxBufferToSheets(zip64Overflow),
      /uncompressed|entry.*size|too large/i,
      'ZIP64 entry > 32 MiB uncompressed must be rejected',
    )
  }

  // 3. Total uncompressed-size overflow (> 100 MiB across multiple <= 32 MiB entries)
  {
    const totalOverflow = buildSyntheticCentralDirectoryZip([
      { name: 'xl/a.bin', compressedSize: 1 * 1024 * 1024, uncompressedSize: 30 * 1024 * 1024 },
      { name: 'xl/b.bin', compressedSize: 1 * 1024 * 1024, uncompressedSize: 30 * 1024 * 1024 },
      { name: 'xl/c.bin', compressedSize: 1 * 1024 * 1024, uncompressedSize: 30 * 1024 * 1024 },
      { name: 'xl/d.bin', compressedSize: 1 * 1024 * 1024, uncompressedSize: 20 * 1024 * 1024 },
    ])
    await assert.rejects(
      () => xlsxBufferToSheets(totalOverflow),
      /uncompressed|total.*size|too large/i,
      'ZIP with > 100 MiB total uncompressed size must be rejected',
    )
  }

  // 4. High compression ratio (> 100x for entries > 1 MiB uncompressed)
  {
    const baseZip = await JSZip.loadAsync(await buildMinimalXlsxBuffer())
    // 2 MiB of zeros compresses to ~2 KiB (> 1000x ratio)
    const bombPayload = new Uint8Array(2 * 1024 * 1024)
    const deflated = deflateRawSync(bombPayload)
    assert.ok(bombPayload.byteLength / deflated.byteLength > 100)
    baseZip.file('xl/bomb.bin', bombPayload, { compression: 'DEFLATE', compressionOptions: { level: 9 } })
    const ratioBombBuf = await baseZip.generateAsync({ type: 'arraybuffer' })
    await assert.rejects(
      () => xlsxBufferToSheets(ratioBombBuf),
      /ratio|compression/i,
      'XLSX with > 100x compression ratio on > 1 MiB entry must be rejected',
    )
  }

  // 5. Small XML/binary entry (<= 1 MiB) with high compression ratio is allowed,
  //    and multi-byte ZIP comments (including embedded EOCD bytes) are handled.
  {
    const baseZip = await JSZip.loadAsync(await buildMinimalXlsxBuffer())
    baseZip.file('xl/small-zeros.bin', new Uint8Array(512 * 1024), {
      compression: 'DEFLATE',
      compressionOptions: { level: 9 },
    })
    const withSmallEntry = await baseZip.generateAsync({ type: 'arraybuffer' })
    const utf8Comment = new TextEncoder().encode('多字节注释-spreadsheet-comment-🎉')
    const commentedXlsx = appendZipComment(withSmallEntry, utf8Comment)
    const sheets = await xlsxBufferToSheets(commentedXlsx)
    assert.equal(sheets.length, 1)
    assert.equal(sheets[0].celldata?.[0]?.v?.v, 'ok')

    // Even if a ZIP comment contains raw EOCD signature bytes (50 4B 05 06),
    // validateXlsxZipArchive must locate the real EOCD by verifying comment length.
    const fakeEocdInComment = concatBytes([
      new TextEncoder().encode('多字节注释-'),
      new Uint8Array([0x50, 0x4b, 0x05, 0x06, 0x00, 0x00]),
      new TextEncoder().encode('-tail'),
    ])
    const commentedWithFakeSig = appendZipComment(withSmallEntry, fakeEocdInComment)
    validateXlsxZipArchive(commentedWithFakeSig)
  }

  // 6. SVG and HTML image payloads & disguised .png SVG payloads are skipped
  {
    const svgBytes = new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>')
    const htmlBytes = new TextEncoder().encode('<!doctype html><script>alert(1)</script>')
    const { workbook, worksheet } = createMockWorkbookAndSheet([
      { imageId: 1, extension: 'svg', buffer: svgBytes },
      { imageId: 2, extension: 'html', buffer: htmlBytes },
      { imageId: 3, extension: 'png', buffer: svgBytes }, // disguised .png SVG
      { imageId: 4, extension: 'png', base64: `data:image/svg+xml;base64,${Buffer.from(svgBytes).toString('base64')}` },
      { imageId: 5, extension: 'jpeg', buffer: PNG_1X1_BYTES }, // mismatched extension vs magic bytes
      { imageId: 6, extension: 'png', buffer: PNG_1X1_BYTES }, // valid PNG should survive
    ])
    const images = collectFortuneImages(workbook, worksheet, undefined)
    assert.equal(images?.length, 1, 'Only valid magic-byte-verified PNG should be kept')
    assert.ok(images?.[0]?.src.startsWith('data:image/png;base64,'))
  }

  // 7. Oversized single image (> 10 MiB) and cumulative total (> 32 MiB)
  {
    const oversizedPng = new Uint8Array(10 * 1024 * 1024 + 16)
    oversizedPng.set(PNG_1X1_BYTES.subarray(0, 8), 0)

    const largeValidPng = new Uint8Array(9 * 1024 * 1024)
    largeValidPng.set(PNG_1X1_BYTES.subarray(0, 8), 0)

    const { workbook, worksheet } = createMockWorkbookAndSheet([
      { imageId: 1, extension: 'png', buffer: oversizedPng }, // > 10 MiB -> skipped
      { imageId: 2, extension: 'png', buffer: largeValidPng }, // 9 MiB -> kept (total 9)
      { imageId: 3, extension: 'png', buffer: largeValidPng }, // 9 MiB -> kept (total 18)
      { imageId: 4, extension: 'png', buffer: largeValidPng }, // 9 MiB -> kept (total 27)
      { imageId: 5, extension: 'png', buffer: largeValidPng }, // 9 MiB -> would be 36 MiB > 32 MiB -> skipped
      { imageId: 6, extension: 'png', buffer: PNG_1X1_BYTES }, // tiny -> fits in remaining 5 MiB -> kept
    ])
    const images = collectFortuneImages(workbook, worksheet, undefined)
    assert.equal(images?.length, 4, 'Oversized single image and over-budget 4th 9 MiB image must be skipped')
  }

  // 8. Excess image counts (> 100 images per sheet -> capped at 100)
  {
    const manyEntries = Array.from({ length: 120 }, (_, i) => ({
      imageId: i + 1,
      extension: 'png',
      buffer: PNG_1X1_BYTES,
    }))
    const { workbook, worksheet } = createMockWorkbookAndSheet(manyEntries)
    const images = collectFortuneImages(workbook, worksheet, undefined)
    assert.equal(images?.length, 100, 'Sheet images must be capped at MAX_SHEET_IMAGES (100)')
  }

  // 9. Valid PNG, JPEG, and GIF workbook round-trip
  {
    const wb = new ExcelJS.Workbook()
    const ws = wb.addWorksheet('Images')
    ws.getCell('A1').value = 'rasters'
    const pngId = wb.addImage({ extension: 'png', base64: PNG_1X1_BASE64 })
    const jpegId = wb.addImage({ extension: 'jpeg', base64: JPEG_1X1_BASE64 })
    const gifId = wb.addImage({ extension: 'gif', base64: GIF_1X1_BASE64 })
    ws.addImage(pngId, { tl: { col: 0, row: 1 }, ext: { width: 20, height: 20 } })
    ws.addImage(jpegId, { tl: { col: 2, row: 1 }, ext: { width: 24, height: 24 } })
    ws.addImage(gifId, { tl: { col: 4, row: 1 }, ext: { width: 28, height: 28 } })

    const raw = await wb.xlsx.writeBuffer()
    const imported = await xlsxBufferToSheets(new Uint8Array(raw as ArrayBuffer | Uint8Array).slice().buffer)
    assert.equal(imported.length, 1)
    assert.equal(imported[0].images?.length, 3)
    assert.ok(imported[0].images?.[0]?.src.startsWith('data:image/png;base64,'))
    assert.ok(imported[0].images?.[1]?.src.startsWith('data:image/jpeg;base64,'))
    assert.ok(imported[0].images?.[2]?.src.startsWith('data:image/gif;base64,'))

    const reExported = await sheetsToXlsxBuffer(imported)
    const reImported = await xlsxBufferToSheets(reExported)
    assert.equal(reImported[0].images?.length, 3)
    assert.deepEqual(
      reImported[0].images?.map((img) => img.src.slice(0, img.src.indexOf(';'))),
      ['data:image/png', 'data:image/jpeg', 'data:image/gif'],
    )
    // Verify GIF magic bytes survived intact
    const gifB64 = reImported[0].images?.[2]?.src.split(',')[1] ?? ''
    assert.deepEqual(new Uint8Array(Buffer.from(gifB64, 'base64')).subarray(0, 6), GIF_1X1_BYTES.subarray(0, 6))
    const jpegB64 = reImported[0].images?.[1]?.src.split(',')[1] ?? ''
    assert.deepEqual(new Uint8Array(Buffer.from(jpegB64, 'base64')).subarray(0, 3), JPEG_1X1_BYTES.subarray(0, 3))
  }

  // 10. Case-insensitive Data URI parsing, unsupported formats, and empty payloads in collectFortuneImages
  {
    const { workbook, worksheet } = createMockWorkbookAndSheet([
      { imageId: 1, base64: `data:image/PNG;base64,${PNG_1X1_BASE64}` },
      { imageId: 2, base64: `  DATA:IMAGE/JPG;BASE64,${JPEG_1X1_BASE64}  ` },
      { imageId: 3, extension: 'jpg', base64: `data:image/JPEG;base64,${JPEG_1X1_BASE64}` },
      { imageId: 4, base64: `data:image/GiF;base64,${GIF_1X1_BASE64}` },
      { imageId: 5, base64: `data:image/webp;base64,${PNG_1X1_BASE64}` }, // unsupported format -> skipped
      { imageId: 6, base64: `data:image/svg+xml;base64,${Buffer.from('<svg/>').toString('base64')}` }, // unsupported -> skipped
      { imageId: 7, base64: 'data:image/png;base64,' }, // empty payload -> skipped
      { imageId: 8, base64: 'data:image/png;base64,   ' }, // whitespace-only payload -> skipped
    ])
    const images = collectFortuneImages(workbook, worksheet, undefined)
    assert.equal(images?.length, 4, 'Only valid png/jpg/jpeg/gif Data URIs should be collected')
    assert.deepEqual(
      images?.map((img) => img.src),
      [
        `data:image/png;base64,${PNG_1X1_BASE64}`,
        `data:image/jpeg;base64,${JPEG_1X1_BASE64}`,
        `data:image/jpeg;base64,${JPEG_1X1_BASE64}`,
        `data:image/gif;base64,${GIF_1X1_BASE64}`,
      ],
    )
  }

  // 11. applyFortuneImages Data URI normalization (case-insensitive, jpg->jpeg, rejections, no-trim boundary)
  {
    const addedImages: Array<{ extension: string; base64: string }> = []
    const placedIds: number[] = []
    const mockWorkbook = {
      addImage(img: { extension: string; base64: string }) {
        addedImages.push(img)
        return addedImages.length
      },
    } as unknown as ExcelJS.Workbook
    const mockWorksheet = {
      addImage(id: number) {
        placedIds.push(id)
      },
    } as unknown as ExcelJS.Worksheet

    applyFortuneImages(mockWorkbook, mockWorksheet, {
      name: 'Images',
      images: [
        { id: '1', left: 0, top: 0, width: 20, height: 20, src: `data:image/PNG;base64,${PNG_1X1_BASE64}` },
        { id: '2', left: 30, top: 0, width: 20, height: 20, src: `data:image/jpg;base64,${JPEG_1X1_BASE64}` },
        { id: '3', left: 60, top: 0, width: 20, height: 20, src: `DATA:IMAGE/JPG;BASE64,${JPEG_1X1_BASE64}` },
        { id: '4', left: 90, top: 0, width: 20, height: 20, src: `data:image/JPEG;base64,${JPEG_1X1_BASE64}` },
        { id: '5', left: 120, top: 0, width: 20, height: 20, src: `data:image/GiF;base64,${GIF_1X1_BASE64}` },
        // Rejected cases: unsupported formats, empty payload, leading/trailing whitespace (applyFortuneImages does not trim)
        { id: '6', left: 150, top: 0, width: 20, height: 20, src: `data:image/webp;base64,${PNG_1X1_BASE64}` },
        { id: '7', left: 180, top: 0, width: 20, height: 20, src: `data:image/svg+xml;base64,${Buffer.from('<svg/>').toString('base64')}` },
        { id: '8', left: 210, top: 0, width: 20, height: 20, src: 'data:image/png;base64,' },
        { id: '9', left: 240, top: 0, width: 20, height: 20, src: ` data:image/png;base64,${PNG_1X1_BASE64}` },
      ],
    })

    assert.equal(placedIds.length, 5)
    assert.deepEqual(addedImages, [
      { extension: 'png', base64: PNG_1X1_BASE64 },
      { extension: 'jpeg', base64: JPEG_1X1_BASE64 },
      { extension: 'jpeg', base64: JPEG_1X1_BASE64 },
      { extension: 'jpeg', base64: JPEG_1X1_BASE64 },
      { extension: 'gif', base64: GIF_1X1_BASE64 },
    ])
  }

  // 12. bufferToBytes with non-zero byteOffset Uint8Array/Buffer/DataView sub-slices and ArrayBuffer
  {
    const wrapWithSentinel = (payload: Uint8Array, prefixLen: number, suffixLen: number) => {
      const backing = new Uint8Array(prefixLen + payload.byteLength + suffixLen)
      backing.fill(0xaa)
      backing.set(payload, prefixLen)
      return { backing, offset: prefixLen, length: payload.byteLength }
    }

    const pngWrap = wrapWithSentinel(PNG_1X1_BYTES, 7, 5)
    const pngSubarray = pngWrap.backing.subarray(pngWrap.offset, pngWrap.offset + pngWrap.length)

    const jpegWrap = wrapWithSentinel(JPEG_1X1_BYTES, 11, 9)
    const jpegBufferSlice = Buffer.from(jpegWrap.backing.buffer, jpegWrap.offset, jpegWrap.length)

    const gifWrap = wrapWithSentinel(GIF_1X1_BYTES, 4, 6)
    const gifDataView = new DataView(gifWrap.backing.buffer, gifWrap.offset, gifWrap.length)

    const pngArrayBuffer = PNG_1X1_BYTES.slice().buffer

    const { workbook, worksheet } = createMockWorkbookAndSheet([
      { imageId: 1, extension: 'png', buffer: pngSubarray },
      { imageId: 2, extension: 'jpg', buffer: jpegBufferSlice },
      { imageId: 3, extension: 'gif', buffer: gifDataView },
      { imageId: 4, extension: 'png', buffer: pngArrayBuffer },
    ])
    const images = collectFortuneImages(workbook, worksheet, undefined)
    assert.equal(images?.length, 4, 'All valid sub-slice views and ArrayBuffer payloads must be decoded')
    assert.deepEqual(
      images?.map((img) => img.src),
      [
        `data:image/png;base64,${PNG_1X1_BASE64}`,
        `data:image/jpeg;base64,${JPEG_1X1_BASE64}`,
        `data:image/gif;base64,${GIF_1X1_BASE64}`,
        `data:image/png;base64,${PNG_1X1_BASE64}`,
      ],
    )
  }

  // 13. Worker UTF-8 payload encode/decode roundtrip preserves sheets, metadata, and fingerprint
  {
    const wb = new ExcelJS.Workbook()
    const ws = wb.addWorksheet('WorkerRoundtrip')
    ws.getCell('A1').value = 42
    ws.getCell('B1').value = { formula: 'A1*2', result: 84 }
    ws.getCell('A1').note = 'worker-note'
    wb.definedNames.add('WorkerRoundtrip!$A$1', 'Answer')
    const raw = await wb.xlsx.writeBuffer()
    const buf = new Uint8Array(raw as ArrayBuffer | Uint8Array).slice().buffer

    const direct = await xlsxBufferToSheetsWithMetadata(buf)
    const directFingerprint = fingerprintExcelSheets(direct.sheets)
    const encodedBuffer = encodeXlsxImportPayload({
      sheets: direct.sheets,
      definedNames: direct.definedNames,
      workbookMetadata: direct.workbookMetadata,
    })
    assert.ok(encodedBuffer instanceof ArrayBuffer)
    assert.ok(encodedBuffer.byteLength > 0)

    const decoded = decodeXlsxImportPayload(encodedBuffer)
    assert.equal(fingerprintExcelSheets(decoded.sheets), directFingerprint)
    assert.equal(countSheetCells(decoded.sheets), countSheetCells(direct.sheets))
    assert.deepEqual(decoded.definedNames, direct.definedNames)
    assert.deepEqual(
      extractWorkbookMetadataFromSheets(decoded.sheets),
      direct.workbookMetadata,
    )
  }

  // 14. Structured error classification and main-thread fallback error propagation
  {
    assert.equal(
      classifyXlsxImportError(new Error('The spreadsheet file exceeds the maximum allowed size')).code,
      'file-too-large',
    )
    assert.equal(
      classifyXlsxImportError(new Error('The spreadsheet layout is too large to display')).code,
      'file-too-large',
    )
    assert.equal(
      classifyXlsxImportError(new Error('XLSX archive entry exceeds maximum compression ratio (100:1)')).code,
      'file-too-large',
    )
    assert.equal(
      classifyXlsxImportError(new Error('Invalid XLSX archive: missing ZIP end of central directory')).code,
      'conversion-failed',
    )

    const invalidBuf = new Uint8Array([1, 2, 3, 4]).buffer
    await assert.rejects(
      () => importXlsxWorkbook(invalidBuf, { forceWorker: true }),
      (err: unknown) => err instanceof AppError && err.code === 'conversion-failed',
    )

    const oversizedZip = buildSyntheticCentralDirectoryZip([
      { name: 'xl/worksheets/sheet1.xml', compressedSize: 100, uncompressedSize: 40 * 1024 * 1024 },
    ])
    await assert.rejects(
      () => importXlsxWorkbook(oversizedZip, { forceWorker: true }),
      (err: unknown) => err instanceof AppError && err.code === 'file-too-large',
    )
  }

  // 15. Worker constructor failure fallback and Transferable buffer ownership safety
  {
    const sampleBuf = await buildMinimalXlsxBuffer()
    const fallbackResult = await importXlsxWorkbook(sampleBuf, {
      forceWorker: true,
      createWorker: () => {
        throw new Error('Simulated Worker construction failure')
      },
    })
    assert.equal(fallbackResult.usedWorker, false)
    assert.equal(fallbackResult.sheets.length, 1)
    assert.ok(fallbackResult.provisionalFingerprint.startsWith('h64:'))

    const capturedTransfers: Transferable[] = []
    let terminatedCount = 0
    const makeFakeWorker = (): Worker => {
      const listeners = new Map<string, Set<(event: Event) => void>>()
      const fake = {
        addEventListener(type: string, listener: (event: Event) => void) {
          let set = listeners.get(type)
          if (!set) {
            set = new Set()
            listeners.set(type, set)
          }
          set.add(listener)
        },
        removeEventListener(type: string, listener: (event: Event) => void) {
          listeners.get(type)?.delete(listener)
        },
        postMessage(message: XlsxImportWorkerRequest, transfer?: Transferable[]) {
          if (transfer) {
            capturedTransfers.push(...transfer)
          }
          void xlsxBufferToSheetsWithMetadata(message.buffer).then((imported) => {
            const payloadBuffer = encodeXlsxImportPayload({
              sheets: imported.sheets,
              definedNames: imported.definedNames,
              workbookMetadata: imported.workbookMetadata,
            })
            const response: XlsxImportWorkerResponse = {
              requestId: message.requestId,
              ok: true,
              payloadBuffer,
              provisionalFingerprint: fingerprintExcelSheets(imported.sheets),
              hasUnsupportedCharts: imported.hasUnsupportedCharts,
              unsupportedChartCount: imported.unsupportedChartCount,
              cellCount: countSheetCells(imported.sheets),
            }
            const handlers = listeners.get('message')
            if (handlers) {
              for (const handler of handlers) {
                handler({ data: response } as MessageEvent<XlsxImportWorkerResponse>)
              }
            }
          })
        },
        terminate() {
          terminatedCount += 1
        },
      }
      return fake as unknown as Worker
    }

    // Default transfer=false must pass a cloned buffer, never the caller's shared buffer.
    const sharedBuf = await buildMinimalXlsxBuffer()
    const resNonTransfer = await importXlsxWorkbook(sharedBuf, {
      forceWorker: true,
      createWorker: makeFakeWorker,
    })
    assert.equal(resNonTransfer.usedWorker, true)
    assert.equal(capturedTransfers.length, 1)
    assert.notEqual(capturedTransfers[0], sharedBuf)
    assert.ok(resNonTransfer.serializedPayloadBuffer instanceof ArrayBuffer)

    // Explicit transfer=true hands over the caller's exclusive buffer directly.
    const ownedBuf = await buildMinimalXlsxBuffer()
    const resTransfer = await importXlsxWorkbook(ownedBuf, {
      forceWorker: true,
      transfer: true,
      createWorker: makeFakeWorker,
    })
    assert.equal(resTransfer.usedWorker, true)
    assert.equal(capturedTransfers.length, 2)
    assert.equal(capturedTransfers[1], ownedBuf)
    assert.equal(terminatedCount, 2)
  }

  // Helper to instrument JSZip.loadAsync and JSZipObject.prototype.async calls cleanly.
  const measureZipReads = async <T>(fn: () => Promise<T>): Promise<{
    result: T
    loadAsyncCount: number
    entryAsyncCounts: Map<string, number>
    entryStringAsyncCounts: Map<string, number>
  }> => {
    const zipStatic = JSZip as unknown as {
      loadAsync: (...args: unknown[]) => Promise<JSZip>
    }
    const probeZip = new JSZip()
    probeZip.file('probe.txt', 'ok')
    const zipObjProto = Object.getPrototypeOf(probeZip.file('probe.txt')) as {
      async: (this: { name?: string }, type: string, ...rest: unknown[]) => Promise<unknown>
    }
    const originalLoadAsync = zipStatic.loadAsync
    const originalObjAsync = zipObjProto.async

    let loadAsyncCount = 0
    const entryAsyncCounts = new Map<string, number>()
    const entryStringAsyncCounts = new Map<string, number>()

    zipStatic.loadAsync = function (...args: unknown[]): Promise<JSZip> {
      loadAsyncCount += 1
      return originalLoadAsync.apply(this, args)
    }
    zipObjProto.async = function (type: string, ...rest: unknown[]): Promise<unknown> {
      const entryName = typeof this?.name === 'string' ? this.name : ''
      if (entryName) {
        entryAsyncCounts.set(entryName, (entryAsyncCounts.get(entryName) ?? 0) + 1)
        if (type === 'string') {
          entryStringAsyncCounts.set(entryName, (entryStringAsyncCounts.get(entryName) ?? 0) + 1)
        }
      }
      return originalObjAsync.call(this, type, ...rest)
    }

    try {
      const result = await fn()
      return {
        result,
        loadAsyncCount,
        entryAsyncCounts,
        entryStringAsyncCounts,
      }
    } finally {
      zipStatic.loadAsync = originalLoadAsync
      zipObjProto.async = originalObjAsync
    }
  }

  // 16. Multi-feature 2-sheet workbook reuses shared per-sheet XML context and
  //     skips capturePreservedXlsxParts sheet XML decompression on unmodeled-free sheets.
  {
    const wb = new ExcelJS.Workbook()
    const ws1 = wb.addWorksheet('Sheet1')
    ws1.getCell('A1').value = 'Category'
    ws1.getCell('B1').value = 'Score'
    ws1.getCell('C1').value = 'Note'
    ws1.getCell('A2').value = 'Alpha'
    ws1.getCell('B2').value = 10
    ws1.getCell('C2').value = { formula: 'IF(B2>100,"high","")', result: '' }
    ws1.getCell('A3').value = 'Beta'
    ws1.getCell('B3').value = 25
    ws1.getRow(3).hidden = true
    ws1.autoFilter = 'A1:B3'
    ws1.getCell('B2').dataValidation = {
      type: 'whole',
      operator: 'between',
      formulae: [0, 100],
      allowBlank: true,
    }
    ws1.addConditionalFormatting({
      ref: 'B2:B3',
      rules: [
        {
          type: 'cellIs',
          operator: 'greaterThan',
          priority: 1,
          formulae: [15],
          style: { fill: { type: 'pattern', pattern: 'solid', bgColor: { argb: 'FFFFEB9C' } } },
        },
      ],
    })

    const ws2 = wb.addWorksheet('Sheet2')
    ws2.getCell('A1').value = 'Item'
    ws2.getCell('B1').value = 'Qty'
    ws2.getCell('A2').value = 'Pen'
    ws2.getCell('B2').value = 5

    const baseRaw = await wb.xlsx.writeBuffer()
    const zip = await JSZip.loadAsync(new Uint8Array(baseRaw as ArrayBuffer | Uint8Array))

    // Inject raw autoFilter filterColumn, whole-column DV sqref, and empty-string formula <v/> on Sheet1.
    const sheet1XmlOrig = await zip.file('xl/worksheets/sheet1.xml')!.async('string')
    const sheet1XmlPatched = sheet1XmlOrig
      .replace(
        /<autoFilter\b[^>]*\/>/,
        '<autoFilter ref="A1:B3"><filterColumn colId="0"><filters><filter val="Alpha"/></filters></filterColumn></autoFilter>',
      )
      .replace(
        'sqref="B2"',
        'sqref="B:B"',
      )
      .replace(
        /<c r="C2"[^>]*>[\s\S]*?<\/c>/,
        '<c r="C2" t="str"><f>IF(B2&gt;100,"high","")</f><v/></c>',
      )
    zip.file('xl/worksheets/sheet1.xml', sheet1XmlPatched)

    // Attach an unmodeled Excel Table (xl/tables/table1.xml) to Sheet2 only.
    const sheet2XmlOrig = await zip.file('xl/worksheets/sheet2.xml')!.async('string')
    zip.file(
      'xl/worksheets/sheet2.xml',
      sheet2XmlOrig.replace(
        '</worksheet>',
        '<tableParts count="1"><tablePart r:id="rIdTable1"/></tableParts></worksheet>',
      ),
    )
    zip.file(
      'xl/worksheets/_rels/sheet2.xml.rels',
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
      + '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
      + '<Relationship Id="rIdTable1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/table" Target="../tables/table1.xml"/>'
      + '</Relationships>',
    )
    zip.file(
      'xl/tables/table1.xml',
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
      + '<table xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" id="1" name="Table1" displayName="Table1" ref="A1:B2">'
      + '<tableColumns count="2"><tableColumn id="1" name="Item"/><tableColumn id="2" name="Qty"/></tableColumns>'
      + '</table>',
    )
    const ctXml = await zip.file('[Content_Types].xml')!.async('string')
    zip.file(
      '[Content_Types].xml',
      ctXml.replace(
        '</Types>',
        '<Override PartName="/xl/tables/table1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.table+xml"/></Types>',
      ),
    )

    const patchedBuf = (await zip.generateAsync({ type: 'uint8array' })).slice().buffer
    const { result, loadAsyncCount, entryAsyncCounts, entryStringAsyncCounts } = await measureZipReads(
      () => xlsxBufferToSheetsWithMetadata(patchedBuf),
    )

    assert.equal(loadAsyncCount, 2, `Expected 2 JSZip.loadAsync calls (ExcelJS + shared context), got ${loadAsyncCount}`)
    assert.equal(
      entryAsyncCounts.get('xl/worksheets/sheet1.xml') ?? 0,
      2,
      'Expected total xl/worksheets/sheet1.xml decompressions to be 2 (1 ExcelJS + 1 shared scanner context)',
    )
    assert.equal(
      entryStringAsyncCounts.get('xl/worksheets/sheet1.xml') ?? 0,
      2,
      'Expected xl/worksheets/sheet1.xml string decompressions to be 2 (1 ExcelJS + 1 shared scanner context)',
    )

    assert.equal(result.sheets.length, 2)
    const s1 = result.sheets[0]
    assert.ok(s1.dataVerification && Object.keys(s1.dataVerification).length > 0, 'Expected dataVerification on Sheet1')
    assert.ok(s1.filter && Object.keys(s1.filter).length > 0, 'Expected active filter criteria on Sheet1')
    assert.ok(
      Array.isArray(s1.luckysheet_conditionformat_save) && s1.luckysheet_conditionformat_save.length > 0,
      'Expected conditional formatting on Sheet1',
    )
    const c2Cell = s1.celldata?.find((cell) => cell.r === 1 && cell.c === 2)
    assert.equal(c2Cell?.v?.v, '', 'Expected empty-string formula cached result "" on C2')
    assert.equal(c2Cell?.v?.m, '', 'Expected empty-string formula display text "" on C2')

    const preserved = result.workbookMetadata?.preservedParts
    assert.ok(preserved, 'Expected preservedParts for Sheet2 table')
    assert.equal(preserved.sheets.length, 1, 'Only Sheet2 should have preserved sheet parts')
    assert.equal(preserved.sheets[0].originalSheetPath, 'xl/worksheets/sheet2.xml')
    assert.ok(preserved.sheets[0].tablePartsXml?.includes('rIdTable1'), 'Expected tablePartsXml preserved on Sheet2')
    assert.ok(preserved.parts['xl/tables/table1.xml'], 'Expected xl/tables/table1.xml in preserved parts')
  }

  // 17. Single scanner (autoFilter only) + empty-string formula shares lazy ZIP
  //     (2 JSZip.loadAsync, 1 scanner sheet1.xml read), while plain workbook keeps 1 JSZip.loadAsync.
  {
    const wb = new ExcelJS.Workbook()
    const ws = wb.addWorksheet('Sheet1')
    ws.getCell('A1').value = 'Key'
    ws.getCell('B1').value = 'Formula'
    ws.getCell('A2').value = 'Keep'
    ws.getCell('B2').value = { formula: 'IF(A2="Hide","x","")', result: '' }
    ws.getCell('A3').value = 'Hide'
    ws.getRow(3).hidden = true
    ws.autoFilter = 'A1:B3'

    const baseRaw = await wb.xlsx.writeBuffer()
    const zip = await JSZip.loadAsync(new Uint8Array(baseRaw as ArrayBuffer | Uint8Array))
    const sheet1XmlOrig = await zip.file('xl/worksheets/sheet1.xml')!.async('string')
    const sheet1XmlPatched = sheet1XmlOrig
      .replace(
        /<autoFilter\b[^>]*\/>/,
        '<autoFilter ref="A1:B3"><filterColumn colId="0"><filters><filter val="Keep"/></filters></filterColumn></autoFilter>',
      )
      .replace(
        /<c r="B2"[^>]*>[\s\S]*?<\/c>/,
        '<c r="B2" t="str"><f>IF(A2="Hide","x","")</f><v/></c>',
      )
    zip.file('xl/worksheets/sheet1.xml', sheet1XmlPatched)
    const singleScannerBuf = (await zip.generateAsync({ type: 'uint8array' })).slice().buffer

    const singleRes = await measureZipReads(() => xlsxBufferToSheetsWithMetadata(singleScannerBuf))
    assert.equal(singleRes.loadAsyncCount, 2, `Expected 2 JSZip.loadAsync calls for single scanner + empty formula, got ${singleRes.loadAsyncCount}`)
    assert.equal(
      singleRes.entryAsyncCounts.get('xl/worksheets/sheet1.xml') ?? 0,
      2,
      'Expected total xl/worksheets/sheet1.xml decompressions to be 2 (1 ExcelJS + 1 shared scanner context)',
    )
    assert.ok(singleRes.result.sheets[0].filter && Object.keys(singleRes.result.sheets[0].filter).length > 0)
    const b2Cell = singleRes.result.sheets[0].celldata?.find((cell) => cell.r === 1 && cell.c === 1)
    assert.equal(b2Cell?.v?.v, '')

    // Plain data-only workbook must still incur zero extra JSZip.loadAsync calls (ExcelJS only = 1).
    const plainBuf = await buildMinimalXlsxBuffer()
    const plainRes = await measureZipReads(() => xlsxBufferToSheetsWithMetadata(plainBuf))
    assert.equal(plainRes.loadAsyncCount, 1, `Expected 1 JSZip.loadAsync call for plain workbook, got ${plainRes.loadAsyncCount}`)
    assert.equal(
      plainRes.entryAsyncCounts.get('xl/worksheets/sheet1.xml') ?? 0,
      1,
      'Expected plain workbook xl/worksheets/sheet1.xml decompressions to be 1 (ExcelJS only)',
    )
  }

  console.log('xlsx-import-bounds tests passed')
}

run().catch((error) => {
  console.error(error)
  process.exit(1)
})
