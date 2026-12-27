import ExcelJS from 'exceljs'
import type { DataValidation } from 'exceljs'
import JSZip from 'jszip'
import type { Sheet } from '@fortune-sheet/core'
import {
  EXCEL_MAX_COLUMN,
  EXCEL_MAX_ROW,
  indexToColumnLetters,
  parseCellAddress,
  validCellCoord,
  type CellAddressRange,
} from './xlsx-coordinates'

/* ---- Data validation ------------------------------------------------ */
const DV_OPERATOR_TO_FORTUNE: Record<string, string> = {
  between: 'between',
  notBetween: 'notBetween',
  equal: 'equal',
  notEqual: 'notEqualTo',
  greaterThan: 'moreThanThe',
  lessThan: 'lessThan',
  greaterThanOrEqual: 'greaterOrEqualTo',
  lessThanOrEqual: 'lessThanOrEqualTo',
}

const DATE_DV_OPERATOR_TO_FORTUNE: Record<string, string> = {
  between: 'between',
  notBetween: 'notBetween',
  equal: 'equal',
  notEqual: 'notEqualTo',
  lessThan: 'earlierThan',
  lessThanOrEqual: 'noLaterThan',
  greaterThan: 'laterThan',
  greaterThanOrEqual: 'noEarlierThan',
}

const EXCEL_DATE_SERIAL_RE = /^\d+(?:\.\d+)?$/
const ISO_DATE_PREFIX_RE = /^(\d{4}-\d{2}-\d{2})(?:[T\s].*)?$/
const EXCEL_MIN_DATE_SERIAL = 1
const EXCEL_MAX_DATE_SERIAL = 2_958_465

// Per-sheet total entry budget so multi-rule or full-column/full-row sheets
// never exhaust memory when expanded into Fortune's per-cell dataVerification map.
export const MAX_DATA_VERIFICATION_CELLS = 50_000

const COLUMN_ONLY_RANGE_RE = /^([A-Za-z]+):([A-Za-z]+)$/
const ROW_ONLY_RANGE_RE = /^(\d+):(\d+)$/
const UNBOUNDED_SQREF_TOKEN_RE = /^\$?(?:[A-Za-z]+:\$?[A-Za-z]+|\d+:\$?\d+)$/

/** Column letters (`A`, `Z`, `AA`) → 0-based index. */
function columnLettersToIndex(text: string): number {
  let index = 0
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i)
    const upper = code >= 97 && code <= 122 ? code - 32 : code
    const digit = upper - 64
    if (digit < 1 || digit > 26) return -1
    index = index * 26 + digit
  }
  return index - 1
}

/**
 * Fast-path parser for plain single-cell keys (`A2`, `BC1048576`) that ExcelJS
 * emits when loading a workbook. Returns null for ranges, multi-area sqrefs,
 * `$`-anchored refs, or sheet-qualified refs so the caller falls back to
 * `parseValidationRange`.
 */
function parsePlainSingleCell(
  address: string,
  maxRow: number,
  maxCol: number,
): { r: number; c: number; inBounds: boolean } | null {
  const len = address.length
  if (len < 2) return null
  let i = 0
  let col = 0
  while (i < len) {
    const code = address.charCodeAt(i)
    if (code >= 65 && code <= 90) {
      col = col * 26 + (code - 64)
      i += 1
    } else if (code >= 97 && code <= 122) {
      col = col * 26 + (code - 96)
      i += 1
    } else {
      break
    }
  }
  if (i === 0 || i === len) return null
  let row = 0
  while (i < len) {
    const code = address.charCodeAt(i)
    if (code < 48 || code > 57) return null
    row = row * 10 + (code - 48)
    i += 1
  }
  if (row < 1) return null
  const r = row - 1
  const c = col - 1
  return { r, c, inBounds: r <= maxRow && c <= maxCol }
}

/** Parse a validation sqref token, including column-only (`A:A`, `A:C`) and
 *  row-only (`1:1`, `2:10`) references clamped to active worksheet bounds. */
function parseValidationRange(
  address: string,
  maxRow: number,
  maxCol: number,
): CellAddressRange | null {
  const cleaned = address
    .replace(/^[^!]*!/, '')
    .replace(/\$/g, '')
    .trim()
  if (!cleaned) return null

  const colMatch = COLUMN_ONLY_RANGE_RE.exec(cleaned)
  if (colMatch) {
    const startCol = columnLettersToIndex(colMatch[1])
    const endCol = columnLettersToIndex(colMatch[2])
    if (startCol < 0 || endCol < 0 || startCol > EXCEL_MAX_COLUMN || endCol > EXCEL_MAX_COLUMN) {
      return null
    }
    return {
      r1: 0,
      r2: maxRow,
      c1: Math.min(startCol, endCol),
      c2: Math.max(startCol, endCol),
    }
  }

  const rowMatch = ROW_ONLY_RANGE_RE.exec(cleaned)
  if (rowMatch) {
    const startRow = Number(rowMatch[1]) - 1
    const endRow = Number(rowMatch[2]) - 1
    if (
      !Number.isInteger(startRow) || !Number.isInteger(endRow)
      || startRow < 0 || endRow < 0
      || startRow > EXCEL_MAX_ROW || endRow > EXCEL_MAX_ROW
    ) {
      return null
    }
    return {
      r1: Math.min(startRow, endRow),
      r2: Math.max(startRow, endRow),
      c1: 0,
      c2: maxCol,
    }
  }

  return parseCellAddress(cleaned)
}

