import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { cancelActiveAgentRunBeforeReload } from '../src/lib/use-native-close-guard'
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

async function main(): Promise<void> {
  await verifyReloadGuardCancelsActiveRunAndClearsBridgeTarget()
  verifyReloadAndUnmountSourceWiring()
  console.log('PASS reload close guard and AgentSidebar unmount agent cancellation lifecycle')
}

void main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
