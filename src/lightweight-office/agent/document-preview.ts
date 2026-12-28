import type { WorkbookInstance } from '@fortune-sheet/react'
import type { SuperDocInstance } from '@superdoc-dev/react'
import type {
  AgentEditCommand,
  DocumentDiffHunk,
  DocumentEngine,
  DocumentLocateTarget,
  DocumentOperationPreview,
  DocumentPosition,
  PdfDocumentBridgeAdapter,
} from '@/types/document'
import { formatA1Ref, parseA1Ref, validateExcelBatchCommand } from './excel-document-ops'
import { collectWordBlocks, validateWordBatchCommand, type WordBlockInfo } from './word-document-ops'

export interface PreviewCodeEditorLike {
  getValue: () => string
  getPosition: () => { lineNumber: number; column: number } | null
  getLineCount: () => number
  getLineMaxColumn: (lineNumber: number) => number
}

export interface DocumentPreviewSnapshot {
  kind: 'word' | 'excel' | 'pdf' | 'presentation' | 'text' | 'none'
  filePath: string | null
  engine?: DocumentEngine
  revision: number
  superdoc: SuperDocInstance | null
  workbook: WorkbookInstance | null
  codeEditor: PreviewCodeEditorLike | null
  pdfAdapter: PdfDocumentBridgeAdapter | null
  pdfText: string
  plainText: string
}

const MAX_SNIPPET_CHARS = 600
const MAX_BATCH_HUNKS = 40

function clipSnippet(value: string, maxChars = MAX_SNIPPET_CHARS): string {
  if (value.length <= maxChars) return value
  return `${value.slice(0, maxChars - 3)}...`
}

function offsetToLineColumn(value: string, offset: number): { line: number; column: number } {
  const clamped = Math.max(0, Math.min(offset, value.length))
  const before = value.slice(0, clamped)
  const lines = before.split('\n')
  return {
    line: lines.length,
    column: (lines[lines.length - 1]?.length ?? 0) + 1,
  }
}

function lineColumnToOffset(value: string, line: number, column: number): number {
  const lines = value.split('\n')
  const clampedLine = Math.max(1, Math.min(line, lines.length))
  let offset = 0
  for (let i = 0; i < clampedLine - 1; i++) {
    offset += lines[i]!.length + 1
  }
  const lineLen = lines[clampedLine - 1]?.length ?? 0
  return offset + Math.max(0, Math.min(column - 1, lineLen))
}

function extractLineContext(value: string, startOffset: number, endOffset: number): string {
  const lineStart = value.lastIndexOf('\n', Math.max(0, startOffset - 1)) + 1
  const nextNewline = value.indexOf('\n', endOffset)
  const lineEnd = nextNewline < 0 ? value.length : nextNewline
  return clipSnippet(value.slice(lineStart, lineEnd))
}

