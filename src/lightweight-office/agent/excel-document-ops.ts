import type { WorkbookInstance } from '@fortune-sheet/react'
import type { AgentEditCommand, DocumentOperationResult } from '@/types/document'
import { columnLettersToIndex, indexToColumnLetters } from '../utils/xlsx-coordinates'

const MAX_EXCEL_ROWS = 1_048_576
const MAX_EXCEL_COLS = 16_384

export const EXCEL_CELL_EDIT_IN_PROGRESS_ERROR =
  'EXCEL_CELL_EDIT_IN_PROGRESS: User is currently editing a cell. Wait for the active inline edit to finish before writing.'

type EditableWorkbookHandle = WorkbookInstance & {
  isEditingCell?: () => boolean
  handleUndo?: () => void
  handleRedo?: () => void
  getHistoryDepth?: () => { undo: number; redo: number }
  clearRedoHistory?: () => void
  trimUndoHistory?: (targetLength: number) => void
}

export function getExcelUndoDepth(workbook: WorkbookInstance | null | undefined): number | null {
  if (!workbook) return null
  const fn = (workbook as EditableWorkbookHandle).getHistoryDepth
  if (typeof fn !== 'function') return null
  try {
    const depth = fn.call(workbook)
    if (depth && typeof depth.undo === 'number' && Number.isFinite(depth.undo) && depth.undo >= 0) {
      return depth.undo
    }
  } catch {
    return null
  }
  return null
}

export function isExcelWorkbookEditingCell(workbook: WorkbookInstance | null | undefined): boolean {
  if (!workbook) return false
  const check = (workbook as EditableWorkbookHandle).isEditingCell
  if (typeof check !== 'function') return false
  try {
    return Boolean(check.call(workbook))
  } catch {
    return false
  }
}

export interface ClassifiedExcelWriteValue {
  isFormula: boolean
  normalizedFormula?: string
  writeValue: unknown
}

/**
 * Match FortuneSheet's formula semantics: a string is a formula only when it
 * begins with '=' with no leading whitespace and has non-empty content after '='.
 * Trailing whitespace on a valid formula is normalized away; strings with leading
 * whitespace (e.g. " =SUM(A1:A2)") are preserved verbatim as text literals.
 */
export function classifyExcelWriteValue(value: unknown): ClassifiedExcelWriteValue {
  if (typeof value === 'string' && value.startsWith('=')) {
    const normalizedFormula = value.trimEnd()
    if (normalizedFormula.length > 1) {
      return {
        isFormula: true,
        normalizedFormula,
        writeValue: normalizedFormula,
      }
    }
  }
  return {
    isFormula: false,
    writeValue: value,
  }
}
export function formatA1Ref(row: number, col: number): string {
  return `${indexToColumnLetters(col)}${row + 1}`
}

export interface ParsedA1Ref {
  sheet?: string
  row: number // 0-based
  col: number // 0-based
  ref: string
}

export function parseA1Ref(raw: string): ParsedA1Ref | null {
  const trimmed = raw.trim()
  if (!trimmed) return null
  let sheet: string | undefined
  let cellPart = trimmed
  const bang = trimmed.lastIndexOf('!')
  if (bang >= 0) {
    let rawSheet = trimmed.slice(0, bang).trim()
    if (rawSheet.startsWith("'") && rawSheet.endsWith("'") && rawSheet.length >= 2) {
      rawSheet = rawSheet.slice(1, -1).replace(/''/g, "'")
    }
    sheet = rawSheet || undefined
    cellPart = trimmed.slice(bang + 1).trim()
  }
  const m = cellPart.match(/^\$?([A-Za-z]{1,3})\$?(\d+)$/)
  if (!m) return null
  const col = columnLettersToIndex(m[1])
  const row = Number.parseInt(m[2], 10) - 1
  if (!Number.isInteger(row) || row < 0 || row >= MAX_EXCEL_ROWS) return null
  if (!Number.isInteger(col) || col < 0 || col >= MAX_EXCEL_COLS) return null
  return { sheet, row, col, ref: formatA1Ref(row, col) }
}

export interface ParsedA1Range {
  sheet?: string
  startRow: number // 0-based inclusive
  startCol: number // 0-based inclusive
  endRow: number // 0-based inclusive
  endCol: number // 0-based inclusive
  rangeRef: string
}

export function parseA1Range(raw: string): ParsedA1Range | null {
  const trimmed = raw.trim()
  if (!trimmed) {
    return null
  }
  let sheet: string | undefined
  let rangePart = trimmed
  const bang = trimmed.lastIndexOf('!')
  if (bang >= 0) {
    let rawSheet = trimmed.slice(0, bang).trim()
    if (rawSheet.startsWith("'") && rawSheet.endsWith("'") && rawSheet.length >= 2) {
      rawSheet = rawSheet.slice(1, -1).replace(/''/g, "'")
    }
    sheet = rawSheet || undefined
    rangePart = trimmed.slice(bang + 1).trim()
  }
  const parts = rangePart.split(':')
  if (parts.length > 2) {
    return null
  }
  const start = parseA1Ref(parts[0] ?? '')
  if (!start) {
    return null
  }
  const end = parts.length === 2 ? parseA1Ref(parts[1] ?? '') : start
  if (!end) {
    return null
  }
  const startRow = Math.min(start.row, end.row)
  const endRow = Math.max(start.row, end.row)
  const startCol = Math.min(start.col, end.col)
  const endCol = Math.max(start.col, end.col)
  const startRef = formatA1Ref(startRow, startCol)
  const endRef = formatA1Ref(endRow, endCol)
  return {
    sheet: sheet ?? start.sheet ?? end.sheet,
    startRow,
    startCol,
    endRow,
    endCol,
    rangeRef: startRef === endRef ? startRef : `${startRef}:${endRef}`,
  }
}

function extractInlineStringText(cell: any): string | null {
  const runs = cell?.ct?.s
  if (!Array.isArray(runs) || runs.length === 0) return null
  const joined = runs.map((r: any) => String(r?.v ?? '')).join('')
  return joined.length > 0 ? joined : null
}

