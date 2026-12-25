import ExcelJS from 'exceljs'
import type { Sheet } from '@fortune-sheet/core'
import { fortuneColorToArgb, normalizeRgb, resolveExcelColor, type ExtendedExcelColor } from './xlsx-cell-formats'
import { validCellCoord } from './xlsx-coordinates'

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

type ExcelBordersShape = {
  top?: ExcelBorderSide
  left?: ExcelBorderSide
  bottom?: ExcelBorderSide
  right?: ExcelBorderSide
}

type FortuneBorderSide = {
  style: number
  color: string
}

/** Convert one ExcelJS border side (`{style, color}`) to a Fortune side. */
function toFortuneBorderSide(
  side: ExcelBorderSide | undefined,
  themeColors: string[],
): FortuneBorderSide | null {
  if (!side || !side.style) return null
  const code = EXCEL_BORDER_STYLE_TO_CODE[String(side.style)]
  if (!code) return null
  const color = resolveExcelColor(side.color, themeColors) ?? '#000000'
  return { style: code, color }
}

type FortuneBorderSides = {
  l: FortuneBorderSide | null
  r: FortuneBorderSide | null
  t: FortuneBorderSide | null
  b: FortuneBorderSide | null
}

export type FortuneBorderInfoEntry = NonNullable<NonNullable<Sheet['config']>['borderInfo']>[number]

/**
 * Create a per-workbook memoized border converter keyed by ExcelJS's shared
 * `cell.border` object reference so large tables avoid repeating border/color
 * conversions on every cell.
 */
export function createFortuneBorderConverter(
  themeColors: string[],
): (
  borders: ExcelBordersShape | undefined,
  rowIndex: number,
  colIndex: number,
) => FortuneBorderInfoEntry | undefined {
  const cache = new WeakMap<object, FortuneBorderSides | null>()

  return (borders, rowIndex, colIndex) => {
    if (!borders || typeof borders !== 'object') return undefined
    let sides = cache.get(borders)
    if (sides === undefined) {
      const l = toFortuneBorderSide(borders.left, themeColors)
      const r = toFortuneBorderSide(borders.right, themeColors)
      const t = toFortuneBorderSide(borders.top, themeColors)
      const b = toFortuneBorderSide(borders.bottom, themeColors)
      sides = (l || r || t || b) ? { l, r, t, b } : null
      cache.set(borders, sides)
    }
    if (!sides) return undefined
    return {
      rangeType: 'cell',
      value: {
        row_index: rowIndex,
        col_index: colIndex,
        l: sides.l ? { ...sides.l } : null,
        r: sides.r ? { ...sides.r } : null,
        t: sides.t ? { ...sides.t } : null,
        b: sides.b ? { ...sides.b } : null,
      },
    }
  }
}

/** F2: per-cell borderInfo entries from cell borders. */
export function collectFortuneBorderInfo(
  worksheet: ExcelJS.Worksheet,
  themeColors: string[],
): NonNullable<NonNullable<Sheet['config']>['borderInfo']> {
  const borderInfo: NonNullable<NonNullable<Sheet['config']>['borderInfo']> = []
  const convertBorder = createFortuneBorderConverter(themeColors)
  // Coordinates come from the callback numbers; Cell.row/col are strings.
  worksheet.eachRow({ includeEmpty: true }, (row, rowNumber) => {
    row.eachCell({ includeEmpty: true }, (cell, columnNumber) => {
      const entry = convertBorder(
        cell.border as ExcelBordersShape | undefined,
        rowNumber - 1,
        columnNumber - 1,
      )
      if (entry) borderInfo.push(entry)
    })
  })
  return borderInfo
}

/* ---- wps_04 F2 export --------------------------------------------- */
type MutableBorderSides = {
  l?: FortuneBorderSide
  r?: FortuneBorderSide
  t?: FortuneBorderSide
  b?: FortuneBorderSide
}

