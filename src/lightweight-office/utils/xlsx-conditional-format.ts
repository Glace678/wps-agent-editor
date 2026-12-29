import ExcelJS from 'exceljs'
import type { CellIsOperators } from 'exceljs'
import type { Sheet } from '@fortune-sheet/core'
import { normalizeRgb, resolveExcelColor, type ExtendedExcelColor } from './xlsx-cell-formats'
import {
  extractWorkbookWorksheetPaths,
  indexToColumnLetters,
  parseCellAddress,
  validCellCoord,
  type CellAddressRange,
} from './xlsx-coordinates'
import { parseXmlAttributes, unescapeXmlText } from './xlsx-xml'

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
    underline?: boolean | string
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

type PreservedDxfDiagonalBorder = PreservedDxfBorderEdge & {
  up?: boolean
  down?: boolean
}

type PreservedDxfBorder = {
  top?: PreservedDxfBorderEdge
  bottom?: PreservedDxfBorderEdge
  left?: PreservedDxfBorderEdge
  right?: PreservedDxfBorderEdge
  diagonal?: PreservedDxfDiagonalBorder
}

type FortuneCfFormat = {
  textColor: string | null
  cellColor: string | null
  _dxfFont?: PreservedDxfFont
  _dxfBorder?: PreservedDxfBorder
  _dxfNumFmt?: string
}

function extractDxfNumFmt(numFmt: DxfStyleShape['numFmt']): string | undefined {
  if (typeof numFmt === 'string' && numFmt.length > 0) {
    return numFmt
  }
  if (numFmt && typeof numFmt === 'object' && typeof numFmt.formatCode === 'string' && numFmt.formatCode.length > 0) {
    return numFmt.formatCode
  }
  return undefined
}

type CfvoEntry = {
  type: string
  value?: number | string
  gte?: boolean
}

type PreservedX14Metadata = {
  type: string
  operator?: string
  id?: string
  rawDxfXml?: string
  extraAttrs?: Record<string, string>
  extraChildrenXml?: string
}

export type RawCfRuleMetadata = {
  sqref: string
  type: string
  priority?: number
  stopIfTrue?: boolean
  equalAverage?: boolean
  stdDev?: number
  dataBarShowValue?: boolean
  cfvo?: CfvoEntry[]
}

export type X14CfRuleMetadata = {
  sqref: string
  type: string
  operator?: string
  priority?: number
  stopIfTrue?: boolean
  id?: string
  formulae: string[]
  dxfStyle?: DxfStyleShape
  rawDxfXml?: string
  extraAttrs?: Record<string, string>
  extraChildrenXml?: string
}

export type RawWorksheetCfMetadata = {
  rules: RawCfRuleMetadata[]
  x14Rules: X14CfRuleMetadata[]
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
 * dxf style attached to a CF rule → Fortune format colors + preserved font/border/numFmt metadata.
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
      const edgeOut: PreservedDxfDiagonalBorder = {}
      if (typeof rawEdge.style === 'string' && rawEdge.style) {
        edgeOut.style = rawEdge.style
      }
      const edgeColor = resolveExcelColor(rawEdge.color ?? style.border.color, themeColors)
      if (edgeColor) {
        edgeOut.color = edgeColor
      }
      if (edge === 'diagonal') {
        const diagRaw = rawEdge as DxfDiagonalBorderShape
        if (typeof diagRaw.up === 'boolean') {
          edgeOut.up = diagRaw.up
        }
        if (typeof diagRaw.down === 'boolean') {
          edgeOut.down = diagRaw.down
        }
      }
      if (Object.keys(edgeOut).length > 0) {
        dxfBorder[edge] = edgeOut
      }
    }
    if (Object.keys(dxfBorder).length > 0) {
      result._dxfBorder = dxfBorder
    }
  }

  const numFmt = extractDxfNumFmt(style?.numFmt)
  if (numFmt) {
    result._dxfNumFmt = numFmt
  }

  return result
}

function stripLeadingEquals(raw: string): string {
  const trimmed = raw.trim()
  return trimmed.startsWith('=') ? trimmed.slice(1).trim() : trimmed
}

