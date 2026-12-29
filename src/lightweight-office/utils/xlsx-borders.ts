import ExcelJS from 'exceljs'
import type { Sheet } from '@fortune-sheet/core'
import { fortuneColorToArgb, normalizeRgb, resolveExcelColor, type ExtendedExcelColor } from './xlsx-cell-formats'
import { EXCEL_MAX_COLUMN, EXCEL_MAX_ROW, validCellCoord } from './xlsx-coordinates'

/* ------------------------------------------------------------------ *
 * wps_04 F2: borders, images, comments, data validation and
 * conditional formatting. Fortune Sheet stores borders as per-cell
 * borderInfo entries whose `style` is one of the numeric line codes
 * used by its canvas renderer:
 * 1 Thin, 2 Hair, 3 Dotted, 4 Dashed, 5 DashDot, 6 DashDotDot,
 * 7 Double, 8 Medium, 9 MediumDashed, 10 MediumDashDot,
 * 11 MediumDashDotDot, 12 SlantedDashDot, 13 Thick.
 * ------------------------------------------------------------------ */
const EXCEL_BORDER_STYLE_TO_CODE: Record<string, number> = {
  thin: 1,
  hair: 2,
  dotted: 3,
  dashed: 4,
  dashDot: 5,
  dashDotDot: 6,
  double: 7,
  medium: 8,
  mediumDashed: 9,
  mediumDashDot: 10,
  mediumDashDotDot: 11,
  slantDashDot: 12,
  thick: 13,
}

const FORTUNE_BORDER_CODE_TO_EXCEL: Record<number, string> = {
  1: 'thin',
  2: 'hair',
  3: 'dotted',
  4: 'dashed',
  5: 'dashDot',
  6: 'dashDotDot',
  7: 'double',
  8: 'medium',
  9: 'mediumDashed',
  10: 'mediumDashDot',
  11: 'mediumDashDotDot',
  12: 'slantDashDot',
  13: 'thick',
}

type ExcelBorderSide = {
  style?: string
  color?: ExtendedExcelColor
}

type ExcelDiagonalBorderSide = ExcelBorderSide & {
  up?: boolean
  down?: boolean
}

type ExcelBordersShape = {
  top?: ExcelBorderSide
  left?: ExcelBorderSide
  bottom?: ExcelBorderSide
  right?: ExcelBorderSide
  diagonal?: ExcelDiagonalBorderSide
}

type FortuneBorderSide = {
  readonly style: number
  readonly color: string
}

type FortuneDiagonalBorderSide = FortuneBorderSide & {
  up?: boolean
  down?: boolean
}

/** Convert one ExcelJS border side (`{style, color}`) to an interned Fortune side. */
function toFortuneBorderSide(
  side: ExcelBorderSide | undefined,
  themeColors: string[],
  sideCache: Map<string, FortuneBorderSide>,
): FortuneBorderSide | null {
  if (!side || !side.style) return null
  const code = EXCEL_BORDER_STYLE_TO_CODE[String(side.style)]
  if (!code) return null
  const color = resolveExcelColor(side.color, themeColors) ?? '#000000'
  const key = `${code}:${color}`
  let interned = sideCache.get(key)
  if (!interned) {
    interned = { style: code, color }
    sideCache.set(key, interned)
  }
  return interned
}

/** Convert an ExcelJS diagonal border side when style is valid and up || down is true. */
function toFortuneDiagonalBorderSide(
  side: ExcelDiagonalBorderSide | undefined,
  themeColors: string[],
  sideCache: Map<string, FortuneBorderSide>,
): FortuneDiagonalBorderSide | null {
  if (!side || !side.style) return null
  const up = side.up === true
  const down = side.down === true
  if (!up && !down) return null
  const base = toFortuneBorderSide(side, themeColors, sideCache)
  if (!base) return null
  return { ...base, up, down }
}

type FortuneBorderSides = {
  l: FortuneBorderSide | null
  r: FortuneBorderSide | null
  t: FortuneBorderSide | null
  b: FortuneBorderSide | null
  diagonal?: FortuneDiagonalBorderSide | null
}

export type FortuneBorderInfoEntry = NonNullable<NonNullable<Sheet['config']>['borderInfo']>[number]

/**
 * Create a per-workbook memoized border converter keyed by ExcelJS's shared
 * `cell.border` object reference so large tables avoid repeating border/color
 * conversions on every cell. Individual side descriptors are interned by
 * `${style}:${color}` and shared as immutable references across cells.
 */
export function createFortuneBorderConverter(
  themeColors: string[],
): (
  borders: ExcelBordersShape | undefined,
  rowIndex: number,
  colIndex: number,
) => FortuneBorderInfoEntry | undefined {
  const cache = new WeakMap<object, FortuneBorderSides | null>()
  const sideCache = new Map<string, FortuneBorderSide>()

  return (borders, rowIndex, colIndex) => {
    if (!borders || typeof borders !== 'object') return undefined
    let sides = cache.get(borders)
    if (sides === undefined) {
      const l = toFortuneBorderSide(borders.left, themeColors, sideCache)
      const r = toFortuneBorderSide(borders.right, themeColors, sideCache)
      const t = toFortuneBorderSide(borders.top, themeColors, sideCache)
      const b = toFortuneBorderSide(borders.bottom, themeColors, sideCache)
      const diagonal = toFortuneDiagonalBorderSide(borders.diagonal, themeColors, sideCache)
      sides = (l || r || t || b || diagonal) ? { l, r, t, b, diagonal } : null
      cache.set(borders, sides)
    }
    if (!sides) return undefined
    return {
      rangeType: 'cell',
      value: {
        row_index: rowIndex,
        col_index: colIndex,
        // Share immutable side references across cells so applyFortuneBorders
        // hits its reference-based sideByRef and adjacent-cell fast paths.
        l: sides.l,
        r: sides.r,
        t: sides.t,
        b: sides.b,
        ...(sides.diagonal ? { diagonal: { ...sides.diagonal } } : {}),
      },
    }
  }
}

