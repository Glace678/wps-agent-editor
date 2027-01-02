import ExcelJS from 'exceljs'
import type { WorksheetViewFrozen } from 'exceljs'
import JSZip from 'jszip'
import type { Cell, Sheet } from '@fortune-sheet/core'
import { authoredCells } from './excel-cell-data'
import { EXCEL_COLUMN_WIDTH_PX_FACTOR, EXCEL_COLUMN_WIDTH_PX_PADDING, EXCEL_MAX_COLUMN, EXCEL_MAX_ROW, POINT_TO_PIXEL, excelColumnWidthToPixels, extractWorkbookWorksheetPaths, indexToColumnLetters, parseCellAddress, type ExcelRangeModel, validCellCoord } from './xlsx-coordinates'
import { excelSerialToUtcDate } from './xlsx-values'
import { parseXmlAttributes, unescapeXmlText } from './xlsx-xml'

interface MergeRect {
  startRow: number
  startCol: number
  endRow: number
  endCol: number
}

function overlapsExisting(rect: MergeRect, existing: MergeRect[]): boolean {
  return existing.some(
    (other) => rect.startRow <= other.endRow
      && rect.endRow >= other.startRow
      && rect.startCol <= other.endCol
      && rect.endCol >= other.startCol,
  )
}

export function applyFortuneSheetMerges(worksheet: ExcelJS.Worksheet, sheet: Sheet): void {
  const merges = sheet.config?.merge
  if (!merges) return

  const applied: MergeRect[] = []
  for (const merge of Object.values(merges)) {
    if (!merge) continue
    const row = Number(merge.r)
    const column = Number(merge.c)
    const rowSpan = Number(merge.rs)
    const columnSpan = Number(merge.cs)
    // Validate endpoints and spans: reject non-finite / negative / oversized input
    // instead of letting exceljs throw or silently corrupt offsets.
    if (!Number.isInteger(row) || !Number.isInteger(column)) continue
    if (!Number.isFinite(rowSpan) || !Number.isFinite(columnSpan)) continue
    if (rowSpan < 1 || columnSpan < 1) continue
    if (row === 0 && column === 0 && rowSpan === 1 && columnSpan === 1) continue
    if (row < 0 || column < 0) continue

    const endRow = row + rowSpan - 1
    const endCol = column + columnSpan - 1
    if (row === endRow && column === endCol) continue
    if (endRow > EXCEL_MAX_ROW || endCol > EXCEL_MAX_COLUMN) continue

    const rect: MergeRect = {
      startRow: row,
      startCol: column,
      endRow,
      endCol,
    }
    if (overlapsExisting(rect, applied)) continue
    applied.push(rect)

    worksheet.mergeCells(
      row + 1,
      column + 1,
      endRow + 1,
      endCol + 1,
    )
  }
}

/** F1: translate ExcelJS merge ranges into Fortune Sheet config.merge. */
export function collectFortuneMerges(
  worksheet: ExcelJS.Worksheet,
): NonNullable<Sheet['config']>['merge'] {
  const merge: NonNullable<NonNullable<Sheet['config']>['merge']> = {}
  const addRect = (r1: number, c1: number, r2: number, c2: number) => {
    if (!Number.isInteger(r1) || !Number.isInteger(c1)
      || !Number.isInteger(r2) || !Number.isInteger(c2)) return
    const r = Math.min(r1, r2)
    const c = Math.min(c1, c2)
    const endR = Math.max(r1, r2)
    const endC = Math.max(c1, c2)
    if (r < 0 || c < 0 || endR > EXCEL_MAX_ROW || endC > EXCEL_MAX_COLUMN) return
    const rs = endR - r + 1
    const cs = endC - c + 1
    if (rs === 1 && cs === 1) return
    merge[`${r}_${c}`] = { r, c, rs, cs }
  }

  const mergeRanges = worksheet.model.merges as unknown as Array<string | ExcelRangeModel> | undefined
  if (Array.isArray(mergeRanges)) {
    for (const range of mergeRanges) {
      if (typeof range === 'string') {
        const parsed = parseCellAddress(range)
        if (parsed) addRect(parsed.r1, parsed.c1, parsed.r2, parsed.c2)
        continue
      }
      const top = Number(range?.top)
      const left = Number(range?.left)
      const bottom = Number(range?.bottom)
      const right = Number(range?.right)
      if (!Number.isInteger(top) || !Number.isInteger(left)
        || !Number.isInteger(bottom) || !Number.isInteger(right)) continue
      if (top < 1 || left < 1 || bottom < top || right < left) continue
      addRect(top - 1, left - 1, bottom - 1, right - 1)
    }
  }

  if (Object.keys(merge).length === 0) {
    const internalMerges = (worksheet as unknown as {
      _merges?: Record<string, { model?: ExcelRangeModel }>
    })._merges
    if (internalMerges && typeof internalMerges === 'object') {
      for (const entry of Object.values(internalMerges)) {
        const model = entry?.model
        const top = Number(model?.top)
        const left = Number(model?.left)
        const bottom = Number(model?.bottom)
        const right = Number(model?.right)
        if (!Number.isInteger(top) || !Number.isInteger(left)
          || !Number.isInteger(bottom) || !Number.isInteger(right)) continue
        if (top < 1 || left < 1 || bottom < top || right < left) continue
        addRect(top - 1, left - 1, bottom - 1, right - 1)
      }
    }
  }

  return Object.keys(merge).length > 0 ? merge : undefined
}

/**
 * Fortune Sheet's mergeBorder/selection/canvas require `v.mc` on both the
 * top-left anchor (`{r,c,rs,cs}`) and every covered cell (`{r,c}`) in celldata.
 */
export function applyMergesToCelldata(
  celldata: NonNullable<Sheet['celldata']>,
  merge: NonNullable<Sheet['config']>['merge'],
): void {
  if (!merge) return
  const indexByCoord = new Map<string, number>()
  for (let i = 0; i < celldata.length; i += 1) {
    indexByCoord.set(`${celldata[i].r}_${celldata[i].c}`, i)
  }
  for (const rect of Object.values(merge)) {
    if (!rect) continue
    const { r, c, rs, cs } = rect
    if (!validCellCoord(r, c) || !validCellCoord(r + rs - 1, c + cs - 1)) continue
    for (let row = r; row < r + rs; row += 1) {
      for (let col = c; col < c + cs; col += 1) {
        const mc = row === r && col === c ? { r, c, rs, cs } : { r, c }
        const key = `${row}_${col}`
        const existingIdx = indexByCoord.get(key)
        if (existingIdx !== undefined) {
          const entry = celldata[existingIdx]
          celldata[existingIdx] = { ...entry, v: { ...(entry.v ?? {}), mc } }
        } else {
          indexByCoord.set(key, celldata.length)
          celldata.push({ r: row, c: col, v: { mc } })
        }
      }
    }
  }
}

