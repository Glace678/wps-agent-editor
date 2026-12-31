import type { Sheet } from '@fortune-sheet/core'
import { authoredCells } from './excel-cell-data'
import type { XlsxWorkbookMetadata } from './xlsx-defined-names'
import type { XlsxPreservedPartsSnapshot } from './xlsx-preserved-parts'

interface ExportableSheet extends Sheet {
  pageSetup?: unknown
  headerFooter?: unknown
  __waeWorkbookMetadata?: XlsxWorkbookMetadata
}

export const XLSX_EXPORT_TRANSFER_CELL_THRESHOLD = 5_000
export const XLSX_EXPORT_CHUNK_CELL_SIZE = 16_000

const utf8Encoder = new TextEncoder()
const utf8Decoder = new TextDecoder('utf-8')
const COMMA_BYTE = new Uint8Array([0x2c])
const SHEETS_PREFIX_BYTES = utf8Encoder.encode('{"sheets":[')
const SHEETS_CLOSE_BYTES = utf8Encoder.encode(']}')
const METADATA_FIELD_PREFIX_BYTES = utf8Encoder.encode('],"workbookMetadata":')
const CLOSE_OBJECT_BYTE = new Uint8Array([0x7d])
const CELLDATA_ARRAY_CLOSE_BYTES = utf8Encoder.encode(']}')

export type XlsxExportWorkerErrorCode =
  | 'export-failed'
  | 'worker-error'
  | 'worker-timeout'

export interface XlsxExportSerializedPayload {
  sheets: Sheet[]
  workbookMetadata?: XlsxWorkbookMetadata
}

export interface EncodedXlsxExportPayload {
  payloadBuffer: ArrayBuffer
  preservedParts?: XlsxPreservedPartsSnapshot
}

export interface EncodeXlsxExportChunkedOptions {
  chunkCellSize?: number
  yieldToEventLoop?: () => Promise<void>
}

export interface XlsxExportWorkerDirectRequest {
  type: 'export-xlsx'
  requestId: number
  sheets: Sheet[]
  workbookMetadata?: XlsxWorkbookMetadata
  allowDegradedPreservation?: boolean
}

export interface XlsxExportWorkerTransferRequest {
  type: 'export-xlsx'
  requestId: number
  payloadBuffer: ArrayBuffer
  preservedParts?: XlsxPreservedPartsSnapshot
  allowDegradedPreservation?: boolean
}

export type XlsxExportWorkerRequest =
  | XlsxExportWorkerDirectRequest
  | XlsxExportWorkerTransferRequest

export type XlsxExportWorkerResponse =
  | {
      type: 'export-xlsx-result'
      requestId: number
      ok: true
      buffer: ArrayBuffer
    }
  | {
      type: 'export-xlsx-result'
      requestId: number
      ok: false
      error: {
        code: 'export-failed'
        message: string
      }
    }

export function isXlsxExportTransferRequest(
  request: XlsxExportWorkerRequest,
): request is XlsxExportWorkerTransferRequest {
  return 'payloadBuffer' in request && request.payloadBuffer instanceof ArrayBuffer
}

export function isXlsxExportDirectRequest(
  request: XlsxExportWorkerRequest,
): request is XlsxExportWorkerDirectRequest {
  return 'sheets' in request && Array.isArray(request.sheets)
}

export function countSnapshotCells(sheets: readonly Sheet[]): number {
  let total = 0
  for (let index = 0; index < sheets.length; index += 1) {
    const sheet = sheets[index]
    if (Array.isArray(sheet.celldata)) {
      total += sheet.celldata.length
    }
  }
  return total
}

function stripPreservedPartsFromMetadata(
  metadata: XlsxWorkbookMetadata | undefined,
): XlsxWorkbookMetadata | undefined {
  if (!metadata) {
    return undefined
  }
  const hasDefinedNames = Boolean(metadata.definedNames && metadata.definedNames.length > 0)
  const hasImportedSheetNames = metadata.importedSheetNames !== undefined
  if (!hasDefinedNames && !hasImportedSheetNames) {
    return undefined
  }
  const cleaned: XlsxWorkbookMetadata = {}
  if (hasDefinedNames) {
    cleaned.definedNames = metadata.definedNames
  }
  if (hasImportedSheetNames) {
    cleaned.importedSheetNames = metadata.importedSheetNames
  }
  return cleaned
}

