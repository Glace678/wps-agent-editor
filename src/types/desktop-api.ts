import type { AgentCollaborationEvent, AgentConfig, AgentTaskResult, ChatMessage, CollaborationMode } from './agent'
import type { AppMenuAction } from './app-menu'
import type {
  CodeRunResult,
  DebugBreakpoint,
  DebugCommand,
  DebugStartResult,
  RoutedDebugEvent,
} from './code'
import type { WireDocumentEvent } from './document'
import type {
  AuthStatus,
  CodexImportResult,
  CommandSuccess,
  ConversationRecord,
  ConversationSaveRequest,
  ConversationSummary,
  CustomProviderTestResult,
  DependencyStatus,
  FileDialogKind,
  FileEntry as RustFileEntry,
  FileOperationResult,
  FileStatInfo,
  FileVersion,
  GrantedPath as RustGrantedPath,
  OpenedFile as RustOpenedFile,
  ProviderProtocol,
  RecentFile as RustRecentFile,
  SaveFileFilter,
  TerminalStartResult,
  UpdateInfo,
} from './generated'
import type { AppError as RustAppError } from './generated/AppError'
import type { ErrorCode } from './generated/ErrorCode'
// Re-exported so platform/desktop.ts can import FileStatInfo / FileVersion / SaveFileFilter
// from the barrel ('@/types/desktop-api') like its sibling types.
export type { FileStatInfo, FileVersion, SaveFileFilter } from './generated'
import type { PresentationEditRequest, PresentationEditResult } from './presentation'
import type {
  CustomProviderConfig,
  ProviderDefinition,
} from './provider'
import type { LanguageCode } from '@/lib/i18n/types'
import type { ThemePreference } from '@/lib/theme'

export type DesktopRuntime = 'tauri' | 'web'

export type DesktopPlatform =
  | 'aix'
  | 'android'
  | 'darwin'
  | 'freebsd'
  | 'haiku'
  | 'linux'
  | 'openbsd'
  | 'sunos'
  | 'win32'
  | 'cygwin'
  | 'netbsd'
  | 'unknown'

// Every Rust-emitted code (generated from codes::ALL) plus the three codes the
// renderer mints itself when the desktop boundary fails before any backend
// response exists. The (string & {}) escape hatch is gone (wps_09 B-2): a typo
// in a code literal is now a type error.
export type AppErrorCode =
  | ErrorCode
  | 'desktop-api-unavailable'
  | 'invalid-response'
  | 'invoke-failed'

export type AppErrorData = Omit<RustAppError, 'code' | 'details' | 'messageKey' | 'retryable'> & {
  code: AppErrorCode
  messageKey?: string
  details?: unknown
  retryable?: boolean
  command?: string
}

// DesktopChannel<unknown> is included because invoke bodies embed streaming
// channels under keys like `onEvent` (review D7); the branch lets desktop.ts
// attach channels without `as unknown` double assertions.
export type InvokeBody =
  | Record<string, unknown>
  | ArrayBuffer
  | Uint8Array
  | DesktopChannel<unknown>

export interface InvokeOptions {
  headers?: Record<string, string>
}

export interface DesktopChannel<T> {
  readonly id: number
  onmessage: (message: T) => void
  toJSON: () => string
}

export interface DesktopTransport {
  readonly runtime: DesktopRuntime
  invoke: <T>(command: string, args?: InvokeBody, options?: InvokeOptions) => Promise<T>
  listen: <T>(event: string, handler: (payload: T) => void) => Promise<() => void>
  channel: <T>(handler?: (message: T) => void) => DesktopChannel<T>
}

export type GrantedPath = RustGrantedPath

export type GrantedFileEntry = RustFileEntry
export type GrantedRecentFile = RustRecentFile

export type OpenedFile = RustOpenedFile

export interface FileSessionState {
  mainDirectory: string | null
  currentDirectory: string | null
  recentDirectories: string[]
  openFiles: string[]
  activeFile: string | null
}

