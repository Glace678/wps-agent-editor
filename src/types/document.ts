import type { PresentationEditOperation, PresentationEditResult } from './presentation'

export type DocumentEngine = 'superdoc' | 'monaco' | 'text' | 'excel' | 'pdf' | 'presentation'

export type DocumentReadMode = 'outline' | 'slice' | 'search'

export type LocateErrorCode =
  | 'NOT_FOUND'
  | 'STALE_VERSION'
  | 'UNAUTHORIZED'
  | 'UNSUPPORTED_TARGET'
  | 'NOT_READY'

export interface DocumentNormalizedRect {
  x: number
  y: number
  width: number
  height: number
}

export interface DocVersionKey {
  documentGeneration: number
  revision: number
  fileLen?: number
  modifiedNanos?: string | number
}

export interface StableNodeRef {
  kind?:
    | 'word-block'
    | 'word-heading'
    | 'word-table'
    | 'pdf-page'
    | 'pdf-rect'
    | 'excel-cell'
    | 'excel-range'
    | 'text-line'
  id?: string
  blockIndex?: number
  tableIndex?: number
  sectionHeading?: string
  occurrence?: number
  page?: number
  bbox?: DocumentNormalizedRect
  sheet?: string
  range?: string
  row?: number
  col?: number
  line?: number
  column?: number
  textHash?: string
}

export type PresentationAgentSlideOperation =
  | 'updateText'
  | 'updateNodeText'
  | 'updateNotes'
  | 'add'
  | 'duplicate'
  | 'delete'
  | 'moveSlide'

export interface AgentEditCommand {
  action:
    | 'insertText'
    | 'replaceText'
    | 'readDocument'
    | 'locateDocument'
    | 'appendParagraph'
    | 'formatText'
    | 'editTable'
    | 'deleteBlock'
    | 'editSlide'
    | 'batchEdits'
    | 'setCellValue'
    | 'setCells'
    | 'insertCodeText'
    | 'replaceCodeRange'
    | 'deleteCodeRange'
  mode?: DocumentReadMode
  sectionHeading?: string
  startRow?: number
  endRow?: number
  range?: string
  stableRef?: StableNodeRef | string
  expectedVersion?: DocVersionKey | string
  filePath?: string
  page?: number
  bbox?: DocumentNormalizedRect
  searchText?: string
  activateTabIfOpen?: boolean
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
  includeBlocksMetadata?: boolean
  startPage?: number
  endPage?: number
  startSlide?: number
  endSlide?: number
  slideOperation?: PresentationAgentSlideOperation
  slideIndex?: number
  afterSlideIndex?: number
  fromIndex?: number
  toIndex?: number
  nodeId?: string
  title?: string
  body?: string
  notes?: string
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
  startCol?: number
  maxCols?: number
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
  | 'edit-slide'
  | 'batch-edits'
  | 'set-cell'
  | 'set-cells'
  | 'read-document'
  | 'locate-document'

export interface DocumentPosition {
  line?: number
  column?: number
  offset?: number
  endOffset?: number
  blockIndex?: number
  blockKind?: 'heading' | 'paragraph' | 'listItem' | 'table'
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

export interface WordDocumentVersion {
  filePath?: string
  documentGeneration?: number
  revision: number
}

export interface WordStableBlockRef {
  headingPath?: string[]
  occurrence?: number
  contextHash?: string
  text?: string
  tableIndex?: number
}

export type DocumentLocateOutcome = boolean | 'STALE_VERSION' | 'NOT_FOUND'

export interface DocumentLocateTarget {
  filePath?: string
  engine?: DocumentEngine
  position?: DocumentPosition
  range?: DocumentRange
  searchText?: string
  blockIndex?: number
  bbox?: PdfNormalizedRect
  matchIndex?: number
  docVersion?: string | WordDocumentVersion | number
  stableRef?: WordStableBlockRef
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

export interface ReadDocumentOptions {
  startBlock?: number
  endBlock?: number
  startPage?: number
  endPage?: number
  sheet?: string
  startRow?: number
  endRow?: number
  range?: string
  startCol?: number
  maxCols?: number
  maxRows?: number
  search?: string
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

export interface PresentationSlideNodeSnapshot {
  nodeId: string
  text: string
}

export interface PresentationSlideSnapshot {
  slideIndex: number
  title: string
  body: string
  notes: string
  nodes: PresentationSlideNodeSnapshot[]
}

export interface PresentationSlideOutlineSummary {
  slideIndex: number
  title: string
  body: string
  nodes?: PresentationSlideNodeSnapshot[]
}

export interface PresentationDocumentBridgeAdapter {
  isEditable: () => boolean
  getSlideCount: () => number
  getCurrentSlideIndex: () => number
  inspectSlide: (slideIndex: number) => Promise<PresentationSlideSnapshot | null>
  applyEdit: (operation: PresentationEditOperation) => Promise<PresentationEditResult | null>
  undoSteps: (count: number) => Promise<boolean>
  goToSlide?: (slideIndex: number) => Promise<void> | void
  getSlideOutline?: () => PresentationSlideOutlineSummary[]
}
