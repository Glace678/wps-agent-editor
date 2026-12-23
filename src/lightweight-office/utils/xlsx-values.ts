import ExcelJS from 'exceljs'
import type { Cell as ExcelCell, CellErrorValue, RichText as ExcelRichText } from 'exceljs'
import type { Cell } from '@fortune-sheet/core'
import { fortuneStyleToExcelFont, type FortuneInlineStringRun } from './xlsx-cell-formats'

function excelErrorValue(value: unknown): CellErrorValue | undefined {
  switch (value) {
    case '#N/A':
    case '#REF!':
    case '#NAME?':
    case '#DIV/0!':
    case '#NULL!':
    case '#VALUE!':
    case '#NUM!':
      return { error: value }
    default:
      return undefined
  }
}

function exportCellValue(cell: Cell): ExcelJS.CellFormulaValue['result'] {
  if (cell.ct?.t === 'd' && typeof cell.v === 'string') {
    // Excel has no time zone. An offset-less datetime is a UTC carrier for
    // its wall-clock fields, including a time in the host's DST gap.
    const input = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?$/.test(cell.v)
      ? cell.v + 'Z'
      : cell.v
    const date = new Date(input)
    if (Number.isFinite(date.getTime())) return date
  }
  if (cell.ct?.t === 'e') return excelErrorValue(cell.v) ?? cell.v
  return cell.v
}

export function applyFortuneCellValue(excelCell: ExcelCell, cell: Cell | null | undefined): void {
  if (!cell) return

  const formula = typeof cell.f === 'string' ? cell.f.replace(/^=/, '') : ''
  if (formula) {
    const result = exportCellValue(cell)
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
