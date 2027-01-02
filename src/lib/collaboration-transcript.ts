import type {
  AgentCacheUsage,
  AgentCollaborationEvent,
  AgentCollaborationEventType,
  AgentConfig,
  CollaborationMode,
} from '@/types/agent'
import { resolveAgentIdentity, type AgentIdentity } from './agent-model'
import { stripToolFences, stripToolFencesLive } from './tool-fence-sanitizer'

export { stripToolFences, stripToolFencesLive }

/** A right-aligned bubble: the user task that started the collaboration. */
export interface TaskTranscriptItem {
  kind: 'task'
  key: string
  text: string
}

/** A model speech bubble (WeChat group-chat style, left aligned with logo). */
export interface SpeechTranscriptItem {
  kind: 'speech'
  key: string
  agent: AgentIdentity
  text: string
  streaming: boolean
  /** False when the previous visible row is another bubble from the same agent. */
  clusterHead: boolean
}

/** Transient "agent is thinking" row with animated dots. */
export interface TypingTranscriptItem {
  kind: 'typing'
  key: string
  agent: AgentIdentity
  clusterHead: boolean
}

/** Rich card describing a delegation: from which model to which model. */
export interface DelegationTranscriptItem {
  kind: 'delegation'
  key: string
  from: AgentIdentity
  to: AgentIdentity
  text: string
}

export type SystemLineKey =
  | 'directorReady'
  | 'synthesizerReady'
  | 'taskAssigned'
  | 'handoff'
  | 'toolInvoked'
  | 'documentApplied'
  | 'documentRejected'
  | 'approvalRequired'
  | 'runPaused'
  | 'runComplete'
  | 'runCancelled'
  | 'conflict'
  // Renderer-only: shown when older trace events were trimmed from memory.
  | 'eventsTruncated'
  | 'error'

export interface SystemTranscriptItem {
  kind: 'system'
  key: string
  tone: 'info' | 'success' | 'warning' | 'error'
  messageKey: SystemLineKey
  params: Record<string, string>
}

const SYSTEM_LINE_KEYS: readonly SystemLineKey[] = [
  'directorReady',
  'synthesizerReady',
  'taskAssigned',
  'handoff',
  'toolInvoked',
  'documentApplied',
  'documentRejected',
  'approvalRequired',
  'runPaused',
  'runComplete',
  'runCancelled',
  'conflict',
  'eventsTruncated',
  'error',
]

/** Narrows an unknown value to SystemLineKey without an unchecked cast. */
export function isSystemLineKey(value: unknown): value is SystemLineKey {
  return typeof value === 'string'
    && (SYSTEM_LINE_KEYS as readonly string[]).includes(value)
}

export type TranscriptItem =
  | TaskTranscriptItem
  | SpeechTranscriptItem
  | TypingTranscriptItem
  | DelegationTranscriptItem
  | SystemTranscriptItem

type InternalItem =
  | (TaskTranscriptItem & { hidden?: boolean })
  | (SpeechTranscriptItem & { hidden?: boolean })
  | (TypingTranscriptItem & { hidden?: boolean })
  | (DelegationTranscriptItem & { hidden?: boolean })
  | (SystemTranscriptItem & { hidden?: boolean })

const OPERATION_PHASE_PREFIX = /^(?:start|stream|message|question|answer|complete):/
const OPERATION_FINALIZE_SUFFIX = /:(?:stripped|limit)$/
const OPERATION_ROUND_OR_FINALIZE_SUFFIX = /:(?:\d+|stripped|limit)$/

const MAX_SANITIZE_CACHE_ENTRIES = 2048
const MAX_SANITIZE_CACHE_BYTES = 512 * 1024
const MAX_LIVE_SANITIZE_CACHE_BYTES = 256 * 1024

interface StringCacheEntry {
  value: string
  bytes: number
  lastAccessedAt: number
}

interface StringCache {
  get(key: string, now?: number): string | undefined
  set(key: string, value: string, now?: number): void
  evictIdle(maxAgeMs: number, now?: number): number
  clear(): void
}

function estimateStringCacheEntryBytes(key: string, value: string): number {
  return (key.length + value.length) * 2
}

