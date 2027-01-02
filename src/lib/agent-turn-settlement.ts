import { AppError, errorMessage } from '@/platform/app-error'
import type { AgentAttachment, AgentCollaborationEvent, ChatMessage } from '@/types/agent'
import type { ConversationMessage, ConversationToolCall } from '@/types/generated'

export type TaskStatusTone = 'idle' | 'running' | 'success' | 'stopped' | 'error'

export type AgentRunMode = 'single' | 'collaboration'

export type AgentEventRouteTarget = 'collaboration' | 'single-stream' | 'ignore'

/**
 * Routes incoming agent events strictly by execution mode so multi-agent
 * collaboration frames never enter single-agent stream buffers.
 */
export function routeAgentEventTarget(
  mode: AgentRunMode,
  event: Pick<AgentCollaborationEvent, 'type' | 'agentId' | 'content'>,
): AgentEventRouteTarget {
  if (mode === 'collaboration') {
    return 'collaboration'
  }
  if (event.type === 'agent-stream' && Boolean(event.agentId) && Boolean(event.content)) {
    return 'single-stream'
  }
  return 'ignore'
}

export interface ResolvedAgentError {
  error: AppError
  message: string
  retryable: boolean
}

export type TurnSettlementOutcome =
  | {
      kind: 'succeeded'
      message: ChatMessage
      toolCalls: number
    }
  | {
      kind: 'failed'
      error: AppError
      message: string
      retryable: boolean
    }
  | {
      kind: 'stopped'
    }

export interface StopIntentLatch {
  latch: (runId: string) => void
  isLatched: (runId: string) => boolean
  markAlreadyFinished: (runId: string) => void
  isAlreadyFinished: (runId: string) => boolean
  clear: (runId: string) => void
}

const STREAM_OPERATION_PREFIX = 'stream:'

export function formatInvocationStreamKey(agentId: string, invocationToken: string): string {
  return `inv:${agentId}:${invocationToken}`
}

export interface ParsedStreamOperation {
  streamKey: string
  round?: string
}

/**
 * Parses `stream:{agentId}:{invocationToken}:{round}` from the trailing two
 * colons so agent IDs that contain colons (e.g. `team:writer`) remain intact
 * and match `inv:${agentId}:${invocationToken}` on completion while preserving
 * the active `round` for per-round stream buffer isolation.
 */
export function parseStreamOperation(
  operationId: string | undefined,
  fallbackRunId: string,
): ParsedStreamOperation {
  if (!operationId || !operationId.startsWith(STREAM_OPERATION_PREFIX)) {
    return { streamKey: fallbackRunId }
  }
  const lastColon = operationId.lastIndexOf(':')
  if (lastColon <= STREAM_OPERATION_PREFIX.length) {
    return { streamKey: fallbackRunId }
  }
  const secondLastColon = operationId.lastIndexOf(':', lastColon - 1)
  if (secondLastColon <= STREAM_OPERATION_PREFIX.length) {
    return { streamKey: fallbackRunId }
  }
  const agentId = operationId.slice(STREAM_OPERATION_PREFIX.length, secondLastColon)
  const invocationToken = operationId.slice(secondLastColon + 1, lastColon)
  const round = operationId.slice(lastColon + 1)
  if (!agentId || !invocationToken || !round) {
    return { streamKey: fallbackRunId }
  }
  return {
    streamKey: formatInvocationStreamKey(agentId, invocationToken),
    round,
  }
}

/**
 * Parses `stream:{agentId}:{invocationToken}:{round}` from the trailing two
 * colons so agent IDs that contain colons (e.g. `team:writer`) remain intact
 * and match `inv:${agentId}:${invocationToken}` on completion.
 */
export function parseStreamOperationKey(
  operationId: string | undefined,
  fallbackRunId: string,
): string {
  return parseStreamOperation(operationId, fallbackRunId).streamKey
}

export function summarizeToolCalls(
  toolCalls: readonly unknown[] | undefined,
): ConversationToolCall[] | undefined {
  if (!toolCalls?.length) return undefined
  const summarized: ConversationToolCall[] = []
  for (const entry of toolCalls) {
    if (!entry || typeof entry !== 'object') continue
    const candidate = entry as { tool?: unknown; action?: unknown }
    if (typeof candidate.tool !== 'string' || !candidate.tool.trim()) continue
    const action = typeof candidate.action === 'string' && candidate.action.trim()
      ? candidate.action.trim()
      : undefined
    summarized.push(action ? { tool: candidate.tool.trim(), action } : { tool: candidate.tool.trim() })
  }
  return summarized.length > 0 ? summarized : undefined
}

export interface SingleAgentToolStatusLabels {
  runningTool: (tool: string) => string
  preparingDocumentOperation: string
  documentOperationApplied: (action: string) => string
  documentOperationRejected: (action: string) => string
}

