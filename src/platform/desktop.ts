import type { AgentCollaborationEvent, AgentTaskResult } from '@/types/agent'
import type { DebugStartResult, RoutedDebugEvent } from '@/types/code'
import type {
  AgentsApi,
  AppApi,
  DesktopApi,
  DesktopChannel,
  DesktopPlatform,
  DocumentExternalChangePayload,
  DocumentsApi,
  FileClipboardResult,
  FileHistoryRestoreResult,
  FileMutationResult,
  FileOperationErrorCode,
  FileRevealResult,
  FileSessionState,
  FileStatInfo,
  FileVersion,
  FilesApi,
  GrantedPath,
  InvokeBody,
  OpenedFile,
  PreparedPresentationDocument,
  PreparedWordDocument,
  ProcessApi,
  ProvidersApi,
  SaveDocumentOptions,
  SaveDocumentResult,
  SystemFontFace,
  TerminalEvent,
} from '@/types/desktop-api'
import type { AgentConfig } from '@/types/agent'
import type {
  CodexImportResult,
  ConversationRecord,
  ConversationSummary,
  CustomProviderTestInput,
  CustomProviderTestResult,
  PresentationEditMetadata,
  PresentationEditResponseMetadata,
  TerminalStartResult,
} from '@/types/generated'
import { AppError } from './app-error'
import { base64ToBytes, decodeWae1, encodeWae1, toUint8Array } from './binary'
import { DESKTOP_COMMANDS } from './commands'
import {
  fromCustomProviderWire,
  fromProviderDefinitionWire,
  toCustomProviderSaveArgs,
  type CustomProviderWire,
  type ProviderDefinitionWire,
} from './provider-contract'
import {
  forgetFileGrant,
  getFileGrantId,
  registerFileGrant,
  type GrantUse,
} from './grants'
import { subscribeDesktopEvent } from './subscription'
import { desktopTransport, isTauriAvailable } from './transport'

type UnknownRecord = Record<string, unknown>

function isRecord(value: unknown): value is UnknownRecord {
  return typeof value === 'object' && value !== null
}

// Mirrors MAX_IMAGE_BYTES in lightweight-office/pdf/worker/wae-limits and the
// MAX_PNG_BYTES ceiling in commands/documents.rs; kept local because platform
// must not import the lightweight-office layer.
const MAX_PNG_DATA_URL_BYTES = 25 * 1024 * 1024

async function invokeDesktop<T>(
  command: string,
  args: InvokeBody | undefined,
): Promise<T> {
  return desktopTransport.invoke<T>(command, args)
}

function accessArgs(path: string): { path: string; grantId: string } {
  const grantId = getFileGrantId(path)
  if (!grantId) {
    throw new AppError({
      code: 'access-denied',
      message: 'This path has no opaque grant for the current window',
      details: { path },
    })
  }
  return { path, grantId }
}

function grantedPath(value: unknown, capability: string, use: GrantUse = 'browse'): GrantedPath {
  if (isRecord(value) && typeof value.path === 'string') {
    const grantId = typeof value.grantId === 'string' ? value.grantId : undefined
    if (!grantId) {
      throw new AppError({
        code: 'invalid-response',
        message: `${capability} returned a path without an opaque grant`,
        details: value,
      })
    }
    const grant: GrantedPath = { path: value.path, grantId }
    registerFileGrant(grant, use)
    return grant
  }
  throw new AppError({
    code: 'invalid-response',
    message: `${capability} returned an invalid path`,
    details: value,
  })
}

function optionalGrantedPath(value: unknown, capability: string, use: GrantUse = 'browse'): GrantedPath | null {
  return value === null || value === undefined ? null : grantedPath(value, capability, use)
}

function grantedItems<T extends GrantedPath>(value: unknown, capability: string): T[] {
  if (!Array.isArray(value)) {
    throw new AppError({ code: 'invalid-response', message: `${capability} returned invalid data` })
  }
  return value.map((entry) => ({ ...entry as T, ...grantedPath(entry, capability) }))
}

function openedFile(value: unknown, capability: string, use: GrantUse = 'browse'): OpenedFile {
  const grant = grantedPath(value, capability, use)
  const recent = isRecord(value) && Array.isArray(value.recent) ? value.recent : []
  return {
    ...grant,
    recent: grantedItems<OpenedFile['recent'][number]>(recent, `${capability}.recent`),
  }
}

function fileMutationResult(value: FileMutationResult, capability: string): FileMutationResult {
  if (value.path !== undefined || value.grantId !== undefined) {
    grantedPath(value, capability, 'document')
  }
  if (value.recent !== undefined) {
    value.recent = grantedItems(value.recent, `${capability}.recent`)
  }
  return value
}

function sessionState(value: unknown): FileSessionState {
  if (!isRecord(value)) {
    throw new AppError({ code: 'invalid-response', message: 'files.loadSession returned invalid data' })
  }
  const optionalPath = (candidate: unknown, capability: string): string | null => (
    candidate === null || candidate === undefined
      ? null
      : grantedPath(candidate, capability).path
  )
  const grantedPaths = (candidate: unknown, capability: string, use: GrantUse = 'browse'): string[] => {
    if (!Array.isArray(candidate)) {
      throw new AppError({ code: 'invalid-response', message: `${capability} returned invalid data` })
    }
    return candidate.map((entry) => grantedPath(entry, capability, use).path)
  }
  const activeFile = value.activeFile
  if (activeFile !== null && activeFile !== undefined && typeof activeFile !== 'string') {
    throw new AppError({ code: 'invalid-response', message: 'files.loadSession returned an invalid active file' })
  }
  return {
    mainDirectory: optionalPath(value.mainDirectory, 'files.loadSession.mainDirectory'),
    currentDirectory: optionalPath(value.currentDirectory, 'files.loadSession.currentDirectory'),
    recentDirectories: grantedPaths(
      value.recentDirectories,
      'files.loadSession.recentDirectories',
    ),
    openFiles: grantedPaths(value.openFiles, 'files.loadSession.openFiles', 'document'),
    activeFile: typeof activeFile === 'string' ? activeFile : null,
  }
}

function successResult(value: unknown): { success: boolean } {
  // Review E3: tightened from the old `value !== false` rule, which reported
  // undefined / null / strings as success whenever the backend forgot to return.
  // Accepted wire shapes (verified against the Rust command signatures):
  //  - `{ success: boolean, ... }` envelope — providers_set_base_url →
  //    ProviderBaseUrlResult
  //  - bare `true` boolean — providers_auth_set / providers_auth_remove →
  //    AppResult<bool>
  // Anything else (including a command that forgot to return) is now failure.
  if (isRecord(value)) return { success: value.success === true }
  return { success: value === true }
}

