import type { Sheet } from '@fortune-sheet/core'
import { registerCacheEvictionParticipant } from '@/lib/cache-lifecycle'
import { AppError } from '@/platform'
import { assertTransferableBufferNotCached } from './file-io'
import type { SheetsToXlsxOptions, XlsxImportResult } from './xlsx-convert'
import {
  isXlsxWorkerResponse,
  serializeXlsxWorkerError,
  type XlsxWorkerRequest,
  type XlsxWorkerSerializedError,
} from './xlsx-worker-protocol'

export const DEFAULT_XLSX_WORKER_IDLE_TTL_MS = 45_000
export const DEFAULT_XLSX_WORKER_TIMEOUT_MS = 120_000

export interface XlsxWorkerLike {
  postMessage(message: unknown, transfer?: Transferable[]): void
  terminate(): void
  addEventListener(type: 'message', listener: (event: MessageEvent<unknown>) => void): void
  addEventListener(type: 'error', listener: (event: ErrorEvent) => void): void
  addEventListener(type: 'messageerror', listener: () => void): void
  removeEventListener(type: 'message', listener: (event: MessageEvent<unknown>) => void): void
  removeEventListener(type: 'error', listener: (event: ErrorEvent) => void): void
  removeEventListener(type: 'messageerror', listener: () => void): void
}

export interface XlsxWorkerClientOptions {
  createWorker?: (name: string) => XlsxWorkerLike
  idleTtlMs?: number
  defaultTimeoutMs?: number
}

export interface XlsxWorkerCallOptions {
  signal?: AbortSignal
  timeoutMs?: number
}

export type ExportXlsxWorkerOptions = SheetsToXlsxOptions & XlsxWorkerCallOptions

interface QueuedRequest {
  requestId: string
  request: XlsxWorkerRequest
  transfer: Transferable[]
  signal?: AbortSignal
  timeoutMs: number
  abortListener: (() => void) | null
  resolve: (value: unknown) => void
  reject: (reason: unknown) => void
}

interface ActiveRequest extends QueuedRequest {
  timer: ReturnType<typeof setTimeout>
}

let requestSequence = 0

function nextRequestId(): string {
  requestSequence += 1
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `${crypto.randomUUID()}-${requestSequence}`
  }
  return `xlsx-req-${Date.now()}-${requestSequence}`
}

function createCancelledAppError(): AppError {
  return new AppError({
    code: 'cancelled',
    messageKey: 'errors.cancelled',
    message: 'The spreadsheet operation was cancelled',
  })
}

function createTimeoutAppError(timeoutMs: number): AppError {
  return new AppError({
    code: 'timeout',
    messageKey: 'errors.timeout',
    message: `The spreadsheet worker timed out after ${timeoutMs}ms`,
    retryable: true,
  })
}

function toXlsxAppError(serialized: XlsxWorkerSerializedError): AppError {
  return AppError.from({
    code: serialized.code,
    message: serialized.message,
    messageKey: serialized.messageKey,
    details: serialized.details,
    retryable: serialized.retryable,
  })
}

export function isXlsxWorkerCancelledError(error: unknown): boolean {
  if (error instanceof AppError && error.code === 'cancelled') {
    return true
  }
  if (typeof error === 'object' && error !== null && 'code' in error) {
    return (error as { code: unknown }).code === 'cancelled'
  }
  return false
}

function createBrowserXlsxWorker(name: string): XlsxWorkerLike {
  return new Worker(new URL('./xlsx.worker.ts', import.meta.url), {
    type: 'module',
    name,
  })
}

function unrefTimerIfSupported(timer: ReturnType<typeof setTimeout>): void {
  if (typeof timer === 'object' && timer !== null && 'unref' in timer) {
    ;(timer as { unref?: () => void }).unref?.()
  }
}

