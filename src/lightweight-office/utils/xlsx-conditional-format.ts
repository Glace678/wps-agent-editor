import ExcelJS from 'exceljs'
import type { CellIsOperators } from 'exceljs'
import type { Sheet } from '@fortune-sheet/core'
import { normalizeRgb, resolveExcelColor, type ExtendedExcelColor } from './xlsx-cell-formats'
import { indexToColumnLetters, parseCellAddress, validCellCoord, type CellAddressRange } from './xlsx-coordinates'

/* ---- Conditional formatting ----------------------------------------- */
const CELLIS_OPERATOR_TO_CONDITION: Record<string, string> = {
  greaterThan: 'greaterThan',
  lessThan: 'lessThan',
  equal: 'equal',
  notEqual: 'notEqual',
  between: 'between',
  notBetween: 'notBetween',
  greaterThanOrEqual: 'greaterThanOrEqual',
  lessThanOrEqual: 'lessThanOrEqual',
  containsText: 'textContains',
}

type DxfStyleShape = {
  font?: { color?: ExtendedExcelColor }
  fill?: { fgColor?: ExtendedExcelColor; bgColor?: ExtendedExcelColor }
}

/**
 * dxf style attached to a CF rule → Fortune format colors.
 * FortuneSheet's live renderer & setConditionRules expect plain string|null
 * colors (`{ textColor: '#AA0000', cellColor: '#FFC7CE' }`), not `{check,color}`.
 */
function toFortuneCfFormat(
  style: DxfStyleShape | undefined,
  themeColors: string[],
): { textColor: string | null; cellColor: string | null } {
  const fontColor = resolveExcelColor(style?.font?.color, themeColors)
  const fillColor = resolveExcelColor(style?.fill?.fgColor, themeColors)
    ?? resolveExcelColor(style?.fill?.bgColor, themeColors)
  return {
    textColor: fontColor ?? null,
    cellColor: fillColor ?? null,
  }
}

function hexToRgbCss(hex: string): string {
  const clean = hex.startsWith('#') ? hex.slice(1) : hex
  return `rgb(${[0, 2, 4]
    .map((offset) => parseInt(clean.slice(offset, offset + 2), 16))
    .join(',')})`
}

const CONTAINS_TEXT_SEARCH_RE = /^=?\s*NOT\s*\(\s*ISERROR\s*\(\s*SEARCH\s*\(\s*"((?:[^"]|"")*)"\s*,[\s\S]*\)\s*\)\s*\)$/i
const QUOTED_LITERAL_RE = /^"((?:[^"]|"")*)"$/

function extractContainsTextValue(text: unknown, formula: unknown): string {
  if (typeof text === 'string') return text
  if (formula === undefined || formula === null) return ''
  const raw = String(formula).trim()
  const searchMatch = CONTAINS_TEXT_SEARCH_RE.exec(raw)
  if (searchMatch) return searchMatch[1].replace(/""/g, '"')
  const quotedMatch = QUOTED_LITERAL_RE.exec(raw)
  if (quotedMatch) return quotedMatch[1].replace(/""/g, '"')
  return String(formula)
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
        color?: ExtendedExcelColor | Array<ExtendedExcelColor>
        cfvo?: Array<{ type?: string; value?: number }>
      }
      if (r.type === 'cellIs' || r.type === 'containsText' || r.type === 'expression') {
        let conditionName: string
        let conditionValue: string[]
        if (r.type === 'containsText') {
          conditionName = 'textContains'
          conditionValue = [extractContainsTextValue(r.text, r.formulae?.[0])]
        } else if (r.type === 'expression') {
          conditionName = 'formula'
          conditionValue = (r.formulae ?? []).slice(0, 1).map((value) => String(value))
        } else {
          const mapped = CELLIS_OPERATOR_TO_CONDITION[r.operator ?? '']
          if (!mapped) continue
          conditionName = mapped
          conditionValue = (r.formulae ?? []).slice(0, 2).map((value) => String(value))
        }
        result.push({
          type: 'default',
          conditionName,
          conditionValue,
          cellrange,
          format: toFortuneCfFormat(r.style, themeColors),
        })
      } else if (r.type === 'colorScale') {
        const rawColors = Array.isArray(r.color) ? r.color : []
        const colors = rawColors
          .map((color) => resolveExcelColor(color, themeColors))
          .filter((color): color is string => Boolean(color))
          .map(hexToRgbCss)
        if (colors.length >= 2) {
          result.push({ type: 'colorGradation', cellrange, format: colors })
        }
      } else if (r.type === 'dataBar') {
        const rawBarColor = Array.isArray(r.color) ? r.color[0] : r.color
        const barColor = resolveExcelColor(rawBarColor, themeColors) ?? '#638EC6'
        result.push({
          type: 'dataBar',
          cellrange,
          format: [hexToRgbCss(barColor)],
        })
      }
      // top10, aboveAverage, iconSet, timePeriod are not mapped on import.
    }
  }
  return result.length > 0 ? result : undefined
}