function invokeSafely<T>(
  label: string,
  handler: (payload: T) => unknown,
  payload: T,
): void {
  try {
    const result = handler(payload)
    if (result !== undefined && result !== null && typeof (result as PromiseLike<unknown>).then === 'function') {
      void Promise.resolve(result).catch((error: unknown) => {
        console.error(label, AppError.from(error))
      })
    }
  } catch (error: unknown) {
    console.error(label, AppError.from(error))
  }
}

/**
 * Build a streaming channel that forwards only events matching `predicate`
 * (review R3). The chat / runTask / debugStart / terminalStart channel blocks
 * used to repeat this filter + cast shape; the predicate keeps the per-call
 * correlation key inline and removes the per-site `as unknown` (D7).
 */
function filteredChannel<T>(
  predicate: (event: unknown) => boolean,
  onEvent: (event: T) => unknown,
  label = 'channel',
): DesktopChannel<T> {
  return desktopTransport.channel<T>((event: unknown) => {
    let matched = false
    try {
      matched = predicate(event)
    } catch (error: unknown) {
      console.error(`[desktop-channel] ${label} predicate failed`, AppError.from(error))
      return
    }
    if (!matched) return
    invokeSafely(`[desktop-channel] ${label} handler failed`, onEvent, event as T)
  })
}

const activeDebugChannels = new Map<string, DesktopChannel<RoutedDebugEvent>>()
const activeTerminalChannels = new Map<string, DesktopChannel<TerminalEvent>>()
const NOOP_CHANNEL_HANDLER = (): void => undefined

function detachChannel<T>(channel: DesktopChannel<T>): void {
  channel.onmessage = NOOP_CHANNEL_HANDLER
}

function detachTrackedChannel<T>(
  registry: Map<string, DesktopChannel<T>>,
  sessionId: string,
  expectedChannel?: DesktopChannel<T>,
): void {
  if (expectedChannel) {
    detachChannel(expectedChannel)
  }
  const current = registry.get(sessionId)
  if (!current) return
  if (expectedChannel && current !== expectedChannel) return
  detachChannel(current)
  registry.delete(sessionId)
}

/** Minimal guard for the { summary, messages } conversation record shape. */
function assertConversationRecord(value: unknown, capability: string): asserts value is ConversationRecord {
  if (!isRecord(value) || !isRecord(value.summary) || !Array.isArray(value.messages)) {
    throw new AppError({
      code: 'invalid-response',
      message: `${capability} returned an invalid conversation record`,
      details: value,
    })
  }
}

function detectPlatform(): DesktopPlatform {
  if (typeof navigator === 'undefined') return 'unknown'
  const hint = `${navigator.platform} ${navigator.userAgent}`.toLowerCase()
  if (hint.includes('win')) return 'win32'
  if (hint.includes('mac') || hint.includes('iphone') || hint.includes('ipad')) return 'darwin'
  if (hint.includes('android')) return 'android'
  if (hint.includes('linux')) return 'linux'
  return 'unknown'
}

const platform = detectPlatform()

export type DesktopFileMutationListener = (filePath: string) => void

const desktopFileMutationListeners = new Set<DesktopFileMutationListener>()

export function subscribeDesktopFileMutation(listener: DesktopFileMutationListener): () => void {
  desktopFileMutationListeners.add(listener)
  return () => {
    desktopFileMutationListeners.delete(listener)
  }
}

function emitDesktopFileMutation(filePath: string): void {
  if (!filePath) {
    return
  }
  for (const listener of [...desktopFileMutationListeners]) {
    try {
      listener(filePath)
    } catch (error: unknown) {
      console.error('[desktop] file mutation listener failed:', error)
    }
  }
}

