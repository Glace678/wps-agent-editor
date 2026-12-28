import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import {
  createStopIntentLatch,
  formatInvocationStreamKey,
  parseStreamOperation,
  parseStreamOperationKey,
  persistedMessages,
  resolveAgentError,
  resolveSingleAgentToolStatus,
  resolveTaskStatusTone,
  settleSingleAgentTurn,
  shouldShowDocumentOperationBadge,
  summarizeToolCalls,
  type TaskStatusTone,
} from '../src/lib/agent-turn-settlement'
import { t } from '../src/lib/i18n/translate'
import { mergePreservedConversationMessages, useAgentStore } from '../src/stores/agent.store'
import type { ChatMessage } from '../src/types/agent'
import type { ConversationMessage, ConversationRecord } from '../src/types/generated'

const labels = {
  stopped: t('codeEditor.stopDebug'),
  completed: t('agentUi.completed'),
  documentOperationsCompleted: (count: number) => t('agentUi.documentOperationsCompleted', { count }),
  requestFailed: (error: string) => t('agentUi.requestFailed', { error }),
  requestFailedGeneric: t('agentUi.requestFailedGeneric'),
}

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

async function testMidStreamFailurePreservesPartialAndSurfacesAppError(): Promise<void> {
  resetStore()
  const store = useAgentStore.getState()
  const agentId = 'writer'
  const runId = 'run-mid-stream-fail'
  const userMessage: ChatMessage = {
    id: 'user-1',
    role: 'user',
    content: 'Summarize this report',
    timestamp: 1_000,
  }
  store.addMessage(agentId, userMessage)
  store.setIsRunning(true)
  store.setActiveRunId(runId)
  store.setTaskStatus(t('agentUi.processing'), 'running')

  const persistedSnapshots: ConversationMessage[][] = []
  const history = [...(useAgentStore.getState().messages[agentId] || [])]

  const outcome = await settleSingleAgentTurn({
    agentId,
    conversationId: 'conv-1',
    runId,
    history,
    initialPersist: Promise.resolve(),
    executeChat: async () => {
      useAgentStore.getState().appendAssistantStream(
        agentId,
        parseStreamOperationKey(`stream:${agentId}:tok-1:0`, runId),
        runId,
        'Partial summary paragraph',
      )
      throw new Error(JSON.stringify({
        code: 'provider-timeout',
        messageKey: 'errors.provider-timeout',
        message: 'timed out',
        retryable: true,
      }))
    },
    isStopLatched: () => false,
    flushPendingStreamDeltas: () => {},
    completeAssistantStream: store.completeAssistantStream,
    settleStreamingMessages: store.settleStreamingMessages,
    getAgentMessages: (id) => useAgentStore.getState().messages[id] || [],
    persistConversation: async (_cid, msgs) => {
      persistedSnapshots.push(persistedMessages(msgs))
    },
    setTaskStatus: store.setTaskStatus,
    labels,
  })

  assert.equal(outcome.kind, 'failed')
  assert.equal(outcome.retryable, true)

  const messages = useAgentStore.getState().messages[agentId] || []
  assert.equal(messages.length, 2, 'partial assistant bubble must be preserved in memory')
  assert.equal(messages[1].content, 'Partial summary paragraph')
  assert.equal(messages[1].streamingRunId, undefined)
  assert.equal(messages[1].streamingOwnerRunId, undefined)

  assert.equal(persistedSnapshots.length, 1, 'non-empty partial assistant text must be persisted')
  assert.deepEqual(
    persistedSnapshots[0].map((m) => [m.role, m.content]),
    [
      ['user', 'Summarize this report'],
      ['assistant', 'Partial summary paragraph'],
    ],
  )
  assert.equal(
    persistedSnapshots[0].some((m) => m.content.includes(labels.requestFailedGeneric)),
    false,
    'generic error text must never be persisted into ConversationMessage history',
  )

  const expectedError = t('errors.provider-timeout')
  const state = useAgentStore.getState()
  assert.equal(state.taskStatus, labels.requestFailed(expectedError))
  assert.equal(state.taskStatusTone, 'error')
  assert.equal(state.taskStatusRetryable, true)

  // Non-retryable AppError clears taskStatusRetryable
  const nonRetryable = resolveAgentError(new Error(JSON.stringify({
    code: 'invalid-path',
    messageKey: 'errors.invalid-path',
    message: 'bad path',
    retryable: false,
  })), 'agents_run_task')
  assert.equal(nonRetryable.retryable, false)
  assert.equal(nonRetryable.message, t('errors.invalid-path'))
  store.setTaskStatus(
    t('agentUi.collaborationFailed', { error: nonRetryable.message }),
    'error',
    { retryable: nonRetryable.retryable },
  )
  assert.equal(useAgentStore.getState().taskStatusTone, 'error')
  assert.equal(useAgentStore.getState().taskStatusRetryable, false)
}

