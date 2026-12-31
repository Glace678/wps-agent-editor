import type { ProviderReasoningEffort } from './provider'
import type {
  AgentEditCommand,
  DocumentEngine,
  DocumentLocateTarget,
  DocumentOperationPreview,
  DocumentPosition,
  DocumentRange,
} from './document'
import type { ConversationToolCall } from './generated'

export type AgentEditPolicy = 'auto-apply' | 'confirm'

export type DocumentProposalStatus =
  | 'pending'
  | 'applying'
  | 'applied'
  | 'rejected'
  | 'cancelled'
  | 'stale'
  | 'conflict'
  | 'failed'
  | 'expired_local_only'
  | 'rolled_back'

export interface DocumentEditProposal {
  operationId: string
  requestId?: string
  runId?: string
  agentId?: string
  agentName?: string
  action: AgentEditCommand['action']
  policy: AgentEditPolicy
  status: DocumentProposalStatus
  preview: DocumentOperationPreview
  target?: DocumentLocateTarget
  error?: string
  cancelRequested?: boolean
  rollbackToken?: string
  createdAt: number
  updatedAt: number
}

export type AgentReasoningSelection =
  | { kind: 'auto' }
  | { kind: 'enabled' }
  | { kind: 'disabled' }
  | { kind: 'effort'; value: ProviderReasoningEffort }
  | { kind: 'budget'; tokens: number }

export interface AgentConfig {
  id: string
  name: string
  role: string
  systemPrompt: string
  providerId: string
  /** Explicit model used by this Agent. Saved Agent requests never infer a default. */
  model: string
  /** Provider/model-specific reasoning selection. */
  reasoning?: AgentReasoningSelection | null
  color: string
  enabled: boolean
  description?: string | null
}

export type AgentAttachmentSource = 'browse' | 'recent' | 'tab' | 'picker'

/** A user-selected local file. File contents are loaded only in the main process. */
export interface AgentAttachment {
  path: string
  grantId: string
  name: string
  source: AgentAttachmentSource
}

export interface ChatMessage {
  role: 'user' | 'assistant' | 'system'
  content: string
  /**
   * Renderer-only stable identity used as the React key. Minted when the
   * message is created and carried through streaming completion, so finishing
   * a stream never remounts the bubble (wps_09 A-3).
   */
  id?: string
  timestamp?: number
  attachments?: AgentAttachment[]
  /** Display-only history, never grants access to an old file. */
  attachmentPreviews?: Array<Pick<AgentAttachment, 'name' | 'path'>>
  /** Lightweight summary of tools executed for this assistant turn. */
  toolCalls?: ConversationToolCall[]
  cacheUsage?: AgentCacheUsage
  /** Provider ID that produced this assistant turn (used to scope session cache metrics). */
  providerId?: string
  /** Model ID that produced this assistant turn (used to scope session cache metrics). */
  model?: string
  /** Renderer-only correlation key while an assistant response is streaming. */
  streamingRunId?: string
  /** Owning run of this transient invocation; never persisted. */
  streamingOwnerRunId?: string
  /** Renderer-only active tool round while streaming; never persisted. */
  streamingRound?: string
  /** Renderer-only unsanitized buffer for the active streaming round; never persisted. */
  streamingRawContent?: string
  /** Marks a partial assistant reply that ended early due to an error or user cancellation. */
  incomplete?: 'error' | 'cancelled'
}

/** Provider-reported prompt-cache usage. A rate is never estimated as measured. */
export interface AgentCacheUsage {
  measured: boolean
  requests: number
  promptTokens: number
  cacheReadTokens: number
  cacheMissTokens: number
  cacheWriteTokens: number
  completionTokens: number
  /** Reasoning/thinking tokens (subset of completion for OpenAI; separate for Google). */
  reasoningTokens: number
  totalTokens: number
  hitRate: number
}

export interface AgentTaskResult {
  agentId: string
  agentName: string
  providerId: string
  model: string
  /** Per-call identity; keys stream placeholders when the same agent runs more than once in a run. */
  invocationToken: string
  response: string
  toolCalls: Array<{ tool: string; args: Record<string, unknown>; result: unknown }>
  cacheUsage: AgentCacheUsage
}

/** Multi-agent orchestration style requested for a collaboration run. */
export type CollaborationMode = 'directed' | 'parallel'

export type AgentCollaborationEventType =
  | 'run-start'
  | 'task-created'
  | 'task-assigned'
  | 'agent-spawned'
  | 'agent-start'
  | 'agent-question'
  | 'agent-answer'
  | 'agent-message'
  | 'agent-stream'
  | 'agent-tool'
  | 'agent-delegated'
  | 'handoff'
  | 'agent-complete'
  | 'document-operation-prepared'
  | 'document-cursor-moved'
  | 'document-selection-changed'
  | 'document-operation-applied'
  | 'document-operation-rejected'
  | 'document-operation-undone'
  | 'document-revision-changed'
  | 'conflict'
  | 'approval-required'
  | 'run-paused'
  | 'run-cancelled'
  | 'run-complete'
  // Synthetic renderer-only marker inserted when the in-memory event trace is
  // trimmed; never emitted by the backend (wps_06 D2).
  | 'events-truncated'
  | 'error'

/** Serializable trace event emitted by the main process while a collaboration runs. */
export interface AgentCollaborationEvent {
  runId: string
  windowLabel: string
  type: AgentCollaborationEventType
  timestamp: number
  agentId?: string
  agentName?: string
  providerId?: string
  model?: string
  fromAgentId?: string
  fromAgentName?: string
  toAgentId?: string
  toAgentName?: string
  content?: string
  tool?: string
  args?: Record<string, unknown>
  result?: unknown
  cacheUsage?: AgentCacheUsage
  error?: string
  operationId?: string
  documentId?: string
  engine?: DocumentEngine
  baseRevision?: number
  revision?: number
  position?: DocumentPosition
  range?: DocumentRange
  action?: string
  phase?: string
  message?: string
}
