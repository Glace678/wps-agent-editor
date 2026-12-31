import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { JSDOM } from 'jsdom'
import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import {
  flushActiveAgentRun,
  registerAgentLifecycleFlusher,
} from '../src/lib/agent-session-lifecycle'
import { registerCloseGuardHandler } from '../src/lib/close-guard'
import {
  cancelActiveAgentRunBeforeReload,
  createNativeCloseFlowCoordinator,
  runNativeCloseFlow,
  useNativeCloseGuard,
} from '../src/lib/use-native-close-guard'
import { configureTauriBindings, DESKTOP_COMMANDS, desktopApi } from '../src/platform'
import { documentBridge } from '../src/lightweight-office/agent/document-bridge'
import { useAgentStore } from '../src/stores/agent.store'

async function verifyReloadGuardCancelsActiveRunAndClearsBridgeTarget(): Promise<void> {
  const order: string[] = []
  documentBridge.setPlainText('Reload target doc', 'reload-doc.txt', 'system')
  documentBridge.beginRun('reload-active-run', 'reload-doc.txt')
  useAgentStore.getState().setActiveRunId('reload-active-run')

  try {
    const cancelledRunId = await cancelActiveAgentRunBeforeReload({
      endRun: (runId) => {
        order.push(`endRun:${runId}`)
        documentBridge.endRun(runId)
      },
      cancelRun: async (runId) => {
        order.push(`cancel:${runId}`)
        return { success: true }
      },
    })

    assert.equal(cancelledRunId, 'reload-active-run')
    assert.deepEqual(order, ['endRun:reload-active-run', 'cancel:reload-active-run'])

    // After endRun, the run is cancelled on the bridge and cannot mutate the document.
    await assert.rejects(
      documentBridge.execute({
        action: 'insertText',
        runId: 'reload-active-run',
        text: ' must-not-apply',
      }),
      /AGENT_RUN_CANCELLED/,
    )
    assert.equal(documentBridge.getState().plainText, 'Reload target doc')

    // A cancel IPC failure must not throw or block confirmReload.
    documentBridge.beginRun('reload-ipc-fail-run', 'reload-doc.txt')
    useAgentStore.getState().setActiveRunId('reload-ipc-fail-run')
    const recoveredRunId = await cancelActiveAgentRunBeforeReload({
      cancelRun: async () => {
        throw new Error('simulated IPC disconnect')
      },
    })
    assert.equal(recoveredRunId, 'reload-ipc-fail-run')

    // When no run is active, no bridge or cancel calls occur.
    useAgentStore.getState().setActiveRunId(null)
    let called = false
    const none = await cancelActiveAgentRunBeforeReload({
      endRun: () => { called = true },
      cancelRun: async () => { called = true },
    })
    assert.equal(none, null)
    assert.equal(called, false)
  } finally {
    useAgentStore.getState().setActiveRunId(null)
    documentBridge.clear()
  }
}

