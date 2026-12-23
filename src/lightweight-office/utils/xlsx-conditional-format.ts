import ExcelJS from 'exceljs'
import type { CellIsOperators } from 'exceljs'
import type { Sheet } from '@fortune-sheet/core'
import { normalizeRgb, resolveExcelColor, type ExtendedExcelColor } from './xlsx-cell-formats'
import { indexToColumnLetters, parseCellAddress, type CellAddressRange } from './xlsx-coordinates'

/* ---- Conditional formatting ----------------------------------------- */
const CELLIS_OPERATOR_TO_CONDITION: Record<string, string> = {
  greaterThan: 'greaterThan',
  lessThan: 'lessThan',
  equal: 'equal',
  notEqual: 'equal',
  between: 'between',
  notBetween: 'between',
  containsText: 'textContains',
}

type DxfStyleShape = {
  font?: { color?: ExtendedExcelColor }
  fill?: { fgColor?: ExtendedExcelColor }
}

/** dxf style attached to a CF rule → Fortune format colors. */
function toFortuneCfFormat(
  style: DxfStyleShape | undefined,
  themeColors: string[],
): { textColor: { check: boolean; color: string }; cellColor: { check: boolean; color: string } } {
  const fontColor = resolveExcelColor(style?.font?.color, themeColors)
  const fillColor = resolveExcelColor(style?.fill?.fgColor, themeColors)
  return {
    textColor: { check: Boolean(fontColor), color: fontColor ?? '#FF0000' },
    cellColor: { check: Boolean(fillColor), color: fillColor ?? '#FFC7CE' },
  }
}

const addressToCellRange = (ref: string): { row: number[]; column: number[] }[] => {
  return ref
    .split(/\s+/)
    .map(parseCellAddress)
    .filter((range): range is CellAddressRange => range !== null)
    .map((range) => ({
      row: [range.r1, range.r2],
      column: [range.c1, range.c2],
    }))
}

/** F2: map common ExcelJS conditional formats to Fortune rules. */
export function collectFortuneConditionalFormats(
  worksheet: ExcelJS.Worksheet,
  themeColors: string[],
): Sheet['luckysheet_conditionformat_save'] {
  const entries = (worksheet as unknown as {
    conditionalFormattings?: Array<{ ref?: string; rules?: unknown[] }>
  }).conditionalFormattings
  if (!entries || entries.length === 0) return undefined

  const result: NonNullable<NonNullable<Sheet['luckysheet_conditionformat_save']>> = []
  for (const entry of entries) {
    const cellrange = entry.ref ? addressToCellRange(entry.ref) : []
    if (cellrange.length === 0) continue
    for (const rule of entry.rules ?? []) {
      const r = rule as {
        type?: string
        operator?: string
        formulae?: unknown[]
        text?: string
        style?: DxfStyleShape
        color?: Array<{ argb?: string }>
        cfvo?: Array<{ type?: string; value?: number }>
      }
      if (r.type === 'cellIs' || r.type === 'containsText' || r.type === 'expression') {
        let conditionName: string
        let conditionValue: string[]
        if (r.type === 'containsText') {
          conditionName = 'textContains'
          conditionValue = [String(r.text ?? r.formulae?.[0] ?? '')]
        } else {
          conditionName = CELLIS_OPERATOR_TO_CONDITION[r.operator ?? ''] ?? 'greaterThan'
          conditionValue = (r.formulae ?? []).slice(0, 2).map((value) => String(value))
        }
        result.push({
          conditionName,
          conditionValue,
          cellrange,
          format: toFortuneCfFormat(r.style, themeColors),
        })
      } else if (r.type === 'colorScale') {
        const colors = (r.color ?? [])
          .map((color) => normalizeRgb(color.argb))
          .filter((color): color is string => Boolean(color))
          .map((color) => `rgb(${[0, 2, 4]
            .map((offset) => parseInt(color.slice(offset, offset + 2), 16))
            .join(',')})`)
        if (colors.length >= 2) {
          result.push({ type: 'colorGradation', cellrange, format: colors })
        }
      } else if (r.type === 'dataBar') {
        const barColor = normalizeRgb(r.color?.[0]?.argb) ?? '638EC6'
        result.push({
          type: 'dataBar',
          cellrange,
          format: [`rgb(${[0, 2, 4]
            .map((offset) => parseInt(barColor.slice(offset, offset + 2), 16))
            .join(',')})`],
        })
      }
      // top10, aboveAverage, iconSet, timePeriod are not mapped on import.
    }
  }
  return result.length > 0 ? result : undefined
}

/* ---- Conditional formatting export --------------------------------- */
const CONDITION_NAME_TO_CELLIS: Record<string, CellIsOperators> = {
  greaterThan: 'greaterThan',
  lessThan: 'lessThan',
  equal: 'equal',
  notEqualTo: 'equal',
  between: 'between',
  notBetween: 'between',
}