export class XlsxWorkerClient {
  private readonly createWorkerFn?: (name: string) => XlsxWorkerLike
  private readonly idleTtlMs: number
  private readonly defaultTimeoutMs: number
  private worker: XlsxWorkerLike | null = null
  private workerGeneration = 0
  private idleTimer: ReturnType<typeof setTimeout> | null = null
  private lastIdleAt: number | null = null
  private activeRequest: ActiveRequest | null = null
  private terminateAfterActive = false
  private readonly queue: QueuedRequest[] = []

  constructor(options: XlsxWorkerClientOptions = {}) {
    this.createWorkerFn = options.createWorker
    this.idleTtlMs = Math.max(0, options.idleTtlMs ?? DEFAULT_XLSX_WORKER_IDLE_TTL_MS)
    this.defaultTimeoutMs = Math.max(1, options.defaultTimeoutMs ?? DEFAULT_XLSX_WORKER_TIMEOUT_MS)
  }

  get hasActiveWorker(): boolean {
    return this.worker !== null
  }

  private canUseWorker(): boolean {
    if (this.createWorkerFn) {
      return true
    }
    return typeof Worker !== 'undefined'
  }

  private spawnWorker(): XlsxWorkerLike {
    this.workerGeneration += 1
    const name = `wae-xlsx-${this.workerGeneration}`
    const worker = this.createWorkerFn
      ? this.createWorkerFn(name)
      : createBrowserXlsxWorker(name)
    worker.addEventListener('message', this.handleMessage)
    worker.addEventListener('error', this.handleWorkerError)
    worker.addEventListener('messageerror', this.handleMessageError)
    this.worker = worker
    this.lastIdleAt = null
    return worker
  }

  private clearIdleTimer(): void {
    if (this.idleTimer !== null) {
      clearTimeout(this.idleTimer)
      this.idleTimer = null
    }
  }

  private scheduleIdleTermination(): void {
    this.clearIdleTimer()
    if (!this.worker || this.activeRequest || this.queue.length > 0) {
      return
    }
    if (this.terminateAfterActive) {
      this.terminateAfterActive = false
      this.terminateWorker()
      return
    }
    this.lastIdleAt = Date.now()
    if (this.idleTtlMs === 0) {
      this.terminateWorker()
      return
    }
    const targetWorker = this.worker
    this.idleTimer = setTimeout(() => {
      if (this.worker === targetWorker && !this.activeRequest && this.queue.length === 0) {
        this.terminateWorker()
      }
    }, this.idleTtlMs)
    unrefTimerIfSupported(this.idleTimer)
  }

  private terminateWorker(): void {
    this.clearIdleTimer()
    this.lastIdleAt = null
    const existing = this.worker
    if (!existing) {
      return
    }
    this.worker = null
    existing.removeEventListener('message', this.handleMessage)
    existing.removeEventListener('error', this.handleWorkerError)
    existing.removeEventListener('messageerror', this.handleMessageError)
    existing.terminate()
  }

  private detachAbortListener(entry: QueuedRequest): void {
    if (entry.signal && entry.abortListener) {
      entry.signal.removeEventListener('abort', entry.abortListener)
      entry.abortListener = null
    }
  }

  private finishActiveRequest(): ActiveRequest | null {
    const current = this.activeRequest
    if (!current) {
      return null
    }
    this.activeRequest = null
    clearTimeout(current.timer)
    this.detachAbortListener(current)
    return current
  }

  private readonly handleMessage = (event: MessageEvent<unknown>): void => {
    const response = event.data
    if (!isXlsxWorkerResponse(response)) {
      this.failActiveWorker(new AppError({
        code: 'conversion-failed',
        message: 'Received an invalid message from the spreadsheet worker',
      }))
      return
    }
    const current = this.activeRequest
    if (!current || current.requestId !== response.requestId) {
      return
    }
    this.finishActiveRequest()
    if (response.ok) {
      if (response.type !== current.request.type) {
        this.terminateWorker()
        current.reject(new AppError({
          code: 'conversion-failed',
          message: 'Spreadsheet worker returned a mismatched response type',
        }))
        this.drainQueue()
        return
      }
      current.resolve(response.result)
    } else {
      current.reject(toXlsxAppError(response.error))
    }
    this.drainQueue()
  }

