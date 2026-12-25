export interface LiveOperationContext {
  operationId: string
  runId?: string
}

/** Serializes visible edits and lets the user stop a run between operations. */
export class LiveOperationQueue {
  // Bound the cancelled markers so an unbounded stream of external IDs
  // cannot grow the sets (and process memory) without limit.
  private static readonly MAX_CANCELLED_RUNS = 1000
  private static readonly MAX_CANCELLED_OPERATIONS = 1000

  private tail: Promise<void> = Promise.resolve()
  private readonly cancelledRuns = new Set<string>()
  private readonly cancelledOperations = new Set<string>()

  enqueue<T>(context: LiveOperationContext, operation: () => Promise<T> | T): Promise<T> {
    const execute = async (): Promise<T> => {
      if (context.runId && this.cancelledRuns.has(context.runId)) {
        throw new Error('AGENT_RUN_CANCELLED')
      }
      if (this.cancelledOperations.has(context.operationId)) {
        this.cancelledOperations.delete(context.operationId)
        throw new Error('AGENT_OPERATION_CANCELLED')
      }
      return operation()
    }
    const result = this.tail.then(execute, execute)
    this.tail = result.then(() => undefined, () => undefined)
    return result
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
    this.cancelledOperations.add(operationId)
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
    return Boolean(operationId && this.cancelledOperations.has(operationId))
  }
}
