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
  PresentationAgentSlideOperation,
  PresentationDocumentBridgeAdapter,
} from '@/types/document'
import { formatA1Ref, parseA1Ref } from './excel-document-ops'
import {
  applyExcelWritesToOverlay,
  applyTextRanges,
  createVirtualExcelSheetOverlay,
  createVirtualPdfDocument,
  createVirtualWordBlocks,
  detectPdfBatchDependencies,
  findPdfTextMatches,
  formatVirtualExcelValue,
  getVirtualExcelCell,
  stepVirtualExcelBatch,
  stepVirtualPdfBatch,
  stepVirtualWordBatch,
  type PdfBatchStepRecord,
  type VirtualExcelSheetOverlay,
  type VirtualPdfDocument,
  type VirtualWordBlocks,
} from './virtual-batch-state'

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
  presentationAdapter: PresentationDocumentBridgeAdapter | null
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
  let formulaStr: string | undefined
  if (typeof workbook.getCellValue === 'function') {
    try {
      const f = workbook.getCellValue(row, col, sheetObj?.id ? { id: sheetObj.id, type: 'f' } : { type: 'f' })
      if (typeof f === 'string' && f.trim()) {
        const trimmed = f.trim()
        formulaStr = trimmed.startsWith('=') ? trimmed : `=${trimmed}`
      }
    } catch {
      formulaStr = undefined
    }
  }
  let rawCell: unknown = formulaStr
  if (rawCell === undefined && typeof workbook.getCellValue === 'function') {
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
    before: formatVirtualExcelValue(rawCell),
  }
}

interface VirtualPresentationSlide {
  originalSlideIndex: number | null
  loaded: boolean
  title: string
  body: string
  notes: string
  nodes: Map<string, string>
  nodesKnown: boolean
}

interface VirtualPresentationState {
  slides: VirtualPresentationSlide[]
}

const PRESENTATION_SLIDE_OPERATIONS: ReadonlySet<PresentationAgentSlideOperation> = new Set([
  'updateText',
  'updateNodeText',
  'updateNotes',
  'add',
  'duplicate',
  'delete',
  'moveSlide',
])

function createVirtualPresentationState(slideCount: number): VirtualPresentationState {
  const safeCount = Number.isInteger(slideCount) && slideCount > 0 ? slideCount : 0
  const slides: VirtualPresentationSlide[] = []
  for (let i = 0; i < safeCount; i += 1) {
    slides.push({
      originalSlideIndex: i,
      loaded: false,
      title: '',
      body: '',
      notes: '',
      nodes: new Map(),
      nodesKnown: false,
    })
  }
  return { slides }
}

async function ensureVirtualPresentationSlideLoaded(
  adapter: PresentationDocumentBridgeAdapter,
  slide: VirtualPresentationSlide,
): Promise<void> {
  if (slide.loaded || slide.originalSlideIndex === null) {
    return
  }
  const inspected = await adapter.inspectSlide(slide.originalSlideIndex)
  if (inspected) {
    slide.title = inspected.title
    slide.body = inspected.body
    slide.notes = inspected.notes
    slide.nodes = new Map(inspected.nodes.map((node) => [node.nodeId, node.text]))
    slide.nodesKnown = true
  }
  slide.loaded = true
}

function resolveSlideOperation(command: AgentEditCommand): PresentationAgentSlideOperation | null {
  const raw = command.slideOperation ?? command.operation
  if (typeof raw !== 'string') {
    return null
  }
  if (!PRESENTATION_SLIDE_OPERATIONS.has(raw as PresentationAgentSlideOperation)) {
    return null
  }
  return raw as PresentationAgentSlideOperation
}

