import assert from 'node:assert/strict'
import fs, { readFileSync } from 'node:fs'
import path from 'node:path'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import {
  buildModelRequestMessages,
  createStopIntentLatch,
  formatInvocationStreamKey,
  hasNewSettledMessage,
  isCollaborationRunAlreadyFinished,
  parseStreamOperation,
  parseStreamOperationKey,
  persistedMessages,
  prepareRetryHistory,
  resolveAgentError,
  resolveSingleAgentToolStatus,
  resolveTaskStatusTone,
  restoreFailedDraftToStore,
  settleSingleAgentTurn,
  shouldShowDocumentOperationBadge,
  summarizeToolCalls,
  type TaskStatusTone,
} from '../src/lib/agent-turn-settlement'
import { t } from '../src/lib/i18n/translate'
import { summarizeSessionCacheKey } from '../src/lib/agent-session-cache'
import {
  MAX_MESSAGES_PER_AGENT,
  mergePreservedConversationMessages,
  resolveMessagesForConversationSave,
  useAgentStore,
} from '../src/stores/agent.store'
import type { AgentAttachment, ChatMessage } from '../src/types/agent'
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
  state.clearLastRetryableRequest()
  state.clearCollaborationEvents()
  for (const agentId of Object.keys(state.messages)) {
    state.clearMessages(agentId)
  }
  for (const agentId of Object.keys(state.drafts)) {
    state.setDraft(agentId, '')
  }
  for (const agentId of Object.keys(state.attachmentDrafts)) {
    state.clearDraftAttachments(agentId)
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

async function testMidStreamFailureAtMessageCapPersistsPartialAndPreservesOlderHistory(): Promise<void> {
  for (const initialCount of [MAX_MESSAGES_PER_AGENT - 1, MAX_MESSAGES_PER_AGENT]) {
    resetStore()
    const store = useAgentStore.getState()
    const agentId = 'writer'
    const conversationId = `conv-cap-${initialCount}`
    const runId = `run-cap-fail-${initialCount}`

    const initialMessages: ChatMessage[] = Array.from({ length: initialCount }, (_, i) => ({
      id: `hist-${initialCount}-${i}`,
      role: i % 2 === 0 ? 'user' : 'assistant',
      content: `history-${i}`,
      timestamp: 10_000 + i,
    }))
    let diskMessages: ConversationMessage[] = initialMessages.map((m) => ({
      role: m.role,
      content: m.content,
      timestamp: m.timestamp,
    }))
    const buildDiskRecord = (): ConversationRecord => ({
      summary: {
        id: conversationId,
        title: `Cap ${initialCount}`,
        source: 'native',
        createdAt: 10_000,
        updatedAt: 20_000,
        messageCount: diskMessages.length,
        importedMessageCount: 0,
        archived: false,
        sourceSize: 0,
        sourceModifiedAt: 0,
      },
      messages: diskMessages.map((m) => ({ ...m })),
    })

    store.loadConversation(agentId, buildDiskRecord())
    assert.equal((useAgentStore.getState().messages[agentId] || []).length, initialCount)

    const userMessage: ChatMessage = {
      id: `user-cap-${initialCount}`,
      role: 'user',
      content: `question-at-${initialCount}`,
      timestamp: 30_000,
    }
    const history = [...(useAgentStore.getState().messages[agentId] || []), userMessage]
    store.addMessage(agentId, userMessage)
    store.setIsRunning(true)
    store.setActiveRunId(runId)

    const persistConversation = async (cid: string, msgs: ChatMessage[]) => {
      const merged = await resolveMessagesForConversationSave(
        cid,
        persistedMessages(msgs),
        {
          isTruncated: (id) => useAgentStore.getState().isConversationTruncated(id),
          getConversation: async () => buildDiskRecord(),
        },
      )
      diskMessages = merged
      return merged
    }

    const initialPersist = persistConversation(conversationId, history)
    let failedPersistCalls = 0

    const outcome = await settleSingleAgentTurn({
      agentId,
      conversationId,
      runId,
      history,
      initialPersist,
      executeChat: async () => {
        useAgentStore.getState().appendAssistantStream(
          agentId,
          parseStreamOperationKey(`stream:${agentId}:tok-cap-${initialCount}:0`, runId),
          runId,
          `Partial reply at ${initialCount}`,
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
      persistConversation: async (cid, msgs) => {
        failedPersistCalls++
        return persistConversation(cid, msgs)
      },
      setTaskStatus: store.setTaskStatus,
      labels,
    })

    assert.equal(outcome.kind, 'failed')
    assert.equal(
      failedPersistCalls,
      1,
      `mid-stream failure at ${initialCount} messages must persist non-empty partial reply even when memory is capped at ${MAX_MESSAGES_PER_AGENT}`,
    )

    const memoryMessages = useAgentStore.getState().messages[agentId] || []
    assert.equal(memoryMessages.length, MAX_MESSAGES_PER_AGENT, 'in-memory cap must remain unchanged')
    assert.equal(memoryMessages[memoryMessages.length - 1]?.content, `Partial reply at ${initialCount}`)
    assert.equal(memoryMessages[memoryMessages.length - 1]?.streamingRunId, undefined)

    assert.equal(
      diskMessages.length,
      initialCount + 2,
      `on-disk conversation at ${initialCount} must preserve all older messages plus new user turn and partial reply`,
    )
    assert.equal(diskMessages[0]?.content, 'history-0', 'earliest trimmed history message must remain preserved on disk')
    assert.equal(diskMessages[diskMessages.length - 2]?.content, `question-at-${initialCount}`)
    assert.equal(diskMessages[diskMessages.length - 1]?.role, 'assistant')
    assert.equal(diskMessages[diskMessages.length - 1]?.content, `Partial reply at ${initialCount}`)
  }

  // Pre-token / whitespace-only failure at 200-message cap must NOT execute a redundant persist call
  for (const delta of [null, '   '] as const) {
    resetStore()
    const store = useAgentStore.getState()
    const agentId = 'writer'
    const conversationId = `conv-cap-empty-${delta === null ? 'none' : 'ws'}`
    const runId = `run-cap-empty-${delta === null ? 'none' : 'ws'}`
    store.loadConversation(agentId, {
      summary: {
        id: conversationId,
        title: 'Cap 200 Empty',
        source: 'native',
        createdAt: 10_000,
        updatedAt: 20_000,
        messageCount: MAX_MESSAGES_PER_AGENT,
        importedMessageCount: 0,
        archived: false,
        sourceSize: 0,
        sourceModifiedAt: 0,
      },
      messages: Array.from({ length: MAX_MESSAGES_PER_AGENT }, (_, i) => ({
        role: i % 2 === 0 ? 'user' : 'assistant',
        content: `history-${i}`,
        timestamp: 10_000 + i,
      })),
    })
    const userMessage: ChatMessage = {
      id: `user-empty-${runId}`,
      role: 'user',
      content: 'question without reply',
      timestamp: 30_000,
    }
    const history = [...(useAgentStore.getState().messages[agentId] || []), userMessage]
    store.addMessage(agentId, userMessage)
    store.setIsRunning(true)
    store.setActiveRunId(runId)

    let failedPersistCalls = 0
    const outcome = await settleSingleAgentTurn({
      agentId,
      conversationId,
      runId,
      history,
      initialPersist: Promise.resolve(),
      executeChat: async () => {
        if (delta !== null) {
          useAgentStore.getState().appendAssistantStream(
            agentId,
            parseStreamOperationKey(`stream:${agentId}:tok-ws:0`, runId),
            runId,
            delta,
          )
        }
        throw new Error('network down before first token')
      },
      isStopLatched: () => false,
      flushPendingStreamDeltas: () => {},
      completeAssistantStream: store.completeAssistantStream,
      settleStreamingMessages: store.settleStreamingMessages,
      getAgentMessages: (id) => useAgentStore.getState().messages[id] || [],
      persistConversation: async () => {
        failedPersistCalls++
      },
      setTaskStatus: store.setTaskStatus,
      labels,
    })

    assert.equal(outcome.kind, 'failed')
    assert.equal(
      failedPersistCalls,
      0,
      `pre-token failure at 200-message cap (delta=${JSON.stringify(delta)}) must not issue redundant persistConversation`,
    )
  }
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
      onRetry?: () => void
      onRestoreDraft?: () => void
      disabled?: boolean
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
  assert.match(retryableErrorHtml, /<span[^>]*data-testid="task-status-retryable"/)
  assert.doesNotMatch(retryableErrorHtml, /<button[^>]*data-testid="task-status-retryable"/)
  assert.doesNotMatch(retryableErrorHtml, /data-testid="task-status-restore-draft"/)
  assert.doesNotMatch(retryableErrorHtml, /text-emerald-500/)

  const interactiveRetryHtml = renderToStaticMarkup(
    React.createElement(TaskStatus, {
      status: 'Request failed: timed out',
      isRunning: false,
      tone: 'error',
      retryable: true,
      onRetry: () => {},
      onRestoreDraft: () => {},
    }),
  )
  assert.match(interactiveRetryHtml, /<button[^>]*type="button"[^>]*data-testid="task-status-retryable"/)
  assert.match(interactiveRetryHtml, /<button[^>]*type="button"[^>]*data-testid="task-status-restore-draft"/)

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

function testPersistedMessagesAndLoadConversationPreserveCacheMetadata(): void {
  resetStore()
  const store = useAgentStore.getState()
  const agentId = 'gemini-agent'
  const originalMessages: ChatMessage[] = [
    { id: 'u1', role: 'user', content: 'First prompt', timestamp: 1_700_000_000_001 },
    {
      id: 'a1',
      role: 'assistant',
      content: 'First reply (zero-hit miss)',
      timestamp: 1_700_000_000_002,
      providerId: 'google',
      model: 'gemini-2.5-pro',
      cacheUsage: {
        measured: true,
        requests: 1,
        promptTokens: 10_000,
        cacheReadTokens: 0,
        cacheMissTokens: 10_000,
        cacheWriteTokens: 0,
        completionTokens: 200,
        reasoningTokens: 0,
        totalTokens: 10_200,
        hitRate: 0,
      },
    },
    { id: 'u2', role: 'user', content: 'Second prompt', timestamp: 1_700_000_000_003 },
    {
      id: 'a2',
      role: 'assistant',
      content: 'Second reply (cached)',
      timestamp: 1_700_000_000_004,
      providerId: 'google',
      model: 'gemini-2.5-pro',
      cacheUsage: {
        measured: true,
        requests: 1,
        promptTokens: 12_000,
        cacheReadTokens: 9_500,
        cacheMissTokens: 2_500,
        cacheWriteTokens: 0,
        completionTokens: 250,
        reasoningTokens: 0,
        totalTokens: 12_250,
        hitRate: 9_500 / 12_000,
      },
    },
  ]

  const scope = { providerId: 'google', model: 'gemini-2.5-pro' }
  const keyBefore = summarizeSessionCacheKey(originalMessages, scope)
  assert.equal(keyBefore, '9500|0|12500|2')

  const saved = persistedMessages(originalMessages)
  assert.equal(saved.length, 4)
  assert.equal(saved[1].providerId, 'google')
  assert.equal(saved[1].model, 'gemini-2.5-pro')
  assert.deepEqual(saved[1].cacheUsage, originalMessages[1].cacheUsage)
  assert.equal(saved[3].providerId, 'google')
  assert.equal(saved[3].model, 'gemini-2.5-pro')
  assert.deepEqual(saved[3].cacheUsage, originalMessages[3].cacheUsage)

  store.loadConversation(agentId, {
    summary: {
      id: 'conv-gemini-roundtrip',
      title: 'Gemini cache roundtrip',
      source: 'native',
      createdAt: 1_700_000_000_000,
      updatedAt: 1_700_000_000_004,
      messageCount: saved.length,
      importedMessageCount: 0,
      archived: false,
      sourceSize: 0,
      sourceModifiedAt: 0,
    },
    messages: saved,
  })

  const reloaded = useAgentStore.getState().messages[agentId] || []
  assert.equal(reloaded.length, 4)
  assert.equal(reloaded[1].providerId, 'google')
  assert.equal(reloaded[1].model, 'gemini-2.5-pro')
  assert.deepEqual(reloaded[1].cacheUsage, originalMessages[1].cacheUsage)
  assert.equal(summarizeSessionCacheKey(reloaded, scope), keyBefore)

  // Legacy conversation without cacheUsage, providerId, model loads cleanly
  store.loadConversation(agentId, {
    summary: {
      id: 'conv-legacy',
      title: 'Legacy',
      source: 'native',
      createdAt: 1_700_000_000_000,
      updatedAt: 1_700_000_000_001,
      messageCount: 1,
      importedMessageCount: 0,
      archived: false,
      sourceSize: 0,
      sourceModifiedAt: 0,
    },
    messages: [{ role: 'assistant', content: 'Old message', timestamp: 1_700_000_000_001 }],
  })
  const legacyLoaded = useAgentStore.getState().messages[agentId] || []
  assert.equal(legacyLoaded.length, 1)
  assert.equal(legacyLoaded[0].cacheUsage, undefined)
  assert.equal(legacyLoaded[0].providerId, undefined)
  assert.equal(legacyLoaded[0].model, undefined)
  assert.equal(summarizeSessionCacheKey(legacyLoaded, scope), '')
}

async function testRetryableRecoveryAuditFixesAndHasNewSettledMessage(): Promise<void> {
  // #500: hasNewSettledMessage handles capped tail replacement and unchanged user tail.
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
      [{ role: 'user', content: 'hi', timestamp: 1 }],
      [{ role: 'user', content: 'hi', timestamp: 1 }],
    ),
    false,
  )

  // #672 Audit Fix 1: prepareRetryHistory strips trailing non-empty partial assistant message.
  resetStore()
  const store = useAgentStore.getState()
  const agentId = 'writer'
  const convId = store.ensureConversationId(agentId)
  const attachment: AgentAttachment = { path: '/tmp/doc.docx', grantId: 'g1', name: 'doc.docx', source: 'picker' }
  const userMsg: ChatMessage = { id: 'u-retry', role: 'user', content: 'Original prompt', attachments: [attachment], timestamp: 1 }
  const partialAssistant: ChatMessage = { id: 'a-partial', role: 'assistant', content: 'Half-written partial...', timestamp: 2 }
  store.addMessage(agentId, userMsg)
  store.addMessage(agentId, partialAssistant)
  const prepared = prepareRetryHistory(useAgentStore.getState().messages[agentId] || [], userMsg.id!)
  assert.equal(prepared.reused, true)
  assert.equal(prepared.removedCount, 1)
  assert.equal(prepared.history.length, 1)
  assert.equal(prepared.history[0].role, 'user')

  // #672 Audit Fix 2: restoreFailedDraftToStore + markRetryableDraftRestored + edited retry override + draft clear.
  store.setTaskStatus('Request failed: timeout', 'error', { retryable: true })
  store.setLastRetryableRequest({
    kind: 'single', agentId, conversationId: convId, userMessageId: userMsg.id!, content: 'Original prompt', attachments: [attachment],
  })
  restoreFailedDraftToStore(useAgentStore.getState(), agentId, 'Original prompt', [attachment])
  store.markRetryableDraftRestored()
  const retryReq = useAgentStore.getState().lastRetryableRequest
  assert.equal(retryReq?.kind, 'single')
  assert.equal(retryReq?.kind === 'single' ? retryReq.draftRestored : false, true)
  const edited = prepareRetryHistory(useAgentStore.getState().messages[agentId] || [], userMsg.id!, { content: 'Edited prompt', attachments: [attachment] })
  assert.equal(edited.history.length, 1)
  assert.equal(edited.history[0].content, 'Edited prompt')
  store.replaceAgentMessages(agentId, edited.history)
  assert.equal((useAgentStore.getState().messages[agentId] || []).length, 1)
  assert.equal((useAgentStore.getState().messages[agentId] || [])[0].content, 'Edited prompt')

  // Cleanup triggers & collaboration sidebar mount checks.
  store.setTaskStatus('Fatal error', 'error', { retryable: false })
  assert.equal(useAgentStore.getState().lastRetryableRequest, null)
  store.setTaskStatus('Collab failed', 'error', { retryable: true })
  store.setLastRetryableRequest({ kind: 'collaboration', task: 'Review', agentIds: ['writer', 'reviewer'], rootAgentId: 'writer', mode: 'directed' })
  store.clearMessages(agentId)
  assert.equal(useAgentStore.getState().lastRetryableRequest?.kind, 'collaboration')
  store.setTaskStatus('')
  assert.equal(useAgentStore.getState().lastRetryableRequest, null)

  const sidebarSrc = readFileSync(path.resolve(process.cwd(), 'src/components/agent/AgentSidebar.tsx'), 'utf8')
  const collabBranchStart = sidebarSrc.indexOf('{collaborationMode ? (')
  const collabBranchEnd = sidebarSrc.indexOf(') : (', collabBranchStart)
  const collabBranch = sidebarSrc.slice(collabBranchStart, collabBranchEnd)
  assert.match(collabBranch, /<TaskStatus\b/)
  assert.match(collabBranch, /onRetry=\{canRetryCollaboration \? handleRetryCollaboration : undefined\}/)
  assert.match(sidebarSrc, /markRetryableDraftRestored\(\)/)
  assert.match(sidebarSrc, /clearDraftOnStart:\s*true/)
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

async function testResolvedChatWithStopLatchedPreservesAuthoritativeResultAndUsage(): Promise<void> {
  resetStore()
  const store = useAgentStore.getState()
  const stopLatch = createStopIntentLatch()
  const agentId = 'writer'
  const runId = 'run-stop-latched-resolved'
  store.addMessage(agentId, {
    id: 'user-stop-latched-resolved',
    role: 'user',
    content: 'Apply edits and summarize',
    timestamp: 3_600,
  })
  store.setIsRunning(true)
  store.setActiveRunId(runId)
  store.setTaskStatus(t('agentUi.processing'), 'running')

  const persistedSnapshots: ConversationMessage[][] = []
  const history = [...(useAgentStore.getState().messages[agentId] || [])]
  let completeAssistantStreamCalls = 0
  const expectedCacheUsage = {
    measured: true,
    requests: 2,
    promptTokens: 4_000,
    cacheReadTokens: 3_000,
    cacheMissTokens: 1_000,
    cacheWriteTokens: 0,
    completionTokens: 150,
    reasoningTokens: 0,
    totalTokens: 4_150,
    hitRate: 0.75,
  }

  const outcome = await settleSingleAgentTurn({
    agentId,
    conversationId: 'conv-stop-latched-resolved',
    runId,
    history,
    initialPersist: Promise.resolve(),
    executeChat: async () => {
      useAgentStore.getState().appendAssistantStream(
        agentId,
        parseStreamOperationKey(`stream:${agentId}:tok-race:0`, runId),
        runId,
        'Partial streamed prefix...',
      )
      // User clicks Stop during backend drain; cancel does NOT mark alreadyFinished.
      stopLatch.latch(runId)
      store.setIsStopping(true)
      return {
        response: 'Complete authoritative answer after edits',
        toolCalls: [
          { tool: 'replace_text', args: {}, result: { success: true } },
          { tool: 'format_text', args: {}, result: { success: true } },
        ],
        cacheUsage: expectedCacheUsage,
        providerId: 'openai',
        model: 'gpt-4o',
      }
    },
    isStopLatched: () => stopLatch.isLatched(runId) || useAgentStore.getState().isStopping,
    isCancelAlreadyFinished: () => stopLatch.isAlreadyFinished(runId),
    awaitPendingCancel: async () => {
      // Simulate agents_cancel returning { success: true, alreadyFinished: undefined }.
    },
    flushPendingStreamDeltas: () => {},
    completeAssistantStream: (id, key, message) => {
      completeAssistantStreamCalls++
      store.completeAssistantStream(id, key, message)
    },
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

  assert.equal(outcome.kind, 'succeeded', 'resolved executeChat must not be downgraded to stopped when stopLatch is set')
  assert.equal(outcome.toolCalls, 2)
  assert.equal(completeAssistantStreamCalls, 1, 'completeAssistantStream must be called to commit the authoritative final reply')

  const messages = useAgentStore.getState().messages[agentId] || []
  assert.equal(messages.length, 2)
  assert.equal(messages[1].content, 'Complete authoritative answer after edits')
  assert.deepEqual(messages[1].cacheUsage, expectedCacheUsage)
  assert.equal(messages[1].providerId, 'openai')
  assert.equal(messages[1].model, 'gpt-4o')
  assert.equal(messages[1].streamingRunId, undefined)

  assert.equal(persistedSnapshots.length, 1)
  assert.deepEqual(
    persistedSnapshots[0].map((m) => [m.role, m.content]),
    [
      ['user', 'Apply edits and summarize'],
      ['assistant', 'Complete authoritative answer after edits'],
    ],
  )
  assert.deepEqual(persistedSnapshots[0][1].cacheUsage, expectedCacheUsage)
  assert.equal(persistedSnapshots[0][1].providerId, 'openai')
  assert.equal(persistedSnapshots[0][1].model, 'gpt-4o')

  const state = useAgentStore.getState()
  assert.equal(state.taskStatus, labels.documentOperationsCompleted(2))
  assert.equal(state.taskStatusTone, 'success')

  // Multi-agent alreadyFinished determination matches single-agent semantics and
  // avoids appending a spurious run-cancelled event when run-complete already arrived.
  assert.equal(
    isCollaborationRunAlreadyFinished({ runId: 'collab-1', cancelAlreadyFinished: true, events: [] }),
    true,
  )
  assert.equal(
    isCollaborationRunAlreadyFinished({
      runId: 'collab-1',
      cancelAlreadyFinished: false,
      events: [{ runId: 'collab-1', type: 'run-complete' }],
    }),
    true,
  )
  assert.equal(
    isCollaborationRunAlreadyFinished({
      runId: 'collab-1',
      cancelAlreadyFinished: false,
      events: [{ runId: 'collab-1', type: 'run-cancelled' }],
    }),
    false,
  )
  assert.equal(
    isCollaborationRunAlreadyFinished({
      runId: 'collab-1',
      cancelAlreadyFinished: true,
      events: [{ runId: 'collab-1', type: 'run-cancelled' }],
    }),
    false,
  )
  assert.equal(
    isCollaborationRunAlreadyFinished({
      runId: 'collab-1',
      cancelAlreadyFinished: false,
      events: [{ runId: 'other-run', type: 'run-complete' }],
    }),
    false,
  )
}

async function testIncompleteOutcomeAndModelRequestHistoryFiltering(): Promise<void> {
  resetStore()
  const store = useAgentStore.getState()
  const agentId = 'writer'
  const failedRunId = 'run-timeout-incomplete'

  store.addMessage(agentId, {
    id: 'u-timeout-1',
    role: 'user',
    content: 'Draft executive summary',
    timestamp: 10_000,
  })
  store.setIsRunning(true)
  store.setActiveRunId(failedRunId)

  const initialHistory = [...(useAgentStore.getState().messages[agentId] || [])]
  const outcome = await settleSingleAgentTurn({
    agentId,
    conversationId: 'conv-timeout-incomplete',
    runId: failedRunId,
    history: initialHistory,
    initialPersist: Promise.resolve(),
    executeChat: async () => {
      useAgentStore.getState().appendAssistantStream(
        agentId,
        parseStreamOperationKey(`stream:${agentId}:tok-timeout:0`, failedRunId),
        failedRunId,
        'Half-finished sentence that cut off mid-',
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
    persistConversation: async () => {},
    setTaskStatus: store.setTaskStatus,
    labels,
  })

  assert.equal(outcome.kind, 'failed')
  const afterFailure = useAgentStore.getState().messages[agentId] || []
  assert.equal(afterFailure.length, 2)
  assert.equal(afterFailure[1].role, 'assistant')
  assert.equal(afterFailure[1].content, 'Half-finished sentence that cut off mid-')
  assert.equal(afterFailure[1].streamingRunId, undefined)
  assert.equal(afterFailure[1].incomplete, 'error')

  // Next user turn must NOT send the failed partial assistant fragment back to the model.
  const nextUserMessage: ChatMessage = {
    id: 'u-timeout-2',
    role: 'user',
    content: 'Please try again concisely',
    timestamp: 11_000,
  }
  const nextHistory = [...afterFailure, nextUserMessage]
  const modelMessages = buildModelRequestMessages(nextHistory)
  assert.deepEqual(
    modelMessages.map((m) => [m.role, m.content]),
    [
      ['user', 'Draft executive summary'],
      ['user', 'Please try again concisely'],
    ],
  )

  // Cancelled stream receives `incomplete: 'cancelled'`, and completed stream clears `incomplete`.
  const cancelRunId = 'run-cancel-incomplete'
  store.setActiveRunId(cancelRunId, 'single')
  store.appendAssistantStream(agentId, cancelRunId, cancelRunId, 'Stopped partial answer')
  store.settleStreamingMessages(cancelRunId, 'cancelled')
  const afterCancel = useAgentStore.getState().messages[agentId] || []
  const cancelledMsg = afterCancel[afterCancel.length - 1]
  assert.equal(cancelledMsg.content, 'Stopped partial answer')
  assert.equal(cancelledMsg.incomplete, 'cancelled')

  const completeRunId = 'run-complete-clear'
  store.setActiveRunId(completeRunId, 'single')
  store.appendAssistantStream(agentId, completeRunId, completeRunId, 'Working...')
  store.completeAssistantStream(agentId, completeRunId, {
    role: 'assistant',
    content: 'Completed reply',
  })
  const afterComplete = useAgentStore.getState().messages[agentId] || []
  const completedMsg = afterComplete[afterComplete.length - 1]
  assert.equal(completedMsg.content, 'Completed reply')
  assert.equal(completedMsg.incomplete, undefined)

  // In-flight streaming placeholders and error-incomplete replies are filtered; normal & cancelled replies remain.
  const activeRunId = 'run-in-flight'
  store.setActiveRunId(activeRunId, 'single')
  store.appendAssistantStream(agentId, activeRunId, activeRunId, 'Streaming now...')
  const filtered = buildModelRequestMessages(useAgentStore.getState().messages[agentId] || [])
  assert.deepEqual(
    filtered.map((m) => [m.role, m.content, m.incomplete]),
    [
      ['user', 'Draft executive summary', undefined],
      ['assistant', 'Stopped partial answer', 'cancelled'],
      ['assistant', 'Completed reply', undefined],
    ],
  )

  // UI layer renders a lightweight incomplete/interrupted indicator for incomplete messages only.
  const { createRequire } = await import('node:module')
  const nodeRequire = createRequire(import.meta.url)
  const previousSvg = nodeRequire.extensions['.svg']
  nodeRequire.extensions['.svg'] = (mod, filename) => {
    mod.exports = filename
  }
  try {
    const messageListModulePath = '../src/components/agent/AgentMessageList.tsx'
    const { AgentMessageList } = (await import(messageListModulePath)) as {
      AgentMessageList: React.ComponentType<{
        agentId?: string | null
        messages: ChatMessage[]
        agentName: string
        agentColor: string
      }>
    }
    const errorHtml = renderToStaticMarkup(
      React.createElement(AgentMessageList, {
        agentId,
        agentName: 'Writer',
        agentColor: '#3b82f6',
        messages: [afterFailure[1]],
      }),
    )
    assert.match(errorHtml, /data-testid="agent-message-incomplete"/)
    assert.match(errorHtml, /data-incomplete-reason="error"/)

    const cancelledHtml = renderToStaticMarkup(
      React.createElement(AgentMessageList, {
        agentId,
        agentName: 'Writer',
        agentColor: '#3b82f6',
        messages: [cancelledMsg],
      }),
    )
    assert.match(cancelledHtml, /data-testid="agent-message-incomplete"/)
    assert.match(cancelledHtml, /data-incomplete-reason="cancelled"/)

    const completedHtml = renderToStaticMarkup(
      React.createElement(AgentMessageList, {
        agentId,
        agentName: 'Writer',
        agentColor: '#3b82f6',
        messages: [completedMsg],
      }),
    )
    assert.doesNotMatch(completedHtml, /data-testid="agent-message-incomplete"/)
  } finally {
    if (previousSvg) {
      nodeRequire.extensions['.svg'] = previousSvg
    } else {
      delete nodeRequire.extensions['.svg']
    }
  }

  const sidebarSrc = readFileSync(path.resolve(process.cwd(), 'src/components/agent/AgentSidebar.tsx'), 'utf8')
  assert.match(sidebarSrc, /messages:\s*buildModelRequestMessages\(history\)/)
}

async function testIncompletePersistenceRoundtripReloadAndRetryPrePersist(): Promise<void> {
  resetStore()
  const store = useAgentStore.getState()
  const agentId = 'writer'
  const conversationId = 'conv-incomplete-roundtrip'

  // 1. Produce error-incomplete, cancelled-incomplete, and normal assistant messages.
  store.addMessage(agentId, {
    id: 'u-rt-1',
    role: 'user',
    content: 'Write opening paragraph',
    timestamp: 20_000,
  })
  const errRunId = 'run-rt-error'
  store.setActiveRunId(errRunId, 'single')
  store.appendAssistantStream(agentId, errRunId, errRunId, 'Truncated failed output')
  store.settleStreamingMessages(errRunId, 'error')

  const cancelRunId = 'run-rt-cancel'
  store.setActiveRunId(cancelRunId, 'single')
  store.appendAssistantStream(agentId, cancelRunId, cancelRunId, 'Stopped partial output')
  store.settleStreamingMessages(cancelRunId, 'cancelled')

  const okRunId = 'run-rt-ok'
  store.setActiveRunId(okRunId, 'single')
  store.appendAssistantStream(agentId, okRunId, okRunId, 'Working...')
  store.completeAssistantStream(agentId, okRunId, {
    role: 'assistant',
    content: 'Completed valid output',
  })

  const inMemory = useAgentStore.getState().messages[agentId] || []
  const savedMessages = persistedMessages(inMemory)
  assert.equal(savedMessages.length, 4)
  assert.equal(savedMessages[0].incomplete, undefined)
  assert.equal(savedMessages[1].incomplete, 'error')
  assert.equal(savedMessages[2].incomplete, 'cancelled')
  assert.equal(savedMessages[3].incomplete, undefined)

  // Simulate JSON roundtrip + loadConversation reload.
  const roundtrippedMessages = JSON.parse(JSON.stringify(savedMessages)) as ConversationMessage[]
  store.clearMessages(agentId)
  store.loadConversation(agentId, {
    summary: {
      id: conversationId,
      title: 'Incomplete roundtrip',
      source: 'native',
      createdAt: 20_000,
      updatedAt: 20_100,
      messageCount: roundtrippedMessages.length,
      importedMessageCount: 0,
      archived: false,
      sourceSize: 0,
      sourceModifiedAt: 0,
    },
    messages: roundtrippedMessages,
  })

  const reloaded = useAgentStore.getState().messages[agentId] || []
  assert.equal(reloaded.length, 4)
  assert.equal(reloaded[0].incomplete, undefined)
  assert.equal(reloaded[1].incomplete, 'error')
  assert.equal(reloaded[2].incomplete, 'cancelled')
  assert.equal(reloaded[3].incomplete, undefined)

  // After reload, buildModelRequestMessages still filters only `error` incomplete assistant messages.
  const followUpUser: ChatMessage = {
    id: 'u-rt-2',
    role: 'user',
    content: 'Continue from valid context',
    timestamp: 21_000,
  }
  const requestMessages = buildModelRequestMessages([...reloaded, followUpUser])
  assert.deepEqual(
    requestMessages.map((m) => [m.role, m.content, m.incomplete]),
    [
      ['user', 'Write opening paragraph', undefined],
      ['assistant', 'Stopped partial output', 'cancelled'],
      ['assistant', 'Completed valid output', undefined],
      ['user', 'Continue from valid context', undefined],
    ],
  )

  // After reload, AgentMessageList still renders the incomplete badges for error & cancelled only.
  const { createRequire } = await import('node:module')
  const nodeRequire = createRequire(import.meta.url)
  const previousSvg = nodeRequire.extensions['.svg']
  nodeRequire.extensions['.svg'] = (mod, filename) => {
    mod.exports = filename
  }
  try {
    const messageListModulePath = '../src/components/agent/AgentMessageList.tsx'
    const { AgentMessageList } = (await import(messageListModulePath)) as {
      AgentMessageList: React.ComponentType<{
        agentId?: string | null
        messages: ChatMessage[]
        agentName: string
        agentColor: string
      }>
    }
    const reloadedErrorHtml = renderToStaticMarkup(
      React.createElement(AgentMessageList, {
        agentId,
        agentName: 'Writer',
        agentColor: '#3b82f6',
        messages: [reloaded[1]],
      }),
    )
    assert.match(reloadedErrorHtml, /data-testid="agent-message-incomplete"/)
    assert.match(reloadedErrorHtml, /data-incomplete-reason="error"/)

    const reloadedCancelledHtml = renderToStaticMarkup(
      React.createElement(AgentMessageList, {
        agentId,
        agentName: 'Writer',
        agentColor: '#3b82f6',
        messages: [reloaded[2]],
      }),
    )
    assert.match(reloadedCancelledHtml, /data-testid="agent-message-incomplete"/)
    assert.match(reloadedCancelledHtml, /data-incomplete-reason="cancelled"/)

    const reloadedNormalHtml = renderToStaticMarkup(
      React.createElement(AgentMessageList, {
        agentId,
        agentName: 'Writer',
        agentColor: '#3b82f6',
        messages: [reloaded[3]],
      }),
    )
    assert.doesNotMatch(reloadedNormalHtml, /data-testid="agent-message-incomplete"/)
  } finally {
    if (previousSvg) {
      nodeRequire.extensions['.svg'] = previousSvg
    } else {
      delete nodeRequire.extensions['.svg']
    }
  }

  // 2. Truncation merge must not treat same-content messages with different `incomplete` states as identical.
  const merged = mergePreservedConversationMessages(
    [{ role: 'assistant', content: 'Same text', timestamp: 100, incomplete: 'error' }],
    [{ role: 'assistant', content: 'Same text', timestamp: 100 }],
  )
  assert.equal(merged.length, 2)
  assert.equal(merged[0].incomplete, 'error')
  assert.equal(merged[1].incomplete, undefined)

  // 3. Unedited retry (`reuseResult.removedCount > 0 && !overrideChanged`) pre-persists stripped history
  // before running chat so a pre-token 503 error does not resurrect the old failed fragment on reload.
  const sidebarSrc = readFileSync(path.resolve(process.cwd(), 'src/components/agent/AgentSidebar.tsx'), 'utf8')
  assert.match(
    sidebarSrc,
    /initialPersist\s*=\s*\(overrideChanged\s*\|\|\s*reuseResult\.removedCount\s*>\s*0\)\s*\?\s*persistConversation\(conversationId,\s*history\)/,
  )

  resetStore()
  const retryStore = useAgentStore.getState()
  const retryConvId = 'conv-unedited-retry-503'
  let diskSnapshot: ConversationMessage[] = []
  const fakePersist = async (_id: string, msgs: ChatMessage[]) => {
    diskSnapshot = persistedMessages(msgs)
  }

  retryStore.addMessage(agentId, {
    id: 'u-retry-503',
    role: 'user',
    content: 'Summarize Q4 metrics',
    timestamp: 30_000,
  })
  const firstRunId = 'run-first-partial-error'
  retryStore.setActiveRunId(firstRunId, 'single')
  retryStore.appendAssistantStream(agentId, firstRunId, firstRunId, 'Old broken partial')
  retryStore.settleStreamingMessages(firstRunId, 'error')
  await fakePersist(retryConvId, useAgentStore.getState().messages[agentId] || [])
  assert.equal(diskSnapshot.length, 2)
  assert.equal(diskSnapshot[1].incomplete, 'error')

  // Unedited retry removes the trailing failed assistant bubble.
  const beforeRetry = useAgentStore.getState().messages[agentId] || []
  const overrideChanged = false
  const reuseResult = prepareRetryHistory(beforeRetry, 'u-retry-503', undefined)
  assert.equal(reuseResult.reused, true)
  assert.equal(reuseResult.removedCount, 1)
  assert.equal(reuseResult.history.length, 1)

  retryStore.replaceAgentMessages(agentId, reuseResult.history)
  const initialPersist = (overrideChanged || reuseResult.removedCount > 0)
    ? fakePersist(retryConvId, reuseResult.history)
    : Promise.resolve()

  const retryRunId = 'run-retry-503-pre-token'
  retryStore.setIsRunning(true)
  retryStore.setActiveRunId(retryRunId, 'single')
  const retryOutcome = await settleSingleAgentTurn({
    agentId,
    conversationId: retryConvId,
    runId: retryRunId,
    history: reuseResult.history,
    initialPersist,
    executeChat: async () => {
      throw new Error(JSON.stringify({
        code: 'provider-unavailable',
        messageKey: 'errors.provider-unavailable',
        message: 'HTTP 503 Service Unavailable',
        retryable: true,
      }))
    },
    isStopLatched: () => false,
    flushPendingStreamDeltas: () => {},
    completeAssistantStream: retryStore.completeAssistantStream,
    settleStreamingMessages: retryStore.settleStreamingMessages,
    getAgentMessages: (id) => useAgentStore.getState().messages[id] || [],
    persistConversation: fakePersist,
    setTaskStatus: retryStore.setTaskStatus,
    labels,
  })
  assert.equal(retryOutcome.kind, 'failed')

  const memoryAfter503 = useAgentStore.getState().messages[agentId] || []
  assert.equal(memoryAfter503.length, 1)
  assert.equal(diskSnapshot.length, 1)
  assert.deepEqual(
    diskSnapshot.map((m) => [m.role, m.content]),
    [['user', 'Summarize Q4 metrics']],
  )
}

async function main(): Promise<void> {
  await testMidStreamFailurePreservesPartialAndSurfacesAppError()
  await testPreTokenFailureLeavesNoEmptyAssistantBubble()
  await testMidStreamFailureAtMessageCapPersistsPartialAndPreservesOlderHistory()
  await testStopVsFailureRacePersistsPartialOutput()
  await testAlreadyFinishedCancelCommitsAndPersistsCompletedTurn()
  await testTaskStatusToneRendering()
  testColonAgentIdStreamKeyParsingAndConcurrentBubbles()
  testPersistedMessagesAndLoadConversationPreserveCacheMetadata()
  await testRetryableRecoveryAuditFixesAndHasNewSettledMessage()
  await testMultiRoundStreamingIsolationToolCallsAndBadge()
  await testCancelAndFailureSanitizeDirtyToolFences()
  testSingleAgentToolStatusResolution()
  await testResolvedChatWithStopLatchedPreservesAuthoritativeResultAndUsage()
  await testIncompleteOutcomeAndModelRequestHistoryFiltering()
  await testIncompletePersistenceRoundtripReloadAndRetryPrePersist()
  console.log('PASS agent turn settlement & stream key parsing tests')
}

void main()