/* ---- Conditional formatting export --------------------------------- */
const CONDITION_NAME_TO_CELLIS: Record<string, string> = {
  greaterThan: 'greaterThan',
  lessThan: 'lessThan',
  equal: 'equal',
  notEqual: 'notEqual',
  notEqualTo: 'notEqual',
  between: 'between',
  notBetween: 'notBetween',
  greaterThanOrEqual: 'greaterThanOrEqual',
  lessThanOrEqual: 'lessThanOrEqual',
}

/** One Fortune CF cellrange → an A1-style range string. */
function cfRangeToRef(range: unknown): string | undefined {
  const r = range as { row?: number[]; column?: number[] }
  if (!Array.isArray(r.row) || !Array.isArray(r.column) || r.row.length < 2 || r.column.length < 2) {
    return undefined
  }
  const r1 = Math.min(Number(r.row[0]), Number(r.row[1]))
  const r2 = Math.max(Number(r.row[0]), Number(r.row[1]))
  const c1 = Math.min(Number(r.column[0]), Number(r.column[1]))
  const c2 = Math.max(Number(r.column[0]), Number(r.column[1]))
  if (!validCellCoord(r1, c1) || !validCellCoord(r2, c2)) return undefined
  return `${indexToColumnLetters(c1)}${r1 + 1}:${indexToColumnLetters(c2)}${r2 + 1}`
}

function extractCfColor(value: unknown): string | undefined {
  if (typeof value === 'string') return normalizeRgb(value)
  if (value && typeof value === 'object') {
    const obj = value as { check?: boolean; color?: string }
    if (obj.check) return normalizeRgb(obj.color)
  }
  return undefined
}

/** Build the dxf style (font/fill colors) attached to a generic rule. */
function fortuneCfFormatToExcelStyle(format: unknown): Partial<ExcelJS.Style> {
  const f = (format && typeof format === 'object' ? format : {}) as {
    textColor?: unknown
    cellColor?: unknown
  }
  const textColor = extractCfColor(f.textColor)
  const cellColor = extractCfColor(f.cellColor)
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
    const refs = (entry.cellrange ?? [])
      .map(cfRangeToRef)
      .filter((text: string | undefined): text is string => Boolean(text))
    const ref = refs.join(' ')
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
        const topLeftCell = refs[0].split(':')[0]
        const escaped = text.replace(/"/g, '""')
        // The ContainsText type drops `formulae`; exceljs writes it anyway,
        // and omits the `text` attribute on `<cfRule>`, so emit a valid OOXML
        // `NOT(ISERROR(SEARCH("...",topLeft)))` formula with escaped quotes.
        rule = {
          type: 'containsText',
          operator: 'containsText',
          priority,
          text,
          formulae: [`NOT(ISERROR(SEARCH("${escaped}",${topLeftCell})))`],
          style,
        } as unknown as ExcelJS.ConditionalFormattingRule
      } else if (conditionName === 'formula') {
        rule = {
          type: 'expression',
          priority,
          formulae: [String(entry.conditionValue?.[0] ?? '')],
          style,
        } as unknown as ExcelJS.ConditionalFormattingRule
      } else {
        const operator = CONDITION_NAME_TO_CELLIS[conditionName] as CellIsOperators | undefined
        if (!operator) continue
        rule = {
          type: 'cellIs',
          operator,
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
