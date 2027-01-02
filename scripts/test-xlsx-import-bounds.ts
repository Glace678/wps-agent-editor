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
import { verifyXlsxZipDecompressionBounds } from '../src/lightweight-office/utils/xlsx-zip-validate'
import { fingerprintExcelSheets } from '../src/lightweight-office/utils/excel-dirty'
import {
  DEFAULT_XLSX_IMPORT_TIMEOUT_MS,
  importXlsxWorkbook,
} from '../src/lightweight-office/utils/xlsx-import-client'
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

function buildRawZipFromEntries(
  entries: Array<{
    name: string
    compressedData: Uint8Array
    declaredCompressedSize?: number
    declaredUncompressedSize: number
    compressionMethod?: number
    flags?: number
    lfhCompressedSize?: number
    lfhUncompressedSize?: number
    appendDataDescriptor?: boolean
    crc32?: number
  }>,
): ArrayBuffer {
  const encoder = new TextEncoder()
  const localParts: Uint8Array[] = []
  const cdParts: Uint8Array[] = []
  let localOffset = 0

  for (const entry of entries) {
    const nameBytes = encoder.encode(entry.name)
    const method = entry.compressionMethod ?? 8
    const flags = entry.flags ?? 0
    const cdComp = entry.declaredCompressedSize ?? entry.compressedData.byteLength
    const cdUncomp = entry.declaredUncompressedSize
    const lfhComp = entry.lfhCompressedSize ?? cdComp
    const lfhUncomp = entry.lfhUncompressedSize ?? cdUncomp
    const crc = entry.crc32 ?? 0

    const lfh = new Uint8Array(30 + nameBytes.byteLength)
    const lfhView = new DataView(lfh.buffer)
    lfhView.setUint32(0, 0x04034b50, true)
    lfhView.setUint16(4, 20, true)
    lfhView.setUint16(6, flags, true)
    lfhView.setUint16(8, method, true)
    lfhView.setUint32(14, entry.appendDataDescriptor ? 0 : crc, true)
    lfhView.setUint32(18, lfhComp, true)
    lfhView.setUint32(22, lfhUncomp, true)
    lfhView.setUint16(26, nameBytes.byteLength, true)
    lfh.set(nameBytes, 30)
    localParts.push(lfh)
    localParts.push(entry.compressedData)

    let descriptorLen = 0
    if (entry.appendDataDescriptor) {
      const dd = new Uint8Array(16)
      const ddView = new DataView(dd.buffer)
      ddView.setUint32(0, 0x08074b50, true)
      ddView.setUint32(4, crc, true)
      ddView.setUint32(8, cdComp, true)
      ddView.setUint32(12, cdUncomp, true)
      localParts.push(dd)
      descriptorLen = dd.byteLength
    }

    const cdh = new Uint8Array(46 + nameBytes.byteLength)
    const cdView = new DataView(cdh.buffer)
    cdView.setUint32(0, 0x02014b50, true)
    cdView.setUint16(4, 20, true)
    cdView.setUint16(6, 20, true)
    cdView.setUint16(8, flags, true)
    cdView.setUint16(10, method, true)
    cdView.setUint32(16, crc, true)
    cdView.setUint32(20, cdComp, true)
    cdView.setUint32(24, cdUncomp, true)
    cdView.setUint16(28, nameBytes.byteLength, true)
    cdView.setUint32(42, localOffset, true)
    cdh.set(nameBytes, 46)
    cdParts.push(cdh)

    localOffset += lfh.byteLength + entry.compressedData.byteLength + descriptorLen
  }

  const cdBytes = concatBytes(cdParts)
  const eocd = new Uint8Array(22)
  const eocdView = new DataView(eocd.buffer)
  eocdView.setUint32(0, 0x06054b50, true)
  eocdView.setUint16(8, entries.length, true)
  eocdView.setUint16(10, entries.length, true)
  eocdView.setUint32(12, cdBytes.byteLength, true)
  eocdView.setUint32(16, localOffset, true)
  return concatBytes([...localParts, cdBytes, eocd]).slice().buffer
}

