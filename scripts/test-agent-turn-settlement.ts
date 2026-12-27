import assert from 'node:assert/strict'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import {
  createStopIntentLatch,
  formatInvocationStreamKey,
  hasNewSettledMessage,
  parseStreamOperationKey,
  persistedMessages,
  resolveAgentError,
  resolveTaskStatusTone,
  settleSingleAgentTurn,
  type TaskStatusTone,
} from '../src/lib/agent-turn-settlement'
import { t } from '../src/lib/i18n/translate'
import { MAX_MESSAGES_PER_AGENT, useAgentStore } from '../src/stores/agent.store'
import type { ChatMessage } from '../src/types/agent'
import type { ConversationMessage } from '../src/types/generated'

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

async function testCappedHistoryMidStreamFailurePersistsPartialReply(): Promise<void> {
  for (const existingCount of [MAX_MESSAGES_PER_AGENT - 1, MAX_MESSAGES_PER_AGENT]) {
    resetStore()
    const store = useAgentStore.getState()
    const agentId = 'writer'
    const runId = `run-capped-fail-${existingCount}`

    for (let i = 0; i < existingCount; i++) {
      store.addMessage(agentId, {
        id: `hist-${existingCount}-${i}`,
        role: i % 2 === 0 ? 'user' : 'assistant',
        content: `history message ${i}`,
        timestamp: 10_000 + i,
      })
    }

    const userMessage: ChatMessage = {
      id: `user-capped-${existingCount}`,
      role: 'user',
      content: `Latest prompt at ${existingCount}`,
      timestamp: 20_000,
    }
    // Mirror AgentSidebar.handleSend: snapshot history BEFORE addMessage caps the store.
    const history = [...(useAgentStore.getState().messages[agentId] || []), userMessage]
    store.addMessage(agentId, userMessage)
    store.setIsRunning(true)
    store.setActiveRunId(runId)

    const persistedSnapshots: ConversationMessage[][] = []
    const partialText = `Partial capped reply (${existingCount})`

    const outcome = await settleSingleAgentTurn({
      agentId,
      conversationId: `conv-capped-${existingCount}`,
      runId,
      history,
      initialPersist: Promise.resolve(),
      executeChat: async () => {
        useAgentStore.getState().appendAssistantStream(
          agentId,
          parseStreamOperationKey(`stream:${agentId}:tok-capped-${existingCount}:0`, runId),
          runId,
          partialText,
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
    const settled = useAgentStore.getState().messages[agentId] || []
    assert.equal(settled.length, MAX_MESSAGES_PER_AGENT, `settled history should be capped at ${MAX_MESSAGES_PER_AGENT}`)
    assert.equal(
      persistedMessages(settled).length > persistedMessages(history).length,
      false,
      `legacy length check is false at existingCount=${existingCount}`,
    )
    assert.equal(
      hasNewSettledMessage(settled, history),
      true,
      `hasNewSettledMessage must detect capped partial reply at existingCount=${existingCount}`,
    )
    assert.equal(
      persistedSnapshots.length,
      1,
      `partial assistant reply must be persisted at existingCount=${existingCount}`,
    )
    const persistedTail = persistedSnapshots[0][persistedSnapshots[0].length - 1]
    assert.equal(persistedTail.role, 'assistant')
    assert.equal(persistedTail.content, partialText)
  }
}

async function testCappedHistoryPreTokenFailureSkipsRedundantPersist(): Promise<void> {
  for (const existingCount of [MAX_MESSAGES_PER_AGENT - 1, MAX_MESSAGES_PER_AGENT]) {
    resetStore()
    const store = useAgentStore.getState()
    const agentId = 'writer'
    const runId = `run-capped-pre-token-${existingCount}`

    for (let i = 0; i < existingCount; i++) {
      store.addMessage(agentId, {
        id: `hist-pre-${existingCount}-${i}`,
        role: i % 2 === 0 ? 'user' : 'assistant',
        content: `history message ${i}`,
        timestamp: 30_000 + i,
      })
    }

    const userMessage: ChatMessage = {
      id: `user-capped-pre-${existingCount}`,
      role: 'user',
      content: `Pre-token fail prompt at ${existingCount}`,
      timestamp: 40_000,
    }
    const history = [...(useAgentStore.getState().messages[agentId] || []), userMessage]
    store.addMessage(agentId, userMessage)
    store.setIsRunning(true)
    store.setActiveRunId(runId)

    const persistedSnapshots: ConversationMessage[][] = []

    const outcome = await settleSingleAgentTurn({
      agentId,
      conversationId: `conv-capped-pre-${existingCount}`,
      runId,
      history,
      initialPersist: Promise.resolve(),
      executeChat: async () => {
        // Also cover whitespace-only streaming placeholder under capped history.
        useAgentStore.getState().appendAssistantStream(
          agentId,
          parseStreamOperationKey(`stream:${agentId}:tok-capped-empty-${existingCount}:0`, runId),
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
    const settled = useAgentStore.getState().messages[agentId] || []
    const settledTail = settled[settled.length - 1]
    assert.equal(settledTail.id, userMessage.id)
    assert.equal(settledTail.role, 'user')
    assert.equal(
      hasNewSettledMessage(settled, history),
      false,
      `hasNewSettledMessage must stay false without assistant output at existingCount=${existingCount}`,
    )
    assert.equal(
      persistedSnapshots.length,
      0,
      `no redundant persistConversation call expected at existingCount=${existingCount}`,
    )
  }

  // Edge cases for hasNewSettledMessage helper directly:
  assert.equal(hasNewSettledMessage([], [{ id: 'u1', role: 'user', content: 'hi', timestamp: 1 }]), false)
  assert.equal(
    hasNewSettledMessage(
      [{ id: 'a1', role: 'assistant', content: 'updated', timestamp: 2 }],
      [{ id: 'a1', role: 'assistant', content: 'initial', timestamp: 2 }],
    ),
    true,
  )
  assert.equal(
    hasNewSettledMessage(
      [{ role: 'assistant', content: 'partial', timestamp: 2 }],
      [{ role: 'user', content: 'hi', timestamp: 1 }],
    ),
    true,
  )
  assert.equal(
    hasNewSettledMessage(
      [{ role: 'user', content: 'hi', timestamp: 1 }],
      [{ role: 'user', content: 'hi', timestamp: 1 }],
    ),
    false,
  )
}

async function main(): Promise<void> {
  await testMidStreamFailurePreservesPartialAndSurfacesAppError()
  await testPreTokenFailureLeavesNoEmptyAssistantBubble()
  await testCappedHistoryMidStreamFailurePersistsPartialReply()
  await testCappedHistoryPreTokenFailureSkipsRedundantPersist()
  await testStopVsFailureRacePersistsPartialOutput()
  await testAlreadyFinishedCancelCommitsAndPersistsCompletedTurn()
  await testTaskStatusToneRendering()
  testColonAgentIdStreamKeyParsingAndConcurrentBubbles()
  console.log('PASS agent turn settlement & stream key parsing tests')
}

void main()
