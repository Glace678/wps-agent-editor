import type { WorkbookInstance } from '@fortune-sheet/react'
import type { SuperDocInstance } from '@superdoc-dev/react'
import type {
  AgentEditCommand,
  DocumentEditResult,
  DocumentEngine,
  DocumentEvent,
  DocumentLocateTarget,
  DocumentOperationPreview,
  DocumentOperationResult,
  DocumentPosition,
  DocumentRange,
  LocateResult,
  PdfDocumentBridgeAdapter,
  PdfNormalizedRect,
  PdfOutlineNode,
  PdfReadDocumentResult,
  PdfReplaceTextOptions,
  PdfSearchMatch,
} from '@/types/document'
import { LiveOperationQueue } from './live-operation-queue'
import { registerCacheEvictionParticipant } from '@/lib/cache-lifecycle'
import { errorMessage } from '@/platform/app-error'
import { isSamePath, pathKey } from '@/lib/path'
import { readFileBuffer } from '../utils/file-io'
import type { WordBatchRollbackTracker } from './word-document-ops'
import type { ExcelCellRollbackEntry } from './excel-document-ops'
import type { VirtualExcelSheetOverlay, VirtualPdfDocument, VirtualWordBlocks } from './virtual-batch-state'

type DocumentPreviewModule = typeof import('./document-preview')
type WordDocumentOpsModule = typeof import('./word-document-ops')
type ExcelDocumentOpsModule = typeof import('./excel-document-ops')
type VirtualBatchStateModule = typeof import('./virtual-batch-state')
type ExcelDirtyModule = typeof import('../utils/excel-dirty')

export interface DocumentBridgeModuleLoaders {
  documentPreview: () => Promise<DocumentPreviewModule>
  wordDocumentOps: () => Promise<WordDocumentOpsModule>
  excelDocumentOps: () => Promise<ExcelDocumentOpsModule>
  virtualBatchState: () => Promise<VirtualBatchStateModule>
  excelDirty: () => Promise<ExcelDirtyModule>
}

const defaultModuleLoaders: DocumentBridgeModuleLoaders = {
  documentPreview: () => import('./document-preview'),
  wordDocumentOps: () => import('./word-document-ops'),
  excelDocumentOps: () => import('./excel-document-ops'),
  virtualBatchState: () => import('./virtual-batch-state'),
  excelDirty: () => import('../utils/excel-dirty'),
}

let activeModuleLoaders: DocumentBridgeModuleLoaders = defaultModuleLoaders

function createCachedLoader<T>(getLoader: () => Promise<T>): {
  load: () => Promise<T>
  reset: () => void
} {
  let pending: Promise<T> | null = null
  return {
    load(): Promise<T> {
      if (pending === null) {
        pending = getLoader().catch((error: unknown) => {
          pending = null
          throw error
        })
      }
      return pending
    },
    reset(): void {
      pending = null
    },
  }
}

const documentPreviewLoader = createCachedLoader(() => activeModuleLoaders.documentPreview())
const wordDocumentOpsLoader = createCachedLoader(() => activeModuleLoaders.wordDocumentOps())
const excelDocumentOpsLoader = createCachedLoader(() => activeModuleLoaders.excelDocumentOps())
const virtualBatchStateLoader = createCachedLoader(() => activeModuleLoaders.virtualBatchState())
const excelDirtyLoader = createCachedLoader(() => activeModuleLoaders.excelDirty())

let cachedFingerprintExcelSheets: ExcelDirtyModule['fingerprintExcelSheets'] | null = null

async function loadFingerprintExcelSheets(): Promise<ExcelDirtyModule['fingerprintExcelSheets']> {
  if (cachedFingerprintExcelSheets !== null) {
    return cachedFingerprintExcelSheets
  }
  const excelDirtyModule = await excelDirtyLoader.load()
  cachedFingerprintExcelSheets = excelDirtyModule.fingerprintExcelSheets
  return cachedFingerprintExcelSheets
}

export function setDocumentBridgeModuleLoadersForTesting(
  overrides: Partial<DocumentBridgeModuleLoaders> | null,
): void {
  if (overrides === null) {
    activeModuleLoaders = defaultModuleLoaders
  } else {
    activeModuleLoaders = { ...defaultModuleLoaders, ...overrides }
  }
  documentPreviewLoader.reset()
  wordDocumentOpsLoader.reset()
  excelDocumentOpsLoader.reset()
  virtualBatchStateLoader.reset()
  excelDirtyLoader.reset()
  cachedFingerprintExcelSheets = null
}

export type {
  DocumentEditResult,
  LocateResult,
  PdfDocumentBridgeAdapter,
  PdfNormalizedRect,
  PdfOutlineNode,
  PdfReadDocumentResult,
  PdfReplaceTextOptions,
  PdfSearchMatch,
}

const PDF_SLICE_SAFE_BYTES = 160 * 1024
const bridgeTextEncoder = new TextEncoder()

function bridgeUtf8Bytes(value: string): number {
  return bridgeTextEncoder.encode(value).byteLength
}

function clampPdfTextToSafeBudget(text: string, maxBytes: number): { content: string; truncated: boolean } {
  if (bridgeUtf8Bytes(text) <= maxBytes) {
    return { content: text, truncated: false }
  }
  let low = 0
  let high = text.length
  while (low < high) {
    const mid = Math.ceil((low + high) / 2)
    if (bridgeUtf8Bytes(text.slice(0, mid)) <= maxBytes) {
      low = mid
    } else {
      high = mid - 1
    }
  }
  let cut = low
  const lastNewline = text.lastIndexOf('\n', cut)
  if (lastNewline > Math.floor(cut * 0.6)) {
    cut = lastNewline
  }
  return { content: text.slice(0, cut), truncated: true }
}

function currentPdfDocVersion(): string {
  if (state.pdfAdapter && typeof state.pdfAdapter.getDocVersion === 'function') {
    return state.pdfAdapter.getDocVersion()
  }
  return `${state.filePath ?? ''}:${documentGeneration}:${state.revision}`
}

export type DocKind = 'word' | 'excel' | 'pdf' | 'presentation' | 'text' | 'none'
export type PresentationTextProvider = () => string | Promise<string>
export type WordDocumentMode = 'editing' | 'suggesting' | 'viewing'
export type WordEditMenuAction = 'undo' | 'redo' | 'cut' | 'copy' | 'paste' | 'selectAll'
export interface WordEditActionOptions {
  pasteHint?: string
}
export type WordEditActionHandler = (
  action: WordEditMenuAction,
  options?: WordEditActionOptions,
) => boolean
export type PlainTextLocateHandler = (target: {
  line?: number
  column?: number
  offset?: number
  searchText?: string
}) => boolean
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
  pushUndoStop?: () => void
  getAlternativeVersionId?: () => number
  undo?: () => void
  captureHistorySnapshot?: () => unknown
  truncateRedoToSnapshot?: (snapshot: unknown) => boolean
}

interface BridgeState {
  kind: DocKind
  filePath: string | null
  wordDocumentMode: WordDocumentMode
  superdoc: SuperDocInstance | null
  workbook: WorkbookInstance | null
  codeEditor: CodeEditorAdapter | null
  pdfAdapter: PdfDocumentBridgeAdapter | null
  pdfText: string
  presentationText: string
  plainText: string
  revision: number
}

type CancellationErrorCode = 'AGENT_RUN_CANCELLED' | 'AGENT_OPERATION_CANCELLED'

interface ExecutionGuard {
  stillCurrent: () => boolean
  expectedGeneration: number
  isCancelled: () => CancellationErrorCode | null
}

type PlainTextListener = (text: string) => void
type DocumentEventListener = (event: DocumentEvent) => void
type IdentityResetListener = () => void
type RunEndListener = (runId: string) => void
type WordDocumentModeListener = () => void