export function shouldShowDocumentOperationBadge(
  message: Pick<ChatMessage, 'role' | 'toolCalls'>,
): boolean {
  return message.role !== 'user' && Boolean(message.toolCalls?.length)
}

export function resolveSingleAgentToolStatus(
  event: Pick<AgentCollaborationEvent, 'type' | 'tool' | 'action'>,
  labels: SingleAgentToolStatusLabels,
): string | null {
  switch (event.type) {
    case 'agent-tool': {
      const tool = event.tool?.trim()
      if (!tool || tool === 'delegate_task') return null
      return labels.runningTool(tool)
    }
    case 'document-operation-prepared':
      return labels.preparingDocumentOperation
    case 'document-operation-applied':
      return labels.documentOperationApplied(event.action?.trim() || event.tool?.trim() || '')
    case 'document-operation-rejected':
      return labels.documentOperationRejected(event.action?.trim() || event.tool?.trim() || '')
    default:
      return null
  }
}

export function createStopIntentLatch(): StopIntentLatch {
  const latched = new Set<string>()
  const alreadyFinished = new Set<string>()
  return {
    latch(runId: string) {
      if (runId) latched.add(runId)
    },
    isLatched(runId: string) {
      return Boolean(runId && latched.has(runId))
    },
    markAlreadyFinished(runId: string) {
      if (runId) alreadyFinished.add(runId)
    },
    isAlreadyFinished(runId: string) {
      return Boolean(runId && alreadyFinished.has(runId))
    },
    clear(runId: string) {
      latched.delete(runId)
      alreadyFinished.delete(runId)
    },
  }
}

export function resolveAgentError(err: unknown, command?: string): ResolvedAgentError {
  const error = AppError.from(err, command)
  const message = errorMessage(error).trim()
  return {
    error,
    message,
    retryable: Boolean(error.retryable),
  }
}

export function resolveTaskStatusTone(
  isRunning: boolean,
  tone: TaskStatusTone | undefined,
): TaskStatusTone {
  if (isRunning) return 'running'
  if (tone === 'success' || tone === 'stopped' || tone === 'error') {
    return tone
  }
  return 'idle'
}

export interface RetryHistoryPreparation {
  reused: boolean
  history: ChatMessage[]
  userMessageId?: string
  removedCount: number
}

/**
 * Reuses an already-persisted user message for a single-agent retry without
 * duplicating the user bubble. Strips any trailing placeholders or partial
 * assistant replies left after that user message so the retried request
 * always ends on role='user'.
 */
export function prepareRetryHistory(
  messages: readonly ChatMessage[],
  reuseUserMessageId: string,
  override?: { content?: string; attachments?: AgentAttachment[] },
): RetryHistoryPreparation {
  let userIndex = -1
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i]
    if (message.role === 'user' && message.id === reuseUserMessageId) {
      userIndex = i
      break
    }
  }
  if (userIndex < 0) {
    return { reused: false, history: [...messages], removedCount: 0 }
  }
  const prefix = messages.slice(0, userIndex + 1)
  if (override && (override.content !== undefined || override.attachments !== undefined)) {
    const target = prefix[userIndex]
    prefix[userIndex] = {
      ...target,
      ...(override.content !== undefined ? { content: override.content } : {}),
      ...(override.attachments !== undefined ? { attachments: [...override.attachments] } : {}),
    }
  }
  return {
    reused: true,
    history: prefix,
    userMessageId: reuseUserMessageId,
    removedCount: Math.max(0, messages.length - (userIndex + 1)),
  }
}

export interface DraftRestoreStoreLike {
  drafts: Record<string, string>
  setDraft: (agentId: string, value: string) => void
  appendDraft: (agentId: string, value: string) => void
  addDraftAttachments: (agentId: string, attachments: AgentAttachment[]) => void
}

/**
 * Restores a failed request's text and attachments into the composer without
 * silently overwriting text the user may have typed after the failure.
 */
export function restoreFailedDraftToStore(
  store: DraftRestoreStoreLike,
  agentId: string,
  content: string,
  attachments: readonly AgentAttachment[],
): void {
  if (content) {
    const currentDraft = store.drafts[agentId] ?? ''
    if (!currentDraft.trim()) {
      store.setDraft(agentId, content)
    } else if (currentDraft !== content && !currentDraft.includes(content)) {
      store.appendDraft(agentId, content)
    }
  }
  if (attachments.length > 0) {
    store.addDraftAttachments(agentId, [...attachments])
  }
}

