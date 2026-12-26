import { create } from 'zustand'
import type {
  AgentAttachment,
  AgentCollaborationEvent,
  AgentConfig,
  AgentEditPolicy,
  ChatMessage,
  DocumentEditCardRecord,
} from '@/types/agent'
import type {
  CodexImportResult,
  ConversationRecord,
  ConversationSummary,
} from '@/types/generated'
import { dedupeAgentAttachments } from '@/lib/agent-attachments'
import { capCollaborationEvents } from '@/lib/collaboration-events'
import { pathKey } from '@/lib/path'

const MAX_CLOSED_RUN_IDS = 64
const MAX_DOCUMENT_EDIT_CARDS = 200
const AGENT_EDIT_POLICY_STORAGE_KEY = 'wae.agentEditPolicy'
const closedRunIds = new Set<string>()

function readPersistedEditPolicy(): AgentEditPolicy {
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      const raw = window.localStorage.getItem(AGENT_EDIT_POLICY_STORAGE_KEY)
      if (raw === 'auto-apply' || raw === 'confirm') return raw
    }
  } catch {
    // Ignore storage failures in restricted contexts.
  }
  return 'confirm'
}

function writePersistedEditPolicy(policy: AgentEditPolicy): void {
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      window.localStorage.setItem(AGENT_EDIT_POLICY_STORAGE_KEY, policy)
    }
  } catch {
    // Ignore storage failures in restricted contexts.
  }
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

function isStaleStreamRun(activeRunId: string | null, runId: string): boolean {
  return (activeRunId !== null && runId !== activeRunId) || closedRunIds.has(runId)
}

interface AgentState {
  agents: AgentConfig[]
  activeAgentId: string | null
  messages: Record<string, ChatMessage[]>
  conversationIds: Record<string, string>
  conversationSummaries: ConversationSummary[]
  codexImportResult: CodexImportResult | null
  isImportingCodex: boolean
  isRunning: boolean
  activeRunId: string | null
  isStopping: boolean
  taskStatus: string
  drafts: Record<string, string>
  attachmentDrafts: Record<string, AgentAttachment[]>
  collaborationEvents: AgentCollaborationEvent[]
  editPolicy: AgentEditPolicy
  documentEditCards: DocumentEditCardRecord[]

  setAgents: (agents: AgentConfig[]) => void
  setActiveAgentId: (id: string | null) => void
  addMessage: (agentId: string, message: ChatMessage) => void
  appendAssistantStream: (agentId: string, streamKey: string, runId: string, content: string) => void
  appendAssistantStreamBatch: (
    entries: ReadonlyArray<{ agentId: string; streamKey: string; runId: string; content: string }>,
  ) => void
  completeAssistantStream: (agentId: string, runIdOrKey: string, message: ChatMessage) => void
  /**
   * Finalizes every streaming bubble belonging to `runId` (or all runs when
   * null), preserving partial text. Empty cancelled bubbles are dropped.
   * wps_06 A4: stop/error used to leave placeholders spinning forever.
   */
  settleStreamingMessages: (runId: string | null, outcome: 'cancelled' | 'error') => void
  clearMessages: (agentId: string) => void
  ensureConversationId: (agentId: string) => string
  loadConversation: (agentId: string, conversation: ConversationRecord) => void
  setConversationSummaries: (summaries: ConversationSummary[]) => void
  upsertConversationSummary: (summary: ConversationSummary) => void
  setCodexImportResult: (result: CodexImportResult | null) => void
  setIsImportingCodex: (value: boolean) => void
  setIsRunning: (v: boolean) => void
  setActiveRunId: (runId: string | null) => void
  setIsStopping: (v: boolean) => void
  setTaskStatus: (status: string) => void
  setDraft: (agentId: string, value: string) => void
  appendDraft: (agentId: string, value: string) => void
  addDraftAttachments: (agentId: string, attachments: AgentAttachment[]) => void
  removeDraftAttachment: (agentId: string, path: string) => void
  clearDraftAttachments: (agentId: string) => void
  addCollaborationEvent: (event: AgentCollaborationEvent) => void
  addCollaborationEventBatch: (events: ReadonlyArray<AgentCollaborationEvent>) => void
  clearCollaborationEvents: () => void
  setEditPolicy: (policy: AgentEditPolicy) => void
  upsertDocumentEditCard: (card: DocumentEditCardRecord) => void
  updateDocumentEditCard: (
    idOrOperationId: string,
    patch: Partial<Pick<DocumentEditCardRecord, 'status' | 'error' | 'rejectedByUser' | 'autoApplied'>>,
  ) => void
  clearDocumentEditCards: (agentId?: string) => void
}

