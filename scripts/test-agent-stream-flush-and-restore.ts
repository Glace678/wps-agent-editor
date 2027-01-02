import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import {
  cleanupAgentSidebarOnUnmount,
  clearLastConversationId,
  clearLastConversationIdIfMatches,
  createStreamFlushScheduler,
  flushActiveAgentRun,
  getLastConversationId,
  isMainDesktopWindow,
  readLastActiveAgentId,
  registerAgentLifecycleFlusher,
  restoreLastAgentConversation,
  setLastConversationId,
  type StorageLike,
  writeLastActiveAgentId,
} from '../src/lib/agent-session-lifecycle'
import { persistedMessages } from '../src/lib/agent-turn-settlement'
import {
  cancelActiveAgentRunBeforeReload,
  runNativeCloseFlow,
} from '../src/lib/use-native-close-guard'
import { documentBridge } from '../src/lightweight-office/agent/document-bridge'
import { useAgentStore } from '../src/stores/agent.store'
import type { ChatMessage } from '../src/types/agent'
import type { ConversationRecord, ConversationSummary } from '../src/types/generated'

function createMemoryStorage(): StorageLike {
  const map = new Map<string, string>()
  return {
    getItem: (key) => map.get(key) ?? null,
    setItem: (key, value) => { map.set(key, value) },
    removeItem: (key) => { map.delete(key) },
  }
}

function resetAgentStore(): void {
  const state = useAgentStore.getState()
  state.setActiveRunId(null)
  state.setIsRunning(false)
  state.setIsStopping(false)
  state.clearCollaborationEvents()
  for (const agentId of Object.keys(state.messages)) {
    state.clearMessages(agentId)
  }
}

function makeSummary(id: string, title = 'Saved Chat'): ConversationSummary {
  return {
    id,
    title,
    source: 'native',
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
    messageCount: 2,
    importedMessageCount: 0,
    archived: false,
    sourceSize: 128,
    sourceModifiedAt: 1_700_000_000_000,
    revision: 1,
  }
}

function makeConversationRecord(id: string, title = 'Saved Chat'): ConversationRecord {
  return {
    summary: makeSummary(id, title),
    messages: [
      { role: 'user', content: 'Hello', timestamp: 1_700_000_000_000 },
      { role: 'assistant', content: 'Hi there!', timestamp: 1_700_000_001_000 },
    ],
  }
}