async function testPreTokenFailureLeavesNoEmptyAssistantBubble(): Promise<void> {
  resetStore()
  const store = useAgentStore.getState()
  const agentId = 'writer'
  const runId = 'run-pre-token-fail'
  store.addMessage(agentId, {
    id: 'user-pre',
    role: 'user',
    content: 'Hello',
    timestamp: 2_000,
  })
  store.setIsRunning(true)
  store.setActiveRunId(runId)

  const persistedSnapshots: ConversationMessage[][] = []
  const history = [...(useAgentStore.getState().messages[agentId] || [])]

  const outcome = await settleSingleAgentTurn({
    agentId,
    conversationId: 'conv-pre',
    runId,
    history,
    initialPersist: Promise.resolve(),
    executeChat: async () => {
      // Simulate a whitespace-only placeholder that should also be dropped on error.
      useAgentStore.getState().appendAssistantStream(
        agentId,
        parseStreamOperationKey(`stream:${agentId}:tok-empty:0`, runId),
        runId,
        '   ',
      )
      throw new Error(JSON.stringify({
        code: 'provider-timeout',
        messageKey: 'errors.provider-timeout',
        message: 'timed out',
        retryable: false,
      }))
    },
    isStopLatched: () => false,
    flushPendingStreamDeltas: () => {},
    completeAssistantStream: store.completeAssistantStream,
    settleStreamingMessages: store.settleStreamingMessages,
    getAgentMessages: (id) => useAgentStore.getState().messages[id] || [],
    persistConversation: async (_cid, msgs) => {
      persistedSnapshots.push(persistedMessages(msgs))
    },
    setTaskStatus: store.setTaskStatus,
    labels,
  })

  assert.equal(outcome.kind, 'failed')
  const messages = useAgentStore.getState().messages[agentId] || []
  assert.equal(messages.length, 1, 'no empty assistant bubble should remain after pre-token failure')
  assert.equal(messages[0].role, 'user')
  assert.equal(persistedSnapshots.length, 0, 'no extra persist write needed when no assistant text arrived')
  assert.equal(useAgentStore.getState().taskStatusTone, 'error')
  assert.equal(useAgentStore.getState().taskStatusRetryable, false)
}

async function testStopVsFailureRacePersistsPartialOutput(): Promise<void> {
  for (const cancelMode of ['alreadyFinished', 'rejects'] as const) {
    resetStore()
    const store = useAgentStore.getState()
    const stopLatch = createStopIntentLatch()
    const agentId = 'writer'
    const runId = `run-stop-race-${cancelMode}`
    store.addMessage(agentId, {
      id: `user-${cancelMode}`,
      role: 'user',
      content: 'Write a draft',
      timestamp: 3_000,
    })
    store.setIsRunning(true)
    store.setActiveRunId(runId)
    store.setTaskStatus(t('agentUi.processing'), 'running')

    const persistedSnapshots: ConversationMessage[][] = []
    const history = [...(useAgentStore.getState().messages[agentId] || [])]

    const outcome = await settleSingleAgentTurn({
      agentId,
      conversationId: `conv-${cancelMode}`,
      runId,
      history,
      initialPersist: Promise.resolve(),
      executeChat: async () => {
        useAgentStore.getState().appendAssistantStream(
          agentId,
          parseStreamOperationKey(`stream:${agentId}:tok-stop:0`, runId),
          runId,
          'Draft section 1',
        )
        // User clicks Stop just as the failing run exits.
        stopLatch.latch(runId)
        store.setIsStopping(true)
        // Even if store.isStopping were cleared externally, the per-run latch holds.
        store.setIsStopping(false)
        throw new Error('stream aborted on backend')
      },
      isStopLatched: () => stopLatch.isLatched(runId) || useAgentStore.getState().isStopping,
      isCancelAlreadyFinished: () => stopLatch.isAlreadyFinished(runId),
      awaitPendingCancel: async () => {
        if (cancelMode === 'rejects') {
          throw new Error('cancel IPC failed')
        }
        // Simulates agents_cancel returning { alreadyFinished: true }
        stopLatch.markAlreadyFinished(runId)
      },
      flushPendingStreamDeltas: () => {},
      completeAssistantStream: store.completeAssistantStream,
      settleStreamingMessages: store.settleStreamingMessages,
      getAgentMessages: (id) => useAgentStore.getState().messages[id] || [],
      persistConversation: async (_cid, msgs) => {
        persistedSnapshots.push(persistedMessages(msgs))
      },
      setTaskStatus: store.setTaskStatus,
      labels,
    })

    stopLatch.clear(runId)
    store.setIsRunning(false)
    store.setActiveRunId(null)

    assert.equal(outcome.kind, 'stopped', `expected stopped outcome for cancelMode=${cancelMode}`)
    const messages = useAgentStore.getState().messages[agentId] || []
    assert.equal(messages.length, 2)
    assert.equal(messages[1].content, 'Draft section 1')
    assert.equal(messages[1].streamingRunId, undefined)

    assert.equal(persistedSnapshots.length, 1, `partial output must persist for cancelMode=${cancelMode}`)
    assert.deepEqual(
      persistedSnapshots[0].map((m) => [m.role, m.content]),
      [
        ['user', 'Write a draft'],
        ['assistant', 'Draft section 1'],
      ],
    )

    const state = useAgentStore.getState()
    assert.equal(state.taskStatus, labels.stopped)
    assert.equal(state.taskStatusTone, 'stopped')
    assert.equal(state.taskStatusRetryable, false)
  }
}