const files: FilesApi = {
  async list(dirPath) {
    const value = await invokeDesktop<unknown>(DESKTOP_COMMANDS.files.list, accessArgs(dirPath))
    return grantedItems(value, 'files.list')
  },
  async open(filePath) {
    const value = await invokeDesktop<unknown>(
      DESKTOP_COMMANDS.files.open,
      accessArgs(filePath),
    )
    return openedFile(value, 'files.open', 'document')
  },
  async openExternal(filePath) {
    const value = await invokeDesktop<unknown>(
      DESKTOP_COMMANDS.files.openExternal,
      accessArgs(filePath),
    )
    return openedFile(value, 'files.openExternal')
  },
  async search(rootPath, query) {
    const value = await invokeDesktop<unknown>(
      DESKTOP_COMMANDS.files.search,
      { ...accessArgs(rootPath), query },
    )
    return grantedItems(value, 'files.search')
  },
  async getRecent() {
    const value = await invokeDesktop<unknown>(DESKTOP_COMMANDS.files.getRecent, undefined)
    return grantedItems(value, 'files.getRecent')
  },
  async getHome() {
    const value = await invokeDesktop<unknown>(
      DESKTOP_COMMANDS.files.getHome,
      undefined,
    )
    return grantedPath(value, 'files.getHome')
  },
  async loadSession() {
    const value = await invokeDesktop<unknown>(
      DESKTOP_COMMANDS.files.loadSession,
      undefined,
    )
    return sessionState(value)
  },
  async saveSession(session) {
    const optionalAccessArgs = (path: string | null) => path ? accessArgs(path) : null
    await invokeDesktop<void>(DESKTOP_COMMANDS.files.saveSession, {
      session: {
        mainDirectory: optionalAccessArgs(session.mainDirectory),
        currentDirectory: optionalAccessArgs(session.currentDirectory),
        recentDirectories: session.recentDirectories.map(accessArgs),
        openFiles: session.openFiles.map(accessArgs),
        activeFile: session.activeFile,
      },
    })
  },
  async selectFolder() {
    const value = await invokeDesktop<unknown>(
      DESKTOP_COMMANDS.files.selectFolder,
      undefined,
    )
    return optionalGrantedPath(value, 'files.selectFolder')
  },
  async selectFile(kind) {
    const value = await invokeDesktop<unknown>(
      DESKTOP_COMMANDS.files.selectFile,
      kind ? { kind } : undefined,
    )
    return optionalGrantedPath(value, 'files.selectFile')
  },
  async selectAttachments() {
    const values = await invokeDesktop<unknown[]>(
      DESKTOP_COMMANDS.files.selectAttachments,
      undefined,
    )
    return values.map((value) => grantedPath(value, 'files.selectAttachments'))
  },
  async selectSaveFile(defaultName, filters) {
    const hasFilters = Boolean(filters && filters.length > 0)
    const value = await invokeDesktop<unknown>(
      DESKTOP_COMMANDS.files.selectSaveFile,
      defaultName && hasFilters
        ? { defaultName, filters }
        : defaultName
          ? { defaultName }
          : hasFilters
            ? { filters }
            : undefined,
    )
    return optionalGrantedPath(value, 'files.selectSaveFile', 'document')
  },
  async stat(filePath) {
    const value = await invokeDesktop<unknown>(DESKTOP_COMMANDS.files.stat, accessArgs(filePath))
    if (!isRecord(value)
      || typeof value.exists !== 'boolean'
      || typeof value.size !== 'number'
      || typeof value.modifiedAt !== 'number'
      || typeof value.createdAt !== 'number'
      || typeof value.extension !== 'string') {
      throw new AppError({ code: 'invalid-response', message: 'files.stat returned invalid data', details: value })
    }
    return value as unknown as FileStatInfo
  },
  async rename(filePath, newName) {
    const result = await invokeDesktop<FileMutationResult>(
      DESKTOP_COMMANDS.files.rename,
      { ...accessArgs(filePath), newName },
    )
    if (result.success) {
      forgetFileGrant(filePath)
      emitDesktopFileMutation(filePath)
    }
    const normalized = fileMutationResult(result, 'files.rename')
    if (normalized.success && normalized.path && normalized.path !== filePath) {
      emitDesktopFileMutation(normalized.path)
    }
    return normalized
  },
  async delete(filePath) {
    const result = await invokeDesktop<FileMutationResult>(
      DESKTOP_COMMANDS.files.delete,
      accessArgs(filePath),
    )
    if (result.success) {
      forgetFileGrant(filePath)
      emitDesktopFileMutation(filePath)
    }
    return fileMutationResult(result, 'files.delete')
  },
  async showInFolder(filePath) {
    const value = await invokeDesktop<unknown>(
      DESKTOP_COMMANDS.files.showInFolder,
      accessArgs(filePath),
    )
    if (!isRecord(value) || typeof value.success !== 'boolean') {
      throw new AppError({ code: 'invalid-response', message: 'files.showInFolder returned invalid data', details: value })
    }
    return value as unknown as FileRevealResult
  },
  async removeRecent(filePath) {
    const value = await invokeDesktop<unknown>(
      DESKTOP_COMMANDS.files.removeRecent,
      accessArgs(filePath),
    )
    return grantedItems(value, 'files.removeRecent')
  },
  async copyToClipboard(filePaths) {
    const paths = Array.isArray(filePaths) ? filePaths : [filePaths]
    const value = await invokeDesktop<unknown>(
      DESKTOP_COMMANDS.files.copyToClipboard,
      { files: paths.map(accessArgs) },
    )
    if (!isRecord(value) || typeof value.success !== 'boolean') {
      throw new AppError({ code: 'invalid-response', message: 'files.copyToClipboard returned invalid data', details: value })
    }
    return value as unknown as FileClipboardResult
  },
  async historyList(filePath) {
    const value = await invokeDesktop<unknown>(
      DESKTOP_COMMANDS.files.historyList,
      accessArgs(filePath),
    )
    if (!Array.isArray(value)) {
      throw new AppError({ code: 'invalid-response', message: 'files.historyList returned invalid data', details: value })
    }
    for (const entry of value) {
      if (!isRecord(entry)
        || typeof entry.id !== 'string'
        || typeof entry.savedAt !== 'number'
        || typeof entry.size !== 'number') {
        throw new AppError({ code: 'invalid-response', message: 'files.historyList returned an invalid version entry', details: entry })
      }
    }
    return value as FileVersion[]
  },
  async historyRestore(filePath, versionId) {
    const value = await invokeDesktop<unknown>(
      DESKTOP_COMMANDS.files.historyRestore,
      { ...accessArgs(filePath), versionId },
    )
    if (!isRecord(value) || typeof value.success !== 'boolean') {
      throw new AppError({ code: 'invalid-response', message: 'files.historyRestore returned invalid data', details: value })
    }
    if (value.success) {
      emitDesktopFileMutation(filePath)
    }
    const historyWarning = extractHistoryWarning(value)
    const result: FileHistoryRestoreResult = {
      success: value.success,
      ...(typeof value.errorCode === 'string'
        ? { errorCode: value.errorCode as FileOperationErrorCode }
        : {}),
      ...(historyWarning ? { historyWarning } : {}),
    }
    return result
  },
  getGrantId: getFileGrantId,
  registerGrant: registerFileGrant,
  forgetGrant: forgetFileGrant,
  onNavigateBack(callback) {
    // Subscription adapter lives in platform/subscription.ts (review R1).
    return subscribeDesktopEvent<unknown>('file:navigate-back', callback)
  },
}

async function readBinaryEnvelope(
  command: string,
  filePath: string,
  expectsWae1 = false,
): Promise<{ bytes: Uint8Array; envelope: UnknownRecord }> {
  const value = await desktopTransport.invoke<unknown>(command, accessArgs(filePath))
  const bytes = toUint8Array(value)
  if (!expectsWae1) return { bytes, envelope: {} }
  const decoded = decodeWae1<unknown>(bytes)
  if (!isRecord(decoded.metadata)) {
    throw new AppError({ code: 'invalid-response', message: `${command} returned invalid WAE1 metadata` })
  }
  return { bytes: decoded.payload, envelope: decoded.metadata }
}

function preparedWord(bytes: Uint8Array, envelope: UnknownRecord): PreparedWordDocument {
  const converter = envelope.converter
  return {
    data: bytes,
    encoding: 'binary',
    convertedFromLegacy: envelope.convertedFromLegacy === true,
    converter: converter === 'libreoffice' || converter === 'word' || converter === 'wps'
      ? converter
      : null,
    nativeConversionFailed: envelope.nativeConversionFailed === true,
    normalizedLegacyImageCount: typeof envelope.normalizedLegacyImageCount === 'number'
      ? envelope.normalizedLegacyImageCount
      : 0,
    normalizedTableCount: typeof envelope.normalizedTableCount === 'number'
      ? envelope.normalizedTableCount
      : 0,
    removedUnderlineRunCount: typeof envelope.removedUnderlineRunCount === 'number'
      ? envelope.removedUnderlineRunCount
      : 0,
  }
}

function preparedPresentation(
  bytes: Uint8Array,
  envelope: UnknownRecord,
): PreparedPresentationDocument {
  const converter = envelope.converter
  return {
    data: bytes,
    encoding: 'binary',
    convertedFromLegacy: envelope.convertedFromLegacy === true,
    converter: converter === 'libreoffice' || converter === 'powerpoint' || converter === 'wps'
      ? converter
      : null,
    normalizedWmfCount: typeof envelope.normalizedWmfCount === 'number'
      ? envelope.normalizedWmfCount
      : 0,
  }
}

