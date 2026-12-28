export type DocumentEngine = 'superdoc' | 'monaco' | 'text' | 'excel' | 'pdf'

export interface AgentEditCommand {
  action:
    | 'insertText'
    | 'replaceText'
    | 'readDocument'
    | 'appendParagraph'
    | 'formatText'
    | 'editTable'
    | 'deleteBlock'
    | 'batchEdits'
    | 'setCellValue'
    | 'setCells'
    | 'insertCodeText'
    | 'replaceCodeRange'
    | 'deleteCodeRange'
  text?: string
  search?: string
  replace?: string
  all?: boolean
  blockIndex?: number
  occurrence?: number
  before?: string
  after?: string
  afterBlock?: number
  beforeBlock?: number
  startBlock?: number
  endBlock?: number
  startPage?: number
  endPage?: number
  format?: 'plain' | 'markdown'
  bold?: boolean
  italic?: boolean
  underline?: boolean
  strike?: boolean
  color?: string
  highlight?: string
  fontFamily?: string
  fontSize?: number
  align?: 'left' | 'center' | 'right' | 'justify'
  headingLevel?: number
  operation?: string
  rows?: number
  cols?: number
  headers?: string[]
  data?: string[][]
  tableIndex?: number
  edits?: Array<Record<string, unknown>>
  ref?: string
  sheet?: string
  maxRows?: number
  allowOverwriteFormula?: boolean
  cells?: Array<{
    ref?: string
    row?: number
    col?: number
    sheet?: string
    value?: unknown
    allowOverwriteFormula?: boolean
  }>
  row?: number
  col?: number
  value?: unknown
  position?: 'cursor' | 'end' | 'start'
  line?: number
  column?: number
  endLine?: number
  endColumn?: number
  operationId?: string
  runId?: string
  agentId?: string
  agentName?: string
  targetPath?: string
  baseRevision?: number
}

export type DocumentOperationKind =
  | 'insert-text'
  | 'replace-text'
  | 'delete-text'
  | 'append-paragraph'
  | 'format-text'
  | 'edit-table'
  | 'delete-block'
  | 'batch-edits'
  | 'set-cell'
  | 'set-cells'
  | 'read-document'

export interface DocumentPosition {
  line?: number
  column?: number
  offset?: number
  sheet?: string
  row?: number
  col?: number
  ref?: string
  page?: number
}

export interface DocumentRange {
  start: DocumentPosition
  end?: DocumentPosition
}

/** A single user-visible change proposed by an Agent. */
export interface DocumentOperation {
  operationId: string
  runId?: string
  agentId?: string
  agentName?: string
  documentId?: string
  engine?: DocumentEngine
  baseRevision?: number
  kind: DocumentOperationKind
  range?: DocumentRange
  text?: string
  search?: string
  replace?: string
  all?: boolean
  row?: number
  col?: number
  value?: string
  undoGroupId?: string
}

export type DocumentEventType =
  | 'operation-prepared'
  | 'cursor-moved'
  | 'selection-changed'
  | 'operation-applied'
  | 'operation-rejected'
  | 'operation-undone'
  | 'revision-changed'
  | 'conflict'
  | 'approval-required'
  | 'run-paused'
  | 'run-cancelled'

/**
 * Renderer-local document event emitted on in-memory editor event buses.
 * May omit `runId` for local-only events and carries UI-local `eventId`/`text`.
 * IPC calls to Rust (`agents_document_event`) use {@link WireDocumentEvent}.
 */
export interface PdfNormalizedRect {
  x: number
  y: number
  width: number
  height: number
}

export interface PdfOutlineNode {
  title: string
  page: number | null
  pageIndex: number | null
  open?: boolean
  children: PdfOutlineNode[]
}

export interface PdfSearchMatch {
  page: number
  pageIndex: number
  matchIndex: number
  bbox: PdfNormalizedRect
  rects: PdfNormalizedRect[]
  snippet: string
}

export type LocateErrorCode = 'STALE_VERSION' | 'NOT_FOUND' | 'NOT_READY'

export interface LocateResult {
  ok: boolean
  code?: LocateErrorCode
  error?: string
  page?: number
  bbox?: PdfNormalizedRect
  docVersion?: string
}

export interface PdfLocateMatchTarget {
  page: number
  bbox?: PdfNormalizedRect
  searchText?: string
  matchIndex?: number
  docVersion?: string
}

export interface PdfReadDocumentResult {
  success: boolean
  content: string
  truncated: boolean
  returnedPageRange?: [number, number]
  totalPages: number
  nextSuggestedRange?: [number, number]
  outline?: PdfOutlineNode[]
  docVersion: string
  code?: 'NOT_FOUND'
  error?: string
}

