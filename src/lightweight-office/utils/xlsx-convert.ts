import { collectFortuneImages, applyFortuneImages } from './xlsx-images'
import ExcelJS from 'exceljs'
import { update, type Sheet } from '@fortune-sheet/core'
import { authoredCells } from './excel-cell-data'
import {
  POINT_TO_PIXEL,
  asArrayBuffer,
  checkWorkbookRenderBudget,
  ensureSheetId,
  indexToColumnLetters,
  parseCellAddress,
  uniqueSheetName,
  validCellCoord,
} from './xlsx-coordinates'
import {
  applyFortuneCellStyle,
  createFortuneStyleConverter,
  fortuneColorToArgb,
  parseThemeColors,
  resolveExcelColor,
  toFortuneInlineStringRuns,
  type ExtendedExcelColor,
} from './xlsx-cell-formats'
import { exportHyperlink, importHyperlink, type SheetLinks } from './xlsx-hyperlinks'
import {
  applyFortuneCellValue,
  defaultDateNumFmt,
  formatExcelDateSerial,
  normalizeExcelValue,
  utcDateToExcelSerial,
} from './xlsx-values'
import {
  applyCommentsToCelldata,
  applyFortuneCellComment,
  extractFortuneCellComment,
  extractXlsxCommentMetadata,
  patchVisibleCommentsInXlsxBuffer,
} from './xlsx-comments'
import {
  applyFortuneSheetMerges,
  applyMergesToCelldata,
  collectFortuneAutoFilter,
  collectFortuneAutoFilterCriteria,
  collectFortuneColumnConfig,
  collectFortuneFrozen,
  collectFortuneMerges,
  exportSheetLayout,
  extractRawWorksheetAutoFilters,
  patchAutoFilterCriteriaInXlsxBuffer,
} from './xlsx-layout'
import { applyFortuneBorders, createFortuneBorderConverter, type FortuneBorderInfoEntry } from './xlsx-borders'
import {
  applyFortuneDataValidations,
  collectFortuneDataVerification,
  extractRawWorksheetDataValidations,
} from './xlsx-validation'
import {
  applyFortuneConditionalFormats,
  collectFortuneConditionalFormats,
  patchDuplicateValueRulesInXlsxBuffer,
} from './xlsx-conditional-format'
import { detectUnsupportedXlsxCharts, type XlsxChartDetectionResult } from './xlsx-charts'
export { DEFAULT_SPREADSHEET_FONT } from './xlsx-cell-formats'
export { DEFAULT_SPREADSHEET_FONT_SIZE } from './xlsx-cell-formats'
export { csvBufferToSheets } from './xlsx-csv'
export { sheetsToCsvBuffer } from './xlsx-csv'
export { detectUnsupportedXlsxCharts, type XlsxChartDetectionResult } from './xlsx-charts'

export const MAX_XLSX_INPUT_BYTES = 100 * 1024 * 1024 // 100 MiB
export const MAX_XLSX_ZIP_ENTRIES = 4_096
export const MAX_XLSX_ENTRY_BYTES = 32 * 1024 * 1024 // 32 MiB
export const MAX_XLSX_UNCOMPRESSED_BYTES = 100 * 1024 * 1024 // 100 MiB
export const MAX_XLSX_COMPRESSION_RATIO = 100
const MIN_XLSX_RATIO_CHECK_BYTES = 1024 * 1024 // 1 MiB

const ZIP_EOCD_SIGNATURE = 0x06054b50
const ZIP64_EOCD_LOCATOR_SIGNATURE = 0x07064b50
const ZIP64_EOCD_SIGNATURE = 0x06064b50
const ZIP_CD_HEADER_SIGNATURE = 0x02014b50
const ZIP64_EXTRA_FIELD_ID = 0x0001
const ZIP_EOCD_MIN_SIZE = 22
const ZIP_MAX_COMMENT_LENGTH = 0xffff
const ZIP_CD_HEADER_MIN_SIZE = 46
const ZIP64_EOCD_LOCATOR_SIZE = 20
const ZIP64_EOCD_MIN_SIZE = 56
const UINT16_MAX = 0xffff
const UINT32_MAX = 0xffffffff

function readUint64(view: DataView, offset: number): number {
  const low = view.getUint32(offset, true)
  const high = view.getUint32(offset + 4, true)
  const value = high * 0x100000000 + low
  return Number.isSafeInteger(value) ? value : Number.POSITIVE_INFINITY
}

