import ExcelJS from 'exceljs'
import type { WorksheetViewFrozen } from 'exceljs'
import type { Sheet } from '@fortune-sheet/core'
import { EXCEL_COLUMN_WIDTH_PX_FACTOR, EXCEL_COLUMN_WIDTH_PX_PADDING, EXCEL_MAX_COLUMN, EXCEL_MAX_ROW, POINT_TO_PIXEL, excelColumnWidthToPixels, type ExcelRangeModel, validCellCoord } from './xlsx-coordinates'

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
  const mergeRanges = worksheet.model.merges as unknown as ExcelRangeModel[] | undefined
  if (!Array.isArray(mergeRanges) || mergeRanges.length === 0) return undefined

  const merge: NonNullable<NonNullable<Sheet['config']>['merge']> = {}
  for (const range of mergeRanges) {
    const top = Number(range?.top)
    const left = Number(range?.left)
    const bottom = Number(range?.bottom)
    const right = Number(range?.right)
    if (!Number.isInteger(top) || !Number.isInteger(left)
      || !Number.isInteger(bottom) || !Number.isInteger(right)) continue
    if (top < 1 || left < 1 || bottom < top || right < left) continue

    const r = top - 1
    const c = left - 1
    const rs = bottom - top + 1
    const cs = right - left + 1
    if (rs === 1 && cs === 1) continue
    if (r + rs - 1 > EXCEL_MAX_ROW || c + cs - 1 > EXCEL_MAX_COLUMN) continue

    merge[`${r}_${c}`] = { r, c, rs, cs }
  }

  return Object.keys(merge).length > 0 ? merge : undefined
}

/** F2: import column widths and hidden columns (Fortune stores pixels). */
export function collectFortuneColumnConfig(
  worksheet: ExcelJS.Worksheet,
): Pick<NonNullable<Sheet['config']>, 'columnlen' | 'colhidden'> {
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
    if (sheet.config?.rowhidden?.[key] === 1) row.hidden = true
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
    if (sheet.config?.colhidden?.[key] === 1) column.hidden = true
  }
  const freeze = sheet.frozen
  if (!freeze?.range) return
  const { row_focus, column_focus } = freeze.range
  const xSplit = ['column', 'rangeColumn', 'both', 'rangeBoth'].includes(freeze.type)
    && validCellCoord(0, column_focus) && column_focus < EXCEL_MAX_COLUMN
    ? column_focus + 1 : 0
  const ySplit = ['row', 'rangeRow', 'both', 'rangeBoth'].includes(freeze.type)
    && validCellCoord(row_focus, 0) && row_focus < EXCEL_MAX_ROW
    ? row_focus + 1 : 0
  if (xSplit || ySplit) worksheet.views = [{ state: 'frozen', xSplit, ySplit }]
}
