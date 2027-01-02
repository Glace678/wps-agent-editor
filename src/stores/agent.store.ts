import { create } from 'zustand'
import type {
  AgentAttachment,
  AgentCollaborationEvent,
  AgentConfig,
  AgentEditPolicy,
  ChatMessage,
  CollaborationMode,
  DocumentEditProposal,
  DocumentProposalStatus,
} from '@/types/agent'
import type {
  CodexImportResult,
  ConversationMessage,
  ConversationRecord,
  ConversationSummary,
} from '@/types/generated'
import { dedupeAgentAttachments } from '@/lib/agent-attachments'
import type { AgentRunMode, TaskStatusTone } from '@/lib/agent-turn-settlement'
import { capCollaborationEvents } from '@/lib/collaboration-events'
import { pathKey } from '@/lib/path'
import { stripToolFencesLive } from '@/lib/tool-fence-sanitizer'

export const MAX_MESSAGES_PER_AGENT = 200
export const MAX_DOCUMENT_PROPOSALS = 50
export const AGENT_EDIT_POLICY_STORAGE_KEY = 'wae:agent-edit-policy'

export type DocumentProposalDecision = 'approved' | 'rejected' | 'cancelled' | 'stale'

const pendingProposalResolvers = new Map<string, (decision: DocumentProposalDecision) => void>()

export function registerDocumentProposalWaiter(proposalId: string): Promise<DocumentProposalDecision> {
  return new Promise<DocumentProposalDecision>((resolve) => {
    const existing = pendingProposalResolvers.get(proposalId)
    if (existing) {
      existing('cancelled')
    }
    pendingProposalResolvers.set(proposalId, resolve)
  })
}

function settleProposalResolver(proposalId: string, decision: DocumentProposalDecision): boolean {
  const resolver = pendingProposalResolvers.get(proposalId)
  if (!resolver) return false
  pendingProposalResolvers.delete(proposalId)
  resolver(decision)
  return true
}

function loadPersistedEditPolicy(): AgentEditPolicy {
  try {
    if (typeof localStorage === 'undefined') return 'auto-apply'
    const stored = localStorage.getItem(AGENT_EDIT_POLICY_STORAGE_KEY)
    return stored === 'confirm' ? 'confirm' : 'auto-apply'
  } catch {
    return 'auto-apply'
  }
}

function persistEditPolicy(policy: AgentEditPolicy): void {
  try {
    if (typeof localStorage === 'undefined') return
    localStorage.setItem(AGENT_EDIT_POLICY_STORAGE_KEY, policy)
  } catch {
    /* Best-effort persistence must not throw. */
  }
}

const MAX_CLOSED_RUN_IDS = 64
const closedRunIds = new Set<string>()
const MAX_CLOSED_STREAM_KEYS = 256
const closedStreamKeys = new Set<string>()

function isInFlightStreamingMessage(message: ChatMessage): boolean {
  return message.streamingRunId !== undefined || message.streamingOwnerRunId !== undefined
}

function capAgentMessagesWithStats(
  messages: ChatMessage[],
  limit: number = MAX_MESSAGES_PER_AGENT,
): { messages: ChatMessage[]; droppedPersistedCount: number } {
  if (limit <= 0) {
    let droppedPersistedCount = 0
    for (const message of messages) {
      if (!isInFlightStreamingMessage(message)) droppedPersistedCount++
    }
    return { messages: [], droppedPersistedCount }
  }
  if (messages.length <= limit) {
    return { messages, droppedPersistedCount: 0 }
  }

  const dropCount = messages.length - limit
  let hasStreamingInDroppedPrefix = false
  for (let i = 0; i < dropCount; i++) {
    if (isInFlightStreamingMessage(messages[i]!)) {
      hasStreamingInDroppedPrefix = true
      break
    }
  }
  if (!hasStreamingInDroppedPrefix) {
    return {
      messages: messages.slice(dropCount),
      droppedPersistedCount: dropCount,
    }
  }

  // Keep in-flight streaming bubbles when trimming older history so
  // completeAssistantStream can still match streamingRunId or
  // streamingOwnerRunId. Drop the oldest non-streaming entries first.
  const keep = new Uint8Array(messages.length)
  let kept = 0
  for (let i = messages.length - 1; i >= 0 && kept < limit; i--) {
    if (isInFlightStreamingMessage(messages[i]!)) {
      keep[i] = 1
      kept++
    }
  }
  for (let i = messages.length - 1; i >= 0 && kept < limit; i--) {
    if (!keep[i]) {
      keep[i] = 1
      kept++
    }
  }

  const result: ChatMessage[] = []
  let droppedPersistedCount = 0
  for (let i = 0; i < messages.length; i++) {
    const message = messages[i]!
    if (keep[i]) {
      result.push(message)
    } else if (!isInFlightStreamingMessage(message)) {
      droppedPersistedCount++
    }
  }
  return { messages: result, droppedPersistedCount }
}

export function capAgentMessages(
  messages: ChatMessage[],
  limit: number = MAX_MESSAGES_PER_AGENT,
): ChatMessage[] {
  return capAgentMessagesWithStats(messages, limit).messages
}

function sameConversationMessage(
  left: ConversationMessage,
  right: ConversationMessage,
  strictTimestamp: boolean,
): boolean {
  if (left.role !== right.role || left.content !== right.content) return false
  if (strictTimestamp && left.timestamp !== right.timestamp) return false
  const leftAttachments = left.attachments ?? []
  const rightAttachments = right.attachments ?? []
  if (leftAttachments.length !== rightAttachments.length) return false
  for (let i = 0; i < leftAttachments.length; i++) {
    if (
      leftAttachments[i]!.name !== rightAttachments[i]!.name
      || leftAttachments[i]!.path !== rightAttachments[i]!.path
    ) {
      return false
    }
  }
  const leftTools = left.toolCalls ?? []
  const rightTools = right.toolCalls ?? []
  if (leftTools.length !== rightTools.length) return false
  for (let i = 0; i < leftTools.length; i++) {
    if (
      leftTools[i]!.tool !== rightTools[i]!.tool
      || (leftTools[i]!.action ?? undefined) !== (rightTools[i]!.action ?? undefined)
    ) {
      return false
    }
  }
  return true
}