async function testCloseQuitReloadFlushOrdering(): Promise<void> {
  const flows = ['close', 'quit', 'reload'] as const
  for (const flow of flows) {
    resetAgentStore()
    documentBridge.clear()
    const order: string[] = []
    const persistedSnapshots: Array<{ id: string; contents: string[] }> = []

    const agentId = 'agent-main'
    const runId = `run-${flow}`
    const conversationId = `conv-${flow}`
    const pendingDeltas = new Map<string, { agentId: string; streamKey: string; runId: string; content: string }>()

    const store = useAgentStore.getState()
    store.setActiveAgentId(agentId)
    store.addMessage(agentId, { id: 'u1', role: 'user', content: `Prompt for ${flow}`, timestamp: 1000 })
    store.setActiveRunId(runId)
    store.setIsRunning(true)
    // Existing streamed prefix already in store + buffered tail in pendingDeltas
    store.appendAssistantStream(agentId, runId, runId, 'Partial ')
    pendingDeltas.set(`${agentId}\0${runId}\0${runId}`, {
      agentId,
      streamKey: runId,
      runId,
      content: `reply before ${flow}`,
    })
    documentBridge.setPlainText('Doc', 'doc.txt', 'system')
    documentBridge.beginRun(runId, 'doc.txt')

    const unregister = registerAgentLifecycleFlusher(async () => {
      await flushActiveAgentRun({
        getActiveRunId: () => useAgentStore.getState().activeRunId,
        setActiveRunId: (id) => useAgentStore.getState().setActiveRunId(id),
        latchStop: () => { order.push('latchStop') },
        setIsStopping: (v) => useAgentStore.getState().setIsStopping(v),
        endRun: (id) => {
          order.push(`endRun:${id}`)
          documentBridge.endRun(id)
        },
        cancelRun: async (id) => {
          order.push(`cancelRun:${id}`)
          return { success: true }
        },
        flushPendingStreamDeltas: () => {
          order.push('flushDeltas')
          if (pendingDeltas.size === 0) return
          const batch = [...pendingDeltas.values()]
          pendingDeltas.clear()
          useAgentStore.getState().appendAssistantStreamBatch(batch)
        },
        settleStreamingMessages: (id, outcome) => {
          order.push(`settle:${id}:${outcome}`)
          useAgentStore.getState().settleStreamingMessages(id, outcome)
        },
        getActiveRunMeta: () => ({ runId, agentId, conversationId }),
        getAgentMessages: (id) => useAgentStore.getState().messages[id] || [],
        persistConversation: async (id, messages: ChatMessage[]) => {
          order.push(`persist:${id}`)
          persistedSnapshots.push({
            id,
            contents: persistedMessages(messages).map((m) => m.content),
          })
        },
      })
    })

    try {
      await runNativeCloseFlow({
        signal: new AbortController().signal,
        onProceed: async () => {
          if (flow === 'reload') {
            const extraCancelled = await cancelActiveAgentRunBeforeReload({
              cancelRun: async (id) => {
                order.push(`redundantCancel:${id}`)
              },
            })
            assert.equal(extraCancelled, null, 'Reload should not double-cancel after lifecycle flush')
          }
          order.push(`confirm:${flow}`)
        },
        flushTimeoutMs: 500,
      })

      assert.deepEqual(order, [
        'latchStop',
        `endRun:${runId}`,
        `cancelRun:${runId}`,
        'flushDeltas',
        `settle:${runId}:cancelled`,
        `persist:${conversationId}`,
        `confirm:${flow}`,
      ], `${flow} flow must run cancel -> flush -> settle -> persist before confirm`)

      assert.equal(persistedSnapshots.length, 1)
      assert.deepEqual(persistedSnapshots[0], {
        id: conversationId,
        contents: [`Prompt for ${flow}`, `Partial reply before ${flow}`],
      })
    } finally {
      unregister()
      resetAgentStore()
      documentBridge.clear()
    }
  }
}

async function testTimeoutFallbacks(): Promise<void> {
  // 1. Hanging agent lifecycle flusher must time out and still proceed with close/quit/reload.
  const unregisterHanging = registerAgentLifecycleFlusher(() => new Promise<void>(() => {}))
  try {
    let proceeded = false
    const startedAt = Date.now()
    await runNativeCloseFlow({
      signal: new AbortController().signal,
      onProceed: () => { proceeded = true },
      agentFlushTimeoutMs: 30,
      flushTimeoutMs: 30,
    })
    assert.equal(proceeded, true, 'Close flow must proceed after agent flush timeout')
    assert.ok(Date.now() - startedAt < 500, 'Agent flush timeout must bound exit latency')
  } finally {
    unregisterHanging()
  }

  // 2. Stalled cancel IPC inside flushActiveAgentRun hits cancelTimeoutMs and STILL flushes + persists.
  resetAgentStore()
  const agentId = 'agent-stalled-cancel'
  const runId = 'run-stalled-cancel'
  const conversationId = 'conv-stalled-cancel'
  const store = useAgentStore.getState()
  store.addMessage(agentId, { id: 'u1', role: 'user', content: 'Question', timestamp: 1000 })
  store.setActiveRunId(runId)

  let buffered = 'Buffered answer while cancel hangs'
  let savedContents: string[] = []
  await flushActiveAgentRun({
    getActiveRunId: () => useAgentStore.getState().activeRunId,
    setActiveRunId: (id) => useAgentStore.getState().setActiveRunId(id),
    endRun: () => {},
    cancelRun: () => new Promise<void>(() => {}), // hangs forever
    cancelTimeoutMs: 25,
    flushPendingStreamDeltas: () => {
      if (!buffered) return
      const text = buffered
      buffered = ''
      useAgentStore.getState().appendAssistantStreamBatch([
        { agentId, streamKey: runId, runId, content: text },
      ])
    },
    settleStreamingMessages: (id, outcome) => useAgentStore.getState().settleStreamingMessages(id, outcome),
    getActiveRunMeta: () => ({ runId, agentId, conversationId }),
    getAgentMessages: (id) => useAgentStore.getState().messages[id] || [],
    persistConversation: async (_id, messages) => {
      savedContents = persistedMessages(messages).map((m) => m.content)
    },
  })
  assert.deepEqual(savedContents, ['Question', 'Buffered answer while cancel hangs'])
  resetAgentStore()
}

