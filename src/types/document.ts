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
  baseRevision?: number
  expectedGeneration?: number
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
  message?: string
  action?: string
  phase?: string
  result?: unknown
}

export interface DocumentLocateTarget {
  kind: 'word' | 'excel' | 'pdf' | 'text'
  blockIndex?: number
  search?: string
  line?: number
  column?: number
  sheet?: string
  row?: number
  col?: number
  ref?: string
  page?: number
}

export interface DocumentEditDiffItem {
  action: AgentEditCommand['action']
  location: string
  before: string
  after: string
  locate?: DocumentLocateTarget
}

export interface DocumentEditPreview {
  operationId: string
  action: AgentEditCommand['action']
  documentPath: string | null
  documentKind: 'word' | 'excel' | 'pdf' | 'presentation' | 'text' | 'none'
  baseRevision: number
  generation: number
  summary: string
  location: string
  diffs: DocumentEditDiffItem[]
  locate?: DocumentLocateTarget
}

export type DocumentPreviewResult =
  | { ok: true; preview: DocumentEditPreview }
  | {
    ok: false
    operationId: string
    error: string
    stale?: boolean
    conflict?: boolean
    revision?: number
  }

export interface DocumentOperationResult {
  success: boolean
  operationId?: string
  revision?: number
  changed?: boolean
  content?: string
  error?: string
  [key: string]: unknown
}

export type DocumentEditResult = DocumentOperationResult

export interface PdfReplaceTextOptions {
  occurrence?: number
  before?: string
  after?: string
  blockIndex?: number
}

export interface PdfDocumentBridgeAdapter {
  readDocument: (options?: {
    startPage?: number
    endPage?: number
    search?: string
  }) => Promise<string> | string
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
  isReady?: () => boolean
  canEdit?: () => boolean
  locate?: (target: DocumentLocateTarget) => boolean
  undoSteps?: (
    count: number,
    mutatedBodyPages?: number[],
  ) => Promise<boolean> | boolean
}