/** Import ExcelJS worksheet.autoFilter into Fortune Sheet filter_select. */
export function collectFortuneAutoFilter(
  worksheet: ExcelJS.Worksheet,
): Sheet['filter_select'] {
  const raw = worksheet.autoFilter as unknown
  if (!raw) return undefined
  if (typeof raw === 'string') {
    const parsed = parseCellAddress(raw)
    if (!parsed) return undefined
    return { row: [parsed.r1, parsed.r2], column: [parsed.c1, parsed.c2] }
  }
  if (typeof raw === 'object' && 'from' in raw && 'to' in raw) {
    const obj = raw as {
      from?: string | { row?: number; column?: number }
      to?: string | { row?: number; column?: number }
    }
    const resolveEndpoint = (ep: typeof obj.from): { r: number; c: number } | null => {
      if (typeof ep === 'string') {
        const parsed = parseCellAddress(ep)
        return parsed ? { r: parsed.r1, c: parsed.c1 } : null
      }
      if (ep && typeof ep === 'object') {
        const r = Number(ep.row) - 1
        const c = Number(ep.column) - 1
        return validCellCoord(r, c) ? { r, c } : null
      }
      return null
    }
    const start = resolveEndpoint(obj.from)
    const end = resolveEndpoint(obj.to)
    if (!start || !end) return undefined
    return {
      row: [Math.min(start.r, end.r), Math.max(start.r, end.r)],
      column: [Math.min(start.c, end.c), Math.max(start.c, end.c)],
    }
  }
  return undefined
}

/** F2: import column widths and hidden columns (Fortune stores pixels). */
export function collectFortuneColumnConfig(
  worksheet: ExcelJS.Worksheet,
): Pick<NonNullable<Sheet['config']>, 'columnlen' | 'colhidden'> {
  if (!Array.isArray(worksheet.columns)) return {}
  const populatedCols = Number.isFinite(worksheet.columnCount) && worksheet.columnCount > 0
    ? Math.floor(worksheet.columnCount)
    : 0
  const maxColLimit = Math.min(Math.max(populatedCols + 9, 60), EXCEL_MAX_COLUMN + 1)
  let effectiveLength = Math.min(worksheet.columns.length, maxColLimit)

  if (worksheet.columns.length > maxColLimit) {
    const overflowCol = worksheet.columns[maxColLimit]
    const overflowWidth = overflowCol && !overflowCol.hidden ? Number(overflowCol.width) : Number.NaN
    if (Number.isFinite(overflowWidth) && overflowWidth > 0) {
      while (effectiveLength > populatedCols) {
        const trailingCol = worksheet.columns[effectiveLength - 1]
        if (!trailingCol) {
          effectiveLength -= 1
          continue
        }
        if (trailingCol.hidden) break
        const width = Number(trailingCol.width)
        if (!Number.isFinite(width) || width !== overflowWidth) break
        effectiveLength -= 1
      }
    }
  }

  const columnlen: Record<string, number> = {}
  const colhidden: Record<string, number> = {}
  for (let index = 0; index < effectiveLength; index += 1) {
    const column = worksheet.columns[index]
    if (!column) continue
    if (column.hidden) colhidden[String(index)] = 1
    const width = Number(column.width)
    if (Number.isFinite(width) && width > 0) {
      columnlen[String(index)] = excelColumnWidthToPixels(width)
    }
  }
  return {
    ...(Object.keys(columnlen).length > 0 ? { columnlen } : {}),
    ...(Object.keys(colhidden).length > 0 ? { colhidden } : {}),
  }
}

/** F2: map a frozen-pane view to Fortune's top-level frozen descriptor. */
export function collectFortuneFrozen(worksheet: ExcelJS.Worksheet): Sheet['frozen'] {
  const frozenView = worksheet.views?.find(
    (view): view is WorksheetViewFrozen => view?.state === 'frozen',
  )
  if (!frozenView) return undefined

  const xSplit = Number(frozenView.xSplit) || 0
  const ySplit = Number(frozenView.ySplit) || 0
  if (xSplit <= 0 && ySplit <= 0) return undefined

  const type = xSplit > 0 && ySplit > 0
    ? 'rangeBoth'
    : xSplit > 0
      ? 'rangeColumn'
      : 'rangeRow'
  return {
    type,
    // Fortune wants the 0-based index of the LAST frozen row/column; Excel's
    // xSplit/ySplit are the COUNT of frozen columns/rows.
    range: {
      row_focus: Math.max(ySplit - 1, 0),
      column_focus: Math.max(xSplit - 1, 0),
    },
  }
}

