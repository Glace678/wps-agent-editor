import type { WorkbookInstance } from '@fortune-sheet/react'
import type { AgentEditCommand, DocumentOperationResult, ReadDocumentOptions } from '@/types/document'
import { registerCacheEvictionParticipant } from '@/lib/cache-lifecycle'
import { columnLettersToIndex, indexToColumnLetters } from '../utils/xlsx-coordinates'
import {
  jsonUtf8ByteLength,
  READ_RESULT_ENVELOPE_SAFE_BYTES,
  sliceStringToJsonUtf8Bytes,
  utf8ByteLength,
} from './read-result-envelope'

const MAX_EXCEL_ROWS = 1_048_576
const MAX_EXCEL_COLS = 16_384

export const EXCEL_SLICE_SAFE_BYTES = 160 * 1024
export const DEFAULT_EXCEL_MAX_ROWS = 200
export const MAX_EXCEL_READ_ROWS = 1000
export const DEFAULT_EXCEL_MAX_COLS = 26
export const MAX_EXCEL_READ_COLS = 64
export const EXCEL_AUTO_OUTLINE_MIN_ROWS = 60
export const EXCEL_AUTO_OUTLINE_MIN_SHEETS = 3

const EXCEL_WORKBOOK_INDEX_CACHE_MAX_ENTRIES = 8
const HEADER_PREVIEW_MAX_COLS = 16
const HEADER_PREVIEW_MAX_CELL_CHARS = 64
const TRUNCATION_FOOTER_RESERVE_BYTES = 512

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

export interface ParsedRangeRef {
  sheet?: string
  startRow: number // 0-based inclusive
  endRow: number // 0-based inclusive
  startCol: number // 0-based inclusive
  endCol: number // 0-based inclusive
  ref: string
}

export interface ParsedA1Range {
  sheet?: string
  startRow: number // 0-based inclusive
  startCol: number // 0-based inclusive
  endRow: number // 0-based inclusive
  endCol: number // 0-based inclusive
  rangeRef: string
}

export function parseRangeRef(raw: string): ParsedRangeRef | null {
  const trimmed = raw.trim()
  if (!trimmed) {
    return null
  }
  const colonParts = trimmed.split(':')
  if (colonParts.length > 2) {
    return null
  }
  const start = parseA1Ref(colonParts[0])
  if (!start) {
    return null
  }
  if (colonParts.length === 1) {
    return {
      sheet: start.sheet,
      startRow: start.row,
      endRow: start.row,
      startCol: start.col,
      endCol: start.col,
      ref: `${start.ref}:${start.ref}`,
    }
  }
  const end = parseA1Ref(colonParts[1])
  if (!end) {
    return null
  }
  if (end.sheet) {
    if (!start.sheet || end.sheet.toLowerCase() !== start.sheet.toLowerCase()) {
      return null
    }
  }
  const startRow = Math.min(start.row, end.row)
  const endRow = Math.max(start.row, end.row)
  const startCol = Math.min(start.col, end.col)
  const endCol = Math.max(start.col, end.col)
  return {
    sheet: start.sheet,
    startRow,
    endRow,
    startCol,
    endCol,
    ref: `${formatA1Ref(startRow, startCol)}:${formatA1Ref(endRow, endCol)}`,
  }
}

export function parseA1Range(raw: string): ParsedA1Range | null {
  const parsed = parseRangeRef(raw)
  if (!parsed) {
    return null
  }
  const startRef = formatA1Ref(parsed.startRow, parsed.startCol)
  const endRef = formatA1Ref(parsed.endRow, parsed.endCol)
  return {
    sheet: parsed.sheet,
    startRow: parsed.startRow,
    startCol: parsed.startCol,
    endRow: parsed.endRow,
    endCol: parsed.endCol,
    rangeRef: startRef === endRef ? startRef : `${startRef}:${endRef}`,
  }
}

interface SheetCellRunLike {
  v?: unknown
}

interface SheetCellLike {
  f?: unknown
  m?: unknown
  v?: unknown
  ct?: {
    s?: SheetCellRunLike[]
  }
}

interface SheetCellDataItemLike {
  r?: unknown
  c?: unknown
  v?: unknown
}

interface SheetMergeLike {
  r?: unknown
  c?: unknown
  rs?: unknown
  cs?: unknown
}

interface SheetLike {
  id?: string
  name?: string
  data?: unknown[][]
  celldata?: SheetCellDataItemLike[]
  config?: {
    merge?: Record<string, SheetMergeLike | undefined>
  }
  frozen?: {
    type?: unknown
    range?: {
      row_focus?: unknown
      column_focus?: unknown
    }
  }
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
    return value as Record<string, unknown>
  }
  return null
}

function extractInlineStringText(cell: unknown): string | null {
  const cellRecord = asRecord(cell)
  const ctRecord = asRecord(cellRecord?.ct)
  const runs = ctRecord?.s
  if (!Array.isArray(runs) || runs.length === 0) {
    return null
  }
  const joined = runs
    .map((run) => {
      const runRecord = asRecord(run)
      return String(runRecord?.v ?? '')
    })
    .join('')
  if (joined.length > 0) {
    return joined
  }
  return null
}

