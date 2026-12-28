import type { WorkbookInstance } from '@fortune-sheet/react'
import type { AgentEditCommand } from '@/types/document'
import {
  resolveExcelBatchWrites,
  type ExcelVirtualCellLookup,
  type ResolvedExcelWriteSummary,
} from './excel-document-ops'
import {
  collectWordBlocks,
  validateWordBatchCommand,
  type WordBlockInfo,
} from './word-document-ops'

// ============================================================================
// Word: Lightweight Sequential Virtual Block State
// ============================================================================

export interface VirtualWordTableCell {
  readonly row: number // 1-based
  readonly col: number // 1-based
  readonly text: string
}

export interface VirtualWordBlock {
  readonly blockIndex: number // 1-based
  readonly kind: WordBlockInfo['kind']
  readonly text: string
  readonly nodePos?: number
  readonly nodeSize?: number
  readonly contentFrom?: number
  readonly contentTo?: number
  readonly headingPath?: readonly string[]
  readonly contextHash?: string
  readonly occurrence?: number
  readonly tableIndex?: number // 1-based for kind === 'table'
  readonly rowCount?: number
  readonly colCount?: number
  readonly cells?: readonly VirtualWordTableCell[]
  readonly synthetic?: boolean
}

export interface VirtualWordBlocks {
  readonly blocks: readonly VirtualWordBlock[]
  readonly fallbackText: string
  readonly hasStructuredBlocks: boolean
}

function renumberWordBlocks(blocks: readonly VirtualWordBlock[]): readonly VirtualWordBlock[] {
  let tableIdx = 0
  return blocks.map((block, idx) => {
    const nextBlockIndex = idx + 1
    if (block.kind === 'table') {
      tableIdx += 1
      if (block.blockIndex === nextBlockIndex && block.tableIndex === tableIdx) {
        return block
      }
      return { ...block, blockIndex: nextBlockIndex, tableIndex: tableIdx }
    }
    if (block.blockIndex === nextBlockIndex && block.tableIndex === undefined) {
      return block
    }
    return { ...block, blockIndex: nextBlockIndex, tableIndex: undefined }
  })
}

export function createVirtualWordBlocks(editor: any): VirtualWordBlocks {
  const doc = editor?.state?.doc
  const hasStructuredBlocks = Boolean(doc && typeof doc.forEach === 'function')
  const rawBlocks: WordBlockInfo[] = hasStructuredBlocks ? collectWordBlocks(doc) : []
  const fallbackText = typeof doc?.textContent === 'string' ? doc.textContent : ''

  const blocks: VirtualWordBlock[] = rawBlocks.map((b) => ({
    blockIndex: b.blockIndex,
    kind: b.kind,
    text: b.text,
    nodePos: b.nodePos,
    nodeSize: b.nodeSize,
    contentFrom: b.contentFrom,
    contentTo: b.contentTo,
    headingPath: b.headingPath,
    contextHash: b.contextHash,
    occurrence: b.occurrence,
    tableIndex: b.tableIndex,
    rowCount: b.rowCount,
    colCount: b.colCount,
    cells: b.cells?.map((c) => ({ row: c.row, col: c.col, text: c.text })),
    synthetic: false,
  }))

  return {
    blocks,
    fallbackText,
    hasStructuredBlocks,
  }
}

function stripInlineMarkdown(line: string): string {
  return line
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\*\*\*([^*]+)\*\*\*/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/~~([^~]+)~~/g, '$1')
    .replace(/(^|[^\w*])\*([^*]+)\*(?!\*)/g, '$1$2')
}