type SaveHistoryWarningListener = (warning: string | null) => void
const saveHistoryWarningListeners = new Set<SaveHistoryWarningListener>()

export function subscribeSaveHistoryWarning(listener: SaveHistoryWarningListener): () => void {
  saveHistoryWarningListeners.add(listener)
  return () => {
    saveHistoryWarningListeners.delete(listener)
  }
}

function reportSaveHistoryWarning(warning: string | null): void {
  for (const listener of saveHistoryWarningListeners) {
    try {
      listener(warning)
    } catch (error) {
      console.warn('[documents] Save warning listener threw:', error)
    }
  }
}

function extractHistoryWarning(value: unknown): string | undefined {
  if (!isRecord(value) || typeof value.historyWarning !== 'string') return undefined
  const trimmed = value.historyWarning.trim()
  return trimmed.length > 0 ? trimmed : undefined
}

const DOCUMENT_EXTERNAL_CHANGE_EVENT = 'document:external-change'

function isDocumentExternalChangePayload(value: unknown): value is DocumentExternalChangePayload {
  if (!isRecord(value)) {
    return false
  }
  if (typeof value.path !== 'string' || typeof value.sourceWindow !== 'string' || typeof value.source !== 'string') {
    return false
  }
  if (value.action !== undefined && typeof value.action !== 'string') {
    return false
  }
  return true
}

export function subscribeDocumentExternalChange(
  callback: (payload: DocumentExternalChangePayload) => void,
): () => void {
  return subscribeDesktopEvent<unknown>(DOCUMENT_EXTERNAL_CHANGE_EVENT, (raw) => {
    if (!isDocumentExternalChangePayload(raw)) {
      return
    }
    callback(raw)
  })
}

async function saveBinary(
  filePath: string,
  data: Parameters<DocumentsApi['saveBinary']>[1],
  options?: SaveDocumentOptions,
): Promise<SaveDocumentResult> {
  const bytes = toUint8Array(data)
  const grantId = getFileGrantId(filePath)
  if (!grantId) {
    throw new AppError({
      code: 'access-denied',
      message: 'Binary writes require an opaque grant for the current window',
      details: { path: filePath },
    })
  }
  const headers: Record<string, string> = { 'x-wae-grant-id': grantId }
  if (options?.expectedBaseline) {
    headers['x-wae-expected-modified-at'] = String(Math.trunc(options.expectedBaseline.modifiedAtMs))
    headers['x-wae-expected-size'] = String(Math.trunc(options.expectedBaseline.size))
  }
  if (options?.forceOverwrite === true) {
    headers['x-wae-force-overwrite'] = 'true'
  }
  const value = await desktopTransport.invoke<unknown>(DESKTOP_COMMANDS.documents.saveBinary, bytes, { headers })
  if (value !== null && value !== undefined) {
    if (!isRecord(value) || typeof value.success !== 'boolean') {
      throw new AppError({ code: 'invalid-response', message: 'documents.saveBinary returned invalid data', details: value })
    }
  }
  const success = isRecord(value) && typeof value.success === 'boolean' ? value.success : true
  const historyWarning = extractHistoryWarning(value)
  reportSaveHistoryWarning(historyWarning ?? null)
  return historyWarning ? { success, historyWarning } : { success }
}

function pngDataUrlBytes(dataUrl: string): Uint8Array {
  const match = /^data:image\/png;base64,(.+)$/i.exec(dataUrl)
  if (!match) {
    throw new AppError({ code: 'invalid-argument', message: 'Expected a base64 PNG data URL' })
  }
  return base64ToBytes(match[1], MAX_PNG_DATA_URL_BYTES)
}

let openFilesSyncSeq = 0

function nextOpenFilesSyncSeq(seq?: number): number {
  if (typeof seq === 'number' && Number.isSafeInteger(seq) && seq >= 0) {
    if (seq > openFilesSyncSeq) {
      openFilesSyncSeq = seq
    }
    return seq
  }
  openFilesSyncSeq += 1
  return openFilesSyncSeq
}

