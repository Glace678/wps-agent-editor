import type { WorkbookInstance } from '@fortune-sheet/react'
import type { SuperDocInstance } from '@superdoc-dev/react'
import type {
  AgentEditCommand,
  DocumentEditDiffItem,
  DocumentEditPreview,
  DocumentEditResult,
  DocumentEngine,
  DocumentEvent,
  DocumentLocateTarget,
  DocumentOperationResult,
  DocumentPosition,
  DocumentPreviewResult,
  DocumentRange,
  PdfDocumentBridgeAdapter,
  PdfReplaceTextOptions,
} from '@/types/document'
import { LiveOperationQueue } from './live-operation-queue'
import { registerCacheEvictionParticipant } from '@/lib/cache-lifecycle'
import { errorMessage } from '@/platform/app-error'
import { isSamePath } from '@/lib/path'
import { readFileBuffer } from '../utils/file-io'
import {
  beginWordBatchTracking,
  deleteWordBlockEnhanced,
  editWordTableEnhanced,
  endWordBatchTracking,
  formatWordTextEnhanced,
  insertWordContentEnhanced,
  readWordDocument,
  replaceWordTextEnhanced,
  rollbackWordBatch,
  validateWordBatchCommand,
  type WordBatchRollbackTracker,
} from './word-document-ops'
import {
  captureExcelCommandRollbackEntries,
  formatA1Ref,
  parseA1Ref,
  readExcelDocument,
  rollbackExcelCellWrites,
  setExcelCellsBatch,
  setExcelCellValue,
  validateExcelBatchCommand,
  type ExcelCellRollbackEntry,
} from './excel-document-ops'

export type { DocumentEditResult, PdfDocumentBridgeAdapter, PdfReplaceTextOptions }

export type DocKind = 'word' | 'excel' | 'pdf' | 'presentation' | 'text' | 'none'
export type WordEditMenuAction = 'undo' | 'redo' | 'cut' | 'copy' | 'paste' | 'selectAll'
export interface WordEditActionOptions {
  pasteHint?: string
}
export type WordEditActionHandler = (
  action: WordEditMenuAction,
  options?: WordEditActionOptions,
) => boolean
export interface CodeEditorAdapter {
  getValue: () => string
  getPosition: () => { lineNumber: number; column: number } | null
  getLineCount: () => number
  getLineMaxColumn: (lineNumber: number) => number
  executeEdits: (source: string, edits: Array<{
    range: { startLineNumber: number; startColumn: number; endLineNumber: number; endColumn: number }
    text: string
  }>) => void
  setPosition: (position: { lineNumber: number; column: number }) => void
  revealPositionInCenter: (position: { lineNumber: number; column: number }) => void
}

interface BridgeState {
  kind: DocKind
  filePath: string | null
  superdoc: SuperDocInstance | null
  workbook: WorkbookInstance | null
  codeEditor: CodeEditorAdapter | null
  pdfAdapter: PdfDocumentBridgeAdapter | null
  pdfText: string
  presentationText: string
  plainText: string
  revision: number
}

type PlainTextListener = (text: string) => void
type DocumentEventListener = (event: DocumentEvent) => void
type IdentityResetListener = () => void

const state: BridgeState = {
  kind: 'none',
  filePath: null,
  superdoc: null,
  workbook: null,
  codeEditor: null,
  pdfAdapter: null,
  pdfText: '',
  presentationText: '',
  plainText: '',
  revision: 0,
}

const plainTextListeners = new Set<PlainTextListener>()
const documentEventListeners = new Set<DocumentEventListener>()
const identityResetListeners = new Set<IdentityResetListener>()
const operationQueue = new LiveOperationQueue()
let wordEditHandler: WordEditActionHandler | null = null

registerCacheEvictionParticipant({
  id: 'agentDocumentBridgeOperationQueue',
  evictIdle: (maxAgeMs, now) => operationQueue.evictIdle(maxAgeMs, now),
  clear: () => operationQueue.clear(),
})

function notifyIdentityResetListeners(): void {
  for (const listener of identityResetListeners) {
    try {
      listener()
    } catch (error) {
      console.error('[DocumentBridge] Identity-reset listener failed:', error)
    }
  }
}
// Run targets outlive the editor adapter. Closing or switching the editor is
// not permission to bind a running conversation to a different document.
interface RunTarget {
  filePath: string | null
  generation: number | null
}
const runTargets = new Map<string, RunTarget>()
const runRevisions = new Map<string, number>()
let documentGeneration = 0

function changeIdentity(kind: DocKind, filePath: string | null): void {
  const samePath = state.filePath === filePath
    || (state.filePath !== null && filePath !== null && isSamePath(state.filePath, filePath))
  if (state.kind === kind && samePath) return
  documentGeneration += 1
  operationQueue.clear()
  runRevisions.clear()
  suppressUserRevision = false
  suppressPlainTextNotifications = false
  plainTextNotificationPending = false
  state.revision = 0
  pendingAgentEcho = false
  if (pendingEchoTimer !== null) clearTimeout(pendingEchoTimer)
  pendingEchoTimer = null
  notifyIdentityResetListeners()
}
let suppressUserRevision = false
let suppressPlainTextNotifications = false
let plainTextNotificationPending = false
let plainTextLocator: ((target: DocumentLocateTarget) => boolean) | null = null
// One-shot absorption of the async editor update that the agent's own mutation
// provokes. A fixed wall-clock grace window would also swallow genuine user
// edits typed shortly after an agent edit, so instead we absorb exactly one echo
// and clear the flag (via a short safety timer) when no echo ever arrives.
let pendingAgentEcho = false
let pendingEchoTimer: ReturnType<typeof setTimeout> | null = null
const AGENT_ECHO_TIMEOUT_MS = 150

function notifyPlainTextListeners(): void {
  if (suppressPlainTextNotifications) {
    plainTextNotificationPending = true
    return
  }
  for (const listener of plainTextListeners) {
    try {
      listener(state.plainText)
    } catch (error) {
      console.error('[DocumentBridge] Plain-text listener failed:', error)
    }
  }
}

function emitDocumentEvent(
  type: DocumentEvent['type'],
  command: AgentEditCommand,
  extra: Partial<DocumentEvent> = {},
): DocumentEvent {
  const event: DocumentEvent = {
    eventId: crypto.randomUUID(),
    type,
    timestamp: Date.now(),
    operationId: command.operationId,
    runId: command.runId,
    agentId: command.agentId,
    agentName: command.agentName,
    documentId: state.filePath ?? undefined,
    engine: engineForKind(state.kind),
    revision: state.revision,
    baseRevision: command.baseRevision,
    text: command.text ?? command.replace,
    ...extra,
  }
  for (const listener of documentEventListeners) {
    try {
      listener(event)
    } catch (error) {
      console.error('[DocumentBridge] Document event listener failed:', error)
    }
  }
  return event
}

function engineForKind(kind: DocKind): DocumentEngine | undefined {
  if (kind === 'text' && state.codeEditor) return 'monaco'
  if (kind === 'word') return 'superdoc'
  if (kind === 'excel') return 'excel'
  if (kind === 'pdf') return 'pdf'
  if (kind === 'text') return 'text'
  return undefined
}

function excelPositionFromTarget(
  target: { sheet?: unknown; row?: unknown; col?: unknown; ref?: unknown },
  fallbackSheet?: string,
): DocumentPosition | undefined {
  const parsed = typeof target.ref === 'string' ? parseA1Ref(target.ref) : null
  const sheet = parsed?.sheet
    ?? (typeof target.sheet === 'string' && target.sheet.trim().length > 0 ? target.sheet.trim() : undefined)
    ?? (typeof fallbackSheet === 'string' && fallbackSheet.trim().length > 0 ? fallbackSheet.trim() : undefined)
  const row = parsed?.row
    ?? (typeof target.row === 'number' && Number.isInteger(target.row) && target.row >= 0 ? target.row : undefined)
  const col = parsed?.col
    ?? (typeof target.col === 'number' && Number.isInteger(target.col) && target.col >= 0 ? target.col : undefined)
  const ref = parsed?.ref
    ?? (row !== undefined && col !== undefined ? formatA1Ref(row, col) : undefined)
  if (sheet === undefined && row === undefined && col === undefined && ref === undefined) {
    return undefined
  }
  return {
    ...(sheet !== undefined ? { sheet } : {}),
    ...(row !== undefined ? { row } : {}),
    ...(col !== undefined ? { col } : {}),
    ...(ref !== undefined ? { ref } : {}),
  }
}

function positionForCommand(command: AgentEditCommand): DocumentPosition | undefined {
  if (command.action === 'readDocument') return undefined
  if (typeof command.line === 'number' && typeof command.column === 'number') {
    return { line: command.line, column: command.column }
  }
  if (command.action === 'setCellValue') {
    return excelPositionFromTarget(command)
  }
  if (command.action === 'setCells' && Array.isArray(command.cells) && command.cells.length > 0) {
    return excelPositionFromTarget(command.cells[0], command.sheet)
  }
  return undefined
}