function rewriteZipWithDataDescriptors(zipBuffer: ArrayBuffer): ArrayBuffer {
  const bytes = new Uint8Array(zipBuffer)
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  let eocdOffset = -1
  for (let pos = bytes.byteLength - 22; pos >= Math.max(0, bytes.byteLength - 22 - 65535); pos--) {
    if (view.getUint32(pos, true) === 0x06054b50) {
      const commentLen = view.getUint16(pos + 20, true)
      if (pos + 22 + commentLen === bytes.byteLength) {
        eocdOffset = pos
        break
      }
    }
  }
  assert.ok(eocdOffset >= 0, 'Expected EOCD in source XLSX')
  const cdSize = view.getUint32(eocdOffset + 12, true)
  const cdOffset = view.getUint32(eocdOffset + 16, true)
  const cdEnd = cdOffset + cdSize

  const rebuiltEntries: Array<{
    name: string
    compressedData: Uint8Array
    declaredCompressedSize: number
    declaredUncompressedSize: number
    compressionMethod: number
    flags: number
    lfhCompressedSize: number
    lfhUncompressedSize: number
    appendDataDescriptor: boolean
    crc32: number
  }> = []

  const decoder = new TextDecoder('utf-8')
  let cursor = cdOffset
  while (cursor < cdEnd) {
    assert.equal(view.getUint32(cursor, true), 0x02014b50)
    const flags = view.getUint16(cursor + 8, true) | 0x0008
    const method = view.getUint16(cursor + 10, true)
    const crc32 = view.getUint32(cursor + 16, true)
    const compSize = view.getUint32(cursor + 20, true)
    const uncompSize = view.getUint32(cursor + 24, true)
    const nameLen = view.getUint16(cursor + 28, true)
    const extraLen = view.getUint16(cursor + 30, true)
    const commentLen = view.getUint16(cursor + 32, true)
    const lfhOffset = view.getUint32(cursor + 42, true)
    const name = decoder.decode(bytes.subarray(cursor + 46, cursor + 46 + nameLen))

    const lfhNameLen = view.getUint16(lfhOffset + 26, true)
    const lfhExtraLen = view.getUint16(lfhOffset + 28, true)
    const dataStart = lfhOffset + 30 + lfhNameLen + lfhExtraLen
    const compressedData = bytes.slice(dataStart, dataStart + compSize)

    rebuiltEntries.push({
      name,
      compressedData,
      declaredCompressedSize: compSize,
      declaredUncompressedSize: uncompSize,
      compressionMethod: method,
      flags,
      lfhCompressedSize: 0,
      lfhUncompressedSize: 0,
      appendDataDescriptor: true,
      crc32,
    })

    cursor += 46 + nameLen + extraLen + commentLen
  }

  return buildRawZipFromEntries(rebuiltEntries)
}