async function testAlreadyFinishedCancelCommitsAndPersistsCompletedTurn(): Promise<void> {
  resetStore()
  const store = useAgentStore.getState()
  const stopLatch = createStopIntentLatch()
  const agentId = 'writer'
  const runId = 'run-already-finished-success'
  store.addMessage(agentId, {
    id: 'user-already-finished',
    role: 'user',
    content: 'Finish before cancel',
    timestamp: 3_500,
  })
  store.setIsRunning(true)
  store.setActiveRunId(runId)
  store.setTaskStatus(t('agentUi.processing'), 'running')

  const persistedSnapshots: ConversationMessage[][] = []
  const history = [...(useAgentStore.getState().messages[agentId] || [])]

  const outcome = await settleSingleAgentTurn({
    agentId,
    conversationId: 'conv-already-finished',
    runId,
    history,
    initialPersist: Promise.resolve(),
    executeChat: async () => {
      // User clicks Stop, cancel returns { alreadyFinished: true }, and chat resolves.
      stopLatch.latch(runId)
      store.setIsStopping(true)
      stopLatch.markAlreadyFinished(runId)
      return {
        response: 'Completed right before stop',
        toolCalls: [],
        providerId: 'anthropic',
        model: 'claude-sonnet-4-6',
      }
    },
    isStopLatched: () => stopLatch.isLatched(runId) || useAgentStore.getState().isStopping,
    isCancelAlreadyFinished: () => stopLatch.isAlreadyFinished(runId),
    awaitPendingCancel: async () => {},
    flushPendingStreamDeltas: () => {},
    completeAssistantStream: store.completeAssistantStream,
    settleStreamingMessages: store.settleStreamingMessages,
    getAgentMessages: (id) => useAgentStore.getState().messages[id] || [],
    persistConversation: async (_cid, msgs) => {
      persistedSnapshots.push(persistedMessages(msgs))
    },
    setTaskStatus: store.setTaskStatus,
    labels,
  })

  stopLatch.clear(runId)
  store.setIsRunning(false)
  store.setActiveRunId(null)
  store.setIsStopping(false)

  assert.equal(outcome.kind, 'succeeded', 'alreadyFinished cancel with resolved chat must commit the completed turn')
  assert.equal(outcome.message.providerId, 'anthropic', 'settleSingleAgentTurn must copy providerId onto outcome.message')
  assert.equal(outcome.message.model, 'claude-sonnet-4-6', 'settleSingleAgentTurn must copy model onto outcome.message')
  const messages = useAgentStore.getState().messages[agentId] || []
  assert.equal(messages.length, 2)
  assert.equal(messages[1].content, 'Completed right before stop')
  assert.equal(messages[1].providerId, 'anthropic')
  assert.equal(messages[1].model, 'claude-sonnet-4-6')
  assert.equal(persistedSnapshots.length, 1)
  assert.deepEqual(
    persistedSnapshots[0].map((m) => [m.role, m.content]),
    [
      ['user', 'Finish before cancel'],
      ['assistant', 'Completed right before stop'],
    ],
  )
  assert.equal(useAgentStore.getState().taskStatusTone, 'success')
}