function formatExcelCellValue(raw: unknown): string {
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

function readExcelCellPreview(
  workbook: WorkbookInstance,
  target: { sheet?: string; row?: number; col?: number; ref?: string },
  fallbackSheet?: string,
): {
  sheetName: string
  row: number
  col: number
  ref: string
  before: string
} | null {
  const parsed = typeof target.ref === 'string' ? parseA1Ref(target.ref) : null
  const row = parsed?.row ?? (typeof target.row === 'number' && Number.isInteger(target.row) ? target.row : undefined)
  const col = parsed?.col ?? (typeof target.col === 'number' && Number.isInteger(target.col) ? target.col : undefined)
  if (row === undefined || col === undefined || row < 0 || col < 0) return null
  const allSheets = typeof workbook.getAllSheets === 'function' ? workbook.getAllSheets() : []
  const activeSheet = typeof workbook.getSheet === 'function'
    ? workbook.getSheet()
    : (allSheets.find((s) => Number(s.status) === 1) ?? allSheets[0])
  const requestedSheet = parsed?.sheet ?? target.sheet ?? fallbackSheet
  const sheetObj = requestedSheet
    ? (allSheets.find((s) => s.name === requestedSheet)
      ?? allSheets.find((s) => s.name?.toLowerCase() === requestedSheet.toLowerCase()))
    : activeSheet
  const sheetName = String(sheetObj?.name ?? requestedSheet ?? 'Sheet1')
  let rawCell: unknown = undefined
  if (typeof workbook.getCellValue === 'function') {
    try {
      rawCell = workbook.getCellValue(row, col, sheetObj?.id ? { id: sheetObj.id } : undefined)
    } catch {
      rawCell = undefined
    }
  }
  if (rawCell === undefined && Array.isArray(sheetObj?.data)) {
    rawCell = sheetObj.data[row]?.[col]
  }
  return {
    sheetName,
    row,
    col,
    ref: parsed?.ref ?? formatA1Ref(row, col),
    before: formatExcelCellValue(rawCell),
  }
}

function previewExcelCommand(
  snapshot: DocumentPreviewSnapshot,
  command: AgentEditCommand,
): DocumentOperationPreview {
  const base: Pick<DocumentOperationPreview, 'action' | 'filePath' | 'engine' | 'baseRevision'> = {
    action: command.action,
    filePath: snapshot.filePath,
    engine: 'excel',
    baseRevision: snapshot.revision,
  }
  if (!snapshot.workbook) {
    return {
      ...base,
      canApply: false,
      locationLabel: '',
      summary: 'Excel editor not ready',
      hunks: [],
      error: 'Excel editor not ready',
    }
  }
  if (command.action !== 'setCellValue' && command.action !== 'setCells') {
    const error = 'Use set_cell_value or set_cells to edit spreadsheets'
    return { ...base, canApply: false, locationLabel: '', summary: error, hunks: [], error }
  }
  const validationError = validateExcelBatchCommand(snapshot.workbook, command)
  if (validationError) {
    return { ...base, canApply: false, locationLabel: '', summary: validationError, hunks: [], error: validationError }
  }

  if (command.action === 'setCellValue') {
    const cell = readExcelCellPreview(snapshot.workbook, command)
    if (!cell) {
      return { ...base, canApply: false, locationLabel: '', summary: 'Invalid cell reference', hunks: [], error: 'Invalid cell reference' }
    }
    const label = `${cell.sheetName}!${cell.ref}`
    const target: DocumentLocateTarget = {
      filePath: snapshot.filePath ?? undefined,
      engine: 'excel',
      position: { sheet: cell.sheetName, row: cell.row, col: cell.col, ref: cell.ref },
    }
    const after = formatExcelCellValue(command.value)
    return {
      ...base,
      canApply: true,
      locationLabel: label,
      summary: `${label}: ${clipSnippet(cell.before || '(empty)', 40)} -> ${clipSnippet(after || '(empty)', 40)}`,
      hunks: [{ label, before: cell.before, after, target }],
      target,
    }
  }

  const cells = Array.isArray(command.cells) ? command.cells : []
  const hunks: DocumentDiffHunk[] = []
  let firstPos: DocumentPosition | undefined
  let minRow = Number.POSITIVE_INFINITY
  let maxRow = -1
  let minCol = Number.POSITIVE_INFINITY
  let maxCol = -1
  let firstSheet: string | undefined

  for (const item of cells) {
    const cell = readExcelCellPreview(snapshot.workbook, item, command.sheet)
    if (!cell) continue
    if (!firstPos) {
      firstPos = { sheet: cell.sheetName, row: cell.row, col: cell.col, ref: cell.ref }
      firstSheet = cell.sheetName
    }
    if (cell.sheetName === firstSheet) {
      minRow = Math.min(minRow, cell.row)
      maxRow = Math.max(maxRow, cell.row)
      minCol = Math.min(minCol, cell.col)
      maxCol = Math.max(maxCol, cell.col)
    }
    if (hunks.length < MAX_BATCH_HUNKS) {
      const label = `${cell.sheetName}!${cell.ref}`
      hunks.push({
        label,
        before: cell.before,
        after: formatExcelCellValue(item.value),
        target: {
          filePath: snapshot.filePath ?? undefined,
          engine: 'excel',
          position: { sheet: cell.sheetName, row: cell.row, col: cell.col, ref: cell.ref },
        },
      })
    }
  }

  const hasRange = maxRow >= 0 && (maxRow > minRow || maxCol > minCol)
  const rangeLabel = firstSheet && maxRow >= 0
    ? (hasRange
      ? `${firstSheet}!${formatA1Ref(minRow, minCol)}:${formatA1Ref(maxRow, maxCol)}`
      : `${firstSheet}!${formatA1Ref(minRow, minCol)}`)
    : (command.sheet ?? '')

  const target: DocumentLocateTarget | undefined = firstPos
    ? {
        filePath: snapshot.filePath ?? undefined,
        engine: 'excel',
        position: firstPos,
        ...(hasRange
          ? {
              range: {
                start: { sheet: firstSheet, row: minRow, col: minCol, ref: formatA1Ref(minRow, minCol) },
                end: { sheet: firstSheet, row: maxRow, col: maxCol, ref: formatA1Ref(maxRow, maxCol) },
              },
            }
          : {}),
      }
    : undefined

  return {
    ...base,
    canApply: true,
    locationLabel: rangeLabel,
    summary: `${rangeLabel} (${cells.length})`,
    hunks,
    target,
  }
}

function previewWordCommand(
  snapshot: DocumentPreviewSnapshot,
  command: AgentEditCommand,
): DocumentOperationPreview {
  const base: Pick<DocumentOperationPreview, 'action' | 'filePath' | 'engine' | 'baseRevision'> = {
    action: command.action,
    filePath: snapshot.filePath,
    engine: 'superdoc',
    baseRevision: snapshot.revision,
  }
  const editor = snapshot.superdoc?.activeEditor as any
  const doc = editor?.state?.doc
  const validationError = validateWordBatchCommand(editor, command)
  if (validationError) {
    return { ...base, canApply: false, locationLabel: '', summary: validationError, hunks: [], error: validationError }
  }

  const blocks: WordBlockInfo[] = doc && typeof doc.forEach === 'function' ? collectWordBlocks(doc) : []
  const fallbackText = typeof doc?.textContent === 'string' ? doc.textContent : ''

  if (command.action === 'replaceText') {
    const search = command.search ?? ''
    const replace = command.replace ?? ''
    const matchingBlocks = blocks.filter((b) => {
      if (command.blockIndex !== undefined && b.blockIndex !== command.blockIndex) return false
      return b.text.includes(search)
    })
    if (matchingBlocks.length > 0) {
      const selected = command.all ? matchingBlocks : [matchingBlocks[Math.max(0, (command.occurrence ?? 1) - 1)] ?? matchingBlocks[0]!]
      const hunks: DocumentDiffHunk[] = selected.slice(0, MAX_BATCH_HUNKS).map((block) => {
        const idx = block.text.indexOf(search)
        const afterText = command.all
          ? block.text.split(search).join(replace)
          : block.text.replace(search, () => replace)
        const offset = idx >= 0 ? block.contentFrom + idx : block.contentFrom
        const target: DocumentLocateTarget = {
          filePath: snapshot.filePath ?? undefined,
          engine: 'superdoc',
          blockIndex: block.blockIndex,
          position: { offset },
          searchText: search,
        }
        return {
          label: `Block #${block.blockIndex}`,
          before: clipSnippet(block.text),
          after: clipSnippet(afterText),
          target,
        }
      })
      return {
        ...base,
        canApply: true,
        locationLabel: hunks[0]?.label ?? 'Document',
        summary: `Replace "${clipSnippet(search, 30)}"`,
        hunks,
        target: hunks[0]?.target,
      }
    }
    const target: DocumentLocateTarget = {
      filePath: snapshot.filePath ?? undefined,
      engine: 'superdoc',
      blockIndex: command.blockIndex,
      searchText: search,
    }
    return {
      ...base,
      canApply: fallbackText.includes(search) || blocks.length === 0,
      locationLabel: command.blockIndex ? `Block #${command.blockIndex}` : 'Document',
      summary: `Replace "${clipSnippet(search, 30)}"`,
      hunks: [{ label: command.blockIndex ? `Block #${command.blockIndex}` : undefined, before: clipSnippet(search), after: clipSnippet(replace), target }],
      target,
    }
  }

  if (command.action === 'insertText' || command.action === 'appendParagraph') {
    const text = command.text ?? ''
    const pos = command.action === 'appendParagraph' ? 'end' : (command.position ?? 'cursor')
    let locationLabel = pos === 'start' ? 'Start of document' : pos === 'end' ? 'End of document' : 'Cursor'
    let offset: number | undefined
    if (command.afterBlock !== undefined) {
      locationLabel = `After Block #${command.afterBlock}`
      const block = blocks.find((b) => b.blockIndex === command.afterBlock)
      offset = block ? block.nodePos + block.nodeSize : undefined
    } else if (command.beforeBlock !== undefined) {
      locationLabel = `Before Block #${command.beforeBlock}`
      const block = blocks.find((b) => b.blockIndex === command.beforeBlock)
      offset = block ? block.nodePos : undefined
    } else if (pos === 'start') {
      offset = 1
    } else if (pos === 'end' && typeof doc?.content?.size === 'number') {
      offset = doc.content.size
    }
    const target: DocumentLocateTarget = {
      filePath: snapshot.filePath ?? undefined,
      engine: 'superdoc',
      blockIndex: command.afterBlock ?? command.beforeBlock,
      ...(offset !== undefined ? { position: { offset } } : {}),
    }
    return {
      ...base,
      canApply: true,
      locationLabel,
      summary: clipSnippet(text, 60),
      hunks: [{ label: locationLabel, before: '', after: clipSnippet(text), target }],
      target,
    }
  }

  if (command.action === 'deleteBlock') {
    const block = blocks.find((b) => b.blockIndex === command.blockIndex)
    const label = command.blockIndex !== undefined ? `Block #${command.blockIndex}` : 'Block'
    const target: DocumentLocateTarget = {
      filePath: snapshot.filePath ?? undefined,
      engine: 'superdoc',
      blockIndex: command.blockIndex,
      ...(block ? { position: { offset: block.contentFrom } } : {}),
    }
    return {
      ...base,
      canApply: Boolean(block) || blocks.length === 0,
      locationLabel: label,
      summary: `Delete ${label}`,
      hunks: [{ label, before: clipSnippet(block?.text ?? ''), after: '', target }],
      target,
    }
  }

  if (command.action === 'formatText') {
    const block = command.blockIndex !== undefined
      ? blocks.find((b) => b.blockIndex === command.blockIndex)
      : command.search
        ? blocks.find((b) => b.text.includes(command.search!))
        : undefined
    const styles: string[] = []
    if (command.bold !== undefined) styles.push(command.bold ? 'bold' : 'unbold')
    if (command.italic !== undefined) styles.push(command.italic ? 'italic' : 'unitalic')
    if (command.underline !== undefined) styles.push(command.underline ? 'underline' : 'no-underline')
    if (command.strike !== undefined) styles.push(command.strike ? 'strike' : 'no-strike')
    if (command.color) styles.push(`color:${command.color}`)
    if (command.highlight) styles.push(`highlight:${command.highlight}`)
    if (command.fontFamily) styles.push(`font:${command.fontFamily}`)
    if (command.fontSize) styles.push(`size:${command.fontSize}`)
    if (command.align) styles.push(`align:${command.align}`)
    if (command.headingLevel !== undefined) styles.push(`H${command.headingLevel}`)
    const label = block ? `Block #${block.blockIndex}` : 'Selection'
    const before = clipSnippet(command.search ?? block?.text ?? '')
    const after = styles.length > 0 ? `${before} [${styles.join(', ')}]` : before
    const target: DocumentLocateTarget = {
      filePath: snapshot.filePath ?? undefined,
      engine: 'superdoc',
      blockIndex: block?.blockIndex ?? command.blockIndex,
      ...(block ? { position: { offset: block.contentFrom } } : {}),
      ...(command.search ? { searchText: command.search } : {}),
    }
    return {
      ...base,
      canApply: true,
      locationLabel: label,
      summary: styles.join(', ') || 'Format text',
      hunks: [{ label, before, after, target }],
      target,
    }
  }

  if (command.action === 'editTable') {
    const op = command.operation ?? 'edit'
    const tableBlocks = blocks.filter((b) => b.kind === 'table')
    const table = command.tableIndex !== undefined
      ? tableBlocks[Math.max(0, command.tableIndex - 1)]
      : tableBlocks[0]
    const label = command.tableIndex ? `Table #${command.tableIndex}` : 'Table'
    let before = ''
    let after = ''
    if (op === 'set_cell' && table?.cells && command.row && command.col) {
      const cell = table.cells.find((c) => c.row === command.row && c.col === command.col)
      before = clipSnippet(cell?.text ?? '')
      after = clipSnippet(command.text ?? '')
    } else if (op === 'insert') {
      const headers = Array.isArray(command.headers) ? command.headers.join(' | ') : ''
      const rows = Array.isArray(command.data) ? command.data.map((r) => r.join(' | ')).join('\n') : ''
      after = clipSnippet([headers, rows].filter(Boolean).join('\n') || `${command.rows ?? 2}x${command.cols ?? 2} table`)
    } else {
      after = `${op}${command.row ? ` row ${command.row}` : ''}${command.col ? ` col ${command.col}` : ''}`
    }
    const target: DocumentLocateTarget = {
      filePath: snapshot.filePath ?? undefined,
      engine: 'superdoc',
      ...(table ? { blockIndex: table.blockIndex, position: { offset: table.contentFrom } } : {}),
    }
    return {
      ...base,
      canApply: true,
      locationLabel: label,
      summary: `${label}: ${op}`,
      hunks: [{ label, before, after, target }],
      target,
    }
  }

  return {
    ...base,
    canApply: false,
    locationLabel: '',
    summary: `Unsupported action: ${command.action}`,
    hunks: [],
    error: `Unsupported action: ${command.action}`,
  }
}

async function previewPdfCommand(
  snapshot: DocumentPreviewSnapshot,
  command: AgentEditCommand,
): Promise<DocumentOperationPreview> {
  const base: Pick<DocumentOperationPreview, 'action' | 'filePath' | 'engine' | 'baseRevision'> = {
    action: command.action,
    filePath: snapshot.filePath,
    engine: 'pdf',
    baseRevision: snapshot.revision,
  }
  if (!snapshot.pdfAdapter) {
    return { ...base, canApply: false, locationLabel: '', summary: 'PDF editor not ready', hunks: [], error: 'PDF editor not ready' }
  }
  if (typeof snapshot.pdfAdapter.isReady === 'function' && !snapshot.pdfAdapter.isReady()) {
    return { ...base, canApply: false, locationLabel: '', summary: 'PDF editor not ready', hunks: [], error: 'PDF editor not ready' }
  }
  if (typeof snapshot.pdfAdapter.canEdit === 'function' && !snapshot.pdfAdapter.canEdit()) {
    const error = 'This PDF is read-only and does not permit edits.'
    return { ...base, canApply: false, locationLabel: '', summary: error, hunks: [], error }
  }

  if (command.action === 'replaceText') {
    const search = command.search ?? ''
    const replace = command.replace ?? ''
    if (!search) {
      return { ...base, canApply: false, locationLabel: '', summary: 'Empty search', hunks: [], error: 'Empty search' }
    }
    let extracted = snapshot.pdfText
    try {
      extracted = await snapshot.pdfAdapter.readDocument({ search })
    } catch {
      extracted = snapshot.pdfText
    }
    const pageMatches = [...extracted.matchAll(/(?:---\s*Page\s+(\d+)\s*---|\[Page\s+(\d+)\])/gi)]
    let matchedPage = 1
    let beforeSnippet = search
    const foundIdx = extracted.indexOf(search)
    if (foundIdx >= 0) {
      for (const m of pageMatches) {
        if ((m.index ?? 0) <= foundIdx) {
          matchedPage = Number.parseInt(m[1] ?? m[2] ?? '1', 10) || 1
        }
      }
      beforeSnippet = extractLineContext(extracted, foundIdx, foundIdx + search.length)
    } else if (pageMatches.length > 0) {
      matchedPage = Number.parseInt(pageMatches[0]![1] ?? pageMatches[0]![2] ?? '1', 10) || 1
    }
    const afterSnippet = beforeSnippet.includes(search)
      ? (command.all ? beforeSnippet.split(search).join(replace) : beforeSnippet.replace(search, () => replace))
      : replace
    const label = `Page ${matchedPage}`
    const target: DocumentLocateTarget = {
      filePath: snapshot.filePath ?? undefined,
      engine: 'pdf',
      position: { page: matchedPage },
      searchText: search,
    }
    return {
      ...base,
      canApply: true,
      locationLabel: label,
      summary: `${label}: "${clipSnippet(search, 30)}" -> "${clipSnippet(replace, 30)}"`,
      hunks: [{ label, before: clipSnippet(beforeSnippet), after: clipSnippet(afterSnippet), target }],
      target,
    }
  }

  if (command.action === 'insertText' || command.action === 'appendParagraph') {
    const text = (command.text ?? '').trim()
    if (!text) {
      return { ...base, canApply: false, locationLabel: '', summary: 'Empty text', hunks: [], error: 'Empty text' }
    }
    const position = command.action === 'appendParagraph' ? 'end' : (command.position ?? 'cursor')
    const page = position === 'start' ? 1 : (command.endPage ?? command.startPage ?? 1)
    const label = position === 'start' ? 'Page 1 (start)' : position === 'end' ? 'End of PDF' : `Page ${page}`
    const target: DocumentLocateTarget = {
      filePath: snapshot.filePath ?? undefined,
      engine: 'pdf',
      position: { page },
    }
    return {
      ...base,
      canApply: true,
      locationLabel: label,
      summary: clipSnippet(text, 60),
      hunks: [{ label, before: '', after: clipSnippet(text), target }],
      target,
    }
  }

  return {
    ...base,
    canApply: false,
    locationLabel: '',
    summary: `Unsupported PDF action: ${command.action}`,
    hunks: [],
    error: `Unsupported PDF action: ${command.action}`,
  }
}

function previewTextOrCodeCommand(
  snapshot: DocumentPreviewSnapshot,
  command: AgentEditCommand,
  virtualText?: { value: string },
): DocumentOperationPreview {
  const isCode = Boolean(snapshot.codeEditor)
  const engine: DocumentEngine = isCode ? 'monaco' : 'text'
  const base: Pick<DocumentOperationPreview, 'action' | 'filePath' | 'engine' | 'baseRevision'> = {
    action: command.action,
    filePath: snapshot.filePath,
    engine,
    baseRevision: snapshot.revision,
  }
  const source = virtualText ? virtualText.value : (isCode ? snapshot.codeEditor!.getValue() : snapshot.plainText)

  if (
    command.action === 'insertCodeText'
    || command.action === 'replaceCodeRange'
    || command.action === 'deleteCodeRange'
  ) {
    if (!snapshot.codeEditor) {
      return { ...base, canApply: false, locationLabel: '', summary: 'Code editor not ready', hunks: [], error: 'Code editor not ready' }
    }
    const cursor = snapshot.codeEditor.getPosition() ?? { lineNumber: 1, column: 1 }
    const startLine = command.line ?? (command.position === 'start' ? 1 : command.position === 'end' ? snapshot.codeEditor.getLineCount() : cursor.lineNumber)
    const startCol = command.column ?? (command.position === 'start' ? 1 : command.position === 'end' ? snapshot.codeEditor.getLineMaxColumn(startLine) : cursor.column)
    const endLine = command.endLine ?? startLine
    const endCol = command.endColumn ?? startCol
    const startOffset = lineColumnToOffset(source, startLine, startCol)
    const endOffset = lineColumnToOffset(source, endLine, endCol)
    const replacement = command.action === 'deleteCodeRange'
      ? ''
      : command.action === 'replaceCodeRange'
        ? (command.replace ?? command.text ?? '')
        : (command.text ?? '')
    const before = clipSnippet(source.slice(startOffset, endOffset))
    const after = clipSnippet(replacement)
    if (virtualText) {
      virtualText.value = `${source.slice(0, startOffset)}${replacement}${source.slice(endOffset)}`
    }
    const label = endLine !== startLine ? `L${startLine}:${startCol}-L${endLine}:${endCol}` : `L${startLine}:${startCol}`
    const target: DocumentLocateTarget = {
      filePath: snapshot.filePath ?? undefined,
      engine,
      position: { line: startLine, column: startCol, offset: startOffset },
      range: {
        start: { line: startLine, column: startCol, offset: startOffset },
        end: { line: endLine, column: endCol, offset: endOffset },
      },
    }
    return {
      ...base,
      canApply: true,
      locationLabel: label,
      summary: `${label}: ${command.action}`,
      hunks: [{ label, before, after, target }],
      target,
    }
  }

  if (command.action === 'replaceText') {
    const search = command.search ?? ''
    const replace = command.replace ?? ''
    if (!search) {
      return { ...base, canApply: false, locationLabel: '', summary: 'Empty search', hunks: [], error: 'Empty search' }
    }
    const found = source.indexOf(search)
    if (found < 0) {
      return { ...base, canApply: false, locationLabel: '', summary: 'MATCH_NOT_FOUND', hunks: [], error: 'MATCH_NOT_FOUND' }
    }
    const pos = offsetToLineColumn(source, found)
    const beforeLine = extractLineContext(source, found, found + search.length)
    const afterLine = command.all
      ? beforeLine.split(search).join(replace)
      : beforeLine.replace(search, () => replace)
    if (virtualText) {
      virtualText.value = command.all
        ? source.split(search).join(replace)
        : source.replace(search, () => replace)
    }
    const label = `L${pos.line}:${pos.column}`
    const target: DocumentLocateTarget = {
      filePath: snapshot.filePath ?? undefined,
      engine,
      position: { line: pos.line, column: pos.column, offset: found },
      searchText: search,
    }
    return {
      ...base,
      canApply: true,
      locationLabel: label,
      summary: `${label}: "${clipSnippet(search, 30)}" -> "${clipSnippet(replace, 30)}"`,
      hunks: [{ label, before: clipSnippet(beforeLine), after: clipSnippet(afterLine), target }],
      target,
    }
  }

  if (command.action === 'insertText' || command.action === 'appendParagraph') {
    const text = command.text ?? ''
    const append = command.action === 'appendParagraph'
    const position = append ? 'end' : (command.position ?? 'cursor')
    let insertOffset = source.length
    if (position === 'start') {
      insertOffset = 0
    } else if (isCode && position === 'cursor') {
      const cur = snapshot.codeEditor!.getPosition() ?? { lineNumber: 1, column: 1 }
      insertOffset = lineColumnToOffset(source, cur.lineNumber, cur.column)
    }
    const pos = offsetToLineColumn(source, insertOffset)
    if (virtualText) {
      if (position === 'start') {
        virtualText.value = `${text}${source.startsWith('\n') || !source || !text ? '' : '\n'}${source}`
      } else if (append) {
        virtualText.value = `${source}${source.endsWith('\n') || !source ? '' : '\n'}${text}`
      } else {
        virtualText.value = `${source.slice(0, insertOffset)}${text}${source.slice(insertOffset)}`
      }
    }
    const label = `L${pos.line}:${pos.column}`
    const target: DocumentLocateTarget = {
      filePath: snapshot.filePath ?? undefined,
      engine,
      position: { line: pos.line, column: pos.column, offset: insertOffset },
    }
    return {
      ...base,
      canApply: true,
      locationLabel: label,
      summary: clipSnippet(text, 60),
      hunks: [{ label, before: '', after: clipSnippet(text), target }],
      target,
    }
  }

  return {
    ...base,
    canApply: false,
    locationLabel: '',
    summary: `Unsupported action: ${command.action}`,
    hunks: [],
    error: `Unsupported action: ${command.action}`,
  }
}

export async function generateDocumentPreview(
  snapshot: DocumentPreviewSnapshot,
  command: AgentEditCommand,
  normalizeBatchSubCommand: (raw: Record<string, unknown>, parent: AgentEditCommand) => AgentEditCommand | null,
): Promise<DocumentOperationPreview> {
  if (command.action === 'readDocument') {
    return {
      canApply: true,
      action: 'readDocument',
      filePath: snapshot.filePath,
      engine: snapshot.engine,
      baseRevision: snapshot.revision,
      locationLabel: '',
      summary: 'Read document',
      hunks: [],
    }
  }
  if (snapshot.kind === 'presentation') {
    return {
      canApply: false,
      action: command.action,
      filePath: snapshot.filePath,
      engine: snapshot.engine,
      baseRevision: snapshot.revision,
      locationLabel: '',
      summary: 'READ_ONLY_PRESENTATION',
      hunks: [],
      error: 'READ_ONLY_PRESENTATION',
    }
  }
  if (snapshot.kind === 'none') {
    return {
      canApply: false,
      action: command.action,
      filePath: null,
      engine: undefined,
      baseRevision: snapshot.revision,
      locationLabel: '',
      summary: 'No document open',
      hunks: [],
      error: 'No document open',
    }
  }

  if (command.action === 'batchEdits') {
    const items = Array.isArray(command.edits) ? command.edits : []
    if (items.length === 0) {
      return {
        canApply: false,
        action: 'batchEdits',
        filePath: snapshot.filePath,
        engine: snapshot.engine,
        baseRevision: snapshot.revision,
        locationLabel: '',
        summary: 'batch_edits requires a non-empty edits array',
        hunks: [],
        error: 'batch_edits requires a non-empty edits array',
      }
    }
    const virtualText = snapshot.kind === 'text'
      ? { value: snapshot.codeEditor ? snapshot.codeEditor.getValue() : snapshot.plainText }
      : undefined
    const hunks: DocumentDiffHunk[] = []
    let firstTarget: DocumentLocateTarget | undefined
    let firstLocation = ''
    for (let i = 0; i < items.length; i++) {
      const rawItem = items[i]
      if (!rawItem || typeof rawItem !== 'object' || Array.isArray(rawItem)) {
        return {
          canApply: false,
          action: 'batchEdits',
          filePath: snapshot.filePath,
          engine: snapshot.engine,
          baseRevision: snapshot.revision,
          locationLabel: firstLocation,
          summary: `Edit #${i + 1} must be an object`,
          hunks,
          target: firstTarget,
          error: `Edit #${i + 1} must be an object`,
        }
      }
      const sub = normalizeBatchSubCommand(rawItem, command)
      if (!sub || sub.action === 'batchEdits') {
        return {
          canApply: false,
          action: 'batchEdits',
          filePath: snapshot.filePath,
          engine: snapshot.engine,
          baseRevision: snapshot.revision,
          locationLabel: firstLocation,
          summary: `Edit #${i + 1} has unsupported action`,
          hunks,
          target: firstTarget,
          error: `Edit #${i + 1} has unsupported action`,
        }
      }
      const subPreview = await previewSingleCommand(snapshot, sub, virtualText)
      if (!subPreview.canApply) {
        return {
          canApply: false,
          action: 'batchEdits',
          filePath: snapshot.filePath,
          engine: snapshot.engine,
          baseRevision: snapshot.revision,
          locationLabel: firstLocation || subPreview.locationLabel,
          summary: subPreview.error ?? subPreview.summary,
          hunks,
          target: firstTarget ?? subPreview.target,
          error: subPreview.error ?? subPreview.summary,
        }
      }
      if (!firstTarget && subPreview.target) firstTarget = subPreview.target
      if (!firstLocation && subPreview.locationLabel) firstLocation = subPreview.locationLabel
      for (const hunk of subPreview.hunks) {
        if (hunks.length < MAX_BATCH_HUNKS) {
          hunks.push({
            ...hunk,
            label: hunk.label ? `#${i + 1} ${hunk.label}` : `#${i + 1} ${sub.action}`,
          })
        }
      }
    }
    return {
      canApply: true,
      action: 'batchEdits',
      filePath: snapshot.filePath,
      engine: snapshot.engine,
      baseRevision: snapshot.revision,
      locationLabel: firstLocation || `${items.length} edits`,
      summary: `${items.length} edits`,
      hunks,
      target: firstTarget,
    }
  }

  return previewSingleCommand(snapshot, command)
}

async function previewSingleCommand(
  snapshot: DocumentPreviewSnapshot,
  command: AgentEditCommand,
  virtualText?: { value: string },
): Promise<DocumentOperationPreview> {
  if (snapshot.kind === 'excel') return previewExcelCommand(snapshot, command)
  if (snapshot.kind === 'word') return previewWordCommand(snapshot, command)
  if (snapshot.kind === 'pdf') return previewPdfCommand(snapshot, command)
  return previewTextOrCodeCommand(snapshot, command, virtualText)
}
