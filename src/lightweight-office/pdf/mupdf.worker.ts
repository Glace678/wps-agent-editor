import type { PdfOpenResult, PdfWorkerRequest, PdfWorkerResponse } from './mupdf-protocol'
import { destroyObject } from './worker/handles'
import { PdfWorkerError, emptyStore, initializeMuPdf, mupdf, requireAuthenticated, type OpenDocumentState, type WorkerResult } from './mupdf-engine'
import { mutationResult, mutationTransfer, openResult } from './mupdf-annotations'
import { extractText, renderPage, saveDocument, textLayerForPage } from './mupdf-content'
import { createImageAnnotation, deleteAnnotation, deletePageImage, replaceBodyText, updateAnnotationGeometry, updateImageAnnotation, upsertTextAnnotation, withOperation } from './mupdf-edits'

let current: OpenDocumentState | null = null

let requestQueue = Promise.resolve()

function disposeCurrent(): void {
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
  await initializeMuPdf()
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
      return { result }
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
    if (state.authenticated) return { result: { authenticated: true, document: openResult(state) } }
    if (state.document.authenticatePassword(request.password) <= 0) {
      return { result: { authenticated: false } }
    }
    // MuPDF's needsPassword() remains true for an encrypted file after a
    // successful unlock. Retain that authorization only on this document.
    state.authenticated = true
    return { result: { authenticated: true, document: openResult(state) } }
  }

  requireAuthenticated(state)
  if (request.type === 'render') {
    const result = renderPage(
      state,
      request.pageIndex,
      request.targetWidth,
      request.rotation,
    )
    return { result, transfer: [result.png] }
  }
  if (request.type === 'extractText') return { result: extractText(state) }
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
      upsertTextAnnotation(state, request.annotation, request.fontData)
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
  if (request.type === 'updateImage') {
    withOperation(state, 'Move or resize PDF image', () => {
      updateImageAnnotation(state, request.annotation)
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

self.addEventListener('message', (event: MessageEvent<PdfWorkerRequest>) => {
  const request = event.data
  requestQueue = requestQueue.then(async () => {
    try {
      const response = await handleRequest(request)
      postResponse({
        requestId: request.requestId,
        documentId: request.documentId,
        ok: true,
        result: response.result,
      }, response.transfer)
    } catch (error) {
      postResponse({
        requestId: request.requestId,
        documentId: request.documentId,
        ok: false,
        error: {
          code: error instanceof PdfWorkerError ? error.code : 'pdf-worker-error',
          message: error instanceof Error ? error.message : String(error),
        },
      })
    }
  })
})