function positionFromResult(result: Record<string, unknown>): DocumentPosition | undefined {
  if (typeof result.offset === 'number' && Number.isFinite(result.offset)) {
    return { offset: result.offset }
  }
  const directExcel = excelPositionFromTarget(result)
  if (directExcel) return directExcel
  if (Array.isArray(result.updated) && result.updated.length > 0) {
    const first = result.updated[0]
    if (first && typeof first === 'object') {
      const updatedExcel = excelPositionFromTarget(first as Record<string, unknown>)
      if (updatedExcel) return updatedExcel
    }
  }
  if (typeof result.page === 'number' && Number.isFinite(result.page)) {
    return { page: result.page }
  }
  if (
    Array.isArray(result.updatedPages)
    && typeof result.updatedPages[0] === 'number'
    && Number.isFinite(result.updatedPages[0])
  ) {
    return { page: result.updatedPages[0] }
  }
  if (Array.isArray(result.results)) {
    for (let i = result.results.length - 1; i >= 0; i--) {
      const entry = result.results[i]
      if (entry && typeof entry === 'object') {
        const subPos = positionFromResult(entry as Record<string, unknown>)
        if (subPos) return subPos
      }
    }
  }
  return undefined
}

function rangeFromResult(result: Record<string, unknown>): DocumentRange | undefined {
  if (Array.isArray(result.updated) && result.updated.length > 1) {
    const first = result.updated[0]
    if (!first || typeof first !== 'object') return undefined
    const anchor = excelPositionFromTarget(first as Record<string, unknown>)
    if (!anchor || anchor.row === undefined || anchor.col === undefined) return undefined
    const targetSheet = anchor.sheet
    let minRow = anchor.row
    let maxRow = anchor.row
    let minCol = anchor.col
    let maxCol = anchor.col
    for (let i = 1; i < result.updated.length; i++) {
      const item = result.updated[i]
      if (!item || typeof item !== 'object') continue
      const pos = excelPositionFromTarget(item as Record<string, unknown>)
      if (!pos || pos.row === undefined || pos.col === undefined) continue
      if (targetSheet !== undefined && pos.sheet !== undefined && pos.sheet !== targetSheet) continue
      if (pos.row < minRow) minRow = pos.row
      if (pos.row > maxRow) maxRow = pos.row
      if (pos.col < minCol) minCol = pos.col
      if (pos.col > maxCol) maxCol = pos.col
    }
    if (maxRow > minRow || maxCol > minCol) {
      return {
        start: {
          ...(targetSheet !== undefined ? { sheet: targetSheet } : {}),
          row: minRow,
          col: minCol,
          ref: formatA1Ref(minRow, minCol),
        },
        end: {
          ...(targetSheet !== undefined ? { sheet: targetSheet } : {}),
          row: maxRow,
          col: maxCol,
          ref: formatA1Ref(maxRow, maxCol),
        },
      }
    }
  }
  if (Array.isArray(result.results)) {
    for (let i = result.results.length - 1; i >= 0; i--) {
      const entry = result.results[i]
      if (entry && typeof entry === 'object') {
        const subRange = rangeFromResult(entry as Record<string, unknown>)
        if (subRange) return subRange
      }
    }
  }
  return undefined
}