function sanitizeCfvoList(raw: unknown): CfvoEntry[] | undefined {
  if (!Array.isArray(raw) || raw.length === 0) {
    return undefined
  }
  const out: CfvoEntry[] = []
  for (const item of raw) {
    if (!item || typeof item !== 'object') {
      return undefined
    }
    const entry = item as { type?: unknown; value?: unknown; gte?: unknown }
    if (typeof entry.type !== 'string' || !entry.type) {
      return undefined
    }
    const cfvo: CfvoEntry = { type: entry.type }
    if (entry.type === 'formula') {
      if (typeof entry.value === 'string') {
        const trimmed = entry.value.trim()
        if (trimmed.length > 0) {
          cfvo.value = trimmed
        }
      } else if (typeof entry.value === 'number' && Number.isFinite(entry.value)) {
        cfvo.value = String(entry.value)
      }
    } else if (entry.value !== undefined && entry.value !== null && entry.value !== '') {
      const num = typeof entry.value === 'number' ? entry.value : Number(entry.value)
      if (Number.isFinite(num)) {
        cfvo.value = num
      }
    }
    if (typeof entry.gte === 'boolean') {
      cfvo.gte = entry.gte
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

function parseXmlBoolAttr(raw: string | undefined): boolean | undefined {
  if (raw === undefined) {
    return undefined
  }
  const normalized = raw.trim().toLowerCase()
  if (normalized === '1' || normalized === 'true') {
    return true
  }
  if (normalized === '0' || normalized === 'false') {
    return false
  }
  return undefined
}

function parsePositiveIntAttr(raw: string | undefined): number | undefined {
  if (raw === undefined || raw.trim() === '') {
    return undefined
  }
  const parsed = Number(raw)
  if (!Number.isInteger(parsed) || parsed < 1) {
    return undefined
  }
  return parsed
}

function parseNonNegativeIntAttr(raw: string | undefined): number | undefined {
  if (raw === undefined || raw.trim() === '') {
    return undefined
  }
  const parsed = Number(raw)
  if (!Number.isInteger(parsed) || parsed < 0) {
    return undefined
  }
  return parsed
}

function parseRawExcelColor(attrs: Record<string, string>): ExtendedExcelColor | undefined {
  if (attrs.rgb) {
    return { argb: attrs.rgb }
  }
  if (attrs.theme !== undefined) {
    const theme = Number(attrs.theme)
    if (Number.isFinite(theme)) {
      const tint = attrs.tint !== undefined ? Number(attrs.tint) : undefined
      if (tint !== undefined && Number.isFinite(tint)) {
        return { theme, tint }
      }
      return { theme }
    }
  }
  if (attrs.indexed !== undefined) {
    const indexed = Number(attrs.indexed)
    if (Number.isFinite(indexed)) {
      return { indexed }
    }
  }
  return undefined
}

function parseXmlBoolFlagTag(xml: string, tagName: string): boolean | undefined {
  const re = new RegExp(`<${tagName}\\b([^>]*?)\\/?>`)
  const match = re.exec(xml)
  if (!match) {
    return undefined
  }
  const attrs = parseXmlAttributes(match[1])
  if (attrs.val === undefined) {
    return true
  }
  return parseXmlBoolAttr(attrs.val) ?? true
}

function parseRawDxfStyle(dxfInnerXml: string): DxfStyleShape | undefined {
  const style: DxfStyleShape = {}

  const fontMatch = /<font\b[^>]*>([\s\S]*?)<\/font>/.exec(dxfInnerXml)
  if (fontMatch) {
    const fontBody = fontMatch[1]
    const font: NonNullable<DxfStyleShape['font']> = {}
    const bold = parseXmlBoolFlagTag(fontBody, 'b')
    if (bold !== undefined) {
      font.bold = bold
    }
    const italic = parseXmlBoolFlagTag(fontBody, 'i')
    if (italic !== undefined) {
      font.italic = italic
    }
    const strike = parseXmlBoolFlagTag(fontBody, 'strike')
    if (strike !== undefined) {
      font.strike = strike
    }
    const underlineMatch = /<u\b([^>]*?)\/?>/.exec(fontBody)
    if (underlineMatch) {
      const uAttrs = parseXmlAttributes(underlineMatch[1])
      if (uAttrs.val === undefined) {
        font.underline = true
      } else if (uAttrs.val === 'none') {
        font.underline = false
      } else {
        font.underline = uAttrs.val
      }
    }
    const colorMatch = /<color\b([^>]*?)\/?>/.exec(fontBody)
    if (colorMatch) {
      const parsedColor = parseRawExcelColor(parseXmlAttributes(colorMatch[1]))
      if (parsedColor) {
        font.color = parsedColor
      }
    }
    if (Object.keys(font).length > 0) {
      style.font = font
    }
  }

  const fillMatch = /<fill\b[^>]*>([\s\S]*?)<\/fill>/.exec(dxfInnerXml)
  if (fillMatch) {
    const fillBody = fillMatch[1]
    const patternMatch = /<patternFill\b([^>]*?)(?:\/>|>([\s\S]*?)<\/patternFill>)/.exec(fillBody)
    if (patternMatch) {
      const pAttrs = parseXmlAttributes(patternMatch[1])
      const pBody = patternMatch[2] ?? ''
      const fill: NonNullable<DxfStyleShape['fill']> = {}
      if (pAttrs.patternType) {
        fill.pattern = pAttrs.patternType
      }
      const fgMatch = /<fgColor\b([^>]*?)\/?>/.exec(pBody)
      if (fgMatch) {
        const fgColor = parseRawExcelColor(parseXmlAttributes(fgMatch[1]))
        if (fgColor) {
          fill.fgColor = fgColor
        }
      }
      const bgMatch = /<bgColor\b([^>]*?)\/?>/.exec(pBody)
      if (bgMatch) {
        const bgColor = parseRawExcelColor(parseXmlAttributes(bgMatch[1]))
        if (bgColor) {
          fill.bgColor = bgColor
        }
      }
      if (Object.keys(fill).length > 0) {
        style.fill = fill
      }
    }
  }

  const borderMatch = /<border\b[^>]*>([\s\S]*?)<\/border>/.exec(dxfInnerXml)
  if (borderMatch) {
    const borderBody = borderMatch[1]
    const border: DxfBorderShape = {}
    for (const edge of BORDER_EDGES) {
      const edgeRe = new RegExp(`<${edge}\\b([^>]*?)(?:\\/>|>([\\s\\S]*?)<\\/${edge}>)`)
      const edgeMatch = edgeRe.exec(borderBody)
      if (!edgeMatch) {
        continue
      }
      const edgeAttrs = parseXmlAttributes(edgeMatch[1])
      const edgeBody = edgeMatch[2] ?? ''
      const edgeShape: DxfBorderEdgeShape = {}
      if (edgeAttrs.style) {
        edgeShape.style = edgeAttrs.style
      }
      const edgeColorMatch = /<color\b([^>]*?)\/?>/.exec(edgeBody)
      if (edgeColorMatch) {
        const edgeColor = parseRawExcelColor(parseXmlAttributes(edgeColorMatch[1]))
        if (edgeColor) {
          edgeShape.color = edgeColor
        }
      }
      if (edgeShape.style || edgeShape.color) {
        border[edge] = edgeShape
      }
    }
    if (Object.keys(border).length > 0) {
      style.border = border
    }
  }

  return Object.keys(style).length > 0 ? style : undefined
}

function extractRawCfvoListFromXml(containerXml: string): CfvoEntry[] | undefined {
  const cfvoRe = /<cfvo\b([^>]*?)\/?>/g
  const rawList: Array<{ type?: string; value?: string; gte?: boolean }> = []
  let cfvoMatch: RegExpExecArray | null
  while ((cfvoMatch = cfvoRe.exec(containerXml)) !== null) {
    const attrs = parseXmlAttributes(cfvoMatch[1])
    if (!attrs.type) {
      continue
    }
    const gte = parseXmlBoolAttr(attrs.gte)
    rawList.push({
      type: attrs.type,
      ...(attrs.val !== undefined ? { value: attrs.val } : {}),
      ...(gte !== undefined ? { gte } : {}),
    })
  }
  return sanitizeCfvoList(rawList)
}

function matchesRawCfRuleType(
  rawType: string,
  excelJsType: string | undefined,
  excelJsOperator: string | undefined,
): boolean {
  if (!excelJsType) {
    return false
  }
  if (rawType === excelJsType) {
    return true
  }
  if (excelJsType === 'containsText' && typeof excelJsOperator === 'string' && rawType === excelJsOperator) {
    return true
  }
  return false
}

function buildFortuneRuleFromX14(
  x14Rule: X14CfRuleMetadata,
  themeColors: string[],
): Record<string, unknown> | undefined {
  const cellrange = addressToCellRange(x14Rule.sqref)
  if (cellrange.length === 0) {
    return undefined
  }
  const format = toFortuneCfFormat(x14Rule.dxfStyle, themeColors)
  let conditionName = 'formula'
  let conditionValue: string[] = x14Rule.formulae.slice(0, 1)

  if (x14Rule.type === 'cellIs') {
    const mapped = CELLIS_OPERATOR_TO_CONDITION[x14Rule.operator ?? '']
    if (mapped) {
      conditionName = mapped
    }
    conditionValue = x14Rule.formulae.slice(0, 2)
  } else if (x14Rule.type === 'duplicateValues' || x14Rule.type === 'uniqueValues') {
    conditionName = 'duplicateValue'
    conditionValue = [x14Rule.type === 'uniqueValues' ? '1' : '0']
  } else if (x14Rule.type === 'aboveAverage') {
    const isBelow = parseXmlBoolAttr(x14Rule.extraAttrs?.aboveAverage) === false
    conditionName = isBelow ? 'belowAverage' : 'aboveAverage'
    conditionValue = [conditionName]
  } else if (x14Rule.type === 'top10') {
    const isBottom = parseXmlBoolAttr(x14Rule.extraAttrs?.bottom) === true
    const isPercent = parseXmlBoolAttr(x14Rule.extraAttrs?.percent) === true
    if (isBottom) {
      conditionName = isPercent ? 'last10_percent' : 'last10'
    } else {
      conditionName = isPercent ? 'top10_percent' : 'top10'
    }
    conditionValue = [String(normalizeTop10Rank(x14Rule.extraAttrs?.rank))]
  }

  const x14Meta: PreservedX14Metadata = {
    type: x14Rule.type,
    ...(x14Rule.operator ? { operator: x14Rule.operator } : {}),
    ...(x14Rule.id ? { id: x14Rule.id } : {}),
    ...(x14Rule.rawDxfXml ? { rawDxfXml: x14Rule.rawDxfXml } : {}),
    ...(x14Rule.extraAttrs && Object.keys(x14Rule.extraAttrs).length > 0
      ? { extraAttrs: x14Rule.extraAttrs }
      : {}),
    ...(x14Rule.extraChildrenXml ? { extraChildrenXml: x14Rule.extraChildrenXml } : {}),
  }

  return {
    type: 'default',
    conditionName,
    conditionValue,
    cellrange,
    format,
    _xlsxX14: x14Meta,
    ...(x14Rule.stopIfTrue === true ? { _xlsxStopIfTrue: true } : {}),
  }
}

/** F2: map common ExcelJS conditional formats to Fortune rules. */
export function collectFortuneConditionalFormats(
  worksheet: ExcelJS.Worksheet,
  themeColors: string[],
  rawCfMetadata?: RawWorksheetCfMetadata,
): Sheet['luckysheet_conditionformat_save'] {
  const entries = (worksheet as unknown as {
    conditionalFormattings?: Array<{ ref?: string; rules?: unknown[] }>
  }).conditionalFormattings
  const rawRules = rawCfMetadata?.rules ?? []
  const rawX14Rules = rawCfMetadata?.x14Rules ?? []
  if ((!entries || entries.length === 0) && rawX14Rules.length === 0) {
    return undefined
  }

  const consumedRawIndices = new Set<number>()
  const consumedX14Indices = new Set<number>()

  const findMatchingRawRule = (
    ref: string | undefined,
    ruleType: string | undefined,
    ruleOperator: string | undefined,
    priority: number | undefined,
  ): RawCfRuleMetadata | undefined => {
    if (!ref || rawRules.length === 0) {
      return undefined
    }
    if (typeof priority === 'number') {
      for (let idx = 0; idx < rawRules.length; idx += 1) {
        if (consumedRawIndices.has(idx)) {
          continue
        }
        const candidate = rawRules[idx]
        if (
          candidate.sqref === ref
          && candidate.priority === priority
          && matchesRawCfRuleType(candidate.type, ruleType, ruleOperator)
        ) {
          consumedRawIndices.add(idx)
          return candidate
        }
      }
    }
    for (let idx = 0; idx < rawRules.length; idx += 1) {
      if (consumedRawIndices.has(idx)) {
        continue
      }
      const candidate = rawRules[idx]
      if (
        candidate.sqref === ref
        && matchesRawCfRuleType(candidate.type, ruleType, ruleOperator)
      ) {
        consumedRawIndices.add(idx)
        return candidate
      }
    }
    return undefined
  }

  const findMatchingX14Rule = (
    ref: string | undefined,
    ruleType: string | undefined,
    x14Id: string | undefined,
    priority: number | undefined,
  ): X14CfRuleMetadata | undefined => {
    if (rawX14Rules.length === 0) {
      return undefined
    }
    if (typeof x14Id === 'string' && x14Id) {
      const normalizedId = x14Id.toUpperCase()
      for (let idx = 0; idx < rawX14Rules.length; idx += 1) {
        if (consumedX14Indices.has(idx)) {
          continue
        }
        const candidate = rawX14Rules[idx]
        if (candidate.id && candidate.id.toUpperCase() === normalizedId) {
          consumedX14Indices.add(idx)
          return candidate
        }
      }
    }
    if (ref && ruleType && ruleType !== 'iconSet' && ruleType !== 'dataBar') {
      for (let idx = 0; idx < rawX14Rules.length; idx += 1) {
        if (consumedX14Indices.has(idx)) {
          continue
        }
        const candidate = rawX14Rules[idx]
        if (
          candidate.sqref === ref
          && candidate.type === ruleType
          && (priority === undefined || candidate.priority === priority)
        ) {
          consumedX14Indices.add(idx)
          return candidate
        }
      }
    }
    return undefined
  }

  const result: Array<Record<string, unknown>> = []
  const rulePriorities: Array<number | undefined> = []

  const pushRule = (ruleObj: Record<string, unknown>, rawPriority: number | undefined): void => {
    result.push(ruleObj)
    if (typeof rawPriority === 'number' && Number.isInteger(rawPriority) && rawPriority >= 1) {
      rulePriorities.push(rawPriority)
    } else {
      rulePriorities.push(undefined)
    }
  }

  for (const entry of entries ?? []) {
    const cellrange = entry.ref ? addressToCellRange(entry.ref) : []
    if (cellrange.length === 0) {
      continue
    }
    for (const rule of entry.rules ?? []) {
      const r = rule as {
        type?: string
        operator?: string
        priority?: number
        x14Id?: string
        formulae?: unknown[]
        text?: string
        timePeriod?: string
        rank?: number
        percent?: boolean
        bottom?: boolean
        aboveAverage?: boolean
        above?: boolean
        gradient?: boolean
        showValue?: boolean
        reverse?: boolean
        custom?: boolean
        iconSet?: string
        style?: DxfStyleShape
        color?: ExtendedExcelColor | Array<ExtendedExcelColor>
        cfvo?: Array<{ type?: string; value?: number | string; gte?: boolean }>
      }

      if (r.type !== 'iconSet' && r.type !== 'dataBar' && r.x14Id !== undefined) {
        const matchedX14 = findMatchingX14Rule(entry.ref, r.type, r.x14Id, r.priority)
        if (matchedX14) {
          const builtX14 = buildFortuneRuleFromX14(matchedX14, themeColors)
          if (builtX14) {
            pushRule(builtX14, matchedX14.priority ?? r.priority)
          }
          continue
        }
      }

      const rawMeta = findMatchingRawRule(entry.ref, r.type, r.operator, r.priority)
      const effectivePriority = rawMeta?.priority ?? r.priority
      const stopIfTrueMeta = rawMeta?.stopIfTrue === true ? { _xlsxStopIfTrue: true } : {}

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
          if (!formula) {
            continue
          }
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
            if (!formula) {
              continue
            }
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
          if (!mapped) {
            continue
          }
          conditionName = mapped
          conditionValue = (r.formulae ?? []).slice(0, 2).map((value) => String(value))
        }
        pushRule({
          type: 'default',
          conditionName,
          conditionValue,
          cellrange,
          format: toFortuneCfFormat(r.style, themeColors),
          ...extraMeta,
          ...stopIfTrueMeta,
        }, effectivePriority)
      } else if (r.type === 'duplicateValues' || r.type === 'uniqueValues') {
        pushRule({
          type: 'default',
          conditionName: 'duplicateValue',
          conditionValue: [r.type === 'uniqueValues' ? '1' : '0'],
          cellrange,
          format: toFortuneCfFormat(r.style, themeColors),
          ...stopIfTrueMeta,
        }, effectivePriority)
      } else if (r.type === 'top10') {
        const isBottom = Boolean(r.bottom)
        const isPercent = Boolean(r.percent)
        let conditionName: string
        if (isBottom) {
          conditionName = isPercent ? 'last10_percent' : 'last10'
        } else {
          conditionName = isPercent ? 'top10_percent' : 'top10'
        }
        pushRule({
          type: 'default',
          conditionName,
          conditionValue: [String(normalizeTop10Rank(r.rank))],
          cellrange,
          format: toFortuneCfFormat(r.style, themeColors),
          ...stopIfTrueMeta,
        }, effectivePriority)
      } else if (r.type === 'aboveAverage') {
        const isBelow = r.aboveAverage === false || r.above === false
        const conditionName = isBelow ? 'belowAverage' : 'aboveAverage'
        pushRule({
          type: 'default',
          conditionName,
          conditionValue: [conditionName],
          cellrange,
          format: toFortuneCfFormat(r.style, themeColors),
          ...(rawMeta?.equalAverage === true ? { _xlsxEqualAverage: true } : {}),
          ...(typeof rawMeta?.stdDev === 'number' ? { _xlsxStdDev: rawMeta.stdDev } : {}),
          ...stopIfTrueMeta,
        }, effectivePriority)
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
          const preservedCfvo = rawMeta?.cfvo ?? sanitizeCfvoList(r.cfvo)
          pushRule({
            type: 'colorGradation',
            cellrange,
            format: fortuneColors,
            ...(preservedCfvo && preservedCfvo.length === colors.length
              ? { _xlsxCfvo: preservedCfvo }
              : {}),
            ...stopIfTrueMeta,
          }, effectivePriority)
        }
      } else if (r.type === 'dataBar') {
        const rawBarColor = Array.isArray(r.color) ? r.color[0] : r.color
        const barColor = resolveExcelColor(rawBarColor, themeColors) ?? '#638EC6'
        const preservedCfvo = rawMeta?.cfvo ?? sanitizeCfvoList(r.cfvo)
        const showValue = typeof r.showValue === 'boolean'
          ? r.showValue
          : rawMeta?.dataBarShowValue
        pushRule({
          type: 'dataBar',
          cellrange,
          format: [hexToRgbCss(barColor)],
          ...(typeof r.gradient === 'boolean' ? { _xlsxGradient: r.gradient } : {}),
          ...(typeof showValue === 'boolean' ? { _xlsxShowValue: showValue } : {}),
          ...(preservedCfvo && preservedCfvo.length >= 2 ? { _xlsxCfvo: preservedCfvo } : {}),
          ...stopIfTrueMeta,
        }, effectivePriority)
      } else if (r.type === 'iconSet') {
        const iconSet = typeof r.iconSet === 'string' && r.iconSet ? r.iconSet : '3TrafficLights'
        const preservedCfvo = rawMeta?.cfvo ?? sanitizeCfvoList(r.cfvo) ?? defaultIconSetCfvo(iconSet)
        pushRule({
          type: 'icons',
          cellrange,
          format: [],
          _xlsxIconSet: iconSet,
          _xlsxCfvo: preservedCfvo,
          ...(typeof r.reverse === 'boolean' ? { _xlsxReverse: r.reverse } : {}),
          ...(typeof r.showValue === 'boolean' ? { _xlsxShowValue: r.showValue } : {}),
          ...(typeof r.custom === 'boolean' ? { _xlsxCustom: r.custom } : {}),
          ...stopIfTrueMeta,
        }, effectivePriority)
      } else if (r.type === 'timePeriod') {
        const timePeriod = typeof r.timePeriod === 'string' && r.timePeriod ? r.timePeriod : undefined
        const rawFormula = r.formulae?.[0] !== undefined ? String(r.formulae[0]) : undefined
        if (!timePeriod && !rawFormula) {
          continue
        }
        pushRule({
          type: 'default',
          conditionName: 'formula',
          conditionValue: rawFormula ? [rawFormula] : [],
          cellrange,
          format: toFortuneCfFormat(r.style, themeColors),
          ...(timePeriod ? { _xlsxTimePeriod: timePeriod } : {}),
          ...stopIfTrueMeta,
        }, effectivePriority)
      }
    }
  }

  for (let idx = 0; idx < rawX14Rules.length; idx += 1) {
    if (consumedX14Indices.has(idx)) {
      continue
    }
    const x14Rule = rawX14Rules[idx]
    const built = buildFortuneRuleFromX14(x14Rule, themeColors)
    if (built) {
      pushRule(built, x14Rule.priority)
    }
  }

  const hasNonSequentialPriorities = rulePriorities.some(
    (priorityValue, index) => typeof priorityValue === 'number' && priorityValue !== index + 1,
  )
  if (hasNonSequentialPriorities) {
    for (let idx = 0; idx < result.length; idx += 1) {
      const priorityValue = rulePriorities[idx]
      if (typeof priorityValue === 'number') {
        result[idx]._xlsxPriority = priorityValue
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

/** Build the dxf style (font/fill/border/numFmt) attached to a generic rule. */
function fortuneCfFormatToExcelStyle(format: unknown): Partial<ExcelJS.Style> {
  const f = (format && typeof format === 'object' ? format : {}) as {
    textColor?: unknown
    cellColor?: unknown
    _dxfFont?: PreservedDxfFont
    _dxfBorder?: PreservedDxfBorder
    _dxfNumFmt?: unknown
    bold?: unknown
    italic?: unknown
    underline?: unknown
    strike?: unknown
    border?: PreservedDxfBorder
    numFmt?: unknown
  }
  const textColor = extractCfColor(f.textColor)
  const cellColor = extractCfColor(f.cellColor)

  const font: Partial<ExcelJS.Font> = {}
  if (textColor) {
    font.color = { argb: `FF${textColor}` }
  }
  const fontMeta = f._dxfFont && typeof f._dxfFont === 'object' ? f._dxfFont : undefined
  if (typeof fontMeta?.bold === 'boolean') {
    font.bold = fontMeta.bold
  } else if (typeof f.bold === 'boolean') {
    font.bold = f.bold
  }
  if (typeof fontMeta?.italic === 'boolean') {
    font.italic = fontMeta.italic
  } else if (typeof f.italic === 'boolean') {
    font.italic = f.italic
  }
  if (fontMeta?.underline !== undefined) {
    font.underline = fontMeta.underline as ExcelJS.Font['underline']
  } else if (typeof f.underline === 'boolean' || typeof f.underline === 'string') {
    font.underline = f.underline as ExcelJS.Font['underline']
  }
  if (typeof fontMeta?.strike === 'boolean') {
    font.strike = fontMeta.strike
  } else if (typeof f.strike === 'boolean') {
    font.strike = f.strike
  }

  let border: Partial<ExcelJS.Borders> | undefined
  let rawBorder: PreservedDxfBorder | undefined
  if (f._dxfBorder && typeof f._dxfBorder === 'object') {
    rawBorder = f._dxfBorder
  } else if (f.border && typeof f.border === 'object') {
    rawBorder = f.border
  }
  if (rawBorder) {
    const builtBorder: Partial<ExcelJS.Borders> = {}
    for (const edge of BORDER_EDGES) {
      const rawEdge = rawBorder[edge]
      if (!rawEdge || typeof rawEdge !== 'object') {
        continue
      }
      const excelEdge: Partial<ExcelJS.BorderDiagonal> = {}
      if (typeof rawEdge.style === 'string' && rawEdge.style) {
        excelEdge.style = rawEdge.style as ExcelJS.BorderStyle
      }
      const rgb = typeof rawEdge.color === 'string' ? normalizeRgb(rawEdge.color) : undefined
      if (rgb) {
        excelEdge.color = { argb: `FF${rgb}` }
      }
      if (edge === 'diagonal') {
        const diagRaw = rawEdge as PreservedDxfDiagonalBorder
        if (typeof diagRaw.up === 'boolean') {
          excelEdge.up = diagRaw.up
        }
        if (typeof diagRaw.down === 'boolean') {
          excelEdge.down = diagRaw.down
        }
      }
      if (Object.keys(excelEdge).length > 0) {
        builtBorder[edge] = excelEdge
      }
    }
    if (Object.keys(builtBorder).length > 0) {
      border = builtBorder
    }
  }

  let rawNumFmt: string | undefined
  if (typeof f._dxfNumFmt === 'string' && f._dxfNumFmt.length > 0) {
    rawNumFmt = f._dxfNumFmt
  } else if (typeof f.numFmt === 'string' && f.numFmt.length > 0) {
    rawNumFmt = f.numFmt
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
    ...(rawNumFmt ? { numFmt: rawNumFmt } : {}),
  }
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
  _xlsxCfvo?: CfvoEntry[]
  _xlsxGradient?: boolean
  _xlsxShowValue?: boolean
  _xlsxIconSet?: string
  _xlsxReverse?: boolean
  _xlsxCustom?: boolean
  _xlsxTimePeriod?: string
  _xlsxRuleType?: string
  _xlsxOperator?: string
  _xlsxText?: string
  _xlsxPriority?: number
  _xlsxStopIfTrue?: boolean
  _xlsxEqualAverage?: boolean
  _xlsxStdDev?: number
  _xlsxX14?: PreservedX14Metadata
}

type PendingX14CfPatch = {
  kind: 'x14ConditionalFormatting'
  ref: string
  priority: number
  ruleType: string
  operator?: string
  stopIfTrue?: boolean
  id?: string
  formulae: string[]
  format?: unknown
  rawDxfXml?: string
  extraAttrs?: Record<string, string>
  extraChildrenXml?: string
}

const pendingX14PatchesByWorksheet = new WeakMap<ExcelJS.Worksheet, PendingX14CfPatch[]>()

function allocateExportPriorities(entries: ExportedCfEntry[]): number[] {
  const assigned: Array<number | undefined> = new Array(entries.length).fill(undefined)
  const used = new Set<number>()
  const collidedIndices: Array<{ index: number; desired: number }> = []

  for (let i = 0; i < entries.length; i += 1) {
    const raw = entries[i]._xlsxPriority
    if (typeof raw === 'number' && Number.isInteger(raw) && raw >= 1) {
      if (!used.has(raw)) {
        assigned[i] = raw
        used.add(raw)
      } else {
        collidedIndices.push({ index: i, desired: raw })
      }
    }
  }

  for (const collision of collidedIndices) {
    let candidate = collision.desired + 1
    while (used.has(candidate)) {
      candidate += 1
    }
    assigned[collision.index] = candidate
    used.add(candidate)
  }

  let nextFree = 1
  for (let i = 0; i < entries.length; i += 1) {
    if (assigned[i] !== undefined) {
      continue
    }
    while (used.has(nextFree)) {
      nextFree += 1
    }
    assigned[i] = nextFree
    used.add(nextFree)
  }

  return assigned.map((value) => value ?? 1)
}

/** F2 export: conditional formatting rules return to the worksheet. */
export function applyFortuneConditionalFormats(
  worksheet: ExcelJS.Worksheet,
  sheet: Sheet,
): void {
  const rawEntries = sheet.luckysheet_conditionformat_save
  if (!rawEntries || rawEntries.length === 0) {
    return
  }
  const entries = rawEntries as unknown as ExportedCfEntry[]
  const allocatedPriorities = allocateExportPriorities(entries)
  const pendingX14Patches: PendingX14CfPatch[] = []

  for (let entryIndex = 0; entryIndex < entries.length; entryIndex += 1) {
    const entry = entries[entryIndex]
    const priority = allocatedPriorities[entryIndex]
    const ref = (entry.cellrange ?? [])
      .map(cfRangeToRef)
      .filter((text: string | undefined): text is string => Boolean(text))
      .join(' ')
    if (!ref) {
      continue
    }

    if (entry._xlsxX14 && typeof entry._xlsxX14 === 'object' && typeof entry._xlsxX14.type === 'string') {
      const formulae = (entry.conditionValue ?? [])
        .map((value) => stripLeadingEquals(String(value ?? '')))
        .filter((value) => value.length > 0)
      pendingX14Patches.push({
        kind: 'x14ConditionalFormatting',
        ref,
        priority,
        ruleType: entry._xlsxX14.type,
        ...(entry._xlsxX14.operator ? { operator: entry._xlsxX14.operator } : {}),
        ...(entry._xlsxStopIfTrue === true ? { stopIfTrue: true } : {}),
        ...(entry._xlsxX14.id ? { id: entry._xlsxX14.id } : {}),
        formulae,
        format: entry.format,
        ...(entry._xlsxX14.rawDxfXml ? { rawDxfXml: entry._xlsxX14.rawDxfXml } : {}),
        ...(entry._xlsxX14.extraAttrs ? { extraAttrs: entry._xlsxX14.extraAttrs } : {}),
        ...(entry._xlsxX14.extraChildrenXml ? { extraChildrenXml: entry._xlsxX14.extraChildrenXml } : {}),
      })
      continue
    }

    const extraRuleMeta: Record<string, unknown> = {}
    if (entry._xlsxStopIfTrue === true) {
      extraRuleMeta._xlsxStopIfTrue = true
    }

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
        ...extraRuleMeta,
      } as unknown as ExcelJS.ConditionalFormattingRule
      worksheet.addConditionalFormatting({ ref, rules: [rule] })
    } else if (entry.type === 'colorGradation') {
      const formatColors = Array.isArray(entry.format) ? entry.format : []
      const fortuneColors = formatColors
        .map((value: unknown) => normalizeRgb(String(value)))
        .filter((value: string | undefined): value is string => Boolean(value))
        .map((value: string) => ({ argb: `FF${value}` }))
      if (fortuneColors.length < 2) {
        continue
      }
      // Reverse Fortune Sheet [max, ..., min] back to OOXML [min, ..., max],
      // normalizing >3 stops down to [min, midpoint, max] for Excel compatibility.
      const reversedColors = [...fortuneColors].reverse()
      const ooxmlColors = reversedColors.length > 3
        ? [reversedColors[0], reversedColors[Math.floor((reversedColors.length - 1) / 2)], reversedColors[reversedColors.length - 1]]
        : reversedColors
      const preservedCfvo = sanitizeCfvoList(entry._xlsxCfvo)
      const cfvo = (preservedCfvo && preservedCfvo.length === ooxmlColors.length
        ? preservedCfvo
        : defaultColorScaleCfvo(ooxmlColors.length)) as unknown as ExcelJS.Cvfo[]
      const rule = {
        type: 'colorScale',
        priority,
        cfvo,
        color: ooxmlColors,
        ...extraRuleMeta,
      } as unknown as ExcelJS.ConditionalFormattingRule
      worksheet.addConditionalFormatting({ ref, rules: [rule] })
    } else if (entry.type === 'icons' || entry.type === 'iconSet') {
      let iconSet = '3Arrows'
      if (typeof entry._xlsxIconSet === 'string' && entry._xlsxIconSet) {
        iconSet = entry._xlsxIconSet
      } else if (typeof entry.iconSet === 'string' && entry.iconSet) {
        iconSet = entry.iconSet
      }
      const cfvo = sanitizeCfvoList(entry._xlsxCfvo ?? entry.cfvo) ?? defaultIconSetCfvo(iconSet)
      let reverse: boolean | undefined
      if (typeof entry._xlsxReverse === 'boolean') {
        reverse = entry._xlsxReverse
      } else if (typeof entry.reverse === 'boolean') {
        reverse = entry.reverse
      }
      let showValue: boolean | undefined
      if (typeof entry._xlsxShowValue === 'boolean') {
        showValue = entry._xlsxShowValue
      } else if (typeof entry.showValue === 'boolean') {
        showValue = entry.showValue
      }
      let custom: boolean | undefined
      if (typeof entry._xlsxCustom === 'boolean') {
        custom = entry._xlsxCustom
      } else if (typeof entry.custom === 'boolean') {
        custom = entry.custom
      }
      const rule = {
        type: 'iconSet',
        priority,
        iconSet,
        cfvo,
        ...(reverse !== undefined ? { reverse } : {}),
        ...(showValue !== undefined ? { showValue } : {}),
        ...(custom !== undefined ? { custom } : {}),
        ...extraRuleMeta,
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
          ...extraRuleMeta,
        } as unknown as ExcelJS.ConditionalFormattingRule
      } else if (conditionName === 'occurrenceDate') {
        const rawDate = String(entry.conditionValue?.[0] ?? '').trim()
        if (!rawDate) {
          continue
        }
        if (TIME_PERIOD_TOKENS.has(rawDate)) {
          rule = {
            type: 'timePeriod',
            timePeriod: rawDate,
            priority,
            style,
            ...extraRuleMeta,
          } as unknown as ExcelJS.ConditionalFormattingRule
        } else {
          const formula = occurrenceDateValueToFormula(rawDate, firstCellFromRef(ref))
          if (!formula) {
            continue
          }
          rule = {
            type: 'expression',
            priority,
            formulae: [formula],
            style,
            ...extraRuleMeta,
          } as unknown as ExcelJS.ConditionalFormattingRule
        }
      } else if (
        entry._xlsxRuleType === 'notContainsText'
        || entry._xlsxRuleType === 'beginsWith'
        || entry._xlsxRuleType === 'endsWith'
      ) {
        const formula = stripLeadingEquals(String(entry.conditionValue?.[0] ?? ''))
        if (!formula) {
          continue
        }
        const operator = entry._xlsxOperator
          || (entry._xlsxRuleType === 'notContainsText' ? 'notContains' : entry._xlsxRuleType)
        rule = {
          type: entry._xlsxRuleType,
          operator,
          ...(typeof entry._xlsxText === 'string' ? { text: entry._xlsxText } : {}),
          priority,
          formulae: [formula],
          style,
          ...extraRuleMeta,
        } as unknown as ExcelJS.ConditionalFormattingRule
      } else if (
        entry._xlsxRuleType === 'containsText'
        && typeof entry._xlsxOperator === 'string'
        && entry._xlsxOperator !== 'containsText'
      ) {
        const formula = stripLeadingEquals(String(entry.conditionValue?.[0] ?? ''))
        if (!formula) {
          continue
        }
        rule = {
          type: 'containsText',
          operator: entry._xlsxOperator,
          priority,
          formulae: [formula],
          style,
          ...extraRuleMeta,
        } as unknown as ExcelJS.ConditionalFormattingRule
      } else if (conditionName === 'textContains') {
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
          ...extraRuleMeta,
        } as unknown as ExcelJS.ConditionalFormattingRule
      } else if (
        conditionName === 'notContainsText'
        || conditionName === 'beginsWith'
        || conditionName === 'endsWith'
      ) {
        const rawFormulae = Array.isArray(entry.formulae) && entry.formulae.length > 0
          ? entry.formulae.map((value) => stripLeadingEquals(String(value)))
          : undefined
        const rawValue = entry.conditionValue?.[0] !== undefined ? String(entry.conditionValue[0]) : undefined
        let text = ''
        if (rawValue !== undefined && rawValue.length > 0) {
          text = extractSpecializedTextFromFormula(conditionName, rawValue) ?? rawValue
        } else if (rawFormulae?.[0] !== undefined) {
          text = extractSpecializedTextFromFormula(conditionName, rawFormulae[0]) ?? ''
        }
        const topLeftCell = firstCellFromRef(ref)
        const formulae = rawFormulae ?? [synthesizeTextRuleFormula(conditionName, text, topLeftCell)]
        const operator = conditionName === 'notContainsText' ? 'notContains' : conditionName
        rule = {
          type: conditionName,
          operator,
          priority,
          text,
          formulae,
          style,
          ...extraRuleMeta,
        } as unknown as ExcelJS.ConditionalFormattingRule
      } else if (conditionName === 'timePeriod') {
        const timePeriod = typeof entry.timePeriod === 'string' && entry.timePeriod.length > 0
          ? entry.timePeriod
          : String(entry.conditionValue?.[0] ?? 'today')
        const formulae = Array.isArray(entry.formulae) && entry.formulae.length > 0
          ? entry.formulae.map((value) => stripLeadingEquals(String(value)))
          : undefined
        rule = {
          type: 'timePeriod',
          priority,
          timePeriod,
          ...(formulae ? { formulae } : {}),
          style,
          ...extraRuleMeta,
        } as unknown as ExcelJS.ConditionalFormattingRule
      } else if (conditionName === 'duplicateValue') {
        const isUnique = String(entry.conditionValue?.[0] ?? '') === '1'
        rule = {
          type: isUnique ? 'uniqueValues' : 'duplicateValues',
          priority,
          style,
          ...extraRuleMeta,
        } as unknown as ExcelJS.ConditionalFormattingRule
      } else if (TOP10_CONDITION_NAMES.has(conditionName)) {
        rule = {
          type: 'top10',
          priority,
          rank: normalizeTop10Rank(entry.conditionValue?.[0]),
          percent: conditionName === 'top10_percent' || conditionName === 'last10_percent',
          bottom: conditionName === 'last10' || conditionName === 'last10_percent',
          style,
          ...extraRuleMeta,
        } as unknown as ExcelJS.ConditionalFormattingRule
      } else if (conditionName === 'aboveAverage' || conditionName === 'belowAverage') {
        rule = {
          type: 'aboveAverage',
          priority,
          aboveAverage: conditionName === 'aboveAverage',
          style,
          ...(entry._xlsxEqualAverage === true ? { _xlsxEqualAverage: true } : {}),
          ...(typeof entry._xlsxStdDev === 'number' && Number.isInteger(entry._xlsxStdDev) && entry._xlsxStdDev >= 0
            ? { _xlsxStdDev: entry._xlsxStdDev }
            : {}),
          ...extraRuleMeta,
        } as unknown as ExcelJS.ConditionalFormattingRule
      } else if (conditionName === 'formula') {
        const formula = stripLeadingEquals(String(entry.conditionValue?.[0] ?? ''))
        if (!formula) {
          continue
        }
        rule = {
          type: 'expression',
          priority,
          formulae: [formula],
          style,
          ...extraRuleMeta,
        } as unknown as ExcelJS.ConditionalFormattingRule
      } else {
        const operator = CONDITION_NAME_TO_CELLIS[conditionName] as CellIsOperators | undefined
        if (!operator) {
          continue
        }
        rule = {
          type: 'cellIs',
          operator,
          priority,
          formulae: (entry.conditionValue ?? []).map((value: unknown) => String(value)),
          style,
          ...extraRuleMeta,
        } as unknown as ExcelJS.ConditionalFormattingRule
      }
      worksheet.addConditionalFormatting({ ref, rules: [rule] })
    }
  }

  if (pendingX14Patches.length > 0) {
    pendingX14PatchesByWorksheet.set(worksheet, pendingX14Patches)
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
    cfvo?: CfvoEntry[]
    _xlsxStopIfTrue?: boolean
    _xlsxEqualAverage?: boolean
    _xlsxStdDev?: number
  }>
}