function extractCellDisplay(cell: any): { text: string; formula?: string; isEmpty: boolean } {
  if (cell == null) return { text: '', isEmpty: true }
  const formula = typeof cell.f === 'string' && cell.f.trim().length > 0 ? cell.f.trim() : undefined
  const inlineStr = extractInlineStringText(cell)
  const rawDisplay = inlineStr ?? (cell.m !== undefined && cell.m !== null && String(cell.m) !== ''
    ? String(cell.m)
    : cell.v !== undefined && cell.v !== null
      ? String(cell.v)
      : '')
  const isEmpty = rawDisplay === '' && !formula
  return { text: rawDisplay, formula, isEmpty }
}

function formatCellValueForRead(cell: any): string {
  const { text, formula, isEmpty } = extractCellDisplay(cell)
  if (isEmpty) return ''
  const clean = text.replace(/\r?\n/g, ' ').replace(/\|/g, '\\|')
  if (formula) {
    const normalizedFormula = formula.startsWith('=') ? formula : `=${formula}`
    return clean ? `${clean} [${normalizedFormula}]` : `[${normalizedFormula}]`
  }
  return clean
}

interface SheetCellEntry {
  r: number
  c: number
  v: any
}

function collectSheetCells(sheet: any): SheetCellEntry[] {
  const entries: SheetCellEntry[] = []
  if (Array.isArray(sheet?.data) && sheet.data.length > 0) {
    for (let r = 0; r < sheet.data.length; r++) {
      const row = sheet.data[r]
      if (!Array.isArray(row)) continue
      for (let c = 0; c < row.length; c++) {
        const cell = row[c]
        if (cell == null) continue
        if (!extractCellDisplay(cell).isEmpty) {
          entries.push({ r, c, v: cell })
        }
      }
    }
    return entries
  }
  if (Array.isArray(sheet?.celldata)) {
    for (const item of sheet.celldata) {
      if (item && typeof item.r === 'number' && typeof item.c === 'number' && item.v != null) {
        if (!extractCellDisplay(item.v).isEmpty) {
          entries.push({ r: item.r, c: item.c, v: item.v })
        }
      }
    }
  }
  return entries
}

function summarizeSheet(sheet: any, isActive: boolean): {
  name: string
  id?: string
  active: boolean
  usedRange: string
  rowCount: number
  colCount: number
  frozen?: string
  merges: string[]
  cells: SheetCellEntry[]
} {
  const cells = collectSheetCells(sheet)
  let minR = Number.POSITIVE_INFINITY
  let maxR = -1
  let minC = Number.POSITIVE_INFINITY
  let maxC = -1
  for (const item of cells) {
    if (item.r < minR) minR = item.r
    if (item.r > maxR) maxR = item.r
    if (item.c < minC) minC = item.c
    if (item.c > maxC) maxC = item.c
  }
  const usedRange = maxR >= 0 ? `${formatA1Ref(minR, minC)}:${formatA1Ref(maxR, maxC)}` : '(empty)'
  const merges: string[] = []
  const mergeMap = sheet?.config?.merge
  if (mergeMap && typeof mergeMap === 'object') {
    for (const key of Object.keys(mergeMap).sort()) {
      const m = mergeMap[key]
      if (m && typeof m.r === 'number' && typeof m.c === 'number' && typeof m.rs === 'number' && typeof m.cs === 'number') {
        merges.push(`${formatA1Ref(m.r, m.c)}:${formatA1Ref(m.r + m.rs - 1, m.c + m.cs - 1)}`)
      }
    }
  }
  let frozen: string | undefined
  if (sheet?.frozen?.type) {
    const fr = sheet.frozen.range
    if (fr && typeof fr.row_focus === 'number' && typeof fr.column_focus === 'number') {
      frozen = `${sheet.frozen.type} (R${fr.row_focus + 1}C${fr.column_focus + 1})`
    } else {
      frozen = String(sheet.frozen.type)
    }
  }
  return {
    name: String(sheet?.name ?? 'Sheet1'),
    id: sheet?.id,
    active: isActive,
    usedRange,
    rowCount: maxR >= 0 ? maxR - minR + 1 : 0,
    colCount: maxC >= 0 ? maxC - minC + 1 : 0,
    frozen,
    merges,
    cells,
  }
}

export interface ReadExcelDocumentOptions {
  mode?: 'outline' | 'slice' | 'search'
  sheet?: string
  maxRows?: number
  startRow?: number
  endRow?: number
  range?: string
  search?: string
  stableRef?: {
    sheet?: string
    range?: string
    row?: number
    col?: number
  } | string
}