export interface DocumentEvent {
  eventId: string
  type: DocumentEventType
  timestamp: number
  operationId?: string
  runId?: string
  agentId?: string
  agentName?: string
  documentId?: string
  engine?: DocumentEngine
  revision?: number
  baseRevision?: number
  position?: DocumentPosition
  range?: DocumentRange
  text?: string
  bbox?: PdfNormalizedRect
  matchIndex?: number
  docVersion?: string
  phase?: string
  message?: string
}

/**
 * Wire payload sent over IPC to Rust `AgentDocumentEvent`
 * (`src/types/generated/AgentDocumentEvent.ts`), where `runId` is required.
 */
export interface WireDocumentEvent {
  type: DocumentEventType
  runId: string
  timestamp?: number
  operationId?: string
  agentId?: string
  agentName?: string
  documentId?: string
  engine?: DocumentEngine
  revision?: number
  baseRevision?: number
  position?: DocumentPosition
  range?: DocumentRange
  message?: string
}

export interface DocumentLocateTarget {
  filePath?: string
  engine?: DocumentEngine
  position?: DocumentPosition
  range?: DocumentRange
  searchText?: string
  blockIndex?: number
  bbox?: PdfNormalizedRect
  matchIndex?: number
  docVersion?: string
}

export interface DocumentDiffHunk {
  label?: string
  before: string
  after: string
  target?: DocumentLocateTarget
}

export interface DocumentOperationPreview {
  canApply: boolean
  action: AgentEditCommand['action']
  filePath: string | null
  engine?: DocumentEngine
  baseRevision: number
  locationLabel: string
  summary: string
  hunks: DocumentDiffHunk[]
  target?: DocumentLocateTarget
  warnings?: string[]
  error?: string
}

export interface DocumentOperationResult {
  success: boolean
  operationId?: string
  revision?: number
  changed?: boolean
  content?: string
  error?: string
  errorCode?: string
  rollbackToken?: string
  [key: string]: unknown
}

export type FileRole = 'read_only_source' | 'write_target'

export type FileExecutionStatus = 'planned' | 'applied' | 'failed' | 'skipped' | 'rolled_back'

export interface FileExecutionEntry {
  pathKey: string
  path: string
  role: FileRole
  status: FileExecutionStatus
  baseRevision?: string
  newRevision?: string
  rollbackToken?: string
  errorCode?: string
  errorMessage?: string
  postCommitWarnings?: string[]
}

export interface ExecutionLedger {
  runId: string
  partialSuccess: boolean
  entries: FileExecutionEntry[]
}

export type DocumentEditResult = DocumentOperationResult

export interface PdfReplaceTextOptions {
  occurrence?: number
  before?: string
  after?: string
  blockIndex?: number
}

export interface PdfVirtualAnnotationBlock {
  readonly id: string
  readonly pageIndex: number
  readonly text: string
}

export interface PdfVirtualBodyParagraphBlock {
  readonly pageIndex: number
  readonly text: string
  readonly overlapsActiveDraft: boolean
}

export interface PdfVirtualSnapshot {
  readonly pageCount: number
  readonly currentPage: number
  readonly annotations: readonly PdfVirtualAnnotationBlock[]
  readonly bodyParagraphs: readonly PdfVirtualBodyParagraphBlock[]
}

export interface PdfDocumentBridgeAdapter {
  readDocument: (options?: {
    startPage?: number
    endPage?: number
    search?: string
  }) => Promise<string> | string
  readDocumentStructured?: (options?: {
    startPage?: number
    endPage?: number
    search?: string
  }) => Promise<PdfReadDocumentResult> | PdfReadDocumentResult
  getPageCount?: () => number
  getDocVersion?: () => string
  getOutline?: () => Promise<PdfOutlineNode[]>
  searchMatches?: (
    query: string,
    options?: {
      startPage?: number
      endPage?: number
      maxMatches?: number
    },
  ) => Promise<PdfSearchMatch[]>
  locateMatch?: (target: PdfLocateMatchTarget) => Promise<LocateResult> | LocateResult
  replaceText?: (
    search: string,
    replace: string,
    all?: boolean,
    options?: PdfReplaceTextOptions,
  ) => Promise<DocumentEditResult> | DocumentEditResult
  insertText?: (
    text: string,
    position?: 'cursor' | 'start' | 'end',
  ) => Promise<DocumentEditResult> | DocumentEditResult
  captureVirtualSnapshot?: () => Promise<PdfVirtualSnapshot> | PdfVirtualSnapshot
  isReady?: () => boolean
  canEdit?: () => boolean
  undoSteps?: (
    count: number,
    mutatedBodyPages?: number[],
  ) => Promise<boolean> | boolean
  beginBatch?: () => Promise<void> | void
  endBatch?: () => Promise<void> | void
  goToPage?: (page: number) => void
}
