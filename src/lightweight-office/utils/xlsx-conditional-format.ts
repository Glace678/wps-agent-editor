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

type DxfBorderEdgeShape = {
  style?: ExcelJS.BorderStyle | string
  color?: ExtendedExcelColor
}

type DxfDiagonalBorderShape = DxfBorderEdgeShape & {
  up?: boolean
  down?: boolean
}

type DxfBorderShape = {
  top?: DxfBorderEdgeShape
  bottom?: DxfBorderEdgeShape
  left?: DxfBorderEdgeShape
  right?: DxfBorderEdgeShape
  diagonal?: DxfDiagonalBorderShape
  color?: ExtendedExcelColor
}

type DxfStyleShape = {
  font?: {
    color?: ExtendedExcelColor
    bold?: boolean
    italic?: boolean
    underline?: boolean | ExcelJS.Font['underline']
    strike?: boolean
  }
  fill?: {
    pattern?: string
    fgColor?: ExtendedExcelColor
    bgColor?: ExtendedExcelColor
  }
  border?: DxfBorderShape
  numFmt?: string | { id?: number; formatCode?: string }
}

type FortuneCfBorderEdge = {
  style?: string
  color?: string
}

type FortuneCfDiagonalBorder = FortuneCfBorderEdge & {
  up?: boolean
  down?: boolean
}

type FortuneCfBorder = {
  top?: FortuneCfBorderEdge
  bottom?: FortuneCfBorderEdge
  left?: FortuneCfBorderEdge
  right?: FortuneCfBorderEdge
  diagonal?: FortuneCfDiagonalBorder
}

type FortuneCfFormat = {
  textColor: string | null
  cellColor: string | null
  bold?: boolean
  italic?: boolean
  underline?: boolean | ExcelJS.Font['underline']
  strike?: boolean
  border?: FortuneCfBorder
  numFmt?: string
}

function normalizeDxfBorderEdge(
  edge: DxfBorderEdgeShape | undefined,
  fallbackColor: ExtendedExcelColor | undefined,
  themeColors: string[],
): FortuneCfBorderEdge | undefined {
  if (!edge) return undefined
  const style = typeof edge.style === 'string' && edge.style.length > 0 ? edge.style : undefined
  const color = resolveExcelColor(edge.color ?? fallbackColor, themeColors)
  if (!style && !color) return undefined
  const normalized: FortuneCfBorderEdge = {}
  if (style) normalized.style = style
  if (color) normalized.color = color
  return normalized
}

function normalizeDxfBorderToFortune(
  border: DxfBorderShape | undefined,
  themeColors: string[],
): FortuneCfBorder | undefined {
  if (!border || typeof border !== 'object') return undefined
  const out: FortuneCfBorder = {}
  const top = normalizeDxfBorderEdge(border.top, border.color, themeColors)
  const bottom = normalizeDxfBorderEdge(border.bottom, border.color, themeColors)
  const left = normalizeDxfBorderEdge(border.left, border.color, themeColors)
  const right = normalizeDxfBorderEdge(border.right, border.color, themeColors)
  if (top) out.top = top
  if (bottom) out.bottom = bottom
  if (left) out.left = left
  if (right) out.right = right
  if (border.diagonal) {
    const diagBase = normalizeDxfBorderEdge(border.diagonal, border.color, themeColors)
    const diagonal: FortuneCfDiagonalBorder = diagBase ? { ...diagBase } : {}
    if (typeof border.diagonal.up === 'boolean') diagonal.up = border.diagonal.up
    if (typeof border.diagonal.down === 'boolean') diagonal.down = border.diagonal.down
    if (Object.keys(diagonal).length > 0) out.diagonal = diagonal
  }
  return Object.keys(out).length > 0 ? out : undefined
}

function extractDxfNumFmt(numFmt: DxfStyleShape['numFmt']): string | undefined {
  if (typeof numFmt === 'string' && numFmt.length > 0) return numFmt
  if (numFmt && typeof numFmt === 'object' && typeof numFmt.formatCode === 'string' && numFmt.formatCode.length > 0) {
    return numFmt.formatCode
  }
  return undefined
}