const documents: DocumentsApi = {
  async readFile(filePath) {
    return (await readBinaryEnvelope(DESKTOP_COMMANDS.documents.readFile, filePath)).bytes
  },
  async prepareWord(filePath) {
    const result = await readBinaryEnvelope(
      DESKTOP_COMMANDS.documents.prepareWord,
      filePath,
      true,
    )
    return preparedWord(result.bytes, result.envelope)
  },
  async preparePresentation(filePath) {
    const result = await readBinaryEnvelope(
      DESKTOP_COMMANDS.documents.preparePresentation,
      filePath,
      true,
    )
    return preparedPresentation(result.bytes, result.envelope)
  },
  async prepareSpreadsheet(filePath) {
    return (await readBinaryEnvelope(
      DESKTOP_COMMANDS.documents.prepareSpreadsheet,
      filePath,
    )).bytes
  },
  saveBinary,
  async editPresentation(request) {
    const operation = request.operation
    const reuseGrantId = operation.type === 'reuseSlides'
      ? getFileGrantId(operation.sourcePath)
      : undefined
    const editMetadata: PresentationEditMetadata = { operation, reuseGrantId }
    const response = await desktopTransport.invoke<unknown>(
      DESKTOP_COMMANDS.documents.editPresentation,
      encodeWae1(editMetadata, request.data),
    )
    const { metadata, payload } = decodeWae1<PresentationEditResponseMetadata>(response)
    if (!isRecord(metadata)) {
      throw new AppError({ code: 'invalid-response', message: 'Invalid presentation edit result' })
    }
    const slideCount = metadata.slideCount
    const currentSlideIndex = metadata.currentSlideIndex
    if (!Number.isInteger(slideCount) || !Number.isInteger(currentSlideIndex)) {
      throw new AppError({ code: 'invalid-response', message: 'Presentation edit result has invalid indices' })
    }
    return {
      slideCount,
      currentSlideIndex,
      slide: metadata.slide,
      converter: metadata.converter,
      normalizedWmfCount: metadata.normalizedWmfCount,
      data: metadata.hasData === true ? payload : undefined,
    } as Awaited<ReturnType<DocumentsApi['editPresentation']>>
  },
  async saveText(filePath, text, encoding, options) {
    const expectedBaseline = options?.expectedBaseline
      ? {
          modifiedAtMs: Math.trunc(options.expectedBaseline.modifiedAtMs),
          size: Math.trunc(options.expectedBaseline.size),
        }
      : undefined
    const forceOverwrite = options?.forceOverwrite === true ? true : undefined
    const value = await invokeDesktop<unknown>(
      DESKTOP_COMMANDS.documents.saveText,
      {
        ...accessArgs(filePath),
        text,
        encoding,
        expectedBaseline,
        forceOverwrite,
      },
    )
    // Backend resolves to `{ success: true, historyWarning?: string }` (commands/documents.rs).
    if (!isRecord(value) || typeof value.success !== 'boolean') {
      throw new AppError({ code: 'invalid-response', message: 'documents.saveText returned invalid data', details: value })
    }
    const historyWarning = extractHistoryWarning(value)
    reportSaveHistoryWarning(historyWarning ?? null)
    return historyWarning ? { success: value.success, historyWarning } : { success: value.success }
  },
  async listFonts(language) {
    const value = await invokeDesktop<unknown>(
      DESKTOP_COMMANDS.documents.listFonts,
      language ? { language } : undefined,
    )
    if (!Array.isArray(value)) {
      throw new AppError({ code: 'invalid-response', message: 'documents.listFonts returned invalid data', details: value })
    }
    for (const entry of value) {
      if (!isRecord(entry)
        || typeof entry.fontId !== 'string'
        || typeof entry.familyName !== 'string'
        || typeof entry.weight !== 'number') {
        throw new AppError({ code: 'invalid-response', message: 'documents.listFonts returned an invalid font entry', details: entry })
      }
    }
    return value as SystemFontFace[]
  },
  async readFont(fontId) {
    const value = await desktopTransport.invoke<unknown>(
      DESKTOP_COMMANDS.documents.readFont,
      { fontId },
    )
    return toUint8Array(value)
  },
  async copyImageToClipboard(dataUrl) {
    return desktopTransport.invoke(
      DESKTOP_COMMANDS.documents.copyImageToClipboard,
      pngDataUrlBytes(dataUrl),
    )
  },
  async setCurrentFile(filePath, seq) {
    const nextSeq = nextOpenFilesSyncSeq(seq)
    const value = await invokeDesktop<unknown>(
      DESKTOP_COMMANDS.documents.setCurrentFile,
      filePath ? { ...accessArgs(filePath), seq: nextSeq } : { path: null, seq: nextSeq },
    )
    if (!isRecord(value) || typeof value.success !== 'boolean') {
      throw new AppError({ code: 'invalid-response', message: 'documents.setCurrentFile returned invalid data', details: value })
    }
    return { success: value.success }
  },
  async setOpenFiles(filePaths, seq) {
    const files = filePaths.map(accessArgs)
    const nextSeq = nextOpenFilesSyncSeq(seq)
    const value = await invokeDesktop<unknown>(
      DESKTOP_COMMANDS.documents.setOpenFiles,
      { files, seq: nextSeq },
    )
    if (!isRecord(value) || typeof value.success !== 'boolean') {
      throw new AppError({ code: 'invalid-response', message: 'documents.setOpenFiles returned invalid data', details: value })
    }
    return { success: value.success }
  },
  async evictIdleCaches() {
    const value = await invokeDesktop<unknown>(
      DESKTOP_COMMANDS.documents.evictIdleCaches,
      undefined,
    )
    if (!isRecord(value) || typeof value.success !== 'boolean') {
      throw new AppError({ code: 'invalid-response', message: 'documents.evictIdleCaches returned invalid data', details: value })
    }
    return { success: value.success }
  },
}

export function evictDesktopBackendIdleCaches(): Promise<{ success: boolean }> | undefined {
  if (!isTauriAvailable()) {
    return undefined
  }
  return documents.evictIdleCaches()
}

const agents: AgentsApi = {
  list: async () => {
    const value = await invokeDesktop<unknown>(DESKTOP_COMMANDS.agents.list, undefined)
    if (!Array.isArray(value)) {
      throw new AppError({ code: 'invalid-response', message: 'agents.list returned invalid data', details: value })
    }
    for (const entry of value) {
      if (!isRecord(entry) || typeof entry.id !== 'string' || typeof entry.name !== 'string') {
        throw new AppError({ code: 'invalid-response', message: 'agents.list returned an invalid agent entry', details: entry })
      }
    }
    return value as AgentConfig[]
  },
  async save(agent) {
    await desktopTransport.invoke<AgentConfig>(DESKTOP_COMMANDS.agents.save, { config: agent })
    return agents.list()
  },
  async delete(agentId) {
    await desktopTransport.invoke<boolean>(DESKTOP_COMMANDS.agents.delete, { id: agentId })
    return agents.list()
  },
  conversations: {
    list: async () => {
      const value = await invokeDesktop<unknown>(
        DESKTOP_COMMANDS.agents.conversationsList,
        undefined,
      )
      if (!Array.isArray(value)) {
        throw new AppError({ code: 'invalid-response', message: 'agents.conversations.list returned invalid data', details: value })
      }
      return value as ConversationSummary[]
    },
    get: async (conversationId) => {
      const value = await invokeDesktop<unknown>(
        DESKTOP_COMMANDS.agents.conversationsGet,
        { id: conversationId },
      )
      assertConversationRecord(value, 'agents.conversations.get')
      return value
    },
    save: async (request) => {
      const value = await invokeDesktop<unknown>(
        DESKTOP_COMMANDS.agents.conversationsSave,
        { request },
      )
      assertConversationRecord(value, 'agents.conversations.save')
      return value
    },
    delete: async (conversationId) => {
      const value = await invokeDesktop<unknown>(
        DESKTOP_COMMANDS.agents.conversationsDelete,
        { id: conversationId },
      )
      if (typeof value !== 'boolean') {
        throw new AppError({ code: 'invalid-response', message: 'agents.conversations.delete returned invalid data', details: value })
      }
      return value
    },
    importCodex: async () => {
      const value = await invokeDesktop<unknown>(
        DESKTOP_COMMANDS.agents.conversationsImportCodex,
        undefined,
      )
      if (!isRecord(value)
        || typeof value.discovered !== 'number'
        || typeof value.imported !== 'number'
        || typeof value.messages !== 'number') {
        throw new AppError({ code: 'invalid-response', message: 'agents.conversations.importCodex returned invalid data', details: value })
      }
      return value as CodexImportResult
    },
  },
  async chat({ agentId, messages, conversationId, runId, onEvent }) {
    const channel = filteredChannel<AgentCollaborationEvent>(
      (event) => isRecord(event) && event.runId === runId,
      onEvent,
      'agents.chat',
    )
    try {
      const result = await desktopTransport.invoke<AgentTaskResult>(
        DESKTOP_COMMANDS.agents.chat,
        {
          request: { agentId, messages, conversationId, runId },
          onEvent: channel,
        },
      )
      return { runId, result }
    } finally {
      detachChannel(channel)
    }
  },
  async runTask({ agentIds, task, runId, rootAgentId, mode, onEvent }) {
    const channel = filteredChannel<AgentCollaborationEvent>(
      (event) => isRecord(event) && event.runId === runId,
      onEvent,
      'agents.runTask',
    )
    try {
      const result = await desktopTransport.invoke<AgentTaskResult[]>(
        DESKTOP_COMMANDS.agents.runTask,
        {
          request: { agentIds, task, runId, rootAgentId, mode },
          onEvent: channel,
        },
      )
      return { runId, result }
    } finally {
      detachChannel(channel)
    }
  },
  async cancel(runId) {
    const result = await invokeDesktop<unknown>(
      DESKTOP_COMMANDS.agents.cancel,
      { runId },
    )
    return isRecord(result) ? result as Awaited<ReturnType<AgentsApi['cancel']>> : { success: result === true }
  },
  sendDocumentResult(requestId, result) {
    return invokeDesktop(
      DESKTOP_COMMANDS.agents.sendDocumentResult,
      { result: { requestId, result } },
    )
  },
  sendDocumentEvent(event) {
    return invokeDesktop(
      DESKTOP_COMMANDS.agents.sendDocumentEvent,
      { event },
    )
  },
}