/** One Fortune CF cellrange → an A1-style range string. */
function cfRangeToRef(range: unknown): string | undefined {
  const r = range as { row?: number[]; column?: number[] }
  if (!Array.isArray(r.row) || !Array.isArray(r.column) || r.row.length < 2 || r.column.length < 2) {
    return undefined
  }
  const r1 = r.row[0]
  const r2 = r.row[1]
  const c1 = r.column[0]
  const c2 = r.column[1]
  return `${indexToColumnLetters(c1)}${r1 + 1}:${indexToColumnLetters(c2)}${r2 + 1}`
}

/** Build the dxf style (font/fill colors) attached to a generic rule. */
function fortuneCfFormatToExcelStyle(format: unknown): Partial<ExcelJS.Style> {
  const f = format as {
    textColor?: { check?: boolean; color?: string }
    cellColor?: { check?: boolean; color?: string }
  }
  const textColor = f.textColor?.check ? normalizeRgb(f.textColor.color) : undefined
  const cellColor = f.cellColor?.check ? normalizeRgb(f.cellColor.color) : undefined
  return {
    font: textColor ? { color: { argb: `FF${textColor}` } } : undefined,
    fill: cellColor
      ? {
          type: 'pattern',
          pattern: 'solid',
          fgColor: { argb: `FF${cellColor}` },
          bgColor: { argb: `FF${cellColor}` },
        }
      : undefined,
  }
}

type ExportedCfEntry = {
  type?: string
  conditionName?: string
  conditionValue?: unknown[]
  cellrange?: unknown[]
  format?: unknown
}

/** F2 export: conditional formatting rules return to the worksheet. */
export function applyFortuneConditionalFormats(
  worksheet: ExcelJS.Worksheet,
  sheet: Sheet,
): void {
  const rawEntries = sheet.luckysheet_conditionformat_save
  if (!rawEntries || rawEntries.length === 0) return
  const entries = rawEntries as unknown as ExportedCfEntry[]

  let priority = 1
  for (const entry of entries) {
    const ref = (entry.cellrange ?? [])
      .map(cfRangeToRef)
      .filter((text: string | undefined): text is string => Boolean(text))
      .join(' ')
    if (!ref) continue

    if (entry.type === 'dataBar') {
      const formatColors = Array.isArray(entry.format) ? entry.format : []
      const color = normalizeRgb(String(formatColors[0] ?? '')) ?? '638EC6'
      // ExcelJS's dataBar rule type omits the bar color; the writer needs
      // explicit cfvo endpoints plus the color to render the bar.
      const rule = {
        type: 'dataBar',
        priority,
        gradient: true,
        cfvo: [{ type: 'min' }, { type: 'max' }],
        color: { argb: `FF${color}` },
      } as unknown as ExcelJS.ConditionalFormattingRule
      worksheet.addConditionalFormatting({ ref, rules: [rule] })
    } else if (entry.type === 'colorGradation') {
      const formatColors = Array.isArray(entry.format) ? entry.format : []
      const colors = formatColors
        .map((value: unknown) => normalizeRgb(String(value)))
        .filter((value: string | undefined): value is string => Boolean(value))
        .map((value: string) => ({ argb: `FF${value}` }))
      if (colors.length < 2) continue
      const cfvo: ExcelJS.Cvfo[] = [{ type: 'min' }]
      if (colors.length === 3) cfvo.push({ type: 'percentile', value: 50 })
      cfvo.push({ type: 'max' })
      worksheet.addConditionalFormatting({
        ref,
        rules: [{
          type: 'colorScale',
          priority,
          cfvo,
          color: colors,
        }],
      })
    } else {
      const conditionName = String(entry.conditionName ?? '')
      const style = fortuneCfFormatToExcelStyle(entry.format)
      let rule: ExcelJS.ConditionalFormattingRule
      if (conditionName === 'textContains') {
        const text = String(entry.conditionValue?.[0] ?? '')
        // The ContainsText type drops `formulae`; exceljs writes it anyway,
        // so construct through an object literal and cast.
        rule = {
          type: 'containsText',
          operator: 'containsText',
          priority,
          text,
          formulae: [`"${text.replace(/"/g, '""')}"`],
          style,
        } as unknown as ExcelJS.ConditionalFormattingRule
      } else {
        rule = {
          type: 'cellIs',
          operator: CONDITION_NAME_TO_CELLIS[conditionName] ?? 'greaterThan',
          priority,
          formulae: (entry.conditionValue ?? []).map((value: unknown) => String(value)),
          style,
        }
      }
      worksheet.addConditionalFormatting({ ref, rules: [rule] })
    }
    priority += 1
  }
}
