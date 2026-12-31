import { registerCacheEvictionParticipant } from '@/lib/cache-lifecycle'

export const XLSX_WORKER_IDLE_TTL_MS = 60_000

export interface XlsxWorkerLike {
  postMessage: {
    (message: unknown, transfer: Transferable[]): void
    (message: unknown, options?: StructuredSerializeOptions): void
  }
  terminate: () => void
  addEventListener: (
    type: 'message' | 'error' | 'messageerror',
    listener: (event: Event) => void,
  ) => void
  removeEventListener: (
    type: 'message' | 'error' | 'messageerror',
    listener: (event: Event) => void,
  ) => void
}

export interface AcquiredXlsxWorker {
  worker: XlsxWorkerLike
  reusable: boolean
}

let idleWorker: XlsxWorkerLike | null = null
let idleTimer: ReturnType<typeof setTimeout> | null = null

export function unrefTimer(timer: ReturnType<typeof setTimeout>): void {
  const handle = timer as { unref?: () => void }
  if (typeof handle.unref === 'function') {
    handle.unref()
  }
}

function clearIdleTimer(): void {
  if (idleTimer !== null) {
    clearTimeout(idleTimer)
    idleTimer = null
  }
}

function takeIdleWorker(): XlsxWorkerLike | null {
  clearIdleTimer()
  const worker = idleWorker
  idleWorker = null
  return worker
}

function parkIdleWorker(worker: XlsxWorkerLike): void {
  if (idleWorker !== null) {
    worker.terminate()
    return
  }
  idleWorker = worker
  idleTimer = setTimeout(() => {
    const expired = takeIdleWorker()
    if (expired !== null) {
      expired.terminate()
    }
  }, XLSX_WORKER_IDLE_TTL_MS)
  unrefTimer(idleTimer)
}

function createDefaultXlsxWorker(): XlsxWorkerLike {
  return new Worker(new URL('./xlsx.worker.ts', import.meta.url), {
    type: 'module',
    name: 'xlsx-worker',
  })
}

/**
 * Exclusively borrows the single warm XLSX worker slot, or constructs a fresh
 * worker if the slot is empty or currently checked out by a concurrent request.
 * Returns `null` when Workers are unavailable or construction throws so callers
 * can fall back smoothly to the main thread.
 */
export function acquireXlsxWorker(
  customFactory?: () => XlsxWorkerLike,
  logTag = 'xlsx-worker',
): AcquiredXlsxWorker | null {
  if (customFactory) {
    try {
      return { worker: customFactory(), reusable: false }
    } catch (error) {
      console.warn(`[${logTag}] Worker construction failed; falling back to main thread:`, error)
      return null
    }
  }
  if (typeof Worker !== 'function') {
    return null
  }
  const warm = takeIdleWorker()
  if (warm !== null) {
    return { worker: warm, reusable: true }
  }
  try {
    return { worker: createDefaultXlsxWorker(), reusable: true }
  } catch (error) {
    console.warn(`[${logTag}] Worker construction failed; falling back to main thread:`, error)
    return null
  }
}

/**
 * Releases an exclusively borrowed worker back to the single-slot warm pool,
 * or terminates it if it is non-reusable, unhealthy, or the warm slot is full.
 */
export function releaseXlsxWorker(
  worker: XlsxWorkerLike,
  reusable: boolean,
  terminateWorker: boolean,
): void {
  if (terminateWorker || !reusable) {
    worker.terminate()
    return
  }
  parkIdleWorker(worker)
}

export function disposeXlsxWorker(): void {
  const worker = takeIdleWorker()
  if (worker !== null) {
    worker.terminate()
  }
}

registerCacheEvictionParticipant({
  id: 'xlsxWorker',
  evictIdle: () => {
    if (idleWorker === null) {
      return 0
    }
    disposeXlsxWorker()
    return 1
  },
  clear: () => {
    disposeXlsxWorker()
  },
})