/* ---- wps_04 F2 export --------------------------------------------- */
export const MAX_EXPORT_RANGE_BORDER_CELLS = 20_000
const SMALL_EXPLICIT_RANGE_MAX_CELLS = 1_000
const SMALL_EXPLICIT_RANGE_MAX_SPAN = 100
const WHOLE_COLUMN_FALLBACK_MIN_ROW = 999
const WHOLE_ROW_FALLBACK_MIN_COL = 255

type MutableBorderSides = {
  l?: FortuneBorderSide
  r?: FortuneBorderSide
  t?: FortuneBorderSide
  b?: FortuneBorderSide
  diagonal?: FortuneDiagonalBorderSide
  /** True when an active cell in a column/row-styled band was explicitly cleared. */
  cleared?: boolean
}

type FortuneBorderCellValue = {
  row_index: number
  col_index: number
  l?: FortuneBorderSide | null
  r?: FortuneBorderSide | null
  t?: FortuneBorderSide | null
  b?: FortuneBorderSide | null
  diagonal?: FortuneDiagonalBorderSide | null
}

type FortuneBorderRangeEntry = {
  rangeType: 'range'
  borderType?: string
  color?: string
  style?: number
  range?: FortuneRangeSelection[]
}

type FortuneRangeSelection = {
  row?: number[]
  column?: number[]
}

type RowBorderMap = Map<number, Map<number, MutableBorderSides>>

interface ActiveWorksheetBounds {
  hasContent: boolean
  minRow: number
  maxRow: number
  minCol: number
  maxCol: number
  existingCellsByRow: Map<number, Set<number>>
}

interface RangeBorderContext {
  activeBounds: ActiveWorksheetBounds
  sheetRowCount: number
  sheetColCount: number
  columnBorders: Map<number, MutableBorderSides>
  rowBorders: Map<number, MutableBorderSides>
  remainingCellBudget: number
}

type CachedExcelSide = {
  key: string
  excel: Partial<ExcelJS.Border>
}

type CachedExcelDiagonalSide = {
  key: string
  excel: Partial<ExcelJS.BorderDiagonal>
}

function getOrCreateRow(map: RowBorderMap, r: number): Map<number, MutableBorderSides> {
  let rowMap = map.get(r)
  if (!rowMap) {
    rowMap = new Map<number, MutableBorderSides>()
    map.set(r, rowMap)
  }
  return rowMap
}

function rowBorderSides(
  rowMap: Map<number, MutableBorderSides>,
  c: number,
): MutableBorderSides {
  let sides = rowMap.get(c)
  if (!sides) {
    sides = {}
    rowMap.set(c, sides)
  }
  return sides
}

function borderSides(
  map: RowBorderMap,
  r: number,
  c: number,
): MutableBorderSides {
  return rowBorderSides(getOrCreateRow(map, r), c)
}

function hasAnyBorderSide(sides: MutableBorderSides | undefined): boolean {
  return Boolean(sides && (sides.t || sides.b || sides.l || sides.r))
}

function getOrCreateBandSides(
  bandMap: Map<number, MutableBorderSides>,
  index: number,
): MutableBorderSides {
  let sides = bandMap.get(index)
  if (!sides) {
    sides = {}
    bandMap.set(index, sides)
  }
  return sides
}

