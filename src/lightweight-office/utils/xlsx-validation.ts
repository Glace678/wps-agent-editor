import ExcelJS from 'exceljs'
import type { DataValidation } from 'exceljs'
import JSZip from 'jszip'
import type { Sheet } from '@fortune-sheet/core'
import {
  EXCEL_MAX_COLUMN,
  EXCEL_MAX_ROW,
  columnLettersToIndex,
  extractWorkbookWorksheetPaths,
  indexToColumnLetters,
  parseCellAddress,
  validCellCoord,
  type CellAddressRange,
} from './xlsx-coordinates'
import {
  parseXmlAttributes,
  unescapeXmlText,
} from './xlsx-xml'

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
  if (type === 'whole' || type === 'textLength') return !STRICT_INTEGER_RE.test(trimmed)
  if (type === 'decimal' || type === 'date') return !STRICT_NUMBER_RE.test(trimmed)
  return false
}

/** Parse raw `<dataValidations>` XML for a worksheet when it contains
 *  unbounded column-only/row-only `sqref` targets or non-numeric formula bounds
 *  that ExcelJS coerces into `NaN` or `Invalid Date`. */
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

/** Recover raw OOXML `<dataValidations>` models for worksheets whose `sqref`
 *  contains whole-column (`A:A`) or whole-row (`1:1`) ranges that ExcelJS
 *  collapses to `A1` during `workbook.xlsx.load`. */
export async function extractRawWorksheetDataValidations(
  buffer: ArrayBuffer,
  existingZip?: JSZip,
): Promise<Map<number, Record<string, unknown>> | undefined> {
  let zip: JSZip
  if (existingZip) {
    zip = existingZip
  } else {
    try {
      zip = await JSZip.loadAsync(buffer)
    } catch {
      return undefined
    }
  }

  const workbookXml = await zip.file('xl/workbook.xml')?.async('string')
  const relsXml = await zip.file('xl/_rels/workbook.xml.rels')?.async('string')
  const sheetPaths = workbookXml && relsXml
    ? extractWorkbookWorksheetPaths(workbookXml, relsXml)
    : []

  const overrides = new Map<number, Record<string, unknown>>()
  for (let index = 0; index < sheetPaths.length; index += 1) {
    const file = zip.file(sheetPaths[index]) ?? zip.file(`xl/worksheets/sheet${index + 1}.xml`)
    if (!file) continue
    const xml = await file.async('string')
    if (!xml.includes('<dataValidations')) continue
    const rawModel = parseRawDataValidationsFromSheetXml(xml)
    if (rawModel) overrides.set(index, rawModel)
  }
  return overrides.size > 0 ? overrides : undefined
}

/** Strip the leading '=' and surrounding quotes from a DV formula. */
function dvFormulaText(value: unknown): string {
  let text = String(value ?? '')
  if (text.startsWith('=')) text = text.slice(1)
  if (text.length >= 2 && text.startsWith('"') && text.endsWith('"')) {
    text = text.slice(1, -1).replace(/""/g, '"')
  }
  return text
}