const providerCore: Omit<ProvidersApi, 'auth' | 'custom'> = {
  async list(forceRefresh) {
    const values = await invokeDesktop<ProviderDefinitionWire[]>(
      DESKTOP_COMMANDS.providers.list,
      forceRefresh === undefined ? undefined : { forceRefresh },
    )
    return values.map(fromProviderDefinitionWire)
  },
  async get(providerId) {
    const value = await invokeDesktop<ProviderDefinitionWire | null>(
      DESKTOP_COMMANDS.providers.get,
      { providerId },
    )
    return value ? fromProviderDefinitionWire(value) : null
  },
  async detectOllama(baseURL) {
    const value = await invokeDesktop<unknown>(
      DESKTOP_COMMANDS.providers.detectOllama,
      baseURL ? { baseUrl: baseURL } : undefined,
    )
    if (isRecord(value) && typeof value.available === 'boolean') {
      return value as Awaited<ReturnType<ProvidersApi['detectOllama']>>
    }
    const definition = fromProviderDefinitionWire(value as ProviderDefinitionWire)
    return {
      available: true,
      models: Array.isArray(definition.models) ? definition.models.map((model) => model.id) : [],
      baseURL: definition.api ?? baseURL ?? 'http://127.0.0.1:11434/v1',
    }
  },
  async setBaseURL(providerId, baseURL) {
    const value = await invokeDesktop<unknown>(
      DESKTOP_COMMANDS.providers.setBaseURL,
      { input: { providerId, baseUrl: baseURL } },
    )
    const result = successResult(value)
    if (result.success) notifyProviderCatalogMutated()
    return result
  },
}

const providerMutationListeners = new Set<() => void>()

export function onProviderCatalogMutated(listener: () => void): () => void {
  providerMutationListeners.add(listener)
  return () => {
    providerMutationListeners.delete(listener)
  }
}

function notifyProviderCatalogMutated(): void {
  for (const listener of providerMutationListeners) {
    try {
      listener()
    } catch (error) {
      console.error('[desktop] provider catalog mutation listener failed:', error)
    }
  }
}

const auth: ProvidersApi['auth'] = {
  getAll: () => invokeDesktop(
    DESKTOP_COMMANDS.providers.authGetAll,
    undefined,
  ),
  async set(providerId, apiKey) {
    const value = await invokeDesktop<unknown>(
      DESKTOP_COMMANDS.providers.authSet,
      { input: { providerId, apiKey } },
    )
    const result = successResult(value)
    if (result.success) notifyProviderCatalogMutated()
    return result
  },
  async remove(providerId) {
    const value = await invokeDesktop<unknown>(
      DESKTOP_COMMANDS.providers.authRemove,
      { providerId },
    )
    const result = successResult(value)
    if (result.success) notifyProviderCatalogMutated()
    return result
  },
}

const custom: ProvidersApi['custom'] = {
  async list() {
    const values = await invokeDesktop<CustomProviderWire[]>(
      DESKTOP_COMMANDS.providers.customList,
      undefined,
    )
    return values.map(fromCustomProviderWire)
  },
  async save(provider) {
    await desktopTransport.invoke<CustomProviderWire>(
      DESKTOP_COMMANDS.providers.customSave,
      toCustomProviderSaveArgs(provider),
    )
    notifyProviderCatalogMutated()
    return custom.list()
  },
  testConnection(baseURL, apiKey, protocol) {
    const input: CustomProviderTestInput = protocol === undefined
      ? { baseUrl: baseURL, apiKey }
      : { baseUrl: baseURL, apiKey, protocol }
    return invokeDesktop<CustomProviderTestResult>(
      DESKTOP_COMMANDS.providers.customTestConnection,
      { input },
    )
  },
  async delete(id) {
    await desktopTransport.invoke<boolean>(DESKTOP_COMMANDS.providers.customDelete, { id })
    notifyProviderCatalogMutated()
    return custom.list()
  },
}

const providers: ProvidersApi = { ...providerCore, auth, custom }