async function testOccludedAndVisibilityStreamFlush(): Promise<void> {
  // 1. When document.hidden is true, rAF is not relied on and fallback timer flushes all buffered text.
  let hidden = true
  let rafScheduled = 0
  let flushCount = 0
  const pending: string[] = []
  const flushed: string[] = []

  const scheduler = createStreamFlushScheduler({
    fallbackDelayMs: 20,
    isHidden: () => hidden,
    requestFrame: () => {
      rafScheduled += 1
      return rafScheduled
    },
    cancelFrame: () => {},
    onFlush: () => {
      flushCount += 1
      if (pending.length > 0) {
        flushed.push(pending.join(''))
        pending.length = 0
      }
    },
  })

  pending.push('chunk-1 ')
  scheduler.schedule()
  pending.push('chunk-2')
  scheduler.schedule()
  assert.equal(rafScheduled, 0, 'Hidden window must not depend on requestAnimationFrame')
  await new Promise((resolve) => setTimeout(resolve, 45))
  assert.equal(flushCount, 1, 'Fallback timer must flush buffered deltas while hidden')
  assert.deepEqual(flushed, ['chunk-1 chunk-2'])

  // 2. Visibility change (flushNow) immediately flushes pending deltas and cancels rAF + timer.
  hidden = false
  let cancelledRafId: number | null = null
  let cancelledTimer = false
  const visibilityFlushed: string[] = []
  const visibilityPending: string[] = []
  let timerHandle: ReturnType<typeof setTimeout> | null = null

  const visibilityScheduler = createStreamFlushScheduler({
    fallbackDelayMs: 500,
    isHidden: () => hidden,
    requestFrame: () => 42,
    cancelFrame: (id) => { cancelledRafId = id },
    scheduleTimeout: (cb, ms) => {
      timerHandle = setTimeout(cb, ms)
      return timerHandle
    },
    clearScheduledTimeout: (id) => {
      cancelledTimer = true
      clearTimeout(id)
    },
    onFlush: () => {
      if (visibilityPending.length > 0) {
        visibilityFlushed.push(visibilityPending.join(''))
        visibilityPending.length = 0
      }
    },
  })

  visibilityPending.push('before-hide')
  visibilityScheduler.schedule()
  visibilityScheduler.flushNow()
  assert.deepEqual(visibilityFlushed, ['before-hide'])
  assert.equal(cancelledRafId, 42, 'visibilitychange flush must cancel pending rAF')
  assert.equal(cancelledTimer, true, 'visibilitychange flush must cancel pending fallback timer')
}