export const documentBridge = {
  setWord(superdoc: SuperDocInstance | null, filePath: string) {
    changeIdentity('word', filePath)
    state.kind = 'word'
    state.filePath = filePath
    state.superdoc = superdoc
    state.workbook = null
    state.codeEditor = null
    state.pdfAdapter = null
    state.pdfText = ''
    state.presentationText = ''
    state.plainText = ''
  },

  setWordEditHandler(handler: WordEditActionHandler | null) {
    wordEditHandler = handler
  },

  executeWordEditAction(
    action: WordEditMenuAction,
    options?: WordEditActionOptions,
  ): boolean {
    if (state.kind !== 'word' || !wordEditHandler) return false
    return wordEditHandler(action, options)
  },

  setExcel(workbook: WorkbookInstance | null, filePath: string) {
    changeIdentity('excel', filePath)
    state.kind = 'excel'
    state.filePath = filePath
    state.workbook = workbook
    state.superdoc = null
    state.codeEditor = null
    state.pdfAdapter = null
    state.pdfText = ''
    state.presentationText = ''
    state.plainText = ''
    wordEditHandler = null
  },

  setPdf(text: string, filePath: string) {
    const sameDoc = state.kind === 'pdf' && state.filePath !== null && isSamePath(state.filePath, filePath)
    changeIdentity('pdf', filePath)
    state.kind = 'pdf'
    state.filePath = filePath
    state.pdfText = text
    state.presentationText = ''
    state.plainText = ''
    if (!sameDoc) state.pdfAdapter = null
    state.superdoc = null
    state.workbook = null
    state.codeEditor = null
    wordEditHandler = null
  },

  setPresentation(text: string, filePath: string) {
    changeIdentity('presentation', filePath)
    state.kind = 'presentation'
    state.filePath = filePath
    state.presentationText = text
    state.pdfText = ''
    state.plainText = ''
    state.superdoc = null
    state.workbook = null
    state.codeEditor = null
    state.pdfAdapter = null
    wordEditHandler = null
  },

  setPdfAdapter(adapter: PdfDocumentBridgeAdapter | null, filePath?: string | null) {
    if (adapter === null) {
      if (!filePath || (state.filePath !== null && isSamePath(state.filePath, filePath))) {
        state.pdfAdapter = null
      }
      return
    }
    const targetPath = filePath ?? state.filePath
    if (targetPath) {
      const sameDoc = state.kind === 'pdf' && state.filePath !== null && isSamePath(state.filePath, targetPath)
      changeIdentity('pdf', targetPath)
      state.kind = 'pdf'
      state.filePath = targetPath
      if (!sameDoc) state.pdfText = ''
      state.presentationText = ''
      state.plainText = ''
      state.superdoc = null
      state.workbook = null
      state.codeEditor = null
      wordEditHandler = null
    }
    state.pdfAdapter = adapter
  },

  setPlainText(text: string, filePath: string, source: 'user' | 'system' = 'user') {
    const sameDocument = state.kind === 'text' && state.filePath !== null && isSamePath(state.filePath, filePath)
    changeIdentity('text', filePath)
    state.kind = 'text'
    state.filePath = filePath
    state.plainText = text
    state.pdfText = ''
    state.presentationText = ''
    state.superdoc = null
    state.workbook = null
    state.pdfAdapter = null
    wordEditHandler = null
    if (!sameDocument) state.codeEditor = null
    if (sameDocument && source === 'user' && !suppressUserRevision) {
      state.revision += 1
      emitDocumentEvent('revision-changed', { action: 'readDocument' }, {
        revision: state.revision,
        message: 'user-edit',
      })
    }
    notifyPlainTextListeners()
  },

  setCodeEditor(editor: CodeEditorAdapter, filePath: string): void {
    changeIdentity('text', filePath)
    state.kind = 'text'
    state.filePath = filePath
    state.codeEditor = editor
    state.superdoc = null
    state.workbook = null
    state.pdfAdapter = null
    state.pdfText = ''
    state.presentationText = ''
    wordEditHandler = null
    state.plainText = editor.getValue()
    notifyPlainTextListeners()
  },

  subscribePlainText(listener: PlainTextListener): () => void {
    plainTextListeners.add(listener)
    return () => plainTextListeners.delete(listener)
  },

  setPlainTextLocator(locator: ((target: DocumentLocateTarget) => boolean) | null): () => void {
    plainTextLocator = locator
    return () => {
      if (plainTextLocator === locator) {
        plainTextLocator = null
      }
    }
  },

  subscribeDocumentEvents(listener: DocumentEventListener): () => void {
    documentEventListeners.add(listener)
    return () => documentEventListeners.delete(listener)
  },

  subscribeIdentityReset(listener: IdentityResetListener): () => void {
    identityResetListeners.add(listener)
    return () => identityResetListeners.delete(listener)
  },

  getOperationQueueStats() {
    return operationQueue.getSettledStats()
  },

  clear() {
    const wasNone = state.kind === 'none' && state.filePath === null
    changeIdentity('none', null)
    if (wasNone) {
      operationQueue.clear()
      notifyIdentityResetListeners()
    }
    state.kind = 'none'
    state.filePath = null
    state.superdoc = null
    state.workbook = null
    state.codeEditor = null
    state.pdfAdapter = null
    state.pdfText = ''
    state.presentationText = ''
    state.plainText = ''
    wordEditHandler = null
  },

  isAgentMutating(): boolean {
    return suppressUserRevision
  },

  beginRun(runId: string, filePath: string | null): void {
    const mountedSameFile = Boolean(
      filePath !== null && state.filePath !== null && isSamePath(state.filePath, filePath),
    )
    runTargets.set(runId, {
      filePath,
      generation: mountedSameFile ? documentGeneration : null,
    })
    if (mountedSameFile) {
      runRevisions.set(runId, state.revision)
    } else {
      runRevisions.delete(runId)
    }
  },

  endRun(runId: string): void {
    // A queued callback must not resurrect an already settled run.
    operationQueue.cancelRun(runId)
    runTargets.delete(runId)
    runRevisions.delete(runId)
  },

  getState() {
    return { ...state }
  },

  async preview(
    command: AgentEditCommand,
    isSelected: (path: string) => boolean = () => true,
  ): Promise<DocumentPreviewResult> {
    const operationId = command.operationId ?? crypto.randomUUID()
    const operation = { ...command, operationId }
    const runId = operation.runId
    const boundTarget = runId && runTargets.has(runId) ? runTargets.get(runId) : undefined
    if (
      boundTarget
      && boundTarget.generation === null
      && boundTarget.filePath !== null
      && state.filePath !== null
      && isSamePath(boundTarget.filePath, state.filePath)
    ) {
      boundTarget.generation = documentGeneration
    }
    const expectedGen = boundTarget ? boundTarget.generation : documentGeneration
    const target = boundTarget ? boundTarget.filePath : state.filePath
    const isCurrent = expectedGen !== null
      && expectedGen === documentGeneration
      && Boolean(target && state.filePath && isSamePath(target, state.filePath) && isSelected(target))
    if (!isCurrent) {
      return { ok: false, stale: true, operationId, error: 'STALE_DOCUMENT_TARGET' }
    }
    const expectedRevision = operation.baseRevision !== undefined
      ? operation.baseRevision
      : (operation.runId ? runRevisions.get(operation.runId) : undefined)
    if (expectedRevision !== undefined && expectedRevision !== state.revision) {
      return {
        ok: false,
        conflict: true,
        operationId,
        revision: state.revision,
        error: `Document revision conflict: expected ${expectedRevision}, current ${state.revision}`,
      }
    }
    if (state.kind === 'presentation' && operation.action !== 'readDocument') {
      return { ok: false, operationId, error: 'READ_ONLY_PRESENTATION' }
    }
    return buildCommandPreview(operation, documentGeneration)
  },

  locate(target?: DocumentLocateTarget): boolean {
    if (!target) return false
    try {
      if (target.kind === 'text') {
        if (state.codeEditor) {
          if (typeof target.line === 'number' && typeof target.column === 'number') {
            const pos = { lineNumber: Math.max(1, target.line), column: Math.max(1, target.column) }
            state.codeEditor.setPosition(pos)
            state.codeEditor.revealPositionInCenter(pos)
            return true
          }
          if (target.search) {
            const val = state.codeEditor.getValue()
            const idx = val.indexOf(target.search)
            if (idx >= 0) {
              const pos = offsetToCodePosition(val, idx)
              state.codeEditor.setPosition(pos)
              state.codeEditor.revealPositionInCenter(pos)
              return true
            }
          }
          return false
        }
        if (plainTextLocator) {
          return plainTextLocator(target)
        }
        if (state.kind === 'text') {
          if (typeof target.line === 'number') {
            const line = Math.max(1, Math.floor(target.line))
            const column = typeof target.column === 'number' ? Math.max(1, Math.floor(target.column)) : 1
            const lines = state.plainText.split('\n')
            const clampedLine = Math.min(line, Math.max(1, lines.length))
            let offset = 0
            for (let i = 0; i < clampedLine - 1; i += 1) {
              offset += lines[i]!.length + 1
            }
            offset = Math.min(
              state.plainText.length,
              offset + Math.min(column - 1, lines[clampedLine - 1]?.length ?? 0),
            )
            emitDocumentEvent('cursor-moved', { action: 'readDocument' }, {
              engine: 'text',
              position: { line: clampedLine, column, offset },
            })
            return true
          }
          if (target.search) {
            const idx = state.plainText.indexOf(target.search)
            if (idx >= 0) {
              const pos = offsetToCodePosition(state.plainText, idx)
              emitDocumentEvent('cursor-moved', { action: 'readDocument' }, {
                engine: 'text',
                position: { line: pos.lineNumber, column: pos.column, offset: idx },
              })
              return true
            }
          }
        }
        return false
      }
      if (target.kind === 'pdf' && state.pdfAdapter) {
        if (typeof state.pdfAdapter.locate === 'function') {
          const located = state.pdfAdapter.locate(target)
          if (located && typeof target.page === 'number' && Number.isFinite(target.page)) {
            emitDocumentEvent('cursor-moved', { action: 'readDocument' }, {
              engine: 'pdf',
              position: { page: Math.max(1, Math.floor(target.page)) },
            })
          }
          return located
        }
        if (typeof target.page === 'number' && Number.isFinite(target.page) && target.page >= 1) {
          emitDocumentEvent('cursor-moved', { action: 'readDocument' }, {
            engine: 'pdf',
            position: { page: Math.floor(target.page) },
          })
          return true
        }
        return false
      }
      if (target.kind === 'word' && state.superdoc?.activeEditor) {
        const editor = state.superdoc.activeEditor as any
        if (typeof editor.commands?.focus === 'function') {
          editor.commands.focus()
        }
        if (target.search && editor.state?.doc?.descendants) {
          let foundPos: number | null = null
          editor.state.doc.descendants((node: any, pos: number) => {
            if (foundPos !== null) return false
            if (node?.isText && typeof node.text === 'string') {
              const offset = node.text.indexOf(target.search!)
              if (offset >= 0) {
                foundPos = pos + offset
                return false
              }
            }
            return true
          })
          if (foundPos !== null && typeof editor.commands?.setTextSelection === 'function') {
            editor.commands.setTextSelection({ from: foundPos, to: foundPos + target.search.length })
          }
        }
        return true
      }
      if (target.kind === 'excel' && state.workbook) {
        const wb = state.workbook as any
        if (target.sheet && typeof wb.activateSheet === 'function' && typeof wb.getAllSheets === 'function') {
          const sheets = wb.getAllSheets()
          const matched = Array.isArray(sheets)
            ? sheets.find((s: any) => String(s?.name ?? '').toLowerCase() === target.sheet!.toLowerCase())
            : undefined
          if (matched?.id) wb.activateSheet({ id: matched.id })
        }
        if (typeof target.row === 'number' && typeof target.col === 'number' && typeof wb.setSelection === 'function') {
          wb.setSelection([{ row: [target.row, target.row], column: [target.col, target.col] }])
        }
        return true
      }
      return false
    } catch {
      return false
    }
  },

  async execute(
    command: AgentEditCommand,
    isSelected: (path: string) => boolean = () => true,
  ): Promise<DocumentOperationResult | unknown> {
    const operationId = command.operationId ?? crypto.randomUUID()
    const operation = { ...command, operationId }
    const runId = operation.runId
    const hasRunId = typeof runId === 'string' && runId.trim().length > 0
    const boundTarget = hasRunId && runTargets.has(runId) ? runTargets.get(runId) : undefined
    const stale = () => ({ success: false, stale: true, operationId, error: 'STALE_DOCUMENT_TARGET' })
    if (hasRunId && !boundTarget && !operationQueue.isCancelled(runId)) {
      return stale()
    }
    const latchBoundGeneration = () => {
      if (
        boundTarget
        && boundTarget.generation === null
        && boundTarget.filePath !== null
        && state.filePath !== null
        && isSamePath(boundTarget.filePath, state.filePath)
      ) {
        boundTarget.generation = documentGeneration
      }
    }
    latchBoundGeneration()
    const generation = boundTarget ? (boundTarget.generation ?? documentGeneration) : documentGeneration
    const target = boundTarget ? boundTarget.filePath : state.filePath
    const stillCurrent = () => {
      if (hasRunId && !boundTarget) return false
      latchBoundGeneration()
      const expectedGen = operation.expectedGeneration ?? (boundTarget ? boundTarget.generation : generation)
      return expectedGen !== null
        && expectedGen === documentGeneration
        && Boolean(target && state.filePath && isSamePath(target, state.filePath) && isSelected(target))
    }
    return operationQueue.enqueue(
      { operationId, runId: command.runId },
      async () => {
        if (!stillCurrent()) return stale()
        const runRev = operation.runId ? runRevisions.get(operation.runId) : undefined
        const expectedRevision = operation.baseRevision !== undefined ? operation.baseRevision : runRev
        if (
          operation.action !== 'readDocument'
          && (
            (expectedRevision !== undefined && expectedRevision !== state.revision)
            || (runRev !== undefined && runRev !== state.revision)
          )
        ) {
          const expected = expectedRevision !== undefined && expectedRevision !== state.revision
            ? expectedRevision
            : runRev!
          const message = `Document revision conflict: expected ${expected}, current ${state.revision}`
          emitDocumentEvent('conflict', operation, {
            baseRevision: expected,
            message,
          })
          return { success: false, conflict: true, operationId, revision: state.revision, error: message }
        }
        if (operation.runId && !runRevisions.has(operation.runId)) {
          runRevisions.set(operation.runId, state.revision)
        }
        emitDocumentEvent('operation-prepared', operation, {
          baseRevision: state.revision,
          position: positionForCommand(operation),
        })
        let appliedMutation = false
        try {
          // A listener can switch tabs synchronously while handling preparation.
          if (!stillCurrent()) return stale()
          suppressUserRevision = operation.action !== 'readDocument'
          const result = await executeVisibleCommand(operation)
          if (!stillCurrent()) return stale()
          const normalized = (result && typeof result === 'object')
            ? result as DocumentOperationResult
            : { success: true, result } as DocumentOperationResult
          if (!normalized.success) {
            // A partially failed batch (e.g. Edit #1 mutated, Edit #2 missed) still
            // changed the document: advance revision, sync runRevisions, and arm echo
            // absorption so a delayed editor update cannot trigger a false conflict.
            if (operation.action !== 'readDocument' && normalized.changed === true) {
              appliedMutation = true
              state.revision += 1
              emitDocumentEvent('revision-changed', operation, { revision: state.revision })
              if (operation.runId && !operationQueue.isCancelled(operation.runId)) {
                runRevisions.set(operation.runId, state.revision)
              }
            }
            emitDocumentEvent('operation-rejected', operation, { message: normalized.error })
            return { ...normalized, operationId, revision: state.revision }
          }
          appliedMutation = operation.action !== 'readDocument' && normalized.changed !== false
          if (appliedMutation) state.revision += 1
          const appliedPosition = appliedMutation
            ? (positionFromResult(normalized) ?? positionForCommand(operation))
            : undefined
          const appliedRange = appliedMutation ? rangeFromResult(normalized) : undefined
          emitDocumentEvent('operation-applied', operation, {
            revision: state.revision,
            position: appliedPosition,
            ...(appliedRange ? { range: appliedRange } : {}),
          })
          if (appliedMutation) emitDocumentEvent('revision-changed', operation, { revision: state.revision })
          if (operation.runId && !operationQueue.isCancelled(operation.runId)) {
            runRevisions.set(operation.runId, state.revision)
          }
          return { ...normalized, operationId, revision: state.revision }
        } catch (error) {
          if (!stillCurrent()) return stale()
          const message = errorMessage(error)
          emitDocumentEvent('operation-rejected', operation, { message })
          return { success: false, operationId, revision: state.revision, error: message }
        } finally {
          const expectedGen = boundTarget ? boundTarget.generation : generation
          if (expectedGen === documentGeneration) suppressUserRevision = false
          if (appliedMutation && stillCurrent() && state.kind === 'excel') {
            // Arm one-shot absorption for FortuneSheet's async echo update after an Excel mutation.
            pendingAgentEcho = true
            if (pendingEchoTimer !== null) clearTimeout(pendingEchoTimer)
            pendingEchoTimer = setTimeout(() => {
              pendingAgentEcho = false
              pendingEchoTimer = null
            }, AGENT_ECHO_TIMEOUT_MS)
          }
        }
      },
    )
  },

  cancelRun(runId: string): void {
    operationQueue.cancelRun(runId)
    runRevisions.delete(runId)
    emitDocumentEvent('run-cancelled', { action: 'readDocument', runId }, { message: 'AGENT_RUN_CANCELLED' })
  },

  cancelOperation(operationId: string): void {
    operationQueue.cancelOperation(operationId)
  },

  markUserEdit(): void {
    if (suppressUserRevision) return
    if (pendingAgentEcho) {
      // This is the echo of our own agent mutation, not a real user edit: absorb
      // exactly one and then let subsequent genuine user edits bump the revision.
      pendingAgentEcho = false
      if (pendingEchoTimer !== null) {
        clearTimeout(pendingEchoTimer)
        pendingEchoTimer = null
      }
      return
    }
    state.revision += 1
    emitDocumentEvent('revision-changed', { action: 'readDocument' }, {
      revision: state.revision,
      message: 'user-edit',
    })
  },
}