/**
 * Merges a memory-capped tail (`incoming`) onto the full on-disk history
 * (`onDisk`) by aligning the longest matching suffix of `onDisk` with a prefix
 * of `incoming`, so older turns beyond `MAX_MESSAGES_PER_AGENT` are preserved
 * on disk without duplication or silent truncation.
 */
export function mergePreservedConversationMessages(
  onDisk: readonly ConversationMessage[],
  incoming: readonly ConversationMessage[],
): ConversationMessage[] {
  if (onDisk.length === 0) return [...incoming]
  if (incoming.length === 0) return [...onDisk]

  const maxOverlap = Math.min(onDisk.length, incoming.length)
  const findOverlap = (strictTimestamp: boolean): number => {
    for (let overlap = maxOverlap; overlap > 0; overlap--) {
      const diskStart = onDisk.length - overlap
      let matched = true
      for (let i = 0; i < overlap; i++) {
        if (!sameConversationMessage(onDisk[diskStart + i]!, incoming[i]!, strictTimestamp)) {
          matched = false
          break
        }
      }
      if (matched) return overlap
    }
    return 0
  }

  const overlap = findOverlap(true) || findOverlap(false)
  if (overlap > 0) {
    return [...onDisk.slice(0, onDisk.length - overlap), ...incoming]
  }

  const findCommonPrefix = (strictTimestamp: boolean): number => {
    let prefix = 0
    while (
      prefix < maxOverlap
      && sameConversationMessage(onDisk[prefix]!, incoming[prefix]!, strictTimestamp)
    ) {
      prefix++
    }
    return prefix
  }

  const commonPrefix = findCommonPrefix(true) || findCommonPrefix(false)
  if (commonPrefix > 0) {
    return [...onDisk, ...incoming.slice(commonPrefix)]
  }
  return [...onDisk, ...incoming]
}

export async function resolveMessagesForConversationSave(
  conversationId: string,
  incoming: ConversationMessage[],
  deps: {
    isTruncated: (conversationId: string) => boolean
    getConversation: (conversationId: string) => Promise<ConversationRecord>
  },
): Promise<ConversationMessage[]> {
  if (!deps.isTruncated(conversationId)) {
    return incoming
  }
  try {
    const existing = await deps.getConversation(conversationId)
    return mergePreservedConversationMessages(existing.messages, incoming)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    const code = typeof error === 'object' && error !== null && 'code' in error
      ? String((error as { code?: unknown }).code)
      : ''
    if (code === 'not-found' || /not found|enoent|no such file/i.test(message)) {
      return incoming
    }
    throw error
  }
}

function pruneRecordByKeys<T>(
  record: Record<string, T>,
  validKeys: ReadonlySet<string>,
): Record<string, T> {
  let hasOrphan = false
  for (const key of Object.keys(record)) {
    if (!validKeys.has(key)) {
      hasOrphan = true
      break
    }
  }
  if (!hasOrphan) return record
  const next: Record<string, T> = {}
  for (const [key, value] of Object.entries(record)) {
    if (validKeys.has(key)) {
      next[key] = value
    }
  }
  return next
}

function omitRecordKey<T>(
  record: Record<string, T>,
  key: string,
): Record<string, T> {
  if (!(key in record)) return record
  const next = { ...record }
  delete next[key]
  return next
}

function isConversationReferencedByOtherAgent(
  conversationIds: Record<string, string>,
  excludedAgentId: string,
  conversationId: string,
): boolean {
  for (const [agentId, id] of Object.entries(conversationIds)) {
    if (agentId !== excludedAgentId && id === conversationId) return true
  }
  return false
}

function markRunClosed(runId: string | null | undefined): void {
  if (!runId) return
  if (closedRunIds.has(runId)) {
    closedRunIds.delete(runId)
  }
  closedRunIds.add(runId)
  while (closedRunIds.size > MAX_CLOSED_RUN_IDS) {
    const oldest = closedRunIds.values().next().value
    if (oldest === undefined) break
    closedRunIds.delete(oldest)
  }
}

function markStreamKeyClosed(streamKey: string | null | undefined): void {
  if (!streamKey) return
  if (closedStreamKeys.has(streamKey)) {
    closedStreamKeys.delete(streamKey)
  }
  closedStreamKeys.add(streamKey)
  while (closedStreamKeys.size > MAX_CLOSED_STREAM_KEYS) {
    const oldest = closedStreamKeys.values().next().value
    if (oldest === undefined) break
    closedStreamKeys.delete(oldest)
  }
}

function isStaleStreamRun(activeRunId: string | null, runId: string): boolean {
  return (activeRunId !== null && runId !== activeRunId) || closedRunIds.has(runId)
}

function isStaleStreamEntry(activeRunId: string | null, runId: string, streamKey: string): boolean {
  return isStaleStreamRun(activeRunId, runId) || closedStreamKeys.has(streamKey)
}

export type RetryableRequestSnapshot =
  | {
      kind: 'single'
      agentId: string
      conversationId: string
      userMessageId: string
      content: string
      attachments: AgentAttachment[]
      draftRestored?: boolean
    }
  | {
      kind: 'collaboration'
      task: string
      agentIds: string[]
      rootAgentId: string
      mode: CollaborationMode
    }

interface AgentState {
  agents: AgentConfig[]
  activeAgentId: string | null
  messages: Record<string, ChatMessage[]>
  conversationIds: Record<string, string>
  /** Number of persisted older messages trimmed from memory per agent. */
  archivedMessageCounts: Record<string, number>
  /** Conversations whose in-memory history was trimmed below full disk length. */
  truncatedConversationIds: Record<string, true>
  /** Last loaded or saved monotonic revision per conversationId in this window. */
  conversationRevisions: Record<string, number>
  conversationSummaries: ConversationSummary[]
  codexImportResult: CodexImportResult | null
  isImportingCodex: boolean
  isRunning: boolean
  activeRunId: string | null
  activeRunMode: AgentRunMode | null
  isStopping: boolean
  taskStatus: string
  taskStatusTone: TaskStatusTone
  taskStatusRetryable: boolean
  lastRetryableRequest: RetryableRequestSnapshot | null
  drafts: Record<string, string>
  attachmentDrafts: Record<string, AgentAttachment[]>
  collaborationEvents: AgentCollaborationEvent[]
  collaborationRunIds: Record<string, true>
  editPolicy: AgentEditPolicy
  documentProposals: DocumentEditProposal[]

