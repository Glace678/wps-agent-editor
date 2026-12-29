import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  parseStreamOperationKey,
  persistedMessages,
  routeAgentEventTarget,
} from '../src/lib/agent-turn-settlement'
import { useAgentStore } from '../src/stores/agent.store'
import type { AgentCollaborationEvent, ChatMessage } from '../src/types/agent'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

function resetStore(): void {
  const state = useAgentStore.getState()
  state.setIsRunning(false)
  state.setIsStopping(false)
  state.setActiveRunId(null)
  state.setTaskStatus('')
  state.clearCollaborationEvents()
  for (const agentId of Object.keys(state.messages)) {
    state.clearMessages(agentId)
  }
}

function testEventRoutingByRunMode(): void {
  const streamEvent: AgentCollaborationEvent = {
    runId: 'collab-run-1',
    windowLabel: 'main',
    type: 'agent-stream',
    timestamp: 1_000,
    agentId: 'writer',
    operationId: 'stream:writer:tok1:0',
    content: 'collaboration chunk',
  }
  const completeEvent: AgentCollaborationEvent = {
    runId: 'collab-run-1',
    windowLabel: 'main',
    type: 'agent-complete',
    timestamp: 1_100,
    agentId: 'writer',
    content: 'collaboration final',
  }

  assert.equal(
    routeAgentEventTarget('collaboration', streamEvent),
    'collaboration',
    'collaboration agent-stream must route strictly to collaboration timeline',
  )
  assert.equal(
    routeAgentEventTarget('collaboration', completeEvent),
    'collaboration',
    'collaboration non-stream events must route to collaboration timeline',
  )
  assert.equal(
    routeAgentEventTarget('single', streamEvent),
    'single-stream',
    'single-agent agent-stream with agentId and content must route to single-stream',
  )
  assert.equal(
    routeAgentEventTarget('single', completeEvent),
    'ignore',
    'single-agent non-stream events must be ignored by stream buffer',
  )
  assert.equal(
    routeAgentEventTarget('single', { ...streamEvent, content: '' }),
    'ignore',
    'single-agent empty stream delta must be ignored',
  )
}

function testCollaborationCompletionDoesNotPolluteSingleAgentHistoryOrPersistence(): void {
  resetStore()
  const store = useAgentStore.getState()
  const agentId = 'writer'

  // Seed 2 existing single-agent messages for `writer`.
  const initialUser: ChatMessage = {
    id: 'msg-u1',
    role: 'user',
    content: 'Draft an outline for Q4 plan',
    timestamp: 1_000,
  }
  const initialAssistant: ChatMessage = {
    id: 'msg-a1',
    role: 'assistant',
    content: 'Here is the initial Q4 outline.',
    timestamp: 1_100,
  }
  store.addMessage(agentId, initialUser)
  store.addMessage(agentId, initialAssistant)

  // Start multi-agent collaboration run involving `writer` and `reviewer`.
  const collabRunId = 'collab-run-complete'
  store.setIsRunning(true)
  store.setActiveRunId(collabRunId, 'collaboration')
  assert.equal(useAgentStore.getState().activeRunMode, 'collaboration')

  const collabEvents: AgentCollaborationEvent[] = [
    {
      runId: collabRunId,
      windowLabel: 'main',
      type: 'run-start',
      timestamp: 2_000,
      content: 'Review Q4 budget across roles',
    },
    {
      runId: collabRunId,
      windowLabel: 'main',
      type: 'agent-stream',
      timestamp: 2_010,
      agentId: 'writer',
      operationId: 'stream:writer:tok1:0',
      content: 'COLLAB_SECRET_STREAM_PART',
    },
    {
      runId: collabRunId,
      windowLabel: 'main',
      type: 'agent-complete',
      timestamp: 2_050,
      agentId: 'writer',
      content: 'COLLAB_SECRET_FINAL_WRITER',
    },
    {
      runId: collabRunId,
      windowLabel: 'main',
      type: 'agent-complete',
      timestamp: 2_080,
      agentId: 'reviewer',
      content: 'COLLAB_SECRET_FINAL_REVIEWER',
    },
  ]

  // Store-level defense: even if something attempted to append collaboration stream
  // deltas during collaboration mode, activeRunMode + closedRunIds must drop them
  // with zero notifications.
  let notifications = 0
  const unsub = useAgentStore.subscribe(() => {
    notifications += 1
  })
  store.appendAssistantStream(
    'writer',
    parseStreamOperationKey('stream:writer:tok1:0', collabRunId),
    collabRunId,
    'COLLAB_SECRET_STREAM_PART',
  )
  store.appendAssistantStreamBatch([
    {
      agentId: 'writer',
      streamKey: 'inv:writer:tok1',
      runId: collabRunId,
      content: 'COLLAB_SECRET_BATCH_PART',
    },
    {
      agentId: 'reviewer',
      streamKey: 'inv:reviewer:tok2',
      runId: collabRunId,
      content: 'COLLAB_SECRET_REVIEWER_PART',
    },
  ])
  unsub()
  assert.equal(notifications, 0, 'blocked collaboration stream writes must emit 0 notifications')

  // Collaboration timeline receives all collaboration events normally.
  store.addCollaborationEventBatch(collabEvents)
  assert.equal(useAgentStore.getState().collaborationEvents.length, 4)

  // Finish and close collaboration.
  store.setIsRunning(false)
  store.setActiveRunId(null)
  assert.equal(useAgentStore.getState().activeRunMode, null)
  store.clearCollaborationEvents()

  // Criterion 1: writer still has strictly the original 2 single-agent messages.
  const writerMessagesAfterCollab = useAgentStore.getState().messages.writer || []
  assert.equal(writerMessagesAfterCollab.length, 2, 'writer messages must remain strictly 2 after collaboration')
  assert.deepEqual(
    writerMessagesAfterCollab.map((m) => [m.role, m.content]),
    [
      ['user', 'Draft an outline for Q4 plan'],
      ['assistant', 'Here is the initial Q4 outline.'],
    ],
  )
  assert.equal(
    (useAgentStore.getState().messages.reviewer || []).length,
    0,
    'reviewer single-agent messages must remain empty after collaboration',
  )

  // Criterion 2: user returns to single-agent chat and sends a follow-up message.
  const followUpUser: ChatMessage = {
    id: 'msg-u2',
    role: 'user',
    content: 'Now expand section 2 of the outline.',
    timestamp: 3_000,
  }
  const historyForChat = [...(useAgentStore.getState().messages[agentId] || []), followUpUser]
  store.addMessage(agentId, followUpUser)
  const persisted = persistedMessages(historyForChat)

  assert.equal(historyForChat.length, 3, 'chat history payload must contain strictly 3 single-agent messages')
  assert.equal(persisted.length, 3, 'persistedMessages must contain strictly 3 single-agent messages')
  assert.deepEqual(
    persisted.map((m) => [m.role, m.content]),
    [
      ['user', 'Draft an outline for Q4 plan'],
      ['assistant', 'Here is the initial Q4 outline.'],
      ['user', 'Now expand section 2 of the outline.'],
    ],
  )
  assert.equal(
    persisted.some((m) => m.content.includes('COLLAB_SECRET')),
    false,
    'persistedMessages must never contain collaboration output',
  )
}

