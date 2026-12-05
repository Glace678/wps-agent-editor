import { create } from 'zustand'
import type { AgentAttachment, AgentCollaborationEvent, AgentConfig, ChatMessage } from '@/types/agent'
import type {
  CodexImportResult,
  ConversationRecord,
  ConversationSummary,
} from '@/types/generated'
import { dedupeAgentAttachments } from '@/lib/agent-attachments'
import { capCollaborationEvents } from '@/lib/collaboration-events'

// A run can invoke the same agent more than once. Keep every live key for
// settlement, in recency order for the run-id-only completion fallback.
const streamKeysByRun = new Map<string, Map<string, Set<string>>>()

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

  setAgents: (agents: AgentConfig[]) => void
  setActiveAgentId: (id: string | null) => void
  addMessage: (agentId: string, message: ChatMessage) => void
  appendAssistantStream: (agentId: string, streamKey: string, runId: string, content: string) => void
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
  clearCollaborationEvents: () => void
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
    if (!content) return state
    const byAgent = streamKeysByRun.get(runId) ?? new Map<string, Set<string>>()
    const keys = byAgent.get(agentId) ?? new Set<string>()
    keys.delete(streamKey)
    keys.add(streamKey)
    byAgent.set(agentId, keys)
    streamKeysByRun.set(runId, byAgent)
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
      })
    } else {
      next[index] = { ...next[index], content: `${next[index].content}${content}` }
    }
    return { messages: { ...state.messages, [agentId]: next } }
  }),
  completeAssistantStream: (agentId, runIdOrKey, message) => set((state) => {
    const current = state.messages[agentId] || []
    let index = current.findIndex((entry) => entry.streamingRunId === runIdOrKey)
    const byAgent = streamKeysByRun.get(runIdOrKey)
    if (index < 0 && byAgent) {
      // Fall back to the most recent *still-streaming* invocation of this agent.
      const keys = [...(byAgent.get(agentId) ?? [])].reverse()
      for (const key of keys) {
        index = current.findIndex((entry) => entry.streamingRunId === key)
        if (index >= 0) break
      }
    }
    // Carry the placeholder's stable id onto the completed bubble; mint one
    // only when completion arrives without a streamed placeholder.
    const completed = {
      ...message,
      id: index >= 0 ? current[index].id : crypto.randomUUID(),
      timestamp: Date.now(),
      streamingRunId: undefined,
    }
    if (index < 0) {
      return { messages: { ...state.messages, [agentId]: [...current, completed] } }
    }
    const next = [...current]
    next[index] = completed
    return { messages: { ...state.messages, [agentId]: next } }
  }),
  settleStreamingMessages: (runId, outcome) => set((state) => {
    const keysByAgent = runId === null ? undefined : streamKeysByRun.get(runId)
    if (runId === null) streamKeysByRun.clear()
    else streamKeysByRun.delete(runId)

    const messages = { ...state.messages }
    let changed = false
    for (const [agentId, current] of Object.entries(state.messages)) {
      const keys = keysByAgent?.get(agentId)
      if (runId !== null && !keys) continue
      const next: ChatMessage[] = []
      let agentChanged = false
      for (const message of current) {
        if (message.streamingRunId === undefined || (runId !== null && !keys?.has(message.streamingRunId))) {
          next.push(message)
          continue
        }
        agentChanged = true
        // A cancelled bubble with no text never rendered real content.
        if (outcome !== 'cancelled' || message.content.trim() !== '') {
          next.push({ ...message, streamingRunId: undefined })
        }
      }
      if (agentChanged) {
        messages[agentId] = next
        changed = true
      }
    }
    return changed ? { messages } : state
  }),
  clearMessages: (agentId) =>
    set((state) => ({
      messages: { ...state.messages, [agentId]: [] },
      conversationIds: { ...state.conversationIds, [agentId]: crypto.randomUUID() },
    })),
  // wps_09 A-2: the fast path stays outside set(), but the mint is a
  // check-and-set inside the set() callback so two interleaved calls cannot
  // both mint and have the later write win. The authoritative value is read
  // back after set (zustand applies set synchronously).
  ensureConversationId: (agentId) => {
    const existing = get().conversationIds[agentId]
    if (existing) return existing
    set((state) => (
      state.conversationIds[agentId]
        ? {}
        : { conversationIds: { ...state.conversationIds, [agentId]: crypto.randomUUID() } }
    ))
    return get().conversationIds[agentId]
  },
  loadConversation: (agentId, conversation) => set((state) => ({
    messages: {
      ...state.messages,
      // ConversationMessage has no renderer id; mint one for the session so
      // loaded bubbles have stable keys for as long as they stay in the store.
      [agentId]: conversation.messages.map((message) => ({
        ...message,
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
  setActiveRunId: (runId) => set({ activeRunId: runId }),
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
  removeDraftAttachment: (agentId, path) => set((state) => ({
    attachmentDrafts: {
      ...state.attachmentDrafts,
      [agentId]: (state.attachmentDrafts[agentId] || []).filter(
        (attachment) => attachment.path !== path,
      ),
    },
  })),
  clearDraftAttachments: (agentId) => set((state) => ({
    attachmentDrafts: { ...state.attachmentDrafts, [agentId]: [] },
  })),
  addCollaborationEvent: (event) => set((state) => {
    const duplicateIndex = event.operationId
      ? state.collaborationEvents.findIndex((existing) => (
        existing.runId === event.runId
        && existing.operationId === event.operationId
        && existing.type === event.type
        && (event.type === 'agent-stream' || Math.abs(existing.timestamp - event.timestamp) < 2_000)
      ))
      : -1
    if (duplicateIndex >= 0) {
      const collaborationEvents = [...state.collaborationEvents]
      const existing = collaborationEvents[duplicateIndex]
      if (event.type === 'agent-stream') {
        const delta = event.content ?? ''
        // The Tauri Channel delivers each indexed frame in order. Equal text
        // in consecutive frames is not a retransmission (e.g. "ha" + "ha").
        collaborationEvents[duplicateIndex] = {
          ...existing,
          ...event,
          content: `${existing.content ?? ''}${delta}`,
          timestamp: Math.min(existing.timestamp, event.timestamp),
        }
        return { collaborationEvents }
      }
      collaborationEvents[duplicateIndex] = {
        ...existing,
        ...event,
        content: event.content,
        timestamp: Math.min(existing.timestamp, event.timestamp),
      }
      return { collaborationEvents }
    }
    return {
      // wps_06 D2: bounded retention with protected run boundaries and an
      // inserted truncation marker instead of a silent blind slice.
      collaborationEvents: capCollaborationEvents([...state.collaborationEvents, event]),
    }
  }),
  clearCollaborationEvents: () => set({ collaborationEvents: [] }),
}))