function createBoundedStringCache(
  maxEntries = MAX_SANITIZE_CACHE_ENTRIES,
  maxBytes = MAX_SANITIZE_CACHE_BYTES,
): StringCache {
  const entryCap = Math.max(0, Math.floor(maxEntries))
  const byteCap = Math.max(0, Math.floor(maxBytes))
  const cache = new Map<string, StringCacheEntry>()
  let totalBytes = 0

  return {
    get(key, now = Date.now()) {
      const hit = cache.get(key)
      if (hit === undefined) return undefined
      hit.lastAccessedAt = now
      cache.delete(key)
      cache.set(key, hit)
      return hit.value
    },
    set(key, value, now = Date.now()) {
      const entryBytes = estimateStringCacheEntryBytes(key, value)
      const existing = cache.get(key)
      if (existing !== undefined) {
        cache.delete(key)
        totalBytes -= existing.bytes
      }
      if (entryCap <= 0 || byteCap <= 0 || entryBytes > byteCap) {
        return
      }
      while (cache.size >= entryCap || totalBytes + entryBytes > byteCap) {
        const oldest = cache.entries().next().value
        if (oldest === undefined) break
        const [oldestKey, oldestEntry] = oldest
        cache.delete(oldestKey)
        totalBytes -= oldestEntry.bytes
      }
      cache.set(key, { value, bytes: entryBytes, lastAccessedAt: now })
      totalBytes += entryBytes
    },
    evictIdle(maxAgeMs, now = Date.now()) {
      let evicted = 0
      for (const [key, entry] of cache) {
        if (now - entry.lastAccessedAt >= maxAgeMs) {
          cache.delete(key)
          totalBytes -= entry.bytes
          evicted += 1
        }
      }
      if (cache.size === 0) totalBytes = 0
      return evicted
    },
    clear() {
      cache.clear()
      totalBytes = 0
    },
  }
}

interface TextSanitizers {
  stripToolFences: (text: string) => string
  stripToolFencesLive: (text: string) => string
}

const DEFAULT_SANITIZERS: TextSanitizers = {
  stripToolFences,
  stripToolFencesLive,
}

/**
 * Strips known event-phase prefixes (`start:`, `stream:`, `message:`,
 * `question:`, `answer:`, `complete:`) from an `operationId` so events
 * belonging to the same agent invocation and round share a single correlation
 * key.
 */
export function normalizeInvocationKey(operationId?: string): string | undefined {
  if (!operationId) return undefined
  const normalized = operationId.replace(OPERATION_PHASE_PREFIX, '')
  return normalized || undefined
}

function isFoldedRoundSuffix(normalizedKey: string): boolean {
  return OPERATION_FINALIZE_SUFFIX.test(normalizedKey)
}

function getInvocationBaseKey(normalizedKey: string): string | undefined {
  if (!OPERATION_ROUND_OR_FINALIZE_SUFFIX.test(normalizedKey)) return undefined
  const base = normalizedKey.replace(OPERATION_ROUND_OR_FINALIZE_SUFFIX, '')
  return base || undefined
}

/**
 * Aggregates provider-reported prompt-cache usage across a collaboration run.
 *
 * Only `agent-complete` events are counted (wps_06 F1): the backend emits the
 * same usage on the per-round `agent-message` events and again as the grand
 * total on `agent-complete`, so accumulating both doubled every number. One
 * completion event per invocation carries exactly that invocation's totals.
 *
 * Only frames whose provider actually measured caching contribute, so a run
 * against a provider that never reports cache numbers stays `measured: false`
 * instead of showing a fabricated 0% hit rate.
 */
export function summarizeCollaborationCacheUsage(
  events: AgentCollaborationEvent[],
): AgentCacheUsage {
  const summary: AgentCacheUsage = {
    measured: false,
    requests: 0,
    promptTokens: 0,
    cacheReadTokens: 0,
    cacheMissTokens: 0,
    cacheWriteTokens: 0,
    completionTokens: 0,
    reasoningTokens: 0,
    totalTokens: 0,
    hitRate: 0,
  }
  for (const event of events) {
    if (event.type !== 'agent-complete') continue
    const usage = event.cacheUsage
    if (!usage?.measured) continue
    summary.measured = true
    summary.requests += usage.requests
    summary.promptTokens += usage.promptTokens
    summary.cacheReadTokens += usage.cacheReadTokens
    summary.cacheMissTokens += usage.cacheMissTokens
    summary.cacheWriteTokens += usage.cacheWriteTokens
    summary.completionTokens += usage.completionTokens
    summary.reasoningTokens += usage.reasoningTokens
    summary.totalTokens += usage.totalTokens
  }
  const denominator =
    summary.cacheReadTokens + summary.cacheWriteTokens + summary.cacheMissTokens
  summary.hitRate = denominator > 0 ? summary.cacheReadTokens / denominator : 0
  return summary
}

type HiddenSpeech = SpeechTranscriptItem & { hidden?: boolean }

/**
 * Mutable reducer state shared by the per-event handler functions. Handlers
 * interact with the in-progress transcript only through this context, never
 * with the raw maps directly.
 */
