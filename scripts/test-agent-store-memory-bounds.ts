import assert from 'node:assert/strict'
import {
  MAX_COLLABORATION_RUN_IDS,
  MAX_MESSAGES_PER_AGENT,
  capAgentMessages,
  mergePreservedConversationMessages,
  resolveMessagesForConversationSave,
  useAgentStore,
} from '@/stores/agent.store'
import { persistedMessages } from '@/lib/agent-turn-settlement'
import type { AgentConfig, ChatMessage } from '@/types/agent'
import type { ConversationMessage, ConversationRecord, ConversationSummary } from '@/types/generated'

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

async function testTruncatedConversationPreservesOlderMessagesOnDisk(): Promise<void> {
  // 1. Loaded >200-message conversation preserves its full on-disk prefix across subsequent saves
  resetStore()
  const store = useAgentStore.getState()
  store.setAgents([makeAgent('agent-disk')])

  const initialCount = MAX_MESSAGES_PER_AGENT + 30
  let diskMessages: ConversationMessage[] = Array.from({ length: initialCount }, (_, i) => ({
    role: i % 2 === 0 ? 'user' : 'assistant',
    content: `loaded-${i}`,
    timestamp: 10_000 + i,
  }))
  const diskRecord = (id: string): ConversationRecord => ({
    summary: makeSummary(id, 'Big Conversation', diskMessages.length),
    messages: diskMessages.map((m) => ({ ...m })),
  })

  store.loadConversation('agent-disk', diskRecord('conv-big'))
  assert.equal(useAgentStore.getState().isConversationTruncated('conv-big'), true)
  assert.equal(useAgentStore.getState().archivedMessageCounts['agent-disk'], 30)

  let getCalls = 0
  const persist = async (conversationId: string, history: ChatMessage[]) => {
    const merged = await resolveMessagesForConversationSave(
      conversationId,
      persistedMessages(history),
      {
        isTruncated: (id) => useAgentStore.getState().isConversationTruncated(id),
        getConversation: async (id) => {
          getCalls++
          return diskRecord(id)
        },
      },
    )
    diskMessages = merged
    return merged
  }

  // Send a new user turn (snapshot before addMessage + addMessage trims oldest in memory)
  const newUser: ChatMessage = {
    id: 'user-230',
    role: 'user',
    content: 'new-user-230',
    timestamp: 20_000,
  }
  const historyBeforeSend = [...(useAgentStore.getState().messages['agent-disk'] || []), newUser]
  store.addMessage('agent-disk', newUser)
  assert.equal(useAgentStore.getState().messages['agent-disk']!.length, MAX_MESSAGES_PER_AGENT)
  assert.equal(useAgentStore.getState().archivedMessageCounts['agent-disk'], 31)

  const savedAfterUser = await persist('conv-big', historyBeforeSend)
  assert.equal(getCalls, 1, 'truncated conversation save must read existing on-disk prefix')
  assert.equal(savedAfterUser.length, initialCount + 1, 'older messages >200 must never be dropped on user-turn save')
  assert.equal(savedAfterUser[0]!.content, 'loaded-0')
  assert.equal(savedAfterUser[29]!.content, 'loaded-29')
  assert.equal(savedAfterUser[savedAfterUser.length - 1]!.content, 'new-user-230')

  // Assistant completes reply -> saved on top of 231 messages without duplicates or loss
  const newAssistant: ChatMessage = {
    id: 'assistant-231',
    role: 'assistant',
    content: 'new-assistant-231',
    timestamp: 20_500,
  }
  store.completeAssistantStream('agent-disk', 'run-231', newAssistant)
  const savedAfterAssistant = await persist('conv-big', [...historyBeforeSend, newAssistant])
  assert.equal(savedAfterAssistant.length, initialCount + 2)
  assert.equal(savedAfterAssistant[0]!.content, 'loaded-0')
  assert.equal(savedAfterAssistant[initialCount]!.content, 'new-user-230')
  assert.equal(savedAfterAssistant[initialCount + 1]!.content, 'new-assistant-231')

  // 2. Active conversation crossing 200 messages mid-session stays untruncated until >200,
  //    then preserves older messages even when a cancelled save passes only the 200-msg store slice
  resetStore()
  store.setAgents([makeAgent('agent-grow')])
  const convGrow = store.ensureConversationId('agent-grow')
  diskMessages = []
  getCalls = 0

  for (let i = 0; i < MAX_MESSAGES_PER_AGENT; i++) {
    const msg: ChatMessage = {
      id: `grow-${i}`,
      role: i % 2 === 0 ? 'user' : 'assistant',
      content: `grow-${i}`,
      timestamp: 30_000 + i,
    }
    store.addMessage('agent-grow', msg)
  }
  assert.equal(useAgentStore.getState().isConversationTruncated(convGrow), false)
  const initial200 = await persist(convGrow, useAgentStore.getState().messages['agent-grow']!)
  assert.equal(getCalls, 0, 'untruncated conversation <=200 must not incur extra conversations.get IPC')
  assert.equal(initial200.length, MAX_MESSAGES_PER_AGENT)

  // Turn 201 crosses the memory bound
  const turn201User: ChatMessage = {
    id: 'grow-200',
    role: 'user',
    content: 'grow-200',
    timestamp: 40_000,
  }
  const history201 = [...(useAgentStore.getState().messages['agent-grow'] || []), turn201User]
  store.addMessage('agent-grow', turn201User)
  assert.equal(useAgentStore.getState().isConversationTruncated(convGrow), true)
  await persist(convGrow, history201)
  assert.equal(diskMessages.length, MAX_MESSAGES_PER_AGENT + 1)

  // Mid-stream cancellation reads only the 200-msg in-memory slice from store
  store.setActiveRunId('run-grow-cancel')
  store.appendAssistantStream('agent-grow', 'inv:grow:1', 'run-grow-cancel', 'partial-201')
  store.settleStreamingMessages('run-grow-cancel', 'cancelled')
  const settledSlice = useAgentStore.getState().messages['agent-grow']!
  assert.equal(settledSlice.length, MAX_MESSAGES_PER_AGENT)
  assert.equal(settledSlice[0]!.content, 'grow-2', 'memory slice starts at grow-2 after trimming')
  await persist(convGrow, settledSlice)
  assert.equal(diskMessages.length, MAX_MESSAGES_PER_AGENT + 2, 'cancelled save must preserve grow-0 and grow-1 on disk')
  assert.equal(diskMessages[0]!.content, 'grow-0')
  assert.equal(diskMessages[1]!.content, 'grow-1')
  assert.equal(diskMessages[diskMessages.length - 1]!.content, 'partial-201')

  // 3. Transient read errors on a truncated conversation must reject rather than silently overwrite disk
  await assert.rejects(
    resolveMessagesForConversationSave(convGrow, persistedMessages(settledSlice), {
      isTruncated: () => true,
      getConversation: async () => {
        throw new Error('EIO: disk read failed')
      },
    }),
    /disk read failed/,
  )

  // Not-found on a never-saved conversation gracefully falls back to incoming
  const fallback = await resolveMessagesForConversationSave('conv-new', persistedMessages(settledSlice), {
    isTruncated: () => true,
    getConversation: async () => {
      const err = new Error('Conversation conv-new not found') as Error & { code?: string }
      err.code = 'not-found'
      throw err
    },
  })
  assert.equal(fallback.length, persistedMessages(settledSlice).length)

  // 4. clearMessages clears truncation tracking for that agent and its old conversation
  store.clearMessages('agent-grow')
  assert.equal(useAgentStore.getState().archivedMessageCounts['agent-grow'], undefined)
  assert.equal(useAgentStore.getState().isConversationTruncated(convGrow), false)

  // 5. Direct helper test with identical-prefix overlap and zero-overlap append
  const mergedDirect = mergePreservedConversationMessages(
    [
      { role: 'user', content: 'a', timestamp: 1 },
      { role: 'assistant', content: 'b', timestamp: 2 },
      { role: 'user', content: 'c', timestamp: 3 },
    ],
    [
      { role: 'assistant', content: 'b', timestamp: 2 },
      { role: 'user', content: 'c', timestamp: 3 },
      { role: 'assistant', content: 'd', timestamp: 4 },
    ],
  )
  assert.deepEqual(
    mergedDirect.map((m) => m.content),
    ['a', 'b', 'c', 'd'],
  )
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

  // Trigger truncation metadata on agent-b to verify orphan pruning cleans it too
  store.loadConversation('agent-b', {
    summary: makeSummary('conv-b-big', 'Big B', MAX_MESSAGES_PER_AGENT + 5),
    messages: Array.from({ length: MAX_MESSAGES_PER_AGENT + 5 }, (_, i) => ({
      role: i % 2 === 0 ? 'user' : 'assistant',
      content: `b-${i}`,
      timestamp: 50_000 + i,
    })),
  })

  // Start an active stream on agent-b before removing agent-b
  store.appendAssistantStream('agent-b', 'inv:b:1', 'run-removed-b', 'partial b')

  // Remove agent-b while keeping agent-a
  store.setAgents([agentA])
  const afterPartialPrune = useAgentStore.getState()
  assert.equal(afterPartialPrune.activeAgentId, null, 'activeAgentId pointing to removed agent must be cleared')
  assert.deepEqual(Object.keys(afterPartialPrune.messages), ['agent-a'])
  assert.deepEqual(Object.keys(afterPartialPrune.conversationIds), ['agent-a'])
  assert.deepEqual(Object.keys(afterPartialPrune.archivedMessageCounts), [])
  assert.deepEqual(Object.keys(afterPartialPrune.truncatedConversationIds), [])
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
  assert.equal(afterNoop.archivedMessageCounts, beforeNoop.archivedMessageCounts)
  assert.equal(afterNoop.truncatedConversationIds, beforeNoop.truncatedConversationIds)
  assert.equal(afterNoop.drafts, beforeNoop.drafts)
  assert.equal(afterNoop.attachmentDrafts, beforeNoop.attachmentDrafts)

  // Emptying roster drops all remaining per-agent keys but keeps conversationSummaries intact
  store.setAgents([])
  const afterEmpty = useAgentStore.getState()
  assert.equal(afterEmpty.activeAgentId, null)
  assert.deepEqual(afterEmpty.messages, {})
  assert.deepEqual(afterEmpty.conversationIds, {})
  assert.deepEqual(afterEmpty.archivedMessageCounts, {})
  assert.deepEqual(afterEmpty.truncatedConversationIds, {})
  assert.deepEqual(afterEmpty.drafts, {})
  assert.deepEqual(afterEmpty.attachmentDrafts, {})
  assert.equal(afterEmpty.conversationSummaries.length, 1)
}