async function previewPresentationCommand(
  snapshot: DocumentPreviewSnapshot,
  command: AgentEditCommand,
  virtualPresentation?: VirtualPresentationState,
): Promise<DocumentOperationPreview> {
  const base: Pick<DocumentOperationPreview, 'action' | 'filePath' | 'engine' | 'baseRevision'> = {
    action: command.action,
    filePath: snapshot.filePath,
    engine: 'presentation',
    baseRevision: snapshot.revision,
  }
  const adapter = snapshot.presentationAdapter
  if (!adapter || !adapter.isEditable()) {
    return {
      ...base,
      canApply: false,
      locationLabel: '',
      summary: 'READ_ONLY_PRESENTATION',
      hunks: [],
      error: 'READ_ONLY_PRESENTATION',
    }
  }
  if (command.action !== 'editSlide') {
    const message = `Unsupported action for presentation: ${command.action} (use edit_slide)`
    return {
      ...base,
      canApply: false,
      locationLabel: '',
      summary: message,
      hunks: [],
      error: message,
    }
  }
  const op = resolveSlideOperation(command)
  if (!op) {
    const message = `Unsupported edit_slide operation: ${String(command.slideOperation ?? command.operation ?? '')}`
    return {
      ...base,
      canApply: false,
      locationLabel: '',
      summary: message,
      hunks: [],
      error: message,
    }
  }
  const state = virtualPresentation ?? createVirtualPresentationState(adapter.getSlideCount())
  const slideCount = state.slides.length

  if (op === 'updateText') {
    const slideIndex = command.slideIndex
    if (typeof slideIndex !== 'number' || !Number.isInteger(slideIndex) || slideIndex < 0 || slideIndex >= slideCount) {
      const message = `slideIndex out of bounds: ${String(slideIndex)} (slideCount=${slideCount})`
      return { ...base, canApply: false, locationLabel: '', summary: message, hunks: [], error: message }
    }
    if (typeof command.title !== 'string' || typeof command.body !== 'string') {
      const message = 'updateText requires string title and body'
      return { ...base, canApply: false, locationLabel: `Slide ${slideIndex + 1}`, summary: message, hunks: [], error: message }
    }
    const slide = state.slides[slideIndex]!
    await ensureVirtualPresentationSlideLoaded(adapter, slide)
    const hunks: DocumentDiffHunk[] = []
    if (slide.title !== command.title) {
      hunks.push({
        label: `Slide ${slideIndex + 1} · Title`,
        before: clipSnippet(slide.title),
        after: clipSnippet(command.title),
      })
    }
    if (slide.body !== command.body) {
      hunks.push({
        label: `Slide ${slideIndex + 1} · Body`,
        before: clipSnippet(slide.body),
        after: clipSnippet(command.body),
      })
    }
    const noChange = hunks.length === 0
    if (noChange) {
      hunks.push({
        label: `Slide ${slideIndex + 1} · Text (no change)`,
        before: clipSnippet(slide.title || slide.body),
        after: clipSnippet(command.title || command.body),
      })
    }
    slide.title = command.title
    slide.body = command.body
    return {
      ...base,
      canApply: true,
      locationLabel: `Slide ${slideIndex + 1}`,
      summary: noChange ? `Slide ${slideIndex + 1}: no text changes` : `Update text on slide ${slideIndex + 1}`,
      hunks,
      target: { filePath: snapshot.filePath ?? undefined, engine: 'presentation', position: { page: slideIndex + 1 } },
    }
  }

  if (op === 'updateNodeText') {
    const slideIndex = command.slideIndex
    if (typeof slideIndex !== 'number' || !Number.isInteger(slideIndex) || slideIndex < 0 || slideIndex >= slideCount) {
      const message = `slideIndex out of bounds: ${String(slideIndex)} (slideCount=${slideCount})`
      return { ...base, canApply: false, locationLabel: '', summary: message, hunks: [], error: message }
    }
    const nodeId = typeof command.nodeId === 'string' ? command.nodeId.trim() : ''
    if (!nodeId || typeof command.text !== 'string') {
      const message = 'updateNodeText requires non-empty nodeId and string text'
      return { ...base, canApply: false, locationLabel: `Slide ${slideIndex + 1}`, summary: message, hunks: [], error: message }
    }
    const slide = state.slides[slideIndex]!
    await ensureVirtualPresentationSlideLoaded(adapter, slide)
    if (slide.nodesKnown && !slide.nodes.has(nodeId)) {
      const message = `Slide ${slideIndex + 1} node not found: ${nodeId}`
      return { ...base, canApply: false, locationLabel: `Slide ${slideIndex + 1}`, summary: message, hunks: [], error: message }
    }
    const before = slide.nodes.get(nodeId) ?? ''
    const after = command.text
    slide.nodes.set(nodeId, after)
    return {
      ...base,
      canApply: true,
      locationLabel: `Slide ${slideIndex + 1} · Node ${nodeId}`,
      summary: before === after
        ? `Slide ${slideIndex + 1} node ${nodeId}: no change`
        : `Update node ${nodeId} on slide ${slideIndex + 1}`,
      hunks: [{
        label: `Slide ${slideIndex + 1} · Node ${nodeId}`,
        before: clipSnippet(before),
        after: clipSnippet(after),
      }],
      target: { filePath: snapshot.filePath ?? undefined, engine: 'presentation', position: { page: slideIndex + 1 } },
    }
  }

  if (op === 'updateNotes') {
    const slideIndex = command.slideIndex
    if (typeof slideIndex !== 'number' || !Number.isInteger(slideIndex) || slideIndex < 0 || slideIndex >= slideCount) {
      const message = `slideIndex out of bounds: ${String(slideIndex)} (slideCount=${slideCount})`
      return { ...base, canApply: false, locationLabel: '', summary: message, hunks: [], error: message }
    }
    if (typeof command.notes !== 'string') {
      const message = 'updateNotes requires string notes'
      return { ...base, canApply: false, locationLabel: `Slide ${slideIndex + 1} · Notes`, summary: message, hunks: [], error: message }
    }
    const slide = state.slides[slideIndex]!
    await ensureVirtualPresentationSlideLoaded(adapter, slide)
    const before = slide.notes
    const after = command.notes
    slide.notes = after
    return {
      ...base,
      canApply: true,
      locationLabel: `Slide ${slideIndex + 1} · Notes`,
      summary: before === after
        ? `Slide ${slideIndex + 1} notes: no change`
        : `Update speaker notes on slide ${slideIndex + 1}`,
      hunks: [{
        label: `Slide ${slideIndex + 1} · Notes`,
        before: clipSnippet(before),
        after: clipSnippet(after),
      }],
      target: { filePath: snapshot.filePath ?? undefined, engine: 'presentation', position: { page: slideIndex + 1 } },
    }
  }

  if (op === 'add') {
    const afterSlideIndex = command.afterSlideIndex
    if (
      typeof afterSlideIndex !== 'number'
      || !Number.isInteger(afterSlideIndex)
      || afterSlideIndex < 0
      || afterSlideIndex >= slideCount
    ) {
      const message = `afterSlideIndex out of bounds: ${String(afterSlideIndex)} (slideCount=${slideCount})`
      return { ...base, canApply: false, locationLabel: '', summary: message, hunks: [], error: message }
    }
    state.slides.splice(afterSlideIndex + 1, 0, {
      originalSlideIndex: null,
      loaded: true,
      title: '',
      body: '',
      notes: '',
      nodes: new Map(),
      nodesKnown: false,
    })
    return {
      ...base,
      canApply: true,
      locationLabel: `Slide ${afterSlideIndex + 2}`,
      summary: `Add blank slide after slide ${afterSlideIndex + 1}`,
      hunks: [{
        label: `Slide ${afterSlideIndex + 2} · Add slide`,
        before: '',
        after: `Insert blank slide after slide ${afterSlideIndex + 1} (total: ${state.slides.length})`,
      }],
      target: { filePath: snapshot.filePath ?? undefined, engine: 'presentation', position: { page: afterSlideIndex + 2 } },
    }
  }

  if (op === 'duplicate') {
    const slideIndex = command.slideIndex
    if (typeof slideIndex !== 'number' || !Number.isInteger(slideIndex) || slideIndex < 0 || slideIndex >= slideCount) {
      const message = `slideIndex out of bounds: ${String(slideIndex)} (slideCount=${slideCount})`
      return { ...base, canApply: false, locationLabel: '', summary: message, hunks: [], error: message }
    }
    const source = state.slides[slideIndex]!
    state.slides.splice(slideIndex + 1, 0, {
      originalSlideIndex: source.originalSlideIndex,
      loaded: source.loaded,
      title: source.title,
      body: source.body,
      notes: source.notes,
      nodes: new Map(source.nodes),
      nodesKnown: source.nodesKnown,
    })
    return {
      ...base,
      canApply: true,
      locationLabel: `Slide ${slideIndex + 2}`,
      summary: `Duplicate slide ${slideIndex + 1}`,
      hunks: [{
        label: `Slide ${slideIndex + 2} · Duplicate slide`,
        before: '',
        after: `Duplicate slide ${slideIndex + 1} (total: ${state.slides.length})`,
      }],
      target: { filePath: snapshot.filePath ?? undefined, engine: 'presentation', position: { page: slideIndex + 2 } },
    }
  }

  if (op === 'delete') {
    const slideIndex = command.slideIndex
    if (typeof slideIndex !== 'number' || !Number.isInteger(slideIndex) || slideIndex < 0 || slideIndex >= slideCount) {
      const message = `slideIndex out of bounds: ${String(slideIndex)} (slideCount=${slideCount})`
      return { ...base, canApply: false, locationLabel: '', summary: message, hunks: [], error: message }
    }
    if (slideCount <= 1) {
      const message = 'Cannot delete the last remaining slide'
      return { ...base, canApply: false, locationLabel: `Slide ${slideIndex + 1}`, summary: message, hunks: [], error: message }
    }
    state.slides.splice(slideIndex, 1)
    return {
      ...base,
      canApply: true,
      locationLabel: `Slide ${slideIndex + 1}`,
      summary: `Delete slide ${slideIndex + 1}`,
      hunks: [{
        label: `Slide ${slideIndex + 1} · Delete slide`,
        before: `Slide ${slideIndex + 1}`,
        after: `Deleted (total: ${state.slides.length})`,
      }],
      target: { filePath: snapshot.filePath ?? undefined, engine: 'presentation', position: { page: Math.min(slideIndex + 1, state.slides.length) } },
    }
  }

  // moveSlide
  const fromIndex = command.fromIndex
  const toIndex = command.toIndex
  if (
    typeof fromIndex !== 'number'
    || !Number.isInteger(fromIndex)
    || fromIndex < 0
    || fromIndex >= slideCount
    || typeof toIndex !== 'number'
    || !Number.isInteger(toIndex)
    || toIndex < 0
    || toIndex >= slideCount
  ) {
    const message = `moveSlide indices out of bounds: fromIndex=${String(fromIndex)}, toIndex=${String(toIndex)} (slideCount=${slideCount})`
    return { ...base, canApply: false, locationLabel: '', summary: message, hunks: [], error: message }
  }
  if (fromIndex !== toIndex) {
    const [moved] = state.slides.splice(fromIndex, 1)
    state.slides.splice(toIndex, 0, moved!)
  }
  return {
    ...base,
    canApply: true,
    locationLabel: `Slide ${fromIndex + 1} -> ${toIndex + 1}`,
    summary: `Move slide ${fromIndex + 1} to position ${toIndex + 1}`,
    hunks: [{
      label: `Move Slide ${fromIndex + 1} -> ${toIndex + 1}`,
      before: `Slide ${fromIndex + 1}`,
      after: `Position ${toIndex + 1}`,
    }],
    target: { filePath: snapshot.filePath ?? undefined, engine: 'presentation', position: { page: toIndex + 1 } },
  }
}

