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
  kind?: NativeCloseFlowKind
  signal: AbortSignal
  isDisposed?: () => boolean
  onProceed: () => void | Promise<void>
  onCancel?: () => void | Promise<unknown>
  flushTimeoutMs?: number
  agentFlushTimeoutMs?: number
}): Promise<void> {
  const {
    kind = 'close',
    signal,
    isDisposed,
    onProceed,
    onCancel,
    flushTimeoutMs,
    agentFlushTimeoutMs,
  } = options
  let allowed: boolean
  try {
    allowed = await runCloseGuard(signal)
  } catch (error) {
    console.error('[close-guard] Dirty-document check failed', error)
    allowed = false
  }
  if (isDisposed?.() || signal.aborted) {
    return
  }
  if (allowed) {
    if (kind === 'quit') {
      await awaitFileSessionFlush(flushTimeoutMs)
    } else {
      await Promise.all([
        awaitAgentLifecycleFlush(agentFlushTimeoutMs ?? flushTimeoutMs ?? AGENT_LIFECYCLE_FLUSH_TIMEOUT_MS),
        awaitFileSessionFlush(flushTimeoutMs),
      ])
    }
    if (isDisposed?.() || signal.aborted) {
      return
    }
    await onProceed()
  } else {
    try {
      await Promise.resolve(onCancel?.())
    } catch (error) {
      console.error('[close-guard] Failed to cancel quit flow', error)
    }
  }
}

export type NativeCloseFlowKind = 'close' | 'quit' | 'reload'

export interface ActiveNativeCloseFlow {
  kind: NativeCloseFlowKind
  controller: AbortController
  quitConfirmed?: boolean
}

export interface NativeCloseFlowCoordinatorOptions {
  flowRef?: { current: ActiveNativeCloseFlow | null }
  isDisposed?: () => boolean
  cancelQuit: () => Promise<unknown>
  flushTimeoutMs?: number
}

export interface CancelActiveFlowOptions {
  cancelPendingQuit?: boolean
}

export interface NativeCloseFlowCoordinator {
  beginFlow: (
    kind: NativeCloseFlowKind,
    onProceed: () => void | Promise<void>,
    onCancel?: () => void | Promise<unknown>,
  ) => Promise<void>
  cancelActiveFlow: (options?: CancelActiveFlowOptions) => void
  getActiveFlow: () => ActiveNativeCloseFlow | null
}

/**
 * Coordinates native close / quit / reload flows for a single window.
 * When an active `quit` flow (whose backend 30s fallback timer was already
 * disarmed by `ackQuit`) is superseded by a `close` or `reload` request, or
 * torn down during unmount before `confirmQuit` runs, notifies the native shell
 * via `cancelQuit` so `WindowGuard` does not stay permanently armed.
 */
export function createNativeCloseFlowCoordinator(
  options: NativeCloseFlowCoordinatorOptions,
): NativeCloseFlowCoordinator {
  const flowRef = options.flowRef ?? { current: null }

  const beginFlow = (
    kind: NativeCloseFlowKind,
    onProceed: () => void | Promise<void>,
    onCancel?: () => void | Promise<unknown>,
  ): Promise<void> => {
    const prev = flowRef.current
    if (prev) {
      prev.controller.abort()
      if (prev.kind === 'quit' && !prev.quitConfirmed && kind !== 'quit') {
        void options.cancelQuit().catch((error: unknown) => {
          console.error('[close-guard] Failed to cancel superseded quit flow', error)
        })
      }
    }
    const controller = new AbortController()
    const activeFlow: ActiveNativeCloseFlow = {
      kind,
      controller,
      quitConfirmed: false,
    }
    flowRef.current = activeFlow
    return runNativeCloseFlow({
      kind,
      signal: controller.signal,
      isDisposed: options.isDisposed,
      onProceed: async () => {
        if (kind === 'quit') {
          activeFlow.quitConfirmed = true
        }
        await onProceed()
      },
      onCancel,
      flushTimeoutMs: options.flushTimeoutMs,
    }).finally(() => {
      if (flowRef.current?.controller === controller) {
        flowRef.current = null
      }
    })
  }

  const cancelActiveFlow = (cancelOptions?: CancelActiveFlowOptions): void => {
    const active = flowRef.current
    flowRef.current = null
    if (!active) {
      return
    }
    active.controller.abort()
    if (cancelOptions?.cancelPendingQuit && active.kind === 'quit' && !active.quitConfirmed) {
      void options.cancelQuit().catch((error: unknown) => {
        console.error('[close-guard] Failed to cancel active quit flow on unmount', error)
      })
    }
  }

  return {
    beginFlow,
    cancelActiveFlow,
    getActiveFlow: () => flowRef.current,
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
  const flowRef = useRef<ActiveNativeCloseFlow | null>(null)

  useEffect(() => {
    if (!isTauriAvailable()) {
      return
    }
    let disposed = false
    const controller = new AbortController()
    const unlistenList: Array<() => void> = []
    const coordinator = createNativeCloseFlowCoordinator({
      flowRef,
      isDisposed: () => disposed || controller.signal.aborted,
      cancelQuit: () => desktopApi.app.cancelQuit(),
    })

    const subscriptions: Array<[string, (payload?: unknown) => void]> = [
      [CLOSE_REQUESTED_EVENT, () => {
        if (disposed || controller.signal.aborted) return
        void coordinator.beginFlow('close', () => desktopApi.app.confirmClose())
      }],
      [QUIT_REQUESTED_EVENT, () => {
        if (disposed || controller.signal.aborted) return
        void desktopApi.app.ackQuit().catch((error: unknown) => {
          console.error('[close-guard] Failed to acknowledge quit request', error)
        })
        void coordinator.beginFlow(
          'quit',
          () => desktopApi.app.confirmQuit(),
          () => desktopApi.app.cancelQuit(),
        )
      }],
      [RELOAD_REQUEST_EVENT, (payload) => {
        if (disposed || controller.signal.aborted) return
        const force = Boolean((payload as ReloadPayload)?.force)
        void coordinator.beginFlow('reload', async () => {
          await cancelActiveAgentRunBeforeReload()
          await desktopApi.app.confirmReload(force)
        })
      }],
      [QUIT_CANCEL_EVENT, () => {
        if (disposed || controller.signal.aborted) return
        // Another window cancelled the quit: close this window's prompt
        // without echoing cancelQuit back to the native shell.
        coordinator.cancelActiveFlow()
      }],
    ]

    for (const [event, handler] of subscriptions) {
      desktopApi.app
        .listen(event, handler, { signal: controller.signal })
        .then((unlisten) => {
          // Mirror platform/subscription.ts: if the hook already disposed while
          // Tauri was still registering the listener, unlisten immediately
          // instead of leaking the native event subscription.
          if (disposed || controller.signal.aborted) {
            unlisten()
          } else {
            unlistenList.push(unlisten)
          }
        })
        .catch((error: unknown) => {
          console.error(`[close-guard] Failed to listen for ${event}`, error)
        })
    }

    return () => {
      disposed = true
      controller.abort()
      coordinator.cancelActiveFlow({ cancelPendingQuit: true })
      for (const unlisten of unlistenList) {
        unlisten()
      }
    }
  }, [])
}