async function testLastConversationPersistenceAndRestore(): Promise<void> {
  const storage = createMemoryStorage()

  // Persistence on send/load/new/delete and active agent tracking
  writeLastActiveAgentId('agent-a', storage)
  assert.equal(readLastActiveAgentId(storage), 'agent-a')

  setLastConversationId('agent-a', 'conv-1', storage)
  setLastConversationId('agent-b', 'conv-2', storage)
  assert.equal(getLastConversationId('agent-a', storage), 'conv-1')
  assert.equal(getLastConversationId('agent-b', storage), 'conv-2')

  // Creating a new conversation clears only that agent's pointer
  clearLastConversationId('agent-a', storage)
  assert.equal(getLastConversationId('agent-a', storage), null)
  assert.equal(getLastConversationId('agent-b', storage), 'conv-2')

  // Deleting a conversation clears any agent pointing to it
  setLastConversationId('agent-a', 'conv-shared', storage)
  setLastConversationId('agent-b', 'conv-shared', storage)
  clearLastConversationIdIfMatches('conv-shared', storage)
  assert.equal(getLastConversationId('agent-a', storage), null)
  assert.equal(getLastConversationId('agent-b', storage), null)

  // Startup restore: happy path
  setLastConversationId('agent-a', 'conv-saved', storage)
  let applied: ConversationRecord | null = null
  let seq = 0
  const outcomeOk = await restoreLastAgentConversation({
    agentId: 'agent-a',
    summaries: [makeSummary('conv-saved')],
    hasUserInteracted: () => false,
    isRunning: () => false,
    hasExistingMessages: () => false,
    isStillActiveAgent: () => true,
    beginLoadRequest: () => ++seq,
    isCurrentLoadRequest: (s) => s === seq,
    getConversation: async (id) => makeConversationRecord(id),
    applyConversation: (_agentId, conv) => { applied = conv },
    storage,
  })
  assert.equal(outcomeOk, 'restored')
  assert.equal((applied as ConversationRecord | null)?.summary.id, 'conv-saved')

  // Startup restore: skips when user already started a new chat or active run
  let getCalled = false
  const outcomeUserActive = await restoreLastAgentConversation({
    agentId: 'agent-a',
    summaries: [makeSummary('conv-saved')],
    hasUserInteracted: () => true,
    isRunning: () => false,
    hasExistingMessages: () => false,
    isStillActiveAgent: () => true,
    beginLoadRequest: () => ++seq,
    isCurrentLoadRequest: (s) => s === seq,
    getConversation: async (id) => {
      getCalled = true
      return makeConversationRecord(id)
    },
    applyConversation: () => {},
    storage,
  })
  assert.equal(outcomeUserActive, 'skipped-user-active')
  assert.equal(getCalled, false)

  // Startup restore: skips applying if user starts a new chat while get() is in-flight
  let appliedStale = false
  const outcomeStale = await restoreLastAgentConversation({
    agentId: 'agent-a',
    summaries: [makeSummary('conv-saved')],
    hasUserInteracted: () => false,
    isRunning: () => false,
    hasExistingMessages: () => false,
    isStillActiveAgent: () => true,
    beginLoadRequest: () => ++seq,
    isCurrentLoadRequest: (s) => s === seq,
    getConversation: async (id) => {
      seq += 1 // user clicked New Chat mid-fetch
      return makeConversationRecord(id)
    },
    applyConversation: () => { appliedStale = true },
    storage,
  })
  assert.equal(outcomeStale, 'skipped-stale')
  assert.equal(appliedStale, false)

  // Missing from stale local summaries, but backend getConversation succeeds -> restores without clearing pointer
  setLastConversationId('agent-a', 'conv-created-in-other-window', storage)
  let getMissingCalled = false
  let restoredFromBackend: ConversationRecord | null = null
  const outcomeMissingSummary = await restoreLastAgentConversation({
    agentId: 'agent-a',
    summaries: [makeSummary('conv-other')],
    hasUserInteracted: () => false,
    isRunning: () => false,
    hasExistingMessages: () => false,
    isStillActiveAgent: () => true,
    beginLoadRequest: () => ++seq,
    isCurrentLoadRequest: (s) => s === seq,
    getConversation: async (id) => {
      getMissingCalled = true
      return makeConversationRecord(id, 'Created in main window')
    },
    applyConversation: (_agentId, conv) => { restoredFromBackend = conv },
    storage,
  })
  assert.equal(outcomeMissingSummary, 'restored')
  assert.equal(getMissingCalled, true, 'must query backend even when local summaries are stale')
  assert.equal((restoredFromBackend as ConversationRecord | null)?.summary.id, 'conv-created-in-other-window')
  assert.equal(
    getLastConversationId('agent-a', storage),
    'conv-created-in-other-window',
    'pointer must NOT be cleared when conversation exists on backend',
  )

  // Secondary window (document-*) must not auto-restore or overwrite/clear shared pointer
  assert.equal(isMainDesktopWindow('main'), true)
  assert.equal(isMainDesktopWindow(undefined), true)
  assert.equal(isMainDesktopWindow('document-1234-5678'), false)
  setLastConversationId('agent-a', 'conv-main-active', storage)
  let secondaryGetCalled = false
  const outcomeSecondary = await restoreLastAgentConversation({
    agentId: 'agent-a',
    windowLabel: 'document-1234-5678',
    summaries: [makeSummary('conv-main-active')],
    hasUserInteracted: () => false,
    isRunning: () => false,
    hasExistingMessages: () => false,
    isStillActiveAgent: () => true,
    beginLoadRequest: () => ++seq,
    isCurrentLoadRequest: (s) => s === seq,
    getConversation: async (id) => {
      secondaryGetCalled = true
      return makeConversationRecord(id)
    },
    applyConversation: () => {
      throw new Error('secondary window must not auto-apply main window conversation')
    },
    storage,
  })
  assert.equal(outcomeSecondary, 'skipped-secondary-window')
  assert.equal(secondaryGetCalled, false)
  assert.equal(
    getLastConversationId('agent-a', storage),
    'conv-main-active',
    'secondary window startup must leave shared lastConversationId untouched',
  )

  // Present in summaries, but getConversation rejects with ENOENT/not-found -> clears pointer cleanly
  setLastConversationId('agent-a', 'conv-raced-delete', storage)
  const outcomeNotFound = await restoreLastAgentConversation({
    agentId: 'agent-a',
    summaries: [makeSummary('conv-raced-delete')],
    hasUserInteracted: () => false,
    isRunning: () => false,
    hasExistingMessages: () => false,
    isStillActiveAgent: () => true,
    beginLoadRequest: () => ++seq,
    isCurrentLoadRequest: (s) => s === seq,
    getConversation: async () => {
      const err = new Error('Conversation not found (ENOENT)')
      throw err
    },
    applyConversation: () => {},
    storage,
  })
  assert.equal(outcomeNotFound, 'cleared-missing')
  assert.equal(getLastConversationId('agent-a', storage), null, 'Deleted-on-disk pointer must be cleared')
}

