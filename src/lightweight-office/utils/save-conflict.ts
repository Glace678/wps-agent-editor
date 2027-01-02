import { AppError } from '@/platform/app-error'
import type { SaveBaseline } from '@/types/desktop-api'
import type { FileStatInfo } from '@/types/generated/FileStatInfo'

/** The subset of file stat used to detect an external modification. */
export type FileBaselineStat = Pick<FileStatInfo, 'size' | 'modifiedAt'>

export type SaveConflictDecision = 'proceed' | 'reload' | 'save-as'

export type SaveConflictResolution = 'overwrite' | 'save-as' | 'reload' | 'cancel'

/**
 * Outcome returned by a document editor's registered save handler.
 * - `'saved'` (or `void` for backward compatibility): content was written to disk.
 * - `'reloaded'`: local edits were discarded and replaced by the disk version
 *   during conflict resolution; pending close/quit/navigation must be aborted.
 */
export type DocumentSaveOutcome = 'saved' | 'reloaded'

export type DocumentSaveHandler = () => Promise<DocumentSaveOutcome | void>

export function normalizeDocumentSaveOutcome(
  outcome: DocumentSaveOutcome | void,
): DocumentSaveOutcome {
  return outcome === 'reloaded' ? 'reloaded' : 'saved'
}

export interface SaveConflictDialogRequest {
  fileName: string
  filePath: string
}

export type SaveConflictDialogHandler = (
  request: SaveConflictDialogRequest,
) => Promise<SaveConflictResolution>

let activeSaveConflictDialogHandler: SaveConflictDialogHandler | null = null

export function registerSaveConflictDialogHandler(
  handler: SaveConflictDialogHandler,
): () => void {
  activeSaveConflictDialogHandler = handler
  return () => {
    if (activeSaveConflictDialogHandler === handler) {
      activeSaveConflictDialogHandler = null
    }
  }
}

export function toSaveBaseline(
  stat: FileBaselineStat | null | undefined,
): SaveBaseline | undefined {
  if (!stat) {
    return undefined
  }
  return {
    modifiedAtMs: stat.modifiedAt,
    size: stat.size,
  }
}

export function isFileConflictError(error: unknown): boolean {
  return AppError.from(error).code === 'file-conflict'
}

export async function resolveFileConflictChoice(args: {
  fileName: string
  filePath: string
  confirm?: (message: string) => boolean | Promise<boolean>
  conflictMessage?: string
}): Promise<SaveConflictResolution> {
  if (activeSaveConflictDialogHandler) {
    return activeSaveConflictDialogHandler({
      fileName: args.fileName,
      filePath: args.filePath,
    })
  }
  if (args.confirm && args.conflictMessage) {
    const reload = await args.confirm(args.conflictMessage)
    return reload ? 'reload' : 'save-as'
  }
  return 'cancel'
}

/**
 * Capture a file's conflict-detection baseline (`size` and `modifiedAt`).
 * Returns `null` when the file does not exist yet or when `stat` fails, so
 * callers can safely refresh or clear their stored baseline without masking
 * completed writes.
 */
export async function readFileBaselineStat(
  filePath: string,
  stat: (path: string) => Promise<FileStatInfo>,
): Promise<FileBaselineStat | null> {
  try {
    const info = await stat(filePath)
    return info.exists ? { size: info.size, modifiedAt: info.modifiedAt } : null
  } catch {
    return null
  }
}

/**
 * Compare the file on disk against the stat captured when it was opened.
 *
 * When the size or modified time differs, another program (or another window)
 * has changed the file since this editor loaded it; overwriting it would
 * silently destroy those changes. The caller asks the user:
 * - confirm  → discard local edits and reload the external version;
 * - cancel   → keep local edits, forcing a Save As instead.
 *
 * Mirrors the policy PdfViewer already implements (wps_04 F5).
 */
export async function checkSaveConflict(args: {
  filePath: string
  baseline: FileBaselineStat | null | undefined
  stat: (path: string) => Promise<FileStatInfo>
  confirm: (message: string) => boolean | Promise<boolean>
  conflictMessage: string
}): Promise<SaveConflictDecision> {
  if (!args.baseline) return 'proceed'
  const latest = await args.stat(args.filePath)
  if (!latest.exists) return 'save-as'
  if (
    latest.size === args.baseline.size
    && latest.modifiedAt === args.baseline.modifiedAt
  ) {
    return 'proceed'
  }
  return (await args.confirm(args.conflictMessage)) ? 'reload' : 'save-as'
}

export interface PendingConflictReload {
  readonly filePath: string
  readonly promise: Promise<void>
  readonly resolve: () => void
  readonly reject: (reason?: unknown) => void
}

export interface PendingConflictReloadSlot {
  current: PendingConflictReload | null
}

export function createPendingConflictReload(filePath: string): PendingConflictReload {
  let settled = false
  let resolvePromise!: () => void
  let rejectPromise!: (reason?: unknown) => void
  const promise = new Promise<void>((resolve, reject) => {
    resolvePromise = resolve
    rejectPromise = reject
  })
  promise.catch(() => undefined)
  return {
    filePath,
    promise,
    resolve: () => {
      if (settled) return
      settled = true
      resolvePromise()
    },
    reject: (reason?: unknown) => {
      if (settled) return
      settled = true
      rejectPromise(reason ?? new Error('Conflict reload failed'))
    },
  }
}

export function beginPendingConflictReload(
  slot: PendingConflictReloadSlot,
  filePath: string,
): PendingConflictReload {
  const previous = slot.current
  if (previous) {
    slot.current = null
    previous.reject(new Error('Conflict reload superseded'))
  }
  const next = createPendingConflictReload(filePath)
  slot.current = next
  return next
}

export function resolvePendingConflictReload(
  slot: PendingConflictReloadSlot,
  filePath: string,
  onBeforeResolve?: () => void,
): boolean {
  const pending = slot.current
  if (!pending || pending.filePath !== filePath) return false
  slot.current = null
  try {
    onBeforeResolve?.()
  } catch (error) {
    pending.reject(error)
    throw error
  }
  pending.resolve()
  return true
}

export function rejectPendingConflictReload(
  slot: PendingConflictReloadSlot,
  filePath: string,
  reason: unknown,
): boolean {
  const pending = slot.current
  if (!pending || pending.filePath !== filePath) return false
  slot.current = null
  pending.reject(reason)
  return true
}

export function cancelPendingConflictReload(
  slot: PendingConflictReloadSlot,
  options?: { preserveFilePath?: string; reason?: string },
): boolean {
  const pending = slot.current
  if (!pending) return false
  if (options?.preserveFilePath !== undefined && pending.filePath === options.preserveFilePath) {
    return false
  }
  slot.current = null
  pending.reject(new Error(options?.reason ?? 'Conflict reload cancelled'))
  return true
}
