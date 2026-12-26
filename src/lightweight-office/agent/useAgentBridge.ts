import { desktopApi } from '@/platform'
import { errorMessage } from '@/platform/app-error'
import { subscribeDesktopEvent } from '@/lib/desktop-events'
import { registerCacheEvictionParticipant } from '@/lib/cache-lifecycle'
import {
  AGENT_BRIDGE_SETTLED_CACHE_BUDGETS,
  resolveCacheBudget,
} from '@/lib/memory-tier'
import { useEffect } from 'react'
import { useEditorStore } from '@/stores/editor.store'
import { useAgentStore } from '@/stores/agent.store'
import { isSamePath } from '@/lib/path'
import type { AgentEditPolicy, DocumentEditCardRecord } from '@/types/agent'
import type { DocumentEvent, DocumentOperationResult, DocumentPreviewResult } from '@/types/document'
import { documentBridge } from './document-bridge'
import { editApprovalGate, type EditApprovalGate } from './edit-approval-gate'
import { estimatePayloadBytes, type SettledCacheStats } from './live-operation-queue'

export interface AgentCommandPayload {
  requestId: string
  command: Parameters<typeof documentBridge.execute>[0]
}

export interface AgentCommandHandlerDeps {
  execute: (command: Parameters<typeof documentBridge.execute>[0]) => Promise<unknown>
  sendDocumentResult: (requestId: string, result: unknown) => Promise<unknown>
  maxCachedRequests?: number
  maxCachedBytes?: number
  maxEntryBytes?: number
  getEditPolicy?: () => AgentEditPolicy
  preview?: (command: Parameters<typeof documentBridge.execute>[0]) => Promise<DocumentPreviewResult>
  approvalGate?: EditApprovalGate
  sendDocumentEvent?: (event: DocumentEvent) => Promise<unknown>
  onEditCardUpsert?: (card: DocumentEditCardRecord) => void
  onEditCardUpdate?: (
    idOrOperationId: string,
    patch: Partial<Pick<DocumentEditCardRecord, 'status' | 'error' | 'rejectedByUser' | 'autoApplied'>>,
  ) => void
}

function isMutatingCommand(command: Parameters<typeof documentBridge.execute>[0]): boolean {
  return command.action !== 'readDocument'
}

export interface AgentCommandHandler {
  (payload: AgentCommandPayload): Promise<void>
  evictIdle: (maxAgeMs: number, now?: number) => number
  clear: () => void
  getSettledStats: () => SettledCacheStats
}

interface SettledCommandEntry {
  result: unknown
  estimatedBytes: number
  lastAccessedAt: number
}