/** Return true when a raw OOXML list formula is a quoted literal string (e.g. `"a,b,c"` or `="Q1"`). */
function isQuotedListLiteral(value: unknown): boolean {
  if (typeof value !== 'string') return false
  const trimmed = value.trim()
  const stripped = trimmed.startsWith('=') ? trimmed.slice(1).trim() : trimmed
  return /^"(?:[^"]|"")*"$/.test(stripped)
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
  const isCustom = validation.type === 'custom'
  const operator = isDate
    ? DATE_DV_OPERATOR_TO_FORTUNE[validation.operator ?? '']
    : DV_OPERATOR_TO_FORTUNE[validation.operator ?? '']
  const formatBound = isDate ? dvDateFormulaText : dvFormulaText
  const value1 = isCustom
    ? String(validation.formulae[0] ?? '').replace(/^=/, '')
    : formatBound(validation.formulae[0])
  const value2 = !isCustom && validation.formulae[1] !== undefined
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
    case 'time':
      type = 'time'
      type2 = operator ?? 'between'
      break
    case 'custom':
      type = 'custom'
      type2 = ''
      break
    default:
      return null
  }

  const hasPrompt = typeof validation.prompt === 'string' && validation.prompt.length > 0
  const hasPromptTitle = typeof validation.promptTitle === 'string' && validation.promptTitle.length > 0
  const isStopErrorStyle = !validation.errorStyle || validation.errorStyle === 'stop'

  const entry: Record<string, unknown> = {
    type,
    type2,
    value1,
    value2,
    allowBlank: validation.allowBlank === true,
    prohibitInput: validation.showErrorMessage !== false && isStopErrorStyle,
    hintShow: Boolean(validation.showInputMessage && (hasPrompt || hasPromptTitle)),
  }
  if (validation.type === 'list' && value1.length > 0) {
    entry.listFormula = !isQuotedListLiteral(validation.formulae[0])
  }
  if (typeof validation.showErrorMessage === 'boolean') {
    entry.showErrorMessage = validation.showErrorMessage
  }
  if (entry.hintShow && hasPrompt) {
    entry.hintValue = validation.prompt
  }
  if (hasPromptTitle) {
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

const SHEET_QUALIFIER_PREFIX = `(?:(?:'(?:(?!').|'')+'|[A-Za-z0-9_.\\u0080-\\uFFFF]+)!)?`
const DROPDOWN_RANGE_REF_RE = new RegExp(
  `^${SHEET_QUALIFIER_PREFIX}\\$?[A-Za-z]{1,3}\\$?[1-9]\\d{0,6}(?::\\$?[A-Za-z]{1,3}\\$?[1-9]\\d{0,6})?$`,
)
const DROPDOWN_COL_REF_RE = new RegExp(
  `^${SHEET_QUALIFIER_PREFIX}\\$?[A-Za-z]{1,3}:\\$?[A-Za-z]{1,3}$`,
)
const DROPDOWN_ROW_REF_RE = new RegExp(
  `^${SHEET_QUALIFIER_PREFIX}\\$?[1-9]\\d{0,6}:\\$?[1-9]\\d{0,6}$`,
)
const EXCEL_FUNC_CALL_PREFIX_RE = /^[A-Za-z_][A-Za-z0-9_.]*\(/

/** Return true when `text` is a single balanced Excel function call like `INDIRECT(A1)`. */
function isExcelFunctionCall(text: string): boolean {
  if (!text.endsWith(')') || !EXCEL_FUNC_CALL_PREFIX_RE.test(text)) return false
  const openIdx = text.indexOf('(')
  let depth = 0
  let inQuotes = false
  for (let i = openIdx; i < text.length; i += 1) {
    const ch = text[i]
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          i += 1
        } else {
          inQuotes = false
        }
      }
      continue
    }
    if (ch === '"') {
      inQuotes = true
    } else if (ch === '(') {
      depth += 1
    } else if (ch === ')') {
      depth -= 1
      if (depth === 0) return i === text.length - 1
      if (depth < 0) return false
    }
  }
  return false
}

function dropdownListFormula(value1: string, listFormula?: boolean): string {
  const trimmed = value1.trim()
  const stripped = trimmed.startsWith('=') ? trimmed.slice(1).trim() : trimmed
  if (listFormula === true) {
    return stripped
  }
  if (listFormula === false) {
    return `"${value1.replace(/"/g, '""')}"`
  }
  // Pass through explicit leading `=`, Excel cell/range/column/row references,
  // or balanced Excel function calls while quoting literal list items like
  // `"Item1"` or `"Q1"` instead of mistaking them for references.
  if (trimmed.startsWith('=')) {
    return stripped
  }
  if (
    ((stripped.includes(':') || stripped.includes('!') || stripped.includes('$'))
      && DROPDOWN_RANGE_REF_RE.test(stripped))
    || DROPDOWN_COL_REF_RE.test(stripped)
    || DROPDOWN_ROW_REF_RE.test(stripped)
    || isExcelFunctionCall(stripped)
  ) {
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
    case 'greaterThan': return `${cellRef}>${f1}`
    case 'greaterThanOrEqual': return `${cellRef}>=${f1}`
    case 'lessThan': return `${cellRef}<${f1}`
    case 'lessThanOrEqual': return `${cellRef}<=${f1}`
    case 'equal': return `${cellRef}=${f1}`
    case 'notEqual': return `${cellRef}<>${f1}`
    case 'between': return f2 ? `AND(${cellRef}>=${f1},${cellRef}<=${f2})` : null
    case 'notBetween': return f2 ? `OR(${cellRef}<${f1},${cellRef}>${f2})` : null
    default: return `${cellRef}=${f1}`
  }
}

