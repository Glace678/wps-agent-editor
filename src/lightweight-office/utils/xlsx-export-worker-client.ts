import type { Sheet } from '@fortune-sheet/core'
import type { XlsxWorkbookMetadata } from './xlsx-convert'
import { loadXlsxConvert } from './xlsx-convert-loader'
import {
  extractXlsxExportSnapshot,
  type XlsxExportWorkerErrorCode,
  type XlsxExportWorkerRequest,
  type XlsxExportWorkerResponse,
} from './xlsx-export-snapshot'
import { countSheetCells } from './xlsx-import-protocol'
import {
  acquireXlsxWorker,
  disposeXlsxWorker,
  releaseXlsxWorker,
  unrefTimer,
  type XlsxWorkerLike,
} from './xlsx-worker-pool'

export const DEFAULT_XLSX_EXPORT_TIMEOUT_MS = 60_000

/**
 * Small workbooks (<= 2,500 authored cells) export on the main thread to avoid
 * cold-starting the ~3 MB XLSX worker bundle when no warm worker is needed.
 */
export const XLSX_EXPORT_WORKER_MIN_CELLS = 2_500

export type XlsxExportWorkerLike = XlsxWorkerLike

export interface ExportSheetsToXlsxOptions {
  workbookMetadata?: XlsxWorkbookMetadata
  allowDegradedPreservation?: boolean
  timeoutMs?: number
  signal?: AbortSignal
  forceWorker?: boolean
  minWorkerCells?: number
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

let nextRequestId = 1

function createAbortError(): Error {
  const err = new Error('XLSX export cancelled')
  err.name = 'AbortError'
  return err
}

function resolveExportTimeoutMs(timeoutMs?: number): number {
  if (timeoutMs !== undefined && Number.isFinite(timeoutMs) && timeoutMs > 0) {
    return timeoutMs
  }
  return DEFAULT_XLSX_EXPORT_TIMEOUT_MS
}

function isExportWorkerResponse(value: unknown): value is XlsxExportWorkerResponse {
  if (typeof value !== 'object' || value === null) {
    return false
  }
  const candidate = value as Partial<XlsxExportWorkerResponse>
  return candidate.type === 'export-xlsx-result'
    && typeof candidate.requestId === 'number'
    && typeof candidate.ok === 'boolean'
}

function buildMainThreadExportOptions(
  options?: ExportSheetsToXlsxOptions,
): { workbookMetadata?: XlsxWorkbookMetadata; allowDegradedPreservation?: boolean } | undefined {
  if (!options) {
    return undefined
  }
  const resolved: {
    workbookMetadata?: XlsxWorkbookMetadata
    allowDegradedPreservation?: boolean
  } = {}
  let hasField = false
  if (options.workbookMetadata) {
    resolved.workbookMetadata = options.workbookMetadata
    hasField = true
  }
  if (options.allowDegradedPreservation !== undefined) {
    resolved.allowDegradedPreservation = options.allowDegradedPreservation
    hasField = true
  }
  return hasField ? resolved : undefined
}

async function exportXlsxOnMainThread(
  sparseSnapshot: Sheet[],
  options?: ExportSheetsToXlsxOptions,
): Promise<ArrayBuffer> {
  const signal = options?.signal
  if (signal?.aborted) {
    throw createAbortError()
  }
  const { sheetsToXlsxBuffer } = await loadXlsxConvert()
  if (signal?.aborted) {
    throw createAbortError()
  }
  return sheetsToXlsxBuffer(sparseSnapshot, buildMainThreadExportOptions(options))
}

export function disposeXlsxExportWorker(): void {
  disposeXlsxWorker()
}

export async function exportSheetsToXlsxBuffer(
  sheets: readonly Sheet[],
  options?: ExportSheetsToXlsxOptions,
): Promise<ArrayBuffer> {
  const signal = options?.signal
  if (signal?.aborted) {
    throw createAbortError()
  }

  const sparseSnapshot = extractXlsxExportSnapshot(sheets)
  const cellCount = countSheetCells(sparseSnapshot)
  const minWorkerCells = options?.minWorkerCells ?? XLSX_EXPORT_WORKER_MIN_CELLS
  const shouldUseWorker =
    options?.forceWorker === true
    || options?.workerFactory !== undefined
    || cellCount > minWorkerCells

  if (!shouldUseWorker) {
    return exportXlsxOnMainThread(sparseSnapshot, options)
  }

  const acquired = acquireXlsxWorker(options?.workerFactory, 'xlsx-export')
  if (acquired === null) {
    return exportXlsxOnMainThread(sparseSnapshot, options)
  }

  const { worker, reusable } = acquired
  const requestId = nextRequestId
  nextRequestId += 1
  const timeoutMs = resolveExportTimeoutMs(options?.timeoutMs)

  return new Promise<ArrayBuffer>((resolve, reject) => {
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
      reject(
        new XlsxExportWorkerError(
          'worker-timeout',
          `XLSX export worker timed out after ${timeoutMs} ms`,
        ),
      )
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
        : 'XLSX export worker encountered an unexpected error'
      reject(new XlsxExportWorkerError('worker-error', detail))
    }

    const handleMessageError = (): void => {
      if (settled) {
        return
      }
      settled = true
      cleanup(true)
      reject(
        new XlsxExportWorkerError(
          'worker-error',
          'XLSX export worker returned an unreadable message',
        ),
      )
    }

    const handleMessage = (event: Event): void => {
      if (settled) {
        return
      }
      const messageEvent = event as MessageEvent<unknown>
      if (!isExportWorkerResponse(messageEvent.data)) {
        return
      }
      if (messageEvent.data.requestId !== requestId) {
        return
      }
      settled = true
      cleanup(false)

      const response = messageEvent.data
      if (response.ok) {
        resolve(response.buffer)
        return
      }
      reject(new XlsxExportWorkerError(response.error.code, response.error.message))
    }

    worker.addEventListener('message', handleMessage)
    worker.addEventListener('error', handleError)
    worker.addEventListener('messageerror', handleMessageError)
    if (signal) {
      signal.addEventListener('abort', handleAbort, { once: true })
    }
    timeoutTimer = setTimeout(handleTimeout, timeoutMs)
    unrefTimer(timeoutTimer)

    const request: XlsxExportWorkerRequest = {
      type: 'export-xlsx',
      requestId,
      sheets: sparseSnapshot,
    }
    if (options?.workbookMetadata) {
      request.workbookMetadata = options.workbookMetadata
    }
    if (options?.allowDegradedPreservation !== undefined) {
      request.allowDegradedPreservation = options.allowDegradedPreservation
    }

    try {
      worker.postMessage(request)
    } catch (error) {
      if (!settled) {
        settled = true
        cleanup(true)
        const message = error instanceof Error ? error.message : String(error)
        reject(new XlsxExportWorkerError('worker-error', message))
      }
    }
  })
}