const processApi: ProcessApi = {
  probeDependencies: () => desktopTransport.invoke(DESKTOP_COMMANDS.process.probeDependencies),
  runCode: (filePath) => invokeDesktop(
    DESKTOP_COMMANDS.process.runCode,
    accessArgs(filePath),
  ),
  async debugStart(sessionId, filePath, breakpoints, onEvent) {
    const fileAccess = accessArgs(filePath)
    const channel = filteredChannel<RoutedDebugEvent>(
      (event) => isRecord(event) && event.sessionId === sessionId,
      (event) => {
        try {
          return onEvent(event)
        } finally {
          if (event.event === 'exit') {
            detachTrackedChannel(activeDebugChannels, sessionId, channel)
          }
        }
      },
      'process.debugStart',
    )
    detachTrackedChannel(activeDebugChannels, sessionId)
    activeDebugChannels.set(sessionId, channel)
    try {
      const result = await desktopTransport.invoke<DebugStartResult>(
        DESKTOP_COMMANDS.process.debugStart,
        {
          request: { sessionId, ...fileAccess, breakpoints },
          onEvent: channel,
        },
      )
      if (!result?.ok) {
        detachTrackedChannel(activeDebugChannels, sessionId, channel)
      }
      return result
    } catch (error) {
      detachTrackedChannel(activeDebugChannels, sessionId, channel)
      throw error
    }
  },
  async debugStop(sessionId) {
    const expectedChannel = activeDebugChannels.get(sessionId)
    try {
      return await invokeDesktop<{ success: boolean }>(
        DESKTOP_COMMANDS.process.debugStop,
        { sessionId },
      )
    } finally {
      if (expectedChannel) {
        detachTrackedChannel(activeDebugChannels, sessionId, expectedChannel)
      }
    }
  },
  debugCommand: (sessionId, command) => invokeDesktop(
    DESKTOP_COMMANDS.process.debugCommand,
    { request: { sessionId, command } },
  ),
  debugEvaluate: (sessionId, expression, id) => invokeDesktop(
    DESKTOP_COMMANDS.process.debugEvaluate,
    { request: { sessionId, expression, id } },
  ),
  async terminalStart(sessionId, options, onEvent) {
    const cwd = options?.cwd ? accessArgs(options.cwd) : undefined
    const channel = filteredChannel<TerminalEvent>(
      (event) => isRecord(event) && event.sessionId === sessionId,
      (event) => {
        try {
          return onEvent(event)
        } finally {
          if (event.type === 'exit') {
            detachTrackedChannel(activeTerminalChannels, sessionId, channel)
          }
        }
      },
      'process.terminalStart',
    )
    detachTrackedChannel(activeTerminalChannels, sessionId)
    activeTerminalChannels.set(sessionId, channel)
    try {
      const result = await desktopTransport.invoke<TerminalStartResult>(
        DESKTOP_COMMANDS.process.terminalStart,
        {
          request: {
            sessionId,
            cols: options?.cols,
            rows: options?.rows,
            ...(cwd ? { cwd: cwd.path, grantId: cwd.grantId } : {}),
          },
          onEvent: channel,
        },
      )
      if (!result?.started) {
        detachTrackedChannel(activeTerminalChannels, sessionId, channel)
      }
      return result
    } catch (error) {
      detachTrackedChannel(activeTerminalChannels, sessionId, channel)
      throw error
    }
  },
  terminalWrite: (sessionId, data) => invokeDesktop(
    DESKTOP_COMMANDS.process.terminalWrite,
    { request: { sessionId, data } },
  ),
  terminalResize: (sessionId, cols, rows) => invokeDesktop(
    DESKTOP_COMMANDS.process.terminalResize,
    { request: { sessionId, cols, rows } },
  ),
  async terminalKill(sessionId) {
    const expectedChannel = activeTerminalChannels.get(sessionId)
    try {
      return await invokeDesktop<{ success: boolean }>(
        DESKTOP_COMMANDS.process.terminalKill,
        { sessionId },
      )
    } finally {
      if (expectedChannel) {
        detachTrackedChannel(activeTerminalChannels, sessionId, expectedChannel)
      }
    }
  },
}

async function appVoid(
  command: string,
  args?: InvokeBody,
): Promise<void> {
  await desktopTransport.invoke(command, args)
}

const EXTERNAL_URL_CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/
const EXTERNAL_URL_PERCENT_CONTROL_CHAR_RE = /%(?:0[0-9a-f]|1[0-9a-f]|7f)/i
const EXTERNAL_MAILTO_EMAIL_RE = /^[A-Z0-9.!#$%&'*+=^_`{|}~-]+@[A-Z0-9](?:[A-Z0-9-]{0,61}[A-Z0-9])?(?:\.[A-Z0-9](?:[A-Z0-9-]{0,61}[A-Z0-9])?)+$/i
const EXTERNAL_MAILTO_QUERY_KEY_RE = /^[A-Za-z0-9._-]+$/
const BLOCKED_EXTERNAL_MAILTO_QUERY_KEYS = new Set(['attach', 'attachment'])

function assertSafeMailtoUrl(trimmed: string, parsed: URL): void {
  const rest = trimmed.slice('mailto:'.length)
  if (parsed.hostname.length > 0 || rest.startsWith('//')) {
    throw new AppError({ code: 'invalid-argument', message: 'openUrl rejected: mailto URL must not contain an authority' })
  }
  const queryIndex = rest.indexOf('?')
  const recipientsRaw = queryIndex === -1 ? rest : rest.slice(0, queryIndex)
  if (recipientsRaw.trim().length === 0) {
    throw new AppError({ code: 'invalid-argument', message: 'openUrl rejected: mailto URL requires at least one recipient' })
  }
  for (const rawRecipient of recipientsRaw.split(',')) {
    const recipient = rawRecipient.trim()
    if (!EXTERNAL_MAILTO_EMAIL_RE.test(recipient)) {
      throw new AppError({ code: 'invalid-argument', message: 'openUrl rejected: mailto URL contains an invalid recipient address' })
    }
  }
  if (queryIndex !== -1) {
    const queryRaw = rest.slice(queryIndex + 1)
    if (queryRaw.length === 0) {
      throw new AppError({ code: 'invalid-argument', message: 'openUrl rejected: mailto URL has an empty query string' })
    }
    for (const param of queryRaw.split('&')) {
      if (param.length === 0) {
        throw new AppError({ code: 'invalid-argument', message: 'openUrl rejected: mailto URL contains an empty query parameter' })
      }
      const eqIndex = param.indexOf('=')
      const key = eqIndex === -1 ? param : param.slice(0, eqIndex)
      if (!EXTERNAL_MAILTO_QUERY_KEY_RE.test(key)) {
        throw new AppError({ code: 'invalid-argument', message: 'openUrl rejected: mailto URL contains an invalid query key' })
      }
      if (BLOCKED_EXTERNAL_MAILTO_QUERY_KEYS.has(key.toLowerCase())) {
        throw new AppError({ code: 'invalid-argument', message: `openUrl rejected: mailto query parameter "${key}" is not allowed` })
      }
    }
  }
}

// Defense-in-depth for opening external URLs. The Rust `app_open_url` command
// already restricts the scheme to http/https/mailto (src-tauri/src/commands/app.rs),
// and we re-validate symmetrically on the frontend wrapper so a malformed or
// disallowed URL never reaches the system opener.
function assertSafeExternalUrl(url: string): void {
  if (typeof url !== 'string' || url.trim().length === 0) {
    throw new AppError({ code: 'invalid-argument', message: 'openUrl requires a non-empty URL' })
  }
  // Reject embedded raw or percent-encoded control characters before URL parsing.
  if (EXTERNAL_URL_CONTROL_CHAR_RE.test(url) || EXTERNAL_URL_PERCENT_CONTROL_CHAR_RE.test(url)) {
    throw new AppError({ code: 'invalid-argument', message: 'openUrl rejected: URL contains control characters' })
  }
  const trimmed = url.trim()
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    throw new AppError({ code: 'invalid-argument', message: 'openUrl rejected: malformed URL' })
  }
  if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
    if (!parsed.hostname) {
      throw new AppError({ code: 'invalid-argument', message: 'openUrl rejected: URL requires a host' })
    }
    return
  }
  if (parsed.protocol === 'mailto:') {
    assertSafeMailtoUrl(trimmed, parsed)
    return
  }
  throw new AppError({ code: 'invalid-argument', message: `openUrl rejected: unsupported scheme "${parsed.protocol}"` })
}