interface VirtualPreviewContext {
  text?: { value: string }
  word?: { value: VirtualWordBlocks }
  excel?: { value: VirtualExcelSheetOverlay }
  pdf?: {
    virtualState?: VirtualPdfDocument
    priorSteps: PdfBatchStepRecord[]
    stepNumber: number
    warnings: string[]
  }
  presentation?: VirtualPresentationState
}

function previewExcelCommand(
  snapshot: DocumentPreviewSnapshot,
  command: AgentEditCommand,
  virtualExcel?: { value: VirtualExcelSheetOverlay },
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
  const currentOverlay = virtualExcel?.value ?? createVirtualExcelSheetOverlay()
  const step = stepVirtualExcelBatch(snapshot.workbook, currentOverlay, command)
  if (!step.ok) {
    return { ...base, canApply: false, locationLabel: '', summary: step.error, hunks: [], error: step.error }
  }

  const readBeforeFromOverlayOrWorkbook = (
    overlay: VirtualExcelSheetOverlay,
    sheetName: string,
    row: number,
    col: number,
    ref: string,
  ): string => {
    const overlayCell = getVirtualExcelCell(overlay, sheetName, row, col)
    if (overlayCell !== undefined) {
      return overlayCell.display
    }
    const cell = readExcelCellPreview(snapshot.workbook!, { sheet: sheetName, row, col, ref })
    return cell?.before ?? ''
  }

  if (command.action === 'setCellValue') {
    const write = step.writes[0]
    if (!write) {
      return { ...base, canApply: false, locationLabel: '', summary: 'Invalid cell reference', hunks: [], error: 'Invalid cell reference' }
    }
    const before = readBeforeFromOverlayOrWorkbook(currentOverlay, write.sheetName, write.row, write.col, write.ref)
    const label = `${write.sheetName}!${write.ref}`
    const target: DocumentLocateTarget = {
      filePath: snapshot.filePath ?? undefined,
      engine: 'excel',
      position: { sheet: write.sheetName, row: write.row, col: write.col, ref: write.ref },
    }
    const after = formatVirtualExcelValue(write.value)
    if (virtualExcel) {
      virtualExcel.value = step.nextOverlay
    }
    return {
      ...base,
      canApply: true,
      locationLabel: label,
      summary: `${label}: ${clipSnippet(before || '(empty)', 40)} -> ${clipSnippet(after || '(empty)', 40)}`,
      hunks: [{ label, before, after, target }],
      target,
    }
  }

  const hunks: DocumentDiffHunk[] = []
  let firstPos: DocumentPosition | undefined
  let minRow = Number.POSITIVE_INFINITY
  let maxRow = -1
  let minCol = Number.POSITIVE_INFINITY
  let maxCol = -1
  let firstSheet: string | undefined
  let workingOverlay = currentOverlay

  for (const write of step.writes) {
    if (!firstPos) {
      firstPos = { sheet: write.sheetName, row: write.row, col: write.col, ref: write.ref }
      firstSheet = write.sheetName
    }
    if (write.sheetName === firstSheet) {
      minRow = Math.min(minRow, write.row)
      maxRow = Math.max(maxRow, write.row)
      minCol = Math.min(minCol, write.col)
      maxCol = Math.max(maxCol, write.col)
    }
    if (hunks.length < MAX_BATCH_HUNKS) {
      const label = `${write.sheetName}!${write.ref}`
      const before = readBeforeFromOverlayOrWorkbook(workingOverlay, write.sheetName, write.row, write.col, write.ref)
      hunks.push({
        label,
        before,
        after: formatVirtualExcelValue(write.value),
        target: {
          filePath: snapshot.filePath ?? undefined,
          engine: 'excel',
          position: { sheet: write.sheetName, row: write.row, col: write.col, ref: write.ref },
        },
      })
    }
    workingOverlay = applyExcelWritesToOverlay(workingOverlay, [write])
  }

  if (virtualExcel) {
    virtualExcel.value = step.nextOverlay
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
    summary: `${rangeLabel} (${step.writes.length})`,
    hunks,
    target,
  }
}

