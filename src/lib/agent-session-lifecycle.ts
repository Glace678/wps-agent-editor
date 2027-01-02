import { getCurrentDesktopWindowLabel } from '@/platform/transport'
import type { ChatMessage } from '@/types/agent'
import type {
  ConversationMessage,
  ConversationRecord,
  ConversationSaveRequest,
  ConversationSummary,
} from '@/types/generated'

export type AgentLifecycleFlusher = () => Promise<void>

export const AGENT_LIFECYCLE_CANCEL_TIMEOUT_MS = 300
export const STREAM_FLUSH_FALLBACK_MS = 100

export const LAST_ACTIVE_AGENT_STORAGE_KEY = 'office-agentic:last-active-agent'
export const LAST_AGENT_CONVERSATIONS_STORAGE_KEY = 'office-agentic:last-agent-conversations'

export type StorageLike = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>

let activeFlusher: AgentLifecycleFlusher | null = null
let inFlightFlush: Promise<void> | null = null

export function hasAgentLifecycleFlusher(): boolean {
  return activeFlusher !== null
}

/**
 * Registers an awaitable agent lifecycle flush handler (typically owned by
 * `AgentSidebar`) for close/quit/reload guards. Mirrors `file-session-persistence.ts`.
 */
export function registerAgentLifecycleFlusher(flusher: AgentLifecycleFlusher): () => void {
  activeFlusher = flusher
  return () => {
    if (activeFlusher === flusher) {
      activeFlusher = null
    }
  }
}

/**
 * Triggers and awaits completion of the registered agent lifecycle flusher.
 * Coalesces concurrent invocations and resolves immediately when no flusher is active.
 */
export async function flushAgentLifecycle(): Promise<void> {
  if (inFlightFlush) return inFlightFlush
  const flusher = activeFlusher
  if (!flusher) return
  const run = (async () => {
    try {
      await flusher()
    } finally {
      inFlightFlush = null
    }
  })()
  inFlightFlush = run
  return run
}

export interface ActiveAgentRunMeta {
  runId: string
  agentId: string
  conversationId: string
  initialPersist?: Promise<unknown>
}

export interface FlushActiveAgentRunDeps {
  getActiveRunId: () => string | null
  setActiveRunId?: (runId: string | null) => void
  latchStop?: (runId: string) => void
  setIsStopping?: (stopping: boolean) => void
  endRun: (runId: string) => void
  cancelRun: (runId: string) => Promise<unknown>
  flushPendingStreamDeltas: () => void
  flushPendingCollaborationEvents?: () => void
  settleStreamingMessages: (runId: string | null, outcome: 'cancelled' | 'error') => void
  getActiveRunMeta: () => ActiveAgentRunMeta | null
  getAgentMessages: (agentId: string) => ChatMessage[]
  persistConversation: (conversationId: string, messages: ChatMessage[]) => Promise<unknown>
  awaitInFlightPersist?: () => Promise<void>
  cancelTimeoutMs?: number
  onCancelError?: (error: unknown) => void
  onPersistError?: (error: unknown) => void
}

async function awaitWithTimeout(promise: Promise<unknown>, timeoutMs: number): Promise<void> {
  if (timeoutMs <= 0) {
    await promise
    return
  }
  let timer: ReturnType<typeof setTimeout> | null = null
  try {
    await Promise.race([
      promise,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, timeoutMs)
      }),
    ])
  } finally {
    if (timer !== null) {
      clearTimeout(timer)
    }
  }
}

/**
 * Executes the ordered pre-exit agent lifecycle sequence:
 * 1. Latch stop intent, end document bridge run, and cancel backend run (bounded by sub-timeout).
 * 2. Flush buffered stream deltas & collaboration events before settling so deltas are not dropped as stale.
 * 3. Settle streaming messages for the run so partial assistant replies become persistable.
 * 4. Persist the settled conversation (or await any in-flight save).
 */
