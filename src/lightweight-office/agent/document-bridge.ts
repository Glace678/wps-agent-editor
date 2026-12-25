import type { WorkbookInstance } from '@fortune-sheet/react'
import type { SuperDocInstance } from '@superdoc-dev/react'
import type {
  AgentEditCommand,
  DocumentEngine,
  DocumentEvent,
  DocumentOperationResult,
  DocumentPosition,
} from '@/types/document'
import { LiveOperationQueue } from './live-operation-queue'
import { errorMessage } from '@/platform/app-error'
import { isSamePath } from '@/lib/path'
import { readFileBuffer } from '../utils/file-io'
import { escapeHtmlText } from '../editors/notepad-tables'

export type DocKind = 'word' | 'excel' | 'pdf' | 'text' | 'none'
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
  pdfText: string
  plainText: string
  revision: number
}

type PlainTextListener = (text: string) => void
type DocumentEventListener = (event: DocumentEvent) => void

const state: BridgeState = {
  kind: 'none',
  filePath: null,
  superdoc: null,
  workbook: null,
  codeEditor: null,
  pdfText: '',
  plainText: '',
  revision: 0,
}

const plainTextListeners = new Set<PlainTextListener>()
const documentEventListeners = new Set<DocumentEventListener>()
const operationQueue = new LiveOperationQueue()
// Run targets outlive the editor adapter. Closing or switching the editor is
// not permission to bind a running conversation to a different document.
const runTargets = new Map<string, string | null>()
const runRevisions = new Map<string, number>()
let documentGeneration = 0

function changeIdentity(kind: DocKind, filePath: string | null): void {
  const samePath = state.filePath === filePath
    || (state.filePath !== null && filePath !== null && isSamePath(state.filePath, filePath))
  if (state.kind === kind && samePath) return
  documentGeneration += 1
  runRevisions.clear()
  suppressUserRevision = false
  state.revision = 0
  pendingAgentEcho = false
  if (pendingEchoTimer !== null) clearTimeout(pendingEchoTimer)
  pendingEchoTimer = null
}
let suppressUserRevision = false
// One-shot absorption of the async editor update that the agent's own mutation
// provokes. A fixed wall-clock grace window would also swallow genuine user
// edits typed shortly after an agent edit, so instead we absorb exactly one echo
// and clear the flag (via a short safety timer) when no echo ever arrives.
let pendingAgentEcho = false
let pendingEchoTimer: ReturnType<typeof setTimeout> | null = null
const AGENT_ECHO_TIMEOUT_MS = 150

function notifyPlainTextListeners(): void {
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
  if (kind === 'text') return 'text'
  return undefined
}

function positionForCommand(command: AgentEditCommand): DocumentPosition | undefined {
  if (typeof command.line !== 'number' || typeof command.column !== 'number') return undefined
  return { line: command.line, column: command.column }
}