interface TranscriptContext {
  readonly mode: CollaborationMode
  readonly items: readonly InternalItem[]
  readonly sanitizers: TextSanitizers
  nextKey(): string
  commitItem(item: InternalItem): void
  pushSystem(
    messageKey: SystemLineKey,
    tone: SystemTranscriptItem['tone'],
    params?: Record<string, string>,
  ): void
  settleTyping(agentId?: string, operationId?: string): void
  settleAgentTyping(agentId: string, operationId?: string): void
  settleAllTyping(): void
  settleAgentSpeech(agentId: string, operationId?: string): void
  /**
   * Finalizes every still-streaming speech bubble. Called when a run terminates
   * (`run-complete`, `run-cancelled`, or run-level `error`) so partial answers
   * do not keep rendering a streaming spinner forever.
   */
  settleAllSpeech(): void
  pushTyping(event: AgentCollaborationEvent): void
  /** Creates a bubble or merges the text into the bubble keyed by operationId. */
  upsertSpeech(
    event: AgentCollaborationEvent,
    text: string,
    streaming: boolean,
  ): string | undefined
  findSpeechForAgent(agentId: string): HiddenSpeech | undefined
  findSpeechForEvent(event: AgentCollaborationEvent): HiddenSpeech | undefined
  speechKeyForOperation(operationId: string): string | undefined
  bindSpeechOperation(operationId: string | undefined, key: string): void
  getItemByKey(key: string): InternalItem | undefined
  markSpeechSettled(key: string): void
  isSpeechSettled(key: string): boolean
  identityOfRef(ref: {
    agentId?: string
    agentName?: string
    providerId?: string
    model?: string
  }): AgentIdentity
}