const state: BridgeState = {
  kind: 'none',
  filePath: null,
  wordDocumentMode: 'editing',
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
const runEndListeners = new Set<RunEndListener>()
const wordDocumentModeListeners = new Set<WordDocumentModeListener>()
const operationQueue = new LiveOperationQueue()
let wordEditHandler: WordEditActionHandler | null = null
let plainTextLocateHandler: PlainTextLocateHandler | null = null
let presentationTextProvider: PresentationTextProvider | null = null
let lastWordViewingState = false

function notifyWordDocumentModeListeners(): void {
  const nextViewing = state.kind === 'word' && state.wordDocumentMode === 'viewing'
  if (nextViewing === lastWordViewingState) return
  lastWordViewingState = nextViewing
  for (const listener of wordDocumentModeListeners) {
    try {
      listener()
    } catch (error) {
      console.error('[DocumentBridge] Word document-mode listener failed:', error)
    }
  }
}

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

function notifyRunEndListeners(runId: string): void {
  for (const listener of runEndListeners) {
    try {
      listener(runId)
    } catch (error) {
      console.error('[DocumentBridge] Run-end listener failed:', error)
    }
  }
}
// Run targets outlive the editor adapter. Closing or switching the editor is
// not permission to bind a running conversation to an unauthorized document.
// Multi-target runs map `runId -> Map<pathKey, TargetBinding>` so each target
// tracks its own `generation` and `baseRevision` independently.
const UNTITLED_TARGET_KEY = '__untitled__'
const MAX_ROLLBACK_SNAPSHOTS = 64

export interface TargetBinding {
  filePath: string | null
  pathKey: string
  generation: number | null
  baseRevision?: number
}

interface ActiveTabRollbackSnapshot {
  filePath: string | null
  pathKey: string
  generation: number
  kind: 'text'
  plainText: string
  codeText?: string
}

const runTargetBindings = new Map<string, Map<string, TargetBinding>>()
const rollbackSnapshots = new Map<string, ActiveTabRollbackSnapshot>()
let documentGeneration = 0

function targetBindingKey(filePath: string | null): string {
  return filePath === null ? UNTITLED_TARGET_KEY : pathKey(filePath)
}

function resolveBoundTarget(
  runId: string,
  requestedTargetPath?: string,
): TargetBinding | undefined {
  const targets = runTargetBindings.get(runId)
  if (!targets || targets.size === 0) return undefined
  if (typeof requestedTargetPath === 'string' && requestedTargetPath.trim().length > 0) {
    return targets.get(targetBindingKey(requestedTargetPath))
  }
  if (state.filePath !== null) {
    const activeMatch = targets.get(targetBindingKey(state.filePath))
    if (activeMatch) return activeMatch
  }
  if (targets.size === 1) {
    return targets.values().next().value
  }
  return undefined
}

function recordRollbackSnapshot(snapshot: ActiveTabRollbackSnapshot): string {
  const token = `bridge-rb-${crypto.randomUUID()}`
  rollbackSnapshots.set(token, snapshot)
  while (rollbackSnapshots.size > MAX_ROLLBACK_SNAPSHOTS) {
    const oldest = rollbackSnapshots.keys().next().value
    if (oldest === undefined) break
    rollbackSnapshots.delete(oldest)
  }
  return token
}

function changeIdentity(kind: DocKind, filePath: string | null): void {
  const samePath = state.filePath === filePath
    || (state.filePath !== null && filePath !== null && isSamePath(state.filePath, filePath))
  if (state.kind === kind && samePath) return
  documentGeneration += 1
  operationQueue.clear()
  for (const targets of runTargetBindings.values()) {
    for (const binding of targets.values()) {
      if (binding.generation !== null && binding.generation !== documentGeneration) {
        binding.baseRevision = undefined
      }
    }
  }
  agentMutating = false
  suppressUserRevision = false
  suppressPlainTextNotifications = false
  plainTextNotificationPending = false
  state.revision = 0
  lastAgentWorkbookFingerprint = null
  notifyIdentityResetListeners()
}
let agentMutating = false
let suppressUserRevision = false
let suppressPlainTextNotifications = false
let plainTextNotificationPending = false
// Expected workbook content fingerprint recorded right after an Excel agent
// mutation or rollback. Only a subsequent markUserEdit() whose workbook content
// still matches this fingerprint is absorbed as FortuneSheet's async echo; any
// real user edit or Undo changes the fingerprint and bumps state.revision.
let lastAgentWorkbookFingerprint: string | null = null

function computeCurrentWorkbookFingerprint(): string | null {
  if (state.kind !== 'excel' || !state.workbook || cachedFingerprintExcelSheets === null) {
    return null
  }
  const sheets = state.workbook.getAllSheets?.()
  if (!Array.isArray(sheets)) {
    return null
  }
  return cachedFingerprintExcelSheets(sheets)
}

function invokeWithSyncSuppression<T>(fn: () => T): T {
  const previous = suppressUserRevision
  suppressUserRevision = true
  try {
    return fn()
  } finally {
    suppressUserRevision = previous
  }
}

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
  excelOps?: ExcelDocumentOpsModule,
): DocumentPosition | undefined {
  const parsed = typeof target.ref === 'string' && excelOps
    ? excelOps.parseA1Ref(target.ref)
    : null
  const sheet = parsed?.sheet
    ?? (typeof target.sheet === 'string' && target.sheet.trim().length > 0 ? target.sheet.trim() : undefined)
    ?? (typeof fallbackSheet === 'string' && fallbackSheet.trim().length > 0 ? fallbackSheet.trim() : undefined)
  const row = parsed?.row
    ?? (typeof target.row === 'number' && Number.isInteger(target.row) && target.row >= 0 ? target.row : undefined)
  const col = parsed?.col
    ?? (typeof target.col === 'number' && Number.isInteger(target.col) && target.col >= 0 ? target.col : undefined)
  const ref = parsed?.ref
    ?? (row !== undefined && col !== undefined && excelOps ? excelOps.formatA1Ref(row, col) : undefined)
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

function positionForCommand(
  command: AgentEditCommand,
  excelOps?: ExcelDocumentOpsModule,
): DocumentPosition | undefined {
  if (command.action === 'readDocument') {
    return undefined
  }
  if (typeof command.line === 'number' && typeof command.column === 'number') {
    return { line: command.line, column: command.column }
  }
  if (command.action === 'setCellValue') {
    return excelPositionFromTarget(command, undefined, excelOps)
  }
  if (command.action === 'setCells' && Array.isArray(command.cells) && command.cells.length > 0) {
    return excelPositionFromTarget(command.cells[0], command.sheet, excelOps)
  }
  return undefined
}

function positionFromResult(
  result: Record<string, unknown>,
  excelOps?: ExcelDocumentOpsModule,
): DocumentPosition | undefined {
  if (typeof result.offset === 'number' && Number.isFinite(result.offset)) {
    return { offset: result.offset }
  }
  const directExcel = excelPositionFromTarget(result, undefined, excelOps)
  if (directExcel) {
    return directExcel
  }
  if (Array.isArray(result.updated) && result.updated.length > 0) {
    const first = result.updated[0]
    if (first && typeof first === 'object') {
      const updatedExcel = excelPositionFromTarget(first as Record<string, unknown>, undefined, excelOps)
      if (updatedExcel) {
        return updatedExcel
      }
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
        const subPos = positionFromResult(entry as Record<string, unknown>, excelOps)
        if (subPos) {
          return subPos
        }
      }
    }
  }
  return undefined
}

function rangeFromResult(
  result: Record<string, unknown>,
  excelOps?: ExcelDocumentOpsModule,
): DocumentRange | undefined {
  if (excelOps && Array.isArray(result.updated) && result.updated.length > 1) {
    const first = result.updated[0]
    if (!first || typeof first !== 'object') {
      return undefined
    }
    const anchor = excelPositionFromTarget(first as Record<string, unknown>, undefined, excelOps)
    if (!anchor || anchor.row === undefined || anchor.col === undefined) {
      return undefined
    }
    const targetSheet = anchor.sheet
    let minRow = anchor.row
    let maxRow = anchor.row
    let minCol = anchor.col
    let maxCol = anchor.col
    for (let i = 1; i < result.updated.length; i++) {
      const item = result.updated[i]
      if (!item || typeof item !== 'object') {
        continue
      }
      const pos = excelPositionFromTarget(item as Record<string, unknown>, undefined, excelOps)
      if (!pos || pos.row === undefined || pos.col === undefined) {
        continue
      }
      if (targetSheet !== undefined && pos.sheet !== undefined && pos.sheet !== targetSheet) {
        continue
      }
      if (pos.row < minRow) {
        minRow = pos.row
      }
      if (pos.row > maxRow) {
        maxRow = pos.row
      }
      if (pos.col < minCol) {
        minCol = pos.col
      }
      if (pos.col > maxCol) {
        maxCol = pos.col
      }
    }
    if (maxRow > minRow || maxCol > minCol) {
      return {
        start: {
          ...(targetSheet !== undefined ? { sheet: targetSheet } : {}),
          row: minRow,
          col: minCol,
          ref: excelOps.formatA1Ref(minRow, minCol),
        },
        end: {
          ...(targetSheet !== undefined ? { sheet: targetSheet } : {}),
          row: maxRow,
          col: maxCol,
          ref: excelOps.formatA1Ref(maxRow, maxCol),
        },
      }
    }
  }
  if (Array.isArray(result.results)) {
    for (let i = result.results.length - 1; i >= 0; i--) {
      const entry = result.results[i]
      if (entry && typeof entry === 'object') {
        const subRange = rangeFromResult(entry as Record<string, unknown>, excelOps)
        if (subRange) {
          return subRange
        }
      }
    }
  }
  return undefined
}