function extractCellDisplay(cell: unknown): { text: string; formula?: string; isEmpty: boolean } {
  if (cell == null) {
    return { text: '', isEmpty: true }
  }
  const cellRecord = asRecord(cell)
  if (!cellRecord) {
    const primitiveText = String(cell)
    return { text: primitiveText, isEmpty: primitiveText === '' }
  }
  const typedCell = cellRecord as SheetCellLike
  const formula = typeof typedCell.f === 'string' && typedCell.f.trim().length > 0
    ? typedCell.f.trim()
    : undefined
  const inlineStr = extractInlineStringText(typedCell)
  let rawDisplay = ''
  if (inlineStr !== null) {
    rawDisplay = inlineStr
  } else if (typedCell.m !== undefined && typedCell.m !== null && String(typedCell.m) !== '') {
    rawDisplay = String(typedCell.m)
  } else if (typedCell.v !== undefined && typedCell.v !== null) {
    rawDisplay = String(typedCell.v)
  }
  const isEmpty = rawDisplay === '' && !formula
  return { text: rawDisplay, formula, isEmpty }
}

function formatCellValueForRead(cell: unknown): string {
  const { text, formula, isEmpty } = extractCellDisplay(cell)
  if (isEmpty) {
    return ''
  }
  const clean = text.replace(/\r?\n/g, ' ').replace(/\|/g, '\\|')
  if (formula) {
    const normalizedFormula = formula.startsWith('=') ? formula : `=${formula}`
    if (clean) {
      return `${clean} [${normalizedFormula}]`
    }
    return `[${normalizedFormula}]`
  }
  return clean
}

interface SheetCellEntry {
  r: number
  c: number
  v: unknown
}

interface CellWindow {
  startRow: number
  endRow: number
  startCol: number
  endCol: number
}

