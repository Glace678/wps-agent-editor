import { AppError } from '@/platform/app-error'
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
import {
  acquireXlsxWorker,
  disposeXlsxWorker,
  releaseXlsxWorker,
  unrefTimer,
} from './xlsx-worker-pool'

/** Small workbooks (<= 64 KiB) use the main-thread fast path to avoid worker cold-start latency. */
export const XLSX_WORKER_MIN_BYTES = 64 * 1024

export const DEFAULT_XLSX_IMPORT_TIMEOUT_MS = 60_000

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

function createAbortError(): Error {
  const err = new Error('XLSX import cancelled')
  err.name = 'AbortError'
  return err
}

function resolveImportTimeoutMs(timeoutMs?: number): number {
  if (timeoutMs !== undefined && Number.isFinite(timeoutMs) && timeoutMs > 0) {
    return timeoutMs
  }
  return DEFAULT_XLSX_IMPORT_TIMEOUT_MS
}

export function disposeXlsxImportWorker(): void {
  disposeXlsxWorker()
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

  const acquired = acquireXlsxWorker(options?.createWorker, 'xlsx-import')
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
    let timeoutTimer: ReturnType<typeof setTimeout> | null = null

    const cleanup = (terminateWorker: boolean): void => {
      if (timeoutTimer !== null) {
        clearTimeout(timeoutTimer)
        timeoutTimer = null
      }
      worker.removeEventListener('message', handleMessage)
      worker.removeEventListener('error', handleError)
      worker.removeEventListener('messageerror', handleMessageError)
      if (signal) {
        signal.removeEventListener('abort', handleAbort)
      }
      releaseXlsxWorker(worker, reusable, terminateWorker)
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
        code: 'timeout',
        message: `XLSX import worker timed out after ${timeoutMs} ms`,
      }))
    }

    const handleError = (event: Event): void => {
      if (settled) {
        return
      }
      settled = true
      cleanup(true)
      const errorEvent = event as ErrorEvent
      const detail = typeof errorEvent.message === 'string' && errorEvent.message.length > 0
        ? errorEvent.message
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

    const handleMessage = (event: Event): void => {
      if (settled) {
        return
      }
      const messageEvent = event as MessageEvent<unknown>
      if (!isXlsxImportWorkerResponse(messageEvent.data)) {
        return
      }
      if (messageEvent.data.requestId !== requestId) {
        return
      }
      settled = true
      cleanup(false)

      const response = messageEvent.data
      if (!response.ok) {
        reject(deserializeXlsxImportError(response.error))
        return
      }

      try {
        const decoded = decodeXlsxImportPayload(response.payloadBuffer)
        const fullMetadata = response.preservedParts
          ? { ...(decoded.workbookMetadata ?? {}), preservedParts: response.preservedParts }
          : decoded.workbookMetadata
        if (fullMetadata) {
          attachWorkbookMetadataToSheets(decoded.sheets, fullMetadata)
        }
        const result: XlsxWorkbookImportResult = {
          sheets: decoded.sheets,
          hasUnsupportedCharts: response.hasUnsupportedCharts,
          unsupportedChartCount: response.unsupportedChartCount,
          hasUnmodeledParts: response.hasUnmodeledParts ?? response.hasUnsupportedCharts,
          unmodeledPartCount: response.unmodeledPartCount ?? response.unsupportedChartCount,
          counts: response.counts ?? createEmptyUnmodeledPartCounts(),
          provisionalFingerprint: response.provisionalFingerprint,
          cellCount: response.cellCount,
          serializedPayloadBuffer: response.payloadBuffer,
          usedWorker: true,
        }
        if (decoded.definedNames && decoded.definedNames.length > 0) {
          result.definedNames = decoded.definedNames
        }
        if (fullMetadata) {
          result.workbookMetadata = fullMetadata
        }
        resolve(result)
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
    timeoutTimer = setTimeout(handleTimeout, timeoutMs)
    unrefTimer(timeoutTimer)

    const request: XlsxImportWorkerRequest = {
      type: 'import-xlsx',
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