export type FileOperationErrorCode =
  | 'failed'
  | 'file-open'
  | 'invalid-name'
  | 'name-exists'
  | 'not-found'

export type FileMutationResult = FileOperationResult

export interface FileRevealResult {
  success: boolean
  errorCode?: FileOperationErrorCode
}

export interface FileHistoryRestoreResult extends FileRevealResult {
  historyWarning?: string
}

/**
 * Wire payload returned by `files_copy_to_clipboard` (`src-tauri/src/commands/files.rs`
 * `ClipboardResult`). Backend `#[derive(ts_rs::TS)]` export is tracked in a separate
 * Rust follow-up PR so this interface stays aligned with the current wire shape.
 */
export interface FileClipboardResult extends FileRevealResult {
  method?: 'file' | 'path'
}

export interface FilesApi {
  list: (dirPath: string) => Promise<GrantedFileEntry[]>
  open: (filePath: string) => Promise<OpenedFile>
  openExternal: (filePath: string) => Promise<OpenedFile>
  search: (rootPath: string, query: string) => Promise<GrantedFileEntry[]>
  getRecent: () => Promise<GrantedRecentFile[]>
  getHome: () => Promise<GrantedPath>
  loadSession: () => Promise<FileSessionState>
  saveSession: (session: FileSessionState) => Promise<void>
  selectFolder: () => Promise<GrantedPath | null>
  selectFile: (kind?: FileDialogKind) => Promise<GrantedPath | null>
  selectAttachments: () => Promise<GrantedPath[]>
  selectSaveFile: (defaultName?: string, filters?: SaveFileFilter[]) => Promise<GrantedPath | null>
  stat: (filePath: string) => Promise<FileStatInfo>
  rename: (filePath: string, newName: string) => Promise<FileMutationResult>
  delete: (filePath: string) => Promise<FileMutationResult>
  showInFolder: (filePath: string) => Promise<FileRevealResult>
  removeRecent: (filePath: string) => Promise<GrantedRecentFile[]>
  copyToClipboard: (filePaths: string | string[]) => Promise<FileClipboardResult>
  historyList: (filePath: string) => Promise<FileVersion[]>
  historyRestore: (filePath: string, versionId: string) => Promise<FileHistoryRestoreResult>
  getGrantId: (filePath: string) => string | undefined
  registerGrant: (grant: GrantedPath) => void
  forgetGrant: (filePath: string) => void
  subscribeGrants: (listener: () => void) => () => void
  onNavigateBack: (callback: () => void) => () => void
}

export type BinaryLike =
  | Uint8Array
  | ArrayBuffer
  | ArrayBufferView

export interface PreparedWordDocument {
  data: Uint8Array
  encoding: 'binary'
  convertedFromLegacy: boolean
  converter: 'libreoffice' | 'word' | 'wps' | null
  nativeConversionFailed: boolean
  normalizedLegacyImageCount: number
  normalizedTableCount: number
  removedUnderlineRunCount: number
}

export interface PreparedPresentationDocument {
  data: Uint8Array
  encoding: 'binary'
  convertedFromLegacy: boolean
  converter: 'libreoffice' | 'powerpoint' | 'wps' | null
  normalizedWmfCount: number
}

export interface SystemFontFace {
  fontId: string
  familyName: string
  displayName: string
  faceName: string
  faceIndex: number
  weight: number
  style: 'normal' | 'italic' | 'oblique'
  stretch: number
  embedding: 'installable' | 'editable' | 'preview-print' | 'restricted' | 'unknown'
  subsetAllowed: boolean
  outlineEmbeddingAllowed: boolean
}

export interface SaveBaseline {
  modifiedAtMs: number
  size: number
}

export interface SaveDocumentOptions {
  expectedBaseline?: SaveBaseline | null
  forceOverwrite?: boolean
}

export interface DocumentExternalChangePayload {
  path: string
  sourceWindow: string
  source: string
  action?: string
}

export interface SaveDocumentResult {
  success: boolean
  historyWarning?: string
}