function collectSheetCells(sheet: SheetLike): SheetCellEntry[] {
  const entries: SheetCellEntry[] = []
  if (Array.isArray(sheet.data) && sheet.data.length > 0) {
    for (let r = 0; r < sheet.data.length; r += 1) {
      const row = sheet.data[r]
      if (!Array.isArray(row)) {
        continue
      }
      for (let c = 0; c < row.length; c += 1) {
        const cell = row[c]
        if (cell == null) {
          continue
        }
        if (!extractCellDisplay(cell).isEmpty) {
          entries.push({ r, c, v: cell })
        }
      }
    }
    return entries
  }
  if (Array.isArray(sheet.celldata)) {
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

function collectSheetCellsInWindow(sheet: SheetLike, window: CellWindow): SheetCellEntry[] {
  const entries: SheetCellEntry[] = []
  if (Array.isArray(sheet.data) && sheet.data.length > 0) {
    const rowStart = Math.max(0, window.startRow)
    const rowEnd = Math.min(sheet.data.length - 1, window.endRow)
    for (let r = rowStart; r <= rowEnd; r += 1) {
      const row = sheet.data[r]
      if (!Array.isArray(row)) {
        continue
      }
      const colStart = Math.max(0, window.startCol)
      const colEnd = Math.min(row.length - 1, window.endCol)
      for (let c = colStart; c <= colEnd; c += 1) {
        const cell = row[c]
        if (cell == null) {
          continue
        }
        if (!extractCellDisplay(cell).isEmpty) {
          entries.push({ r, c, v: cell })
        }
      }
    }
    return entries
  }
  if (Array.isArray(sheet.celldata)) {
    for (const item of sheet.celldata) {
      if (item && typeof item.r === 'number' && typeof item.c === 'number' && item.v != null) {
        if (
          item.r < window.startRow
          || item.r > window.endRow
          || item.c < window.startCol
          || item.c > window.endCol
        ) {
          continue
        }
        if (!extractCellDisplay(item.v).isEmpty) {
          entries.push({ r: item.r, c: item.c, v: item.v })
        }
      }
    }
  }
  return entries
}

export interface ExcelWorkbookCacheContext {
  filePath?: string | null
  documentGeneration: number
  revision: number
}

export interface CachedExcelSheetSummary {
  name: string
  id?: string
  index: number
  rowCount: number
  colCount: number
  minRow: number
  maxRow: number
  minCol: number
  maxCol: number
  usedRange: string
  cellCount: number
  frozen?: string
  merges: string[]
  headerRowPreview: string[]
}

export interface CachedExcelWorkbookIndex {
  docVersion: string
  filePath: string | null
  documentGeneration: number
  revision: number
  sheets: CachedExcelSheetSummary[]
  createdAt: number
  lastAccessedAt: number
}

export interface ReadExcelDocumentOptions extends Pick<
  ReadDocumentOptions,
  'sheet' | 'startRow' | 'endRow' | 'range' | 'startCol' | 'maxCols' | 'maxRows' | 'search'
> {
  cacheContext?: ExcelWorkbookCacheContext
}

function buildWorkbookIndexCacheKey(context: ExcelWorkbookCacheContext): string {
  const normalizedPath = context.filePath ?? ''
  return `${normalizedPath}::${context.documentGeneration}::${context.revision}`
}

function formatExcelDocVersion(context?: ExcelWorkbookCacheContext): string {
  if (!context) {
    return 'gen0:rev0'
  }
  return `gen${context.documentGeneration}:rev${context.revision}`
}

export class ExcelWorkbookIndexCache {
  private readonly entries = new Map<string, CachedExcelWorkbookIndex>()
  private readonly maxEntries: number

  constructor(maxEntries: number = EXCEL_WORKBOOK_INDEX_CACHE_MAX_ENTRIES) {
    this.maxEntries = Math.max(1, maxEntries)
  }

  get(context: ExcelWorkbookCacheContext, now: number = Date.now()): CachedExcelWorkbookIndex | undefined {
    const key = buildWorkbookIndexCacheKey(context)
    const hit = this.entries.get(key)
    if (!hit) {
      return undefined
    }
    hit.lastAccessedAt = now
    this.entries.delete(key)
    this.entries.set(key, hit)
    return hit
  }

  set(context: ExcelWorkbookCacheContext, index: CachedExcelWorkbookIndex): void {
    const key = buildWorkbookIndexCacheKey(context)
    if (this.entries.has(key)) {
      this.entries.delete(key)
    }
    this.entries.set(key, index)
    while (this.entries.size > this.maxEntries) {
      const oldestKey = this.entries.keys().next().value
      if (oldestKey === undefined) {
        break
      }
      this.entries.delete(oldestKey)
    }
  }

  invalidateFile(filePath: string | null | undefined): number {
    const normalizedPath = filePath ?? ''
    const prefix = `${normalizedPath}::`
    let removed = 0
    for (const key of [...this.entries.keys()]) {
      if (key.startsWith(prefix)) {
        this.entries.delete(key)
        removed += 1
      }
    }
    return removed
  }

  evictIdle(maxAgeMs: number, now: number = Date.now()): number {
    let evicted = 0
    for (const [key, entry] of [...this.entries.entries()]) {
      if (now - entry.lastAccessedAt >= maxAgeMs) {
        this.entries.delete(key)
        evicted += 1
      }
    }
    return evicted
  }

  clear(): void {
    this.entries.clear()
  }

  get size(): number {
    return this.entries.size
  }
}

export const excelWorkbookIndexCache = new ExcelWorkbookIndexCache()

export function clearExcelWorkbookIndexCache(): void {
  excelWorkbookIndexCache.clear()
}

registerCacheEvictionParticipant({
  id: 'excelWorkbookIndexCache',
  evictIdle: (maxAgeMs, now) => excelWorkbookIndexCache.evictIdle(maxAgeMs, now),
  clear: () => excelWorkbookIndexCache.clear(),
})

function summarizeSheetMetadata(
  sheet: SheetLike,
  index: number,
): { summary: CachedExcelSheetSummary; cells: SheetCellEntry[] } {
  const cells = collectSheetCells(sheet)
  let minR = Number.POSITIVE_INFINITY
  let maxR = -1
  let minC = Number.POSITIVE_INFINITY
  let maxC = -1
  for (const item of cells) {
    if (item.r < minR) {
      minR = item.r
    }
    if (item.r > maxR) {
      maxR = item.r
    }
    if (item.c < minC) {
      minC = item.c
    }
    if (item.c > maxC) {
      maxC = item.c
    }
  }
  const hasCells = maxR >= 0 && maxC >= 0
  const usedRange = hasCells ? `${formatA1Ref(minR, minC)}:${formatA1Ref(maxR, maxC)}` : '(empty)'

  const headerRowCells: Array<{ c: number; text: string }> = []
  if (hasCells) {
    for (const item of cells) {
      if (item.r !== minR) {
        continue
      }
      const formatted = formatCellValueForRead(item.v)
      if (!formatted) {
        continue
      }
      const preview = formatted.length > HEADER_PREVIEW_MAX_CELL_CHARS
        ? `${formatted.slice(0, HEADER_PREVIEW_MAX_CELL_CHARS - 1)}…`
        : formatted
      headerRowCells.push({ c: item.c, text: preview })
    }
    headerRowCells.sort((a, b) => a.c - b.c)
  }
  const headerRowPreview = headerRowCells
    .slice(0, HEADER_PREVIEW_MAX_COLS)
    .map((entry) => entry.text)

  const merges: string[] = []
  const mergeMap = sheet.config?.merge
  if (mergeMap && typeof mergeMap === 'object') {
    for (const key of Object.keys(mergeMap).sort()) {
      const m = mergeMap[key]
      if (
        m
        && typeof m.r === 'number'
        && typeof m.c === 'number'
        && typeof m.rs === 'number'
        && typeof m.cs === 'number'
      ) {
        merges.push(`${formatA1Ref(m.r, m.c)}:${formatA1Ref(m.r + m.rs - 1, m.c + m.cs - 1)}`)
      }
    }
  }

  let frozen: string | undefined
  if (sheet.frozen?.type) {
    const fr = sheet.frozen.range
    if (fr && typeof fr.row_focus === 'number' && typeof fr.column_focus === 'number') {
      frozen = `${String(sheet.frozen.type)} (R${fr.row_focus + 1}C${fr.column_focus + 1})`
    } else {
      frozen = String(sheet.frozen.type)
    }
  }

  const summary: CachedExcelSheetSummary = {
    name: String(sheet.name ?? `Sheet${index + 1}`),
    id: sheet.id,
    index,
    rowCount: hasCells ? maxR - minR + 1 : 0,
    colCount: hasCells ? maxC - minC + 1 : 0,
    minRow: hasCells ? minR : -1,
    maxRow: hasCells ? maxR : -1,
    minCol: hasCells ? minC : -1,
    maxCol: hasCells ? maxC : -1,
    usedRange,
    cellCount: cells.length,
    frozen,
    merges,
    headerRowPreview,
  }
  return { summary, cells }
}

function isActiveSheetSummary(summary: CachedExcelSheetSummary, activeSheet: SheetLike | undefined): boolean {
  if (!activeSheet) {
    return false
  }
  if (summary.id && activeSheet.id && summary.id === activeSheet.id) {
    return true
  }
  if (activeSheet.name && summary.name === activeSheet.name) {
    return true
  }
  return false
}

function clampBoundedInt(
  raw: number | undefined,
  min: number,
  max: number,
  fallback: number,
): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) {
    return fallback
  }
  return Math.max(min, Math.min(max, Math.floor(raw)))
}

