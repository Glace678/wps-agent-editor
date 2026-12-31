import { desktopApi } from '@/platform'
import { AppError } from '@/platform/app-error'
import { safeStorage } from '@/lib/safe-storage'
import { useEditorStore } from '@/stores/editor.store'
import { selectFileSession, useFileSessionStore } from '@/stores/file-session.store'
import type { FileSessionState } from '@/types/desktop-api'

export type SaveFileSession = (session: FileSessionState) => Promise<void>

export interface RestoreStartupSessionOptions {
  restoredSession: FileSessionState
  restoreDocuments: boolean
  readOnly?: boolean
  drainStartupFiles: () => Promise<number>
  preloadEditor?: (filePath: string) => void
  onHydrated?: () => void
  isDisposed?: () => boolean
  storage?: Pick<Storage, 'removeItem'> | null
}

/**
 * Hydrates the authoritative `FileSessionStore` snapshot and opens either
 * explicit startup files or the session's persisted `activeFile`.
 *
 * Legacy `notepad-last-file` is silently removed and never used as a fallback,
 * keeping auxiliary windows isolated and preventing closed tabs from reviving.
 */
export async function restoreStartupFileSession({
  restoredSession,
  restoreDocuments,
  readOnly = false,
  drainStartupFiles,
  preloadEditor,
  onHydrated,
  isDisposed = () => false,
  storage,
}: RestoreStartupSessionOptions): Promise<void> {
  try {
    if (storage === undefined) {
      safeStorage.remove('notepad-last-file')
    } else {
      storage?.removeItem('notepad-last-file')
    }
  } catch {
    /* ignore storage access errors */
  }

  if (restoreDocuments && restoredSession.activeFile) {
    preloadEditor?.(restoredSession.activeFile)
  }
  useFileSessionStore.getState().hydrate(
    restoreDocuments
      ? restoredSession
      : { ...restoredSession, openFiles: [], activeFile: null },
    { readOnly },
  )
  onHydrated?.()

  if (await drainStartupFiles()) return
  if (isDisposed() || !restoreDocuments || useEditorStore.getState().currentFile) return
  if (restoredSession.activeFile) {
    useEditorStore.getState().setCurrentFile(restoredSession.activeFile)
  }
}

type FileSessionFlusher = () => Promise<void>

let activeFlusher: FileSessionFlusher | null = null

/**
 * Triggers and awaits completion of any queued or in-flight file-session save.
 * Resolves immediately when no persistence subscriber is active or nothing is pending.
 */
export async function flushFileSession(): Promise<void> {
  const flusher = activeFlusher
  if (!flusher) return
  await flusher()
}

/**
 * Subscribes to `useFileSessionStore` and coalesces session snapshots into
 * sequential `saveSession` IPC calls, registering an awaitable `flushFileSession`
 * handle for close/quit/reload guards.
 */
export function installFileSessionPersistence(
  saveSession: SaveFileSession = (session) => desktopApi.files.saveSession(session),
): () => void {
  let pending: FileSessionState | null = null
  let inflight: Promise<void> | null = null
  let scheduled = false

  const flush: FileSessionFlusher = () => {
    if (inflight) return inflight
    if (!pending) return Promise.resolve()

    const run = (async () => {
      try {
        while (pending) {
          const snapshot = pending
          pending = null
          try {
            await saveSession(snapshot)
          } catch (error) {
            if (AppError.from(error).code === 'unsupported-data-version') {
              useFileSessionStore.setState({ readOnly: true })
              pending = null
              console.warn(
                '[file-session] Refused to overwrite newer session data version; entering read-only protection mode',
                error,
              )
              break
            }
            console.error('[file-session] Failed to persist the workspace session', error)
          }
        }
      } finally {
        inflight = null
      }
    })()

    inflight = run
    return run
  }

  activeFlusher = flush

  const unsubscribe = useFileSessionStore.subscribe((state, prevState) => {
    if (!state.hydrated || !prevState.hydrated || state.readOnly) {
      return
    }
    pending = selectFileSession(state)
    if (scheduled) return
    scheduled = true
    queueMicrotask(() => {
      scheduled = false
      void flush()
    })
  })

  return () => {
    unsubscribe()
    if (activeFlusher === flush) {
      activeFlusher = null
    }
  }
}
