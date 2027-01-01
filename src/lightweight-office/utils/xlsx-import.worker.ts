import { fingerprintExcelSheets } from './excel-dirty'
import { xlsxBufferToSheetsWithMetadata } from './xlsx-convert'
import {
  classifyXlsxImportError,
  countSheetCells,
  encodeXlsxImportChunkedPayload,
  type XlsxImportWorkerErrorResponse,
  type XlsxImportWorkerRequest,
  type XlsxImportWorkerResponse,
  type XlsxImportWorkerSuccessResponse,
} from './xlsx-import-protocol'

interface XlsxImportWorkerScope {
  onmessage: ((event: MessageEvent<XlsxImportWorkerRequest>) => void) | null
  postMessage(message: XlsxImportWorkerResponse, transfer?: Transferable[]): void
}

const workerScope = self as unknown as XlsxImportWorkerScope

async function handleImportRequest(request: XlsxImportWorkerRequest): Promise<void> {
  try {
    const imported = await xlsxBufferToSheetsWithMetadata(request.buffer)
    const provisionalFingerprint = fingerprintExcelSheets(imported.sheets)
    const cellCount = countSheetCells(imported.sheets)
    const preservedParts = imported.workbookMetadata?.preservedParts
    const jsonSafeMetadata = imported.workbookMetadata
      ? {
          ...(imported.workbookMetadata.definedNames?.length
            ? { definedNames: imported.workbookMetadata.definedNames }
            : {}),
          ...(imported.workbookMetadata.importedSheetNames
            ? { importedSheetNames: imported.workbookMetadata.importedSheetNames }
            : {}),
        }
      : undefined
    const chunkedPayload = encodeXlsxImportChunkedPayload({
      sheets: imported.sheets,
      definedNames: imported.definedNames,
      workbookMetadata: jsonSafeMetadata && Object.keys(jsonSafeMetadata).length > 0
        ? jsonSafeMetadata
        : undefined,
    })
    const response: XlsxImportWorkerSuccessResponse = {
      requestId: request.requestId,
      ok: true,
      chunkedPayload,
      provisionalFingerprint,
      hasUnsupportedCharts: imported.hasUnsupportedCharts,
      unsupportedChartCount: imported.unsupportedChartCount,
      hasUnmodeledParts: imported.hasUnmodeledParts,
      unmodeledPartCount: imported.unmodeledPartCount,
      counts: imported.counts,
      ...(preservedParts ? { preservedParts } : {}),
      cellCount,
    }
    const transferList: Transferable[] = [chunkedPayload.metaBuffer]
    for (let i = 0; i < chunkedPayload.cellChunks.length; i += 1) {
      transferList.push(chunkedPayload.cellChunks[i].buffer)
    }
    workerScope.postMessage(response, transferList)
  } catch (error) {
    const response: XlsxImportWorkerErrorResponse = {
      requestId: request.requestId,
      ok: false,
      error: classifyXlsxImportError(error),
    }
    workerScope.postMessage(response)
  }
}

workerScope.onmessage = (event: MessageEvent<XlsxImportWorkerRequest>) => {
  void handleImportRequest(event.data)
}