export function exportSheetLayout(worksheet: ExcelJS.Worksheet, sheet: Sheet): void {
  if (
    typeof sheet.defaultRowHeight === 'number'
    && Number.isFinite(sheet.defaultRowHeight)
    && sheet.defaultRowHeight > 0
  ) {
    worksheet.properties.defaultRowHeight = sheet.defaultRowHeight / POINT_TO_PIXEL
  }
  if (
    typeof sheet.defaultColWidth === 'number'
    && Number.isFinite(sheet.defaultColWidth)
    && sheet.defaultColWidth > 0
  ) {
    worksheet.properties.defaultColWidth = Math.max(
      1 / EXCEL_COLUMN_WIDTH_PX_FACTOR,
      (sheet.defaultColWidth - EXCEL_COLUMN_WIDTH_PX_PADDING) / EXCEL_COLUMN_WIDTH_PX_FACTOR,
    )
  }
  let maxAuthoredRow = -1
  for (const entry of authoredCells(sheet)) {
    if (validCellCoord(entry.r, entry.c) && entry.r > maxAuthoredRow) {
      maxAuthoredRow = entry.r
    }
  }
  const filterHiddenRows = new Set<string>()
  if (sheet.filter && typeof sheet.filter === 'object') {
    for (const rawEntry of Object.values(sheet.filter)) {
      const entry = rawEntry as Partial<FortuneFilterEntry> | null | undefined
      if (!entry || typeof entry !== 'object' || entry.optionstate === false) continue
      if (entry.rowhidden && typeof entry.rowhidden === 'object') {
        for (const [rowKey, flag] of Object.entries(entry.rowhidden)) {
          if (flag == null) continue
          const rowIndex = Number(rowKey)
          if (Number.isInteger(rowIndex) && rowIndex >= 0 && rowIndex <= maxAuthoredRow) {
            filterHiddenRows.add(rowKey)
          }
        }
      }
    }
  }
  const rowLimits = new Set([
    ...Object.keys(sheet.config?.rowlen ?? {}),
    ...Object.keys(sheet.config?.rowhidden ?? {}),
    ...filterHiddenRows,
  ])
  for (const key of rowLimits) {
    const index = Number(key)
    if (!validCellCoord(index, 0)) continue
    const row = worksheet.getRow(index + 1)
    const pixels = sheet.config?.rowlen?.[key]
    if (pixels !== undefined && Number.isFinite(pixels) && pixels > 0) {
      row.height = pixels / POINT_TO_PIXEL
    }
    if (sheet.config?.rowhidden?.[key] != null || filterHiddenRows.has(key)) {
      row.hidden = true
      // ExcelJS omits bare empty rows from sheet XML unless at least one cell slot exists.
      if (!row.hasValues && row.height === undefined) row.getCell(1)
    }
  }
  const columnLimits = new Set([
    ...Object.keys(sheet.config?.columnlen ?? {}),
    ...Object.keys(sheet.config?.colhidden ?? {}),
  ])
  for (const key of columnLimits) {
    const index = Number(key)
    if (!validCellCoord(0, index)) continue
    const column = worksheet.getColumn(index + 1)
    const pixels = sheet.config?.columnlen?.[key]
    if (pixels !== undefined && Number.isFinite(pixels) && pixels > 0) {
      column.width = Math.max(1 / EXCEL_COLUMN_WIDTH_PX_FACTOR,
        (pixels - EXCEL_COLUMN_WIDTH_PX_PADDING) / EXCEL_COLUMN_WIDTH_PX_FACTOR)
    }
    if (sheet.config?.colhidden?.[key] != null) column.hidden = true
  }
  const filterSelect = sheet.filter_select
  if (
    filterSelect
    && Array.isArray(filterSelect.row) && filterSelect.row.length >= 2
    && Array.isArray(filterSelect.column) && filterSelect.column.length >= 2
  ) {
    const r1 = Math.min(Number(filterSelect.row[0]), Number(filterSelect.row[1]))
    const r2 = Math.max(Number(filterSelect.row[0]), Number(filterSelect.row[1]))
    const c1 = Math.min(Number(filterSelect.column[0]), Number(filterSelect.column[1]))
    const c2 = Math.max(Number(filterSelect.column[0]), Number(filterSelect.column[1]))
    if (validCellCoord(r1, c1) && validCellCoord(r2, c2)) {
      worksheet.autoFilter = `${indexToColumnLetters(c1)}${r1 + 1}:${indexToColumnLetters(c2)}${r2 + 1}`
    }
  }
  const freeze = sheet.frozen
  if (!freeze?.type) return
  const row_focus = freeze.range?.row_focus ?? 0
  const column_focus = freeze.range?.column_focus ?? 0
  const xSplit = ['column', 'rangeColumn', 'both', 'rangeBoth'].includes(freeze.type)
    && validCellCoord(0, column_focus) && column_focus < EXCEL_MAX_COLUMN
    ? column_focus + 1 : 0
  const ySplit = ['row', 'rangeRow', 'both', 'rangeBoth'].includes(freeze.type)
    && validCellCoord(row_focus, 0) && row_focus < EXCEL_MAX_ROW
    ? row_focus + 1 : 0
  if (xSplit || ySplit) worksheet.views = [{ state: 'frozen', xSplit, ySplit }]
}

/* ---- AutoFilter criteria OOXML serialization & import --------------- */

const WAE_AUTOFILTER_EXT_URI = '{7F6B8C5E-3E4A-4B6D-9B2A-8C1F4A2D9E01}'
const WAE_AUTOFILTER_XMLNS = 'http://schemas.office-agentic.local/xlsx/autofilter'
// Strip XML 1.0 illegal control characters (0x00-0x08, 0x0B, 0x0C, 0x0E-0x1F)
// eslint-disable-next-line no-control-regex
const XML_INVALID_CTRL_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g

export type FortuneFilterEntry = {
  caljs: Record<string, unknown>
  rowhidden: Record<string, number>
  optionstate: boolean
  str: number
  edr: number
  cindex: number
  stc: number
  edc: number
}

export type FortuneFilterMap = Record<string, FortuneFilterEntry>

type RawDateGroupItem = {
  year: string
  month?: string
  day?: string
  hour?: string
  minute?: string
  second?: string
  dateTimeGrouping?: string
}

type RawCustomFilterRule = {
  operator: string
  val: string
}

type RawCustomFilters = {
  and: boolean
  filters: RawCustomFilterRule[]
}

type RawFilterColumn = {
  colId: number
  blank: boolean
  values: string[]
  dateGroups: RawDateGroupItem[]
  customFilters?: RawCustomFilters
  rawInnerXml?: string
  hasFiltersTag: boolean
}

type PersistedFortuneFilterItem = {
  colId: number
  rowhidden: number[]
  caljs?: Record<string, unknown>
}

export type RawWorksheetAutoFilter = {
  filterColumns: RawFilterColumn[]
  fortuneFilter?: PersistedFortuneFilterItem[]
}

function escapeXmlText(text: string): string {
  return text
    .replace(XML_INVALID_CTRL_RE, '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;')
}

function escapeXmlAttr(value: string): string {
  return value
    .replace(XML_INVALID_CTRL_RE, '')
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/\r/g, '&#13;')
    .replace(/\n/g, '&#10;')
    .replace(/\t/g, '&#9;')
}

