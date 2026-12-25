import ExcelJS from 'exceljs'
import type { Cell as ExcelCell } from 'exceljs'
import type { Cell, Sheet } from '@fortune-sheet/core'

/** Plain text of an ExcelJS note (string or rich-text comment). */
function noteText(note: unknown): string {
  if (typeof note === 'string') return note
  if (note && typeof note === 'object') {
    const texts = (note as { texts?: unknown }).texts
    if (Array.isArray(texts)) {
      return texts
        .map((run) => String((run as { text?: unknown })?.text ?? ''))
        .join('')
    }
  }
  return ''
}

type FortuneCommentEntry = { r: number; c: number; value: string }

/** Extract a Fortune `ps` comment descriptor for a single cell (single-pass import). */
export function extractFortuneCellComment(cell: ExcelCell): Cell['ps'] | undefined {
  const value = noteText((cell as { note?: unknown }).note)
  if (!value) return undefined
  return {
    left: null,
    top: null,
    width: null,
    height: null,
    value,
    isShow: false,
  }
}

/** F2: collect notes/threads comments as Fortune `ps` descriptors. */
export function collectFortuneComments(
  worksheet: ExcelJS.Worksheet,
): FortuneCommentEntry[] {
  const comments: FortuneCommentEntry[] = []
  // The callback numeric params carry the coordinates; the typed Cell's
  // row/col fields are address strings (see exceljs Address).
  worksheet.eachRow({ includeEmpty: true }, (row, rowNumber) => {
    row.eachCell({ includeEmpty: true }, (cell, columnNumber) => {
      const value = noteText((cell as { note?: unknown }).note)
      if (value) comments.push({ r: rowNumber - 1, c: columnNumber - 1, value })
    })
  })
  return comments
}

/** Attach collected comments to celldata entries (or add blank entries). */
export function applyCommentsToCelldata(
  celldata: NonNullable<Sheet['celldata']>,
  comments: FortuneCommentEntry[],
): void {
  if (comments.length === 0) return
  const indexByCoord = new Map<string, number>()
  for (let i = 0; i < celldata.length; i += 1) {
    indexByCoord.set(`${celldata[i].r}_${celldata[i].c}`, i)
  }
  for (const comment of comments) {
    const key = `${comment.r}_${comment.c}`
    const index = indexByCoord.get(key)
    // Geometry null: Fortune positions the comment box from the cell.
    const ps = {
      left: null,
      top: null,
      width: null,
      height: null,
      value: comment.value,
      isShow: false,
    }
    if (index !== undefined && celldata[index].v) {
      celldata[index] = { ...celldata[index], v: { ...celldata[index].v, ps } }
    } else if (index !== undefined) {
      celldata[index] = { ...celldata[index], v: { ps } }
    } else {
      indexByCoord.set(key, celldata.length)
      celldata.push({ r: comment.r, c: comment.c, v: { ps } })
    }
  }
}

/** F2 export: a Fortune `ps` descriptor becomes an ExcelJS cell note. */
export function applyFortuneCellComment(excelCell: ExcelCell, cell: Cell | null | undefined): void {
  const value = cell?.ps?.value
  if (typeof value === 'string' && value.trim()) {
    excelCell.note = value
  }
}
