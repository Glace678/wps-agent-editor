import { documentBridge } from '@/lightweight-office/agent/document-bridge'
import { useEditorStore } from '@/stores/editor.store'
import { desktopApi, isTauriAvailable } from '@/platform'
import { lazy, Suspense, useEffect, useRef, useState, useCallback } from 'react'
import { useShallow } from 'zustand/react/shallow'
import { Key, PanelRightClose, ShieldCheck, Users, Zap } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import {
  mergePreservedConversationMessages,
  resolveMessagesForConversationSave,
  useAgentStore,
} from '@/stores/agent.store'
import { subscribeDesktopEvent } from '@/lib/desktop-events'
import { localizeAgentDefaults } from '@/lib/i18n/agent-defaults'
import { useTranslation } from '@/lib/i18n/runtime'
import { AGENT_COLLABORATION_ENABLED } from '@/lib/agent-collaboration'
import {
  getCachedProvider,
  getCachedProviderCatalog,
  invalidateProviderCatalog,
  loadProviderById,
  loadProviderCatalog,
  subscribeProviderCatalogCleared,
} from '@/lib/provider-catalog-cache'
import {
  DEFAULT_AGENT_REASONING,
  normalizeReasoningForProfile,
  resolveAgentReasoningProfile,
} from '@/lib/agent-reasoning'
import {
  APP_MENU_NEW_AGENT_EVENT,
  APP_MENU_RUN_MULTI_AGENT_EVENT,
  shouldIgnoreNativeMenuAction,
} from '@/lib/app-menu-events'
import { openAgentAssistant } from '@/lib/code-editor-events'
import { AgentList } from './AgentList'
import { AgentChat } from './AgentChat'
import { TaskStatus } from './TaskStatus'
import {
  buildModelRequestMessages,
  canApplyConversationDeleteClear,
  canApplyConversationLoad,
  createStopIntentLatch,
  isCollaborationRunAlreadyFinished,
  parseStreamOperation,
  persistedMessages,
  prepareRetryHistory,
  resolveAgentError,
  resolveSingleAgentToolStatus,
  restoreFailedDraftToStore,
  routeAgentEventTarget,
  settleSingleAgentTurn,
} from '@/lib/agent-turn-settlement'
import {
  type ActiveAgentRunMeta,
  cleanupAgentSidebarOnUnmount,
  clearLastConversationId,
  clearLastConversationIdIfMatches,
  flushActiveAgentRun,
  isMainDesktopWindow,
  persistConversationWithCas,
  readLastActiveAgentId,
  registerAgentLifecycleFlusher,
  restoreLastAgentConversation,
  setLastConversationId,
  STREAM_FLUSH_FALLBACK_MS,
  writeLastActiveAgentId,
} from '@/lib/agent-session-lifecycle'
import { isWindowEffectivelyHidden, subscribeWindowOccluded } from '@/lib/window-events'
import type { AgentAttachment, AgentCollaborationEvent, AgentConfig, AgentReasoningSelection, ChatMessage, CollaborationMode } from '@/types/agent'
import type { ConversationSummary } from '@/types/generated'
import type { ProviderDefinition } from '@/types/provider'