export function validateXlsxZipArchive(buffer: ArrayBuffer | ArrayBufferView): void {
  const view = ArrayBuffer.isView(buffer)
    ? new DataView(buffer.buffer, buffer.byteOffset, buffer.byteLength)
    : new DataView(buffer)
  const byteLength = view.byteLength

  if (byteLength > MAX_XLSX_INPUT_BYTES) {
    throw new Error('The spreadsheet file exceeds the maximum allowed size')
  }
  if (byteLength < ZIP_EOCD_MIN_SIZE) {
    throw new Error('Invalid XLSX archive: missing ZIP end of central directory')
  }

  const minEocdOffset = Math.max(0, byteLength - ZIP_EOCD_MIN_SIZE - ZIP_MAX_COMMENT_LENGTH)
  let eocdOffset = -1
  for (let pos = byteLength - ZIP_EOCD_MIN_SIZE; pos >= minEocdOffset; pos--) {
    if (view.getUint32(pos, true) !== ZIP_EOCD_SIGNATURE) continue
    const commentLength = view.getUint16(pos + 20, true)
    if (pos + ZIP_EOCD_MIN_SIZE + commentLength === byteLength) {
      eocdOffset = pos
      break
    }
  }
  if (eocdOffset < 0) {
    throw new Error('Invalid XLSX archive: missing ZIP end of central directory')
  }

  const entriesOnDisk = view.getUint16(eocdOffset + 8, true)
  let totalEntries = view.getUint16(eocdOffset + 10, true)
  let cdSize = view.getUint32(eocdOffset + 12, true)
  let cdOffset = view.getUint32(eocdOffset + 16, true)

  const needsZip64 = entriesOnDisk === UINT16_MAX
    || totalEntries === UINT16_MAX
    || cdSize === UINT32_MAX
    || cdOffset === UINT32_MAX

  const locatorOffset = eocdOffset - ZIP64_EOCD_LOCATOR_SIZE
  const hasZip64Locator = locatorOffset >= 0
    && view.getUint32(locatorOffset, true) === ZIP64_EOCD_LOCATOR_SIGNATURE

  if (needsZip64 || hasZip64Locator) {
    if (!hasZip64Locator) {
      throw new Error('Invalid XLSX archive: missing ZIP64 end of central directory locator')
    }
    const zip64EocdOffset = readUint64(view, locatorOffset + 8)
    if (
      !Number.isSafeInteger(zip64EocdOffset)
      || zip64EocdOffset < 0
      || zip64EocdOffset + ZIP64_EOCD_MIN_SIZE > locatorOffset
      || view.getUint32(zip64EocdOffset, true) !== ZIP64_EOCD_SIGNATURE
    ) {
      throw new Error('Invalid XLSX archive: invalid ZIP64 end of central directory')
    }
    const zip64TotalEntries = readUint64(view, zip64EocdOffset + 32)
    const zip64CdSize = readUint64(view, zip64EocdOffset + 40)
    const zip64CdOffset = readUint64(view, zip64EocdOffset + 48)
    if (totalEntries === UINT16_MAX || entriesOnDisk === UINT16_MAX) {
      totalEntries = zip64TotalEntries
    }
    if (cdSize === UINT32_MAX) {
      cdSize = zip64CdSize
    }
    if (cdOffset === UINT32_MAX) {
      cdOffset = zip64CdOffset
    }
  }

  if (!Number.isSafeInteger(totalEntries) || totalEntries > MAX_XLSX_ZIP_ENTRIES) {
    throw new Error(`XLSX archive exceeds maximum ZIP entry count (${MAX_XLSX_ZIP_ENTRIES})`)
  }
  if (
    !Number.isSafeInteger(cdOffset)
    || !Number.isSafeInteger(cdSize)
    || cdOffset < 0
    || cdSize < 0
    || cdOffset + cdSize > eocdOffset
  ) {
    throw new Error('Invalid XLSX archive: central directory out of bounds')
  }

  let cursor = cdOffset
  const cdEnd = cdOffset + cdSize
  let entryCount = 0
  let totalUncompressedBytes = 0

  while (cursor < cdEnd) {
    if (cursor + ZIP_CD_HEADER_MIN_SIZE > cdEnd) {
      throw new Error('Invalid XLSX archive: truncated ZIP central directory header')
    }
    if (view.getUint32(cursor, true) !== ZIP_CD_HEADER_SIGNATURE) {
      throw new Error('Invalid XLSX archive: invalid ZIP central directory header')
    }

    entryCount += 1
    if (entryCount > MAX_XLSX_ZIP_ENTRIES) {
      throw new Error(`XLSX archive exceeds maximum ZIP entry count (${MAX_XLSX_ZIP_ENTRIES})`)
    }

    let compressedSize = view.getUint32(cursor + 20, true)
    let uncompressedSize = view.getUint32(cursor + 24, true)
    const fileNameLength = view.getUint16(cursor + 28, true)
    const extraFieldLength = view.getUint16(cursor + 30, true)
    const fileCommentLength = view.getUint16(cursor + 32, true)
    const nextCursor = cursor + ZIP_CD_HEADER_MIN_SIZE + fileNameLength + extraFieldLength + fileCommentLength

    if (nextCursor > cdEnd) {
      throw new Error('Invalid XLSX archive: truncated ZIP central directory entry')
    }

    if (uncompressedSize === UINT32_MAX || compressedSize === UINT32_MAX) {
      let extraPos = cursor + ZIP_CD_HEADER_MIN_SIZE + fileNameLength
      const extraEnd = extraPos + extraFieldLength
      let resolvedUncompressed = uncompressedSize !== UINT32_MAX
      let resolvedCompressed = compressedSize !== UINT32_MAX

      while (extraPos + 4 <= extraEnd) {
        const headerId = view.getUint16(extraPos, true)
        const dataSize = view.getUint16(extraPos + 2, true)
        extraPos += 4
        if (extraPos + dataSize > extraEnd) break
        if (headerId === ZIP64_EXTRA_FIELD_ID) {
          let fieldPos = extraPos
          const fieldEnd = extraPos + dataSize
          if (!resolvedUncompressed) {
            if (fieldPos + 8 > fieldEnd) {
              throw new Error('Invalid XLSX archive: truncated ZIP64 extra field')
            }
            uncompressedSize = readUint64(view, fieldPos)
            fieldPos += 8
            resolvedUncompressed = true
          }
          if (!resolvedCompressed) {
            if (fieldPos + 8 > fieldEnd) {
              throw new Error('Invalid XLSX archive: truncated ZIP64 extra field')
            }
            compressedSize = readUint64(view, fieldPos)
            fieldPos += 8
            resolvedCompressed = true
          }
          break
        }
        extraPos += dataSize
      }

      if (!resolvedUncompressed || !resolvedCompressed) {
        throw new Error('Invalid XLSX archive: missing ZIP64 extended size metadata')
      }
    }

    if (!Number.isFinite(uncompressedSize) || uncompressedSize > MAX_XLSX_ENTRY_BYTES) {
      throw new Error(`XLSX archive entry exceeds maximum uncompressed size (${MAX_XLSX_ENTRY_BYTES} bytes)`)
    }
    totalUncompressedBytes += uncompressedSize
    if (!Number.isFinite(totalUncompressedBytes) || totalUncompressedBytes > MAX_XLSX_UNCOMPRESSED_BYTES) {
      throw new Error(`XLSX archive exceeds maximum total uncompressed size (${MAX_XLSX_UNCOMPRESSED_BYTES} bytes)`)
    }
    if (
      uncompressedSize > MIN_XLSX_RATIO_CHECK_BYTES
      && (compressedSize === 0 || uncompressedSize / compressedSize > MAX_XLSX_COMPRESSION_RATIO)
    ) {
      throw new Error(`XLSX archive entry exceeds maximum compression ratio (${MAX_XLSX_COMPRESSION_RATIO}:1)`)
    }

    cursor = nextCursor
  }
}