function resolveFilterRange(
  filterSelect: Sheet['filter_select'],
): { r1: number; r2: number; c1: number; c2: number } | null {
  if (
    !filterSelect
    || !Array.isArray(filterSelect.row) || filterSelect.row.length < 2
    || !Array.isArray(filterSelect.column) || filterSelect.column.length < 2
  ) {
    return null
  }
  const r1 = Math.min(Number(filterSelect.row[0]), Number(filterSelect.row[1]))
  const r2 = Math.max(Number(filterSelect.row[0]), Number(filterSelect.row[1]))
  const c1 = Math.min(Number(filterSelect.column[0]), Number(filterSelect.column[1]))
  const c2 = Math.max(Number(filterSelect.column[0]), Number(filterSelect.column[1]))
  if (!validCellCoord(r1, c1) || !validCellCoord(r2, c2)) return null
  return { r1, r2, c1, c2 }
}

function extractFilterCellText(cell: Cell | null | undefined): string | null {
  if (!cell) return null
  if (cell.m !== undefined && cell.m !== null && String(cell.m) !== '') {
    return String(cell.m)
  }
  if (cell.v !== undefined && cell.v !== null && String(cell.v) !== '') {
    return String(cell.v)
  }
  if (cell.ct?.t === 'inlineStr' && Array.isArray(cell.ct.s) && cell.ct.s.length > 0) {
    const joined = cell.ct.s.map((run: { v?: unknown }) => String(run?.v ?? '')).join('')
    return joined.length > 0 ? joined : null
  }
  return null
}

function sanitizeRowHiddenRecord(raw: unknown): Record<string, number> {
  const result: Record<string, number> = {}
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return result
  for (const [key, val] of Object.entries(raw as Record<string, unknown>)) {
    if (val === undefined || val === null) continue
    const rowIndex = Number(key)
    if (!Number.isInteger(rowIndex) || rowIndex < 0 || rowIndex > EXCEL_MAX_ROW) continue
    result[String(rowIndex)] = 0
  }
  return result
}

function sanitizeCaljsRecord(raw: unknown): Record<string, unknown> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
  return { ...(raw as Record<string, unknown>) }
}

type NormalizedDateParts = {
  year: number
  month: number
  day: number
  hour: number
  minute: number
  second: number
  timestamp: number
}

const ISO_DATE_RE = /^(\d{4})[-/](\d{1,2})[-/](\d{1,2})(?:[T\s](\d{1,2}):(\d{1,2})(?::(\d{1,2}))?)?$/

function parseDatePartsFromString(text: string): NormalizedDateParts | null {
  const match = ISO_DATE_RE.exec(text.trim())
  if (!match) return null
  const year = Number(match[1])
  const month = Number(match[2])
  const day = Number(match[3])
  const hour = match[4] !== undefined ? Number(match[4]) : 0
  const minute = match[5] !== undefined ? Number(match[5]) : 0
  const second = match[6] !== undefined ? Number(match[6]) : 0
  if (month < 1 || month > 12 || day < 1 || day > 31) return null
  if (hour > 23 || minute > 59 || second > 59) return null
  const timestamp = Date.UTC(year, month - 1, day, hour, minute, second)
  if (!Number.isFinite(timestamp)) return null
  return { year, month, day, hour, minute, second, timestamp }
}

function extractFilterCellDateParts(
  cell: Cell | null | undefined,
  text: string | null,
): NormalizedDateParts | null {
  if (cell?.ct?.t === 'd' && typeof cell.v === 'number' && Number.isFinite(cell.v)) {
    const date = excelSerialToUtcDate(cell.v)
    if (Number.isFinite(date.getTime())) {
      return {
        year: date.getUTCFullYear(),
        month: date.getUTCMonth() + 1,
        day: date.getUTCDate(),
        hour: date.getUTCHours(),
        minute: date.getUTCMinutes(),
        second: date.getUTCSeconds(),
        timestamp: date.getTime(),
      }
    }
  }
  if (typeof cell?.v === 'string') {
    const parsed = parseDatePartsFromString(cell.v)
    if (parsed) return parsed
  }
  if (text !== null) {
    return parseDatePartsFromString(text)
  }
  return null
}

function matchesDateGroupItem(
  cell: Cell | null | undefined,
  text: string,
  group: RawDateGroupItem,
): boolean {
  const targetYear = Number(group.year)
  if (!Number.isInteger(targetYear)) return false
  const grouping = group.dateTimeGrouping?.toLowerCase()
  const targetMonth = group.month !== undefined ? Number(group.month) : undefined
  const targetDay = group.day !== undefined ? Number(group.day) : undefined
  const targetHour = group.hour !== undefined ? Number(group.hour) : undefined
  const targetMinute = group.minute !== undefined ? Number(group.minute) : undefined
  const targetSecond = group.second !== undefined ? Number(group.second) : undefined

  const parts = extractFilterCellDateParts(cell, text)
  if (parts) {
    if (parts.year !== targetYear) return false
    if (grouping === 'year') return true
    if (targetMonth !== undefined && Number.isInteger(targetMonth) && parts.month !== targetMonth) return false
    if (grouping === 'month') return true
    if (targetDay !== undefined && Number.isInteger(targetDay) && parts.day !== targetDay) return false
    if (grouping === 'day') return true
    if (targetHour !== undefined && Number.isInteger(targetHour) && parts.hour !== targetHour) return false
    if (grouping === 'hour') return true
    if (targetMinute !== undefined && Number.isInteger(targetMinute) && parts.minute !== targetMinute) return false
    if (grouping === 'minute') return true
    if (targetSecond !== undefined && Number.isInteger(targetSecond) && parts.second !== targetSecond) return false
    return true
  }

  let prefix = String(targetYear).padStart(4, '0')
  if (grouping !== 'year' && targetMonth !== undefined && Number.isInteger(targetMonth)) {
    prefix += `-${String(targetMonth).padStart(2, '0')}`
    if (grouping !== 'month' && targetDay !== undefined && Number.isInteger(targetDay)) {
      prefix += `-${String(targetDay).padStart(2, '0')}`
    }
  }
  return text === prefix
    || text.startsWith(`${prefix}-`)
    || text.startsWith(`${prefix}/`)
    || text.startsWith(`${prefix}T`)
    || text.startsWith(`${prefix} `)
}