function parsePositiveOneBasedIndex(raw: number | undefined, maxLimit: number): number | null {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) {
    return null
  }
  const zeroBased = Math.floor(raw) - 1
  if (zeroBased < 0 || zeroBased >= maxLimit) {
    return null
  }
  return zeroBased
}

export interface ReadExcelDocumentOptions {
  mode?: 'outline' | 'slice' | 'search'
  sheet?: string
  maxRows?: number
  startRow?: number
  endRow?: number
  startCol?: number
  maxCols?: number
  range?: string
  search?: string
  cacheContext?: ExcelWorkbookCacheContext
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
  const allSheets: SheetLike[] = typeof workbook.getAllSheets === 'function'
    ? (workbook.getAllSheets() as SheetLike[])
    : []
  const activeSheet: SheetLike | undefined = typeof workbook.getSheet === 'function'
    ? (workbook.getSheet() as SheetLike | undefined)
    : allSheets[0]
  let sheetList: SheetLike[] = []
  if (allSheets.length > 0) {
    sheetList = allSheets
  } else if (activeSheet) {
    sheetList = [activeSheet]
  }

  const cacheContext = options?.cacheContext
  const docVersion = formatExcelDocVersion(cacheContext)

  if (sheetList.length === 0) {
    return {
      success: true,
      content: '[Workbook: 0 sheets]',
      sheets: [],
      returnedRange: '(empty)',
      totalUsedRange: '(empty)',
      docVersion,
      truncated: false,
    }
  }

  const mode = options?.mode ?? 'slice'
  const stableObj = options?.stableRef && typeof options.stableRef === 'object'
    ? options.stableRef
    : undefined

  let parsedRange: ParsedRangeRef | null = null
  const rawRangeInput = options?.range ?? stableObj?.range
  const rawRange = typeof rawRangeInput === 'string' ? rawRangeInput.trim() : ''
  if (rawRange.length > 0) {
    parsedRange = parseRangeRef(rawRange)
    if (!parsedRange) {
      return {
        success: false,
        code: 'NOT_FOUND',
        errorCode: 'NOT_FOUND',
        error: `NOT_FOUND: INVALID_RANGE: "${rawRangeInput}" is not a valid A1 range. Expected e.g. "A1:T50" or "Sheet1!A1845:T1860".`,
        docVersion,
      }
    }
  }

  let cachedIndex: CachedExcelWorkbookIndex | undefined
  if (cacheContext) {
    cachedIndex = excelWorkbookIndexCache.get(cacheContext)
  }

  let summaries: CachedExcelSheetSummary[]
  let freshCellsBySheetIndex: Map<number, SheetCellEntry[]> | null = null

  if (cachedIndex) {
    summaries = cachedIndex.sheets
  } else {
    summaries = []
    freshCellsBySheetIndex = new Map<number, SheetCellEntry[]>()
    for (let i = 0; i < sheetList.length; i += 1) {
      const built = summarizeSheetMetadata(sheetList[i], i)
      summaries.push(built.summary)
      freshCellsBySheetIndex.set(i, built.cells)
    }
    if (cacheContext) {
      const now = Date.now()
      excelWorkbookIndexCache.set(cacheContext, {
        docVersion,
        filePath: cacheContext.filePath ?? null,
        documentGeneration: cacheContext.documentGeneration,
        revision: cacheContext.revision,
        sheets: summaries,
        createdAt: now,
        lastAccessedAt: now,
      })
    }
  }

  const explicitSheetOption = options?.sheet?.trim()
  if (
    explicitSheetOption
    && parsedRange?.sheet
    && explicitSheetOption.toLowerCase() !== parsedRange.sheet.toLowerCase()
  ) {
    return {
      success: false,
      code: 'NOT_FOUND',
      error: `NOT_FOUND: conflicting sheet "${explicitSheetOption}" and range sheet "${parsedRange.sheet}".`,
      docVersion,
      availableSheets: summaries.map((s) => s.name),
    }
  }