export type PendingCfPatch =
  | {
      kind: 'emptyCfRule'
      type: 'duplicateValues' | 'uniqueValues' | 'notContainsText' | 'beginsWith' | 'endsWith'
      ref: string
      priority: number
      dxfId?: number
      operator?: string
      text?: string
      formula?: string
      stopIfTrue?: boolean
    }
  | {
      kind: 'dataBarShowValue'
      ref: string
      priority: number
    }
  | {
      kind: 'cfRuleAttrs'
      ref: string
      priority: number
      ruleType: string
      operator?: string
      stopIfTrue?: boolean
      equalAverage?: boolean
      stdDev?: number
      text?: string
    }
  | {
      kind: 'cfvoAttrs'
      ref: string
      priority: number
      ruleType: 'iconSet' | 'dataBar' | 'colorScale'
      cfvo: CfvoEntry[]
    }
  | PendingX14CfPatch

type WritableZip = {
  file(path: string): { async(type: 'string'): Promise<string> } | null
  file(path: string, data: string): unknown
}

const X14_STANDARD_RULE_ATTRS = new Set(['type', 'operator', 'priority', 'stopIfTrue', 'id'])

export async function extractRawWorksheetCfMetadata(
  buffer: ArrayBuffer,
  existingZip?: unknown,
): Promise<Map<number, RawWorksheetCfMetadata> | undefined> {
  const { default: JSZip } = await import('jszip')
  let zip: Awaited<ReturnType<typeof JSZip.loadAsync>>
  try {
    zip = (existingZip as Awaited<ReturnType<typeof JSZip.loadAsync>> | undefined)
      ?? await JSZip.loadAsync(buffer)
  } catch {
    return undefined
  }

  const workbookXml = await zip.file('xl/workbook.xml')?.async('string')
  const relsXml = await zip.file('xl/_rels/workbook.xml.rels')?.async('string')
  const sheetPaths = workbookXml && relsXml
    ? extractWorkbookWorksheetPaths(workbookXml, relsXml)
    : []

  const metadataBySheet = new Map<number, RawWorksheetCfMetadata>()
  for (let index = 0; index < sheetPaths.length; index += 1) {
    const file = zip.file(sheetPaths[index]) ?? zip.file(`xl/worksheets/sheet${index + 1}.xml`)
    if (!file) {
      continue
    }
    const xml = await file.async('string')
    if (!xml.includes('<conditionalFormatting') && !xml.includes('conditionalFormattings')) {
      continue
    }

    const rules: RawCfRuleMetadata[] = []
    const cfBlockRe = /<conditionalFormatting\b([^>]*)>([\s\S]*?)<\/conditionalFormatting>/g
    let cfMatch: RegExpExecArray | null
    while ((cfMatch = cfBlockRe.exec(xml)) !== null) {
      const cfAttrs = parseXmlAttributes(cfMatch[1])
      const sqref = cfAttrs.sqref
      if (!sqref) {
        continue
      }
      const ruleRe = /<cfRule\b([^>]*?)(?:\/>|>([\s\S]*?)<\/cfRule>)/g
      let ruleMatch: RegExpExecArray | null
      while ((ruleMatch = ruleRe.exec(cfMatch[2])) !== null) {
        const ruleAttrs = parseXmlAttributes(ruleMatch[1])
        const ruleType = ruleAttrs.type ?? ''
        const ruleBody = ruleMatch[2] ?? ''
        const priority = parsePositiveIntAttr(ruleAttrs.priority)
        const stopIfTrue = parseXmlBoolAttr(ruleAttrs.stopIfTrue)
        const ruleMeta: RawCfRuleMetadata = {
          sqref,
          type: ruleType,
          ...(priority !== undefined ? { priority } : {}),
          ...(stopIfTrue !== undefined ? { stopIfTrue } : {}),
        }

        if (ruleType === 'aboveAverage') {
          const equalAverage = parseXmlBoolAttr(ruleAttrs.equalAverage)
          if (equalAverage !== undefined) {
            ruleMeta.equalAverage = equalAverage
          }
          const stdDev = parseNonNegativeIntAttr(ruleAttrs.stdDev)
          if (stdDev !== undefined) {
            ruleMeta.stdDev = stdDev
          }
        } else if (ruleType === 'dataBar' && ruleBody) {
          const dataBarMatch = /<dataBar\b([^>]*)>([\s\S]*?)<\/dataBar>/.exec(ruleBody)
          if (dataBarMatch) {
            const dbAttrs = parseXmlAttributes(dataBarMatch[1])
            const showValue = parseXmlBoolAttr(dbAttrs.showValue)
            if (showValue !== undefined) {
              ruleMeta.dataBarShowValue = showValue
            }
            const cfvo = extractRawCfvoListFromXml(dataBarMatch[2])
            if (cfvo) {
              ruleMeta.cfvo = cfvo
            }
          }
        } else if (ruleType === 'iconSet' && ruleBody) {
          const iconSetMatch = /<iconSet\b[^>]*>([\s\S]*?)<\/iconSet>/.exec(ruleBody)
          if (iconSetMatch) {
            const cfvo = extractRawCfvoListFromXml(iconSetMatch[1])
            if (cfvo) {
              ruleMeta.cfvo = cfvo
            }
          }
        } else if (ruleType === 'colorScale' && ruleBody) {
          const colorScaleMatch = /<colorScale\b[^>]*>([\s\S]*?)<\/colorScale>/.exec(ruleBody)
          if (colorScaleMatch) {
            const cfvo = extractRawCfvoListFromXml(colorScaleMatch[1])
            if (cfvo) {
              ruleMeta.cfvo = cfvo
            }
          }
        }

        rules.push(ruleMeta)
      }
    }

    const x14Rules: X14CfRuleMetadata[] = []
    const x14ContainerRe = /<x14:conditionalFormattings\b[^>]*>([\s\S]*?)<\/x14:conditionalFormattings>/g
    let x14ContainerMatch: RegExpExecArray | null
    while ((x14ContainerMatch = x14ContainerRe.exec(xml)) !== null) {
      const x14BlockRe = /<x14:conditionalFormatting\b([^>]*)>([\s\S]*?)<\/x14:conditionalFormatting>/g
      let x14BlockMatch: RegExpExecArray | null
      while ((x14BlockMatch = x14BlockRe.exec(x14ContainerMatch[1])) !== null) {
        const blockBody = x14BlockMatch[2]
        const sqrefMatch = /<xm:sqref>([\s\S]*?)<\/xm:sqref>/.exec(blockBody)
        const sqref = sqrefMatch ? unescapeXmlText(sqrefMatch[1]).trim() : ''
        if (!sqref) {
          continue
        }
        const x14RuleRe = /<x14:cfRule\b([^>]*?)(?:\/>|>([\s\S]*?)<\/x14:cfRule>)/g
        let x14RuleMatch: RegExpExecArray | null
        while ((x14RuleMatch = x14RuleRe.exec(blockBody)) !== null) {
          const ruleAttrs = parseXmlAttributes(x14RuleMatch[1])
          const ruleType = ruleAttrs.type ?? ''
          if (!ruleType || ruleType === 'iconSet' || ruleType === 'dataBar') {
            continue
          }
          const ruleBody = x14RuleMatch[2] ?? ''
          const formulae: string[] = []
          const formulaRe = /<xm:f>([\s\S]*?)<\/xm:f>/g
          let formulaMatch: RegExpExecArray | null
          while ((formulaMatch = formulaRe.exec(ruleBody)) !== null) {
            const formulaText = unescapeXmlText(formulaMatch[1]).trim()
            if (formulaText.length > 0) {
              formulae.push(formulaText)
            }
          }

          let rawDxfXml: string | undefined
          let dxfStyle: DxfStyleShape | undefined
          const dxfMatch = /<x14:dxf\b[^>]*>([\s\S]*?)<\/x14:dxf>/.exec(ruleBody)
          if (dxfMatch) {
            rawDxfXml = dxfMatch[0]
            dxfStyle = parseRawDxfStyle(dxfMatch[1])
          }

          const extraAttrs: Record<string, string> = {}
          for (const [key, value] of Object.entries(ruleAttrs)) {
            if (!X14_STANDARD_RULE_ATTRS.has(key)) {
              extraAttrs[key] = value
            }
          }

          const strippedBody = ruleBody
            .replace(/<xm:f>[\s\S]*?<\/xm:f>/g, '')
            .replace(/<x14:dxf\b[^>]*>[\s\S]*?<\/x14:dxf>/g, '')
            .trim()

          const priority = parsePositiveIntAttr(ruleAttrs.priority)
          const stopIfTrue = parseXmlBoolAttr(ruleAttrs.stopIfTrue)

          x14Rules.push({
            sqref,
            type: ruleType,
            ...(ruleAttrs.operator ? { operator: ruleAttrs.operator } : {}),
            ...(priority !== undefined ? { priority } : {}),
            ...(stopIfTrue !== undefined ? { stopIfTrue } : {}),
            ...(ruleAttrs.id ? { id: ruleAttrs.id } : {}),
            formulae,
            ...(dxfStyle ? { dxfStyle } : {}),
            ...(rawDxfXml ? { rawDxfXml } : {}),
            ...(Object.keys(extraAttrs).length > 0 ? { extraAttrs } : {}),
            ...(strippedBody.length > 0 ? { extraChildrenXml: strippedBody } : {}),
          })
        }
      }
    }

    if (rules.length > 0 || x14Rules.length > 0) {
      metadataBySheet.set(index, { rules, x14Rules })
    }
  }
  return metadataBySheet.size > 0 ? metadataBySheet : undefined
}