const XML_ENTITY_PATTERN = /&(?:#x([0-9a-fA-F]+)|#(\d+)|([a-zA-Z]+));/g
const ATTR_REL_ID_PATTERN = /(?:^|\s)(?:[A-Za-z_][\w.-]*:)?id\s*=\s*(?:"([^"]*)"|'([^']*)')/
const ATTR_ID_PATTERN = /(?:^|\s)Id\s*=\s*(?:"([^"]*)"|'([^']*)')/i
const ATTR_TARGET_PATTERN = /(?:^|\s)Target\s*=\s*(?:"([^"]*)"|'([^']*)')/i
const ATTR_TARGET_MODE_PATTERN = /(?:^|\s)TargetMode\s*=\s*(?:"([^"]*)"|'([^']*)')/i
const ATTR_REF_PATTERN = /(?:^|\s)ref\s*=\s*(?:"([^"]*)"|'([^']*)')/i
const ATTR_LOCATION_PATTERN = /(?:^|\s)location\s*=\s*(?:"([^"]*)"|'([^']*)')/i
const SINGLE_CELL_REF_PATTERN = /^\$?[A-Za-z]{1,3}\$?[1-9]\d{0,6}$/
const HYPERLINK_REL_TYPE = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink'
const POST_HYPERLINKS_TAG_PATTERN = /<(?:[A-Za-z_][\w.-]*:)?(?:printOptions|pageMargins|pageSetup|headerFooter|rowBreaks|colBreaks|customProperties|cellWatches|ignoredErrors|smartTags|drawing|legacyDrawing|legacyDrawingHF|drawingHF|picture|oleObjects|controls|webPublishItems|tableParts|extLst)\b|<\/(?:[A-Za-z_][\w.-]*:)?worksheet>/

type ZipEntryLike = {
  async(type: 'string'): Promise<string>
}

type ZipLike = {
  file(path: string): ZipEntryLike | null
  files: Record<string, ZipEntryLike>
}

type FormulaHyperlinkPatchEntry = {
  ref: string
  address: string
}

function decodeXmlEntities(text: string): string {
  if (!text.includes('&')) return text
  return text.replace(XML_ENTITY_PATTERN, (full, hex?: string, dec?: string, named?: string) => {
    if (hex) {
      const code = Number.parseInt(hex, 16)
      return Number.isFinite(code) && code >= 0 && code <= 0x10ffff
        ? String.fromCodePoint(code)
        : full
    }
    if (dec) {
      const code = Number.parseInt(dec, 10)
      return Number.isFinite(code) && code >= 0 && code <= 0x10ffff
        ? String.fromCodePoint(code)
        : full
    }
    switch (named) {
      case 'amp': return '&'
      case 'lt': return '<'
      case 'gt': return '>'
      case 'quot': return '"'
      case 'apos': return '\''
      default: return full
    }
  })
}

function escapeXmlAttr(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;')
}

function extractXmlAttr(attrs: string, pattern: RegExp): string | undefined {
  const match = pattern.exec(attrs)
  if (!match) return undefined
  return decodeXmlEntities(match[1] ?? match[2] ?? '')
}

function resolveOpcPath(baseFile: string, target: string): string {
  const normalizedTarget = target.trim().replace(/\\/g, '/')
  const rawSegments = normalizedTarget.startsWith('/')
    ? normalizedTarget.slice(1).split('/')
    : [...baseFile.replace(/\\/g, '/').split('/').slice(0, -1), ...normalizedTarget.split('/')]
  const resolved: string[] = []
  for (const segment of rawSegments) {
    if (!segment || segment === '.') continue
    if (segment === '..') {
      resolved.pop()
    } else {
      resolved.push(segment)
    }
  }
  return resolved.join('/')
}

function getZipEntry(zip: ZipLike, path: string): ZipEntryLike | null {
  const normalized = path.replace(/^\/+/, '')
  const direct = zip.file(normalized)
  if (direct) return direct
  const lower = normalized.toLowerCase()
  for (const key of Object.keys(zip.files)) {
    if (key.toLowerCase() === lower) return zip.files[key]
  }
  return null
}

function parseWorkbookSheetPaths(workbookXml: string, workbookRelsXml: string): string[] {
  const targetById = new Map<string, string>()
  const relPattern = /<(?:[A-Za-z_][\w.-]*:)?Relationship\b([^>]*?)\/?>/gi
  let relMatch: RegExpExecArray | null
  while ((relMatch = relPattern.exec(workbookRelsXml)) !== null) {
    const attrs = relMatch[1] ?? ''
    const targetMode = extractXmlAttr(attrs, ATTR_TARGET_MODE_PATTERN)
    if (targetMode?.toLowerCase() === 'external') continue
    const id = extractXmlAttr(attrs, ATTR_ID_PATTERN)
    const target = extractXmlAttr(attrs, ATTR_TARGET_PATTERN)
    if (id && target) {
      targetById.set(id, resolveOpcPath('xl/workbook.xml', target))
    }
  }

  const sheetPaths: string[] = []
  const sheetPattern = /<(?:[A-Za-z_][\w.-]*:)?sheet\b([^>]*?)\/?>/gi
  let sheetMatch: RegExpExecArray | null
  while ((sheetMatch = sheetPattern.exec(workbookXml)) !== null) {
    const relId = extractXmlAttr(sheetMatch[1] ?? '', ATTR_REL_ID_PATTERN)
    sheetPaths.push(relId ? (targetById.get(relId) ?? '') : '')
  }
  return sheetPaths
}