function testCollaborationRunIdsBoundsAndClearCleanup(): void {
  resetStore()
  const store = useAgentStore.getState()
  store.clearDocumentProposals()

  // 1. Writing more than MAX_COLLABORATION_RUN_IDS trims oldest entries while protecting activeRunId.
  const activeCollabRun = 'collab-protected-active'
  store.setActiveRunId(activeCollabRun, 'collaboration')
  const totalRuns = MAX_COLLABORATION_RUN_IDS + 36
  for (let i = 0; i < totalRuns; i++) {
    store.markCollaborationRunId(`collab-hist-${i}`)
  }
  const afterMark = useAgentStore.getState().collaborationRunIds
  assert.equal(
    Object.keys(afterMark).length,
    MAX_COLLABORATION_RUN_IDS,
    'collaborationRunIds must stay capped at MAX_COLLABORATION_RUN_IDS',
  )
  assert.equal(afterMark[activeCollabRun], true, 'activeRunId must be preserved during eviction')
  assert.equal(afterMark['collab-hist-0'], undefined, 'oldest collaborationRunId must be evicted first')
  assert.equal(afterMark[`collab-hist-${totalRuns - 1}`], true, 'newest collaborationRunId must be retained')

  // 2. addCollaborationEvent and addCollaborationEventBatch also respect MAX_COLLABORATION_RUN_IDS.
  store.setActiveRunId(null)
  store.addCollaborationEvent({
    runId: 'collab-event-single',
    windowLabel: 'main',
    type: 'run-start',
    timestamp: 1000,
  })
  store.addCollaborationEventBatch([
    { runId: 'collab-event-batch-1', windowLabel: 'main', type: 'run-start', timestamp: 1001 },
    { runId: 'collab-event-batch-2', windowLabel: 'main', type: 'run-start', timestamp: 1002 },
  ])
  const afterEvents = useAgentStore.getState().collaborationRunIds
  assert.equal(Object.keys(afterEvents).length, MAX_COLLABORATION_RUN_IDS)
  assert.equal(afterEvents['collab-event-single'], true)
  assert.equal(afterEvents['collab-event-batch-1'], true)
  assert.equal(afterEvents['collab-event-batch-2'], true)

  // 3. clearCollaborationEvents() clears historical run IDs while preserving:
  //    (a) active collaboration runId (AgentSidebar markCollaborationRunId -> setActiveRunId -> clearCollaborationEvents order)
  //    (b) runId referenced by a surviving collaboration proposal in documentProposals
  //    and must NOT mark single-agent proposal runIds as collaboration runs.
  const proposalCollabRun = 'collab-with-proposal'
  const singleProposalRun = 'single-with-proposal'
  const startingCollabRun = 'collab-starting-now'
  store.markCollaborationRunId(proposalCollabRun)
  store.upsertDocumentProposal({
    operationId: 'op-collab-keep',
    runId: proposalCollabRun,
    action: 'replaceText',
    policy: 'confirm',
    status: 'pending',
    preview: {
      action: 'replaceText',
      engine: 'text',
      filePath: '/mock/doc.txt',
      locationLabel: '',
      summary: 'collab proposal',
      hunks: [],
      baseRevision: 0,
      canApply: true,
    },
    createdAt: Date.now(),
    updatedAt: Date.now(),
  })
  store.upsertDocumentProposal({
    operationId: 'op-single-keep',
    runId: singleProposalRun,
    action: 'replaceText',
    policy: 'confirm',
    status: 'pending',
    preview: {
      action: 'replaceText',
      engine: 'text',
      filePath: '/mock/doc.txt',
      locationLabel: '',
      summary: 'single proposal',
      hunks: [],
      baseRevision: 0,
      canApply: true,
    },
    createdAt: Date.now(),
    updatedAt: Date.now(),
  })
  store.markCollaborationRunId(startingCollabRun)
  store.setActiveRunId(startingCollabRun, 'collaboration')
  store.clearCollaborationEvents()

  const afterClearActive = useAgentStore.getState().collaborationRunIds
  assert.deepEqual(
    Object.keys(afterClearActive).sort(),
    [proposalCollabRun, startingCollabRun].sort(),
    'clearCollaborationEvents must preserve active collaboration runId and collaboration proposal runIds only',
  )
  assert.equal(afterClearActive[singleProposalRun], undefined, 'single-agent proposal runId must not be tagged as collaboration')

  // 4. Once collaboration finishes and proposals clear, clearCollaborationEvents leaves 0 keys.
  store.setActiveRunId(null)
  store.clearDocumentProposals()
  store.clearCollaborationEvents()
  assert.deepEqual(useAgentStore.getState().collaborationRunIds, {})
}

async function main(): Promise<void> {
  testCapAgentMessagesHelper()
  testMessageCappingAcrossStoreActions()
  await testTruncatedConversationPreservesOlderMessagesOnDisk()
  testSetAgentsPrunesOrphanedStateAndClosesRuns()
  testCollaborationRunIdsBoundsAndClearCleanup()
  console.log('Agent store memory bounds, disk truncation guard, and orphan pruning tests passed')
}

void main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
