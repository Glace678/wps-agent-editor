import type {
  AgentCacheUsage,
  AgentCollaborationEvent,
  AgentCollaborationEventType,
  AgentConfig,
  CollaborationMode,
  DocumentEditCardStatus,
} from '@/types/agent'
import type { DocumentEditPreview } from '@/types/document'
import { resolveAgentIdentity, type AgentIdentity } from './agent-model'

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

/** Interactive confirmation and structured diff card for a mutating document edit. */
export interface DocumentEditTranscriptItem {
  kind: 'document-edit'
  key: string
  operationId: string
  requestId?: string
  agent: AgentIdentity
  action: string
  status: DocumentEditCardStatus
  preview?: DocumentEditPreview
  error?: string
  rejectedByUser?: boolean
  autoApplied?: boolean
}

const SYSTEM_LINE_KEYS: readonly SystemLineKey[] = [
  'directorReady',
  'synthesizerReady',
  'taskAssigned',
  'handoff',
  'toolInvoked',
  'documentApplied',
  'documentRejected',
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
  | DocumentEditTranscriptItem

type InternalItem =
  | (TaskTranscriptItem & { hidden?: boolean })
  | (SpeechTranscriptItem & { hidden?: boolean })
  | (TypingTranscriptItem & { hidden?: boolean })
  | (DelegationTranscriptItem & { hidden?: boolean })
  | (SystemTranscriptItem & { hidden?: boolean })
  | (DocumentEditTranscriptItem & { hidden?: boolean })

const TOOL_BLOCK = /```tool[\s\S]*?```/gi
const OPERATION_PHASE_PREFIX = /^(?:start|stream|message|question|answer):/
const OPERATION_FINALIZE_SUFFIX = /:(?:stripped|limit)$/
const OPERATION_ROUND_OR_FINALIZE_SUFFIX = /:(?:\d+|stripped|limit)$/

const MAX_SANITIZE_CACHE_ENTRIES = 256

interface StringCache {
  get(key: string): string | undefined
  set(key: string, value: string): void
  clear(): void
}

function createBoundedStringCache(maxEntries = MAX_SANITIZE_CACHE_ENTRIES): StringCache {
  const cache = new Map<string, string>()
  return {
    get(key) {
      const hit = cache.get(key)
      if (hit === undefined) return undefined
      cache.delete(key)
      cache.set(key, hit)
      return hit
    },
    set(key, value) {
      if (cache.has(key)) {
        cache.delete(key)
      } else if (cache.size >= maxEntries) {
        const oldest = cache.keys().next().value
        if (oldest !== undefined) cache.delete(oldest)
      }
      cache.set(key, value)
    },
    clear() {
      cache.clear()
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
 * `question:`, `answer:`) from an `operationId` so events belonging to the
 * same agent invocation and round share a single correlation key.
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
 * Model outputs contain raw ```tool fences (delegation/document calls). Strip
 * them from bubble text: the delegation card and system lines already show the
 * action. Returns '' when the message was only a tool call.
 */
export function stripToolFences(text: string): string {
  return text
    .replace(TOOL_BLOCK, '')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

/**
 * True when a fence info string identifies a (possibly half-emitted) tool
 * fence: "tool", or a partial prefix typed mid-stream such as "t"/"to"/"too".
 */
function isToolLikeFenceTag(tag: string): boolean {
  return tag.length > 0 && ('tool'.startsWith(tag) || tag.startsWith('tool'))
}

/**
 * After complete ```tool blocks are removed, drop only an *unclosed* tool fence
 * that is still streaming. A normal, still-open Markdown code fence (e.g. an
 * unclosed ```python) must stay visible — it is not a tool call.
 */
function stripUnclosedToolFenceLive(text: string): string {
  const lines = text.split('\n')
  let openTag: string | null = null
  let openIndex = -1
  for (let i = 0; i < lines.length; i++) {
    if (!/^\s*```/.test(lines[i])) continue
    if (openTag === null) {
      openTag = lines[i].replace(/^\s*```/, '').trim()
      openIndex = i
    } else {
      // A closing fence balances the currently open one.
      openTag = null
      openIndex = -1
    }
  }
  if (openTag === null) return text
  // Unterminated fence at EOF: hide only when it is a (partial) tool fence.
  return isToolLikeFenceTag(openTag) ? lines.slice(0, openIndex).join('\n') : text
}

/**
 * Streaming variant: frames are accumulated and a ```tool block may be only
 * half-emitted (open fence, partial "tool" prefix). Hides the unfinished tool
 * tail so raw fence syntax never flashes in the live bubble, while leaving
 * ordinary Markdown code fences visible.
 */
export function stripToolFencesLive(text: string): string {
  const closed = stripToolFences(text)
  return stripUnclosedToolFenceLive(closed).trim()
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
  upsertDocumentEdit(
    event: AgentCollaborationEvent,
    patch: {
      status: DocumentEditCardStatus
      requestId?: string
      preview?: DocumentEditPreview
      error?: string
      rejectedByUser?: boolean
      autoApplied?: boolean
    },
  ): void
  cancelPendingDocumentEdits(): void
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
  const documentEditByOperation = new Map<string, string>()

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
    if (normalizedKey && isFoldedRoundSuffix(normalizedKey)) {
      const baseKey = getInvocationBaseKey(normalizedKey)
      if (baseKey) return lastSpeechByInvocation.get(baseKey)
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
    upsertDocumentEdit: (event, patch) => {
      const opId = event.operationId || nextKey()
      const existingKey = event.operationId ? documentEditByOperation.get(event.operationId) : undefined
      if (existingKey) {
        const existing = itemsByKey.get(existingKey)
        if (existing && existing.kind === 'document-edit') {
          existing.status = patch.status
          if (patch.requestId !== undefined) existing.requestId = patch.requestId
          if (patch.preview !== undefined) existing.preview = patch.preview
          if (patch.error !== undefined) existing.error = patch.error
          if (patch.rejectedByUser !== undefined) existing.rejectedByUser = patch.rejectedByUser
          if (patch.autoApplied !== undefined) existing.autoApplied = patch.autoApplied
          return
        }
      }
      const key = nextKey()
      pushItem({
        kind: 'document-edit',
        key,
        operationId: opId,
        requestId: patch.requestId,
        agent: identityOfRef(event),
        action: event.action || event.tool || 'edit',
        status: patch.status,
        preview: patch.preview,
        error: patch.error,
        rejectedByUser: patch.rejectedByUser,
        autoApplied: patch.autoApplied,
      })
      if (event.operationId) {
        documentEditByOperation.set(event.operationId, key)
      }
    },
    cancelPendingDocumentEdits: () => {
      for (const item of items) {
        if (item.kind === 'document-edit' && item.status === 'pending') {
          item.status = 'cancelled'
        }
      }
    },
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
  if (!event.content) return
  const visible = ctx.sanitizers.stripToolFences(event.content)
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

function isReadOnlyDocumentAction(action?: string): boolean {
  return action === 'read_document' || action === 'readDocument'
}

function extractResultObject(result: unknown): Record<string, unknown> | null {
  return result && typeof result === 'object' && !Array.isArray(result)
    ? result as Record<string, unknown>
    : null
}

function extractPreviewFromResult(result: unknown): DocumentEditPreview | undefined {
  const obj = extractResultObject(result)
  if (!obj) return undefined
  const candidate = obj.preview
  if (candidate && typeof candidate === 'object' && !Array.isArray(candidate)) {
    return candidate as DocumentEditPreview
  }
  return undefined
}

const onApprovalRequired: TranscriptEventHandler = (event, ctx) => {
  ctx.settleTyping(event.agentId)
  const resultObj = extractResultObject(event.result)
  const requestId = typeof resultObj?.requestId === 'string' ? resultObj.requestId : undefined
  const preview = extractPreviewFromResult(event.result)
  ctx.upsertDocumentEdit(event, {
    status: 'pending',
    requestId,
    preview,
  })
}

const onRunPaused: TranscriptEventHandler = (event, ctx) => {
  ctx.settleTyping(event.agentId)
}

const onDocumentOperationApplied: TranscriptEventHandler = (event, ctx) => {
  ctx.settleTyping(event.agentId)
  if (isReadOnlyDocumentAction(event.action)) {
    ctx.pushSystem('documentApplied', 'info', {
      agent: event.agentName || '',
      action: event.action || '',
    })
    return
  }
  const resultObj = extractResultObject(event.result)
  const preview = extractPreviewFromResult(event.result)
  const autoApplied = resultObj?.autoApplied === true ? true : undefined
  ctx.upsertDocumentEdit(event, {
    status: 'applied',
    preview,
    autoApplied,
  })
}

const onDocumentOperationRejected: TranscriptEventHandler = (event, ctx) => {
  ctx.settleTyping(event.agentId)
  if (isReadOnlyDocumentAction(event.action)) {
    ctx.pushSystem('documentRejected', 'warning', {
      agent: event.agentName || '',
      action: event.action || '',
    })
    return
  }
  const resultObj = extractResultObject(event.result)
  const rejectedByUser = resultObj?.rejectedByUser === true || event.phase === 'rejected-by-user'
  const isStale = resultObj?.stale === true || resultObj?.conflict === true
  const isCancelled = resultObj?.cancelled === true
  const status: DocumentEditCardStatus = isStale
    ? 'stale'
    : isCancelled
      ? 'cancelled'
      : 'rejected'
  const error = event.error
    ?? (typeof resultObj?.error === 'string' ? resultObj.error : undefined)
  const preview = extractPreviewFromResult(event.result)
  ctx.upsertDocumentEdit(event, {
    status,
    preview,
    error,
    rejectedByUser,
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
  ctx.cancelPendingDocumentEdits()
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
  'agent-delegated': onAgentDelegated,
  'agent-tool': onAgentTool,
  'approval-required': onApprovalRequired,
  'run-paused': onRunPaused,
  'document-operation-applied': onDocumentOperationApplied,
  'document-operation-rejected': onDocumentOperationRejected,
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
): TranscriptItem[] {
  const visible: TranscriptItem[] = []
  // Cluster consecutive bubbles/typing rows of the same agent (WeChat style).
  let previousSpeaker: string | undefined
  for (const item of items) {
    if (item.hidden) continue
    if (item.kind === 'speech' || item.kind === 'typing') {
      const speaker = item.agent.agentId
      const clusterHead = speaker !== previousSpeaker
      item.clusterHead = clusterHead
      previousSpeaker = speaker
    } else {
      previousSpeaker = undefined
    }
    visible.push(cloneItems ? ({ ...item } as TranscriptItem) : (item as TranscriptItem))
  }
  return visible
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
): TranscriptItem[] {
  const ctx = createTranscriptContext(agents, mode)
  for (const event of events) {
    TRANSCRIPT_HANDLERS[event.type]?.(event, ctx)
  }
  return materializeVisibleTranscript(ctx.items, false)
}

export interface CollaborationTranscriptBuilder {
  update(
    events: AgentCollaborationEvent[],
    agents: AgentConfig[],
    mode: CollaborationMode,
  ): TranscriptItem[]
  reset(): void
}

function canUpdateStreamInPlace(
  prevEvent: AgentCollaborationEvent,
  nextEvent: AgentCollaborationEvent,
  ctx: TranscriptContext,
  sanitizers: TextSanitizers,
): { item: HiddenSpeech; visible: string } | null {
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
  if (key === undefined || ctx.isSpeechSettled(key)) return null
  const item = ctx.getItemByKey(key)
  if (!item || item.kind !== 'speech' || item.hidden || !item.streaming) return null
  const visible = nextEvent.content ? sanitizers.stripToolFencesLive(nextEvent.content) : ''
  if (!visible) return null
  return { item, visible }
}

/**
 * Stateful incremental transcript builder for the view layer.
 *
 * Reuses reducer state and bounded LRU sanitization caches across streaming
 * frames when the event prefix, `agents`, and `mode` are unchanged, falling
 * back to a full rebuild on truncation (`events-truncated`) or prefix reset.
 */
export function createCollaborationTranscriptBuilder(
  maxSanitizeCacheEntries = MAX_SANITIZE_CACHE_ENTRIES,
): CollaborationTranscriptBuilder {
  const fenceCache = createBoundedStringCache(maxSanitizeCacheEntries)
  const liveFenceCache = createBoundedStringCache(maxSanitizeCacheEntries)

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
  ): TranscriptItem[] => {
    const nextCtx = createTranscriptContext(agents, mode, sanitizers)
    for (const event of events) {
      TRANSCRIPT_HANDLERS[event.type]?.(event, nextCtx)
    }
    ctx = nextCtx
    prevEventsRef = events
    prevEventsSnapshot = events.slice()
    prevAgents = agents
    prevMode = mode
    prevVisible = materializeVisibleTranscript(nextCtx.items, true)
    rebuildVisibleIndex(prevVisible)
    return prevVisible
  }

  return {
    update(events, agents, mode) {
      if (
        ctx !== null
        && events === prevEventsRef
        && events.length === prevEventsSnapshot.length
        && agents === prevAgents
        && mode === prevMode
      ) {
        return prevVisible
      }

      if (
        ctx === null
        || agents !== prevAgents
        || mode !== prevMode
        || events.length < prevEventsSnapshot.length
      ) {
        return fullRebuild(events, agents, mode)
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
      if (firstDiff < prevLen) {
        for (let i = firstDiff; i < prevLen; i++) {
          const nextEvent = events[i]
          const prevEvent = prevEventsSnapshot[i]
          if (nextEvent === prevEvent) continue
          const update = canUpdateStreamInPlace(prevEvent, nextEvent, ctx, sanitizers)
          if (!update) {
            return fullRebuild(events, agents, mode)
          }
          streamUpdates.push(update)
        }
      }

      const hasAppends = events.length > prevLen
      if (!hasAppends) {
        if (streamUpdates.length === 0) {
          prevEventsRef = events
          return prevVisible
        }
        const nextVisible = prevVisible.slice()
        for (const { item, visible } of streamUpdates) {
          item.text = visible
          const visIdx = visibleIndexByKey.get(item.key)
          if (visIdx === undefined) {
            return fullRebuild(events, agents, mode)
          }
          nextVisible[visIdx] = { ...item } as TranscriptItem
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
      prevVisible = materializeVisibleTranscript(ctx.items, true)
      rebuildVisibleIndex(prevVisible)
      return prevVisible
    },
    reset() {
      ctx = null
      prevEventsRef = null
      prevEventsSnapshot = []
      prevAgents = null
      prevMode = null
      prevVisible = []
      visibleIndexByKey = new Map()
      fenceCache.clear()
      liveFenceCache.clear()
    },
  }
}
