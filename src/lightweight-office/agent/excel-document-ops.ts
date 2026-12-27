import type { WorkbookInstance } from '@fortune-sheet/react'
import type { AgentEditCommand, DocumentOperationResult } from '@/types/document'

const MAX_EXCEL_ROWS = 1_048_576
const MAX_EXCEL_COLS = 16_384

export function colIndexToLetter(col: number): string {
  let n = col + 1
  let out = ''
  while (n > 0) {
    const rem = (n - 1) % 26
    out = String.fromCharCode(65 + rem) + out
    n = Math.floor((n - 1) / 26)
  }
  return out
}

export function letterToColIndex(letters: string): number {
  let col = 0
  const upper = letters.toUpperCase()
  for (let i = 0; i < upper.length; i++) {
    const code = upper.charCodeAt(i)
    if (code < 65 || code > 90) return -1
    col = col * 26 + (code - 64)
  }
  return col - 1
}

export function formatA1Ref(row: number, col: number): string {
  return `${colIndexToLetter(col)}${row + 1}`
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
  const col = letterToColIndex(m[1])
  const row = Number.parseInt(m[2], 10) - 1
  if (!Number.isInteger(row) || row < 0 || row >= MAX_EXCEL_ROWS) return null
  if (!Number.isInteger(col) || col < 0 || col >= MAX_EXCEL_COLS) return null
  return { sheet, row, col, ref: formatA1Ref(row, col) }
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

export function readExcelDocument(
  workbook: WorkbookInstance,
  options?: { sheet?: string; maxRows?: number; search?: string },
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

  const requestedSheet = options?.sheet?.trim()
  const target = requestedSheet
    ? summaries.find((s) => s.name.toLowerCase() === requestedSheet.toLowerCase())
    : summaries.find((s) => s.active) ?? summaries[0]

  if (!target) {
    return {
      success: false,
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
    if (s.frozen) parts.push(`frozen: ${s.frozen}`)
    if (s.merges.length > 0) parts.push(`merges: ${s.merges.slice(0, 8).join(', ')}`)
    lines.push(parts.join(' | '))
  }

  lines.push('')
  lines.push(`### Sheet: ${target.name} (${target.usedRange})`)

  // Group cells by row and collect sorted used columns.
  const rowsMap = new Map<number, Map<number, any>>()
  const usedColsSet = new Set<number>()
  for (const cell of target.cells) {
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
      if (idx === 0 && r === headerRow) return true
      const rowMap = rowsMap.get(r)!
      for (const cell of rowMap.values()) {
        const formatted = formatCellValueForRead(cell).toLowerCase()
        if (formatted.includes(searchNeedle)) return true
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
    const colLetters = sortedCols.map((c) => colIndexToLetter(c))
    lines.push(`| Row | ${colLetters.join(' | ')} |`)
    lines.push(`| --- | ${colLetters.map(() => '---').join(' | ')} |`)
    for (const r of visibleRows) {
      const rowMap = rowsMap.get(r)!
      const vals = sortedCols.map((c) => formatCellValueForRead(rowMap.get(c)))
      lines.push(`| ${r + 1} | ${vals.join(' | ')} |`)
    }
    if (truncated) {
      lines.push(`[Truncated: showing ${visibleRows.length} of ${sortedRows.length} non-empty rows. Pass {"maxRows": ...} or {"search": "..."} to inspect more.]`)
    }
  } else {
    lines.push('(no populated cells)')
  }

  return {
    success: true,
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

function cloneCellSnapshot(value: unknown): unknown {
  if (value === null || typeof value !== 'object') return value
  if (typeof structuredClone === 'function') {
    try {
      return structuredClone(value)
    } catch {
      // Fall back to recursive plain-object clone when non-cloneable fields exist.
    }
  }
  if (Array.isArray(value)) {
    return value.map((item) => cloneCellSnapshot(item))
  }
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (typeof v !== 'function' && typeof v !== 'symbol') {
      out[k] = cloneCellSnapshot(v)
    }
  }
  return out
}

const PLAIN_CELL_KEYS = new Set(['v', 'm', 'f'])

function readRawCell(sheetObj: any, row: number, col: number): unknown {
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

function shouldPreserveCellObject(cell: unknown): boolean {
  if (!cell || typeof cell !== 'object') return false
  const record = cell as Record<string, unknown>
  for (const key of Object.keys(record)) {
    if (!PLAIN_CELL_KEYS.has(key) && record[key] !== undefined) {
      return true
    }
  }
  return false
}

function snapshotCellValue(
  workbook: WorkbookInstance,
  sheetObj: any,
  sheetId: string | undefined,
  row: number,
  col: number,
): unknown {
  const rawCell = readRawCell(sheetObj, row, col)
  if (shouldPreserveCellObject(rawCell)) {
    return cloneCellSnapshot(rawCell)
  }
  const existingFormula = readExistingFormula(workbook, sheetObj, sheetId, row, col)
  if (existingFormula) {
    return existingFormula.startsWith('=') ? existingFormula : `=${existingFormula}`
  }
  if (typeof workbook.getCellValue === 'function') {
    try {
      const v = workbook.getCellValue(row, col, sheetId ? { id: sheetId, type: 'v' } : { type: 'v' })
      if (v !== undefined && v !== null) return v
    } catch {
      // fall back to matrix inspection
    }
  }
  if (rawCell != null) {
    if (typeof rawCell !== 'object') return rawCell
    const inlineStr = extractInlineStringText(rawCell)
    if (inlineStr !== null) return inlineStr
    const v = (rawCell as { v?: unknown }).v
    if (v !== undefined && v !== null) return v
  }
  return null
}

function applyCellWrite(
  workbook: WorkbookInstance,
  row: number,
  col: number,
  value: unknown,
  sheetId?: string,
): void {
  const opts = sheetId ? { id: sheetId } : undefined
  if (value === null && typeof workbook.clearCell === 'function') {
    if (opts) workbook.clearCell(row, col, opts)
    else workbook.clearCell(row, col)
  } else if (opts) {
    workbook.setCellValue(row, col, value, opts)
  } else {
    workbook.setCellValue(row, col, value)
  }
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
  const isNewFormula = typeof value === 'string' && value.trimStart().startsWith('=')

  if (!allowOverwriteFormula && !isNewFormula) {
    const existingFormula = readExistingFormula(workbook, sheetRes.sheetObj, sheetRes.id, row, col)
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
    value,
    allowOverwriteFormula,
  }
}

function normalizeFormulaString(formula: string): string {
  const trimmed = formula.trim()
  return trimmed.startsWith('=') ? trimmed : `=${trimmed}`
}

function buildCellWriteApiCall(
  workbook: WorkbookInstance,
  write: Pick<ResolvedCellWrite, 'row' | 'col' | 'value' | 'sheetId'>,
): { name: string; args: unknown[] } {
  return write.value === null && typeof workbook.clearCell === 'function'
    ? { name: 'clearCell', args: write.sheetId ? [write.row, write.col, { id: write.sheetId }] : [write.row, write.col] }
    : { name: 'setCellValue', args: write.sheetId ? [write.row, write.col, write.value, { id: write.sheetId }] : [write.row, write.col, write.value] }
}

function readCellReceipt(workbook: WorkbookInstance, write: ResolvedCellWrite) {
  const fallbackDisplay: unknown = write.value === null ? '' : write.value
  const trimmedWrite = typeof write.value === 'string' ? write.value.trim() : null
  const expectedFormula = trimmedWrite && trimmedWrite.startsWith('=') ? trimmedWrite : undefined

  let display: unknown = fallbackDisplay
  let formula: string | undefined = expectedFormula

  if (write.value !== null && typeof workbook.getCellValue === 'function') {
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
        const committedLiteral = v === write.value
          || (m !== undefined && m !== null && String(m) === String(write.value))
          || (write.value === '' && (v === undefined || v === null || v === '') && (m === undefined || m === null || m === ''))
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
    value: write.value,
    display,
    ...(formula ? { formula } : {}),
  }
}

export interface ExcelCellRollbackEntry {
  row: number
  col: number
  sheetId?: string
  previousValue: unknown
}

export function validateExcelBatchCommand(
  workbook: WorkbookInstance,
  command: AgentEditCommand,
): string | null {
  if (command.action === 'setCellValue') {
    const resolved = resolveSingleWrite(workbook, command)
    return 'error' in resolved ? resolved.error : null
  }
  if (command.action === 'setCells') {
    const items = Array.isArray(command.cells) ? command.cells : []
    if (items.length === 0) {
      return 'set_cells requires a non-empty cells array'
    }
    for (let i = 0; i < items.length; i++) {
      const resolved = resolveSingleWrite(
        workbook,
        {
          ...items[i],
          allowOverwriteFormula: items[i].allowOverwriteFormula ?? command.allowOverwriteFormula,
        },
        command.sheet,
      )
      if ('error' in resolved) {
        return `Cell #${i + 1}: ${resolved.error}`
      }
    }
    return null
  }
  return null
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
      apiCalls.push(
        buildCellWriteApiCall(workbook, {
          row: entry.row,
          col: entry.col,
          value: entry.previousValue,
          sheetId: entry.sheetId,
        }),
      )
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
      applyCellWrite(workbook, entry.row, entry.col, entry.previousValue, entry.sheetId)
    } catch {
      return false
    }
  }
  if (typeof workbook.calculateFormula === 'function') {
    const sheetIds = new Set(entries.map((e) => e.sheetId))
    for (const id of sheetIds) {
      try {
        workbook.calculateFormula(id)
      } catch {
        /* ignore recalculation errors on mock instances */
      }
    }
  }
  return true
}

export function setExcelCellValue(
  workbook: WorkbookInstance,
  command: AgentEditCommand,
): DocumentOperationResult {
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
      buildCellWriteApiCall(workbook, resolved),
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
  const items = Array.isArray(command.cells) ? command.cells : []
  if (items.length === 0) {
    return { success: false, changed: false, error: 'set_cells requires a non-empty cells array' }
  }

  // Validate all writes before mutating so a single bad ref or formula guard fails atomically.
  const resolvedWrites: ResolvedCellWrite[] = []
  for (let i = 0; i < items.length; i++) {
    const resolved = resolveSingleWrite(
      workbook,
      {
        ...items[i],
        allowOverwriteFormula: items[i].allowOverwriteFormula ?? command.allowOverwriteFormula,
      },
      command.sheet,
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
    resolvedWrites.push(resolved)
  }

  if (typeof workbook.batchCallApis === 'function') {
    const apiCalls: Array<{ name: string; args: unknown[] }> = resolvedWrites.map((w) =>
      buildCellWriteApiCall(workbook, w),
    )
    if (typeof workbook.calculateFormula === 'function') {
      const sheetIds = new Set(resolvedWrites.map((w) => w.sheetId))
      for (const id of sheetIds) {
        apiCalls.push({ name: 'calculateFormula', args: id ? [id] : [] })
      }
    }
    workbook.batchCallApis(apiCalls)
  } else {
    const applied: Array<{ write: ResolvedCellWrite; previousValue: unknown }> = []
    for (let i = 0; i < resolvedWrites.length; i++) {
      const w = resolvedWrites[i]
      const previousValue = snapshotCellValue(workbook, w.sheetObj, w.sheetId, w.row, w.col)
      try {
        applyCellWrite(workbook, w.row, w.col, w.value, w.sheetId)
        applied.push({ write: w, previousValue })
      } catch (err) {
        for (let j = applied.length - 1; j >= 0; j--) {
          const entry = applied[j]
          try {
            applyCellWrite(
              workbook,
              entry.write.row,
              entry.write.col,
              entry.previousValue,
              entry.write.sheetId,
            )
          } catch {
            // best-effort rollback for remaining cells
          }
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

    if (typeof workbook.calculateFormula === 'function') {
      const sheetIds = new Set(resolvedWrites.map((w) => w.sheetId))
      for (const id of sheetIds) {
        try {
          workbook.calculateFormula(id)
        } catch {
          /* ignore recalculation errors on mock instances */
        }
      }
    }
  }

  const updated = resolvedWrites.map((w) => readCellReceipt(workbook, w))
  return {
    success: true,
    changed: true,
    count: updated.length,
    updated,
  }
}
