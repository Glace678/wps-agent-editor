import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  persistConversationWithCas,
} from '../src/lib/agent-session-lifecycle'
import {
  canApplyConversationDeleteClear,
  canApplyConversationLoad,
} from '../src/lib/agent-turn-settlement'
import {
  mergePreservedConversationMessages,
  useAgentStore,
} from '../src/stores/agent.store'
import type { ConversationRecord, ConversationSaveRequest } from '../src/types/generated'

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
        revision: 1,
      },
      messages: [{ role: 'user', content: 'stale history', timestamp: 1 }],
    })
    return true
  })()

  loadRequestSeq += 1
  const activeRunId = 'run-after-load-race'
  store.addMessage(agentId, { id: 'u-live', role: 'user', content: 'live question', timestamp: 100 })
  store.setIsRunning(true)
  store.setActiveRunId(activeRunId)
  store.appendAssistantStream(agentId, 'inv:assistant:live', activeRunId, 'streaming part 1')

  resolveLoad()
  const loadApplied = await simulatedLoad
  assert.equal(loadApplied, false, 'stale in-flight load must be ignored once handleSend starts')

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

  assert.equal(isDeletingConversation, true)
  const sendBlockedWhileDeleting = isDeletingConversation
  assert.equal(sendBlockedWhileDeleting, true, 'handleSend must block while delete is in progress')

  const activeDeleteRaceRunId = 'run-during-delete-await'
  store.setIsRunning(true)
  store.setActiveRunId(activeDeleteRaceRunId)
  store.addMessage(agentId, { id: 'u-active', role: 'user', content: 'new active message', timestamp: 300 })
  store.appendAssistantStream(agentId, 'inv:assistant:del-race', activeDeleteRaceRunId, 'live chunk 1')

  resolveDelete()
  const deleteCleared = await simulatedDelete
  assert.equal(deleteCleared, false, 'delete completion must never clear messages while isRunning is true')
  assert.equal(isDeletingConversation, false, 'delete lock must be released in finally')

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

function testCollaborationEventStaleRunGating(): void {
  resetStore()
  const store = useAgentStore.getState()

  store.setActiveRunId('run-A')
  store.addCollaborationEvent({
    runId: 'run-A',
    type: 'run-start',
    windowLabel: 'main',
    timestamp: 100,
    content: 'Task A',
  })
  assert.equal(useAgentStore.getState().collaborationEvents.length, 1)

  store.clearCollaborationEvents()
  store.setActiveRunId('run-B')
  store.addCollaborationEventBatch([
    {
      runId: 'run-B',
      type: 'run-start',
      windowLabel: 'main',
      timestamp: 200,
      content: 'Task B',
    },
    {
      runId: 'run-B',
      type: 'agent-stream',
      windowLabel: 'main',
      operationId: 'stream:gpt:tokB:0',
      agentId: 'gpt',
      agentName: 'GPT',
      timestamp: 201,
      content: 'Run B streaming',
    },
  ])

  let notifications = 0
  const unsub = useAgentStore.subscribe(() => {
    notifications += 1
  })

  store.addCollaborationEvent({
    runId: 'run-A',
    type: 'run-cancelled',
    windowLabel: 'main',
    timestamp: 202,
  })
  store.addCollaborationEvent({
    runId: 'run-A',
    type: 'error',
    windowLabel: 'main',
    timestamp: 203,
    error: 'stale run A error',
  })
  store.addCollaborationEventBatch([
    { runId: 'run-A', type: 'run-cancelled', windowLabel: 'main', timestamp: 204 },
    { runId: 'run-unknown', type: 'error', windowLabel: 'main', timestamp: 205, error: 'wrong active run' },
  ])
  assert.equal(notifications, 0, 'all-stale collaboration events must return original state without notifying')

  store.addCollaborationEventBatch([
    { runId: 'run-A', type: 'run-cancelled', windowLabel: 'main', timestamp: 206 },
    {
      runId: 'run-B',
      type: 'agent-stream',
      windowLabel: 'main',
      operationId: 'stream:gpt:tokB:0',
      agentId: 'gpt',
      agentName: 'GPT',
      timestamp: 207,
      content: ' continues',
    },
  ])
  unsub()

  assert.equal(notifications, 1, 'mixed batch with active Run B event must emit 1 notification')
  const events = useAgentStore.getState().collaborationEvents
  assert.equal(events.some((e) => e.runId === 'run-A'), false, 'no Run A event may leak into Run B')
  assert.equal(events.some((e) => e.type === 'run-cancelled'), false, 'stale run-cancelled must not leak into Run B')
  assert.equal(events.find((e) => e.operationId === 'stream:gpt:tokB:0')?.content, 'Run B streaming continues')

  store.setActiveRunId(null)
  store.addCollaborationEvent({ runId: 'run-B', type: 'error', windowLabel: 'main', timestamp: 210, error: 'late after close' })
  assert.equal(useAgentStore.getState().collaborationEvents.some((e) => e.error === 'late after close'), false)
}