  const requestedSheet = explicitSheetOption || parsedRange?.sheet || stableObj?.sheet?.trim()
  let targetSummary: CachedExcelSheetSummary | undefined
  if (requestedSheet) {
    const needle = requestedSheet.toLowerCase()
    targetSummary = summaries.find((s) => s.name.toLowerCase() === needle)
  } else {
    targetSummary = summaries.find((s) => isActiveSheetSummary(s, activeSheet)) ?? summaries[0]
  }

  if (!targetSummary) {
    const available = summaries.map((s) => s.name)
    return {
      success: false,
      code: 'NOT_FOUND',
      errorCode: 'NOT_FOUND',
      error: `NOT_FOUND: SHEET_NOT_FOUND: sheet "${requestedSheet}" not found. Available sheets: ${available.join(', ')}`,
      docVersion,
      availableSheets: available,
    }
  }

  const totalWorkbookRows = summaries.reduce((sum, s) => sum + s.rowCount, 0)
  const hasExplicitSelector =
    options?.mode !== undefined
    || Boolean(explicitSheetOption)
    || rawRange.length > 0
    || Boolean(stableObj?.sheet?.trim())
    || options?.startRow !== undefined
    || options?.endRow !== undefined
    || options?.startCol !== undefined
    || Boolean(options?.search?.trim())
    || options?.maxRows !== undefined
    || options?.maxCols !== undefined
  const exceedsAutoOutlineThreshold =
    summaries.length >= EXCEL_AUTO_OUTLINE_MIN_SHEETS
    || targetSummary.rowCount > EXCEL_AUTO_OUTLINE_MIN_ROWS
    || totalWorkbookRows > EXCEL_AUTO_OUTLINE_MIN_ROWS
  const autoOutline = !hasExplicitSelector && exceedsAutoOutlineThreshold
  const effectiveMode = autoOutline ? 'outline' : mode

  if (effectiveMode === 'outline') {
    const assembleOutline = (
      keepCount: number,
      includeHeaderPreview: boolean,
      truncated: boolean,
    ): DocumentOperationResult => {
      const keptSummaries = summaries.slice(0, keepCount)
      const outlineSheets = keptSummaries.map((s) => ({
        name: s.name,
        index: s.index,
        active: isActiveSheetSummary(s, activeSheet),
        rowCount: s.rowCount,
        colCount: s.colCount,
        usedRange: s.usedRange,
        cellCount: s.cellCount,
        headerRowPreview: includeHeaderPreview ? s.headerRowPreview : [],
      }))
      const outlineLines: string[] = [
        `[Workbook: ${summaries.length} sheet${summaries.length === 1 ? '' : 's'}]`,
      ]
      for (const s of keptSummaries) {
        const active = isActiveSheetSummary(s, activeSheet)
        const parts = [
          `- ${s.name}${active ? ' [active]' : ''}`,
          `used: ${s.usedRange}`,
          `cells: ${s.cellCount}`,
        ]
        if (s.frozen) {
          parts.push(`frozen: ${s.frozen}`)
        }
        if (s.merges.length > 0) {
          parts.push(`merges: ${s.merges.slice(0, 8).join(', ')}`)
        }
        outlineLines.push(parts.join(' | '))
      }
      if (autoOutline) {
        outlineLines.push(
          `[Auto-outline: workbook exceeds default slice threshold (${summaries.length} sheets, ${totalWorkbookRows} total rows). Call read_document with {"mode":"slice","sheet":"${targetSummary.name}","range":"A1:Z60"} or {"sheet":"${targetSummary.name}","startRow":1,"endRow":60} to read cells.]`,
        )
      }
      if (truncated) {
        outlineLines.push(
          `[Outline truncated: showing ${keptSummaries.length}/${summaries.length} sheets to stay within IPC byte budget. Pass {"mode":"slice","sheet":"<name>","range":"A1:Z60"} to inspect a specific sheet.]`,
        )
      }
      return {
        success: true,
        mode: 'outline',
        content: outlineLines.join('\n'),
        activeSheet: targetSummary.name,
        sheets: outlineSheets,
        totalUsedRange: targetSummary.usedRange,
        docVersion,
        truncated,
        ...(autoOutline ? { autoOutline: true } : {}),
      }
    }

    const fullOutline = assembleOutline(summaries.length, true, false)
    if (jsonUtf8ByteLength(fullOutline) <= READ_RESULT_ENVELOPE_SAFE_BYTES) {
      return fullOutline
    }

    const findBestOutline = (includeHeaderPreview: boolean): DocumentOperationResult | null => {
      let low = 0
      let high = summaries.length
      let best: DocumentOperationResult | null = null
      while (low <= high) {
        const mid = Math.floor((low + high) / 2)
        const candidate = assembleOutline(mid, includeHeaderPreview, true)
        if (jsonUtf8ByteLength(candidate) <= READ_RESULT_ENVELOPE_SAFE_BYTES) {
          best = candidate
          low = mid + 1
        } else {
          high = mid - 1
        }
      }
      return best
    }

    const withoutPreviews = assembleOutline(summaries.length, false, true)
    if (jsonUtf8ByteLength(withoutPreviews) <= READ_RESULT_ENVELOPE_SAFE_BYTES) {
      return withoutPreviews
    }
    const trimmedWithPreviews = findBestOutline(true)
    if (trimmedWithPreviews && Array.isArray(trimmedWithPreviews.sheets) && trimmedWithPreviews.sheets.length > 0) {
      return trimmedWithPreviews
    }
    const trimmedWithoutPreviews = findBestOutline(false)
    if (trimmedWithoutPreviews) {
      return trimmedWithoutPreviews
    }
    return assembleOutline(0, false, true)
  }

