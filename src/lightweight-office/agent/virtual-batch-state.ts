import type { WorkbookInstance } from '@fortune-sheet/react'
import type {
  AgentEditCommand,
  PdfVirtualAnnotationBlock,
  PdfVirtualBodyParagraphBlock,
  PdfVirtualSnapshot,
} from '@/types/document'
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
import {
  applyWordTextRanges,
  collectWordTextCandidates,
  filterWordCandidatesByAnchors,
  selectWordTextCandidates,
  type WordTextCandidate,
  type WordTextMatchMode,
  type WordTextRange,
} from './word-text-match'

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

export interface VirtualWordReplaceHunk {
  readonly blockIndex: number
  readonly before: string
  readonly after: string
  readonly charStart: number
  readonly block?: VirtualWordBlock
}

export interface VirtualWordReplaceSuccess {
  readonly ok: true
  readonly nextState: VirtualWordBlocks
  readonly hunks: readonly VirtualWordReplaceHunk[]
  readonly replacedCount: number
  readonly matchMode: WordTextMatchMode
}

export type VirtualWordReplaceResult =
  | VirtualWordReplaceSuccess
  | { readonly ok: false; readonly error: string }

function formatVirtualTableText(cells: readonly VirtualWordTableCell[]): string {
  const rowGroups = new Map<number, VirtualWordTableCell[]>()
  for (const cell of cells) {
    const list = rowGroups.get(cell.row) ?? []
    list.push(cell)
    rowGroups.set(cell.row, list)
  }
  return [...rowGroups.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([, rowCells]) =>
      [...rowCells]
        .sort((a, b) => a.col - b.col)
        .map((c) => c.text.replace(/\n/g, ' '))
        .join(' | '),
    )
    .join('\n')
}