function createTranscriptContext(
  agents: AgentConfig[],
  mode: CollaborationMode,
  sanitizers: TextSanitizers = DEFAULT_SANITIZERS,
): TranscriptContext {
  const items: InternalItem[] = []
  const itemsByKey = new Map<string, InternalItem>()
  let uid = 0
  const nextKey = () => `item-${uid++}`

  const pushItem = (item: InternalItem) => {
    items.push(item)
    itemsByKey.set(item.key, item)
  }

  const speechByOperation = new Map<string, string>()
  const lastSpeechByInvocation = new Map<string, string>()
  const lastSpeechByAgent = new Map<string, string>()
  // Item keys whose text was finalized by an agent-message. A second
  // agent-message without intervening stream frames starts a new bubble
  // instead of overwriting the previous turn (e.g. director turns around
  // delegation rounds).
  const settledSpeech = new Set<string>()
  const typingByAgent = new Map<string, string>()
  const typingByInvocation = new Map<string, string>()

  const bindSpeechOperation = (operationId: string | undefined, key: string) => {
    if (!operationId) return
    speechByOperation.set(operationId, key)
    const normalizedKey = normalizeInvocationKey(operationId)
    if (!normalizedKey) return
    speechByOperation.set(normalizedKey, key)
    const baseKey = getInvocationBaseKey(normalizedKey)
    if (baseKey) lastSpeechByInvocation.set(baseKey, key)
  }

  const resolveSpeechKeyForOperation = (operationId?: string): string | undefined => {
    if (!operationId) return undefined
    const normalizedKey = normalizeInvocationKey(operationId)
    const direct =
      (normalizedKey ? speechByOperation.get(normalizedKey) : undefined)
      ?? speechByOperation.get(operationId)
    if (direct !== undefined) return direct
    if (normalizedKey) {
      if (isFoldedRoundSuffix(normalizedKey)) {
        const baseKey = getInvocationBaseKey(normalizedKey)
        if (baseKey) return lastSpeechByInvocation.get(baseKey)
      }
      if (operationId.startsWith('complete:')) {
        return lastSpeechByInvocation.get(normalizedKey)
      }
    }
    return undefined
  }

  const identityOfRef: TranscriptContext['identityOfRef'] = (ref) =>
    resolveAgentIdentity(ref, agents)

  const settleTyping = (agentId?: string, operationId?: string) => {
    const invocationKey = normalizeInvocationKey(operationId)
    if (invocationKey) {
      const key = typingByInvocation.get(invocationKey)
      if (key) {
        const item = itemsByKey.get(key)
        if (item) item.hidden = true
        typingByInvocation.delete(invocationKey)
        return
      }
      if (typingByInvocation.size > 0) {
        const prefix = `${invocationKey}:`
        let settledByPrefix = false
        for (const [invKey, itemKey] of typingByInvocation.entries()) {
          if (invKey.startsWith(prefix)) {
            const item = itemsByKey.get(itemKey)
            if (item) item.hidden = true
            typingByInvocation.delete(invKey)
            settledByPrefix = true
          }
        }
        if (settledByPrefix) return
      }
    }
    if (!agentId) return
    const key = typingByAgent.get(agentId)
    if (!key) return
    const item = itemsByKey.get(key)
    if (item) item.hidden = true
    typingByAgent.delete(agentId)
  }

  const settleAgentTyping = (agentId: string, operationId?: string) => {
    const invocationKey = normalizeInvocationKey(operationId)
    if (invocationKey) {
      settleTyping(agentId, operationId)
      return
    }
    settleTyping(agentId)
    for (const item of items) {
      if (item.kind === 'typing' && item.agent.agentId === agentId) {
        item.hidden = true
      }
    }
    for (const [invKey, itemKey] of typingByInvocation.entries()) {
      const item = itemsByKey.get(itemKey)
      if (item && item.kind === 'typing' && item.agent.agentId === agentId) {
        typingByInvocation.delete(invKey)
      }
    }
  }

  const settleAllTyping = () => {
    for (const item of items) {
      if (item.kind === 'typing') item.hidden = true
    }
    typingByAgent.clear()
    typingByInvocation.clear()
  }

  const settleAgentSpeech = (agentId: string, operationId?: string) => {
    const normalizedKey = normalizeInvocationKey(operationId)
    if (normalizedKey) {
      const key = resolveSpeechKeyForOperation(operationId)
      if (key) {
        const item = itemsByKey.get(key)
        if (item && item.kind === 'speech' && item.streaming) {
          item.streaming = false
          settledSpeech.add(item.key)
        }
      }
      return
    }
    for (const item of items) {
      if (item.kind === 'speech' && item.streaming && item.agent.agentId === agentId) {
        item.streaming = false
        settledSpeech.add(item.key)
      }
    }
  }

  // wps_06 A4: completion/cancellation/error must end the run for speech bubbles too.
  const settleAllSpeech = () => {
    for (const item of items) {
      if (item.kind === 'speech' && item.streaming) {
        item.streaming = false
        settledSpeech.add(item.key)
      }
    }
  }

  const pushSystem: TranscriptContext['pushSystem'] = (
    messageKey,
    tone,
    params = {},
  ) => {
    pushItem({ kind: 'system', key: nextKey(), tone, messageKey, params })
  }

  const pushTyping: TranscriptContext['pushTyping'] = (event) => {
    if (!event.agentId) return
    const invocationKey = normalizeInvocationKey(event.operationId)
    settleTyping(event.agentId, event.operationId)
    const key = nextKey()
    pushItem({
      kind: 'typing',
      key,
      agent: identityOfRef(event),
      clusterHead: true,
    })
    if (invocationKey) {
      typingByInvocation.set(invocationKey, key)
    } else {
      typingByAgent.set(event.agentId, key)
    }
  }

  const upsertSpeech: TranscriptContext['upsertSpeech'] = (
    event,
    text,
    streaming,
  ) => {
    const agent = identityOfRef(event)
    if (!agent.agentId) return undefined
    settleTyping(agent.agentId, event.operationId)
    const operationKey = resolveSpeechKeyForOperation(event.operationId)
    if (operationKey) {
      const item = itemsByKey.get(operationKey)
      if (item && item.kind === 'speech') {
        item.text = text
        item.streaming = streaming
        item.hidden = false
        bindSpeechOperation(event.operationId, item.key)
        return item.key
      }
    }
    const key = nextKey()
    pushItem({
      kind: 'speech',
      key,
      agent,
      text,
      streaming,
      clusterHead: true,
    })
    bindSpeechOperation(event.operationId, key)
    lastSpeechByAgent.set(agent.agentId, key)
    return key
  }

  const findSpeechForAgent = (agentId: string): HiddenSpeech | undefined => {
    const key = lastSpeechByAgent.get(agentId)
    if (key === undefined) return undefined
    const item = itemsByKey.get(key)
    return item?.kind === 'speech' ? item : undefined
  }

  const speechKeyForOperation = (operationId: string): string | undefined =>
    resolveSpeechKeyForOperation(operationId)

  const findSpeechForEvent = (
    event: AgentCollaborationEvent,
  ): HiddenSpeech | undefined => {
    const normalizedKey = normalizeInvocationKey(event.operationId)
    if (normalizedKey) {
      const key = resolveSpeechKeyForOperation(event.operationId)
      if (key === undefined) return undefined
      const item = itemsByKey.get(key)
      return item?.kind === 'speech' ? item : undefined
    }
    return event.agentId ? findSpeechForAgent(event.agentId) : undefined
  }

  return {
    mode,
    items,
    sanitizers,
    nextKey,
    commitItem: pushItem,
    pushSystem,
    settleTyping,
    settleAgentTyping,
    settleAllTyping,
    settleAgentSpeech,
    settleAllSpeech,
    pushTyping,
    upsertSpeech,
    findSpeechForAgent,
    findSpeechForEvent,
    speechKeyForOperation,
    bindSpeechOperation,
    getItemByKey: (key) => itemsByKey.get(key),
    markSpeechSettled: (key) => {
      settledSpeech.add(key)
    },
    isSpeechSettled: (key) => settledSpeech.has(key),
    identityOfRef,
  }
}

type TranscriptEventHandler = (
  event: AgentCollaborationEvent,
  ctx: TranscriptContext,
) => void

const onRunStart: TranscriptEventHandler = (event, ctx) => {
  if (event.content?.trim()) {
    ctx.commitItem({ kind: 'task', key: ctx.nextKey(), text: event.content })
  }
}