export function readExcelDocument(
  workbook: WorkbookInstance,
  options?: ReadExcelDocumentOptions,
): DocumentOperationResult {
  const allSheets = typeof workbook.getAllSheets === 'function' ? workbook.getAllSheets() : []
  const activeSheet = typeof workbook.getSheet === 'function' ? workbook.getSheet() : allSheets[0]
  const sheetList = allSheets.length > 0 ? allSheets : activeSheet ? [activeSheet] : []

  if (sheetList.length === 0) {
    return { success: true, content: '[Workbook: 0 sheets]', sheets: [] }
  }

  const summaries = sheetList.map((s) =>
    summarizeSheet(s, Boolean(activeSheet && ((s.id && s.id === activeSheet.id) || s.name === activeSheet.name))),
  )

  const mode = options?.mode ?? 'slice'
  const stableObj = options?.stableRef && typeof options.stableRef === 'object'
    ? options.stableRef
    : undefined
  const rawRange = options?.range ?? stableObj?.range
  const parsedRange = typeof rawRange === 'string' && rawRange.trim().length > 0
    ? parseA1Range(rawRange)
    : null
  if (typeof rawRange === 'string' && rawRange.trim().length > 0 && !parsedRange) {
    return {
      success: false,
      errorCode: 'NOT_FOUND',
      error: `INVALID_RANGE: "${rawRange}" is not a valid A1 range`,
    }
  }

  const requestedSheet = (options?.sheet ?? parsedRange?.sheet ?? stableObj?.sheet)?.trim()
  const target = requestedSheet
    ? summaries.find((s) => s.name.toLowerCase() === requestedSheet.toLowerCase())
    : summaries.find((s) => s.active) ?? summaries[0]

  if (!target) {
    return {
      success: false,
      errorCode: 'NOT_FOUND',
      error: `SHEET_NOT_FOUND: sheet "${requestedSheet}" not found. Available sheets: ${summaries.map((s) => s.name).join(', ')}`,
    }
  }

  const lines: string[] = [`[Workbook: ${summaries.length} sheet${summaries.length === 1 ? '' : 's'}]`]
  for (const s of summaries) {
    const parts = [
      `- ${s.name}${s.active ? ' [active]' : ''}`,
      `used: ${s.usedRange}`,
      `cells: ${s.cells.length}`,
    ]
    if (s.frozen) {
      parts.push(`frozen: ${s.frozen}`)
    }
    if (s.merges.length > 0) {
      parts.push(`merges: ${s.merges.slice(0, 8).join(', ')}`)
    }
    lines.push(parts.join(' | '))
  }

  if (mode === 'outline') {
    return {
      success: true,
      mode: 'outline',
      content: lines.join('\n'),
      activeSheet: target.name,
      sheets: summaries.map((s) => ({
        name: s.name,
        active: s.active,
        usedRange: s.usedRange,
        rowCount: s.rowCount,
        colCount: s.colCount,
        cellCount: s.cells.length,
      })),
      truncated: false,
    }
  }

  lines.push('')
  const rangeLabel = parsedRange ? ` range ${parsedRange.rangeRef}` : ''
  lines.push(`### Sheet: ${target.name} (${target.usedRange}${rangeLabel})`)

  // Group cells by row and collect sorted used columns.
  const rowsMap = new Map<number, Map<number, unknown>>()
  const usedColsSet = new Set<number>()
  let minRow0: number | undefined
  if (parsedRange) {
    minRow0 = parsedRange.startRow
  } else if (typeof options?.startRow === 'number' && Number.isFinite(options.startRow)) {
    minRow0 = Math.max(0, Math.floor(options.startRow) - 1)
  }

  let maxRow0: number | undefined
  if (parsedRange) {
    maxRow0 = parsedRange.endRow
  } else if (typeof options?.endRow === 'number' && Number.isFinite(options.endRow)) {
    maxRow0 = Math.max(0, Math.floor(options.endRow) - 1)
  }

  const minCol0 = parsedRange ? parsedRange.startCol : undefined
  const maxCol0 = parsedRange ? parsedRange.endCol : undefined

  for (const cell of target.cells) {
    if (minRow0 !== undefined && cell.r < minRow0) {
      continue
    }
    if (maxRow0 !== undefined && cell.r > maxRow0) {
      continue
    }
    if (minCol0 !== undefined && cell.c < minCol0) {
      continue
    }
    if (maxCol0 !== undefined && cell.c > maxCol0) {
      continue
    }
    usedColsSet.add(cell.c)
    let rowMap = rowsMap.get(cell.r)
    if (!rowMap) {
      rowMap = new Map()
      rowsMap.set(cell.r, rowMap)
    }
    rowMap.set(cell.c, cell.v)
  }

  const sortedCols = [...usedColsSet].sort((a, b) => a - b)
  let sortedRows = [...rowsMap.keys()].sort((a, b) => a - b)

  const searchNeedle = options?.search?.trim().toLowerCase()
  if (searchNeedle && sortedRows.length > 0) {
    const headerRow = sortedRows[0]
    sortedRows = sortedRows.filter((r, idx) => {
      if (idx === 0 && r === headerRow) {
        return true
      }
      const rowMap = rowsMap.get(r)!
      for (const cell of rowMap.values()) {
        const formatted = formatCellValueForRead(cell).toLowerCase()
        if (formatted.includes(searchNeedle)) {
          return true
        }
      }
      return false
    })
  }

  const maxRows = typeof options?.maxRows === 'number' && Number.isFinite(options.maxRows)
    ? Math.max(1, Math.min(1000, Math.floor(options.maxRows)))
    : 200
  const truncated = sortedRows.length > maxRows
  const visibleRows = sortedRows.slice(0, maxRows)

  if (sortedCols.length > 0 && visibleRows.length > 0) {
    const colLetters = sortedCols.map((c) => indexToColumnLetters(c))
    lines.push(`| Row | ${colLetters.join(' | ')} |`)
    lines.push(`| --- | ${colLetters.map(() => '---').join(' | ')} |`)
    for (const r of visibleRows) {
      const rowMap = rowsMap.get(r)!
      const vals = sortedCols.map((c) => formatCellValueForRead(rowMap.get(c)))
      lines.push(`| ${r + 1} | ${vals.join(' | ')} |`)
    }
    if (truncated) {
      lines.push(`[Truncated: showing ${visibleRows.length} of ${sortedRows.length} non-empty rows. Pass {"startRow": ..., "endRow": ...}, {"range": "A1:F50"}, or {"search": "..."} to inspect more.]`)
    }
  } else {
    lines.push('(no populated cells)')
  }

  return {
    success: true,
    mode,
    content: lines.join('\n'),
    activeSheet: target.name,
    sheets: summaries.map((s) => ({
      name: s.name,
      active: s.active,
      usedRange: s.usedRange,
      cellCount: s.cells.length,
    })),
    truncated,
  }
}

interface ResolvedCellWrite {
  sheetName: string
  sheetId?: string
  sheetObj?: any
  row: number
  col: number
  ref: string
  value: unknown
  allowOverwriteFormula: boolean
}

function resolveSheetForWrite(
  workbook: WorkbookInstance,
  requestedSheet?: string,
): { name: string; id?: string; sheetObj: any } | { error: string } {
  const allSheets = typeof workbook.getAllSheets === 'function' ? workbook.getAllSheets() : []
  const activeSheet = typeof workbook.getSheet === 'function' ? workbook.getSheet() : allSheets[0]
  if (!requestedSheet) {
    return {
      name: String(activeSheet?.name ?? 'Sheet1'),
      id: activeSheet?.id,
      sheetObj: activeSheet,
    }
  }
  const found = allSheets.find((s) => s.name.toLowerCase() === requestedSheet.toLowerCase())
    ?? (activeSheet && activeSheet.name.toLowerCase() === requestedSheet.toLowerCase() ? activeSheet : undefined)
  if (!found) {
    const names = allSheets.length > 0 ? allSheets.map((s) => s.name).join(', ') : String(activeSheet?.name ?? '')
    return { error: `SHEET_NOT_FOUND: sheet "${requestedSheet}" not found. Available sheets: ${names}` }
  }
  return { name: found.name, id: found.id, sheetObj: found }
}

