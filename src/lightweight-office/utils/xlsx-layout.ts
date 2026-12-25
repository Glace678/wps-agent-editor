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
  const columnlen: Record<string, number> = {}
  const colhidden: Record<string, number> = {}
  if (Array.isArray(worksheet.columns)) {
    worksheet.columns.forEach((column, index) => {
      if (!column) return
      if (column.hidden) colhidden[String(index)] = 1
      const width = Number(column.width)
      if (Number.isFinite(width) && width > 0) {
        columnlen[String(index)] = excelColumnWidthToPixels(width)
      }
    })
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
  const rowLimits = new Set([
    ...Object.keys(sheet.config?.rowlen ?? {}),
    ...Object.keys(sheet.config?.rowhidden ?? {}),
  ])
  for (const key of rowLimits) {
    const index = Number(key)
    if (!validCellCoord(index, 0)) continue
    const row = worksheet.getRow(index + 1)
    const pixels = sheet.config?.rowlen?.[key]
    if (pixels !== undefined && Number.isFinite(pixels) && pixels > 0) {
      row.height = pixels / POINT_TO_PIXEL
    }
    if (sheet.config?.rowhidden?.[key] != null) {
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