async function testTaskStatusToneRendering(): Promise<void> {
  const taskStatusModulePath = '../src/components/agent/TaskStatus.tsx'
  const { TaskStatus } = (await import(taskStatusModulePath)) as {
    TaskStatus: React.ComponentType<{
      status: string
      isRunning: boolean
      tone?: TaskStatusTone
      retryable?: boolean
    }>
  }

  assert.equal(resolveTaskStatusTone(true, 'idle'), 'running')
  assert.equal(resolveTaskStatusTone(false, 'running'), 'idle')
  assert.equal(resolveTaskStatusTone(false, 'success'), 'success')
  assert.equal(resolveTaskStatusTone(false, 'stopped'), 'stopped')
  assert.equal(resolveTaskStatusTone(false, 'error'), 'error')

  const runningHtml = renderToStaticMarkup(
    React.createElement(TaskStatus, { status: 'Processing...', isRunning: true, tone: 'running' }),
  )
  assert.match(runningHtml, /data-status-tone="running"/)
  assert.match(runningHtml, /animate-spin/)
  assert.doesNotMatch(runningHtml, /text-emerald-500/)

  const successHtml = renderToStaticMarkup(
    React.createElement(TaskStatus, { status: 'Completed', isRunning: false, tone: 'success' }),
  )
  assert.match(successHtml, /data-status-tone="success"/)
  assert.match(successHtml, /text-emerald-500/)

  const stoppedHtml = renderToStaticMarkup(
    React.createElement(TaskStatus, { status: 'Stopped', isRunning: false, tone: 'stopped' }),
  )
  assert.match(stoppedHtml, /data-status-tone="stopped"/)
  assert.match(stoppedHtml, /lucide-square/)
  assert.doesNotMatch(stoppedHtml, /text-emerald-500/)

  const retryableErrorHtml = renderToStaticMarkup(
    React.createElement(TaskStatus, {
      status: 'Request failed: timed out',
      isRunning: false,
      tone: 'error',
      retryable: true,
    }),
  )
  assert.match(retryableErrorHtml, /data-status-tone="error"/)
  assert.match(retryableErrorHtml, /text-destructive/)
  assert.match(retryableErrorHtml, /data-testid="task-status-retryable"/)
  assert.doesNotMatch(retryableErrorHtml, /text-emerald-500/)

  const nonRetryableErrorHtml = renderToStaticMarkup(
    React.createElement(TaskStatus, {
      status: 'Request failed: invalid path',
      isRunning: false,
      tone: 'error',
      retryable: false,
    }),
  )
  assert.match(nonRetryableErrorHtml, /data-status-tone="error"/)
  assert.doesNotMatch(nonRetryableErrorHtml, /data-testid="task-status-retryable"/)
  assert.doesNotMatch(nonRetryableErrorHtml, /text-emerald-500/)

  // Interrupted "Processing..." state (isRunning=false with stale tone='running')
  // must NEVER show a green CheckCircle2 or spinning loader.
  const interruptedHtml = renderToStaticMarkup(
    React.createElement(TaskStatus, { status: 'Processing...', isRunning: false, tone: 'running' }),
  )
  assert.match(interruptedHtml, /data-status-tone="idle"/)
  assert.doesNotMatch(interruptedHtml, /text-emerald-500/)
  assert.doesNotMatch(interruptedHtml, /animate-spin/)

  const emptyIdleHtml = renderToStaticMarkup(
    React.createElement(TaskStatus, { status: '', isRunning: false, tone: 'idle' }),
  )
  assert.equal(emptyIdleHtml, '')
}

