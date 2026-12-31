import { fingerprintExcelSheets } from './excel-dirty'
import {
  sheetsToXlsxBuffer,
  xlsxBufferToSheetsWithMetadata,
} from './xlsx-convert'
import type { XlsxWorkbookMetadata } from './xlsx-defined-names'
import type {
  XlsxExportWorkerRequest,
  XlsxExportWorkerResponse,
} from './xlsx-export-snapshot'
import {
  classifyXlsxImportError,
  countSheetCells,
  encodeXlsxImportPayload,
  type XlsxImportWorkerErrorResponse,
  type XlsxImportWorkerRequest,
  type XlsxImportWorkerResponse,
  type XlsxImportWorkerSuccessResponse,
} from './xlsx-import-protocol'

type XlsxWorkerResponse = XlsxImportWorkerResponse | XlsxExportWorkerResponse

function isImportRequest(value: unknown): value is XlsxImportWorkerRequest {
  if (typeof value !== 'object' || value === null) {
    return false
  }
  const candidate = value as Partial<XlsxImportWorkerRequest>
  return candidate.type === 'import-xlsx'
    && typeof candidate.requestId === 'number'
    && candidate.buffer instanceof ArrayBuffer
}

function isExportRequest(value: unknown): value is XlsxExportWorkerRequest {
  if (typeof value !== 'object' || value === null) {
    return false
  }
  const candidate = value as Partial<XlsxExportWorkerRequest>
  return candidate.type === 'export-xlsx'
    && typeof candidate.requestId === 'number'
    && Array.isArray(candidate.sheets)
}

function postWorkerResponse(
  response: XlsxWorkerResponse,
  transfer: Transferable[] = [],
): void {
  self.postMessage(response, { transfer })
}

function extractJsonSafeMetadata(
  workbookMetadata?: XlsxWorkbookMetadata,
): XlsxWorkbookMetadata | undefined {
  if (!workbookMetadata) {
    return undefined
  }
  const jsonSafe: XlsxWorkbookMetadata = {}
  let hasField = false
  if (workbookMetadata.definedNames && workbookMetadata.definedNames.length > 0) {
    jsonSafe.definedNames = workbookMetadata.definedNames
    hasField = true
  }
  if (workbookMetadata.importedSheetNames) {
    jsonSafe.importedSheetNames = workbookMetadata.importedSheetNames
    hasField = true
  }
  return hasField ? jsonSafe : undefined
}

async function handleImportRequest(request: XlsxImportWorkerRequest): Promise<void> {
  try {
    const imported = await xlsxBufferToSheetsWithMetadata(request.buffer)
    const provisionalFingerprint = fingerprintExcelSheets(imported.sheets)
    const cellCount = countSheetCells(imported.sheets)
    const preservedParts = imported.workbookMetadata?.preservedParts
    const jsonSafeMetadata = extractJsonSafeMetadata(imported.workbookMetadata)
    const payloadBuffer = encodeXlsxImportPayload({
      sheets: imported.sheets,
      definedNames: imported.definedNames,
      workbookMetadata: jsonSafeMetadata,
    })
    const response: XlsxImportWorkerSuccessResponse = {
      type: 'import-xlsx-result',
      requestId: request.requestId,
      ok: true,
      payloadBuffer,
      provisionalFingerprint,
      hasUnsupportedCharts: imported.hasUnsupportedCharts,
      unsupportedChartCount: imported.unsupportedChartCount,
      hasUnmodeledParts: imported.hasUnmodeledParts,
      unmodeledPartCount: imported.unmodeledPartCount,
      counts: imported.counts,
      cellCount,
    }
    if (preservedParts) {
      response.preservedParts = preservedParts
    }
    postWorkerResponse(response, [payloadBuffer])
  } catch (error) {
    const response: XlsxImportWorkerErrorResponse = {
      type: 'import-xlsx-result',
      requestId: request.requestId,
      ok: false,
      error: classifyXlsxImportError(error),
    }
    postWorkerResponse(response)
  }
}

async function handleExportRequest(request: XlsxExportWorkerRequest): Promise<void> {
  try {
    const exportOptions: {
      workbookMetadata?: XlsxWorkbookMetadata
      allowDegradedPreservation?: boolean
    } = {}
    let hasOptions = false
    if (request.workbookMetadata) {
      exportOptions.workbookMetadata = request.workbookMetadata
      hasOptions = true
    }
    if (request.allowDegradedPreservation !== undefined) {
      exportOptions.allowDegradedPreservation = request.allowDegradedPreservation
      hasOptions = true
    }
    const buffer = await sheetsToXlsxBuffer(
      request.sheets,
      hasOptions ? exportOptions : undefined,
    )
    postWorkerResponse(
      {
        type: 'export-xlsx-result',
        requestId: request.requestId,
        ok: true,
        buffer,
      },
      [buffer],
    )
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    postWorkerResponse({
      type: 'export-xlsx-result',
      requestId: request.requestId,
      ok: false,
      error: {
        code: 'export-failed',
        message,
      },
    })
  }
}

self.addEventListener('message', (event: MessageEvent<unknown>) => {
  if (isImportRequest(event.data)) {
    void handleImportRequest(event.data)
    return
  }
  if (isExportRequest(event.data)) {
    void handleExportRequest(event.data)
  }
})