function computeActiveWorksheetBounds(
  worksheet: ExcelJS.Worksheet,
  sheet: Sheet,
  borderInfo: NonNullable<NonNullable<Sheet['config']>['borderInfo']>,
): ActiveWorksheetBounds {
  let minRow = Number.POSITIVE_INFINITY
  let maxRow = -1
  let minCol = Number.POSITIVE_INFINITY
  let maxCol = -1
  const existingCellsByRow = new Map<number, Set<number>>()

  const includeBounds = (r: number, c: number) => {
    if (r < minRow) minRow = r
    if (r > maxRow) maxRow = r
    if (c < minCol) minCol = c
    if (c > maxCol) maxCol = c
  }

  const recordCell = (r: number, c: number) => {
    if (!validCellCoord(r, c)) return
    includeBounds(r, c)
    let cols = existingCellsByRow.get(r)
    if (!cols) {
      cols = new Set<number>()
      existingCellsByRow.set(r, cols)
    }
    cols.add(c)
  }

  const includeMerge = (r: unknown, c: unknown, rs: unknown, cs: unknown) => {
    const r0 = Number(r)
    const c0 = Number(c)
    const rowSpan = Number(rs)
    const colSpan = Number(cs)
    if (!validCellCoord(r0, c0)) return
    if (!Number.isInteger(rowSpan) || !Number.isInteger(colSpan) || rowSpan < 1 || colSpan < 1) return
    const rEnd = Math.min(EXCEL_MAX_ROW, r0 + rowSpan - 1)
    const cEnd = Math.min(EXCEL_MAX_COLUMN, c0 + colSpan - 1)
    includeBounds(r0, c0)
    includeBounds(rEnd, cEnd)
  }

  // Already-materialized cells on worksheet (eachRow/eachCell never allocates new rows or cells).
  worksheet.eachRow({ includeEmpty: true }, (row, rowNumber) => {
    const r = rowNumber - 1
    row.eachCell({ includeEmpty: true }, (_cell, colNumber) => {
      recordCell(r, colNumber - 1)
    })
  })

  if (Array.isArray(sheet.data)) {
    for (let r = 0; r < sheet.data.length; r += 1) {
      const row = sheet.data[r]
      if (!Array.isArray(row)) continue
      for (let c = 0; c < row.length; c += 1) {
        const cell = row[c]
        if (!cell) continue
        recordCell(r, c)
        if (cell.mc && cell.mc.rs != null && cell.mc.cs != null) {
          includeMerge(cell.mc.r, cell.mc.c, cell.mc.rs, cell.mc.cs)
        }
      }
    }
  } else if (Array.isArray(sheet.celldata)) {
    for (const entry of sheet.celldata) {
      if (!entry || !entry.v) continue
      recordCell(entry.r, entry.c)
      if (entry.v.mc && entry.v.mc.rs != null && entry.v.mc.cs != null) {
        includeMerge(entry.v.mc.r, entry.v.mc.c, entry.v.mc.rs, entry.v.mc.cs)
      }
    }
  }

  const configMerges = sheet.config?.merge
  if (configMerges && typeof configMerges === 'object') {
    for (const merge of Object.values(configMerges)) {
      if (!merge) continue
      includeMerge(merge.r, merge.c, merge.rs, merge.cs)
    }
  }

  if (sheet.hyperlink && typeof sheet.hyperlink === 'object') {
    for (const [coordKey, link] of Object.entries(sheet.hyperlink)) {
      if (!link) continue
      const sep = coordKey.indexOf('_')
      if (sep <= 0) continue
      const r = Number(coordKey.slice(0, sep))
      const c = Number(coordKey.slice(sep + 1))
      recordCell(r, c)
    }
  }

  for (const entry of borderInfo) {
    if (!entry || typeof entry !== 'object') continue
    if ((entry as { rangeType?: string }).rangeType !== 'cell') continue
    const value = (entry as { value?: FortuneBorderCellValue }).value
    if (!value || !validCellCoord(value.row_index, value.col_index)) continue
    if (value.t || value.b || value.l || value.r) {
      recordCell(value.row_index, value.col_index)
    }
  }

  return {
    hasContent: maxRow >= 0 && maxCol >= 0,
    minRow: maxRow >= 0 ? minRow : 0,
    maxRow,
    minCol: maxCol >= 0 ? minCol : 0,
    maxCol,
    existingCellsByRow,
  }
}

function isWholeColumnSelection(
  r1: number,
  r2: number,
  ctx: RangeBorderContext,
): boolean {
  if (r1 !== 0) return false
  if (r2 >= EXCEL_MAX_ROW) return true
  if (ctx.sheetRowCount > 0 && r2 >= ctx.sheetRowCount - 1) return true
  return r2 >= WHOLE_COLUMN_FALLBACK_MIN_ROW
    && (!ctx.activeBounds.hasContent || r2 > ctx.activeBounds.maxRow)
}

function isWholeRowSelection(
  c1: number,
  c2: number,
  ctx: RangeBorderContext,
): boolean {
  if (c1 !== 0) return false
  if (c2 >= EXCEL_MAX_COLUMN) return true
  if (ctx.sheetColCount > 0 && c2 >= ctx.sheetColCount - 1) return true
  return c2 >= WHOLE_ROW_FALLBACK_MIN_COL
    && (!ctx.activeBounds.hasContent || c2 > ctx.activeBounds.maxCol)
}

function coordReceivesBorder(
  borderType: string,
  r: number,
  c: number,
  r1: number,
  r2: number,
  c1: number,
  c2: number,
): boolean {
  switch (borderType) {
    case 'border-all':
      return true
    case 'border-outside':
      return r === r1 || r === r2 || c === c1 || c === c2
    case 'border-inside':
      return r > r1 || r < r2 || c > c1 || c < c2
    case 'border-horizontal':
      return r > r1 || r < r2
    case 'border-vertical':
      return c > c1 || c < c2
    case 'border-top':
      return r === r1
    case 'border-bottom':
      return r === r2
    case 'border-left':
      return c === c1
    case 'border-right':
      return c === c2
    default:
      return false
  }
}

function applyBorderTypeToSides(
  sides: MutableBorderSides,
  borderType: string,
  sharedSide: FortuneBorderSide,
  r: number,
  c: number,
  r1: number,
  r2: number,
  c1: number,
  c2: number,
): void {
  switch (borderType) {
    case 'border-all':
      sides.t = sharedSide
      sides.b = sharedSide
      sides.l = sharedSide
      sides.r = sharedSide
      break
    case 'border-outside':
      if (r === r1) sides.t = sharedSide
      if (r === r2) sides.b = sharedSide
      if (c === c1) sides.l = sharedSide
      if (c === c2) sides.r = sharedSide
      break
    case 'border-inside':
      if (r > r1) sides.t = sharedSide
      if (r < r2) sides.b = sharedSide
      if (c > c1) sides.l = sharedSide
      if (c < c2) sides.r = sharedSide
      break
    case 'border-horizontal':
      if (r > r1) sides.t = sharedSide
      if (r < r2) sides.b = sharedSide
      break
    case 'border-vertical':
      if (c > c1) sides.l = sharedSide
      if (c < c2) sides.r = sharedSide
      break
    case 'border-top':
      if (r === r1) sides.t = sharedSide
      break
    case 'border-bottom':
      if (r === r2) sides.b = sharedSide
      break
    case 'border-left':
      if (c === c1) sides.l = sharedSide
      break
    case 'border-right':
      if (c === c2) sides.r = sharedSide
      break
    default:
      break
  }
  delete sides.cleared
}