export function createAgentCommandHandler(deps: AgentCommandHandlerDeps): AgentCommandHandler {
  const maxCachedRequestsOverride = deps.maxCachedRequests !== undefined
    ? Math.max(0, deps.maxCachedRequests)
    : undefined
  const maxCachedBytesOverride = deps.maxCachedBytes !== undefined
    ? Math.max(0, deps.maxCachedBytes)
    : undefined
  const maxEntryBytesOverride = deps.maxEntryBytes !== undefined
    ? Math.max(0, deps.maxEntryBytes)
    : undefined

  const inFlight = new Map<string, Promise<unknown>>()
  const settled = new Map<string, SettledCommandEntry>()
  let settledBytes = 0
  let invalidationEpoch = 0

  const resolveBudget = (): { maxRequests: number; maxBytes: number; maxEntryBytes: number } => {
    const tierBudget = resolveCacheBudget(AGENT_BRIDGE_SETTLED_CACHE_BUDGETS)
    const maxRequests = maxCachedRequestsOverride ?? tierBudget.maxEntries
    const maxBytes = maxCachedBytesOverride ?? tierBudget.maxBytes
    const configuredMaxEntryBytes = maxEntryBytesOverride ?? tierBudget.maxEntryBytes ?? maxBytes
    const maxEntryBytes = Math.min(configuredMaxEntryBytes, maxBytes)
    return { maxRequests, maxBytes, maxEntryBytes }
  }

  const deleteSettledEntry = (requestKey: string): void => {
    const existing = settled.get(requestKey)
    if (!existing) return
    settled.delete(requestKey)
    settledBytes = Math.max(0, settledBytes - existing.estimatedBytes)
  }

  const answerDocumentCommand = async (requestId: string, result: unknown): Promise<void> => {
    try {
      await deps.sendDocumentResult(requestId, result)
    } catch (error) {
      console.error('[AgentBridge] Failed to reply to document command:', error)
    }
  }

  const emitEventSafely = async (event: DocumentEvent): Promise<void> => {
    if (!deps.sendDocumentEvent || !event.runId) return
    try {
      await deps.sendDocumentEvent(event)
    } catch (error) {
      console.warn('[AgentBridge] Failed to send document event:', event.type, error)
    }
  }

  const recordSettled = (requestKey: string, result: unknown): void => {
    const { maxRequests, maxBytes, maxEntryBytes } = resolveBudget()
    if (maxRequests <= 0 || maxBytes <= 0 || maxEntryBytes <= 0) {
      deleteSettledEntry(requestKey)
      return
    }

    const estimatedBytes = estimatePayloadBytes(result, maxEntryBytes + 1)
    if (estimatedBytes > maxEntryBytes) {
      deleteSettledEntry(requestKey)
      return
    }

    deleteSettledEntry(requestKey)
    settled.set(requestKey, {
      result,
      estimatedBytes,
      lastAccessedAt: Date.now(),
    })
    settledBytes += estimatedBytes

    while (settled.size > maxRequests || settledBytes > maxBytes) {
      const oldest = settled.keys().next().value
      if (oldest === undefined) break
      deleteSettledEntry(oldest)
    }
  }

  const handler = async (payload: AgentCommandPayload): Promise<void> => {
    const { requestId, command } = payload
    const requestKey = typeof requestId === 'string' ? requestId.trim() : ''

    if (requestKey) {
      const existingInFlight = inFlight.get(requestKey)
      if (existingInFlight) {
        // Duplicate delivery while the original command is still running: wait for
        // the same execution without mutating the document twice.
        await existingInFlight
        return
      }

      const cachedEntry = settled.get(requestKey)
      if (cachedEntry !== undefined) {
        // Refresh LRU recency and idle timestamp on hit and reply with the cached answer without re-executing.
        cachedEntry.lastAccessedAt = Date.now()
        settled.delete(requestKey)
        settled.set(requestKey, cachedEntry)
        await answerDocumentCommand(requestId, cachedEntry.result)
        return
      }
    }

    const epoch = invalidationEpoch
    const run = (async () => {
      let result: unknown
      const mutating = isMutatingCommand(command)
      const editPolicy: AgentEditPolicy = deps.getEditPolicy
        ? deps.getEditPolicy()
        : (deps.approvalGate && deps.preview ? 'confirm' : 'auto-apply')

      if (mutating && editPolicy === 'confirm' && deps.preview && deps.approvalGate) {
        try {
          const previewResult = await deps.preview(command)
          if (!previewResult.ok) {
            result = {
              success: false,
              changed: false,
              stale: previewResult.stale,
              conflict: previewResult.conflict,
              revision: previewResult.revision,
              operationId: previewResult.operationId,
              error: previewResult.error,
            }
          } else {
            const { preview } = previewResult
            const operationId = preview.operationId
            const decisionPromise = deps.approvalGate.waitForDecision({
              requestId,
              operationId,
              runId: command.runId,
              documentPath: preview.documentPath,
            })

            deps.onEditCardUpsert?.({
              id: requestId || operationId,
              requestId,
              operationId,
              runId: command.runId,
              agentId: command.agentId,
              agentName: command.agentName,
              action: command.action,
              status: 'pending',
              preview,
              timestamp: Date.now(),
            })

            await emitEventSafely({
              eventId: crypto.randomUUID(),
              type: 'approval-required',
              timestamp: Date.now(),
              operationId,
              runId: command.runId,
              agentId: command.agentId,
              agentName: command.agentName,
              documentId: preview.documentPath ?? undefined,
              baseRevision: preview.baseRevision,
              revision: preview.baseRevision,
              action: command.action,
              phase: 'awaiting-approval',
              result: { requestId, preview },
            })

            const decision = await decisionPromise

            if (decision.outcome === 'rejected') {
              result = {
                success: false,
                changed: false,
                rejectedByUser: true,
                operationId,
                error: 'USER_REJECTED_EDIT: The user explicitly rejected this proposed edit. Do NOT retry the same edit unless the user asks.',
              }
              deps.onEditCardUpdate?.(operationId, {
                status: 'rejected',
                rejectedByUser: true,
              })
            } else if (decision.outcome === 'cancelled') {
              result = {
                success: false,
                changed: false,
                cancelled: true,
                operationId,
                error: 'AGENT_RUN_CANCELLED',
              }
              deps.onEditCardUpdate?.(operationId, {
                status: 'cancelled',
              })
            } else if (decision.outcome === 'stale') {
              result = {
                success: false,
                changed: false,
                stale: true,
                operationId,
                error: 'STALE_DOCUMENT_TARGET',
              }
              deps.onEditCardUpdate?.(operationId, {
                status: 'stale',
                error: 'STALE_DOCUMENT_TARGET',
              })
            } else {
              // Approved: resume Rust's execution timeout window immediately before
              // running execute() so a hung or crashed renderer cannot hold
              // document_locks indefinitely.
              await emitEventSafely({
                eventId: crypto.randomUUID(),
                type: 'operation-prepared',
                timestamp: Date.now(),
                operationId,
                runId: command.runId,
                agentId: command.agentId,
                agentName: command.agentName,
                documentId: preview.documentPath ?? undefined,
                baseRevision: preview.baseRevision,
                revision: preview.baseRevision,
                action: command.action,
                phase: 'approval-granted',
              })
              // Verify document identity (expectedGeneration) and revision (baseRevision).
              try {
                result = await deps.execute({
                  ...command,
                  operationId,
                  baseRevision: preview.baseRevision,
                  expectedGeneration: preview.generation,
                })
              } catch (error) {
                result = { success: false, operationId, error: errorMessage(error) }
              }
              const resObj = (result && typeof result === 'object')
                ? result as DocumentOperationResult
                : { success: true }
              if (resObj.success) {
                deps.onEditCardUpdate?.(operationId, { status: 'applied' })
              } else if (resObj.stale || resObj.conflict) {
                deps.onEditCardUpdate?.(operationId, {
                  status: 'stale',
                  error: typeof resObj.error === 'string' ? resObj.error : undefined,
                })
              } else {
                deps.onEditCardUpdate?.(operationId, {
                  status: 'error',
                  error: typeof resObj.error === 'string' ? resObj.error : undefined,
                })
              }
            }
          }
        } catch (error) {
          result = { success: false, error: errorMessage(error) }
        }
      } else {
        // Read-only commands or auto-apply mode execute immediately.
        let autoPreview: DocumentPreviewResult | null = null
        if (mutating && deps.preview) {
          try {
            autoPreview = await deps.preview(command)
          } catch {
            autoPreview = null
          }
        }
        try {
          result = await deps.execute(command)
        } catch (error) {
          result = { success: false, error: errorMessage(error) }
        }
        if (mutating && autoPreview?.ok && deps.onEditCardUpsert) {
          const resObj = (result && typeof result === 'object')
            ? result as DocumentOperationResult
            : { success: true }
          deps.onEditCardUpsert({
            id: requestId || autoPreview.preview.operationId,
            requestId,
            operationId: autoPreview.preview.operationId,
            runId: command.runId,
            agentId: command.agentId,
            agentName: command.agentName,
            action: command.action,
            status: resObj.success ? 'applied' : (resObj.stale || resObj.conflict ? 'stale' : 'error'),
            preview: autoPreview.preview,
            timestamp: Date.now(),
            error: !resObj.success && typeof resObj.error === 'string' ? resObj.error : undefined,
            autoApplied: true,
          })
        }
      }
      if (requestKey && epoch === invalidationEpoch) {
        recordSettled(requestKey, result)
      }
      // A request already received still needs its reply if this effect was
      // cleaned up mid-execution; otherwise the host blocks until timeout.
      await answerDocumentCommand(requestId, result)
      return result
    })()

    if (requestKey) {
      inFlight.set(requestKey, run)
      try {
        await run
      } finally {
        if (inFlight.get(requestKey) === run) {
          inFlight.delete(requestKey)
        }
      }
      return
    }

    await run
  }

  const evictIdle = (maxAgeMs: number, now: number = Date.now()): number => {
    let evicted = 0
    for (const [key, entry] of [...settled.entries()]) {
      if (now - entry.lastAccessedAt >= maxAgeMs) {
        deleteSettledEntry(key)
        evicted += 1
      }
    }
    return evicted
  }

  const clear = (): void => {
    invalidationEpoch += 1
    settled.clear()
    settledBytes = 0
  }

  const getSettledStats = (): SettledCacheStats => ({
    entries: settled.size,
    bytes: settledBytes,
  })

  return Object.assign(handler, {
    evictIdle,
    clear,
    getSettledStats,
  })
}

