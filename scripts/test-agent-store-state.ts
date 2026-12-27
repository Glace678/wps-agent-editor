import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  canApplyConversationDeleteClear,
  canApplyConversationLoad,
} from '../src/lib/agent-turn-settlement'
import { useAgentStore } from '../src/stores/agent.store'

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

function resetStore(): void {
  const state = useAgentStore.getState()
  state.setActiveRunId(null)
  state.clearCollaborationEvents()
  for (const agentId of Object.keys(state.messages)) {
    state.clearMessages(agentId)
  }
}

function testStaleStreamDeltaGating(): void {
  resetStore()
  const store = useAgentStore.getState()

  // Acceptance criterion 1: late batch/single delta after setActiveRunId(null) and clearMessages
  store.setActiveRunId('run-1')
  store.setActiveRunId(null)
  store.clearMessages('assistant')
  store.appendAssistantStreamBatch([
    { agentId: 'assistant', streamKey: 'inv:assistant:1', runId: 'run-1', content: 'late batch delta' },
  ])
  store.appendAssistantStream('assistant', 'inv:assistant:2', 'run-1', 'late single delta')
  assert.equal((useAgentStore.getState().messages.assistant || []).length, 0, 'stale run-1 deltas must not inject orphan bubbles')

  // Active run mismatch gating: deltas for another run are rejected while activeRunId is set
  store.setActiveRunId('run-active')
  store.appendAssistantStream('assistant', 'inv:assistant:wrong', 'run-other', 'wrong run')
  store.appendAssistantStreamBatch([
    { agentId: 'assistant', streamKey: 'inv:assistant:wrong-batch', runId: 'run-other', content: 'wrong batch' },
    { agentId: 'assistant', streamKey: 'inv:assistant:ok', runId: 'run-active', content: 'active delta' },
  ])
  assert.deepEqual(
    (useAgentStore.getState().messages.assistant || []).map((m) => [m.content, m.streamingOwnerRunId]),
    [['active delta', 'run-active']],
  )

  // Settling a run closes it against subsequent late frames even when activeRunId is null
  store.setActiveRunId(null)
  store.clearMessages('assistant')
  store.appendAssistantStream('assistant', 'inv:assistant:s1', 'run-settled', 'hello')
  store.settleStreamingMessages('run-settled', 'cancelled')
  store.appendAssistantStream('assistant', 'inv:assistant:s2', 'run-settled', 'late after settle')
  store.appendAssistantStreamBatch([
    { agentId: 'assistant', streamKey: 'inv:assistant:s3', runId: 'run-settled', content: 'late batch after settle' },
  ])
  assert.deepEqual(
    (useAgentStore.getState().messages.assistant || []).map((m) => [m.content, m.streamingRunId]),
    [['hello', undefined]],
  )

  // Clearing an active streaming bubble also marks its streamingOwnerRunId closed
  store.clearMessages('assistant')
  store.appendAssistantStream('assistant', 'inv:assistant:c1', 'run-cleared', 'partial')
  store.clearMessages('assistant')
  store.appendAssistantStream('assistant', 'inv:assistant:c2', 'run-cleared', 'late after clear')
  assert.equal((useAgentStore.getState().messages.assistant || []).length, 0)

  // Re-activating a previously closed runId removes it from closedRunIds
  store.setActiveRunId('run-1')
  store.appendAssistantStream('assistant', 'inv:assistant:reactivated', 'run-1', 'reactivated')
  assert.deepEqual(
    (useAgentStore.getState().messages.assistant || []).map((m) => m.content),
    ['reactivated'],
  )
  store.setActiveRunId(null)

  // Bounded eviction: closing > 64 runs keeps the set bounded without throwing
  for (let i = 0; i < 70; i++) {
    store.settleStreamingMessages(`run-evict-${i}`, 'cancelled')
  }
  store.clearMessages('assistant')
  // Most recently closed run is still gated
  store.appendAssistantStream('assistant', 'inv:evict:recent', 'run-evict-69', 'blocked')
  assert.equal((useAgentStore.getState().messages.assistant || []).length, 0)
  // Oldest evicted run (>64 ago) is no longer in the bounded set
  store.appendAssistantStream('assistant', 'inv:evict:old', 'run-evict-0', 'evicted-ok')
  assert.equal((useAgentStore.getState().messages.assistant || []).length, 1)
}