export function hasNewSettledMessage(settled: ChatMessage[], history: ChatMessage[]): boolean {
  const settledTail = lastPersistableMessage(settled)
  if (!settledTail) return false
  if (persistedMessages(settled).length > persistedMessages(history).length) return true
  const historyTail = lastPersistableMessage(history)
  if (!historyTail) return true
  if (settledTail.id && historyTail.id) {
    if (settledTail.id !== historyTail.id) return true
    return settledTail.role === 'assistant' && settledTail.content !== historyTail.content
  }
  if (settledTail.id !== historyTail.id) return true
  return (
    settledTail.role !== historyTail.role
    || settledTail.content !== historyTail.content
    || settledTail.timestamp !== historyTail.timestamp
  )
}

export function persistedMessages(messages: ChatMessage[]): ConversationMessage[] {
  return messages.flatMap((message) => {
    if (message.streamingRunId) return []
    const previews = message.attachments ?? message.attachmentPreviews
    if (!message.content.trim() && !previews?.length) return []
    const toolCalls = summarizeToolCalls(message.toolCalls)
    const persisted: ConversationMessage = {
      role: message.role,
      content: message.content,
      timestamp: message.timestamp,
      attachments: previews?.map(({ name, path }) => ({ name, path })),
      ...(toolCalls ? { toolCalls } : {}),
    }
    if (message.cacheUsage !== undefined) {
      persisted.cacheUsage = message.cacheUsage
    }
    if (message.providerId !== undefined) {
      persisted.providerId = message.providerId
    }
    if (message.model !== undefined) {
      persisted.model = message.model
    }
    return [persisted]
  })
}

/**
 * Filters out failed partial assistant replies (`incomplete === 'error'`) and
 * in-flight streaming placeholders before sending conversation history to the
 * backend model so truncated error fragments never pollute subsequent turns.
 */
export function buildModelRequestMessages(messages: readonly ChatMessage[]): ChatMessage[] {
  return messages.filter((message) => {
    if (message.streamingRunId) return false
    if (message.role === 'assistant' && message.incomplete === 'error') return false
    return true
  })
}

function lastPersistableMessage(messages: readonly ChatMessage[]): ChatMessage | undefined {
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i]
    if (!message || message.streamingRunId) continue
    const previews = message.attachments ?? message.attachmentPreviews
    if (!message.content.trim() && !previews?.length) continue
    return message
  }
  return undefined
}

export function hasSettledPartialReply(
  beforeSettle: readonly ChatMessage[],
  settled: readonly ChatMessage[],
  history: readonly ChatMessage[],
  runId: string,
): boolean {
  const persistedSettled = persistedMessages([...settled])
  if (persistedSettled.length === 0) return false

  const settledNonEmptyStream = beforeSettle.some(
    (message) =>
      message.streamingRunId !== undefined
      && (message.streamingOwnerRunId === runId || message.streamingRunId === runId)
      && message.content.trim().length > 0,
  )
  if (settledNonEmptyStream) return true
  return hasNewSettledMessage([...settled], [...history])
}

export interface ConversationLoadGuardParams {
  currentSeq: number
  expectedSeq: number
  activeAgentId: string | null
  targetAgentId: string
  isRunning: boolean
}

export function canApplyConversationLoad(params: ConversationLoadGuardParams): boolean {
  return (
    params.currentSeq === params.expectedSeq
    && params.activeAgentId === params.targetAgentId
    && !params.isRunning
  )
}

export interface ConversationDeleteTargetClearGuardParams {
  isRunning: boolean
  activeConversationId: string | undefined
  targetConversationId: string
}

export interface ConversationDeleteClearGuardParams
  extends ConversationDeleteTargetClearGuardParams {
  currentSeq: number
  expectedSeq: number
  activeAgentId: string | null
  targetAgentId: string
}

export interface ConversationDeleteClearDecision {
  clearTargetAgent: boolean
  clearActiveUi: boolean
}

export function canApplyConversationDeleteTargetClear(
  params: ConversationDeleteTargetClearGuardParams,
): boolean {
  return (
    !params.isRunning
    && params.activeConversationId === params.targetConversationId
  )
}

export function canApplyConversationDeleteClear(
  params: ConversationDeleteClearGuardParams,
): boolean {
  return (
    canApplyConversationDeleteTargetClear(params)
    && params.currentSeq === params.expectedSeq
    && params.activeAgentId === params.targetAgentId
  )
}

export function resolveConversationDeleteClear(
  params: ConversationDeleteClearGuardParams,
): ConversationDeleteClearDecision {
  const clearTargetAgent = canApplyConversationDeleteTargetClear(params)
  const clearActiveUi = canApplyConversationDeleteClear(params)
  return { clearTargetAgent, clearActiveUi }
}

export function isCollaborationRunAlreadyFinished(params: {
  runId: string
  cancelAlreadyFinished: boolean
  events: readonly Pick<AgentCollaborationEvent, 'runId' | 'type'>[]
}): boolean {
  let hasRunComplete = false
  for (const event of params.events) {
    if (event.runId !== params.runId) continue
    if (event.type === 'run-cancelled') return false
    if (event.type === 'run-complete') hasRunComplete = true
  }
  return params.cancelAlreadyFinished || hasRunComplete
}