  const targetSheetObj = sheetList[targetSummary.index]
    ?? sheetList.find((s) => (s.id && targetSummary.id && s.id === targetSummary.id) || s.name === targetSummary.name)
  if (!targetSheetObj) {
    return {
      success: false,
      code: 'NOT_FOUND',
      error: `NOT_FOUND: SHEET_NOT_FOUND: sheet "${targetSummary.name}" is unavailable.`,
      docVersion,
    }
  }

  const rowLimit = parsedRange
    ? clampBoundedInt(options?.maxRows, 1, MAX_EXCEL_READ_ROWS, MAX_EXCEL_READ_ROWS)
    : clampBoundedInt(options?.maxRows, 1, MAX_EXCEL_READ_ROWS, DEFAULT_EXCEL_MAX_ROWS)
  const colLimit = clampBoundedInt(options?.maxCols, 1, MAX_EXCEL_READ_COLS, DEFAULT_EXCEL_MAX_COLS)

  const hasExplicitRowSlice = options?.startRow !== undefined || options?.endRow !== undefined
  const hasExplicitColSlice = options?.startCol !== undefined
  const hasExplicitSlice = parsedRange !== null || hasExplicitRowSlice || hasExplicitColSlice

  let reqStartRow: number
  let reqEndRow: number
  let reqStartCol: number
  let reqEndCol: number

  if (parsedRange) {
    reqStartRow = parsedRange.startRow
    reqEndRow = parsedRange.endRow
    reqStartCol = parsedRange.startCol
    reqEndCol = parsedRange.endCol
  } else {
    if (options?.startRow !== undefined) {
      const parsedStartRow = parsePositiveOneBasedIndex(options.startRow, MAX_EXCEL_ROWS)
      if (parsedStartRow === null) {
        return {
          success: false,
          code: 'NOT_FOUND',
          error: `NOT_FOUND: invalid startRow ${String(options.startRow)} on sheet "${targetSummary.name}" (used range: ${targetSummary.usedRange}).`,
          activeSheet: targetSummary.name,
          totalUsedRange: targetSummary.usedRange,
          docVersion,
        }
      }
      reqStartRow = parsedStartRow
    } else if (targetSummary.minRow >= 0) {
      reqStartRow = targetSummary.minRow
    } else {
      reqStartRow = 0
    }

    if (options?.endRow !== undefined) {
      const parsedEndRow = parsePositiveOneBasedIndex(options.endRow, MAX_EXCEL_ROWS)
      if (parsedEndRow === null || parsedEndRow < reqStartRow) {
        return {
          success: false,
          code: 'NOT_FOUND',
          error: `NOT_FOUND: invalid endRow ${String(options.endRow)} (startRow: ${reqStartRow + 1}) on sheet "${targetSummary.name}" (used range: ${targetSummary.usedRange}).`,
          activeSheet: targetSummary.name,
          totalUsedRange: targetSummary.usedRange,
          docVersion,
        }
      }
      reqEndRow = parsedEndRow
    } else if (targetSummary.maxRow >= 0) {
      reqEndRow = targetSummary.maxRow
    } else {
      reqEndRow = reqStartRow
    }

    if (options?.startCol !== undefined) {
      const parsedStartCol = parsePositiveOneBasedIndex(options.startCol, MAX_EXCEL_COLS)
      if (parsedStartCol === null) {
        return {
          success: false,
          code: 'NOT_FOUND',
          error: `NOT_FOUND: invalid startCol ${String(options.startCol)} on sheet "${targetSummary.name}" (used range: ${targetSummary.usedRange}).`,
          activeSheet: targetSummary.name,
          totalUsedRange: targetSummary.usedRange,
          docVersion,
        }
      }
      reqStartCol = parsedStartCol
    } else if (targetSummary.minCol >= 0) {
      reqStartCol = targetSummary.minCol
    } else {
      reqStartCol = 0
    }

    if (targetSummary.maxCol >= 0) {
      reqEndCol = targetSummary.maxCol
    } else {
      reqEndCol = reqStartCol
    }
  }

  const effectiveEndCol = Math.min(reqEndCol, reqStartCol + colLimit - 1)
  const requestedWindowLabel = `${formatA1Ref(reqStartRow, reqStartCol)}:${formatA1Ref(reqEndRow, reqEndCol)}`

  if (hasExplicitSlice) {
    const sheetEmpty = targetSummary.maxRow < 0 || targetSummary.maxCol < 0
    const rowOutOfBounds = reqStartRow > targetSummary.maxRow || reqEndRow < targetSummary.minRow
    const colOutOfBounds = reqStartCol > targetSummary.maxCol || reqEndCol < targetSummary.minCol
    if (sheetEmpty || rowOutOfBounds || colOutOfBounds) {
      return {
        success: false,
        code: 'NOT_FOUND',
        error: `NOT_FOUND: requested range ${requestedWindowLabel} on sheet "${targetSummary.name}" is outside populated bounds (used range: ${targetSummary.usedRange}).`,
        activeSheet: targetSummary.name,
        totalUsedRange: targetSummary.usedRange,
        docVersion,
      }
    }
  }