function buildInsertedVirtualBlocks(
  text: string,
  format: 'plain' | 'markdown' = 'plain',
): VirtualWordBlock[] {
  const lines = text.split(/\r?\n/)
  return lines.map((rawLine) => {
    if (format === 'markdown') {
      const headingMatch = rawLine.match(/^(#{1,6})\s+(.*)$/)
      if (headingMatch) {
        return {
          blockIndex: 0,
          kind: 'heading',
          text: stripInlineMarkdown(headingMatch[2]),
          synthetic: true,
        }
      }
      const ulMatch = rawLine.match(/^\s*[-*+]\s+(.*)$/)
      if (ulMatch) {
        return {
          blockIndex: 0,
          kind: 'listItem',
          text: stripInlineMarkdown(ulMatch[1]),
          synthetic: true,
        }
      }
      const olMatch = rawLine.match(/^\s*\d+\.\s+(.*)$/)
      if (olMatch) {
        return {
          blockIndex: 0,
          kind: 'listItem',
          text: stripInlineMarkdown(olMatch[1]),
          synthetic: true,
        }
      }
      return {
        blockIndex: 0,
        kind: 'paragraph',
        text: stripInlineMarkdown(rawLine),
        synthetic: true,
      }
    }
    return {
      blockIndex: 0,
      kind: 'paragraph',
      text: rawLine,
      synthetic: true,
    }
  })
}

function buildSyntheticTableBlock(command: AgentEditCommand): VirtualWordBlock {
  const dataRows = Array.isArray(command.data) ? command.data.length : 0
  const hasHeaders = Array.isArray(command.headers) && command.headers.length > 0
  const rows = Math.max(1, Math.min(50, Math.floor(command.rows ?? Math.max(1, dataRows + (hasHeaders ? 1 : 0)))))
  const cols = Math.max(
    1,
    Math.min(
      20,
      Math.floor(
        command.cols
          ?? Math.max(
            1,
            command.headers?.length ?? 0,
            ...(command.data?.map((r) => r.length) ?? [0]),
          ),
      ),
    ),
  )

  const cells: VirtualWordTableCell[] = []
  const rowTexts: string[] = []
  let dataStartRow = 0
  if (hasHeaders) {
    const headerRowTexts: string[] = []
    for (let c = 0; c < cols; c++) {
      const cellText = String(command.headers?.[c] ?? '')
      cells.push({ row: 1, col: c + 1, text: cellText })
      headerRowTexts.push(cellText)
    }
    rowTexts.push(headerRowTexts.join(' | '))
    dataStartRow = 1
  }
  for (let r = dataStartRow; r < rows; r++) {
    const rowData = Array.isArray(command.data) ? command.data[r - dataStartRow] : undefined
    const curRowTexts: string[] = []
    for (let c = 0; c < cols; c++) {
      const cellText = String(rowData?.[c] ?? '')
      cells.push({ row: r + 1, col: c + 1, text: cellText })
      curRowTexts.push(cellText)
    }
    rowTexts.push(curRowTexts.join(' | '))
  }

  return {
    blockIndex: 0,
    kind: 'table',
    text: rowTexts.join('\n'),
    rowCount: rows,
    colCount: cols,
    cells,
    synthetic: true,
  }
}

function findCursorInsertArrayIndex(
  blocks: readonly VirtualWordBlock[],
  selectionFrom: number | undefined,
): number {
  if (typeof selectionFrom !== 'number' || !Number.isFinite(selectionFrom) || blocks.length === 0) {
    return blocks.length
  }
  for (let i = 0; i < blocks.length; i++) {
    const b = blocks[i]
    if (typeof b.nodePos === 'number' && typeof b.nodeSize === 'number') {
      if (selectionFrom >= b.nodePos && selectionFrom <= b.nodePos + b.nodeSize) {
        return i + 1
      }
    }
  }
  return blocks.length
}

function advanceVirtualWordTable(
  blocks: readonly VirtualWordBlock[],
  command: AgentEditCommand,
  selectionFrom?: number,
): readonly VirtualWordBlock[] {
  const op = String(command.operation ?? '').trim().toLowerCase()
  if (op === 'insert' || op === 'create' || op === 'insert_table') {
    const newTable = buildSyntheticTableBlock(command)
    let insertAt = blocks.length
    if (typeof command.afterBlock === 'number' && Number.isFinite(command.afterBlock)) {
      const idx = blocks.findIndex((b) => b.blockIndex === Math.floor(command.afterBlock!))
      insertAt = idx >= 0 ? idx + 1 : blocks.length
    } else if (command.position === 'start') {
      insertAt = 0
    } else if (command.position === 'end') {
      insertAt = blocks.length
    } else {
      insertAt = findCursorInsertArrayIndex(blocks, selectionFrom)
    }
    const next = [...blocks.slice(0, insertAt), newTable, ...blocks.slice(insertAt)]
    return renumberWordBlocks(next)
  }

  const tableIdx = typeof command.tableIndex === 'number' && Number.isFinite(command.tableIndex)
    ? Math.floor(command.tableIndex)
    : 1
  const blockArrayIdx = blocks.findIndex((b) => b.kind === 'table' && b.tableIndex === tableIdx)
  if (blockArrayIdx < 0) return blocks
  const table = blocks[blockArrayIdx]

  if (op === 'delete_table') {
    if (blocks.length === 1) {
      return [{
        blockIndex: 1,
        kind: 'paragraph',
        text: '',
        synthetic: true,
      }]
    }
    const next = [...blocks.slice(0, blockArrayIdx), ...blocks.slice(blockArrayIdx + 1)]
    return renumberWordBlocks(next)
  }

  if (op === 'set_cell' || op === 'setcell' || op === 'update_cell') {
    const targetRow = typeof command.row === 'number' && Number.isFinite(command.row) ? Math.floor(command.row) : -1
    const targetCol = typeof command.col === 'number' && Number.isFinite(command.col) ? Math.floor(command.col) : -1
    const newText = command.text ?? (typeof command.value === 'string' ? command.value : String(command.value ?? ''))
    const nextCells = (table.cells ?? []).map((cell) =>
      cell.row === targetRow && cell.col === targetCol ? { ...cell, text: newText } : cell,
    )
    const updatedTable: VirtualWordBlock = { ...table, cells: nextCells }
    return [
      ...blocks.slice(0, blockArrayIdx),
      updatedTable,
      ...blocks.slice(blockArrayIdx + 1),
    ]
  }

  const currentRows = table.rowCount ?? 0
  const currentCols = table.colCount ?? 0
  const anchorRow = typeof command.row === 'number' && Number.isFinite(command.row)
    ? Math.floor(command.row)
    : 1
  const anchorCol = typeof command.col === 'number' && Number.isFinite(command.col)
    ? Math.floor(command.col)
    : 1

  if (op === 'add_row' || op === 'add_row_after' || op === 'add_row_before') {
    const insertRow = op === 'add_row_before' ? anchorRow : anchorRow + 1
    const shifted = (table.cells ?? []).map((cell) =>
      cell.row >= insertRow ? { ...cell, row: cell.row + 1 } : cell,
    )
    const added: VirtualWordTableCell[] = Array.from({ length: Math.max(1, currentCols) }, (_, idx) => ({
      row: insertRow,
      col: idx + 1,
      text: '',
    }))
    const updatedTable: VirtualWordBlock = {
      ...table,
      rowCount: currentRows + 1,
      cells: [...shifted, ...added],
    }
    return [...blocks.slice(0, blockArrayIdx), updatedTable, ...blocks.slice(blockArrayIdx + 1)]
  }

  if (op === 'delete_row' && currentRows > 1) {
    const remaining = (table.cells ?? [])
      .filter((cell) => cell.row !== anchorRow)
      .map((cell) => (cell.row > anchorRow ? { ...cell, row: cell.row - 1 } : cell))
    const updatedTable: VirtualWordBlock = {
      ...table,
      rowCount: currentRows - 1,
      cells: remaining,
    }
    return [...blocks.slice(0, blockArrayIdx), updatedTable, ...blocks.slice(blockArrayIdx + 1)]
  }

  if (
    op === 'add_col'
    || op === 'add_col_after'
    || op === 'add_col_before'
    || op === 'add_column'
    || op === 'add_column_after'
    || op === 'add_column_before'
  ) {
    const insertCol = op.endsWith('_before') ? anchorCol : anchorCol + 1
    const shifted = (table.cells ?? []).map((cell) =>
      cell.col >= insertCol ? { ...cell, col: cell.col + 1 } : cell,
    )
    const added: VirtualWordTableCell[] = Array.from({ length: Math.max(1, currentRows) }, (_, idx) => ({
      row: idx + 1,
      col: insertCol,
      text: '',
    }))
    const updatedTable: VirtualWordBlock = {
      ...table,
      colCount: currentCols + 1,
      cells: [...shifted, ...added],
    }
    return [...blocks.slice(0, blockArrayIdx), updatedTable, ...blocks.slice(blockArrayIdx + 1)]
  }

  if ((op === 'delete_col' || op === 'delete_column') && currentCols > 1) {
    const remaining = (table.cells ?? [])
      .filter((cell) => cell.col !== anchorCol)
      .map((cell) => (cell.col > anchorCol ? { ...cell, col: cell.col - 1 } : cell))
    const updatedTable: VirtualWordBlock = {
      ...table,
      colCount: currentCols - 1,
      cells: remaining,
    }
    return [...blocks.slice(0, blockArrayIdx), updatedTable, ...blocks.slice(blockArrayIdx + 1)]
  }

  return blocks
}

export function advanceVirtualWordBlocks(
  state: VirtualWordBlocks,
  command: AgentEditCommand,
  selectionFrom?: number,
): VirtualWordBlocks {
  const { blocks, fallbackText, hasStructuredBlocks } = state

  if (command.action === 'deleteBlock') {
    const idx = typeof command.blockIndex === 'number' && Number.isFinite(command.blockIndex)
      ? Math.floor(command.blockIndex)
      : -1
    const pos = blocks.findIndex((b) => b.blockIndex === idx)
    if (pos < 0) return state
    if (blocks.length === 1) {
      const sole = blocks[0]
      const cleared: VirtualWordBlock = sole.kind === 'table'
        ? {
            ...sole,
            text: '',
            cells: sole.cells?.map((c) => ({ ...c, text: '' })),
          }
        : { ...sole, text: '' }
      return {
        blocks: [cleared],
        fallbackText: '',
        hasStructuredBlocks,
      }
    }
    const nextBlocks = renumberWordBlocks([
      ...blocks.slice(0, pos),
      ...blocks.slice(pos + 1),
    ])
    return {
      blocks: nextBlocks,
      fallbackText: nextBlocks.map((b) => b.text).join('\n'),
      hasStructuredBlocks,
    }
  }

  if (command.action === 'insertText' || command.action === 'appendParagraph') {
    const text = command.text ?? ''
    const format = command.format === 'markdown' ? 'markdown' : 'plain'
    const position = command.action === 'appendParagraph' ? 'end' : (command.position ?? 'cursor')
    if (!hasStructuredBlocks) {
      const nextFallback = position === 'start'
        ? `${text}${fallbackText ? `\n${fallbackText}` : ''}`
        : `${fallbackText}${fallbackText ? '\n' : ''}${text}`
      return { blocks, fallbackText: nextFallback, hasStructuredBlocks }
    }
    const inserted = buildInsertedVirtualBlocks(text, format)
    let insertAt = blocks.length
    if (typeof command.afterBlock === 'number' && Number.isFinite(command.afterBlock)) {
      const targetIdx = blocks.findIndex((b) => b.blockIndex === Math.floor(command.afterBlock!))
      insertAt = targetIdx >= 0 ? targetIdx + 1 : blocks.length
    } else if (typeof command.beforeBlock === 'number' && Number.isFinite(command.beforeBlock)) {
      const targetIdx = blocks.findIndex((b) => b.blockIndex === Math.floor(command.beforeBlock!))
      insertAt = targetIdx >= 0 ? targetIdx : 0
    } else if (position === 'start') {
      insertAt = 0
    } else if (position === 'end') {
      insertAt = blocks.length
    } else {
      insertAt = findCursorInsertArrayIndex(blocks, selectionFrom)
    }
    const nextBlocks = renumberWordBlocks([
      ...blocks.slice(0, insertAt),
      ...inserted,
      ...blocks.slice(insertAt),
    ])
    return {
      blocks: nextBlocks,
      fallbackText: nextBlocks.map((b) => b.text).join('\n'),
      hasStructuredBlocks,
    }
  }

  if (command.action === 'replaceText') {
    const search = command.search ?? ''
    const replace = command.replace ?? ''
    if (!search) return state
    if (!hasStructuredBlocks) {
      const nextFallback = command.all
        ? fallbackText.split(search).join(replace)
        : fallbackText.replace(search, () => replace)
      return { blocks, fallbackText: nextFallback, hasStructuredBlocks }
    }
    const blockFilter = typeof command.blockIndex === 'number' && Number.isFinite(command.blockIndex)
      ? Math.floor(command.blockIndex)
      : undefined
    const matchingIndexes: number[] = []
    for (let i = 0; i < blocks.length; i++) {
      const b = blocks[i]
      if (blockFilter !== undefined && b.blockIndex !== blockFilter) continue
      if (b.text.includes(search)) {
        matchingIndexes.push(i)
      }
    }
    if (matchingIndexes.length === 0) return state
    const targetArrayIndexes = command.all
      ? matchingIndexes
      : [matchingIndexes[Math.max(0, (command.occurrence ?? 1) - 1)] ?? matchingIndexes[0]]
    const targetSet = new Set(targetArrayIndexes)
    const nextBlocks = blocks.map((b, i) => {
      if (!targetSet.has(i)) return b
      const nextText = command.all
        ? b.text.split(search).join(replace)
        : b.text.replace(search, () => replace)
      return { ...b, text: nextText }
    })
    return {
      blocks: nextBlocks,
      fallbackText: nextBlocks.map((b) => b.text).join('\n'),
      hasStructuredBlocks,
    }
  }

  if (command.action === 'formatText') {
    if (typeof command.headingLevel === 'number' && Number.isFinite(command.headingLevel)) {
      const level = Math.floor(command.headingLevel)
      const targetIdx = typeof command.blockIndex === 'number' && Number.isFinite(command.blockIndex)
        ? Math.floor(command.blockIndex)
        : undefined
      if (targetIdx !== undefined && (level === 0 || (level >= 1 && level <= 6))) {
        const nextKind: WordBlockInfo['kind'] = level === 0 ? 'paragraph' : 'heading'
        const nextBlocks = blocks.map((b) =>
          b.blockIndex === targetIdx ? { ...b, kind: nextKind } : b,
        )
        return { blocks: nextBlocks, fallbackText, hasStructuredBlocks }
      }
    }
    return state
  }

  if (command.action === 'editTable') {
    const nextBlocks = advanceVirtualWordTable(blocks, command, selectionFrom)
    if (nextBlocks === blocks) return state
    return {
      blocks: nextBlocks,
      fallbackText: nextBlocks.map((b) => b.text).join('\n'),
      hasStructuredBlocks,
    }
  }

  return state
}

export function stepVirtualWordBatch(
  editor: any,
  state: VirtualWordBlocks,
  command: AgentEditCommand,
): { ok: true; nextState: VirtualWordBlocks } | { ok: false; error: string } {
  if (command.action === 'replaceText' && (typeof command.search !== 'string' || command.search.length === 0)) {
    return { ok: false, error: 'Empty search' }
  }
  const validationError = validateWordBatchCommand(editor, command, state.blocks)
  if (validationError) {
    return { ok: false, error: validationError }
  }
  const selectionFrom = typeof editor?.state?.selection?.from === 'number'
    ? editor.state.selection.from
    : undefined
  return {
    ok: true,
    nextState: advanceVirtualWordBlocks(state, command, selectionFrom),
  }
}

// ============================================================================
// Excel: Lightweight Sequential Virtual Sheet Overlay
// ============================================================================

export interface VirtualExcelCellOverlayEntry {
  readonly sheetName: string
  readonly row: number
  readonly col: number
  readonly value: unknown
  readonly display: string
  readonly isFormula: boolean
  readonly formula?: string
}

export interface VirtualExcelSheetOverlay {
  readonly cells: ReadonlyMap<string, VirtualExcelCellOverlayEntry>
}

export function excelOverlayKey(sheetName: string, row: number, col: number): string {
  return `${sheetName.toLowerCase()}:${row}:${col}`
}

export function formatVirtualExcelValue(raw: unknown): string {
  if (raw === null || raw === undefined) return ''
  if (typeof raw === 'object') {
    const obj = raw as Record<string, unknown>
    if (typeof obj.f === 'string' && obj.f.trim()) {
      const f = obj.f.trim()
      return f.startsWith('=') ? f : `=${f}`
    }
    if (obj.m !== undefined && obj.m !== null && String(obj.m) !== '') {
      return String(obj.m)
    }
    if (obj.v !== undefined && obj.v !== null) {
      return String(obj.v)
    }
    return ''
  }
  return String(raw)
}

export function createVirtualExcelSheetOverlay(): VirtualExcelSheetOverlay {
  return { cells: new Map() }
}

export function getVirtualExcelCell(
  overlay: VirtualExcelSheetOverlay | undefined,
  sheetName: string,
  row: number,
  col: number,
): VirtualExcelCellOverlayEntry | undefined {
  return overlay?.cells.get(excelOverlayKey(sheetName, row, col))
}

export function applyExcelWritesToOverlay(
  overlay: VirtualExcelSheetOverlay,
  writes: readonly ResolvedExcelWriteSummary[],
): VirtualExcelSheetOverlay {
  if (writes.length === 0) return overlay
  const nextCells = new Map(overlay.cells)
  for (const w of writes) {
    nextCells.set(excelOverlayKey(w.sheetName, w.row, w.col), {
      sheetName: w.sheetName,
      row: w.row,
      col: w.col,
      value: w.value,
      display: formatVirtualExcelValue(w.value),
      isFormula: w.isFormula,
      formula: w.normalizedFormula,
    })
  }
  return { cells: nextCells }
}

export function stepVirtualExcelBatch(
  workbook: WorkbookInstance,
  overlay: VirtualExcelSheetOverlay,
  command: AgentEditCommand,
): { ok: true; nextOverlay: VirtualExcelSheetOverlay; writes: ResolvedExcelWriteSummary[] } | { ok: false; error: string } {
  const lookup: ExcelVirtualCellLookup = (sheetName, row, col) =>
    getVirtualExcelCell(overlay, sheetName, row, col)
  const resolved = resolveExcelBatchWrites(workbook, command, lookup)
  if (!resolved.ok) {
    return resolved
  }
  return {
    ok: true,
    nextOverlay: applyExcelWritesToOverlay(overlay, resolved.writes),
    writes: resolved.writes,
  }
}

// ============================================================================
// PDF: Chained Dependency Detection for Non-Simulated Layout Edits
// ============================================================================

export interface PdfBatchStepRecord {
  readonly stepNumber: number // 1-based
  readonly action: AgentEditCommand['action']
  readonly page?: number
  readonly search?: string
  readonly replace?: string
  readonly text?: string
  readonly position?: 'cursor' | 'start' | 'end'
}

export function detectPdfBatchDependencies(
  priorSteps: readonly PdfBatchStepRecord[],
  current: PdfBatchStepRecord,
  matchedInInitialSnapshot: boolean,
): number[] {
  const deps = new Set<number>()
  for (const prev of priorSteps) {
    // 1. Same page target
    if (
      prev.page !== undefined
      && current.page !== undefined
      && prev.page === current.page
    ) {
      deps.add(prev.stepNumber)
      continue
    }

    // 2. Chained text dependency (current search overlaps prior search/replace/inserted text)
    if (current.action === 'replaceText' && current.search) {
      const needle = current.search
      const prevTexts = [prev.search, prev.replace, prev.text].filter(
        (t): t is string => typeof t === 'string' && t.length > 0,
      )
      if (
        prevTexts.some((t) => t.includes(needle) || needle.includes(t))
        || (!matchedInInitialSnapshot && prevTexts.length > 0)
      ) {
        deps.add(prev.stepNumber)
        continue
      }
    }

    // 3. Same insertion anchor ('start' / 'end' / 'cursor')
    if (
      (current.action === 'insertText' || current.action === 'appendParagraph')
      && (prev.action === 'insertText' || prev.action === 'appendParagraph')
      && current.position
      && prev.position
      && current.position === prev.position
    ) {
      deps.add(prev.stepNumber)
    }
  }
  return [...deps].sort((a, b) => a - b)
}
