import { AppError } from '@/platform/app-error'
import { registerCacheEvictionParticipant } from '@/lib/cache-lifecycle'
import { fingerprintExcelSheets } from './excel-dirty'
import { createEmptyUnmodeledPartCounts } from './xlsx-charts'
import { attachWorkbookMetadataToSheets } from './xlsx-defined-names'
import type { XlsxImportResult } from './xlsx-convert'
import { loadXlsxConvert } from './xlsx-convert-loader'
import {
  countSheetCells,
  decodeXlsxImportPayload,
  deserializeXlsxImportError,
  isXlsxImportWorkerResponse,
  toXlsxImportAppError,
  type XlsxImportWorkerRequest,
} from './xlsx-import-protocol'

/** Small workbooks (<= 64 KiB) use the main-thread fast path to avoid worker cold-start latency. */
export const XLSX_WORKER_MIN_BYTES = 64 * 1024
export const DEFAULT_XLSX_IMPORT_TIMEOUT_MS = 60_000

const WORKER_IDLE_TTL_MS = 60_000

export interface ImportXlsxWorkbookOptions {
  /**
   * When true, the caller guarantees exclusive ownership of `buffer` and allows
   * zero-copy Transferable handoff to the worker. When false (default), a fresh
   * copy is transferred so shared cache buffers are never detached.
   */
  transfer?: boolean
  signal?: AbortSignal
  timeoutMs?: number
  forceWorker?: boolean
  minWorkerBytes?: number
  createWorker?: () => Worker
}

export interface XlsxWorkbookImportResult extends XlsxImportResult {
  provisionalFingerprint: string
  cellCount: number
  /** Immutable UTF-8 JSON buffer returned by the worker for deferred cache snapshotting. */
  serializedPayloadBuffer?: ArrayBuffer
  usedWorker: boolean
}

let nextRequestId = 1
let idleWorker: Worker | null = null
let idleTimer: ReturnType<typeof setTimeout> | null = null

function createAbortError(): Error {
  const err = new Error('XLSX import cancelled')
  err.name = 'AbortError'
  return err
}

function resolveImportTimeoutMs(timeoutMs?: number): number {
  if (typeof timeoutMs === 'number' && Number.isFinite(timeoutMs) && timeoutMs > 0) {
    return timeoutMs
  }
  return DEFAULT_XLSX_IMPORT_TIMEOUT_MS
}

function unrefTimer(timer: ReturnType<typeof setTimeout>): void {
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

function takeIdleWorker(): Worker | null {
  clearIdleTimer()
  const worker = idleWorker
  idleWorker = null
  return worker
}

function parkIdleWorker(worker: Worker): void {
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
  }, WORKER_IDLE_TTL_MS)
  unrefTimer(idleTimer)
}

export function disposeXlsxImportWorker(): void {
  const worker = takeIdleWorker()
  if (worker !== null) {
    worker.terminate()
  }
}

registerCacheEvictionParticipant({
  id: 'xlsxImportWorker',
  evictIdle: () => {
    if (idleWorker === null) return 0
    disposeXlsxImportWorker()
    return 1
  },
  clear: () => disposeXlsxImportWorker(),
})

function createDefaultXlsxImportWorker(): Worker {
  return new Worker(new URL('./xlsx-import.worker.ts', import.meta.url), {
    type: 'module',
    name: 'xlsx-import',
  })
}

async function importXlsxOnMainThread(buffer: ArrayBuffer): Promise<XlsxWorkbookImportResult> {
  try {
    const { xlsxBufferToSheetsWithMetadata } = await loadXlsxConvert()
    const imported = await xlsxBufferToSheetsWithMetadata(buffer)
    const provisionalFingerprint = fingerprintExcelSheets(imported.sheets)
    const cellCount = countSheetCells(imported.sheets)
    return {
      ...imported,
      provisionalFingerprint,
      cellCount,
      usedWorker: false,
    }
  } catch (error) {
    throw toXlsxImportAppError(error)
  }
}

