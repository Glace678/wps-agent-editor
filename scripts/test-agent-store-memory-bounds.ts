import assert from 'node:assert/strict'
import {
  MAX_MESSAGES_PER_AGENT,
  capAgentMessages,
  useAgentStore,
} from '@/stores/agent.store'
import type { AgentConfig, ChatMessage } from '@/types/agent'
import type { ConversationSummary } from '@/types/generated'

function makeAgent(id: string): AgentConfig {
  return {
    id,
    name: `Agent ${id}`,
    role: 'assistant',
    systemPrompt: '',
    providerId: 'openai',
    model: 'gpt-4o',
    color: '#2563eb',
    enabled: true,
  }
}

function makeSummary(id: string, title: string, messageCount: number): ConversationSummary {
  return {
    id,
    title,
    source: 'native',
    createdAt: 100,
    updatedAt: 200,
    messageCount,
    importedMessageCount: 0,
    archived: false,
    sourceSize: 0,
    sourceModifiedAt: 0,
  }
}

function resetStore(): void {
  const store = useAgentStore.getState()
  store.setActiveRunId(null)
  store.setAgents([])
  store.setConversationSummaries([])
  store.clearCollaborationEvents()
}

function testCapAgentMessagesHelper(): void {
  const short: ChatMessage[] = [
    { id: '1', role: 'user', content: 'a' },
    { id: '2', role: 'assistant', content: 'b' },
  ]
  assert.equal(capAgentMessages(short, 5), short, 'lists under the limit must return the same reference')

  const overflow: ChatMessage[] = Array.from({ length: 6 }, (_, i) => ({
    id: `m-${i}`,
    role: 'user',
    content: `msg-${i}`,
  }))
  assert.deepEqual(
    capAgentMessages(overflow, 3).map((m) => m.id),
    ['m-3', 'm-4', 'm-5'],
    'capAgentMessages must keep the newest messages when no streaming bubbles are in the dropped prefix',
  )

  // In-flight streaming bubble near the front must survive trimming of older non-streaming messages
  const withEarlyStream: ChatMessage[] = [
    { id: 's-1', role: 'assistant', content: 'streaming...', streamingRunId: 'inv:1', streamingOwnerRunId: 'run-1' },
    { id: 'm-1', role: 'user', content: 'old-1' },
    { id: 'm-2', role: 'user', content: 'old-2' },
    { id: 'm-3', role: 'user', content: 'new-3' },
  ]
  assert.deepEqual(
    capAgentMessages(withEarlyStream, 3).map((m) => m.id),
    ['s-1', 'm-2', 'm-3'],
    'in-flight streaming bubble must be preserved in chronological order while oldest non-streaming message is dropped',
  )
}

