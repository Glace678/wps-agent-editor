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
  style?: string
  color?: ExtendedExcelColor
}

type DxfBorderShape = {
  top?: DxfBorderEdgeShape
  bottom?: DxfBorderEdgeShape
  left?: DxfBorderEdgeShape
  right?: DxfBorderEdgeShape
  diagonal?: DxfBorderEdgeShape
}

type DxfStyleShape = {
  font?: {
    color?: ExtendedExcelColor
    bold?: boolean
    italic?: boolean
    underline?: boolean | string
    strike?: boolean
  }
  fill?: {
    pattern?: string
    fgColor?: ExtendedExcelColor
    bgColor?: ExtendedExcelColor
  }
  border?: DxfBorderShape
}

type PreservedDxfFont = {
  bold?: boolean
  italic?: boolean
  underline?: boolean | string
  strike?: boolean
}

type PreservedDxfBorderEdge = {
  style?: string
  color?: string
}

type PreservedDxfBorder = Partial<Record<'top' | 'bottom' | 'left' | 'right' | 'diagonal', PreservedDxfBorderEdge>>

type FortuneCfFormat = {
  textColor: string | null
  cellColor: string | null
  _dxfFont?: PreservedDxfFont
  _dxfBorder?: PreservedDxfBorder
}

type CfvoEntry = {
  type: string
  value?: number
}

const BORDER_EDGES = ['top', 'bottom', 'left', 'right', 'diagonal'] as const

const TIME_PERIOD_TOKENS = new Set([
  'today',
  'yesterday',
  'tomorrow',
  'last7Days',
  'thisMonth',
  'lastMonth',
  'nextMonth',
  'thisWeek',
  'lastWeek',
  'nextWeek',
])

const SPECIALIZED_TEXT_RULE_TYPES = new Set([
  'notContains',
  'notContainsText',
  'beginsWith',
  'endsWith',
])