const EMPTY_CF_RULE_TYPES = new Set([
  'duplicateValues',
  'uniqueValues',
  'notContainsText',
  'beginsWith',
  'endsWith',
])

/**
 * ExcelJS 4.4.0 allocates `dxfId` for `duplicateValues`, `uniqueValues`,
 * `notContainsText`, `beginsWith`, and `endsWith` rules in `prepare()` and
 * writes `<conditionalFormatting sqref="..."/>`, but omits those rule types
 * from `CfRuleXform.render()`. It also omits `containsText/@text`,
 * `dataBar/@showValue="0"`, `cfRule/@stopIfTrue`, `aboveAverage/@equalAverage`,
 * `aboveAverage/@stdDev`, `cfvo/@gte`, and non-iconSet/non-dataBar
 * `<x14:conditionalFormattings>` rules.
 * Patch those elements when present so exported workbooks serialize valid OOXML.
 */
export function collectPendingDuplicateValuePatches(
  workbook: ExcelJS.Workbook,
): Map<string, PendingCfPatch[]> {
  const pendingBySheetPath = new Map<string, PendingCfPatch[]>()
  for (const worksheet of workbook.worksheets) {
    const entries = (worksheet as unknown as {
      conditionalFormattings?: ExcelJsRuntimeCfEntry[]
    }).conditionalFormattings
    const pendingX14 = pendingX14PatchesByWorksheet.get(worksheet) ?? []
    if ((!entries || entries.length === 0) && pendingX14.length === 0) {
      continue
    }

    const patches: PendingCfPatch[] = []
    for (const entry of entries ?? []) {
      if (!entry.ref || !entry.rules) {
        continue
      }
      for (const rule of entry.rules) {
        const priority = typeof rule.priority === 'number' ? rule.priority : 1
        if (rule.type && EMPTY_CF_RULE_TYPES.has(rule.type)) {
          patches.push({
            kind: 'emptyCfRule',
            type: rule.type as 'duplicateValues' | 'uniqueValues' | 'notContainsText' | 'beginsWith' | 'endsWith',
            ref: entry.ref,
            priority,
            dxfId: typeof rule.dxfId === 'number' ? rule.dxfId : undefined,
            operator: typeof rule.operator === 'string' ? rule.operator : undefined,
            text: typeof rule.text === 'string' ? rule.text : undefined,
            formula: rule.formulae?.[0] !== undefined ? String(rule.formulae[0]) : undefined,
            ...(rule._xlsxStopIfTrue === true ? { stopIfTrue: true } : {}),
          })
          continue
        }

        if (rule.type === 'dataBar' && rule.showValue === false) {
          patches.push({
            kind: 'dataBarShowValue',
            ref: entry.ref,
            priority,
          })
        }

        const needsStopIfTrue = rule._xlsxStopIfTrue === true
        const needsEqualAverage = rule.type === 'aboveAverage' && rule._xlsxEqualAverage === true
        const needsStdDev = rule.type === 'aboveAverage' && typeof rule._xlsxStdDev === 'number'
        const needsTextAttr = rule.type === 'containsText'
          && (!rule.operator || rule.operator === 'containsText')
          && typeof rule.text === 'string'
        if (rule.type && (needsStopIfTrue || needsEqualAverage || needsStdDev || needsTextAttr)) {
          patches.push({
            kind: 'cfRuleAttrs',
            ref: entry.ref,
            priority,
            ruleType: rule.type,
            ...(typeof rule.operator === 'string' ? { operator: rule.operator } : {}),
            ...(needsStopIfTrue ? { stopIfTrue: true } : {}),
            ...(needsEqualAverage ? { equalAverage: true } : {}),
            ...(needsStdDev ? { stdDev: rule._xlsxStdDev } : {}),
            ...(needsTextAttr ? { text: rule.text } : {}),
          })
        }

        if (
          (rule.type === 'iconSet' || rule.type === 'dataBar' || rule.type === 'colorScale')
          && Array.isArray(rule.cfvo)
          && rule.cfvo.some((cfvo) => typeof cfvo.gte === 'boolean' || cfvo.type === 'formula')
        ) {
          patches.push({
            kind: 'cfvoAttrs',
            ref: entry.ref,
            priority,
            ruleType: rule.type,
            cfvo: rule.cfvo,
          })
        }
      }
    }

    for (const x14Patch of pendingX14) {
      patches.push(x14Patch)
    }

    if (patches.length > 0) {
      pendingBySheetPath.set(`xl/worksheets/sheet${worksheet.id}.xml`, patches)
    }
  }
  return pendingBySheetPath
}