export async function flushActiveAgentRun(deps: FlushActiveAgentRunDeps): Promise<string | null> {
  const activeRunId = deps.getActiveRunId()
  const runMeta = deps.getActiveRunMeta()
  const cancelTimeoutMs = deps.cancelTimeoutMs ?? AGENT_LIFECYCLE_CANCEL_TIMEOUT_MS

  if (activeRunId) {
    deps.latchStop?.(activeRunId)
    deps.setIsStopping?.(true)
    deps.endRun(activeRunId)
    try {
      await awaitWithTimeout(
        Promise.resolve(deps.cancelRun(activeRunId)).catch((error) => {
          deps.onCancelError?.(error)
        }),
        cancelTimeoutMs,
      )
    } catch (error) {
      deps.onCancelError?.(error)
    }
  }

  // Always drain buffered deltas BEFORE settling so appendAssistantStreamBatch
  // accepts them while the run is not yet marked closed.
  deps.flushPendingCollaborationEvents?.()
  deps.flushPendingStreamDeltas()

  if (activeRunId) {
    deps.settleStreamingMessages(activeRunId, 'cancelled')
    deps.setActiveRunId?.(null)
  }

  if (runMeta && (!activeRunId || runMeta.runId === activeRunId)) {
    if (runMeta.initialPersist) {
      await Promise.resolve(runMeta.initialPersist).catch(() => {})
    }
    const settled = deps.getAgentMessages(runMeta.agentId)
    if (settled.length > 0) {
      try {
        await deps.persistConversation(runMeta.conversationId, settled)
      } catch (error) {
        deps.onPersistError?.(error)
      }
    }
  } else if (deps.awaitInFlightPersist) {
    await deps.awaitInFlightPersist().catch(() => {})
  }

  return activeRunId
}

export interface AgentSidebarUnmountCleanupDeps {
  flushPendingStreamDeltas: () => void
  flushPendingCollaborationEvents?: () => void
  getActiveRunId: () => string | null
  getIsRunning?: () => boolean
  getIsStopping?: () => boolean
  latchStop?: (runId: string) => void
  endRun: (runId: string) => void
  settleStreamingMessages: (runId: string | null, outcome: 'cancelled' | 'error') => void
  setActiveRunId: (runId: string | null) => void
  setIsRunning: (running: boolean) => void
  setIsStopping: (stopping: boolean) => void
  cancelRun?: (runId: string) => void
}

/**
 * Executes the ordered unmount cleanup contract for `AgentSidebar`:
 * 1. Flush buffered stream deltas & collaboration events BEFORE settling so
 *    deltas are committed while the run is still open.
 * 2. Latch stop intent, end document bridge run, settle streaming messages as
 *    `'cancelled'`, and clear `activeRunId`, `isRunning`, and `isStopping` so
 *    remounting the sidebar never inherits a locked running state.
 */
export function cleanupAgentSidebarOnUnmount(deps: AgentSidebarUnmountCleanupDeps): string | null {
  deps.flushPendingStreamDeltas()
  deps.flushPendingCollaborationEvents?.()

  const currentRunId = deps.getActiveRunId()
  if (currentRunId) {
    deps.latchStop?.(currentRunId)
    deps.endRun(currentRunId)
    deps.settleStreamingMessages(currentRunId, 'cancelled')
    deps.setActiveRunId(null)
    deps.setIsRunning(false)
    deps.setIsStopping(false)
    deps.cancelRun?.(currentRunId)
    return currentRunId
  }

  if (deps.getIsRunning?.() || deps.getIsStopping?.()) {
    deps.setIsRunning(false)
    deps.setIsStopping(false)
  }
  return null
}

export interface StreamFlushScheduler {
  schedule: () => void
  flushNow: () => void
  cancel: () => void
}

export interface StreamFlushSchedulerDeps {
  onFlush: () => void
  fallbackDelayMs?: number
  isHidden?: () => boolean
  requestFrame?: (cb: () => void) => number
  cancelFrame?: (id: number) => void
  scheduleTimeout?: (cb: () => void, ms: number) => ReturnType<typeof setTimeout>
  clearScheduledTimeout?: (id: ReturnType<typeof setTimeout>) => void
}

/**
 * Coordinates rAF + timer fallback flushing for buffered stream deltas so
 * occluded/background windows (where rAF is paused) still flush within `fallbackDelayMs`.
 */
export function createStreamFlushScheduler(deps: StreamFlushSchedulerDeps): StreamFlushScheduler {
  const fallbackDelayMs = deps.fallbackDelayMs ?? STREAM_FLUSH_FALLBACK_MS
  const isHidden = deps.isHidden ?? (() => typeof document !== 'undefined' && document.hidden)
  const requestFrame = deps.requestFrame ?? (
    typeof requestAnimationFrame === 'function'
      ? (cb: () => void) => requestAnimationFrame(cb)
      : null
  )
  const cancelFrame = deps.cancelFrame ?? (
    typeof cancelAnimationFrame === 'function'
      ? (id: number) => cancelAnimationFrame(id)
      : null
  )
  const scheduleTimeout = deps.scheduleTimeout ?? ((cb: () => void, ms: number) => setTimeout(cb, ms))
  const clearScheduledTimeout = deps.clearScheduledTimeout ?? ((id: ReturnType<typeof setTimeout>) => clearTimeout(id))

  let rafId: number | null = null
  let timerId: ReturnType<typeof setTimeout> | null = null

  const cancel = () => {
    if (rafId !== null && cancelFrame) {
      cancelFrame(rafId)
    }
    rafId = null
    if (timerId !== null) {
      clearScheduledTimeout(timerId)
    }
    timerId = null
  }

  const flushNow = () => {
    cancel()
    deps.onFlush()
  }

  const schedule = () => {
    if (!requestFrame) {
      flushNow()
      return
    }
    if (!isHidden() && rafId === null) {
      rafId = requestFrame(flushNow)
    }
    if (timerId === null) {
      timerId = scheduleTimeout(flushNow, fallbackDelayMs)
    }
  }

  return { schedule, flushNow, cancel }
}

