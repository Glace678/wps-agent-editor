import { AppError } from '@/platform/app-error'
import { registerCacheEvictionParticipant } from '@/lib/cache-lifecycle'
import { fingerprintExcelSheets } from './excel-dirty'
import { createEmptyUnmodeledPartCounts } from './xlsx-charts'
import { attachWorkbookMetadataToSheets } from './xlsx-defined-names'
import type { XlsxImportResult } from './xlsx-convert'
import { loadXlsxConvert } from './xlsx-convert-loader'
import {
  countSheetCells,
  decodeXlsxImportChunkedPayloadAsync,
  decodeXlsxImportPayload,
  deserializeXlsxImportError,
  isXlsxImportAbortError,
  isXlsxImportWorkerResponse,
  toXlsxImportAppError,
  type XlsxImportChunkedPayload,
  type XlsxImportSerializedPayload,
  type XlsxImportWorkerRequest,
  type XlsxImportWorkerSuccessResponse,
} from './xlsx-import-protocol'

/** Small workbooks (<= 64 KiB) use the main-thread fast path to avoid worker cold-start latency. */
export const XLSX_WORKER_MIN_BYTES = 64 * 1024

const WORKER_IDLE_TTL_MS = 60_000

export interface ImportXlsxWorkbookOptions {
  /**
   * When true, the caller guarantees exclusive ownership of `buffer` and allows
   * zero-copy Transferable handoff to the worker. When false (default), a fresh
   * copy is transferred so shared cache buffers are never detached.
   */
  transfer?: boolean
  signal?: AbortSignal
  forceWorker?: boolean
  minWorkerBytes?: number
  createWorker?: () => Worker
  decodeSliceBudgetMs?: number
  yieldToMain?: () => Promise<void>
}

export interface XlsxWorkbookImportResult extends XlsxImportResult {
  provisionalFingerprint: string
  cellCount: number
  /** Immutable chunked UTF-8 JSON buffers returned by the worker for deferred cache snapshotting. */
  serializedChunkPayload?: XlsxImportChunkedPayload
  /** Legacy single UTF-8 JSON buffer returned by custom/mock workers for deferred cache snapshotting. */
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
  const unrefTimer = idleTimer as { unref?: () => void }
  if (typeof unrefTimer.unref === 'function') {
    unrefTimer.unref()
  }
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
  const transferBuffer = options?.transfer === true ? buffer : buffer.slice(0)

  return new Promise<XlsxWorkbookImportResult>((resolve, reject) => {
    let settled = false
    let workerReleased = false

    const releaseWorker = (terminateWorker: boolean): void => {
      if (workerReleased) {
        return
      }
      workerReleased = true
      worker.removeEventListener('message', handleMessage)
      worker.removeEventListener('error', handleError)
      worker.removeEventListener('messageerror', handleMessageError)
      if (terminateWorker || !reusable) {
        worker.terminate()
      } else {
        parkIdleWorker(worker)
      }
    }

    const removeAbortListener = (): void => {
      if (signal) {
        signal.removeEventListener('abort', handleAbort)
      }
    }

    const buildWorkerResult = (
      responseData: XlsxImportWorkerSuccessResponse,
      decoded: XlsxImportSerializedPayload,
    ): XlsxWorkbookImportResult => {
      const fullMetadata = responseData.preservedParts
        ? { ...(decoded.workbookMetadata ?? {}), preservedParts: responseData.preservedParts }
        : decoded.workbookMetadata
      if (fullMetadata) {
        attachWorkbookMetadataToSheets(decoded.sheets, fullMetadata)
      }
      return {
        sheets: decoded.sheets,
        ...(decoded.definedNames && decoded.definedNames.length > 0
          ? { definedNames: decoded.definedNames }
          : {}),
        ...(fullMetadata ? { workbookMetadata: fullMetadata } : {}),
        hasUnsupportedCharts: responseData.hasUnsupportedCharts,
        unsupportedChartCount: responseData.unsupportedChartCount,
        hasUnmodeledParts: responseData.hasUnmodeledParts ?? responseData.hasUnsupportedCharts,
        unmodeledPartCount: responseData.unmodeledPartCount ?? responseData.unsupportedChartCount,
        counts: responseData.counts ?? createEmptyUnmodeledPartCounts(),
        provisionalFingerprint: responseData.provisionalFingerprint,
        cellCount: responseData.cellCount,
        ...(responseData.chunkedPayload
          ? { serializedChunkPayload: responseData.chunkedPayload }
          : {}),
        ...(responseData.payloadBuffer
          ? { serializedPayloadBuffer: responseData.payloadBuffer }
          : {}),
        usedWorker: true,
      }
    }

    const handleAbort = (): void => {
      if (settled) {
        return
      }
      settled = true
      releaseWorker(true)
      removeAbortListener()
      reject(createAbortError())
    }

    const handleError = (event: ErrorEvent): void => {
      if (settled) {
        return
      }
      settled = true
      releaseWorker(true)
      removeAbortListener()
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
      releaseWorker(true)
      removeAbortListener()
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
      releaseWorker(false)

      if (!event.data.ok) {
        settled = true
        removeAbortListener()
        reject(deserializeXlsxImportError(event.data.error))
        return
      }

      const responseData = event.data
      if (responseData.chunkedPayload) {
        void decodeXlsxImportChunkedPayloadAsync(responseData.chunkedPayload, {
          signal,
          sliceBudgetMs: options?.decodeSliceBudgetMs,
          yieldToMain: options?.yieldToMain,
        }).then(
          (decoded) => {
            if (settled) {
              return
            }
            if (signal?.aborted) {
              settled = true
              removeAbortListener()
              reject(createAbortError())
              return
            }
            settled = true
            removeAbortListener()
            resolve(buildWorkerResult(responseData, decoded))
          },
          (error: unknown) => {
            if (settled) {
              return
            }
            settled = true
            removeAbortListener()
            if (isXlsxImportAbortError(error)) {
              reject(error)
              return
            }
            reject(toXlsxImportAppError(error))
          },
        )
        return
      }

      settled = true
      removeAbortListener()
      if (!responseData.payloadBuffer) {
        reject(new AppError({
          code: 'conversion-failed',
          message: 'XLSX import worker returned an empty payload',
        }))
        return
      }

      try {
        const decoded = decodeXlsxImportPayload(responseData.payloadBuffer)
        resolve(buildWorkerResult(responseData, decoded))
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

    const request: XlsxImportWorkerRequest = {
      requestId,
      buffer: transferBuffer,
    }
    try {
      worker.postMessage(request, [transferBuffer])
    } catch (error) {
      if (!settled) {
        settled = true
        releaseWorker(true)
        removeAbortListener()
        reject(toXlsxImportAppError(error))
      }
    }
  })
}