function findCoveringMerge(
  sheetObj: any,
  row: number,
  col: number,
): { anchorRow: number; anchorCol: number; anchorRef: string; rangeRef: string } | null {
  const mergeMap = sheetObj?.config?.merge
  if (!mergeMap || typeof mergeMap !== 'object') return null
  for (const key of Object.keys(mergeMap)) {
    const m = mergeMap[key]
    if (
      !m
      || typeof m.r !== 'number'
      || typeof m.c !== 'number'
      || typeof m.rs !== 'number'
      || typeof m.cs !== 'number'
      || m.rs <= 0
      || m.cs <= 0
    ) {
      continue
    }
    if (row >= m.r && row < m.r + m.rs && col >= m.c && col < m.c + m.cs) {
      if (row === m.r && col === m.c) return null
      const anchorRef = formatA1Ref(m.r, m.c)
      const rangeRef = `${anchorRef}:${formatA1Ref(m.r + m.rs - 1, m.c + m.cs - 1)}`
      return { anchorRow: m.r, anchorCol: m.c, anchorRef, rangeRef }
    }
  }
  return null
}

function readExistingFormula(workbook: WorkbookInstance, sheetObj: any, sheetId: string | undefined, row: number, col: number): string | null {
  if (typeof workbook.getCellValue === 'function') {
    try {
      const f = workbook.getCellValue(row, col, sheetId ? { id: sheetId, type: 'f' } : { type: 'f' })
      if (typeof f === 'string' && f.trim().length > 0) return f.trim()
    } catch {
      // fall back to matrix inspection
    }
  }
  const fromData = sheetObj?.data?.[row]?.[col]
  if (typeof fromData?.f === 'string' && fromData.f.trim().length > 0) return fromData.f.trim()
  if (Array.isArray(sheetObj?.celldata)) {
    const entry = sheetObj.celldata.find((c: any) => c?.r === row && c?.c === col)
    if (typeof entry?.v?.f === 'string' && entry.v.f.trim().length > 0) return entry.v.f.trim()
  }
  return null
}

export type CellRollbackSnapshot =
  | { kind: 'cellObject'; cell: Record<string, unknown> }
  | { kind: 'scalar'; value: unknown }
  | { kind: 'absent' }

function cloneCellObject(rawCell: Record<string, unknown>): Record<string, unknown> | null {
  try {
    return structuredClone(rawCell)
  } catch {
    try {
      const parsed: unknown = JSON.parse(JSON.stringify(rawCell))
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>
      }
    } catch {
      // fall back to scalar extraction so snapshotting never aborts a valid batch write
    }
    return null
  }
}

function extractPlainScalarIfUnstyled(
  rawCell: Record<string, unknown>,
): { ok: true; value: unknown } | { ok: false } {
  const keys = Object.keys(rawCell)
  if (keys.length === 0) return { ok: false }
  for (const key of keys) {
    if (key !== 'v' && key !== 'm' && key !== 'f') return { ok: false }
  }
  if (typeof rawCell.f === 'string' && rawCell.f.trim().length > 0) {
    const trimmed = rawCell.f.trim()
    return { ok: true, value: trimmed.startsWith('=') ? trimmed : `=${trimmed}` }
  }
  if ('f' in rawCell && rawCell.f !== undefined && rawCell.f !== null) return { ok: false }
  if (rawCell.v !== undefined && rawCell.v !== null && typeof rawCell.v !== 'object') {
    if (rawCell.m === undefined || rawCell.m === null || String(rawCell.m) === String(rawCell.v)) {
      return { ok: true, value: rawCell.v }
    }
  }
  return { ok: false }
}

function readRawCellFromSheet(sheetObj: any, row: number, col: number): unknown {
  const hasMatrixData = Array.isArray(sheetObj?.data) && sheetObj.data.length > 0
  if (hasMatrixData) {
    const fromData = sheetObj.data[row]?.[col]
    if (fromData != null) return fromData
  } else if (Array.isArray(sheetObj?.celldata)) {
    const entry = sheetObj.celldata.find((c: any) => c?.r === row && c?.c === col)
    if (entry?.v != null) return entry.v
  }
  return null
}

function needsPreClearBeforeObjectRestore(value: unknown): boolean {
  return value !== null
    && typeof value === 'object'
    && !Array.isArray(value)
    && (value as { v?: unknown }).v == null
}
function snapshotCellValue(
  workbook: WorkbookInstance,
  sheetObj: any,
  sheetId: string | undefined,
  row: number,
  col: number,
): CellRollbackSnapshot {
  const rawCell = readRawCellFromSheet(sheetObj, row, col)
  if (rawCell != null) {
    if (typeof rawCell === 'object' && !Array.isArray(rawCell)) {
      const record = rawCell as Record<string, unknown>
      const plainScalar = extractPlainScalarIfUnstyled(record)
      if (plainScalar.ok) return { kind: 'scalar', value: plainScalar.value }
      const cloned = cloneCellObject(record)
      if (cloned !== null) return { kind: 'cellObject', cell: cloned }
    } else {
      return { kind: 'scalar', value: rawCell }
    }
  }
  const existingFormula = readExistingFormula(workbook, sheetObj, sheetId, row, col)
  if (existingFormula) {
    return {
      kind: 'scalar',
      value: existingFormula.startsWith('=') ? existingFormula : `=${existingFormula}`,
    }
  }
  if (typeof workbook.getCellValue === 'function') {
    try {
      const v = workbook.getCellValue(row, col, sheetId ? { id: sheetId, type: 'v' } : { type: 'v' })
      if (v !== undefined && v !== null) return { kind: 'scalar', value: v }
    } catch {
      // fall back to matrix inspection
    }
  }
  if (rawCell != null && typeof rawCell === 'object') {
    const inlineStr = extractInlineStringText(rawCell)
    if (inlineStr !== null) return { kind: 'scalar', value: inlineStr }
    const cellVal = (rawCell as Record<string, unknown>).v
    if (cellVal !== undefined && cellVal !== null) return { kind: 'scalar', value: cellVal }
  }
  return { kind: 'absent' }
}