function unescapeXmlText(text: string): string {
  return text.replace(
    /&(quot|apos|lt|gt|amp|#\d+|#x[0-9a-fA-F]+);/g,
    (entity, token: string) => {
      switch (token) {
        case 'quot': return '"'
        case 'apos': return '\''
        case 'lt': return '<'
        case 'gt': return '>'
        case 'amp': return '&'
        default: {
          const codePoint = token.startsWith('#x')
            ? Number.parseInt(token.slice(2), 16)
            : Number.parseInt(token.slice(1), 10)
          return Number.isFinite(codePoint) ? String.fromCodePoint(codePoint) : entity
        }
      }
    },
  )
}

function parseXmlAttributes(attrText: string): Record<string, string> {
  const attrs: Record<string, string> = {}
  const re = /([A-Za-z_][\w:.-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/g
  let match: RegExpExecArray | null
  while ((match = re.exec(attrText)) !== null) {
    attrs[match[1]] = unescapeXmlText(match[2] ?? match[3] ?? '')
  }
  return attrs
}

function parseXmlBool(value: string | undefined): boolean | undefined {
  if (value === undefined) return undefined
  if (value === '1' || value === 'true') return true
  if (value === '0' || value === 'false') return false
  return undefined
}

function sqrefHasUnboundedToken(sqref: string): boolean {
  for (const token of sqref.trim().split(/\s+/)) {
    if (UNBOUNDED_SQREF_TOKEN_RE.test(token)) return true
  }
  return false
}

const STRICT_INTEGER_RE = /^[+-]?\d+$/
const STRICT_NUMBER_RE = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/

function isNonNumericFormulaBound(type: string, formula: string): boolean {
  const trimmed = formula.trim()
  if (!trimmed) return false
  if (type === 'whole' || type === 'textLength') {
    return !STRICT_INTEGER_RE.test(trimmed)
  }
  if (type === 'decimal' || type === 'date') {
    return !STRICT_NUMBER_RE.test(trimmed)
  }
  return false
}

/** Parse raw `<dataValidations>` XML for a worksheet when it contains
 *  unbounded column-only/row-only `sqref` targets that ExcelJS collapses
 *  or non-numeric formula bounds in `whole`/`decimal`/`textLength`/`date`
 *  rules that ExcelJS coerces into `NaN` or `Invalid Date`. */
function parseRawDataValidationsFromSheetXml(xml: string): Record<string, unknown> | null {
  const blockMatch = /<dataValidations\b[^>]*>([\s\S]*?)<\/dataValidations>/.exec(xml)
  if (!blockMatch) return null
  const block = blockMatch[1]

  const dvTagRe = /<dataValidation\b([^>]*?)(?:\/>|>([\s\S]*?)<\/dataValidation>)/g
  const parsed: Array<{ sqref: string; dv: Record<string, unknown> }> = []
  let needsRawOverride = false
  let match: RegExpExecArray | null
  while ((match = dvTagRe.exec(block)) !== null) {
    const attrs = parseXmlAttributes(match[1])
    const sqref = attrs.sqref?.trim()
    if (!sqref) continue
    if (sqrefHasUnboundedToken(sqref)) needsRawOverride = true

    const body = match[2] ?? ''
    const type = attrs.type || 'any'
    const formulae: unknown[] = []
    const f1Match = /<formula1\b[^>]*>([\s\S]*?)<\/formula1>/.exec(body)
    if (f1Match) {
      const f1 = unescapeXmlText(f1Match[1])
      formulae.push(f1)
      if (isNonNumericFormulaBound(type, f1)) needsRawOverride = true
    }
    const f2Match = /<formula2\b[^>]*>([\s\S]*?)<\/formula2>/.exec(body)
    if (f2Match) {
      const f2 = unescapeXmlText(f2Match[1])
      formulae.push(f2)
      if (isNonNumericFormulaBound(type, f2)) needsRawOverride = true
    }

    const dv: Record<string, unknown> = { type, formulae }
    const allowBlank = parseXmlBool(attrs.allowBlank)
    if (allowBlank !== undefined) dv.allowBlank = allowBlank
    const showInputMessage = parseXmlBool(attrs.showInputMessage)
    if (showInputMessage !== undefined) dv.showInputMessage = showInputMessage
    const showErrorMessage = parseXmlBool(attrs.showErrorMessage)
    if (showErrorMessage !== undefined) dv.showErrorMessage = showErrorMessage
    if (type !== 'any' && type !== 'list' && type !== 'custom') {
      dv.operator = attrs.operator ?? 'between'
    }
    if (attrs.prompt !== undefined) dv.prompt = attrs.prompt
    if (attrs.promptTitle !== undefined) dv.promptTitle = attrs.promptTitle
    if (attrs.error !== undefined) dv.error = attrs.error
    if (attrs.errorTitle !== undefined) dv.errorTitle = attrs.errorTitle
    if (attrs.errorStyle !== undefined) dv.errorStyle = attrs.errorStyle

    parsed.push({ sqref, dv })
  }

  if (!needsRawOverride || parsed.length === 0) return null
  const model: Record<string, unknown> = {}
  for (const item of parsed) {
    model[item.sqref] = item.dv
  }
  return model
}

function normalizeWorkbookRelTarget(target: string): string {
  const cleaned = target.replace(/^\/+/, '').replace(/^\.\//, '')
  return cleaned.startsWith('xl/') ? cleaned : `xl/${cleaned}`
}

const ZIP_EOCD_SIGNATURE = 0x06054b50
const ZIP_CD_HEADER_SIGNATURE = 0x02014b50
const ZIP_LOCAL_HEADER_SIGNATURE = 0x04034b50
const ZIP_EOCD_MIN_SIZE = 22
const ZIP_MAX_COMMENT_LENGTH = 65_535
const UTF8_DECODER = new TextDecoder('utf-8')
const DV_OPEN_BYTES = new TextEncoder().encode('<dataValidations')
const DV_CLOSE_BYTES = new TextEncoder().encode('</dataValidations>')

interface ZipCentralDirEntry {
  compressionMethod: number
  compressedSize: number
  localHeaderOffset: number
}

function parseZipCentralDirectory(bytes: Uint8Array): Map<string, ZipCentralDirEntry> | null {
  const byteLength = bytes.byteLength
  if (byteLength < ZIP_EOCD_MIN_SIZE) return null
  const view = new DataView(bytes.buffer, bytes.byteOffset, byteLength)

  const minEocdOffset = Math.max(0, byteLength - ZIP_EOCD_MIN_SIZE - ZIP_MAX_COMMENT_LENGTH)
  let eocdOffset = -1
  for (let pos = byteLength - ZIP_EOCD_MIN_SIZE; pos >= minEocdOffset; pos -= 1) {
    if (view.getUint32(pos, true) !== ZIP_EOCD_SIGNATURE) continue
    const commentLength = view.getUint16(pos + 20, true)
    if (pos + ZIP_EOCD_MIN_SIZE + commentLength === byteLength) {
      eocdOffset = pos
      break
    }
  }
  if (eocdOffset < 0) return null

  const totalEntries = view.getUint16(eocdOffset + 10, true)
  const cdSize = view.getUint32(eocdOffset + 12, true)
  const cdOffset = view.getUint32(eocdOffset + 16, true)
  // Fall back to JSZip for ZIP64 archives.
  if (totalEntries === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
    return null
  }
  if (cdOffset + cdSize > eocdOffset) return null

  const entries = new Map<string, ZipCentralDirEntry>()
  let cursor = cdOffset
  const cdEnd = cdOffset + cdSize
  while (cursor < cdEnd) {
    if (cursor + 46 > cdEnd) return null
    if (view.getUint32(cursor, true) !== ZIP_CD_HEADER_SIGNATURE) return null
    const compressionMethod = view.getUint16(cursor + 10, true)
    const compressedSize = view.getUint32(cursor + 20, true)
    const uncompressedSize = view.getUint32(cursor + 24, true)
    const fileNameLength = view.getUint16(cursor + 28, true)
    const extraFieldLength = view.getUint16(cursor + 30, true)
    const fileCommentLength = view.getUint16(cursor + 32, true)
    const localHeaderOffset = view.getUint32(cursor + 42, true)
    if (
      compressedSize === 0xffffffff
      || uncompressedSize === 0xffffffff
      || localHeaderOffset === 0xffffffff
    ) {
      return null
    }
    const nameStart = cursor + 46
    const nextCursor = nameStart + fileNameLength + extraFieldLength + fileCommentLength
    if (nextCursor > cdEnd) return null

    const rawName = UTF8_DECODER.decode(bytes.subarray(nameStart, nameStart + fileNameLength))
    const normalizedName = rawName.replace(/\\/g, '/').replace(/^\/+/, '')
    entries.set(normalizedName, {
      compressionMethod,
      compressedSize,
      localHeaderOffset,
    })
    cursor = nextCursor
  }
  return entries
}

function getZipEntryPayload(bytes: Uint8Array, entry: ZipCentralDirEntry): Uint8Array | null {
  const offset = entry.localHeaderOffset
  if (offset + 30 > bytes.byteLength) return null
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  if (view.getUint32(offset, true) !== ZIP_LOCAL_HEADER_SIGNATURE) return null
  const fileNameLength = view.getUint16(offset + 26, true)
  const extraFieldLength = view.getUint16(offset + 28, true)
  const dataStart = offset + 30 + fileNameLength + extraFieldLength
  const dataEnd = dataStart + entry.compressedSize
  if (dataEnd > bytes.byteLength) return null
  return bytes.subarray(dataStart, dataEnd)
}

function findBytePattern(
  haystack: Uint8Array,
  needle: Uint8Array,
  anchorOffset: number,
  fromIndex = 0,
): number {
  const needleLen = needle.byteLength
  const maxStart = haystack.byteLength - needleLen
  if (fromIndex > maxStart) return -1
  const anchorByte = needle[anchorOffset]
  let searchPos = Math.max(0, fromIndex) + anchorOffset
  while (searchPos <= maxStart + anchorOffset) {
    const hit = haystack.indexOf(anchorByte, searchPos)
    if (hit < 0) return -1
    const start = hit - anchorOffset
    if (start > maxStart) return -1
    let matched = true
    for (let i = 0; i < needleLen; i += 1) {
      if (haystack[start + i] !== needle[i]) {
        matched = false
        break
      }
    }
    if (matched) return start
    searchPos = hit + 1
  }
  return -1
}

type InflateRawFn = (data: Uint8Array) => Uint8Array
let cachedNodeInflateRaw: InflateRawFn | null | undefined

async function getNodeInflateRaw(): Promise<InflateRawFn | null> {
  if (cachedNodeInflateRaw !== undefined) return cachedNodeInflateRaw
  if (typeof process === 'undefined' || !process.versions?.node) {
    cachedNodeInflateRaw = null
    return null
  }
  try {
    const modName = ['node', 'zlib'].join(':')
    const mod = await import(/* @vite-ignore */ modName) as {
      inflateRawSync?: (buf: Uint8Array) => Uint8Array
    }
    cachedNodeInflateRaw = typeof mod.inflateRawSync === 'function' ? mod.inflateRawSync : null
  } catch {
    cachedNodeInflateRaw = null
  }
  return cachedNodeInflateRaw
}

async function inflateRawBytes(
  compressed: Uint8Array,
  nodeInflateRaw: InflateRawFn | null,
): Promise<Uint8Array> {
  if (nodeInflateRaw) {
    return nodeInflateRaw(compressed)
  }
  const ds = new DecompressionStream('deflate-raw')
  const writer = ds.writable.getWriter()
  const writePromise = writer.write(compressed as BufferSource).then(
    () => writer.close(),
    () => {},
  )
  const inflated = new Uint8Array(await new Response(ds.readable).arrayBuffer())
  await writePromise.catch(() => {})
  return inflated
}

async function readZipEntryText(
  bytes: Uint8Array,
  entry: ZipCentralDirEntry,
  nodeInflateRaw: InflateRawFn | null,
): Promise<string> {
  const payload = getZipEntryPayload(bytes, entry)
  if (!payload) throw new Error('Invalid ZIP local file header')
  if (entry.compressionMethod === 0) {
    return UTF8_DECODER.decode(payload)
  }
  if (entry.compressionMethod !== 8) {
    throw new Error(`Unsupported ZIP compression method: ${entry.compressionMethod}`)
  }
  const inflated = await inflateRawBytes(payload, nodeInflateRaw)
  return UTF8_DECODER.decode(inflated)
}

function extractDataValidationsSliceFromRawBytes(rawBytes: Uint8Array): string | null {
  const openIdx = findBytePattern(rawBytes, DV_OPEN_BYTES, 5, 0)
  if (openIdx < 0) return null
  const closeIdx = findBytePattern(rawBytes, DV_CLOSE_BYTES, 6, openIdx + DV_OPEN_BYTES.byteLength)
  const sliceEnd = closeIdx >= 0 ? closeIdx + DV_CLOSE_BYTES.byteLength : rawBytes.byteLength
  return UTF8_DECODER.decode(rawBytes.subarray(openIdx, sliceEnd))
}

async function extractDataValidationsSliceFromZipEntry(
  bytes: Uint8Array,
  entry: ZipCentralDirEntry,
  nodeInflateRaw: InflateRawFn | null,
): Promise<string | null> {
  const payload = getZipEntryPayload(bytes, entry)
  if (!payload) throw new Error('Invalid ZIP local file header')
  if (entry.compressionMethod === 0) {
    return extractDataValidationsSliceFromRawBytes(payload)
  }
  if (entry.compressionMethod !== 8) {
    throw new Error(`Unsupported ZIP compression method: ${entry.compressionMethod}`)
  }
  const inflated = await inflateRawBytes(payload, nodeInflateRaw)
  return extractDataValidationsSliceFromRawBytes(inflated)
}

function resolveWorkbookSheetPaths(workbookXml: string, relsXml: string): string[] {
  const sheetPaths: string[] = []
  const relTargets = new Map<string, string>()
  const relRe = /<Relationship\b([^>]*?)\/?>/g
  let relMatch: RegExpExecArray | null
  while ((relMatch = relRe.exec(relsXml)) !== null) {
    const attrs = parseXmlAttributes(relMatch[1])
    if (attrs.Id && attrs.Target) {
      relTargets.set(attrs.Id, normalizeWorkbookRelTarget(attrs.Target))
    }
  }
  const sheetRe = /<sheet\b([^>]*?)\/?>/g
  let sheetMatch: RegExpExecArray | null
  while ((sheetMatch = sheetRe.exec(workbookXml)) !== null) {
    const attrs = parseXmlAttributes(sheetMatch[1])
    const relId = attrs['r:id'] ?? attrs.id
    const target = relId ? relTargets.get(relId) : undefined
    if (target) sheetPaths.push(target)
  }
  return sheetPaths
}

function dvHasInvalidFormulaBound(dv: unknown): boolean {
  if (!dv || typeof dv !== 'object') return false
  const formulae = (dv as { formulae?: unknown }).formulae
  if (!Array.isArray(formulae)) return false
  for (let i = 0; i < formulae.length; i += 1) {
    const f = formulae[i]
    if (typeof f === 'number' && !Number.isFinite(f)) return true
    if (f instanceof Date && !Number.isFinite(f.getTime())) return true
  }
  return false
}

/** Check whether an ExcelJS-loaded worksheet may have collapsed unbounded
 *  `sqref` keys (`A:A`, `1:1` → `A1`) or `NaN` / `Invalid Date` formula bounds
 *  that require raw OOXML `<dataValidations>` recovery. */
function worksheetNeedsRawValidationRecovery(worksheet: ExcelJS.Worksheet): boolean {
  const model = (worksheet as unknown as {
    dataValidations?: { model?: Record<string, unknown> }
  }).dataValidations?.model
  if (!model) return false
  if (Object.prototype.hasOwnProperty.call(model, 'A1')) return true

  const keys = Object.keys(model)
  const keyCount = keys.length
  if (keyCount === 0) return false
  if (keyCount === 1) return true

  let lastDv: object | null = null
  let lastDvCount = 0
  let dvCounts: Map<object, number> | null = null

  for (let i = 0; i < keyCount; i += 1) {
    const key = keys[i]
    if (key.indexOf(':') !== -1 || key.indexOf(' ') !== -1) return true
    const dv = model[key]
    if (!dv || typeof dv !== 'object') continue
    if (dv === lastDv) {
      lastDvCount = 2
      continue
    }
    if (lastDv !== null) {
      if (!dvCounts) dvCounts = new Map<object, number>()
      const prevLast = dvCounts.get(lastDv)
      if (prevLast === undefined) {
        dvCounts.set(lastDv, lastDvCount)
      } else if (prevLast === 1) {
        dvCounts.set(lastDv, 2)
      }
    }
    lastDv = dv
    const existing = dvCounts?.get(dv)
    if (existing === undefined) {
      if (dvHasInvalidFormulaBound(dv)) return true
      lastDvCount = 1
    } else {
      lastDvCount = 2
    }
  }

  if (lastDv !== null) {
    if (!dvCounts) {
      return lastDvCount === 1
    }
    const prevLast = dvCounts.get(lastDv)
    if (prevLast === undefined) {
      if (lastDvCount === 1) return true
    } else if (prevLast === 1 && lastDvCount === 0) {
      return true
    } else if (prevLast === 1) {
      dvCounts.set(lastDv, 2)
    }
  }
  if (dvCounts) {
    for (const count of dvCounts.values()) {
      if (count === 1) return true
    }
  }
  return false
}

async function extractRawWorksheetDataValidationsWithJsZip(
  buffer: ArrayBuffer,
  candidateIndices: Set<number> | null,
): Promise<Map<number, Record<string, unknown>> | undefined> {
  let zip: JSZip
  try {
    zip = await JSZip.loadAsync(buffer)
  } catch {
    return undefined
  }

  const workbookXml = await zip.file('xl/workbook.xml')?.async('string')
  const relsXml = await zip.file('xl/_rels/workbook.xml.rels')?.async('string')
  const sheetPaths = workbookXml && relsXml
    ? resolveWorkbookSheetPaths(workbookXml, relsXml)
    : []

  const overrides = new Map<number, Record<string, unknown>>()
  for (let index = 0; index < sheetPaths.length; index += 1) {
    if (candidateIndices && !candidateIndices.has(index)) continue
    const file = zip.file(sheetPaths[index]) ?? zip.file(`xl/worksheets/sheet${index + 1}.xml`)
    if (!file) continue
    const xml = await file.async('string')
    if (!xml.includes('<dataValidations')) continue
    const rawModel = parseRawDataValidationsFromSheetXml(xml)
    if (rawModel) overrides.set(index, rawModel)
  }
  return overrides.size > 0 ? overrides : undefined
}

/** Recover raw OOXML `<dataValidations>` models for worksheets whose `sqref`
 *  contains whole-column (`A:A`) or whole-row (`1:1`) ranges that ExcelJS
 *  collapses during `workbook.xlsx.load`, or non-numeric formula bounds in
 *  `whole`/`decimal`/`textLength`/`date` rules that ExcelJS turns into
 *  `NaN` or `Invalid Date`. */
export async function extractRawWorksheetDataValidations(
  buffer: ArrayBuffer,
  worksheets?: readonly ExcelJS.Worksheet[],
): Promise<Map<number, Record<string, unknown>> | undefined> {
  let candidateIndices: Set<number> | null = null
  if (worksheets) {
    candidateIndices = new Set<number>()
    for (let i = 0; i < worksheets.length; i += 1) {
      if (worksheetNeedsRawValidationRecovery(worksheets[i])) {
        candidateIndices.add(i)
      }
    }
    if (candidateIndices.size === 0) return undefined
  }

  const nodeInflateRaw = await getNodeInflateRaw()
  if (nodeInflateRaw || typeof DecompressionStream !== 'undefined') {
    try {
      const bytes = new Uint8Array(buffer)
      const entries = parseZipCentralDirectory(bytes)
      if (entries) {
        const workbookEntry = entries.get('xl/workbook.xml')
        const relsEntry = entries.get('xl/_rels/workbook.xml.rels')
        const sheetPaths = workbookEntry && relsEntry
          ? resolveWorkbookSheetPaths(
            await readZipEntryText(bytes, workbookEntry, nodeInflateRaw),
            await readZipEntryText(bytes, relsEntry, nodeInflateRaw),
          )
          : []

        const overrides = new Map<number, Record<string, unknown>>()
        for (let index = 0; index < sheetPaths.length; index += 1) {
          if (candidateIndices && !candidateIndices.has(index)) continue
          const sheetEntry = entries.get(sheetPaths[index])
            ?? entries.get(`xl/worksheets/sheet${index + 1}.xml`)
          if (!sheetEntry) continue
          const dvSliceXml = await extractDataValidationsSliceFromZipEntry(
            bytes,
            sheetEntry,
            nodeInflateRaw,
          )
          if (!dvSliceXml) continue
          const rawModel = parseRawDataValidationsFromSheetXml(dvSliceXml)
          if (rawModel) overrides.set(index, rawModel)
        }
        return overrides.size > 0 ? overrides : undefined
      }
    } catch {
      // Fall back to JSZip for archives with unsupported compression or layout quirks.
    }
  }

  return extractRawWorksheetDataValidationsWithJsZip(buffer, candidateIndices)
}

/** Strip the leading '=' and surrounding quotes from a DV formula. */
function dvFormulaText(value: unknown): string {
  if (typeof value === 'number' && !Number.isFinite(value)) return ''
  let text = String(value ?? '')
  if (text.startsWith('=')) text = text.slice(1)
  if (text.length >= 2 && text.startsWith('"') && text.endsWith('"')) {
    text = text.slice(1, -1).replace(/""/g, '"')
  }
  return text
}

/** Unquote literal list strings (`"Yes,No"`) while preserving a leading `=`
 *  marker on formula dropdown sources (`=$B:$B`, `=StatusList`, `=INDIRECT(...)`). */
function dvListFormulaText(value: unknown): string {
  if (value === null || value === undefined) return ''
  const raw = String(value).trim()
  if (!raw) return ''
  if (raw.length >= 2 && raw.startsWith('"') && raw.endsWith('"')) {
    return raw.slice(1, -1).replace(/""/g, '"')
  }
  return raw.startsWith('=') ? raw : `=${raw}`
}

/** Format a Date using UTC calendar fields so Excel dates never shift across time zones. */
function formatUtcDateYmd(date: Date): string {
  const year = String(date.getUTCFullYear()).padStart(4, '0')
  const month = String(date.getUTCMonth() + 1).padStart(2, '0')
  const day = String(date.getUTCDate()).padStart(2, '0')
  return `${year}-${month}-${day}`
}

/** Convert an Excel 1900-epoch date serial number to a YYYY-MM-DD string. */
function excelSerialToYmd(serial: number): string {
  const ms = Math.round((serial - 25569) * 86_400_000)
  const date = new Date(ms)
  return Number.isFinite(date.getTime()) ? formatUtcDateYmd(date) : String(serial)
}

/** Normalize an Excel date validation bound to YYYY-MM-DD while leaving formulas intact. */
function dvDateFormulaText(value: unknown): string {
  if (value === null || value === undefined) return ''
  if (value instanceof Date) {
    return Number.isFinite(value.getTime()) ? formatUtcDateYmd(value) : ''
  }
  if (typeof value === 'number') {
    if (
      Number.isFinite(value)
      && value >= EXCEL_MIN_DATE_SERIAL
      && value <= EXCEL_MAX_DATE_SERIAL
    ) {
      return excelSerialToYmd(value)
    }
    return String(value)
  }
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (!trimmed) return ''
    if (trimmed.startsWith('=')) return trimmed
    if (EXCEL_DATE_SERIAL_RE.test(trimmed)) {
      const serial = Number(trimmed)
      if (
        Number.isFinite(serial)
        && serial >= EXCEL_MIN_DATE_SERIAL
        && serial <= EXCEL_MAX_DATE_SERIAL
      ) {
        return excelSerialToYmd(serial)
      }
    }
    const isoMatch = ISO_DATE_PREFIX_RE.exec(trimmed)
    if (isoMatch) return isoMatch[1]
    return dvFormulaText(value)
  }
  return dvFormulaText(value)
}

/** Build one frozen Fortune dataVerification entry from an ExcelJS validation. */
function toFortuneDataVerificationEntry(
  dv: unknown,
): Readonly<Record<string, unknown>> | null {
  const validation = dv as {
    type?: string
    operator?: string
    formulae?: unknown[]
    allowBlank?: boolean
    showErrorMessage?: boolean
    showInputMessage?: boolean
    promptTitle?: string
    prompt?: string
    errorTitle?: string
    error?: string
    errorStyle?: string
  }
  if (!validation || !validation.type || !Array.isArray(validation.formulae)) return null
  const isDate = validation.type === 'date'
  const isList = validation.type === 'list'
  const operator = isDate
    ? DATE_DV_OPERATOR_TO_FORTUNE[validation.operator ?? '']
    : DV_OPERATOR_TO_FORTUNE[validation.operator ?? '']
  const formatBound = isDate
    ? dvDateFormulaText
    : (isList ? dvListFormulaText : dvFormulaText)
  const value1 = formatBound(validation.formulae[0])
  const value2 = validation.formulae[1] !== undefined
    ? formatBound(validation.formulae[1])
    : ''

  let type: string
  let type2: string | number
  switch (validation.type) {
    case 'list':
      type = 'dropdown'
      type2 = 0
      break
    case 'whole':
      type = 'number_integer'
      type2 = operator ?? 'between'
      break
    case 'decimal':
      type = 'number'
      type2 = operator ?? 'between'
      break
    case 'textLength':
      type = 'text_length'
      type2 = operator ?? 'between'
      break
    case 'date':
      type = 'date'
      type2 = operator ?? 'between'
      break
    // custom expressions have no Fortune equivalent.
    default:
      return null
  }

  const entry: Record<string, unknown> = {
    type,
    type2,
    value1,
    value2,
    allowBlank: validation.allowBlank === true,
    prohibitInput: validation.showErrorMessage === true,
    hintShow: Boolean(validation.showInputMessage && validation.prompt),
  }
  if (entry.hintShow) entry.hintText = validation.prompt
  if (typeof validation.promptTitle === 'string' && validation.promptTitle.length > 0) {
    entry.promptTitle = validation.promptTitle
  }
  if (typeof validation.errorTitle === 'string' && validation.errorTitle.length > 0) {
    entry.errorTitle = validation.errorTitle
  }
  if (typeof validation.error === 'string' && validation.error.length > 0) {
    entry.error = validation.error
  }
  if (typeof validation.errorStyle === 'string' && validation.errorStyle.length > 0) {
    entry.errorStyle = validation.errorStyle
  }
  return Object.freeze(entry)
}

/** F2: expand worksheet-level data validations into per-cell entries bounded to
 *  the rendered worksheet dimensions, sharing one frozen entry per rule and
 *  enforcing a hard per-sheet entry budget. */
export function collectFortuneDataVerification(
  worksheet: ExcelJS.Worksheet,
  rawModelOverride?: Record<string, unknown>,
): Sheet['dataVerification'] {
  const model = rawModelOverride ?? (worksheet as unknown as {
    dataValidations?: { model?: Record<string, unknown> }
  }).dataValidations?.model
  if (!model) return undefined

  const rawRowCount = Number((worksheet as { rowCount?: unknown }).rowCount)
  const rawColCount = Number((worksheet as { columnCount?: unknown }).columnCount)
  const renderedRows = Math.max(
    (Number.isFinite(rawRowCount) && rawRowCount > 0 ? rawRowCount : 0) + 49,
    84,
  )
  const renderedCols = Math.max(
    (Number.isFinite(rawColCount) && rawColCount > 0 ? rawColCount : 0) + 9,
    60,
  )
  const maxRow = Math.min(renderedRows - 1, EXCEL_MAX_ROW)
  const maxCol = Math.min(renderedCols - 1, EXCEL_MAX_COLUMN)

  const entryCache = new Map<object, Readonly<Record<string, unknown>> | null>()
  const result: Record<string, Readonly<Record<string, unknown>>> = {}
  let entryCount = 0
  let truncated = false

  for (const address in model) {
    if (truncated) break
    if (!Object.prototype.hasOwnProperty.call(model, address)) continue
    const dv = model[address]
    if (!dv || typeof dv !== 'object') continue

    // Fast path for plain single-cell keys emitted by ExcelJS's loaded model
    // (`A2`, `A3`, ...): skip out-of-bounds rows/columns without range parsing.
    const single = parsePlainSingleCell(address, maxRow, maxCol)
    if (single) {
      if (!single.inBounds) continue

      let entry = entryCache.get(dv)
      if (entry === undefined) {
        entry = toFortuneDataVerificationEntry(dv)
        entryCache.set(dv, entry)
      }
      if (!entry) continue

      const key = `${single.r}_${single.c}`
      if (!Object.prototype.hasOwnProperty.call(result, key)) {
        if (entryCount >= MAX_DATA_VERIFICATION_CELLS) {
          truncated = true
          break
        }
        entryCount += 1
      }
      result[key] = entry
      continue
    }

    let entry = entryCache.get(dv)
    if (entry === undefined) {
      entry = toFortuneDataVerificationEntry(dv)
      entryCache.set(dv, entry)
    }
    if (!entry) continue

    for (const part of address.trim().split(/\s+/)) {
      if (truncated) break
      const range = parseValidationRange(part, maxRow, maxCol)
      if (!range) continue
      const r1 = Math.max(0, range.r1)
      const r2 = Math.min(maxRow, range.r2)
      const c1 = Math.max(0, range.c1)
      const c2 = Math.min(maxCol, range.c2)
      if (r1 > r2 || c1 > c2) continue

      for (let r = r1; r <= r2; r += 1) {
        if (truncated) break
        for (let c = c1; c <= c2; c += 1) {
          const key = `${r}_${c}`
          if (!Object.prototype.hasOwnProperty.call(result, key)) {
            if (entryCount >= MAX_DATA_VERIFICATION_CELLS) {
              truncated = true
              break
            }
            entryCount += 1
          }
          result[key] = entry
        }
      }
    }
  }

  if (truncated) {
    console.warn(
      `[xlsx-validation] Data verification entries truncated at ${MAX_DATA_VERIFICATION_CELLS} cells for sheet "${worksheet.name ?? ''}"`,
    )
  }

  return entryCount > 0 ? (result as Sheet['dataVerification']) : undefined
}

/** Reverse of DV_OPERATOR_TO_FORTUNE and DATE_DV_OPERATOR_TO_FORTUNE for export. */
const FORTUNE_DV_OPERATOR_TO_EXCEL: Record<string, DataValidation['operator']> = {
  between: 'between',
  notBetween: 'notBetween',
  equal: 'equal',
  notEqualTo: 'notEqual',
  moreThanThe: 'greaterThan',
  lessThan: 'lessThan',
  greaterOrEqualTo: 'greaterThanOrEqual',
  lessThanOrEqualTo: 'lessThanOrEqual',
  earlierThan: 'lessThan',
  noLaterThan: 'lessThanOrEqual',
  laterThan: 'greaterThan',
  noEarlierThan: 'greaterThanOrEqual',
}

const DROPDOWN_SHEET_PREFIX = "(?:(?:'(?:(?!').|'')+'|[A-Za-z0-9_.\\u0080-\\uFFFF]+)!)?"
const DROPDOWN_RANGE_REF_RE = new RegExp(
  `^${DROPDOWN_SHEET_PREFIX}(?:\\$?[A-Za-z]{1,3}\\$?[1-9]\\d{0,6}(?::\\$?[A-Za-z]{1,3}\\$?[1-9]\\d{0,6})?|\\$?[A-Za-z]{1,3}:\\$?[A-Za-z]{1,3}|\\$?[1-9]\\d{0,6}:\\$?[1-9]\\d{0,6})$`,
)
const DROPDOWN_FUNCTION_EXPR_RE = /^[A-Za-z_][A-Za-z0-9_.]*\s*\([\s\S]*\)$/

function dropdownListFormula(value1: string): string {
  const trimmed = value1.trim()
  const hasLeadingEq = trimmed.startsWith('=')
  const stripped = hasLeadingEq ? trimmed.slice(1).trim() : trimmed
  // Explicit `=`-prefixed list sources (whole-column refs, whole-row refs,
  // defined names like `=StatusList`, and function expressions like
  // `=INDIRECT("B1:B2")`) pass through unquoted.
  if (hasLeadingEq && stripped.length > 0) {
    return stripped
  }
  // Pass through explicit Excel cell/range/column/row references (ranges with `:`,
  // cross-sheet references with `!`, or `$`-anchored refs) and function expressions
  // while quoting literal list items like `"Item1"`, `"Q1"`, or `"Yes,No"`.
  if (
    (stripped.includes(':') || stripped.includes('!') || stripped.includes('$'))
    && DROPDOWN_RANGE_REF_RE.test(stripped)
  ) {
    return stripped
  }
  if (DROPDOWN_FUNCTION_EXPR_RE.test(stripped)) {
    return stripped
  }
  return `"${value1.replace(/"/g, '""')}"`
}

function normalizeBoundFormula(value: string): string {
  const trimmed = value.trim()
  return trimmed.startsWith('=') ? trimmed.slice(1).trim() : trimmed
}

function buildNumericDvFormulae(
  operator: DataValidation['operator'],
  value1: string,
  value2: string,
): string[] {
  const f1 = normalizeBoundFormula(value1)
  const f2 = normalizeBoundFormula(value2)
  if (operator === 'between' || operator === 'notBetween') {
    return [f1, f2]
  }
  return f2 ? [f1, f2] : [f1]
}

function isLiteralDateBound(bound: string): boolean {
  const trimmed = bound.trim()
  if (!trimmed || trimmed.startsWith('=')) return false
  if (!ISO_DATE_PREFIX_RE.test(trimmed)) return false
  const date = new Date(trimmed)
  return Number.isFinite(date.getTime())
}

function formatDateFormulaOperand(bound: string): string {
  const trimmed = bound.trim()
  const stripped = trimmed.startsWith('=') ? trimmed.slice(1).trim() : trimmed
  const isoMatch = ISO_DATE_PREFIX_RE.exec(stripped)
  if (isoMatch) {
    const [year, month, day] = isoMatch[1].split('-').map((part) => Number.parseInt(part, 10))
    if (Number.isFinite(year) && Number.isFinite(month) && Number.isFinite(day)) {
      return `DATE(${year},${month},${day})`
    }
  }
  return stripped
}

function buildCustomDateFormula(
  cellRef: string,
  operator: DataValidation['operator'] | undefined,
  value1: string,
  value2: string,
): string | null {
  const f1 = formatDateFormulaOperand(value1)
  const f2 = formatDateFormulaOperand(value2)
  if (!f1) return null
  switch (operator ?? 'between') {
    case 'greaterThan':
      return `${cellRef}>${f1}`
    case 'greaterThanOrEqual':
      return `${cellRef}>=${f1}`
    case 'lessThan':
      return `${cellRef}<${f1}`
    case 'lessThanOrEqual':
      return `${cellRef}<=${f1}`
    case 'equal':
      return `${cellRef}=${f1}`
    case 'notEqual':
      return `${cellRef}<>${f1}`
    case 'between':
      return f2 ? `AND(${cellRef}>=${f1},${cellRef}<=${f2})` : null
    case 'notBetween':
      return f2 ? `OR(${cellRef}<${f1},${cellRef}>${f2})` : null
    default:
      return `${cellRef}=${f1}`
  }
}

function materializeExcelDataValidation(
  validation: DataValidation,
  startAddr: string,
): DataValidation | null {
  if (validation.type === 'date') {
    const formulae = validation.formulae ?? []
    const hasFormulaBound = formulae.some(
      (item) => typeof item !== 'string' || !isLiteralDateBound(item),
    )
    if (hasFormulaBound) {
      const customFormula = buildCustomDateFormula(
        startAddr,
        validation.operator,
        String(formulae[0] ?? ''),
        String(formulae[1] ?? ''),
      )
      if (!customFormula) return null
      const { operator: _omittedOperator, ...rest } = validation
      return {
        ...rest,
        type: 'custom',
        formulae: [customFormula],
      }
    }
  }
  return {
    ...validation,
    formulae: [...validation.formulae],
  }
}

/** One Fortune dataVerification entry → an ExcelJS DataValidation. */
function toExcelDataValidation(
  entry: Record<string, unknown> | undefined,
): DataValidation | null {
  if (!entry || typeof entry.type !== 'string') return null
  const value1 = String(entry.value1 ?? '')
  const value2 = String(entry.value2 ?? '')
  const base = {
    allowBlank: typeof entry.allowBlank === 'boolean' ? entry.allowBlank : true,
    showErrorMessage: entry.prohibitInput === true,
    showInputMessage: entry.hintShow === true,
    promptTitle: typeof entry.promptTitle === 'string' && entry.promptTitle.length > 0
      ? entry.promptTitle
      : undefined,
    prompt: typeof entry.hintText === 'string' ? entry.hintText : undefined,
    errorTitle: typeof entry.errorTitle === 'string' && entry.errorTitle.length > 0
      ? entry.errorTitle
      : undefined,
    error: typeof entry.error === 'string' && entry.error.length > 0
      ? entry.error
      : undefined,
    errorStyle: typeof entry.errorStyle === 'string' && entry.errorStyle.length > 0
      ? entry.errorStyle
      : undefined,
  }
  const operator = FORTUNE_DV_OPERATOR_TO_EXCEL[String(entry.type2)] ?? 'between'
  switch (entry.type) {
    case 'dropdown':
      if (!value1) return null
      return { ...base, type: 'list', formulae: [dropdownListFormula(value1)] }
    case 'number_integer':
      return {
        ...base,
        type: 'whole',
        operator,
        formulae: buildNumericDvFormulae(operator, value1, value2),
      }
    case 'number':
    case 'number_decimal':
      return {
        ...base,
        type: 'decimal',
        operator,
        formulae: buildNumericDvFormulae(operator, value1, value2),
      }
    case 'text_length':
      return {
        ...base,
        type: 'textLength',
        operator,
        formulae: buildNumericDvFormulae(operator, value1, value2),
      }
    case 'date':
      return {
        ...base,
        type: 'date',
        operator,
        formulae: buildNumericDvFormulae(operator, value1, value2),
      }
    default:
      return null
  }
}

function validationSignature(validation: DataValidation): string {
  return JSON.stringify([
    validation.type,
    validation.operator ?? '',
    validation.allowBlank ?? false,
    validation.showErrorMessage ?? false,
    validation.showInputMessage ?? false,
    validation.promptTitle ?? '',
    validation.prompt ?? '',
    validation.errorTitle ?? '',
    validation.error ?? '',
    validation.errorStyle ?? '',
    validation.formulae ?? [],
  ])
}

/** Coalesce a row-indexed map of column coordinates into disjoint maximal
 *  rectangles via horizontal RLE per row + vertical merging across rows. */
function coalesceRowCellsToRectangles(
  rowsMap: Map<number, number[]>,
): CellAddressRange[] {
  const rowIndices = Array.from(rowsMap.keys()).sort((a, b) => a - b)
  const rectangles: CellAddressRange[] = []
  let active = new Map<string, CellAddressRange>()

  for (let i = 0; i < rowIndices.length; i += 1) {
    const r = rowIndices[i]
    const cols = rowsMap.get(r)!
    if (cols.length > 1) cols.sort((a, b) => a - b)

    const nextActive = new Map<string, CellAddressRange>()
    let segStart = cols[0]
    let segEnd = cols[0]

    const emitSegment = (c1: number, c2: number): void => {
      const segKey = `${c1}_${c2}`
      const prev = active.get(segKey)
      if (prev && prev.r2 === r - 1) {
        prev.r2 = r
        nextActive.set(segKey, prev)
        active.delete(segKey)
      } else {
        nextActive.set(segKey, { r1: r, r2: r, c1, c2 })
      }
    }

    for (let j = 1; j < cols.length; j += 1) {
      const c = cols[j]
      if (c === segEnd) continue
      if (c === segEnd + 1) {
        segEnd = c
      } else {
        emitSegment(segStart, segEnd)
        segStart = c
        segEnd = c
      }
    }
    emitSegment(segStart, segEnd)

    for (const finished of active.values()) {
      rectangles.push(finished)
    }
    active = nextActive
  }

  for (const remaining of active.values()) {
    rectangles.push(remaining)
  }
  return rectangles
}

/** F2 export: coalesce adjacent identical data validations into maximal
 *  rectangles and add each rectangle once to the worksheet. */
export function applyFortuneDataValidations(
  worksheet: ExcelJS.Worksheet,
  sheet: Sheet,
): void {
  const dataVerification = sheet.dataVerification
  if (!dataVerification) return
  const validations = (worksheet as unknown as {
    dataValidations: { add(address: string, validation: DataValidation): void }
  }).dataValidations

  const entryCache = new Map<object, { signature: string; validation: DataValidation } | null>()
  const groups = new Map<string, { validation: DataValidation; rows: Map<number, number[]> }>()

  for (const key in dataVerification) {
    if (!Object.prototype.hasOwnProperty.call(dataVerification, key)) continue
    const sep = key.indexOf('_')
    if (sep <= 0 || sep === key.length - 1) continue
    const r = Number(key.slice(0, sep))
    const c = Number(key.slice(sep + 1))
    if (!validCellCoord(r, c)) continue

    const entry = dataVerification[key] as Record<string, unknown> | undefined
    if (!entry || typeof entry !== 'object') continue

    let converted = entryCache.get(entry)
    if (converted === undefined) {
      const validation = toExcelDataValidation(entry)
      converted = validation
        ? { signature: validationSignature(validation), validation }
        : null
      entryCache.set(entry, converted)
    }
    if (!converted) continue

    let group = groups.get(converted.signature)
    if (!group) {
      group = { validation: converted.validation, rows: new Map<number, number[]>() }
      groups.set(converted.signature, group)
    }
    let cols = group.rows.get(r)
    if (!cols) {
      cols = [c]
      group.rows.set(r, cols)
    } else {
      cols.push(c)
    }
  }

  for (const { validation, rows } of groups.values()) {
    const rectangles = coalesceRowCellsToRectangles(rows)
    for (const rect of rectangles) {
      const startAddr = `${indexToColumnLetters(rect.c1)}${rect.r1 + 1}`
      const address = rect.r1 === rect.r2 && rect.c1 === rect.c2
        ? startAddr
        : `${startAddr}:${indexToColumnLetters(rect.c2)}${rect.r2 + 1}`
      const materialized = materializeExcelDataValidation(validation, startAddr)
      if (materialized) {
        validations.add(address, materialized)
      }
    }
  }
}