/**
 * dxf style attached to a CF rule → Fortune format colors + preserved font/border metadata.
 * FortuneSheet's live renderer & setConditionRules expect plain string|null
 * colors (`{ textColor: '#AA0000', cellColor: '#FFC7CE' }`), not `{check,color}`.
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

  const result: FortuneCfFormat = {
    textColor: fontColor ?? null,
    cellColor: fillColor ?? null,
  }

  if (style?.font) {
    const dxfFont: PreservedDxfFont = {}
    if (typeof style.font.bold === 'boolean') dxfFont.bold = style.font.bold
    if (typeof style.font.italic === 'boolean') dxfFont.italic = style.font.italic
    if (style.font.underline !== undefined && style.font.underline !== false) {
      dxfFont.underline = style.font.underline
    } else if (style.font.underline === false) {
      dxfFont.underline = false
    }
    if (typeof style.font.strike === 'boolean') dxfFont.strike = style.font.strike
    if (Object.keys(dxfFont).length > 0) {
      result._dxfFont = dxfFont
    }
  }

  if (style?.border) {
    const dxfBorder: PreservedDxfBorder = {}
    for (const edge of BORDER_EDGES) {
      const rawEdge = style.border[edge]
      if (!rawEdge) continue
      const edgeOut: PreservedDxfBorderEdge = {}
      if (typeof rawEdge.style === 'string' && rawEdge.style) {
        edgeOut.style = rawEdge.style
      }
      const edgeColor = resolveExcelColor(rawEdge.color, themeColors)
      if (edgeColor) {
        edgeOut.color = edgeColor
      }
      if (edgeOut.style || edgeOut.color) {
        dxfBorder[edge] = edgeOut
      }
    }
    if (Object.keys(dxfBorder).length > 0) {
      result._dxfBorder = dxfBorder
    }
  }

  return result
}

function stripLeadingEquals(raw: string): string {
  const trimmed = raw.trim()
  return trimmed.startsWith('=') ? trimmed.slice(1).trim() : trimmed
}

function sanitizeCfvoList(raw: unknown): CfvoEntry[] | undefined {
  if (!Array.isArray(raw) || raw.length === 0) return undefined
  const out: CfvoEntry[] = []
  for (const item of raw) {
    if (!item || typeof item !== 'object') return undefined
    const entry = item as { type?: unknown; value?: unknown }
    if (typeof entry.type !== 'string' || !entry.type) return undefined
    const cfvo: CfvoEntry = { type: entry.type }
    if (entry.value !== undefined && entry.value !== null && entry.value !== '') {
      const num = typeof entry.value === 'number' ? entry.value : Number(entry.value)
      if (Number.isFinite(num)) cfvo.value = num
    }
    out.push(cfvo)
  }
  return out.length > 0 ? out : undefined
}

function defaultColorScaleCfvo(count: number): ExcelJS.Cvfo[] {
  if (count <= 2) return [{ type: 'min' }, { type: 'max' }]
  if (count === 3) return [{ type: 'min' }, { type: 'percentile', value: 50 }, { type: 'max' }]
  const cfvo: ExcelJS.Cvfo[] = [{ type: 'min' }]
  for (let i = 1; i < count - 1; i += 1) {
    cfvo.push({ type: 'percentile', value: Math.round((i / (count - 1)) * 100) })
  }
  cfvo.push({ type: 'max' })
  return cfvo
}

function defaultIconSetCfvo(iconSet: string): CfvoEntry[] {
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

function synthesizeTextRuleFormula(
  ruleType: string,
  text: string,
  topLeftCell: string,
): string {
  const escaped = text.replace(/"/g, '""')
  if (ruleType === 'notContainsText' || ruleType === 'notContains') {
    return `ISERROR(SEARCH("${escaped}",${topLeftCell}))`
  }
  if (ruleType === 'beginsWith') {
    return `LEFT(${topLeftCell},${text.length})="${escaped}"`
  }
  if (ruleType === 'endsWith') {
    return `RIGHT(${topLeftCell},${text.length})="${escaped}"`
  }
  return `NOT(ISERROR(SEARCH("${escaped}",${topLeftCell})))`
}

function synthesizeBlankOrErrorFormula(operator: string, topLeftCell: string): string | undefined {
  switch (operator) {
    case 'containsBlanks':
      return `LEN(TRIM(${topLeftCell}))=0`
    case 'notContainsBlanks':
      return `LEN(TRIM(${topLeftCell}))>0`
    case 'containsErrors':
      return `ISERROR(${topLeftCell})`
    case 'notContainsErrors':
      return `NOT(ISERROR(${topLeftCell}))`
    default:
      return undefined
  }
}

function extractSpecializedTextFromFormula(ruleType: string, formula: string): string | undefined {
  const trimmed = formula.trim()
  if (ruleType === 'notContainsText') {
    const match = /^(?:=\s*)?ISERROR\s*\(\s*SEARCH\s*\(\s*"((?:[^"]|"")*)"\s*,[^)]+\)\s*\)$/i.exec(trimmed)
    return match ? match[1].replace(/""/g, '"') : undefined
  }
  if (ruleType === 'beginsWith') {
    const match = /^(?:=\s*)?LEFT\s*\([^)]+\)\s*=\s*"((?:[^"]|"")*)"$/i.exec(trimmed)
    return match ? match[1].replace(/""/g, '"') : undefined
  }
  if (ruleType === 'endsWith') {
    const match = /^(?:=\s*)?RIGHT\s*\([^)]+\)\s*=\s*"((?:[^"]|"")*)"$/i.exec(trimmed)
    return match ? match[1].replace(/""/g, '"') : undefined
  }
  return undefined
}

function parseYmdDate(raw: string): { year: number; month: number; day: number } | undefined {
  const match = /^(\d{4})[-/](\d{1,2})[-/](\d{1,2})$/.exec(raw.trim())
  if (!match) return undefined
  const year = Number(match[1])
  const month = Number(match[2])
  const day = Number(match[3])
  if (month < 1 || month > 12 || day < 1 || day > 31) return undefined
  return { year, month, day }
}

function occurrenceDateValueToFormula(raw: string, topLeftCell: string): string | undefined {
  const trimmed = raw.trim()
  if (!trimmed) return undefined
  const single = parseYmdDate(trimmed)
  if (single) {
    return `FLOOR(${topLeftCell},1)=DATE(${single.year},${single.month},${single.day})`
  }
  const rangeMatch = /^(\d{4}[-/]\d{1,2}[-/]\d{1,2})\s*-\s*(\d{4}[-/]\d{1,2}[-/]\d{1,2})$/.exec(trimmed)
  if (rangeMatch) {
    const start = parseYmdDate(rangeMatch[1])
    const end = parseYmdDate(rangeMatch[2])
    if (start && end) {
      return `AND(FLOOR(${topLeftCell},1)>=DATE(${start.year},${start.month},${start.day}),FLOOR(${topLeftCell},1)<=DATE(${end.year},${end.month},${end.day}))`
    }
  }
  const escaped = trimmed.replace(/"/g, '""')
  return `FLOOR(${topLeftCell},1)=DATEVALUE("${escaped}")`
}

function escapeXmlAttr(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
}

function escapeXmlText(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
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
  rawDataBarShowValueOverrides?: Map<string, boolean>,
): Sheet['luckysheet_conditionformat_save'] {
  const entries = (worksheet as unknown as {
    conditionalFormattings?: Array<{ ref?: string; rules?: unknown[] }>
  }).conditionalFormattings
  if (!entries || entries.length === 0) return undefined

  const result: Array<Record<string, unknown>> = []
  for (const entry of entries) {
    const cellrange = entry.ref ? addressToCellRange(entry.ref) : []
    if (cellrange.length === 0) continue
    for (const rule of entry.rules ?? []) {
      const r = rule as {
        type?: string
        operator?: string
        priority?: number
        formulae?: unknown[]
        text?: string
        rank?: number
        percent?: boolean
        bottom?: boolean
        aboveAverage?: boolean
        above?: boolean
        gradient?: boolean
        showValue?: boolean
        reverse?: boolean
        iconSet?: string
        timePeriod?: string
        style?: DxfStyleShape
        color?: ExtendedExcelColor | Array<ExtendedExcelColor>
        cfvo?: Array<{ type?: string; value?: number }>
      }
      if (
        r.type === 'cellIs'
        || r.type === 'containsText'
        || r.type === 'expression'
        || (r.type !== undefined && SPECIALIZED_TEXT_RULE_TYPES.has(r.type))
      ) {
        let conditionName: string
        let conditionValue: string[]
        const extraMeta: Record<string, unknown> = {}
        if (r.type && SPECIALIZED_TEXT_RULE_TYPES.has(r.type)) {
          const canonicalType = (r.type === 'notContains' || r.type === 'notContainsText')
            ? 'notContainsText'
            : r.type
          const operator = r.operator || (canonicalType === 'notContainsText' ? 'notContains' : canonicalType)
          const rawFormula = r.formulae?.[0] !== undefined ? String(r.formulae[0]) : undefined
          const topLeftCell = firstCellFromRef(entry.ref ?? '')
          const formula = rawFormula
            ?? (typeof r.text === 'string' ? synthesizeTextRuleFormula(canonicalType, r.text, topLeftCell) : undefined)
          if (!formula) continue
          conditionName = 'formula'
          conditionValue = [formula]
          extraMeta._xlsxRuleType = canonicalType
          extraMeta._xlsxOperator = operator
          const resolvedText = typeof r.text === 'string'
            ? r.text
            : extractSpecializedTextFromFormula(canonicalType, formula)
          if (resolvedText !== undefined) {
            extraMeta._xlsxText = resolvedText
          }
        } else if (r.type === 'containsText') {
          const rawFormula = r.formulae?.[0] !== undefined ? String(r.formulae[0]) : undefined
          if (r.operator && r.operator !== 'containsText') {
            const topLeftCell = firstCellFromRef(entry.ref ?? '')
            const formula = rawFormula ?? synthesizeBlankOrErrorFormula(r.operator, topLeftCell)
            if (!formula) continue
            conditionName = 'formula'
            conditionValue = [formula]
            extraMeta._xlsxRuleType = 'containsText'
            extraMeta._xlsxOperator = r.operator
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
          ...extraMeta,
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
          // OOXML colorScale lists [min, ..., max], whereas Fortune Sheet's
          // getComputeMap() binds format[0] to max and the last entry to min.
          const fortuneColors = [...colors].reverse()
          const preservedCfvo = sanitizeCfvoList(r.cfvo)
          result.push({
            type: 'colorGradation',
            cellrange,
            format: fortuneColors,
            ...(preservedCfvo && preservedCfvo.length === colors.length
              ? { _xlsxCfvo: preservedCfvo }
              : {}),
          })
        }
      } else if (r.type === 'dataBar') {
        const rawBarColor = Array.isArray(r.color) ? r.color[0] : r.color
        const barColor = resolveExcelColor(rawBarColor, themeColors) ?? '#638EC6'
        const preservedCfvo = sanitizeCfvoList(r.cfvo)
        const overrideKey = entry.ref && typeof r.priority === 'number'
          ? `${entry.ref}#${r.priority}`
          : undefined
        const showValue = typeof r.showValue === 'boolean'
          ? r.showValue
          : (overrideKey && rawDataBarShowValueOverrides?.has(overrideKey)
              ? rawDataBarShowValueOverrides.get(overrideKey)
              : (entry.ref && rawDataBarShowValueOverrides?.has(entry.ref)
                  ? rawDataBarShowValueOverrides.get(entry.ref)
                  : undefined))
        result.push({
          type: 'dataBar',
          cellrange,
          format: [hexToRgbCss(barColor)],
          ...(typeof r.gradient === 'boolean' ? { _xlsxGradient: r.gradient } : {}),
          ...(typeof showValue === 'boolean' ? { _xlsxShowValue: showValue } : {}),
          ...(preservedCfvo && preservedCfvo.length >= 2 ? { _xlsxCfvo: preservedCfvo } : {}),
        })
      } else if (r.type === 'iconSet') {
        const iconSet = typeof r.iconSet === 'string' && r.iconSet ? r.iconSet : '3TrafficLights'
        const preservedCfvo = sanitizeCfvoList(r.cfvo) ?? defaultIconSetCfvo(iconSet)
        result.push({
          type: 'icons',
          cellrange,
          format: [],
          _xlsxIconSet: iconSet,
          _xlsxCfvo: preservedCfvo,
          ...(typeof r.reverse === 'boolean' ? { _xlsxReverse: r.reverse } : {}),
          ...(typeof r.showValue === 'boolean' ? { _xlsxShowValue: r.showValue } : {}),
        })
      } else if (r.type === 'timePeriod') {
        const timePeriod = typeof r.timePeriod === 'string' && r.timePeriod ? r.timePeriod : undefined
        const rawFormula = r.formulae?.[0] !== undefined ? String(r.formulae[0]) : undefined
        if (!timePeriod && !rawFormula) continue
        result.push({
          type: 'default',
          conditionName: 'formula',
          conditionValue: rawFormula ? [rawFormula] : [],
          cellrange,
          format: toFortuneCfFormat(r.style, themeColors),
          ...(timePeriod ? { _xlsxTimePeriod: timePeriod } : {}),
        })
      }
    }
  }
  return result.length > 0
    ? (result as unknown as NonNullable<Sheet['luckysheet_conditionformat_save']>)
    : undefined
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

/** Build the dxf style (font/fill/border) attached to a generic rule. */
function fortuneCfFormatToExcelStyle(format: unknown): Partial<ExcelJS.Style> {
  const f = (format && typeof format === 'object' ? format : {}) as {
    textColor?: unknown
    cellColor?: unknown
    _dxfFont?: PreservedDxfFont
    _dxfBorder?: PreservedDxfBorder
  }
  const textColor = extractCfColor(f.textColor)
  const cellColor = extractCfColor(f.cellColor)

  const font: Partial<ExcelJS.Font> = {}
  if (textColor) font.color = { argb: `FF${textColor}` }
  if (f._dxfFont && typeof f._dxfFont === 'object') {
    if (typeof f._dxfFont.bold === 'boolean') font.bold = f._dxfFont.bold
    if (typeof f._dxfFont.italic === 'boolean') font.italic = f._dxfFont.italic
    if (f._dxfFont.underline !== undefined) {
      font.underline = f._dxfFont.underline as ExcelJS.Font['underline']
    }
    if (typeof f._dxfFont.strike === 'boolean') font.strike = f._dxfFont.strike
  }

  let border: Partial<ExcelJS.Borders> | undefined
  if (f._dxfBorder && typeof f._dxfBorder === 'object') {
    const builtBorder: Partial<ExcelJS.Borders> = {}
    for (const edge of BORDER_EDGES) {
      const rawEdge = f._dxfBorder[edge]
      if (!rawEdge || typeof rawEdge !== 'object') continue
      const excelEdge: Partial<ExcelJS.Border> = {}
      if (typeof rawEdge.style === 'string' && rawEdge.style) {
        excelEdge.style = rawEdge.style as ExcelJS.BorderStyle
      }
      const rgb = typeof rawEdge.color === 'string' ? normalizeRgb(rawEdge.color) : undefined
      if (rgb) {
        excelEdge.color = { argb: `FF${rgb}` }
      }
      if (excelEdge.style || excelEdge.color) {
        builtBorder[edge] = excelEdge
      }
    }
    if (Object.keys(builtBorder).length > 0) {
      border = builtBorder
    }
  }

  return {
    font: Object.keys(font).length > 0 ? font : undefined,
    fill: cellColor
      ? {
          type: 'pattern',
          pattern: 'solid',
          fgColor: { argb: `FF${cellColor}` },
          bgColor: { argb: `FF${cellColor}` },
        }
      : undefined,
    ...(border ? { border } : {}),
  }
}