export interface SingleAgentTurnSettlementParams {
  agentId: string
  conversationId: string
  runId: string
  history: ChatMessage[]
  initialPersist: Promise<unknown>
  executeChat: () => Promise<{
    response: string
    toolCalls: readonly unknown[]
    cacheUsage?: ChatMessage['cacheUsage']
    providerId?: string
    model?: string
  }>
  isStopLatched: () => boolean
  isCancelAlreadyFinished?: () => boolean
  awaitPendingCancel?: () => Promise<void>
  flushPendingStreamDeltas: () => void
  completeAssistantStream: (agentId: string, runIdOrKey: string, message: ChatMessage) => void
  settleStreamingMessages: (runId: string | null, outcome: 'cancelled' | 'error') => void
  getAgentMessages: (agentId: string) => ChatMessage[]
  persistConversation: (conversationId: string, messages: ChatMessage[]) => Promise<unknown>
  setTaskStatus: (status: string, tone?: TaskStatusTone, options?: { retryable?: boolean }) => void
  labels: {
    stopped: string
    completed: string
    documentOperationsCompleted: (count: number) => string
    requestFailed: (error: string) => string
    requestFailedGeneric: string
  }
  onChatError?: (err: unknown) => void
  onPersistError?: (context: 'cancelled' | 'failed' | 'completed', err: unknown) => void
}

export async function settleSingleAgentTurn(
  params: SingleAgentTurnSettlementParams,
): Promise<TurnSettlementOutcome> {
  let outcome: TurnSettlementOutcome
  try {
    const result = await params.executeChat()
    const toolCalls = summarizeToolCalls(result.toolCalls)
    outcome = {
      kind: 'succeeded',
      toolCalls: result.toolCalls.length,
      message: {
        role: 'assistant',
        content: result.response,
        ...(toolCalls ? { toolCalls } : {}),
        cacheUsage: result.cacheUsage,
        providerId: result.providerId,
        model: result.model,
        timestamp: Date.now(),
      },
    }
  } catch (err) {
    if (params.isStopLatched()) {
      outcome = { kind: 'stopped' }
    } else {
      params.onChatError?.(err)
      const resolved = resolveAgentError(err, 'agents_chat')
      outcome = {
        kind: 'failed',
        error: resolved.error,
        message: resolved.message,
        retryable: resolved.retryable,
      }
    }
  }

  params.flushPendingStreamDeltas()
  if (params.isStopLatched() && params.awaitPendingCancel) {
    await params.awaitPendingCancel().catch(() => {})
  }

  // Stop intent takes precedence over failure, but never overrides an
  // authoritative backend completion (`executeChat()` resolved with the final
  // `AgentTaskResult` instead of returning a `CANCELLED` error).
  if (params.isStopLatched() && outcome.kind !== 'succeeded') {
    outcome = { kind: 'stopped' }
  }

  if (outcome.kind === 'stopped') {
    params.settleStreamingMessages(params.runId, 'cancelled')
    await params.initialPersist
    const settled = params.getAgentMessages(params.agentId)
    const toPersist = settled.length > 0 ? settled : params.history
    try {
      await params.persistConversation(params.conversationId, toPersist)
    } catch (persistError) {
      params.onPersistError?.('cancelled', persistError)
    }
    params.setTaskStatus(params.labels.stopped, 'stopped')
    return outcome
  }

  if (outcome.kind === 'failed') {
    const beforeSettle = params.getAgentMessages(params.agentId)
    params.settleStreamingMessages(params.runId, 'error')
    await params.initialPersist
    const settled = params.getAgentMessages(params.agentId)
    if (hasSettledPartialReply(beforeSettle, settled, params.history, params.runId)) {
      try {
        await params.persistConversation(params.conversationId, settled)
      } catch (persistError) {
        params.onPersistError?.('failed', persistError)
      }
    }
    const statusText = outcome.message
      ? params.labels.requestFailed(outcome.message)
      : params.labels.requestFailedGeneric
    params.setTaskStatus(statusText, 'error', { retryable: outcome.retryable })
    return outcome
  }

  params.completeAssistantStream(params.agentId, params.runId, outcome.message)
  await params.initialPersist
  try {
    await params.persistConversation(params.conversationId, [...params.history, outcome.message])
  } catch (persistError) {
    params.onPersistError?.('completed', persistError)
  }
  if (outcome.toolCalls > 0) {
    params.setTaskStatus(params.labels.documentOperationsCompleted(outcome.toolCalls), 'success')
  } else {
    params.setTaskStatus(params.labels.completed, 'success')
  }
  return outcome
}