function patchMatchingCfRuleInWorksheetXml(
  xml: string,
  ref: string,
  priority: number,
  ruleType: string,
  operator: string | undefined,
  transformRule: (ruleFullMatch: string, ruleOpenAttrs: string, ruleBody: string | undefined) => string | undefined,
): { xml: string; changed: boolean } {
  const cfBlockRe = /<conditionalFormatting\b([^>]*)>([\s\S]*?)<\/conditionalFormatting>/g
  let changed = false
  const updatedXml = xml.replace(cfBlockRe, (blockMatch, blockAttrsText: string, blockBody: string) => {
    if (changed) {
      return blockMatch
    }
    const blockAttrs = parseXmlAttributes(blockAttrsText)
    if (blockAttrs.sqref !== ref) {
      return blockMatch
    }
    const ruleRe = /<cfRule\b([^>]*?)(?:\/>|>([\s\S]*?)<\/cfRule>)/g
    let blockChanged = false
    const updatedBlockBody = blockBody.replace(
      ruleRe,
      (ruleFullMatch: string, ruleOpenAttrs: string, ruleBody: string | undefined) => {
        if (blockChanged) {
          return ruleFullMatch
        }
        const attrs = parseXmlAttributes(ruleOpenAttrs)
        if (attrs.priority !== String(priority)) {
          return ruleFullMatch
        }
        if (!matchesRawCfRuleType(attrs.type ?? '', ruleType, operator)) {
          return ruleFullMatch
        }
        const replaced = transformRule(ruleFullMatch, ruleOpenAttrs, ruleBody)
        if (replaced !== undefined && replaced !== ruleFullMatch) {
          blockChanged = true
          return replaced
        }
        return ruleFullMatch
      },
    )
    if (!blockChanged) {
      return blockMatch
    }
    changed = true
    return `<conditionalFormatting${blockAttrsText}>${updatedBlockBody}</conditionalFormatting>`
  })
  return { xml: updatedXml, changed }
}

