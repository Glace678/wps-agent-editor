import { desktopApi } from '@/platform'
import { selectFileSession, useFileSessionStore } from '@/stores/file-session.store'
import type { FileSessionState } from '@/types/desktop-api'

export type SaveFileSession = (session: FileSessionState) => Promise<void>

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