function testColonAgentIdStreamKeyParsingAndConcurrentBubbles(): void {
  assert.equal(
    parseStreamOperationKey('stream:writer:tok-1:0', 'run-fallback'),
    'inv:writer:tok-1',
  )
  assert.equal(
    parseStreamOperationKey('stream:team:writer:tok-1:0', 'run-fallback'),
    'inv:team:writer:tok-1',
  )
  assert.equal(
    parseStreamOperationKey('stream:team:writer:tok-2:3', 'run-fallback'),
    'inv:team:writer:tok-2',
  )
  assert.equal(
    parseStreamOperationKey('stream:org:team:writer:tok-9:12', 'run-fallback'),
    'inv:org:team:writer:tok-9',
  )
  for (const malformed of [undefined, '', 'other:team:writer:tok:0', 'stream:team:tok', 'stream::tok:0', 'stream:team::0', 'stream:team:tok:']) {
    assert.equal(
      parseStreamOperationKey(malformed, 'run-fallback'),
      'run-fallback',
      `expected fallback for ${String(malformed)}`,
    )
  }

  // End-to-end concurrent invocation streaming + in-place completion for `team:writer`
  resetStore()
  const store = useAgentStore.getState()
  const agentId = 'team:writer'
  const runId = 'run-collab-colon'
  store.setIsRunning(true)
  store.setActiveRunId(runId)

  const keyA = parseStreamOperationKey('stream:team:writer:tok-a:0', runId)
  const keyB = parseStreamOperationKey('stream:team:writer:tok-b:0', runId)
  assert.equal(keyA, formatInvocationStreamKey(agentId, 'tok-a'))
  assert.equal(keyB, formatInvocationStreamKey(agentId, 'tok-b'))
  assert.notEqual(keyA, keyB)

  store.appendAssistantStream(agentId, keyA, runId, 'Alpha-1 ')
  store.appendAssistantStream(agentId, keyB, runId, 'Beta-1 ')
  store.appendAssistantStream(agentId, keyA, runId, 'Alpha-2')
  store.appendAssistantStream(agentId, keyB, runId, 'Beta-2')

  const streamingBubbles = useAgentStore.getState().messages[agentId] || []
  assert.equal(streamingBubbles.length, 2, 'concurrent invocations must stream into separate bubbles')
  assert.equal(streamingBubbles[0].content, 'Alpha-1 Alpha-2')
  assert.equal(streamingBubbles[1].content, 'Beta-1 Beta-2')
  const idA = streamingBubbles[0].id
  const idB = streamingBubbles[1].id

  store.completeAssistantStream(agentId, formatInvocationStreamKey(agentId, 'tok-a'), {
    role: 'assistant',
    content: 'Alpha final',
  })
  store.completeAssistantStream(agentId, formatInvocationStreamKey(agentId, 'tok-b'), {
    role: 'assistant',
    content: 'Beta final',
  })

  const completedBubbles = useAgentStore.getState().messages[agentId] || []
  assert.equal(completedBubbles.length, 2, 'completion must update in place without duplicate bubbles')
  assert.deepEqual(
    completedBubbles.map((m) => [m.id, m.content, m.streamingRunId, m.streamingOwnerRunId]),
    [
      [idA, 'Alpha final', undefined, undefined],
      [idB, 'Beta final', undefined, undefined],
    ],
  )
}

