import {
  AGENT_BRIDGE_SETTLED_CACHE_BUDGETS,
  resolveCacheBudget,
} from '@/lib/memory-tier'

export interface LiveOperationContext {
  operationId?: string
  runId?: string
}

export interface LiveOperationQueueOptions {
  /** Maximum number of settled operation results retained in the LRU cache. */
  maxSettledOperations?: number
  /** Maximum total estimated bytes of settled operation results retained in the LRU cache. */
  maxSettledBytes?: number
  /** Maximum estimated bytes for a single settled operation result to be cached. */
  maxEntryBytes?: number
  /** Whether to cache rejected operations as terminal results (defaults to false so retries are allowed). */
  cacheRejections?: boolean
}

export interface SettledCacheStats {
  entries: number
  bytes: number
}

const ESTIMATED_PRIMITIVE_BYTES = 8
const ESTIMATED_CONTAINER_OVERHEAD_BYTES = 32
const ESTIMATED_PROPERTY_OVERHEAD_BYTES = 16
const ESTIMATED_ERROR_OVERHEAD_BYTES = 64
const MAX_ESTIMATE_DEPTH = 16
const MAX_ESTIMATE_VISITS = 4096

/**
 * Fast, allocation-free byte-size estimator for strings, typed arrays, and JSON-like objects.
 * Supports an optional `maxBytes` ceiling to short-circuit traversal as soon as a payload
 * exceeds the budget.
 */
export function estimatePayloadBytes(value: unknown, maxBytes?: number): number {
  const limit = maxBytes !== undefined && Number.isFinite(maxBytes) ? maxBytes : Number.POSITIVE_INFINITY
  let visits = 0
  let total = 0

  const visit = (node: unknown, depth: number): void => {
    if (total > limit || visits >= MAX_ESTIMATE_VISITS) return
    visits += 1

    if (node === null || node === undefined) {
      total += ESTIMATED_PRIMITIVE_BYTES
      return
    }

    const type = typeof node
    if (type === 'string') {
      total += (node as string).length * 2
      return
    }
    if (type === 'number' || type === 'boolean' || type === 'bigint' || type === 'symbol') {
      total += ESTIMATED_PRIMITIVE_BYTES
      return
    }
    if (type !== 'object') {
      total += ESTIMATED_PRIMITIVE_BYTES
      return
    }

    if (node instanceof ArrayBuffer) {
      total += node.byteLength
      return
    }
    if (typeof SharedArrayBuffer !== 'undefined' && node instanceof SharedArrayBuffer) {
      total += node.byteLength
      return
    }
    if (ArrayBuffer.isView(node)) {
      total += node.byteLength
      return
    }
    if (node instanceof Date) {
      total += 16
      return
    }
    if (node instanceof Error) {
      total += ESTIMATED_ERROR_OVERHEAD_BYTES
        + node.name.length * 2
        + node.message.length * 2
        + (typeof node.stack === 'string' ? node.stack.length * 2 : 0)
      return
    }

    if (depth >= MAX_ESTIMATE_DEPTH) {
      total += ESTIMATED_CONTAINER_OVERHEAD_BYTES
      return
    }

    if (Array.isArray(node)) {
      total += ESTIMATED_CONTAINER_OVERHEAD_BYTES + node.length * ESTIMATED_PRIMITIVE_BYTES
      if (total > limit) return
      for (let i = 0; i < node.length; i += 1) {
        visit(node[i], depth + 1)
        if (total > limit || visits >= MAX_ESTIMATE_VISITS) return
      }
      return
    }

    if (node instanceof Map) {
      total += ESTIMATED_CONTAINER_OVERHEAD_BYTES + node.size * ESTIMATED_PROPERTY_OVERHEAD_BYTES
      if (total > limit) return
      for (const [k, v] of node) {
        visit(k, depth + 1)
        if (total > limit || visits >= MAX_ESTIMATE_VISITS) return
        visit(v, depth + 1)
        if (total > limit || visits >= MAX_ESTIMATE_VISITS) return
      }
      return
    }

    if (node instanceof Set) {
      total += ESTIMATED_CONTAINER_OVERHEAD_BYTES + node.size * ESTIMATED_PRIMITIVE_BYTES
      if (total > limit) return
      for (const item of node) {
        visit(item, depth + 1)
        if (total > limit || visits >= MAX_ESTIMATE_VISITS) return
      }
      return
    }

    total += ESTIMATED_CONTAINER_OVERHEAD_BYTES
    const record = node as Record<string, unknown>
    for (const key in record) {
      if (!Object.prototype.hasOwnProperty.call(record, key)) continue
      total += key.length * 2 + ESTIMATED_PROPERTY_OVERHEAD_BYTES
      if (total > limit) return
      visit(record[key], depth + 1)
      if (total > limit || visits >= MAX_ESTIMATE_VISITS) return
    }
  }

  visit(value, 0)
  return total
}

