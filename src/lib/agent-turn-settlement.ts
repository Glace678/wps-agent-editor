import { AppError, errorMessage } from '@/platform/app-error'
import type { AgentAttachment, ChatMessage } from '@/types/agent'
import type { ConversationMessage } from '@/types/generated'

export type TaskStatusTone = 'idle' | 'running' | 'success' | 'stopped' | 'error'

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

/**
 * Parses `stream:{agentId}:{invocationToken}:{round}` from the trailing two
 * colons so agent IDs that contain colons (e.g. `team:writer`) remain intact
 * and match `inv:${agentId}:${invocationToken}` on completion.
 */
export function parseStreamOperationKey(
  operationId: string | undefined,
  fallbackRunId: string,
): string {
  if (!operationId || !operationId.startsWith(STREAM_OPERATION_PREFIX)) {
    return fallbackRunId
  }
  const lastColon = operationId.lastIndexOf(':')
  if (lastColon <= STREAM_OPERATION_PREFIX.length) {
    return fallbackRunId
  }
  const secondLastColon = operationId.lastIndexOf(':', lastColon - 1)
  if (secondLastColon <= STREAM_OPERATION_PREFIX.length) {
    return fallbackRunId
  }
  const agentId = operationId.slice(STREAM_OPERATION_PREFIX.length, secondLastColon)
  const invocationToken = operationId.slice(secondLastColon + 1, lastColon)
  const round = operationId.slice(lastColon + 1)
  if (!agentId || !invocationToken || !round) {
    return fallbackRunId
  }
  return formatInvocationStreamKey(agentId, invocationToken)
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
}

/**
 * Reuses an already-persisted user message for a single-agent retry without
 * duplicating the user bubble. Any trailing empty or still-streaming
 * placeholders after that user message are stripped while preserving valid
 * persisted content.
 */
export function prepareRetryHistory(
  messages: readonly ChatMessage[],
  reuseUserMessageId: string,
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
    return { reused: false, history: [...messages] }
  }
  const prefix = messages.slice(0, userIndex + 1)
  const trailing = messages.slice(userIndex + 1).filter((message) => {
    if (message.streamingRunId !== undefined || message.streamingOwnerRunId !== undefined) {
      return false
    }
    const previews = message.attachments ?? message.attachmentPreviews
    return Boolean(message.content.trim() || previews?.length)
  })
  return {
    reused: true,
    history: [...prefix, ...trailing],
    userMessageId: reuseUserMessageId,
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

export function persistedMessages(messages: ChatMessage[]): ConversationMessage[] {
  return messages.flatMap((message) => {
    if (message.streamingRunId) return []
    const previews = message.attachments ?? message.attachmentPreviews
    if (!message.content.trim() && !previews?.length) return []
    return [{
      role: message.role,
      content: message.content,
      timestamp: message.timestamp,
      attachments: previews?.map(({ name, path }) => ({ name, path })),
    }]
  })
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
    outcome = {
      kind: 'succeeded',
      toolCalls: result.toolCalls.length,
      message: {
        role: 'assistant',
        content: result.response,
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

  // Stop intent takes precedence over failure, and over completion unless the
  // backend explicitly reported `alreadyFinished` (meaning the turn completed
  // before cancellation could take effect).
  if (params.isStopLatched()) {
    if (outcome.kind !== 'succeeded' || !params.isCancelAlreadyFinished?.()) {
      outcome = { kind: 'stopped' }
    }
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
    params.settleStreamingMessages(params.runId, 'error')
    await params.initialPersist
    const settled = params.getAgentMessages(params.agentId)
    if (persistedMessages(settled).length > persistedMessages(params.history).length) {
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
