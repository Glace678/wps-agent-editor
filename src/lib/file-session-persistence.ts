import { desktopApi } from '@/platform'
import { isSamePath } from '@/lib/path'
import { safeStorage } from '@/lib/safe-storage'
import { useEditorStore } from '@/stores/editor.store'
import { selectFileSession, useFileSessionStore } from '@/stores/file-session.store'
import type { FileSessionState } from '@/types/desktop-api'

export type SaveFileSession = (session: FileSessionState) => Promise<void>

export interface RestoreStartupSessionOptions {
  restoredSession: FileSessionState
  restoreDocuments: boolean
  drainStartupFiles: () => Promise<number>
  preloadEditor?: (filePath: string) => void
  onHydrated?: () => void
  isDisposed?: () => boolean
  storage?: Pick<Storage, 'removeItem'> | null
}

/**
 * Drains any explicit startup files first, then hydrates the authoritative
 * `FileSessionStore` snapshot so explicit launch targets take precedence over
 * the persisted `activeFile` without preloading or mounting stale documents.
 *
 * Legacy `notepad-last-file` is silently removed and never used as a fallback,
 * keeping auxiliary windows isolated and preventing closed tabs from reviving.
 */
export async function restoreStartupFileSession({
  restoredSession,
  restoreDocuments,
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

  let drainedStartupFiles = 0
  try {
    drainedStartupFiles = await drainStartupFiles()
  } catch (error) {
    console.error('[startup-files] Failed to drain startup files before session hydration', error)
  }
  if (isDisposed()) return

  const baseSession: FileSessionState = restoreDocuments
    ? restoredSession
    : { ...restoredSession, openFiles: [], activeFile: null }
  const explicitCurrentFile = useEditorStore.getState().currentFile
  const sessionToHydrate: FileSessionState = explicitCurrentFile
    ? {
      ...baseSession,
      openFiles: baseSession.openFiles.some((path) => isSamePath(path, explicitCurrentFile))
        ? baseSession.openFiles
        : [...baseSession.openFiles, explicitCurrentFile],
      activeFile: explicitCurrentFile,
    }
    : baseSession

  const initialPreloadFile = explicitCurrentFile
    ?? (drainedStartupFiles === 0 && restoreDocuments ? baseSession.activeFile : null)
  if (initialPreloadFile) {
    preloadEditor?.(initialPreloadFile)
  }

  useFileSessionStore.getState().hydrate(sessionToHydrate)
  onHydrated?.()

  if (drainedStartupFiles > 0) return
  if (isDisposed() || !restoreDocuments || useEditorStore.getState().currentFile) return
  if (baseSession.activeFile) {
    useEditorStore.getState().setCurrentFile(baseSession.activeFile)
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
    if (!state.hydrated || !prevState.hydrated) return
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