const COMPACT_CORE_KEYS = [
  'success',
  'changed',
  'revision',
  'operationId',
  'kind',
  'error',
  'errorCode',
  'cancelled',
  'rolledBack',
  'rollbackToken',
  'stale',
  'appliedCount',
  'replaced',
] as const

const COMPACT_OMITTED_KEYS = new Set<string>(['content'])
const COMPACT_MAX_FIELD_BYTES = 4096

function estimatePrimitivePropertyBytes(key: string, value: unknown): number {
  const valueBytes = typeof value === 'string'
    ? value.length * 2
    : ESTIMATED_PRIMITIVE_BYTES
  return key.length * 2 + ESTIMATED_PROPERTY_OVERHEAD_BYTES + valueBytes
}

function isCompactableRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null) return false
  if (Array.isArray(value)) return false
  if (
    value instanceof Date
    || value instanceof Error
    || value instanceof Map
    || value instanceof Set
    || value instanceof RegExp
  ) {
    return false
  }
  if (value instanceof ArrayBuffer || ArrayBuffer.isView(value)) return false
  if (typeof SharedArrayBuffer !== 'undefined' && value instanceof SharedArrayBuffer) return false
  return true
}

/**
 * Produces a bounded, non-mutating deduplication summary for settled operation payloads
 * that exceed `maxEntryBytes`, stripping oversized fields (such as full document `content`)
 * and nested objects/arrays while preserving core protocol and deduplication metadata.
 */
export function compactSettledValue(value: unknown, maxEntryBytes: number): unknown {
  const minimalSummary = { deduplicated: true, payloadTruncated: true }

  if (value instanceof Error) {
    const baseOverhead = ESTIMATED_ERROR_OVERHEAD_BYTES + value.name.length * 2
    const remainingForMessage = maxEntryBytes - baseOverhead
    if (remainingForMessage >= 0) {
      const maxChars = Math.floor(remainingForMessage / 2)
      const compactError = new Error(value.message.slice(0, maxChars))
      compactError.name = value.name
      compactError.stack = undefined
      if (estimatePayloadBytes(compactError, maxEntryBytes + 1) <= maxEntryBytes) {
        return compactError
      }
    }
    return minimalSummary
  }

  if (!isCompactableRecord(value)) {
    return minimalSummary
  }

  const compact: Record<string, unknown> = { payloadTruncated: true }
  let usedBytes = ESTIMATED_CONTAINER_OVERHEAD_BYTES
    + estimatePrimitivePropertyBytes('payloadTruncated', true)

  if (usedBytes > maxEntryBytes) {
    return minimalSummary
  }

  const maxFieldBytes = Math.min(COMPACT_MAX_FIELD_BYTES, Math.max(64, Math.floor(maxEntryBytes / 2)))
  const coreKeySet = new Set<string>(COMPACT_CORE_KEYS)

  const tryAddPrimitiveField = (key: string, fieldValue: unknown): boolean => {
    if (COMPACT_OMITTED_KEYS.has(key) || key === 'payloadTruncated') return false
    if (fieldValue !== null && typeof fieldValue === 'object') return false
    if (typeof fieldValue === 'function') return false
    const valueBytes = typeof fieldValue === 'string'
      ? fieldValue.length * 2
      : ESTIMATED_PRIMITIVE_BYTES
    if (valueBytes > maxFieldBytes) return false
    const propBytes = key.length * 2 + ESTIMATED_PROPERTY_OVERHEAD_BYTES + valueBytes
    if (usedBytes + propBytes > maxEntryBytes) return false
    compact[key] = fieldValue
    usedBytes += propBytes
    return true
  }

  for (const key of COMPACT_CORE_KEYS) {
    if (Object.prototype.hasOwnProperty.call(value, key)) {
      tryAddPrimitiveField(key, value[key])
    }
  }

  let visitedKeys = 0
  for (const key in value) {
    if (visitedKeys >= MAX_ESTIMATE_VISITS) break
    visitedKeys += 1
    if (!Object.prototype.hasOwnProperty.call(value, key)) continue
    if (coreKeySet.has(key)) continue
    tryAddPrimitiveField(key, value[key])
  }

  if (Object.keys(compact).length <= 1) {
    return minimalSummary
  }

  if (estimatePayloadBytes(compact, maxEntryBytes + 1) <= maxEntryBytes) {
    return compact
  }

  return minimalSummary
}

