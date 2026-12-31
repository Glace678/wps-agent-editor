import { sheetsToXlsxBuffer } from './xlsx-convert'
import {
  decodeXlsxExportPayload,
  isXlsxExportTransferRequest,
  type XlsxExportWorkerRequest,
  type XlsxExportWorkerResponse,
} from './xlsx-export-snapshot'

function isExportRequest(value: unknown): value is XlsxExportWorkerRequest {
  if (typeof value !== 'object' || value === null) {
    return false
  }
  const candidate = value as Record<string, unknown>
  if (candidate.type !== 'export-xlsx' || typeof candidate.requestId !== 'number') {
    return false
  }
  if (candidate.payloadBuffer instanceof ArrayBuffer) {
    return true
  }
  return Array.isArray(candidate.sheets)
}

function postWorkerResponse(
  response: XlsxExportWorkerResponse,
  transfer: Transferable[] = [],
): void {
  self.postMessage(response, { transfer })
}

self.addEventListener('message', (event: MessageEvent<unknown>) => {
  if (!isExportRequest(event.data)) {
    return
  }
  const request = event.data

  void (async () => {
    try {
      let sheets = isXlsxExportTransferRequest(request) ? undefined : request.sheets
      let workbookMetadata = isXlsxExportTransferRequest(request)
        ? undefined
        : request.workbookMetadata

      if (isXlsxExportTransferRequest(request)) {
        const decoded = decodeXlsxExportPayload(request.payloadBuffer, request.preservedParts)
        sheets = decoded.sheets
        workbookMetadata = decoded.workbookMetadata
      }

      const options = workbookMetadata || request.allowDegradedPreservation !== undefined
        ? {
            ...(workbookMetadata ? { workbookMetadata } : {}),
            ...(request.allowDegradedPreservation !== undefined
              ? { allowDegradedPreservation: request.allowDegradedPreservation }
              : {}),
          }
        : undefined
      const buffer = await sheetsToXlsxBuffer(sheets ?? [], options)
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
  })()
})