function prepareJsonSafeExportPayload(
  sheets: readonly Sheet[],
  workbookMetadata?: XlsxWorkbookMetadata,
): {
  sheets: Sheet[]
  workbookMetadata?: XlsxWorkbookMetadata
  preservedParts?: XlsxPreservedPartsSnapshot
} {
  let preservedParts: XlsxPreservedPartsSnapshot | undefined
  const jsonSafeSheets: Sheet[] = new Array(sheets.length)

  for (let index = 0; index < sheets.length; index += 1) {
    const sheet = sheets[index] as ExportableSheet
    const carrier = sheet.__waeWorkbookMetadata
    if (carrier?.preservedParts !== undefined) {
      if (preservedParts === undefined) {
        preservedParts = carrier.preservedParts
      }
      const cleanedCarrier = stripPreservedPartsFromMetadata(carrier)
      const shallowCopy: ExportableSheet = { ...sheet }
      if (cleanedCarrier !== undefined) {
        shallowCopy.__waeWorkbookMetadata = cleanedCarrier
      } else {
        delete shallowCopy.__waeWorkbookMetadata
      }
      jsonSafeSheets[index] = shallowCopy
    } else {
      jsonSafeSheets[index] = sheet
    }
  }

  if (preservedParts === undefined && workbookMetadata?.preservedParts !== undefined) {
    preservedParts = workbookMetadata.preservedParts
  }

  return {
    sheets: jsonSafeSheets,
    workbookMetadata: stripPreservedPartsFromMetadata(workbookMetadata),
    preservedParts,
  }
}

function toStandaloneArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  if (
    bytes.byteOffset === 0
    && bytes.byteLength === bytes.buffer.byteLength
    && bytes.buffer instanceof ArrayBuffer
  ) {
    return bytes.buffer
  }
  return bytes.slice().buffer
}

function concatUint8Arrays(chunks: readonly Uint8Array[]): ArrayBuffer {
  let totalBytes = 0
  for (let index = 0; index < chunks.length; index += 1) {
    totalBytes += chunks[index].byteLength
  }
  const combined = new Uint8Array(totalBytes)
  let offset = 0
  for (let index = 0; index < chunks.length; index += 1) {
    const chunk = chunks[index]
    combined.set(chunk, offset)
    offset += chunk.byteLength
  }
  return combined.buffer
}

function defaultYieldToEventLoop(): Promise<void> {
  return new Promise<void>((resolve) => {
    setTimeout(resolve, 0)
  })
}

/**
 * Encodes a pruned export snapshot into a standalone UTF-8 JSON ArrayBuffer
 * suitable for zero-copy Transferable handoff to the export worker, while
 * separating binary `preservedParts` so `Uint8Array` payloads are not JSON-corrupted.
 */
export function encodeXlsxExportPayload(
  sheets: readonly Sheet[],
  workbookMetadata?: XlsxWorkbookMetadata,
): EncodedXlsxExportPayload {
  const prepared = prepareJsonSafeExportPayload(sheets, workbookMetadata)
  const payload: XlsxExportSerializedPayload = {
    sheets: prepared.sheets,
  }
  if (prepared.workbookMetadata !== undefined) {
    payload.workbookMetadata = prepared.workbookMetadata
  }
  const encoded = utf8Encoder.encode(JSON.stringify(payload))
  const result: EncodedXlsxExportPayload = {
    payloadBuffer: toStandaloneArrayBuffer(encoded),
  }
  if (prepared.preservedParts !== undefined) {
    result.preservedParts = prepared.preservedParts
  }
  return result
}

/**
 * Encodes a large pruned export snapshot into a standalone UTF-8 JSON ArrayBuffer
 * sheet-by-sheet (and celldata-batch-by-batch for very large sheets), yielding to
 * the event loop between chunks to prevent main-thread Long Tasks.
 *
 * Callers must pass an immutable sparse snapshot extracted synchronously via
 * `extractXlsxExportSnapshot` before awaiting this function.
 */
export async function encodeXlsxExportPayloadChunked(
  sheets: readonly Sheet[],
  workbookMetadata?: XlsxWorkbookMetadata,
  options?: EncodeXlsxExportChunkedOptions,
): Promise<EncodedXlsxExportPayload> {
  const chunkCellSize = Math.max(1, options?.chunkCellSize ?? XLSX_EXPORT_CHUNK_CELL_SIZE)
  const yieldStep = options?.yieldToEventLoop ?? defaultYieldToEventLoop
  const prepared = prepareJsonSafeExportPayload(sheets, workbookMetadata)

  const chunks: Uint8Array[] = [SHEETS_PREFIX_BYTES]
  let encodedChunkCount = 0

  for (let sheetIndex = 0; sheetIndex < prepared.sheets.length; sheetIndex += 1) {
    if (sheetIndex > 0) {
      chunks.push(COMMA_BYTE)
    }
    if (encodedChunkCount > 0) {
      await yieldStep()
    }

    const sheet = prepared.sheets[sheetIndex] as ExportableSheet
    const celldata = sheet.celldata

    if (!Array.isArray(celldata) || celldata.length <= chunkCellSize) {
      chunks.push(utf8Encoder.encode(JSON.stringify(sheet)))
      encodedChunkCount += 1
      continue
    }

    const sheetWithoutCells: ExportableSheet = { ...sheet }
    delete sheetWithoutCells.celldata
    const metaJson = JSON.stringify(sheetWithoutCells)
    const celldataPrefix = metaJson.length <= 2
      ? '{"celldata":['
      : `${metaJson.slice(0, -1)},"celldata":[`
    chunks.push(utf8Encoder.encode(celldataPrefix))

    for (let offset = 0; offset < celldata.length; offset += chunkCellSize) {
      if (offset > 0) {
        chunks.push(COMMA_BYTE)
        await yieldStep()
      }
      const batch = celldata.slice(offset, offset + chunkCellSize)
      const batchJson = JSON.stringify(batch)
      chunks.push(utf8Encoder.encode(batchJson.slice(1, -1)))
      encodedChunkCount += 1
    }

    chunks.push(CELLDATA_ARRAY_CLOSE_BYTES)
  }

  if (prepared.workbookMetadata !== undefined) {
    chunks.push(METADATA_FIELD_PREFIX_BYTES)
    chunks.push(utf8Encoder.encode(JSON.stringify(prepared.workbookMetadata)))
    chunks.push(CLOSE_OBJECT_BYTE)
  } else {
    chunks.push(SHEETS_CLOSE_BYTES)
  }

  if (encodedChunkCount > 1) {
    await yieldStep()
  }

  const result: EncodedXlsxExportPayload = {
    payloadBuffer: concatUint8Arrays(chunks),
  }
  if (prepared.preservedParts !== undefined) {
    result.preservedParts = prepared.preservedParts
  }
  return result
}

