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

export const XLSX_IMPORT_CHUNK_MAX_ROWS = 500
export const XLSX_IMPORT_CHUNK_MAX_CELLS = 2000

const DEFAULT_DECODE_SLICE_BUDGET_MS = 8

export interface XlsxImportCellChunkDescriptor {
  sheetIndex: number
  buffer: ArrayBuffer
}

export interface XlsxImportChunkedPayload {
  metaBuffer: ArrayBuffer
  cellChunks: XlsxImportCellChunkDescriptor[]
  totalBytes: number
}

export interface DecodeXlsxImportChunkedPayloadOptions {
  signal?: AbortSignal
  sliceBudgetMs?: number
  yieldToMain?: () => Promise<void>
}

export interface XlsxImportWorkerSuccessResponse {
  requestId: number
  ok: true
  payloadBuffer?: ArrayBuffer
  chunkedPayload?: XlsxImportChunkedPayload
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

function encodeJsonToArrayBuffer(value: unknown): ArrayBuffer {
  const encoded = utf8Encoder.encode(JSON.stringify(value))
  if (
    encoded.byteOffset === 0
    && encoded.byteLength === encoded.buffer.byteLength
    && encoded.buffer instanceof ArrayBuffer
  ) {
    return encoded.buffer
  }
  return encoded.slice().buffer
}

function createDecodeAbortError(): Error {
  const error = new Error('XLSX import cancelled')
  error.name = 'AbortError'
  return error
}

export function isXlsxImportAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === 'AbortError'
}

function defaultYieldToMain(): Promise<void> {
  return new Promise<void>((resolve) => {
    setTimeout(resolve, 0)
  })
}

function getMonotonicNowMs(): number {
  if (typeof performance !== 'undefined' && typeof performance.now === 'function') {
    return performance.now()
  }
  return Date.now()
}

export function encodeXlsxImportPayload(payload: XlsxImportSerializedPayload): ArrayBuffer {
  return encodeJsonToArrayBuffer(payload)
}

export function decodeXlsxImportPayload(buffer: ArrayBuffer): XlsxImportSerializedPayload {
  const jsonText = utf8Decoder.decode(new Uint8Array(buffer))
  const parsed = JSON.parse(jsonText) as XlsxImportSerializedPayload
  if (parsed.workbookMetadata) {
    attachWorkbookMetadataToSheets(parsed.sheets, parsed.workbookMetadata)
  }
  return parsed
}

export function encodeXlsxImportChunkedPayload(
  payload: XlsxImportSerializedPayload,
): XlsxImportChunkedPayload {
  const sheetShells: Sheet[] = []
  const cellChunks: XlsxImportCellChunkDescriptor[] = []
  let totalBytes = 0

  for (let sheetIndex = 0; sheetIndex < payload.sheets.length; sheetIndex += 1) {
    const sheet = payload.sheets[sheetIndex]
    if (!Array.isArray(sheet.celldata)) {
      sheetShells.push(sheet)
      continue
    }

    const { celldata, ...sheetRest } = sheet
    sheetShells.push({
      ...sheetRest,
      celldata: [],
    })

    if (celldata.length === 0) {
      continue
    }

    let currentChunk: NonNullable<Sheet['celldata']> = []
    let chunkMinRow = -1
    let chunkMaxRow = -1

    const flushCurrentChunk = (): void => {
      if (currentChunk.length === 0) {
        return
      }
      const buffer = encodeJsonToArrayBuffer(currentChunk)
      cellChunks.push({ sheetIndex, buffer })
      totalBytes += buffer.byteLength
      currentChunk = []
      chunkMinRow = -1
      chunkMaxRow = -1
    }

    for (let i = 0; i < celldata.length; i += 1) {
      const cell = celldata[i]
      const row = typeof cell?.r === 'number' && Number.isFinite(cell.r) ? cell.r : -1
      if (currentChunk.length > 0) {
        const nextMinRow = row >= 0
          ? (chunkMinRow < 0 ? row : Math.min(chunkMinRow, row))
          : chunkMinRow
        const nextMaxRow = row >= 0
          ? (chunkMaxRow < 0 ? row : Math.max(chunkMaxRow, row))
          : chunkMaxRow
        const exceedsCellLimit = currentChunk.length >= XLSX_IMPORT_CHUNK_MAX_CELLS
        const exceedsRowSpan = nextMinRow >= 0 && nextMaxRow - nextMinRow >= XLSX_IMPORT_CHUNK_MAX_ROWS
        if (exceedsCellLimit || exceedsRowSpan) {
          flushCurrentChunk()
        }
      }
      currentChunk.push(cell)
      if (row >= 0) {
        if (chunkMinRow < 0 || row < chunkMinRow) {
          chunkMinRow = row
        }
        if (chunkMaxRow < 0 || row > chunkMaxRow) {
          chunkMaxRow = row
        }
      }
    }

    flushCurrentChunk()
  }

  const metaPayload: XlsxImportSerializedPayload = {
    sheets: sheetShells,
    ...(payload.definedNames !== undefined ? { definedNames: payload.definedNames } : {}),
    ...(payload.workbookMetadata !== undefined
      ? { workbookMetadata: payload.workbookMetadata }
      : {}),
  }
  const metaBuffer = encodeJsonToArrayBuffer(metaPayload)
  totalBytes += metaBuffer.byteLength

  return {
    metaBuffer,
    cellChunks,
    totalBytes,
  }
}