function testSidebarUnmountCleanupFlushesBeforeSettlingAndResetsRunningFlags(): void {
  resetAgentStore()
  documentBridge.clear()
  const order: string[] = []
  const agentId = 'agent-unmount'
  const runId = 'run-unmount-active'
  const pendingDeltas = new Map<string, { agentId: string; streamKey: string; runId: string; content: string }>()

  const store = useAgentStore.getState()
  store.setActiveAgentId(agentId)
  store.addMessage(agentId, { id: 'u-unmount', role: 'user', content: 'Continue writing', timestamp: 1000 })
  store.setActiveRunId(runId, 'single')
  store.setIsRunning(true)
  store.setIsStopping(true)
  store.appendAssistantStream(agentId, runId, runId, 'Already flushed ')
  pendingDeltas.set(`${agentId}\0${runId}\0${runId}`, {
    agentId,
    streamKey: runId,
    runId,
    content: 'and buffered tail',
  })
  documentBridge.setPlainText('Doc', 'doc.txt', 'system')
  documentBridge.beginRun(runId, 'doc.txt')

  const cleanedRunId = cleanupAgentSidebarOnUnmount({
    flushPendingStreamDeltas: () => {
      order.push('flushDeltas')
      if (pendingDeltas.size === 0) return
      const batch = [...pendingDeltas.values()]
      pendingDeltas.clear()
      useAgentStore.getState().appendAssistantStreamBatch(batch)
    },
    flushPendingCollaborationEvents: () => {
      order.push('flushCollab')
    },
    getActiveRunId: () => useAgentStore.getState().activeRunId,
    getIsRunning: () => useAgentStore.getState().isRunning,
    getIsStopping: () => useAgentStore.getState().isStopping,
    latchStop: (id) => {
      order.push(`latchStop:${id}`)
    },
    endRun: (id) => {
      order.push(`endRun:${id}`)
      documentBridge.endRun(id)
    },
    settleStreamingMessages: (id, outcome) => {
      order.push(`settle:${id}:${outcome}`)
      useAgentStore.getState().settleStreamingMessages(id, outcome)
    },
    setActiveRunId: (id) => useAgentStore.getState().setActiveRunId(id),
    setIsRunning: (running) => useAgentStore.getState().setIsRunning(running),
    setIsStopping: (stopping) => useAgentStore.getState().setIsStopping(stopping),
    cancelRun: (id) => {
      order.push(`cancelRun:${id}`)
    },
  })

  assert.equal(cleanedRunId, runId)
  assert.deepEqual(order, [
    'flushDeltas',
    'flushCollab',
    `latchStop:${runId}`,
    `endRun:${runId}`,
    `settle:${runId}:cancelled`,
    `cancelRun:${runId}`,
  ], 'unmount cleanup must flush buffered deltas BEFORE settling streaming messages')
  assert.equal(pendingDeltas.size, 0)

  const afterState = useAgentStore.getState()
  assert.equal(afterState.activeRunId, null, 'unmount cleanup must clear activeRunId')
  assert.equal(afterState.isRunning, false, 'unmount cleanup must reset isRunning to false')
  assert.equal(afterState.isStopping, false, 'unmount cleanup must reset isStopping to false')

  const messages = afterState.messages[agentId] || []
  assert.equal(messages.length, 2)
  assert.equal(messages[1].content, 'Already flushed and buffered tail')
  assert.equal(messages[1].streamingRunId, undefined)
  assert.equal(messages[1].incomplete, 'cancelled')

  // Edge case: activeRunId already null, but isRunning/isStopping still set
  store.setIsRunning(true)
  store.setIsStopping(true)
  const noRunResult = cleanupAgentSidebarOnUnmount({
    flushPendingStreamDeltas: () => {},
    getActiveRunId: () => useAgentStore.getState().activeRunId,
    getIsRunning: () => useAgentStore.getState().isRunning,
    getIsStopping: () => useAgentStore.getState().isStopping,
    endRun: () => {},
    settleStreamingMessages: () => {},
    setActiveRunId: (id) => useAgentStore.getState().setActiveRunId(id),
    setIsRunning: (running) => useAgentStore.getState().setIsRunning(running),
    setIsStopping: (stopping) => useAgentStore.getState().setIsStopping(stopping),
  })
  assert.equal(noRunResult, null)
  assert.equal(useAgentStore.getState().isRunning, false)
  assert.equal(useAgentStore.getState().isStopping, false)

  resetAgentStore()
  documentBridge.clear()
}