function testCollaborationStopErrorAndLateFramesRemainIsolated(): void {
  resetStore()
  const store = useAgentStore.getState()

  // Seed 1 message on `writer`.
  store.addMessage('writer', {
    id: 'u-base',
    role: 'user',
    content: 'Single-agent prompt',
    timestamp: 100,
  })

  // Scenario A: collaboration stopped mid-stream.
  const stoppedRunId = 'collab-run-stopped'
  store.setIsRunning(true)
  store.setActiveRunId(stoppedRunId, 'collaboration')
  store.addCollaborationEventBatch([
    {
      runId: stoppedRunId,
      windowLabel: 'main',
      type: 'agent-stream',
      timestamp: 200,
      agentId: 'writer',
      operationId: 'stream:writer:s1:0',
      content: 'partial collab stream before stop',
    },
  ])
  store.appendAssistantStream('writer', 'inv:writer:s1', stoppedRunId, 'partial collab stream before stop')
  store.setIsStopping(true)
  store.setIsRunning(false)
  store.setActiveRunId(null)
  store.setIsStopping(false)

  assert.equal(
    (useAgentStore.getState().messages.writer || []).length,
    1,
    'stopped collaboration must not leave streaming placeholders in single-agent messages',
  )

  // Late IPC frame for the stopped collaboration run arriving after activeRunId is null.
  store.appendAssistantStream('writer', 'inv:writer:s1', stoppedRunId, 'late frame after null')
  store.appendAssistantStreamBatch([
    { agentId: 'writer', streamKey: 'inv:writer:s1', runId: stoppedRunId, content: 'late batch after null' },
  ])
  assert.equal(
    (useAgentStore.getState().messages.writer || []).length,
    1,
    'late collaboration frames after activeRunId=null must be rejected by closedRunIds',
  )

  // Scenario B: collaboration errors out, then user starts a new single-agent run,
  // and a late collaboration frame arrives during that single-agent run.
  const erroredRunId = 'collab-run-error'
  store.setIsRunning(true)
  store.setActiveRunId(erroredRunId, 'collaboration')
  store.addCollaborationEvent({
    runId: erroredRunId,
    windowLabel: 'main',
    type: 'error',
    timestamp: 300,
    error: 'provider timeout',
  })
  store.setIsRunning(false)
  store.setActiveRunId(null)
  assert.equal(
    useAgentStore.getState().collaborationEvents.some((e) => e.runId === erroredRunId && e.type === 'error'),
    true,
    'collaboration error event must still be recorded for CollaborationChat',
  )

  const singleRunId = 'single-run-after-collab'
  store.setIsRunning(true)
  store.setActiveRunId(singleRunId, 'single')
  assert.equal(useAgentStore.getState().activeRunMode, 'single')

  store.appendAssistantStreamBatch([
    { agentId: 'writer', streamKey: 'inv:writer:err', runId: erroredRunId, content: 'late errored collab frame' },
    { agentId: 'writer', streamKey: 'inv:writer:ok', runId: singleRunId, content: 'real single-agent reply' },
  ])
  const afterSingleStream = useAgentStore.getState().messages.writer || []
  assert.deepEqual(
    afterSingleStream.map((m) => [m.role, m.content]),
    [
      ['user', 'Single-agent prompt'],
      ['assistant', 'real single-agent reply'],
    ],
    'only active single-agent stream deltas may enter messages[agentId]',
  )
}