function applyCellWrite(
  workbook: WorkbookInstance,
  row: number,
  col: number,
  value: unknown,
  sheetId?: string,
): void {
  const opts = sheetId ? { id: sheetId } : undefined
  if (needsPreClearBeforeObjectRestore(value)) {
    if (typeof workbook.clearCell === 'function') {
      if (opts) workbook.clearCell(row, col, opts)
      else workbook.clearCell(row, col)
    } else if (opts) {
      workbook.setCellValue(row, col, null, opts)
    } else {
      workbook.setCellValue(row, col, null)
    }
  }
  if (value === null && typeof workbook.clearCell === 'function') {
    if (opts) workbook.clearCell(row, col, opts)
    else workbook.clearCell(row, col)
  } else if (opts) {
    workbook.setCellValue(row, col, value, opts)
  } else {
    workbook.setCellValue(row, col, value)
  }
}

function restoreCellSnapshot(
  workbook: WorkbookInstance,
  row: number,
  col: number,
  snapshot: CellRollbackSnapshot,
  sheetId?: string,
): void {
  const opts = sheetId ? { id: sheetId } : undefined
  if (snapshot.kind === 'absent') {
    if (typeof workbook.clearCell === 'function') {
      if (opts) workbook.clearCell(row, col, opts)
      else workbook.clearCell(row, col)
    } else if (opts) {
      workbook.setCellValue(row, col, null, opts)
    } else {
      workbook.setCellValue(row, col, null)
    }
    return
  }

  const valueToRestore = snapshot.kind === 'cellObject'
    ? (cloneCellObject(snapshot.cell) ?? snapshot.cell)
    : snapshot.value

  if (needsPreClearBeforeObjectRestore(valueToRestore)) {
    if (typeof workbook.clearCell === 'function') {
      if (opts) workbook.clearCell(row, col, opts)
      else workbook.clearCell(row, col)
    } else if (opts) {
      workbook.setCellValue(row, col, null, opts)
    } else {
      workbook.setCellValue(row, col, null)
    }
  }
  if (opts) {
    workbook.setCellValue(row, col, valueToRestore, opts)
  } else {
    workbook.setCellValue(row, col, valueToRestore)
  }
}

function recalculateSheets(
  workbook: WorkbookInstance,
  sheetIds: Iterable<string | undefined>,
): void {
  if (typeof workbook.calculateFormula !== 'function') return
  const uniqueSheetIds = new Set(sheetIds)
  for (const id of uniqueSheetIds) {
    try {
      workbook.calculateFormula(id)
    } catch {
      /* ignore recalculation errors on mock instances */
    }
  }
}

export interface ExcelVirtualCellStateLike {
  readonly isFormula: boolean
  readonly formula?: string
  readonly value: unknown
}

export type ExcelVirtualCellLookup = (
  sheetName: string,
  row: number,
  col: number,
) => ExcelVirtualCellStateLike | undefined

export interface ResolvedExcelWriteSummary {
  sheetName: string
  sheetId?: string
  row: number
  col: number
  ref: string
  value: unknown
  isFormula: boolean
  normalizedFormula?: string
}

function resolveSingleWrite(
  workbook: WorkbookInstance,
  item: {
    ref?: string
    row?: number
    col?: number
    sheet?: string
    value?: unknown
    text?: string
    allowOverwriteFormula?: boolean
  },
  defaultSheet?: string,
  lookupVirtualCell?: ExcelVirtualCellLookup,
): ResolvedCellWrite | { error: string; existingFormula?: string; ref?: string; anchorRef?: string } {
  let row: number
  let col: number
  let sheetNameArg = item.sheet ?? defaultSheet

  if (typeof item.ref === 'string' && item.ref.trim()) {
    const parsed = parseA1Ref(item.ref)
    if (!parsed) {
      return { error: `INVALID_CELL_REF: "${item.ref}" is not a valid A1 cell reference` }
    }
    row = parsed.row
    col = parsed.col
    if (parsed.sheet) sheetNameArg = parsed.sheet
  } else if (
    typeof item.row === 'number'
    && Number.isFinite(item.row)
    && typeof item.col === 'number'
    && Number.isFinite(item.col)
  ) {
    row = Math.floor(item.row)
    col = Math.floor(item.col)
    if (row < 0 || row >= MAX_EXCEL_ROWS || col < 0 || col >= MAX_EXCEL_COLS) {
      return { error: `CELL_OUT_OF_BOUNDS: (${row}, ${col})` }
    }
  } else {
    return { error: 'INVALID_CELL_TARGET: provide either A1 "ref" (e.g. "B5") or integer "row" and "col"' }
  }

  const sheetRes = resolveSheetForWrite(workbook, sheetNameArg)
  if ('error' in sheetRes) return sheetRes

  const value = item.value !== undefined ? item.value : (item.text ?? '')
  const ref = formatA1Ref(row, col)

  const coveringMerge = findCoveringMerge(sheetRes.sheetObj, row, col)
  if (coveringMerge) {
    return {
      error: `MERGED_CELL_COVERED: ${sheetRes.name}!${ref} is covered by merged range ${coveringMerge.rangeRef}. Write to the top-left anchor cell ${sheetRes.name}!${coveringMerge.anchorRef} instead.`,
      ref: `${sheetRes.name}!${ref}`,
      anchorRef: `${sheetRes.name}!${coveringMerge.anchorRef}`,
    }
  }

  const allowOverwriteFormula = Boolean(item.allowOverwriteFormula)
  const classifiedValue = classifyExcelWriteValue(value)

  if (!allowOverwriteFormula && !classifiedValue.isFormula) {
    const virtualCell = lookupVirtualCell?.(sheetRes.name, row, col)
    const existingFormula = virtualCell !== undefined
      ? (virtualCell.isFormula ? (virtualCell.formula ?? String(virtualCell.value ?? '')) : null)
      : readExistingFormula(workbook, sheetRes.sheetObj, sheetRes.id, row, col)
    if (existingFormula) {
      return {
        error: `FORMULA_OVERWRITE_BLOCKED: ${sheetRes.name}!${ref} contains formula "${existingFormula}". Pass allowOverwriteFormula: true to overwrite it.`,
        existingFormula,
        ref: `${sheetRes.name}!${ref}`,
      }
    }
  }

  return {
    sheetName: sheetRes.name,
    sheetId: sheetRes.id,
    sheetObj: sheetRes.sheetObj,
    row,
    col,
    ref,
    value: classifiedValue.writeValue,
    allowOverwriteFormula,
  }
}