const onTaskCreated: TranscriptEventHandler = (event, ctx) => {
  ctx.pushSystem(
    ctx.mode === 'directed' ? 'directorReady' : 'synthesizerReady',
    'info',
    { agent: event.agentName || '' },
  )
}

const onTaskAssigned: TranscriptEventHandler = (event, ctx) => {
  ctx.settleTyping(event.agentId)
  ctx.pushSystem('taskAssigned', 'info', { agent: event.agentName || '' })
}

const onAgentStart: TranscriptEventHandler = (event, ctx) => {
  ctx.pushTyping(event)
}

const onAgentStream: TranscriptEventHandler = (event, ctx) => {
  // Store frames are accumulated per operationId; hide half-emitted
  // tool fences and keep the typing row until real prose arrives.
  const visible = event.content ? ctx.sanitizers.stripToolFencesLive(event.content) : ''
  if (visible) ctx.upsertSpeech(event, visible, true)
}

const onAgentMessage: TranscriptEventHandler = (event, ctx) => {
  const visible = event.content ? ctx.sanitizers.stripToolFences(event.content) : ''
  const agentId = event.agentId
  const normalizedKey = normalizeInvocationKey(event.operationId)
  const isFoldedSuffix = normalizedKey !== undefined && isFoldedRoundSuffix(normalizedKey)
  const activeSpeech = agentId ? ctx.findSpeechForEvent(event) : undefined
  const lastKey = activeSpeech?.key
  // Finalize the still-streaming bubble of the current turn only, or fold
  // `:stripped` / `:limit` follow-up messages onto the active round bubble.
  // When no previous speech item exists (e.g. a tool-only message arriving
  // before any prose) activeSpeech is undefined and this handler only
  // settles the typing row.
  if (agentId && activeSpeech && lastKey !== undefined
      && (isFoldedSuffix || !visible || !ctx.isSpeechSettled(lastKey))) {
    if (visible) {
      activeSpeech.text = visible
      activeSpeech.streaming = false
      activeSpeech.hidden = false
      ctx.bindSpeechOperation(event.operationId, lastKey)
      ctx.markSpeechSettled(lastKey)
    } else {
      // Tool-only turn: the delegation card / system line replaces it.
      // Only hide the prior bubble when we can tie it to THIS turn — via
      // a shared normalized invocation key, a folded suffix, or a
      // still-streaming bubble. If the last bubble belongs to an earlier,
      // already-answered turn, leave it visible and just clear the typing row.
      const belongsToCurrentTurn =
        isFoldedSuffix
        || (event.operationId !== undefined
          && ctx.speechKeyForOperation(event.operationId) === lastKey)
        || activeSpeech.streaming === true
      if (belongsToCurrentTurn) {
        activeSpeech.hidden = true
        activeSpeech.streaming = false
        ctx.bindSpeechOperation(event.operationId, lastKey)
        ctx.markSpeechSettled(lastKey)
      }
    }
    ctx.settleTyping(agentId, event.operationId)
    return
  }
  // A later finalized turn (or a message without preceding stream
  // frames) becomes its own bubble.
  if (visible && agentId) {
    const freshKey = ctx.upsertSpeech(event, visible, false)
    if (freshKey) ctx.markSpeechSettled(freshKey)
  }
  ctx.settleTyping(agentId, event.operationId)
}

const onAgentDelegated: TranscriptEventHandler = (event, ctx) => {
  ctx.settleTyping(event.fromAgentId)
  ctx.commitItem({
    kind: 'delegation',
    key: ctx.nextKey(),
    from: ctx.identityOfRef({
      agentId: event.fromAgentId,
      agentName: event.fromAgentName,
    }),
    to: ctx.identityOfRef({
      agentId: event.toAgentId,
      agentName: event.toAgentName,
    }),
    text: event.content || '',
  })
}

const onAgentTool: TranscriptEventHandler = (event, ctx) => {
  ctx.settleTyping(event.agentId)
  if (event.tool === 'delegate_task') return
  ctx.pushSystem('toolInvoked', 'info', {
    agent: event.agentName || '',
    tool: event.tool || 'tool',
  })
}

const onDocumentOperationApplied: TranscriptEventHandler = (event, ctx) => {
  ctx.settleTyping(event.agentId)
  ctx.pushSystem('documentApplied', 'info', {
    agent: event.agentName || '',
    action: event.action || '',
  })
}

const onDocumentOperationRejected: TranscriptEventHandler = (event, ctx) => {
  ctx.settleTyping(event.agentId)
  ctx.pushSystem('documentRejected', 'warning', {
    agent: event.agentName || '',
    action: event.action || '',
  })
}

const onHandoff: TranscriptEventHandler = (event, ctx) => {
  ctx.pushSystem('handoff', 'info', {
    from: event.fromAgentName || '',
    to: event.toAgentName || '',
  })
}

const onConflict: TranscriptEventHandler = (event, ctx) => {
  ctx.pushSystem('conflict', 'warning', {
    detail: event.content || event.message || '',
  })
}