function parseInternalHyperlinksFromSheetXml(xml: string): Map<string, SheetLinks[string]> | undefined {
  if (!/hyperlink/i.test(xml)) return undefined
  const links = new Map<string, SheetLinks[string]>()
  const hyperlinkPattern = /<(?:[A-Za-z_][\w.-]*:)?hyperlink\b([^>]*?)\/?>/gi
  let match: RegExpExecArray | null
  while ((match = hyperlinkPattern.exec(xml)) !== null) {
    const attrs = match[1] ?? ''
    const rawRef = extractXmlAttr(attrs, ATTR_REF_PATTERN)?.trim()
    const rawLocation = extractXmlAttr(attrs, ATTR_LOCATION_PATTERN)?.trim()
    if (!rawRef || !rawLocation) continue
    if (!SINGLE_CELL_REF_PATTERN.test(rawRef)) continue
    const parsed = parseCellAddress(rawRef)
    if (!parsed || parsed.r1 !== parsed.r2 || parsed.c1 !== parsed.c2) continue
    if (!validCellCoord(parsed.r1, parsed.c1)) continue
    const normalizedLocation = rawLocation.startsWith('#') ? rawLocation : '#' + rawLocation
    const imported = importHyperlink(normalizedLocation)
    if (imported) {
      links.set(`${parsed.r1}_${parsed.c1}`, imported)
    }
  }
  return links.size > 0 ? links : undefined
}

async function extractRawInternalHyperlinks(
  buffer: ArrayBuffer,
  sheetCount: number,
): Promise<Map<number, Map<string, SheetLinks[string]>> | undefined> {
  try {
    const { default: JSZip } = await import('jszip')
    const zip = await new JSZip().loadAsync(buffer) as unknown as ZipLike
    const workbookEntry = getZipEntry(zip, 'xl/workbook.xml')
    const workbookRelsEntry = getZipEntry(zip, 'xl/_rels/workbook.xml.rels')
    let sheetPaths: string[] = []
    if (workbookEntry && workbookRelsEntry) {
      const [workbookXml, workbookRelsXml] = await Promise.all([
        workbookEntry.async('string'),
        workbookRelsEntry.async('string'),
      ])
      sheetPaths = parseWorkbookSheetPaths(workbookXml, workbookRelsXml)
    }

    const totalSheets = Math.max(sheetPaths.length, sheetCount)
    const linksBySheet = new Map<number, Map<string, SheetLinks[string]>>()
    for (let index = 0; index < totalSheets; index += 1) {
      try {
        const primaryPath = sheetPaths[index]
        const entry = (primaryPath ? getZipEntry(zip, primaryPath) : null)
          ?? getZipEntry(zip, `xl/worksheets/sheet${index + 1}.xml`)
        if (!entry) continue
        const xml = await entry.async('string')
        const parsed = parseInternalHyperlinksFromSheetXml(xml)
        if (parsed) linksBySheet.set(index, parsed)
      } catch {
        // Swallow per-sheet XML errors so workbook opening never crashes.
      }
    }
    return linksBySheet.size > 0 ? linksBySheet : undefined
  } catch {
    return undefined
  }
}