function compareValuesWithOperator(operator: string, lhs: number | string, rhs: number | string): boolean {
  switch (operator) {
    case 'equal': return lhs === rhs
    case 'notEqual': return lhs !== rhs
    case 'greaterThan': return lhs > rhs
    case 'greaterThanOrEqual': return lhs >= rhs
    case 'lessThan': return lhs < rhs
    case 'lessThanOrEqual': return lhs <= rhs
    default: return true
  }
}

function matchesExcelWildcard(text: string, pattern: string): boolean {
  let regexSource = '^'
  for (let i = 0; i < pattern.length; i += 1) {
    const ch = pattern[i]
    if (ch === '~' && i + 1 < pattern.length) {
      i += 1
      regexSource += pattern[i].replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    } else if (ch === '*') {
      regexSource += '.*'
    } else if (ch === '?') {
      regexSource += '.'
    } else {
      regexSource += ch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    }
  }
  regexSource += '$'
  return new RegExp(regexSource, 'i').test(text)
}

function evaluateCustomFilterRule(
  cell: Cell | null | undefined,
  text: string | null,
  rule: RawCustomFilterRule,
): boolean {
  const operator = rule.operator || 'equal'
  if (text === null) {
    if (operator === 'equal') return rule.val === ''
    if (operator === 'notEqual') return rule.val !== ''
    return false
  }

  const cellDate = extractFilterCellDateParts(cell, text)
  if (cellDate) {
    const ruleDate = parseDatePartsFromString(rule.val)
    if (ruleDate) {
      return compareValuesWithOperator(operator, cellDate.timestamp, ruleDate.timestamp)
    }
    if (cell?.ct?.t === 'd' && rule.val.trim() !== '') {
      const ruleSerial = Number(rule.val)
      if (Number.isFinite(ruleSerial)) {
        const ruleSerialDate = excelSerialToUtcDate(ruleSerial)
        if (Number.isFinite(ruleSerialDate.getTime())) {
          return compareValuesWithOperator(operator, cellDate.timestamp, ruleSerialDate.getTime())
        }
      }
    }
  }

  const ruleTrimmed = rule.val.trim()
  if (ruleTrimmed !== '') {
    const ruleNum = Number(ruleTrimmed)
    if (Number.isFinite(ruleNum)) {
      const cellNum = typeof cell?.v === 'number' && Number.isFinite(cell.v) && cell.ct?.t !== 'd'
        ? cell.v
        : (text.trim() !== '' ? Number(text.trim()) : Number.NaN)
      if (Number.isFinite(cellNum)) {
        return compareValuesWithOperator(operator, cellNum, ruleNum)
      }
    }
  }

  if ((operator === 'equal' || operator === 'notEqual') && /[*?~]/.test(rule.val)) {
    const matched = matchesExcelWildcard(text, rule.val)
    return operator === 'equal' ? matched : !matched
  }

  return compareValuesWithOperator(operator, text.toLowerCase(), rule.val.toLowerCase())
}

function isSafeRawFilterColumnXml(xml: string): boolean {
  return xml.startsWith('<')
    && xml.endsWith('>')
    && !/<\/?(?:[A-Za-z_][\w.-]*:)?(?:filterColumn|autoFilter)\b/i.test(xml)
}

const UNSUPPORTED_FILTER_COLUMN_CHILD_RE = /<(?:[A-Za-z_][\w.-]*:)?(?:dynamicFilter|colorFilter|iconFilter|top10)\b/i

