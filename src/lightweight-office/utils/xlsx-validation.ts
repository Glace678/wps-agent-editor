import ExcelJS from 'exceljs'
import type { DataValidation } from 'exceljs'
import type { Sheet } from '@fortune-sheet/core'
import { indexToColumnLetters, parseCellAddress, validCellCoord } from './xlsx-coordinates'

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

/** Strip the leading '=' and surrounding quotes from a DV formula. */
function dvFormulaText(value: unknown): string {
  let text = String(value ?? '')
  if (text.startsWith('=')) text = text.slice(1)
  if (text.length >= 2 && text.startsWith('"') && text.endsWith('"')) {
    text = text.slice(1, -1).replace(/""/g, '"')
  }
  return text
}

/** Build one Fortune dataVerification entry from an ExcelJS validation. */
function toFortuneDataVerificationEntry(dv: unknown): Record<string, unknown> | null {
  const validation = dv as {
    type?: string
    operator?: string
    formulae?: unknown[]
    showErrorMessage?: boolean
    showInputMessage?: boolean
    prompt?: string
  }
  if (!validation || !validation.type || !Array.isArray(validation.formulae)) return null
  const operator = DV_OPERATOR_TO_FORTUNE[validation.operator ?? '']
  const value1 = dvFormulaText(validation.formulae[0])
  const value2 = validation.formulae[1] !== undefined
    ? dvFormulaText(validation.formulae[1])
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
    prohibitInput: validation.showErrorMessage !== false,
    hintShow: Boolean(validation.showInputMessage && validation.prompt),
  }
  if (entry.hintShow) entry.hintText = validation.prompt
  return entry
}

export const MAX_DATA_VERIFICATION_CELLS = 50_000

/**
 * Fast-path parser for plain single-cell keys (`A2`, `BC1048576`) that ExcelJS
 * emits when loading a workbook. Returns null for ranges, multi-area sqrefs,
 * `$`-anchored refs, or sheet-qualified refs so the caller falls back to
 * `parseCellAddress`.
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

/** F2: expand worksheet-level data validations into per-cell entries. */
export function collectFortuneDataVerification(
  worksheet: ExcelJS.Worksheet,
): Sheet['dataVerification'] {
  const model = (worksheet as unknown as {
    dataValidations?: { model?: Record<string, unknown> }
  }).dataValidations?.model
  if (!model) return undefined

  const rowCount = Number.isFinite(worksheet.rowCount) && worksheet.rowCount > 0
    ? worksheet.rowCount
    : 0
  const columnCount = Number.isFinite(worksheet.columnCount) && worksheet.columnCount > 0
    ? worksheet.columnCount
    : 0
  const maxRow = Math.max(rowCount + 49, 84) - 1
  const maxCol = Math.max(columnCount + 9, 60) - 1

  const result: Record<string, Record<string, unknown>> = {}
  let entryCount = 0
  let truncated = false
  for (const address in model) {
    if (truncated) break
    if (!Object.prototype.hasOwnProperty.call(model, address)) continue
    const dv = model[address]
    if (!dv) continue

    const single = parsePlainSingleCell(address, maxRow, maxCol)
    if (single) {
      if (!single.inBounds) continue
      const entry = toFortuneDataVerificationEntry(dv)
      if (!entry) continue
      const key = `${single.r}_${single.c}`
      if (!Object.prototype.hasOwnProperty.call(result, key)) {
        if (entryCount >= MAX_DATA_VERIFICATION_CELLS) {
          truncated = true
          break
        }
        entryCount += 1
      }
      result[key] = { ...entry }
      continue
    }

    let entry: Record<string, unknown> | null | undefined
    for (const part of address.split(/\s+/)) {
      if (truncated) break
      const range = parseCellAddress(part)
      if (!range) continue
      if (range.r1 > maxRow || range.c1 > maxCol) continue
      if (entry === undefined) {
        entry = toFortuneDataVerificationEntry(dv)
      }
      if (!entry) break
      const r2 = Math.min(range.r2, maxRow)
      const c2 = Math.min(range.c2, maxCol)
      for (let r = range.r1; r <= r2; r += 1) {
        if (truncated) break
        for (let c = range.c1; c <= c2; c += 1) {
          const key = `${r}_${c}`
          if (!Object.prototype.hasOwnProperty.call(result, key)) {
            if (entryCount >= MAX_DATA_VERIFICATION_CELLS) {
              truncated = true
              break
            }
            entryCount += 1
          }
          result[key] = { ...entry }
        }
      }
    }
  }
  if (truncated) {
    console.warn(
      `[xlsx-validation] Data verification entries truncated at ${MAX_DATA_VERIFICATION_CELLS} cells for sheet "${worksheet.name ?? ''}"`,
    )
  }
  return entryCount > 0 ? result : undefined
}