type ExportedCfEntry = {
  type?: string
  conditionName?: string
  conditionValue?: unknown[]
  cellrange?: unknown[]
  format?: unknown
  _xlsxCfvo?: CfvoEntry[]
  _xlsxGradient?: boolean
  _xlsxShowValue?: boolean
  _xlsxIconSet?: string
  _xlsxReverse?: boolean
  _xlsxTimePeriod?: string
  _xlsxRuleType?: string
  _xlsxOperator?: string
  _xlsxText?: string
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
      const gradient = typeof entry._xlsxGradient === 'boolean' ? entry._xlsxGradient : true
      const preservedCfvo = sanitizeCfvoList(entry._xlsxCfvo)
      const cfvo = preservedCfvo && preservedCfvo.length >= 2
        ? preservedCfvo
        : [{ type: 'min' }, { type: 'max' }]
      // ExcelJS's dataBar rule type omits the bar color; the writer needs
      // explicit cfvo endpoints plus the color to render the bar.
      const rule = {
        type: 'dataBar',
        priority,
        gradient,
        ...(typeof entry._xlsxShowValue === 'boolean' ? { showValue: entry._xlsxShowValue } : {}),
        cfvo,
        color: { argb: `FF${color}` },
      } as unknown as ExcelJS.ConditionalFormattingRule
      worksheet.addConditionalFormatting({ ref, rules: [rule] })
    } else if (entry.type === 'colorGradation') {
      const formatColors = Array.isArray(entry.format) ? entry.format : []
      const fortuneColors = formatColors
        .map((value: unknown) => normalizeRgb(String(value)))
        .filter((value: string | undefined): value is string => Boolean(value))
        .map((value: string) => ({ argb: `FF${value}` }))
      if (fortuneColors.length < 2) continue
      // Reverse Fortune Sheet [max, ..., min] back to OOXML [min, ..., max].
      const ooxmlColors = [...fortuneColors].reverse()
      const preservedCfvo = sanitizeCfvoList(entry._xlsxCfvo)
      const cfvo = (preservedCfvo && preservedCfvo.length === ooxmlColors.length
        ? preservedCfvo
        : defaultColorScaleCfvo(ooxmlColors.length)) as ExcelJS.Cvfo[]
      worksheet.addConditionalFormatting({
        ref,
        rules: [{
          type: 'colorScale',
          priority,
          cfvo,
          color: ooxmlColors,
        }],
      })
    } else if (entry.type === 'icons') {
      const iconSet = typeof entry._xlsxIconSet === 'string' && entry._xlsxIconSet
        ? entry._xlsxIconSet
        : '3Arrows'
      const cfvo = sanitizeCfvoList(entry._xlsxCfvo) ?? defaultIconSetCfvo(iconSet)
      const rule = {
        type: 'iconSet',
        priority,
        iconSet,
        cfvo,
        ...(typeof entry._xlsxReverse === 'boolean' ? { reverse: entry._xlsxReverse } : {}),
        ...(typeof entry._xlsxShowValue === 'boolean' ? { showValue: entry._xlsxShowValue } : {}),
      } as unknown as ExcelJS.ConditionalFormattingRule
      worksheet.addConditionalFormatting({ ref, rules: [rule] })
    } else {
      const conditionName = String(entry.conditionName ?? '')
      const style = fortuneCfFormatToExcelStyle(entry.format)
      let rule: ExcelJS.ConditionalFormattingRule
      if (typeof entry._xlsxTimePeriod === 'string' && entry._xlsxTimePeriod) {
        const rawFormula = entry.conditionValue?.[0] !== undefined
          ? stripLeadingEquals(String(entry.conditionValue[0]))
          : ''
        rule = {
          type: 'timePeriod',
          timePeriod: entry._xlsxTimePeriod,
          priority,
          ...(rawFormula ? { formulae: [rawFormula] } : {}),
          style,
        } as unknown as ExcelJS.ConditionalFormattingRule
      } else if (conditionName === 'occurrenceDate') {
        const rawDate = String(entry.conditionValue?.[0] ?? '').trim()
        if (!rawDate) continue
        if (TIME_PERIOD_TOKENS.has(rawDate)) {
          rule = {
            type: 'timePeriod',
            timePeriod: rawDate,
            priority,
            style,
          } as unknown as ExcelJS.ConditionalFormattingRule
        } else {
          const formula = occurrenceDateValueToFormula(rawDate, firstCellFromRef(ref))
          if (!formula) continue
          rule = {
            type: 'expression',
            priority,
            formulae: [formula],
            style,
          } as unknown as ExcelJS.ConditionalFormattingRule
        }
      } else if (
        entry._xlsxRuleType === 'notContainsText'
        || entry._xlsxRuleType === 'beginsWith'
        || entry._xlsxRuleType === 'endsWith'
      ) {
        const formula = stripLeadingEquals(String(entry.conditionValue?.[0] ?? ''))
        if (!formula) continue
        const operator = entry._xlsxOperator
          || (entry._xlsxRuleType === 'notContainsText' ? 'notContains' : entry._xlsxRuleType)
        rule = {
          type: entry._xlsxRuleType,
          operator,
          ...(typeof entry._xlsxText === 'string' ? { text: entry._xlsxText } : {}),
          priority,
          formulae: [formula],
          style,
        } as unknown as ExcelJS.ConditionalFormattingRule
      } else if (
        entry._xlsxRuleType === 'containsText'
        && typeof entry._xlsxOperator === 'string'
        && entry._xlsxOperator !== 'containsText'
      ) {
        const formula = stripLeadingEquals(String(entry.conditionValue?.[0] ?? ''))
        if (!formula) continue
        rule = {
          type: 'containsText',
          operator: entry._xlsxOperator,
          priority,
          formulae: [formula],
          style,
        } as unknown as ExcelJS.ConditionalFormattingRule
      } else if (conditionName === 'textContains') {
        const rawValue = String(entry.conditionValue?.[0] ?? '')
        const text = extractSearchFormulaText(rawValue) ?? rawValue
        const escapedText = text.replace(/"/g, '""')
        const topLeftCell = firstCellFromRef(ref)
        // The ContainsText type drops `formulae`; exceljs writes it anyway,
        // and omits the `text` attribute on `<cfRule>`, so emit a valid OOXML
        // `NOT(ISERROR(SEARCH("...",topLeft)))` formula with escaped quotes.
        rule = {
          type: 'containsText',
          operator: 'containsText',
          priority,
          text,
          formulae: [`NOT(ISERROR(SEARCH("${escapedText}",${topLeftCell})))`],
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
        const formula = stripLeadingEquals(String(entry.conditionValue?.[0] ?? ''))
        if (!formula) continue
        rule = {
          type: 'expression',
          priority,
          formulae: [formula],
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
    priority?: number
    dxfId?: number
    operator?: string
    text?: string
    formulae?: unknown[]
    showValue?: boolean
  }>
}

type PendingCfPatch =
  | {
      kind: 'emptyCfRule'
      type: 'duplicateValues' | 'uniqueValues' | 'notContainsText' | 'beginsWith' | 'endsWith'
      ref: string
      priority: number
      dxfId?: number
      operator?: string
      text?: string
      formula?: string
    }
  | {
      kind: 'dataBarShowValue'
      ref: string
      priority: number
    }

function parseSimpleXmlAttributes(rawAttrs: string): Record<string, string> {
  const attrs: Record<string, string> = {}
  const re = /([A-Za-z_][\w:.-]*)\s*=\s*"([^"]*)"/g
  let match: RegExpExecArray | null
  while ((match = re.exec(rawAttrs)) !== null) {
    attrs[match[1]] = match[2]
  }
  return attrs
}

function normalizeRelTargetPath(target: string): string {
  const cleaned = target.replace(/^\/+/, '')
  return cleaned.startsWith('xl/') ? cleaned : `xl/${cleaned}`
}

/**
 * ExcelJS 4.4.0's `DatabarXform.createNewModel()` ignores `showValue="0"` on
 * `<dataBar>` when reading an XLSX file. Extract `showValue="0"` flags from raw
 * worksheet XML so round-trip preserves `showValue: false`.
 */
export async function extractRawWorksheetCfDataBarShowValue(
  buffer: ArrayBuffer,
): Promise<Map<number, Map<string, boolean>> | undefined> {
  const { default: JSZip } = await import('jszip')
  let zip: Awaited<ReturnType<typeof JSZip.loadAsync>>
  try {
    zip = await JSZip.loadAsync(buffer)
  } catch {
    return undefined
  }

  const sheetPaths: string[] = []
  const workbookXml = await zip.file('xl/workbook.xml')?.async('string')
  const relsXml = await zip.file('xl/_rels/workbook.xml.rels')?.async('string')
  if (workbookXml && relsXml) {
    const relTargets = new Map<string, string>()
    const relRe = /<Relationship\b([^>]*?)\/?>/g
    let relMatch: RegExpExecArray | null
    while ((relMatch = relRe.exec(relsXml)) !== null) {
      const attrs = parseSimpleXmlAttributes(relMatch[1])
      if (attrs.Id && attrs.Target) {
        relTargets.set(attrs.Id, normalizeRelTargetPath(attrs.Target))
      }
    }
    const sheetRe = /<sheet\b([^>]*?)\/?>/g
    let sheetMatch: RegExpExecArray | null
    while ((sheetMatch = sheetRe.exec(workbookXml)) !== null) {
      const attrs = parseSimpleXmlAttributes(sheetMatch[1])
      const relId = attrs['r:id'] ?? attrs.id
      const target = relId ? relTargets.get(relId) : undefined
      if (target) sheetPaths.push(target)
    }
  }

  const overridesBySheet = new Map<number, Map<string, boolean>>()
  for (let index = 0; index < sheetPaths.length; index += 1) {
    const file = zip.file(sheetPaths[index]) ?? zip.file(`xl/worksheets/sheet${index + 1}.xml`)
    if (!file) continue
    const xml = await file.async('string')
    if (!xml.includes('<dataBar') || !xml.includes('showValue')) continue

    const sheetOverrides = new Map<string, boolean>()
    const cfBlockRe = /<conditionalFormatting\b([^>]*)>([\s\S]*?)<\/conditionalFormatting>/g
    let cfMatch: RegExpExecArray | null
    while ((cfMatch = cfBlockRe.exec(xml)) !== null) {
      const cfAttrs = parseSimpleXmlAttributes(cfMatch[1])
      const sqref = cfAttrs.sqref
      if (!sqref) continue
      const ruleRe = /<cfRule\b([^>]*)>([\s\S]*?)<\/cfRule>/g
      let ruleMatch: RegExpExecArray | null
      while ((ruleMatch = ruleRe.exec(cfMatch[2])) !== null) {
        const ruleAttrs = parseSimpleXmlAttributes(ruleMatch[1])
        if (ruleAttrs.type !== 'dataBar') continue
        const dataBarTagMatch = /<dataBar\b([^>]*)>/.exec(ruleMatch[2])
        if (!dataBarTagMatch) continue
        const dbAttrs = parseSimpleXmlAttributes(dataBarTagMatch[1])
        if (dbAttrs.showValue === '0' || dbAttrs.showValue === 'false') {
          if (ruleAttrs.priority) {
            sheetOverrides.set(`${sqref}#${ruleAttrs.priority}`, false)
          }
          sheetOverrides.set(sqref, false)
        }
      }
    }
    if (sheetOverrides.size > 0) {
      overridesBySheet.set(index, sheetOverrides)
    }
  }
  return overridesBySheet.size > 0 ? overridesBySheet : undefined
}

/**
 * ExcelJS 4.4.0 allocates `dxfId` for `duplicateValues`, `uniqueValues`,
 * `notContainsText`, `beginsWith`, and `endsWith` rules in `prepare()` and
 * writes `<conditionalFormatting sqref="..."/>`, but omits those rule types
 * from `CfRuleXform.render()`. In addition, `DatabarXform.render()` omits
 * `showValue="0"` on `<dataBar>`. Patch those elements when present so
 * exported workbooks serialize valid OOXML.
 */
export async function patchDuplicateValueRulesInXlsxBuffer(
  workbook: ExcelJS.Workbook,
  buffer: ArrayBuffer,
): Promise<ArrayBuffer> {
  const pendingBySheetPath = new Map<string, PendingCfPatch[]>()
  for (const worksheet of workbook.worksheets) {
    const entries = (worksheet as unknown as {
      conditionalFormattings?: ExcelJsRuntimeCfEntry[]
    }).conditionalFormattings
    if (!entries || entries.length === 0) continue
    const patches: PendingCfPatch[] = []
    for (const entry of entries) {
      if (!entry.ref || !entry.rules) continue
      for (const rule of entry.rules) {
        if (
          rule.type === 'duplicateValues'
          || rule.type === 'uniqueValues'
          || rule.type === 'notContainsText'
          || rule.type === 'beginsWith'
          || rule.type === 'endsWith'
        ) {
          patches.push({
            kind: 'emptyCfRule',
            type: rule.type,
            ref: entry.ref,
            priority: typeof rule.priority === 'number' ? rule.priority : 1,
            dxfId: typeof rule.dxfId === 'number' ? rule.dxfId : undefined,
            operator: typeof rule.operator === 'string' ? rule.operator : undefined,
            text: typeof rule.text === 'string' ? rule.text : undefined,
            formula: rule.formulae?.[0] !== undefined ? String(rule.formulae[0]) : undefined,
          })
        } else if (rule.type === 'dataBar' && rule.showValue === false) {
          patches.push({
            kind: 'dataBarShowValue',
            ref: entry.ref,
            priority: typeof rule.priority === 'number' ? rule.priority : 1,
          })
        }
      }
    }
    if (patches.length > 0) {
      pendingBySheetPath.set(`xl/worksheets/sheet${worksheet.id}.xml`, patches)
    }
  }
  if (pendingBySheetPath.size === 0) return buffer

  const { default: JSZip } = await import('jszip')
  const zip = await JSZip.loadAsync(buffer)
  let modified = false
  for (const [sheetPath, patches] of pendingBySheetPath) {
    const file = zip.file(sheetPath)
    if (!file) continue
    let xml = await file.async('string')
    let sheetModified = false
    for (const patch of patches) {
      if (patch.kind === 'emptyCfRule') {
        const dxfAttr = patch.dxfId !== undefined ? ` dxfId="${patch.dxfId}"` : ''
        const opAttr = patch.operator ? ` operator="${escapeXmlAttr(patch.operator)}"` : ''
        const textAttr = patch.text !== undefined ? ` text="${escapeXmlAttr(patch.text)}"` : ''
        const emptyTag = `<conditionalFormatting sqref="${patch.ref}"/>`
        const fullTag = patch.formula !== undefined
          ? `<conditionalFormatting sqref="${patch.ref}"><cfRule type="${patch.type}"${dxfAttr} priority="${patch.priority}"${opAttr}${textAttr}><formula>${escapeXmlText(patch.formula)}</formula></cfRule></conditionalFormatting>`
          : `<conditionalFormatting sqref="${patch.ref}"><cfRule type="${patch.type}"${dxfAttr} priority="${patch.priority}"/></conditionalFormatting>`
        if (xml.includes(emptyTag)) {
          xml = xml.replace(emptyTag, fullTag)
          sheetModified = true
        }
      } else if (patch.kind === 'dataBarShowValue') {
        const target = `<cfRule type="dataBar" priority="${patch.priority}"><dataBar>`
        const replacement = `<cfRule type="dataBar" priority="${patch.priority}"><dataBar showValue="0">`
        if (xml.includes(target)) {
          xml = xml.replace(target, replacement)
          sheetModified = true
        }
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