function applyWholeColumnStyle(
  borderType: string,
  sharedSide: FortuneBorderSide,
  c1: number,
  c2: number,
  columnBorders: Map<number, MutableBorderSides>,
): void {
  switch (borderType) {
    case 'border-all':
      for (let c = c1; c <= c2; c += 1) {
        const sides = getOrCreateBandSides(columnBorders, c)
        sides.t = sharedSide
        sides.b = sharedSide
        sides.l = sharedSide
        sides.r = sharedSide
      }
      break
    case 'border-outside':
      getOrCreateBandSides(columnBorders, c1).l = sharedSide
      getOrCreateBandSides(columnBorders, c2).r = sharedSide
      break
    case 'border-left':
      getOrCreateBandSides(columnBorders, c1).l = sharedSide
      break
    case 'border-right':
      getOrCreateBandSides(columnBorders, c2).r = sharedSide
      break
    case 'border-vertical':
      for (let c = c1; c < c2; c += 1) {
        getOrCreateBandSides(columnBorders, c).r = sharedSide
        getOrCreateBandSides(columnBorders, c + 1).l = sharedSide
      }
      break
    case 'border-horizontal':
      for (let c = c1; c <= c2; c += 1) {
        const sides = getOrCreateBandSides(columnBorders, c)
        sides.t = sharedSide
        sides.b = sharedSide
      }
      break
    case 'border-inside':
      for (let c = c1; c <= c2; c += 1) {
        const sides = getOrCreateBandSides(columnBorders, c)
        sides.t = sharedSide
        sides.b = sharedSide
        if (c > c1) sides.l = sharedSide
        if (c < c2) sides.r = sharedSide
      }
      break
    default:
      break
  }
}

function applyWholeRowStyle(
  borderType: string,
  sharedSide: FortuneBorderSide,
  r1: number,
  r2: number,
  cr1: number,
  cr2: number,
  rowBorders: Map<number, MutableBorderSides>,
): void {
  switch (borderType) {
    case 'border-all':
      for (let r = cr1; r <= cr2; r += 1) {
        const sides = getOrCreateBandSides(rowBorders, r)
        sides.t = sharedSide
        sides.b = sharedSide
        sides.l = sharedSide
        sides.r = sharedSide
      }
      break
    case 'border-outside':
      if (r1 >= cr1 && r1 <= cr2) getOrCreateBandSides(rowBorders, r1).t = sharedSide
      if (r2 >= cr1 && r2 <= cr2) getOrCreateBandSides(rowBorders, r2).b = sharedSide
      break
    case 'border-top':
      if (r1 >= cr1 && r1 <= cr2) getOrCreateBandSides(rowBorders, r1).t = sharedSide
      break
    case 'border-bottom':
      if (r2 >= cr1 && r2 <= cr2) getOrCreateBandSides(rowBorders, r2).b = sharedSide
      break
    case 'border-horizontal':
      for (let r = cr1; r <= cr2; r += 1) {
        const sides = getOrCreateBandSides(rowBorders, r)
        if (r > r1) sides.t = sharedSide
        if (r < r2) sides.b = sharedSide
      }
      break
    case 'border-vertical':
      for (let r = cr1; r <= cr2; r += 1) {
        const sides = getOrCreateBandSides(rowBorders, r)
        sides.l = sharedSide
        sides.r = sharedSide
      }
      break
    case 'border-inside':
      for (let r = cr1; r <= cr2; r += 1) {
        const sides = getOrCreateBandSides(rowBorders, r)
        sides.l = sharedSide
        sides.r = sharedSide
        if (r > r1) sides.t = sharedSide
        if (r < r2) sides.b = sharedSide
      }
      break
    default:
      break
  }
}

function writeCellBorderWithinBudget(
  map: RowBorderMap,
  ctx: RangeBorderContext,
  borderType: string,
  sharedSide: FortuneBorderSide,
  r: number,
  c: number,
  r1: number,
  r2: number,
  c1: number,
  c2: number,
): boolean {
  if (!coordReceivesBorder(borderType, r, c, r1, r2, c1, c2)) return true
  const existingRow = map.get(r)
  const existingSides = existingRow?.get(c)
  if (!existingSides) {
    if (ctx.remainingCellBudget <= 0) return false
    ctx.remainingCellBudget -= 1
  }
  const sides = existingSides ?? borderSides(map, r, c)
  applyBorderTypeToSides(sides, borderType, sharedSide, r, c, r1, r2, c1, c2)
  return true
}