function testMessageCappingAcrossStoreActions(): void {
  resetStore()
  const store = useAgentStore.getState()
  store.setAgents([makeAgent('agent-cap')])

  // 1. addMessage caps at MAX_MESSAGES_PER_AGENT keeping newest entries
  const totalAdded = MAX_MESSAGES_PER_AGENT + 45
  for (let i = 0; i < totalAdded; i++) {
    store.addMessage('agent-cap', {
      id: `add-${i}`,
      role: i % 2 === 0 ? 'user' : 'assistant',
      content: `content-${i}`,
    })
  }
  const afterAdd = useAgentStore.getState().messages['agent-cap'] || []
  assert.equal(afterAdd.length, MAX_MESSAGES_PER_AGENT)
  assert.equal(afterAdd[0]!.content, `content-${totalAdded - MAX_MESSAGES_PER_AGENT}`)
  assert.equal(afterAdd[afterAdd.length - 1]!.content, `content-${totalAdded - 1}`)

  // 2. appendAssistantStream keeps in-flight streaming bubble even if many messages follow,
  //    and completeAssistantStream still matches by streamingRunId / streamingOwnerRunId
  resetStore()
  store.setAgents([makeAgent('agent-stream')])
  store.setActiveRunId('run-keep')
  store.appendAssistantStream('agent-stream', 'inv:keep:1', 'run-keep', 'partial answer')
  const streamBubbleId = useAgentStore.getState().messages['agent-stream']![0]!.id
  for (let i = 0; i < MAX_MESSAGES_PER_AGENT + 10; i++) {
    store.addMessage('agent-stream', {
      id: `filler-${i}`,
      role: 'user',
      content: `filler-${i}`,
    })
  }
  const beforeComplete = useAgentStore.getState().messages['agent-stream'] || []
  assert.equal(beforeComplete.length, MAX_MESSAGES_PER_AGENT)
  assert.equal(
    beforeComplete.some((m) => m.streamingRunId === 'inv:keep:1' && m.streamingOwnerRunId === 'run-keep'),
    true,
    'in-flight streaming bubble must survive addMessage capping',
  )
  store.completeAssistantStream('agent-stream', 'run-keep', {
    role: 'assistant',
    content: 'final answer',
  })
  const afterComplete = useAgentStore.getState().messages['agent-stream'] || []
  assert.equal(afterComplete.length, MAX_MESSAGES_PER_AGENT)
  const completed = afterComplete.find((m) => m.id === streamBubbleId)
  assert.ok(completed, 'completeAssistantStream must still match preserved streaming bubble by streamingOwnerRunId')
  assert.equal(completed.content, 'final answer')
  assert.equal(completed.streamingRunId, undefined)
  assert.equal(completed.streamingOwnerRunId, undefined)

  // 3. completeAssistantStream without a placeholder also respects MAX_MESSAGES_PER_AGENT
  store.completeAssistantStream('agent-stream', 'inv:no-placeholder', {
    role: 'assistant',
    content: 'standalone completion',
  })
  const afterStandalone = useAgentStore.getState().messages['agent-stream'] || []
  assert.equal(afterStandalone.length, MAX_MESSAGES_PER_AGENT)
  assert.equal(afterStandalone[afterStandalone.length - 1]!.content, 'standalone completion')

  // 4. appendAssistantStreamBatch respects MAX_MESSAGES_PER_AGENT
  resetStore()
  store.setAgents([makeAgent('agent-batch')])
  store.setActiveRunId('run-batch')
  const batchEntries = Array.from({ length: MAX_MESSAGES_PER_AGENT + 25 }, (_, i) => ({
    agentId: 'agent-batch',
    streamKey: `inv:batch:${i}`,
    runId: 'run-batch',
    content: `chunk-${i}`,
  }))
  store.appendAssistantStreamBatch(batchEntries)
  const afterBatch = useAgentStore.getState().messages['agent-batch'] || []
  assert.equal(afterBatch.length, MAX_MESSAGES_PER_AGENT)
  assert.equal(afterBatch[afterBatch.length - 1]!.content, `chunk-${MAX_MESSAGES_PER_AGENT + 24}`)

  // 5. loadConversation respects MAX_MESSAGES_PER_AGENT keeping the newest messages
  resetStore()
  store.setAgents([makeAgent('agent-load')])
  const loadedCount = MAX_MESSAGES_PER_AGENT + 30
  store.loadConversation('agent-load', {
    summary: makeSummary('conv-big', 'Big Conversation', loadedCount),
    messages: Array.from({ length: loadedCount }, (_, i) => ({
      role: i % 2 === 0 ? 'user' : 'assistant',
      content: `loaded-${i}`,
      timestamp: 1_000 + i,
    })),
  })
  const afterLoad = useAgentStore.getState().messages['agent-load'] || []
  assert.equal(afterLoad.length, MAX_MESSAGES_PER_AGENT)
  assert.equal(afterLoad[0]!.content, `loaded-${loadedCount - MAX_MESSAGES_PER_AGENT}`)
  assert.equal(afterLoad[afterLoad.length - 1]!.content, `loaded-${loadedCount - 1}`)
}