function serializeX14DxfXml(format: unknown, rawDxfXml: string | undefined): string {
  if (rawDxfXml) {
    return rawDxfXml
  }
  const style = fortuneCfFormatToExcelStyle(format)
  const parts: string[] = []
  if (style.font) {
    const fontParts: string[] = []
    if (style.font.bold === true) {
      fontParts.push('<b/>')
    } else if (style.font.bold === false) {
      fontParts.push('<b val="0"/>')
    }
    if (style.font.italic === true) {
      fontParts.push('<i/>')
    } else if (style.font.italic === false) {
      fontParts.push('<i val="0"/>')
    }
    if (style.font.strike === true) {
      fontParts.push('<strike/>')
    } else if (style.font.strike === false) {
      fontParts.push('<strike val="0"/>')
    }
    if (style.font.underline === true) {
      fontParts.push('<u/>')
    } else if (typeof style.font.underline === 'string' && style.font.underline) {
      fontParts.push(`<u val="${escapeXmlAttr(style.font.underline)}"/>`)
    }
    if (style.font.color && 'argb' in style.font.color && style.font.color.argb) {
      fontParts.push(`<color rgb="${escapeXmlAttr(style.font.color.argb)}"/>`)
    }
    if (fontParts.length > 0) {
      parts.push(`<font>${fontParts.join('')}</font>`)
    }
  }
  if (style.fill && style.fill.type === 'pattern') {
    const fillParts: string[] = []
    if (style.fill.fgColor && 'argb' in style.fill.fgColor && style.fill.fgColor.argb) {
      fillParts.push(`<fgColor rgb="${escapeXmlAttr(style.fill.fgColor.argb)}"/>`)
    }
    if (style.fill.bgColor && 'argb' in style.fill.bgColor && style.fill.bgColor.argb) {
      fillParts.push(`<bgColor rgb="${escapeXmlAttr(style.fill.bgColor.argb)}"/>`)
    }
    if (fillParts.length > 0) {
      parts.push(`<fill><patternFill patternType="solid">${fillParts.join('')}</patternFill></fill>`)
    }
  }
  if (style.border) {
    const borderParts: string[] = []
    for (const edge of BORDER_EDGES) {
      const edgeVal = style.border[edge]
      if (!edgeVal) {
        continue
      }
      const styleAttr = edgeVal.style ? ` style="${escapeXmlAttr(edgeVal.style)}"` : ''
      const colorXml = edgeVal.color && 'argb' in edgeVal.color && edgeVal.color.argb
        ? `<color rgb="${escapeXmlAttr(edgeVal.color.argb)}"/>`
        : ''
      if (colorXml) {
        borderParts.push(`<${edge}${styleAttr}>${colorXml}</${edge}>`)
      } else if (styleAttr) {
        borderParts.push(`<${edge}${styleAttr}/>`)
      }
    }
    if (borderParts.length > 0) {
      parts.push(`<border>${borderParts.join('')}</border>`)
    }
  }
  return parts.length > 0 ? `<x14:dxf>${parts.join('')}</x14:dxf>` : ''
}