  private readonly handleWorkerError = (event: ErrorEvent): void => {
    const detail = event && typeof event.message === 'string' && event.message.length > 0
      ? event.message
      : 'The spreadsheet worker stopped unexpectedly'
    this.failActiveWorker(new AppError({
      code: 'conversion-failed',
      message: detail,
    }))
  }

  private readonly handleMessageError = (): void => {
    this.failActiveWorker(new AppError({
      code: 'conversion-failed',
      message: 'A spreadsheet worker message could not be deserialized',
    }))
  }

  private failActiveWorker(error: AppError): void {
    const current = this.finishActiveRequest()
    this.terminateWorker()
    if (current) {
      current.reject(error)
    }
    this.drainQueue()
  }

  private drainQueue(): void {
    if (this.activeRequest) {
      return
    }
    while (this.queue.length > 0) {
      const next = this.queue.shift()
      if (!next) {
        continue
      }
      if (next.signal?.aborted) {
        this.detachAbortListener(next)
        next.reject(createCancelledAppError())
        continue
      }
      this.startRequest(next)
      return
    }
    this.scheduleIdleTermination()
  }

  private startRequest(entry: QueuedRequest): void {
    this.clearIdleTimer()
    this.lastIdleAt = null

    let worker: XlsxWorkerLike
    try {
      worker = this.worker ?? this.spawnWorker()
    } catch (error) {
      this.detachAbortListener(entry)
      entry.reject(toXlsxAppError(serializeXlsxWorkerError(error)))
      this.drainQueue()
      return
    }

    const timer = setTimeout(() => {
      if (this.activeRequest?.requestId !== entry.requestId) {
        return
      }
      this.failActiveWorker(createTimeoutAppError(entry.timeoutMs))
    }, entry.timeoutMs)
    unrefTimerIfSupported(timer)

    const active: ActiveRequest = {
      ...entry,
      timer,
    }
    this.activeRequest = active

    try {
      if (active.transfer.length > 0) {
        worker.postMessage(active.request, active.transfer)
      } else {
        worker.postMessage(active.request)
      }
    } catch (error) {
      this.failActiveWorker(toXlsxAppError(serializeXlsxWorkerError(error)))
    }
  }

  private enqueue<T>(
    request: XlsxWorkerRequest,
    transfer: Transferable[],
    options?: XlsxWorkerCallOptions,
  ): Promise<T> {
    if (options?.signal?.aborted) {
      return Promise.reject(createCancelledAppError())
    }
    const timeoutMs = options?.timeoutMs !== undefined && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
      ? options.timeoutMs
      : this.defaultTimeoutMs

    return new Promise<T>((resolve, reject) => {
      const entry: QueuedRequest = {
        requestId: request.requestId,
        request,
        transfer,
        signal: options?.signal,
        timeoutMs,
        abortListener: null,
        resolve: resolve as (value: unknown) => void,
        reject,
      }

      if (entry.signal) {
        const onAbort = (): void => {
          if (this.activeRequest?.requestId === entry.requestId) {
            this.failActiveWorker(createCancelledAppError())
            return
          }
          const queuedIndex = this.queue.findIndex((item) => item.requestId === entry.requestId)
          if (queuedIndex >= 0) {
            this.queue.splice(queuedIndex, 1)
            this.detachAbortListener(entry)
            entry.reject(createCancelledAppError())
          }
        }
        entry.abortListener = onAbort
        entry.signal.addEventListener('abort', onAbort, { once: true })
      }

      this.queue.push(entry)
      this.drainQueue()
    })
  }

