import type { Sheet } from '@fortune-sheet/core'
import type { SheetsToXlsxOptions, XlsxImportResult } from './xlsx-convert'

export interface XlsxWorkerSerializedError {
  code: string
  message: string
  messageKey?: string
  details?: unknown
  retryable?: boolean
}

export type XlsxWorkerRequest =
  | {
      type: 'importXlsx'
      requestId: string
      buffer: ArrayBuffer
    }
  | {
      type: 'exportXlsx'
      requestId: string
      sheets: Sheet[]
      options?: SheetsToXlsxOptions
    }

export type XlsxWorkerResponse =
  | {
      requestId: string
      ok: true
      type: 'importXlsx'
      result: XlsxImportResult
    }
  | {
      requestId: string
      ok: true
      type: 'exportXlsx'
      result: ArrayBuffer
    }
  | {
      requestId: string
      ok: false
      error: XlsxWorkerSerializedError
    }

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

function isSerializedError(value: unknown): value is XlsxWorkerSerializedError {
  if (!isRecord(value)) {
    return false
  }
  return typeof value.code === 'string' && typeof value.message === 'string'
}

export function isXlsxWorkerRequest(value: unknown): value is XlsxWorkerRequest {
  if (!isRecord(value)) {
    return false
  }
  if (typeof value.requestId !== 'string' || value.requestId.length === 0) {
    return false
  }
  if (value.type === 'importXlsx') {
    return value.buffer instanceof ArrayBuffer
  }
  if (value.type === 'exportXlsx') {
    return Array.isArray(value.sheets)
  }
  return false
}

export function isXlsxWorkerResponse(value: unknown): value is XlsxWorkerResponse {
  if (!isRecord(value)) {
    return false
  }
  if (typeof value.requestId !== 'string' || value.requestId.length === 0) {
    return false
  }
  if (typeof value.ok !== 'boolean') {
    return false
  }
  if (!value.ok) {
    return isSerializedError(value.error)
  }
  if (value.type === 'importXlsx') {
    return isRecord(value.result) && Array.isArray(value.result.sheets)
  }
  if (value.type === 'exportXlsx') {
    return value.result instanceof ArrayBuffer
  }
  return false
}

const FILE_TOO_LARGE_PATTERNS = [
  /exceeds the maximum allowed size/i,
  /exceeds maximum zip entry count/i,
  /exceeds maximum uncompressed/i,
  /exceeds maximum compression ratio/i,
  /too large to display/i,
]

export function classifyXlsxErrorCode(message: string): 'file-too-large' | 'conversion-failed' {
  for (const pattern of FILE_TOO_LARGE_PATTERNS) {
    if (pattern.test(message)) {
      return 'file-too-large'
    }
  }
  return 'conversion-failed'
}

export function serializeXlsxWorkerError(error: unknown): XlsxWorkerSerializedError {
  if (isRecord(error)) {
    const rawMessage = typeof error.message === 'string' && error.message.length > 0
      ? error.message
      : 'XLSX worker operation failed'
    const rawCode = typeof error.code === 'string' && error.code.length > 0
      ? error.code
      : classifyXlsxErrorCode(rawMessage)
    const serialized: XlsxWorkerSerializedError = {
      code: rawCode,
      message: rawMessage,
    }
    if (typeof error.messageKey === 'string') {
      serialized.messageKey = error.messageKey
    }
    if ('details' in error && error.details !== undefined) {
      serialized.details = error.details
    }
    if (typeof error.retryable === 'boolean') {
      serialized.retryable = error.retryable
    }
    return serialized
  }
  const message = typeof error === 'string' && error.length > 0
    ? error
    : 'XLSX worker operation failed'
  return {
    code: classifyXlsxErrorCode(message),
    message,
  }
}