function buildOverlappingZip(overlapMode: 'same-offset' | 'partial'): ArrayBuffer {
  const encoder = new TextEncoder()
  const payloadA = deflateRawSync(new TextEncoder().encode('hello-overlap-payload-a'))
  const payloadB = deflateRawSync(new TextEncoder().encode('hello-overlap-payload-b'))
  const nameA = encoder.encode('xl/a.xml')
  const nameB = encoder.encode('xl/b.xml')

  const lfhA = new Uint8Array(30 + nameA.byteLength)
  const lfhAView = new DataView(lfhA.buffer)
  lfhAView.setUint32(0, 0x04034b50, true)
  lfhAView.setUint16(4, 20, true)
  lfhAView.setUint16(8, 8, true)
  lfhAView.setUint32(18, payloadA.byteLength, true)
  lfhAView.setUint32(22, 23, true)
  lfhAView.setUint16(26, nameA.byteLength, true)
  lfhA.set(nameA, 30)

  const localParts: Uint8Array[] = [lfhA, payloadA]
  let lfhBOffset = 0
  let compSizeB = payloadA.byteLength

  if (overlapMode === 'partial') {
    // Place LFH B inside the end of payloadA so its compressed range overlaps payloadA,
    // or extend entry A's declared compressedSize into entry B's data range.
    const lfhB = new Uint8Array(30 + nameB.byteLength)
    const lfhBView = new DataView(lfhB.buffer)
    lfhBView.setUint32(0, 0x04034b50, true)
    lfhBView.setUint16(4, 20, true)
    lfhBView.setUint16(8, 8, true)
    lfhBView.setUint32(18, payloadB.byteLength, true)
    lfhBView.setUint32(22, 23, true)
    lfhBView.setUint16(26, nameB.byteLength, true)
    lfhB.set(nameB, 30)

    lfhBOffset = lfhA.byteLength + payloadA.byteLength
    compSizeB = payloadB.byteLength
    // Stretch entry A's declared compressed size so [dataStartA, dataEndA) overlaps B's data.
    const stretchedCompA = payloadA.byteLength + lfhB.byteLength + 4
    lfhAView.setUint32(18, stretchedCompA, true)
    localParts.push(lfhB, payloadB)
  }

  const localData = concatBytes(localParts)
  const cdA = new Uint8Array(46 + nameA.byteLength)
  const cdAView = new DataView(cdA.buffer)
  cdAView.setUint32(0, 0x02014b50, true)
  cdAView.setUint16(4, 20, true)
  cdAView.setUint16(6, 20, true)
  cdAView.setUint16(10, 8, true)
  cdAView.setUint32(20, lfhAView.getUint32(18, true), true)
  cdAView.setUint32(24, 23, true)
  cdAView.setUint16(28, nameA.byteLength, true)
  cdAView.setUint32(42, 0, true)
  cdA.set(nameA, 46)

  const cdB = new Uint8Array(46 + nameB.byteLength)
  const cdBView = new DataView(cdB.buffer)
  cdBView.setUint32(0, 0x02014b50, true)
  cdBView.setUint16(4, 20, true)
  cdBView.setUint16(6, 20, true)
  cdBView.setUint16(10, 8, true)
  cdBView.setUint32(20, compSizeB, true)
  cdBView.setUint32(24, 23, true)
  cdBView.setUint16(28, nameB.byteLength, true)
  cdBView.setUint32(42, lfhBOffset, true)
  cdB.set(nameB, 46)

  const cdBytes = concatBytes([cdA, cdB])
  const eocd = new Uint8Array(22)
  const eocdView = new DataView(eocd.buffer)
  eocdView.setUint32(0, 0x06054b50, true)
  eocdView.setUint16(8, 2, true)
  eocdView.setUint16(10, 2, true)
  eocdView.setUint32(12, cdBytes.byteLength, true)
  eocdView.setUint32(16, localData.byteLength, true)

  return concatBytes([localData, cdBytes, eocd]).slice().buffer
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

  // 16. Forged CD+LFH uncompressedSize DEFLATE ZIP bomb (<= 64 KiB archive expanding to 40 MiB)
  {
    const fortyMiBZeros = new Uint8Array(40 * 1024 * 1024)
    const deflatedBomb = new Uint8Array(deflateRawSync(fortyMiBZeros, { level: 9 }))
    const forgedBombZip = buildRawZipFromEntries([
      {
        name: 'xl/worksheets/sheet1.xml',
        compressedData: deflatedBomb,
        declaredUncompressedSize: 100,
        lfhUncompressedSize: 100,
        compressionMethod: 8,
      },
    ])
    assert.ok(
      forgedBombZip.byteLength <= 64 * 1024,
      `Expected forged ZIP bomb to fit in <= 64 KiB main-thread threshold, got ${forgedBombZip.byteLength} bytes`,
    )
    // Phase 1 central-directory header check sees only declared size (100 bytes).
    validateXlsxZipArchive(forgedBombZip)

    // Phase 2 streaming decompression bounds check must reject before full allocation.
    await assert.rejects(
      () => verifyXlsxZipDecompressionBounds(forgedBombZip),
      /exceeds maximum (?:compression ratio|uncompressed size|total uncompressed size)/i,
      'Forged-header DEFLATE ZIP bomb must be rejected by streaming bounds check',
    )
    await assert.rejects(
      () => xlsxBufferToSheets(forgedBombZip),
      /exceeds maximum (?:compression ratio|uncompressed size|total uncompressed size)/i,
    )
    await assert.rejects(
      () => xlsxBufferToSheetsWithMetadata(forgedBombZip),
      /exceeds maximum (?:compression ratio|uncompressed size|total uncompressed size)/i,
    )
    await assert.rejects(
      () => importXlsxWorkbook(forgedBombZip),
      (err: unknown) => err instanceof AppError && err.code === 'file-too-large',
      'Small (<= 64 KiB) forged-header ZIP bomb on main-thread path must map to file-too-large',
    )
  }

  // 17. Overlapping ZIP entry data ranges and unsupported compression methods are rejected
  {
    const sameOffsetOverlap = buildOverlappingZip('same-offset')
    await assert.rejects(
      () => verifyXlsxZipDecompressionBounds(sameOffsetOverlap),
      /overlapping/i,
      'Duplicate localHeaderOffset entries sharing compressed data must be rejected',
    )
    await assert.rejects(
      () => xlsxBufferToSheets(sameOffsetOverlap),
      /overlapping/i,
    )

    const partialOverlap = buildOverlappingZip('partial')
    await assert.rejects(
      () => verifyXlsxZipDecompressionBounds(partialOverlap),
      /overlapping/i,
      'Partially overlapping compressed data intervals must be rejected',
    )
    await assert.rejects(
      () => importXlsxWorkbook(partialOverlap),
      (err: unknown) => err instanceof AppError && err.code === 'conversion-failed',
    )

    const unsupportedMethodZip = buildRawZipFromEntries([
      {
        name: 'xl/worksheets/sheet1.xml',
        compressedData: new Uint8Array([1, 2, 3, 4]),
        declaredUncompressedSize: 4,
        compressionMethod: 9,
      },
    ])
    await assert.rejects(
      () => verifyXlsxZipDecompressionBounds(unsupportedMethodZip),
      /unsupported zip compression method/i,
      'Unsupported ZIP compression methods must be rejected to prevent bypassing streaming checks',
    )
  }

  // 18. Legitimate streaming ZIP with General Purpose Bit 3 Data Descriptor (zeroed LFH sizes)
  {
    const minimalXlsx = await buildMinimalXlsxBuffer()
    const dataDescriptorXlsx = rewriteZipWithDataDescriptors(minimalXlsx)
    await verifyXlsxZipDecompressionBounds(dataDescriptorXlsx)
    const sheets = await xlsxBufferToSheets(dataDescriptorXlsx)
    assert.equal(sheets.length, 1)
    assert.equal(sheets[0].celldata?.[0]?.v?.v, 'ok')
  }

  // 19. Worker timeout watchdog terminates hung Worker, cleans listeners, and handles AbortSignal race
  {
    assert.equal(DEFAULT_XLSX_IMPORT_TIMEOUT_MS, 60_000)
    const sampleBuf = await buildMinimalXlsxBuffer()

    let hungTerminatedCount = 0
    const hungListeners = new Map<string, Set<(event: Event) => void>>()
    const makeHungWorker = (): Worker => {
      // Simulate a live Worker thread keeping the event loop active until terminate() is called.
      let aliveHandle: ReturnType<typeof setInterval> | null = setInterval(() => undefined, 50)
      const fake = {
        addEventListener(type: string, listener: (event: Event) => void) {
          let set = hungListeners.get(type)
          if (!set) {
            set = new Set()
            hungListeners.set(type, set)
          }
          set.add(listener)
        },
        removeEventListener(type: string, listener: (event: Event) => void) {
          hungListeners.get(type)?.delete(listener)
        },
        postMessage(_message: XlsxImportWorkerRequest, _transfer?: Transferable[]) {
          // Intentionally never responds to simulate a stalled Worker.
        },
        terminate() {
          hungTerminatedCount += 1
          if (aliveHandle !== null) {
            clearInterval(aliveHandle)
            aliveHandle = null
          }
        },
      }
      return fake as unknown as Worker
    }

    await assert.rejects(
      () => importXlsxWorkbook(sampleBuf, {
        forceWorker: true,
        timeoutMs: 35,
        createWorker: makeHungWorker,
      }),
      (err: unknown) => (
        err instanceof AppError
        && err.code === 'conversion-failed'
        && /timed out/i.test(err.message)
      ),
      'Hung Worker must reject with conversion-failed after timeoutMs',
    )
    assert.equal(hungTerminatedCount, 1, 'Hung Worker must be terminated on timeout')
    for (const set of hungListeners.values()) {
      assert.equal(set.size, 0, 'All worker event listeners must be cleaned up on timeout')
    }

    // AbortSignal firing before timeout must cancel cleanly and never double-terminate.
    let abortTerminatedCount = 0
    const abortListeners = new Map<string, Set<(event: Event) => void>>()
    const makeAbortableHungWorker = (): Worker => {
      let aliveHandle: ReturnType<typeof setInterval> | null = setInterval(() => undefined, 50)
      const fake = {
        addEventListener(type: string, listener: (event: Event) => void) {
          let set = abortListeners.get(type)
          if (!set) {
            set = new Set()
            abortListeners.set(type, set)
          }
          set.add(listener)
        },
        removeEventListener(type: string, listener: (event: Event) => void) {
          abortListeners.get(type)?.delete(listener)
        },
        postMessage(_message: XlsxImportWorkerRequest, _transfer?: Transferable[]) {
          // Never responds; cancelled via AbortController below.
        },
        terminate() {
          abortTerminatedCount += 1
          if (aliveHandle !== null) {
            clearInterval(aliveHandle)
            aliveHandle = null
          }
        },
      }
      return fake as unknown as Worker
    }

    const controller = new AbortController()
    const abortPromise = importXlsxWorkbook(sampleBuf, {
      forceWorker: true,
      timeoutMs: 60,
      signal: controller.signal,
      createWorker: makeAbortableHungWorker,
    })
    controller.abort()
    await assert.rejects(
      () => abortPromise,
      (err: unknown) => err instanceof Error && err.name === 'AbortError',
    )
    // Wait past timeoutMs to confirm the timeout timer was cleared and does not re-terminate.
    await new Promise((resolve) => setTimeout(resolve, 90))
    assert.equal(abortTerminatedCount, 1, 'Aborted Worker must be terminated exactly once')
    for (const set of abortListeners.values()) {
      assert.equal(set.size, 0, 'All worker event listeners must be cleaned up on abort')
    }

    // Non-positive or non-finite timeoutMs must fall back to DEFAULT_XLSX_IMPORT_TIMEOUT_MS.
    let fastTerminatedCount = 0
    const makeFastWorker = (): Worker => {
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
        postMessage(message: XlsxImportWorkerRequest) {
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
          fastTerminatedCount += 1
        },
      }
      return fake as unknown as Worker
    }

    for (const invalidTimeout of [0, -100, Number.NaN]) {
      const res = await importXlsxWorkbook(sampleBuf, {
        forceWorker: true,
        timeoutMs: invalidTimeout,
        createWorker: makeFastWorker,
      })
      assert.equal(res.usedWorker, true)
      assert.equal(res.sheets.length, 1)
    }
    assert.equal(fastTerminatedCount, 3)
  }

  console.log('xlsx-import-bounds tests passed')
}

run().catch((error) => {
  console.error(error)
  process.exit(1)
})