/**
 * Decodes a UTF-8 JSON export payload buffer in the export worker and merges
 * any out-of-band binary `preservedParts` back into `workbookMetadata`.
 */
export function decodeXlsxExportPayload(
  buffer: ArrayBuffer,
  preservedParts?: XlsxPreservedPartsSnapshot,
): XlsxExportSerializedPayload {
  const jsonText = utf8Decoder.decode(new Uint8Array(buffer))
  const parsed = JSON.parse(jsonText) as XlsxExportSerializedPayload
  let mergedMetadata = parsed.workbookMetadata
  if (preservedParts !== undefined) {
    mergedMetadata = {
      ...(parsed.workbookMetadata ?? {}),
      preservedParts,
    }
  }
  const result: XlsxExportSerializedPayload = {
    sheets: parsed.sheets,
  }
  if (mergedMetadata !== undefined) {
    result.workbookMetadata = mergedMetadata
  }
  return result
}

/**
 * Extracts a pruned, sparse snapshot of Fortune Sheet workbooks containing only
 * the authored cells and sheet metadata required by `sheetsToXlsxBuffer`.
 * Dense `data` matrices and volatile UI/viewport fields (selection, scroll,
 * visibledatarow, ch_width, etc.) are omitted so worker transfer stays minimal.
 */
export function extractXlsxExportSnapshot(sheets: readonly Sheet[]): Sheet[] {
  const snapshot: Sheet[] = []

  for (let index = 0; index < sheets.length; index += 1) {
    const source: ExportableSheet = sheets[index]
    const pruned: ExportableSheet = {
      name: source.name,
      celldata: authoredCells(source),
    }

    if (source.id !== undefined) {
      pruned.id = source.id
    }
    if (source.order !== undefined) {
      pruned.order = source.order
    }
    if (source.status !== undefined) {
      pruned.status = source.status
    }
    if (source.hide !== undefined) {
      pruned.hide = source.hide
    }
    if (source.row !== undefined) {
      pruned.row = source.row
    }
    if (source.column !== undefined) {
      pruned.column = source.column
    }
    if (source.color !== undefined) {
      pruned.color = source.color
    }
    if (source.showGridLines !== undefined) {
      pruned.showGridLines = source.showGridLines
    }
    if (source.defaultRowHeight !== undefined) {
      pruned.defaultRowHeight = source.defaultRowHeight
    }
    if (source.defaultColWidth !== undefined) {
      pruned.defaultColWidth = source.defaultColWidth
    }
    if (source.config !== undefined) {
      pruned.config = source.config
    }
    if (source.frozen !== undefined) {
      pruned.frozen = source.frozen
    }
    if (source.filter !== undefined) {
      pruned.filter = source.filter
    }
    if (source.filter_select !== undefined) {
      pruned.filter_select = source.filter_select
    }
    if (source.hyperlink !== undefined) {
      pruned.hyperlink = source.hyperlink
    }
    if (source.images !== undefined) {
      pruned.images = source.images
    }
    if (source.dataVerification !== undefined) {
      pruned.dataVerification = source.dataVerification
    }
    if (source.luckysheet_conditionformat_save !== undefined) {
      pruned.luckysheet_conditionformat_save = source.luckysheet_conditionformat_save
    }
    if (source.pageSetup !== undefined) {
      pruned.pageSetup = source.pageSetup
    }
    if (source.headerFooter !== undefined) {
      pruned.headerFooter = source.headerFooter
    }
    if (source.__waeWorkbookMetadata !== undefined) {
      pruned.__waeWorkbookMetadata = source.__waeWorkbookMetadata
    }

    snapshot.push(pruned)
  }

  return snapshot
}