function testCompleteAssistantStreamImmediateSealing(): void {
  resetStore()
  const store = useAgentStore.getState()

  store.setActiveRunId('run-single-seal')
  store.appendAssistantStream('assistant', 'inv:assistant:tok1', 'run-single-seal', 'Hello')
  store.completeAssistantStream('assistant', 'run-single-seal', { role: 'assistant', content: 'Hello world' })
  store.appendAssistantStream('assistant', 'inv:assistant:tok1', 'run-single-seal', ' trailing')
  store.appendAssistantStreamBatch([
    { agentId: 'assistant', streamKey: 'inv:assistant:tok1', runId: 'run-single-seal', content: ' trailing batch' },
  ])
  const singleMsgs = useAgentStore.getState().messages.assistant || []
  assert.equal(singleMsgs.length, 1, 'late stream deltas after completeAssistantStream must not create a second bubble')
  assert.equal(singleMsgs[0].content, 'Hello world')
  assert.equal(singleMsgs[0].streamingRunId, undefined)

  resetStore()
  store.setActiveRunId('run-exact-seal')
  store.appendAssistantStream('assistant', 'run-exact-seal', 'run-exact-seal', 'Hi')
  store.completeAssistantStream('assistant', 'run-exact-seal', { role: 'assistant', content: 'Hi there' })
  store.appendAssistantStream('assistant', 'run-exact-seal', 'run-exact-seal', ' extra')
  const exactMsgs = useAgentStore.getState().messages.assistant || []
  assert.equal(exactMsgs.length, 1, 'exact-key single-agent completion must seal runId immediately')
  assert.equal(exactMsgs[0].content, 'Hi there')

  resetStore()
  store.setActiveRunId('run-collab-seal')
  store.appendAssistantStream('peer-a', 'inv:peer-a:tok1', 'run-collab-seal', 'A-1')
  store.appendAssistantStream('peer-b', 'inv:peer-b:tok2', 'run-collab-seal', 'B-1')
  store.completeAssistantStream('peer-a', 'inv:peer-a:tok1', { role: 'assistant', content: 'A-final' })
  store.appendAssistantStream('peer-a', 'inv:peer-a:tok1', 'run-collab-seal', ' A-late')
  store.appendAssistantStreamBatch([
    { agentId: 'peer-a', streamKey: 'inv:peer-a:tok1', runId: 'run-collab-seal', content: ' A-late-batch' },
    { agentId: 'peer-b', streamKey: 'inv:peer-b:tok2', runId: 'run-collab-seal', content: ' B-2' },
  ])
  const peerAMsgs = useAgentStore.getState().messages['peer-a'] || []
  const peerBMsgs = useAgentStore.getState().messages['peer-b'] || []
  assert.equal(peerAMsgs.length, 1, 'completed peer invocation must not spawn a duplicate bubble on late delta')
  assert.equal(peerAMsgs[0].content, 'A-final')
  assert.equal(peerBMsgs.length, 1, 'sibling peer must continue streaming in the same bubble')
  assert.equal(peerBMsgs[0].content, 'B-1 B-2')
  assert.equal(peerBMsgs[0].streamingRunId, 'inv:peer-b:tok2')

  store.settleStreamingMessages('run-collab-seal', 'cancelled')
  store.appendAssistantStream('peer-b', 'inv:peer-b:tok2', 'run-collab-seal', ' B-after-settle')
  assert.equal(useAgentStore.getState().messages['peer-b'].length, 1)
  assert.equal(useAgentStore.getState().messages['peer-b'][0].content, 'B-1 B-2')
}

