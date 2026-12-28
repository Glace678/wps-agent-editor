import { AppError, errorMessage } from '@/platform/app-error'
import type { AgentCollaborationEvent, ChatMessage } from '@/types/agent'
import type { ConversationMessage, ConversationToolCall } from '@/types/generated'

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

export function persistedMessages(messages: ChatMessage[]): ConversationMessage[] {
  return messages.flatMap((message) => {
    if (message.streamingRunId) return []
    const previews = message.attachments ?? message.attachmentPreviews
    if (!message.content.trim() && !previews?.length) return []
    const toolCalls = summarizeToolCalls(message.toolCalls)
    return [{
      role: message.role,
      content: message.content,
      timestamp: message.timestamp,
      attachments: previews?.map(({ name, path }) => ({ name, path })),
      ...(toolCalls ? { toolCalls } : {}),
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
