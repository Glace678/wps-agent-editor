import ExcelJS from 'exceljs'
import type { WorksheetViewFrozen } from 'exceljs'
import type { Sheet } from '@fortune-sheet/core'
import { EXCEL_COLUMN_WIDTH_PX_FACTOR, EXCEL_COLUMN_WIDTH_PX_PADDING, EXCEL_MAX_COLUMN, EXCEL_MAX_ROW, POINT_TO_PIXEL, excelColumnWidthToPixels, indexToColumnLetters, parseCellAddress, type ExcelRangeModel, validCellCoord } from './xlsx-coordinates'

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

export interface RawAutoFilterColumn {
  colId: number
  values: string[]
  includeBlank: boolean
}

export interface PendingAutoFilterPatch {
  ref: string
  columns: RawAutoFilterColumn[]
}

interface FortuneFilterEntry {
  caljs?: Record<string, unknown>
  rowhidden?: Record<string, number>
  optionstate?: boolean
  str?: number
  edr?: number
  cindex?: number
  stc?: number
  edc?: number
}

const XML_ENTITY_RE = /&(?:#x([0-9a-fA-F]+)|#(\d+)|([a-zA-Z]+));/g
// Strip XML 1.0 illegal control characters (0x00-0x08, 0x0B, 0x0C, 0x0E-0x1F)
// eslint-disable-next-line no-control-regex
const XML_INVALID_CTRL_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g

function decodeXmlEntities(text: string): string {
  if (!text.includes('&')) return text
  return text.replace(XML_ENTITY_RE, (full, hex?: string, dec?: string, named?: string) => {
    if (hex) {
      const code = Number.parseInt(hex, 16)
      return Number.isFinite(code) && code >= 0 && code <= 0x10ffff
        ? String.fromCodePoint(code)
        : full
    }
    if (dec) {
      const code = Number.parseInt(dec, 10)
      return Number.isFinite(code) && code >= 0 && code <= 0x10ffff
        ? String.fromCodePoint(code)
        : full
    }
    switch (named) {
      case 'amp': return '&'
      case 'lt': return '<'
      case 'gt': return '>'
      case 'quot': return '"'
      case 'apos': return '\''
      default: return full
    }
  })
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

function parseXmlAttributes(attrText: string): Record<string, string> {
  const attrs: Record<string, string> = {}
  const re = /([A-Za-z_][\w:.-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/g
  let match: RegExpExecArray | null
  while ((match = re.exec(attrText)) !== null) {
    attrs[match[1]] = decodeXmlEntities(match[2] ?? match[3] ?? '')
  }
  return attrs
}

function parseXmlBool(value: string | undefined): boolean {
  return value === '1' || value === 'true'
}

function normalizeWorkbookRelTarget(target: string): string {
  const cleaned = target.trim().replace(/\\/g, '/').replace(/^\/+/, '').replace(/^\.\//, '')
  return cleaned.startsWith('xl/') ? cleaned : `xl/${cleaned}`
}

/** Parse `<autoFilter><filterColumn>` value lists from a worksheet XML string. */
export function parseAutoFilterColumnsFromSheetXml(xml: string): RawAutoFilterColumn[] {
  const autoFilterRe = /<(?:[A-Za-z_][\w.-]*:)?autoFilter\b([^>]*?)(?:\/>|>([\s\S]*?)<\/(?:[A-Za-z_][\w.-]*:)?autoFilter>)/i
  const autoFilterMatch = autoFilterRe.exec(xml)
  const autoFilterBody = autoFilterMatch?.[2]
  if (!autoFilterBody) return []

  const columns: RawAutoFilterColumn[] = []
  const filterColRe = /<(?:[A-Za-z_][\w.-]*:)?filterColumn\b([^>]*?)(?:\/>|>([\s\S]*?)<\/(?:[A-Za-z_][\w.-]*:)?filterColumn>)/gi
  let colMatch: RegExpExecArray | null
  while ((colMatch = filterColRe.exec(autoFilterBody)) !== null) {
    const colAttrs = parseXmlAttributes(colMatch[1] ?? '')
    const rawColId = colAttrs.colId
    if (rawColId === undefined || rawColId === '') continue
    const colId = Number(rawColId)
    if (!Number.isInteger(colId) || colId < 0 || colId > EXCEL_MAX_COLUMN) continue

    const colBody = colMatch[2]
    if (!colBody) continue

    // Only parse value-list `<filters>`; unsupported `<customFilters>`,
    // `<dynamicFilter>`, `<colorFilter>`, `<top10>`, `<iconFilter>` are skipped gracefully.
    const filtersMatch = /<(?:[A-Za-z_][\w.-]*:)?filters\b([^>]*?)(?:\/>|>([\s\S]*?)<\/(?:[A-Za-z_][\w.-]*:)?filters>)/i.exec(colBody)
    if (!filtersMatch) continue

    const filtersAttrs = parseXmlAttributes(filtersMatch[1] ?? '')
    const includeBlank = parseXmlBool(filtersAttrs.blank)
    const filtersBody = filtersMatch[2] ?? ''

    const values: string[] = []
    const seen = new Set<string>()
    const filterItemRe = /<(?:[A-Za-z_][\w.-]*:)?filter\b([^>]*?)\/?>/gi
    let itemMatch: RegExpExecArray | null
    while ((itemMatch = filterItemRe.exec(filtersBody)) !== null) {
      const itemAttrs = parseXmlAttributes(itemMatch[1] ?? '')
      if (itemAttrs.val === undefined) continue
      if (!seen.has(itemAttrs.val)) {
        seen.add(itemAttrs.val)
        values.push(itemAttrs.val)
      }
    }

    if (values.length > 0 || includeBlank) {
      columns.push({ colId, values, includeBlank })
    }
  }
  return columns
}

/** Extract OOXML `<autoFilter><filterColumn>` value lists per worksheet index from an XLSX buffer. */
export async function extractRawWorksheetAutoFilters(
  buffer: ArrayBuffer,
): Promise<Map<number, RawAutoFilterColumn[]> | undefined> {
  try {
    const { default: JSZip } = await import('jszip')
    const zip = await JSZip.loadAsync(buffer)

    const sheetPaths: string[] = []
    const workbookXml = await zip.file('xl/workbook.xml')?.async('string')
    const relsXml = await zip.file('xl/_rels/workbook.xml.rels')?.async('string')
    if (workbookXml && relsXml) {
      const relTargets = new Map<string, string>()
      const relRe = /<(?:[A-Za-z_][\w.-]*:)?Relationship\b([^>]*?)\/?>/gi
      let relMatch: RegExpExecArray | null
      while ((relMatch = relRe.exec(relsXml)) !== null) {
        const attrs = parseXmlAttributes(relMatch[1] ?? '')
        if (attrs.Id && attrs.Target) {
          relTargets.set(attrs.Id, normalizeWorkbookRelTarget(attrs.Target))
        }
      }
      const sheetRe = /<(?:[A-Za-z_][\w.-]*:)?sheet\b([^>]*?)\/?>/gi
      let sheetMatch: RegExpExecArray | null
      while ((sheetMatch = sheetRe.exec(workbookXml)) !== null) {
        const attrs = parseXmlAttributes(sheetMatch[1] ?? '')
        const relId = attrs['r:id'] ?? attrs.id
        const target = relId ? relTargets.get(relId) : undefined
        sheetPaths.push(target ?? '')
      }
    }

    const result = new Map<number, RawAutoFilterColumn[]>()
    for (let index = 0; index < sheetPaths.length; index += 1) {
      try {
        const primaryPath = sheetPaths[index]
        const file = (primaryPath ? zip.file(primaryPath) : null)
          ?? zip.file(`xl/worksheets/sheet${index + 1}.xml`)
        if (!file) continue
        const xml = await file.async('string')
        if (!xml.includes('filterColumn')) continue
        const columns = parseAutoFilterColumnsFromSheetXml(xml)
        if (columns.length > 0) {
          result.set(index, columns)
        }
      } catch {
        // Swallow per-sheet parse failures so workbook opening never crashes.
      }
    }
    return result.size > 0 ? result : undefined
  } catch {
    return undefined
  }
}

function getCellFilterString(cell: NonNullable<Sheet['celldata']>[number]['v'] | undefined): string | null {
  if (!cell) return null
  if (cell.ct?.t === 'inlineStr' && Array.isArray(cell.ct.s)) {
    const joined = cell.ct.s.map((run: { v?: unknown }) => String(run?.v ?? '')).join('')
    return joined === '' ? null : joined
  }
  if (cell.m !== undefined && cell.m !== null && String(cell.m) !== '') {
    return String(cell.m)
  }
  if (cell.v !== undefined && cell.v !== null && String(cell.v) !== '') {
    return String(cell.v)
  }
  return null
}

function cellMatchesFilterValues(
  cell: NonNullable<Sheet['celldata']>[number]['v'] | undefined,
  allowedValues: Set<string>,
  includeBlank: boolean,
): boolean {
  const display = getCellFilterString(cell)
  if (display === null) return includeBlank
  if (allowedValues.has(display)) return true
  if (cell?.v !== undefined && cell?.v !== null && allowedValues.has(String(cell.v))) {
    return true
  }
  return false
}

/**
 * Populate Fortune Sheet's `sheet.filter` structure (and ensure filtered rows are
 * marked in `rowhidden`) from parsed OOXML `<filterColumn>` value lists.
 */
export function collectFortuneAutoFilterCriteria(
  filterSelect: Sheet['filter_select'],
  rawColumns: RawAutoFilterColumn[] | undefined,
  celldata: NonNullable<Sheet['celldata']>,
  rowhidden: Record<string, number>,
): Sheet['filter'] {
  if (!filterSelect || !rawColumns || rawColumns.length === 0) return undefined
  if (
    !Array.isArray(filterSelect.row) || filterSelect.row.length < 2
    || !Array.isArray(filterSelect.column) || filterSelect.column.length < 2
  ) {
    return undefined
  }
  const str = Math.min(Number(filterSelect.row[0]), Number(filterSelect.row[1]))
  const edr = Math.max(Number(filterSelect.row[0]), Number(filterSelect.row[1]))
  const stc = Math.min(Number(filterSelect.column[0]), Number(filterSelect.column[1]))
  const edc = Math.max(Number(filterSelect.column[0]), Number(filterSelect.column[1]))
  if (!validCellCoord(str, stc) || !validCellCoord(edr, edc)) return undefined

  const targetCols = new Set<number>()
  for (const col of rawColumns) {
    const cindex = stc + col.colId
    if (cindex >= stc && cindex <= edc && validCellCoord(str, cindex)) {
      targetCols.add(cindex)
    }
  }
  if (targetCols.size === 0) return undefined

  const cellByCoord = new Map<string, NonNullable<Sheet['celldata']>[number]['v']>()
  for (const entry of celldata) {
    if (entry.r > str && entry.r <= edr && targetCols.has(entry.c)) {
      cellByCoord.set(`${entry.r}_${entry.c}`, entry.v)
    }
  }

  const filter: Record<string, FortuneFilterEntry> = {}
  for (const col of rawColumns) {
    const cindex = stc + col.colId
    if (cindex < stc || cindex > edc || !validCellCoord(str, cindex)) continue
    const allowedValues = new Set(col.values)
    const colRowHidden: Record<string, number> = {}
    for (let r = str + 1; r <= edr; r += 1) {
      const cell = cellByCoord.get(`${r}_${cindex}`)
      if (!cellMatchesFilterValues(cell, allowedValues, col.includeBlank)) {
        colRowHidden[String(r)] = 0
        if (rowhidden[String(r)] == null) {
          rowhidden[String(r)] = 0
        }
      }
    }
    filter[String(col.colId)] = {
      caljs: {},
      rowhidden: colRowHidden,
      optionstate: true,
      str,
      edr,
      cindex,
      stc,
      edc,
    }
  }

  return Object.keys(filter).length > 0 ? filter : undefined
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
  const columnlen: Record<string, number> = {}
  const colhidden: Record<string, number> = {}
  worksheet.columns.forEach((column, index) => {
    if (!column) return
    if (column.hidden) colhidden[String(index)] = 1
    const width = Number(column.width)
    if (Number.isFinite(width) && width > 0) {
      columnlen[String(index)] = excelColumnWidthToPixels(width)
    }
  })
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
    ? 'both'
    : xSplit > 0
      ? 'column'
      : 'row'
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
  const filterHiddenRows = new Set<string>()
  if (sheet.filter && typeof sheet.filter === 'object') {
    for (const rawEntry of Object.values(sheet.filter)) {
      const entry = rawEntry as FortuneFilterEntry | null | undefined
      if (!entry || typeof entry !== 'object' || entry.optionstate === false) continue
      if (entry.rowhidden && typeof entry.rowhidden === 'object') {
        for (const [rowKey, flag] of Object.entries(entry.rowhidden)) {
          if (flag != null) filterHiddenRows.add(rowKey)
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

/**
 * Derive OOXML `<filterColumn>` value lists from Fortune Sheet's `sheet.filter`
 * and `sheet.filter_select` so exported workbooks preserve active column criteria.
 */
export function collectExportAutoFilterColumns(
  sheet: Sheet,
  cells: NonNullable<Sheet['celldata']>,
): PendingAutoFilterPatch | undefined {
  const filterMap = sheet.filter
  const filterSelect = sheet.filter_select
  if (!filterMap || typeof filterMap !== 'object' || !filterSelect) return undefined
  if (
    !Array.isArray(filterSelect.row) || filterSelect.row.length < 2
    || !Array.isArray(filterSelect.column) || filterSelect.column.length < 2
  ) {
    return undefined
  }
  const str = Math.min(Number(filterSelect.row[0]), Number(filterSelect.row[1]))
  const edr = Math.max(Number(filterSelect.row[0]), Number(filterSelect.row[1]))
  const stc = Math.min(Number(filterSelect.column[0]), Number(filterSelect.column[1]))
  const edc = Math.max(Number(filterSelect.column[0]), Number(filterSelect.column[1]))
  if (!validCellCoord(str, stc) || !validCellCoord(edr, edc)) return undefined

  const activeEntries: Array<{
    colId: number
    cindex: number
    hiddenRows: Set<number>
  }> = []
  const seenColIds = new Set<number>()

  for (const [key, rawEntry] of Object.entries(filterMap)) {
    const entry = rawEntry as FortuneFilterEntry | null | undefined
    if (!entry || typeof entry !== 'object') continue
    if (entry.optionstate === false) continue

    const hiddenRows = new Set<number>()
    if (entry.rowhidden && typeof entry.rowhidden === 'object') {
      for (const [rowKey, flag] of Object.entries(entry.rowhidden)) {
        if (flag == null) continue
        const rowNum = Number(rowKey)
        if (Number.isInteger(rowNum) && rowNum > str && rowNum <= edr) {
          hiddenRows.add(rowNum)
        }
      }
    }
    if (entry.optionstate === undefined && hiddenRows.size === 0) continue

    let colId: number | undefined
    if (typeof entry.cindex === 'number' && Number.isInteger(entry.cindex)) {
      const derived = entry.cindex - stc
      if (derived >= 0 && stc + derived <= edc) colId = derived
    }
    if (colId === undefined) {
      const parsedKey = Number(key)
      if (Number.isInteger(parsedKey) && parsedKey >= 0 && stc + parsedKey <= edc) {
        colId = parsedKey
      }
    }
    if (colId === undefined || seenColIds.has(colId)) continue
    seenColIds.add(colId)
    activeEntries.push({ colId, cindex: stc + colId, hiddenRows })
  }

  if (activeEntries.length === 0) return undefined

  const targetCols = new Set(activeEntries.map((item) => item.cindex))
  const cellByCoord = new Map<string, NonNullable<Sheet['celldata']>[number]['v']>()
  for (const cell of cells) {
    if (cell.r > str && cell.r <= edr && targetCols.has(cell.c)) {
      cellByCoord.set(`${cell.r}_${cell.c}`, cell.v)
    }
  }

  const columns: RawAutoFilterColumn[] = []
  for (const active of activeEntries) {
    const otherHidden = new Set<number>()
    for (const other of activeEntries) {
      if (other.colId === active.colId) continue
      for (const r of other.hiddenRows) otherHidden.add(r)
    }

    const collectVisible = (respectOtherColumns: boolean): { values: string[]; includeBlank: boolean } => {
      const values: string[] = []
      const seenValues = new Set<string>()
      let includeBlank = false
      for (let r = str + 1; r <= edr; r += 1) {
        if (active.hiddenRows.has(r)) continue
        if (respectOtherColumns && otherHidden.has(r)) continue
        const strVal = getCellFilterString(cellByCoord.get(`${r}_${active.cindex}`))
        if (strVal === null) {
          includeBlank = true
        } else if (!seenValues.has(strVal)) {
          seenValues.add(strVal)
          values.push(strVal)
        }
      }
      return { values, includeBlank }
    }

    let collected = collectVisible(true)
    if (collected.values.length === 0 && !collected.includeBlank && otherHidden.size > 0) {
      collected = collectVisible(false)
    }
    columns.push({
      colId: active.colId,
      values: collected.values,
      includeBlank: collected.includeBlank,
    })
  }

  columns.sort((a, b) => a.colId - b.colId)
  const ref = `${indexToColumnLetters(stc)}${str + 1}:${indexToColumnLetters(edc)}${edr + 1}`
  return { ref, columns }
}

function serializeFilterColumnsXml(columns: RawAutoFilterColumn[]): string {
  return columns
    .map((col) => {
      const blankAttr = col.includeBlank ? ' blank="1"' : ''
      if (col.values.length === 0) {
        return `<filterColumn colId="${col.colId}"><filters${blankAttr}/></filterColumn>`
      }
      const items = col.values
        .map((val) => `<filter val="${escapeXmlAttr(val)}"/>`)
        .join('')
      return `<filterColumn colId="${col.colId}"><filters${blankAttr}>${items}</filters></filterColumn>`
    })
    .join('')
}

/**
 * ExcelJS writes `<autoFilter ref="..."/>` as a leaf node without `<filterColumn>`
 * children. Patch those elements when active column criteria exist so exported
 * workbooks preserve value filters in valid OOXML.
 */
export async function patchAutoFilterColumnsInXlsxBuffer(
  workbook: ExcelJS.Workbook,
  pendingBySheetIndex: Map<number, PendingAutoFilterPatch>,
  buffer: ArrayBuffer,
): Promise<ArrayBuffer> {
  if (pendingBySheetIndex.size === 0) return buffer

  const pendingBySheetPath = new Map<string, PendingAutoFilterPatch>()
  workbook.worksheets.forEach((worksheet, index) => {
    const patch = pendingBySheetIndex.get(index)
    if (patch && patch.columns.length > 0) {
      pendingBySheetPath.set(`xl/worksheets/sheet${worksheet.id}.xml`, patch)
    }
  })
  if (pendingBySheetPath.size === 0) return buffer

  const { default: JSZip } = await import('jszip')
  const zip = await JSZip.loadAsync(buffer)
  let modified = false

  for (const [sheetPath, patch] of pendingBySheetPath) {
    const file = zip.file(sheetPath)
    if (!file) continue
    const xml = await file.async('string')
    const escapedRef = escapeXmlAttr(patch.ref)
    const emptyTag = `<autoFilter ref="${escapedRef}"/>`
    const fullTag = `<autoFilter ref="${escapedRef}">${serializeFilterColumnsXml(patch.columns)}</autoFilter>`
    let nextXml = xml
    if (xml.includes(emptyTag)) {
      nextXml = xml.replace(emptyTag, fullTag)
    } else {
      const replaced = xml.replace(/<autoFilter\b[^>]*\/>/, fullTag)
      if (replaced !== xml) nextXml = replaced
    }
    if (nextXml !== xml) {
      zip.file(sheetPath, nextXml)
      modified = true
    }
  }

  if (!modified) return buffer
  return zip.generateAsync({ type: 'arraybuffer', compression: 'DEFLATE' })
}
