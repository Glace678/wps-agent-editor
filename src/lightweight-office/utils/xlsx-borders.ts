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
  style: number
  color: string
}

type FortuneDiagonalBorderSide = FortuneBorderSide & {
  up?: boolean
  down?: boolean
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

/** Convert an ExcelJS diagonal border side when style is valid and up || down is true. */
function toFortuneDiagonalBorderSide(
  side: ExcelDiagonalBorderSide | undefined,
  themeColors: string[],
): FortuneDiagonalBorderSide | null {
  if (!side || !side.style) return null
  const up = side.up === true
  const down = side.down === true
  if (!up && !down) return null
  const base = toFortuneBorderSide(side, themeColors)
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
      const diagonal = toFortuneDiagonalBorderSide(borders.diagonal, themeColors)
      sides = (l || r || t || b || diagonal) ? { l, r, t, b, diagonal } : null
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
        ...(sides.diagonal ? { diagonal: { ...sides.diagonal } } : {}),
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
  diagonal?: FortuneDiagonalBorderSide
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

/** Expand a range-form borderInfo entry into per-cell sides in `map`. */
function materializeRangeBorder(
  entry: FortuneBorderRangeEntry,
  map: RowBorderMap,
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
        const rowMap = map.get(r)
        if (!rowMap) continue
        for (let c = c1; c <= c2; c += 1) {
          rowMap.delete(c)
        }
        if (rowMap.size === 0) map.delete(r)
      }
      // Also strip touching outer edges from immediate neighbor cells.
      const aboveRow = map.get(r1 - 1)
      if (aboveRow) {
        for (let c = c1; c <= c2; c += 1) {
          const above = aboveRow.get(c)
          if (above) delete above.b
        }
      }
      const belowRow = map.get(r2 + 1)
      if (belowRow) {
        for (let c = c1; c <= c2; c += 1) {
          const below = belowRow.get(c)
          if (below) delete below.t
        }
      }
      for (let r = r1; r <= r2; r += 1) {
        const rowMap = map.get(r)
        if (!rowMap) continue
        const left = rowMap.get(c1 - 1)
        if (left) delete left.r
        const right = rowMap.get(c2 + 1)
        if (right) delete right.l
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

    const applyHorizontalInside = () => {
      for (let r = r1; r < r2; r += 1) {
        const upperRow = getOrCreateRow(map, r)
        const lowerRow = getOrCreateRow(map, r + 1)
        for (let c = c1; c <= c2; c += 1) {
          rowBorderSides(upperRow, c).b = sharedSide
          rowBorderSides(lowerRow, c).t = sharedSide
        }
      }
    }
    const applyVerticalInside = () => {
      for (let r = r1; r <= r2; r += 1) {
        const rowMap = getOrCreateRow(map, r)
        for (let c = c1; c < c2; c += 1) {
          rowBorderSides(rowMap, c).r = sharedSide
          rowBorderSides(rowMap, c + 1).l = sharedSide
        }
      }
    }
    const applyOuter = () => {
      const topRow = getOrCreateRow(map, r1)
      const bottomRow = r2 === r1 ? topRow : getOrCreateRow(map, r2)
      for (let c = c1; c <= c2; c += 1) {
        rowBorderSides(topRow, c).t = sharedSide
        rowBorderSides(bottomRow, c).b = sharedSide
      }
      for (let r = r1; r <= r2; r += 1) {
        const rowMap = getOrCreateRow(map, r)
        rowBorderSides(rowMap, c1).l = sharedSide
        rowBorderSides(rowMap, c2).r = sharedSide
      }
    }

    switch (borderType) {
      case 'border-top': {
        const topRow = getOrCreateRow(map, r1)
        for (let c = c1; c <= c2; c += 1) rowBorderSides(topRow, c).t = sharedSide
        break
      }
      case 'border-bottom': {
        const bottomRow = getOrCreateRow(map, r2)
        for (let c = c1; c <= c2; c += 1) rowBorderSides(bottomRow, c).b = sharedSide
        break
      }
      case 'border-left':
        for (let r = r1; r <= r2; r += 1) {
          rowBorderSides(getOrCreateRow(map, r), c1).l = sharedSide
        }
        break
      case 'border-right':
        for (let r = r1; r <= r2; r += 1) {
          rowBorderSides(getOrCreateRow(map, r), c2).r = sharedSide
        }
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
        for (let r = r1; r <= r2; r += 1) {
          const rowMap = getOrCreateRow(map, r)
          for (let c = c1; c <= c2; c += 1) {
            const sides = rowBorderSides(rowMap, c)
            sides.t = sharedSide
            sides.b = sharedSide
            sides.l = sharedSide
            sides.r = sharedSide
          }
        }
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
    } else if ((entry as { rangeType?: string }).rangeType === 'range') {
      materializeRangeBorder(entry as FortuneBorderRangeEntry, map)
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
      entry = {
        key,
        excel: {
          style: styleName,
          color: { argb },
          up,
          down,
        },
      }
      diagonalByKey.set(key, entry)
    }
    diagonalByRef.set(side, entry)
    return entry
  }

  let lastT: FortuneBorderSide | undefined
  let lastL: FortuneBorderSide | undefined
  let lastB: FortuneBorderSide | undefined
  let lastR: FortuneBorderSide | undefined
  let lastDiagonal: FortuneDiagonalBorderSide | undefined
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
      ) {
        composite = lastComposite
      } else {
        const topEntry = toCachedExcelSide(sides.t)
        const leftEntry = toCachedExcelSide(sides.l)
        const bottomEntry = toCachedExcelSide(sides.b)
        const rightEntry = toCachedExcelSide(sides.r)
        const diagonalEntry = toCachedExcelDiagonal(sides.diagonal)
        if (!topEntry && !leftEntry && !bottomEntry && !rightEntry && !diagonalEntry) {
          composite = null
        } else {
          const compositeKey = `${topEntry?.key ?? ''}|${leftEntry?.key ?? ''}|${bottomEntry?.key ?? ''}|${rightEntry?.key ?? ''}|${diagonalEntry?.key ?? ''}`
          let cached = compositeCache.get(compositeKey)
          if (!cached) {
            const border: Partial<ExcelJS.Borders> = {}
            if (topEntry) border.top = topEntry.excel
            if (leftEntry) border.left = leftEntry.excel
            if (bottomEntry) border.bottom = bottomEntry.excel
            if (rightEntry) border.right = rightEntry.excel
            if (diagonalEntry) border.diagonal = diagonalEntry.excel
            cached = {
              border,
              borderOnlyByType: new Map(),
              styledByExisting: new WeakMap(),
            }
            compositeCache.set(compositeKey, cached)
          }
          composite = cached
        }
        lastT = sides.t
        lastL = sides.l
        lastB = sides.b
        lastR = sides.r
        lastDiagonal = sides.diagonal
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
