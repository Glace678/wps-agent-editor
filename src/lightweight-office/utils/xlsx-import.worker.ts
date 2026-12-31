import { fingerprintExcelSheets } from './excel-dirty'
import { xlsxBufferToSheetsWithMetadata } from './xlsx-convert'
import {
  classifyXlsxImportError,
  collectPreservedPartsTransferBuffers,
  countSheetCells,
  encodeXlsxImportPayload,
  stripPreservedPartsFromWorkbookMetadata,
  stripWorkbookMetadataFromSheets,
  type XlsxImportWorkerErrorResponse,
  type XlsxImportWorkerRequest,
  type XlsxImportWorkerResponse,
  type XlsxImportWorkerSuccessResponse,
} from './xlsx-import-protocol'

export interface XlsxImportWorkerScope {
  onmessage: ((event: MessageEvent<XlsxImportWorkerRequest>) => void) | null
  postMessage(message: XlsxImportWorkerResponse, transfer?: Transferable[]): void
}

export async function handleXlsxImportRequest(
  request: XlsxImportWorkerRequest,
  scope: Pick<XlsxImportWorkerScope, 'postMessage'>,
): Promise<void> {
  try {
    const imported = await xlsxBufferToSheetsWithMetadata(request.buffer)
    const provisionalFingerprint = fingerprintExcelSheets(imported.sheets)
    const cellCount = countSheetCells(imported.sheets)
    const preservedParts = imported.workbookMetadata?.preservedParts
    const jsonSafeMetadata = stripPreservedPartsFromWorkbookMetadata(imported.workbookMetadata)
    const sanitizedSheets = stripWorkbookMetadataFromSheets(imported.sheets)
    const payloadBuffer = encodeXlsxImportPayload({
      sheets: sanitizedSheets,
      definedNames: imported.definedNames,
      workbookMetadata: jsonSafeMetadata,
    })
    const transferList: Transferable[] = [payloadBuffer]
    const seenBuffers = new Set<ArrayBuffer>([payloadBuffer])
    for (const backing of collectPreservedPartsTransferBuffers(preservedParts)) {
      if (!seenBuffers.has(backing)) {
        seenBuffers.add(backing)
        transferList.push(backing)
      }
    }
    const response: XlsxImportWorkerSuccessResponse = {
      requestId: request.requestId,
      ok: true,
      payloadBuffer,
      provisionalFingerprint,
      hasUnsupportedCharts: imported.hasUnsupportedCharts,
      unsupportedChartCount: imported.unsupportedChartCount,
      hasUnmodeledParts: imported.hasUnmodeledParts,
      unmodeledPartCount: imported.unmodeledPartCount,
      counts: imported.counts,
      ...(preservedParts ? { preservedParts } : {}),
      cellCount,
    }
    scope.postMessage(response, transferList)
  } catch (error) {
    const response: XlsxImportWorkerErrorResponse = {
      requestId: request.requestId,
      ok: false,
      error: classifyXlsxImportError(error),
    }
    scope.postMessage(response)
  }
}

if (typeof self !== 'undefined') {
  const workerScope = self as unknown as XlsxImportWorkerScope
  workerScope.onmessage = (event: MessageEvent<XlsxImportWorkerRequest>) => {
    void handleXlsxImportRequest(event.data, workerScope)
  }
}