const TOOL_NAME_TO_ACTION: Record<string, AgentEditCommand['action']> = {
  read_document: 'readDocument',
  readDocument: 'readDocument',
  insert_text: 'insertText',
  insertText: 'insertText',
  append_paragraph: 'appendParagraph',
  appendParagraph: 'appendParagraph',
  replace_text: 'replaceText',
  replaceText: 'replaceText',
  format_text: 'formatText',
  formatText: 'formatText',
  edit_table: 'editTable',
  editTable: 'editTable',
  delete_block: 'deleteBlock',
  deleteBlock: 'deleteBlock',
  set_cell_value: 'setCellValue',
  setCellValue: 'setCellValue',
  set_cells: 'setCells',
  setCells: 'setCells',
  insert_code_text: 'insertCodeText',
  insertCodeText: 'insertCodeText',
  replace_code_range: 'replaceCodeRange',
  replaceCodeRange: 'replaceCodeRange',
  delete_code_range: 'deleteCodeRange',
  deleteCodeRange: 'deleteCodeRange',
}

function normalizeBatchSubCommand(raw: Record<string, unknown>, parent: AgentEditCommand): AgentEditCommand | null {
  const toolOrAction = typeof raw.action === 'string'
    ? raw.action
    : typeof raw.tool === 'string'
      ? raw.tool
      : ''
  const action = TOOL_NAME_TO_ACTION[toolOrAction]
  if (!action) return null
  const payload = raw.args && typeof raw.args === 'object' && !Array.isArray(raw.args)
    ? raw.args as Record<string, unknown>
    : raw
  return {
    ...payload,
    action,
    operationId: parent.operationId,
    runId: parent.runId,
    agentId: parent.agentId,
    agentName: parent.agentName,
  } as AgentEditCommand
}

function validateBatchSubCommand(sub: AgentEditCommand): string | null {
  if (sub.action === 'replaceText') {
    if (typeof sub.search !== 'string' || sub.search.length === 0) {
      return 'Empty search'
    }
  }
  if (
    sub.action === 'insertCodeText'
    || sub.action === 'replaceCodeRange'
    || sub.action === 'deleteCodeRange'
  ) {
    if (!state.codeEditor) return 'Code editor not ready'
    if (sub.line !== undefined || sub.column !== undefined) {
      const line = finiteInt(sub.line)
      const column = finiteInt(sub.column)
      if (line === null || column === null || line < 1 || column < 1) {
        return 'INVALID_RANGE'
      }
    }
    if (sub.endLine !== undefined || sub.endColumn !== undefined) {
      const endLine = finiteInt(sub.endLine)
      const endColumn = finiteInt(sub.endColumn)
      if (endLine === null || endColumn === null || endLine < 1 || endColumn < 1) {
        return 'INVALID_RANGE'
      }
      if (sub.line !== undefined && sub.column !== undefined) {
        const start = { lineNumber: finiteInt(sub.line)!, column: finiteInt(sub.column)! }
        const end = { lineNumber: endLine, column: endColumn }
        if (!positionsOrdered(start, end)) {
          return 'INVALID_RANGE'
        }
      }
    }
  }
  if (sub.action === 'formatText' && state.kind !== 'word') {
    return 'format_text is only supported for Word documents'
  }
  if (sub.action === 'editTable' && state.kind !== 'word') {
    return 'edit_table is only supported for Word documents'
  }
  if (sub.action === 'deleteBlock' && state.kind !== 'word') {
    return 'delete_block is only supported for Word documents'
  }
  if ((sub.action === 'setCellValue' || sub.action === 'setCells') && !state.workbook) {
    return 'Excel editor not ready'
  }
  if (
    state.kind === 'excel'
    && (sub.action === 'insertText' || sub.action === 'appendParagraph' || sub.action === 'replaceText')
  ) {
    return 'Use set_cell_value or set_cells to edit spreadsheets'
  }
  if ((sub.action === 'setCellValue' || sub.action === 'setCells') && state.workbook) {
    return validateExcelBatchCommand(state.workbook, sub)
  }
  if (
    state.kind === 'word'
    && (
      sub.action === 'insertText'
      || sub.action === 'appendParagraph'
      || sub.action === 'replaceText'
      || sub.action === 'formatText'
      || sub.action === 'editTable'
      || sub.action === 'deleteBlock'
    )
  ) {
    return validateWordBatchCommand(state.superdoc?.activeEditor, sub)
  }
  if (
    state.kind === 'pdf'
    && (sub.action === 'insertText' || sub.action === 'appendParagraph' || sub.action === 'replaceText')
  ) {
    if (!state.pdfAdapter) {
      return 'PDF editor not ready'
    }
    if (typeof state.pdfAdapter.isReady === 'function' && !state.pdfAdapter.isReady()) {
      return 'PDF editor not ready'
    }
    if (typeof state.pdfAdapter.canEdit === 'function' && !state.pdfAdapter.canEdit()) {
      return 'This PDF is read-only and does not permit edits.'
    }
    if (sub.action === 'insertText' || sub.action === 'appendParagraph') {
      if (!state.pdfAdapter.insertText) {
        return 'PDF text insertion is not available for this document'
      }
      if (!(sub.text ?? '').trim()) {
        return 'Empty text'
      }
    }
    if (sub.action === 'replaceText' && !state.pdfAdapter.replaceText) {
      return 'PDF text replacement is not available for this document'
    }
  }
  return null
}

