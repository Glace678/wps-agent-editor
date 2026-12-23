import ExcelJS from 'exceljs'
import type { Sheet } from '@fortune-sheet/core'
import { fortuneColorToArgb, normalizeRgb, resolveExcelColor, type ExtendedExcelColor } from './xlsx-cell-formats'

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

/** F2: per-cell borderInfo entries from cell borders. */
export function collectFortuneBorderInfo(
  worksheet: ExcelJS.Worksheet,
  themeColors: string[],
): NonNullable<NonNullable<Sheet['config']>['borderInfo']> {
  const borderInfo: NonNullable<NonNullable<Sheet['config']>['borderInfo']> = []
  // Coordinates come from the callback numbers; Cell.row/col are strings.
  worksheet.eachRow({ includeEmpty: true }, (row, rowNumber) => {
    row.eachCell({ includeEmpty: true }, (cell, columnNumber) => {
      const borders = cell.border as ExcelBordersShape | undefined
      if (!borders) return
      const l = toFortuneBorderSide(borders.left, themeColors)
      const r = toFortuneBorderSide(borders.right, themeColors)
      const t = toFortuneBorderSide(borders.top, themeColors)
      const b = toFortuneBorderSide(borders.bottom, themeColors)
      if (!l && !r && !t && !b) return
      borderInfo.push({
        rangeType: 'cell',
        value: {
          row_index: rowNumber - 1,
          col_index: columnNumber - 1,
          l,
          r,
          t,
          b,
        },
      })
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

    const setTop = (r: number, c: number) => { borderSides(map, r, c).t = side() }
    const setBottom = (r: number, c: number) => { borderSides(map, r, c).b = side() }
    const setLeft = (r: number, c: number) => { borderSides(map, r, c).l = side() }
    const setRight = (r: number, c: number) => { borderSides(map, r, c).r = side() }

    for (let c = c1; c <= c2; c += 1) {
      setTop(r1, c)
      setBottom(r2, c)
      // Horizontal interior boundaries: b above, t below.
      for (let r = r1; r < r2; r += 1) {
        setBottom(r, c)
        setTop(r + 1, c)
      }
    }
    for (let r = r1; r <= r2; r += 1) {
      setLeft(r, c1)
      setRight(r, c2)
      for (let c = c1; c < c2; c += 1) {
        setRight(r, c)
        setLeft(r, c + 1)
      }
    }

    // Interior-only and none variants opt out of the outer sides applied
    // above. Everything else keeps the outer ring.
    if (entry.borderType === 'border-inside' || entry.borderType === 'border-none') {
      for (let c = c1; c <= c2; c += 1) {
        delete borderSides(map, r1, c).t
        delete borderSides(map, r2, c).b
      }
      for (let r = r1; r <= r2; r += 1) {
        delete borderSides(map, r, c1).l
        delete borderSides(map, r, c2).r
      }
    }
    if (entry.borderType === 'border-none') {
      // Remove interior boundaries too, leaving no trace of this entry.
      for (let r = r1; r <= r2; r += 1) {
        for (let c = c1; c <= c2; c += 1) {
          map.delete(borderKey(r, c))
        }
      }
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
      if (!value) continue
      const sides = borderSides(map, value.row_index, value.col_index)
      if (value.t) sides.t = value.t
      if (value.b) sides.b = value.b
      if (value.l) sides.l = value.l
      if (value.r) sides.r = value.r
    } else if ((entry as { rangeType?: string }).rangeType === 'range') {
      materializeRangeBorder(entry as FortuneBorderRangeEntry, map)
    }
  }

  for (const [key, sides] of map) {
    const [rText, cText] = key.split('_')
    const r = Number(rText)
    const c = Number(cText)
    if (!Number.isInteger(r) || !Number.isInteger(c)) continue
    const excelCell = worksheet.getCell(r + 1, c + 1)
    excelCell.border = {
      top: fortuneSideToExcel(sides.t),
      left: fortuneSideToExcel(sides.l),
      bottom: fortuneSideToExcel(sides.b),
      right: fortuneSideToExcel(sides.r),
    }
  }
}
