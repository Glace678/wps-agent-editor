import { desktopApi } from '@/platform'
import { errorMessage } from '@/platform/app-error'
import { subscribeDesktopEvent } from '@/lib/desktop-events'
import { useEffect } from 'react'
import { useEditorStore } from '@/stores/editor.store'
import { useAgentStore } from '@/stores/agent.store'
import { isSamePath } from '@/lib/path'
import type { AgentEditPolicy, DocumentEditCardRecord } from '@/types/agent'
import type { DocumentEvent, DocumentOperationResult, DocumentPreviewResult } from '@/types/document'
import { documentBridge } from './document-bridge'
import { editApprovalGate, type EditApprovalGate } from './edit-approval-gate'

const DEFAULT_MAX_CACHED_REQUESTS = 128

export interface AgentCommandPayload {
  requestId: string
  command: Parameters<typeof documentBridge.execute>[0]
}

export interface AgentCommandHandlerDeps {
  execute: (command: Parameters<typeof documentBridge.execute>[0]) => Promise<unknown>
  sendDocumentResult: (requestId: string, result: unknown) => Promise<unknown>
  maxCachedRequests?: number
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

export function createAgentCommandHandler(deps: AgentCommandHandlerDeps) {
  const maxCachedRequests = Math.max(0, deps.maxCachedRequests ?? DEFAULT_MAX_CACHED_REQUESTS)
  const inFlight = new Map<string, Promise<unknown>>()
  const settled = new Map<string, unknown>()

  const answerDocumentCommand = async (requestId: string, result: unknown): Promise<void> => {
    try {
      await deps.sendDocumentResult(requestId, result)
    } catch (error) {
      console.warn('[AgentBridge] Failed to send document result for', requestId, error)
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
    if (maxCachedRequests <= 0) return
    settled.delete(requestKey)
    settled.set(requestKey, result)
    while (settled.size > maxCachedRequests) {
      const oldest = settled.keys().next().value
      if (oldest === undefined) break
      settled.delete(oldest)
    }
  }

  return async (payload: AgentCommandPayload): Promise<void> => {
    const { requestId, command } = payload
    const requestKey = typeof requestId === 'string' ? requestId.trim() : ''

    if (requestKey) {
      const existingInFlight = inFlight.get(requestKey)
      if (existingInFlight !== undefined) {
        await existingInFlight
        return
      }

      if (settled.has(requestKey)) {
        const cachedResult = settled.get(requestKey)
        // Refresh LRU recency on hit and reply with the cached answer without re-executing.
        settled.delete(requestKey)
        settled.set(requestKey, cachedResult)
        await answerDocumentCommand(requestId, cachedResult)
        return
      }
    }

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

            const decision = await deps.approvalGate.waitForDecision({
              requestId,
              operationId,
              runId: command.runId,
              documentPath: preview.documentPath,
            })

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
              // Approved: verify document identity (expectedGeneration) and revision (baseRevision).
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

      if (requestKey) {
        recordSettled(requestKey, result)
      }
      // A request already received still needs its reply if this effect was
      // replaced during execution; a closing window may reject IPC harmlessly.
      await answerDocumentCommand(requestId, result)
      return result
    })()

    if (requestKey) {
      inFlight.set(requestKey, run)
      try {
        await run
      } finally {
        inFlight.delete(requestKey)
      }
      return
    }

    await run
  }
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
    const unsubscribeCommand = subscribeDesktopEvent<AgentCommandPayload>('lw:agent-command', handleCommand)
    const unsubscribeCancel = subscribeDesktopEvent<{ runId?: string }>('lw:agent-cancel', (payload) => {
      const { runId } = payload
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
      unsubscribeCommand?.()
      unsubscribeCancel?.()
      unsubscribeEvents()
      unsubscribeEditor()
    }
  }, [])
}
