export interface LiveOperationContext {
  operationId?: string
  runId?: string
}

export interface LiveOperationQueueOptions {
  /** Maximum number of settled operation results retained in the LRU cache. */
  maxSettledOperations?: number
  /** Whether to cache rejected operations as terminal results (defaults to false so retries are allowed). */
  cacheRejections?: boolean
}

type SettledOperationResult =
  | { status: 'fulfilled'; value: unknown }
  | { status: 'rejected'; reason: unknown }

/** Serializes visible edits and lets the user stop a run between operations. */
export class LiveOperationQueue {
  // Bound the cancelled markers so an unbounded stream of external IDs
  // cannot grow the sets (and process memory) without limit.
  private static readonly MAX_CANCELLED_RUNS = 1000
  private static readonly MAX_CANCELLED_OPERATIONS = 1000
  private static readonly DEFAULT_MAX_SETTLED_OPERATIONS = 128

  private tail: Promise<void> = Promise.resolve()
  private readonly cancelledRuns = new Set<string>()
  private readonly cancelledOperations = new Set<string>()
  private readonly inFlight = new Map<string, Promise<unknown>>()
  private readonly settled = new Map<string, SettledOperationResult>()
  private readonly maxSettledOperations: number
  private readonly cacheRejections: boolean

  constructor(options: LiveOperationQueueOptions = {}) {
    this.maxSettledOperations = Math.max(
      0,
      options.maxSettledOperations ?? LiveOperationQueue.DEFAULT_MAX_SETTLED_OPERATIONS,
    )
    this.cacheRejections = options.cacheRejections ?? false
  }

  enqueue<T>(context: LiveOperationContext, operation: () => Promise<T> | T): Promise<T> {
    const operationKey = typeof context.operationId === 'string' ? context.operationId.trim() : ''

    if (operationKey) {
      const existingInFlight = this.inFlight.get(operationKey)
      if (existingInFlight !== undefined) {
        return existingInFlight as Promise<T>
      }

      const existingSettled = this.settled.get(operationKey)
      if (existingSettled !== undefined) {
        // Refresh LRU recency on hit.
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

    const result = this.tail.then(execute, execute)
    this.tail = result.then(() => undefined, () => undefined)

    if (operationKey) {
      this.inFlight.set(operationKey, result)
      result.then(
        (value) => {
          this.inFlight.delete(operationKey)
          this.recordSettled(operationKey, { status: 'fulfilled', value })
        },
        (reason) => {
          this.inFlight.delete(operationKey)
          if (this.cacheRejections) {
            this.recordSettled(operationKey, { status: 'rejected', reason })
          }
        },
      )
    }

    return result
  }

  private recordSettled(operationKey: string, entry: SettledOperationResult): void {
    if (this.maxSettledOperations <= 0) return
    this.settled.delete(operationKey)
    this.settled.set(operationKey, entry)
    while (this.settled.size > this.maxSettledOperations) {
      const oldest = this.settled.keys().next().value
      if (oldest === undefined) break
      this.settled.delete(oldest)
    }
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

  isCancelled(runId?: string): boolean {
    return Boolean(runId && this.cancelledRuns.has(runId))
  }

  isOperationCancelled(operationId?: string): boolean {
    const key = typeof operationId === 'string' ? operationId.trim() : ''
    return Boolean(key && this.cancelledOperations.has(key))
  }
}
