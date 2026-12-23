import ExcelJS from 'exceljs'
import type { DataValidation } from 'exceljs'
import type { Sheet } from '@fortune-sheet/core'
import { indexToColumnLetters, parseCellAddress } from './xlsx-coordinates'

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
    text = text.slice(1, -1)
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

/** F2: expand worksheet-level data validations into per-cell entries. */
export function collectFortuneDataVerification(
  worksheet: ExcelJS.Worksheet,
): Sheet['dataVerification'] {
  const model = (worksheet as unknown as {
    dataValidations?: { model?: Record<string, unknown> }
  }).dataValidations?.model
  if (!model) return undefined

  const result: Record<string, Record<string, unknown>> = {}
  for (const [address, dv] of Object.entries(model)) {
    if (!dv) continue
    const range = parseCellAddress(address)
    const entry = toFortuneDataVerificationEntry(dv)
    if (!range || !entry) continue
    for (let r = range.r1; r <= range.r2; r += 1) {
      for (let c = range.c1; c <= range.c2; c += 1) {
        result[`${r}_${c}`] = entry
      }
    }
  }
  return Object.keys(result).length > 0 ? result : undefined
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

function dropdownListFormula(value1: string): string {
  // A cell-range reference (`A1:A5`, `$A$1`) passes through; a literal
  // comma list needs quoting as an Excel list formula.
  if (/^[A-Za-z$][A-Za-z0-9$]*\d+(?::[A-Za-z$][A-Za-z0-9$]*\d+)?$/.test(value1.trim())) {
    return value1.trim()
  }
  return `"${value1.replace(/"/g, '""')}"`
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
  switch (entry.type) {
    case 'dropdown':
      if (!value1) return null
      return { ...base, type: 'list', formulae: [dropdownListFormula(value1)] }
    case 'number_integer':
      return {
        ...base,
        type: 'whole',
        operator: FORTUNE_DV_OPERATOR_TO_EXCEL[String(entry.type2)] ?? 'between',
        formulae: [value1, value2],
      }
    case 'number':
      return {
        ...base,
        type: 'decimal',
        operator: FORTUNE_DV_OPERATOR_TO_EXCEL[String(entry.type2)] ?? 'between',
        formulae: [value1, value2],
      }
    case 'text_length':
      return {
        ...base,
        type: 'textLength',
        operator: FORTUNE_DV_OPERATOR_TO_EXCEL[String(entry.type2)] ?? 'between',
        formulae: [value1, value2],
      }
    case 'date':
      return {
        ...base,
        type: 'date',
        operator: FORTUNE_DV_OPERATOR_TO_EXCEL[String(entry.type2)] ?? 'between',
        formulae: [value1, value2],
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
    if (!Number.isInteger(r) || !Number.isInteger(c)) continue
    const validation = toExcelDataValidation(
      entry as Record<string, unknown> | undefined,
    )
    if (!validation) continue
    validations.add(`${indexToColumnLetters(c)}${r + 1}`, validation)
  }
}