/** Reverse of DV_OPERATOR_TO_FORTUNE for export. */
const FORTUNE_DV_OPERATOR_TO_EXCEL: Record<string, DataValidation['operator']> = {
  between: 'between',
  notBetween: 'notBetween',
  equal: 'equal',
  notEqualTo: 'notEqual',
  moreThanThe: 'greaterThan',
  lessThan: 'lessThan',
  greaterOrEqualTo: 'greaterThanOrEqual',
  lessThanOrEqualTo: 'lessThanOrEqual',
}

const DROPDOWN_RANGE_REF_RE = /^(?:(?:'(?:(?!').|'')+'|[A-Za-z0-9_.\u0080-\uFFFF]+)!)?\$?[A-Za-z]{1,3}\$?[1-9]\d{0,6}(?::\$?[A-Za-z]{1,3}\$?[1-9]\d{0,6})?$/

function dropdownListFormula(value1: string): string {
  const trimmed = value1.trim()
  // Pass through explicit Excel cell/range references (ranges with `:`,
  // cross-sheet references with `!`, or `$`-anchored cell refs) while quoting
  // literal list items like `"Item1"` or `"Q1"` instead of mistaking them for refs.
  const stripped = trimmed.startsWith('=') ? trimmed.slice(1).trim() : trimmed
  if ((stripped.includes(':') || stripped.includes('!') || stripped.includes('$'))
    && DROPDOWN_RANGE_REF_RE.test(stripped)) {
    return stripped
  }
  return `"${value1.replace(/"/g, '""')}"`
}

function buildNumericDvFormulae(
  operator: DataValidation['operator'],
  value1: string,
  value2: string,
): string[] {
  if (operator === 'between' || operator === 'notBetween') {
    return [value1, value2]
  }
  return value2 ? [value1, value2] : [value1]
}

/** One Fortune dataVerification entry → an ExcelJS DataValidation. */
function toExcelDataValidation(
  entry: Record<string, unknown> | undefined,
): DataValidation | null {
  if (!entry || typeof entry.type !== 'string') return null
  const value1 = String(entry.value1 ?? '')
  const value2 = String(entry.value2 ?? '')
  const base = {
    allowBlank: true,
    showErrorMessage: entry.prohibitInput !== false,
    showInputMessage: entry.hintShow === true,
    prompt: typeof entry.hintText === 'string' ? entry.hintText : undefined,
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

/** F2 export: per-cell data validations return to the worksheet. */
export function applyFortuneDataValidations(
  worksheet: ExcelJS.Worksheet,
  sheet: Sheet,
): void {
  const dataVerification = sheet.dataVerification
  if (!dataVerification) return
  const validations = (worksheet as unknown as {
    dataValidations: { add(address: string, validation: DataValidation): void }
  }).dataValidations

  for (const [key, entry] of Object.entries(dataVerification)) {
    const [rText, cText] = key.split('_')
    const r = Number(rText)
    const c = Number(cText)
    if (!validCellCoord(r, c)) continue
    const validation = toExcelDataValidation(
      entry as Record<string, unknown> | undefined,
    )
    if (!validation) continue
    validations.add(`${indexToColumnLetters(c)}${r + 1}`, validation)
  }
}
