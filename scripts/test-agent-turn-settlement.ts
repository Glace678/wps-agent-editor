import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import {
  createStopIntentLatch,
  formatInvocationStreamKey,
  parseStreamOperationKey,
  persistedMessages,
  prepareRetryHistory,
  resolveAgentError,
  resolveTaskStatusTone,
  restoreFailedDraftToStore,
  settleSingleAgentTurn,
  type TaskStatusTone,
} from '../src/lib/agent-turn-settlement'
import { t } from '../src/lib/i18n/translate'
import { useAgentStore } from '../src/stores/agent.store'
import type { AgentAttachment, ChatMessage } from '../src/types/agent'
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
  assert.match(interactiveRetryHtml, /aria-label=/)

  const disabledRetryHtml = renderToStaticMarkup(
    React.createElement(TaskStatus, {
      status: 'Request failed: timed out',
      isRunning: false,
      tone: 'error',
      retryable: true,
      disabled: true,
      onRetry: () => {},
      onRestoreDraft: () => {},
    }),
  )
  assert.match(disabledRetryHtml, /<button[^>]*disabled=""[^>]*data-testid="task-status-retryable"/)
  assert.match(disabledRetryHtml, /<button[^>]*disabled=""[^>]*data-testid="task-status-restore-draft"/)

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