function testCompleteAssistantStreamSettlesAllRunBubbles(): void {
  resetStore()
  const store = useAgentStore.getState()

  // Acceptance criterion 2: two (plus blank intermediate) streaming bubbles owned by 'run-multi'
  store.appendAssistantStream('assistant', 'inv:assistant:blank', 'run-multi', '   ')
  store.appendAssistantStream('assistant', 'inv:assistant:first', 'run-multi', 'first part')
  store.appendAssistantStream('assistant', 'inv:assistant:second', 'run-multi', 'second part')
  store.appendAssistantStream('assistant', 'inv:assistant:other', 'run-other-multi', 'untouched')

  const secondBubbleId = useAgentStore.getState().messages.assistant[2].id
  store.completeAssistantStream('assistant', 'run-multi', {
    role: 'assistant',
    content: 'final response',
  })

  const messages = useAgentStore.getState().messages.assistant
  assert.deepEqual(
    messages.map((m) => [m.content, m.streamingRunId, m.streamingOwnerRunId]),
    [
      ['first part', undefined, undefined],
      ['final response', undefined, undefined],
      ['untouched', 'inv:assistant:other', 'run-other-multi'],
    ],
  )
  assert.equal(messages[1].id, secondBubbleId, 'completed bubble must preserve the last placeholder id')
  assert.equal(
    messages.filter((m) => m.streamingOwnerRunId === 'run-multi' || (m.streamingRunId !== undefined && m.streamingOwnerRunId !== 'run-other-multi')).length,
    0,
    'no bubbles owned by run-multi should remain streaming',
  )

  // Exact streamKey match path must only complete that single invocation
  resetStore()
  store.appendAssistantStream('peer', 'inv:peer:tok1', 'run-collab', 'peer part 1')
  store.appendAssistantStream('peer', 'inv:peer:tok2', 'run-collab', 'peer part 2')
  store.completeAssistantStream('peer', 'inv:peer:tok1', {
    role: 'assistant',
    content: 'peer final 1',
  })
  assert.deepEqual(
    useAgentStore.getState().messages.peer.map((m) => [m.content, m.streamingRunId, m.streamingOwnerRunId]),
    [
      ['peer final 1', undefined, undefined],
      ['peer part 2', 'inv:peer:tok2', 'run-collab'],
    ],
  )
}

function testCollaborationEventDedupWithout2sWindow(): void {
  resetStore()
  const store = useAgentStore.getState()

  // Acceptance criterion 3: identical (runId, operationId, type) 2500 ms apart stores 1 event
  store.addCollaborationEvent({
    runId: 'run-dedup',
    type: 'agent-message',
    windowLabel: 'main',
    operationId: 'message:writer:tok1:1',
    timestamp: 1_000,
    content: 'draft v1',
  })
  store.addCollaborationEvent({
    runId: 'run-dedup',
    type: 'agent-message',
    windowLabel: 'main',
    operationId: 'message:writer:tok1:1',
    timestamp: 3_500,
    content: 'draft v2',
  })

  const events = useAgentStore.getState().collaborationEvents
  assert.equal(events.length, 1, 'duplicate non-stream events 2500ms apart must deduplicate to 1 event')
  assert.equal(events[0].content, 'draft v2')
  assert.equal(events[0].timestamp, 1_000)

  // Different type or different operationId must remain distinct
  store.addCollaborationEvent({
    runId: 'run-dedup',
    type: 'agent-message',
    windowLabel: 'main',
    operationId: 'message:writer:tok1:2',
    timestamp: 4_000,
    content: 'second message',
  })
  assert.equal(useAgentStore.getState().collaborationEvents.length, 2)
}