function normalizeFormulaString(formula: string): string {
  const trimmed = formula.trim()
  return trimmed.startsWith('=') ? trimmed : `=${trimmed}`
}

function buildClearCellApiCall(
  workbook: WorkbookInstance,
  row: number,
  col: number,
  sheetId?: string,
): { name: string; args: unknown[] } {
  return typeof workbook.clearCell === 'function'
    ? { name: 'clearCell', args: sheetId ? [row, col, { id: sheetId }] : [row, col] }
    : { name: 'setCellValue', args: sheetId ? [row, col, null, { id: sheetId }] : [row, col, null] }
}

function buildCellWriteApiCalls(
  workbook: WorkbookInstance,
  write: Pick<ResolvedCellWrite, 'row' | 'col' | 'value' | 'sheetId'>,
): Array<{ name: string; args: unknown[] }> {
  const { writeValue } = classifyExcelWriteValue(write.value)
  if (writeValue === null && typeof workbook.clearCell === 'function') {
    return [{ name: 'clearCell', args: write.sheetId ? [write.row, write.col, { id: write.sheetId }] : [write.row, write.col] }]
  }
  const calls: Array<{ name: string; args: unknown[] }> = []
  if (needsPreClearBeforeObjectRestore(writeValue)) {
    calls.push(buildClearCellApiCall(workbook, write.row, write.col, write.sheetId))
  }
  calls.push({
    name: 'setCellValue',
    args: write.sheetId ? [write.row, write.col, writeValue, { id: write.sheetId }] : [write.row, write.col, writeValue],
  })
  return calls
}

function readCellReceipt(workbook: WorkbookInstance, write: ResolvedCellWrite) {
  const classified = classifyExcelWriteValue(write.value)
  const writeValue = classified.writeValue
  const fallbackDisplay: unknown = writeValue === null ? '' : writeValue
  const expectedFormula = classified.normalizedFormula

  let display: unknown = fallbackDisplay
  let formula: string | undefined = expectedFormula

  if (writeValue !== null && typeof workbook.getCellValue === 'function') {
    try {
      const m = workbook.getCellValue(write.row, write.col, write.sheetId ? { id: write.sheetId, type: 'm' } : { type: 'm' })
      const v = workbook.getCellValue(write.row, write.col, write.sheetId ? { id: write.sheetId, type: 'v' } : { type: 'v' })
      const f = workbook.getCellValue(write.row, write.col, write.sheetId ? { id: write.sheetId, type: 'f' } : { type: 'f' })
      const postFormula = typeof f === 'string' && f.trim() ? f.trim() : undefined

      if (expectedFormula) {
        if (postFormula && normalizeFormulaString(postFormula) === expectedFormula) {
          display = m ?? v ?? fallbackDisplay
          formula = postFormula
        }
      } else if (!postFormula) {
        const committedLiteral = v === writeValue
          || (m !== undefined && m !== null && String(m) === String(writeValue))
          || (writeValue === '' && (v === undefined || v === null || v === '') && (m === undefined || m === null || m === ''))
        if (committedLiteral) {
          display = m ?? v ?? fallbackDisplay
        }
      }
    } catch {
      // keep deterministic fallback display/formula
    }
  }
  return {
    ref: write.ref,
    sheet: write.sheetName,
    row: write.row,
    col: write.col,
    value: writeValue,
    display,
    ...(formula ? { formula } : {}),
  }
}

export interface ExcelCellRollbackEntry {
  row: number
  col: number
  sheetId?: string
  previousValue: CellRollbackSnapshot
}

function makeLocalOverlayKey(sheetName: string, row: number, col: number): string {
  return `${sheetName.toLowerCase()}:${row}:${col}`
}

export function resolveExcelBatchWrites(
  workbook: WorkbookInstance,
  command: AgentEditCommand,
  lookupVirtualCell?: ExcelVirtualCellLookup,
): { ok: true; writes: ResolvedExcelWriteSummary[] } | { ok: false; error: string } {
  if (command.action === 'setCellValue') {
    const resolved = resolveSingleWrite(workbook, command, undefined, lookupVirtualCell)
    if ('error' in resolved) return { ok: false, error: resolved.error }
    const classified = classifyExcelWriteValue(resolved.value)
    return {
      ok: true,
      writes: [{
        sheetName: resolved.sheetName,
        sheetId: resolved.sheetId,
        row: resolved.row,
        col: resolved.col,
        ref: resolved.ref,
        value: resolved.value,
        isFormula: classified.isFormula,
        normalizedFormula: classified.normalizedFormula,
      }],
    }
  }
  if (command.action === 'setCells') {
    const items = Array.isArray(command.cells) ? command.cells : []
    if (items.length === 0) {
      return { ok: false, error: 'set_cells requires a non-empty cells array' }
    }
    const localOverlay = new Map<string, ExcelVirtualCellStateLike>()
    const combinedLookup: ExcelVirtualCellLookup = (sheetName, row, col) => {
      const local = localOverlay.get(makeLocalOverlayKey(sheetName, row, col))
      if (local !== undefined) return local
      return lookupVirtualCell?.(sheetName, row, col)
    }
    const writes: ResolvedExcelWriteSummary[] = []
    for (let i = 0; i < items.length; i++) {
      const resolved = resolveSingleWrite(
        workbook,
        {
          ...items[i],
          allowOverwriteFormula: items[i].allowOverwriteFormula ?? command.allowOverwriteFormula,
        },
        command.sheet,
        combinedLookup,
      )
      if ('error' in resolved) {
        return { ok: false, error: `Cell #${i + 1}: ${resolved.error}` }
      }
      const classified = classifyExcelWriteValue(resolved.value)
      localOverlay.set(makeLocalOverlayKey(resolved.sheetName, resolved.row, resolved.col), {
        isFormula: classified.isFormula,
        formula: classified.normalizedFormula,
        value: classified.writeValue,
      })
      writes.push({
        sheetName: resolved.sheetName,
        sheetId: resolved.sheetId,
        row: resolved.row,
        col: resolved.col,
        ref: resolved.ref,
        value: resolved.value,
        isFormula: classified.isFormula,
        normalizedFormula: classified.normalizedFormula,
      })
    }
    return { ok: true, writes }
  }
  return { ok: true, writes: [] }
}