function previewWordCommand(
  snapshot: DocumentPreviewSnapshot,
  command: AgentEditCommand,
  virtualWord?: { value: VirtualWordBlocks },
): DocumentOperationPreview {
  const base: Pick<DocumentOperationPreview, 'action' | 'filePath' | 'engine' | 'baseRevision'> = {
    action: command.action,
    filePath: snapshot.filePath,
    engine: 'superdoc',
    baseRevision: snapshot.revision,
  }
  const editor = snapshot.superdoc?.activeEditor as any
  const doc = editor?.state?.doc
  const currentState = virtualWord?.value ?? createVirtualWordBlocks(editor)
  const step = stepVirtualWordBatch(editor, currentState, command)
  if (!step.ok) {
    return { ...base, canApply: false, locationLabel: '', summary: step.error, hunks: [], error: step.error }
  }

  const blocks = currentState.blocks
  const fallbackText = currentState.fallbackText

  if (command.action === 'replaceText') {
    const search = command.search ?? ''
    const replace = command.replace ?? ''
    const blockFilter = typeof command.blockIndex === 'number' && Number.isFinite(command.blockIndex)
      ? Math.floor(command.blockIndex)
      : undefined
    const matchingBlocks = blocks.filter((b) => {
      if (blockFilter !== undefined && b.blockIndex !== blockFilter) return false
      return b.text.includes(search)
    })
    if (matchingBlocks.length > 0) {
      const selected = command.all ? matchingBlocks : [matchingBlocks[Math.max(0, (command.occurrence ?? 1) - 1)] ?? matchingBlocks[0]!]
      const hunks: DocumentDiffHunk[] = selected.slice(0, MAX_BATCH_HUNKS).map((block) => {
        const idx = block.text.indexOf(search)
        const afterText = command.all
          ? block.text.split(search).join(replace)
          : block.text.replace(search, () => replace)
        const offset = typeof block.contentFrom === 'number'
          ? (idx >= 0 ? block.contentFrom + idx : block.contentFrom)
          : undefined
        const target: DocumentLocateTarget = {
          filePath: snapshot.filePath ?? undefined,
          engine: 'superdoc',
          blockIndex: block.blockIndex,
          docVersion: { filePath: snapshot.filePath ?? undefined, revision: snapshot.revision },
          ...(block.contextHash
            ? {
                stableRef: {
                  headingPath: block.headingPath ? [...block.headingPath] : undefined,
                  occurrence: block.occurrence,
                  contextHash: block.contextHash,
                },
              }
            : {}),
          ...(offset !== undefined ? { position: { offset } } : {}),
          searchText: search,
        }
        return {
          label: `Block #${block.blockIndex}`,
          before: clipSnippet(block.text),
          after: clipSnippet(afterText),
          target,
        }
      })
      if (virtualWord) {
        virtualWord.value = step.nextState
      }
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
    const canApply = fallbackText.includes(search) || blocks.length === 0
    if (canApply && virtualWord) {
      virtualWord.value = step.nextState
    }
    return {
      ...base,
      canApply,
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
      const block = blocks.find((b) => b.blockIndex === Math.floor(command.afterBlock!))
      offset = block && typeof block.nodePos === 'number' && typeof block.nodeSize === 'number'
        ? block.nodePos + block.nodeSize
        : undefined
    } else if (command.beforeBlock !== undefined) {
      locationLabel = `Before Block #${command.beforeBlock}`
      const block = blocks.find((b) => b.blockIndex === Math.floor(command.beforeBlock!))
      offset = block && typeof block.nodePos === 'number' ? block.nodePos : undefined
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
    if (virtualWord) {
      virtualWord.value = step.nextState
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
    const idx = typeof command.blockIndex === 'number' && Number.isFinite(command.blockIndex)
      ? Math.floor(command.blockIndex)
      : undefined
    const block = idx !== undefined ? blocks.find((b) => b.blockIndex === idx) : undefined
    const label = command.blockIndex !== undefined ? `Block #${command.blockIndex}` : 'Block'
    const target: DocumentLocateTarget = {
      filePath: snapshot.filePath ?? undefined,
      engine: 'superdoc',
      blockIndex: command.blockIndex,
      docVersion: { filePath: snapshot.filePath ?? undefined, revision: snapshot.revision },
      ...(block?.contextHash
        ? {
            stableRef: {
              headingPath: block.headingPath ? [...block.headingPath] : undefined,
              occurrence: block.occurrence,
              contextHash: block.contextHash,
            },
          }
        : {}),
      ...(block && typeof block.contentFrom === 'number' ? { position: { offset: block.contentFrom } } : {}),
    }
    const canApply = Boolean(block) || blocks.length === 0
    if (canApply && virtualWord) {
      virtualWord.value = step.nextState
    }
    return {
      ...base,
      canApply,
      locationLabel: label,
      summary: `Delete ${label}`,
      hunks: [{ label, before: clipSnippet(block?.text ?? ''), after: '', target }],
      target,
    }
  }

  if (command.action === 'formatText') {
    const block = command.blockIndex !== undefined
      ? blocks.find((b) => b.blockIndex === Math.floor(command.blockIndex!))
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
      docVersion: { filePath: snapshot.filePath ?? undefined, revision: snapshot.revision },
      ...(block?.contextHash
        ? {
            stableRef: {
              headingPath: block.headingPath ? [...block.headingPath] : undefined,
              occurrence: block.occurrence,
              contextHash: block.contextHash,
            },
          }
        : {}),
      ...(block && typeof block.contentFrom === 'number' ? { position: { offset: block.contentFrom } } : {}),
      ...(command.search ? { searchText: command.search } : {}),
    }
    if (virtualWord) {
      virtualWord.value = step.nextState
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
      ? (tableBlocks.find((t) => t.tableIndex === Math.floor(command.tableIndex!)) ?? tableBlocks[Math.max(0, Math.floor(command.tableIndex!) - 1)])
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
      docVersion: { filePath: snapshot.filePath ?? undefined, revision: snapshot.revision },
      ...(table
        ? {
            blockIndex: table.blockIndex,
            stableRef: {
              tableIndex: table.tableIndex,
              headingPath: table.headingPath ? [...table.headingPath] : undefined,
              contextHash: table.contextHash,
            },
            ...(typeof table.contentFrom === 'number' ? { position: { offset: table.contentFrom } } : {}),
          }
        : {}),
    }
    if (virtualWord) {
      virtualWord.value = step.nextState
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

function stripMuPdfSearchHeader(extracted: string): string {
  if (!extracted.startsWith('[PDF Search "')) {
    return extracted
  }
  const newlineIdx = extracted.indexOf('\n')
  if (newlineIdx < 0) {
    return ''
  }
  return extracted.slice(newlineIdx + 1).replace(/^\r?\n+/, '')
}

function previewErrorMessage(cause: unknown): string {
  if (cause instanceof Error && cause.message) {
    return cause.message
  }
  return String(cause)
}

async function previewPdfCommand(
  snapshot: DocumentPreviewSnapshot,
  command: AgentEditCommand,
  pdfBatchContext?: VirtualPreviewContext['pdf'],
): Promise<DocumentOperationPreview> {
  const base: Pick<DocumentOperationPreview, 'action' | 'filePath' | 'engine' | 'baseRevision'> = {
    action: command.action,
    filePath: snapshot.filePath,
    engine: 'pdf',
    baseRevision: snapshot.revision,
  }
  if (!snapshot.pdfAdapter) {
    return {
      ...base,
      canApply: false,
      locationLabel: '',
      summary: 'PDF editor not ready',
      hunks: [],
      error: 'PDF editor not ready',
    }
  }
  if (typeof snapshot.pdfAdapter.isReady === 'function' && !snapshot.pdfAdapter.isReady()) {
    return {
      ...base,
      canApply: false,
      locationLabel: '',
      summary: 'PDF editor not ready',
      hunks: [],
      error: 'PDF editor not ready',
    }
  }
  if (typeof snapshot.pdfAdapter.canEdit === 'function' && !snapshot.pdfAdapter.canEdit()) {
    const error = 'This PDF is read-only and does not permit edits.'
    return { ...base, canApply: false, locationLabel: '', summary: error, hunks: [], error }
  }

  let virtualState = pdfBatchContext?.virtualState
  if (!virtualState && !pdfBatchContext && typeof snapshot.pdfAdapter.captureVirtualSnapshot === 'function') {
    try {
      const pdfSnapshot = await snapshot.pdfAdapter.captureVirtualSnapshot()
      virtualState = createVirtualPdfDocument(pdfSnapshot)
    } catch (cause) {
      const error = previewErrorMessage(cause)
      return { ...base, canApply: false, locationLabel: '', summary: error, hunks: [], error }
    }
  }

  if (virtualState) {
    const step = stepVirtualPdfBatch(virtualState, command)
    if (!step.ok) {
      return {
        ...base,
        canApply: false,
        locationLabel: '',
        summary: step.error,
        hunks: [],
        error: step.error,
      }
    }
    if (pdfBatchContext) {
      pdfBatchContext.virtualState = step.nextState
    }

    if (command.action === 'replaceText') {
      const search = command.search ?? ''
      const replace = command.replace ?? ''
      const label = `Page ${step.page}`
      const target: DocumentLocateTarget = {
        filePath: snapshot.filePath ?? undefined,
        engine: 'pdf',
        position: { page: step.page },
        searchText: search,
        blockIndex: step.blockIndex,
      }
      const hunks: DocumentDiffHunk[] = step.hunks.map((hunk) => ({
        label: `Page ${hunk.page}`,
        before: clipSnippet(hunk.before),
        after: clipSnippet(hunk.after),
        target: {
          filePath: snapshot.filePath ?? undefined,
          engine: 'pdf',
          position: { page: hunk.page },
          searchText: search,
          blockIndex: hunk.blockIndex,
        },
      }))
      return {
        ...base,
        canApply: true,
        locationLabel: label,
        summary: `${label}: "${clipSnippet(search, 30)}" -> "${clipSnippet(replace, 30)}"`,
        hunks,
        target,
      }
    }

    if (command.action === 'insertText' || command.action === 'appendParagraph') {
      const text = (command.text ?? '').trim()
      let position: 'cursor' | 'start' | 'end' = 'cursor'
      if (command.action === 'appendParagraph') {
        position = 'end'
      } else if (command.position) {
        position = command.position
      }
      let label = `Page ${step.page}`
      if (position === 'start') {
        label = 'Page 1 (start)'
      } else if (position === 'end') {
        label = `Page ${step.page} (end)`
      }
      const target: DocumentLocateTarget = {
        filePath: snapshot.filePath ?? undefined,
        engine: 'pdf',
        position: { page: step.page },
        blockIndex: step.blockIndex,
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
    const bodyText = stripMuPdfSearchHeader(extracted)
    const pageMatches = [...bodyText.matchAll(/(?:---\s*Page\s+(\d+)(?:\s*\/\s*\d+)?\s*---|\[Page\s+(\d+)\])/gi)]
    const matches = findPdfTextMatches(bodyText, search)
    if (matches.length === 0) {
      return {
        ...base,
        canApply: false,
        locationLabel: '',
        summary: 'MATCH_NOT_FOUND',
        hunks: [],
        error: 'MATCH_NOT_FOUND',
      }
    }
    const firstMatch = matches[0]
    let matchedPage = 1
    for (const m of pageMatches) {
      if ((m.index ?? 0) <= firstMatch.start) {
        const parsedPage = Number.parseInt(m[1] ?? m[2] ?? '1', 10)
        if (Number.isFinite(parsedPage) && parsedPage > 0) {
          matchedPage = parsedPage
        }
      }
    }
    const beforeSnippet = extractLineContext(bodyText, firstMatch.start, firstMatch.end)
    const snippetMatches = findPdfTextMatches(beforeSnippet, search)
    let afterSnippet = replace
    if (snippetMatches.length > 0) {
      const selectedSnippetRanges = command.all ? snippetMatches : [snippetMatches[0]]
      afterSnippet = applyTextRanges(beforeSnippet, selectedSnippetRanges, replace)
    }
    const label = `Page ${matchedPage}`
    const target: DocumentLocateTarget = {
      filePath: snapshot.filePath ?? undefined,
      engine: 'pdf',
      position: { page: matchedPage },
      searchText: search,
    }
    let hunkLabel = label
    if (pdfBatchContext) {
      const record: PdfBatchStepRecord = {
        stepNumber: pdfBatchContext.stepNumber,
        action: command.action,
        page: matchedPage,
        search,
        replace,
      }
      const deps = detectPdfBatchDependencies(pdfBatchContext.priorSteps, record, true)
      if (deps.length > 0) {
        const depList = deps.map((d) => `#${d}`).join(', ')
        hunkLabel = `${label} (depends on ${depList})`
        pdfBatchContext.warnings.push(
          `Step #${pdfBatchContext.stepNumber} (${label}) depends on earlier PDF step ${depList}; preview diff reflects initial snapshot because PDF layout is not virtually simulated.`,
        )
      }
      pdfBatchContext.priorSteps.push(record)
    }
    return {
      ...base,
      canApply: true,
      locationLabel: label,
      summary: `${label}: "${clipSnippet(search, 30)}" -> "${clipSnippet(replace, 30)}"`,
      hunks: [{ label: hunkLabel, before: clipSnippet(beforeSnippet), after: clipSnippet(afterSnippet), target }],
      target,
    }
  }

  if (command.action === 'insertText' || command.action === 'appendParagraph') {
    const text = (command.text ?? '').trim()
    if (!text) {
      return { ...base, canApply: false, locationLabel: '', summary: 'Empty text', hunks: [], error: 'Empty text' }
    }
    let position: 'cursor' | 'start' | 'end' = 'cursor'
    if (command.action === 'appendParagraph') {
      position = 'end'
    } else if (command.position) {
      position = command.position
    }
    const page = position === 'start' ? 1 : (command.endPage ?? command.startPage ?? 1)
    let label = `Page ${page}`
    if (position === 'start') {
      label = 'Page 1 (start)'
    } else if (position === 'end') {
      label = 'End of PDF'
    }
    const target: DocumentLocateTarget = {
      filePath: snapshot.filePath ?? undefined,
      engine: 'pdf',
      position: { page },
    }
    let hunkLabel = label
    if (pdfBatchContext) {
      const record: PdfBatchStepRecord = {
        stepNumber: pdfBatchContext.stepNumber,
        action: command.action,
        page,
        text,
        position,
      }
      const deps = detectPdfBatchDependencies(pdfBatchContext.priorSteps, record, true)
      if (deps.length > 0) {
        const depList = deps.map((d) => `#${d}`).join(', ')
        hunkLabel = `${label} (depends on ${depList})`
        pdfBatchContext.warnings.push(
          `Step #${pdfBatchContext.stepNumber} (${label}) depends on earlier PDF step ${depList}; preview diff reflects initial snapshot because PDF layout is not virtually simulated.`,
        )
      }
      pdfBatchContext.priorSteps.push(record)
    }
    return {
      ...base,
      canApply: true,
      locationLabel: label,
      summary: clipSnippet(text, 60),
      hunks: [{ label: hunkLabel, before: '', after: clipSnippet(text), target }],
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
  if (command.action === 'readDocument' || command.action === 'locateDocument') {
    return {
      canApply: true,
      action: command.action,
      filePath: snapshot.filePath,
      engine: snapshot.engine,
      baseRevision: snapshot.revision,
      locationLabel: '',
      summary: command.action === 'locateDocument' ? 'Locate in document' : 'Read document',
      hunks: [],
    }
  }
  if (snapshot.kind === 'presentation' && !snapshot.presentationAdapter?.isEditable()) {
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
    let initialPdfVirtualState: VirtualPdfDocument | undefined
    if (
      snapshot.kind === 'pdf'
      && snapshot.pdfAdapter
      && typeof snapshot.pdfAdapter.captureVirtualSnapshot === 'function'
    ) {
      const isReady = typeof snapshot.pdfAdapter.isReady !== 'function' || snapshot.pdfAdapter.isReady()
      const canEdit = typeof snapshot.pdfAdapter.canEdit !== 'function' || snapshot.pdfAdapter.canEdit()
      if (isReady && canEdit) {
        try {
          const pdfSnapshot = await snapshot.pdfAdapter.captureVirtualSnapshot()
          initialPdfVirtualState = createVirtualPdfDocument(pdfSnapshot)
        } catch (cause) {
          const error = previewErrorMessage(cause)
          return {
            canApply: false,
            action: 'batchEdits',
            filePath: snapshot.filePath,
            engine: snapshot.engine,
            baseRevision: snapshot.revision,
            locationLabel: '',
            summary: error,
            hunks: [],
            error,
          }
        }
      }
    }
    const virtualCtx: VirtualPreviewContext = {
      text: snapshot.kind === 'text'
        ? { value: snapshot.codeEditor ? snapshot.codeEditor.getValue() : snapshot.plainText }
        : undefined,
      word: snapshot.kind === 'word'
        ? { value: createVirtualWordBlocks(snapshot.superdoc?.activeEditor) }
        : undefined,
      excel: snapshot.kind === 'excel'
        ? { value: createVirtualExcelSheetOverlay() }
        : undefined,
      pdf: snapshot.kind === 'pdf'
        ? {
            virtualState: initialPdfVirtualState,
            priorSteps: [],
            stepNumber: 0,
            warnings: [],
          }
        : undefined,
      presentation: snapshot.kind === 'presentation' && snapshot.presentationAdapter?.isEditable()
        ? createVirtualPresentationState(snapshot.presentationAdapter.getSlideCount())
        : undefined,
    }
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
      if (virtualCtx.pdf) {
        virtualCtx.pdf.stepNumber = i + 1
      }
      const subPreview = await previewSingleCommand(snapshot, sub, virtualCtx)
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
          ...(virtualCtx.pdf && virtualCtx.pdf.warnings.length > 0 ? { warnings: [...virtualCtx.pdf.warnings] } : {}),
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
    const warnings = virtualCtx.pdf && virtualCtx.pdf.warnings.length > 0
      ? [...virtualCtx.pdf.warnings]
      : undefined
    return {
      canApply: true,
      action: 'batchEdits',
      filePath: snapshot.filePath,
      engine: snapshot.engine,
      baseRevision: snapshot.revision,
      locationLabel: firstLocation || `${items.length} edits`,
      summary: warnings
        ? `${items.length} edits (${warnings.length} chained dependency ${warnings.length === 1 ? 'warning' : 'warnings'})`
        : `${items.length} edits`,
      hunks,
      target: firstTarget,
      ...(warnings ? { warnings } : {}),
    }
  }

  return previewSingleCommand(snapshot, command)
}

async function previewSingleCommand(
  snapshot: DocumentPreviewSnapshot,
  command: AgentEditCommand,
  virtualCtx?: VirtualPreviewContext,
): Promise<DocumentOperationPreview> {
  if (snapshot.kind === 'excel') return previewExcelCommand(snapshot, command, virtualCtx?.excel)
  if (snapshot.kind === 'word') return previewWordCommand(snapshot, command, virtualCtx?.word)
  if (snapshot.kind === 'pdf') return previewPdfCommand(snapshot, command, virtualCtx?.pdf)
  if (snapshot.kind === 'presentation') return previewPresentationCommand(snapshot, command, virtualCtx?.presentation)
  return previewTextOrCodeCommand(snapshot, command, virtualCtx?.text)
}