type TextContentMode = 'include' | 'exclude' | 'equal'
type ValidityMode = 'phoneNumber' | 'identificationNumber'

type DeferredCustomRule =
  | { kind: 'text_content'; mode: TextContentMode; text: string }
  | { kind: 'validity'; mode: ValidityMode }

interface ConvertedDataValidation {
  validation: DataValidation
  deferredCustom?: DeferredCustomRule
}

function escapeExcelStringLiteral(text: string): string {
  return `"${text.replace(/"/g, '""')}"`
}

function resolvePromptText(entry: Record<string, unknown>): string | undefined {
  if (entry.hintShow !== true) {
    return undefined
  }
  if (typeof entry.hintValue === 'string' && entry.hintValue.length > 0) {
    return entry.hintValue
  }
  if (typeof entry.hintText === 'string' && entry.hintText.length > 0) {
    return entry.hintText
  }
  return undefined
}

function buildTextContentFormula(
  cellRef: string,
  mode: TextContentMode,
  text: string,
): string {
  const quoted = escapeExcelStringLiteral(text)
  switch (mode) {
    case 'include':
      return `ISNUMBER(SEARCH(${quoted},${cellRef}))`
    case 'exclude':
      return `ISERROR(SEARCH(${quoted},${cellRef}))`
    case 'equal':
      return `${cellRef}=${quoted}`
  }
}

function buildValidityFormula(
  cellRef: string,
  mode: ValidityMode,
): string {
  switch (mode) {
    case 'phoneNumber':
      return `AND(LEN(${cellRef})=11,ISNUMBER(--${cellRef}),--${cellRef}>=13000000000,--${cellRef}<=19999999999,INT(--${cellRef})=--${cellRef})`
    case 'identificationNumber':
      return `OR(AND(LEN(${cellRef})=15,ISNUMBER(--${cellRef})),AND(LEN(${cellRef})=18,ISNUMBER(--LEFT(${cellRef},17)),OR(ISNUMBER(--RIGHT(${cellRef},1)),UPPER(RIGHT(${cellRef},1))="X")))`
  }
}

function materializeExcelDataValidation(
  converted: ConvertedDataValidation,
  startAddr: string,
): DataValidation | null {
  const { validation, deferredCustom } = converted
  if (deferredCustom) {
    const customFormula = deferredCustom.kind === 'text_content'
      ? buildTextContentFormula(startAddr, deferredCustom.mode, deferredCustom.text)
      : buildValidityFormula(startAddr, deferredCustom.mode)
    return { ...validation, type: 'custom', formulae: [customFormula] }
  }
  if (validation.type === 'date') {
    const formulae = validation.formulae ?? []
    const hasFormulaBound = formulae.some((item) => typeof item !== 'string' || !isLiteralDateBound(item))
    if (hasFormulaBound) {
      const customFormula = buildCustomDateFormula(startAddr, validation.operator, String(formulae[0] ?? ''), String(formulae[1] ?? ''))
      if (!customFormula) return null
      const { operator: _omittedOperator, ...rest } = validation
      return { ...rest, type: 'custom', formulae: [customFormula] }
    }
  }
  return { ...validation, formulae: [...validation.formulae] }
}