type FortuneBorderCellValue = {
  row_index: number
  col_index: number
  l?: FortuneBorderSide | null
  r?: FortuneBorderSide | null
  t?: FortuneBorderSide | null
  b?: FortuneBorderSide | null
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

/** Convert a numeric Fortune border side back to an ExcelJS side. */
function fortuneSideToExcel(
  side: FortuneBorderSide | null | undefined,
): Partial<ExcelJS.Border> | undefined {
  if (!side) return undefined
  const styleName = FORTUNE_BORDER_CODE_TO_EXCEL[side.style] as ExcelJS.BorderStyle | undefined
  if (!styleName) return undefined
  return {
    style: styleName,
    color: { argb: fortuneColorToArgb(side.color) ?? 'FF000000' },
  }
}

const borderKey = (r: number, c: number): string => `${r}_${c}`

function borderSides(
  map: Map<string, MutableBorderSides>,
  r: number,
  c: number,
): MutableBorderSides {
  const key = borderKey(r, c)
  let sides = map.get(key)
  if (!sides) {
    sides = {}
    map.set(key, sides)
  }
  return sides
}

/** Expand a range-form borderInfo entry into per-cell sides in `map`. */
function materializeRangeBorder(
  entry: FortuneBorderRangeEntry,
  map: Map<string, MutableBorderSides>,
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
      for (let r = r1; r <= r2; r += 1) {
        for (let c = c1; c <= c2; c += 1) {
          map.delete(borderKey(r, c))
        }
      }
      // Also strip touching outer edges from immediate neighbor cells.
      for (let c = c1; c <= c2; c += 1) {
        const above = map.get(borderKey(r1 - 1, c))
        if (above) delete above.b
        const below = map.get(borderKey(r2 + 1, c))
        if (below) delete below.t
      }
      for (let r = r1; r <= r2; r += 1) {
        const left = map.get(borderKey(r, c1 - 1))
        if (left) delete left.r
        const right = map.get(borderKey(r, c2 + 1))
        if (right) delete right.l
      }
    }
    return
  }

  const code = Number(entry.style)
  if (!FORTUNE_BORDER_CODE_TO_EXCEL[code]) return
  const color = normalizeRgb(entry.color) ?? '000000'
  const side = (): FortuneBorderSide => ({ style: code, color: `#${color}` })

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

    const setTop = (r: number, c: number) => { borderSides(map, r, c).t = side() }
    const setBottom = (r: number, c: number) => { borderSides(map, r, c).b = side() }
    const setLeft = (r: number, c: number) => { borderSides(map, r, c).l = side() }
    const setRight = (r: number, c: number) => { borderSides(map, r, c).r = side() }

    const applyHorizontalInside = () => {
      for (let c = c1; c <= c2; c += 1) {
        for (let r = r1; r < r2; r += 1) {
          setBottom(r, c)
          setTop(r + 1, c)
        }
      }
    }
    const applyVerticalInside = () => {
      for (let r = r1; r <= r2; r += 1) {
        for (let c = c1; c < c2; c += 1) {
          setRight(r, c)
          setLeft(r, c + 1)
        }
      }
    }
    const applyOuter = () => {
      for (let c = c1; c <= c2; c += 1) {
        setTop(r1, c)
        setBottom(r2, c)
      }
      for (let r = r1; r <= r2; r += 1) {
        setLeft(r, c1)
        setRight(r, c2)
      }
    }

    switch (borderType) {
      case 'border-top':
        for (let c = c1; c <= c2; c += 1) setTop(r1, c)
        break
      case 'border-bottom':
        for (let c = c1; c <= c2; c += 1) setBottom(r2, c)
        break
      case 'border-left':
        for (let r = r1; r <= r2; r += 1) setLeft(r, c1)
        break
      case 'border-right':
        for (let r = r1; r <= r2; r += 1) setRight(r, c2)
        break
      case 'border-outside':
        applyOuter()
        break
      case 'border-horizontal':
        applyHorizontalInside()
        break
      case 'border-vertical':
        applyVerticalInside()
        break
      case 'border-inside':
        applyHorizontalInside()
        applyVerticalInside()
        break
      case 'border-all':
        applyOuter()
        applyHorizontalInside()
        applyVerticalInside()
        break
      default:
        // Diagonal/unknown types are not expanded into box borders.
        break
    }
  }
}

/** F2 export: write borderInfo back as per-cell ExcelJS borders. */
export function applyFortuneBorders(worksheet: ExcelJS.Worksheet, sheet: Sheet): void {
  const borderInfo = sheet.config?.borderInfo
  if (!borderInfo || borderInfo.length === 0) return

  const map = new Map<string, MutableBorderSides>()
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
    } else if ((entry as { rangeType?: string }).rangeType === 'range') {
      materializeRangeBorder(entry as FortuneBorderRangeEntry, map)
    }
  }

  for (const [key, sides] of map) {
    const [rText, cText] = key.split('_')
    const r = Number(rText)
    const c = Number(cText)
    if (!validCellCoord(r, c)) continue
    const top = fortuneSideToExcel(sides.t)
    const left = fortuneSideToExcel(sides.l)
    const bottom = fortuneSideToExcel(sides.b)
    const right = fortuneSideToExcel(sides.r)
    if (!top && !left && !bottom && !right) continue
    const excelCell = worksheet.getCell(r + 1, c + 1)
    // Copy-on-write so setting a border never mutates a shared cell.style object.
    excelCell.style = { ...excelCell.style, border: { top, left, bottom, right } }
  }
}