export function validateExcelBatchCommand(
  workbook: WorkbookInstance,
  command: AgentEditCommand,
  lookupVirtualCell?: ExcelVirtualCellLookup,
): string | null {
  const res = resolveExcelBatchWrites(workbook, command, lookupVirtualCell)
  return res.ok ? null : res.error
}

export function captureExcelCommandRollbackEntries(
  workbook: WorkbookInstance,
  command: AgentEditCommand,
): ExcelCellRollbackEntry[] | null {
  if (typeof workbook.setCellValue !== 'function') return null
  if (command.action === 'setCellValue') {
    const resolved = resolveSingleWrite(workbook, command)
    if ('error' in resolved) return []
    return [{
      row: resolved.row,
      col: resolved.col,
      sheetId: resolved.sheetId,
      previousValue: snapshotCellValue(workbook, resolved.sheetObj, resolved.sheetId, resolved.row, resolved.col),
    }]
  }
  if (command.action === 'setCells') {
    const items = Array.isArray(command.cells) ? command.cells : []
    if (items.length === 0) return []
    const entries: ExcelCellRollbackEntry[] = []
    for (let i = 0; i < items.length; i++) {
      const resolved = resolveSingleWrite(
        workbook,
        {
          ...items[i],
          allowOverwriteFormula: items[i].allowOverwriteFormula ?? command.allowOverwriteFormula,
        },
        command.sheet,
      )
      if ('error' in resolved) return []
      entries.push({
        row: resolved.row,
        col: resolved.col,
        sheetId: resolved.sheetId,
        previousValue: snapshotCellValue(workbook, resolved.sheetObj, resolved.sheetId, resolved.row, resolved.col),
      })
    }
    return entries
  }
  return []
}

export interface ExcelBatchRollbackOptions {
  undoDepthBefore?: number | null
  appliedSteps?: number
}

export function rollbackExcelBatch(
  workbook: WorkbookInstance,
  entries: ExcelCellRollbackEntry[],
  options: ExcelBatchRollbackOptions = {},
): boolean {
  const handle = workbook as EditableWorkbookHandle
  const undoDepthBefore = typeof options.undoDepthBefore === 'number' && Number.isFinite(options.undoDepthBefore)
    ? options.undoDepthBefore
    : null
  const appliedSteps = typeof options.appliedSteps === 'number' && Number.isInteger(options.appliedSteps) && options.appliedSteps > 0
    ? options.appliedSteps
    : 0

  if (typeof handle.handleUndo === 'function') {
    const currentDepth = getExcelUndoDepth(workbook)
    const stepsToUndo = undoDepthBefore !== null && currentDepth !== null
      ? Math.max(0, currentDepth - undoDepthBefore)
      : appliedSteps
    if (stepsToUndo > 0) {
      let undoProgressed = true
      let undoneCount = 0
      try {
        for (let i = 0; i < stepsToUndo; i++) {
          const depthBeforeStep = getExcelUndoDepth(workbook)
          handle.handleUndo()
          undoneCount += 1
          const depthAfterStep = getExcelUndoDepth(workbook)
          if (depthBeforeStep !== null && depthAfterStep !== null && depthAfterStep >= depthBeforeStep) {
            undoProgressed = false
            break
          }
        }
        if (typeof handle.clearRedoHistory === 'function') {
          handle.clearRedoHistory()
        }
        const finalDepth = getExcelUndoDepth(workbook)
        const depthRestored = undoDepthBefore === null || finalDepth === null || finalDepth === undoDepthBefore
        if (undoProgressed && undoneCount === stepsToUndo && depthRestored) {
          return true
        }
        console.warn('[ExcelOps] Native handleUndo rollback was incomplete; falling back to inverse cell writes')
      } catch (error) {
        console.warn('[ExcelOps] Native handleUndo rollback threw; falling back to inverse cell writes:', error)
      }
    } else if (entries.length === 0) {
      if (typeof handle.clearRedoHistory === 'function') {
        handle.clearRedoHistory()
      }
      return true
    }
  }

  const restored = rollbackExcelCellWrites(workbook, entries)
  if (restored) {
    if (undoDepthBefore !== null && typeof handle.trimUndoHistory === 'function') {
      handle.trimUndoHistory(undoDepthBefore)
    }
    if (typeof handle.clearRedoHistory === 'function') {
      handle.clearRedoHistory()
    }
  }
  return restored
}

export function rollbackExcelCellWrites(
  workbook: WorkbookInstance,
  entries: ExcelCellRollbackEntry[],
): boolean {
  if (entries.length === 0) return true
  if (typeof workbook.setCellValue !== 'function') return false

  if (typeof workbook.batchCallApis === 'function') {
    const apiCalls: Array<{ name: string; args: unknown[] }> = []
    for (let i = entries.length - 1; i >= 0; i--) {
      const entry = entries[i]
      const snapshot = entry.previousValue
      if (snapshot.kind === 'absent') {
        apiCalls.push(buildClearCellApiCall(workbook, entry.row, entry.col, entry.sheetId))
        continue
      }
      const valueToRestore = snapshot.kind === 'cellObject'
        ? (cloneCellObject(snapshot.cell) ?? snapshot.cell)
        : snapshot.value
      if (needsPreClearBeforeObjectRestore(valueToRestore)) {
        apiCalls.push(buildClearCellApiCall(workbook, entry.row, entry.col, entry.sheetId))
      }
      apiCalls.push({
        name: 'setCellValue',
        args: entry.sheetId
          ? [entry.row, entry.col, valueToRestore, { id: entry.sheetId }]
          : [entry.row, entry.col, valueToRestore],
      })
    }
    if (typeof workbook.calculateFormula === 'function') {
      const sheetIds = new Set(entries.map((e) => e.sheetId))
      for (const id of sheetIds) {
        apiCalls.push({ name: 'calculateFormula', args: id ? [id] : [] })
      }
    }
    try {
      workbook.batchCallApis(apiCalls)
      return true
    } catch {
      return false
    }
  }

  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i]
    try {
      restoreCellSnapshot(workbook, entry.row, entry.col, entry.previousValue, entry.sheetId)
    } catch {
      return false
    }
  }
  recalculateSheets(workbook, entries.map((e) => e.sheetId))
  return true
}