export interface OpenFileTabMetadata {
  path: string
  dirty: boolean
}

export interface UnsavedTabMetadata {
  tabId: string
  name: string
  extension: string
  isActive: boolean
  dirty: boolean
}

export interface SetCurrentFileOptions {
  preserveOpenFiles?: boolean
}

export interface SetOpenFilesOptions {
  tabMetadata?: OpenFileTabMetadata[]
  unsavedTabs?: UnsavedTabMetadata[]
}

export interface SetOpenFilesResult {
  success: boolean
  skippedCount?: number
}

export interface DocumentsApi {
  readFile: (filePath: string) => Promise<Uint8Array>
  prepareWord: (filePath: string) => Promise<PreparedWordDocument>
  preparePresentation: (filePath: string) => Promise<PreparedPresentationDocument>
  prepareSpreadsheet: (filePath: string) => Promise<Uint8Array>
  saveBinary: (
    filePath: string,
    data: BinaryLike,
    options?: SaveDocumentOptions,
  ) => Promise<SaveDocumentResult>
  editPresentation: (request: PresentationEditRequest) => Promise<PresentationEditResult>
  saveText: (
    filePath: string,
    text: string,
    encoding: string,
    options?: SaveDocumentOptions,
  ) => Promise<SaveDocumentResult>
  listFonts: (language?: LanguageCode) => Promise<SystemFontFace[]>
  readFont: (fontId: string) => Promise<Uint8Array>
  copyImageToClipboard: (dataUrl: string) => Promise<{
    success: true
    width: number
    height: number
  }>
  setCurrentFile: (
    filePath: string | null,
    seq?: number,
    options?: SetCurrentFileOptions,
  ) => Promise<{ success: boolean }>
  setOpenFiles: (
    filePaths: string[],
    seq?: number,
    options?: SetOpenFilesOptions,
  ) => Promise<SetOpenFilesResult>
  evictIdleCaches: () => Promise<{ success: boolean }>
}

export interface AgentsApi {
  list: () => Promise<AgentConfig[]>
  save: (agent: AgentConfig) => Promise<AgentConfig[]>
  delete: (agentId: string) => Promise<AgentConfig[]>
  conversations: {
    list: () => Promise<ConversationSummary[]>
    get: (conversationId: string) => Promise<ConversationRecord>
    save: (request: ConversationSaveRequest) => Promise<ConversationRecord>
    delete: (conversationId: string) => Promise<boolean>
    importCodex: () => Promise<CodexImportResult>
  }
  chat: (options: {
    agentId: string
    messages: ChatMessage[]
    conversationId: string | undefined
    runId: string
    onEvent: (event: AgentCollaborationEvent) => void
  }) => Promise<{ runId: string; result: AgentTaskResult }>
  runTask: (options: {
    agentIds: string[]
    task: string
    runId: string
    rootAgentId: string | undefined
    mode: CollaborationMode
    onEvent: (event: AgentCollaborationEvent) => void
  }) => Promise<{ runId: string; result: AgentTaskResult[] }>
  cancel: (runId: string) => Promise<CommandSuccess>
  sendDocumentResult: (requestId: string, result: unknown) => Promise<{ success: boolean }>
  sendDocumentEvent: (event: WireDocumentEvent) => Promise<{ success: boolean }>
}

export interface ProvidersApi {
  list: (forceRefresh?: boolean) => Promise<ProviderDefinition[]>
  get: (providerId: string) => Promise<ProviderDefinition | null>
  detectOllama: (baseURL?: string) => Promise<{
    available: boolean
    models: string[]
    baseURL: string
  }>
  setBaseURL: (providerId: string, baseURL: string) => Promise<{ success: boolean }>
  auth: {
    getAll: () => Promise<Record<string, AuthStatus>>
    set: (providerId: string, apiKey: string) => Promise<{ success: boolean }>
    remove: (providerId: string) => Promise<{ success: boolean }>
  }
  custom: {
    list: () => Promise<CustomProviderConfig[]>
    save: (provider: CustomProviderConfig) => Promise<CustomProviderConfig[]>
    testConnection: (
      baseURL: string,
      apiKey: string,
      protocol?: ProviderProtocol,
    ) => Promise<CustomProviderTestResult>
    delete: (id: string) => Promise<CustomProviderConfig[]>
  }
}