function isFailedOperationResult(value: unknown): boolean {
  return typeof value === 'object'
    && value !== null
    && (value as { success?: unknown }).success === false
}

type SettledOperationResult =
  | { status: 'fulfilled'; value: unknown; estimatedBytes: number; lastAccessedAt: number }
  | { status: 'rejected'; reason: unknown; estimatedBytes: number; lastAccessedAt: number }

/** Serializes visible edits and lets the user stop a run between operations. */
export class LiveOperationQueue {
  // Bound the cancelled markers so an unbounded stream of external IDs
  // cannot grow the sets (and process memory) without limit.
  private static readonly MAX_CANCELLED_RUNS = 1000
  private static readonly MAX_CANCELLED_OPERATIONS = 1000

  private tail: Promise<void> = Promise.resolve()
  private readonly cancelledRuns = new Set<string>()
  private readonly cancelledOperations = new Set<string>()
  private readonly inFlight = new Map<string, Promise<unknown>>()
  private readonly settled = new Map<string, SettledOperationResult>()
  private settledBytes = 0
  private invalidationEpoch = 0
  private readonly maxSettledOperationsOverride: number | undefined
  private readonly maxSettledBytesOverride: number | undefined
  private readonly maxEntryBytesOverride: number | undefined
  private readonly cacheRejections: boolean

  constructor(options: LiveOperationQueueOptions = {}) {
    this.maxSettledOperationsOverride = options.maxSettledOperations !== undefined
      ? Math.max(0, options.maxSettledOperations)
      : undefined
    this.maxSettledBytesOverride = options.maxSettledBytes !== undefined
      ? Math.max(0, options.maxSettledBytes)
      : undefined
    this.maxEntryBytesOverride = options.maxEntryBytes !== undefined
      ? Math.max(0, options.maxEntryBytes)
      : undefined
    this.cacheRejections = options.cacheRejections ?? false
  }

  private resolveBudget(): { maxOperations: number; maxBytes: number; maxEntryBytes: number } {
    const tierBudget = resolveCacheBudget(AGENT_BRIDGE_SETTLED_CACHE_BUDGETS)
    const maxOperations = this.maxSettledOperationsOverride ?? tierBudget.maxEntries
    const maxBytes = this.maxSettledBytesOverride ?? tierBudget.maxBytes
    const configuredMaxEntryBytes = this.maxEntryBytesOverride ?? tierBudget.maxEntryBytes ?? maxBytes
    const maxEntryBytes = Math.min(configuredMaxEntryBytes, maxBytes)
    return { maxOperations, maxBytes, maxEntryBytes }
  }

  enqueue<T>(context: LiveOperationContext, operation: () => Promise<T> | T): Promise<T> {
    const operationKey = typeof context.operationId === 'string' ? context.operationId.trim() : ''

    if (operationKey) {
      const existingInFlight = this.inFlight.get(operationKey)
      if (existingInFlight) {
        return existingInFlight as Promise<T>
      }

      const existingSettled = this.settled.get(operationKey)
      if (existingSettled !== undefined) {
        // Refresh LRU recency and idle timestamp on hit.
        existingSettled.lastAccessedAt = Date.now()
        this.settled.delete(operationKey)
        this.settled.set(operationKey, existingSettled)
        return existingSettled.status === 'fulfilled'
          ? Promise.resolve(existingSettled.value as T)
          : Promise.reject(existingSettled.reason)
      }
    }

    const execute = async (): Promise<T> => {
      if (context.runId && this.cancelledRuns.has(context.runId)) {
        throw new Error('AGENT_RUN_CANCELLED')
      }
      if (operationKey && this.cancelledOperations.has(operationKey)) {
        this.cancelledOperations.delete(operationKey)
        throw new Error('AGENT_OPERATION_CANCELLED')
      }
      return operation()
    }

    const epoch = this.invalidationEpoch
    const result = this.tail.then(execute, execute)
    this.tail = result.then(() => undefined, () => undefined)

    if (operationKey) {
      this.inFlight.set(operationKey, result)
      result.then(
        (value) => {
          if (this.inFlight.get(operationKey) === result) {
            this.inFlight.delete(operationKey)
          }
          if (
            epoch === this.invalidationEpoch
            && (this.cacheRejections || !isFailedOperationResult(value))
          ) {
            this.recordSettled(operationKey, 'fulfilled', value)
          }
        },
        (reason) => {
          if (this.inFlight.get(operationKey) === result) {
            this.inFlight.delete(operationKey)
          }
          if (this.cacheRejections && epoch === this.invalidationEpoch) {
            this.recordSettled(operationKey, 'rejected', reason)
          }
        },
      )
    }

    return result
  }