async function executeBatchEdits(command: AgentEditCommand): Promise<DocumentOperationResult> {
  const items = Array.isArray(command.edits) ? command.edits : []
  if (items.length === 0) {
    return { success: false, changed: false, error: 'batch_edits requires a non-empty edits array' }
  }

  // Pre-validate every sub-command before mutating edit #1.
  const subCommands: AgentEditCommand[] = []
  for (let i = 0; i < items.length; i++) {
    const rawItem = items[i]
    if (!rawItem || typeof rawItem !== 'object' || Array.isArray(rawItem)) {
      return {
        success: false,
        changed: false,
        appliedCount: 0,
        failedIndex: i,
        error: `Edit #${i + 1} must be an object`,
        results: [],
      }
    }
    const sub = normalizeBatchSubCommand(rawItem, command)
    if (!sub || sub.action === 'batchEdits') {
      return {
        success: false,
        changed: false,
        appliedCount: 0,
        failedIndex: i,
        error: `Edit #${i + 1} has unsupported action`,
        results: [],
      }
    }
    const validationError = validateBatchSubCommand(sub)
    if (validationError) {
      return {
        success: false,
        changed: false,
        appliedCount: 0,
        failedIndex: i,
        error: validationError,
        results: [],
      }
    }
    subCommands.push(sub)
  }

  const batchKind = state.kind
  const codeEditorSnapshot = batchKind === 'text' ? state.codeEditor : null
  const plainTextSnapshot = batchKind === 'text' ? state.plainText : null
  const codeValueSnapshot = codeEditorSnapshot ? codeEditorSnapshot.getValue() : null
  const codePositionSnapshot = codeEditorSnapshot ? codeEditorSnapshot.getPosition() : null
  const bufferPlainTextNotifications = batchKind === 'text'

  const excelWorkbookSnapshot = batchKind === 'excel' ? state.workbook : null
  const excelRollbackEntries: ExcelCellRollbackEntry[] = []
  let excelRollbackSupported = Boolean(
    excelWorkbookSnapshot && typeof excelWorkbookSnapshot.setCellValue === 'function',
  )

  const wordEditorSnapshot = batchKind === 'word' ? (state.superdoc?.activeEditor ?? null) : null
  const wordTracker: WordBatchRollbackTracker | null = wordEditorSnapshot
    ? beginWordBatchTracking(wordEditorSnapshot)
    : null

  const pdfAdapterSnapshot = batchKind === 'pdf' ? state.pdfAdapter : null
  let pdfAppliedSteps = 0
  const pdfMutatedBodyPages = new Set<number>()
  let pdfRollbackDegraded = false

  if (bufferPlainTextNotifications) {
    suppressPlainTextNotifications = true
    plainTextNotificationPending = false
  }

  const restoreSnapshot = async (): Promise<boolean> => {
    if (batchKind === 'text') {
      if (codeEditorSnapshot && codeValueSnapshot !== null) {
        if (codeEditorSnapshot.getValue() !== codeValueSnapshot) {
          const lastLine = Math.max(1, codeEditorSnapshot.getLineCount())
          const lastCol = Math.max(1, codeEditorSnapshot.getLineMaxColumn(lastLine))
          codeEditorSnapshot.executeEdits('agent-rollback', [{
            range: {
              startLineNumber: 1,
              startColumn: 1,
              endLineNumber: lastLine,
              endColumn: lastCol,
            },
            text: codeValueSnapshot,
          }])
        }
        if (codePositionSnapshot) {
          codeEditorSnapshot.setPosition(codePositionSnapshot)
        }
        state.plainText = codeEditorSnapshot.getValue()
        return true
      }
      if (plainTextSnapshot !== null) {
        state.plainText = plainTextSnapshot
        return true
      }
      return false
    }

    if (batchKind === 'excel') {
      if (!excelWorkbookSnapshot || !excelRollbackSupported || state.workbook !== excelWorkbookSnapshot) {
        return false
      }
      return rollbackExcelCellWrites(excelWorkbookSnapshot, excelRollbackEntries)
    }

    if (batchKind === 'word') {
      if (!wordEditorSnapshot || !wordTracker || state.superdoc?.activeEditor !== wordEditorSnapshot) {
        return false
      }
      return rollbackWordBatch(wordEditorSnapshot, wordTracker)
    }

    if (batchKind === 'pdf') {
      if (
        !pdfAdapterSnapshot
        || typeof pdfAdapterSnapshot.undoSteps !== 'function'
        || state.pdfAdapter !== pdfAdapterSnapshot
        || pdfAppliedSteps <= 0
      ) {
        return false
      }
      try {
        const undone = await pdfAdapterSnapshot.undoSteps(pdfAppliedSteps, [...pdfMutatedBodyPages])
        return Boolean(undone) && !pdfRollbackDegraded
      } catch {
        return false
      }
    }

    return false
  }

  const results: Array<Record<string, unknown>> = []
  let anyChanged = false
  let appliedCount = 0
  let lastOffset: number | undefined

  try {
    for (let i = 0; i < subCommands.length; i++) {
      const sub = subCommands[i]
      let stepExcelEntries: ExcelCellRollbackEntry[] | null = null
      if (
        batchKind === 'excel'
        && excelWorkbookSnapshot
        && excelRollbackSupported
        && (sub.action === 'setCellValue' || sub.action === 'setCells')
      ) {
        stepExcelEntries = captureExcelCommandRollbackEntries(excelWorkbookSnapshot, sub)
        if (stepExcelEntries === null) {
          excelRollbackSupported = false
        }
      }

      let res: unknown
      try {
        res = await executeVisibleCommand(sub)
      } catch (error) {
        if (stepExcelEntries && stepExcelEntries.length > 0) {
          excelRollbackEntries.push(...stepExcelEntries)
        }
        const hasMutated = anyChanged
          || (wordTracker !== null && wordTracker.appliedSteps > 0)
        const rolledBack = hasMutated ? await restoreSnapshot() : false
        return {
          success: false,
          changed: rolledBack ? false : hasMutated,
          rolledBack,
          appliedCount: rolledBack ? 0 : appliedCount,
          failedIndex: i,
          error: errorMessage(error),
          results,
        }
      }
      const normalized = (res && typeof res === 'object')
        ? res as DocumentOperationResult
        : { success: true, result: res } as DocumentOperationResult
      results.push({ index: i, action: sub.action, ...normalized })
      if (!normalized.success) {
        if (normalized.changed === true) {
          anyChanged = true
          if (batchKind === 'excel' && stepExcelEntries && stepExcelEntries.length > 0) {
            excelRollbackEntries.push(...stepExcelEntries)
          }
          if (batchKind === 'pdf') {
            pdfRollbackDegraded = true
          }
        }
        const rolledBack = anyChanged ? await restoreSnapshot() : false
        return {
          success: false,
          changed: rolledBack ? false : anyChanged,
          rolledBack,
          appliedCount: rolledBack ? 0 : appliedCount,
          failedIndex: i,
          error: normalized.error ?? `Edit #${i + 1} failed`,
          results,
        }
      }
      if (normalized.changed !== false && sub.action !== 'readDocument') {
        anyChanged = true
        appliedCount += 1
        if (batchKind === 'excel' && stepExcelEntries && stepExcelEntries.length > 0) {
          excelRollbackEntries.push(...stepExcelEntries)
        }
        if (batchKind === 'pdf') {
          const stepCount = typeof normalized.appliedSteps === 'number'
            && Number.isInteger(normalized.appliedSteps)
            && normalized.appliedSteps > 0
            ? normalized.appliedSteps
            : 1
          pdfAppliedSteps += stepCount
          if (Array.isArray(normalized.mutatedBodyPages)) {
            for (const pageIndex of normalized.mutatedBodyPages) {
              if (typeof pageIndex === 'number' && Number.isInteger(pageIndex)) {
                pdfMutatedBodyPages.add(pageIndex)
              }
            }
          }
        }
      }
      if (typeof normalized.offset === 'number') {
        lastOffset = normalized.offset
      }
    }

    if (bufferPlainTextNotifications) {
      suppressPlainTextNotifications = false
      const shouldNotify = plainTextNotificationPending && state.plainText !== plainTextSnapshot
      plainTextNotificationPending = false
      if (shouldNotify) {
        notifyPlainTextListeners()
      }
    }

    return {
      success: true,
      changed: anyChanged,
      appliedCount,
      offset: lastOffset,
      results,
    }
  } finally {
    if (wordTracker) {
      endWordBatchTracking(wordTracker)
    }
    if (bufferPlainTextNotifications) {
      suppressPlainTextNotifications = false
      plainTextNotificationPending = false
    }
  }
}

async function executeVisibleCommand(command: AgentEditCommand): Promise<unknown> {
  if (state.kind === 'presentation') {
    if (command.action === 'readDocument') {
      return readDocument(command)
    }
    return { success: false, changed: false, error: 'READ_ONLY_PRESENTATION' }
  }
  if (command.action === 'batchEdits') {
    return executeBatchEdits(command)
  }
  if (command.action === 'insertCodeText' || command.action === 'replaceCodeRange' || command.action === 'deleteCodeRange') {
    return executeCodeCommand(command)
  }
  if (state.codeEditor && state.kind === 'text' && command.action === 'replaceText') {
    return executeCodeReplaceSearch(command)
  }
  if (state.codeEditor && state.kind === 'text' && (command.action === 'insertText' || command.action === 'appendParagraph')) {
    return executeCodeCommand(command)
  }
  switch (command.action) {
    case 'insertText':
    case 'appendParagraph':
      return insertDocumentText(command)
    case 'replaceText':
      return replaceDocumentText(command)
    case 'readDocument':
      return readDocument(command)
    case 'formatText':
      return formatDocumentText(command)
    case 'editTable':
      return editDocumentTable(command)
    case 'deleteBlock':
      return deleteDocumentBlock(command)
    case 'setCellValue':
      return setCell(command)
    case 'setCells':
      return setCells(command)
    default:
      return { success: false, error: `Unknown action: ${command.action}` }
  }
}

