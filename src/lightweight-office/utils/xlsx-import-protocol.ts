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
  requestId: number
  buffer: ArrayBuffer
}

export interface XlsxImportSerializedPayload {
  sheets: Sheet[]
  definedNames?: XlsxDefinedName[]
  workbookMetadata?: XlsxWorkbookMetadata
}

export interface XlsxImportWorkerSuccessResponse {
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

type SheetWithWorkbookMetadataCarrier = Sheet & {
  __waeWorkbookMetadata?: XlsxWorkbookMetadata
}

export function stripWorkbookMetadataFromSheets(sheets: readonly Sheet[]): Sheet[] {
  const sanitized = new Array<Sheet>(sheets.length)
  for (let i = 0; i < sheets.length; i += 1) {
    const sheet = sheets[i] as SheetWithWorkbookMetadataCarrier
    if (!Object.prototype.hasOwnProperty.call(sheet, '__waeWorkbookMetadata')) {
      sanitized[i] = sheet
      continue
    }
    const copy: SheetWithWorkbookMetadataCarrier = { ...sheet }
    delete copy.__waeWorkbookMetadata
    sanitized[i] = copy
  }
  return sanitized
}

export function stripPreservedPartsFromWorkbookMetadata(
  metadata: XlsxWorkbookMetadata | undefined,
): XlsxWorkbookMetadata | undefined {
  if (!metadata) {
    return undefined
  }
  const definedNames = metadata.definedNames?.length ? metadata.definedNames : undefined
  const importedSheetNames = metadata.importedSheetNames
  if (!definedNames && !importedSheetNames) {
    return undefined
  }
  return {
    ...(definedNames ? { definedNames } : {}),
    ...(importedSheetNames ? { importedSheetNames } : {}),
  }
}

export function collectPreservedPartsTransferBuffers(
  preservedParts: XlsxPreservedPartsSnapshot | undefined,
): ArrayBuffer[] {
  if (!preservedParts) {
    return []
  }
  const buffers: ArrayBuffer[] = []
  const seen = new Set<ArrayBuffer>()
  const parts = preservedParts.parts
  for (const key of Object.keys(parts)) {
    const part = parts[key]
    if (!part || !(part.content instanceof Uint8Array)) {
      continue
    }
    let bytes = part.content
    if (
      !(bytes.buffer instanceof ArrayBuffer)
      || bytes.byteOffset !== 0
      || bytes.byteLength !== bytes.buffer.byteLength
    ) {
      bytes = bytes.slice()
      part.content = bytes
    }
    const backing = bytes.buffer
    if (backing instanceof ArrayBuffer && !seen.has(backing)) {
      seen.add(backing)
      buffers.push(backing)
    }
  }
  return buffers
}

export function encodeXlsxImportPayload(payload: XlsxImportSerializedPayload): ArrayBuffer {
  const jsonSafeMetadata = stripPreservedPartsFromWorkbookMetadata(payload.workbookMetadata)
  const sanitizedPayload: XlsxImportSerializedPayload = {
    sheets: stripWorkbookMetadataFromSheets(payload.sheets),
    ...(payload.definedNames ? { definedNames: payload.definedNames } : {}),
    ...(jsonSafeMetadata ? { workbookMetadata: jsonSafeMetadata } : {}),
  }
  const encoded = utf8Encoder.encode(JSON.stringify(sanitizedPayload))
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