async function testConversationRevisionCasConflictMergeAndRetry(): Promise<void> {
  resetStore()
  const store = useAgentStore.getState()
  const agentId = 'assistant'
  store.setActiveAgentId(agentId)

  // New conversation starts at revision baseline 0
  const freshId = store.ensureConversationId(agentId)
  assert.equal(useAgentStore.getState().conversationRevisions[freshId], 0)

  // Loading an existing conversation records its revision
  const sharedConvId = 'conv-cas-shared'
  const baseRecord: ConversationRecord = {
    summary: {
      id: sharedConvId,
      title: 'Shared Chat',
      source: 'native',
      createdAt: 1_000,
      updatedAt: 2_000,
      messageCount: 2,
      importedMessageCount: 0,
      archived: false,
      sourceSize: 0,
      sourceModifiedAt: 0,
      revision: 1,
    },
    messages: [
      { role: 'user', content: 'U1', timestamp: 1_000 },
      { role: 'assistant', content: 'A1', timestamp: 1_500 },
    ],
  }
  store.loadConversation(agentId, baseRecord)
  assert.equal(useAgentStore.getState().conversationRevisions[sharedConvId], 1)

  // Simulate main window advancing disk to revision 2 with [U1, A1, U2_main, A2_main]
  let diskRecord: ConversationRecord = {
    summary: {
      ...baseRecord.summary,
      updatedAt: 3_000,
      messageCount: 4,
      revision: 2,
    },
    messages: [
      { role: 'user', content: 'U1', timestamp: 1_000 },
      { role: 'assistant', content: 'A1', timestamp: 1_500 },
      { role: 'user', content: 'U2_main', timestamp: 2_500 },
      { role: 'assistant', content: 'A2_main', timestamp: 3_000 },
    ],
  }

  // Secondary window adds local turn U2_secondary on top of stale revision 1
  const localMessages = [
    { role: 'user' as const, content: 'U1', timestamp: 1_000 },
    { role: 'assistant' as const, content: 'A1', timestamp: 1_500 },
    { role: 'user' as const, content: 'U2_secondary', timestamp: 3_500 },
  ]
  const seenRequests: ConversationSaveRequest[] = []

  const result = await persistConversationWithCas({
    conversationId: sharedConvId,
    localMessages,
    resolveInitialMessages: async (_id, incoming) => incoming,
    getExpectedRevision: (id) => useAgentStore.getState().conversationRevisions[id],
    saveConversation: async (request) => {
      seenRequests.push(request)
      if (request.expectedRevision !== diskRecord.summary.revision) {
        const conflictErr = Object.assign(new Error('Conversation conflict'), {
          code: 'conversation-conflict',
        })
        throw conflictErr
      }
      diskRecord = {
        summary: {
          ...diskRecord.summary,
          updatedAt: diskRecord.summary.updatedAt + 100,
          messageCount: request.messages.length,
          revision: diskRecord.summary.revision + 1,
        },
        messages: request.messages,
      }
      return diskRecord
    },
    getConversation: async () => diskRecord,
    mergeMessages: mergePreservedConversationMessages,
    onSaved: (record) => {
      useAgentStore.getState().setConversationRevision(record.summary.id, record.summary.revision)
      useAgentStore.getState().upsertConversationSummary(record.summary)
    },
    onMergedSaved: (record) => {
      useAgentStore.getState().syncConversationRecord(record)
    },
  })

  assert.equal(result.status, 'merged-retry')
  assert.equal(seenRequests.length, 2, 'must attempt initial save then retry once with latest revision')
  assert.equal(seenRequests[0].expectedRevision, 1)
  assert.equal(seenRequests[1].expectedRevision, 2)
  assert.deepEqual(
    result.record.messages.map((m) => m.content),
    ['U1', 'A1', 'U2_main', 'A2_main', 'U2_secondary'],
    'merged retry must preserve both windows turns without duplicating shared prefix',
  )
  assert.equal(useAgentStore.getState().conversationRevisions[sharedConvId], 3)
  assert.deepEqual(
    (useAgentStore.getState().messages[agentId] || []).map((m) => m.content),
    ['U1', 'A1', 'U2_main', 'A2_main', 'U2_secondary'],
    'current window messages must refresh to merged history after conflict retry',
  )

  // Double conflict: if retry ALSO hits conversation-conflict, reload latest disk record without overwriting
  let conflictNotified = false
  const doubleConflictResult = await persistConversationWithCas({
    conversationId: sharedConvId,
    localMessages: [
      ...result.record.messages,
      { role: 'user', content: 'U3_lost_race', timestamp: 4_000 },
    ],
    resolveInitialMessages: async (_id, incoming) => incoming,
    getExpectedRevision: (id) => useAgentStore.getState().conversationRevisions[id],
    saveConversation: async () => {
      throw Object.assign(new Error('Persistent conflict'), { code: 'conversation-conflict' })
    },
    getConversation: async () => ({
      ...diskRecord,
      summary: { ...diskRecord.summary, revision: 9 },
    }),
    mergeMessages: mergePreservedConversationMessages,
    onSaved: () => {},
    onConflictReloaded: (latest) => {
      conflictNotified = true
      useAgentStore.getState().syncConversationRecord(latest)
    },
  })
  assert.equal(doubleConflictResult.status, 'reloaded-after-conflict')
  assert.equal(conflictNotified, true, 'double conflict must trigger non-silent reload callback')
  assert.equal(useAgentStore.getState().conversationRevisions[sharedConvId], 9)
}

async function main(): Promise<void> {
  testStaleStreamDeltaGating()
  testCompleteAssistantStreamSettlesAllRunBubbles()
  testCollaborationEventDedupWithout2sWindow()
  await testDeleteAndLoadRaceWithSendPreservesActiveStream()
  testCollaborationEventStaleRunGating()
  testCompleteAssistantStreamImmediateSealing()
  await testConversationRevisionCasConflictMergeAndRetry()
  console.log('Agent store state-machine tests passed')
}

void main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