function codePosition(command: AgentEditCommand): { lineNumber: number; column: number } {
  const editor = state.codeEditor
  if (!editor) return { lineNumber: 1, column: 1 }
  if (command.position === 'start') return { lineNumber: 1, column: 1 }
  if (command.position === 'end') {
    const lineNumber = editor.getLineCount()
    return { lineNumber, column: editor.getLineMaxColumn(lineNumber) }
  }
  return editor.getPosition() ?? { lineNumber: 1, column: 1 }
}

function finiteInt(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isInteger(value)) return null
  return value
}

function validateCodePosition(
  editor: CodeEditorAdapter,
  line: unknown,
  column: unknown,
): { lineNumber: number; column: number } | null {
  const lineNumber = finiteInt(line)
  const columnNumber = finiteInt(column)
  if (lineNumber === null || columnNumber === null) return null
  const lineCount = Math.max(1, editor.getLineCount())
  if (lineNumber < 1 || lineNumber > lineCount) return null
  const maxColumn = Math.max(1, editor.getLineMaxColumn(lineNumber))
  if (columnNumber < 1 || columnNumber > maxColumn) return null
  return { lineNumber, column: columnNumber }
}

function positionsOrdered(
  start: { lineNumber: number; column: number },
  end: { lineNumber: number; column: number },
): boolean {
  return (
    end.lineNumber > start.lineNumber ||
    (end.lineNumber === start.lineNumber && end.column >= start.column)
  )
}

function executeCodeCommand(command: AgentEditCommand): DocumentOperationResult {
  const editor = state.codeEditor
  if (!editor) return { success: false, changed: false, error: 'Code editor not ready' }

  let start: { lineNumber: number; column: number }
  if (command.line !== undefined || command.column !== undefined) {
    const validated = validateCodePosition(editor, command.line, command.column)
    if (!validated) {
      return { success: false, changed: false, error: 'INVALID_RANGE' }
    }
    start = validated
  } else {
    const position = codePosition(command)
    const validated = validateCodePosition(editor, position.lineNumber, position.column)
    if (!validated) {
      return { success: false, changed: false, error: 'INVALID_RANGE' }
    }
    start = validated
  }

  let end: { lineNumber: number; column: number }
  if (command.endLine !== undefined || command.endColumn !== undefined) {
    const validatedEnd = validateCodePosition(editor, command.endLine, command.endColumn)
    if (!validatedEnd || !positionsOrdered(start, validatedEnd)) {
      return { success: false, changed: false, error: 'INVALID_RANGE' }
    }
    end = validatedEnd
  } else {
    end = { ...start }
  }
  const text = command.action === 'deleteCodeRange'
    ? ''
    : command.action === 'replaceCodeRange'
      ? command.replace ?? command.text ?? ''
      : command.text ?? ''
  editor.setPosition(start)
  editor.revealPositionInCenter(start)
  emitDocumentEvent('cursor-moved', command, { position: { line: start.lineNumber, column: start.column } })
  editor.executeEdits('agent', [{
    range: {
      startLineNumber: start.lineNumber,
      startColumn: start.column,
      endLineNumber: end.lineNumber,
      endColumn: end.column,
    },
    text,
  }])
  state.plainText = editor.getValue()
  notifyPlainTextListeners()
  return { success: true, changed: true, content: state.plainText }
}

function offsetToCodePosition(value: string, offset: number): { lineNumber: number; column: number } {
  const before = value.slice(0, Math.max(0, offset))
  const lines = before.split('\n')
  return { lineNumber: lines.length, column: (lines[lines.length - 1]?.length ?? 0) + 1 }
}

function executeCodeReplaceSearch(command: AgentEditCommand): DocumentOperationResult {
  const editor = state.codeEditor
  if (!editor) return { success: false, error: 'Code editor not ready' }
  const search = command.search ?? ''
  if (!search) return { success: false, error: 'Empty search' }
  const value = editor.getValue()
  const matches: number[] = []
  let offset = 0
  while (offset <= value.length - search.length) {
    const found = value.indexOf(search, offset)
    if (found < 0) break
    matches.push(found)
    if (!command.all) break
    offset = found + Math.max(1, search.length)
  }
  if (matches.length === 0) return { success: false, changed: false, replaced: 0, error: 'MATCH_NOT_FOUND' }
  const edits = matches.map((start) => {
    const from = offsetToCodePosition(value, start)
    const to = offsetToCodePosition(value, start + search.length)
    return {
      range: {
        startLineNumber: from.lineNumber,
        startColumn: from.column,
        endLineNumber: to.lineNumber,
        endColumn: to.column,
      },
      text: command.replace ?? '',
    }
  })
  const first = offsetToCodePosition(value, matches[0])
  editor.setPosition(first)
  editor.revealPositionInCenter(first)
  emitDocumentEvent('cursor-moved', command, { position: { line: first.lineNumber, column: first.column } })
  editor.executeEdits('agent', edits)
  state.plainText = editor.getValue()
  notifyPlainTextListeners()
  return { success: true, changed: true, replaced: matches.length, content: state.plainText }
}

async function insertDocumentText(command: AgentEditCommand): Promise<unknown> {
  const text = command.text || ''
  const append = command.action === 'appendParagraph'
  const position = append ? 'end' : (command.position ?? 'cursor')

  if (state.kind === 'text') {
    const before = state.plainText
    if (position === 'start') {
      state.plainText = `${text}${before.startsWith('\n') || !before || !text ? '' : '\n'}${before}`
    } else if (append) {
      state.plainText = `${before}${before.endsWith('\n') || !before ? '' : '\n'}${text}`
    } else {
      state.plainText = `${before}${text}`
    }
    if (state.plainText !== before) notifyPlainTextListeners()
    return { success: true, kind: 'text', content: state.plainText, changed: state.plainText !== before }
  }

  if (state.kind === 'pdf') {
    if (state.pdfAdapter?.insertText) {
      return await state.pdfAdapter.insertText(text, position)
    }
    return { success: false, changed: false, error: 'PDF text insertion is not available for this document' }
  }

  if (state.kind === 'excel') {
    return { success: false, changed: false, error: 'Use set_cell_value or set_cells to edit spreadsheets' }
  }

  const editor = state.superdoc?.activeEditor as any
  return insertWordContentEnhanced(editor, command)
}

async function replaceDocumentText(command: AgentEditCommand): Promise<unknown> {
  const search = command.search || ''
  const replace = command.replace || ''
  const all = command.all
  if (!search) return { success: false, error: 'Empty search' }

  if (state.kind === 'text') {
    const before = state.plainText
    state.plainText = all ? before.split(search).join(replace) : before.replace(search, () => replace)
    const changed = before !== state.plainText
    if (changed) notifyPlainTextListeners()
    if (!changed) {
      return { success: false, kind: 'text', replaced: 0, changed: false, error: 'MATCH_NOT_FOUND' }
    }
    return { success: true, kind: 'text', replaced: search, changed, content: state.plainText }
  }

  if (state.kind === 'pdf') {
    if (state.pdfAdapter?.replaceText) {
      const options: PdfReplaceTextOptions = {
        ...(command.occurrence !== undefined ? { occurrence: command.occurrence } : {}),
        ...(command.before !== undefined ? { before: command.before } : {}),
        ...(command.after !== undefined ? { after: command.after } : {}),
        ...(command.blockIndex !== undefined ? { blockIndex: command.blockIndex } : {}),
      }
      const hasOptions = Object.keys(options).length > 0
      return await (hasOptions
        ? state.pdfAdapter.replaceText(search, replace, all, options)
        : state.pdfAdapter.replaceText(search, replace, all))
    }
    return { success: false, changed: false, error: 'PDF text replacement is not available for this document' }
  }

  if (state.kind === 'excel') {
    return { success: false, changed: false, error: 'Use set_cell_value or set_cells to edit spreadsheets' }
  }

  const editor = state.superdoc?.activeEditor as any
  return replaceWordTextEnhanced(editor, command)
}

function formatDocumentText(command: AgentEditCommand): unknown {
  if (state.kind !== 'word') {
    return { success: false, changed: false, error: 'format_text is only supported for Word documents' }
  }
  const editor = state.superdoc?.activeEditor as any
  return formatWordTextEnhanced(editor, command)
}

function editDocumentTable(command: AgentEditCommand): unknown {
  if (state.kind !== 'word') {
    return { success: false, changed: false, error: 'edit_table is only supported for Word documents' }
  }
  const editor = state.superdoc?.activeEditor as any
  return editWordTableEnhanced(editor, command)
}