function applyRangeBorderToExistingCells(
  map: RowBorderMap,
  ctx: RangeBorderContext,
  borderType: string,
  sharedSide: FortuneBorderSide,
  r1: number,
  r2: number,
  c1: number,
  c2: number,
): void {
  const { existingCellsByRow } = ctx.activeBounds
  const rowsToVisit = new Set<number>()
  for (const r of existingCellsByRow.keys()) {
    if (r >= r1 && r <= r2) rowsToVisit.add(r)
  }
  for (const r of map.keys()) {
    if (r >= r1 && r <= r2) rowsToVisit.add(r)
  }
  for (const r of rowsToVisit) {
    const existingCols = existingCellsByRow.get(r)
    if (existingCols) {
      for (const c of existingCols) {
        if (c < c1 || c > c2) continue
        if (!writeCellBorderWithinBudget(map, ctx, borderType, sharedSide, r, c, r1, r2, c1, c2)) {
          return
        }
      }
    }
    const mapRow = map.get(r)
    if (mapRow) {
      for (const c of mapRow.keys()) {
        if (c < c1 || c > c2) continue
        if (existingCols?.has(c)) continue
        if (!writeCellBorderWithinBudget(map, ctx, borderType, sharedSide, r, c, r1, r2, c1, c2)) {
          return
        }
      }
    }
  }
}