function testAgentSidebarIsolationSourceGuards(): void {
  const sidebarSrc = fs.readFileSync(
    path.join(root, 'src/components/agent/AgentSidebar.tsx'),
    'utf8',
  )

  assert.match(
    sidebarSrc,
    /const handleSingleAgentEvent = useCallback\(/,
    'AgentSidebar must define dedicated handleSingleAgentEvent',
  )
  assert.match(
    sidebarSrc,
    /const handleCollaborationEvent = useCallback\(/,
    'AgentSidebar must define dedicated handleCollaborationEvent',
  )
  assert.match(
    sidebarSrc,
    /onEvent:\s*handleSingleAgentEvent/,
    'handleSend must pass handleSingleAgentEvent to desktopApi.agents.chat',
  )
  assert.match(
    sidebarSrc,
    /onEvent:\s*handleCollaborationEvent/,
    'handleMultiAgent must pass handleCollaborationEvent to desktopApi.agents.runTask',
  )
  assert.match(
    sidebarSrc,
    /setActiveRunId\(runId,\s*'single'\)/,
    'handleSend must tag active run mode as single',
  )
  assert.match(
    sidebarSrc,
    /setActiveRunId\(runId,\s*'collaboration'\)/,
    'handleMultiAgent must tag active run mode as collaboration',
  )

  // Extract handleMultiAgent body up to handleCloseCollaboration to ensure
  // it never writes to single-agent message slots or flushes single-agent deltas.
  const multiStart = sidebarSrc.indexOf('const handleMultiAgent = useCallback(')
  const multiEnd = sidebarSrc.indexOf('const handleCloseCollaboration = useCallback(')
  assert.ok(multiStart >= 0 && multiEnd > multiStart, 'handleMultiAgent block must be locatable')
  const multiBody = sidebarSrc.slice(multiStart, multiEnd)
  assert.doesNotMatch(
    multiBody,
    /\bcompleteAssistantStream\b/,
    'handleMultiAgent must never call completeAssistantStream',
  )
  assert.doesNotMatch(
    multiBody,
    /\bsettleStreamingMessages\b/,
    'handleMultiAgent must never call settleStreamingMessages',
  )
  assert.doesNotMatch(
    multiBody,
    /\bflushPendingStreamDeltas\b/,
    'handleMultiAgent must never call flushPendingStreamDeltas',
  )

  // Verify handleStop guards flushPendingStreamDeltas by collaborationModeRef.
  const stopStart = sidebarSrc.indexOf('const handleStop = useCallback(')
  const stopEnd = sidebarSrc.indexOf('const handleNewAgent = useCallback(')
  assert.ok(stopStart >= 0 && stopEnd > stopStart, 'handleStop block must be locatable')
  const stopBody = sidebarSrc.slice(stopStart, stopEnd)
  assert.match(
    stopBody,
    /if\s*\(collaborationModeRef\.current\s*!==\s*null\)\s*\{\s*flushPendingCollaborationEvents\(\)\s*\}\s*else\s*\{\s*flushPendingStreamDeltas\(\)\s*\}/,
    'handleStop must flush collaboration and single-agent buffers exclusively by mode',
  )
}

testEventRoutingByRunMode()
testCollaborationCompletionDoesNotPolluteSingleAgentHistoryOrPersistence()
testCollaborationStopErrorAndLateFramesRemainIsolated()
testAgentSidebarIsolationSourceGuards()

console.log('PASS: multi-agent collaboration stream & single-agent history isolation verified')