function deleteDocumentBlock(command: AgentEditCommand): unknown {
  if (state.kind !== 'word') {
    return { success: false, changed: false, error: 'delete_block is only supported for Word documents' }
  }
  const editor = state.superdoc?.activeEditor as any
  return deleteWordBlockEnhanced(editor, command)
}

async function readDocument(command: AgentEditCommand = { action: 'readDocument' }): Promise<unknown> {
  if (state.codeEditor) return { success: true, content: state.codeEditor.getValue() }

  // Snapshot the active document identity up front. Async reads (mammoth / PDF
  // adapter) must discard stale results if the user switched tabs in flight.
  const snapshot = {
    kind: state.kind,
    filePath: state.filePath,
    superdoc: state.superdoc,
    workbook: state.workbook,
    pdfAdapter: state.pdfAdapter,
    revision: state.revision,
  }
  const identityStale = () =>
    state.kind !== snapshot.kind ||
    state.filePath !== snapshot.filePath ||
    state.superdoc !== snapshot.superdoc ||
    state.workbook !== snapshot.workbook ||
    state.pdfAdapter !== snapshot.pdfAdapter

  if (snapshot.kind === 'word' && snapshot.filePath) {
    const editor = snapshot.superdoc?.activeEditor as any
    // Live content is authoritative, even when empty or the disk file moved.
    if (editor?.state?.doc) {
      return readWordDocument(editor, {
        startBlock: command.startBlock,
        endBlock: command.endBlock,
        search: command.search,
      })
    }
    const { default: mammoth } = await import('mammoth')
    const arrayBuffer = await readFileBuffer(snapshot.filePath)
    const result = await mammoth.extractRawText({ arrayBuffer })
    if (identityStale()) {
      return { success: false, stale: true, error: 'STALE_READ_DOCUMENT' }
    }
    return { success: true, content: result.value }
  }
  if (state.kind === 'excel' && state.workbook) {
    return readExcelDocument(state.workbook, {
      sheet: command.sheet,
      maxRows: command.maxRows,
      search: command.search,
    })
  }
  if (snapshot.kind === 'pdf') {
    if (snapshot.pdfAdapter) {
      const content = await snapshot.pdfAdapter.readDocument({
        startPage: command.startPage,
        endPage: command.endPage,
        search: command.search,
      })
      if (identityStale()) {
        return { success: false, stale: true, error: 'STALE_READ_DOCUMENT' }
      }
      return { success: true, content }
    }
    return { success: true, content: state.pdfText }
  }
  if (state.kind === 'presentation') return { success: true, content: state.presentationText }
  if (state.kind === 'text') return { success: true, content: state.plainText }
  return { success: false, error: 'No document open' }
}

function setCell(command: AgentEditCommand): unknown {
  if (!state.workbook) return { success: false, error: 'Excel editor not ready' }
  return setExcelCellValue(state.workbook, command)
}

function setCells(command: AgentEditCommand): unknown {
  if (!state.workbook) return { success: false, error: 'Excel editor not ready' }
  return setExcelCellsBatch(state.workbook, command)
}

const MAX_PREVIEW_SNIPPET_CHARS = 600

function clipPreviewText(value: string, maxChars = MAX_PREVIEW_SNIPPET_CHARS): string {
  if (value.length <= maxChars) return value
  return `${value.slice(0, maxChars)}…`
}

function getWordTextForPreview(blockIndex?: number): string {
  const editor = state.superdoc?.activeEditor as any
  const doc = editor?.state?.doc
  if (!doc) return ''
  if (typeof blockIndex === 'number' && blockIndex >= 1 && typeof doc.childCount === 'number' && typeof doc.child === 'function') {
    const idx = blockIndex - 1
    if (idx >= 0 && idx < doc.childCount) {
      return String(doc.child(idx)?.textContent ?? '')
    }
  }
  if (typeof doc.textContent === 'string') return doc.textContent
  const chunks: string[] = []
  if (typeof doc.descendants === 'function') {
    doc.descendants((node: any) => {
      if (node?.isText && typeof node.text === 'string') chunks.push(node.text)
    })
  }
  return chunks.join('')
}

function readExcelCellPreview(
  sheetName: string | undefined,
  row: number,
  col: number,
): { sheet: string; value: string } {
  const wb = state.workbook as any
  if (!wb) return { sheet: sheetName ?? 'Sheet1', value: '' }
  const allSheets = typeof wb.getAllSheets === 'function' ? wb.getAllSheets() : []
  const activeSheet = typeof wb.getSheet === 'function' ? wb.getSheet() : allSheets[0]
  const targetSheet = sheetName
    ? (Array.isArray(allSheets)
      ? allSheets.find((s: any) => String(s?.name ?? '').toLowerCase() === sheetName.toLowerCase())
      : undefined)
    : activeSheet ?? allSheets[0]
  const resolvedName = String(targetSheet?.name ?? sheetName ?? 'Sheet1')
  let cell: any = null
  if (Array.isArray(targetSheet?.data) && Array.isArray(targetSheet.data[row])) {
    cell = targetSheet.data[row][col]
  } else if (Array.isArray(targetSheet?.celldata)) {
    const entry = targetSheet.celldata.find((item: any) => item?.r === row && item?.c === col)
    cell = entry?.v ?? null
  }
  if (cell == null) return { sheet: resolvedName, value: '' }
  const formula = typeof cell.f === 'string' && cell.f.trim() ? cell.f.trim() : ''
  const display = cell.m !== undefined && cell.m !== null && String(cell.m) !== ''
    ? String(cell.m)
    : cell.v !== undefined && cell.v !== null
      ? String(cell.v)
      : ''
  if (formula) {
    const normalized = formula.startsWith('=') ? formula : `=${formula}`
    return { sheet: resolvedName, value: display ? `${display} [${normalized}]` : normalized }
  }
  return { sheet: resolvedName, value: display }
}

function extractCodeRangeSlice(
  value: string,
  start: { lineNumber: number; column: number },
  end: { lineNumber: number; column: number },
): string {
  const lines = value.split('\n')
  const startLineIdx = Math.max(0, Math.min(lines.length - 1, start.lineNumber - 1))
  const endLineIdx = Math.max(startLineIdx, Math.min(lines.length - 1, end.lineNumber - 1))
  if (startLineIdx === endLineIdx) {
    return (lines[startLineIdx] ?? '').slice(Math.max(0, start.column - 1), Math.max(0, end.column - 1))
  }
  const parts: string[] = []
  parts.push((lines[startLineIdx] ?? '').slice(Math.max(0, start.column - 1)))
  for (let i = startLineIdx + 1; i < endLineIdx; i++) {
    parts.push(lines[i] ?? '')
  }
  parts.push((lines[endLineIdx] ?? '').slice(0, Math.max(0, end.column - 1)))
  return parts.join('\n')
}