export interface AppListenOptions {
  signal?: AbortSignal
}

function resolveAbortSignal(options?: AppListenOptions | AbortSignal): AbortSignal | undefined {
  if (!options) return undefined
  if (typeof AbortSignal !== 'undefined' && options instanceof AbortSignal) return options
  return 'signal' in options ? options.signal : undefined
}

// setLanguage / setTheme / performMenuAction / openUrl resolve here as a
// constant `{ success: true }`: these fire-and-forget mutating commands reject
// on the Rust side (AppError transport), so a resolved call already means the
// native action was acknowledged. Deliberately not routed through successResult
// (review D2 tracks surfacing backend SuccessResult envelopes for these).
const app: AppApi = {
  platform,
  async setLanguage(language) {
    await invokeDesktop(
      DESKTOP_COMMANDS.app.setLanguage,
      { language },
    )
    return { success: true }
  },
  async setTheme(preference) {
    await invokeDesktop(
      DESKTOP_COMMANDS.app.setTheme,
      { preference },
    )
    return { success: true }
  },
  async performMenuAction(action) {
    await invokeDesktop(
      DESKTOP_COMMANDS.app.performMenuAction,
      { action },
    )
    return { success: true }
  },
  async syncNativeMenuAccelerators(accelerators) {
    await invokeDesktop(
      DESKTOP_COMMANDS.app.syncNativeMenuAccelerators,
      { accelerators },
    )
    return { success: true }
  },
  minimize: () => appVoid(DESKTOP_COMMANDS.app.minimize),
  maximize: () => appVoid(DESKTOP_COMMANDS.app.maximize),
  newWindow: (filePath) => appVoid(
    DESKTOP_COMMANDS.app.newWindow,
    filePath ? accessArgs(filePath) : undefined,
  ),
  async openUrl(url) {
    assertSafeExternalUrl(url)
    await invokeDesktop(
      DESKTOP_COMMANDS.app.openUrl,
      { url },
    )
    return { success: true }
  },
  toggleFullscreen: () => appVoid(DESKTOP_COMMANDS.app.toggleFullscreen),
  close: () => appVoid(DESKTOP_COMMANDS.app.close),
  confirmClose: () => appVoid(DESKTOP_COMMANDS.app.closeConfirm),
  quit: () => appVoid(DESKTOP_COMMANDS.app.quit),
  ackQuit: () => appVoid(DESKTOP_COMMANDS.app.quitAck),
  confirmQuit: () => appVoid(DESKTOP_COMMANDS.app.quitConfirm),
  cancelQuit: () => appVoid(DESKTOP_COMMANDS.app.quitCancel),
  confirmReload: (force?: boolean) => appVoid(DESKTOP_COMMANDS.app.reloadConfirm, { force: Boolean(force) }),
  checkForUpdate: async () => {
    const value = await desktopTransport.invoke<unknown>(DESKTOP_COMMANDS.app.checkForUpdate)
    if (!isRecord(value)
      || typeof value.available !== 'boolean'
      || typeof value.currentVersion !== 'string') {
      throw new AppError({ code: 'invalid-response', message: 'app.checkForUpdate returned invalid data', details: value })
    }
    return value as Awaited<ReturnType<AppApi['checkForUpdate']>>
  },
  installUpdate: () => desktopTransport.invoke(DESKTOP_COMMANDS.app.installUpdate),
  markStartupHealthy: () => desktopTransport.invoke(DESKTOP_COMMANDS.app.markStartupHealthy),
  async takeStartupFiles() {
    const values = await desktopTransport.invoke<unknown[]>(DESKTOP_COMMANDS.app.takeStartupFiles)
    return values.map((value) => grantedPath(value, 'app.takeStartupFiles'))
  },
  takeRecoveryNotices: () => desktopTransport.invoke(DESKTOP_COMMANDS.app.takeRecoveryNotices),
  async confirm(message, title) {
    const confirmed = await invokeDesktop<unknown>(
      DESKTOP_COMMANDS.app.dialogConfirm,
      { message, title },
    )
    if (typeof confirmed !== 'boolean') {
      throw new AppError({
        code: 'invalid-response',
        message: 'app.confirm returned invalid data',
        details: confirmed,
      })
    }
    return confirmed
  },
  alert: (message, title) => appVoid(DESKTOP_COMMANDS.app.dialogAlert, { message, title }),
  async listen<T>(
    channel: string,
    callback: (payload: T) => void,
    options?: AppListenOptions | AbortSignal,
  ): Promise<() => void> {
    const signal = resolveAbortSignal(options)
    let disposed = signal?.aborted === true
    let rawUnlisten: (() => void) | undefined

    const unlisten = (): void => {
      if (disposed) {
        if (rawUnlisten) {
          const dispose = rawUnlisten
          rawUnlisten = undefined
          dispose()
        }
        return
      }
      disposed = true
      if (signal) {
        signal.removeEventListener('abort', onAbort)
      }
      const dispose = rawUnlisten
      rawUnlisten = undefined
      dispose?.()
    }

    const onAbort = (): void => {
      unlisten()
    }

    if (disposed) {
      return unlisten
    }

    if (signal) {
      signal.addEventListener('abort', onAbort, { once: true })
    }

    try {
      const dispose = await desktopTransport.listen<T>(channel, (payload) => {
        if (disposed) return
        invokeSafely(`[desktop-event] Handler failed for ${channel}`, callback, payload)
      })
      if (disposed) {
        dispose()
        return unlisten
      }
      rawUnlisten = dispose
      return unlisten
    } catch (error: unknown) {
      if (signal) {
        signal.removeEventListener('abort', onAbort)
      }
      disposed = true
      throw error
    }
  },
}

export const desktopApi: DesktopApi = {
  files,
  documents,
  agents,
  providers,
  process: processApi,
  app,
}
