import { sheetsToXlsxBuffer, xlsxBufferToSheetsWithMetadata } from './xlsx-convert'
import {
  isXlsxWorkerRequest,
  serializeXlsxWorkerError,
  type XlsxWorkerRequest,
  type XlsxWorkerResponse,
} from './xlsx-worker-protocol'

interface DedicatedWorkerScopeLike {
  addEventListener(type: 'message', listener: (event: MessageEvent<unknown>) => void): void
  postMessage(message: XlsxWorkerResponse, transfer?: Transferable[]): void
}

const workerScope = self as unknown as DedicatedWorkerScopeLike

const pendingQueue: XlsxWorkerRequest[] = []
let draining = false

async function processRequest(request: XlsxWorkerRequest): Promise<void> {
  try {
    if (request.type === 'importXlsx') {
      const result = await xlsxBufferToSheetsWithMetadata(request.buffer)
      workerScope.postMessage({
        requestId: request.requestId,
        ok: true,
        type: 'importXlsx',
        result,
      })
      return
    }
    const result = await sheetsToXlsxBuffer(request.sheets, request.options)
    workerScope.postMessage(
      {
        requestId: request.requestId,
        ok: true,
        type: 'exportXlsx',
        result,
      },
      [result],
    )
  } catch (error) {
    workerScope.postMessage({
      requestId: request.requestId,
      ok: false,
      error: serializeXlsxWorkerError(error),
    })
  }
}

async function drainQueue(): Promise<void> {
  if (draining) {
    return
  }
  draining = true
  try {
    while (pendingQueue.length > 0) {
      const next = pendingQueue.shift()
      if (!next) {
        continue
      }
      await processRequest(next)
    }
  } finally {
    draining = false
  }
}

workerScope.addEventListener('message', (event: MessageEvent<unknown>) => {
  if (!isXlsxWorkerRequest(event.data)) {
    return
  }
  pendingQueue.push(event.data)
  void drainQueue()
})