/**
 * dxf style attached to a CF rule → Fortune format colors & differential styles.
 * FortuneSheet's live renderer & setConditionRules expect plain string|null
 * colors (`{ textColor: '#AA0000', cellColor: '#FFC7CE' }`), not `{check,color}`.
 * Additional dxf attributes (bold/italic/underline/strike/border/numFmt) are
 * attached only when present so color-only rules keep the exact legacy shape.
 */
function toFortuneCfFormat(
  style: DxfStyleShape | undefined,
  themeColors: string[],
): FortuneCfFormat {
  const fontColor = resolveExcelColor(style?.font?.color, themeColors)
  const fillColor = style?.fill?.pattern === 'none'
    ? undefined
    : (resolveExcelColor(style?.fill?.fgColor, themeColors)
      ?? resolveExcelColor(style?.fill?.bgColor, themeColors))
  const format: FortuneCfFormat = {
    textColor: fontColor ?? null,
    cellColor: fillColor ?? null,
  }
  if (typeof style?.font?.bold === 'boolean') format.bold = style.font.bold
  if (typeof style?.font?.italic === 'boolean') format.italic = style.font.italic
  if (typeof style?.font?.underline === 'boolean' || typeof style?.font?.underline === 'string') {
    format.underline = style.font.underline
  }
  if (typeof style?.font?.strike === 'boolean') format.strike = style.font.strike
  const border = normalizeDxfBorderToFortune(style?.border, themeColors)
  if (border) format.border = border
  const numFmt = extractDxfNumFmt(style?.numFmt)
  if (numFmt) format.numFmt = numFmt
  return format
}

function hexToRgbCss(hex: string): string {
  const clean = hex.startsWith('#') ? hex.slice(1) : hex
  return `rgb(${[0, 2, 4]
    .map((offset) => parseInt(clean.slice(offset, offset + 2), 16))
    .join(',')})`
}

const SEARCH_FORMULA_PATTERNS = [
  /^(?:=\s*)?NOT\s*\(\s*ISERROR\s*\(\s*SEARCH\s*\(\s*"((?:[^"]|"")*)"\s*,[^)]+\)\s*\)\s*\)$/i,
  /^(?:=\s*)?ISNUMBER\s*\(\s*SEARCH\s*\(\s*"((?:[^"]|"")*)"\s*,[^)]+\)\s*\)$/i,
  /^(?:=\s*)?SEARCH\s*\(\s*"((?:[^"]|"")*)"\s*,[^)]+\)$/i,
]

function extractSearchFormulaText(formula: string): string | undefined {
  const trimmed = formula.trim()
  for (const pattern of SEARCH_FORMULA_PATTERNS) {
    const match = pattern.exec(trimmed)
    if (match) return match[1].replace(/""/g, '"')
  }
  return undefined
}

function extractQuotedStringLiteral(formula: string): string | undefined {
  const match = /^"((?:[^"]|"")*)"$/.exec(formula.trim())
  return match ? match[1].replace(/""/g, '"') : undefined
}

const NOT_CONTAINS_FORMULA_PATTERNS = [
  /^(?:=\s*)?ISERROR\s*\(\s*SEARCH\s*\(\s*"((?:[^"]|"")*)"\s*,[^)]+\)\s*\)$/i,
  /^(?:=\s*)?NOT\s*\(\s*ISNUMBER\s*\(\s*SEARCH\s*\(\s*"((?:[^"]|"")*)"\s*,[^)]+\)\s*\)\s*\)$/i,
]