/** Expand a range-form borderInfo entry into per-cell sides in `map`, bounded by active worksheet limits. */
function materializeRangeBorder(
  entry: FortuneBorderRangeEntry,
  map: RowBorderMap,
  ctx: RangeBorderContext,
): void {
  const borderType = entry.borderType ?? 'border-all'

  // Handle border-none before checking style: Fortune may emit style 0/undefined
  // when clearing borders, and clearing must still strip all sides in the range.
  if (borderType === 'border-none') {
    for (const selection of entry.range ?? []) {
      const rows = selection.row
      const columns = selection.column
      if (!Array.isArray(rows) || !Array.isArray(columns) || rows.length < 2 || columns.length < 2) {
        continue
      }
      const r1 = Math.min(rows[0], rows[1])
      const r2 = Math.max(rows[0], rows[1])
      const c1 = Math.min(columns[0], columns[1])
      const c2 = Math.max(columns[0], columns[1])
      if (!validCellCoord(r1, c1) || !validCellCoord(r2, c2)) continue

      const wholeCol = isWholeColumnSelection(r1, r2, ctx)
      const wholeRow = !wholeCol && isWholeRowSelection(c1, c2, ctx)

      if (wholeCol) {
        for (let c = c1; c <= c2; c += 1) {
          ctx.columnBorders.delete(c)
        }
      }
      if (wholeRow) {
        for (const r of Array.from(ctx.rowBorders.keys())) {
          if (r >= r1 && r <= r2) ctx.rowBorders.delete(r)
        }
      }

      // Clear materialized cells inside [r1..r2] x [c1..c2] without looping empty trailing rows.
      for (const [r, rowMap] of Array.from(map.entries())) {
        if (r < r1 || r > r2) continue
        if (c2 - c1 + 1 <= rowMap.size) {
          for (let c = c1; c <= c2; c += 1) {
            rowMap.delete(c)
          }
        } else {
          for (const c of Array.from(rowMap.keys())) {
            if (c >= c1 && c <= c2) rowMap.delete(c)
          }
        }
        // Also strip touching left/right edges from immediate neighbor cells on this row.
        const left = rowMap.get(c1 - 1)
        if (left) delete left.r
        const right = rowMap.get(c2 + 1)
        if (right) delete right.l
        if (rowMap.size === 0) map.delete(r)
      }

      // Also strip touching outer edges from immediate above/below neighbor rows.
      const aboveRow = map.get(r1 - 1)
      if (aboveRow) {
        if (c2 - c1 + 1 <= aboveRow.size) {
          for (let c = c1; c <= c2; c += 1) {
            const above = aboveRow.get(c)
            if (above) delete above.b
          }
        } else {
          for (const [c, above] of aboveRow.entries()) {
            if (c >= c1 && c <= c2) delete above.b
          }
        }
      }
      const belowRow = map.get(r2 + 1)
      if (belowRow) {
        if (c2 - c1 + 1 <= belowRow.size) {
          for (let c = c1; c <= c2; c += 1) {
            const below = belowRow.get(c)
            if (below) delete below.t
          }
        } else {
          for (const [c, below] of belowRow.entries()) {
            if (c >= c1 && c <= c2) delete below.t
          }
        }
      }

      // If a non-band border-none clears active cells inside a column/row-styled band,
      // record an explicit empty-border override so those cells don't inherit the band border.
      if (!wholeCol && !wholeRow && (ctx.columnBorders.size > 0 || ctx.rowBorders.size > 0) && ctx.activeBounds.hasContent) {
        const cr1 = Math.max(r1, ctx.activeBounds.minRow)
        const cr2 = Math.min(r2, ctx.activeBounds.maxRow)
        const cc1 = Math.max(c1, ctx.activeBounds.minCol)
        const cc2 = Math.min(c2, ctx.activeBounds.maxCol)
        for (let r = cr1; r <= cr2 && ctx.remainingCellBudget > 0; r += 1) {
          const existingCols = ctx.activeBounds.existingCellsByRow.get(r)
          if (!existingCols) continue
          const rowHasBand = ctx.rowBorders.has(r)
          for (const c of existingCols) {
            if (c < cc1 || c > cc2) continue
            if (!rowHasBand && !ctx.columnBorders.has(c)) continue
            if (ctx.remainingCellBudget <= 0) break
            const sides = borderSides(map, r, c)
            sides.cleared = true
            ctx.remainingCellBudget -= 1
          }
        }
      }
    }
    return
  }

  const code = Number(entry.style)
  if (!FORTUNE_BORDER_CODE_TO_EXCEL[code]) return
  const color = normalizeRgb(entry.color) ?? '000000'
  // Share one immutable side descriptor across all edges in this range entry.
  const sharedSide: FortuneBorderSide = { style: code, color: `#${color}` }

  for (const selection of entry.range ?? []) {
    const rows = selection.row
    const columns = selection.column
    if (!Array.isArray(rows) || !Array.isArray(columns) || rows.length < 2 || columns.length < 2) {
      continue
    }
    const r1 = Math.min(rows[0], rows[1])
    const r2 = Math.max(rows[0], rows[1])
    const c1 = Math.min(columns[0], columns[1])
    const c2 = Math.max(columns[0], columns[1])
    if (!validCellCoord(r1, c1) || !validCellCoord(r2, c2)) continue

    const wholeCol = isWholeColumnSelection(r1, r2, ctx)
    if (wholeCol) {
      applyWholeColumnStyle(borderType, sharedSide, c1, c2, ctx.columnBorders)
      // Preserve borders on already-materialized cells (which have explicit styles and
      // therefore do not inherit col.style) without creating any empty trailing rows/cells.
      applyRangeBorderToExistingCells(map, ctx, borderType, sharedSide, r1, r2, c1, c2)
      continue
    }

    const wholeRow = isWholeRowSelection(c1, c2, ctx)
    if (wholeRow) {
      if (!ctx.activeBounds.hasContent) continue
      const cr1 = Math.max(r1, ctx.activeBounds.minRow)
      const cr2 = Math.min(r2, ctx.activeBounds.maxRow)
      if (cr1 > cr2) continue
      applyWholeRowStyle(borderType, sharedSide, r1, r2, cr1, cr2, ctx.rowBorders)
      applyRangeBorderToExistingCells(map, ctx, borderType, sharedSide, cr1, cr2, c1, c2)
      continue
    }

    const rowSpan = r2 - r1 + 1
    const colSpan = c2 - c1 + 1
    const totalRangeCells = rowSpan * colSpan
    const isSmallExplicitRange = totalRangeCells <= SMALL_EXPLICIT_RANGE_MAX_CELLS
      && rowSpan <= SMALL_EXPLICIT_RANGE_MAX_SPAN
      && colSpan <= SMALL_EXPLICIT_RANGE_MAX_SPAN

    let cr1 = r1
    let cr2 = r2
    let cc1 = c1
    let cc2 = c2

    if (!isSmallExplicitRange) {
      if (!ctx.activeBounds.hasContent) continue
      cr1 = Math.max(r1, ctx.activeBounds.minRow)
      cr2 = Math.min(r2, ctx.activeBounds.maxRow)
      cc1 = Math.max(c1, ctx.activeBounds.minCol)
      cc2 = Math.min(c2, ctx.activeBounds.maxCol)
      if (cr1 > cr2 || cc1 > cc2) continue
    }

    if (ctx.remainingCellBudget <= 0) return

    const clampedCols = cc2 - cc1 + 1
    const clampedRows = cr2 - cr1 + 1
    if (clampedRows * clampedCols > ctx.remainingCellBudget) {
      if (clampedCols > ctx.remainingCellBudget) {
        cc2 = cc1 + ctx.remainingCellBudget - 1
        cr2 = cr1
      } else {
        cr2 = cr1 + Math.max(1, Math.floor(ctx.remainingCellBudget / clampedCols)) - 1
      }
    }

    switch (borderType) {
      case 'border-top':
        if (r1 >= cr1 && r1 <= cr2) {
          for (let c = cc1; c <= cc2; c += 1) {
            if (!writeCellBorderWithinBudget(map, ctx, borderType, sharedSide, r1, c, r1, r2, c1, c2)) return
          }
        }
        break
      case 'border-bottom':
        if (r2 >= cr1 && r2 <= cr2) {
          for (let c = cc1; c <= cc2; c += 1) {
            if (!writeCellBorderWithinBudget(map, ctx, borderType, sharedSide, r2, c, r1, r2, c1, c2)) return
          }
        }
        break
      case 'border-left':
        if (c1 >= cc1 && c1 <= cc2) {
          for (let r = cr1; r <= cr2; r += 1) {
            if (!writeCellBorderWithinBudget(map, ctx, borderType, sharedSide, r, c1, r1, r2, c1, c2)) return
          }
        }
        break
      case 'border-right':
        if (c2 >= cc1 && c2 <= cc2) {
          for (let r = cr1; r <= cr2; r += 1) {
            if (!writeCellBorderWithinBudget(map, ctx, borderType, sharedSide, r, c2, r1, r2, c1, c2)) return
          }
        }
        break
      case 'border-outside':
        if (r1 >= cr1 && r1 <= cr2) {
          for (let c = cc1; c <= cc2; c += 1) {
            if (!writeCellBorderWithinBudget(map, ctx, borderType, sharedSide, r1, c, r1, r2, c1, c2)) return
          }
        }
        if (r2 >= cr1 && r2 <= cr2) {
          for (let c = cc1; c <= cc2; c += 1) {
            if (!writeCellBorderWithinBudget(map, ctx, borderType, sharedSide, r2, c, r1, r2, c1, c2)) return
          }
        }
        if (c1 >= cc1 && c1 <= cc2) {
          for (let r = cr1; r <= cr2; r += 1) {
            if (!writeCellBorderWithinBudget(map, ctx, borderType, sharedSide, r, c1, r1, r2, c1, c2)) return
          }
        }
        if (c2 >= cc1 && c2 <= cc2) {
          for (let r = cr1; r <= cr2; r += 1) {
            if (!writeCellBorderWithinBudget(map, ctx, borderType, sharedSide, r, c2, r1, r2, c1, c2)) return
          }
        }
        break
      case 'border-horizontal':
      case 'border-vertical':
      case 'border-inside':
      case 'border-all':
        for (let r = cr1; r <= cr2; r += 1) {
          for (let c = cc1; c <= cc2; c += 1) {
            if (!writeCellBorderWithinBudget(map, ctx, borderType, sharedSide, r, c, r1, r2, c1, c2)) return
          }
        }
        break
      default:
        // Diagonal/unknown types are not expanded into box borders.
        break
    }
  }
}