function testSidebarSourceWiring(): void {
  const root = resolve(import.meta.dirname, '..')
  const sidebarSource = readFileSync(resolve(root, 'src/components/agent/AgentSidebar.tsx'), 'utf8')
  assert.ok(sidebarSource.includes('registerAgentLifecycleFlusher('), 'AgentSidebar must register agent lifecycle flusher')
  assert.ok(sidebarSource.includes('cleanupAgentSidebarOnUnmount('), 'AgentSidebar must use cleanupAgentSidebarOnUnmount on unmount')
  assert.ok(sidebarSource.includes('streamFlushTimerRef'), 'AgentSidebar must schedule fallback timer alongside rAF')
  assert.ok(sidebarSource.includes("addEventListener('visibilitychange'"), 'AgentSidebar must flush on visibilitychange')
  assert.ok(sidebarSource.includes('restoreLastAgentConversation('), 'AgentSidebar must restore last conversation on mount')
  assert.ok(sidebarSource.includes('isMainDesktopWindow('), 'AgentSidebar must isolate secondary windows from shared restore pointers')
  assert.ok(sidebarSource.includes("subscribeDesktopEvent<AgentConversationsChangedEvent>(\n      'agents:conversations-changed'"), 'AgentSidebar must subscribe to cross-window agents:conversations-changed events')
  assert.ok(sidebarSource.includes('persistConversationWithCas('), 'AgentSidebar must use CAS conflict-merging persistence')
}

async function main(): Promise<void> {
  await testCloseQuitReloadFlushOrdering()
  await testTimeoutFallbacks()
  await testOccludedAndVisibilityStreamFlush()
  await testLastConversationPersistenceAndRestore()
  testSidebarUnmountCleanupFlushesBeforeSettlingAndResetsRunningFlags()
  testSidebarSourceWiring()
  console.log('PASS agent stream close/quit/reload flush, occluded flush, and last session restore')
}

void main().catch((error: unknown) => {
  console.error(error)
  process.exitCode = 1
})