  setAgents: (agents: AgentConfig[]) => void
  setActiveAgentId: (id: string | null) => void
  addMessage: (agentId: string, message: ChatMessage) => void
  appendAssistantStream: (agentId: string, streamKey: string, runId: string, content: string, round?: string) => void
  appendAssistantStreamBatch: (
    entries: ReadonlyArray<{ agentId: string; streamKey: string; runId: string; content: string; round?: string }>,
  ) => void
  completeAssistantStream: (agentId: string, runIdOrKey: string, message: ChatMessage) => void
  /**
   * Finalizes every streaming bubble belonging to `runId` (or all runs when
   * null), preserving partial text. Empty streaming bubbles are dropped.
   * wps_06 A4: stop/error used to leave placeholders spinning forever.
   */
  settleStreamingMessages: (runId: string | null, outcome: 'cancelled' | 'error') => void
  clearMessages: (agentId: string) => void
  ensureConversationId: (agentId: string) => string
  isConversationTruncated: (conversationId: string) => boolean
  loadConversation: (agentId: string, conversation: ConversationRecord) => void
  syncConversationRecord: (conversation: ConversationRecord) => void
  setConversationRevision: (conversationId: string, revision: number) => void
  setConversationSummaries: (summaries: ConversationSummary[]) => void
  upsertConversationSummary: (summary: ConversationSummary) => void
  removeConversationSummary: (conversationId: string) => void
  setCodexImportResult: (result: CodexImportResult | null) => void
  setIsImportingCodex: (value: boolean) => void
  setIsRunning: (v: boolean) => void
  setActiveRunId: (runId: string | null, mode?: AgentRunMode) => void
  setIsStopping: (v: boolean) => void
  setTaskStatus: (status: string, tone?: TaskStatusTone, options?: { retryable?: boolean }) => void
  setLastRetryableRequest: (snapshot: RetryableRequestSnapshot | null) => void
  clearLastRetryableRequest: () => void
  markRetryableDraftRestored: () => void
  replaceAgentMessages: (agentId: string, messages: ChatMessage[]) => void
  setDraft: (agentId: string, value: string) => void
  appendDraft: (agentId: string, value: string) => void
  addDraftAttachments: (agentId: string, attachments: AgentAttachment[]) => void
  removeDraftAttachment: (agentId: string, path: string) => void
  clearDraftAttachments: (agentId: string) => void
  addCollaborationEvent: (event: AgentCollaborationEvent) => void
  addCollaborationEventBatch: (events: ReadonlyArray<AgentCollaborationEvent>) => void
  markCollaborationRunId: (runId: string) => void
  clearCollaborationEvents: () => void
  setEditPolicy: (policy: AgentEditPolicy) => void
  upsertDocumentProposal: (proposal: DocumentEditProposal) => void
  updateDocumentProposalStatus: (
    operationId: string,
    status: DocumentProposalStatus,
    extra?: Partial<Pick<DocumentEditProposal, 'error' | 'updatedAt'>>,
  ) => void
  approveDocumentProposal: (id: string) => void
  rejectDocumentProposal: (id: string) => void
  cancelDocumentProposalsForRun: (runId: string) => void
  cancelDocumentProposalByOperationId: (operationId: string) => void
  invalidatePendingDocumentProposals: (reason?: 'stale' | 'cancelled', keepFilePath?: string | null) => void
  clearDocumentProposals: () => void
}

function recordTruncationForAgent(
  state: Pick<AgentState, 'archivedMessageCounts' | 'truncatedConversationIds' | 'conversationIds'>,
  agentId: string,
  droppedPersistedCount: number,
): Partial<Pick<AgentState, 'archivedMessageCounts' | 'truncatedConversationIds'>> {
  if (droppedPersistedCount <= 0) return {}
  const nextArchivedMessageCounts = {
    ...state.archivedMessageCounts,
    [agentId]: (state.archivedMessageCounts[agentId] ?? 0) + droppedPersistedCount,
  }
  const conversationId = state.conversationIds[agentId]
  if (conversationId && !state.truncatedConversationIds[conversationId]) {
    return {
      archivedMessageCounts: nextArchivedMessageCounts,
      truncatedConversationIds: {
        ...state.truncatedConversationIds,
        [conversationId]: true,
      },
    }
  }
  return { archivedMessageCounts: nextArchivedMessageCounts }
}

const collaborationEventIndexByArray = new WeakMap<
  readonly AgentCollaborationEvent[],
  Map<string, number>
>()

function collaborationEventDedupKey(event: AgentCollaborationEvent): string | undefined {
  if (!event.operationId) return undefined
  return `${event.runId}\0${event.type}\0${event.operationId}`
}

function buildCollaborationEventIndex(
  events: readonly AgentCollaborationEvent[],
): Map<string, number> {
  const index = new Map<string, number>()
  for (let i = 0; i < events.length; i++) {
    const key = collaborationEventDedupKey(events[i])
    if (key !== undefined) index.set(key, i)
  }
  return index
}

