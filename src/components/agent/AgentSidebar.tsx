import { documentBridge } from '@/lightweight-office/agent/document-bridge'
import { useEditorStore } from '@/stores/editor.store'
import { desktopApi, isTauriAvailable } from '@/platform'
import { lazy, Suspense, useEffect, useRef, useState, useCallback } from 'react'
import { useShallow } from 'zustand/react/shallow'
import { Key, PanelRightClose, Users } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { resolveMessagesForConversationSave, useAgentStore } from '@/stores/agent.store'
import { localizeAgentDefaults } from '@/lib/i18n/agent-defaults'
import { useTranslation } from '@/lib/i18n/runtime'
import { AGENT_COLLABORATION_ENABLED } from '@/lib/agent-collaboration'
import {
  getCachedProvider,
  getCachedProviderCatalog,
  invalidateProviderCatalog,
  loadProviderById,
  loadProviderCatalog,
} from '@/lib/provider-catalog-cache'
import {
  DEFAULT_AGENT_REASONING,
  normalizeReasoningForProfile,
  resolveAgentReasoningProfile,
} from '@/lib/agent-reasoning'
import {
  APP_MENU_NEW_AGENT_EVENT,
  APP_MENU_RUN_MULTI_AGENT_EVENT,
} from '@/lib/app-menu-events'
import { openAgentAssistant } from '@/lib/code-editor-events'
import { AgentList } from './AgentList'
import { AgentChat } from './AgentChat'
import { TaskStatus } from './TaskStatus'
import {
  createStopIntentLatch,
  formatInvocationStreamKey,
  parseStreamOperationKey,
  persistedMessages,
  resolveAgentError,
  settleSingleAgentTurn,
} from '@/lib/agent-turn-settlement'
import {
  type ActiveAgentRunMeta,
  clearLastConversationId,
  clearLastConversationIdIfMatches,
  flushActiveAgentRun,
  readLastActiveAgentId,
  registerAgentLifecycleFlusher,
  restoreLastAgentConversation,
  setLastConversationId,
  STREAM_FLUSH_FALLBACK_MS,
  writeLastActiveAgentId,
} from '@/lib/agent-session-lifecycle'
import { isWindowEffectivelyHidden, subscribeWindowOccluded } from '@/lib/window-events'
import type { AgentAttachment, AgentCollaborationEvent, AgentConfig, AgentReasoningSelection, ChatMessage, CollaborationMode } from '@/types/agent'
import type { ProviderDefinition } from '@/types/provider'

// Settings and multi-agent collaboration UI are not part of the first workspace paint.
const AgentConfigDialog = lazy(() => import('./AgentConfigDialog').then((m) => ({ default: m.AgentConfigDialog })))
const ProviderSettings = lazy(() => import('./ProviderSettings').then((m) => ({ default: m.ProviderSettings })))
const CollaborationConfigDialog = lazy(() => import('./CollaborationConfigDialog').then((m) => ({ default: m.CollaborationConfigDialog })))
const CollaborationChat = lazy(() => import('./CollaborationChat').then((m) => ({ default: m.CollaborationChat })))

const emptyEvents: AgentCollaborationEvent[] = []
let codexAutoImportStarted = false

interface AgentSidebarProps {
  /** 折叠右侧 Agent 助手侧栏 */
  onCollapse?: () => void
}