export function setExcelCellValue(
  workbook: WorkbookInstance,
  command: AgentEditCommand,
): DocumentOperationResult {
  if (isExcelWorkbookEditingCell(workbook)) {
    return {
      success: false,
      changed: false,
      error: EXCEL_CELL_EDIT_IN_PROGRESS_ERROR,
    }
  }
  const resolved = resolveSingleWrite(workbook, command)
  if ('error' in resolved) {
    return {
      success: false,
      changed: false,
      error: resolved.error,
      ...(resolved.existingFormula ? { existingFormula: resolved.existingFormula } : {}),
      ...(resolved.ref ? { ref: resolved.ref } : {}),
      ...(resolved.anchorRef ? { anchorRef: resolved.anchorRef } : {}),
    }
  }

  if (typeof workbook.batchCallApis === 'function') {
    const apiCalls: Array<{ name: string; args: unknown[] }> = [
      ...buildCellWriteApiCalls(workbook, resolved),
    ]
    if (typeof workbook.calculateFormula === 'function') {
      apiCalls.push({
        name: 'calculateFormula',
        args: resolved.sheetId ? [resolved.sheetId] : [],
      })
    }
    workbook.batchCallApis(apiCalls)
  } else {
    applyCellWrite(workbook, resolved.row, resolved.col, resolved.value, resolved.sheetId)
    if (typeof workbook.calculateFormula === 'function') {
      try {
        workbook.calculateFormula(resolved.sheetId)
      } catch {
        /* ignore recalculation errors on mock instances */
      }
    }
  }

  const receipt = readCellReceipt(workbook, resolved)
  return {
    success: true,
    changed: true,
    ...receipt,
    updated: [receipt],
  }
}

export function setExcelCellsBatch(
  workbook: WorkbookInstance,
  command: AgentEditCommand,
): DocumentOperationResult {
  if (isExcelWorkbookEditingCell(workbook)) {
    return {
      success: false,
      changed: false,
      error: EXCEL_CELL_EDIT_IN_PROGRESS_ERROR,
    }
  }
  const items = Array.isArray(command.cells) ? command.cells : []
  if (items.length === 0) {
    return { success: false, changed: false, error: 'set_cells requires a non-empty cells array' }
  }

  // Validate all writes before mutating so a single bad ref or formula guard fails atomically.
  // Track touched cells in a lightweight local overlay so chained writes on the same cell
  // (e.g. clearing a formula with allowOverwriteFormula: true, then updating the value) succeed.
  const localOverlay = new Map<string, ExcelVirtualCellStateLike>()
  const lookupLocal: ExcelVirtualCellLookup = (sheetName, row, col) =>
    localOverlay.get(makeLocalOverlayKey(sheetName, row, col))
  const resolvedWrites: ResolvedCellWrite[] = []
  for (let i = 0; i < items.length; i++) {
    const resolved = resolveSingleWrite(
      workbook,
      {
        ...items[i],
        allowOverwriteFormula: items[i].allowOverwriteFormula ?? command.allowOverwriteFormula,
      },
      command.sheet,
      lookupLocal,
    )
    if ('error' in resolved) {
      return {
        success: false,
        changed: false,
        error: `Cell #${i + 1}: ${resolved.error}`,
        failedIndex: i,
        ...(resolved.existingFormula ? { existingFormula: resolved.existingFormula } : {}),
        ...(resolved.ref ? { ref: resolved.ref } : {}),
        ...(resolved.anchorRef ? { anchorRef: resolved.anchorRef } : {}),
      }
    }
    const classified = classifyExcelWriteValue(resolved.value)
    localOverlay.set(makeLocalOverlayKey(resolved.sheetName, resolved.row, resolved.col), {
      isFormula: classified.isFormula,
      formula: classified.normalizedFormula,
      value: classified.writeValue,
    })
    resolvedWrites.push(resolved)
  }

  if (typeof workbook.batchCallApis === 'function') {
    const apiCalls: Array<{ name: string; args: unknown[] }> = resolvedWrites.flatMap((w) =>
      buildCellWriteApiCalls(workbook, w),
    )
    if (typeof workbook.calculateFormula === 'function') {
      const sheetIds = new Set(resolvedWrites.map((w) => w.sheetId))
      for (const id of sheetIds) {
        apiCalls.push({ name: 'calculateFormula', args: id ? [id] : [] })
      }
    }
    workbook.batchCallApis(apiCalls)
  } else {
    const applied: Array<{ write: ResolvedCellWrite; previousSnapshot: CellRollbackSnapshot }> = []
    for (let i = 0; i < resolvedWrites.length; i++) {
      const w = resolvedWrites[i]
      const previousSnapshot = snapshotCellValue(workbook, w.sheetObj, w.sheetId, w.row, w.col)
      try {
        applyCellWrite(workbook, w.row, w.col, w.value, w.sheetId)
        applied.push({ write: w, previousSnapshot })
      } catch (err) {
        for (let j = applied.length - 1; j >= 0; j--) {
          const entry = applied[j]
          try {
            restoreCellSnapshot(
              workbook,
              entry.write.row,
              entry.write.col,
              entry.previousSnapshot,
              entry.write.sheetId,
            )
          } catch {
            // best-effort rollback for remaining cells
          }
        }
        if (applied.length > 0) {
          recalculateSheets(workbook, applied.map((entry) => entry.write.sheetId))
        }
        const reason = err instanceof Error ? err.message : String(err)
        return {
          success: false,
          changed: false,
          error: `BATCH_WRITE_FAILED: Cell #${i + 1} (${w.sheetName}!${w.ref}): ${reason}`,
          failedIndex: i,
        }
      }
    }

    recalculateSheets(workbook, resolvedWrites.map((w) => w.sheetId))
  }

  const updated = resolvedWrites.map((w) => readCellReceipt(workbook, w))
  return {
    success: true,
    changed: true,
    count: updated.length,
    updated,
  }
}
