import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import {
  flushActiveAgentRun,
  registerAgentLifecycleFlusher,
} from '../src/lib/agent-session-lifecycle'
import { registerCloseGuardHandler } from '../src/lib/close-guard'
import {
  cancelActiveAgentRunBeforeReload,
  createNativeCloseFlowCoordinator,
} from '../src/lib/use-native-close-guard'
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

async function main(): Promise<void> {
  await verifyReloadGuardCancelsActiveRunAndClearsBridgeTarget()
  verifyReloadAndUnmountSourceWiring()
  await verifyUnmountCleanupCancelsPendingQuitAfterAck()
  await verifyQuitPhaseOnePreservesCleanWindowActiveAgentUntilConsensus()
  console.log('PASS reload close guard, unmount quit cancellation, two-phase quit agent preservation, and AgentSidebar unmount lifecycle')
}

void main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