function parseRawAutoFilterFromSheetXml(xml: string): RawWorksheetAutoFilter | null {
  const autoFilterMatch = /<(?:[A-Za-z_][\w.-]*:)?autoFilter\b([^>]*?)(?:\/>|>([\s\S]*?)<\/(?:[A-Za-z_][\w.-]*:)?autoFilter>)/i.exec(xml)
  const inner = autoFilterMatch?.[2]
  if (!inner || !inner.trim()) return null

  const filterColumns: RawFilterColumn[] = []
  const fcRe = /<(?:[A-Za-z_][\w.-]*:)?filterColumn\b([^>]*?)(?:\/>|>([\s\S]*?)<\/(?:[A-Za-z_][\w.-]*:)?filterColumn>)/gi
  let fcMatch: RegExpExecArray | null
  while ((fcMatch = fcRe.exec(inner)) !== null) {
    const attrs = parseXmlAttributes(fcMatch[1] ?? '')
    if (attrs.colId === undefined || attrs.colId === '') continue
    const colId = Number(attrs.colId)
    if (!Number.isInteger(colId) || colId < 0 || colId > EXCEL_MAX_COLUMN) continue
    const body = (fcMatch[2] ?? '').trim()
    if (!body) continue
    // Unsupported `<dynamicFilter>`, `<colorFilter>`, `<top10>`, `<iconFilter>` are skipped gracefully.
    if (UNSUPPORTED_FILTER_COLUMN_CHILD_RE.test(body)) continue

    const filtersMatch = /<(?:[A-Za-z_][\w.-]*:)?filters\b([^>]*?)(?:\/>|>([\s\S]*?)<\/(?:[A-Za-z_][\w.-]*:)?filters>)/i.exec(body)
    if (filtersMatch) {
      const fAttrs = parseXmlAttributes(filtersMatch[1] ?? '')
      const blank = fAttrs.blank === '1' || fAttrs.blank === 'true'
      const fBody = filtersMatch[2] ?? ''
      const values: string[] = []
      const valRe = /<(?:[A-Za-z_][\w.-]*:)?filter\b([^>]*?)\/?>/gi
      let valMatch: RegExpExecArray | null
      while ((valMatch = valRe.exec(fBody)) !== null) {
        const vAttrs = parseXmlAttributes(valMatch[1] ?? '')
        if (vAttrs.val !== undefined) values.push(vAttrs.val)
      }
      const dateGroups: RawDateGroupItem[] = []
      const dateRe = /<(?:[A-Za-z_][\w.-]*:)?dateGroupItem\b([^>]*?)\/?>/gi
      let dateMatch: RegExpExecArray | null
      while ((dateMatch = dateRe.exec(fBody)) !== null) {
        const dAttrs = parseXmlAttributes(dateMatch[1] ?? '')
        if (dAttrs.year !== undefined && /^\d{1,4}$/.test(dAttrs.year)) {
          dateGroups.push({
            year: dAttrs.year,
            ...(dAttrs.month !== undefined ? { month: dAttrs.month } : {}),
            ...(dAttrs.day !== undefined ? { day: dAttrs.day } : {}),
            ...(dAttrs.hour !== undefined ? { hour: dAttrs.hour } : {}),
            ...(dAttrs.minute !== undefined ? { minute: dAttrs.minute } : {}),
            ...(dAttrs.second !== undefined ? { second: dAttrs.second } : {}),
            ...(dAttrs.dateTimeGrouping !== undefined ? { dateTimeGrouping: dAttrs.dateTimeGrouping } : {}),
          })
        }
      }
      filterColumns.push({
        colId,
        blank,
        values,
        dateGroups,
        ...(dateGroups.length > 0 ? { rawInnerXml: body } : {}),
        hasFiltersTag: true,
      })
      continue
    }

    const customFiltersMatch = /<(?:[A-Za-z_][\w.-]*:)?customFilters\b([^>]*?)(?:\/>|>([\s\S]*?)<\/(?:[A-Za-z_][\w.-]*:)?customFilters>)/i.exec(body)
    if (customFiltersMatch) {
      const cfAttrs = parseXmlAttributes(customFiltersMatch[1] ?? '')
      const and = cfAttrs.and === '1' || cfAttrs.and === 'true'
      const cfBody = customFiltersMatch[2] ?? ''
      const rules: RawCustomFilterRule[] = []
      const ruleRe = /<(?:[A-Za-z_][\w.-]*:)?customFilter\b([^>]*?)\/?>/gi
      let ruleMatch: RegExpExecArray | null
      while ((ruleMatch = ruleRe.exec(cfBody)) !== null) {
        const rAttrs = parseXmlAttributes(ruleMatch[1] ?? '')
        rules.push({
          operator: rAttrs.operator || 'equal',
          val: rAttrs.val ?? '',
        })
      }
      if (rules.length > 0) {
        filterColumns.push({
          colId,
          blank: false,
          values: [],
          dateGroups: [],
          customFilters: { and, filters: rules },
          rawInnerXml: body,
          hasFiltersTag: false,
        })
      }
    }
  }

  let fortuneFilter: PersistedFortuneFilterItem[] | undefined
  const extMatch = /<(?:[A-Za-z_][\w.-]*:)?fortuneFilter\b[^>]*>([\s\S]*?)<\/(?:[A-Za-z_][\w.-]*:)?fortuneFilter>/.exec(inner)
  if (extMatch) {
    try {
      const decoded = unescapeXmlText(extMatch[1] ?? '').trim()
      const parsed = JSON.parse(decoded) as unknown
      if (Array.isArray(parsed)) {
        const validItems: PersistedFortuneFilterItem[] = []
        for (const item of parsed) {
          if (!item || typeof item !== 'object') continue
          const obj = item as { colId?: unknown; rowhidden?: unknown; caljs?: unknown }
          const colId = Number(obj.colId)
          if (!Number.isInteger(colId) || colId < 0 || colId > EXCEL_MAX_COLUMN) continue
          const rowhidden = Array.isArray(obj.rowhidden)
            ? obj.rowhidden
                .map((r) => Number(r))
                .filter((r) => Number.isInteger(r) && r >= 0 && r <= EXCEL_MAX_ROW)
            : []
          const caljs = sanitizeCaljsRecord(obj.caljs)
          if (rowhidden.length === 0 && Object.keys(caljs).length === 0) continue
          validItems.push({
            colId,
            rowhidden,
            ...(Object.keys(caljs).length > 0 ? { caljs } : {}),
          })
        }
        if (validItems.length > 0) {
          fortuneFilter = validItems
        }
      }
    } catch {
      // Ignore malformed extension payloads and fall back to standard OOXML filterColumn tags.
    }
  }

  if (filterColumns.length === 0 && !fortuneFilter) return null
  return { filterColumns, fortuneFilter }
}

/**
 * Extract raw OOXML `<autoFilter>` child criteria (`<filterColumn>` and
 * optional `<extLst>` Fortune filter state) for each worksheet in workbook order.
 */
export async function extractRawWorksheetAutoFilters(
  buffer: ArrayBuffer,
  existingZip?: JSZip,
): Promise<Map<number, RawWorksheetAutoFilter> | undefined> {
  let zip: JSZip
  if (existingZip) {
    zip = existingZip
  } else {
    try {
      zip = await JSZip.loadAsync(buffer)
    } catch {
      return undefined
    }
  }

  const workbookXml = await zip.file('xl/workbook.xml')?.async('string')
  const relsXml = await zip.file('xl/_rels/workbook.xml.rels')?.async('string')
  const sheetPaths = workbookXml && relsXml
    ? extractWorkbookWorksheetPaths(workbookXml, relsXml)
    : []

  const result = new Map<number, RawWorksheetAutoFilter>()
  for (let index = 0; index < sheetPaths.length; index += 1) {
    try {
      const primaryPath = sheetPaths[index]
      const file = (primaryPath ? zip.file(primaryPath) : null)
        ?? zip.file(`xl/worksheets/sheet${index + 1}.xml`)
      if (!file) continue
      const xml = await file.async('string')
      if (!/autoFilter/i.test(xml)) continue
      const parsed = parseRawAutoFilterFromSheetXml(xml)
      if (parsed) result.set(index, parsed)
    } catch {
      // Swallow per-sheet parse failures so workbook opening never crashes.
    }
  }
  return result.size > 0 ? result : undefined
}

/**
 * Reconstruct Fortune Sheet's `sheet.filter` map from OOXML `<autoFilter>`
 * criteria so active filter badges, unchecked dropdown items, and Clear Filter
 * work reliably after reopen.
 */