async function patchFormulaHyperlinksInXlsxBuffer(
  formulaHyperlinksBySheetId: Map<number, FormulaHyperlinkPatchEntry[]>,
  buffer: ArrayBuffer,
): Promise<ArrayBuffer> {
  if (formulaHyperlinksBySheetId.size === 0) return buffer

  const { default: JSZip } = await import('jszip')
  const zip = await JSZip.loadAsync(buffer)
  let modified = false

  for (const [worksheetId, entries] of formulaHyperlinksBySheetId) {
    if (entries.length === 0) continue
    const sheetPath = `xl/worksheets/sheet${worksheetId}.xml`
    const sheetFile = zip.file(sheetPath)
    if (!sheetFile) continue

    let sheetXml = await sheetFile.async('string')
    const relsPath = `xl/worksheets/_rels/sheet${worksheetId}.xml.rels`
    const hasExternal = entries.some((entry) => !entry.address.startsWith('#'))
    let relsXml = hasExternal
      ? (await zip.file(relsPath)?.async('string'))
        ?? '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"></Relationships>'
      : ''

    let maxRelId = 0
    if (hasExternal) {
      const relIdPattern = /\bId\s*=\s*(?:"rId(\d+)"|'rId(\d+)')/gi
      let relMatch: RegExpExecArray | null
      while ((relMatch = relIdPattern.exec(relsXml)) !== null) {
        const num = Number.parseInt(relMatch[1] ?? relMatch[2] ?? '0', 10)
        if (Number.isFinite(num) && num > maxRelId) maxRelId = num
      }
    }

    const hyperlinkTags: string[] = []
    const relationshipTags: string[] = []
    for (const entry of entries) {
      if (entry.address.startsWith('#')) {
        const location = entry.address.slice(1)
        hyperlinkTags.push(`<hyperlink ref="${entry.ref}" location="${escapeXmlAttr(location)}"/>`)
      } else {
        maxRelId += 1
        const relId = `rId${maxRelId}`
        hyperlinkTags.push(`<hyperlink ref="${entry.ref}" r:id="${relId}"/>`)
        relationshipTags.push(
          `<Relationship Id="${relId}" Type="${HYPERLINK_REL_TYPE}" Target="${escapeXmlAttr(entry.address)}" TargetMode="External"/>`,
        )
      }
    }

    if (hyperlinkTags.length === 0) continue

    if (relationshipTags.length > 0) {
      if (!/\bxmlns:r\s*=/.test(sheetXml)) {
        sheetXml = sheetXml.replace(
          /<worksheet\b/,
          '<worksheet xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"',
        )
      }
      if (/<\/Relationships>/i.test(relsXml)) {
        relsXml = relsXml.replace(/<\/Relationships>/i, `${relationshipTags.join('')}</Relationships>`)
      } else if (/<Relationships\b([^>]*)\/>/i.test(relsXml)) {
        relsXml = relsXml.replace(/<Relationships\b([^>]*)\/>/i, `<Relationships$1>${relationshipTags.join('')}</Relationships>`)
      }
      zip.file(relsPath, relsXml)
    }

    const joinedHyperlinks = hyperlinkTags.join('')
    if (/<\/(?:[A-Za-z_][\w.-]*:)?hyperlinks>/i.test(sheetXml)) {
      sheetXml = sheetXml.replace(
        /<\/((?:[A-Za-z_][\w.-]*:)?hyperlinks)>/i,
        `${joinedHyperlinks}</$1>`,
      )
    } else if (/<(?:[A-Za-z_][\w.-]*:)?hyperlinks\b[^>]*\/>/i.test(sheetXml)) {
      sheetXml = sheetXml.replace(
        /<((?:[A-Za-z_][\w.-]*:)?hyperlinks\b[^>]*?)\/>/i,
        `<$1>${joinedHyperlinks}</hyperlinks>`,
      )
    } else if (POST_HYPERLINKS_TAG_PATTERN.test(sheetXml)) {
      sheetXml = sheetXml.replace(
        POST_HYPERLINKS_TAG_PATTERN,
        (match) => `<hyperlinks>${joinedHyperlinks}</hyperlinks>${match}`,
      )
    } else {
      continue
    }

    zip.file(sheetPath, sheetXml)
    modified = true
  }

  if (!modified) return buffer
  return zip.generateAsync({ type: 'arraybuffer', compression: 'DEFLATE' })
}

function formatImportedNumericDisplayText(
  numberFormat: string,
  normalizedValue: unknown,
  fallbackText: string,
): string {
  if (!numberFormat || numberFormat.toLowerCase() === 'general') {
    return fallbackText
  }
  if (typeof normalizedValue !== 'number' || !Number.isFinite(normalizedValue)) {
    return fallbackText
  }
  try {
    const formatted = update(numberFormat, normalizedValue)
    return typeof formatted === 'string' ? formatted : fallbackText
  } catch {
    return fallbackText
  }
}

export interface XlsxImportResult extends XlsxChartDetectionResult {
  sheets: Sheet[]
}

export async function xlsxBufferToSheetsWithMetadata(
  buffer: ArrayBuffer,
): Promise<XlsxImportResult> {
  // Enforce pre-decompression ZIP bounds BEFORE either ExcelJS or chart JSZip scanning runs.
  validateXlsxZipArchive(buffer)
  const [sheets, chartDetection] = await Promise.all([
    loadValidatedXlsxBufferToSheets(buffer),
    detectUnsupportedXlsxCharts(buffer),
  ])
  return {
    sheets,
    ...chartDetection,
  }
}

export async function xlsxBufferToSheets(buffer: ArrayBuffer): Promise<Sheet[]> {
  validateXlsxZipArchive(buffer)
  return loadValidatedXlsxBufferToSheets(buffer)
}