function applyCollaborationEvents(
  current: AgentCollaborationEvent[],
  incoming: ReadonlyArray<AgentCollaborationEvent>,
): AgentCollaborationEvent[] {
  const next = [...current]
  let index = collaborationEventIndexByArray.get(current)
  if (index) {
    // Transfer ownership of the O(1) index from `current` to `next` so each
    // frame avoids rebuilding or cloning the map. If `current` is ever reused
    // by a caller, it cleanly rebuilds on demand.
    collaborationEventIndexByArray.delete(current)
  } else {
    index = buildCollaborationEventIndex(current)
  }

  let appended = false
  let owned: Set<number> | null = null
  for (const event of incoming) {
    const dedupKey = collaborationEventDedupKey(event)
    const duplicateIndex = dedupKey !== undefined ? (index.get(dedupKey) ?? -1) : -1
    if (duplicateIndex >= 0) {
      const existing = next[duplicateIndex]
      if (event.type === 'agent-stream') {
        const delta = event.content ?? ''
        // The Tauri Channel delivers each indexed frame in order. Equal text
        // in consecutive frames is not a retransmission (e.g. "ha" + "ha").
        if (owned?.has(duplicateIndex)) {
          const mergedContent = `${existing.content ?? ''}${delta}`
          const mergedTimestamp = Math.min(existing.timestamp, event.timestamp)
          Object.assign(existing, event)
          existing.content = mergedContent
          existing.timestamp = mergedTimestamp
        } else {
          next[duplicateIndex] = {
            ...existing,
            ...event,
            content: `${existing.content ?? ''}${delta}`,
            timestamp: Math.min(existing.timestamp, event.timestamp),
          }
          if (!owned) owned = new Set()
          owned.add(duplicateIndex)
        }
      } else {
        next[duplicateIndex] = {
          ...existing,
          ...event,
          content: event.content,
          timestamp: Math.min(existing.timestamp, event.timestamp),
        }
        if (!owned) owned = new Set()
        owned.add(duplicateIndex)
      }
    } else {
      const nextIndex = next.length
      next.push(event)
      if (dedupKey !== undefined) index.set(dedupKey, nextIndex)
      appended = true
    }
  }
  // wps_06 D2: bounded retention with protected run boundaries and an
  // inserted truncation marker instead of a silent blind slice.
  if (!appended) {
    collaborationEventIndexByArray.set(next, index)
    return next
  }
  const capped = capCollaborationEvents(next)
  collaborationEventIndexByArray.set(
    capped,
    capped === next ? index : buildCollaborationEventIndex(capped),
  )
  return capped
}