  const sliceWindow: CellWindow = {
    startRow: reqStartRow,
    endRow: reqEndRow,
    startCol: reqStartCol,
    endCol: effectiveEndCol,
  }

  let targetCells: SheetCellEntry[]
  if (freshCellsBySheetIndex) {
    const precollected = freshCellsBySheetIndex.get(targetSummary.index) ?? []
    targetCells = precollected.filter(
      (cell) =>
        cell.r >= sliceWindow.startRow
        && cell.r <= sliceWindow.endRow
        && cell.c >= sliceWindow.startCol
        && cell.c <= sliceWindow.endCol,
    )
  } else {
    targetCells = collectSheetCellsInWindow(targetSheetObj, sliceWindow)
  }

  const rowsMap = new Map<number, Map<number, unknown>>()
  const usedColsSet = new Set<number>()
  for (const cell of targetCells) {
    usedColsSet.add(cell.c)
    let rowMap = rowsMap.get(cell.r)
    if (!rowMap) {
      rowMap = new Map<number, unknown>()
      rowsMap.set(cell.r, rowMap)
    }
    rowMap.set(cell.c, cell.v)
  }

  const sortedCols = [...usedColsSet].sort((a, b) => a - b)
  let sortedRows = [...rowsMap.keys()].sort((a, b) => a - b)

  const searchNeedle = options?.search?.trim().toLowerCase()
  if (searchNeedle && sortedRows.length > 0) {
    const headerRow = sortedRows[0]
    const preserveHeader = !hasExplicitSlice && headerRow === targetSummary.minRow
    sortedRows = sortedRows.filter((r, idx) => {
      if (preserveHeader && idx === 0 && r === headerRow) {
        return true
      }
      const rowMap = rowsMap.get(r)
      if (!rowMap) {
        return false
      }
      for (const cell of rowMap.values()) {
        const formatted = formatCellValueForRead(cell).toLowerCase()
        if (formatted.includes(searchNeedle)) {
          return true
        }
      }
      return false
    })
  }

  if (hasExplicitSlice && (sortedCols.length === 0 || sortedRows.length === 0)) {
    return {
      success: false,
      code: 'NOT_FOUND',
      error: `NOT_FOUND: no populated cells matched range ${requestedWindowLabel} on sheet "${targetSummary.name}" (used range: ${targetSummary.usedRange}).`,
      activeSheet: targetSummary.name,
      totalUsedRange: targetSummary.usedRange,
      docVersion,
    }
  }

  const responseSheets = summaries.map((s) => ({
    name: s.name,
    index: s.index,
    active: isActiveSheetSummary(s, activeSheet),
    rowCount: s.rowCount,
    colCount: s.colCount,
    usedRange: s.usedRange,
    cellCount: s.cellCount,
    headerRowPreview: s.headerRowPreview,
  }))

  const lines: string[] = [`[Workbook: ${summaries.length} sheet${summaries.length === 1 ? '' : 's'}]`]
  for (const s of summaries) {
    const active = isActiveSheetSummary(s, activeSheet)
    const parts = [
      `- ${s.name}${active ? ' [active]' : ''}`,
      `used: ${s.usedRange}`,
      `cells: ${s.cellCount}`,
    ]
    if (s.frozen) {
      parts.push(`frozen: ${s.frozen}`)
    }
    if (s.merges.length > 0) {
      parts.push(`merges: ${s.merges.slice(0, 8).join(', ')}`)
    }
    lines.push(parts.join(' | '))
  }

  lines.push('')
  lines.push(`### Sheet: ${targetSummary.name} (${targetSummary.usedRange})`)

  const rowLimitedRows = sortedRows.slice(0, rowLimit)
  const rowsTruncatedByLimit = sortedRows.length > rowLimit
  const visibleRows: number[] = []
  let byteBudgetTruncated = false

  if (sortedCols.length > 0 && rowLimitedRows.length > 0) {
    const colLetters = sortedCols.map((c) => indexToColumnLetters(c))
    lines.push(`| Row | ${colLetters.join(' | ')} |`)
    lines.push(`| --- | ${colLetters.map(() => '---').join(' | ')} |`)

    const envelopeSkeleton = JSON.stringify({
      success: true,
      activeSheet: targetSummary.name,
      sheets: responseSheets,
      returnedRange: 'XFD1048576:XFD1048576',
      totalUsedRange: targetSummary.usedRange,
      nextRowRange: 'XFD1048576:XFD1048576',
      nextColRange: 'XFD1048576:XFD1048576',
      docVersion,
      truncated: true,
      content: '',
    })
    let usedBytes = utf8ByteLength(envelopeSkeleton)
      + utf8ByteLength(JSON.stringify(lines.join('\n')))
      + TRUNCATION_FOOTER_RESERVE_BYTES

    for (const r of rowLimitedRows) {
      const rowMap = rowsMap.get(r)
      const vals = sortedCols.map((c) => formatCellValueForRead(rowMap?.get(c)))
      const rowLine = `| ${r + 1} | ${vals.join(' | ')} |`
      const rowJsonBytes = utf8ByteLength(JSON.stringify(rowLine)) + 2
      if (visibleRows.length > 0 && usedBytes + rowJsonBytes > EXCEL_SLICE_SAFE_BYTES) {
        byteBudgetTruncated = true
        break
      }
      visibleRows.push(r)
      lines.push(rowLine)
      usedBytes += rowJsonBytes
    }
  } else {
    lines.push('(no populated cells)')
  }