export function collectFortuneAutoFilterCriteria(
  filterSelect: Sheet['filter_select'],
  celldata: NonNullable<Sheet['celldata']>,
  rawAutoFilter: RawWorksheetAutoFilter | undefined,
  sheetRowHidden?: Record<string, number>,
): FortuneFilterMap | undefined {
  if (!rawAutoFilter) return undefined
  const range = resolveFilterRange(filterSelect)
  if (!range) return undefined
  const { r1, r2, c1, c2 } = range
  const maxColId = c2 - c1

  const reconstructed: FortuneFilterMap = {}
  const ooxmlHiddenRows = new Set<number>()
  if (rawAutoFilter.filterColumns.length > 0) {
    let maxPopulatedRow = r1
    const cellByCoord = new Map<string, Cell>()
    for (const entry of celldata) {
      if (!entry?.v) continue
      if (entry.r >= r1 + 1 && entry.r <= r2) {
        if (entry.r > maxPopulatedRow) maxPopulatedRow = entry.r
        if (entry.c >= c1 && entry.c <= c2) {
          cellByCoord.set(`${entry.r}_${entry.c}`, entry.v)
        }
      }
    }

    for (const fc of rawAutoFilter.filterColumns) {
      if (!fc.hasFiltersTag && !fc.customFilters) continue
      if (fc.colId < 0 || fc.colId > maxColId) continue
      const colIndex = c1 + fc.colId
      const rowhidden: Record<string, number> = {}

      const allowedValues = new Set(fc.values)
      for (let r = r1 + 1; r <= maxPopulatedRow; r += 1) {
        const cell = cellByCoord.get(`${r}_${colIndex}`)
        const text = extractFilterCellText(cell)
        let hidden = false
        if (fc.customFilters) {
          const matched = fc.customFilters.and
            ? fc.customFilters.filters.every((rule) => evaluateCustomFilterRule(cell, text, rule))
            : fc.customFilters.filters.some((rule) => evaluateCustomFilterRule(cell, text, rule))
          if (!matched) hidden = true
        } else if (text === null) {
          if (!fc.blank) hidden = true
        } else {
          const rawStr = cell?.v !== undefined && cell?.v !== null ? String(cell.v) : null
          const matched = allowedValues.has(text)
            || (rawStr !== null && allowedValues.has(rawStr))
            || fc.dateGroups.some((group) => matchesDateGroupItem(cell, text, group))
          if (!matched) hidden = true
        }
        if (hidden) {
          rowhidden[String(r)] = 0
          ooxmlHiddenRows.add(r)
        }
      }

      const caljs: Record<string, unknown> = fc.rawInnerXml
        ? { rawFilterColumnXml: fc.rawInnerXml }
        : {}
      reconstructed[String(fc.colId)] = {
        caljs,
        rowhidden,
        optionstate: true,
        str: r1,
        edr: r2,
        cindex: colIndex,
        stc: c1,
        edc: c2,
      }
    }
  }

  const extItems = rawAutoFilter.fortuneFilter
  if (extItems && extItems.length > 0) {
    const fcColIds = new Set(rawAutoFilter.filterColumns.map((fc) => fc.colId))
    const extColIds = new Set<number>()
    const extHiddenRows = new Set<number>()
    let extWithinRange = true
    let hasNonEmptyCaljs = false

    for (const item of extItems) {
      if (item.colId < 0 || item.colId > maxColId) {
        extWithinRange = false
        break
      }
      extColIds.add(item.colId)
      if (Object.keys(sanitizeCaljsRecord(item.caljs)).length > 0) {
        hasNonEmptyCaljs = true
      }
      for (const r of item.rowhidden) {
        if (r < r1 + 1 || r > r2) {
          extWithinRange = false
          break
        }
        extHiddenRows.add(r)
      }
      if (!extWithinRange) break
    }

    const extHiddenSubsetOfSheet = Array.from(extHiddenRows).every(
      (r) => sheetRowHidden?.[String(r)] != null,
    )

    let extConsistentWithOoxml = false
    if (extWithinRange && extHiddenSubsetOfSheet) {
      if (fcColIds.size === 0) {
        extConsistentWithOoxml = extHiddenRows.size > 0 && hasNonEmptyCaljs
      } else {
        const colIdsMatch = fcColIds.size === extColIds.size
          && Array.from(extColIds).every((id) => fcColIds.has(id))
        const hiddenUnionMatchesOoxml = extHiddenRows.size === ooxmlHiddenRows.size
          && Array.from(extHiddenRows).every((r) => ooxmlHiddenRows.has(r))
        extConsistentWithOoxml = colIdsMatch && hiddenUnionMatchesOoxml
      }
    }

    if (extConsistentWithOoxml) {
      const restored: FortuneFilterMap = {}
      for (const item of extItems) {
        if (item.colId < 0 || item.colId > maxColId) continue
        const rowhidden: Record<string, number> = {}
        for (const r of item.rowhidden) {
          if (r >= r1 + 1 && r <= r2) {
            rowhidden[String(r)] = 0
          }
        }
        const caljs = sanitizeCaljsRecord(item.caljs)
        if (Object.keys(rowhidden).length === 0 && Object.keys(caljs).length === 0) continue
        restored[String(item.colId)] = {
          caljs,
          rowhidden,
          optionstate: true,
          str: r1,
          edr: r2,
          cindex: c1 + item.colId,
          stc: c1,
          edc: c2,
        }
      }
      if (Object.keys(restored).length > 0) return restored
    }
  }

  if (rawAutoFilter.filterColumns.length === 0) return undefined

  if (sheetRowHidden) {
    for (const r of ooxmlHiddenRows) {
      if (sheetRowHidden[String(r)] == null) {
        sheetRowHidden[String(r)] = 0
      }
    }
  }

  return Object.keys(reconstructed).length > 0 ? reconstructed : undefined
}

/**
 * ExcelJS 4.4.0 only emits a self-closing `<autoFilter ref="..."/>` leaf node.
 * Patch worksheets that have active `sheet.filter` criteria so exported XLSX
 * files carry standard OOXML `<filterColumn>` elements (for Excel interop)
 * plus a compact `<extLst>` Fortune filter state (for lossless round-trip).
 */
export type PendingAutoFilterPatch = {
  ref: string
  innerXml: string
}