async function loadValidatedXlsxBufferToSheets(buffer: ArrayBuffer): Promise<Sheet[]> {
  const styledWorkbook = new ExcelJS.Workbook()
  await styledWorkbook.xlsx.load(buffer as never)
  if (!styledWorkbook.worksheets.length) {
    throw new Error('The spreadsheet contains no worksheets')
  }
  checkWorkbookRenderBudget(styledWorkbook.worksheets.map((sheet) => [
    Math.max(sheet.rowCount + 49, 84), Math.max(sheet.columnCount + 9, 60),
  ] as const))

  const hasAnyDataValidation = styledWorkbook.worksheets.some((styledSheet) => {
    const dvModel = (styledSheet as unknown as {
      dataValidations?: { model?: Record<string, unknown> }
    }).dataValidations?.model
    if (!dvModel) return false
    for (const key in dvModel) {
      if (Object.prototype.hasOwnProperty.call(dvModel, key)) return true
    }
    return false
  })
  const hasAnyAutoFilter = styledWorkbook.worksheets.some((styledSheet) => Boolean(styledSheet.autoFilter))
  const [
    rawValidationOverrides,
    rawAutoFilters,
    { fallbackCommentsBySheet, visibleCommentsBySheet },
    rawInternalHyperlinks,
  ] = await Promise.all([
    hasAnyDataValidation
      ? extractRawWorksheetDataValidations(buffer)
      : Promise.resolve(undefined),
    hasAnyAutoFilter
      ? extractRawWorksheetAutoFilters(buffer)
      : Promise.resolve(undefined),
    extractXlsxCommentMetadata(buffer),
    extractRawInternalHyperlinks(buffer, styledWorkbook.worksheets.length),
  ])

  const themeColors = parseThemeColors(styledWorkbook.model.themes)
  const convertStyle = createFortuneStyleConverter(themeColors)
  const convertBorder = createFortuneBorderConverter(themeColors)
  // F12: sanitize and de-duplicate sheet names on import too, matching the
  // export side; crafted workbooks can carry duplicate or illegal names.
  const usedSheetNames = new Set<string>()
  const sheetNames = styledWorkbook.worksheets.map((styledSheet, index) =>
    uniqueSheetName(styledSheet.name, index, usedSheetNames))
  const isHiddenWorksheet = (ws: ExcelJS.Worksheet): boolean =>
    ws.state === 'hidden' || ws.state === 'veryHidden'
  const rawActiveTab = styledWorkbook.views?.[0]?.activeTab
  const firstVisibleSheetIndex = styledWorkbook.worksheets.findIndex((ws) => !isHiddenWorksheet(ws))
  const activeSheetIndex = (
    typeof rawActiveTab === 'number'
    && Number.isInteger(rawActiveTab)
    && rawActiveTab >= 0
    && rawActiveTab < styledWorkbook.worksheets.length
    && !isHiddenWorksheet(styledWorkbook.worksheets[rawActiveTab])
  )
    ? rawActiveTab
    : (firstVisibleSheetIndex >= 0 ? firstVisibleSheetIndex : 0)
  return styledWorkbook.worksheets.map((styledSheet, order) => {
    const sheetId = ensureSheetId(order)
    const celldata: NonNullable<Sheet['celldata']> = []
    const calcChain: NonNullable<Sheet['calcChain']> = []
    const borderInfo: FortuneBorderInfoEntry[] = []
    const hyperlink: SheetLinks = {}
    const visibleCommentCoords = visibleCommentsBySheet.get(order)
    // Single-pass traversal over allocated rows/cells skips sparse empty holes
    // while preserving row hidden/height metadata and styled/bordered/commented blanks.
    const rowlen: Record<string, number> = {}
    const rowhidden: Record<string, number> = {}
    const visitCell = (styledCell: ExcelJS.Cell, r: number, c: number) => {
      const borderEntry = convertBorder(
        styledCell.border as Parameters<typeof convertBorder>[0],
        r,
        c,
      )
      if (borderEntry) borderInfo.push(borderEntry)

      const ps = extractFortuneCellComment(
        styledCell,
        visibleCommentCoords?.has(`${r}_${c}`) ?? false,
      )
      const rawValue = styledCell.value
      const isObjectValue = rawValue !== null && typeof rawValue === 'object'
      let formula: string | undefined
      if (isObjectValue) {
        const rawFormula = styledCell.formula
        if (rawFormula) {
          formula = rawFormula.charCodeAt(0) === 61 ? rawFormula : '=' + rawFormula
        }
        if ('hyperlink' in rawValue) {
          const rawHyperlink = (rawValue as { hyperlink?: unknown }).hyperlink
          if (typeof rawHyperlink === 'string') {
            const link = importHyperlink(rawHyperlink)
            if (link) hyperlink[`${r}_${c}`] = link
          }
        }
      }
      let cachedValue: unknown = rawValue
      if (formula && isObjectValue) {
        const rawResult = 'result' in rawValue
          ? (rawValue as { result?: unknown }).result
          : undefined
        cachedValue = rawResult !== undefined ? rawResult : styledCell.result
      }
      const value = (
        typeof cachedValue === 'string'
        || typeof cachedValue === 'number'
        || typeof cachedValue === 'boolean'
      )
        ? cachedValue
        : normalizeExcelValue(cachedValue)
      const { style, visible } = convertStyle(styledCell)
      if (value === undefined && formula === undefined) {
        // Blank cell: keep it only when its own formatting is visible or it carries a comment.
        if (visible) {
          const blankCell = style.ct
            ? { ...style, ct: { ...style.ct } }
            : { ...style }
          celldata.push({
            r,
            c,
            v: ps ? { ...blankCell, ps } : blankCell,
          })
        } else if (ps) {
          celldata.push({ r, c, v: { ps } })
        }
        return
      }

      const richTextRuns = isObjectValue && 'richText' in rawValue
        ? toFortuneInlineStringRuns(styledCell, themeColors, style)
        : undefined
      const richTextValue = richTextRuns?.map((run) => String(run.v ?? '')).join('')
      const normalizedValue = richTextValue ?? value
      const errorValue = cachedValue !== null
        && typeof cachedValue === 'object'
        && 'error' in cachedValue
      const numberFormat = styledCell.numFmt?.trim() || 'General'
      const isDate = normalizedValue instanceof Date
      const cellType = isDate
        ? 'd'
        : errorValue
          ? 'e'
          : typeof normalizedValue === 'number'
            ? 'n'
            : typeof normalizedValue === 'boolean'
              ? 'b'
              : 'g'

      const dateSerial = isDate ? utcDateToExcelSerial(normalizedValue) : undefined
      const effectiveNumberFormat = isDate && numberFormat.toLowerCase() === 'general'
        ? defaultDateNumFmt(dateSerial!)
        : numberFormat
      const cellValue = isDate
        ? dateSerial
        : normalizedValue
      const displayText = cellValue === undefined
        ? undefined
        : isDate
          ? formatExcelDateSerial(dateSerial!, effectiveNumberFormat)
          : formatImportedNumericDisplayText(
              effectiveNumberFormat,
              normalizedValue,
              errorValue
                ? String(cellValue)
                : typeof rawValue === 'string'
                  ? rawValue
                  : (typeof rawValue === 'number' || typeof rawValue === 'boolean')
                    ? String(rawValue)
                    : richTextValue !== undefined
                      ? richTextValue
                      : (styledCell.text || String(cellValue)),
            )
      celldata.push({
        r,
        c,
        v: {
          ...style,
          v: cellValue,
          m: displayText,
          f: formula,
          ct: richTextRuns
            ? { fa: effectiveNumberFormat, t: 'inlineStr', s: richTextRuns }
            : { fa: effectiveNumberFormat, t: cellType },
          ...(ps ? { ps } : {}),
        },
      })
      if (formula && formula.trim().length > 0) {
        calcChain.push({
          r,
          c,
          id: sheetId,
          func: [true, cellValue, formula],
        })
      }
    }

    const visitRow = (row: ExcelJS.Row, rowNumber: number) => {
      const r = rowNumber - 1
      if (row.hidden) rowhidden[String(r)] = 1
      const rowHeight = Number(row.height)
      if (Number.isFinite(rowHeight) && rowHeight > 0) {
        rowlen[String(r)] = Math.max(
          Math.round(rowHeight * POINT_TO_PIXEL),
          1,
        )
      }
      const allocatedCells = (row as unknown as { _cells?: Array<ExcelJS.Cell | undefined> })._cells
      if (Array.isArray(allocatedCells)) {
        allocatedCells.forEach((styledCell, cellIndex) => {
          if (!styledCell) return
          visitCell(styledCell, r, cellIndex)
        })
      } else {
        row.eachCell({ includeEmpty: true }, (styledCell, columnNumber) => {
          visitCell(styledCell, r, columnNumber - 1)
        })
      }
    }

    const allocatedRows = (styledSheet as unknown as { _rows?: Array<ExcelJS.Row | undefined> })._rows
    if (Array.isArray(allocatedRows)) {
      allocatedRows.forEach((row, rowIndex) => {
        if (!row) return
        const rowNumber = typeof row.number === 'number' && row.number > 0 ? row.number : rowIndex + 1
        visitRow(row, rowNumber)
      })
    } else {
      styledSheet.eachRow({ includeEmpty: true }, visitRow)
    }

    const internalLinks = rawInternalHyperlinks?.get(order)
    if (internalLinks) {
      for (const [coordKey, link] of internalLinks) {
        if (!hyperlink[coordKey]) {
          hyperlink[coordKey] = link
        }
      }
    }

    const sheetRows = Math.max(styledSheet.rowCount + 49, 84)
    const sheetCols = Math.max(styledSheet.columnCount + 9, 60)
    const fallbackComments = fallbackCommentsBySheet.get(order)
    if (fallbackComments && fallbackComments.length > 0) {
      const boundedFallbackComments = fallbackComments.filter(
        (comment) => comment.r >= 0 && comment.r < sheetRows && comment.c >= 0 && comment.c < sheetCols,
      )
      if (boundedFallbackComments.length > 0) {
        applyCommentsToCelldata(celldata, boundedFallbackComments)
      }
    }

    const config: NonNullable<Sheet['config']> = {
      ...collectFortuneColumnConfig(styledSheet),
    }
    const merge = collectFortuneMerges(styledSheet)
    if (merge) {
      config.merge = merge
      applyMergesToCelldata(celldata, merge)
    }
    const filterSelect = collectFortuneAutoFilter(styledSheet)
    const filter = collectFortuneAutoFilterCriteria(
      filterSelect,
      celldata,
      rawAutoFilters?.get(order),
      rowhidden,
    )
    if (Object.keys(rowlen).length > 0) config.rowlen = rowlen
    if (Object.keys(rowhidden).length > 0) config.rowhidden = rowhidden
    if (borderInfo.length > 0) config.borderInfo = borderInfo

    const tabColor = resolveExcelColor(
      styledSheet.properties?.tabColor as ExtendedExcelColor | undefined,
      themeColors,
    )
    const hideGridLines = styledSheet.views?.[0]?.showGridLines === false

    return {
      name: sheetNames[order],
      id: sheetId,
      celldata,
      calcChain: calcChain.length > 0 ? calcChain : undefined,
      config: Object.keys(config).length > 0 ? config : undefined,
      frozen: collectFortuneFrozen(styledSheet),
      filter_select: filterSelect,
      ...(filter ? { filter } : {}),
      hyperlink: Object.keys(hyperlink).length ? hyperlink : undefined,
      // wps_04 F2: images, data validation and conditional formatting.
      images: collectFortuneImages(styledWorkbook, styledSheet, config),
      dataVerification: collectFortuneDataVerification(
        styledSheet,
        rawValidationOverrides?.get(order),
      ),
      luckysheet_conditionformat_save: collectFortuneConditionalFormats(styledSheet, themeColors),
      ...(tabColor ? { color: tabColor } : {}),
      ...(hideGridLines ? { showGridLines: 0 } : {}),
      order,
      status: order === activeSheetIndex ? 1 : 0,
      hide: isHiddenWorksheet(styledSheet) ? 1 : 0,
      row: sheetRows,
      column: sheetCols,
    } satisfies Sheet
  })
}