const onEventsTruncated: TranscriptEventHandler = (event, ctx) => {
  ctx.pushSystem('eventsTruncated', 'warning', { count: event.content || '' })
}

const onRunComplete: TranscriptEventHandler = (_event, ctx) => {
  ctx.settleAllTyping()
  ctx.settleAllSpeech()
  ctx.pushSystem('runComplete', 'success')
}

const onRunCancelled: TranscriptEventHandler = (_event, ctx) => {
  ctx.settleAllTyping()
  ctx.settleAllSpeech()
  ctx.pushSystem('runCancelled', 'warning')
}

const onError: TranscriptEventHandler = (event, ctx) => {
  if (event.agentId) {
    ctx.settleAgentTyping(event.agentId, event.operationId)
    ctx.settleAgentSpeech(event.agentId, event.operationId)
  } else {
    ctx.settleAllTyping()
    ctx.settleAllSpeech()
  }
  ctx.pushSystem('error', 'error', { error: event.error || '' })
}

const onAgentComplete: TranscriptEventHandler = (event, ctx) => {
  const agentId = event.agentId
  const activeSpeech = agentId ? ctx.findSpeechForEvent(event) : undefined
  if (activeSpeech && (activeSpeech.streaming || !ctx.isSpeechSettled(activeSpeech.key))) {
    activeSpeech.streaming = false
    if (!activeSpeech.text.trim()) {
      activeSpeech.hidden = true
    }
    ctx.markSpeechSettled(activeSpeech.key)
  }
  ctx.settleTyping(agentId, event.operationId)
}

const TRANSCRIPT_HANDLERS: Partial<
  Record<AgentCollaborationEventType, TranscriptEventHandler>
> = {
  'run-start': onRunStart,
  'task-created': onTaskCreated,
  'task-assigned': onTaskAssigned,
  'agent-start': onAgentStart,
  'agent-stream': onAgentStream,
  'agent-message': onAgentMessage,
  'agent-question': onAgentMessage,
  'agent-answer': onAgentMessage,
  'agent-complete': onAgentComplete,
  'agent-delegated': onAgentDelegated,
  'agent-tool': onAgentTool,
  'document-operation-applied': onDocumentOperationApplied,
  'document-operation-rejected': onDocumentOperationRejected,
  'approval-required': (event, ctx) => {
    const agent = event.agentName || event.agentId || ''
    const detail = event.content?.trim() || event.operationId || ''
    ctx.pushSystem('approvalRequired', 'warning', { agent, detail })
  },
  'run-paused': (event, ctx) => {
    if (event.phase === 'resumed') return
    const agent = event.agentName || event.agentId || ''
    ctx.pushSystem('runPaused', 'info', { agent })
  },
  handoff: onHandoff,
  conflict: onConflict,
  'run-complete': onRunComplete,
  'run-cancelled': onRunCancelled,
  'events-truncated': onEventsTruncated,
  error: onError,
}

function materializeVisibleTranscript(
  items: readonly InternalItem[],
  cloneItems: boolean,
  settleActive = false,
): TranscriptItem[] {
  const visible: TranscriptItem[] = []
  // Cluster consecutive bubbles/typing rows of the same agent (WeChat style).
  let previousSpeaker: string | undefined
  for (const item of items) {
    if (item.hidden) {
      continue
    }
    if (settleActive && item.kind === 'typing') {
      continue
    }
    if (item.kind === 'speech' || item.kind === 'typing') {
      const speaker = item.agent.agentId
      const clusterHead = speaker !== previousSpeaker
      previousSpeaker = speaker
      if (settleActive && item.kind === 'speech' && item.streaming) {
        visible.push({ ...item, clusterHead, streaming: false } as TranscriptItem)
        continue
      }
      if (cloneItems) {
        visible.push({ ...item, clusterHead } as TranscriptItem)
      } else {
        item.clusterHead = clusterHead
        visible.push(item as TranscriptItem)
      }
      continue
    }
    previousSpeaker = undefined
    visible.push(cloneItems ? ({ ...item } as TranscriptItem) : (item as TranscriptItem))
  }
  return visible
}

export interface CollaborationTranscriptUpdateOptions {
  settleActive?: boolean
}

/**
 * Converts the raw collaboration event stream into a WeChat-style transcript.
 * Pure and synchronous: the store already dedupes/merges `agent-stream` frames
 * by operationId, this function only orders and groups them per speaker.
 */
export function buildCollaborationTranscript(
  events: AgentCollaborationEvent[],
  agents: AgentConfig[],
  mode: CollaborationMode,
  options?: CollaborationTranscriptUpdateOptions,
): TranscriptItem[] {
  const ctx = createTranscriptContext(agents, mode)
  for (const event of events) {
    TRANSCRIPT_HANDLERS[event.type]?.(event, ctx)
  }
  return materializeVisibleTranscript(ctx.items, false, Boolean(options?.settleActive))
}