export function AgentSidebar({ onCollapse }: AgentSidebarProps) {
  const { language, t } = useTranslation()
  const [collaborationMode, setCollaborationMode] = useState<CollaborationMode | null>(null)
  const collaborationModeRef = useRef<CollaborationMode | null>(null)
  collaborationModeRef.current = collaborationMode
  const {
    setAgents, setActiveAgentId, addMessage, appendAssistantStreamBatch, completeAssistantStream, settleStreamingMessages,
    setIsRunning, setActiveRunId, setIsStopping, setTaskStatus,
    ensureConversationId, clearMessages, loadConversation,
    setConversationSummaries, upsertConversationSummary,
    setCodexImportResult, setIsImportingCodex,
    addCollaborationEvent, addCollaborationEventBatch, clearCollaborationEvents,
  } = useAgentStore.getState()
  const {
    agents, activeAgentId, activeConversationId, conversationSummaries,
    codexImportResult, isImportingCodex, isRunning, taskStatus, taskStatusTone, taskStatusRetryable,
    activeRunId, isStopping,
  } = useAgentStore(useShallow((state) => ({
    agents: state.agents, activeAgentId: state.activeAgentId,
    activeConversationId: state.activeAgentId ? state.conversationIds[state.activeAgentId] : undefined,
    conversationSummaries: state.conversationSummaries, codexImportResult: state.codexImportResult,
    isImportingCodex: state.isImportingCodex, isRunning: state.isRunning, taskStatus: state.taskStatus,
    taskStatusTone: state.taskStatusTone, taskStatusRetryable: state.taskStatusRetryable,
    activeRunId: state.activeRunId, isStopping: state.isStopping,
  })))
  const collaborationEvents = useAgentStore((state) => collaborationMode ? state.collaborationEvents : emptyEvents)
  const [editingAgent, setEditingAgent] = useState<AgentConfig | null>(null)
  const [showConfig, setShowConfig] = useState(false)
  const [showProviderSettings, setShowProviderSettings] = useState(false)
  const [resumeAgentConfig, setResumeAgentConfig] = useState(false)
  const [showCollaborationConfig, setShowCollaborationConfig] = useState(false)
  const [providers, setProviders] = useState<ProviderDefinition[]>(() => getCachedProviderCatalog() ?? [])
  const pendingStreamDeltasRef = useRef<Map<string, {
    agentId: string
    streamKey: string
    runId: string
    content: string
  }>>(new Map())
  const streamFlushRafRef = useRef<number | null>(null)
  const streamFlushTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const pendingCollaborationEventsRef = useRef<AgentCollaborationEvent[]>([])
  const collaborationFlushRafRef = useRef<number | null>(null)
  const conversationsLoadedRef = useRef(false)
  const [agentsLoaded, setAgentsLoaded] = useState(false)
  const [conversationsLoaded, setConversationsLoaded] = useState(false)
  const loadRequestSeqRef = useRef(0)
  const isDeletingConversationRef = useRef(false)
  const pendingCancelRef = useRef<{ runId: string; promise: Promise<void> } | null>(null)
  const activeRunMetaRef = useRef<ActiveAgentRunMeta | null>(null)
  const inFlightPersistRef = useRef<Promise<unknown> | null>(null)
  const userInteractedAgentsRef = useRef<Set<string>>(new Set())
  const restoredAgentsRef = useRef<Set<string>>(new Set())
  const stopLatchRef = useRef(createStopIntentLatch())

  const flushPendingStreamDeltas = useCallback(() => {
    if (streamFlushRafRef.current !== null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(streamFlushRafRef.current)
    }
    streamFlushRafRef.current = null
    if (streamFlushTimerRef.current !== null) {
      clearTimeout(streamFlushTimerRef.current)
      streamFlushTimerRef.current = null
    }
    if (pendingStreamDeltasRef.current.size === 0) return
    const batch = [...pendingStreamDeltasRef.current.values()]
    pendingStreamDeltasRef.current.clear()
    appendAssistantStreamBatch(batch)
  }, [appendAssistantStreamBatch])

  const flushPendingCollaborationEvents = useCallback(() => {
    if (collaborationFlushRafRef.current !== null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(collaborationFlushRafRef.current)
    }
    collaborationFlushRafRef.current = null
    if (pendingCollaborationEventsRef.current.length === 0) return
    const batch = pendingCollaborationEventsRef.current
    pendingCollaborationEventsRef.current = []
    addCollaborationEventBatch(batch)
  }, [addCollaborationEventBatch])

  useEffect(() => () => {
    if (streamFlushRafRef.current !== null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(streamFlushRafRef.current)
      streamFlushRafRef.current = null
    }
    if (streamFlushTimerRef.current !== null) {
      clearTimeout(streamFlushTimerRef.current)
      streamFlushTimerRef.current = null
    }
    pendingStreamDeltasRef.current.clear()
    flushPendingCollaborationEvents()
    const currentRunId = useAgentStore.getState().activeRunId
    if (currentRunId) {
      documentBridge.endRun(currentRunId)
      if (isTauriAvailable()) {
        void desktopApi.agents.cancel(currentRunId).catch((error) => {
          console.warn('[AgentSidebar] Failed to cancel active run on unmount:', error)
        })
      }
    }
  }, [flushPendingCollaborationEvents])

  useEffect(() => {
    const flushOnVisibilityOrOcclusion = () => {
      flushPendingStreamDeltas()
      flushPendingCollaborationEvents()
    }
    if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
      document.addEventListener('visibilitychange', flushOnVisibilityOrOcclusion)
    }
    const unsubscribeOccluded = subscribeWindowOccluded(() => {
      flushOnVisibilityOrOcclusion()
    })
    return () => {
      if (typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
        document.removeEventListener('visibilitychange', flushOnVisibilityOrOcclusion)
      }
      unsubscribeOccluded()
    }
  }, [flushPendingCollaborationEvents, flushPendingStreamDeltas])

  const ensureProvidersLoaded = useCallback((force = false) => {
    if (!isTauriAvailable()) return
    void loadProviderCatalog({ force }).then((list) => {
      setProviders(list)
    }).catch(() => {
      // Keep previously loaded providers on transient IPC failures.
    })
  }, [])

  const refreshConversations = useCallback(async () => {
    conversationsLoadedRef.current = true
    const summaries = await desktopApi.agents.conversations.list()
    setConversationSummaries(summaries)
    setConversationsLoaded(true)
    return summaries
  }, [setConversationSummaries])

  const handleImportCodex = useCallback(async () => {
    if (useAgentStore.getState().isImportingCodex) return
    setIsImportingCodex(true)
    try {
      const result = await desktopApi.agents.conversations.importCodex()
      setCodexImportResult(result)
      await refreshConversations()
    } finally {
      setIsImportingCodex(false)
    }
  }, [refreshConversations, setCodexImportResult, setIsImportingCodex])

  const triggerAutoCodexImport = useCallback(() => {
    if (!isTauriAvailable() || codexAutoImportStarted) return
    codexAutoImportStarted = true
    void handleImportCodex().catch((error) => {
      console.error('[AgentSidebar] Automatic Codex import failed:', error)
    })
  }, [handleImportCodex])

  const handleOpenHistory = useCallback(() => {
    if (!isTauriAvailable()) return
    if (!conversationsLoadedRef.current) {
      void refreshConversations().catch((error) => {
        console.error('[AgentSidebar] Failed to load conversations:', error)
      })
    }
    triggerAutoCodexImport()
  }, [refreshConversations, triggerAutoCodexImport])

  const persistConversation = useCallback(async (
    conversationId: string,
    history: ChatMessage[],
  ) => {
    const task = (async () => {
      const messagesToSave = await resolveMessagesForConversationSave(
        conversationId,
        persistedMessages(history),
        {
          isTruncated: (id) => useAgentStore.getState().isConversationTruncated(id),
          getConversation: (id) => desktopApi.agents.conversations.get(id),
        },
      )
      const record = await desktopApi.agents.conversations.save({
        id: conversationId,
        messages: messagesToSave,
      })
      upsertConversationSummary(record.summary)
      return record
    })()
    inFlightPersistRef.current = task
    try {
      return await task
    } finally {
      if (inFlightPersistRef.current === task) {
        inFlightPersistRef.current = null
      }
    }
  }, [upsertConversationSummary])

  useEffect(() => registerAgentLifecycleFlusher(async () => {
    await flushActiveAgentRun({
      getActiveRunId: () => useAgentStore.getState().activeRunId,
      setActiveRunId,
      latchStop: (runId) => stopLatchRef.current.latch(runId),
      setIsStopping,
      endRun: (runId) => documentBridge.endRun(runId),
      cancelRun: async (runId) => {
        if (pendingCancelRef.current?.runId === runId) {
          await pendingCancelRef.current.promise
          return
        }
        if (!isTauriAvailable()) return
        const result = await desktopApi.agents.cancel(runId)
        if (result?.alreadyFinished) {
          stopLatchRef.current.markAlreadyFinished(runId)
        }
      },
      flushPendingStreamDeltas,
      flushPendingCollaborationEvents,
      settleStreamingMessages,
      getActiveRunMeta: () => activeRunMetaRef.current,
      getAgentMessages: (agentId) => useAgentStore.getState().messages[agentId] || [],
      persistConversation,
      awaitInFlightPersist: async () => {
        if (inFlightPersistRef.current) {
          await inFlightPersistRef.current
        }
      },
      onCancelError: (error) => {
        console.warn('[AgentSidebar] Failed to cancel active run during lifecycle flush:', error)
      },
      onPersistError: (error) => {
        console.warn('[AgentSidebar] Failed to persist conversation during lifecycle flush:', error)
      },
    })
  }), [
    flushPendingCollaborationEvents,
    flushPendingStreamDeltas,
    persistConversation,
    setActiveRunId,
    setIsStopping,
    settleStreamingMessages,
  ])

  useEffect(() => {
    if (!isTauriAvailable()) return
    let cancelled = false
    void desktopApi.agents.list().then((list) => {
      if (cancelled) return
      const localized = list.map((agent) => localizeAgentDefaults(agent, language))
      setAgents(localized)
      if (!useAgentStore.getState().activeAgentId) {
        const savedAgentId = readLastActiveAgentId()
        if (savedAgentId) {
          if (localized.some((agent) => agent.id === savedAgentId)) {
            setActiveAgentId(savedAgentId)
          } else {
            writeLastActiveAgentId(null)
          }
        }
      }
      setAgentsLoaded(true)
    }).catch((error: unknown) => {
      if (!cancelled) console.error('[AgentSidebar] Failed to load agents:', error)
    })
    return () => { cancelled = true }
  }, [language, setActiveAgentId, setAgents])

  // Defer conversation list until after initial shell paint (or immediately when
  // the user opens Chat History). Codex disk import runs strictly on demand when
  // Chat History is opened (or triggered manually), avoiding idle disk scans.
  useEffect(() => {
    if (!isTauriAvailable()) return
    let cancelled = false
    const idleWindow = window as Window & {
      requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number
      cancelIdleCallback?: (id: number) => void
    }

    let listIdleId: number | null = null
    let listTimer: number | null = null
    const runList = () => {
      if (cancelled || conversationsLoadedRef.current) return
      void refreshConversations().catch((error) => {
        if (!cancelled) console.error('[AgentSidebar] Failed to load conversations:', error)
      })
    }
    if (typeof idleWindow.requestIdleCallback === 'function') {
      listIdleId = idleWindow.requestIdleCallback(runList, { timeout: 1500 })
    } else {
      listTimer = window.setTimeout(runList, 400)
    }

    return () => {
      cancelled = true
      if (listIdleId !== null) idleWindow.cancelIdleCallback?.(listIdleId)
      if (listTimer !== null) window.clearTimeout(listTimer)
    }
  }, [refreshConversations])

  // Restore the last active conversation after agents and summaries load on mount,
  // unless the user already started a new chat or active run.
  useEffect(() => {
    if (!isTauriAvailable() || !agentsLoaded || !conversationsLoaded || !activeAgentId) return
    if (restoredAgentsRef.current.has(activeAgentId)) return
    restoredAgentsRef.current.add(activeAgentId)
    let cancelled = false
    const targetAgentId = activeAgentId
    void restoreLastAgentConversation({
      agentId: targetAgentId,
      summaries: useAgentStore.getState().conversationSummaries,
      hasUserInteracted: () => userInteractedAgentsRef.current.has(targetAgentId),
      isRunning: () => {
        const s = useAgentStore.getState()
        return s.isRunning || s.activeRunId !== null
      },
      hasExistingMessages: () => (useAgentStore.getState().messages[targetAgentId]?.length ?? 0) > 0,
      isStillActiveAgent: () => !cancelled && useAgentStore.getState().activeAgentId === targetAgentId,
      beginLoadRequest: () => ++loadRequestSeqRef.current,
      isCurrentLoadRequest: (seq) => loadRequestSeqRef.current === seq,
      getConversation: (conversationId) => desktopApi.agents.conversations.get(conversationId),
      applyConversation: (agentId, conversation) => {
        loadConversation(agentId, conversation)
        clearCollaborationEvents()
      },
      onError: (error) => {
        console.warn('[AgentSidebar] Failed to restore last conversation:', error)
      },
    })
    return () => {
      cancelled = true
    }
  }, [activeAgentId, agentsLoaded, clearCollaborationEvents, conversationsLoaded, loadConversation])

  // Defer the full 5,485-model provider catalog IPC off the cold-start critical
  // path; load lazily on idle or immediately when collaboration/dialogs need it.
  useEffect(() => {
    if (!isTauriAvailable()) return
    let cancelled = false
    const idleWindow = window as Window & {
      requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number
      cancelIdleCallback?: (id: number) => void
    }
    const load = () => {
      if (cancelled) return
      void loadProviderCatalog().then((list) => {
        if (!cancelled) setProviders(list)
      }).catch(() => {
        if (!cancelled) setProviders([])
      })
    }
    if (typeof idleWindow.requestIdleCallback === 'function') {
      const id = idleWindow.requestIdleCallback(load, { timeout: 3500 })
      return () => {
        cancelled = true
        idleWindow.cancelIdleCallback?.(id)
      }
    }
    const timer = window.setTimeout(load, 2500)
    return () => {
      cancelled = true
      window.clearTimeout(timer)
    }
  }, [])

  useEffect(() => {
    if (showCollaborationConfig || collaborationMode) {
      ensureProvidersLoaded()
    }
  }, [collaborationMode, ensureProvidersLoaded, showCollaborationConfig])

  const handleAgentEvent = useCallback((event: AgentCollaborationEvent) => {
    // Skip storing collaboration timeline frames during single-agent chats.
    if (collaborationModeRef.current !== null) {
      pendingCollaborationEventsRef.current.push(event)
      if (typeof requestAnimationFrame === 'function') {
        if (collaborationFlushRafRef.current === null) {
          collaborationFlushRafRef.current = requestAnimationFrame(flushPendingCollaborationEvents)
        }
      } else {
        flushPendingCollaborationEvents()
      }
    }
    if (event.type === 'agent-stream' && event.agentId && event.content) {
      // wps_06 E1: key per invocation so concurrent delegations to the same
      // peer do not interleave into one bubble. operationId form:
      // `stream:{agentId}:{invocationToken}:{round}` (right-aligned so colons
      // inside `agentId` remain intact).
      const streamKey = parseStreamOperationKey(event.operationId, event.runId)
      const bucketKey = `${event.agentId}\0${streamKey}\0${event.runId}`
      const existing = pendingStreamDeltasRef.current.get(bucketKey)
      if (existing) {
        existing.content += event.content
      } else {
        pendingStreamDeltasRef.current.set(bucketKey, {
          agentId: event.agentId,
          streamKey,
          runId: event.runId,
          content: event.content,
        })
      }
      if (typeof requestAnimationFrame === 'function') {
        if (!isWindowEffectivelyHidden() && streamFlushRafRef.current === null) {
          streamFlushRafRef.current = requestAnimationFrame(flushPendingStreamDeltas)
        }
        if (streamFlushTimerRef.current === null) {
          streamFlushTimerRef.current = setTimeout(flushPendingStreamDeltas, STREAM_FLUSH_FALLBACK_MS)
        }
      } else {
        flushPendingStreamDeltas()
      }
    }
  }, [flushPendingCollaborationEvents, flushPendingStreamDeltas])

  const activeAgent = agents.find((a) => a.id === activeAgentId)

  const handleSend = useCallback(async (content: string, attachments: AgentAttachment[]) => {
    if (!activeAgentId || useAgentStore.getState().isRunning || (!content.trim() && !attachments.length)) return
    const runId = crypto.randomUUID()
    documentBridge.beginRun(runId, useEditorStore.getState().currentFile)
    const userMessage: ChatMessage = {
      id: crypto.randomUUID(),
      role: 'user',
      content,
      attachments,
      timestamp: Date.now(),
    }
    // Review §01-9: snapshot the conversation history synchronously from the
    // store instead of the subscribed `messages` closure, which can be stale if
    // a stream event landed between render and send. Snapshot BEFORE addMessage
    // so the just-created userMessage is appended to history exactly once.
    const history = [...(useAgentStore.getState().messages[activeAgentId] || []), userMessage]
    addMessage(activeAgentId, userMessage)
    clearCollaborationEvents()
    setIsRunning(true)
    setActiveRunId(runId)
    setIsStopping(false)
    setTaskStatus(t('agentUi.processing'), 'running')

    const conversationId = ensureConversationId(activeAgentId)
    userInteractedAgentsRef.current.add(activeAgentId)
    setLastConversationId(activeAgentId, conversationId)
    writeLastActiveAgentId(activeAgentId)

    try {
      // Overlap initial user-turn disk write with the model request to cut TTFT,
      // awaiting it before writing the completed turn so disk ordering holds.
      const initialPersist = persistConversation(conversationId, history).catch((persistError) => {
        console.error('[AgentSidebar] Failed to persist initial conversation turn:', persistError)
      })
      activeRunMetaRef.current = {
        runId,
        agentId: activeAgentId,
        conversationId,
        initialPersist,
      }
      await settleSingleAgentTurn({
        agentId: activeAgentId,
        conversationId,
        runId,
        history,
        initialPersist,
        executeChat: async () => {
          const { result } = await desktopApi.agents.chat({
            agentId: activeAgentId,
            messages: history,
            conversationId,
            runId,
            onEvent: handleAgentEvent,
          })
          return result
        },
        isStopLatched: () => stopLatchRef.current.isLatched(runId) || useAgentStore.getState().isStopping,
        isCancelAlreadyFinished: () => stopLatchRef.current.isAlreadyFinished(runId),
        awaitPendingCancel: async () => {
          if (pendingCancelRef.current?.runId === runId) {
            await pendingCancelRef.current.promise
          }
        },
        flushPendingStreamDeltas,
        completeAssistantStream,
        settleStreamingMessages,
        getAgentMessages: (agentId) => useAgentStore.getState().messages[agentId] || [],
        persistConversation,
        setTaskStatus,
        labels: {
          stopped: t('codeEditor.stopDebug'),
          completed: t('agentUi.completed'),
          documentOperationsCompleted: (count) => t('agentUi.documentOperationsCompleted', { count }),
          requestFailed: (error) => t('agentUi.requestFailed', { error }),
          requestFailedGeneric: t('agentUi.requestFailedGeneric'),
        },
        onChatError: (err) => {
          console.error('[AgentSidebar] chat request failed:', err)
        },
        onPersistError: (context, persistError) => {
          console.warn(`[AgentSidebar] Failed to persist ${context} conversation turn:`, persistError)
        },
      })
    } catch (err) {
      console.error('[AgentSidebar] chat send failed:', err)
      if (stopLatchRef.current.isLatched(runId) || useAgentStore.getState().isStopping) {
        setTaskStatus(t('codeEditor.stopDebug'), 'stopped')
      } else {
        const resolved = resolveAgentError(err, 'agents_chat')
        const statusText = resolved.message
          ? t('agentUi.requestFailed', { error: resolved.message })
          : t('agentUi.requestFailedGeneric')
        setTaskStatus(statusText, 'error', { retryable: resolved.retryable })
      }
    } finally {
      flushPendingStreamDeltas()
      documentBridge.endRun(runId)
      // wps_06 A4: settle any streaming placeholder the result paths did
      // not — user stop and the outer catch used to leave it spinning.
      const wasStopped = stopLatchRef.current.isLatched(runId) || useAgentStore.getState().isStopping
      settleStreamingMessages(runId, wasStopped ? 'cancelled' : 'error')
      stopLatchRef.current.clear(runId)
      if (activeRunMetaRef.current?.runId === runId) {
        activeRunMetaRef.current = null
      }
      setIsRunning(false)
      setActiveRunId(null)
      setIsStopping(false)
    }
  }, [activeAgentId, addMessage, clearCollaborationEvents, completeAssistantStream, ensureConversationId, flushPendingStreamDeltas, handleAgentEvent, persistConversation, settleStreamingMessages, setActiveRunId, setIsRunning, setIsStopping, setTaskStatus, t])

  const handleLoadConversation = useCallback(async (conversationId: string) => {
    if (!activeAgentId || isRunning || useAgentStore.getState().isRunning) return
    const requestSeq = ++loadRequestSeqRef.current
    const targetAgentId = activeAgentId
    userInteractedAgentsRef.current.add(targetAgentId)
    const conversation = await desktopApi.agents.conversations.get(conversationId)
    const state = useAgentStore.getState()
    if (
      loadRequestSeqRef.current !== requestSeq
      || state.activeAgentId !== targetAgentId
      || state.isRunning
    ) {
      return
    }
    loadConversation(targetAgentId, conversation)
    setLastConversationId(targetAgentId, conversation.summary.id)
    writeLastActiveAgentId(targetAgentId)
    clearCollaborationEvents()
    setTaskStatus(t('agentUi.conversationLoaded', { title: conversation.summary.title }), 'success')
  }, [activeAgentId, clearCollaborationEvents, isRunning, loadConversation, setTaskStatus, t])

  const handleNewConversation = useCallback(() => {
    if (!activeAgentId || isRunning) return
    loadRequestSeqRef.current += 1
    userInteractedAgentsRef.current.add(activeAgentId)
    clearLastConversationId(activeAgentId)
    clearMessages(activeAgentId)
    clearCollaborationEvents()
    setTaskStatus('')
  }, [activeAgentId, clearCollaborationEvents, clearMessages, isRunning, setTaskStatus])

  const handleDeleteConversation = useCallback(async () => {
    if (
      !activeAgentId
      || !activeConversationId
      || isRunning
      || useAgentStore.getState().isRunning
      || isDeletingConversationRef.current
    ) {
      return
    }
    isDeletingConversationRef.current = true
    try {
      const targetAgentId = activeAgentId
      const targetConversationId = activeConversationId
      const deleteSeq = ++loadRequestSeqRef.current
      userInteractedAgentsRef.current.add(targetAgentId)
      await desktopApi.agents.conversations.delete(targetConversationId)
      clearLastConversationId(targetAgentId)
      clearLastConversationIdIfMatches(targetConversationId)
      setConversationSummaries(
        useAgentStore.getState().conversationSummaries.filter((item) => item.id !== targetConversationId),
      )
      try {
        await refreshConversations()
      } catch (error) {
        console.warn('[AgentSidebar] Failed to refresh conversations after delete:', error)
      }
      if (
        loadRequestSeqRef.current === deleteSeq
        && useAgentStore.getState().activeAgentId === targetAgentId
      ) {
        clearMessages(targetAgentId)
        clearCollaborationEvents()
        setTaskStatus('')
      }
    } finally {
      isDeletingConversationRef.current = false
    }
  }, [activeAgentId, activeConversationId, clearCollaborationEvents, clearMessages, isRunning, refreshConversations, setConversationSummaries, setTaskStatus])

  const handleMultiAgent = useCallback(async (
    task: string,
    agentIds: string[],
    rootAgentId: string,
    mode: CollaborationMode,
  ) => {
    if (!AGENT_COLLABORATION_ENABLED || useAgentStore.getState().isRunning || !task.trim()) return
    if (agentIds.length < 2) {
      setTaskStatus(t('agentUi.enableAtLeastTwo'), 'error')
      return
    }

    setIsRunning(true)
    const runId = crypto.randomUUID()
    documentBridge.beginRun(runId, useEditorStore.getState().currentFile)
    setActiveRunId(runId)
    setIsStopping(false)
    flushPendingCollaborationEvents()
    clearCollaborationEvents()
    collaborationModeRef.current = mode
    setCollaborationMode(mode)
    setTaskStatus(t('agentUi.collaborating'), 'running')

    try {
      const { result: results } = await desktopApi.agents.runTask({
        agentIds,
        task,
        runId,
        rootAgentId,
        mode,
        onEvent: handleAgentEvent,
      })
      flushPendingCollaborationEvents()
      flushPendingStreamDeltas()
      if (stopLatchRef.current.isLatched(runId) && pendingCancelRef.current?.runId === runId) {
        await pendingCancelRef.current.promise.catch(() => {})
      }
      for (const result of results) {
        completeAssistantStream(
          result.agentId,
          formatInvocationStreamKey(result.agentId, result.invocationToken),
          {
            role: 'assistant',
            content: result.response,
            cacheUsage: result.cacheUsage,
            providerId: result.providerId,
            model: result.model,
          },
        )
      }
      // wps_06 B2: a stopped run may return partial results; missing peers
      // are settled as cancelled by the finally block.
      const stoppedBeforeCompletion = (stopLatchRef.current.isLatched(runId) || useAgentStore.getState().isStopping)
        && !stopLatchRef.current.isAlreadyFinished(runId)
      if (stoppedBeforeCompletion) {
        setTaskStatus(t('codeEditor.stopDebug'), 'stopped')
      } else {
        setTaskStatus(t('agentUi.collaborationCompleted', { count: results.length }), 'success')
      }
    } catch (err) {
      console.error('[AgentSidebar] collaboration request failed:', err)
      flushPendingCollaborationEvents()
      const wasStopping = stopLatchRef.current.isLatched(runId) || useAgentStore.getState().isStopping
      if (wasStopping) {
        setTaskStatus(t('codeEditor.stopDebug'), 'stopped')
      } else {
        const resolved = resolveAgentError(err, 'agents_run_task')
        const detail = resolved.message || t('agentUi.requestFailedGeneric')
        setTaskStatus(
          t('agentUi.collaborationFailed', { error: detail }),
          'error',
          { retryable: resolved.retryable },
        )
        const currentEvents = useAgentStore.getState().collaborationEvents
        const hasRecordedError = currentEvents.some(
          (event) => event.runId === runId && event.type === 'error',
        )
        if (!hasRecordedError) {
          const existingRunEvent = currentEvents.find((event) => event.runId === runId)
          addCollaborationEvent({
            runId,
            windowLabel: existingRunEvent?.windowLabel ?? 'main',
            type: 'error',
            timestamp: Date.now(),
            error: detail,
          })
        }
      }
    } finally {
      flushPendingCollaborationEvents()
      flushPendingStreamDeltas()
      documentBridge.endRun(runId)
      // wps_06 A4: agents missing from the results (cancelled, failed, or
      // never reached) keep their streaming bubble until this safety net.
      const wasStopped = stopLatchRef.current.isLatched(runId) || useAgentStore.getState().isStopping
      settleStreamingMessages(runId, wasStopped ? 'cancelled' : 'error')
      stopLatchRef.current.clear(runId)
      setIsRunning(false)
      setActiveRunId(null)
      setIsStopping(false)
    }
  }, [addCollaborationEvent, clearCollaborationEvents, completeAssistantStream, flushPendingCollaborationEvents, flushPendingStreamDeltas, handleAgentEvent, settleStreamingMessages, setActiveRunId, setCollaborationMode, setIsRunning, setIsStopping, setTaskStatus, t])

  const handleCloseCollaboration = useCallback(() => {
    flushPendingCollaborationEvents()
    collaborationModeRef.current = null
    setCollaborationMode(null)
    clearCollaborationEvents()
    setTaskStatus('')
  }, [clearCollaborationEvents, flushPendingCollaborationEvents, setTaskStatus])

  const handleStop = useCallback(() => {
    if (!activeRunId || isStopping || stopLatchRef.current.isLatched(activeRunId)) return
    const targetRunId = activeRunId
    // Latch stop intent for this run so cancel returning alreadyFinished or
    // rejecting cannot clear stop handling before handleSend settles output.
    stopLatchRef.current.latch(targetRunId)
    flushPendingCollaborationEvents()
    flushPendingStreamDeltas()
    setIsStopping(true)
    setTaskStatus(t('agentUi.processing'), 'running')
    const cancelPromise = desktopApi.agents.cancel(targetRunId).then((result) => {
      if (result?.alreadyFinished) {
        stopLatchRef.current.markAlreadyFinished(targetRunId)
      }
    }).catch((error) => {
      console.error('[AgentSidebar] cancel request failed:', error)
    }).finally(() => {
      if (pendingCancelRef.current?.runId === targetRunId) {
        pendingCancelRef.current = null
      }
    })
    pendingCancelRef.current = { runId: targetRunId, promise: cancelPromise }
  }, [activeRunId, flushPendingCollaborationEvents, flushPendingStreamDeltas, isStopping, setIsStopping, setTaskStatus, t])

  const handleNewAgent = useCallback(() => {
    const newAgent: AgentConfig = {
      id: crypto.randomUUID(),
      name: t('agents.newAgent'),
      role: t('agents.customAssistant'),
      systemPrompt: t('agents.customAssistantPrompt'),
      providerId: 'deepseek',
      model: 'deepseek-chat',
      reasoning: { kind: 'auto' },
      color: '#6366f1',
      enabled: true,
    }
    setEditingAgent(newAgent)
    setShowConfig(true)
  }, [t])

  useEffect(() => {
    const openNewAgent = () => handleNewAgent()
    const runMultiAgent = () => setShowCollaborationConfig(true)
    window.addEventListener(APP_MENU_NEW_AGENT_EVENT, openNewAgent)
    if (AGENT_COLLABORATION_ENABLED) {
      window.addEventListener(APP_MENU_RUN_MULTI_AGENT_EVENT, runMultiAgent)
    }
    return () => {
      window.removeEventListener(APP_MENU_NEW_AGENT_EVENT, openNewAgent)
      if (AGENT_COLLABORATION_ENABLED) {
        window.removeEventListener(APP_MENU_RUN_MULTI_AGENT_EVENT, runMultiAgent)
      }
    }
  }, [handleNewAgent])

  const handleSaveAgent = useCallback(async (agent: AgentConfig) => {
    const updated = await desktopApi.agents.save(agent)
    setAgents(updated.map((item) => localizeAgentDefaults(item, language)))
    if (!activeAgentId) {
      setActiveAgentId(agent.id)
      writeLastActiveAgentId(agent.id)
    }
    openAgentAssistant()
  }, [activeAgentId, language, setActiveAgentId, setAgents])

  const handleSelectAgent = useCallback((agentId: string) => {
    if (isRunning || useAgentStore.getState().isRunning) return
    setActiveAgentId(agentId)
    writeLastActiveAgentId(agentId)
  }, [isRunning, setActiveAgentId])

  const handleSelectModel = useCallback(async (providerId: string, model: string) => {
    if (!activeAgent) return
    let provider = getCachedProvider(providerId)
    if (!provider) {
      try {
        provider = await loadProviderById(providerId)
      } catch {
        provider = null
      }
    }
    const reasoning = provider
      ? normalizeReasoningForProfile(resolveAgentReasoningProfile(provider, model), activeAgent.reasoning)
      : DEFAULT_AGENT_REASONING
    await handleSaveAgent({ ...activeAgent, providerId, model, reasoning })
  }, [activeAgent, handleSaveAgent])

  const handleSelectReasoning = useCallback(async (reasoning: AgentReasoningSelection) => {
    if (!activeAgent) return
    await handleSaveAgent({ ...activeAgent, reasoning })
  }, [activeAgent, handleSaveAgent])

  return (
    <aside className="flex h-full min-h-0 w-full flex-col overflow-hidden bg-sidebar">
      {collaborationMode ? (
        <Suspense fallback={<div className="flex flex-1" />}>
          <CollaborationChat
            events={collaborationEvents}
            agents={agents}
            providers={providers}
            mode={collaborationMode}
            isRunning={isRunning}
            isStopping={isStopping}
            onStop={handleStop}
            onClose={handleCloseCollaboration}
          />
        </Suspense>
      ) : (
        <>
        {/* Top Header Bar */}
        <div className="flex h-9 shrink-0 items-center justify-between gap-1 border-b border-border/50 bg-background/40 px-2.5 backdrop-blur-xs">
          <div className="flex min-w-0 items-center gap-1.5">
            {onCollapse && (
              <Tooltip>
                <TooltipTrigger asChild>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon"
                    className="h-6 w-6 shrink-0 rounded-md text-muted-foreground hover:bg-accent hover:text-foreground"
                    onClick={onCollapse}
                    aria-label={t('appShell.collapseAgentAssistant')}
                  >
                    <PanelRightClose className="h-3.5 w-3.5" />
                  </Button>
                </TooltipTrigger>
                <TooltipContent side="bottom" className="whitespace-nowrap rounded-xl border bg-popover px-3 py-1 text-center text-[11px] font-medium text-popover-foreground shadow-md">
                  {t('appShell.collapseAgentAssistant')}
                </TooltipContent>
              </Tooltip>
            )}
            <span className="truncate text-xs font-semibold tracking-wide text-foreground">
              {t('agentUi.assistantTitle')}
            </span>
          </div>

          <div className="flex shrink-0 items-center gap-1">
            <Tooltip>
              <TooltipTrigger asChild>
                <Button
                  variant="ghost"
                  size="icon"
                  className="h-6 w-6 rounded-md text-muted-foreground hover:bg-accent hover:text-foreground"
                  onClick={() => setShowProviderSettings(true)}
                  aria-label={t('providerSettings.title')}
                >
                  <Key className="h-3.5 w-3.5" />
                </Button>
              </TooltipTrigger>
              <TooltipContent side="bottom" className="whitespace-nowrap rounded-xl border bg-popover px-3 py-1 text-center text-[11px] font-medium text-popover-foreground shadow-md">
                {t('providerSettings.title')}
              </TooltipContent>
            </Tooltip>

            {AGENT_COLLABORATION_ENABLED && (
              <Button
                variant="outline"
                size="sm"
                className="h-6 gap-1 rounded-md px-2 text-[11px] font-medium"
                onClick={() => setShowCollaborationConfig(true)}
                disabled={isRunning}
                data-testid="collaboration-open"
              >
                <Users className="h-3 w-3" />
                {t('agentUi.collaborate')}
              </Button>
            )}
          </div>
        </div>

        {/* Compact Agent Switcher Bar */}
        <AgentList
          agents={agents}
          activeId={activeAgentId}
          disabled={isRunning}
          onSelect={handleSelectAgent}
          onNew={handleNewAgent}
          onEdit={(agent) => { setEditingAgent(agent); setShowConfig(true) }}
          providers={providers}
        />

        {/* Chat Area (Dominant Workspace) */}
        <AgentChat
          agentId={activeAgentId}
          agentName={activeAgent?.name ?? ''}
          providerId={activeAgent?.providerId ?? ''}
          model={activeAgent?.model ?? ''}
          reasoning={activeAgent?.reasoning}
          conversations={conversationSummaries}
          activeConversationId={activeConversationId}
          isImportingCodex={isImportingCodex}
          codexImportResult={codexImportResult}
          isRunning={isRunning}
          isStopping={isStopping}
          onStop={handleStop}
          onSend={handleSend}
          onSelectModel={handleSelectModel}
          onSelectReasoning={handleSelectReasoning}
          onConfigureProviders={() => {
            setResumeAgentConfig(false)
            setShowProviderSettings(true)
          }}
          onEditAgent={() => {
            if (!activeAgent) return
            setEditingAgent(activeAgent)
            setShowConfig(true)
          }}
          onClearHistory={handleDeleteConversation}
          onNewConversation={handleNewConversation}
          onImportCodex={handleImportCodex}
          onLoadConversation={handleLoadConversation}
          onOpenHistory={handleOpenHistory}
          beforeComposer={(
            <TaskStatus
              status={taskStatus}
              isRunning={isRunning}
              tone={taskStatusTone}
              retryable={taskStatusRetryable}
            />
          )}
        />
        </>
        )}

        <Suspense fallback={<span role="status" className="sr-only">{t('bottomPanel.loading')}</span>}>
        {showConfig && editingAgent && (
          <AgentConfigDialog
            agent={editingAgent}
            onSave={handleSaveAgent}
            onClose={() => { setShowConfig(false); setEditingAgent(null) }}
            onConfigureProviders={() => {
              setShowConfig(false)
              setResumeAgentConfig(true)
              setShowProviderSettings(true)
            }}
          />
        )}

        {showProviderSettings && (
          <ProviderSettings onClose={() => {
            setShowProviderSettings(false)
            invalidateProviderCatalog()
            ensureProvidersLoaded(true)
            if (resumeAgentConfig) {
              setResumeAgentConfig(false)
              setShowConfig(true)
            }
          }} />
        )}

        {AGENT_COLLABORATION_ENABLED && showCollaborationConfig && (
          <CollaborationConfigDialog
            agents={agents}
            isRunning={isRunning}
            providers={providers}
            onClose={() => setShowCollaborationConfig(false)}
            onStart={(task, agentIds, rootAgentId, mode) => {
              setShowCollaborationConfig(false)
              openAgentAssistant()
              void handleMultiAgent(task, agentIds, rootAgentId, mode)
            }}
          />
        )}
        </Suspense>
      </aside>
  )
}
