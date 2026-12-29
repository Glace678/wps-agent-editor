import type { Sheet } from '@fortune-sheet/core'
import { registerCacheEvictionParticipant } from '@/lib/cache-lifecycle'
import type { XlsxWorkbookMetadata } from './xlsx-convert'
import { loadXlsxConvert } from './xlsx-convert-loader'
import {
  extractXlsxExportSnapshot,
  type XlsxExportWorkerErrorCode,
  type XlsxExportWorkerRequest,
  type XlsxExportWorkerResponse,
} from './xlsx-export-snapshot'

const DEFAULT_XLSX_EXPORT_TIMEOUT_MS = 60_000
const IDLE_WORKER_TTL_MS = 60_000

export interface XlsxExportWorkerLike {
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

export interface ExportSheetsToXlsxOptions {
  workbookMetadata?: XlsxWorkbookMetadata
  allowDegradedPreservation?: boolean
  timeoutMs?: number
  signal?: AbortSignal
  workerFactory?: () => XlsxExportWorkerLike
}

export class XlsxExportWorkerError extends Error {
  readonly code: XlsxExportWorkerErrorCode

  constructor(code: XlsxExportWorkerErrorCode, message: string) {
    super(message)
    this.name = 'XlsxExportWorkerError'
    this.code = code
  }
}

interface PendingExportRequest {
  resolve: (buffer: ArrayBuffer) => void
  reject: (error: Error) => void
  timer: ReturnType<typeof setTimeout>
  cleanupAbort?: () => void
}

interface ActiveWorkerSession {
  worker: XlsxExportWorkerLike
  pending: Map<number, PendingExportRequest>
  idleTimer: ReturnType<typeof setTimeout> | null
  onMessage: (event: Event) => void
  onError: (event: Event) => void
}

let sharedSession: ActiveWorkerSession | null = null
let nextRequestId = 1

function isExportWorkerResponse(value: unknown): value is XlsxExportWorkerResponse {
  if (typeof value !== 'object' || value === null) {
    return false
  }
  const candidate = value as Partial<XlsxExportWorkerResponse>
  return candidate.type === 'export-xlsx-result'
    && typeof candidate.requestId === 'number'
    && typeof candidate.ok === 'boolean'
}

function unrefTimer(timer: ReturnType<typeof setTimeout>): void {
  const handle = timer as { unref?: () => void }
  if (typeof handle.unref === 'function') {
    handle.unref()
  }
}

function clearSessionIdleTimer(session: ActiveWorkerSession): void {
  if (session.idleTimer !== null) {
    clearTimeout(session.idleTimer)
    session.idleTimer = null
  }
}

function teardownSession(
  session: ActiveWorkerSession,
  error?: XlsxExportWorkerError,
): void {
  clearSessionIdleTimer(session)
  session.worker.removeEventListener('message', session.onMessage)
  session.worker.removeEventListener('error', session.onError)
  session.worker.removeEventListener('messageerror', session.onError)
  if (sharedSession === session) {
    sharedSession = null
  }
  try {
    session.worker.terminate()
  } catch {
    // Worker may already be terminated.
  }
  if (error) {
    for (const entry of session.pending.values()) {
      clearTimeout(entry.timer)
      entry.cleanupAbort?.()
      entry.reject(error)
    }
  } else {
    for (const entry of session.pending.values()) {
      clearTimeout(entry.timer)
      entry.cleanupAbort?.()
    }
  }
  session.pending.clear()
}

function scheduleSessionIdleCleanup(session: ActiveWorkerSession): void {
  clearSessionIdleTimer(session)
  if (session.pending.size > 0 || sharedSession !== session) {
    return
  }
  const timer = setTimeout(() => {
    if (sharedSession === session && session.pending.size === 0) {
      teardownSession(session)
    }
  }, IDLE_WORKER_TTL_MS)
  unrefTimer(timer)
  session.idleTimer = timer
}

function createWorkerSession(
  worker: XlsxExportWorkerLike,
  isShared: boolean,
): ActiveWorkerSession {
  const session: ActiveWorkerSession = {
    worker,
    pending: new Map(),
    idleTimer: null,
    onMessage: (event: Event) => {
      const messageEvent = event as MessageEvent<unknown>
      if (!isExportWorkerResponse(messageEvent.data)) {
        return
      }
      const response = messageEvent.data
      const entry = session.pending.get(response.requestId)
      if (!entry) {
        return
      }
      session.pending.delete(response.requestId)
      clearTimeout(entry.timer)
      entry.cleanupAbort?.()
      if (response.ok) {
        entry.resolve(response.buffer)
      } else {
        entry.reject(
          new XlsxExportWorkerError(response.error.code, response.error.message),
        )
      }
      if (isShared) {
        scheduleSessionIdleCleanup(session)
      } else if (session.pending.size === 0) {
        teardownSession(session)
      }
    },
    onError: (event: Event) => {
      const errorEvent = event as ErrorEvent
      const detail = typeof errorEvent.message === 'string' && errorEvent.message.length > 0
        ? errorEvent.message
        : 'XLSX export worker encountered an unexpected error'
      teardownSession(session, new XlsxExportWorkerError('worker-error', detail))
    },
  }

  worker.addEventListener('message', session.onMessage)
  worker.addEventListener('error', session.onError)
  worker.addEventListener('messageerror', session.onError)
  return session
}

function createDefaultWorker(): XlsxExportWorkerLike {
  return new Worker(new URL('./xlsx-export.worker.ts', import.meta.url), {
    type: 'module',
    name: 'xlsx-export-worker',
  })
}

function acquireSession(
  workerFactory?: () => XlsxExportWorkerLike,
): ActiveWorkerSession {
  if (workerFactory) {
    return createWorkerSession(workerFactory(), false)
  }
  if (!sharedSession) {
    sharedSession = createWorkerSession(createDefaultWorker(), true)
  }
  clearSessionIdleTimer(sharedSession)
  return sharedSession
}

export function disposeXlsxExportWorker(): void {
  if (sharedSession) {
    teardownSession(
      sharedSession,
      new XlsxExportWorkerError('worker-error', 'XLSX export worker was disposed'),
    )
  }
}

registerCacheEvictionParticipant({
  id: 'xlsxExportWorker',
  evictIdle: () => {
    if (!sharedSession || sharedSession.pending.size > 0) return 0
    teardownSession(sharedSession)
    return 1
  },
  clear: () => {
    if (sharedSession && sharedSession.pending.size === 0) {
      teardownSession(sharedSession)
    }
  },
})

export async function exportSheetsToXlsxBuffer(
  sheets: readonly Sheet[],
  options?: ExportSheetsToXlsxOptions,
): Promise<ArrayBuffer> {
  if (options?.signal?.aborted) {
    throw new XlsxExportWorkerError('cancelled', 'XLSX export cancelled')
  }
  const sparseSnapshot = extractXlsxExportSnapshot(sheets)
  const fallbackOptions = options?.workbookMetadata || options?.allowDegradedPreservation !== undefined
    ? {
        ...(options.workbookMetadata ? { workbookMetadata: options.workbookMetadata } : {}),
        ...(options.allowDegradedPreservation !== undefined
          ? { allowDegradedPreservation: options.allowDegradedPreservation }
          : {}),
      }
    : undefined

  if (!options?.workerFactory && typeof Worker === 'undefined') {
    const { sheetsToXlsxBuffer } = await loadXlsxConvert()
    if (options?.signal?.aborted) {
      throw new XlsxExportWorkerError('cancelled', 'XLSX export cancelled')
    }
    const result = await sheetsToXlsxBuffer(sparseSnapshot, fallbackOptions)
    if (options?.signal?.aborted) {
      throw new XlsxExportWorkerError('cancelled', 'XLSX export cancelled')
    }
    return result
  }

  let session: ActiveWorkerSession
  try {
    session = acquireSession(options?.workerFactory)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    throw new XlsxExportWorkerError('worker-error', message)
  }

  const requestId = nextRequestId
  nextRequestId += 1
  const timeoutMs = options?.timeoutMs ?? DEFAULT_XLSX_EXPORT_TIMEOUT_MS
  const signal = options?.signal

  return new Promise<ArrayBuffer>((resolve, reject) => {
    const timer = setTimeout(() => {
      if (!session.pending.has(requestId)) {
        return
      }
      teardownSession(
        session,
        new XlsxExportWorkerError(
          'worker-timeout',
          `XLSX export worker timed out after ${timeoutMs} ms`,
        ),
      )
    }, timeoutMs)
    unrefTimer(timer)

    let cleanupAbort: (() => void) | undefined
    if (signal) {
      const onAbort = () => {
        if (!session.pending.has(requestId)) {
          return
        }
        teardownSession(
          session,
          new XlsxExportWorkerError('cancelled', 'XLSX export cancelled'),
        )
      }
      signal.addEventListener('abort', onAbort, { once: true })
      cleanupAbort = () => {
        signal.removeEventListener('abort', onAbort)
      }
    }

    session.pending.set(requestId, { resolve, reject, timer, cleanupAbort })

    const request: XlsxExportWorkerRequest = {
      type: 'export-xlsx',
      requestId,
      sheets: sparseSnapshot,
      ...(options?.workbookMetadata
        ? { workbookMetadata: options.workbookMetadata }
        : {}),
      ...(options?.allowDegradedPreservation !== undefined
        ? { allowDegradedPreservation: options.allowDegradedPreservation }
        : {}),
    }

    try {
      session.worker.postMessage(request)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      teardownSession(session, new XlsxExportWorkerError('worker-error', message))
    }
  })
}
