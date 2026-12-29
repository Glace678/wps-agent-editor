import { isSamePath } from '@/lib/path'
import { invalidatePreparedFileCache } from '@/lightweight-office/utils/file-io'
import { useEditorStore } from '@/stores/editor.store'
import { useFileSessionStore } from '@/stores/file-session.store'

export type FileMutationErrorKey =
  | 'recentFiles.errorFileOpen'
  | 'recentFiles.errorNameExists'
  | 'recentFiles.errorInvalidName'
  | 'recentFiles.errorNotFound'
  | 'recentFiles.errorOperationFailed'

export function isOpenInEditor(path: string): boolean {
  const current = useEditorStore.getState().currentFile
  return Boolean(current && isSamePath(current, path))
    || useFileSessionStore.getState().openFiles.some((open) => isSamePath(open, path))
}

export function resolveFileMutationErrorKey(errorCode?: string): FileMutationErrorKey {
  switch (errorCode) {
    case 'file-open':
      return 'recentFiles.errorFileOpen'
    case 'name-exists':
      return 'recentFiles.errorNameExists'
    case 'invalid-name':
      return 'recentFiles.errorInvalidName'
    case 'not-found':
      return 'recentFiles.errorNotFound'
    default:
      return 'recentFiles.errorOperationFailed'
  }
}

export interface HistoryRestoreResultLike {
  success: boolean
  errorCode?: string
  historyWarning?: string
}

export interface ExecuteHistoryRestoreDeps {
  restore: (filePath: string, versionId: string) => Promise<HistoryRestoreResultLike>
  invalidateCache?: (filePath?: string) => void
}

export type HistoryRestoreOutcome =
  | { ok: true; historyWarning?: string }
  | { ok: false; errorKey: FileMutationErrorKey }

export async function executeHistoryRestore(
  filePath: string,
  versionId: string,
  deps: ExecuteHistoryRestoreDeps,
): Promise<HistoryRestoreOutcome> {
  if (isOpenInEditor(filePath)) {
    return { ok: false, errorKey: 'recentFiles.errorFileOpen' }
  }
  const result = await deps.restore(filePath, versionId)
  if (!result.success) {
    return { ok: false, errorKey: resolveFileMutationErrorKey(result.errorCode) }
  }
  const invalidate = deps.invalidateCache ?? invalidatePreparedFileCache
  invalidate(filePath)
  const historyWarning = typeof result.historyWarning === 'string' && result.historyWarning.trim().length > 0
    ? result.historyWarning.trim()
    : undefined
  return historyWarning ? { ok: true, historyWarning } : { ok: true }
}