  async importXlsx(
    buffer: ArrayBuffer,
    options?: XlsxWorkerCallOptions,
  ): Promise<XlsxImportResult> {
    assertTransferableBufferNotCached(buffer)
    if (options?.signal?.aborted) {
      throw createCancelledAppError()
    }
    if (!this.canUseWorker()) {
      const mod = await import('./xlsx-convert')
      if (options?.signal?.aborted) {
        throw createCancelledAppError()
      }
      try {
        const result = await mod.xlsxBufferToSheetsWithMetadata(buffer)
        if (options?.signal?.aborted) {
          throw createCancelledAppError()
        }
        return result
      } catch (error) {
        if (isXlsxWorkerCancelledError(error)) {
          throw error
        }
        throw toXlsxAppError(serializeXlsxWorkerError(error))
      }
    }
    const requestId = nextRequestId()
    return this.enqueue<XlsxImportResult>(
      {
        type: 'importXlsx',
        requestId,
        buffer,
      },
      [buffer],
      options,
    )
  }

  async exportXlsx(
    sheets: Sheet[],
    options?: ExportXlsxWorkerOptions,
  ): Promise<ArrayBuffer> {
    if (options?.signal?.aborted) {
      throw createCancelledAppError()
    }
    const exportOptions: SheetsToXlsxOptions | undefined = (
      options?.workbookMetadata !== undefined || options?.definedNames !== undefined
    )
      ? {
          ...(options.workbookMetadata !== undefined ? { workbookMetadata: options.workbookMetadata } : {}),
          ...(options.definedNames !== undefined ? { definedNames: options.definedNames } : {}),
        }
      : undefined

    if (!this.canUseWorker()) {
      const mod = await import('./xlsx-convert')
      if (options?.signal?.aborted) {
        throw createCancelledAppError()
      }
      try {
        const result = await mod.sheetsToXlsxBuffer(sheets, exportOptions)
        if (options?.signal?.aborted) {
          throw createCancelledAppError()
        }
        return result
      } catch (error) {
        if (isXlsxWorkerCancelledError(error)) {
          throw error
        }
        throw toXlsxAppError(serializeXlsxWorkerError(error))
      }
    }
    const requestId = nextRequestId()
    return this.enqueue<ArrayBuffer>(
      {
        type: 'exportXlsx',
        requestId,
        sheets,
        ...(exportOptions ? { options: exportOptions } : {}),
      },
      [],
      options,
    )
  }

  evictIdle(maxAgeMs: number, now: number = Date.now()): number {
    if (!this.worker || this.activeRequest || this.queue.length > 0 || this.lastIdleAt === null) {
      return 0
    }
    if (now - this.lastIdleAt >= maxAgeMs) {
      this.terminateWorker()
      return 1
    }
    return 0
  }

  clearIdleWorker(): void {
    if (!this.worker) {
      return
    }
    if (this.activeRequest || this.queue.length > 0) {
      this.terminateAfterActive = true
      return
    }
    this.terminateWorker()
  }

  dispose(): void {
    const active = this.finishActiveRequest()
    const queued = this.queue.splice(0, this.queue.length)
    this.terminateAfterActive = false
    this.terminateWorker()
    if (active) {
      active.reject(createCancelledAppError())
    }
    for (const item of queued) {
      this.detachAbortListener(item)
      item.reject(createCancelledAppError())
    }
  }
}

const defaultXlsxWorkerClient = new XlsxWorkerClient()

registerCacheEvictionParticipant({
  id: 'xlsxWorkerPool',
  evictIdle: (maxAgeMs, now) => defaultXlsxWorkerClient.evictIdle(maxAgeMs, now),
  clear: () => defaultXlsxWorkerClient.clearIdleWorker(),
})

export function importXlsxInWorker(
  buffer: ArrayBuffer,
  options?: XlsxWorkerCallOptions,
): Promise<XlsxImportResult> {
  return defaultXlsxWorkerClient.importXlsx(buffer, options)
}

export function exportXlsxInWorker(
  sheets: Sheet[],
  options?: ExportXlsxWorkerOptions,
): Promise<ArrayBuffer> {
  return defaultXlsxWorkerClient.exportXlsx(sheets, options)
}

export function disposeXlsxWorkerPool(): void {
  defaultXlsxWorkerClient.dispose()
}