/** One Fortune dataVerification entry → an ExcelJS DataValidation (or deferred anchor-relative custom rule). */
function toExcelDataValidation(
  entry: Record<string, unknown> | undefined,
): ConvertedDataValidation | null {
  if (!entry || typeof entry.type !== 'string') return null
  const value1 = String(entry.value1 ?? '')
  const value2 = String(entry.value2 ?? '')
  const base = {
    allowBlank: entry.allowBlank !== false,
    showErrorMessage: typeof entry.showErrorMessage === 'boolean'
      ? entry.showErrorMessage
      : entry.prohibitInput !== false,
    showInputMessage: entry.hintShow === true,
    promptTitle: typeof entry.promptTitle === 'string' && entry.promptTitle.length > 0
      ? entry.promptTitle
      : undefined,
    prompt: resolvePromptText(entry),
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
    case 'dropdown': {
      if (!value1) return null
      const listFormula = typeof entry.listFormula === 'boolean' ? entry.listFormula : undefined
      return {
        validation: { ...base, type: 'list', formulae: [dropdownListFormula(value1, listFormula)] },
      }
    }
    case 'checkbox': {
      const checkedVal = value1.length > 0 ? value1 : 'TRUE'
      const uncheckedVal = value2.length > 0 ? value2 : 'FALSE'
      return {
        validation: {
          ...base,
          type: 'list',
          formulae: [escapeExcelStringLiteral(`${checkedVal},${uncheckedVal}`)],
        },
      }
    }
    case 'number_integer':
      return {
        validation: {
          ...base,
          type: 'whole',
          operator,
          formulae: buildNumericDvFormulae(operator, value1, value2),
        },
      }
    case 'number':
    case 'number_decimal':
      return {
        validation: {
          ...base,
          type: 'decimal',
          operator,
          formulae: buildNumericDvFormulae(operator, value1, value2),
        },
      }
    case 'text_content': {
      if (!value1) {
        return null
      }
      const mode = String(entry.type2)
      if (mode !== 'include' && mode !== 'exclude' && mode !== 'equal') {
        return null
      }
      return {
        validation: { ...base, type: 'custom', formulae: [] },
        deferredCustom: { kind: 'text_content', mode, text: value1 },
      }
    }
    case 'text_length':
      return {
        validation: {
          ...base,
          type: 'textLength',
          operator,
          formulae: buildNumericDvFormulae(operator, value1, value2),
        },
      }
    case 'date':
      return {
        validation: {
          ...base,
          type: 'date',
          operator,
          formulae: buildNumericDvFormulae(operator, value1, value2),
        },
      }
    case 'time':
      return {
        validation: {
          ...base,
          type: 'time' as DataValidation['type'],
          operator,
          formulae: buildNumericDvFormulae(operator, value1, value2),
        },
      }
    case 'validity': {
      const mode = String(entry.type2)
      if (mode !== 'phoneNumber' && mode !== 'identificationNumber') {
        return null
      }
      return {
        validation: { ...base, type: 'custom', formulae: [] },
        deferredCustom: { kind: 'validity', mode },
      }
    }
    case 'custom': {
      const formula = value1.replace(/^=/, '').trim()
      if (!formula) return null
      return {
        validation: { ...base, type: 'custom', formulae: [formula] },
      }
    }
    default:
      return null
  }
}

function validationSignature(converted: ConvertedDataValidation): string {
  const { validation, deferredCustom } = converted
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
    deferredCustom ?? null,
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

  const entryCache = new Map<object, { signature: string; converted: ConvertedDataValidation } | null>()
  const groups = new Map<string, { converted: ConvertedDataValidation; rows: Map<number, number[]> }>()

  for (const key in dataVerification) {
    if (!Object.prototype.hasOwnProperty.call(dataVerification, key)) continue
    const sep = key.indexOf('_')
    if (sep <= 0 || sep === key.length - 1) continue
    const r = Number(key.slice(0, sep))
    const c = Number(key.slice(sep + 1))
    if (!validCellCoord(r, c)) continue

    const entry = dataVerification[key] as Record<string, unknown> | undefined
    if (!entry || typeof entry !== 'object') continue

    let cached = entryCache.get(entry)
    if (cached === undefined) {
      const converted = toExcelDataValidation(entry)
      cached = converted
        ? { signature: validationSignature(converted), converted }
        : null
      entryCache.set(entry, cached)
    }
    if (!cached) continue

    let group = groups.get(cached.signature)
    if (!group) {
      group = { converted: cached.converted, rows: new Map<number, number[]>() }
      groups.set(cached.signature, group)
    }
    let cols = group.rows.get(r)
    if (!cols) {
      cols = [c]
      group.rows.set(r, cols)
    } else {
      cols.push(c)
    }
  }

  for (const { converted, rows } of groups.values()) {
    const rectangles = coalesceRowCellsToRectangles(rows)
    for (const rect of rectangles) {
      const startAddr = `${indexToColumnLetters(rect.c1)}${rect.r1 + 1}`
      const address = rect.r1 === rect.r2 && rect.c1 === rect.c2
        ? startAddr
        : `${startAddr}:${indexToColumnLetters(rect.c2)}${rect.r2 + 1}`
      const materialized = materializeExcelDataValidation(converted, startAddr)
      if (materialized) {
        validations.add(address, materialized)
      }
    }
  }
}