const BEGINS_WITH_FORMULA_PATTERN =
  /^(?:=\s*)?LEFT\s*\([^,]+,\s*(?:\d+|LEN\s*\(\s*"(?:[^"]|"")*"\s*\))\s*\)\s*=\s*"((?:[^"]|"")*)"$/i

const ENDS_WITH_FORMULA_PATTERN =
  /^(?:=\s*)?RIGHT\s*\([^,]+,\s*(?:\d+|LEN\s*\(\s*"(?:[^"]|"")*"\s*\))\s*\)\s*=\s*"((?:[^"]|"")*)"$/i

type ExtendedTextRuleType = 'notContainsText' | 'beginsWith' | 'endsWith'

function extractExtendedTextFormulaValue(
  ruleType: ExtendedTextRuleType,
  formula: string,
): string | undefined {
  const trimmed = formula.trim()
  if (ruleType === 'notContainsText') {
    for (const pattern of NOT_CONTAINS_FORMULA_PATTERNS) {
      const match = pattern.exec(trimmed)
      if (match) return match[1].replace(/""/g, '"')
    }
    return extractSearchFormulaText(trimmed) ?? extractQuotedStringLiteral(trimmed)
  }
  const pattern = ruleType === 'beginsWith' ? BEGINS_WITH_FORMULA_PATTERN : ENDS_WITH_FORMULA_PATTERN
  const match = pattern.exec(trimmed)
  if (match) return match[1].replace(/""/g, '"')
  return extractQuotedStringLiteral(trimmed)
}

function defaultExtendedTextFormula(
  ruleType: ExtendedTextRuleType,
  text: string,
  topLeftCell: string,
): string {
  const escapedText = text.replace(/"/g, '""')
  if (ruleType === 'notContainsText') {
    return `ISERROR(SEARCH("${escapedText}",${topLeftCell}))`
  }
  if (ruleType === 'beginsWith') {
    return `LEFT(${topLeftCell},${text.length})="${escapedText}"`
  }
  return `RIGHT(${topLeftCell},${text.length})="${escapedText}"`
}

function defaultIconSetCfvo(iconSet: string): Array<{ type: string; value: number }> {
  if (iconSet.startsWith('5')) {
    return [
      { type: 'percent', value: 0 },
      { type: 'percent', value: 20 },
      { type: 'percent', value: 40 },
      { type: 'percent', value: 60 },
      { type: 'percent', value: 80 },
    ]
  }
  if (iconSet.startsWith('4')) {
    return [
      { type: 'percent', value: 0 },
      { type: 'percent', value: 25 },
      { type: 'percent', value: 50 },
      { type: 'percent', value: 75 },
    ]
  }
  return [
    { type: 'percent', value: 0 },
    { type: 'percent', value: 33 },
    { type: 'percent', value: 67 },
  ]
}

function normalizeCfvoList(
  rawCfvo: unknown,
  fallbackIconSet: string,
): Array<{ type: string; value?: number }> {
  if (!Array.isArray(rawCfvo) || rawCfvo.length === 0) {
    return defaultIconSetCfvo(fallbackIconSet)
  }
  const normalized = rawCfvo
    .filter((item): item is { type: string; value?: unknown } => (
      Boolean(item && typeof item === 'object' && typeof (item as { type?: unknown }).type === 'string')
    ))
    .map((item) => {
      const numericValue = item.value !== undefined && item.value !== null && item.value !== ''
        ? Number(item.value)
        : Number.NaN
      return Number.isFinite(numericValue)
        ? { type: item.type, value: numericValue }
        : { type: item.type }
    })
  return normalized.length > 0 ? normalized : defaultIconSetCfvo(fallbackIconSet)
}

function firstCellFromRef(ref: string): string {
  const firstToken = ref.trim().split(/\s+/)[0] ?? ''
  const range = parseCellAddress(firstToken)
  if (!range) return 'A1'
  return `${indexToColumnLetters(range.c1)}${range.r1 + 1}`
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

const TOP10_CONDITION_NAMES = new Set([
  'top10',
  'top10_percent',
  'last10',
  'last10_percent',
])

function normalizeTop10Rank(value: unknown): number {
  const parsed = typeof value === 'number' ? value : Number(value)
  if (!Number.isFinite(parsed) || parsed < 1) return 10
  return Math.trunc(parsed)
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
        timePeriod?: string
        rank?: number
        percent?: boolean
        bottom?: boolean
        aboveAverage?: boolean
        above?: boolean
        iconSet?: string
        reverse?: boolean
        showValue?: boolean
        custom?: boolean
        style?: DxfStyleShape
        color?: ExtendedExcelColor | Array<ExtendedExcelColor>
        cfvo?: Array<{ type?: string; value?: number }>
      }
      if (r.type === 'cellIs' || r.type === 'containsText' || r.type === 'expression') {
        let conditionName: string
        let conditionValue: string[]
        if (r.type === 'containsText') {
          const rawFormula = r.formulae?.[0] !== undefined ? String(r.formulae[0]) : undefined
          if (r.operator && r.operator !== 'containsText') {
            if (!rawFormula) continue
            conditionName = 'formula'
            conditionValue = [rawFormula]
          } else if (typeof r.text === 'string') {
            conditionName = 'textContains'
            conditionValue = [r.text]
          } else if (rawFormula !== undefined) {
            const extracted = extractSearchFormulaText(rawFormula) ?? extractQuotedStringLiteral(rawFormula)
            if (extracted !== undefined) {
              conditionName = 'textContains'
              conditionValue = [extracted]
            } else {
              conditionName = 'formula'
              conditionValue = [rawFormula]
            }
          } else {
            conditionName = 'textContains'
            conditionValue = ['']
          }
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
      } else if (r.type === 'duplicateValues' || r.type === 'uniqueValues') {
        result.push({
          type: 'default',
          conditionName: 'duplicateValue',
          conditionValue: [r.type === 'uniqueValues' ? '1' : '0'],
          cellrange,
          format: toFortuneCfFormat(r.style, themeColors),
        })
      } else if (r.type === 'top10') {
        const isBottom = Boolean(r.bottom)
        const isPercent = Boolean(r.percent)
        const conditionName = isBottom
          ? (isPercent ? 'last10_percent' : 'last10')
          : (isPercent ? 'top10_percent' : 'top10')
        result.push({
          type: 'default',
          conditionName,
          conditionValue: [String(normalizeTop10Rank(r.rank))],
          cellrange,
          format: toFortuneCfFormat(r.style, themeColors),
        })
      } else if (r.type === 'aboveAverage') {
        const isBelow = r.aboveAverage === false || r.above === false
        const conditionName = isBelow ? 'belowAverage' : 'aboveAverage'
        result.push({
          type: 'default',
          conditionName,
          conditionValue: [conditionName],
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
      } else if (r.type === 'notContainsText' || r.type === 'beginsWith' || r.type === 'endsWith') {
        const rawFormula = r.formulae?.[0] !== undefined ? String(r.formulae[0]) : undefined
        const extractedText = typeof r.text === 'string'
          ? r.text
          : (rawFormula !== undefined ? extractExtendedTextFormulaValue(r.type, rawFormula) : undefined)
        const textEntry: Record<string, unknown> = {
          type: 'default',
          conditionName: r.type,
          conditionValue: [extractedText ?? ''],
          cellrange,
          format: toFortuneCfFormat(r.style, themeColors),
        }
        if (rawFormula !== undefined) {
          textEntry.formulae = (r.formulae ?? []).map((value) => String(value))
        }
        result.push(textEntry)
      } else if (r.type === 'timePeriod') {
        const timePeriod = typeof r.timePeriod === 'string' && r.timePeriod.length > 0
          ? r.timePeriod
          : 'today'
        const timeEntry: Record<string, unknown> = {
          type: 'default',
          conditionName: 'timePeriod',
          conditionValue: [timePeriod],
          timePeriod,
          cellrange,
          format: toFortuneCfFormat(r.style, themeColors),
        }
        if (Array.isArray(r.formulae) && r.formulae.length > 0) {
          timeEntry.formulae = r.formulae.map((value) => String(value))
        }
        result.push(timeEntry)
      } else if (r.type === 'iconSet') {
        const iconSet = typeof r.iconSet === 'string' && r.iconSet.length > 0
          ? r.iconSet
          : '3TrafficLights'
        const cfvo = normalizeCfvoList(r.cfvo, iconSet)
        const iconEntry: Record<string, unknown> = {
          type: 'icons',
          cellrange,
          iconSet,
          cfvo,
          format: { iconSet, cfvo },
        }
        if (typeof r.reverse === 'boolean') iconEntry.reverse = r.reverse
        if (typeof r.showValue === 'boolean') iconEntry.showValue = r.showValue
        if (typeof r.custom === 'boolean') iconEntry.custom = r.custom
        result.push(iconEntry)
      } else if (r.type === 'dataBar') {
        const rawBarColor = Array.isArray(r.color) ? r.color[0] : r.color
        const barColor = resolveExcelColor(rawBarColor, themeColors) ?? '#638EC6'
        result.push({
          type: 'dataBar',
          cellrange,
          format: [hexToRgbCss(barColor)],
        })
      }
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

function fortuneBorderEdgeToExcel(edge: unknown): Partial<ExcelJS.Border> | undefined {
  if (!edge || typeof edge !== 'object') return undefined
  const e = edge as { style?: unknown; color?: unknown }
  const style = typeof e.style === 'string' && e.style.length > 0
    ? (e.style as ExcelJS.BorderStyle)
    : undefined
  const rgb = typeof e.color === 'string' ? normalizeRgb(e.color) : undefined
  if (!style && !rgb) return undefined
  const out: Partial<ExcelJS.Border> = {}
  if (style) out.style = style
  if (rgb) out.color = { argb: `FF${rgb}` }
  return out
}

function fortuneBorderToExcelBorder(border: unknown): Partial<ExcelJS.Borders> | undefined {
  if (!border || typeof border !== 'object') return undefined
  const b = border as FortuneCfBorder
  const out: Partial<ExcelJS.Borders> = {}
  const top = fortuneBorderEdgeToExcel(b.top)
  const bottom = fortuneBorderEdgeToExcel(b.bottom)
  const left = fortuneBorderEdgeToExcel(b.left)
  const right = fortuneBorderEdgeToExcel(b.right)
  if (top) out.top = top
  if (bottom) out.bottom = bottom
  if (left) out.left = left
  if (right) out.right = right
  if (b.diagonal && typeof b.diagonal === 'object') {
    const diagBase = fortuneBorderEdgeToExcel(b.diagonal)
    const diagonal: Partial<ExcelJS.BorderDiagonal> = diagBase ? { ...diagBase } : {}
    if (typeof b.diagonal.up === 'boolean') diagonal.up = b.diagonal.up
    if (typeof b.diagonal.down === 'boolean') diagonal.down = b.diagonal.down
    if (Object.keys(diagonal).length > 0) out.diagonal = diagonal
  }
  return Object.keys(out).length > 0 ? out : undefined
}

/** Build the dxf style (font/fill/border/numFmt) attached to a generic rule. */
function fortuneCfFormatToExcelStyle(format: unknown): Partial<ExcelJS.Style> {
  const f = (format && typeof format === 'object' ? format : {}) as {
    textColor?: unknown
    cellColor?: unknown
    bold?: unknown
    italic?: unknown
    underline?: unknown
    strike?: unknown
    border?: unknown
    numFmt?: unknown
  }
  const textColor = extractCfColor(f.textColor)
  const cellColor = extractCfColor(f.cellColor)
  const font: Partial<ExcelJS.Font> = {}
  if (textColor) font.color = { argb: `FF${textColor}` }
  if (typeof f.bold === 'boolean') font.bold = f.bold
  if (typeof f.italic === 'boolean') font.italic = f.italic
  if (typeof f.underline === 'boolean' || typeof f.underline === 'string') {
    font.underline = f.underline as ExcelJS.Font['underline']
  }
  if (typeof f.strike === 'boolean') font.strike = f.strike
  const border = fortuneBorderToExcelBorder(f.border)
  const numFmt = typeof f.numFmt === 'string' && f.numFmt.length > 0 ? f.numFmt : undefined
  const style: Partial<ExcelJS.Style> = {
    font: Object.keys(font).length > 0 ? font : undefined,
    fill: cellColor
      ? {
          type: 'pattern',
          pattern: 'solid',
          fgColor: { argb: `FF${cellColor}` },
          bgColor: { argb: `FF${cellColor}` },
        }
      : undefined,
  }
  if (border) style.border = border
  if (numFmt) style.numFmt = numFmt
  return style
}

type ExportedCfEntry = {
  type?: string
  conditionName?: string
  conditionValue?: unknown[]
  timePeriod?: string
  formulae?: unknown[]
  iconSet?: string
  cfvo?: unknown[]
  reverse?: boolean
  showValue?: boolean
  custom?: boolean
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
    } else if (entry.type === 'icons' || entry.type === 'iconSet') {
      const formatObj = (entry.format && typeof entry.format === 'object' ? entry.format : undefined) as {
        iconSet?: unknown
        cfvo?: unknown
        reverse?: unknown
        showValue?: unknown
        custom?: unknown
      } | undefined
      const iconSet = typeof entry.iconSet === 'string' && entry.iconSet.length > 0
        ? entry.iconSet
        : (typeof formatObj?.iconSet === 'string' && formatObj.iconSet.length > 0
          ? formatObj.iconSet
          : '3TrafficLights')
      const cfvo = normalizeCfvoList(entry.cfvo ?? formatObj?.cfvo, iconSet)
      const reverse = typeof entry.reverse === 'boolean'
        ? entry.reverse
        : (typeof formatObj?.reverse === 'boolean' ? formatObj.reverse : undefined)
      const showValue = typeof entry.showValue === 'boolean'
        ? entry.showValue
        : (typeof formatObj?.showValue === 'boolean' ? formatObj.showValue : undefined)
      const custom = typeof entry.custom === 'boolean'
        ? entry.custom
        : (typeof formatObj?.custom === 'boolean' ? formatObj.custom : undefined)
      const rule = {
        type: 'iconSet',
        priority,
        iconSet,
        cfvo,
        ...(reverse !== undefined ? { reverse } : {}),
        ...(showValue !== undefined ? { showValue } : {}),
        ...(custom !== undefined ? { custom } : {}),
      } as unknown as ExcelJS.ConditionalFormattingRule
      worksheet.addConditionalFormatting({ ref, rules: [rule] })
    } else {
      const conditionName = String(entry.conditionName ?? '')
      const style = fortuneCfFormatToExcelStyle(entry.format)
      let rule: ExcelJS.ConditionalFormattingRule
      if (conditionName === 'textContains') {
        const rawValue = String(entry.conditionValue?.[0] ?? '')
        const text = extractSearchFormulaText(rawValue) ?? rawValue
        const escapedText = text.replace(/"/g, '""')
        const topLeftCell = firstCellFromRef(ref)
        // The ContainsText type drops `formulae`; exceljs writes it anyway,
        // and omits the `text` attribute on `<cfRule>`, so emit a valid OOXML
        // `NOT(ISERROR(SEARCH("...",topLeft)))` formula with escaped quotes;
        // patchDuplicateValueRulesInXlsxBuffer injects the OOXML `text="..."` attribute.
        rule = {
          type: 'containsText',
          operator: 'containsText',
          priority,
          text,
          formulae: [`NOT(ISERROR(SEARCH("${escapedText}",${topLeftCell})))`],
          style,
        } as unknown as ExcelJS.ConditionalFormattingRule
      } else if (
        conditionName === 'notContainsText'
        || conditionName === 'beginsWith'
        || conditionName === 'endsWith'
      ) {
        const rawFormulae = Array.isArray(entry.formulae) && entry.formulae.length > 0
          ? entry.formulae.map((value) => String(value))
          : undefined
        const rawValue = entry.conditionValue?.[0] !== undefined ? String(entry.conditionValue[0]) : undefined
        const text = rawValue !== undefined && rawValue.length > 0
          ? (extractExtendedTextFormulaValue(conditionName, rawValue) ?? rawValue)
          : (rawFormulae?.[0] !== undefined
            ? (extractExtendedTextFormulaValue(conditionName, rawFormulae[0]) ?? '')
            : '')
        const topLeftCell = firstCellFromRef(ref)
        const formulae = rawFormulae ?? [defaultExtendedTextFormula(conditionName, text, topLeftCell)]
        // ExcelJS CfRuleXform.render() only routes `type: 'containsText'` to
        // renderText(), which writes `type="${model.operator}"`. Passing the
        // specific rule type via `operator` lets ExcelJS allocate dxfId and
        // emit the `<cfRule>` + `<formula>`; post-processing injects `text="..."`
        // and normalizes `notContainsText`'s OOXML `operator="notContains"`.
        rule = {
          type: 'containsText',
          operator: conditionName,
          priority,
          text,
          formulae,
          style,
        } as unknown as ExcelJS.ConditionalFormattingRule
      } else if (conditionName === 'timePeriod') {
        const timePeriod = typeof entry.timePeriod === 'string' && entry.timePeriod.length > 0
          ? entry.timePeriod
          : String(entry.conditionValue?.[0] ?? 'today')
        const formulae = Array.isArray(entry.formulae) && entry.formulae.length > 0
          ? entry.formulae.map((value) => String(value))
          : undefined
        rule = {
          type: 'timePeriod',
          priority,
          timePeriod,
          ...(formulae ? { formulae } : {}),
          style,
        } as unknown as ExcelJS.ConditionalFormattingRule
      } else if (conditionName === 'duplicateValue') {
        const isUnique = String(entry.conditionValue?.[0] ?? '') === '1'
        rule = {
          type: isUnique ? 'uniqueValues' : 'duplicateValues',
          priority,
          style,
        } as unknown as ExcelJS.ConditionalFormattingRule
      } else if (TOP10_CONDITION_NAMES.has(conditionName)) {
        rule = {
          type: 'top10',
          priority,
          rank: normalizeTop10Rank(entry.conditionValue?.[0]),
          percent: conditionName === 'top10_percent' || conditionName === 'last10_percent',
          bottom: conditionName === 'last10' || conditionName === 'last10_percent',
          style,
        }
      } else if (conditionName === 'aboveAverage' || conditionName === 'belowAverage') {
        rule = {
          type: 'aboveAverage',
          priority,
          aboveAverage: conditionName === 'aboveAverage',
          style,
        }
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

type ExcelJsRuntimeCfEntry = {
  ref?: string
  rules?: Array<{
    type?: string
    operator?: string
    text?: string
    priority?: number
    dxfId?: number
  }>
}

type PendingDupRulePatch = {
  type: 'duplicateValues' | 'uniqueValues'
  ref: string
  priority: number
  dxfId?: number
}

type PendingTextRulePatch = {
  xmlType: 'containsText' | 'notContainsText' | 'beginsWith' | 'endsWith'
  ref: string
  priority: number
  text: string
}

const PATCHABLE_TEXT_RULE_TYPES = new Set<PendingTextRulePatch['xmlType']>([
  'containsText',
  'notContainsText',
  'beginsWith',
  'endsWith',
])

function escapeXmlAttribute(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function patchTextCfRuleTag(xml: string, rule: PendingTextRulePatch): { xml: string; changed: boolean } {
  let changed = false
  const escapedText = escapeXmlAttribute(rule.text)
  const typeToken = `type="${rule.xmlType}"`
  const priorityToken = `priority="${rule.priority}"`
  const patchOpeningTag = (tagXml: string): string => tagXml.replace(
    /<cfRule\b([^>]*?)(\/?)>/g,
    (fullMatch, attrs: string, selfClose: string) => {
      if (changed) return fullMatch
      if (!attrs.includes(typeToken) || !attrs.includes(priorityToken)) return fullMatch
      let nextAttrs = attrs
      if (rule.xmlType === 'notContainsText' && nextAttrs.includes('operator="notContainsText"')) {
        nextAttrs = nextAttrs.replace('operator="notContainsText"', 'operator="notContains"')
      }
      if (!/\btext\s*=/.test(nextAttrs)) {
        nextAttrs = `${nextAttrs} text="${escapedText}"`
      }
      if (nextAttrs === attrs) return fullMatch
      changed = true
      return `<cfRule${nextAttrs}${selfClose}>`
    },
  )

  const scopedPattern = new RegExp(
    `(<conditionalFormatting\\b[^>]*\\bsqref="${escapeRegExp(rule.ref)}"[^>]*>)([\\s\\S]*?)(<\\/conditionalFormatting>)`,
    'g',
  )
  const scopedXml = xml.replace(scopedPattern, (full, open: string, inner: string, close: string) => {
    if (changed) return full
    const nextInner = patchOpeningTag(inner)
    return changed ? `${open}${nextInner}${close}` : full
  })
  if (changed) return { xml: scopedXml, changed: true }

  const fallbackXml = patchOpeningTag(xml)
  return { xml: fallbackXml, changed }
}

/**
 * ExcelJS 4.4.0 has two conditional-formatting writer gaps:
 * 1. It allocates `dxfId` for `duplicateValues` and `uniqueValues` in `prepare()`
 *    and writes `<conditionalFormatting sqref="..."/>`, omitting `<cfRule>`.
 * 2. It omits the OOXML `text="..."` attribute on text rules (`containsText`,
 *    `notContainsText`, `beginsWith`, `endsWith`) in `CfRuleXform.renderText()`.
 * Patch both in the serialized worksheet XML so exported workbooks are valid OOXML.
 */
export async function patchDuplicateValueRulesInXlsxBuffer(
  workbook: ExcelJS.Workbook,
  buffer: ArrayBuffer,
): Promise<ArrayBuffer> {
  const pendingBySheetPath = new Map<
    string,
    { dupRules: PendingDupRulePatch[]; textRules: PendingTextRulePatch[] }
  >()
  for (const worksheet of workbook.worksheets) {
    const entries = (worksheet as unknown as {
      conditionalFormattings?: ExcelJsRuntimeCfEntry[]
    }).conditionalFormattings
    if (!entries || entries.length === 0) continue
    const dupRules: PendingDupRulePatch[] = []
    const textRules: PendingTextRulePatch[] = []
    for (const entry of entries) {
      if (!entry.ref || !entry.rules) continue
      for (const rule of entry.rules) {
        if (rule.type === 'duplicateValues' || rule.type === 'uniqueValues') {
          dupRules.push({
            type: rule.type,
            ref: entry.ref,
            priority: typeof rule.priority === 'number' ? rule.priority : 1,
            dxfId: typeof rule.dxfId === 'number' ? rule.dxfId : undefined,
          })
          continue
        }
        if (typeof rule.text !== 'string') continue
        const candidateXmlType = rule.type === 'containsText'
          ? (rule.operator ?? 'containsText')
          : rule.type
        if (
          candidateXmlType
          && PATCHABLE_TEXT_RULE_TYPES.has(candidateXmlType as PendingTextRulePatch['xmlType'])
        ) {
          textRules.push({
            xmlType: candidateXmlType as PendingTextRulePatch['xmlType'],
            ref: entry.ref,
            priority: typeof rule.priority === 'number' ? rule.priority : 1,
            text: rule.text,
          })
        }
      }
    }
    if (dupRules.length > 0 || textRules.length > 0) {
      pendingBySheetPath.set(`xl/worksheets/sheet${worksheet.id}.xml`, { dupRules, textRules })
    }
  }
  if (pendingBySheetPath.size === 0) return buffer

  const { default: JSZip } = await import('jszip')
  const zip = await JSZip.loadAsync(buffer)
  let modified = false
  for (const [sheetPath, { dupRules, textRules }] of pendingBySheetPath) {
    const file = zip.file(sheetPath)
    if (!file) continue
    let xml = await file.async('string')
    let sheetModified = false
    for (const rule of dupRules) {
      const dxfAttr = rule.dxfId !== undefined ? ` dxfId="${rule.dxfId}"` : ''
      const emptyTag = `<conditionalFormatting sqref="${rule.ref}"/>`
      const fullTag = `<conditionalFormatting sqref="${rule.ref}"><cfRule type="${rule.type}"${dxfAttr} priority="${rule.priority}"/></conditionalFormatting>`
      if (xml.includes(emptyTag)) {
        xml = xml.replace(emptyTag, fullTag)
        sheetModified = true
      }
    }
    for (const rule of textRules) {
      const patched = patchTextCfRuleTag(xml, rule)
      if (patched.changed) {
        xml = patched.xml
        sheetModified = true
      }
    }
    if (sheetModified) {
      zip.file(sheetPath, xml)
      modified = true
    }
  }
  if (!modified) return buffer
  return zip.generateAsync({ type: 'arraybuffer', compression: 'DEFLATE' })
}
