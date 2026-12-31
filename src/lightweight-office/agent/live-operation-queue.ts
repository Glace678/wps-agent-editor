import {
  AGENT_BRIDGE_SETTLED_CACHE_BUDGETS,
  resolveCacheBudget,
} from '@/lib/memory-tier'

export interface LiveOperationContext {
  operationId?: string
  runId?: string
  /** When true, bypass inFlight/settled deduplication and caching (used for read-only previews). */
  ephemeral?: boolean
  /** Optional abort signal to cancel a queued operation before it starts executing. */
  signal?: AbortSignal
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
  /** Maximum number of cancelled operation tombstones retained (defaults to 500). */
  maxCancelledTombstones?: number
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

function isFailedOperationResult(value: unknown): boolean {
  return typeof value === 'object'
    && value !== null
    && (value as { success?: unknown }).success === false
}

function isCancelledOperationResult(value: unknown): boolean {
  return typeof value === 'object'
    && value !== null
    && (value as { cancelled?: unknown }).cancelled === true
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
  private static readonly DEFAULT_MAX_CANCELLED_TOMBSTONES = 500

  private tail: Promise<void> = Promise.resolve()
  private readonly cancelledRuns = new Set<string>()
  private readonly cancelledOperations = new Set<string>()
  private readonly cancelledTombstones = new Set<string>()
  private readonly inFlight = new Map<string, Promise<unknown>>()
  private readonly settled = new Map<string, SettledOperationResult>()
  private settledBytes = 0
  private invalidationEpoch = 0
  private readonly maxSettledOperationsOverride: number | undefined
  private readonly maxSettledBytesOverride: number | undefined
  private readonly maxEntryBytesOverride: number | undefined
  private readonly cacheRejections: boolean
  private readonly maxCancelledTombstones: number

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
    this.maxCancelledTombstones = options.maxCancelledTombstones !== undefined
      ? Math.max(0, options.maxCancelledTombstones)
      : LiveOperationQueue.DEFAULT_MAX_CANCELLED_TOMBSTONES
  }

  private resolveBudget(): { maxOperations: number; maxBytes: number; maxEntryBytes: number } {
    const tierBudget = resolveCacheBudget(AGENT_BRIDGE_SETTLED_CACHE_BUDGETS)
    const maxOperations = this.maxSettledOperationsOverride ?? tierBudget.maxEntries
    const maxBytes = this.maxSettledBytesOverride ?? tierBudget.maxBytes
    const configuredMaxEntryBytes = this.maxEntryBytesOverride ?? tierBudget.maxEntryBytes ?? maxBytes
    const maxEntryBytes = Math.min(configuredMaxEntryBytes, maxBytes)
    return { maxOperations, maxBytes, maxEntryBytes }
  }

  private recordCancelledTombstone(operationKey: string): void {
    this.cancelledOperations.delete(operationKey)
    if (this.maxCancelledTombstones <= 0) {
      return
    }
    // Refresh LRU recency when re-recording an existing tombstone.
    this.cancelledTombstones.delete(operationKey)
    this.cancelledTombstones.add(operationKey)
    while (this.cancelledTombstones.size > this.maxCancelledTombstones) {
      const oldest = this.cancelledTombstones.values().next().value
      if (oldest === undefined) break
      this.cancelledTombstones.delete(oldest)
    }
  }

  enqueue<T>(context: LiveOperationContext, operation: () => Promise<T> | T): Promise<T> {
    const operationKey = typeof context.operationId === 'string' ? context.operationId.trim() : ''
    const ephemeral = context.ephemeral === true
    const signal = context.signal

    if (signal?.aborted) {
      return Promise.reject(new Error('AGENT_OPERATION_CANCELLED'))
    }

    if (operationKey && !ephemeral) {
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

    if (operationKey && this.cancelledTombstones.has(operationKey)) {
      this.recordCancelledTombstone(operationKey)
      return Promise.reject(new Error('AGENT_OPERATION_CANCELLED'))
    }

    const execute = async (): Promise<T> => {
      if (signal?.aborted) {
        throw new Error('AGENT_OPERATION_CANCELLED')
      }
      if (context.runId && this.cancelledRuns.has(context.runId)) {
        throw new Error('AGENT_RUN_CANCELLED')
      }
      if (operationKey && (this.cancelledOperations.has(operationKey) || this.cancelledTombstones.has(operationKey))) {
        this.recordCancelledTombstone(operationKey)
        throw new Error('AGENT_OPERATION_CANCELLED')
      }
      return operation()
    }

    const epoch = this.invalidationEpoch
    const result = this.tail.then(execute, execute)
    this.tail = result.then(() => undefined, () => undefined)

    if (operationKey && !ephemeral) {
      this.inFlight.set(operationKey, result)
      result.then(
        (value) => {
          if (this.inFlight.get(operationKey) === result) {
            this.inFlight.delete(operationKey)
          }
          if (isCancelledOperationResult(value) && this.isOperationCancelled(operationKey)) {
            this.recordCancelledTombstone(operationKey)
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

    if (!signal) {
      return result
    }

    return new Promise<T>((resolve, reject) => {
      const onAbort = () => {
        reject(new Error('AGENT_OPERATION_CANCELLED'))
      }
      if (signal.aborted) {
        onAbort()
        return
      }
      signal.addEventListener('abort', onAbort, { once: true })
      result.then(
        (value) => {
          signal.removeEventListener('abort', onAbort)
          resolve(value)
        },
        (reason) => {
          signal.removeEventListener('abort', onAbort)
          reject(reason)
        },
      )
    })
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

    const estimatedBytes = estimatePayloadBytes(payload, maxEntryBytes + 1)
    if (estimatedBytes > maxEntryBytes) {
      this.deleteSettledEntry(operationKey)
      return
    }

    this.deleteSettledEntry(operationKey)
    const now = Date.now()
    const entry: SettledOperationResult = status === 'fulfilled'
      ? { status: 'fulfilled', value: payload, estimatedBytes, lastAccessedAt: now }
      : { status: 'rejected', reason: payload, estimatedBytes, lastAccessedAt: now }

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

  tombstoneOperation(operationId?: string): void {
    const key = typeof operationId === 'string' ? operationId.trim() : ''
    if (!key) return
    this.recordCancelledTombstone(key)
  }

  clearOperation(operationId?: string): void {
    const key = typeof operationId === 'string' ? operationId.trim() : ''
    if (!key) return
    this.cancelledOperations.delete(key)
    this.cancelledTombstones.delete(key)
  }

  isCancelled(runId?: string): boolean {
    return Boolean(runId && this.cancelledRuns.has(runId))
  }

  isOperationCancelled(operationId?: string): boolean {
    const key = typeof operationId === 'string' ? operationId.trim() : ''
    return Boolean(key && (this.cancelledOperations.has(key) || this.cancelledTombstones.has(key)))
  }
}