interface AgentConversationsChangedEvent {
  action: 'saved' | 'deleted' | 'imported'
  conversationId?: string
  summary?: ConversationSummary
  sourceWindowLabel: string
}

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
    replaceAgentMessages, setIsRunning, setActiveRunId, setIsStopping, setTaskStatus,
    setLastRetryableRequest, clearLastRetryableRequest, markRetryableDraftRestored,
    setDraft, clearDraftAttachments,
    ensureConversationId, clearMessages, loadConversation, syncConversationRecord, setConversationRevision,
    setConversationSummaries, upsertConversationSummary, removeConversationSummary,
    setCodexImportResult, setIsImportingCodex,
    addCollaborationEvent, addCollaborationEventBatch, markCollaborationRunId, clearCollaborationEvents,
    setEditPolicy, clearDocumentProposals,
  } = useAgentStore.getState()
  const {
    agents, activeAgentId, activeConversationId, conversationSummaries,
    codexImportResult, isImportingCodex, isRunning, taskStatus, taskStatusTone, taskStatusRetryable,
    lastRetryableRequest, activeRunId, isStopping, editPolicy,
  } = useAgentStore(useShallow((state) => ({
    agents: state.agents, activeAgentId: state.activeAgentId,
    activeConversationId: state.activeAgentId ? state.conversationIds[state.activeAgentId] : undefined,
    conversationSummaries: state.conversationSummaries, codexImportResult: state.codexImportResult,
    isImportingCodex: state.isImportingCodex, isRunning: state.isRunning, taskStatus: state.taskStatus,
    taskStatusTone: state.taskStatusTone, taskStatusRetryable: state.taskStatusRetryable,
    lastRetryableRequest: state.lastRetryableRequest,
    activeRunId: state.activeRunId, isStopping: state.isStopping, editPolicy: state.editPolicy,
  })))
  const collaborationEvents = useAgentStore((state) => collaborationMode ? state.collaborationEvents : emptyEvents)
  const [editingAgent, setEditingAgent] = useState<AgentConfig | null>(null)
  const [showConfig, setShowConfig] = useState(false)
  const [showProviderSettings, setShowProviderSettings] = useState(false)
  const [resumeAgentConfig, setResumeAgentConfig] = useState(false)
  const [showCollaborationConfig, setShowCollaborationConfig] = useState(false)
  const showCollaborationConfigRef = useRef(false)
  showCollaborationConfigRef.current = showCollaborationConfig
  const agentListOpenRef = useRef(false)
  const isMountedRef = useRef(true)
  const catalogSyncSeqRef = useRef(0)
  const [providers, setProviders] = useState<ProviderDefinition[]>(() => getCachedProviderCatalog() ?? [])
  const pendingStreamDeltasRef = useRef<Map<string, {
    agentId: string
    streamKey: string
    runId: string
    round?: string
    content: string
  }>>(new Map())
  const streamFlushRafRef = useRef<number | null>(null)
  const streamFlushTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const pendingCollaborationEventsRef = useRef<AgentCollaborationEvent[]>([])
  const collaborationFlushRafRef = useRef<number | null>(null)
  const conversationsLoadedRef = useRef(false)
  const refreshConversationsPromiseRef = useRef<Promise<ConversationSummary[]> | null>(null)
  const isMainWindow = isMainDesktopWindow()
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
    cleanupAgentSidebarOnUnmount({
      flushPendingStreamDeltas,
      flushPendingCollaborationEvents,
      getActiveRunId: () => useAgentStore.getState().activeRunId,
      getIsRunning: () => useAgentStore.getState().isRunning,
      getIsStopping: () => useAgentStore.getState().isStopping,
      latchStop: (runId) => stopLatchRef.current.latch(runId),
      endRun: (runId) => {
        documentBridge.endRun(runId)
        useAgentStore.getState().cancelDocumentProposalsForRun(runId)
      },
      settleStreamingMessages: (runId, outcome) => useAgentStore.getState().settleStreamingMessages(runId, outcome),
      setActiveRunId: (runId) => useAgentStore.getState().setActiveRunId(runId),
      setIsRunning: (running) => useAgentStore.getState().setIsRunning(running),
      setIsStopping: (stopping) => useAgentStore.getState().setIsStopping(stopping),
      cancelRun: (runId) => {
        if (isTauriAvailable()) {
          void desktopApi.agents.cancel(runId).catch((error) => {
            console.warn('[AgentSidebar] Failed to cancel active run on unmount:', error)
          })
        }
      },
    })
  }, [flushPendingCollaborationEvents, flushPendingStreamDeltas])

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
    const reqSeq = ++catalogSyncSeqRef.current
    void loadProviderCatalog({ force }).then((list) => {
      if (!isMountedRef.current || catalogSyncSeqRef.current !== reqSeq) return
      setProviders(list)
    }).catch(() => {
      // Keep previously loaded providers on transient IPC failures.
    })
  }, [])

  const hasActiveCatalogConsumer = useCallback(
    () => Boolean(collaborationModeRef.current || showCollaborationConfigRef.current || agentListOpenRef.current),
    [],
  )

  const releaseProvidersIfCacheEmpty = useCallback(() => {
    if (!hasActiveCatalogConsumer() && !getCachedProviderCatalog()) {
      catalogSyncSeqRef.current += 1
      setProviders((prev) => (prev.length === 0 ? prev : []))
    }
  }, [hasActiveCatalogConsumer])

  const handleAgentListOpenChange = useCallback((open: boolean) => {
    agentListOpenRef.current = open
    if (open) {
      ensureProvidersLoaded()
    } else {
      releaseProvidersIfCacheEmpty()
    }
  }, [ensureProvidersLoaded, releaseProvidersIfCacheEmpty])

  const refreshConversations = useCallback(async () => {
    if (refreshConversationsPromiseRef.current) {
      return refreshConversationsPromiseRef.current
    }
    conversationsLoadedRef.current = true
    const task = (async () => {
      const summaries = await desktopApi.agents.conversations.list()
      setConversationSummaries(summaries)
      setConversationsLoaded(true)
      return summaries
    })()
    refreshConversationsPromiseRef.current = task
    try {
      return await task
    } finally {
      if (refreshConversationsPromiseRef.current === task) {
        refreshConversationsPromiseRef.current = null
      }
    }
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
    void refreshConversations().catch((error) => {
      console.error('[AgentSidebar] Failed to load conversations:', error)
    })
    triggerAutoCodexImport()
  }, [refreshConversations, triggerAutoCodexImport])

  const persistConversation = useCallback(async (
    conversationId: string,
    history: ChatMessage[],
  ) => {
    const task = (async () => {
      const localMessages = persistedMessages(history)
      const outcome = await persistConversationWithCas({
        conversationId,
        localMessages,
        resolveInitialMessages: (id, incoming) => resolveMessagesForConversationSave(
          id,
          incoming,
          {
            isTruncated: (convId) => useAgentStore.getState().isConversationTruncated(convId),
            getConversation: (convId) => desktopApi.agents.conversations.get(convId),
          },
        ),
        getExpectedRevision: (id) => useAgentStore.getState().conversationRevisions[id],
        saveConversation: (request) => desktopApi.agents.conversations.save(request),
        getConversation: (id) => desktopApi.agents.conversations.get(id),
        mergeMessages: mergePreservedConversationMessages,
        onSaved: (record) => {
          setConversationRevision(record.summary.id, record.summary.revision)
          upsertConversationSummary(record.summary)
        },
        onMergedSaved: (record) => {
          syncConversationRecord(record)
        },
        onConflictReloaded: (latest) => {
          syncConversationRecord(latest)
          setTaskStatus(t('agentUi.conversationConflictReloaded'), 'error')
        },
      })
      return outcome.record
    })()
    inFlightPersistRef.current = task
    try {
      return await task
    } finally {
      if (inFlightPersistRef.current === task) {
        inFlightPersistRef.current = null
      }
    }
  }, [setConversationRevision, setTaskStatus, syncConversationRecord, t, upsertConversationSummary])

  useEffect(() => registerAgentLifecycleFlusher(async () => {
    await flushActiveAgentRun({
      getActiveRunId: () => useAgentStore.getState().activeRunId,
      setActiveRunId,
      latchStop: (runId) => stopLatchRef.current.latch(runId),
      setIsStopping,
      endRun: (runId) => {
        documentBridge.endRun(runId)
        useAgentStore.getState().cancelDocumentProposalsForRun(runId)
      },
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
      if (isMainWindow && !useAgentStore.getState().activeAgentId) {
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
  }, [isMainWindow, language, setActiveAgentId, setAgents])

  useEffect(() => {
    if (!isTauriAvailable()) return
    return subscribeDesktopEvent<AgentConversationsChangedEvent>(
      'agents:conversations-changed',
      (payload) => {
        if (payload.action === 'saved' && payload.summary) {
          upsertConversationSummary(payload.summary)
        } else if (payload.action === 'deleted' && payload.conversationId) {
          removeConversationSummary(payload.conversationId)
        } else if (payload.action === 'imported') {
          void refreshConversations().catch((error) => {
            console.warn('[AgentSidebar] Failed to refresh conversations after import event:', error)
          })
        }
      },
      {
        onError: (error) => {
          console.warn('[AgentSidebar] Failed to subscribe to agents:conversations-changed:', error)
        },
      },
    )
  }, [refreshConversations, removeConversationSummary, upsertConversationSummary])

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

  // Restore the last active conversation after agents and summaries load on mount
  // in the main window only, unless the user already started a new chat or active run.
  useEffect(() => {
    if (!isTauriAvailable() || !isMainWindow || !agentsLoaded || !conversationsLoaded || !activeAgentId) return
    if (restoredAgentsRef.current.has(activeAgentId)) return
    restoredAgentsRef.current.add(activeAgentId)
    let cancelled = false
    let settled = false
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
    }).then((outcome) => {
      if (!cancelled && outcome !== 'skipped-stale') {
        settled = true
      }
    }).catch(() => {
      // Keep settled false if an unexpected rejection escapes.
    })
    return () => {
      cancelled = true
      if (!settled) {
        restoredAgentsRef.current.delete(targetAgentId)
      }
    }
  }, [activeAgentId, agentsLoaded, clearCollaborationEvents, conversationsLoaded, isMainWindow, loadConversation])

  // Release React's strong reference to the 5,485-model catalog when the global
  // cache is idle-evicted or invalidated, while keeping/refreshing active views.
  useEffect(() => {
    isMountedRef.current = true
    const unsubscribe = subscribeProviderCatalogCleared((reason) => {
      if (!hasActiveCatalogConsumer()) {
        catalogSyncSeqRef.current += 1
        setProviders((prev) => (prev.length === 0 ? prev : []))
        return
      }
      if (reason === 'invalidate') {
        ensureProvidersLoaded()
      }
    })
    return () => {
      isMountedRef.current = false
      unsubscribe()
    }
  }, [ensureProvidersLoaded, hasActiveCatalogConsumer])

  useEffect(() => {
    if (showCollaborationConfig || collaborationMode) {
      ensureProvidersLoaded()
    } else {
      releaseProvidersIfCacheEmpty()
    }
  }, [collaborationMode, ensureProvidersLoaded, releaseProvidersIfCacheEmpty, showCollaborationConfig])

  const handleSingleAgentEvent = useCallback((event: AgentCollaborationEvent) => {
    if (collaborationModeRef.current !== null) return
    if (event.runId === useAgentStore.getState().activeRunId) {
      const statusText = resolveSingleAgentToolStatus(event, {
        runningTool: (tool) => t('agentUi.runningTool', { tool }),
        preparingDocumentOperation: t('agentUi.preparingDocumentOperation'),
        documentOperationApplied: (action) => t('agentUi.documentOperationApplied', { action }),
        documentOperationRejected: (action) => t('agentUi.documentOperationRejected', { action }),
      })
      if (statusText) {
        setTaskStatus(statusText, 'running')
      }
    }
    if (routeAgentEventTarget('single', event) !== 'single-stream') return
    if (!event.agentId || !event.content) return
    // wps_06 E1: key per invocation so concurrent delegations to the same
    // peer do not interleave into one bubble. operationId form:
    // `stream:{agentId}:{invocationToken}:{round}` (right-aligned so colons
    // inside `agentId` remain intact).
    const { streamKey, round } = parseStreamOperation(event.operationId, event.runId)
    const bucketKey = `${event.agentId}\0${streamKey}\0${round ?? ''}\0${event.runId}`
    const existing = pendingStreamDeltasRef.current.get(bucketKey)
    if (existing) {
      existing.content += event.content
    } else {
      pendingStreamDeltasRef.current.set(bucketKey, {
        agentId: event.agentId,
        streamKey,
        runId: event.runId,
        round,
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
  }, [flushPendingStreamDeltas, setTaskStatus, t])

  const handleCollaborationEvent = useCallback((event: AgentCollaborationEvent) => {
    if (collaborationModeRef.current === null) return
    if (routeAgentEventTarget('collaboration', event) !== 'collaboration') return
    pendingCollaborationEventsRef.current.push(event)
    if (typeof requestAnimationFrame === 'function') {
      if (collaborationFlushRafRef.current === null) {
        collaborationFlushRafRef.current = requestAnimationFrame(flushPendingCollaborationEvents)
      }
    } else {
      flushPendingCollaborationEvents()
    }
  }, [flushPendingCollaborationEvents])

  const activeAgent = agents.find((a) => a.id === activeAgentId)

  const executeSingleAgentTurn = useCallback(async (
    content: string,
    attachments: AgentAttachment[],
    options?: { reuseUserMessageId?: string; clearDraftOnStart?: boolean },
  ) => {
    if (!activeAgentId || useAgentStore.getState().isRunning || isDeletingConversationRef.current) return
    const reuseUserMessageId = options?.reuseUserMessageId
    if (!reuseUserMessageId && !content.trim() && !attachments.length) return
    loadRequestSeqRef.current += 1
    const runId = crypto.randomUUID()
    documentBridge.beginRun(runId, useEditorStore.getState().currentFile)
    const conversationId = ensureConversationId(activeAgentId)
    const currentMessages = useAgentStore.getState().messages[activeAgentId] || []
    const reuseTarget = reuseUserMessageId
      ? currentMessages.find((m) => m.role === 'user' && m.id === reuseUserMessageId)
      : undefined
    const overrideChanged = Boolean(
      reuseTarget && (
        reuseTarget.content !== content
        || (reuseTarget.attachments?.length ?? 0) !== attachments.length
        || attachments.some((att, idx) => reuseTarget.attachments?.[idx]?.path !== att.path)
      ),
    )
    const reuseResult = reuseUserMessageId
      ? prepareRetryHistory(
        currentMessages,
        reuseUserMessageId,
        overrideChanged ? { content, attachments } : undefined,
      )
      : { reused: false, history: currentMessages, removedCount: 0 }

    let history: ChatMessage[]
    let userMessageId: string
    let initialPersist: Promise<unknown>
    if (reuseResult.reused && reuseResult.userMessageId) {
      history = reuseResult.history
      userMessageId = reuseResult.userMessageId
      if (reuseResult.removedCount > 0 || overrideChanged) {
        replaceAgentMessages(activeAgentId, history)
      }
      initialPersist = overrideChanged
        ? persistConversation(conversationId, history).catch((persistError) => {
          console.error('[AgentSidebar] Failed to persist updated retry turn:', persistError)
        })
        : Promise.resolve()
    } else {
      const userMessage: ChatMessage = {
        id: crypto.randomUUID(),
        role: 'user',
        content,
        attachments,
        timestamp: Date.now(),
      }
      history = [...currentMessages, userMessage]
      userMessageId = userMessage.id!
      addMessage(activeAgentId, userMessage)
      initialPersist = persistConversation(conversationId, history).catch((persistError) => {
        console.error('[AgentSidebar] Failed to persist initial conversation turn:', persistError)
      })
    }
    if (options?.clearDraftOnStart) {
      setDraft(activeAgentId, '')
      clearDraftAttachments(activeAgentId)
    }
    clearLastRetryableRequest()
    clearCollaborationEvents()
    setIsRunning(true)
    setActiveRunId(runId, 'single')
    setIsStopping(false)
    setTaskStatus(t('agentUi.processing'), 'running')
    userInteractedAgentsRef.current.add(activeAgentId)
    if (isMainWindow) {
      setLastConversationId(activeAgentId, conversationId)
      writeLastActiveAgentId(activeAgentId)
    }
    try {
      activeRunMetaRef.current = { runId, agentId: activeAgentId, conversationId, initialPersist }
      const outcome = await settleSingleAgentTurn({
        agentId: activeAgentId,
        conversationId,
        runId,
        history,
        initialPersist,
        executeChat: async () => {
          const { result } = await desktopApi.agents.chat({
            agentId: activeAgentId,
            messages: buildModelRequestMessages(history),
            conversationId,
            runId,
            onEvent: handleSingleAgentEvent,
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
      if (outcome.kind === 'failed' && outcome.retryable) {
        setLastRetryableRequest({
          kind: 'single',
          agentId: activeAgentId,
          conversationId,
          userMessageId,
          content,
          attachments: [...attachments],
        })
      } else {
        clearLastRetryableRequest()
      }
    } catch (err) {
      console.error('[AgentSidebar] chat send failed:', err)
      if (stopLatchRef.current.isLatched(runId) || useAgentStore.getState().isStopping) {
        setTaskStatus(t('codeEditor.stopDebug'), 'stopped')
        clearLastRetryableRequest()
      } else {
        const resolved = resolveAgentError(err, 'agents_chat')
        const statusText = resolved.message
          ? t('agentUi.requestFailed', { error: resolved.message })
          : t('agentUi.requestFailedGeneric')
        setTaskStatus(statusText, 'error', { retryable: resolved.retryable })
        if (resolved.retryable) {
          setLastRetryableRequest({
            kind: 'single',
            agentId: activeAgentId,
            conversationId,
            userMessageId,
            content,
            attachments: [...attachments],
          })
        } else {
          clearLastRetryableRequest()
        }
      }
    } finally {
      flushPendingStreamDeltas()
      documentBridge.endRun(runId)
      useAgentStore.getState().cancelDocumentProposalsForRun(runId)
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
  }, [activeAgentId, addMessage, clearCollaborationEvents, clearDraftAttachments, clearLastRetryableRequest, completeAssistantStream, ensureConversationId, flushPendingStreamDeltas, handleSingleAgentEvent, isMainWindow, persistConversation, replaceAgentMessages, settleStreamingMessages, setActiveRunId, setDraft, setIsRunning, setIsStopping, setLastRetryableRequest, setTaskStatus, t])

  const handleSend = useCallback((content: string, attachments: AgentAttachment[]) => {
    void executeSingleAgentTurn(content, attachments)
  }, [executeSingleAgentTurn])

  const handleRetryLastRequest = useCallback(() => {
    const state = useAgentStore.getState()
    const snapshot = state.lastRetryableRequest
    if (!snapshot || snapshot.kind !== 'single' || state.isRunning) return
    if (snapshot.agentId !== activeAgentId || snapshot.conversationId !== activeConversationId) return
    if (snapshot.draftRestored) {
      const composerText = state.drafts[activeAgentId] ?? ''
      const composerAttachments = state.attachmentDrafts[activeAgentId] ?? []
      const hasComposerContent = Boolean(composerText.trim() || composerAttachments.length > 0)
      void executeSingleAgentTurn(
        hasComposerContent ? composerText : snapshot.content,
        hasComposerContent ? composerAttachments : snapshot.attachments,
        { reuseUserMessageId: snapshot.userMessageId, clearDraftOnStart: true },
      )
      return
    }
    void executeSingleAgentTurn(snapshot.content, snapshot.attachments, {
      reuseUserMessageId: snapshot.userMessageId,
    })
  }, [activeAgentId, activeConversationId, executeSingleAgentTurn])

  const handleRestoreFailedDraft = useCallback(() => {
    const state = useAgentStore.getState()
    const snapshot = state.lastRetryableRequest
    if (!snapshot || snapshot.kind !== 'single' || state.isRunning) return
    if (snapshot.agentId !== activeAgentId || snapshot.conversationId !== activeConversationId) return
    restoreFailedDraftToStore(state, snapshot.agentId, snapshot.content, snapshot.attachments)
    markRetryableDraftRestored()
  }, [activeAgentId, activeConversationId, markRetryableDraftRestored])

  const handleLoadConversation = useCallback(async (conversationId: string) => {
    if (
      !activeAgentId
      || isRunning
      || useAgentStore.getState().isRunning
      || isDeletingConversationRef.current
    ) return
    const requestSeq = ++loadRequestSeqRef.current
    const targetAgentId = activeAgentId
    userInteractedAgentsRef.current.add(targetAgentId)
    const conversation = await desktopApi.agents.conversations.get(conversationId)
    const state = useAgentStore.getState()
    if (!canApplyConversationLoad({
      currentSeq: loadRequestSeqRef.current,
      expectedSeq: requestSeq,
      activeAgentId: state.activeAgentId,
      targetAgentId,
      isRunning: state.isRunning,
    })) {
      return
    }
    loadConversation(targetAgentId, conversation)
    if (isMainWindow) {
      setLastConversationId(targetAgentId, conversation.summary.id)
      writeLastActiveAgentId(targetAgentId)
    }
    clearCollaborationEvents()
    clearDocumentProposals()
    setTaskStatus(t('agentUi.conversationLoaded', { title: conversation.summary.title }), 'success')
  }, [activeAgentId, clearCollaborationEvents, clearDocumentProposals, isMainWindow, isRunning, loadConversation, setTaskStatus, t])

  const handleNewConversation = useCallback(() => {
    if (
      !activeAgentId
      || isRunning
      || useAgentStore.getState().isRunning
      || isDeletingConversationRef.current
    ) return
    loadRequestSeqRef.current += 1
    userInteractedAgentsRef.current.add(activeAgentId)
    if (isMainWindow) {
      clearLastConversationId(activeAgentId)
    }
    clearMessages(activeAgentId)
    clearCollaborationEvents()
    clearDocumentProposals()
    setTaskStatus('')
  }, [activeAgentId, clearCollaborationEvents, clearDocumentProposals, clearMessages, isMainWindow, isRunning, setTaskStatus])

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
      if (isMainWindow) {
        clearLastConversationId(targetAgentId)
      }
      clearLastConversationIdIfMatches(targetConversationId)
      setConversationSummaries(
        useAgentStore.getState().conversationSummaries.filter((item) => item.id !== targetConversationId),
      )
      try {
        await refreshConversations()
      } catch (error) {
        console.warn('[AgentSidebar] Failed to refresh conversations after delete:', error)
      }
      const state = useAgentStore.getState()
      if (canApplyConversationDeleteClear({
        currentSeq: loadRequestSeqRef.current,
        expectedSeq: deleteSeq,
        activeAgentId: state.activeAgentId,
        targetAgentId,
        isRunning: state.isRunning,
        activeConversationId: state.conversationIds[targetAgentId],
        targetConversationId,
      })) {
        clearMessages(targetAgentId)
        clearCollaborationEvents()
        clearDocumentProposals()
        setTaskStatus('')
      }
    } finally {
      isDeletingConversationRef.current = false
    }
  }, [activeAgentId, activeConversationId, clearCollaborationEvents, clearDocumentProposals, clearMessages, isMainWindow, isRunning, refreshConversations, setConversationSummaries, setTaskStatus])

  const handleMultiAgent = useCallback(async (
    task: string,
    agentIds: string[],
    rootAgentId: string,
    mode: CollaborationMode,
  ) => {
    if (
      !AGENT_COLLABORATION_ENABLED
      || useAgentStore.getState().isRunning
      || isDeletingConversationRef.current
      || !task.trim()
    ) return
    if (agentIds.length < 2) {
      setTaskStatus(t('agentUi.enableAtLeastTwo'), 'error')
      return
    }

    loadRequestSeqRef.current += 1
    setIsRunning(true)
    const runId = crypto.randomUUID()
    markCollaborationRunId(runId)
    documentBridge.beginRun(runId, useEditorStore.getState().currentFile)
    setActiveRunId(runId, 'collaboration')
    setIsStopping(false)
    clearLastRetryableRequest()
    flushPendingCollaborationEvents()
    clearCollaborationEvents()
    collaborationModeRef.current = mode
    setCollaborationMode(mode)
    setTaskStatus(t('agentUi.collaborating'), 'running')

    const ensureRunCancelledEvent = () => {
      flushPendingCollaborationEvents()
      const currentEvents = useAgentStore.getState().collaborationEvents
      const hasRecordedCancel = currentEvents.some(
        (event) => event.runId === runId && event.type === 'run-cancelled',
      )
      if (!hasRecordedCancel) {
        const existingRunEvent = currentEvents.find((event) => event.runId === runId)
        addCollaborationEvent({
          runId,
          windowLabel: existingRunEvent?.windowLabel ?? 'main',
          type: 'run-cancelled',
          timestamp: Date.now(),
        })
      }
    }

    try {
      const { result: results } = await desktopApi.agents.runTask({
        agentIds,
        task,
        runId,
        rootAgentId,
        mode,
        onEvent: handleCollaborationEvent,
      })
      flushPendingCollaborationEvents()
      if (stopLatchRef.current.isLatched(runId) && pendingCancelRef.current?.runId === runId) {
        await pendingCancelRef.current.promise.catch(() => {})
      }
      const alreadyFinished = isCollaborationRunAlreadyFinished({
        runId,
        cancelAlreadyFinished: stopLatchRef.current.isAlreadyFinished(runId),
        events: useAgentStore.getState().collaborationEvents,
      })
      const stoppedBeforeCompletion = (stopLatchRef.current.isLatched(runId) || useAgentStore.getState().isStopping)
        && !alreadyFinished
      if (stoppedBeforeCompletion) {
        setTaskStatus(t('codeEditor.stopDebug'), 'stopped')
        ensureRunCancelledEvent()
      } else {
        setTaskStatus(t('agentUi.collaborationCompleted', { count: results.length }), 'success')
      }
    } catch (err) {
      console.error('[AgentSidebar] collaboration request failed:', err)
      flushPendingCollaborationEvents()
      const wasStopping = stopLatchRef.current.isLatched(runId) || useAgentStore.getState().isStopping
      if (wasStopping) {
        setTaskStatus(t('codeEditor.stopDebug'), 'stopped')
        ensureRunCancelledEvent()
      } else {
        const resolved = resolveAgentError(err, 'agents_run_task')
        const detail = resolved.message || t('agentUi.requestFailedGeneric')
        setTaskStatus(
          t('agentUi.collaborationFailed', { error: detail }),
          'error',
          { retryable: resolved.retryable },
        )
        if (resolved.retryable) {
          setLastRetryableRequest({
            kind: 'collaboration',
            task,
            agentIds: [...agentIds],
            rootAgentId,
            mode,
          })
        } else {
          clearLastRetryableRequest()
        }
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
      documentBridge.endRun(runId)
      useAgentStore.getState().cancelDocumentProposalsForRun(runId)
      stopLatchRef.current.clear(runId)
      if (activeRunMetaRef.current?.runId === runId) {
        activeRunMetaRef.current = null
      }
      setIsRunning(false)
      setActiveRunId(null)
      setIsStopping(false)
    }
  }, [addCollaborationEvent, clearCollaborationEvents, clearLastRetryableRequest, flushPendingCollaborationEvents, handleCollaborationEvent, markCollaborationRunId, setActiveRunId, setCollaborationMode, setIsRunning, setIsStopping, setLastRetryableRequest, setTaskStatus, t])

  const handleRetryCollaboration = useCallback(() => {
    const state = useAgentStore.getState()
    const snapshot = state.lastRetryableRequest
    if (!snapshot || snapshot.kind !== 'collaboration' || state.isRunning) return
    void handleMultiAgent(snapshot.task, snapshot.agentIds, snapshot.rootAgentId, snapshot.mode)
  }, [handleMultiAgent])

  const handleCloseCollaboration = useCallback(() => {
    flushPendingCollaborationEvents()
    collaborationModeRef.current = null
    setCollaborationMode(null)
    clearCollaborationEvents()
    clearDocumentProposals()
    clearLastRetryableRequest()
    setTaskStatus('')
  }, [clearCollaborationEvents, clearDocumentProposals, clearLastRetryableRequest, flushPendingCollaborationEvents, setTaskStatus])

  const handleStop = useCallback(() => {
    if (!activeRunId || isStopping || stopLatchRef.current.isLatched(activeRunId)) return
    const targetRunId = activeRunId
    // Latch stop intent for this run so cancel returning alreadyFinished or
    // rejecting cannot clear stop handling before handleSend settles output.
    stopLatchRef.current.latch(targetRunId)
    if (collaborationModeRef.current !== null) {
      flushPendingCollaborationEvents()
    } else {
      flushPendingStreamDeltas()
    }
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
    const openNewAgent = () => {
      if (shouldIgnoreNativeMenuAction()) return
      handleNewAgent()
    }
    const runMultiAgent = () => {
      if (shouldIgnoreNativeMenuAction()) return
      setShowCollaborationConfig(true)
    }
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
      if (isMainWindow) {
        writeLastActiveAgentId(agent.id)
      }
    }
    openAgentAssistant()
  }, [activeAgentId, isMainWindow, language, setActiveAgentId, setAgents])

  const handleSelectAgent = useCallback((agentId: string) => {
    if (isRunning || useAgentStore.getState().isRunning) return
    setActiveAgentId(agentId)
    if (isMainWindow) {
      writeLastActiveAgentId(agentId)
    }
  }, [isMainWindow, isRunning, setActiveAgentId])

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

  const canRecoverSingleRequest = Boolean(
    lastRetryableRequest?.kind === 'single'
    && activeAgentId
    && lastRetryableRequest.agentId === activeAgentId
    && lastRetryableRequest.conversationId === activeConversationId,
  )
  const canRetryCollaboration = lastRetryableRequest?.kind === 'collaboration'

  return (
    <aside className="flex h-full min-h-0 w-full flex-col overflow-hidden bg-sidebar">
      {collaborationMode ? (
        <>
          <div className="min-h-0 flex-1 overflow-hidden">
            <Suspense fallback={<div className="flex h-full flex-1" />}>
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
          </div>
          <TaskStatus
            status={taskStatus}
            isRunning={isRunning}
            tone={taskStatusTone}
            retryable={taskStatusRetryable}
            disabled={isRunning}
            onRetry={canRetryCollaboration ? handleRetryCollaboration : undefined}
          />
        </>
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
                  type="button"
                  variant={editPolicy === 'confirm' ? 'secondary' : 'ghost'}
                  size="icon"
                  className={
                    editPolicy === 'confirm'
                      ? 'h-6 w-6 rounded-md border border-amber-500/40 bg-amber-500/15 text-amber-700 hover:bg-amber-500/25 dark:text-amber-300'
                      : 'h-6 w-6 rounded-md text-muted-foreground hover:bg-accent hover:text-foreground'
                  }
                  onClick={() => setEditPolicy(editPolicy === 'confirm' ? 'auto-apply' : 'confirm')}
                  aria-pressed={editPolicy === 'confirm'}
                  aria-label={editPolicy === 'confirm' ? t('agentUi.editPolicyConfirm') : t('agentUi.editPolicyAuto')}
                  data-testid="agent-edit-policy-toggle"
                  data-edit-policy={editPolicy}
                >
                  {editPolicy === 'confirm' ? (
                    <ShieldCheck className="h-3.5 w-3.5 shrink-0" />
                  ) : (
                    <Zap className="h-3.5 w-3.5 shrink-0" />
                  )}
                </Button>
              </TooltipTrigger>
              <TooltipContent side="bottom" className="max-w-[220px] rounded-xl border bg-popover px-3 py-1.5 text-center text-[11px] font-medium text-popover-foreground shadow-md">
                <div className="font-semibold">
                  {editPolicy === 'confirm' ? t('agentUi.editPolicyConfirm') : t('agentUi.editPolicyAuto')}
                </div>
                <div className="mt-0.5 text-[10px] font-normal text-muted-foreground">
                  {editPolicy === 'confirm' ? t('agentUi.editPolicyTooltipConfirm') : t('agentUi.editPolicyTooltipAuto')}
                </div>
              </TooltipContent>
            </Tooltip>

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
          onOpenChange={handleAgentListOpenChange}
          providers={providers}
        />

        {/* Chat Area (Dominant Workspace) */}
        <AgentChat
          agentId={activeAgentId}
          agentName={activeAgent?.name ?? ''}
          providerId={activeAgent?.providerId ?? ''}
          model={activeAgent?.model ?? ''}
          reasoning={activeAgent?.reasoning ?? undefined}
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
              disabled={isRunning}
              onRetry={canRecoverSingleRequest ? handleRetryLastRequest : undefined}
              onRestoreDraft={canRecoverSingleRequest ? handleRestoreFailedDraft : undefined}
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