export const documentBridge = {
  setWord(superdoc: SuperDocInstance | null, filePath: string) {
    changeIdentity('word', filePath)
    state.kind = 'word'
    state.filePath = filePath
    state.superdoc = superdoc
    state.workbook = null
    state.codeEditor = null
  },

  setExcel(workbook: WorkbookInstance | null, filePath: string) {
    changeIdentity('excel', filePath)
    state.kind = 'excel'
    state.filePath = filePath
    state.workbook = workbook
    state.superdoc = null
    state.codeEditor = null
  },

  setPdf(text: string, filePath: string) {
    changeIdentity('pdf', filePath)
    state.kind = 'pdf'
    state.filePath = filePath
    state.pdfText = text
    state.superdoc = null
    state.workbook = null
    state.codeEditor = null
  },

  setPlainText(text: string, filePath: string, source: 'user' | 'system' = 'user') {
    const sameDocument = state.kind === 'text' && state.filePath !== null && isSamePath(state.filePath, filePath)
    changeIdentity('text', filePath)
    state.kind = 'text'
    state.filePath = filePath
    state.plainText = text
    state.superdoc = null
    state.workbook = null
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
    state.plainText = editor.getValue()
    notifyPlainTextListeners()
  },

  subscribePlainText(listener: PlainTextListener): () => void {
    plainTextListeners.add(listener)
    return () => plainTextListeners.delete(listener)
  },

  subscribeDocumentEvents(listener: DocumentEventListener): () => void {
    documentEventListeners.add(listener)
    return () => documentEventListeners.delete(listener)
  },

  clear() {
    changeIdentity('none', null)
    state.kind = 'none'
    state.filePath = null
    state.superdoc = null
    state.workbook = null
    state.codeEditor = null
    state.pdfText = ''
    state.plainText = ''
  },

  beginRun(runId: string, filePath: string | null): void {
    runTargets.set(runId, filePath)
    runRevisions.delete(runId)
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

  async execute(
    command: AgentEditCommand,
    isSelected: (path: string) => boolean = () => true,
  ): Promise<DocumentOperationResult | unknown> {
    const operationId = command.operationId ?? crypto.randomUUID()
    const operation = { ...command, operationId }
    const generation = documentGeneration
    const runId = operation.runId
    const target = runId && runTargets.has(runId) ? runTargets.get(runId) : state.filePath
    const stillCurrent = () =>
      generation === documentGeneration
      && Boolean(target && state.filePath && isSamePath(target, state.filePath) && isSelected(target))
    const stale = () => ({ success: false, stale: true, operationId, error: 'STALE_DOCUMENT_TARGET' })
    return operationQueue.enqueue(
      { operationId, runId: command.runId },
      async () => {
        if (!stillCurrent()) return stale()
        const expectedRevision = operation.runId
          ? runRevisions.get(operation.runId) ?? operation.baseRevision
          : operation.baseRevision
        if (expectedRevision !== undefined && expectedRevision !== state.revision) {
          const message = `Document revision conflict: expected ${expectedRevision}, current ${state.revision}`
          emitDocumentEvent('conflict', operation, {
            baseRevision: expectedRevision,
            message,
          })
          return { success: false, operationId, revision: state.revision, error: message }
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
            emitDocumentEvent('operation-rejected', operation, { message: normalized.error })
            return { ...normalized, operationId, revision: state.revision }
          }
          appliedMutation = operation.action !== 'readDocument' && normalized.changed !== false
          if (appliedMutation) state.revision += 1
          emitDocumentEvent('operation-applied', operation, {
            revision: state.revision,
            position: positionForCommand(operation),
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
          if (generation === documentGeneration) suppressUserRevision = false
          if (appliedMutation && stillCurrent()) {
            // Arm one-shot absorption for the echo update our own mutation fires.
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

async function executeVisibleCommand(command: AgentEditCommand): Promise<unknown> {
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
      return insertWordText(command.text || '', command.action === 'appendParagraph')
    case 'replaceText':
      return replaceWordText(command.search || '', command.replace || '', command.all)
    case 'readDocument':
      return readDocument()
    case 'setCellValue':
      return setCell(command.row ?? 0, command.col ?? 0, command.value ?? command.text ?? '')
    default:
      return { success: false, error: `Unknown action: ${command.action}` }
  }
}

function codePosition(command: AgentEditCommand): { lineNumber: number; column: number } {
  const editor = state.codeEditor
  if (!editor) return { lineNumber: 1, column: 1 }
  if (typeof command.line === 'number' && typeof command.column === 'number') {
    return { lineNumber: Math.max(1, command.line), column: Math.max(1, command.column) }
  }
  if (command.position === 'start') return { lineNumber: 1, column: 1 }
  if (command.position === 'end') {
    const lineNumber = editor.getLineCount()
    return { lineNumber, column: editor.getLineMaxColumn(lineNumber) }
  }
  return editor.getPosition() ?? { lineNumber: 1, column: 1 }
}

function finiteInt(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null
  return Math.floor(value)
}

function clampCodePosition(
  editor: CodeEditorAdapter,
  line: number,
  column: number,
): { lineNumber: number; column: number } {
  const lineCount = Math.max(1, editor.getLineCount())
  const clampedLine = Math.min(Math.max(1, Math.floor(line)), lineCount)
  const maxColumn = Math.max(1, editor.getLineMaxColumn(clampedLine))
  const clampedColumn = Math.min(Math.max(1, Math.floor(column)), maxColumn)
  return { lineNumber: clampedLine, column: clampedColumn }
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
  if (!editor) return { success: false, error: 'Code editor not ready' }
  // Clamp both endpoints to finite, in-bounds integers so malformed agent ranges
  // (negative, NaN, Infinity, overshoot, or end before start) cannot reach the
  // adapter.
  if (command.line !== undefined || command.column !== undefined) {
    if (finiteInt(command.line) === null || finiteInt(command.column) === null) {
      return { success: false, error: 'Invalid code edit range: start must be finite integers' }
    }
  }
  const position = codePosition(command)
  const start = clampCodePosition(editor, position.lineNumber, position.column)
  let end: { lineNumber: number; column: number }
  if (command.endLine !== undefined || command.endColumn !== undefined) {
    const endLine = finiteInt(command.endLine)
    const endColumn = finiteInt(command.endColumn)
    if (endLine === null || endColumn === null) {
      return { success: false, error: 'Invalid code edit range: end must be finite integers' }
    }
    end = clampCodePosition(editor, endLine, endColumn)
    if (!positionsOrdered(start, end)) end = { ...start }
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
  if (matches.length === 0) return { success: true, changed: false, replaced: 0 }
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

async function insertWordText(text: string, append: boolean): Promise<unknown> {
  if (state.kind === 'text') {
    const before = state.plainText
    state.plainText = append
      ? `${before}${before.endsWith('\n') || !before ? '' : '\n'}${text}`
      : `${before}${text}`
    if (state.plainText !== before) notifyPlainTextListeners()
    return { success: true, kind: 'text', content: state.plainText, changed: state.plainText !== before }
  }

  const editor = state.superdoc?.activeEditor as any
  if (!editor) return { success: false, error: 'Word editor not ready' }
  try {
    // Agent text is model output and may contain HTML metacharacters, and
    // SuperDoc parses insertContent as HTML. Escape before inserting, and keep
    // newlines as separate paragraphs so multi-line replies stay readable.
    const paragraphs = text
      .split(/\r?\n/)
      .map((line) => `<p>${escapeHtmlText(line)}</p>`)
      .join('')
    if (append) editor.commands.insertContentAt(editor.state.doc.content.size, paragraphs)
    else editor.commands.insertContent(paragraphs)
    return { success: true }
  } catch (error) {
    return { success: false, error: String(error) }
  }
}

async function replaceWordText(search: string, replace: string, all?: boolean): Promise<unknown> {
  if (!search) return { success: false, error: 'Empty search' }
  if (state.kind === 'text') {
    const before = state.plainText
    state.plainText = all ? before.split(search).join(replace) : before.replace(search, () => replace)
    const changed = before !== state.plainText
    if (changed) notifyPlainTextListeners()
    return { success: true, kind: 'text', replaced: search, changed, content: state.plainText }
  }

  const editor = state.superdoc?.activeEditor as any
  if (!editor?.state?.doc || !editor?.view) return { success: false, error: 'Word editor not ready' }
  const matches: Array<{ from: number; to: number }> = []
  editor.state.doc.descendants((node: any, pos: number) => {
    if (!node.isText || typeof node.text !== 'string') return
    let offset = 0
    while (offset < node.text.length) {
      const index = node.text.indexOf(search, offset)
      if (index < 0) break
      matches.push({ from: pos + index, to: pos + index + search.length })
      if (!all) break
      offset = index + Math.max(1, search.length)
    }
  })
  if (matches.length === 0) return { success: true, replaced: 0, changed: false }
  if (!all && matches.length > 1) matches.splice(1)
  const transaction = editor.state.tr
  for (const match of [...matches].reverse()) {
    transaction.insertText(replace, match.from, match.to)
  }
  editor.view.dispatch(transaction)
  return { success: true, replaced: matches.length, changed: true }
}

async function readDocument(): Promise<unknown> {
  if (state.codeEditor) return { success: true, content: state.codeEditor.getValue() }

  // Snapshot the active document identity up front. The import / file read /
  // mammoth parse below are async; if the user switches documents while they are
  // in flight we must discard the result instead of reading back a mix of the
  // old and new document (cross-document leak / wrong sync).
  const snapshot = {
    kind: state.kind,
    filePath: state.filePath,
    superdoc: state.superdoc,
    workbook: state.workbook,
    revision: state.revision,
  }
  const identityStale = () =>
    state.kind !== snapshot.kind ||
    state.filePath !== snapshot.filePath ||
    state.superdoc !== snapshot.superdoc ||
    state.workbook !== snapshot.workbook

  if (snapshot.kind === 'word' && snapshot.filePath) {
    const doc = (snapshot.superdoc?.activeEditor as any)?.state?.doc
    // Live content is authoritative, even when empty or the disk file moved.
    if (doc) return { success: true, content: doc.textContent ?? '' }
    const { default: mammoth } = await import('mammoth')
    const arrayBuffer = await readFileBuffer(snapshot.filePath)
    const result = await mammoth.extractRawText({ arrayBuffer })
    if (identityStale()) {
      return { success: false, stale: true, error: 'STALE_READ_DOCUMENT' }
    }
    return { success: true, content: result.value }
  }
  if (state.kind === 'excel' && state.workbook) {
    const sheet = state.workbook.getSheet()
    const lines: string[] = []
    for (const cell of sheet?.celldata || []) lines.push(`${cell.r},${cell.c}: ${cell.v?.m ?? cell.v?.v ?? ''}`)
    return { success: true, content: lines.join('\n') }
  }
  if (state.kind === 'pdf') return { success: true, content: state.pdfText }
  if (state.kind === 'text') return { success: true, content: state.plainText }
  return { success: false, error: 'No document open' }
}

function setCell(row: number, col: number, value: string): unknown {
  if (!state.workbook) return { success: false, error: 'Excel editor not ready' }
  state.workbook.setCellValue(row, col, value)
  return { success: true, row, col, value }
}
