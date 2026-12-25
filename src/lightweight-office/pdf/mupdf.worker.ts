import type { PdfOpenResult, PdfWorkerMemoryTelemetry, PdfWorkerRequest, PdfWorkerResponse } from './mupdf-protocol'
import { destroyObject } from './worker/handles'
import { PdfWorkerError, emptyStore, getShrinkStoreCalls, getWasmMemoryBytes, initializeMuPdf, mupdf, requireAuthenticated, trimStore, type OpenDocumentState, type WorkerResult } from './mupdf-engine'
import { mutationResult, mutationTransfer, openResult } from './mupdf-annotations'
import { extractText, renderPage, saveDocument, textLayerForPage } from './mupdf-content'
import { createImageAnnotation, deleteAnnotation, deletePageImage, replaceBodyText, updateAnnotationGeometry, upsertTextAnnotation, withOperation } from './mupdf-edits'

let current: OpenDocumentState | null = null

const pendingQueue: PdfWorkerRequest[] = []
let draining = false

function isBarrierRequest(request: PdfWorkerRequest): boolean {
  return request.type !== 'render'
    && request.type !== 'loadTextLayer'
    && request.type !== 'extractText'
    && request.type !== 'warmup'
}

function readRequestPriority(request: PdfWorkerRequest): number {
  if (request.type === 'render') return request.priority === 'low' ? 2 : 0
  if (request.type === 'loadTextLayer') return request.priority === 'low' ? 3 : 1
  if (request.type === 'extractText') return 4
  return 5
}

const isDedicatedBrowserWorker = typeof self !== 'undefined'
  && typeof window === 'undefined'
  && typeof process === 'undefined'

let yieldChannel: MessageChannel | null = null
let pendingYieldCallback: (() => void) | null = null

function scheduleMacrotask(callback: () => void): void {
  if (isDedicatedBrowserWorker && typeof MessageChannel !== 'undefined') {
    if (!yieldChannel) {
      yieldChannel = new MessageChannel()
      yieldChannel.port1.onmessage = () => {
        const next = pendingYieldCallback
        pendingYieldCallback = null
        next?.()
      }
    }
    pendingYieldCallback = callback
    yieldChannel.port2.postMessage(null)
    return
  }
  setTimeout(callback, 0)
}

const RENDER_BURST_PIXEL_THRESHOLD = 12_000_000
const RENDER_BURST_COUNT_THRESHOLD = 8
let renderedPixelsSinceTrim = 0
let renderCountSinceTrim = 0

function collectWorkerTelemetry(): PdfWorkerMemoryTelemetry {
  const wasmMemoryBytes = getWasmMemoryBytes()
  return {
    ...(wasmMemoryBytes !== null ? { wasmMemoryBytes } : {}),
    shrinkStoreCalls: getShrinkStoreCalls(),
  }
}

function disposeCurrent(): void {
  renderedPixelsSinceTrim = 0
  renderCountSinceTrim = 0
  if (!current) return
  for (const font of current.fonts.values()) destroyObject(font)
  destroyObject(current.document)
  current = null
  try {
    emptyStore()
  } catch (error) {
    console.warn('Could not clear the shared MuPDF store', error)
  }
}

function requireDocument(documentId: string): OpenDocumentState {
  if (!current || current.documentId !== documentId) {
    throw new PdfWorkerError('stale-document', 'The PDF request belongs to a closed document')
  }
  return current
}

