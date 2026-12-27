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
import { isSamePath } from '@/lib/path'
import { documentBridge } from './document-bridge'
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
      try {
        result = await deps.execute(command)
      } catch (error) {
        result = { success: false, error: errorMessage(error) }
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
    const handleCommand = createAgentCommandHandler({
      execute: (command) =>
        documentBridge.execute(command, (target) => {
          const selected = useEditorStore.getState().currentFile
          return Boolean(selected && isSamePath(selected, target))
        }),
      sendDocumentResult: (requestId, result) =>
        desktopApi.agents.sendDocumentResult(requestId, result),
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
      if (runId) documentBridge.cancelRun(runId)
    })
    const unsubscribeEvents = documentBridge.subscribeDocumentEvents((event) => {
      if (!event.runId) return
      void desktopApi.agents.sendDocumentEvent({ ...event, runId: event.runId }).catch((error: unknown) => {
        console.warn('[AgentBridge] Failed to forward document event:', error)
      })
    })
    return () => {
      unregisterCache()
      handleCommand.clear()
      unsubscribeIdentityReset()
      unsubscribeCommand?.()
      unsubscribeCancel?.()
      unsubscribeEvents()
    }
  }, [])
}