function findDuplicateCollaborationEventIndex(
  events: readonly AgentCollaborationEvent[],
  event: AgentCollaborationEvent,
): number {
  if (!event.operationId) return -1
  for (let i = events.length - 1; i >= 0; i--) {
    const existing = events[i]
    if (
      existing.runId === event.runId
      && existing.operationId === event.operationId
      && existing.type === event.type
    ) {
      return i
    }
  }
  return -1
}

function applyCollaborationEvents(
  current: AgentCollaborationEvent[],
  incoming: ReadonlyArray<AgentCollaborationEvent>,
): AgentCollaborationEvent[] {
  const next = [...current]
  let appended = false
  let owned: Set<number> | null = null
  for (const event of incoming) {
    const duplicateIndex = findDuplicateCollaborationEventIndex(next, event)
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
      next.push(event)
      appended = true
    }
  }
  // wps_06 D2: bounded retention with protected run boundaries and an
  // inserted truncation marker instead of a silent blind slice.
  return appended ? capCollaborationEvents(next) : next
}

export const useAgentStore = create<AgentState>((set, get) => ({
  agents: [],
  activeAgentId: null,
  messages: {},
  conversationIds: {},
  conversationSummaries: [],
  codexImportResult: null,
  isImportingCodex: false,
  isRunning: false,
  activeRunId: null,
  isStopping: false,
  taskStatus: '',
  drafts: {},
  attachmentDrafts: {},
  collaborationEvents: [],
  editPolicy: readPersistedEditPolicy(),
  documentEditCards: [],

  setAgents: (agents) => set({ agents }),
  setActiveAgentId: (id) => set({ activeAgentId: id }),
  addMessage: (agentId, message) =>
    set((state) => ({
      messages: {
        ...state.messages,
        [agentId]: [...(state.messages[agentId] || []), { ...message, timestamp: Date.now() }],
      },
    })),
  appendAssistantStream: (agentId, streamKey, runId, content) => set((state) => {
    if (!content || isStaleStreamRun(state.activeRunId, runId)) return state
    const current = state.messages[agentId] || []
    const index = current.findIndex((message) => message.streamingRunId === streamKey)
    const next = [...current]
    if (index < 0) {
      next.push({
        id: crypto.randomUUID(),
        role: 'assistant',
        content,
        timestamp: Date.now(),
        streamingRunId: streamKey,
        streamingOwnerRunId: runId,
      })
    } else {
      next[index] = { ...next[index], content: `${next[index].content}${content}` }
    }
    return { messages: { ...state.messages, [agentId]: next } }
  }),
  appendAssistantStreamBatch: (entries) => set((state) => {
    if (entries.length === 0) return state
    let nextMessages: Record<string, ChatMessage[]> | null = null
    const now = Date.now()
    for (const entry of entries) {
      if (!entry.content || isStaleStreamRun(state.activeRunId, entry.runId)) continue
      const sourceMessages = nextMessages ?? state.messages
      const current = sourceMessages[entry.agentId] || []
      const index = current.findIndex((message) => message.streamingRunId === entry.streamKey)
      const nextList = [...current]
      if (index < 0) {
        nextList.push({
          id: crypto.randomUUID(),
          role: 'assistant',
          content: entry.content,
          timestamp: now,
          streamingRunId: entry.streamKey,
          streamingOwnerRunId: entry.runId,
        })
      } else {
        nextList[index] = { ...nextList[index], content: `${nextList[index].content}${entry.content}` }
      }
      if (!nextMessages) nextMessages = { ...state.messages }
      nextMessages[entry.agentId] = nextList
    }
    return nextMessages ? { messages: nextMessages } : state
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
    // Carry the placeholder's stable id onto the completed bubble; mint one
    // only when completion arrives without a streamed placeholder.
    const completed = {
      ...message,
      id: index >= 0 ? current[index].id : crypto.randomUUID(),
      timestamp: Date.now(),
      streamingRunId: undefined,
      streamingOwnerRunId: undefined,
    }
    if (index < 0) {
      return { messages: { ...state.messages, [agentId]: [...current, completed] } }
    }
    if (!matchedByRunId) {
      const next = [...current]
      next[index] = completed
      return { messages: { ...state.messages, [agentId]: next } }
    }
    const next = current.flatMap((entry, candidate) => {
      if (candidate === index) return [completed]
      if (entry.streamingOwnerRunId !== runIdOrKey) return [entry]
      if (!entry.content.trim()) return []
      return [{ ...entry, streamingRunId: undefined, streamingOwnerRunId: undefined }]
    })
    return { messages: { ...state.messages, [agentId]: next } }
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
        if (outcome === 'cancelled' && !message.content.trim()) return []
        return [{ ...message, streamingRunId: undefined, streamingOwnerRunId: undefined }]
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
      return {
        messages: { ...state.messages, [agentId]: [] },
        conversationIds: { ...state.conversationIds, [agentId]: crypto.randomUUID() },
      }
    }),
  // wps_09 A-2: the fast path stays outside set(), but the mint is a
  // check-and-set inside the set() callback so two interleaved calls cannot
  // both mint and have the later write win. The authoritative value is read
  // back after set (zustand applies set synchronously).
  ensureConversationId: (agentId) => {
    const existing = get().conversationIds[agentId]
    if (existing) return existing
    set((state) => (
      state.conversationIds[agentId]
        ? state
        : { conversationIds: { ...state.conversationIds, [agentId]: crypto.randomUUID() } }
    ))
    return get().conversationIds[agentId]
  },
  loadConversation: (agentId, conversation) => set((state) => ({
    messages: {
      ...state.messages,
      // ConversationMessage has no renderer id; mint one for the session so
      // loaded bubbles have stable keys for as long as they stay in the store.
      [agentId]: conversation.messages.map(({ attachments, ...message }) => ({
        ...message,
        attachmentPreviews: attachments,
        id: crypto.randomUUID(),
      })),
    },
    conversationIds: {
      ...state.conversationIds,
      [agentId]: conversation.summary.id,
    },
  })),
  setConversationSummaries: (conversationSummaries) => set({ conversationSummaries }),
  upsertConversationSummary: (summary) => set((state) => ({
    conversationSummaries: [
      summary,
      ...state.conversationSummaries.filter((item) => item.id !== summary.id),
    ].sort((left, right) => right.updatedAt - left.updatedAt),
  })),
  setCodexImportResult: (codexImportResult) => set({ codexImportResult }),
  setIsImportingCodex: (isImportingCodex) => set({ isImportingCodex }),
  setIsRunning: (v) => set({ isRunning: v }),
  setActiveRunId: (runId) => set((state) => {
    if (state.activeRunId && state.activeRunId !== runId) {
      markRunClosed(state.activeRunId)
    }
    if (runId) {
      closedRunIds.delete(runId)
    }
    return { activeRunId: runId }
  }),
  setIsStopping: (v) => set({ isStopping: v }),
  setTaskStatus: (status) => set({ taskStatus: status }),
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
  addCollaborationEvent: (event) => set((state) => ({
    collaborationEvents: applyCollaborationEvents(state.collaborationEvents, [event]),
  })),
  addCollaborationEventBatch: (events) => set((state) => (
    events.length === 0
      ? state
      : { collaborationEvents: applyCollaborationEvents(state.collaborationEvents, events) }
  )),
  clearCollaborationEvents: () => set({ collaborationEvents: [] }),
  setEditPolicy: (policy) => {
    writePersistedEditPolicy(policy)
    set({ editPolicy: policy })
  },
  upsertDocumentEditCard: (card) => set((state) => {
    const idx = state.documentEditCards.findIndex(
      (item) => item.id === card.id || (card.operationId && item.operationId === card.operationId),
    )
    const next = idx >= 0
      ? state.documentEditCards.map((item, i) => (i === idx ? { ...item, ...card } : item))
      : [...state.documentEditCards, card]
    const trimmed = next.length > MAX_DOCUMENT_EDIT_CARDS
      ? next.slice(next.length - MAX_DOCUMENT_EDIT_CARDS)
      : next
    return { documentEditCards: trimmed }
  }),
  updateDocumentEditCard: (idOrOperationId, patch) => set((state) => {
    let changed = false
    const next = state.documentEditCards.map((item) => {
      if (item.id !== idOrOperationId && item.operationId !== idOrOperationId && item.requestId !== idOrOperationId) {
        return item
      }
      changed = true
      return { ...item, ...patch }
    })
    return changed ? { documentEditCards: next } : state
  }),
  clearDocumentEditCards: (agentId) => set((state) => {
    if (!agentId) return { documentEditCards: [] }
    const next = state.documentEditCards.filter((item) => item.agentId !== agentId)
    return next.length === state.documentEditCards.length ? state : { documentEditCards: next }
  }),
}))