function verifyReloadAndUnmountSourceWiring(): void {
  const root = resolve(import.meta.dirname, '..')
  const closeGuardSource = readFileSync(resolve(root, 'src/lib/use-native-close-guard.ts'), 'utf8')
  const reloadMatch = /\[RELOAD_REQUEST_EVENT,\s*\(payload\)\s*=>\s*\{[\s\S]*?\}\s*\]/.exec(closeGuardSource)
  assert.ok(reloadMatch, 'RELOAD_REQUEST_EVENT subscription must exist in use-native-close-guard.ts')
  const reloadBlock = reloadMatch[0]
  const cancelPos = reloadBlock.indexOf('cancelActiveAgentRunBeforeReload()')
  const confirmPos = reloadBlock.indexOf('desktopApi.app.confirmReload(force)')
  assert.ok(cancelPos >= 0, 'RELOAD_REQUEST_EVENT must call cancelActiveAgentRunBeforeReload()')
  assert.ok(confirmPos > cancelPos, 'cancelActiveAgentRunBeforeReload() must run before confirmReload(force)')

  assert.ok(
    closeGuardSource.includes('coordinator.cancelActiveFlow({ cancelPendingQuit: true })'),
    'useNativeCloseGuard cleanup must call coordinator.cancelActiveFlow({ cancelPendingQuit: true })',
  )
  assert.ok(
    closeGuardSource.includes('.listen(event, handler, { signal: controller.signal })'),
    'useNativeCloseGuard must pass { signal: controller.signal } to desktopApi.app.listen',
  )
  assert.ok(
    closeGuardSource.includes('controller.abort()'),
    'useNativeCloseGuard cleanup must abort controller',
  )

  const sidebarSource = readFileSync(resolve(root, 'src/components/agent/AgentSidebar.tsx'), 'utf8')
  const unmountMatch = /useEffect\(\(\)\s*=>\s*\(\)\s*=>\s*\{[\s\S]*?cleanupAgentSidebarOnUnmount\([\s\S]*?flushPendingStreamDeltas[\s\S]*?\},\s*\[flushPendingCollaborationEvents,\s*flushPendingStreamDeltas\]\)/.exec(sidebarSource)
  assert.ok(unmountMatch, 'AgentSidebar unmount cleanup effect must exist')
  const unmountBlock = unmountMatch[0]
  assert.ok(
    !unmountBlock.includes('pendingStreamDeltasRef.current.clear()'),
    'AgentSidebar unmount cleanup must flush buffered deltas instead of clearing them',
  )
  assert.ok(
    unmountBlock.includes('useAgentStore.getState().activeRunId'),
    'AgentSidebar unmount cleanup must read activeRunId from useAgentStore',
  )
  assert.ok(
    unmountBlock.includes('documentBridge.endRun('),
    'AgentSidebar unmount cleanup must call documentBridge.endRun(currentRunId)',
  )
  assert.ok(
    unmountBlock.includes('desktopApi.agents.cancel('),
    'AgentSidebar unmount cleanup must cancel activeRunId via desktopApi.agents.cancel',
  )
  assert.ok(
    unmountBlock.includes('setIsRunning(') && unmountBlock.includes('setIsStopping('),
    'AgentSidebar unmount cleanup must reset isRunning and isStopping',
  )
}

async function verifyUnmountCleanupCancelsPendingQuitAfterAck(): Promise<void> {
  let ackQuitCalls = 0
  let cancelQuitCalls = 0
  let confirmQuitCalls = 0
  const guardControl: { resolve: ((allowed: boolean) => void) | null } = { resolve: null }
  const unregisterGuard = registerCloseGuardHandler((signal) => new Promise<boolean>((resolve) => {
    guardControl.resolve = resolve
    signal.addEventListener('abort', () => {
      resolve(false)
    }, { once: true })
  }))

  try {
    let disposed = false
    const coordinator = createNativeCloseFlowCoordinator({
      isDisposed: () => disposed,
      cancelQuit: async () => {
        cancelQuitCalls += 1
      },
      flushTimeoutMs: 50,
    })

    // Simulate QUIT_REQUESTED_EVENT: ackQuit followed by beginFlow('quit', ...).
    ackQuitCalls += 1
    const quitPromise = coordinator.beginFlow(
      'quit',
      () => {
        confirmQuitCalls += 1
      },
      () => {
        cancelQuitCalls += 1
      },
    )

    // Unmount cleanup fires before confirmQuit is reached -> must call cancelQuit once.
    disposed = true
    coordinator.cancelActiveFlow({ cancelPendingQuit: true })
    await quitPromise

    assert.equal(ackQuitCalls, 1)
    assert.equal(confirmQuitCalls, 0)
    assert.equal(cancelQuitCalls, 1, 'unmount cleanup after ackQuit must call cancelQuit() once')

    // Peer QUIT_CANCEL_EVENT calls cancelActiveFlow() without cancelPendingQuit -> no echo.
    disposed = false
    const quitPromise2 = coordinator.beginFlow(
      'quit',
      () => {
        confirmQuitCalls += 1
      },
      () => {
        cancelQuitCalls += 1
      },
    )
    coordinator.cancelActiveFlow()
    await quitPromise2
    assert.equal(cancelQuitCalls, 1, 'QUIT_CANCEL_EVENT must not echo cancelQuit()')

    // Once confirmQuit has started, unmount cleanup must NOT call cancelQuit().
    const confirmControl: {
      started: (() => void) | null
      release: (() => void) | null
    } = { started: null, release: null }
    const confirmStarted = new Promise<void>((resolve) => {
      confirmControl.started = resolve
    })
    const confirmGate = new Promise<void>((resolve) => {
      confirmControl.release = resolve
    })
    const quitPromise3 = coordinator.beginFlow(
      'quit',
      async () => {
        confirmQuitCalls += 1
        if (confirmControl.started) {
          confirmControl.started()
        }
        await confirmGate
      },
      () => {
        cancelQuitCalls += 1
      },
    )
    if (guardControl.resolve) {
      guardControl.resolve(true)
    }
    await confirmStarted
    assert.equal(confirmQuitCalls, 1)
    disposed = true
    coordinator.cancelActiveFlow({ cancelPendingQuit: true })
    if (confirmControl.release) {
      confirmControl.release()
    }
    await quitPromise3
    assert.equal(cancelQuitCalls, 1, 'unmount after confirmQuit must not call cancelQuit()')
  } finally {
    unregisterGuard()
  }
}

async function verifyQuitPhaseOnePreservesCleanWindowActiveAgentUntilConsensus(): Promise<void> {
  const activeRunId = 'multi-window-quit-active-run'
  const agentId = 'agent-clean-window'
  const conversationId = 'conv-clean-window'
  let cancelRunCalls = 0
  let confirmQuitCalls = 0
  let cancelQuitCalls = 0

  documentBridge.clear()
  documentBridge.setPlainText('Clean window doc', 'clean-doc.txt', 'system')
  documentBridge.beginRun(activeRunId, 'clean-doc.txt')
  useAgentStore.getState().setActiveRunId(activeRunId)
  useAgentStore.getState().setIsRunning(true)

  const unregisterFlusher = registerAgentLifecycleFlusher(async () => {
    await flushActiveAgentRun({
      getActiveRunId: () => useAgentStore.getState().activeRunId,
      setActiveRunId: (id) => {
        useAgentStore.getState().setActiveRunId(id)
      },
      endRun: (id) => {
        documentBridge.endRun(id)
      },
      cancelRun: async () => {
        cancelRunCalls += 1
        return { success: true }
      },
      flushPendingStreamDeltas: () => {},
      settleStreamingMessages: () => {},
      getActiveRunMeta: () => ({ runId: activeRunId, agentId, conversationId }),
      getAgentMessages: () => [],
      persistConversation: async () => {},
    })
  })

  try {
    // Clean window handles QUIT_REQUESTED_EVENT (no dirty tabs -> confirms Phase 1).
    const cleanCoordinator = createNativeCloseFlowCoordinator({
      cancelQuit: async () => {
        cancelQuitCalls += 1
      },
      flushTimeoutMs: 50,
    })

    await cleanCoordinator.beginFlow(
      'quit',
      () => {
        confirmQuitCalls += 1
      },
      () => {
        cancelQuitCalls += 1
      },
    )

    // Dirty window cancels quit -> clean window receives QUIT_CANCEL_EVENT.
    cleanCoordinator.cancelActiveFlow()

    assert.equal(confirmQuitCalls, 1, 'clean window must confirm Phase 1 quit decision')
    assert.equal(cancelQuitCalls, 0)
    assert.equal(
      cancelRunCalls,
      0,
      'clean window must not call cancelRun during Phase 1 quit before global consensus',
    )
    assert.equal(
      useAgentStore.getState().activeRunId,
      activeRunId,
      'activeRunId must remain active when dirty window cancels quit',
    )

    // Single-window close still flushes and cancels the active Agent run.
    let confirmCloseCalls = 0
    await cleanCoordinator.beginFlow('close', () => {
      confirmCloseCalls += 1
    })
    assert.equal(confirmCloseCalls, 1)
    assert.equal(cancelRunCalls, 1, 'single-window close must still cancel active Agent run')
    assert.equal(useAgentStore.getState().activeRunId, null)
  } finally {
    unregisterFlusher()
    useAgentStore.getState().setActiveRunId(null)
    useAgentStore.getState().setIsRunning(false)
    documentBridge.clear()
  }
}

async function flushMicrotasks(rounds = 8): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    await Promise.resolve()
  }
}