  private deleteSettledEntry(operationKey: string): void {
    const existing = this.settled.get(operationKey)
    if (!existing) return
    this.settled.delete(operationKey)
    this.settledBytes = Math.max(0, this.settledBytes - existing.estimatedBytes)
  }

  private recordSettled(operationKey: string, status: 'fulfilled' | 'rejected', payload: unknown): void {
    const { maxOperations, maxBytes, maxEntryBytes } = this.resolveBudget()
    if (maxOperations <= 0 || maxBytes <= 0 || maxEntryBytes <= 0) {
      this.deleteSettledEntry(operationKey)
      return
    }

    let settledPayload = payload
    let estimatedBytes = estimatePayloadBytes(settledPayload, maxEntryBytes + 1)
    if (estimatedBytes > maxEntryBytes) {
      settledPayload = compactSettledValue(payload, maxEntryBytes)
      estimatedBytes = estimatePayloadBytes(settledPayload, maxEntryBytes + 1)
      if (estimatedBytes > maxEntryBytes) {
        this.deleteSettledEntry(operationKey)
        return
      }
    }

    this.deleteSettledEntry(operationKey)
    const now = Date.now()
    const entry: SettledOperationResult = status === 'fulfilled'
      ? { status: 'fulfilled', value: settledPayload, estimatedBytes, lastAccessedAt: now }
      : { status: 'rejected', reason: settledPayload, estimatedBytes, lastAccessedAt: now }

    this.settled.set(operationKey, entry)
    this.settledBytes += estimatedBytes

    while (this.settled.size > maxOperations || this.settledBytes > maxBytes) {
      const oldest = this.settled.keys().next().value
      if (oldest === undefined) break
      this.deleteSettledEntry(oldest)
    }
  }

  evictIdle(maxAgeMs: number, now: number = Date.now()): number {
    let evicted = 0
    for (const [key, entry] of [...this.settled.entries()]) {
      if (now - entry.lastAccessedAt >= maxAgeMs) {
        this.deleteSettledEntry(key)
        evicted += 1
      }
    }
    return evicted
  }

  clear(): void {
    this.invalidationEpoch += 1
    this.settled.clear()
    this.settledBytes = 0
  }

  getSettledStats(): SettledCacheStats {
    return { entries: this.settled.size, bytes: this.settledBytes }
  }

  cancelRun(runId: string): void {
    this.cancelledRuns.add(runId)
    // Evict the oldest markers (Set preserves insertion order) once over cap.
    if (this.cancelledRuns.size > LiveOperationQueue.MAX_CANCELLED_RUNS) {
      const oldest = this.cancelledRuns.values().next().value
      if (oldest !== undefined) this.cancelledRuns.delete(oldest)
    }
  }

  cancelOperation(operationId: string): void {
    const key = operationId.trim()
    if (!key) return
    this.cancelledOperations.add(key)
    // Evict the oldest markers (Set preserves insertion order) once over cap.
    if (this.cancelledOperations.size > LiveOperationQueue.MAX_CANCELLED_OPERATIONS) {
      const oldest = this.cancelledOperations.values().next().value
      if (oldest !== undefined) this.cancelledOperations.delete(oldest)
    }
  }

  clearRun(runId: string): void {
    this.cancelledRuns.delete(runId)
  }

  clearOperation(operationId?: string): void {
    const key = typeof operationId === 'string' ? operationId.trim() : ''
    if (!key) return
    this.cancelledOperations.delete(key)
  }

  isCancelled(runId?: string): boolean {
    return Boolean(runId && this.cancelledRuns.has(runId))
  }

  isOperationCancelled(operationId?: string): boolean {
    const key = typeof operationId === 'string' ? operationId.trim() : ''
    return Boolean(key && this.cancelledOperations.has(key))
  }
}
