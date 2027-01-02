import type { Cell, CellMatrix, Sheet } from '@fortune-sheet/core'

/** Style fields that make an otherwise-empty cell document content. */
const STYLE_CELL_KEYS = [
  'bg', 'ff', 'fc', 'bl', 'it', 'fs', 'cl', 'un', 'vt', 'ht',
  'tb', 'tr', 'rt', 'mc', 'qp', 'ct', 'ps', 'bd', '_xlsxProtection',
] as const

/**
 * A cell counts as content when it holds a value/formula OR any authored style.
 * Previously only v/m/f were checked, so applying a background / font / align to
 * an empty cell was invisible to the fingerprint and never flagged dirty.
 */
function cellHasContentOrStyle(cell: Cell): boolean {
  const c = cell as Cell & Record<string, unknown>
  if (c.v != null || c.m != null || c.f) return true
  for (const key of STYLE_CELL_KEYS) {
    if (c[key] != null) return true
  }
  return false
}

function matrixToCelldata(data: CellMatrix | undefined): NonNullable<Sheet['celldata']> {
  if (!data?.length) return []
  const celldata: NonNullable<Sheet['celldata']> = []
  for (let r = 0; r < data.length; r++) {
    const row = data[r]
    if (!row) continue
    for (let c = 0; c < row.length; c++) {
      const cell = row[c]
      if (cell != null && cellHasContentOrStyle(cell)) {
        celldata.push({ r, c, v: cell })
      }
    }
  }
  return celldata
}

/** Fortune keeps the import seed after editing; the expanded live matrix wins. */
export function authoredCells(sheet: Sheet): NonNullable<Sheet['celldata']> {
  if (Array.isArray(sheet.data)) return matrixToCelldata(sheet.data)
  return (sheet.celldata ?? []).filter((entry) => entry?.v != null && cellHasContentOrStyle(entry.v))
}