function generateFallbackX14Guid(index: number): string {
  const suffix = (0x100000000000 + (index & 0xffffffff)).toString(16).toUpperCase().slice(0, 12)
  return `{78C0D931-6437-407D-A8EE-${suffix}}`
}

function serializeX14ConditionalFormattingXml(patch: PendingX14CfPatch, index: number): string {
  const attrs: string[] = [
    `type="${escapeXmlAttr(patch.ruleType)}"`,
    `priority="${patch.priority}"`,
  ]
  if (patch.operator) {
    attrs.push(`operator="${escapeXmlAttr(patch.operator)}"`)
  }
  if (patch.stopIfTrue === true) {
    attrs.push('stopIfTrue="1"')
  }
  const ruleId = patch.id ?? generateFallbackX14Guid(index)
  attrs.push(`id="${escapeXmlAttr(ruleId)}"`)
  if (patch.extraAttrs) {
    for (const [key, value] of Object.entries(patch.extraAttrs)) {
      if (!X14_STANDARD_RULE_ATTRS.has(key)) {
        attrs.push(`${key}="${escapeXmlAttr(value)}"`)
      }
    }
  }

  const children: string[] = []
  for (const formula of patch.formulae) {
    children.push(`<xm:f>${escapeXmlText(formula)}</xm:f>`)
  }
  const dxfXml = serializeX14DxfXml(patch.format, patch.rawDxfXml)
  if (dxfXml) {
    children.push(dxfXml)
  }
  if (patch.extraChildrenXml) {
    children.push(patch.extraChildrenXml)
  }

  const cfRuleXml = children.length > 0
    ? `<x14:cfRule ${attrs.join(' ')}>${children.join('')}</x14:cfRule>`
    : `<x14:cfRule ${attrs.join(' ')}/>`

  return `<x14:conditionalFormatting xmlns:xm="http://schemas.microsoft.com/office/excel/2006/main">${cfRuleXml}<xm:sqref>${escapeXmlText(patch.ref)}</xm:sqref></x14:conditionalFormatting>`
}