export interface CollaborationTranscriptBuilderOptions {
  maxSanitizeCacheEntries?: number
  maxSanitizeCacheBytes?: number
  maxLiveSanitizeCacheBytes?: number
}

export interface CollaborationTranscriptBuilder {
  update(
    events: AgentCollaborationEvent[],
    agents: AgentConfig[],
    mode: CollaborationMode,
    options?: CollaborationTranscriptUpdateOptions,
  ): TranscriptItem[]
  evictIdleCaches(maxAgeMs: number, now?: number): number
  clearCaches(): void
  reset(): void
}

type StreamInPlaceUpdate =
  | { kind: 'noop' }
  | { kind: 'update'; item: HiddenSpeech; visible: string }

function canUpdateStreamInPlace(
  prevEvent: AgentCollaborationEvent,
  nextEvent: AgentCollaborationEvent,
  ctx: TranscriptContext,
  sanitizers: TextSanitizers,
): StreamInPlaceUpdate | null {
  if (
    prevEvent.type !== 'agent-stream'
    || nextEvent.type !== 'agent-stream'
    || !nextEvent.operationId
    || nextEvent.operationId !== prevEvent.operationId
    || nextEvent.agentId !== prevEvent.agentId
    || nextEvent.agentName !== prevEvent.agentName
    || nextEvent.providerId !== prevEvent.providerId
    || nextEvent.model !== prevEvent.model
  ) {
    return null
  }
  const key = ctx.speechKeyForOperation(nextEvent.operationId)
  if (key === undefined) {
    const prevVisible = prevEvent.content ? sanitizers.stripToolFencesLive(prevEvent.content) : ''
    const nextVisible = nextEvent.content ? sanitizers.stripToolFencesLive(nextEvent.content) : ''
    return !prevVisible && !nextVisible ? { kind: 'noop' } : null
  }
  if (ctx.isSpeechSettled(key)) return null
  const item = ctx.getItemByKey(key)
  if (!item || item.kind !== 'speech' || item.hidden || !item.streaming) return null
  const visible = nextEvent.content ? sanitizers.stripToolFencesLive(nextEvent.content) : ''
  if (!visible) return null
  return { kind: 'update', item, visible }
}

/**
 * Stateful incremental transcript builder for the view layer.
 *
 * Reuses reducer state and bounded LRU sanitization caches across streaming
 * frames when the event prefix, `agents`, and `mode` are unchanged, falling
 * back to a full rebuild on truncation (`events-truncated`) or prefix reset.
 */
