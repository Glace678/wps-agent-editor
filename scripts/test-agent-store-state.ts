import assert from 'node:assert/strict'
import { useAgentStore } from '../src/stores/agent.store'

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

testStaleStreamDeltaGating()
testCompleteAssistantStreamSettlesAllRunBubbles()
testCollaborationEventDedupWithout2sWindow()
console.log('Agent store state-machine tests passed')
