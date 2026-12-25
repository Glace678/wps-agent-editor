import { desktopApi } from '@/platform'
import { errorMessage } from '@/platform/app-error'
import { subscribeDesktopEvent } from '@/lib/desktop-events'
import { useEffect } from 'react'
import { useEditorStore } from '@/stores/editor.store'
import { isSamePath } from '@/lib/path'
import { documentBridge } from './document-bridge'

const DEFAULT_MAX_CACHED_REQUESTS = 128

export interface AgentCommandPayload {
  requestId: string
  command: Parameters<typeof documentBridge.execute>[0]
}

export interface AgentCommandHandlerDeps {
  execute: (command: Parameters<typeof documentBridge.execute>[0]) => Promise<unknown>
  sendDocumentResult: (requestId: string, result: unknown) => Promise<unknown>
  maxCachedRequests?: number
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
      try {
        result = await deps.execute(command)
      } catch (error) {
        result = { success: false, error: errorMessage(error) }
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
    const handleCommand = createAgentCommandHandler({
      execute: (command) =>
        documentBridge.execute(command, (target) => {
          const selected = useEditorStore.getState().currentFile
          return Boolean(selected && isSamePath(selected, target))
        }),
      sendDocumentResult: (requestId, result) =>
        desktopApi.agents.sendDocumentResult(requestId, result),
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
      if (runId) documentBridge.cancelRun(runId)
    })
    const unsubscribeEvents = documentBridge.subscribeDocumentEvents((event) => {
      if (!event.runId) return
      void desktopApi.agents.sendDocumentEvent(event).catch((error: unknown) => {
        console.warn('[AgentBridge] Failed to forward document event:', error)
      })
    })
    return () => {
      unsubscribeCommand?.()
      unsubscribeCancel?.()
      unsubscribeEvents()
    }
  }, [])
}