function testSetAgentsPrunesOrphanedStateAndClosesRuns(): void {
  resetStore()
  const store = useAgentStore.getState()
  const agentA = makeAgent('agent-a')
  const agentB = makeAgent('agent-b')
  store.setAgents([agentA, agentB])
  store.setActiveAgentId('agent-b')
  store.setConversationSummaries([
    makeSummary('persisted-1', 'Persisted', 2),
  ])

  for (const id of ['agent-a', 'agent-b']) {
    store.addMessage(id, { id: `m-${id}`, role: 'user', content: `hello ${id}` })
    store.ensureConversationId(id)
    store.setDraft(id, `draft for ${id}`)
    store.addDraftAttachments(id, [
      { path: `/tmp/${id}.md`, grantId: `g-${id}`, name: `${id}.md`, source: 'picker' },
    ])
  }

  // Start an active stream on agent-b before removing agent-b
  store.appendAssistantStream('agent-b', 'inv:b:1', 'run-removed-b', 'partial b')

  // Remove agent-b while keeping agent-a
  store.setAgents([agentA])
  const afterPartialPrune = useAgentStore.getState()
  assert.equal(afterPartialPrune.activeAgentId, null, 'activeAgentId pointing to removed agent must be cleared')
  assert.deepEqual(Object.keys(afterPartialPrune.messages), ['agent-a'])
  assert.deepEqual(Object.keys(afterPartialPrune.conversationIds), ['agent-a'])
  assert.deepEqual(Object.keys(afterPartialPrune.drafts), ['agent-a'])
  assert.deepEqual(Object.keys(afterPartialPrune.attachmentDrafts), ['agent-a'])
  assert.equal(
    afterPartialPrune.conversationSummaries.length,
    1,
    'persisted conversationSummaries must not be discarded by setAgents',
  )

  // Late stream deltas for the removed agent's closed run must be ignored
  store.appendAssistantStream('agent-b', 'inv:b:2', 'run-removed-b', 'late orphan delta')
  store.appendAssistantStreamBatch([
    { agentId: 'agent-b', streamKey: 'inv:b:3', runId: 'run-removed-b', content: 'late orphan batch' },
  ])
  assert.equal(
    useAgentStore.getState().messages['agent-b'],
    undefined,
    'closed streaming run of removed agent must not re-inject orphan bubbles',
  )

  // Keeping activeAgentId when agent is still present + preserving map references when no keys are pruned
  store.setActiveAgentId('agent-a')
  const beforeNoop = useAgentStore.getState()
  store.setAgents([agentA])
  const afterNoop = useAgentStore.getState()
  assert.equal(afterNoop.activeAgentId, 'agent-a', 'activeAgentId must remain unchanged when still in roster')
  assert.equal(afterNoop.messages, beforeNoop.messages, 'messages map reference should be preserved when no keys are pruned')
  assert.equal(afterNoop.conversationIds, beforeNoop.conversationIds)
  assert.equal(afterNoop.drafts, beforeNoop.drafts)
  assert.equal(afterNoop.attachmentDrafts, beforeNoop.attachmentDrafts)

  // Emptying roster drops all remaining per-agent keys but keeps conversationSummaries intact
  store.setAgents([])
  const afterEmpty = useAgentStore.getState()
  assert.equal(afterEmpty.activeAgentId, null)
  assert.deepEqual(afterEmpty.messages, {})
  assert.deepEqual(afterEmpty.conversationIds, {})
  assert.deepEqual(afterEmpty.drafts, {})
  assert.deepEqual(afterEmpty.attachmentDrafts, {})
  assert.equal(afterEmpty.conversationSummaries.length, 1)
}

testCapAgentMessagesHelper()
testMessageCappingAcrossStoreActions()
testSetAgentsPrunesOrphanedStateAndClosesRuns()
console.log('Agent store memory bounds and orphan pruning tests passed')