function resolveStorage(storage?: StorageLike | null): StorageLike | null {
  if (storage !== undefined) return storage
  try {
    return typeof localStorage !== 'undefined' ? localStorage : null
  } catch {
    return null
  }
}

export function readLastActiveAgentId(storage?: StorageLike | null): string | null {
  const store = resolveStorage(storage)
  if (!store) return null
  try {
    const value = store.getItem(LAST_ACTIVE_AGENT_STORAGE_KEY)?.trim()
    return value ? value : null
  } catch {
    return null
  }
}

export function writeLastActiveAgentId(agentId: string | null, storage?: StorageLike | null): void {
  const store = resolveStorage(storage)
  if (!store) return
  try {
    if (agentId && agentId.trim()) {
      store.setItem(LAST_ACTIVE_AGENT_STORAGE_KEY, agentId)
    } else {
      store.removeItem(LAST_ACTIVE_AGENT_STORAGE_KEY)
    }
  } catch {
    // Ignore storage quota or restricted-context errors.
  }
}

export function readLastConversationMap(storage?: StorageLike | null): Record<string, string> {
  const store = resolveStorage(storage)
  if (!store) return {}
  try {
    const raw = store.getItem(LAST_AGENT_CONVERSATIONS_STORAGE_KEY)
    if (!raw) return {}
    const parsed: unknown = JSON.parse(raw)
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      return {}
    }
    const result: Record<string, string> = {}
    for (const [agentId, convId] of Object.entries(parsed)) {
      if (agentId && typeof convId === 'string' && convId.trim()) {
        result[agentId] = convId
      }
    }
    return result
  } catch {
    return {}
  }
}

function writeLastConversationMap(map: Record<string, string>, storage?: StorageLike | null): void {
  const store = resolveStorage(storage)
  if (!store) return
  try {
    const keys = Object.keys(map)
    if (keys.length === 0) {
      store.removeItem(LAST_AGENT_CONVERSATIONS_STORAGE_KEY)
    } else {
      store.setItem(LAST_AGENT_CONVERSATIONS_STORAGE_KEY, JSON.stringify(map))
    }
  } catch {
    // Ignore storage quota or restricted-context errors.
  }
}

export function getLastConversationId(agentId: string, storage?: StorageLike | null): string | null {
  if (!agentId) return null
  const map = readLastConversationMap(storage)
  return map[agentId] ?? null
}

export function setLastConversationId(
  agentId: string,
  conversationId: string,
  storage?: StorageLike | null,
): void {
  if (!agentId || !conversationId) return
  const map = readLastConversationMap(storage)
  if (map[agentId] === conversationId) return
  map[agentId] = conversationId
  writeLastConversationMap(map, storage)
}

export function clearLastConversationId(agentId: string, storage?: StorageLike | null): void {
  if (!agentId) return
  const map = readLastConversationMap(storage)
  if (!(agentId in map)) return
  delete map[agentId]
  writeLastConversationMap(map, storage)
}

export function clearLastConversationIdIfMatches(
  conversationId: string,
  storage?: StorageLike | null,
): void {
  if (!conversationId) return
  const map = readLastConversationMap(storage)
  let changed = false
  for (const [agentId, storedId] of Object.entries(map)) {
    if (storedId === conversationId) {
      delete map[agentId]
      changed = true
    }
  }
  if (changed) {
    writeLastConversationMap(map, storage)
  }
}

export function isMainDesktopWindow(windowLabel?: string | null): boolean {
  const resolved = windowLabel !== undefined
    ? (windowLabel?.trim() || undefined)
    : getCurrentDesktopWindowLabel()
  return !resolved || resolved === 'main'
}

export function isConversationNotFoundError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error)
  const code = typeof error === 'object' && error !== null && 'code' in error
    ? String((error as { code?: unknown }).code)
    : ''
  return code === 'not-found' || /not found|enoent|no such file/i.test(message)
}