export async function sheetsToXlsxBuffer(sheets: Sheet[]): Promise<ArrayBuffer> {
  const workbook = new ExcelJS.Workbook()
  const sourceSheets = sheets.length > 0
    ? sheets
    : [{
        name: 'Sheet1',
        id: 'sheet_0',
        row: 84,
        column: 60,
        status: 1,
        celldata: [],
      } satisfies Sheet]

  const orderedSheets = sourceSheets
    .map((sheet, originalIndex) => ({
      sheet,
      originalIndex,
      sortOrder: typeof sheet.order === 'number' && Number.isFinite(sheet.order)
        ? sheet.order
        : originalIndex,
    }))
    .sort((a, b) => (a.sortOrder - b.sortOrder) || (a.originalIndex - b.originalIndex))
    .map(({ sheet }) => sheet)

  const activeVisibleIndex = orderedSheets.findIndex((sheet) => sheet.status === 1 && sheet.hide !== 1)
  const firstVisibleIndex = orderedSheets.findIndex((sheet) => sheet.hide !== 1)
  const activeTab = activeVisibleIndex >= 0
    ? activeVisibleIndex
    : (firstVisibleIndex >= 0 ? firstVisibleIndex : 0)
  workbook.views = [{
    x: 0,
    y: 0,
    width: 12000,
    height: 24000,
    firstSheet: 0,
    activeTab,
    visibility: 'visible',
  }]

  const usedNames = new Set<string>()
  const visibleCommentsBySheetId = new Map<number, Set<string>>()
  const formulaHyperlinksBySheetId = new Map<number, FormulaHyperlinkPatchEntry[]>()
  for (const [index, sheet] of orderedSheets.entries()) {
    const worksheet = workbook.addWorksheet(uniqueSheetName(sheet.name || `Sheet${index + 1}`, index, usedNames))
    if (sheet.hide === 1) worksheet.state = 'hidden'
    if (typeof sheet.color === 'string') {
      const tabColorArgb = fortuneColorToArgb(sheet.color)
      if (tabColorArgb) {
        worksheet.properties.tabColor = { argb: tabColorArgb }
      }
    }
    exportSheetLayout(worksheet, sheet)
    if (sheet.showGridLines === 0 || sheet.showGridLines === false) {
      if (Array.isArray(worksheet.views) && worksheet.views.length > 0) {
        worksheet.views = worksheet.views.map((view, viewIndex) => (
          viewIndex === 0 ? { ...view, showGridLines: false } : view
        ))
      } else {
        worksheet.views = [{ showGridLines: false }]
      }
    }

    const cells = authoredCells(sheet)

    let wroteContent = false
    const exportedHyperlinkCoords = new Set<string>()
    for (const entry of cells || []) {
      // Skip malformed coordinates rather than letting exceljs misplace or throw.
      if (!validCellCoord(entry.r, entry.c)) continue
      const excelCell = worksheet.getCell(entry.r + 1, entry.c + 1)
      const coordKey = entry.r + '_' + entry.c
      const link = sheet.hyperlink?.[coordKey]
      const address = link ? exportHyperlink(link, worksheet.name) : undefined
      const hasFormula = typeof entry.v?.f === 'string' && entry.v.f.replace(/^=/, '').length > 0
      if (address && !hasFormula) {
        const inlineText = entry.v?.ct?.t === 'inlineStr' && Array.isArray(entry.v.ct.s)
          ? entry.v.ct.s.map((run: { v?: unknown }) => String(run?.v ?? '')).join('')
          : undefined
        const linkText = entry.v?.v !== undefined && entry.v?.v !== null
          ? String(entry.v.v)
          : inlineText || (entry.v?.m !== undefined && entry.v?.m !== null ? String(entry.v.m) : link?.linkAddress || address)
        excelCell.value = { text: linkText, hyperlink: address }
        exportedHyperlinkCoords.add(coordKey)
      } else {
        applyFortuneCellValue(excelCell, entry.v)
        if (hasFormula) {
          exportedHyperlinkCoords.add(coordKey)
          if (address) {
            let sheetLinks = formulaHyperlinksBySheetId.get(worksheet.id)
            if (!sheetLinks) {
              sheetLinks = []
              formulaHyperlinksBySheetId.set(worksheet.id, sheetLinks)
            }
            sheetLinks.push({
              ref: `${indexToColumnLetters(entry.c)}${entry.r + 1}`,
              address,
            })
          }
        }
      }
      applyFortuneCellStyle(excelCell, entry.v)
      // wps_04 F2: cell comments.
      if (applyFortuneCellComment(excelCell, entry.v) && entry.v?.ps?.isShow === true) {
        let visibleCoords = visibleCommentsBySheetId.get(worksheet.id)
        if (!visibleCoords) {
          visibleCoords = new Set<string>()
          visibleCommentsBySheetId.set(worksheet.id, visibleCoords)
        }
        visibleCoords.add(coordKey)
      }
      wroteContent = true
    }

    if (sheet.hyperlink) {
      for (const [coordKey, link] of Object.entries(sheet.hyperlink)) {
        if (exportedHyperlinkCoords.has(coordKey) || !link) continue
        const [rText, cText] = coordKey.split('_')
        const r = Number(rText)
        const c = Number(cText)
        if (!validCellCoord(r, c)) continue
        const address = exportHyperlink(link, worksheet.name)
        if (!address) continue
        worksheet.getCell(r + 1, c + 1).value = {
          text: link.linkAddress || address,
          hyperlink: address,
        }
        wroteContent = true
      }
    }

    applyFortuneSheetMerges(worksheet, sheet)
    // wps_04 F2: borders, images, data validation and conditional formatting.
    applyFortuneBorders(worksheet, sheet)
    applyFortuneImages(workbook, worksheet, sheet)
    applyFortuneDataValidations(worksheet, sheet)
    applyFortuneConditionalFormats(worksheet, sheet)

    if (!wroteContent) {
      worksheet.getCell('A1').value = ''
    }
  }

  const buffer = await workbook.xlsx.writeBuffer()
  const patchedCfBuffer = await patchDuplicateValueRulesInXlsxBuffer(
    workbook,
    asArrayBuffer(buffer as ArrayBuffer | Uint8Array),
  )
  const patchedCommentBuffer = await patchVisibleCommentsInXlsxBuffer(
    visibleCommentsBySheetId,
    patchedCfBuffer,
  )
  const patchedAutoFilterBuffer = await patchAutoFilterCriteriaInXlsxBuffer(
    workbook,
    orderedSheets,
    patchedCommentBuffer,
  )
  return patchFormulaHyperlinksInXlsxBuffer(
    formulaHyperlinksBySheetId,
    patchedAutoFilterBuffer,
  )
}