export const documentBridge = {
  setWord(superdoc: SuperDocInstance | null, filePath: string) {
    const sameDoc = state.kind === 'word' && state.filePath !== null && isSamePath(state.filePath, filePath)
    changeIdentity('word', filePath)
    state.kind = 'word'
    state.filePath = filePath
    if (!sameDoc) state.wordDocumentMode = 'editing'
    state.superdoc = superdoc
    state.workbook = null
    state.codeEditor = null
    state.pdfAdapter = null
    state.pdfText = ''
    state.presentationText = ''
    presentationTextProvider = null
    state.plainText = ''
    notifyWordDocumentModeListeners()
  },

  setWordDocumentMode(mode: WordDocumentMode) {
    state.wordDocumentMode = mode
    notifyWordDocumentModeListeners()
  },

  isWordViewingMode(): boolean {
    return state.kind === 'word' && state.wordDocumentMode === 'viewing'
  },

  subscribeWordDocumentMode(listener: WordDocumentModeListener): () => void {
    wordDocumentModeListeners.add(listener)
    return () => wordDocumentModeListeners.delete(listener)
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
    state.wordDocumentMode = 'editing'
    state.workbook = workbook
    state.superdoc = null
    state.codeEditor = null
    state.pdfAdapter = null
    state.pdfText = ''
    state.presentationText = ''
    presentationTextProvider = null
    state.plainText = ''
    wordEditHandler = null
    notifyWordDocumentModeListeners()
  },

  setPdf(text: string, filePath: string) {
    const sameDoc = state.kind === 'pdf' && state.filePath !== null && isSamePath(state.filePath, filePath)
    changeIdentity('pdf', filePath)
    state.kind = 'pdf'
    state.filePath = filePath
    state.wordDocumentMode = 'editing'
    state.pdfText = text
    state.presentationText = ''
    presentationTextProvider = null
    state.plainText = ''
    if (!sameDoc) state.pdfAdapter = null
    state.superdoc = null
    state.workbook = null
    state.codeEditor = null
    wordEditHandler = null
    notifyWordDocumentModeListeners()
  },

  setPresentation(text: string, filePath: string) {
    changeIdentity('presentation', filePath)
    state.kind = 'presentation'
    state.filePath = filePath
    state.wordDocumentMode = 'editing'
    state.presentationText = text
    presentationTextProvider = null
    state.pdfText = ''
    state.plainText = ''
    state.superdoc = null
    state.workbook = null
    state.codeEditor = null
    state.pdfAdapter = null
    wordEditHandler = null
    notifyWordDocumentModeListeners()
  },

  setPresentationProvider(resolveText: PresentationTextProvider | null, filePath: string) {
    changeIdentity('presentation', filePath)
    state.kind = 'presentation'
    state.filePath = filePath
    state.wordDocumentMode = 'editing'
    state.presentationText = ''
    presentationTextProvider = resolveText
    state.pdfText = ''
    state.plainText = ''
    state.superdoc = null
    state.workbook = null
    state.codeEditor = null
    state.pdfAdapter = null
    wordEditHandler = null
    notifyWordDocumentModeListeners()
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
      state.wordDocumentMode = 'editing'
      if (!sameDoc) state.pdfText = ''
      state.presentationText = ''
      presentationTextProvider = null
      state.plainText = ''
      state.superdoc = null
      state.workbook = null
      state.codeEditor = null
      wordEditHandler = null
      notifyWordDocumentModeListeners()
    }
    state.pdfAdapter = adapter
  },

  setPlainText(text: string, filePath: string, source: 'user' | 'system' = 'user') {
    const sameDocument = state.kind === 'text' && state.filePath !== null && isSamePath(state.filePath, filePath)
    changeIdentity('text', filePath)
    state.kind = 'text'
    state.filePath = filePath
    state.wordDocumentMode = 'editing'
    state.plainText = text
    state.pdfText = ''
    state.presentationText = ''
    presentationTextProvider = null
    state.superdoc = null
    state.workbook = null
    state.pdfAdapter = null
    wordEditHandler = null
    notifyWordDocumentModeListeners()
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
    state.wordDocumentMode = 'editing'
    state.codeEditor = editor
    state.superdoc = null
    state.workbook = null
    state.pdfAdapter = null
    state.pdfText = ''
    state.presentationText = ''
    presentationTextProvider = null
    wordEditHandler = null
    notifyWordDocumentModeListeners()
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

  subscribeIdentityReset(listener: IdentityResetListener): () => void {
    identityResetListeners.add(listener)
    return () => identityResetListeners.delete(listener)
  },

  subscribeRunEnd(listener: RunEndListener): () => void {
    runEndListeners.add(listener)
    return () => runEndListeners.delete(listener)
  },

  getOperationQueueStats() {
    return operationQueue.getSettledStats()
  },

  setPlainTextLocateHandler(handler: PlainTextLocateHandler | null) {
    plainTextLocateHandler = handler
  },

  emitEvent(
    type: DocumentEvent['type'],
    command: AgentEditCommand,
    extra: Partial<DocumentEvent> = {},
  ): DocumentEvent {
    return emitDocumentEvent(type, command, extra)
  },

  async preview(command: AgentEditCommand): Promise<DocumentOperationPreview> {
    if (
      command.action !== 'readDocument'
      && command.baseRevision !== undefined
      && command.baseRevision !== state.revision
    ) {
      const message = `Document revision conflict: expected ${command.baseRevision}, current ${state.revision}`
      return {
        canApply: false,
        action: command.action,
        filePath: state.filePath,
        engine: engineForKind(state.kind),
        baseRevision: state.revision,
        locationLabel: '',
        summary: message,
        hunks: [],
        error: message,
      }
    }
    const { generateDocumentPreview } = await documentPreviewLoader.load()
    return generateDocumentPreview(
      {
        kind: state.kind,
        filePath: state.filePath,
        engine: engineForKind(state.kind),
        revision: state.revision,
        superdoc: state.superdoc,
        workbook: state.workbook,
        codeEditor: state.codeEditor,
        pdfAdapter: state.pdfAdapter,
        pdfText: state.pdfText,
        plainText: state.plainText,
      },
      command,
      normalizeBatchSubCommand,
    )
  },

  async locate(target: DocumentLocateTarget): Promise<boolean> {
    if (
      target.filePath
      && state.filePath
      && !isSamePath(target.filePath, state.filePath)
    ) {
      return false
    }

    const locateCommand: AgentEditCommand = {
      action: 'readDocument',
      operationId: crypto.randomUUID(),
      ...(target.searchText ? { text: target.searchText } : {}),
    }

    if (state.kind === 'word') {
      const position = target.position
      if (!position && !target.searchText) return false
      emitDocumentEvent('cursor-moved', locateCommand, {
        position,
        text: target.searchText,
      })
      return true
    }

    if (state.kind === 'excel') {
      const expectedGeneration = documentGeneration
      const excelOps = await excelDocumentOpsLoader.load()
      if (documentGeneration !== expectedGeneration || state.kind !== 'excel') {
        return false
      }
      const parsedRef = typeof target.position?.ref === 'string'
        ? excelOps.parseA1Ref(target.position.ref)
        : null
      const sheetName = target.position?.sheet ?? target.range?.start.sheet ?? parsedRef?.sheet
      const startRow = target.range?.start.row ?? target.position?.row ?? parsedRef?.row
      const startCol = target.range?.start.col ?? target.position?.col ?? parsedRef?.col
      const endRow = target.range?.end?.row ?? startRow
      const endCol = target.range?.end?.col ?? startCol
      if (sheetName === undefined && (startRow === undefined || startCol === undefined)) {
        return false
      }

      let resolvedRef: string | undefined
      if (startRow !== undefined && startCol !== undefined) {
        resolvedRef = target.position?.ref ?? excelOps.formatA1Ref(startRow, startCol)
      } else if (target.position?.ref) {
        resolvedRef = target.position.ref
      }

      const position: DocumentPosition = {
        ...(sheetName !== undefined ? { sheet: sheetName } : {}),
        ...(startRow !== undefined ? { row: startRow } : {}),
        ...(startCol !== undefined ? { col: startCol } : {}),
        ...(resolvedRef !== undefined ? { ref: resolvedRef } : {}),
      }

      if (state.workbook) {
        try {
          const allSheets = state.workbook.getAllSheets?.() ?? []
          const targetSheet = sheetName
            ? (allSheets.find((s) => s.name === sheetName)
              ?? allSheets.find((s) => s.name?.toLowerCase() === sheetName.toLowerCase()))
            : (allSheets.find((s) => Number(s.status) === 1) ?? allSheets[0])

          if (targetSheet?.id && Number(targetSheet.status) !== 1 && typeof state.workbook.activateSheet === 'function') {
            state.workbook.activateSheet({ id: targetSheet.id })
          }

          if (typeof startRow === 'number' && typeof startCol === 'number') {
            const r0 = Math.max(0, Math.min(startRow, endRow ?? startRow))
            const r1 = Math.max(r0, endRow ?? startRow)
            const c0 = Math.max(0, Math.min(startCol, endCol ?? startCol))
            const c1 = Math.max(c0, endCol ?? startCol)
            const sheetOpts = targetSheet?.id ? { id: targetSheet.id } : undefined
            if (typeof state.workbook.setSelection === 'function') {
              state.workbook.setSelection([{ row: [r0, r1], column: [c0, c1] }], sheetOpts)
            }
            if (typeof state.workbook.scroll === 'function') {
              state.workbook.scroll({
                targetRow: Math.max(0, r0 - 2),
                targetColumn: Math.max(0, c0 - 1),
              })
            }
          }
        } catch {
          /* Best-effort direct workbook locate must not throw. */
        }
      }

      emitDocumentEvent('cursor-moved', locateCommand, {
        position,
        ...(target.range ? { range: target.range } : {}),
      })
      return true
    }

    if (state.kind === 'pdf') {
      const detailed = await this.locateDetailed(target)
      return detailed.ok
    }

    if (state.kind === 'text' && state.codeEditor) {
      let lineNumber = target.position?.line
      let column = target.position?.column ?? 1

      if (lineNumber === undefined) {
        const content = state.codeEditor.getValue()
        let offset = target.position?.offset
        if (offset === undefined && target.searchText) {
          const idx = content.indexOf(target.searchText)
          if (idx >= 0) offset = idx
        }
        if (typeof offset === 'number' && Number.isFinite(offset)) {
          const clamped = Math.max(0, Math.min(offset, content.length))
          const before = content.slice(0, clamped)
          const parts = before.split('\n')
          lineNumber = parts.length
          column = (parts[parts.length - 1]?.length ?? 0) + 1
        }
      }

      if (typeof lineNumber !== 'number' || !Number.isFinite(lineNumber)) return false
      const maxLine = Math.max(1, state.codeEditor.getLineCount())
      const clampedLine = Math.max(1, Math.min(Math.floor(lineNumber), maxLine))
      const maxCol = Math.max(1, state.codeEditor.getLineMaxColumn(clampedLine))
      const clampedCol = Math.max(1, Math.min(Math.floor(column), maxCol))
      state.codeEditor.setPosition({ lineNumber: clampedLine, column: clampedCol })
      state.codeEditor.revealPositionInCenter({ lineNumber: clampedLine, column: clampedCol })
      emitDocumentEvent('cursor-moved', locateCommand, {
        position: { line: clampedLine, column: clampedCol },
        text: target.searchText,
      })
      return true
    }

    if (state.kind === 'text') {
      const line = target.position?.line
      const column = target.position?.column
      const offset = target.position?.offset
      const searchText = target.searchText
      if (line === undefined && offset === undefined && !searchText) return false

      const handled = plainTextLocateHandler
        ? plainTextLocateHandler({ line, column, offset, searchText })
        : true
      emitDocumentEvent('cursor-moved', locateCommand, {
        position: {
          ...(line !== undefined ? { line } : {}),
          ...(column !== undefined ? { column } : {}),
          ...(offset !== undefined ? { offset } : {}),
        },
        text: searchText,
      })
      return handled
    }

    return false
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
    state.wordDocumentMode = 'editing'
    state.superdoc = null
    state.workbook = null
    state.codeEditor = null
    state.pdfAdapter = null
    state.pdfText = ''
    state.presentationText = ''
    presentationTextProvider = null
    state.plainText = ''
    wordEditHandler = null
    plainTextLocateHandler = null
    notifyWordDocumentModeListeners()
  },

  isAgentMutating(): boolean {
    return agentMutating
  },

  beginRun(runId: string, filePath: string | null): void {
    const mountedSameFile = Boolean(
      filePath !== null && state.filePath !== null && isSamePath(state.filePath, filePath),
    )
    const key = targetBindingKey(filePath)
    const targets = new Map<string, TargetBinding>()
    targets.set(key, {
      filePath,
      pathKey: key,
      generation: mountedSameFile ? documentGeneration : null,
      ...(mountedSameFile ? { baseRevision: state.revision } : {}),
    })
    runTargetBindings.set(runId, targets)
  },

  bindRunTarget(runId: string, filePath: string | null, baseRevision?: number): void {
    const mountedSameFile = Boolean(
      filePath !== null && state.filePath !== null && isSamePath(state.filePath, filePath),
    )
    const key = targetBindingKey(filePath)
    let targets = runTargetBindings.get(runId)
    if (!targets) {
      targets = new Map<string, TargetBinding>()
      runTargetBindings.set(runId, targets)
    }
    const resolvedRevision = baseRevision !== undefined
      ? baseRevision
      : mountedSameFile
        ? state.revision
        : undefined
    targets.set(key, {
      filePath,
      pathKey: key,
      generation: mountedSameFile ? documentGeneration : null,
      ...(resolvedRevision !== undefined ? { baseRevision: resolvedRevision } : {}),
    })
  },

  getRunTargetBinding(runId: string, filePath?: string | null): TargetBinding | undefined {
    const targets = runTargetBindings.get(runId)
    if (!targets) return undefined
    if (filePath !== undefined) {
      return targets.get(targetBindingKey(filePath))
    }
    return resolveBoundTarget(runId)
  },

  rollbackOperation(rollbackToken: string): DocumentOperationResult {
    const snapshot = rollbackSnapshots.get(rollbackToken)
    if (!snapshot) {
      return {
        success: false,
        changed: false,
        errorCode: 'ROLLBACK_TOKEN_NOT_FOUND',
        error: 'Rollback token not found or already consumed',
      }
    }
    if (
      snapshot.generation !== documentGeneration
      || !snapshot.filePath
      || !state.filePath
      || !isSamePath(snapshot.filePath, state.filePath)
    ) {
      return {
        success: false,
        changed: false,
        stale: true,
        errorCode: 'STALE_DOCUMENT_TARGET',
        error: 'STALE_DOCUMENT_TARGET',
      }
    }
    rollbackSnapshots.delete(rollbackToken)
    if (snapshot.kind === 'text') {
      invokeWithSyncSuppression(() => {
        if (state.codeEditor && snapshot.codeText !== undefined) {
          const endLineNumber = Math.max(1, state.codeEditor.getLineCount())
          const endColumn = Math.max(1, state.codeEditor.getLineMaxColumn(endLineNumber))
          state.codeEditor.executeEdits('agent-rollback', [
            {
              range: { startLineNumber: 1, startColumn: 1, endLineNumber, endColumn },
              text: snapshot.codeText,
            },
          ])
          state.codeEditor.pushUndoStop?.()
        }
        state.plainText = snapshot.plainText
        notifyPlainTextListeners()
      })
      state.revision += 1
      emitDocumentEvent('operation-undone', { action: 'replaceText' }, {
        revision: state.revision,
      })
      emitDocumentEvent('revision-changed', { action: 'replaceText' }, {
        revision: state.revision,
      })
      return {
        success: true,
        changed: true,
        rolledBack: true,
        revision: state.revision,
      }
    }
    return {
      success: false,
      changed: false,
      error: 'Unsupported rollback kind',
    }
  },

  endRun(runId: string): void {
    // A queued callback must not resurrect an already settled run.
    operationQueue.cancelRun(runId)
    runTargetBindings.delete(runId)
    notifyRunEndListeners(runId)
  },

  async locateDetailed(target: DocumentLocateTarget): Promise<LocateResult> {
    if (
      target.filePath
      && state.filePath
      && !isSamePath(target.filePath, state.filePath)
    ) {
      return {
        ok: false,
        code: 'NOT_FOUND',
        error: 'Target file path does not match the active document.',
      }
    }

    if (state.kind !== 'pdf') {
      const ok = await this.locate(target)
      if (ok) {
        return { ok: true }
      }
      return { ok: false, code: 'NOT_FOUND', error: 'Locate target could not be resolved.' }
    }

    const docVersion = currentPdfDocVersion()
    if (target.docVersion !== undefined && target.docVersion !== docVersion) {
      return {
        ok: false,
        code: 'STALE_VERSION',
        error: 'PDF document version has changed since this locate target was created.',
        docVersion,
      }
    }

    const page = target.position?.page
    if (typeof page !== 'number' || !Number.isFinite(page) || !Number.isInteger(page) || page < 1) {
      return {
        ok: false,
        code: 'NOT_FOUND',
        error: 'Invalid PDF page number.',
        docVersion,
      }
    }

    const totalPages = state.pdfAdapter && typeof state.pdfAdapter.getPageCount === 'function'
      ? state.pdfAdapter.getPageCount()
      : 0
    if (totalPages > 0 && page > totalPages) {
      return {
        ok: false,
        code: 'NOT_FOUND',
        error: `Page ${page} is out of bounds (total pages: ${totalPages}).`,
        docVersion,
      }
    }

    const locateCommand: AgentEditCommand = {
      action: 'readDocument',
      operationId: crypto.randomUUID(),
      ...(target.searchText ? { text: target.searchText } : {}),
    }

    if (state.pdfAdapter && typeof state.pdfAdapter.locateMatch === 'function') {
      const matchResult = await state.pdfAdapter.locateMatch({
        page,
        ...(target.bbox ? { bbox: target.bbox } : {}),
        ...(target.searchText ? { searchText: target.searchText } : {}),
        ...(target.matchIndex !== undefined ? { matchIndex: target.matchIndex } : {}),
        ...(target.docVersion !== undefined ? { docVersion: target.docVersion } : {}),
      })
      if (!matchResult.ok) {
        return matchResult
      }
      const resolvedPage = matchResult.page ?? page
      const resolvedBbox = matchResult.bbox ?? target.bbox
      emitDocumentEvent('cursor-moved', locateCommand, {
        position: { page: resolvedPage },
        text: target.searchText,
        ...(resolvedBbox ? { bbox: resolvedBbox } : {}),
        ...(target.matchIndex !== undefined ? { matchIndex: target.matchIndex } : {}),
        docVersion: matchResult.docVersion ?? docVersion,
      })
      return matchResult
    }

    try {
      state.pdfAdapter?.goToPage?.(page)
    } catch (cause) {
      console.warn('[DocumentBridge] Best-effort PDF page locate failed:', cause)
    }
    emitDocumentEvent('cursor-moved', locateCommand, {
      position: { page },
      text: target.searchText,
      ...(target.bbox ? { bbox: target.bbox } : {}),
      ...(target.matchIndex !== undefined ? { matchIndex: target.matchIndex } : {}),
      docVersion,
    })
    return {
      ok: true,
      page,
      ...(target.bbox ? { bbox: target.bbox } : {}),
      docVersion,
    }
  },

  getDocumentGeneration(): number {
    return documentGeneration
  },

  isRunCancelled(runId?: string): boolean {
    return operationQueue.isCancelled(runId)
  },

  isOperationCancelled(operationId?: string): boolean {
    return operationQueue.isOperationCancelled(operationId)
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
    const runId = operation.runId
    const hasRunId = typeof runId === 'string' && runId.trim().length > 0
    const boundTarget = hasRunId ? resolveBoundTarget(runId, operation.targetPath) : undefined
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
      const expectedGen = boundTarget ? boundTarget.generation : generation
      return expectedGen !== null
        && expectedGen === documentGeneration
        && Boolean(target && state.filePath && isSamePath(target, state.filePath) && isSelected(target))
    }
    return operationQueue.enqueue(
      { operationId, runId: command.runId },
      async () => {
        if (!stillCurrent()) return stale()
        const expectedRevision = operation.baseRevision !== undefined
          ? operation.baseRevision
          : boundTarget?.baseRevision
        if (
          operation.action !== 'readDocument'
          && expectedRevision !== undefined
          && expectedRevision !== state.revision
        ) {
          const message = `Document revision conflict: expected ${expectedRevision}, current ${state.revision}`
          emitDocumentEvent('conflict', operation, {
            baseRevision: expectedRevision,
            message,
          })
          return {
            success: false,
            operationId,
            revision: state.revision,
            errorCode: 'REVISION_CONFLICT',
            error: message,
          }
        }
        const needsExcelOps = state.kind === 'excel'
          || operation.action === 'setCellValue'
          || operation.action === 'setCells'
        const needsExcelFingerprint = state.kind === 'excel' && operation.action !== 'readDocument'
        let excelOps: ExcelDocumentOpsModule | undefined
        if (needsExcelOps) {
          if (needsExcelFingerprint) {
            const [loadedExcelOps] = await Promise.all([
              excelDocumentOpsLoader.load(),
              loadFingerprintExcelSheets(),
            ])
            excelOps = loadedExcelOps
          } else {
            excelOps = await excelDocumentOpsLoader.load()
          }
          if (!stillCurrent()) {
            return stale()
          }
          if (
            operation.action !== 'readDocument'
            && expectedRevision !== undefined
            && expectedRevision !== state.revision
          ) {
            const message = `Document revision conflict: expected ${expectedRevision}, current ${state.revision}`
            emitDocumentEvent('conflict', operation, {
              baseRevision: expectedRevision,
              message,
            })
            return { success: false, operationId, revision: state.revision, error: message }
          }
        }
        if (
          operation.action !== 'readDocument'
          && state.kind === 'excel'
          && excelOps
          && excelOps.isExcelWorkbookEditingCell(state.workbook)
        ) {
          const message = excelOps.EXCEL_CELL_EDIT_IN_PROGRESS_ERROR
          emitDocumentEvent('conflict', operation, {
            baseRevision: expectedRevision ?? state.revision,
            message,
          })
          return {
            success: false,
            changed: false,
            operationId,
            revision: state.revision,
            error: message,
          }
        }
        if (boundTarget && boundTarget.baseRevision === undefined) {
          boundTarget.baseRevision = state.revision
        }
        emitDocumentEvent('operation-prepared', operation, {
          baseRevision: state.revision,
          position: positionForCommand(operation, excelOps),
        })
        let appliedMutation = false
        let excelMutatedOrRolledBack = false
        const isMutatingOp = operation.action !== 'readDocument'
        const preEditSnapshot: ActiveTabRollbackSnapshot | null =
          isMutatingOp && state.kind === 'text' && state.filePath !== null
            ? {
                filePath: state.filePath,
                pathKey: targetBindingKey(state.filePath),
                generation: documentGeneration,
                kind: 'text',
                plainText: state.plainText,
                ...(state.codeEditor ? { codeText: state.codeEditor.getValue() } : {}),
              }
            : null
        try {
          // A listener can switch tabs synchronously while handling preparation.
          if (!stillCurrent()) return stale()
          const revisionBeforeExec = state.revision
          const expectedGeneration = (boundTarget ? boundTarget.generation : generation) ?? documentGeneration
          const executionGuard: ExecutionGuard = {
            stillCurrent,
            expectedGeneration,
            isCancelled: () => {
              if (operationQueue.isCancelled(operation.runId)) {
                return 'AGENT_RUN_CANCELLED'
              }
              if (operationQueue.isOperationCancelled(operation.operationId)) {
                operationQueue.clearOperation(operation.operationId)
                return 'AGENT_OPERATION_CANCELLED'
              }
              return null
            },
          }
          if (isMutatingOp) {
            lastAgentWorkbookFingerprint = null
            agentMutating = true
            suppressUserRevision = state.kind !== 'pdf'
          }
          const result = await executeVisibleCommand(operation, executionGuard)
          if (!stillCurrent()) return stale()
          const normalized = (result && typeof result === 'object')
            ? result as DocumentOperationResult
            : { success: true, result } as DocumentOperationResult
          if (normalized.stale === true && normalized.error === 'STALE_DOCUMENT_TARGET') {
            return stale()
          }
          if (!normalized.success) {
            if (
              operation.action !== 'readDocument'
              && normalized.changed === true
              && normalized.rolledBack !== true
            ) {
              appliedMutation = true
              state.revision += 1
              emitDocumentEvent('revision-changed', operation, { revision: state.revision })
            }
            if (
              operation.action !== 'readDocument'
              && (normalized.changed === true || normalized.rolledBack === true)
            ) {
              excelMutatedOrRolledBack = true
            }
            emitDocumentEvent('operation-rejected', operation, { message: normalized.error })
            return { ...normalized, operationId, revision: state.revision }
          }
          const userEditedDuringExec = state.revision !== revisionBeforeExec
          appliedMutation = operation.action !== 'readDocument' && normalized.changed !== false
          let rollbackToken: string | undefined
          if (appliedMutation) {
            excelMutatedOrRolledBack = true
            state.revision += 1
            if (preEditSnapshot) {
              rollbackToken = recordRollbackSnapshot(preEditSnapshot)
            }
          }
          const appliedPosition = appliedMutation
            ? (positionFromResult(normalized, excelOps) ?? positionForCommand(operation, excelOps))
            : undefined
          const appliedRange = appliedMutation ? rangeFromResult(normalized, excelOps) : undefined
          emitDocumentEvent('operation-applied', operation, {
            revision: state.revision,
            position: appliedPosition,
            ...(appliedRange ? { range: appliedRange } : {}),
          })
          if (appliedMutation) emitDocumentEvent('revision-changed', operation, { revision: state.revision })
          if (boundTarget && operation.runId && !operationQueue.isCancelled(operation.runId) && !userEditedDuringExec) {
            boundTarget.baseRevision = state.revision
          }
          return {
            ...normalized,
            operationId,
            revision: state.revision,
            ...(rollbackToken ? { rollbackToken } : {}),
          }
        } catch (error) {
          if (operation.action !== 'readDocument' && state.kind === 'excel') {
            excelMutatedOrRolledBack = true
          }
          if (!stillCurrent()) return stale()
          const message = errorMessage(error)
          emitDocumentEvent('operation-rejected', operation, { message })
          return { success: false, operationId, revision: state.revision, error: message }
        } finally {
          const expectedGen = boundTarget ? boundTarget.generation : generation
          if (expectedGen === documentGeneration) {
            agentMutating = false
            suppressUserRevision = false
          }
          if (
            (appliedMutation || excelMutatedOrRolledBack)
            && stillCurrent()
            && state.kind === 'excel'
          ) {
            lastAgentWorkbookFingerprint = computeCurrentWorkbookFingerprint()
          }
        }
      },
    )
  },

  cancelRun(runId: string): void {
    operationQueue.cancelRun(runId)
    const targets = runTargetBindings.get(runId)
    if (targets) {
      for (const binding of targets.values()) {
        binding.baseRevision = undefined
      }
    }
    emitDocumentEvent('run-cancelled', { action: 'readDocument', runId }, { message: 'AGENT_RUN_CANCELLED' })
  },

  cancelOperation(operationId: string): void {
    operationQueue.cancelOperation(operationId)
  },

  markUserEdit(): void {
    if (suppressUserRevision) return
    if (lastAgentWorkbookFingerprint !== null) {
      const expectedFingerprint = lastAgentWorkbookFingerprint
      lastAgentWorkbookFingerprint = null
      const currentFingerprint = computeCurrentWorkbookFingerprint()
      if (currentFingerprint !== null && currentFingerprint === expectedFingerprint) {
        return
      }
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

interface BatchValidationVirtualState {
  word?: VirtualWordBlocks
  excel?: VirtualExcelSheetOverlay
  pdf?: VirtualPdfDocument
}

function validateBatchSubCommand(
  sub: AgentEditCommand,
  virtualState?: BatchValidationVirtualState,
  virtualBatchModule?: VirtualBatchStateModule,
): string | null {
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
    if (!virtualBatchModule) {
      return 'Excel batch validator not loaded'
    }
    const overlay = virtualState?.excel ?? virtualBatchModule.createVirtualExcelSheetOverlay()
    const step = virtualBatchModule.stepVirtualExcelBatch(state.workbook, overlay, sub)
    if (!step.ok) {
      return step.error
    }
    if (virtualState) {
      virtualState.excel = step.nextOverlay
    }
    return null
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
    if (!virtualBatchModule) {
      return 'Word batch validator not loaded'
    }
    const wordState = virtualState?.word ?? virtualBatchModule.createVirtualWordBlocks(state.superdoc?.activeEditor)
    const step = virtualBatchModule.stepVirtualWordBatch(state.superdoc?.activeEditor, wordState, sub)
    if (!step.ok) {
      return step.error
    }
    if (virtualState) {
      virtualState.word = step.nextState
    }
    return null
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
    if (virtualState?.pdf && virtualBatchModule) {
      const step = virtualBatchModule.stepVirtualPdfBatch(virtualState.pdf, sub)
      if (!step.ok) {
        return step.error
      }
      virtualState.pdf = step.nextState
      return null
    }
  }
  return null
}

async function executeBatchEdits(
  command: AgentEditCommand,
  guard?: ExecutionGuard,
): Promise<DocumentOperationResult> {
  const expectedGeneration = guard?.expectedGeneration ?? documentGeneration
  const isSameGeneration = () => documentGeneration === expectedGeneration
  const isStillCurrent = () => (guard ? guard.stillCurrent() : isSameGeneration())
  const checkCancelled = (): CancellationErrorCode | null => {
    if (guard) return guard.isCancelled()
    if (operationQueue.isCancelled(command.runId)) {
      return 'AGENT_RUN_CANCELLED'
    }
    if (operationQueue.isOperationCancelled(command.operationId)) {
      operationQueue.clearOperation(command.operationId)
      return 'AGENT_OPERATION_CANCELLED'
    }
    return null
  }
  const staleResult = (): DocumentOperationResult => ({
    success: false,
    stale: true,
    error: 'STALE_DOCUMENT_TARGET',
  })

  const items = Array.isArray(command.edits) ? command.edits : []
  if (items.length === 0) {
    return { success: false, changed: false, error: 'batch_edits requires a non-empty edits array' }
  }

  const batchExpectedRevision = state.revision

  // Pre-validate every sub-command against a pure sequential virtual state before mutating edit #1.
  const needsVirtualBatchState =
    state.kind === 'word' || state.kind === 'excel' || state.kind === 'pdf' || Boolean(state.workbook)
  const virtualBatchModule = needsVirtualBatchState ? await virtualBatchStateLoader.load() : undefined
  if (!isStillCurrent()) {
    return staleResult()
  }
  let initialPdfVirtualState: VirtualPdfDocument | undefined
  if (
    state.kind === 'pdf'
    && virtualBatchModule
    && state.pdfAdapter
    && typeof state.pdfAdapter.captureVirtualSnapshot === 'function'
  ) {
    const pdfReady = typeof state.pdfAdapter.isReady !== 'function' || state.pdfAdapter.isReady()
    const pdfEditable = typeof state.pdfAdapter.canEdit !== 'function' || state.pdfAdapter.canEdit()
    if (pdfReady && pdfEditable) {
      try {
        const pdfSnapshot = await state.pdfAdapter.captureVirtualSnapshot()
        if (!isStillCurrent()) {
          return staleResult()
        }
        if (state.revision !== batchExpectedRevision) {
          return {
            success: false,
            changed: false,
            appliedCount: 0,
            failedIndex: 0,
            error: `Document revision conflict: expected ${batchExpectedRevision}, current ${state.revision}`,
            results: [],
          }
        }
        initialPdfVirtualState = virtualBatchModule.createVirtualPdfDocument(pdfSnapshot)
      } catch (cause) {
        if (!isStillCurrent()) {
          return staleResult()
        }
        return {
          success: false,
          changed: false,
          appliedCount: 0,
          failedIndex: 0,
          error: errorMessage(cause),
          results: [],
        }
      }
    }
  }
  const virtualBatchState: BatchValidationVirtualState = {
    word: state.kind === 'word' && virtualBatchModule
      ? virtualBatchModule.createVirtualWordBlocks(state.superdoc?.activeEditor)
      : undefined,
    excel: state.kind === 'excel' && virtualBatchModule
      ? virtualBatchModule.createVirtualExcelSheetOverlay()
      : undefined,
    pdf: initialPdfVirtualState,
  }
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
    const validationError = validateBatchSubCommand(sub, virtualBatchState, virtualBatchModule)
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
  const batchFilePath = state.filePath
  const batchGeneration = documentGeneration
  const batchExcelOps = batchKind === 'excel' ? await excelDocumentOpsLoader.load() : null
  const batchWordOps = batchKind === 'word' ? await wordDocumentOpsLoader.load() : null
  if (!isStillCurrent()) {
    return staleResult()
  }
  const codeEditorSnapshot = batchKind === 'text' ? state.codeEditor : null
  const plainTextSnapshot = batchKind === 'text' ? state.plainText : null
  if (codeEditorSnapshot) {
    codeEditorSnapshot.pushUndoStop?.()
  }
  const codeValueSnapshot = codeEditorSnapshot ? codeEditorSnapshot.getValue() : null
  const codePositionSnapshot = codeEditorSnapshot ? codeEditorSnapshot.getPosition() : null
  const codeVersionSnapshot = codeEditorSnapshot?.getAlternativeVersionId?.() ?? null
  const codeHistorySnapshot = codeEditorSnapshot?.captureHistorySnapshot?.() ?? null
  let codeAppliedSteps = 0
  const bufferPlainTextNotifications = batchKind === 'text'

  const excelRollbackEntries: ExcelCellRollbackEntry[] = []
  const excelUndoDepthBefore = batchKind === 'excel' && batchExcelOps
    ? batchExcelOps.getExcelUndoDepth(state.workbook)
    : null
  let excelAppliedSteps = 0
  let excelRollbackSupported = Boolean(
    batchKind === 'excel' && state.workbook && typeof state.workbook.setCellValue === 'function',
  )

  const wordEditorSnapshot = batchKind === 'word' ? (state.superdoc?.activeEditor ?? null) : null
  const wordTracker: WordBatchRollbackTracker | null = wordEditorSnapshot && batchWordOps
    ? batchWordOps.beginWordBatchTracking(wordEditorSnapshot)
    : null

  const pdfAdapterSnapshot = batchKind === 'pdf' ? state.pdfAdapter : null
  let pdfAppliedSteps = 0
  const pdfMutatedBodyPages = new Set<number>()
  let pdfRollbackDegraded = false
  let pdfBatchActive = false

  if (bufferPlainTextNotifications) {
    suppressPlainTextNotifications = true
    plainTextNotificationPending = false
  }

  const restoreSnapshot = async (): Promise<boolean> => {
    const sameFilePath = state.filePath === batchFilePath
      || (state.filePath !== null && batchFilePath !== null && isSamePath(state.filePath, batchFilePath))
    if (state.kind !== batchKind || !sameFilePath || !isSameGeneration() || !isStillCurrent()) {
      return false
    }
    if (batchKind === 'text') {
      if (codeEditorSnapshot && codeValueSnapshot !== null) {
        if (state.codeEditor !== codeEditorSnapshot) return false
        if (codeEditorSnapshot.getValue() !== codeValueSnapshot) {
          let restoredViaUndo = false
          if (typeof codeEditorSnapshot.undo === 'function') {
            const maxUndoSteps = Math.max(codeAppliedSteps + 2, 16)
            const hasVersionId = codeVersionSnapshot !== null
              && typeof codeEditorSnapshot.getAlternativeVersionId === 'function'
            for (let step = 0; step < maxUndoSteps; step++) {
              if (hasVersionId) {
                if (codeEditorSnapshot.getAlternativeVersionId!() === codeVersionSnapshot) break
              } else if (codeEditorSnapshot.getValue() === codeValueSnapshot) {
                break
              }
              const beforeVer = hasVersionId ? codeEditorSnapshot.getAlternativeVersionId!() : null
              const beforeVal = codeEditorSnapshot.getValue()
              codeEditorSnapshot.undo()
              const afterVer = hasVersionId ? codeEditorSnapshot.getAlternativeVersionId!() : null
              const afterVal = codeEditorSnapshot.getValue()
              if (afterVal === beforeVal && (!hasVersionId || afterVer === beforeVer)) {
                break
              }
            }
            const versionMatches = !hasVersionId
              || codeEditorSnapshot.getAlternativeVersionId!() === codeVersionSnapshot
            if (codeEditorSnapshot.getValue() === codeValueSnapshot && versionMatches) {
              restoredViaUndo = true
              if (typeof codeEditorSnapshot.truncateRedoToSnapshot === 'function') {
                try {
                  const truncated = codeEditorSnapshot.truncateRedoToSnapshot(codeHistorySnapshot)
                  if (!truncated) {
                    console.warn('[DocumentBridge] CodeEditor redo branch truncation returned false after rollback')
                  }
                } catch (error) {
                  console.warn('[DocumentBridge] CodeEditor redo branch truncation failed after rollback:', error)
                }
              }
              codeEditorSnapshot.pushUndoStop?.()
            } else {
              console.warn('[DocumentBridge] CodeEditor native undo rollback was incomplete; falling back to forward edit restoration')
            }
          }
          if (!restoredViaUndo) {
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
      const liveWorkbook = state.workbook
      if (
        !excelRollbackSupported
        || !batchExcelOps
        || documentGeneration !== batchGeneration
        || state.kind !== 'excel'
        || !liveWorkbook
        || typeof liveWorkbook.setCellValue !== 'function'
      ) {
        return false
      }
      return batchExcelOps.rollbackExcelBatch(liveWorkbook, excelRollbackEntries, {
        undoDepthBefore: excelUndoDepthBefore,
        appliedSteps: excelAppliedSteps,
      })
    }

    if (batchKind === 'word') {
      if (!wordEditorSnapshot || !wordTracker || !batchWordOps || state.superdoc?.activeEditor !== wordEditorSnapshot) {
        return false
      }
      return batchWordOps.rollbackWordBatch(wordEditorSnapshot, wordTracker)
    }

    if (batchKind === 'pdf') {
      const undoSteps = pdfAdapterSnapshot?.undoSteps
      if (
        !pdfAdapterSnapshot
        || typeof undoSteps !== 'function'
        || state.pdfAdapter !== pdfAdapterSnapshot
        || pdfAppliedSteps <= 0
      ) {
        return false
      }
      try {
        const undone = await invokeWithSyncSuppression(() => (
          undoSteps.call(pdfAdapterSnapshot, pdfAppliedSteps, [...pdfMutatedBodyPages])
        ))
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

  const cancelBatch = async (
    cancelError: CancellationErrorCode,
    failedIndex: number,
  ): Promise<DocumentOperationResult> => {
    const hasMutated = anyChanged
      || excelRollbackEntries.length > 0
      || (wordTracker !== null && wordTracker.appliedSteps > 0)
    const rolledBack = hasMutated && isSameGeneration() ? await restoreSnapshot() : false
    if (!isStillCurrent()) {
      return staleResult()
    }
    return {
      success: false,
      cancelled: true,
      changed: rolledBack ? false : hasMutated,
      rolledBack,
      appliedCount: rolledBack ? 0 : appliedCount,
      failedIndex,
      error: cancelError,
      results,
    }
  }

  const abortOnRevisionConflict = async (
    failedIndex: number,
  ): Promise<DocumentOperationResult> => {
    const hasMutated = anyChanged
      || excelRollbackEntries.length > 0
      || (wordTracker !== null && wordTracker.appliedSteps > 0)
    let rolledBack = false
    if (hasMutated && isSameGeneration()) {
      rolledBack = await restoreSnapshot()
    }
    if (!isStillCurrent()) {
      return staleResult()
    }
    const conflictError = `Document revision conflict: expected ${batchExpectedRevision}, current ${state.revision}`
    return {
      success: false,
      changed: rolledBack ? false : hasMutated,
      rolledBack,
      appliedCount: rolledBack ? 0 : appliedCount,
      failedIndex,
      error: conflictError,
      results,
    }
  }

  try {
    const beginBatch = pdfAdapterSnapshot?.beginBatch
    if (batchKind === 'pdf' && pdfAdapterSnapshot && typeof beginBatch === 'function') {
      await invokeWithSyncSuppression(() => beginBatch.call(pdfAdapterSnapshot))
      pdfBatchActive = true
    }
    for (let i = 0; i < subCommands.length; i++) {
      if (!isStillCurrent()) {
        return staleResult()
      }
      const preStepCancelError = checkCancelled()
      if (preStepCancelError) {
        return await cancelBatch(preStepCancelError, i)
      }
      if (state.revision !== batchExpectedRevision) {
        return await abortOnRevisionConflict(i)
      }

      const sub = subCommands[i]
      let stepExcelEntries: ExcelCellRollbackEntry[] | null = null
      if (
        batchKind === 'excel'
        && excelRollbackSupported
        && (sub.action === 'setCellValue' || sub.action === 'setCells')
      ) {
        const liveWorkbook = documentGeneration === batchGeneration && state.kind === 'excel'
          ? state.workbook
          : null
        if (!liveWorkbook || !batchExcelOps || typeof liveWorkbook.setCellValue !== 'function') {
          excelRollbackSupported = false
        } else {
          stepExcelEntries = batchExcelOps.captureExcelCommandRollbackEntries(liveWorkbook, sub)
          if (stepExcelEntries === null) {
            excelRollbackSupported = false
          }
        }
      }

      let res: unknown
      try {
        res = await executeVisibleCommand(sub, guard)
      } catch (error) {
        if (!isStillCurrent()) {
          return staleResult()
        }
        if (stepExcelEntries && stepExcelEntries.length > 0) {
          excelRollbackEntries.push(...stepExcelEntries)
        }
        if (batchKind === 'text' && codeEditorSnapshot) {
          codeAppliedSteps += 1
        }
        const catchCancelError = checkCancelled()
        const hasMutated = anyChanged
          || excelRollbackEntries.length > 0
          || (wordTracker !== null && wordTracker.appliedSteps > 0)
        const rolledBack = hasMutated && isSameGeneration() ? await restoreSnapshot() : false
        if (!isStillCurrent()) {
          return staleResult()
        }
        return {
          success: false,
          ...(catchCancelError ? { cancelled: true } : {}),
          changed: rolledBack ? false : hasMutated,
          rolledBack,
          appliedCount: rolledBack ? 0 : appliedCount,
          failedIndex: i,
          error: catchCancelError ?? errorMessage(error),
          results,
        }
      }
      if (!isStillCurrent()) {
        return staleResult()
      }
      const normalized = (res && typeof res === 'object')
        ? res as DocumentOperationResult
        : { success: true, result: res } as DocumentOperationResult
      results.push({ index: i, action: sub.action, ...normalized })
      if (!normalized.success) {
        if (normalized.changed === true) {
          anyChanged = true
          if (batchKind === 'text' && codeEditorSnapshot) {
            codeAppliedSteps += 1
          }
          if (batchKind === 'excel') {
            excelAppliedSteps += 1
            if (stepExcelEntries && stepExcelEntries.length > 0) {
              excelRollbackEntries.push(...stepExcelEntries)
            }
          }
          if (batchKind === 'pdf') {
            pdfRollbackDegraded = true
          }
        }
        const failCancelError = checkCancelled()
        const hasMutated = anyChanged
          || excelRollbackEntries.length > 0
          || (wordTracker !== null && wordTracker.appliedSteps > 0)
        const rolledBack = hasMutated && isSameGeneration()
          ? await restoreSnapshot()
          : Boolean(!hasMutated && normalized.rolledBack === true)
        if (!isStillCurrent()) {
          return staleResult()
        }
        return {
          success: false,
          ...(failCancelError ? { cancelled: true } : {}),
          changed: rolledBack ? false : hasMutated,
          rolledBack,
          appliedCount: rolledBack ? 0 : appliedCount,
          failedIndex: i,
          error: failCancelError ?? normalized.error ?? `Edit #${i + 1} failed`,
          results,
        }
      }
      if (normalized.changed !== false && sub.action !== 'readDocument') {
        anyChanged = true
        appliedCount += 1
        if (batchKind === 'text' && codeEditorSnapshot) {
          codeAppliedSteps += 1
        }
        if (batchKind === 'excel') {
          excelAppliedSteps += 1
          if (stepExcelEntries && stepExcelEntries.length > 0) {
            excelRollbackEntries.push(...stepExcelEntries)
          }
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
      const postStepCancelError = checkCancelled()
      if (postStepCancelError) {
        return await cancelBatch(postStepCancelError, i)
      }
    }

    if (codeEditorSnapshot && isSameGeneration()) {
      codeEditorSnapshot.pushUndoStop?.()
    }
    if (bufferPlainTextNotifications && isSameGeneration()) {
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
    const endBatch = pdfAdapterSnapshot?.endBatch
    if (pdfBatchActive && pdfAdapterSnapshot && typeof endBatch === 'function') {
      try {
        await invokeWithSyncSuppression(() => endBatch.call(pdfAdapterSnapshot))
      } catch {
        // Best-effort deferred checkpoint release; must not mask batch result or rollback outcome.
      }
    }
    if (wordTracker && batchWordOps) {
      batchWordOps.endWordBatchTracking(wordTracker)
    }
    if (codeEditorSnapshot && isSameGeneration()) {
      codeEditorSnapshot.pushUndoStop?.()
    }
    if (bufferPlainTextNotifications && isSameGeneration()) {
      suppressPlainTextNotifications = false
      plainTextNotificationPending = false
    }
  }
}

async function executeVisibleCommand(
  command: AgentEditCommand,
  guard?: ExecutionGuard,
): Promise<unknown> {
  if (state.kind === 'presentation') {
    if (command.action === 'readDocument') {
      return readDocument(command)
    }
    return {
      success: false,
      changed: false,
      errorCode: 'READ_ONLY_PRESENTATION',
      error: 'READ_ONLY_PRESENTATION',
    }
  }
  if (command.action === 'batchEdits') {
    return executeBatchEdits(command, guard)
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
  if (command.action === 'appendParagraph' || command.position === 'end') {
    const lineNumber = Math.max(1, editor.getLineCount())
    return { lineNumber, column: Math.max(1, editor.getLineMaxColumn(lineNumber)) }
  }
  if (command.position === 'start') return { lineNumber: 1, column: 1 }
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
  const rawText = command.action === 'deleteCodeRange'
    ? ''
    : command.action === 'replaceCodeRange'
      ? command.replace ?? command.text ?? ''
      : command.text ?? ''
  let text = rawText
  if (command.action === 'appendParagraph') {
    const before = editor.getValue()
    if (before.length > 0 && !before.endsWith('\n') && !before.endsWith('\r')) {
      text = `\n${rawText}`
    }
  }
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
  if (state.codeEditor === editor) {
    state.plainText = editor.getValue()
    notifyPlainTextListeners()
  }
  return { success: true, changed: true, content: editor.getValue() }
}

function offsetToCodePosition(value: string, offset: number): { lineNumber: number; column: number } {
  const before = value.slice(0, Math.max(0, offset))
  const lines = before.split('\n')
  const lastLine = (lines[lines.length - 1] ?? '').replace(/\r$/, '')
  return { lineNumber: lines.length, column: lastLine.length + 1 }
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
  if (state.codeEditor === editor) {
    state.plainText = editor.getValue()
    notifyPlainTextListeners()
  }
  return { success: true, changed: true, replaced: matches.length, content: editor.getValue() }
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
    const adapter = state.pdfAdapter
    const insertText = adapter?.insertText
    if (adapter && insertText) {
      return await invokeWithSyncSuppression(() => insertText.call(adapter, text, position))
    }
    return { success: false, changed: false, error: 'PDF text insertion is not available for this document' }
  }

  if (state.kind === 'excel') {
    return { success: false, changed: false, error: 'Use set_cell_value or set_cells to edit spreadsheets' }
  }

  const expectedGeneration = documentGeneration
  const { insertWordContentEnhanced } = await wordDocumentOpsLoader.load()
  if (documentGeneration !== expectedGeneration) {
    return { success: false, stale: true, error: 'STALE_DOCUMENT_TARGET' }
  }
  return insertWordContentEnhanced(state.superdoc?.activeEditor, command)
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
    const adapter = state.pdfAdapter
    const replaceText = adapter?.replaceText
    if (adapter && replaceText) {
      const options: PdfReplaceTextOptions = {
        ...(command.occurrence !== undefined ? { occurrence: command.occurrence } : {}),
        ...(command.before !== undefined ? { before: command.before } : {}),
        ...(command.after !== undefined ? { after: command.after } : {}),
        ...(command.blockIndex !== undefined ? { blockIndex: command.blockIndex } : {}),
      }
      const hasOptions = Object.keys(options).length > 0
      return await invokeWithSyncSuppression(() => (
        hasOptions
          ? replaceText.call(adapter, search, replace, all, options)
          : replaceText.call(adapter, search, replace, all)
      ))
    }
    return { success: false, changed: false, error: 'PDF text replacement is not available for this document' }
  }

  if (state.kind === 'excel') {
    return { success: false, changed: false, error: 'Use set_cell_value or set_cells to edit spreadsheets' }
  }

  const expectedGeneration = documentGeneration
  const { replaceWordTextEnhanced } = await wordDocumentOpsLoader.load()
  if (documentGeneration !== expectedGeneration) {
    return { success: false, stale: true, error: 'STALE_DOCUMENT_TARGET' }
  }
  return replaceWordTextEnhanced(state.superdoc?.activeEditor, command)
}

async function formatDocumentText(command: AgentEditCommand): Promise<unknown> {
  if (state.kind !== 'word') {
    return { success: false, changed: false, error: 'format_text is only supported for Word documents' }
  }
  const expectedGeneration = documentGeneration
  const { formatWordTextEnhanced } = await wordDocumentOpsLoader.load()
  if (documentGeneration !== expectedGeneration || state.kind !== 'word') {
    return { success: false, stale: true, error: 'STALE_DOCUMENT_TARGET' }
  }
  return formatWordTextEnhanced(state.superdoc?.activeEditor, command)
}

async function editDocumentTable(command: AgentEditCommand): Promise<unknown> {
  if (state.kind !== 'word') {
    return { success: false, changed: false, error: 'edit_table is only supported for Word documents' }
  }
  const expectedGeneration = documentGeneration
  const { editWordTableEnhanced } = await wordDocumentOpsLoader.load()
  if (documentGeneration !== expectedGeneration || state.kind !== 'word') {
    return { success: false, stale: true, error: 'STALE_DOCUMENT_TARGET' }
  }
  return editWordTableEnhanced(state.superdoc?.activeEditor, command)
}

async function deleteDocumentBlock(command: AgentEditCommand): Promise<unknown> {
  if (state.kind !== 'word') {
    return { success: false, changed: false, error: 'delete_block is only supported for Word documents' }
  }
  const expectedGeneration = documentGeneration
  const { deleteWordBlockEnhanced } = await wordDocumentOpsLoader.load()
  if (documentGeneration !== expectedGeneration || state.kind !== 'word') {
    return { success: false, stale: true, error: 'STALE_DOCUMENT_TARGET' }
  }
  return deleteWordBlockEnhanced(state.superdoc?.activeEditor, command)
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
    presentationTextProvider,
    revision: state.revision,
  }
  const identityStale = () =>
    state.kind !== snapshot.kind ||
    state.filePath !== snapshot.filePath ||
    state.superdoc !== snapshot.superdoc ||
    state.workbook !== snapshot.workbook ||
    state.pdfAdapter !== snapshot.pdfAdapter ||
    presentationTextProvider !== snapshot.presentationTextProvider ||
    state.revision !== snapshot.revision

  if (snapshot.kind === 'word' && snapshot.filePath) {
    const editor = snapshot.superdoc?.activeEditor
    // Live content is authoritative, even when empty or the disk file moved.
    if (editor?.state?.doc) {
      const { readWordDocument } = await wordDocumentOpsLoader.load()
      if (identityStale()) {
        return { success: false, stale: true, error: 'STALE_READ_DOCUMENT' }
      }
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
  if (snapshot.kind === 'excel' && snapshot.workbook) {
    const { readExcelDocument } = await excelDocumentOpsLoader.load()
    if (identityStale()) {
      return { success: false, stale: true, error: 'STALE_READ_DOCUMENT' }
    }
    return readExcelDocument(snapshot.workbook, {
      sheet: command.sheet,
      maxRows: command.maxRows,
      search: command.search,
    })
  }
  if (snapshot.kind === 'pdf') {
    if (snapshot.pdfAdapter) {
      if (typeof snapshot.pdfAdapter.readDocumentStructured === 'function') {
        const structured = await snapshot.pdfAdapter.readDocumentStructured({
          startPage: command.startPage,
          endPage: command.endPage,
          search: command.search,
        })
        if (identityStale()) {
          return { success: false, stale: true, error: 'STALE_READ_DOCUMENT' }
        }
        return structured
      }
      const rawContent = await snapshot.pdfAdapter.readDocument({
        startPage: command.startPage,
        endPage: command.endPage,
        search: command.search,
      })
      if (identityStale()) {
        return { success: false, stale: true, error: 'STALE_READ_DOCUMENT' }
      }
      const clamped = clampPdfTextToSafeBudget(rawContent, PDF_SLICE_SAFE_BYTES - 512)
      if (clamped.truncated) {
        return {
          success: true,
          content: clamped.content,
          truncated: true,
          docVersion: currentPdfDocVersion(),
        }
      }
      return { success: true, content: clamped.content }
    }
    const clampedFallback = clampPdfTextToSafeBudget(state.pdfText, PDF_SLICE_SAFE_BYTES - 512)
    if (clampedFallback.truncated) {
      return {
        success: true,
        content: clampedFallback.content,
        truncated: true,
        docVersion: currentPdfDocVersion(),
      }
    }
    return { success: true, content: clampedFallback.content }
  }
  if (snapshot.kind === 'presentation') {
    if (snapshot.presentationTextProvider) {
      const content = await snapshot.presentationTextProvider()
      if (identityStale()) {
        return { success: false, stale: true, error: 'STALE_READ_DOCUMENT' }
      }
      return { success: true, content }
    }
    return { success: true, content: state.presentationText }
  }
  if (state.kind === 'text') return { success: true, content: state.plainText }
  return { success: false, error: 'No document open' }
}

async function setCell(command: AgentEditCommand): Promise<unknown> {
  if (!state.workbook) {
    return { success: false, error: 'Excel editor not ready' }
  }
  const expectedGeneration = documentGeneration
  const { setExcelCellValue } = await excelDocumentOpsLoader.load()
  if (documentGeneration !== expectedGeneration || !state.workbook) {
    return { success: false, stale: true, error: 'STALE_DOCUMENT_TARGET' }
  }
  return setExcelCellValue(state.workbook, command)
}

async function setCells(command: AgentEditCommand): Promise<unknown> {
  if (!state.workbook) {
    return { success: false, error: 'Excel editor not ready' }
  }
  const expectedGeneration = documentGeneration
  const { setExcelCellsBatch } = await excelDocumentOpsLoader.load()
  if (documentGeneration !== expectedGeneration || !state.workbook) {
    return { success: false, stale: true, error: 'STALE_DOCUMENT_TARGET' }
  }
  return setExcelCellsBatch(state.workbook, command)
}
