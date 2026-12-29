import { createHash } from 'node:crypto'
import { mkdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { deflateRawSync } from 'node:zlib'

export const DEFAULT_TEXT_BYTES = 2 * 1024 * 1024
export const DEFAULT_DOCX_PAGES = 20
export const DEFAULT_XLSX_ROWS = 500
export const DEFAULT_XLSX_COLS = 10
export const DEFAULT_PDF_PAGES = 20

const CRC32_TABLE = buildCrc32Table()

function buildCrc32Table() {
  const table = new Uint32Array(256)
  for (let index = 0; index < 256; index += 1) {
    let value = index
    for (let bit = 0; bit < 8; bit += 1) {
      if ((value & 1) === 1) {
        value = 0xedb88320 ^ (value >>> 1)
      } else {
        value = value >>> 1
      }
    }
    table[index] = value >>> 0
  }
  return table
}

function computeCrc32(buffer) {
  let crc = 0xffffffff
  for (let index = 0; index < buffer.length; index += 1) {
    const lookupIndex = (crc ^ buffer[index]) & 0xff
    crc = CRC32_TABLE[lookupIndex] ^ (crc >>> 8)
  }
  return (crc ^ 0xffffffff) >>> 0
}

/**
 * Builds a deterministic ZIP archive with fixed zero DOS timestamps and sorted
 * entries so repeated invocations produce identical SHA-256 digests.
 */
export function buildDeterministicZip(entries) {
  const sortedEntries = [...entries].sort((left, right) => left.name.localeCompare(right.name))
  const localChunks = []
  const centralChunks = []
  let localOffset = 0

  for (const entry of sortedEntries) {
    const nameBuffer = Buffer.from(entry.name, 'utf8')
    const rawData = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(entry.data, 'utf8')
    const compressedData = deflateRawSync(rawData, { level: 6 })
    const crc32 = computeCrc32(rawData)

    const localHeader = Buffer.alloc(30)
    localHeader.writeUInt32LE(0x04034b50, 0)
    localHeader.writeUInt16LE(20, 4)
    localHeader.writeUInt16LE(0, 6)
    localHeader.writeUInt16LE(8, 8)
    localHeader.writeUInt16LE(0, 10)
    localHeader.writeUInt16LE(0, 12)
    localHeader.writeUInt32LE(crc32, 14)
    localHeader.writeUInt32LE(compressedData.length, 18)
    localHeader.writeUInt32LE(rawData.length, 22)
    localHeader.writeUInt16LE(nameBuffer.length, 26)
    localHeader.writeUInt16LE(0, 28)

    localChunks.push(localHeader, nameBuffer, compressedData)

    const centralHeader = Buffer.alloc(46)
    centralHeader.writeUInt32LE(0x02014b50, 0)
    centralHeader.writeUInt16LE(20, 4)
    centralHeader.writeUInt16LE(20, 6)
    centralHeader.writeUInt16LE(0, 8)
    centralHeader.writeUInt16LE(8, 10)
    centralHeader.writeUInt16LE(0, 12)
    centralHeader.writeUInt16LE(0, 14)
    centralHeader.writeUInt32LE(crc32, 16)
    centralHeader.writeUInt32LE(compressedData.length, 20)
    centralHeader.writeUInt32LE(rawData.length, 24)
    centralHeader.writeUInt16LE(nameBuffer.length, 28)
    centralHeader.writeUInt16LE(0, 30)
    centralHeader.writeUInt16LE(0, 32)
    centralHeader.writeUInt16LE(0, 34)
    centralHeader.writeUInt16LE(0, 36)
    centralHeader.writeUInt32LE(0, 38)
    centralHeader.writeUInt32LE(localOffset, 42)

    centralChunks.push(centralHeader, nameBuffer)
    localOffset += localHeader.length + nameBuffer.length + compressedData.length
  }

  const centralDirectory = Buffer.concat(centralChunks)
  const endRecord = Buffer.alloc(22)
  endRecord.writeUInt32LE(0x06054b50, 0)
  endRecord.writeUInt16LE(0, 4)
  endRecord.writeUInt16LE(0, 6)
  endRecord.writeUInt16LE(sortedEntries.length, 8)
  endRecord.writeUInt16LE(sortedEntries.length, 10)
  endRecord.writeUInt32LE(centralDirectory.length, 12)
  endRecord.writeUInt32LE(localOffset, 16)
  endRecord.writeUInt16LE(0, 20)

  return Buffer.concat([...localChunks, centralDirectory, endRecord])
}

export function buildDeterministicTextBuffer(targetBytes = DEFAULT_TEXT_BYTES) {
  if (!Number.isInteger(targetBytes) || targetBytes <= 0) {
    throw new Error(`targetBytes must be a positive integer (received ${String(targetBytes)})`)
  }
  const chunks = []
  let currentBytes = 0
  let lineIndex = 1
  while (currentBytes < targetBytes) {
    const paddedIndex = String(lineIndex).padStart(6, '0')
    const line = `[WAE-PERF-LINE-${paddedIndex}] Deterministic desktop performance benchmark corpus line for cold/warm regression gating.\n`
    const lineBuffer = Buffer.from(line, 'utf8')
    const remaining = targetBytes - currentBytes
    if (lineBuffer.length <= remaining) {
      chunks.push(lineBuffer)
      currentBytes += lineBuffer.length
    } else if (remaining === 1) {
      chunks.push(Buffer.from('\n', 'utf8'))
      currentBytes += 1
    } else {
      const clipped = line.slice(0, remaining - 1) + '\n'
      const clippedBuffer = Buffer.from(clipped, 'utf8')
      chunks.push(clippedBuffer)
      currentBytes += clippedBuffer.length
    }
    lineIndex += 1
  }
  return Buffer.concat(chunks, targetBytes)
}

export function buildDeterministicDocxBuffer(pageCount = DEFAULT_DOCX_PAGES) {
  if (!Number.isInteger(pageCount) || pageCount <= 0) {
    throw new Error(`pageCount must be a positive integer (received ${String(pageCount)})`)
  }
  const paragraphs = []
  for (let page = 1; page <= pageCount; page += 1) {
    paragraphs.push(
      `<w:p><w:r><w:t>Office Agentic Deterministic Benchmark Document - Page ${page} of ${pageCount}</w:t></w:r></w:p>`,
    )
    for (let para = 1; para <= 8; para += 1) {
      paragraphs.push(
        `<w:p><w:r><w:t>Section ${page}.${para}: Fixed corpus paragraph ensuring stable layout pagination, glyph shaping, and save roundtrip timings across benchmark runs.</w:t></w:r></w:p>`,
      )
    }
    if (page < pageCount) {
      paragraphs.push('<w:p><w:r><w:br w:type="page"/></w:r></w:p>')
    }
  }

  const contentTypesXml = [
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
    '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">',
    '  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>',
    '  <Default Extension="xml" ContentType="application/xml"/>',
    '  <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>',
    '</Types>',
  ].join('\n')

  const relsXml = [
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">',
    '  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>',
    '</Relationships>',
  ].join('\n')

  const documentXml = [
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
    '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">',
    '  <w:body>',
    ...paragraphs.map((item) => `    ${item}`),
    '    <w:sectPr><w:pgSz w:w="12240" w:h="15840"/></w:sectPr>',
    '  </w:body>',
    '</w:document>',
  ].join('\n')

  return buildDeterministicZip([
    { name: '[Content_Types].xml', data: contentTypesXml },
    { name: '_rels/.rels', data: relsXml },
    { name: 'word/document.xml', data: documentXml },
  ])
}

function columnLetters(colIndex) {
  let current = colIndex
  let letters = ''
  while (current > 0) {
    const remainder = (current - 1) % 26
    letters = String.fromCharCode(65 + remainder) + letters
    current = Math.floor((current - 1) / 26)
  }
  return letters
}

export function buildDeterministicXlsxBuffer(rowCount = DEFAULT_XLSX_ROWS, colCount = DEFAULT_XLSX_COLS) {
  if (!Number.isInteger(rowCount) || rowCount <= 0) {
    throw new Error(`rowCount must be a positive integer (received ${String(rowCount)})`)
  }
  if (!Number.isInteger(colCount) || colCount <= 0) {
    throw new Error(`colCount must be a positive integer (received ${String(colCount)})`)
  }
  const rows = []
  for (let row = 1; row <= rowCount; row += 1) {
    const cells = []
    for (let col = 1; col <= colCount; col += 1) {
      const ref = `${columnLetters(col)}${row}`
      if (col === 1) {
        cells.push(`<c r="${ref}" t="inlineStr"><is><t>ROW_${String(row).padStart(4, '0')}</t></is></c>`)
      } else {
        const numericValue = row * 100 + col
        cells.push(`<c r="${ref}"><v>${numericValue}</v></c>`)
      }
    }
    rows.push(`    <row r="${row}">${cells.join('')}</row>`)
  }

  const contentTypesXml = [
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
    '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">',
    '  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>',
    '  <Default Extension="xml" ContentType="application/xml"/>',
    '  <Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>',
    '  <Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>',
    '</Types>',
  ].join('\n')

  const rootRelsXml = [
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">',
    '  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>',
    '</Relationships>',
  ].join('\n')

  const workbookXml = [
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
    '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">',
    '  <sheets><sheet name="PerfBench" sheetId="1" r:id="rId1"/></sheets>',
    '</workbook>',
  ].join('\n')

  const workbookRelsXml = [
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">',
    '  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>',
    '</Relationships>',
  ].join('\n')

  const sheetXml = [
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
    '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">',
    '  <sheetData>',
    ...rows,
    '  </sheetData>',
    '</worksheet>',
  ].join('\n')

  return buildDeterministicZip([
    { name: '[Content_Types].xml', data: contentTypesXml },
    { name: '_rels/.rels', data: rootRelsXml },
    { name: 'xl/workbook.xml', data: workbookXml },
    { name: 'xl/_rels/workbook.xml.rels', data: workbookRelsXml },
    { name: 'xl/worksheets/sheet1.xml', data: sheetXml },
  ])
}

export function buildDeterministicPdfBuffer(pageCount = DEFAULT_PDF_PAGES) {
  if (!Number.isInteger(pageCount) || pageCount <= 0) {
    throw new Error(`pageCount must be a positive integer (received ${String(pageCount)})`)
  }
  // Object 1: Catalog, Object 2: Pages, Object 3: Font
  // For each page i (0..pageCount-1): Page object = 4 + i*2, Content object = 5 + i*2
  const objects = []
  const pageObjectIds = []
  for (let page = 0; page < pageCount; page += 1) {
    pageObjectIds.push(4 + page * 2)
  }

  objects.push('1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n')
  objects.push(
    `2 0 obj\n<< /Type /Pages /Kids [${pageObjectIds.map((id) => `${id} 0 R`).join(' ')}] /Count ${pageCount} >>\nendobj\n`,
  )
  objects.push('3 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n')

  for (let page = 0; page < pageCount; page += 1) {
    const pageId = 4 + page * 2
    const contentId = pageId + 1
    const pageNumber = page + 1
    const streamBody = [
      'BT',
      '/F1 14 Tf',
      '72 740 Td',
      `(Office Agentic Deterministic PDF Fixture - Page ${pageNumber} of ${pageCount}) Tj`,
      '0 -24 Td',
      '/F1 10 Tf',
      '(Fixed-page deterministic PDF payload for desktop cold/warm performance benchmarking.) Tj',
      'ET',
    ].join('\n')
    const streamBytes = Buffer.byteLength(streamBody, 'utf8')

    objects.push(
      `${pageId} 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ${contentId} 0 R >>\nendobj\n`,
    )
    objects.push(
      `${contentId} 0 obj\n<< /Length ${streamBytes} >>\nstream\n${streamBody}\nendstream\nendobj\n`,
    )
  }

  const header = '%PDF-1.4\n'
  const chunks = [Buffer.from(header, 'utf8')]
  const offsets = [0]
  let cursor = Buffer.byteLength(header, 'utf8')

  for (const objText of objects) {
    offsets.push(cursor)
    const objBuffer = Buffer.from(objText, 'utf8')
    chunks.push(objBuffer)
    cursor += objBuffer.length
  }

  const xrefOffset = cursor
  const xrefLines = [
    'xref',
    `0 ${offsets.length}`,
    '0000000000 65535 f ',
  ]
  for (let index = 1; index < offsets.length; index += 1) {
    xrefLines.push(`${String(offsets[index]).padStart(10, '0')} 00000 n `)
  }
  const trailer = [
    ...xrefLines,
    'trailer',
    `<< /Size ${offsets.length} /Root 1 0 R >>`,
    'startxref',
    String(xrefOffset),
    '%%EOF\n',
  ].join('\n')

  chunks.push(Buffer.from(trailer, 'utf8'))
  return Buffer.concat(chunks)
}

function sha256Hex(buffer) {
  return createHash('sha256').update(buffer).digest('hex')
}

export function generateDesktopPerfFixtures(outputDir, options = {}) {
  if (typeof outputDir !== 'string' || outputDir.trim().length === 0) {
    throw new Error('outputDir must be a non-empty path')
  }
  const textBytes = options.textBytes ?? DEFAULT_TEXT_BYTES
  const docxPages = options.docxPages ?? DEFAULT_DOCX_PAGES
  const xlsxRows = options.xlsxRows ?? DEFAULT_XLSX_ROWS
  const xlsxCols = options.xlsxCols ?? DEFAULT_XLSX_COLS
  const pdfPages = options.pdfPages ?? DEFAULT_PDF_PAGES

  mkdirSync(outputDir, { recursive: true })

  const definitions = [
    {
      key: 'txt',
      fileName: 'sample-2mib.txt',
      buffer: buildDeterministicTextBuffer(textBytes),
      spec: { targetBytes: textBytes },
    },
    {
      key: 'docx',
      fileName: 'sample-fixed-pages.docx',
      buffer: buildDeterministicDocxBuffer(docxPages),
      spec: { pageCount: docxPages },
    },
    {
      key: 'xlsx',
      fileName: 'sample-fixed-sheets.xlsx',
      buffer: buildDeterministicXlsxBuffer(xlsxRows, xlsxCols),
      spec: { rowCount: xlsxRows, colCount: xlsxCols },
    },
    {
      key: 'pdf',
      fileName: 'sample-fixed-pages.pdf',
      buffer: buildDeterministicPdfBuffer(pdfPages),
      spec: { pageCount: pdfPages },
    },
  ]

  const files = {}
  for (const item of definitions) {
    const filePath = path.join(outputDir, item.fileName)
    writeFileSync(filePath, item.buffer)
    files[item.key] = {
      path: filePath,
      fileName: item.fileName,
      bytes: item.buffer.length,
      sha256: sha256Hex(item.buffer),
      spec: item.spec,
    }
  }

  return {
    fixturesDir: outputDir,
    files,
  }
}