export function isConversationConflictError(error: unknown): boolean {
  const code = typeof error === 'object' && error !== null && 'code' in error
    ? String((error as { code?: unknown }).code)
    : ''
  return code === 'conversation-conflict'
}

export type RestoreConversationOutcome =
  | 'restored'
  | 'skipped-no-pointer'
  | 'skipped-secondary-window'
  | 'skipped-user-active'
  | 'skipped-stale'
  | 'cleared-missing'
  | 'failed'

export interface RestoreLastAgentConversationParams {
  agentId: string
  summaries?: readonly ConversationSummary[]
  windowLabel?: string | null
  hasUserInteracted: () => boolean
  isRunning: () => boolean
  hasExistingMessages: () => boolean
  isStillActiveAgent: () => boolean
  beginLoadRequest: () => number
  isCurrentLoadRequest: (seq: number) => boolean
  getConversation: (conversationId: string) => Promise<ConversationRecord>
  applyConversation: (agentId: string, conversation: ConversationRecord) => void
  storage?: StorageLike | null
  onError?: (error: unknown) => void
}

/**
 * Restores the last active conversation for `agentId` after agents load on mount
 * in the main window, skipping if the user already started a new chat or active run,
 * and clearing the stored pointer only when the backend confirms `not-found`.
 */
export async function restoreLastAgentConversation(
  params: RestoreLastAgentConversationParams,
): Promise<RestoreConversationOutcome> {
  if (!isMainDesktopWindow(params.windowLabel)) {
    return 'skipped-secondary-window'
  }
  if (params.hasUserInteracted() || params.isRunning() || params.hasExistingMessages()) {
    return 'skipped-user-active'
  }

  const savedConversationId = getLastConversationId(params.agentId, params.storage)
  if (!savedConversationId) {
    return 'skipped-no-pointer'
  }

  const requestSeq = params.beginLoadRequest()
  try {
    const conversation = await params.getConversation(savedConversationId)
    if (
      !params.isCurrentLoadRequest(requestSeq)
      || !params.isStillActiveAgent()
      || params.hasUserInteracted()
      || params.isRunning()
      || params.hasExistingMessages()
    ) {
      return 'skipped-stale'
    }
    params.applyConversation(params.agentId, conversation)
    return 'restored'
  } catch (error) {
    if (isConversationNotFoundError(error)) {
      clearLastConversationId(params.agentId, params.storage)
      return 'cleared-missing'
    }
    params.onError?.(error)
    return 'failed'
  }
}

export interface PersistConversationWithCasParams {
  conversationId: string
  localMessages: ConversationMessage[]
  resolveInitialMessages: (
    conversationId: string,
    incoming: ConversationMessage[],
  ) => Promise<ConversationMessage[]>
  getExpectedRevision: (conversationId: string) => number | undefined
  saveConversation: (request: ConversationSaveRequest) => Promise<ConversationRecord>
  getConversation: (conversationId: string) => Promise<ConversationRecord>
  mergeMessages: (
    onDisk: readonly ConversationMessage[],
    incoming: readonly ConversationMessage[],
  ) => ConversationMessage[]
  onSaved: (record: ConversationRecord) => void
  onMergedSaved?: (record: ConversationRecord) => void
  onConflictReloaded?: (latest: ConversationRecord) => void
}

export interface PersistConversationWithCasResult {
  record: ConversationRecord
  status: 'saved' | 'merged-retry' | 'reloaded-after-conflict'
}

export async function persistConversationWithCas(
  params: PersistConversationWithCasParams,
): Promise<PersistConversationWithCasResult> {
  const messagesToSave = await params.resolveInitialMessages(
    params.conversationId,
    params.localMessages,
  )
  const expectedRevision = params.getExpectedRevision(params.conversationId) ?? 0
  try {
    const record = await params.saveConversation({
      id: params.conversationId,
      messages: messagesToSave,
      expectedRevision,
    })
    params.onSaved(record)
    return { record, status: 'saved' }
  } catch (error) {
    if (!isConversationConflictError(error)) {
      throw error
    }
    const latest = await params.getConversation(params.conversationId)
    const mergedMessages = params.mergeMessages(latest.messages, params.localMessages)
    try {
      const retried = await params.saveConversation({
        id: params.conversationId,
        messages: mergedMessages,
        expectedRevision: latest.summary.revision,
      })
      params.onSaved(retried)
      params.onMergedSaved?.(retried)
      return { record: retried, status: 'merged-retry' }
    } catch (retryError) {
      if (!isConversationConflictError(retryError)) {
        throw retryError
      }
      const freshest = await params.getConversation(params.conversationId).catch(() => latest)
      params.onConflictReloaded?.(freshest)
      return { record: freshest, status: 'reloaded-after-conflict' }
    }
  }
}