export const useAgentStore = create<AgentState>((set, get) => ({
  agents: [],
  activeAgentId: null,
  messages: {},
  conversationIds: {},
  archivedMessageCounts: {},
  truncatedConversationIds: {},
  conversationRevisions: {},
  conversationSummaries: [],
  codexImportResult: null,
  isImportingCodex: false,
  isRunning: false,
  activeRunId: null,
  activeRunMode: null,
  isStopping: false,
  taskStatus: '',
  taskStatusTone: 'idle',
  taskStatusRetryable: false,
  lastRetryableRequest: null,
  drafts: {},
  attachmentDrafts: {},
  collaborationEvents: [],
  collaborationRunIds: {},
  editPolicy: loadPersistedEditPolicy(),
  documentProposals: [],

  setAgents: (agents) => set((state) => {
    const validIds = new Set(agents.map((agent) => agent.id))
    for (const [agentId, agentMessages] of Object.entries(state.messages)) {
      if (validIds.has(agentId)) continue
      for (const message of agentMessages) {
        const runId = message.streamingOwnerRunId ?? message.streamingRunId
        if (runId) {
          markRunClosed(runId)
        }
      }
    }
    const nextActiveAgentId = state.activeAgentId && !validIds.has(state.activeAgentId)
      ? null
      : state.activeAgentId
    const nextConversationIds = pruneRecordByKeys(state.conversationIds, validIds)
    const validConversationIds = new Set(Object.values(nextConversationIds))
    const nextLastRetryableRequest = state.lastRetryableRequest?.kind === 'single'
      && !validIds.has(state.lastRetryableRequest.agentId)
      ? null
      : state.lastRetryableRequest
    return {
      agents,
      activeAgentId: nextActiveAgentId,
      messages: pruneRecordByKeys(state.messages, validIds),
      conversationIds: nextConversationIds,
      archivedMessageCounts: pruneRecordByKeys(state.archivedMessageCounts, validIds),
      truncatedConversationIds: pruneRecordByKeys(state.truncatedConversationIds, validConversationIds),
      conversationRevisions: pruneRecordByKeys(state.conversationRevisions, validConversationIds),
      drafts: pruneRecordByKeys(state.drafts, validIds),
      attachmentDrafts: pruneRecordByKeys(state.attachmentDrafts, validIds),
      lastRetryableRequest: nextLastRetryableRequest,
    }
  }),
  setActiveAgentId: (id) => set({ activeAgentId: id }),
  addMessage: (agentId, message) =>
    set((state) => {
      const { messages: capped, droppedPersistedCount } = capAgentMessagesWithStats([
        ...(state.messages[agentId] || []),
        { ...message, timestamp: message.timestamp ?? Date.now() },
      ])
      return {
        messages: {
          ...state.messages,
          [agentId]: capped,
        },
        ...recordTruncationForAgent(state, agentId, droppedPersistedCount),
      }
    }),
  appendAssistantStream: (agentId, streamKey, runId, content, round) => set((state) => {
    if (
      !content
      || state.activeRunMode === 'collaboration'
      || state.collaborationRunIds[runId]
      || isStaleStreamEntry(state.activeRunId, runId, streamKey)
    ) {
      return state
    }
    const current = state.messages[agentId] || []
    const index = current.findIndex((message) => message.streamingRunId === streamKey)
    const next = [...current]
    if (index < 0) {
      next.push({
        id: crypto.randomUUID(),
        role: 'assistant',
        content: stripToolFencesLive(content),
        timestamp: Date.now(),
        streamingRunId: streamKey,
        streamingOwnerRunId: runId,
        streamingRound: round,
        streamingRawContent: content,
      })
    } else {
      const existing = next[index]
      const isNewRound = round !== undefined && existing.streamingRound !== undefined && round !== existing.streamingRound
      const nextRaw = isNewRound ? content : `${existing.streamingRawContent ?? existing.content}${content}`
      next[index] = {
        ...existing,
        content: stripToolFencesLive(nextRaw),
        streamingRound: round ?? existing.streamingRound,
        streamingRawContent: nextRaw,
      }
    }
    const { messages: capped, droppedPersistedCount } = capAgentMessagesWithStats(next)
    return {
      messages: { ...state.messages, [agentId]: capped },
      ...recordTruncationForAgent(state, agentId, droppedPersistedCount),
    }
  }),
  appendAssistantStreamBatch: (entries) => set((state) => {
    if (entries.length === 0 || state.activeRunMode === 'collaboration') return state
    let nextMessages: Record<string, ChatMessage[]> | null = null
    const touchedAgentIds = new Set<string>()
    const now = Date.now()
    for (const entry of entries) {
      if (
        !entry.content
        || state.collaborationRunIds[entry.runId]
        || isStaleStreamEntry(state.activeRunId, entry.runId, entry.streamKey)
      ) continue
      const sourceMessages = nextMessages ?? state.messages
      const current = sourceMessages[entry.agentId] || []
      const index = current.findIndex((message) => message.streamingRunId === entry.streamKey)
      const nextList = [...current]
      if (index < 0) {
        nextList.push({
          id: crypto.randomUUID(),
          role: 'assistant',
          content: stripToolFencesLive(entry.content),
          timestamp: now,
          streamingRunId: entry.streamKey,
          streamingOwnerRunId: entry.runId,
          streamingRound: entry.round,
          streamingRawContent: entry.content,
        })
      } else {
        const existing = nextList[index]
        const isNewRound = entry.round !== undefined && existing.streamingRound !== undefined && entry.round !== existing.streamingRound
        const nextRaw = isNewRound ? entry.content : `${existing.streamingRawContent ?? existing.content}${entry.content}`
        nextList[index] = {
          ...existing,
          content: stripToolFencesLive(nextRaw),
          streamingRound: entry.round ?? existing.streamingRound,
          streamingRawContent: nextRaw,
        }
      }
      if (!nextMessages) nextMessages = { ...state.messages }
      nextMessages[entry.agentId] = nextList
      touchedAgentIds.add(entry.agentId)
    }
    if (!nextMessages) return state
    let nextArchived = state.archivedMessageCounts
    let nextTruncated = state.truncatedConversationIds
    for (const agentId of touchedAgentIds) {
      const { messages: capped, droppedPersistedCount } = capAgentMessagesWithStats(nextMessages[agentId]!)
      nextMessages[agentId] = capped
      if (droppedPersistedCount > 0) {
        if (nextArchived === state.archivedMessageCounts) {
          nextArchived = { ...state.archivedMessageCounts }
        }
        nextArchived[agentId] = (nextArchived[agentId] ?? 0) + droppedPersistedCount
        const conversationId = state.conversationIds[agentId]
        if (conversationId && !nextTruncated[conversationId]) {
          if (nextTruncated === state.truncatedConversationIds) {
            nextTruncated = { ...state.truncatedConversationIds }
          }
          nextTruncated[conversationId] = true
        }
      }
    }
    return {
      messages: nextMessages,
      ...(nextArchived !== state.archivedMessageCounts ? { archivedMessageCounts: nextArchived } : {}),
      ...(nextTruncated !== state.truncatedConversationIds ? { truncatedConversationIds: nextTruncated } : {}),
    }
  }),
  completeAssistantStream: (agentId, runIdOrKey, message) => set((state) => {
    const current = state.messages[agentId] || []
    const exactIndex = current.findIndex((entry) => entry.streamingRunId === runIdOrKey)
    let index = exactIndex
    const matchedByRunId = exactIndex < 0
    // Single-agent completion may be addressed by run, not invocation.
    if (matchedByRunId) {
      for (let candidate = current.length - 1; candidate >= 0; candidate--) {
        if (current[candidate].streamingOwnerRunId !== runIdOrKey) continue
        index = candidate
        break
      }
    }
    // Seal immediately so late stream frames arriving before async
    // persistence/finally cannot spawn a duplicate assistant bubble.
    // Per-invocation keys (`inv:...`) only seal that invocation so sibling
    // peers in the same multi-agent collaboration run can keep streaming.
    if (runIdOrKey.startsWith('inv:')) {
      markStreamKeyClosed(runIdOrKey)
    } else if (
      matchedByRunId
      || runIdOrKey === state.activeRunId
      || (index >= 0 && current[index].streamingOwnerRunId === runIdOrKey)
    ) {
      markRunClosed(runIdOrKey)
    } else {
      markStreamKeyClosed(runIdOrKey)
    }
    // Carry the placeholder's stable id onto the completed bubble; mint one
    // only when completion arrives without a streamed placeholder.
    const completed = {
      ...message,
      id: index >= 0 ? current[index].id : crypto.randomUUID(),
      timestamp: message.timestamp ?? Date.now(),
      streamingRunId: undefined,
      streamingOwnerRunId: undefined,
      streamingRound: undefined,
      streamingRawContent: undefined,
      incomplete: undefined,
    }
    let nextList: ChatMessage[]
    if (index < 0) {
      nextList = [...current, completed]
    } else if (!matchedByRunId) {
      nextList = [...current]
      nextList[index] = completed
    } else {
      nextList = current.flatMap((entry, candidate) => {
        if (candidate === index) return [completed]
        if (entry.streamingOwnerRunId !== runIdOrKey) return [entry]
        const cleaned = stripToolFencesLive(entry.streamingRawContent ?? entry.content)
        if (!cleaned.trim()) return []
        return [{
          ...entry,
          content: cleaned,
          streamingRunId: undefined,
          streamingOwnerRunId: undefined,
          streamingRound: undefined,
          streamingRawContent: undefined,
        }]
      })
    }
    const { messages: capped, droppedPersistedCount } = capAgentMessagesWithStats(nextList)
    return {
      messages: { ...state.messages, [agentId]: capped },
      ...recordTruncationForAgent(state, agentId, droppedPersistedCount),
    }
  }),
  settleStreamingMessages: (runId, outcome) => set((state) => {
    if (runId) markRunClosed(runId)
    const messages = { ...state.messages }
    let changed = false
    for (const [agentId, current] of Object.entries(state.messages)) {
      const targets = (message: ChatMessage) => message.streamingRunId !== undefined
        && (runId === null || message.streamingOwnerRunId === runId || message.streamingRunId === runId)
      if (!current.some(targets)) continue
      changed = true
      messages[agentId] = current.flatMap((message) => {
        if (!targets(message)) return [message]
        const cleaned = stripToolFencesLive(message.streamingRawContent ?? message.content)
        if (!cleaned.trim()) return []
        return [{
          ...message,
          content: cleaned,
          streamingRunId: undefined,
          streamingOwnerRunId: undefined,
          streamingRound: undefined,
          streamingRawContent: undefined,
          incomplete: outcome,
        }]
      })
    }
    return changed ? { messages } : state
  }),
  clearMessages: (agentId) =>
    set((state) => {
      for (const message of state.messages[agentId] || []) {
        if (message.streamingOwnerRunId) {
          markRunClosed(message.streamingOwnerRunId)
        }
      }
      const prevConversationId = state.conversationIds[agentId]
      const nextConversationId = crypto.randomUUID()
      const shouldDropPrev = Boolean(
        prevConversationId
        && !isConversationReferencedByOtherAgent(state.conversationIds, agentId, prevConversationId),
      )
      const nextTruncated = shouldDropPrev && prevConversationId
        ? omitRecordKey(state.truncatedConversationIds, prevConversationId)
        : state.truncatedConversationIds
      const baseRevisions = shouldDropPrev && prevConversationId
        ? omitRecordKey(state.conversationRevisions, prevConversationId)
        : state.conversationRevisions
      const nextLastRetryableRequest = state.lastRetryableRequest?.kind === 'single'
        && state.lastRetryableRequest.agentId === agentId
        ? null
        : state.lastRetryableRequest
      return {
        messages: { ...state.messages, [agentId]: [] },
        conversationIds: { ...state.conversationIds, [agentId]: nextConversationId },
        archivedMessageCounts: omitRecordKey(state.archivedMessageCounts, agentId),
        truncatedConversationIds: nextTruncated,
        conversationRevisions: { ...baseRevisions, [nextConversationId]: 0 },
        lastRetryableRequest: nextLastRetryableRequest,
      }
    }),
  // wps_09 A-2: the fast path stays outside set(), but the mint is a
  // check-and-set inside the set() callback so two interleaved calls cannot
  // both mint and have the later write win. The authoritative value is read
  // back after set (zustand applies set synchronously).
  ensureConversationId: (agentId) => {
    const current = get()
    const existing = current.conversationIds[agentId]
    if (
      existing
      && existing in current.conversationRevisions
      && !((current.archivedMessageCounts[agentId] ?? 0) > 0 && !current.truncatedConversationIds[existing])
    ) {
      return existing
    }
    set((state) => {
      const id = state.conversationIds[agentId] ?? crypto.randomUUID()
      const hasArchived = (state.archivedMessageCounts[agentId] ?? 0) > 0
      const needsConversationId = !state.conversationIds[agentId]
      const needsTruncatedFlag = hasArchived && !state.truncatedConversationIds[id]
      const needsRevisionBaseline = !(id in state.conversationRevisions)
      if (!needsConversationId && !needsTruncatedFlag && !needsRevisionBaseline) return state
      return {
        ...(needsConversationId ? { conversationIds: { ...state.conversationIds, [agentId]: id } } : {}),
        ...(needsTruncatedFlag ? { truncatedConversationIds: { ...state.truncatedConversationIds, [id]: true } } : {}),
        ...(needsRevisionBaseline ? { conversationRevisions: { ...state.conversationRevisions, [id]: 0 } } : {}),
      }
    })
    return get().conversationIds[agentId]
  },
  isConversationTruncated: (conversationId) => {
    const state = get()
    if (state.truncatedConversationIds[conversationId]) return true
    for (const [agentId, activeId] of Object.entries(state.conversationIds)) {
      if (activeId === conversationId && (state.archivedMessageCounts[agentId] ?? 0) > 0) {
        return true
      }
    }
    return false
  },
  loadConversation: (agentId, conversation) => set((state) => {
    // ConversationMessage has no renderer id; mint one for the session so
    // loaded bubbles have stable keys for as long as they stay in the store.
    const { messages: capped, droppedPersistedCount } = capAgentMessagesWithStats(
      conversation.messages.map(({ attachments, cacheUsage, providerId, model, ...message }) => ({
        ...message,
        attachmentPreviews: attachments,
        ...(cacheUsage !== undefined ? { cacheUsage } : {}),
        ...(providerId !== undefined ? { providerId } : {}),
        ...(model !== undefined ? { model } : {}),
        id: crypto.randomUUID(),
      })),
    )
    const convId = conversation.summary.id
    const prevConversationId = state.conversationIds[agentId]
    let nextTruncated = state.truncatedConversationIds
    let nextRevisions = state.conversationRevisions
    if (
      prevConversationId
      && prevConversationId !== convId
      && !isConversationReferencedByOtherAgent(state.conversationIds, agentId, prevConversationId)
    ) {
      nextTruncated = omitRecordKey(nextTruncated, prevConversationId)
      nextRevisions = omitRecordKey(nextRevisions, prevConversationId)
    }
    if (droppedPersistedCount > 0) {
      nextTruncated = nextTruncated[convId]
        ? nextTruncated
        : { ...nextTruncated, [convId]: true }
    } else {
      nextTruncated = omitRecordKey(nextTruncated, convId)
    }
    const nextLastRetryableRequest = state.lastRetryableRequest?.kind === 'single'
      && state.lastRetryableRequest.agentId === agentId
      ? null
      : state.lastRetryableRequest
    return {
      messages: {
        ...state.messages,
        [agentId]: capped,
      },
      conversationIds: {
        ...state.conversationIds,
        [agentId]: convId,
      },
      archivedMessageCounts: droppedPersistedCount > 0
        ? { ...state.archivedMessageCounts, [agentId]: droppedPersistedCount }
        : omitRecordKey(state.archivedMessageCounts, agentId),
      truncatedConversationIds: nextTruncated,
      conversationRevisions: {
        ...nextRevisions,
        [convId]: conversation.summary.revision ?? 0,
      },
      lastRetryableRequest: nextLastRetryableRequest,
    }
  }),
  syncConversationRecord: (conversation) => set((state) => {
    const convId = conversation.summary.id
    const persistedMapped: ChatMessage[] = conversation.messages.map(
      ({ attachments, cacheUsage, providerId, model, ...message }) => ({
        ...message,
        attachmentPreviews: attachments,
        ...(cacheUsage !== undefined ? { cacheUsage } : {}),
        ...(providerId !== undefined ? { providerId } : {}),
        ...(model !== undefined ? { model } : {}),
        id: crypto.randomUUID(),
      }),
    )
    const nextMessages = { ...state.messages }
    const nextArchived = { ...state.archivedMessageCounts }
    let nextTruncated = state.truncatedConversationIds
    let anyTruncatedForConv = false

    for (const [agentId, activeConvId] of Object.entries(state.conversationIds)) {
      if (activeConvId !== convId) continue
      const inFlightStreaming = (state.messages[agentId] || []).filter(isInFlightStreamingMessage)
      const { messages: capped, droppedPersistedCount } = capAgentMessagesWithStats([
        ...persistedMapped,
        ...inFlightStreaming,
      ])
      nextMessages[agentId] = capped
      if (droppedPersistedCount > 0) {
        nextArchived[agentId] = droppedPersistedCount
        anyTruncatedForConv = true
      } else {
        delete nextArchived[agentId]
      }
    }
    if (anyTruncatedForConv) {
      nextTruncated = nextTruncated[convId]
        ? nextTruncated
        : { ...nextTruncated, [convId]: true }
    } else {
      nextTruncated = omitRecordKey(nextTruncated, convId)
    }

    return {
      messages: nextMessages,
      archivedMessageCounts: nextArchived,
      truncatedConversationIds: nextTruncated,
      conversationRevisions: {
        ...state.conversationRevisions,
        [convId]: conversation.summary.revision ?? 0,
      },
      conversationSummaries: [
        conversation.summary,
        ...state.conversationSummaries.filter((item) => item.id !== convId),
      ].sort((left, right) => right.updatedAt - left.updatedAt),
    }
  }),
  setConversationRevision: (conversationId, revision) => set((state) => (
    state.conversationRevisions[conversationId] === revision
      ? state
      : {
          conversationRevisions: {
            ...state.conversationRevisions,
            [conversationId]: revision,
          },
        }
  )),
  setConversationSummaries: (conversationSummaries) => set({ conversationSummaries }),
  upsertConversationSummary: (summary) => set((state) => ({
    conversationSummaries: [
      summary,
      ...state.conversationSummaries.filter((item) => item.id !== summary.id),
    ].sort((left, right) => right.updatedAt - left.updatedAt),
  })),
  removeConversationSummary: (conversationId) => set((state) => {
    const nextSummaries = state.conversationSummaries.filter((item) => item.id !== conversationId)
    return nextSummaries.length === state.conversationSummaries.length
      ? state
      : { conversationSummaries: nextSummaries }
  }),
  setCodexImportResult: (codexImportResult) => set({ codexImportResult }),
  setIsImportingCodex: (isImportingCodex) => set({ isImportingCodex }),
  setIsRunning: (v) => set({ isRunning: v }),
  setActiveRunId: (runId, mode) => set((state) => {
    if (state.activeRunId && state.activeRunId !== runId) {
      markRunClosed(state.activeRunId)
    }
    let nextCollaborationRunIds = state.collaborationRunIds
    if (runId) {
      closedRunIds.delete(runId)
      closedStreamKeys.delete(runId)
      if (mode === 'collaboration' && !state.collaborationRunIds[runId]) {
        nextCollaborationRunIds = { ...state.collaborationRunIds, [runId]: true }
      }
    }
    return {
      activeRunId: runId,
      activeRunMode: runId ? (mode ?? 'single') : null,
      ...(nextCollaborationRunIds !== state.collaborationRunIds ? { collaborationRunIds: nextCollaborationRunIds } : {}),
    }
  }),
  setIsStopping: (v) => set({ isStopping: v }),
  setTaskStatus: (status, tone, options) => set((state) => {
    const nextTone = status ? (tone ?? 'idle') : 'idle'
    const nextRetryable = Boolean(status && nextTone === 'error' && options?.retryable)
    return {
      taskStatus: status,
      taskStatusTone: nextTone,
      taskStatusRetryable: nextRetryable,
      ...(nextRetryable ? {} : (state.lastRetryableRequest === null ? {} : { lastRetryableRequest: null })),
    }
  }),
  setLastRetryableRequest: (snapshot) => set({ lastRetryableRequest: snapshot }),
  clearLastRetryableRequest: () => set((state) => (
    state.lastRetryableRequest === null ? state : { lastRetryableRequest: null }
  )),
  markRetryableDraftRestored: () => set((state) => {
    if (state.lastRetryableRequest?.kind !== 'single' || state.lastRetryableRequest.draftRestored) {
      return state
    }
    return { lastRetryableRequest: { ...state.lastRetryableRequest, draftRestored: true } }
  }),
  replaceAgentMessages: (agentId, messages) => set((state) => {
    const { messages: capped, droppedPersistedCount } = capAgentMessagesWithStats(messages)
    return {
      messages: { ...state.messages, [agentId]: capped },
      ...recordTruncationForAgent(state, agentId, droppedPersistedCount),
    }
  }),
  setDraft: (agentId, value) => set((state) => ({
    drafts: { ...state.drafts, [agentId]: value },
  })),
  appendDraft: (agentId, value) => set((state) => {
    const current = state.drafts[agentId]?.trimEnd() ?? ''
    return {
      drafts: {
        ...state.drafts,
        [agentId]: current ? `${current}\n\n${value}` : value,
      },
    }
  }),
  addDraftAttachments: (agentId, attachments) => set((state) => ({
    attachmentDrafts: {
      ...state.attachmentDrafts,
      [agentId]: dedupeAgentAttachments(state.attachmentDrafts[agentId] || [], attachments),
    },
  })),
  removeDraftAttachment: (agentId, path) => set((state) => {
    const targetKey = pathKey(path)
    return {
      attachmentDrafts: {
        ...state.attachmentDrafts,
        [agentId]: (state.attachmentDrafts[agentId] || []).filter(
          (attachment) => pathKey(attachment.path) !== targetKey,
        ),
      },
    }
  }),
  clearDraftAttachments: (agentId) => set((state) => {
    const existing = state.attachmentDrafts[agentId]
    if (!existing || existing.length === 0) return state
    return {
      attachmentDrafts: { ...state.attachmentDrafts, [agentId]: [] },
    }
  }),
  addCollaborationEvent: (event) => set((state) => (
    isStaleStreamRun(state.activeRunId, event.runId)
      ? state
      : {
          collaborationEvents: applyCollaborationEvents(state.collaborationEvents, [event]),
          ...(event.runId && !state.collaborationRunIds[event.runId]
            ? { collaborationRunIds: { ...state.collaborationRunIds, [event.runId]: true } }
            : {}),
        }
  )),
  addCollaborationEventBatch: (events) => set((state) => {
    if (events.length === 0) return state
    const activeEvents = events.filter((event) => !isStaleStreamRun(state.activeRunId, event.runId))
    if (activeEvents.length === 0) return state
    let nextRunIds = state.collaborationRunIds
    for (const event of activeEvents) {
      if (event.runId && !nextRunIds[event.runId]) {
        if (nextRunIds === state.collaborationRunIds) nextRunIds = { ...state.collaborationRunIds }
        nextRunIds[event.runId] = true
      }
    }
    return {
      collaborationEvents: applyCollaborationEvents(state.collaborationEvents, activeEvents),
      ...(nextRunIds !== state.collaborationRunIds ? { collaborationRunIds: nextRunIds } : {}),
    }
  }),
  markCollaborationRunId: (runId) => set((state) => (
    !runId || state.collaborationRunIds[runId]
      ? state
      : { collaborationRunIds: { ...state.collaborationRunIds, [runId]: true } }
  )),
  clearCollaborationEvents: () => set({ collaborationEvents: [] }),
  setEditPolicy: (policy) => {
    const normalized: AgentEditPolicy = policy === 'confirm' ? 'confirm' : 'auto-apply'
    persistEditPolicy(normalized)
    set({ editPolicy: normalized })
  },
  upsertDocumentProposal: (proposal) => set((state) => {
    const idx = state.documentProposals.findIndex((item) => item.operationId === proposal.operationId)
    const next = idx >= 0
      ? state.documentProposals.map((item, i) => (i === idx ? proposal : item))
      : [...state.documentProposals, proposal]
    const trimmed = next.length > MAX_DOCUMENT_PROPOSALS
      ? next.slice(next.length - MAX_DOCUMENT_PROPOSALS)
      : next
    return { documentProposals: trimmed }
  }),
  updateDocumentProposalStatus: (operationId, status, extra) => set((state) => {
    const idx = state.documentProposals.findIndex((item) => item.operationId === operationId)
    if (idx < 0) return state
    const existing = state.documentProposals[idx]!
    const next = [...state.documentProposals]
    next[idx] = {
      ...existing,
      status,
      updatedAt: extra?.updatedAt ?? Date.now(),
      ...(extra?.error !== undefined ? { error: extra.error } : {}),
    }
    return { documentProposals: next }
  }),
  approveDocumentProposal: (operationId) => {
    const proposal = get().documentProposals.find((item) => item.operationId === operationId)
    if (proposal && proposal.preview.canApply === false) return
    settleProposalResolver(operationId, 'approved')
  },
  rejectDocumentProposal: (operationId) => {
    const settled = settleProposalResolver(operationId, 'rejected')
    if (!settled) {
      get().updateDocumentProposalStatus(operationId, 'rejected', { updatedAt: Date.now() })
    }
  },
  cancelDocumentProposalsForRun: (runId) => {
    const now = Date.now()
    const matching = get().documentProposals.filter(
      (proposal) => proposal.status === 'pending' && proposal.runId === runId,
    )
    for (const proposal of matching) {
      if (!settleProposalResolver(proposal.operationId, 'cancelled')) {
        get().updateDocumentProposalStatus(proposal.operationId, 'cancelled', { updatedAt: now })
      }
    }
  },
  cancelDocumentProposalByOperationId: (operationId) => {
    const now = Date.now()
    const matching = get().documentProposals.filter(
      (proposal) => proposal.status === 'pending' && proposal.operationId === operationId,
    )
    for (const proposal of matching) {
      if (!settleProposalResolver(proposal.operationId, 'cancelled')) {
        get().updateDocumentProposalStatus(proposal.operationId, 'cancelled', { updatedAt: now })
      }
    }
  },
  invalidatePendingDocumentProposals: (reason = 'stale', keepFilePath = null) => {
    const now = Date.now()
    const keepKey = keepFilePath ? pathKey(keepFilePath) : null
    const pending = get().documentProposals.filter((proposal) => {
      if (proposal.status !== 'pending') return false
      if (!keepKey) return true
      const proposalPath = proposal.preview.filePath
      if (!proposalPath) return true
      return pathKey(proposalPath) !== keepKey
    })
    for (const proposal of pending) {
      if (!settleProposalResolver(proposal.operationId, reason)) {
        get().updateDocumentProposalStatus(proposal.operationId, reason, { updatedAt: now })
      }
    }
  },
  clearDocumentProposals: () => {
    for (const [id, resolver] of [...pendingProposalResolvers.entries()]) {
      pendingProposalResolvers.delete(id)
      resolver('cancelled')
    }
    set({ documentProposals: [] })
  },
}))
