
// Excel hard limits (rows/cols are 0-based here, inclusive max).
export const EXCEL_MAX_ROW = 1_048_575

export const EXCEL_MAX_COLUMN = 16_383

// FortuneSheet allocates one active dense matrix on open rather than every tab
// at once. Enforce a per-sheet active matrix cap, a workbook-wide cumulative
// matrix cap, and an optional populated-cell cap so legitimate sparse or
// 50k-row sheets open cleanly while dense oversized workbooks still fail fast.
export const MAX_RENDER_SHEET_CELLS = 4_000_000

export const MAX_RENDER_WORKBOOK_CELLS = 8_000_000

export const MAX_RENDER_POPULATED_CELLS = 1_000_000

export type SheetRenderDimension = readonly [
  rows: number,
  columns: number,
  populatedCells?: number,
]

const RENDER_BUDGET_EXCEEDED_MESSAGE = 'The spreadsheet layout is too large to display'

export function checkWorkbookRenderBudget(dimensions: Iterable<SheetRenderDimension>): void {
  let totalWorkbookCells = 0
  let totalPopulatedCells = 0
  for (const [rows, columns, populatedCells] of dimensions) {
    const sheetCells = rows * columns
    if (!Number.isFinite(sheetCells) || sheetCells > MAX_RENDER_SHEET_CELLS) {
      throw new Error(RENDER_BUDGET_EXCEEDED_MESSAGE)
    }
    totalWorkbookCells += sheetCells
    if (!Number.isFinite(totalWorkbookCells) || totalWorkbookCells > MAX_RENDER_WORKBOOK_CELLS) {
      throw new Error(RENDER_BUDGET_EXCEEDED_MESSAGE)
    }
    if (populatedCells !== undefined) {
      totalPopulatedCells += populatedCells
      if (!Number.isFinite(totalPopulatedCells) || totalPopulatedCells > MAX_RENDER_POPULATED_CELLS) {
        throw new Error(RENDER_BUDGET_EXCEEDED_MESSAGE)
      }
    }
  }
}

function stripEdgeQuotesAndSpace(value: string): string {
  return value.replace(/^[\s']+|[\s']+$/g, '')
}

/** Drop illegal worksheet-name characters and guarantee uniqueness. */
export function uniqueSheetName(name: string, index: number, used: Set<string>): string {
  const fallback = `Sheet${index + 1}`
  const cleaned = stripEdgeQuotesAndSpace(
    stripEdgeQuotesAndSpace((name || fallback).replace(/[\\/?*\[\]:]/g, ' '))
      .slice(0, 31),
  ) || fallback
  let candidate = cleaned
  let suffix = 1
  while (used.has(candidate.toLowerCase())) {
    suffix += 1
    const suffixText = ` ${suffix}`
    const maxPrefixLength = Math.max(1, 31 - suffixText.length)
    const prefix = stripEdgeQuotesAndSpace(cleaned.slice(0, maxPrefixLength))
      || fallback.slice(0, maxPrefixLength)
    candidate = prefix + suffixText
  }
  used.add(candidate.toLowerCase())
  return candidate
}

/** Reject non-integer / out-of-bounds / negative cell coordinates. */
export function validCellCoord(r: unknown, c: unknown): boolean {
  return Number.isInteger(r) && Number.isInteger(c)
    && (r as number) >= 0 && (c as number) >= 0
    && (r as number) <= EXCEL_MAX_ROW && (c as number) <= EXCEL_MAX_COLUMN
}

export function ensureSheetId(order: number, existing?: string): string {
  return existing && existing.length > 0 ? existing : `sheet_${order}_${Math.random().toString(36).slice(2, 9)}`
}

export function asArrayBuffer(value: ArrayBuffer | Uint8Array): ArrayBuffer {
  if (value instanceof ArrayBuffer) return value
  if (
    value.byteOffset === 0
    && value.byteLength === value.buffer.byteLength
    && value.buffer instanceof ArrayBuffer
  ) {
    return value.buffer
  }
  return value.slice().buffer
}

// Excel character-width → pixel conversion assumes Calibri 11 (max digit width
// 7px), the workbook default: pixels = TRUNC(width * 7 + 5).
export const EXCEL_COLUMN_WIDTH_PX_FACTOR = 7

export const EXCEL_COLUMN_WIDTH_PX_PADDING = 5

// Row heights are stored in points; 1 point = 96/72 pixels at 96 DPI.
export const POINT_TO_PIXEL = 96 / 72

/** Runtime shape of an entry in worksheet.model.merges (the shipped .d.ts
 *  wrongly types these as strings; exceljs pushes Range model objects). */
export type ExcelRangeModel = {
  top?: unknown
  left?: unknown
  bottom?: unknown
  right?: unknown
}

export function excelColumnWidthToPixels(width: number): number {
  return Math.max(
    Math.round(width * EXCEL_COLUMN_WIDTH_PX_FACTOR + EXCEL_COLUMN_WIDTH_PX_PADDING),
    1,
  )
}

/** Column letters (`A`, `Z`, `AA`) → 0-based index. */
export function columnLettersToIndex(text: string): number {
  let index = 0
  for (const character of text.toUpperCase()) {
    const digit = character.charCodeAt(0) - 64
    if (digit < 1 || digit > 26) return -1
    index = index * 26 + digit
  }
  return index - 1
}

/** 0-based index → column letters. */
export function indexToColumnLetters(index: number): string {
  let remaining = index + 1
  let text = ''
  while (remaining > 0) {
    const digit = (remaining - 1) % 26
    text = String.fromCharCode(65 + digit) + text
    remaining = Math.floor((remaining - 1) / 26)
  }
  return text
}

export type CellAddressRange = { r1: number; r2: number; c1: number; c2: number }

/** Parse a plain Excel address or range (`A1`, `$A$1:$B$2`, `A1:B2`). */
export function parseCellAddress(address: string): CellAddressRange | null {
  const parts = address
    .replace(/^[^!]*!/, '')
    .replace(/\$/g, '')
    .split(':')
  if (parts.length < 1 || parts.length > 2) return null
  const parsePart = (part: string): { r: number; c: number } | null => {
    const match = /^([A-Za-z]+)(\d+)$/.exec(part.trim())
    if (!match) return null
    const c = columnLettersToIndex(match[1])
    const r = Number(match[2]) - 1
    if (c < 0 || r < 0) return null
    return { r, c }
  }
  const start = parsePart(parts[0])
  if (!start) return null
  const end = parts[1] ? parsePart(parts[1]) : start
  if (!end) return null
  return {
    r1: Math.min(start.r, end.r),
    r2: Math.max(start.r, end.r),
    c1: Math.min(start.c, end.c),
    c2: Math.max(start.c, end.c),
  }
}