function ensureWorksheetX14Namespaces(xml: string): string {
  return xml.replace(/<worksheet\b([^>]*)>/, (_fullTag, attrsText: string) => {
    let nextAttrs = attrsText
    if (!/\bxmlns:x14\s*=/.test(nextAttrs)) {
      nextAttrs += ' xmlns:x14="http://schemas.microsoft.com/office/spreadsheetml/2009/9/main"'
    }
    if (!/\bxmlns:xm\s*=/.test(nextAttrs)) {
      nextAttrs += ' xmlns:xm="http://schemas.microsoft.com/office/excel/2006/main"'
    }
    return `<worksheet${nextAttrs}>`
  })
}

export async function applyDuplicateValuePatchesToZip(
  zip: WritableZip,
  pendingBySheetPath: Map<string, PendingCfPatch[]>,
): Promise<boolean> {
  let modified = false
  for (const [sheetPath, patches] of pendingBySheetPath) {
    const file = zip.file(sheetPath)
    if (!file) {
      continue
    }
    let xml = await file.async('string')
    let sheetModified = false
    const x14Patches: PendingX14CfPatch[] = []

    for (const patch of patches) {
      if (patch.kind === 'emptyCfRule') {
        const dxfAttr = patch.dxfId !== undefined ? ` dxfId="${patch.dxfId}"` : ''
        const opAttr = patch.operator ? ` operator="${escapeXmlAttr(patch.operator)}"` : ''
        const textAttr = patch.text !== undefined ? ` text="${escapeXmlAttr(patch.text)}"` : ''
        const stopAttr = patch.stopIfTrue === true ? ' stopIfTrue="1"' : ''
        const emptyTag = `<conditionalFormatting sqref="${escapeXmlAttr(patch.ref)}"/>`
        const fullTag = patch.formula !== undefined
          ? `<conditionalFormatting sqref="${escapeXmlAttr(patch.ref)}"><cfRule type="${patch.type}"${dxfAttr} priority="${patch.priority}"${opAttr}${textAttr}${stopAttr}><formula>${escapeXmlText(patch.formula)}</formula></cfRule></conditionalFormatting>`
          : `<conditionalFormatting sqref="${escapeXmlAttr(patch.ref)}"><cfRule type="${patch.type}"${dxfAttr} priority="${patch.priority}"${stopAttr}/></conditionalFormatting>`
        if (xml.includes(emptyTag)) {
          xml = xml.replace(emptyTag, () => fullTag)
          sheetModified = true
        }
      } else if (patch.kind === 'dataBarShowValue') {
        const patched = patchMatchingCfRuleInWorksheetXml(
          xml,
          patch.ref,
          patch.priority,
          'dataBar',
          undefined,
          (_ruleFullMatch, ruleOpenAttrs, ruleBody) => {
            if (ruleBody === undefined || ruleBody.includes('<dataBar showValue=')) {
              return undefined
            }
            if (!ruleBody.includes('<dataBar>')) {
              return undefined
            }
            const nextBody = ruleBody.replace('<dataBar>', '<dataBar showValue="0">')
            return `<cfRule${ruleOpenAttrs}>${nextBody}</cfRule>`
          },
        )
        if (patched.changed) {
          xml = patched.xml
          sheetModified = true
        }
      } else if (patch.kind === 'cfRuleAttrs') {
        const patched = patchMatchingCfRuleInWorksheetXml(
          xml,
          patch.ref,
          patch.priority,
          patch.ruleType,
          patch.operator,
          (_ruleFullMatch, ruleOpenAttrs, ruleBody) => {
            let nextAttrs = ruleOpenAttrs
            if (patch.stopIfTrue === true && !/\bstopIfTrue\s*=/.test(nextAttrs)) {
              nextAttrs += ' stopIfTrue="1"'
            }
            if (patch.equalAverage === true && !/\bequalAverage\s*=/.test(nextAttrs)) {
              nextAttrs += ' equalAverage="1"'
            }
            if (typeof patch.stdDev === 'number' && !/\bstdDev\s*=/.test(nextAttrs)) {
              nextAttrs += ` stdDev="${patch.stdDev}"`
            }
            if (typeof patch.text === 'string' && !/\btext\s*=/.test(nextAttrs)) {
              nextAttrs += ` text="${escapeXmlAttr(patch.text)}"`
            }
            if (nextAttrs === ruleOpenAttrs) {
              return undefined
            }
            return ruleBody !== undefined
              ? `<cfRule${nextAttrs}>${ruleBody}</cfRule>`
              : `<cfRule${nextAttrs}/>`
          },
        )
        if (patched.changed) {
          xml = patched.xml
          sheetModified = true
        }
      } else if (patch.kind === 'cfvoAttrs') {
        const containerTag = patch.ruleType
        const patched = patchMatchingCfRuleInWorksheetXml(
          xml,
          patch.ref,
          patch.priority,
          patch.ruleType,
          undefined,
          (_ruleFullMatch, ruleOpenAttrs, ruleBody) => {
            if (ruleBody === undefined) {
              return undefined
            }
            const containerRe = new RegExp(`<${containerTag}\\b([^>]*)>([\\s\\S]*?)<\\/${containerTag}>`)
            const containerMatch = containerRe.exec(ruleBody)
            if (!containerMatch) {
              return undefined
            }
            let cfvoIndex = 0
            let cfvoChanged = false
            const updatedInner = containerMatch[2].replace(/<cfvo\b([^>]*?)\/>/g, (cfvoFullMatch) => {
              const target = patch.cfvo[cfvoIndex]
              cfvoIndex += 1
              if (!target) {
                return cfvoFullMatch
              }
              const valAttr = target.value !== undefined
                ? ` val="${escapeXmlAttr(String(target.value))}"`
                : ''
              let gteAttr = ''
              if (typeof target.gte === 'boolean') {
                gteAttr = target.gte ? ' gte="1"' : ' gte="0"'
              }
              const rebuilt = `<cfvo type="${escapeXmlAttr(target.type)}"${valAttr}${gteAttr}/>`
              if (rebuilt !== cfvoFullMatch) {
                cfvoChanged = true
              }
              return rebuilt
            })
            if (!cfvoChanged) {
              return undefined
            }
            const updatedBody = ruleBody.replace(
              containerMatch[0],
              () => `<${containerTag}${containerMatch[1]}>${updatedInner}</${containerTag}>`,
            )
            return `<cfRule${ruleOpenAttrs}>${updatedBody}</cfRule>`
          },
        )
        if (patched.changed) {
          xml = patched.xml
          sheetModified = true
        }
      } else if (patch.kind === 'x14ConditionalFormatting') {
        x14Patches.push(patch)
      }
    }

    if (x14Patches.length > 0) {
      const serializedBlocks = x14Patches
        .map((patch, idx) => serializeX14ConditionalFormattingXml(patch, idx))
        .join('')
      xml = ensureWorksheetX14Namespaces(xml)
      if (xml.includes('</x14:conditionalFormattings>')) {
        xml = xml.replace(
          '</x14:conditionalFormattings>',
          () => `${serializedBlocks}</x14:conditionalFormattings>`,
        )
      } else if (xml.includes('</extLst>')) {
        const extBlock = `<ext uri="{78C0D931-6437-407d-A8EE-F0AAD7539E65}" xmlns:x14="http://schemas.microsoft.com/office/spreadsheetml/2009/9/main"><x14:conditionalFormattings>${serializedBlocks}</x14:conditionalFormattings></ext>`
        xml = xml.replace('</extLst>', () => `${extBlock}</extLst>`)
      } else if (xml.includes('</worksheet>')) {
        const extLstBlock = `<extLst><ext uri="{78C0D931-6437-407d-A8EE-F0AAD7539E65}" xmlns:x14="http://schemas.microsoft.com/office/spreadsheetml/2009/9/main"><x14:conditionalFormattings>${serializedBlocks}</x14:conditionalFormattings></ext></extLst>`
        xml = xml.replace('</worksheet>', () => `${extLstBlock}</worksheet>`)
      }
      sheetModified = true
    }

    if (sheetModified) {
      zip.file(sheetPath, xml)
      modified = true
    }
  }
  return modified
}

export async function patchDuplicateValueRulesInXlsxBuffer(
  workbook: ExcelJS.Workbook,
  buffer: ArrayBuffer,
): Promise<ArrayBuffer> {
  const pendingBySheetPath = collectPendingDuplicateValuePatches(workbook)
  if (pendingBySheetPath.size === 0) return buffer

  const { default: JSZip } = await import('jszip')
  const zip = await JSZip.loadAsync(buffer)
  const modified = await applyDuplicateValuePatchesToZip(zip, pendingBySheetPath)
  if (!modified) return buffer
  return zip.generateAsync({ type: 'arraybuffer', compression: 'DEFLATE' })
}