export function resolveVirtualWordReplace(
  state: VirtualWordBlocks,
  command: AgentEditCommand,
): VirtualWordReplaceResult {
  const search = command.search ?? ''
  const replace = command.replace ?? ''
  if (!search) {
    return { ok: false, error: 'Empty search' }
  }

  const blockFilter = typeof command.blockIndex === 'number' && Number.isFinite(command.blockIndex)
    ? Math.floor(command.blockIndex)
    : undefined

  if (!state.hasStructuredBlocks) {
    const syntheticBlocks = [{ blockIndex: 1, kind: 'paragraph' as const, text: state.fallbackText }]
    const { candidates: rawCandidates, matchMode } = collectWordTextCandidates(
      syntheticBlocks,
      search,
      blockFilter,
    )
    const anchored = filterWordCandidatesByAnchors(rawCandidates, command.before, command.after)
    const selection = selectWordTextCandidates(anchored, {
      all: Boolean(command.all),
      occurrence: command.occurrence,
    })
    if (!selection.ok) {
      return { ok: false, error: selection.error }
    }
    const ranges: WordTextRange[] = selection.selected.map((c) => ({
      start: c.charStart,
      end: c.charEnd,
    }))
    const nextFallback = applyWordTextRanges(state.fallbackText, ranges, replace)
    const firstCharStart = Math.min(...ranges.map((r) => r.start))
    return {
      ok: true,
      nextState: {
        blocks: state.blocks,
        fallbackText: nextFallback,
        hasStructuredBlocks: false,
      },
      hunks: [
        {
          blockIndex: 1,
          before: state.fallbackText,
          after: nextFallback,
          charStart: firstCharStart,
        },
      ],
      replacedCount: selection.selected.length,
      matchMode,
    }
  }

  const { candidates: rawCandidates, matchMode } = collectWordTextCandidates(
    state.blocks,
    search,
    blockFilter,
  )
  const anchored = filterWordCandidatesByAnchors(rawCandidates, command.before, command.after)
  const selection = selectWordTextCandidates(anchored, {
    all: Boolean(command.all),
    occurrence: command.occurrence,
  })
  if (!selection.ok) {
    return { ok: false, error: selection.error }
  }

  const crossSegmentByStartBlock = new Map<
    number,
    { segmentBlockIndexes: readonly number[]; candidates: WordTextCandidate[] }
  >()
  const blockToCrossStart = new Map<number, number>()
  const singleBlockCandidates = new Map<number, WordTextCandidate[]>()
  const tableCellCandidates = new Map<number, WordTextCandidate[]>()

  for (const candidate of selection.selected) {
    if (candidate.source === 'crossBlock' && candidate.segmentBlockIndexes && candidate.segmentBlockIndexes.length >= 2) {
      const segStart = candidate.segmentBlockIndexes[0]
      let entry = crossSegmentByStartBlock.get(segStart)
      if (!entry) {
        entry = { segmentBlockIndexes: candidate.segmentBlockIndexes, candidates: [] }
        crossSegmentByStartBlock.set(segStart, entry)
        for (const segIdx of candidate.segmentBlockIndexes) {
          blockToCrossStart.set(segIdx, segStart)
        }
      }
      entry.candidates.push(candidate)
    } else if (candidate.source === 'cell') {
      const list = tableCellCandidates.get(candidate.blockIndex) ?? []
      list.push(candidate)
      tableCellCandidates.set(candidate.blockIndex, list)
    } else {
      const list = singleBlockCandidates.get(candidate.blockIndex) ?? []
      list.push(candidate)
      singleBlockCandidates.set(candidate.blockIndex, list)
    }
  }

  const nextBlocksList: VirtualWordBlock[] = []
  const hunks: VirtualWordReplaceHunk[] = []
  let needsRenumber = false

  for (let i = 0; i < state.blocks.length; i += 1) {
    const block = state.blocks[i]
    const crossEntry = crossSegmentByStartBlock.get(block.blockIndex)
    if (crossEntry) {
      const segLen = crossEntry.segmentBlockIndexes.length
      const segBlocks = state.blocks.slice(i, i + segLen)
      let combinedText = ''
      const boundaries: Array<{ block: VirtualWordBlock; start: number; end: number }> = []
      for (let k = 0; k < segBlocks.length; k += 1) {
        if (k > 0) {
          combinedText += '\n'
        }
        const shift = combinedText.length
        combinedText += segBlocks[k].text
        boundaries.push({ block: segBlocks[k], start: shift, end: combinedText.length })
      }

      const segmentRanges: WordTextRange[] = crossEntry.candidates.map((c) => ({
        start: c.charStart,
        end: c.charEnd,
      }))
      for (const boundary of boundaries) {
        const extraSingle = singleBlockCandidates.get(boundary.block.blockIndex)
        if (extraSingle) {
          for (const c of extraSingle) {
            segmentRanges.push({
              start: boundary.start + c.charStart,
              end: boundary.start + c.charEnd,
            })
          }
          singleBlockCandidates.delete(boundary.block.blockIndex)
        }
      }

      const replacedCombined = applyWordTextRanges(combinedText, segmentRanges, replace)
      const firstRangeStart = Math.min(...segmentRanges.map((r) => r.start))
      const ownerBoundary = boundaries.find(
        (bb) => firstRangeStart >= bb.start && firstRangeStart <= bb.end,
      ) ?? boundaries[0]
      const firstLocalCharStart = Math.max(0, firstRangeStart - ownerBoundary.start)

      const nextLines = replacedCombined.split(/\r?\n/)
      if (nextLines.length === segBlocks.length) {
        for (let k = 0; k < segBlocks.length; k += 1) {
          nextBlocksList.push({ ...segBlocks[k], text: nextLines[k] })
        }
      } else {
        needsRenumber = true
        for (let k = 0; k < nextLines.length; k += 1) {
          if (k === 0) {
            nextBlocksList.push({ ...segBlocks[0], text: nextLines[0] })
          } else {
            nextBlocksList.push({
              blockIndex: 0,
              kind: 'paragraph',
              text: nextLines[k],
              synthetic: true,
            })
          }
        }
      }

      hunks.push({
        blockIndex: ownerBoundary.block.blockIndex,
        before: combinedText,
        after: replacedCombined,
        charStart: firstLocalCharStart,
        block: ownerBoundary.block,
      })
      i += segLen - 1
      continue
    }

    if (blockToCrossStart.has(block.blockIndex)) {
      nextBlocksList.push(block)
      continue
    }

    const cellMatches = tableCellCandidates.get(block.blockIndex)
    if (cellMatches && block.kind === 'table' && block.cells) {
      const rangesByCell = new Map<string, WordTextRange[]>()
      for (const c of cellMatches) {
        const cellKey = `${c.cellRow ?? 0}:${c.cellCol ?? 0}`
        const list = rangesByCell.get(cellKey) ?? []
        list.push({ start: c.charStart, end: c.charEnd })
        rangesByCell.set(cellKey, list)
      }
      const nextCells = block.cells.map((cell) => {
        const cellKey = `${cell.row}:${cell.col}`
        const cellRanges = rangesByCell.get(cellKey)
        if (!cellRanges) {
          return cell
        }
        return {
          ...cell,
          text: applyWordTextRanges(cell.text, cellRanges, replace),
        }
      })
      const nextTableText = formatVirtualTableText(nextCells)
      nextBlocksList.push({
        ...block,
        text: nextTableText,
        cells: nextCells,
      })
      hunks.push({
        blockIndex: block.blockIndex,
        before: block.text,
        after: nextTableText,
        charStart: cellMatches[0].charStart,
        block,
      })
      continue
    }

    const blockMatches = singleBlockCandidates.get(block.blockIndex)
    if (blockMatches) {
      const ranges: WordTextRange[] = blockMatches.map((c) => ({
        start: c.charStart,
        end: c.charEnd,
      }))
      const nextText = applyWordTextRanges(block.text, ranges, replace)
      const firstCharStart = Math.min(...ranges.map((r) => r.start))
      nextBlocksList.push({ ...block, text: nextText })
      hunks.push({
        blockIndex: block.blockIndex,
        before: block.text,
        after: nextText,
        charStart: firstCharStart,
        block,
      })
      continue
    }

    nextBlocksList.push(block)
  }

  const finalBlocks = needsRenumber ? renumberWordBlocks(nextBlocksList) : nextBlocksList
  return {
    ok: true,
    nextState: {
      blocks: finalBlocks,
      fallbackText: finalBlocks.map((b) => b.text).join('\n'),
      hasStructuredBlocks: true,
    },
    hunks,
    replacedCount: selection.selected.length,
    matchMode,
  }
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
    const resolved = resolveVirtualWordReplace(state, command)
    if (!resolved.ok) {
      return state
    }
    return resolved.nextState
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

export interface StepVirtualWordBatchOptions {
  readonly strictReplaceMatch?: boolean
}

export type StepVirtualWordBatchResult =
  | {
      readonly ok: true
      readonly nextState: VirtualWordBlocks
      readonly replaceResult?: VirtualWordReplaceSuccess
    }
  | {
      readonly ok: false
      readonly error: string
    }

export function stepVirtualWordBatch(
  editor: any,
  state: VirtualWordBlocks,
  command: AgentEditCommand,
  options?: StepVirtualWordBatchOptions,
): StepVirtualWordBatchResult {
  if (command.action === 'replaceText' && (typeof command.search !== 'string' || command.search.length === 0)) {
    return { ok: false, error: 'Empty search' }
  }
  const validationError = validateWordBatchCommand(editor, command, state.blocks)
  if (validationError) {
    return { ok: false, error: validationError }
  }
  if (command.action === 'replaceText' && options?.strictReplaceMatch === true) {
    const resolved = resolveVirtualWordReplace(state, command)
    if (!resolved.ok) {
      return { ok: false, error: resolved.error }
    }
    return {
      ok: true,
      nextState: resolved.nextState,
      replaceResult: resolved,
    }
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
// PDF: Shared Text Matching Kernel & Sequential Virtual Document State
// ============================================================================

export interface PdfTextMatchRange {
  readonly start: number
  readonly end: number
}

export interface PdfFuzzyIndex {
  readonly norm: string
  readonly rawStarts: number[]
  readonly rawEnds: number[]
}

export interface PdfAnchorMatchCandidate {
  readonly sourceText: string
  readonly start: number
  readonly end: number
}

export interface PdfSelectableCandidate extends PdfAnchorMatchCandidate {
  readonly kind: 'annotation' | 'body'
  readonly blockIndex: number
  readonly pageIndex: number
}

export interface PdfReplaceCandidateSummary {
  occurrence: number
  blockIndex: number
  page: number
  source: 'annotation' | 'body'
  snippet: string
}

export type PdfCandidateSelectionResult<T extends PdfSelectableCandidate> =
  | {
      ok: true
      selected: T[]
    }
  | {
      ok: false
      error: 'ACTIVE_DRAFT_CONFLICT'
      skippedDraftMatches: number
    }
  | {
      ok: false
      error: 'MATCH_NOT_FOUND'
    }
  | {
      ok: false
      error: 'OCCURRENCE_OUT_OF_RANGE'
      matchCount: number
      requestedOccurrence: number
    }
  | {
      ok: false
      error: 'AMBIGUOUS_MATCH'
      matchCount: number
      candidates: PdfReplaceCandidateSummary[]
    }

export function normalizeFuzzyChar(ch: string): string {
  if (ch === '\u201C' || ch === '\u201D') {
    return '"'
  }
  if (ch === '\u2018' || ch === '\u2019') {
    return "'"
  }
  if (ch === '\u2013' || ch === '\u2014') {
    return '-'
  }
  return ch
}

export function buildFuzzyIndex(value: string): PdfFuzzyIndex {
  let norm = ''
  const rawStarts: number[] = []
  const rawEnds: number[] = []
  let i = 0
  while (i < value.length) {
    const ch = value[i]
    if (ch === ' ' || ch === '\t' || ch === '\u00A0') {
      const start = i
      while (
        i < value.length
        && (value[i] === ' ' || value[i] === '\t' || value[i] === '\u00A0')
      ) {
        i += 1
      }
      norm += ' '
      rawStarts.push(start)
      rawEnds.push(i)
    } else {
      norm += normalizeFuzzyChar(ch)
      rawStarts.push(i)
      rawEnds.push(i + 1)
      i += 1
    }
  }
  return { norm, rawStarts, rawEnds }
}

export function findPdfTextMatches(source: string, search: string): PdfTextMatchRange[] {
  if (!search) {
    return []
  }
  const exactRanges: PdfTextMatchRange[] = []
  let exactCursor = 0
  while (exactCursor <= source.length - search.length) {
    const found = source.indexOf(search, exactCursor)
    if (found < 0) {
      break
    }
    exactRanges.push({ start: found, end: found + search.length })
    exactCursor = found + search.length
  }
  if (exactRanges.length > 0) {
    return exactRanges
  }

  const { norm: normSource, rawStarts, rawEnds } = buildFuzzyIndex(source)
  const { norm: normSearch } = buildFuzzyIndex(search)
  if (!normSearch) {
    return []
  }
  const fuzzyRanges: PdfTextMatchRange[] = []
  let cursor = 0
  while (cursor <= normSource.length - normSearch.length) {
    const found = normSource.indexOf(normSearch, cursor)
    if (found < 0) {
      break
    }
    const endIdx = found + normSearch.length - 1
    fuzzyRanges.push({ start: rawStarts[found], end: rawEnds[endIdx] })
    cursor = found + normSearch.length
  }
  return fuzzyRanges
}

export function applyTextRanges(
  source: string,
  ranges: readonly PdfTextMatchRange[],
  replace: string,
): string {
  if (ranges.length === 0) {
    return source
  }
  let out = ''
  let prev = 0
  for (const range of ranges) {
    out += source.slice(prev, range.start)
    out += replace
    prev = range.end
  }
  out += source.slice(prev)
  return out
}

export function filterPdfCandidatesByAnchors<T extends PdfAnchorMatchCandidate>(
  candidates: readonly T[],
  before?: string,
  after?: string,
): T[] {
  if (!before && !after) {
    return [...candidates]
  }
  const normBefore = before ? buildFuzzyIndex(before).norm : ''
  const normAfter = after ? buildFuzzyIndex(after).norm : ''
  return candidates.filter((candidate) => {
    if (before) {
      const leftStart = Math.max(0, candidate.start - before.length - 48)
      const left = candidate.sourceText.slice(leftStart, candidate.start)
      if (!left.includes(before) && !buildFuzzyIndex(left).norm.includes(normBefore)) {
        return false
      }
    }
    if (after) {
      const rightEnd = Math.min(candidate.sourceText.length, candidate.end + after.length + 48)
      const right = candidate.sourceText.slice(candidate.end, rightEnd)
      if (!right.includes(after) && !buildFuzzyIndex(right).norm.includes(normAfter)) {
        return false
      }
    }
    return true
  })
}

export function selectPdfMatchCandidates<T extends PdfSelectableCandidate>(
  anchored: readonly T[],
  options: {
    all?: boolean
    occurrence?: number
    skippedDraftMatches: number
  },
): PdfCandidateSelectionResult<T> {
  if (anchored.length === 0) {
    if (options.skippedDraftMatches > 0) {
      return {
        ok: false,
        error: 'ACTIVE_DRAFT_CONFLICT',
        skippedDraftMatches: options.skippedDraftMatches,
      }
    }
    return {
      ok: false,
      error: 'MATCH_NOT_FOUND',
    }
  }

  if (options.all) {
    return {
      ok: true,
      selected: [...anchored],
    }
  }

  if (typeof options.occurrence === 'number' && Number.isFinite(options.occurrence)) {
    const occ = Math.floor(options.occurrence)
    if (occ < 1 || occ > anchored.length) {
      return {
        ok: false,
        error: 'OCCURRENCE_OUT_OF_RANGE',
        matchCount: anchored.length,
        requestedOccurrence: occ,
      }
    }
    return {
      ok: true,
      selected: [anchored[occ - 1]],
    }
  }

  if (anchored.length > 1) {
    const candidates: PdfReplaceCandidateSummary[] = anchored.slice(0, 8).map((candidate, idx) => ({
      occurrence: idx + 1,
      blockIndex: candidate.blockIndex,
      page: candidate.pageIndex + 1,
      source: candidate.kind,
      snippet: candidate.sourceText.slice(0, 160),
    }))
    return {
      ok: false,
      error: 'AMBIGUOUS_MATCH',
      matchCount: anchored.length,
      candidates,
    }
  }

  return {
    ok: true,
    selected: [anchored[0]],
  }
}

export interface VirtualPdfDocument {
  readonly pageCount: number
  readonly currentPage: number
  readonly annotations: readonly PdfVirtualAnnotationBlock[]
  readonly bodyParagraphs: readonly PdfVirtualBodyParagraphBlock[]
  readonly nextSyntheticId: number
}

export interface VirtualPdfStepHunk {
  readonly page: number
  readonly blockIndex: number
  readonly before: string
  readonly after: string
}

export type VirtualPdfStepResult =
  | {
      ok: true
      nextState: VirtualPdfDocument
      page: number
      blockIndex: number
      replacedCount?: number
      hunks: VirtualPdfStepHunk[]
    }
  | {
      ok: false
      error: string
    }

export function createVirtualPdfDocument(snapshot: PdfVirtualSnapshot): VirtualPdfDocument {
  const pageCount = Math.max(0, Math.floor(snapshot.pageCount))
  const effectivePages = Math.max(1, pageCount)
  const rawCurrent = Number.isFinite(snapshot.currentPage) ? Math.floor(snapshot.currentPage) : 1
  const currentPage = Math.min(Math.max(1, rawCurrent), effectivePages)
  return {
    pageCount,
    currentPage,
    annotations: snapshot.annotations.map((annot) => ({
      id: annot.id,
      pageIndex: annot.pageIndex,
      text: annot.text,
    })),
    bodyParagraphs: snapshot.bodyParagraphs.map((para) => ({
      pageIndex: para.pageIndex,
      text: para.text,
      overlapsActiveDraft: para.overlapsActiveDraft,
    })),
    nextSyntheticId: 1,
  }
}

type VirtualPdfCandidate =
  | {
      readonly kind: 'annotation'
      readonly annotIdx: number
      readonly blockIndex: number
      readonly pageIndex: number
      readonly sourceText: string
      readonly start: number
      readonly end: number
    }
  | {
      readonly kind: 'body'
      readonly paraIdx: number
      readonly blockIndex: number
      readonly pageIndex: number
      readonly sourceText: string
      readonly start: number
      readonly end: number
    }

function resolvePdfInsertTargetPage(
  state: VirtualPdfDocument,
  action: 'insertText' | 'appendParagraph',
  position: 'cursor' | 'start' | 'end',
): number {
  const effectivePages = Math.max(1, state.pageCount)
  if (position === 'start') {
    return 1
  }
  if (action === 'appendParagraph' || position === 'end') {
    return effectivePages
  }
  return Math.min(Math.max(1, state.currentPage), effectivePages)
}

export function stepVirtualPdfBatch(
  state: VirtualPdfDocument,
  command: AgentEditCommand,
): VirtualPdfStepResult {
  if (command.action === 'replaceText') {
    const search = command.search ?? ''
    const replace = command.replace ?? ''
    if (!search) {
      return { ok: false, error: 'Empty search' }
    }

    let blockFilter: number | undefined
    if (typeof command.blockIndex === 'number' && Number.isFinite(command.blockIndex)) {
      blockFilter = Math.floor(command.blockIndex)
    }

    const rawCandidates: VirtualPdfCandidate[] = []
    let blockIndex = 0
    for (let annotIdx = 0; annotIdx < state.annotations.length; annotIdx += 1) {
      const annot = state.annotations[annotIdx]
      blockIndex += 1
      if (blockFilter !== undefined && blockIndex !== blockFilter) {
        continue
      }
      const ranges = findPdfTextMatches(annot.text, search)
      for (const range of ranges) {
        rawCandidates.push({
          kind: 'annotation',
          annotIdx,
          blockIndex,
          pageIndex: annot.pageIndex,
          sourceText: annot.text,
          start: range.start,
          end: range.end,
        })
      }
    }

    let skippedDraftMatches = 0
    for (let paraIdx = 0; paraIdx < state.bodyParagraphs.length; paraIdx += 1) {
      const paragraph = state.bodyParagraphs[paraIdx]
      blockIndex += 1
      if (blockFilter !== undefined && blockIndex !== blockFilter) {
        continue
      }
      const ranges = findPdfTextMatches(paragraph.text, search)
      if (ranges.length === 0) {
        continue
      }
      if (paragraph.overlapsActiveDraft) {
        skippedDraftMatches += ranges.length
        continue
      }
      for (const range of ranges) {
        rawCandidates.push({
          kind: 'body',
          paraIdx,
          blockIndex,
          pageIndex: paragraph.pageIndex,
          sourceText: paragraph.text,
          start: range.start,
          end: range.end,
        })
      }
    }

    const anchored = filterPdfCandidatesByAnchors(rawCandidates, command.before, command.after)
    const selection = selectPdfMatchCandidates(anchored, {
      all: command.all,
      occurrence: command.occurrence,
      skippedDraftMatches,
    })
    if (!selection.ok) {
      return { ok: false, error: selection.error }
    }

    const grouped = new Map<number, { sample: VirtualPdfCandidate; ranges: PdfTextMatchRange[] }>()
    for (const candidate of selection.selected) {
      const existing = grouped.get(candidate.blockIndex)
      if (existing) {
        existing.ranges.push({ start: candidate.start, end: candidate.end })
      } else {
        grouped.set(candidate.blockIndex, {
          sample: candidate,
          ranges: [{ start: candidate.start, end: candidate.end }],
        })
      }
    }

    const updatedAnnotations = state.annotations.map((annot) => ({ ...annot }))
    const deletedAnnotationIndices = new Set<number>()
    const removedBodyIndices = new Set<number>()
    const appendedAnnotations: PdfVirtualAnnotationBlock[] = []
    const hunks: VirtualPdfStepHunk[] = []
    let nextSyntheticId = state.nextSyntheticId
    let replacedCount = 0

    for (const { sample, ranges } of grouped.values()) {
      const sortedRanges = [...ranges].sort((a, b) => a.start - b.start)
      const nextText = applyTextRanges(sample.sourceText, sortedRanges, replace)
      replacedCount += sortedRanges.length
      hunks.push({
        page: sample.pageIndex + 1,
        blockIndex: sample.blockIndex,
        before: sample.sourceText,
        after: nextText,
      })

      if (sample.kind === 'annotation') {
        if (nextText.trim() === '') {
          deletedAnnotationIndices.add(sample.annotIdx)
        } else {
          updatedAnnotations[sample.annotIdx] = {
            ...updatedAnnotations[sample.annotIdx],
            text: nextText,
          }
        }
      } else {
        removedBodyIndices.add(sample.paraIdx)
        appendedAnnotations.push({
          id: `virtual-pdf-body-${nextSyntheticId}`,
          pageIndex: sample.pageIndex,
          text: nextText,
        })
        nextSyntheticId += 1
      }
    }

    const nextAnnotations = updatedAnnotations.filter((_, idx) => !deletedAnnotationIndices.has(idx))
    nextAnnotations.push(...appendedAnnotations)
    const nextBodyParagraphs = state.bodyParagraphs.filter((_, idx) => !removedBodyIndices.has(idx))

    const firstHunk = hunks[0]
    return {
      ok: true,
      nextState: {
        pageCount: state.pageCount,
        currentPage: state.currentPage,
        annotations: nextAnnotations,
        bodyParagraphs: nextBodyParagraphs,
        nextSyntheticId,
      },
      page: firstHunk.page,
      blockIndex: firstHunk.blockIndex,
      replacedCount,
      hunks,
    }
  }

  if (command.action === 'insertText' || command.action === 'appendParagraph') {
    const trimmed = (command.text ?? '').trim()
    if (!trimmed) {
      return { ok: false, error: 'Empty text' }
    }
    let position: 'cursor' | 'start' | 'end' = 'cursor'
    if (command.action === 'appendParagraph') {
      position = 'end'
    } else if (command.position) {
      position = command.position
    }
    const page = resolvePdfInsertTargetPage(state, command.action, position)
    const newAnnotation: PdfVirtualAnnotationBlock = {
      id: `virtual-pdf-insert-${state.nextSyntheticId}`,
      pageIndex: page - 1,
      text: trimmed,
    }
    const nextAnnotations = [...state.annotations, newAnnotation]
    const newBlockIndex = nextAnnotations.length
    return {
      ok: true,
      nextState: {
        pageCount: state.pageCount,
        currentPage: state.currentPage,
        annotations: nextAnnotations,
        bodyParagraphs: state.bodyParagraphs,
        nextSyntheticId: state.nextSyntheticId + 1,
      },
      page,
      blockIndex: newBlockIndex,
      hunks: [
        {
          page,
          blockIndex: newBlockIndex,
          before: '',
          after: trimmed,
        },
      ],
    }
  }

  return {
    ok: false,
    error: `Unsupported PDF action: ${command.action}`,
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