export function createCollaborationTranscriptBuilder(
  optionsOrMaxEntries: number | CollaborationTranscriptBuilderOptions = MAX_SANITIZE_CACHE_ENTRIES,
): CollaborationTranscriptBuilder {
  const options = typeof optionsOrMaxEntries === 'number'
    ? { maxSanitizeCacheEntries: optionsOrMaxEntries }
    : optionsOrMaxEntries
  const maxEntries = options.maxSanitizeCacheEntries ?? MAX_SANITIZE_CACHE_ENTRIES
  const maxBytes = options.maxSanitizeCacheBytes ?? MAX_SANITIZE_CACHE_BYTES
  const maxLiveBytes = options.maxLiveSanitizeCacheBytes ?? MAX_LIVE_SANITIZE_CACHE_BYTES

  const fenceCache = createBoundedStringCache(maxEntries, maxBytes)
  const liveFenceCache = createBoundedStringCache(maxEntries, maxLiveBytes)

  const sanitizers: TextSanitizers = {
    stripToolFences(text) {
      const cached = fenceCache.get(text)
      if (cached !== undefined) return cached
      const result = stripToolFences(text)
      fenceCache.set(text, result)
      return result
    },
    stripToolFencesLive(text) {
      const cached = liveFenceCache.get(text)
      if (cached !== undefined) return cached
      const result = stripToolFencesLive(text)
      liveFenceCache.set(text, result)
      return result
    },
  }

  let ctx: TranscriptContext | null = null
  let prevEventsRef: AgentCollaborationEvent[] | null = null
  let prevEventsSnapshot: AgentCollaborationEvent[] = []
  let prevAgents: AgentConfig[] | null = null
  let prevMode: CollaborationMode | null = null
  let prevSettleActive = false
  let prevVisible: TranscriptItem[] = []
  let visibleIndexByKey = new Map<string, number>()

  const rebuildVisibleIndex = (visible: TranscriptItem[]) => {
    const nextMap = new Map<string, number>()
    for (let i = 0; i < visible.length; i++) {
      nextMap.set(visible[i].key, i)
    }
    visibleIndexByKey = nextMap
  }

  const fullRebuild = (
    events: AgentCollaborationEvent[],
    agents: AgentConfig[],
    mode: CollaborationMode,
    settleActive: boolean,
  ): TranscriptItem[] => {
    liveFenceCache.clear()
    const nextCtx = createTranscriptContext(agents, mode, sanitizers)
    for (const event of events) {
      TRANSCRIPT_HANDLERS[event.type]?.(event, nextCtx)
    }
    ctx = nextCtx
    prevEventsRef = events
    prevEventsSnapshot = events.slice()
    prevAgents = agents
    prevMode = mode
    prevSettleActive = settleActive
    prevVisible = materializeVisibleTranscript(nextCtx.items, true, settleActive)
    rebuildVisibleIndex(prevVisible)
    return prevVisible
  }

  const reset = () => {
    ctx = null
    prevEventsRef = null
    prevEventsSnapshot = []
    prevAgents = null
    prevMode = null
    prevSettleActive = false
    prevVisible = []
    visibleIndexByKey = new Map()
    fenceCache.clear()
    liveFenceCache.clear()
  }

  return {
    update(events, agents, mode, options) {
      const settleActive = Boolean(options?.settleActive)

      if (events.length === 0) {
        reset()
        return prevVisible
      }

      if (
        ctx !== null
        && events === prevEventsRef
        && events.length === prevEventsSnapshot.length
        && agents === prevAgents
        && mode === prevMode
      ) {
        if (settleActive === prevSettleActive) {
          return prevVisible
        }
        prevSettleActive = settleActive
        prevVisible = materializeVisibleTranscript(ctx.items, true, settleActive)
        rebuildVisibleIndex(prevVisible)
        return prevVisible
      }

      if (
        ctx === null
        || agents !== prevAgents
        || mode !== prevMode
        || events.length < prevEventsSnapshot.length
      ) {
        return fullRebuild(events, agents, mode, settleActive)
      }

      const prevLen = prevEventsSnapshot.length
      let firstDiff = prevLen
      for (let i = 0; i < prevLen; i++) {
        if (events[i] !== prevEventsSnapshot[i]) {
          firstDiff = i
          break
        }
      }

      const streamUpdates: Array<{ item: HiddenSpeech; visible: string }> = []
      const noopIndexes: number[] = []
      if (firstDiff < prevLen) {
        for (let i = firstDiff; i < prevLen; i++) {
          const nextEvent = events[i]
          const prevEvent = prevEventsSnapshot[i]
          if (nextEvent === prevEvent) {
            continue
          }
          const update = canUpdateStreamInPlace(prevEvent, nextEvent, ctx, sanitizers)
          if (!update) {
            return fullRebuild(events, agents, mode, settleActive)
          }
          if (update.kind === 'noop') {
            noopIndexes.push(i)
          } else {
            streamUpdates.push(update)
          }
        }
      }

      const hasAppends = events.length > prevLen
      if (!hasAppends) {
        if (streamUpdates.length === 0) {
          prevEventsRef = events
          for (const idx of noopIndexes) {
            prevEventsSnapshot[idx] = events[idx]
          }
          if (settleActive !== prevSettleActive) {
            prevSettleActive = settleActive
            prevVisible = materializeVisibleTranscript(ctx.items, true, settleActive)
            rebuildVisibleIndex(prevVisible)
          }
          return prevVisible
        }
        if (settleActive !== prevSettleActive) {
          for (const { item, visible } of streamUpdates) {
            item.text = visible
          }
          prevEventsRef = events
          prevEventsSnapshot = events.slice()
          prevSettleActive = settleActive
          prevVisible = materializeVisibleTranscript(ctx.items, true, settleActive)
          rebuildVisibleIndex(prevVisible)
          return prevVisible
        }
        const nextVisible = prevVisible.slice()
        for (const { item, visible } of streamUpdates) {
          item.text = visible
          const visIdx = visibleIndexByKey.get(item.key)
          if (visIdx === undefined) {
            return fullRebuild(events, agents, mode, settleActive)
          }
          if (settleActive && item.streaming) {
            nextVisible[visIdx] = { ...item, streaming: false } as TranscriptItem
          } else {
            nextVisible[visIdx] = { ...item } as TranscriptItem
          }
        }
        prevEventsRef = events
        prevEventsSnapshot = events.slice()
        prevVisible = nextVisible
        return prevVisible
      }

      for (const { item, visible } of streamUpdates) {
        item.text = visible
      }
      for (let i = prevLen; i < events.length; i++) {
        const event = events[i]
        TRANSCRIPT_HANDLERS[event.type]?.(event, ctx)
      }
      prevEventsRef = events
      prevEventsSnapshot = events.slice()
      prevSettleActive = settleActive
      prevVisible = materializeVisibleTranscript(ctx.items, true, settleActive)
      rebuildVisibleIndex(prevVisible)
      return prevVisible
    },
    evictIdleCaches(maxAgeMs, now) {
      return fenceCache.evictIdle(maxAgeMs, now) + liveFenceCache.evictIdle(maxAgeMs, now)
    },
    clearCaches() {
      fenceCache.clear()
      liveFenceCache.clear()
    },
    reset,
  }
}