export async function decodeXlsxImportChunkedPayloadAsync(
  payload: XlsxImportChunkedPayload,
  options?: DecodeXlsxImportChunkedPayloadOptions,
): Promise<XlsxImportSerializedPayload> {
  const signal = options?.signal
  if (signal?.aborted) {
    throw createDecodeAbortError()
  }

  const sliceBudgetMs = options?.sliceBudgetMs ?? DEFAULT_DECODE_SLICE_BUDGET_MS
  const yieldToMain = options?.yieldToMain ?? defaultYieldToMain

  let sliceStartedAt = getMonotonicNowMs()
  const metaText = utf8Decoder.decode(new Uint8Array(payload.metaBuffer))
  const parsed = JSON.parse(metaText) as XlsxImportSerializedPayload

  for (let i = 0; i < payload.cellChunks.length; i += 1) {
    if (signal?.aborted) {
      throw createDecodeAbortError()
    }
    const chunk = payload.cellChunks[i]
    const targetSheet = parsed.sheets[chunk.sheetIndex]
    if (targetSheet) {
      if (!Array.isArray(targetSheet.celldata)) {
        targetSheet.celldata = []
      }
      const chunkText = utf8Decoder.decode(new Uint8Array(chunk.buffer))
      const chunkCells = JSON.parse(chunkText) as NonNullable<Sheet['celldata']>
      const targetCells = targetSheet.celldata
      for (let j = 0; j < chunkCells.length; j += 1) {
        targetCells.push(chunkCells[j])
      }
    }

    const hasMoreChunks = i + 1 < payload.cellChunks.length
    if (hasMoreChunks && getMonotonicNowMs() - sliceStartedAt >= sliceBudgetMs) {
      await yieldToMain()
      if (signal?.aborted) {
        throw createDecodeAbortError()
      }
      sliceStartedAt = getMonotonicNowMs()
    }
  }

  if (signal?.aborted) {
    throw createDecodeAbortError()
  }

  if (parsed.workbookMetadata) {
    attachWorkbookMetadataToSheets(parsed.sheets, parsed.workbookMetadata)
  }
  return parsed
}

export function isXlsxImportChunkedPayload(value: unknown): value is XlsxImportChunkedPayload {
  if (typeof value !== 'object' || value === null) {
    return false
  }
  const record = value as Record<string, unknown>
  if (
    !(record.metaBuffer instanceof ArrayBuffer)
    || !Array.isArray(record.cellChunks)
    || typeof record.totalBytes !== 'number'
    || !Number.isFinite(record.totalBytes)
    || record.totalBytes < 0
  ) {
    return false
  }
  for (let i = 0; i < record.cellChunks.length; i += 1) {
    const item = record.cellChunks[i]
    if (typeof item !== 'object' || item === null) {
      return false
    }
    const itemRecord = item as Record<string, unknown>
    if (
      typeof itemRecord.sheetIndex !== 'number'
      || !Number.isInteger(itemRecord.sheetIndex)
      || itemRecord.sheetIndex < 0
      || !(itemRecord.buffer instanceof ArrayBuffer)
    ) {
      return false
    }
  }
  return true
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
    const hasLegacyBuffer = record.payloadBuffer instanceof ArrayBuffer
    const hasChunkedPayload = isXlsxImportChunkedPayload(record.chunkedPayload)
    if (record.payloadBuffer !== undefined && !hasLegacyBuffer) {
      return false
    }
    if (record.chunkedPayload !== undefined && !hasChunkedPayload) {
      return false
    }
    return (
      (hasLegacyBuffer || hasChunkedPayload)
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