function acquireWorker(customFactory?: () => Worker): { worker: Worker; reusable: boolean } | null {
  if (customFactory) {
    try {
      return { worker: customFactory(), reusable: false }
    } catch (error) {
      console.warn('[xlsx-import] Worker construction failed; falling back to main thread:', error)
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
    return { worker: createDefaultXlsxImportWorker(), reusable: true }
  } catch (error) {
    console.warn('[xlsx-import] Worker construction failed; falling back to main thread:', error)
    return null
  }
}

export async function importXlsxWorkbook(
  buffer: ArrayBuffer,
  options?: ImportXlsxWorkbookOptions,
): Promise<XlsxWorkbookImportResult> {
  const signal = options?.signal
  if (signal?.aborted) {
    throw createAbortError()
  }

  const threshold = options?.minWorkerBytes ?? XLSX_WORKER_MIN_BYTES
  const shouldUseWorker = options?.forceWorker === true || buffer.byteLength > threshold
  if (!shouldUseWorker) {
    return importXlsxOnMainThread(buffer)
  }

  const acquired = acquireWorker(options?.createWorker)
  if (acquired === null) {
    return importXlsxOnMainThread(buffer)
  }

  const { worker, reusable } = acquired
  const requestId = nextRequestId
  nextRequestId += 1
  const timeoutMs = resolveImportTimeoutMs(options?.timeoutMs)
  const transferBuffer = options?.transfer === true ? buffer : buffer.slice(0)

  return new Promise<XlsxWorkbookImportResult>((resolve, reject) => {
    let settled = false
    let requestTimer: ReturnType<typeof setTimeout> | null = null

    const cleanup = (terminateWorker: boolean): void => {
      if (requestTimer !== null) {
        clearTimeout(requestTimer)
        requestTimer = null
      }
      worker.removeEventListener('message', handleMessage)
      worker.removeEventListener('error', handleError)
      worker.removeEventListener('messageerror', handleMessageError)
      if (signal) {
        signal.removeEventListener('abort', handleAbort)
      }
      if (terminateWorker || !reusable) {
        worker.terminate()
      } else {
        parkIdleWorker(worker)
      }
    }

    const handleAbort = (): void => {
      if (settled) {
        return
      }
      settled = true
      cleanup(true)
      reject(createAbortError())
    }

    const handleTimeout = (): void => {
      if (settled) {
        return
      }
      settled = true
      cleanup(true)
      reject(new AppError({
        code: 'conversion-failed',
        message: `XLSX import worker timed out after ${timeoutMs} ms`,
      }))
    }

    const handleError = (event: ErrorEvent): void => {
      if (settled) {
        return
      }
      settled = true
      cleanup(true)
      const detail = typeof event.message === 'string' && event.message.length > 0
        ? event.message
        : 'XLSX import worker encountered an unexpected error'
      reject(new AppError({ code: 'conversion-failed', message: detail }))
    }

    const handleMessageError = (): void => {
      if (settled) {
        return
      }
      settled = true
      cleanup(true)
      reject(new AppError({
        code: 'conversion-failed',
        message: 'XLSX import worker returned an unreadable message',
      }))
    }

    const handleMessage = (event: MessageEvent<unknown>): void => {
      if (settled) {
        return
      }
      if (!isXlsxImportWorkerResponse(event.data)) {
        return
      }
      if (event.data.requestId !== requestId) {
        return
      }
      settled = true
      cleanup(false)

      if (!event.data.ok) {
        reject(deserializeXlsxImportError(event.data.error))
        return
      }

      try {
        const decoded = decodeXlsxImportPayload(event.data.payloadBuffer)
        const fullMetadata = event.data.preservedParts
          ? { ...(decoded.workbookMetadata ?? {}), preservedParts: event.data.preservedParts }
          : decoded.workbookMetadata
        if (fullMetadata) {
          attachWorkbookMetadataToSheets(decoded.sheets, fullMetadata)
        }
        resolve({
          sheets: decoded.sheets,
          ...(decoded.definedNames && decoded.definedNames.length > 0
            ? { definedNames: decoded.definedNames }
            : {}),
          ...(fullMetadata ? { workbookMetadata: fullMetadata } : {}),
          hasUnsupportedCharts: event.data.hasUnsupportedCharts,
          unsupportedChartCount: event.data.unsupportedChartCount,
          hasUnmodeledParts: event.data.hasUnmodeledParts ?? event.data.hasUnsupportedCharts,
          unmodeledPartCount: event.data.unmodeledPartCount ?? event.data.unsupportedChartCount,
          counts: event.data.counts ?? createEmptyUnmodeledPartCounts(),
          provisionalFingerprint: event.data.provisionalFingerprint,
          cellCount: event.data.cellCount,
          serializedPayloadBuffer: event.data.payloadBuffer,
          usedWorker: true,
        })
      } catch (error) {
        reject(toXlsxImportAppError(error))
      }
    }

    worker.addEventListener('message', handleMessage)
    worker.addEventListener('error', handleError)
    worker.addEventListener('messageerror', handleMessageError)
    if (signal) {
      signal.addEventListener('abort', handleAbort, { once: true })
    }
    requestTimer = setTimeout(handleTimeout, timeoutMs)
    unrefTimer(requestTimer)

    const request: XlsxImportWorkerRequest = {
      requestId,
      buffer: transferBuffer,
    }
    try {
      worker.postMessage(request, [transferBuffer])
    } catch (error) {
      if (!settled) {
        settled = true
        cleanup(true)
        reject(toXlsxImportAppError(error))
      }
    }
  })
}
