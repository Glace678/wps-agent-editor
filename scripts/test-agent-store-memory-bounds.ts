import assert from 'node:assert/strict'
import {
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

  // 6. Truncated conversation divergent-tail retry (207 on disk, 200 in memory with retried tail)
  const onDisk207: ConversationMessage[] = Array.from({ length: MAX_MESSAGES_PER_AGENT + 7 }, (_, i) => ({
    role: i % 2 === 0 ? 'user' : 'assistant',
    content: i === MAX_MESSAGES_PER_AGENT + 6 ? 'PARTIAL_FAILED_REPLY' : `turn-${i}`,
    timestamp: 100_000 + i,
  }))
  const incomingRetried200: ConversationMessage[] = [
    ...onDisk207.slice(7, MAX_MESSAGES_PER_AGENT + 6).map((m) => ({ ...m })),
    {
      role: 'assistant',
      content: 'RETRIED_COMPLETE_REPLY',
      timestamp: 200_000,
    },
  ]
  const mergedRetry = mergePreservedConversationMessages(onDisk207, incomingRetried200)
  assert.equal(
    mergedRetry.length,
    MAX_MESSAGES_PER_AGENT + 7,
    'truncated retry must preserve 207 total messages instead of doubling to 407',
  )
  assert.equal(mergedRetry[0]!.content, 'turn-0')
  assert.equal(mergedRetry[6]!.content, 'turn-6')
  assert.equal(mergedRetry[7]!.content, 'turn-7')
  assert.equal(mergedRetry[mergedRetry.length - 1]!.content, 'RETRIED_COMPLETE_REPLY')
  assert.equal(
    mergedRetry.some((m) => m.content === 'PARTIAL_FAILED_REPLY'),
    false,
    'failed partial reply must not be resurrected after retry',
  )

  // 7. Truncated conversation retry before new reply arrives (failed tail removed: 207 -> 206)
  const incomingDroppedTail199: ConversationMessage[] = onDisk207
    .slice(7, MAX_MESSAGES_PER_AGENT + 6)
    .map((m) => ({ ...m }))
  const mergedDroppedTail = mergePreservedConversationMessages(onDisk207, incomingDroppedTail199)
  assert.equal(mergedDroppedTail.length, MAX_MESSAGES_PER_AGENT + 6)
  assert.equal(mergedDroppedTail[0]!.content, 'turn-0')
  assert.equal(mergedDroppedTail[6]!.content, 'turn-6')
  assert.equal(mergedDroppedTail[mergedDroppedTail.length - 1]!.content, `turn-${MAX_MESSAGES_PER_AGENT + 5}`)
  assert.equal(mergedDroppedTail.some((m) => m.content === 'PARTIAL_FAILED_REPLY'), false)

  // 8. Truncated conversation editing an earlier turn (replaces multiple diverged tail messages)
  const incomingEditedTurn: ConversationMessage[] = [
    ...onDisk207.slice(7, MAX_MESSAGES_PER_AGENT + 4).map((m) => ({ ...m })),
    {
      role: 'user',
      content: 'EDITED_EARLIER_USER_TURN',
      timestamp: 200_100,
    },
  ]
  const mergedEdited = mergePreservedConversationMessages(onDisk207, incomingEditedTurn)
  assert.equal(mergedEdited.length, MAX_MESSAGES_PER_AGENT + 5)
  assert.equal(mergedEdited[0]!.content, 'turn-0')
  assert.equal(mergedEdited[6]!.content, 'turn-6')
  assert.equal(mergedEdited[mergedEdited.length - 1]!.content, 'EDITED_EARLIER_USER_TURN')
  assert.equal(mergedEdited.some((m) => m.content === 'PARTIAL_FAILED_REPLY'), false)

  // 9. Repeated short prompt ("继续") earlier in history must not mis-anchor and drop archived turns
  const onDiskRepeated: ConversationMessage[] = Array.from({ length: MAX_MESSAGES_PER_AGENT + 7 }, (_, i) => {
    let content = `rep-${i}`
    if (i === 0 || i === 7) {
      content = '继续'
    } else if (i === MAX_MESSAGES_PER_AGENT + 6) {
      content = 'PARTIAL_FAILED_REPLY'
    }
    return {
      role: i % 2 === 0 ? 'user' : 'assistant',
      content,
      timestamp: 300_000 + i,
    }
  })
  const incomingRepeated: ConversationMessage[] = [
    ...onDiskRepeated.slice(7, MAX_MESSAGES_PER_AGENT + 6).map((m) => ({ ...m })),
    {
      role: 'assistant',
      content: 'RETRIED_AFTER_REPEAT',
      timestamp: 400_000,
    },
  ]
  const mergedRepeated = mergePreservedConversationMessages(onDiskRepeated, incomingRepeated)
  assert.equal(mergedRepeated.length, MAX_MESSAGES_PER_AGENT + 7)
  assert.equal(mergedRepeated[0]!.content, '继续')
  assert.equal(mergedRepeated[0]!.timestamp, 300_000)
  assert.equal(mergedRepeated[7]!.content, '继续')
  assert.equal(mergedRepeated[7]!.timestamp, 300_007)
  assert.equal(mergedRepeated[mergedRepeated.length - 1]!.content, 'RETRIED_AFTER_REPEAT')

  // 9b. Repeated short prompt without timestamps on incoming still anchors at longest common prefix
  const incomingRepeatedNoTs: ConversationMessage[] = [
    ...onDiskRepeated.slice(7, MAX_MESSAGES_PER_AGENT + 6).map(({ role, content }) => ({ role, content })),
    {
      role: 'assistant',
      content: 'RETRIED_NO_TS',
    },
  ]
  const mergedRepeatedNoTs = mergePreservedConversationMessages(onDiskRepeated, incomingRepeatedNoTs)
  assert.equal(mergedRepeatedNoTs.length, MAX_MESSAGES_PER_AGENT + 7)
  assert.equal(mergedRepeatedNoTs[0]!.content, '继续')
  assert.equal(mergedRepeatedNoTs[0]!.timestamp, 300_000)
  assert.equal(mergedRepeatedNoTs[mergedRepeatedNoTs.length - 1]!.content, 'RETRIED_NO_TS')

  // 10. Completely unrelated incoming segment (even with repeated short text at a newer timestamp) still appends
  const disjointOnDisk: ConversationMessage[] = [
    { role: 'user', content: '继续', timestamp: 10 },
    { role: 'assistant', content: 'old-reply', timestamp: 11 },
  ]
  const disjointIncoming: ConversationMessage[] = [
    { role: 'user', content: '继续', timestamp: 999 },
    { role: 'assistant', content: 'brand-new-reply', timestamp: 1000 },
  ]
  const mergedDisjoint = mergePreservedConversationMessages(disjointOnDisk, disjointIncoming)
  assert.deepEqual(
    mergedDisjoint.map((m) => m.content),
    ['继续', 'old-reply', '继续', 'brand-new-reply'],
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

async function main(): Promise<void> {
  testCapAgentMessagesHelper()
  testMessageCappingAcrossStoreActions()
  await testTruncatedConversationPreservesOlderMessagesOnDisk()
  testSetAgentsPrunesOrphanedStateAndClosesRuns()
  console.log('Agent store memory bounds, disk truncation guard, and orphan pruning tests passed')
}

void main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
