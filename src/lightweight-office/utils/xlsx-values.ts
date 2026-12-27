import ExcelJS from 'exceljs'
import type { Cell as ExcelCell, CellErrorValue, RichText as ExcelRichText } from 'exceljs'
import { update as formatFortuneValue } from '@fortune-sheet/core'
import type { Cell } from '@fortune-sheet/core'
import { fortuneStyleToExcelFont, type FortuneInlineStringRun } from './xlsx-cell-formats'

const MS_PER_DAY = 86_400_000
const EXCEL_EPOCH_UTC_MS = Date.UTC(1899, 11, 31, 0, 0, 0, 0)
const EXCEL_1900_LEAP_BUG_UTC_MS = Date.UTC(1900, 2, 1, 0, 0, 0, 0)
const EXCEL_BASE_AFTER_LEAP_BUG_UTC_MS = Date.UTC(1899, 11, 30, 0, 0, 0, 0)

export function utcDateToExcelSerial(date: Date): number {
  let ms = Date.UTC(
    date.getUTCFullYear(),
    date.getUTCMonth(),
    date.getUTCDate(),
    date.getUTCHours(),
    date.getUTCMinutes(),
    date.getUTCSeconds(),
    date.getUTCMilliseconds(),
  )
  if (ms >= EXCEL_1900_LEAP_BUG_UTC_MS) {
    ms += MS_PER_DAY
  }
  return (ms - EXCEL_EPOCH_UTC_MS) / MS_PER_DAY
}

export function excelSerialToUtcDate(serial: number): Date {
  const baseMs = serial < 60 ? EXCEL_EPOCH_UTC_MS : EXCEL_BASE_AFTER_LEAP_BUG_UTC_MS
  return new Date(baseMs + Math.round(serial * MS_PER_DAY))
}

export function defaultDateNumFmt(serial: number): string {
  return Math.abs(serial - Math.trunc(serial)) > 1e-9 ? 'yyyy-mm-dd hh:mm:ss' : 'yyyy-mm-dd'
}

export function formatExcelDateSerial(serial: number, numFmt: string): string {
  const effectiveFmt = !numFmt || numFmt === 'General' ? defaultDateNumFmt(serial) : numFmt
  try {
    return String(formatFortuneValue(effectiveFmt, serial))
  } catch {
    return String(formatFortuneValue(defaultDateNumFmt(serial), serial))
  }
}

export interface CseArrayFormulaMeta {
  /** OOXML array formula range reference, e.g. "G1" or "G1:G3". */
  ref?: string
  /** Normalized formula text (without leading '=') captured at import time. */
  formula: string
}

export type FortuneCellWithCse = Cell & {
  cseArrayFormula?: CseArrayFormulaMeta
}

export type ExcelErrorToken =
  | '#N/A'
  | '#REF!'
  | '#NAME?'
  | '#DIV/0!'
  | '#NULL!'
  | '#VALUE!'
  | '#NUM!'
  | '#SPILL!'
  | '#CALC!'
  | '#FIELD!'
  | '#CONNECT!'
  | '#BLOCKED!'
  | '#UNKNOWN!'
  | '#GETTING_DATA'

function excelErrorValue(value: unknown): CellErrorValue | undefined {
  switch (value) {
    case '#N/A':
    case '#REF!':
    case '#NAME?':
    case '#DIV/0!':
    case '#NULL!':
    case '#VALUE!':
    case '#NUM!':
    case '#SPILL!':
    case '#CALC!':
    case '#FIELD!':
    case '#CONNECT!':
    case '#BLOCKED!':
    case '#UNKNOWN!':
    case '#GETTING_DATA':
      // ExcelJS 4.4.0 runtime serializes and parses all Excel 365 error tokens
      // as OOXML t="e", though its .d.ts only enumerates the 7 legacy tokens.
      return { error: value } as CellErrorValue
    default:
      return undefined
  }
}

function exportCellValue(cell: Cell): ExcelJS.CellFormulaValue['result'] {
  if (cell.ct?.t === 'd') {
    if (typeof cell.v === 'number' && Number.isFinite(cell.v)) {
      return excelSerialToUtcDate(cell.v)
    }
    if (typeof cell.v === 'string') {
      // Excel has no time zone. An offset-less datetime is a UTC carrier for
      // its wall-clock fields, including a time in the host's DST gap.
      const input = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?$/.test(cell.v)
        ? cell.v + 'Z'
        : cell.v
      const date = new Date(input)
      if (Number.isFinite(date.getTime())) return date
    }
  }
  if (cell.ct?.t === 'e') return excelErrorValue(cell.v) ?? cell.v
  return cell.v
}

export function applyFortuneCellValue(excelCell: ExcelCell, cell: Cell | null | undefined): void {
  if (!cell) return

  const formula = typeof cell.f === 'string' ? cell.f.replace(/^=/, '') : ''
  if (formula) {
    const result = exportCellValue(cell)
    const cseMeta = (cell as FortuneCellWithCse).cseArrayFormula
    if (cseMeta && cseMeta.formula === formula) {
      const ref = typeof cseMeta.ref === 'string' && cseMeta.ref.trim()
        ? cseMeta.ref.trim()
        : excelCell.address
      const arrayValue = result === undefined
        ? { formula, shareType: 'array', ref }
        : { formula, result, shareType: 'array', ref }
      excelCell.value = arrayValue as ExcelJS.CellFormulaValue
      return
    }
    excelCell.value = result === undefined ? { formula } : { formula, result }
    return
  }

  const inlineRuns = cell.ct?.t === 'inlineStr' && Array.isArray(cell.ct.s)
    ? (cell.ct.s as FortuneInlineStringRun[]).filter(
        (run): run is FortuneInlineStringRun => Boolean(run && typeof run === 'object'),
      )
    : []
  if (inlineRuns.length > 0) {
    const richText: ExcelRichText[] = inlineRuns.map((run) => ({
      text: String(run.v ?? ''),
      font: fortuneStyleToExcelFont(run, cell),
    }))
    excelCell.value = { richText }
    return
  }

  const value = exportCellValue(cell)
  if (value !== undefined) {
    excelCell.value = value
    return
  }

  if (cell.m !== undefined) {
    excelCell.value = String(cell.m)
  }
}

type SpreadsheetValue = string | number | boolean | Date

export function normalizeExcelValue(value: unknown, depth = 0): SpreadsheetValue | undefined {
  if (depth > 2 || value === null || value === undefined) return undefined
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
    return value
  }
  if (value instanceof Date) return Number.isFinite(value.getTime()) ? value : undefined
  if (typeof value !== 'object') return String(value)

  const record = value as Record<string, unknown>
  if (Array.isArray(record.richText)) {
    return record.richText
      .map((run) => {
        if (!run || typeof run !== 'object') return ''
        return String((run as Record<string, unknown>).text ?? '')
      })
      .join('')
  }
  if ('result' in record) return normalizeExcelValue(record.result, depth + 1)
  if (typeof record.text === 'string') return record.text
  if (typeof record.hyperlink === 'string') return record.hyperlink
  if (typeof record.error === 'string') return record.error
  return String(value)
}