async function testRetryableSnapshotRetryWithoutDuplicateAndDraftRestore(): Promise<void> {
  resetStore()
  const store = useAgentStore.getState()
  const agentId = 'writer'
  const conversationId = store.ensureConversationId(agentId)
  const attachments: AgentAttachment[] = [
    {
      path: '/tmp/wae-fixture-brief.docx',
      grantId: 'grant-brief-1',
      name: 'wae-fixture-brief.docx',
      source: 'picker',
    },
  ]
  const content = 'Summarize Q4 revenue trends and highlight risks.'
  const userMessage: ChatMessage = {
    id: 'user-retry-1',
    role: 'user',
    content,
    attachments,
    timestamp: 4_000,
  }
  store.addMessage(agentId, userMessage)
  // Simulate AgentChat clearing composer draft & attachments synchronously on send.
  store.setDraft(agentId, '')
  store.clearDraftAttachments(agentId)

  const runId1 = 'run-retry-fail-1'
  store.setIsRunning(true)
  store.setActiveRunId(runId1)
  store.setTaskStatus(t('agentUi.processing'), 'running')

  const initialHistory = [...(useAgentStore.getState().messages[agentId] || [])]
  const failedOutcome = await settleSingleAgentTurn({
    agentId,
    conversationId,
    runId: runId1,
    history: initialHistory,
    initialPersist: Promise.resolve(),
    executeChat: async () => {
      throw new Error(JSON.stringify({
        code: 'provider-timeout',
        messageKey: 'errors.provider-timeout',
        message: '429 Too Many Requests',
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
  store.setIsRunning(false)
  store.setActiveRunId(null)

  assert.equal(failedOutcome.kind, 'failed')
  assert.equal(failedOutcome.retryable, true)
  store.setLastRetryableRequest({
    kind: 'single',
    agentId,
    conversationId,
    userMessageId: userMessage.id!,
    content,
    attachments: [...attachments],
  })

  const snapshot = useAgentStore.getState().lastRetryableRequest
  assert.ok(snapshot && snapshot.kind === 'single', 'retryable failure must store single-agent snapshot')
  assert.equal(snapshot.content, content)
  assert.equal(snapshot.userMessageId, userMessage.id)
  assert.deepEqual(snapshot.attachments, attachments)

  // Restore draft when composer is empty.
  restoreFailedDraftToStore(useAgentStore.getState(), snapshot.agentId, snapshot.content, snapshot.attachments)
  assert.equal(useAgentStore.getState().drafts[agentId], content)
  assert.deepEqual(useAgentStore.getState().attachmentDrafts[agentId], attachments)

  // Controlled restore when user already typed new text must not overwrite user input.
  store.setDraft(agentId, 'Add executive summary first.')
  store.clearDraftAttachments(agentId)
  restoreFailedDraftToStore(useAgentStore.getState(), snapshot.agentId, snapshot.content, snapshot.attachments)
  assert.equal(
    useAgentStore.getState().drafts[agentId],
    `Add executive summary first.\n\n${content}`,
  )
  assert.deepEqual(useAgentStore.getState().attachmentDrafts[agentId], attachments)

  // Inject a lingering empty/streaming placeholder after the user message to verify cleanup on retry.
  const currentWithPlaceholder: ChatMessage[] = [
    ...(useAgentStore.getState().messages[agentId] || []),
    {
      id: 'stale-stream-placeholder',
      role: 'assistant',
      content: '   ',
      streamingRunId: 'stale-key',
      streamingOwnerRunId: runId1,
    },
  ]
  const prepared = prepareRetryHistory(currentWithPlaceholder, snapshot.userMessageId)
  assert.equal(prepared.reused, true)
  assert.equal(prepared.userMessageId, userMessage.id)
  assert.equal(prepared.history.length, 1, 'lingering empty streaming placeholder must be stripped')
  assert.equal(prepared.history[0].role, 'user')

  // Execute retry turn without calling addMessage again.
  const runId2 = 'run-retry-succeed-2'
  store.setIsRunning(true)
  store.setActiveRunId(runId2)
  store.setTaskStatus(t('agentUi.processing'), 'running')
  assert.equal(useAgentStore.getState().lastRetryableRequest, null, 'starting retry must clear previous snapshot')

  const persistedSnapshots: ConversationMessage[][] = []
  const retryOutcome = await settleSingleAgentTurn({
    agentId,
    conversationId,
    runId: runId2,
    history: prepared.history,
    initialPersist: Promise.resolve(),
    executeChat: async () => ({
      response: 'Q4 revenue rose 18% YoY.',
      toolCalls: [],
    }),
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
  store.setIsRunning(false)
  store.setActiveRunId(null)

  assert.equal(retryOutcome.kind, 'succeeded')
  const finalMessages = useAgentStore.getState().messages[agentId] || []
  const userCount = finalMessages.filter((m) => m.role === 'user').length
  assert.equal(userCount, 1, 'retry must not create duplicate user messages in memory')
  assert.equal(persistedSnapshots.length, 1)
  assert.equal(
    persistedSnapshots[0].filter((m) => m.role === 'user').length,
    1,
    'retry must not create duplicate user messages in persisted history',
  )
}

function testRetryableSnapshotCleanupTriggers(): void {
  resetStore()
  const store = useAgentStore.getState()
  const agentId = 'writer'
  const convId = store.ensureConversationId(agentId)

  const seedSnapshot = () => {
    store.setTaskStatus('Request failed: timed out', 'error', { retryable: true })
    store.setLastRetryableRequest({
      kind: 'single',
      agentId,
      conversationId: convId,
      userMessageId: 'u-cleanup-1',
      content: 'Retry me',
      attachments: [],
    })
    assert.ok(useAgentStore.getState().lastRetryableRequest !== null)
  }

  // 1. Non-retryable error clears lastRetryableRequest
  seedSnapshot()
  store.setTaskStatus('Request failed: invalid path', 'error', { retryable: false })
  assert.equal(useAgentStore.getState().lastRetryableRequest, null)

  // 2. clearMessages for target agent clears lastRetryableRequest
  seedSnapshot()
  store.clearMessages(agentId)
  assert.equal(useAgentStore.getState().lastRetryableRequest, null)

  // 3. loadConversation for target agent clears lastRetryableRequest
  seedSnapshot()
  store.loadConversation(agentId, {
    summary: {
      id: 'conv-other',
      title: 'Other conversation',
      source: 'native',
      createdAt: 1_000,
      updatedAt: Date.now(),
      messageCount: 1,
      importedMessageCount: 0,
      archived: false,
      sourceSize: 0,
      sourceModifiedAt: 0,
    },
    messages: [{ role: 'user', content: 'Old message', timestamp: 1_000 }],
  })
  assert.equal(useAgentStore.getState().lastRetryableRequest, null)

  // 4. Collaboration snapshot is preserved across unrelated single-agent clearMessages
  //    but cleared when taskStatus is cleared.
  store.setTaskStatus('Collaboration failed: timeout', 'error', { retryable: true })
  store.setLastRetryableRequest({
    kind: 'collaboration',
    task: 'Draft launch plan',
    agentIds: ['writer', 'reviewer'],
    rootAgentId: 'writer',
    mode: 'directed',
  })
  store.clearMessages(agentId)
  assert.equal(useAgentStore.getState().lastRetryableRequest?.kind, 'collaboration')
  store.setTaskStatus('')
  assert.equal(useAgentStore.getState().lastRetryableRequest, null)
}

function testCollaborationSidebarMountsTaskStatus(): void {
  const sidebarPath = path.resolve(process.cwd(), 'src/components/agent/AgentSidebar.tsx')
  const source = readFileSync(sidebarPath, 'utf8')
  const collabBranchStart = source.indexOf('{collaborationMode ? (')
  const collabBranchEnd = source.indexOf(') : (', collabBranchStart)
  assert.ok(collabBranchStart > 0 && collabBranchEnd > collabBranchStart, 'AgentSidebar must have collaborationMode branch')
  const collabBranch = source.slice(collabBranchStart, collabBranchEnd)
  assert.match(collabBranch, /<CollaborationChat\b/, 'collaboration branch must render CollaborationChat')
  assert.match(collabBranch, /<TaskStatus\b/, 'collaboration branch must mount TaskStatus')
  assert.match(collabBranch, /retryable=\{taskStatusRetryable\}/, 'collaboration TaskStatus must receive taskStatusRetryable')
  assert.match(collabBranch, /onRetry=\{canRetryCollaboration \? handleRetryCollaboration : undefined\}/, 'collaboration TaskStatus must wire handleRetryCollaboration')
  assert.match(source, /kind:\s*'collaboration'/, 'handleMultiAgent must record collaboration retry snapshot')
  assert.match(source, /handleCloseCollaboration[\s\S]*?clearLastRetryableRequest\(\)/, 'handleCloseCollaboration must clear retry snapshot')
}

async function main(): Promise<void> {
  await testMidStreamFailurePreservesPartialAndSurfacesAppError()
  await testPreTokenFailureLeavesNoEmptyAssistantBubble()
  await testStopVsFailureRacePersistsPartialOutput()
  await testAlreadyFinishedCancelCommitsAndPersistsCompletedTurn()
  await testTaskStatusToneRendering()
  testColonAgentIdStreamKeyParsingAndConcurrentBubbles()
  await testRetryableSnapshotRetryWithoutDuplicateAndDraftRestore()
  testRetryableSnapshotCleanupTriggers()
  testCollaborationSidebarMountsTaskStatus()
  console.log('PASS agent turn settlement & stream key parsing tests')
}

void main()