export function useAgentBridge() {
  useEffect(() => {
    const isSelected = (target: string) => {
      const selected = useEditorStore.getState().currentFile
      return Boolean(selected && isSamePath(selected, target))
    }
    const handleCommand = createAgentCommandHandler({
      execute: (command) => documentBridge.execute(command, isSelected),
      preview: (command) => documentBridge.preview(command, isSelected),
      getEditPolicy: () => useAgentStore.getState().editPolicy,
      approvalGate: editApprovalGate,
      sendDocumentResult: (requestId, result) =>
        desktopApi.agents.sendDocumentResult(requestId, result),
      sendDocumentEvent: (event) =>
        desktopApi.agents.sendDocumentEvent(event),
      onEditCardUpsert: (card) =>
        useAgentStore.getState().upsertDocumentEditCard(card),
      onEditCardUpdate: (id, patch) =>
        useAgentStore.getState().updateDocumentEditCard(id, patch),
    })
    const unregisterCache = registerCacheEvictionParticipant({
      id: 'agentBridgeCommandHandler',
      evictIdle: (maxAgeMs, now) => handleCommand.evictIdle(maxAgeMs, now),
      clear: () => handleCommand.clear(),
    })
    const unsubscribeIdentityReset = documentBridge.subscribeIdentityReset(() => {
      handleCommand.clear()
    })
    const unsubscribeCommand = subscribeDesktopEvent<AgentCommandPayload>('lw:agent-command', handleCommand)
    const unsubscribeCancel = subscribeDesktopEvent<{
      runId?: string
      operationId?: string
    }>('lw:agent-cancel', (payload) => {
      const { runId, operationId } = payload
      if (operationId) {
        documentBridge.cancelOperation(operationId)
        return
      }
      if (runId) {
        editApprovalGate.cancelRun(runId)
        documentBridge.cancelRun(runId)
      }
    })
    const unsubscribeEvents = documentBridge.subscribeDocumentEvents((event) => {
      if (!event.runId) return
      void desktopApi.agents.sendDocumentEvent(event).catch((error: unknown) => {
        console.warn('[AgentBridge] Failed to forward document event:', error)
      })
    })
    let lastFile = useEditorStore.getState().currentFile
    const unsubscribeEditor = useEditorStore.subscribe((state) => {
      if (state.currentFile === lastFile) return
      lastFile = state.currentFile
      editApprovalGate.invalidateForDocumentChange(state.currentFile)
    })
    return () => {
      editApprovalGate.cancelAll('cancelled')
      unregisterCache()
      handleCommand.clear()
      unsubscribeIdentityReset()
      unsubscribeCommand?.()
      unsubscribeCancel?.()
      unsubscribeEvents()
      unsubscribeEditor()
    }
  }, [])
}
