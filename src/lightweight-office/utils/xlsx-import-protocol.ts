import type { Sheet } from '@fortune-sheet/core'
import { AppError } from '@/platform/app-error'
import type { AppErrorCode, AppErrorData } from '@/types/desktop-api'
import {
  attachWorkbookMetadataToSheets,
  type XlsxDefinedName,
  type XlsxWorkbookMetadata,
} from './xlsx-defined-names'
import type { XlsxUnmodeledPartsDetectionResult } from './xlsx-charts'
import type { XlsxPreservedPartsSnapshot } from './xlsx-preserved-parts'

export interface XlsxImportWorkerRequest {
  type: 'import-xlsx'
  requestId: number
  buffer: ArrayBuffer
}

export interface XlsxImportSerializedPayload {
  sheets: Sheet[]
  definedNames?: XlsxDefinedName[]
  workbookMetadata?: XlsxWorkbookMetadata
}

export interface XlsxImportWorkerSuccessResponse {
  type?: 'import-xlsx-result'
  requestId: number
  ok: true
  payloadBuffer: ArrayBuffer
  provisionalFingerprint: string
  hasUnsupportedCharts: boolean
  unsupportedChartCount: number
  hasUnmodeledParts?: boolean
  unmodeledPartCount?: number
  counts?: XlsxUnmodeledPartsDetectionResult['counts']
  preservedParts?: XlsxPreservedPartsSnapshot
  cellCount: number
}

export interface XlsxImportWorkerErrorResponse {
  type?: 'import-xlsx-result'
  requestId: number
  ok: false
  error: AppErrorData
}

export type XlsxImportWorkerResponse =
  | XlsxImportWorkerSuccessResponse
  | XlsxImportWorkerErrorResponse

const utf8Encoder = new TextEncoder()
const utf8Decoder = new TextDecoder('utf-8')

const FILE_TOO_LARGE_PATTERNS = [
  /exceeds the maximum allowed size/i,
  /too large to display/i,
  /exceeds maximum zip entry count/i,
  /exceeds maximum uncompressed size/i,
  /exceeds maximum total uncompressed size/i,
  /exceeds maximum compression ratio/i,
] as const

export function encodeXlsxImportPayload(payload: XlsxImportSerializedPayload): ArrayBuffer {
  const encoded = utf8Encoder.encode(JSON.stringify(payload))
  if (
    encoded.byteOffset === 0
    && encoded.byteLength === encoded.buffer.byteLength
    && encoded.buffer instanceof ArrayBuffer
  ) {
    return encoded.buffer
  }
  return encoded.slice().buffer
}

export function decodeXlsxImportPayload(buffer: ArrayBuffer): XlsxImportSerializedPayload {
  const jsonText = utf8Decoder.decode(new Uint8Array(buffer))
  const parsed = JSON.parse(jsonText) as XlsxImportSerializedPayload
  if (parsed.workbookMetadata) {
    attachWorkbookMetadataToSheets(parsed.sheets, parsed.workbookMetadata)
  }
  return parsed
}

export function countSheetCells(sheets: readonly Sheet[]): number {
  let total = 0
  for (let i = 0; i < sheets.length; i += 1) {
    const sheet = sheets[i]
    if (Array.isArray(sheet.celldata)) {
      total += sheet.celldata.length
      continue
    }
    if (Array.isArray(sheet.data)) {
      for (let r = 0; r < sheet.data.length; r += 1) {
        const row = sheet.data[r]
        if (!Array.isArray(row)) {
          continue
        }
        for (let c = 0; c < row.length; c += 1) {
          if (row[c] != null) {
            total += 1
          }
        }
      }
    }
  }
  return total
}

function resolveImportErrorCode(message: string): AppErrorCode {
  for (let i = 0; i < FILE_TOO_LARGE_PATTERNS.length; i += 1) {
    if (FILE_TOO_LARGE_PATTERNS[i].test(message)) {
      return 'file-too-large'
    }
  }
  return 'conversion-failed'
}

export function classifyXlsxImportError(error: unknown): AppErrorData {
  if (error instanceof AppError) {
    return error.toJSON()
  }
  let message = 'Failed to import XLSX workbook'
  if (error instanceof Error) {
    message = error.message
  } else if (typeof error === 'string') {
    message = error
  }
  return {
    code: resolveImportErrorCode(message),
    message,
  }
}

export function deserializeXlsxImportError(serialized: AppErrorData): AppError {
  return new AppError(serialized)
}

export function toXlsxImportAppError(error: unknown): AppError {
  if (error instanceof AppError) {
    return error
  }
  return new AppError(classifyXlsxImportError(error), error)
}

export function isXlsxImportWorkerResponse(value: unknown): value is XlsxImportWorkerResponse {
  if (typeof value !== 'object' || value === null) {
    return false
  }
  const record = value as Record<string, unknown>
  if (record.type !== undefined && record.type !== 'import-xlsx-result') {
    return false
  }
  if (typeof record.requestId !== 'number' || typeof record.ok !== 'boolean') {
    return false
  }
  if (record.ok) {
    return (
      record.payloadBuffer instanceof ArrayBuffer
      && typeof record.provisionalFingerprint === 'string'
      && typeof record.hasUnsupportedCharts === 'boolean'
      && typeof record.unsupportedChartCount === 'number'
      && typeof record.cellCount === 'number'
    )
  }
  const err = record.error
  if (typeof err !== 'object' || err === null) {
    return false
  }
  const errRecord = err as Record<string, unknown>
  return typeof errRecord.code === 'string' && typeof errRecord.message === 'string'
}