async function handleRequest(request: PdfWorkerRequest): Promise<WorkerResult> {
  if (request.type === 'close' && !current) {
    return { result: { closed: true } }
  }
  await initializeMuPdf()
  if (request.type === 'warmup') {
    return { result: { ready: true } }
  }
  if (request.type === 'open') {
    // Construct the new document BEFORE disposing the current one: if opening
    // fails we must not have already destroyed the (possibly dirty) previous doc.
    let document: InstanceType<typeof mupdf.PDFDocument>
    try {
      document = new mupdf.PDFDocument(request.data)
    } catch (error) {
      throw new PdfWorkerError(
        'invalid-pdf',
        error instanceof Error ? error.message : 'Could not open the PDF',
      )
    }
    // Construct *and inspect* the replacement before changing the active state.
    // A later page/metadata error must not close an otherwise valid, dirty document.
    try {
      const needsPassword = document.needsPassword()
      const encryption = needsPassword ? undefined : document.getMetaData(mupdf.Document.META_ENCRYPTION)?.trim().toLowerCase()
      const next: OpenDocumentState = {
        documentId: request.documentId,
        document,
        encrypted: needsPassword || Boolean(encryption && encryption !== 'none'),
        authenticated: !needsPassword,
        journalEnabled: false,
        fonts: new Map(),
        fontDescriptors: new Map(),
      }
      const result: PdfOpenResult = needsPassword ? {
        needsPassword: true,
        encrypted: true,
        canAnnotate: false,
        hasSignatures: false,
        pages: [],
        annotations: [],
        canUndo: false,
        canRedo: false,
        dirty: false,
      } : openResult(next)
      disposeCurrent()
      current = next
      return { result, transfer: mutationTransfer(result) }
    } catch (error) {
      destroyObject(document)
      throw error
    }
  }

  if (request.type === 'close') {
    // Idempotent close (behavior change, wps_09 A-5): closing an already
    // closed or stale document returns { closed: true } instead of throwing
    // stale-document, so a duplicated close (unmount + tab switch) cannot
    // surface a spurious error. Registered here as the externally observable
    // protocol change; no renderer path relies on the stale throw.
    if (current && current.documentId === request.documentId) disposeCurrent()
    return { result: { closed: true } }
  }

  const state = requireDocument(request.documentId)
  if (request.type === 'authenticate') {
    if (state.authenticated) {
      const document = openResult(state)
      return { result: { authenticated: true, document }, transfer: mutationTransfer(document) }
    }
    if (state.document.authenticatePassword(request.password) <= 0) {
      return { result: { authenticated: false } }
    }
    // MuPDF's needsPassword() remains true for an encrypted file after a
    // successful unlock. Retain that authorization only on this document.
    state.authenticated = true
    const document = openResult(state)
    return { result: { authenticated: true, document }, transfer: mutationTransfer(document) }
  }

  requireAuthenticated(state)
  if (request.type === 'render') {
    const result = renderPage(
      state,
      request.pageIndex,
      request.targetWidth,
      request.rotation,
    )
    renderedPixelsSinceTrim += result.width * result.height
    renderCountSinceTrim += 1
    if (
      renderedPixelsSinceTrim >= RENDER_BURST_PIXEL_THRESHOLD
      || renderCountSinceTrim >= RENDER_BURST_COUNT_THRESHOLD
    ) {
      trimStore(10)
      renderedPixelsSinceTrim = 0
      renderCountSinceTrim = 0
    }
    return { result, transfer: [result.png] }
  }
  if (request.type === 'extractText') {
    return {
      result: extractText(state, {
        startPage: request.startPage,
        endPage: request.endPage,
        search: request.search,
      }),
    }
  }
  if (request.type === 'loadTextLayer') {
    if (
      !Number.isInteger(request.pageIndex)
      || request.pageIndex < 0
      || request.pageIndex >= state.document.countPages()
    ) {
      throw new PdfWorkerError('invalid-page', 'The requested PDF page is out of range')
    }
    return { result: textLayerForPage(state, request.pageIndex) }
  }
  if (request.type === 'upsertText') {
    withOperation(state, 'Edit PDF text', () => {
      upsertTextAnnotation(state, request.annotation, request.fontData, request.auxFonts)
    })
    const result = mutationResult(state)
    return {
      result,
      transfer: mutationTransfer(result),
    }
  }
  if (request.type === 'replaceBodyText') {
    withOperation(state, 'Edit PDF text', () => {
      replaceBodyText(
        state,
        request.pageIndex,
        request.redactionRect,
        request.annotation,
        request.fontData,
        request.redactionRects,
        request.auxFonts,
      )
    })
    const result = mutationResult(state)
    return {
      result,
      transfer: mutationTransfer(result),
    }
  }
  if (request.type === 'createImage') {
    withOperation(state, 'Insert PDF image', () => {
      createImageAnnotation(state, request.annotation, request.imageData)
    })
    const result = mutationResult(state)
    return {
      result,
      transfer: mutationTransfer(result),
    }
  }
  if (request.type === 'updateGeometry') {
    withOperation(state, 'Move or resize PDF annotation', () => {
      updateAnnotationGeometry(state, request.annotation)
    })
    const result = mutationResult(state)
    return {
      result,
      transfer: mutationTransfer(result),
    }
  }
  if (request.type === 'deleteAnnotation') {
    withOperation(state, 'Delete PDF annotation', () => {
      deleteAnnotation(state, request.annotationId)
    })
    const result = mutationResult(state)
    return {
      result,
      transfer: mutationTransfer(result),
    }
  }
  if (request.type === 'deletePageImage') {
    withOperation(state, 'Delete PDF image', () => {
      deletePageImage(state, request.pageIndex, request.rect)
    })
    const result = mutationResult(state)
    return {
      result,
      transfer: mutationTransfer(result),
    }
  }
  if (request.type === 'undo' || request.type === 'redo') {
    if (!state.journalEnabled) throw new PdfWorkerError('editing-unavailable', 'PDF editing is unavailable')
    if (request.type === 'undo' && state.document.canUndo()) state.document.undo()
    if (request.type === 'redo' && state.document.canRedo()) state.document.redo()
    const result = mutationResult(state)
    return {
      result,
      transfer: mutationTransfer(result),
    }
  }
  if (request.type === 'save') {
    const result = saveDocument(state)
    return { result, transfer: [result.data] }
  }

  throw new PdfWorkerError('unsupported-request', 'Unsupported PDF worker request')
}