export function collectPendingAutoFilterPatches(
  workbook: ExcelJS.Workbook,
  sheets: readonly Sheet[],
): Map<string, PendingAutoFilterPatch> {
  const pendingBySheetPath = new Map<string, PendingAutoFilterPatch>()

  for (const [index, sheet] of sheets.entries()) {
    const worksheet = workbook.worksheets[index]
    if (!worksheet) continue
    const range = resolveFilterRange(sheet.filter_select)
    if (!range) continue
    const rawFilter = sheet.filter
    if (!rawFilter || typeof rawFilter !== 'object') continue

    const { r1, r2, c1, c2 } = range
    const maxColId = c2 - c1
    const activeEntries: Array<{
      colId: number
      rowhidden: Record<string, number>
      caljs: Record<string, unknown>
    }> = []

    for (const [key, rawEntry] of Object.entries(rawFilter)) {
      if (!rawEntry || typeof rawEntry !== 'object') continue
      const entry = rawEntry as Partial<FortuneFilterEntry>
      if (entry.optionstate === false) continue
      const colId = Number.isInteger(entry.cindex)
        ? Number(entry.cindex) - c1
        : Number(key)
      if (!Number.isInteger(colId) || colId < 0 || colId > maxColId) continue
      const rowhidden = sanitizeRowHiddenRecord(entry.rowhidden)
      const caljs = sanitizeCaljsRecord(entry.caljs)
      if (Object.keys(rowhidden).length === 0 && Object.keys(caljs).length === 0) continue
      activeEntries.push({ colId, rowhidden, caljs })
    }

    if (activeEntries.length === 0) continue
    activeEntries.sort((a, b) => a.colId - b.colId)

    let maxAuthoredRowInRange = r1
    const cellByCoord = new Map<string, Cell>()
    for (const entry of authoredCells(sheet)) {
      if (entry.r >= r1 + 1 && entry.r <= r2 && entry.v) {
        if (entry.r > maxAuthoredRowInRange) maxAuthoredRowInRange = entry.r
        if (entry.c >= c1 && entry.c <= c2) {
          cellByCoord.set(`${entry.r}_${entry.c}`, entry.v)
        }
      }
    }

    const filterColumnXmlParts: string[] = []
    const extPayload: PersistedFortuneFilterItem[] = []

    for (const { colId, rowhidden, caljs } of activeEntries) {
      const preservedInnerXml = typeof caljs.rawFilterColumnXml === 'string'
        ? caljs.rawFilterColumnXml.replace(XML_INVALID_CTRL_RE, '').trim()
        : ''
      if (preservedInnerXml && isSafeRawFilterColumnXml(preservedInnerXml)) {
        filterColumnXmlParts.push(`<filterColumn colId="${colId}">${preservedInnerXml}</filterColumn>`)
      } else {
        const colIndex = c1 + colId
        const visibleValues = new Set<string>()
        let hasVisibleBlank = false

        for (let r = r1 + 1; r <= maxAuthoredRowInRange; r += 1) {
          if (String(r) in rowhidden) continue
          const text = extractFilterCellText(cellByCoord.get(`${r}_${colIndex}`))
          if (text === null) {
            hasVisibleBlank = true
          } else {
            visibleValues.add(text)
          }
        }

        const blankAttr = hasVisibleBlank ? ' blank="1"' : ''
        if (visibleValues.size === 0) {
          filterColumnXmlParts.push(`<filterColumn colId="${colId}"><filters${blankAttr}/></filterColumn>`)
        } else {
          const filterItemsXml = Array.from(visibleValues)
            .map((value) => `<filter val="${escapeXmlAttr(value)}"/>`)
            .join('')
          filterColumnXmlParts.push(
            `<filterColumn colId="${colId}"><filters${blankAttr}>${filterItemsXml}</filters></filterColumn>`,
          )
        }
      }

      const hiddenRowList = Object.keys(rowhidden)
        .map(Number)
        .filter((r) => r <= maxAuthoredRowInRange)
        .sort((a, b) => a - b)
      extPayload.push({
        colId,
        rowhidden: hiddenRowList,
        ...(Object.keys(caljs).length > 0 ? { caljs } : {}),
      })
    }

    const extXml = `<extLst><ext uri="${WAE_AUTOFILTER_EXT_URI}" xmlns:wae="${WAE_AUTOFILTER_XMLNS}"><wae:fortuneFilter>${escapeXmlText(JSON.stringify(extPayload))}</wae:fortuneFilter></ext></extLst>`
    const ref = `${indexToColumnLetters(c1)}${r1 + 1}:${indexToColumnLetters(c2)}${r2 + 1}`
    pendingBySheetPath.set(`xl/worksheets/sheet${worksheet.id}.xml`, {
      ref,
      innerXml: `${filterColumnXmlParts.join('')}${extXml}`,
    })
  }

  return pendingBySheetPath
}

export async function applyAutoFilterPatchesToZip(
  zip: JSZip,
  pendingBySheetPath: Map<string, PendingAutoFilterPatch>,
): Promise<boolean> {
  let modified = false
  for (const [sheetPath, { ref, innerXml }] of pendingBySheetPath) {
    const file = zip.file(sheetPath)
    if (!file) continue
    const xml = await file.async('string')
    const escapedRef = escapeXmlAttr(ref)
    const exactLeaf = `<autoFilter ref="${escapedRef}"/>`
    let nextXml: string
    if (xml.includes(exactLeaf)) {
      nextXml = xml.replace(exactLeaf, () => `<autoFilter ref="${escapedRef}">${innerXml}</autoFilter>`)
    } else if (/<(?:[A-Za-z_][\w.-]*:)?autoFilter\b[^>]*\/>/i.test(xml)) {
      nextXml = xml.replace(
        /<((?:[A-Za-z_][\w.-]*:)?autoFilter)\b([^>]*)\/>/i,
        (_m, tag: string, attrs: string) => `<${tag}${attrs}>${innerXml}</${tag}>`,
      )
    } else {
      continue
    }
    if (nextXml !== xml) {
      zip.file(sheetPath, nextXml)
      modified = true
    }
  }
  return modified
}

/**
 * ExcelJS 4.4.0 only emits a self-closing `<autoFilter ref="..."/>` leaf node.
 * Patch worksheets that have active `sheet.filter` criteria so exported XLSX
 * files carry standard OOXML `<filterColumn>` elements (for Excel interop)
 * plus a compact `<extLst>` Fortune filter state (for lossless round-trip).
 */
export async function patchAutoFilterCriteriaInXlsxBuffer(
  workbook: ExcelJS.Workbook,
  sheets: readonly Sheet[],
  buffer: ArrayBuffer,
): Promise<ArrayBuffer> {
  const pendingBySheetPath = collectPendingAutoFilterPatches(workbook, sheets)
  if (pendingBySheetPath.size === 0) return buffer

  const zip = await JSZip.loadAsync(buffer)
  const modified = await applyAutoFilterPatchesToZip(zip, pendingBySheetPath)

  if (!modified) return buffer
  return zip.generateAsync({ type: 'arraybuffer', compression: 'DEFLATE' })
}