/** F2 export: write borderInfo back as bounded ExcelJS borders (preserving whole-column/row styles). */
export function applyFortuneBorders(worksheet: ExcelJS.Worksheet, sheet: Sheet): void {
  const borderInfo = sheet.config?.borderInfo
  if (!borderInfo || borderInfo.length === 0) return

  const activeBounds = computeActiveWorksheetBounds(worksheet, sheet, borderInfo)
  const sheetRowCount = typeof sheet.row === 'number' && Number.isInteger(sheet.row) && sheet.row > 0
    ? sheet.row
    : (Array.isArray(sheet.data) ? sheet.data.length : 0)
  const sheetColCount = typeof sheet.column === 'number' && Number.isInteger(sheet.column) && sheet.column > 0
    ? sheet.column
    : (Array.isArray(sheet.data) && Array.isArray(sheet.data[0]) ? sheet.data[0].length : 0)

  const ctx: RangeBorderContext = {
    activeBounds,
    sheetRowCount,
    sheetColCount,
    columnBorders: new Map(),
    rowBorders: new Map(),
    remainingCellBudget: MAX_EXPORT_RANGE_BORDER_CELLS,
  }

  const map: RowBorderMap = new Map()
  for (const entry of borderInfo) {
    if (!entry || typeof entry !== 'object') continue
    if ((entry as { rangeType?: string }).rangeType === 'cell') {
      const value = (entry as { value?: FortuneBorderCellValue }).value
      if (!value || !validCellCoord(value.row_index, value.col_index)) continue
      const sides = borderSides(map, value.row_index, value.col_index)
      if (value.t) sides.t = value.t
      else if (value.t === null) delete sides.t
      if (value.b) sides.b = value.b
      else if (value.b === null) delete sides.b
      if (value.l) sides.l = value.l
      else if (value.l === null) delete sides.l
      if (value.r) sides.r = value.r
      else if (value.r === null) delete sides.r
      if (value.diagonal) sides.diagonal = value.diagonal
      else if (value.diagonal === null) delete sides.diagonal
      if (hasAnyBorderSide(sides) || sides.diagonal) {
        delete sides.cleared
      } else if (ctx.columnBorders.has(value.col_index) || ctx.rowBorders.has(value.row_index)) {
        sides.cleared = true
      }
    } else if ((entry as { rangeType?: string }).rangeType === 'range') {
      materializeRangeBorder(entry as FortuneBorderRangeEntry, map, ctx)
    }
  }

  type CachedCompositeBorder = {
    border: Partial<ExcelJS.Borders>
    borderOnlyByType: Map<ExcelJS.ValueType, Partial<ExcelJS.Style>>
    styledByExisting: WeakMap<object, Map<ExcelJS.ValueType, Partial<ExcelJS.Style>>>
  }

  const sideByRef = new Map<FortuneBorderSide, CachedExcelSide | null>()
  const sideByKey = new Map<string, CachedExcelSide>()
  const diagonalByRef = new Map<FortuneDiagonalBorderSide, CachedExcelDiagonalSide | null>()
  const diagonalByKey = new Map<string, CachedExcelDiagonalSide>()
  const compositeCache = new Map<string, CachedCompositeBorder>()
  const clearedComposite: CachedCompositeBorder = {
    border: {},
    borderOnlyByType: new Map(),
    styledByExisting: new WeakMap(),
  }

  const toCachedExcelSide = (
    side: FortuneBorderSide | null | undefined,
  ): CachedExcelSide | undefined => {
    if (!side) return undefined
    const cachedByRef = sideByRef.get(side)
    if (cachedByRef !== undefined) return cachedByRef ?? undefined
    const styleName = FORTUNE_BORDER_CODE_TO_EXCEL[side.style] as ExcelJS.BorderStyle | undefined
    if (!styleName) {
      sideByRef.set(side, null)
      return undefined
    }
    const argb = fortuneColorToArgb(side.color) ?? 'FF000000'
    const key = `${styleName}:${argb}`
    let entry = sideByKey.get(key)
    if (!entry) {
      entry = {
        key,
        excel: {
          style: styleName,
          color: { argb },
        },
      }
      sideByKey.set(key, entry)
    }
    sideByRef.set(side, entry)
    return entry
  }

  const toCachedExcelDiagonal = (
    side: FortuneDiagonalBorderSide | null | undefined,
  ): CachedExcelDiagonalSide | undefined => {
    if (!side) return undefined
    const cachedByRef = diagonalByRef.get(side)
    if (cachedByRef !== undefined) return cachedByRef ?? undefined
    const up = side.up === true
    const down = side.down === true
    const styleName = FORTUNE_BORDER_CODE_TO_EXCEL[side.style] as ExcelJS.BorderStyle | undefined
    if (!styleName || (!up && !down)) {
      diagonalByRef.set(side, null)
      return undefined
    }
    const argb = fortuneColorToArgb(side.color) ?? 'FF000000'
    const key = `${styleName}:${argb}:${up ? 1 : 0}:${down ? 1 : 0}`
    let entry = diagonalByKey.get(key)
    if (!entry) {
      entry = { key, excel: { style: styleName, color: { argb }, up, down } }
      diagonalByKey.set(key, entry)
    }
    diagonalByRef.set(side, entry)
    return entry
  }

  const resolveComposite = (sides: MutableBorderSides): CachedCompositeBorder | null => {
    const topEntry = toCachedExcelSide(sides.t)
    const leftEntry = toCachedExcelSide(sides.l)
    const bottomEntry = toCachedExcelSide(sides.b)
    const rightEntry = toCachedExcelSide(sides.r)
    const diagonalEntry = toCachedExcelDiagonal(sides.diagonal)
    if (!topEntry && !leftEntry && !bottomEntry && !rightEntry && !diagonalEntry) {
      return sides.cleared ? clearedComposite : null
    }
    const compositeKey = `${topEntry?.key ?? ''}|${leftEntry?.key ?? ''}|${bottomEntry?.key ?? ''}|${rightEntry?.key ?? ''}|${diagonalEntry?.key ?? ''}`
    let cached = compositeCache.get(compositeKey)
    if (!cached) {
      const border: Partial<ExcelJS.Borders> = {}
      if (topEntry) border.top = topEntry.excel
      if (leftEntry) border.left = leftEntry.excel
      if (bottomEntry) border.bottom = bottomEntry.excel
      if (rightEntry) border.right = rightEntry.excel
      if (diagonalEntry) border.diagonal = diagonalEntry.excel
      cached = { border, borderOnlyByType: new Map(), styledByExisting: new WeakMap() }
      compositeCache.set(compositeKey, cached)
    }
    return cached
  }

  for (const [c, sides] of ctx.columnBorders) {
    if (!validCellCoord(0, c)) continue
    const composite = resolveComposite(sides)
    if (!composite || composite === clearedComposite) continue
    const col = worksheet.getColumn(c + 1)
    col.style = { ...col.style, border: composite.border }
  }

  for (const [r, sides] of ctx.rowBorders) {
    if (!validCellCoord(r, 0)) continue
    const composite = resolveComposite(sides)
    if (!composite || composite === clearedComposite) continue
    const row = worksheet.getRow(r + 1) as ExcelJS.Row & { style?: Partial<ExcelJS.Style> }
    row.style = { ...row.style, border: composite.border }
  }

  let lastT: FortuneBorderSide | undefined
  let lastL: FortuneBorderSide | undefined
  let lastB: FortuneBorderSide | undefined
  let lastR: FortuneBorderSide | undefined
  let lastDiagonal: FortuneDiagonalBorderSide | undefined
  let lastCleared: boolean | undefined
  let lastComposite: CachedCompositeBorder | null | undefined

  for (const [r, rowMap] of map) {
    if (rowMap.size === 0 || !validCellCoord(r, 0)) continue
    let row: ExcelJS.Row | undefined
    for (const [c, sides] of rowMap) {
      if (!validCellCoord(r, c)) continue
      let composite: CachedCompositeBorder | null
      if (
        lastComposite !== undefined
        && sides.t === lastT
        && sides.l === lastL
        && sides.b === lastB
        && sides.r === lastR
        && sides.diagonal === lastDiagonal
        && sides.cleared === lastCleared
      ) {
        composite = lastComposite
      } else {
        composite = resolveComposite(sides)
        lastT = sides.t
        lastL = sides.l
        lastB = sides.b
        lastR = sides.r
        lastDiagonal = sides.diagonal
        lastCleared = sides.cleared
        lastComposite = composite
      }
      if (!composite) continue

      const { border, borderOnlyByType, styledByExisting } = composite
      if (!row) row = worksheet.getRow(r + 1)
      const excelCell = row.getCell(c + 1)
      const existingStyle = excelCell.style
      const hasOtherStyle = existingStyle !== undefined
        && (existingStyle.font !== undefined
          || existingStyle.fill !== undefined
          || existingStyle.alignment !== undefined
          || existingStyle.numFmt !== undefined
          || existingStyle.protection !== undefined)
      const cellType = excelCell.type

      if (!hasOtherStyle) {
        // Share an immutable border-only style object per (border, cellType)
        // so ExcelJS StylesXform.weakMap hits in O(1) during serialization,
        // while also detaching merged slave cells from master.style.
        let sharedStyle = borderOnlyByType.get(cellType)
        if (!sharedStyle) {
          sharedStyle = { border }
          borderOnlyByType.set(cellType, sharedStyle)
        }
        excelCell.style = sharedStyle
      } else {
        // Copy-on-write per (existingStyle, border, cellType) so attaching a
        // border never mutates a workbook-shared style object (or a merged
        // master/slave style) while still sharing identical styled+bordered
        // combinations in O(1) for ExcelJS StylesXform.
        let byType = styledByExisting.get(existingStyle)
        if (!byType) {
          byType = new Map()
          styledByExisting.set(existingStyle, byType)
        }
        let combinedStyle = byType.get(cellType)
        if (!combinedStyle) {
          combinedStyle = { ...existingStyle, border }
          byType.set(cellType, combinedStyle)
        }
        excelCell.style = combinedStyle
      }
    }
  }
}