function createDomEnv(): { cleanup: () => void } {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
    url: 'http://localhost/',
  })
  const { window } = dom
  const keys = [
    'window',
    'document',
    'navigator',
    'Element',
    'HTMLElement',
    'Node',
    'IS_REACT_ACT_ENVIRONMENT',
  ] as const
  const saved = new Map<string, PropertyDescriptor | undefined>(
    keys.map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]),
  )
  const overrides: Record<string, unknown> = {
    window,
    document: window.document,
    navigator: window.navigator,
    Element: window.Element,
    HTMLElement: window.HTMLElement,
    Node: window.Node,
    IS_REACT_ACT_ENVIRONMENT: true,
  }
  for (const [key, value] of Object.entries(overrides)) {
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value })
  }
  return {
    cleanup() {
      for (const [key, desc] of saved) {
        if (desc) Object.defineProperty(globalThis, key, desc)
        else delete (globalThis as Record<string, unknown>)[key]
      }
      dom.window.close()
    },
  }
}

function CloseGuardHost(): null {
  useNativeCloseGuard()
  return null
}

async function verifyUnmountBeforeListenResolvesDoesNotAckQuit(): Promise<void> {
  const env = createDomEnv()
  const invokedCommands: string[] = []
  const pendingListens = new Map<
    string,
    {
      emit: (payload?: unknown) => void
      resolveListen: () => void
      unlistenCount: number
    }
  >()

  configureTauriBindings({
    invoke: async <T,>(command: string): Promise<T> => {
      invokedCommands.push(command)
      return undefined as unknown as T
    },
    listen: <T,>(event: string, handler: (message: { event: string; id: number; payload: T }) => void) =>
      new Promise<() => void>((resolveListen) => {
        const entry = {
          emit: (payload?: unknown) => {
            handler({ event, id: 1, payload: payload as T })
          },
          resolveListen: () => {
            resolveListen(() => {
              entry.unlistenCount += 1
            })
          },
          unlistenCount: 0,
        }
        pendingListens.set(event, entry)
      }),
  })

  try {
    const container = document.getElementById('root')
    assert.ok(container)
    const root = createRoot(container)
    await act(async () => {
      root.render(React.createElement(CloseGuardHost))
      await flushMicrotasks()
    })

    assert.equal(pendingListens.size, 4, 'all 4 native close-guard events must start listening')

    // Unmount while listen() promises are still pending.
    await act(async () => {
      root.unmount()
      await flushMicrotasks()
    })

    // Fire QUIT_REQUESTED_EVENT (and other events) during the pending listen window.
    pendingListens.get('app:quit-requested')?.emit()
    pendingListens.get('app:close-requested')?.emit()
    pendingListens.get('app:reload-request')?.emit({ force: true })
    pendingListens.get('app:quit-cancel')?.emit()
    await flushMicrotasks()

    assert.deepEqual(
      invokedCommands,
      [],
      'unmounted hook must not call ackQuit or any close/quit/reload IPC when events fire before listen() resolves',
    )

    // Once the pending listen() promises finally resolve, each native listener must be unlistened immediately.
    for (const entry of pendingListens.values()) {
      entry.resolveListen()
    }
    await flushMicrotasks()

    for (const [event, entry] of pendingListens) {
      assert.equal(entry.unlistenCount, 1, `late-resolved listener for ${event} must be immediately unlistened`)
    }
    assert.deepEqual(invokedCommands, [])

    // Also verify callback-level disposed/aborted guard even if a custom listen() ignores AbortSignal.
    const origListen = desktopApi.app.listen
    const rawHandlers = new Map<string, (payload?: unknown) => void>()
    const rawSignals: Array<AbortSignal | undefined> = []
    let rawUnlistenCalls = 0
    const rawResolvers: Array<() => void> = []

    desktopApi.app.listen = (async <T,>(
      channel: string,
      callback: (payload: T) => void,
      options?: { signal?: AbortSignal } | AbortSignal,
    ) => {
      rawHandlers.set(channel, callback as (payload?: unknown) => void)
      const sig = options instanceof AbortSignal ? options : options?.signal
      rawSignals.push(sig)
      return new Promise<() => void>((resolveListen) => {
        rawResolvers.push(() => {
          resolveListen(() => {
            rawUnlistenCalls += 1
          })
        })
      })
    }) as typeof desktopApi.app.listen

    try {
      const root2 = createRoot(container)
      await act(async () => {
        root2.render(React.createElement(CloseGuardHost))
        await flushMicrotasks()
      })

      assert.equal(rawSignals.length, 4)
      for (const sig of rawSignals) {
        assert.ok(sig instanceof AbortSignal, 'useNativeCloseGuard must pass an AbortSignal to desktopApi.app.listen')
        assert.equal(sig.aborted, false)
      }

      await act(async () => {
        root2.unmount()
        await flushMicrotasks()
      })

      for (const sig of rawSignals) {
        assert.equal(sig?.aborted, true, 'cleanup must abort the AbortSignal passed to listen()')
      }

      // Directly invoke raw handlers after unmount (bypassing desktopApi.app.listen's signal wrapper).
      rawHandlers.get('app:quit-requested')?.()
      rawHandlers.get('app:close-requested')?.()
      rawHandlers.get('app:reload-request')?.({ force: false })
      rawHandlers.get('app:quit-cancel')?.()
      await flushMicrotasks()

      assert.deepEqual(
        invokedCommands,
        [],
        'callback-level disposed/aborted guard must prevent ackQuit/confirmClose/confirmReload after unmount',
      )

      for (const resolveListen of rawResolvers) {
        resolveListen()
      }
      await flushMicrotasks()
      assert.equal(rawUnlistenCalls, 4, 'all 4 late-resolved raw listeners must be immediately unlistened')
    } finally {
      desktopApi.app.listen = origListen
    }
  } finally {
    configureTauriBindings(undefined)
    env.cleanup()
  }
}