  const hasPopulatedOutput = sortedCols.length > 0 && visibleRows.length > 0
  const firstVisibleRow = hasPopulatedOutput ? visibleRows[0] : -1
  const lastVisibleRow = hasPopulatedOutput ? visibleRows[visibleRows.length - 1] : -1
  const firstVisibleCol = hasPopulatedOutput ? sortedCols[0] : -1
  const lastVisibleCol = hasPopulatedOutput ? sortedCols[sortedCols.length - 1] : -1

  const returnedRange = hasPopulatedOutput
    ? `${formatA1Ref(firstVisibleRow, firstVisibleCol)}:${formatA1Ref(lastVisibleRow, lastVisibleCol)}`
    : '(empty)'

  const upperBoundRow = targetSummary.maxRow >= 0
    ? Math.min(reqEndRow, targetSummary.maxRow)
    : reqEndRow
  const upperBoundCol = targetSummary.maxCol >= 0
    ? Math.min(reqEndCol, targetSummary.maxCol)
    : reqEndCol

  const hasMoreRows = rowsTruncatedByLimit || byteBudgetTruncated
  const hasMoreCols = targetSummary.maxCol >= 0 && effectiveEndCol < upperBoundCol
  const truncated = hasMoreRows || hasMoreCols

  let nextRowRange: string | undefined
  if (hasMoreRows && hasPopulatedOutput && lastVisibleRow < upperBoundRow) {
    const nextRowStart = lastVisibleRow + 1
    const rowPageSpan = Math.max(1, visibleRows.length)
    const nextRowEnd = Math.min(upperBoundRow, nextRowStart + rowPageSpan - 1)
    nextRowRange = `${formatA1Ref(nextRowStart, firstVisibleCol)}:${formatA1Ref(nextRowEnd, lastVisibleCol)}`
  }

  let nextColRange: string | undefined
  if (hasMoreCols && hasPopulatedOutput) {
    const nextColStart = effectiveEndCol + 1
    const nextColEnd = Math.min(upperBoundCol, nextColStart + colLimit - 1)
    nextColRange = `${formatA1Ref(firstVisibleRow, nextColStart)}:${formatA1Ref(lastVisibleRow, nextColEnd)}`
  }

  if (truncated) {
    const hints: string[] = [
      `returnedRange=${returnedRange}`,
      `totalUsedRange=${targetSummary.usedRange}`,
      `docVersion=${docVersion}`,
    ]
    if (nextRowRange) {
      hints.push(`nextRowRange=${nextRowRange}`)
    }
    if (nextColRange) {
      hints.push(`nextColRange=${nextColRange}`)
    }
    const reason = byteBudgetTruncated ? 'byte budget reached (complete row boundary)' : 'row/column window limit'
    lines.push(`[Truncated (${reason}): ${hints.join(', ')}. Pass {"sheet": "${targetSummary.name}", "range": "..."} to continue.]`)
  }

  const sliceResult: DocumentOperationResult = {
    success: true,
    mode: effectiveMode,
    content: lines.join('\n'),
    activeSheet: targetSummary.name,
    sheets: responseSheets,
    returnedRange,
    totalUsedRange: targetSummary.usedRange,
    docVersion,
    truncated,
    ...(nextRowRange ? { nextRowRange } : {}),
    ...(nextColRange ? { nextColRange } : {}),
  }

  if (jsonUtf8ByteLength(sliceResult) <= READ_RESULT_ENVELOPE_SAFE_BYTES) {
    return sliceResult
  }

  // Secondary JSON envelope guard: trim sheets metadata first, then content if still over 240 KiB.
  const compactSheets = responseSheets.map((s) => ({
    ...s,
    headerRowPreview: [],
  }))
  const withCompactSheets: DocumentOperationResult = {
    ...sliceResult,
    sheets: compactSheets,
    truncated: true,
  }
  if (jsonUtf8ByteLength(withCompactSheets) <= READ_RESULT_ENVELOPE_SAFE_BYTES) {
    return withCompactSheets
  }

  const trimmedBase: DocumentOperationResult = {
    ...withCompactSheets,
    sheets: compactSheets.filter((s) => s.name === targetSummary.name),
    content: '',
    truncated: true,
  }
  const availableJsonBytes = Math.max(
    256,
    READ_RESULT_ENVELOPE_SAFE_BYTES - jsonUtf8ByteLength(trimmedBase) - 256,
  )
  const footer = `\n[Truncated (IPC byte budget reached): totalUsedRange=${targetSummary.usedRange}, docVersion=${docVersion}. Pass {"sheet": "${targetSummary.name}", "range": "..."} to continue.]`
  const clippedContent = sliceStringToJsonUtf8Bytes(lines.join('\n'), availableJsonBytes)
  return {
    ...trimmedBase,
    content: `${clippedContent}${footer}`,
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
