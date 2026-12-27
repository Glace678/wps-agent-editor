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
  fill?: {
    pattern?: string
    fgColor?: ExtendedExcelColor
    bgColor?: ExtendedExcelColor
  }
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
  const fillColor = style?.fill?.pattern === 'none'
    ? undefined
    : (resolveExcelColor(style?.fill?.fgColor, themeColors)
      ?? resolveExcelColor(style?.fill?.bgColor, themeColors))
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
        rank?: number
        percent?: boolean
        bottom?: boolean
        aboveAverage?: boolean
        above?: boolean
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
      } else if (r.type === 'dataBar') {
        const rawBarColor = Array.isArray(r.color) ? r.color[0] : r.color
        const barColor = resolveExcelColor(rawBarColor, themeColors) ?? '#638EC6'
        result.push({
          type: 'dataBar',
          cellrange,
          format: [hexToRgbCss(barColor)],
        })
      }
      // iconSet and timePeriod are not mapped on import.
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
  rules?: Array<{ type?: string; priority?: number; dxfId?: number }>
}

export type PendingDuplicateValuePatch = {
  type: 'duplicateValues' | 'uniqueValues'
  ref: string
  priority: number
  dxfId?: number
}

type WritableZip = {
  file(path: string): { async(type: 'string'): Promise<string> } | null
  file(path: string, data: string): unknown
}

export function collectPendingDuplicateValuePatches(
  workbook: ExcelJS.Workbook,
): Map<string, PendingDuplicateValuePatch[]> {
  const pendingBySheetPath = new Map<string, PendingDuplicateValuePatch[]>()
  for (const worksheet of workbook.worksheets) {
    const entries = (worksheet as unknown as {
      conditionalFormattings?: ExcelJsRuntimeCfEntry[]
    }).conditionalFormattings
    if (!entries || entries.length === 0) continue
    const dupRules: PendingDuplicateValuePatch[] = []
    for (const entry of entries) {
      if (!entry.ref || !entry.rules) continue
      for (const rule of entry.rules) {
        if (rule.type !== 'duplicateValues' && rule.type !== 'uniqueValues') continue
        dupRules.push({
          type: rule.type,
          ref: entry.ref,
          priority: typeof rule.priority === 'number' ? rule.priority : 1,
          dxfId: typeof rule.dxfId === 'number' ? rule.dxfId : undefined,
        })
      }
    }
    if (dupRules.length > 0) {
      pendingBySheetPath.set(`xl/worksheets/sheet${worksheet.id}.xml`, dupRules)
    }
  }
  return pendingBySheetPath
}

export async function applyDuplicateValuePatchesToZip(
  zip: WritableZip,
  pendingBySheetPath: Map<string, PendingDuplicateValuePatch[]>,
): Promise<boolean> {
  let modified = false
  for (const [sheetPath, dupRules] of pendingBySheetPath) {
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
    if (sheetModified) {
      zip.file(sheetPath, xml)
      modified = true
    }
  }
  return modified
}

/**
 * ExcelJS 4.4.0 allocates `dxfId` for `duplicateValues` and `uniqueValues`
 * rules in `prepare()` and writes `<conditionalFormatting sqref="..."/>`, but
 * omits both rule types from `CfRuleXform.render()`. Patch those empty
 * elements when present so exported workbooks serialize valid OOXML
 * `<cfRule type="duplicateValues|uniqueValues"/>`.
 */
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