export interface ProcessApi {
  probeDependencies: () => Promise<DependencyStatus[]>
  runCode: (filePath: string) => Promise<CodeRunResult>
  debugStart: (
    sessionId: string,
    filePath: string,
    breakpoints: DebugBreakpoint[],
    onEvent: (event: RoutedDebugEvent) => void,
  ) => Promise<DebugStartResult>
  debugStop: (sessionId: string) => Promise<{ success: boolean }>
  debugCommand: (sessionId: string, command: DebugCommand) => Promise<{ success: boolean }>
  debugEvaluate: (sessionId: string, expression: string, id: string) => Promise<{ success: boolean }>
  terminalStart: (
    sessionId: string,
    options: { cwd?: string; cols?: number; rows?: number } | undefined,
    onEvent: (event: TerminalEvent) => void,
  ) => Promise<TerminalStartResult>
  terminalWrite: (sessionId: string, data: string) => Promise<{ success: boolean }>
  terminalResize: (sessionId: string, cols: number, rows: number) => Promise<{ success: boolean }>
  terminalKill: (sessionId: string) => Promise<{ success: boolean }>
}

export interface TerminalEvent {
  type: 'output' | 'exit'
  text?: string
  code?: number | null
  sessionId: string
  windowLabel: string
}

export interface AppApi {
  readonly platform: DesktopPlatform
  setLanguage: (language: LanguageCode) => Promise<{ success: true }>
  setTheme: (preference: ThemePreference) => Promise<{ success: true }>
  performMenuAction: (action: AppMenuAction) => Promise<{ success: true }>
  syncNativeMenuAccelerators: (accelerators: Record<string, string | null>) => Promise<{ success: true }>
  minimize: () => Promise<void>
  maximize: () => Promise<void>
  newWindow: (filePath?: string) => Promise<void>
  openUrl: (url: string) => Promise<{ success: boolean }>
  toggleFullscreen: () => Promise<void>
  close: () => Promise<void>
  quit: () => Promise<void>
  /** Dirty tabs resolved: allow this window to close (wps_10 A1). */
  confirmClose: () => Promise<void>
  /** Acknowledge receipt of app:quit-requested before any save dialog opens. */
  ackQuit: () => Promise<void>
  /** Dirty tabs resolved: ack the coordinated app quit (wps_10 A1). */
  confirmQuit: () => Promise<void>
  /** Cancel the coordinated app quit for every window (wps_10 A1). */
  cancelQuit: () => Promise<void>
  /** Dirty tabs resolved: perform the reload (wps_10 A1). */
  confirmReload: (force?: boolean) => Promise<void>
  checkForUpdate: () => Promise<UpdateInfo>
  installUpdate: () => Promise<{ success: boolean }>
  markStartupHealthy: () => Promise<{ success: boolean }>
  takeStartupFiles: () => Promise<GrantedPath[]>
  takeRecoveryNotices: () => Promise<RecoveryNotice[]>
  confirm: (message: string, title?: string) => Promise<boolean>
  alert: (message: string, title?: string) => Promise<void>
  listen: <T>(
    channel: string,
    callback: (payload: T) => void,
    options?: { signal?: AbortSignal } | AbortSignal,
  ) => Promise<() => void>
}

export interface RecoveryNotice {
  resource: string
  action: 'restored-backup' | 'quarantined' | 'rebuilt-index' | 'record-corrupt' | 'skipped-invalid-url'
  path: string
  message: string
}

export interface DesktopApi {
  readonly files: FilesApi
  readonly documents: DocumentsApi
  readonly agents: AgentsApi
  readonly providers: ProvidersApi
  readonly process: ProcessApi
  readonly app: AppApi
}
