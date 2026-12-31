import type { Sheet } from '@fortune-sheet/core'
import { registerCacheEvictionParticipant } from '@/lib/cache-lifecycle'
import type { XlsxWorkbookMetadata } from './xlsx-convert'
import { loadXlsxConvert } from './xlsx-convert-loader'
import {
  XLSX_EXPORT_TRANSFER_CELL_THRESHOLD,
  countSnapshotCells,
  encodeXlsxExportPayloadChunked,
  extractXlsxExportSnapshot,
  type EncodedXlsxExportPayload,
  type XlsxExportWorkerDirectRequest,
  type XlsxExportWorkerErrorCode,
  type XlsxExportWorkerResponse,
  type XlsxExportWorkerTransferRequest,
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
  transferCellThreshold?: number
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
      entry.reject(error)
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
    return sheetsToXlsxBuffer(sparseSnapshot, fallbackOptions)
  }

  const totalCells = countSnapshotCells(sparseSnapshot)
  const transferThreshold = options?.transferCellThreshold ?? XLSX_EXPORT_TRANSFER_CELL_THRESHOLD
  const useTransferable = totalCells > transferThreshold

  let encodedPayload: EncodedXlsxExportPayload | null = null
  if (useTransferable) {
    try {
      encodedPayload = await encodeXlsxExportPayloadChunked(
        sparseSnapshot,
        options?.workbookMetadata,
      )
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      throw new XlsxExportWorkerError('export-failed', message)
    }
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

    session.pending.set(requestId, { resolve, reject, timer })

    try {
      if (encodedPayload !== null) {
        const transferRequest: XlsxExportWorkerTransferRequest = {
          type: 'export-xlsx',
          requestId,
          payloadBuffer: encodedPayload.payloadBuffer,
        }
        if (encodedPayload.preservedParts !== undefined) {
          transferRequest.preservedParts = encodedPayload.preservedParts
        }
        if (options?.allowDegradedPreservation !== undefined) {
          transferRequest.allowDegradedPreservation = options.allowDegradedPreservation
        }
        // Transfer only the freshly encoded JSON buffer; preservedParts stay
        // structured-cloned so main-thread workbookMetadataRef buffers are never detached.
        session.worker.postMessage(transferRequest, [encodedPayload.payloadBuffer])
      } else {
        const directRequest: XlsxExportWorkerDirectRequest = {
          type: 'export-xlsx',
          requestId,
          sheets: sparseSnapshot,
        }
        if (options?.workbookMetadata !== undefined) {
          directRequest.workbookMetadata = options.workbookMetadata
        }
        if (options?.allowDegradedPreservation !== undefined) {
          directRequest.allowDegradedPreservation = options.allowDegradedPreservation
        }
        session.worker.postMessage(directRequest)
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      teardownSession(session, new XlsxExportWorkerError('worker-error', message))
    }
  })
}