async function testMultiRoundStreamingIsolationToolCallsAndBadge(): Promise<void> {
  resetStore()
  const store = useAgentStore.getState()
  const agentId = 'writer'
  const runId = 'run-multi-round-success'

  // parseStreamOperation preserves both streamKey and round
  assert.deepEqual(
    parseStreamOperation('stream:writer:tok-42:0', runId),
    { streamKey: 'inv:writer:tok-42', round: '0' },
  )
  assert.deepEqual(
    parseStreamOperation('stream:team:writer:tok-42:1', runId),
    { streamKey: 'inv:team:writer:tok-42', round: '1' },
  )
  assert.deepEqual(
    parseStreamOperation('invalid-op', runId),
    { streamKey: runId },
  )

  store.addMessage(agentId, {
    id: 'user-multi-round',
    role: 'user',
    content: 'Read the document and update paragraph 1',
    timestamp: 4_000,
  })
  store.setIsRunning(true)
  store.setActiveRunId(runId)
  store.setTaskStatus(t('agentUi.processing'), 'running')

  const persistedSnapshots: ConversationMessage[][] = []
  const history = [...(useAgentStore.getState().messages[agentId] || [])]

  let placeholderId: string | undefined
  const outcome = await settleSingleAgentTurn({
    agentId,
    conversationId: 'conv-multi-round',
    runId,
    history,
    initialPersist: Promise.resolve(),
    executeChat: async () => {
      const op0 = parseStreamOperation(`stream:${agentId}:tok-mr:0`, runId)
      const op1 = parseStreamOperation(`stream:${agentId}:tok-mr:1`, runId)

      // Round 0: prose + partial tool fence + complete tool JSON
      store.appendAssistantStream(agentId, op0.streamKey, runId, '正在读取当前文档结构。', op0.round)
      store.appendAssistantStream(agentId, op0.streamKey, runId, '\n```to', op0.round)
      let bubble = useAgentStore.getState().messages[agentId]![1]
      placeholderId = bubble.id
      assert.equal(bubble.content, '正在读取当前文档结构。')
      assert.equal(bubble.content.includes('```'), false, 'partial tool fence must not leak while streaming')

      store.appendAssistantStream(
        agentId,
        op0.streamKey,
        runId,
        'ol\n{"tool":"read_document","args":{"scope":"all"}}\n```',
        op0.round,
      )
      bubble = useAgentStore.getState().messages[agentId]![1]
      assert.equal(bubble.content, '正在读取当前文档结构。')
      assert.equal(bubble.content.includes('read_document'), false, 'tool JSON must not leak while streaming')

      // Round 1: new round resets raw buffer instead of gluing onto round 0
      store.appendAssistantStreamBatch([
        { agentId, streamKey: op1.streamKey, runId, round: op1.round, content: '已完成第一段改写，' },
        { agentId, streamKey: op1.streamKey, runId, round: op1.round, content: '请查收。' },
      ])
      bubble = useAgentStore.getState().messages[agentId]![1]
      assert.equal(bubble.id, placeholderId, 'round transition must keep the same bubble identity')
      assert.equal(bubble.content, '已完成第一段改写，请查收。', 'round 1 must not concatenate onto round 0 text')
      assert.equal(bubble.content.includes('正在读取'), false)

      return {
        response: '已完成第一段改写，请查收。',
        toolCalls: [
          { tool: 'read_document', args: { scope: 'all' }, result: { paragraphs: ['huge payload'] } },
          { tool: 'replace_paragraph', args: { index: 0, text: 'new' }, result: { ok: true } },
        ],
        providerId: 'openai',
        model: 'gpt-5',
      }
    },
    isStopLatched: () => false,
    flushPendingStreamDeltas: () => {},
    completeAssistantStream: store.completeAssistantStream,
    settleStreamingMessages: store.settleStreamingMessages,
    getAgentMessages: (id) => useAgentStore.getState().messages[id] || [],
    persistConversation: async (_cid, msgs) => {
      persistedSnapshots.push(persistedMessages(msgs))
    },
    setTaskStatus: store.setTaskStatus,
    labels,
  })

  assert.equal(outcome.kind, 'succeeded')
  assert.equal(outcome.toolCalls, 2)
  assert.deepEqual(outcome.message.toolCalls, [
    { tool: 'read_document' },
    { tool: 'replace_paragraph' },
  ])
  assert.equal(
    JSON.stringify(outcome.message.toolCalls).includes('huge payload'),
    false,
    'toolCalls summary must never include raw tool args or results',
  )

  const messages = useAgentStore.getState().messages[agentId] || []
  assert.equal(messages.length, 2)
  assert.equal(messages[1].id, placeholderId)
  assert.equal(messages[1].streamingRound, undefined)
  assert.equal(messages[1].streamingRawContent, undefined)
  assert.deepEqual(messages[1].toolCalls, [{ tool: 'read_document' }, { tool: 'replace_paragraph' }])

  assert.equal(persistedSnapshots.length, 1)
  assert.equal(persistedSnapshots[0][0].toolCalls, undefined)
  assert.deepEqual(persistedSnapshots[0][1].toolCalls, [
    { tool: 'read_document' },
    { tool: 'replace_paragraph' },
  ])

  // Verify loadConversation preserves toolCalls and mergePreservedConversationMessages aligns them
  const record: ConversationRecord = {
    summary: {
      id: 'conv-multi-round',
      title: 'Read the document',
      source: 'native',
      createdAt: 4_000,
      updatedAt: 4_100,
      messageCount: persistedSnapshots[0].length,
      importedMessageCount: 0,
      archived: false,
      sourceSize: 0,
      sourceModifiedAt: 0,
    },
    messages: persistedSnapshots[0],
  }
  store.loadConversation(agentId, record)
  const reloaded = useAgentStore.getState().messages[agentId] || []
  assert.deepEqual(reloaded[1].toolCalls, [{ tool: 'read_document' }, { tool: 'replace_paragraph' }])

  const merged = mergePreservedConversationMessages(persistedSnapshots[0], [
    persistedSnapshots[0][1],
    { role: 'user', content: 'Next question', timestamp: 4_200 },
  ])
  assert.equal(merged.length, 3, 'mergePreservedConversationMessages must align identical toolCalls messages')

  // Verify AgentMessageList badge uses structured msg.toolCalls instead of content.includes('```tool')
  assert.equal(
    shouldShowDocumentOperationBadge(reloaded[1]),
    true,
    'reloaded assistant message with toolCalls must show document operation badge',
  )
  const plainFenceMentionMsg: ChatMessage = {
    role: 'assistant',
    content: 'Use ```tool only when instructed.',
  }
  const userWithToolsMsg: ChatMessage = {
    role: 'user',
    content: 'hi',
    toolCalls: [{ tool: 'read_document' }],
  }
  assert.equal(
    shouldShowDocumentOperationBadge(plainFenceMentionMsg),
    false,
    'message without structured toolCalls must not show badge from content sniffing',
  )
  assert.equal(
    shouldShowDocumentOperationBadge(userWithToolsMsg),
    false,
    'user messages must never show document operation badge',
  )
  const messageListSource = fs.readFileSync(
    path.resolve(import.meta.dirname, '../src/components/agent/AgentMessageList.tsx'),
    'utf8',
  )
  assert.equal(
    messageListSource.includes("content.includes('```tool')"),
    false,
    'AgentMessageList must not sniff ```tool in message content',
  )
  assert.equal(
    messageListSource.includes('shouldShowDocumentOperationBadge(msg)'),
    true,
    'AgentMessageList must delegate badge visibility to shouldShowDocumentOperationBadge(msg)',
  )
}

