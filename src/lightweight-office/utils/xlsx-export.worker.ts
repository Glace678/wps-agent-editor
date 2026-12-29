import { sheetsToXlsxBuffer } from './xlsx-convert'
import type {
  XlsxExportWorkerRequest,
  XlsxExportWorkerResponse,
} from './xlsx-export-snapshot'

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
      const options = request.workbookMetadata || request.allowDegradedPreservation !== undefined
        ? {
            ...(request.workbookMetadata ? { workbookMetadata: request.workbookMetadata } : {}),
            ...(request.allowDegradedPreservation !== undefined
              ? { allowDegradedPreservation: request.allowDegradedPreservation }
              : {}),
          }
        : undefined
      const buffer = await sheetsToXlsxBuffer(request.sheets, options)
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