function postResponse(response: PdfWorkerResponse, transfer: Transferable[] = []): void {
  self.postMessage(response, { transfer })
}

function postError(request: PdfWorkerRequest, code: string, message: string): void {
  postResponse({
    requestId: request.requestId,
    documentId: request.documentId,
    ok: false,
    error: { code, message },
  })
}

function dequeueNextRequest(): PdfWorkerRequest | undefined {
  if (pendingQueue.length === 0) return undefined
  // Mutations, open/close, authenticate, and save act as strict FIFO barriers:
  // read-only requests before the first barrier may be prioritized, while no
  // request may overtake a barrier.
  const firstBarrier = pendingQueue.findIndex(isBarrierRequest)
  if (firstBarrier === 0) return pendingQueue.shift()
  const readWindowEnd = firstBarrier === -1 ? pendingQueue.length : firstBarrier
  let bestIndex = 0
  let bestPriority = readRequestPriority(pendingQueue[0])
  for (let i = 1; i < readWindowEnd; i += 1) {
    const prio = readRequestPriority(pendingQueue[i])
    if (prio < bestPriority) {
      bestPriority = prio
      bestIndex = i
      if (bestPriority === 0) break
    }
  }
  return pendingQueue.splice(bestIndex, 1)[0]
}

async function runNextStep(): Promise<void> {
  const request = dequeueNextRequest()
  if (!request) {
    draining = false
    return
  }
  try {
    const response = await handleRequest(request)
    const includeTelemetry = request.type !== 'close' && request.type !== 'warmup'
    postResponse({
      requestId: request.requestId,
      documentId: request.documentId,
      ok: true,
      result: response.result,
      ...(includeTelemetry ? { telemetry: collectWorkerTelemetry() } : {}),
    }, response.transfer)
  } catch (error) {
    postError(
      request,
      error instanceof PdfWorkerError ? error.code : 'pdf-worker-error',
      error instanceof Error ? error.message : String(error),
    )
  }
  if (pendingQueue.length > 0) {
    // Cooperative macrotask yield so newly arrived high-priority renders,
    // zoom supersessions, or edits are ingested before starting the next op.
    scheduleMacrotask(() => { void runNextStep() })
  } else {
    draining = false
  }
}

self.addEventListener('message', (event: MessageEvent<PdfWorkerRequest>) => {
  const request = event.data
  if (request.type === 'render') {
    for (let i = pendingQueue.length - 1; i >= 0; i -= 1) {
      const existing = pendingQueue[i]
      if (existing.type !== 'render' || existing.documentId !== request.documentId) continue
      const staleEpoch = request.epoch !== undefined
        && existing.epoch !== undefined
        && existing.epoch < request.epoch
      if (existing.pageIndex === request.pageIndex || staleEpoch) {
        pendingQueue.splice(i, 1)
        postError(existing, 'render-superseded', 'Superseded by a newer render request')
      }
    }
  } else if (request.type === 'close') {
    for (let i = pendingQueue.length - 1; i >= 0; i -= 1) {
      const existing = pendingQueue[i]
      if (existing.documentId === request.documentId && !isBarrierRequest(existing)) {
        pendingQueue.splice(i, 1)
        postError(existing, 'stale-document', 'The PDF request belongs to a closed document')
      }
    }
  }
  pendingQueue.push(request)
  if (!draining) {
    draining = true
    void Promise.resolve().then(() => runNextStep())
  }
})
