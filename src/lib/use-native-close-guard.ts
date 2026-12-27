import { useEffect, useRef } from 'react'
import { desktopApi, isTauriAvailable } from '@/platform'
import { documentBridge } from '@/lightweight-office/agent/document-bridge'
import { useAgentStore } from '@/stores/agent.store'
import { runCloseGuard } from './close-guard'
import { flushFileSession } from './file-session-persistence'
import { flushAgentLifecycle, hasAgentLifecycleFlusher } from './agent-session-lifecycle'

// Native shell event names; must match the constants in
// src-tauri/src/commands/app.rs (wps_10 A1).
const CLOSE_REQUESTED_EVENT = 'app:close-requested'
const QUIT_REQUESTED_EVENT = 'app:quit-requested'
const QUIT_CANCEL_EVENT = 'app:quit-cancel'
const RELOAD_REQUEST_EVENT = 'app:reload-request'

export const FILE_SESSION_FLUSH_TIMEOUT_MS = 1000
export const AGENT_LIFECYCLE_FLUSH_TIMEOUT_MS = 1500

type ReloadPayload = { force?: boolean } | null

export interface ReloadAgentCleanupDeps {
  getActiveRunId?: () => string | null
  endRun?: (runId: string) => void
  cancelRun?: (runId: string) => Promise<unknown>
}

export async function cancelActiveAgentRunBeforeReload(
  deps: ReloadAgentCleanupDeps = {},
): Promise<string | null> {
  const activeRunId = (deps.getActiveRunId ?? (() => useAgentStore.getState().activeRunId))()
  if (!activeRunId) return null
  ;(deps.endRun ?? ((runId) => documentBridge.endRun(runId)))(activeRunId)
  try {
    await (deps.cancelRun ?? ((runId) => desktopApi.agents.cancel(runId)))(activeRunId)
  } catch (error) {
    console.warn('[close-guard] Failed to cancel active agent run before reload', error)
  }
  return activeRunId
}

async function awaitAgentLifecycleFlush(timeoutMs = AGENT_LIFECYCLE_FLUSH_TIMEOUT_MS): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | null = null
  try {
    await Promise.race([
      (async () => {
        if (hasAgentLifecycleFlusher()) {
          await flushAgentLifecycle()
        } else {
          await cancelActiveAgentRunBeforeReload()
        }
      })(),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, timeoutMs)
      }),
    ])
  } catch (error) {
    console.error('[close-guard] Failed to flush agent lifecycle before proceeding', error)
  } finally {
    if (timer !== null) {
      clearTimeout(timer)
    }
  }
}

async function awaitFileSessionFlush(timeoutMs = FILE_SESSION_FLUSH_TIMEOUT_MS): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | null = null
  try {
    await Promise.race([
      flushFileSession(),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, timeoutMs)
      }),
    ])
  } catch (error) {
    console.error('[close-guard] Failed to flush file session before proceeding', error)
  } finally {
    if (timer !== null) {
      clearTimeout(timer)
    }
  }
}

export async function runNativeCloseFlow(options: {
  signal: AbortSignal
  isDisposed?: () => boolean
  onProceed: () => void | Promise<void>
  onCancel?: () => void
  flushTimeoutMs?: number
  agentFlushTimeoutMs?: number
}): Promise<void> {
  const { signal, isDisposed, onProceed, onCancel, flushTimeoutMs, agentFlushTimeoutMs } = options
  let allowed: boolean
  try {
    allowed = await runCloseGuard(signal)
  } catch (error) {
    console.error('[close-guard] Dirty-document check failed', error)
    allowed = false
  }
  if (isDisposed?.() || signal.aborted) return
  if (allowed) {
    await Promise.all([
      awaitAgentLifecycleFlush(agentFlushTimeoutMs ?? flushTimeoutMs ?? AGENT_LIFECYCLE_FLUSH_TIMEOUT_MS),
      awaitFileSessionFlush(flushTimeoutMs),
    ])
    if (isDisposed?.() || signal.aborted) return
    await onProceed()
  } else {
    onCancel?.()
  }
}

/**
 * Subscribes to native close / quit / reload requests and runs the registered
 * dirty-document handler before letting the native shell proceed. A new request
 * replaces the previous flow (its prompts abort).
 *
 * Mounted once at the application root so it answers even while no document
 * editor is rendered (no handler → proceed immediately).
 */
export function useNativeCloseGuard(): void {
  const flowRef = useRef<AbortController | null>(null)

  useEffect(() => {
    if (!isTauriAvailable()) return
    let disposed = false
    const unlistenList: Array<() => void> = []

    const beginFlow = (onProceed: () => void | Promise<void>, onCancel?: () => void): void => {
      flowRef.current?.abort()
      const controller = new AbortController()
      flowRef.current = controller
      void runNativeCloseFlow({
        signal: controller.signal,
        isDisposed: () => disposed,
        onProceed,
        onCancel,
      })
    }

    const subscriptions: Array<[string, (payload?: unknown) => void]> = [
      [CLOSE_REQUESTED_EVENT, () => {
        beginFlow(() => desktopApi.app.confirmClose())
      }],
      [QUIT_REQUESTED_EVENT, () => {
        void desktopApi.app.ackQuit().catch((error: unknown) => {
          console.error('[close-guard] Failed to acknowledge quit request', error)
        })
        beginFlow(
          () => desktopApi.app.confirmQuit(),
          () => desktopApi.app.cancelQuit(),
        )
      }],
      [RELOAD_REQUEST_EVENT, (payload) => {
        const force = Boolean((payload as ReloadPayload)?.force)
        beginFlow(async () => {
          await cancelActiveAgentRunBeforeReload()
          await desktopApi.app.confirmReload(force)
        })
      }],
      [QUIT_CANCEL_EVENT, () => {
        // Another window cancelled the quit: close this window's prompt.
        flowRef.current?.abort()
        flowRef.current = null
      }],
    ]

    for (const [event, handler] of subscriptions) {
      desktopApi.app
        .listen(event, handler)
        .then((unlisten) => {
          // Mirror platform/subscription.ts: if the hook already disposed while
          // Tauri was still registering the listener, unlisten immediately
          // instead of leaking the native event subscription.
          if (disposed) unlisten()
          else unlistenList.push(unlisten)
        })
        .catch((error: unknown) => {
          console.error(`[close-guard] Failed to listen for ${event}`, error)
        })
    }

    return () => {
      disposed = true
      flowRef.current?.abort()
      for (const unlisten of unlistenList) unlisten()
    }
  }, [])
}