async function verifyCancelQuitRejectionDoesNotLeakUnhandledRejection(): Promise<void> {
  const unhandled: unknown[] = []
  const onUnhandledRejection = (reason: unknown): void => {
    unhandled.push(reason)
  }
  const loggedErrors: unknown[][] = []
  const origConsoleError = console.error
  console.error = (...args: unknown[]) => {
    loggedErrors.push(args)
  }
  process.on('unhandledRejection', onUnhandledRejection)

  const unregisterGuard = registerCloseGuardHandler(async () => false)

  try {
    // 1. Direct runNativeCloseFlow with rejecting async onCancel.
    const controller = new AbortController()
    await runNativeCloseFlow({
      kind: 'quit',
      signal: controller.signal,
      onProceed: () => {
        assert.fail('onProceed must not run when guard returns false')
      },
      onCancel: async () => {
        throw new Error('simulated async onCancel failure')
      },
    })
    await new Promise((resolveTimer) => setTimeout(resolveTimer, 0))
    assert.equal(unhandled.length, 0, 'rejecting onCancel must not trigger unhandledRejection')
    assert.ok(
      loggedErrors.some((args) => args[0] === '[close-guard] Failed to cancel quit flow'),
      'rejecting onCancel must be logged via console.error',
    )

    // 2. End-to-end mounted useNativeCloseGuard where desktopApi.app.cancelQuit() rejects.
    loggedErrors.length = 0
    const env = createDomEnv()
    const handlers = new Map<string, (payload?: unknown) => void>()
    let ackQuitCalls = 0
    let cancelQuitCalls = 0

    configureTauriBindings({
      invoke: async <T,>(command: string): Promise<T> => {
        if (command === DESKTOP_COMMANDS.app.quitAck) {
          ackQuitCalls += 1
          return undefined as unknown as T
        }
        if (command === DESKTOP_COMMANDS.app.quitCancel) {
          cancelQuitCalls += 1
          throw new Error('simulated IPC cancelQuit rejection')
        }
        throw new Error(`Unexpected command: ${command}`)
      },
      listen: async <T,>(event: string, handler: (message: { event: string; id: number; payload: T }) => void) => {
        handlers.set(event, (payload?: unknown) => {
          handler({ event, id: 1, payload: payload as T })
        })
        return () => {
          handlers.delete(event)
        }
      },
    })

    try {
      const container = document.getElementById('root')
      assert.ok(container)
      const root = createRoot(container)
      await act(async () => {
        root.render(React.createElement(CloseGuardHost))
        await flushMicrotasks()
      })

      handlers.get('app:quit-requested')?.()
      await flushMicrotasks(16)
      await new Promise((resolveTimer) => setTimeout(resolveTimer, 0))

      assert.equal(ackQuitCalls, 1)
      assert.equal(cancelQuitCalls, 1)
      assert.equal(unhandled.length, 0, 'rejected desktopApi.app.cancelQuit() must not trigger unhandledRejection')
      assert.ok(
        loggedErrors.some((args) => args[0] === '[close-guard] Failed to cancel quit flow'),
        'rejected desktopApi.app.cancelQuit() must be logged via console.error',
      )

      await act(async () => {
        root.unmount()
        await flushMicrotasks()
      })
    } finally {
      configureTauriBindings(undefined)
      env.cleanup()
    }
  } finally {
    unregisterGuard()
    process.off('unhandledRejection', onUnhandledRejection)
    console.error = origConsoleError
  }
}

async function main(): Promise<void> {
  await verifyReloadGuardCancelsActiveRunAndClearsBridgeTarget()
  verifyReloadAndUnmountSourceWiring()
  await verifyUnmountCleanupCancelsPendingQuitAfterAck()
  await verifyQuitPhaseOnePreservesCleanWindowActiveAgentUntilConsensus()
  await verifyUnmountBeforeListenResolvesDoesNotAckQuit()
  await verifyCancelQuitRejectionDoesNotLeakUnhandledRejection()
  console.log('PASS reload close guard, unmount quit cancellation, two-phase quit agent preservation, listener abort guard, and cancelQuit rejection handling')
}

void main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