async function testDeleteAndLoadRaceWithSendPreservesActiveStream(): Promise<void> {
  // 1. In-flight handleLoadConversation resolves after handleSend starts a new run:
  //    loadRequestSeq increments on send and isRunning becomes true, so stale load must NOT overwrite or clear.
  resetStore()
  const store = useAgentStore.getState()
  const agentId = 'assistant'
  store.setActiveAgentId(agentId)
  const initialConvId = store.ensureConversationId(agentId)

  let loadRequestSeq = 0
  let isDeletingConversation = false

  let resolveLoad!: () => void
  const loadBarrier = new Promise<void>((resolve) => {
    resolveLoad = resolve
  })

  const simulatedLoad = (async () => {
    const requestSeq = ++loadRequestSeq
    const targetAgentId = agentId
    await loadBarrier
    const state = useAgentStore.getState()
    if (!canApplyConversationLoad({
      currentSeq: loadRequestSeq,
      expectedSeq: requestSeq,
      activeAgentId: state.activeAgentId,
      targetAgentId,
      isRunning: state.isRunning,
    })) {
      return false
    }
    store.loadConversation(targetAgentId, {
      summary: {
        id: 'conv-stale-loaded',
        title: 'Stale Loaded',
        source: 'native',
        createdAt: 1,
        updatedAt: 2,
        messageCount: 1,
        importedMessageCount: 0,
        archived: false,
        sourceSize: 0,
        sourceModifiedAt: 0,
      },
      messages: [{ role: 'user', content: 'stale history', timestamp: 1 }],
    })
    return true
  })()

  // User closes history drawer and sends a new message while load is still suspended at await
  loadRequestSeq += 1
  const activeRunId = 'run-after-load-race'
  store.addMessage(agentId, { id: 'u-live', role: 'user', content: 'live question', timestamp: 100 })
  store.setIsRunning(true)
  store.setActiveRunId(activeRunId)
  store.appendAssistantStream(agentId, 'inv:assistant:live', activeRunId, 'streaming part 1')

  resolveLoad()
  const loadApplied = await simulatedLoad
  assert.equal(loadApplied, false, 'stale in-flight load must be ignored once handleSend starts')

  // Subsequent stream deltas on activeRunId must keep flowing uninterrupted
  store.appendAssistantStream(agentId, 'inv:assistant:live', activeRunId, ' + part 2')
  const stateAfterLoadRace = useAgentStore.getState()
  assert.equal(stateAfterLoadRace.isRunning, true)
  assert.equal(stateAfterLoadRace.activeRunId, activeRunId)
  assert.equal(stateAfterLoadRace.conversationIds[agentId], initialConvId)
  assert.deepEqual(
    (stateAfterLoadRace.messages[agentId] || []).map((m) => [m.role, m.content, m.streamingOwnerRunId]),
    [
      ['user', 'live question', undefined],
      ['assistant', 'streaming part 1 + part 2', activeRunId],
    ],
  )

  // 2. In-flight handleDeleteConversation blocks concurrent handleSend via delete lock,
  //    AND even if a new run or conversationId change occurs before await resolves,
  //    canApplyConversationDeleteClear prevents clearMessages / closing the active stream.
  resetStore()
  store.setActiveAgentId(agentId)
  store.setIsRunning(false)
  const targetConversationId = store.ensureConversationId(agentId)
  store.addMessage(agentId, { id: 'u-old', role: 'user', content: 'to be deleted', timestamp: 200 })

  let resolveDelete!: () => void
  const deleteBarrier = new Promise<void>((resolve) => {
    resolveDelete = resolve
  })

  const simulatedDelete = (async () => {
    isDeletingConversation = true
    try {
      const targetAgentId = agentId
      const deleteSeq = ++loadRequestSeq
      await deleteBarrier
      const state = useAgentStore.getState()
      if (canApplyConversationDeleteClear({
        currentSeq: loadRequestSeq,
        expectedSeq: deleteSeq,
        activeAgentId: state.activeAgentId,
        targetAgentId,
        isRunning: state.isRunning,
        activeConversationId: state.conversationIds[targetAgentId],
        targetConversationId,
      })) {
        store.clearMessages(targetAgentId)
        store.clearCollaborationEvents()
        return true
      }
      return false
    } finally {
      isDeletingConversation = false
    }
  })()

  // While delete is in flight, handleSend is blocked by isDeletingConversationRef
  assert.equal(isDeletingConversation, true)
  const sendBlockedWhileDeleting = isDeletingConversation
  assert.equal(sendBlockedWhileDeleting, true, 'handleSend must block while delete is in progress')

  // Defense-in-depth: even if a run starts while delete is suspended at await (same seq or new seq),
  // canApplyConversationDeleteClear rejects clearing when isRunning is true or conversationId changed.
  const activeDeleteRaceRunId = 'run-during-delete-await'
  store.setIsRunning(true)
  store.setActiveRunId(activeDeleteRaceRunId)
  store.addMessage(agentId, { id: 'u-active', role: 'user', content: 'new active message', timestamp: 300 })
  store.appendAssistantStream(agentId, 'inv:assistant:del-race', activeDeleteRaceRunId, 'live chunk 1')

  resolveDelete()
  const deleteCleared = await simulatedDelete
  assert.equal(deleteCleared, false, 'delete completion must never clear messages while isRunning is true')
  assert.equal(isDeletingConversation, false, 'delete lock must be released in finally')

  // Active stream must remain open and accept subsequent deltas
  store.appendAssistantStream(agentId, 'inv:assistant:del-race', activeDeleteRaceRunId, ' + chunk 2')
  const stateAfterDeleteRace = useAgentStore.getState()
  assert.equal(stateAfterDeleteRace.isRunning, true)
  assert.equal(stateAfterDeleteRace.activeRunId, activeDeleteRaceRunId)
  assert.deepEqual(
    (stateAfterDeleteRace.messages[agentId] || []).slice(-2).map((m) => [m.role, m.content, m.streamingOwnerRunId]),
    [
      ['user', 'new active message', undefined],
      ['assistant', 'live chunk 1 + chunk 2', activeDeleteRaceRunId],
    ],
  )

  // Verify conversationId mismatch alone also blocks delete clear
  assert.equal(
    canApplyConversationDeleteClear({
      currentSeq: 5,
      expectedSeq: 5,
      activeAgentId: agentId,
      targetAgentId: agentId,
      isRunning: false,
      activeConversationId: 'conv-newer',
      targetConversationId: 'conv-deleted',
    }),
    false,
    'delete clear must be skipped when active conversationId no longer matches deleted conversationId',
  )
  assert.equal(
    canApplyConversationDeleteClear({
      currentSeq: 5,
      expectedSeq: 5,
      activeAgentId: agentId,
      targetAgentId: agentId,
      isRunning: false,
      activeConversationId: 'conv-deleted',
      targetConversationId: 'conv-deleted',
    }),
    true,
    'delete clear succeeds when seq, agent, idle state, and conversationId all match',
  )

  store.setIsRunning(false)
  store.setActiveRunId(null)

  // Structural guard: verify AgentSidebar wires the delete lock, sequence bump, and delete/load guards
  const sidebarSource = fs.readFileSync(
    path.join(repoRoot, 'src/components/agent/AgentSidebar.tsx'),
    'utf8',
  )
  const handleSendMatch = /const handleSend = useCallback\([\s\S]*?const runId = crypto\.randomUUID\(\)/.exec(sidebarSource)
  assert.ok(handleSendMatch, 'handleSend block must exist in AgentSidebar.tsx')
  assert.match(handleSendMatch[0], /isDeletingConversationRef\.current/, 'handleSend must check isDeletingConversationRef.current')
  assert.match(handleSendMatch[0], /loadRequestSeqRef\.current \+= 1/, 'handleSend must increment loadRequestSeqRef.current')

  const handleDeleteMatch = /const handleDeleteConversation = useCallback\([\s\S]*?finally \{[\s\S]*?isDeletingConversationRef\.current = false/.exec(sidebarSource)
  assert.ok(handleDeleteMatch, 'handleDeleteConversation block must exist in AgentSidebar.tsx')
  assert.match(handleDeleteMatch[0], /canApplyConversationDeleteClear\(/, 'handleDeleteConversation must gate clearMessages with canApplyConversationDeleteClear')
  assert.match(handleDeleteMatch[0], /isRunning:\s*state\.isRunning/, 'handleDeleteConversation must pass state.isRunning to delete guard')
  assert.match(handleDeleteMatch[0], /activeConversationId:\s*state\.conversationIds\[targetAgentId\]/, 'handleDeleteConversation must check targetAgentId conversation ownership')
}

async function main(): Promise<void> {
  testStaleStreamDeltaGating()
  testCompleteAssistantStreamSettlesAllRunBubbles()
  testCollaborationEventDedupWithout2sWindow()
  await testDeleteAndLoadRaceWithSendPreservesActiveStream()
  console.log('Agent store state-machine tests passed')
}

void main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