async function testCancelAndFailureSanitizeDirtyToolFences(): Promise<void> {
  // Case A: pure tool fence round cancelled -> bubble dropped, nothing dirty persisted
  resetStore()
  const store = useAgentStore.getState()
  const stopLatch = createStopIntentLatch()
  const agentId = 'writer'
  const runIdA = 'run-cancel-pure-tool'
  store.addMessage(agentId, { id: 'u-a', role: 'user', content: 'Edit doc', timestamp: 5_000 })
  store.setIsRunning(true)
  store.setActiveRunId(runIdA)

  const snapshotsA: ConversationMessage[][] = []
  const historyA = [...(useAgentStore.getState().messages[agentId] || [])]
  const outcomeA = await settleSingleAgentTurn({
    agentId,
    conversationId: 'conv-cancel-a',
    runId: runIdA,
    history: historyA,
    initialPersist: Promise.resolve(),
    executeChat: async () => {
      const op0 = parseStreamOperation(`stream:${agentId}:tok-c1:0`, runIdA)
      store.appendAssistantStream(agentId, op0.streamKey, runIdA, '```tool\n{"tool":"read_document","args":{', op0.round)
      stopLatch.latch(runIdA)
      throw new Error('cancelled')
    },
    isStopLatched: () => stopLatch.isLatched(runIdA),
    flushPendingStreamDeltas: () => {},
    completeAssistantStream: store.completeAssistantStream,
    settleStreamingMessages: store.settleStreamingMessages,
    getAgentMessages: (id) => useAgentStore.getState().messages[id] || [],
    persistConversation: async (_cid, msgs) => {
      snapshotsA.push(persistedMessages(msgs))
    },
    setTaskStatus: store.setTaskStatus,
    labels,
  })
  assert.equal(outcomeA.kind, 'stopped')
  assert.equal((useAgentStore.getState().messages[agentId] || []).length, 1, 'pure tool-fence placeholder must be dropped on cancel')
  assert.equal(snapshotsA.length, 1)
  assert.equal(snapshotsA[0].length, 1)
  assert.equal(JSON.stringify(snapshotsA[0]).includes('```tool'), false)

  // Case B: prose + unclosed tool fence on timeout -> only clean prose persisted
  resetStore()
  const runIdB = 'run-fail-partial-tool'
  store.addMessage(agentId, { id: 'u-b', role: 'user', content: 'Summarize and edit', timestamp: 5_100 })
  store.setIsRunning(true)
  store.setActiveRunId(runIdB)

  const snapshotsB: ConversationMessage[][] = []
  const historyB = [...(useAgentStore.getState().messages[agentId] || [])]
  const outcomeB = await settleSingleAgentTurn({
    agentId,
    conversationId: 'conv-fail-b',
    runId: runIdB,
    history: historyB,
    initialPersist: Promise.resolve(),
    executeChat: async () => {
      const op0 = parseStreamOperation(`stream:${agentId}:tok-c2:0`, runIdB)
      store.appendAssistantStream(
        agentId,
        op0.streamKey,
        runIdB,
        '先整理摘要。\n```tool\n{"tool":"replace_paragraph","args":{"text":"partial',
        op0.round,
      )
      throw new Error(JSON.stringify({
        code: 'provider-timeout',
        messageKey: 'errors.provider-timeout',
        message: 'timed out',
        retryable: true,
      }))
    },
    isStopLatched: () => false,
    flushPendingStreamDeltas: () => {},
    completeAssistantStream: store.completeAssistantStream,
    settleStreamingMessages: store.settleStreamingMessages,
    getAgentMessages: (id) => useAgentStore.getState().messages[id] || [],
    persistConversation: async (_cid, msgs) => {
      snapshotsB.push(persistedMessages(msgs))
    },
    setTaskStatus: store.setTaskStatus,
    labels,
  })
  assert.equal(outcomeB.kind, 'failed')
  const settledB = useAgentStore.getState().messages[agentId] || []
  assert.equal(settledB.length, 2)
  assert.equal(settledB[1].content, '先整理摘要。')
  assert.equal(settledB[1].streamingRound, undefined)
  assert.equal(settledB[1].streamingRawContent, undefined)
  assert.equal(snapshotsB.length, 1)
  assert.deepEqual(
    snapshotsB[0].map((m) => [m.role, m.content]),
    [
      ['user', 'Summarize and edit'],
      ['assistant', '先整理摘要。'],
    ],
  )
}