async function buildSingleCommandDiffs(
  command: AgentEditCommand,
): Promise<{ ok: true; diffs: DocumentEditDiffItem[] } | { ok: false; error: string }> {
  const validationError = validateBatchSubCommand(command)
  if (validationError) {
    return { ok: false, error: validationError }
  }

  if (
    command.action === 'insertCodeText'
    || command.action === 'replaceCodeRange'
    || command.action === 'deleteCodeRange'
  ) {
    const editor = state.codeEditor
    if (!editor) return { ok: false, error: 'Code editor not ready' }
    const start = (command.line !== undefined || command.column !== undefined)
      ? validateCodePosition(editor, command.line, command.column)
      : validateCodePosition(editor, codePosition(command).lineNumber, codePosition(command).column)
    if (!start) return { ok: false, error: 'INVALID_RANGE' }
    const end = (command.endLine !== undefined || command.endColumn !== undefined)
      ? validateCodePosition(editor, command.endLine, command.endColumn)
      : { ...start }
    if (!end || !positionsOrdered(start, end)) return { ok: false, error: 'INVALID_RANGE' }
    const before = extractCodeRangeSlice(editor.getValue(), start, end)
    const after = command.action === 'deleteCodeRange'
      ? ''
      : command.action === 'replaceCodeRange'
        ? (command.replace ?? command.text ?? '')
        : (command.text ?? '')
    const location = start.lineNumber === end.lineNumber && start.column === end.column
      ? `L${start.lineNumber}:${start.column}`
      : `L${start.lineNumber}:${start.column}-L${end.lineNumber}:${end.column}`
    return {
      ok: true,
      diffs: [{
        action: command.action,
        location,
        before: clipPreviewText(before),
        after: clipPreviewText(after),
        locate: { kind: 'text', line: start.lineNumber, column: start.column },
      }],
    }
  }

  if (command.action === 'setCellValue') {
    const parsed = command.ref ? parseA1Ref(command.ref) : null
    const row = parsed ? parsed.row : finiteInt(command.row)
    const col = parsed ? parsed.col : finiteInt(command.col)
    if (row === null || col === null || row < 0 || col < 0) {
      return { ok: false, error: 'INVALID_CELL_REFERENCE' }
    }
    const ref = parsed?.ref ?? formatA1Ref(row, col)
    const sheetHint = parsed?.sheet ?? command.sheet
    const existing = readExcelCellPreview(sheetHint, row, col)
    const after = command.value === null || command.value === undefined ? '' : String(command.value)
    return {
      ok: true,
      diffs: [{
        action: 'setCellValue',
        location: `${existing.sheet}!${ref}`,
        before: clipPreviewText(existing.value),
        after: clipPreviewText(after),
        locate: { kind: 'excel', sheet: existing.sheet, row, col, ref },
      }],
    }
  }

  if (command.action === 'setCells') {
    const cells = Array.isArray(command.cells) ? command.cells : []
    if (cells.length === 0) return { ok: false, error: 'set_cells requires a non-empty cells array' }
    const diffs: DocumentEditDiffItem[] = []
    for (const item of cells) {
      const parsed = item.ref ? parseA1Ref(item.ref) : null
      const row = parsed ? parsed.row : finiteInt(item.row)
      const col = parsed ? parsed.col : finiteInt(item.col)
      if (row === null || col === null || row < 0 || col < 0) {
        return { ok: false, error: 'INVALID_CELL_REFERENCE' }
      }
      const ref = parsed?.ref ?? formatA1Ref(row, col)
      const sheetHint = parsed?.sheet ?? item.sheet ?? command.sheet
      const existing = readExcelCellPreview(sheetHint, row, col)
      const after = item.value === null || item.value === undefined ? '' : String(item.value)
      diffs.push({
        action: 'setCellValue',
        location: `${existing.sheet}!${ref}`,
        before: clipPreviewText(existing.value),
        after: clipPreviewText(after),
        locate: { kind: 'excel', sheet: existing.sheet, row, col, ref },
      })
    }
    return { ok: true, diffs }
  }

  if (command.action === 'replaceText') {
    const search = command.search ?? ''
    const replace = command.replace ?? ''
    if (!search) return { ok: false, error: 'Empty search' }

    if (state.kind === 'text') {
      const content = state.codeEditor ? state.codeEditor.getValue() : state.plainText
      const idx = content.indexOf(search)
      const pos = idx >= 0 ? offsetToCodePosition(content, idx) : { lineNumber: 1, column: 1 }
      return {
        ok: true,
        diffs: [{
          action: 'replaceText',
          location: idx >= 0 ? `L${pos.lineNumber}:${pos.column}` : 'text',
          before: clipPreviewText(search),
          after: clipPreviewText(replace),
          locate: { kind: 'text', line: pos.lineNumber, column: pos.column, search },
        }],
      }
    }

    if (state.kind === 'pdf') {
      return {
        ok: true,
        diffs: [{
          action: 'replaceText',
          location: command.startPage ? `P${command.startPage}` : 'PDF',
          before: clipPreviewText(search),
          after: clipPreviewText(replace),
          locate: { kind: 'pdf', search, page: command.startPage },
        }],
      }
    }

    const location = typeof command.blockIndex === 'number'
      ? `Block #${command.blockIndex}`
      : 'Word'
    return {
      ok: true,
      diffs: [{
        action: 'replaceText',
        location,
        before: clipPreviewText(search),
        after: clipPreviewText(replace),
        locate: { kind: 'word', blockIndex: command.blockIndex, search },
      }],
    }
  }

  if (command.action === 'insertText' || command.action === 'appendParagraph') {
    const text = command.text ?? ''
    const posLabel = command.action === 'appendParagraph'
      ? 'end'
      : command.afterBlock !== undefined
        ? `after Block #${command.afterBlock}`
        : command.beforeBlock !== undefined
          ? `before Block #${command.beforeBlock}`
          : (command.position ?? 'cursor')
    if (state.kind === 'text') {
      const pos = state.codeEditor ? codePosition(command) : { lineNumber: 1, column: 1 }
      return {
        ok: true,
        diffs: [{
          action: command.action,
          location: state.codeEditor ? `L${pos.lineNumber}:${pos.column}` : posLabel,
          before: '',
          after: clipPreviewText(text),
          locate: { kind: 'text', line: pos.lineNumber, column: pos.column },
        }],
      }
    }
    if (state.kind === 'pdf') {
      return {
        ok: true,
        diffs: [{
          action: command.action,
          location: `PDF (${posLabel})`,
          before: '',
          after: clipPreviewText(text),
          locate: { kind: 'pdf', page: command.startPage },
        }],
      }
    }
    return {
      ok: true,
      diffs: [{
        action: command.action,
        location: posLabel,
        before: '',
        after: clipPreviewText(text),
        locate: { kind: 'word', blockIndex: command.afterBlock ?? command.beforeBlock },
      }],
    }
  }

  if (command.action === 'formatText') {
    const styleParts: string[] = []
    if (command.bold !== undefined) styleParts.push(`bold:${command.bold}`)
    if (command.italic !== undefined) styleParts.push(`italic:${command.italic}`)
    if (command.underline !== undefined) styleParts.push(`underline:${command.underline}`)
    if (command.strike !== undefined) styleParts.push(`strike:${command.strike}`)
    if (command.color) styleParts.push(`color:${command.color}`)
    if (command.highlight) styleParts.push(`highlight:${command.highlight}`)
    if (command.fontFamily) styleParts.push(`font:${command.fontFamily}`)
    if (command.fontSize) styleParts.push(`size:${command.fontSize}`)
    if (command.align) styleParts.push(`align:${command.align}`)
    if (command.headingLevel !== undefined) styleParts.push(`H${command.headingLevel}`)
    const targetText = command.search ?? getWordTextForPreview(command.blockIndex)
    return {
      ok: true,
      diffs: [{
        action: 'formatText',
        location: command.blockIndex !== undefined ? `Block #${command.blockIndex}` : 'Word',
        before: clipPreviewText(targetText),
        after: clipPreviewText(styleParts.join(', ') || 'format'),
        locate: { kind: 'word', blockIndex: command.blockIndex, search: command.search },
      }],
    }
  }

  if (command.action === 'editTable') {
    const tableLoc = command.tableIndex !== undefined
      ? `Table #${command.tableIndex}${command.row !== undefined && command.col !== undefined ? ` (${command.row},${command.col})` : ''}`
      : 'Table'
    const afterSummary = command.text
      ?? (command.headers ? command.headers.join(' | ') : '')
      ?? (command.operation ?? 'editTable')
    return {
      ok: true,
      diffs: [{
        action: 'editTable',
        location: tableLoc,
        before: '',
        after: clipPreviewText(afterSummary || (command.operation ?? 'editTable')),
        locate: { kind: 'word', blockIndex: command.afterBlock },
      }],
    }
  }

  if (command.action === 'deleteBlock') {
    const blockText = getWordTextForPreview(command.blockIndex)
    return {
      ok: true,
      diffs: [{
        action: 'deleteBlock',
        location: command.blockIndex !== undefined ? `Block #${command.blockIndex}` : 'Block',
        before: clipPreviewText(blockText),
        after: '',
        locate: { kind: 'word', blockIndex: command.blockIndex },
      }],
    }
  }

  return {
    ok: true,
    diffs: [{
      action: command.action,
      location: state.kind,
      before: '',
      after: clipPreviewText(command.text ?? command.replace ?? ''),
    }],
  }
}

async function buildCommandPreview(
  command: AgentEditCommand,
  generation: number,
): Promise<DocumentPreviewResult> {
  const operationId = command.operationId ?? crypto.randomUUID()
  const diffs: DocumentEditDiffItem[] = []

  if (command.action === 'batchEdits') {
    const items = Array.isArray(command.edits) ? command.edits : []
    if (items.length === 0) {
      return { ok: false, operationId, error: 'batch_edits requires a non-empty edits array' }
    }
    for (let i = 0; i < items.length; i++) {
      const rawItem = items[i]
      if (!rawItem || typeof rawItem !== 'object' || Array.isArray(rawItem)) {
        return { ok: false, operationId, error: `Edit #${i + 1} must be an object` }
      }
      const sub = normalizeBatchSubCommand(rawItem, command)
      if (!sub || sub.action === 'batchEdits') {
        return { ok: false, operationId, error: `Edit #${i + 1} has unsupported action` }
      }
      const subPreview = await buildSingleCommandDiffs(sub)
      if (!subPreview.ok) {
        return { ok: false, operationId, error: subPreview.error }
      }
      diffs.push(...subPreview.diffs)
    }
  } else {
    const single = await buildSingleCommandDiffs(command)
    if (!single.ok) {
      return { ok: false, operationId, error: single.error }
    }
    diffs.push(...single.diffs)
  }

  const first = diffs[0]
  const location = diffs.length > 1
    ? `${first?.location ?? state.kind} (+${diffs.length - 1})`
    : (first?.location ?? state.kind)
  const preview: DocumentEditPreview = {
    operationId,
    action: command.action,
    documentPath: state.filePath,
    documentKind: state.kind,
    baseRevision: state.revision,
    generation,
    summary: command.action === 'batchEdits'
      ? `batchEdits (${diffs.length})`
      : command.action,
    location,
    diffs,
    locate: first?.locate,
  }
  return { ok: true, preview }
}