function testSingleAgentToolStatusResolution(): void {
  const statusLabels = {
    runningTool: (tool: string) => t('agentUi.runningTool', { tool }),
    preparingDocumentOperation: t('agentUi.preparingDocumentOperation'),
    documentOperationApplied: (action: string) => t('agentUi.documentOperationApplied', { action }),
    documentOperationRejected: (action: string) => t('agentUi.documentOperationRejected', { action }),
  }

  assert.equal(
    resolveSingleAgentToolStatus({ type: 'agent-tool', tool: 'read_document' }, statusLabels),
    t('agentUi.runningTool', { tool: 'read_document' }),
  )
  assert.equal(
    resolveSingleAgentToolStatus({ type: 'agent-tool', tool: 'delegate_task' }, statusLabels),
    null,
    'delegate_task must be ignored for single-agent tool status',
  )
  assert.equal(
    resolveSingleAgentToolStatus({ type: 'document-operation-prepared', action: 'replace_paragraph' }, statusLabels),
    t('agentUi.preparingDocumentOperation'),
  )
  assert.equal(
    resolveSingleAgentToolStatus({ type: 'document-operation-applied', action: 'replace_paragraph' }, statusLabels),
    t('agentUi.documentOperationApplied', { action: 'replace_paragraph' }),
  )
  assert.equal(
    resolveSingleAgentToolStatus({ type: 'document-operation-rejected', action: 'replace_paragraph' }, statusLabels),
    t('agentUi.documentOperationRejected', { action: 'replace_paragraph' }),
  )
  assert.equal(
    resolveSingleAgentToolStatus({ type: 'agent-stream' }, statusLabels),
    null,
  )
  assert.equal(summarizeToolCalls([]), undefined)
  assert.deepEqual(
    summarizeToolCalls([{ tool: 'read_document', args: { a: 1 } }, { tool: 'write_doc', action: 'insert' }]),
    [{ tool: 'read_document' }, { tool: 'write_doc', action: 'insert' }],
  )
}

async function main(): Promise<void> {
  await testMidStreamFailurePreservesPartialAndSurfacesAppError()
  await testPreTokenFailureLeavesNoEmptyAssistantBubble()
  await testStopVsFailureRacePersistsPartialOutput()
  await testAlreadyFinishedCancelCommitsAndPersistsCompletedTurn()
  await testTaskStatusToneRendering()
  testColonAgentIdStreamKeyParsingAndConcurrentBubbles()
  await testMultiRoundStreamingIsolationToolCallsAndBadge()
  await testCancelAndFailureSanitizeDirtyToolFences()
  testSingleAgentToolStatusResolution()
  console.log('PASS agent turn settlement & stream key parsing tests')
}

void main()
