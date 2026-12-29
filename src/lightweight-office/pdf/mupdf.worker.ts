import { resolvePdfRenderScope, type PdfOpenResult, type PdfRenderScope, type PdfSearchMatch, type PdfSearchTextResult, type PdfWorkerMemoryTelemetry, type PdfWorkerRequest, type PdfWorkerResponse } from './mupdf-protocol'
import { destroyObject } from './worker/handles'
import { PdfFontLruCache } from './worker/font-cache'
import { PdfWorkerError, emptyStore, getShrinkStoreCalls, getWasmMemoryBytes, initializeMuPdf, mupdf, requireAuthenticated, trimStore, type CachedMuPdfFont, type OpenDocumentState, type WorkerResult } from './mupdf-engine'
import { canRedoJournal, getJournalStepCount, journalState, markDocumentSaved, mutationResult, mutationTransfer, openResult, renderStampPreview } from './mupdf-annotations'
import { SEARCH_TEXT_CHUNK_PAGES, extractPages, extractPagesFromBuffer, extractText, loadOutline, loadPageLinks, normalizeSearchMaxHits, optimizeSavedPdfBuffer, renderPage, saveDocument, searchDocumentTextChunk, textLayerForPage } from './mupdf-content'
import { batchReplaceText, beginJournalBatch, createImageAnnotation, createMarkupAnnotation, deleteAnnotation, deletePageImage, deletePages, endJournalBatch, insertBlankPage, mergePdf, reorderPages, replaceBodyText, replaceImageAnnotation, replacePageImage, rotatePages, undoJournalOperation, updateAnnotationGeometry, updateReviewAnnotation, upsertTextAnnotation, withOperation, type PdfWritePermission } from './mupdf-edits'

type SearchTextRequest = Extract<PdfWorkerRequest, { type: 'searchText' }>

interface ActiveSearchJob {
  request: SearchTextRequest
  needle: string
  endPage: number
  maxHits: number
  nextPage: number
  matches: PdfSearchMatch[]
  hasSelectableText: boolean
  probedSelectablePages: number
  skipSelectableTextProbe: boolean
}

let current: OpenDocumentState | null = null

const pendingQueue: PdfWorkerRequest[] = []
let draining = false
const latestRenderEpochByScope: Record<PdfRenderScope, { documentId: string; epoch: number } | null> = {
  viewport: null,
  thumbnail: null,
  print: null,
  export: null,
}
let latestSearchEpochByDoc: { documentId: string; epoch: number } | null = null
let activeSearch: ActiveSearchJob | null = null
let searchCancelSeq = 0

function isBarrierRequest(request: PdfWorkerRequest): boolean {
  return request.type !== 'render'
    && request.type !== 'loadTextLayer'
    && request.type !== 'loadOutline'
    && request.type !== 'loadPageLinks'
    && request.type !== 'extractText'
    && request.type !== 'searchText'
    && request.type !== 'renderStampPreview'
    && request.type !== 'warmup'
    && request.type !== 'trimStore'
    && request.type !== 'cancelRenders'
    && request.type !== 'cancelTextLayers'
    && request.type !== 'cancelPageLinks'
    && request.type !== 'cancelSearch'
    && request.type !== 'cancelExtractText'
}

function readRequestPriority(request: PdfWorkerRequest): number {
  if (request.type === 'render') return request.priority === 'low' ? 2 : 0
  if (request.type === 'loadTextLayer') return request.priority === 'low' ? 3 : 1
  if (request.type === 'loadPageLinks') return request.priority === 'low' ? 4 : 2
  if (request.type === 'loadOutline') return 2
  if (request.type === 'renderStampPreview') return 2
  if (request.type === 'searchText') return 5
  if (request.type === 'extractText') return 6
  if (request.type === 'trimStore') return 7
  return 7
}

function scheduleMacrotask(callback: () => void): void {
  // Use a timer macrotask rather than MessageChannel: in Chromium dedicated
  // workers, MessageChannel port messages can run ahead of or 1:1 interleaved
  // with queued self.onmessage events, preventing cancelRenders/cancelTextLayers
  // bursts from draining before the next synchronous WASM render starts.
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
    cachedCustomFonts: current ? current.fonts.customSize : 0,
    cachedCustomFontBytes: current ? current.fonts.customBytes : 0,
    journalSteps: current ? getJournalStepCount(current) : 0,
  }
}

function disposeCurrent(): void {
  renderedPixelsSinceTrim = 0
  renderCountSinceTrim = 0
  if (!current) return
  if (activeSearch && activeSearch.request.documentId === current.documentId) {
    cancelActiveSearch(
      current.documentId,
      undefined,
      'stale-document',
      'The PDF request belongs to a closed document',
    )
  }
  current.password = undefined
  current.fonts.clear()
  current.annotationsByPage?.clear()
  current.annotationPageById?.clear()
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
  if (request.type === 'trimStore') {
    const percent = typeof request.percent === 'number' && Number.isFinite(request.percent)
      ? Math.min(Math.max(Math.round(request.percent), 0), 100)
      : 0
    const trimmed = trimStore(percent)
    renderedPixelsSinceTrim = 0
    renderCountSinceTrim = 0
    return { result: { trimmed } }
  }
  if (request.type === 'optimizeSavedPdf') {
    let secret = request.password
    try {
      const result = optimizeSavedPdfBuffer(request.data, {
        encrypted: request.encrypted,
        ...(secret !== undefined ? { password: secret } : {}),
      })
      return { result, transfer: [result.data] }
    } finally {
      secret = undefined
      if ('password' in request) {
        ;(request as { password?: string }).password = undefined
      }
    }
  }
  if (request.type === 'extractPagesFromBuffer') {
    let secret = request.password
    try {
      const result = extractPagesFromBuffer(request.data, request.pageIndices, {
        encrypted: request.encrypted,
        ...(secret !== undefined ? { password: secret } : {}),
      })
      return { result, transfer: [result.data] }
    } finally {
      secret = undefined
      if ('password' in request) {
        ;(request as { password?: string }).password = undefined
      }
    }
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
        savedJournalPosition: 0,
        journalEpoch: 0,
        journalCheckpointDeferDepth: 0,
        fonts: new PdfFontLruCache<CachedMuPdfFont>(),
        fontDescriptors: new Map(),
        annotationsByPage: new Map(),
        annotationPageById: new Map(),
        documentByteLength: request.data.byteLength,
        hasSelectableText: 'unknown',
        selectableTextProbedThroughPage: 0,
      }
      const result: PdfOpenResult = needsPassword ? {
        needsPassword: true,
        encrypted: true,
        canAnnotate: false,
        canEdit: false,
        canAssemble: false,
        canPrint: false,
        canCopy: false,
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
    // successful unlock. Retain that authorization (and password in worker RAM
    // only, for scratch-copy font subsetting on save) on this document alone.
    state.authenticated = true
    const { password: pwd } = request
    state.password = pwd
    const document = openResult(state)
    return { result: { authenticated: true, document }, transfer: mutationTransfer(document) }
  }

  requireAuthenticated(state)
  if (request.type === 'render') {
    if (
      request.scope === 'print'
      && !state.document.hasPermission('print')
      && !state.document.hasPermission('print-hq')
    ) {
      throw new PdfWorkerError('print-not-permitted', 'This PDF does not permit printing')
    }
    if (
      (request.scope === 'export' || (request.format === 'png' && request.scope !== 'print'))
      && !state.document.hasPermission('copy')
    ) {
      throw new PdfWorkerError('copy-not-permitted', 'This PDF does not allow copying or exporting pages')
    }
    const result = await renderPage(
      state,
      request.pageIndex,
      request.targetWidth,
      request.rotation,
      {
        includeWaeAnnotations: request.includeWaeAnnotations === true,
        format: request.format,
      },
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
    const renderScope = resolvePdfRenderScope(request)
    const latestForScope = renderScope === 'exempt' ? null : latestRenderEpochByScope[renderScope]
    const supersededWhileRendering = latestForScope !== null
      && request.epoch !== undefined
      && latestForScope.documentId === request.documentId
      && request.epoch < latestForScope.epoch
    if (supersededWhileRendering) {
      result.bitmap?.close()
      throw new PdfWorkerError('render-superseded', 'Superseded by a newer render request')
    }
    const transfer: Transferable[] = []
    if (result.bitmap) transfer.push(result.bitmap)
    else if (result.rgba) transfer.push(result.rgba)
    else if (result.png) transfer.push(result.png)
    return { result, transfer }
  }
  if (request.type === 'extractText') {
    return {
      result: extractText(state, {
        startPage: request.startPage,
        endPage: request.endPage,
        search: request.search,
        plain: request.plain,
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
  if (request.type === 'loadOutline') {
    return { result: loadOutline(state) }
  }
  if (request.type === 'loadPageLinks') {
    return { result: loadPageLinks(state, request.pageIndex) }
  }
  if (request.type === 'renderStampPreview') {
    const result = renderStampPreview(state, request.annotationId, request.pageIndex)
    return { result, transfer: [result.previewPng] }
  }
  if (request.type === 'upsertText') {
    let affectedPage = request.annotation.pageIndex
    withOperation(state, 'Edit PDF text', () => {
      affectedPage = upsertTextAnnotation(state, request.annotation, request.fontData, request.auxFonts)
    }, 'annotate')
    const result = mutationResult(state, { dirtyPages: [affectedPage] })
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
    }, 'edit')
    const result = mutationResult(state, { dirtyPages: [request.pageIndex] })
    return {
      result,
      transfer: mutationTransfer(result),
    }
  }
  if (request.type === 'batchReplaceText') {
    let dirtyPages: number[] = []
    const requiredPermissions: PdfWritePermission[] = []
    if (request.steps.some((step) => step.kind === 'body')) {
      requiredPermissions.push('edit')
    }
    if (request.steps.some((step) => step.kind === 'annotation' || step.kind === 'delete')) {
      requiredPermissions.push('annotate')
    }
    withOperation(state, 'Replace PDF text', () => {
      dirtyPages = batchReplaceText(state, request.steps)
    }, requiredPermissions)
    const result = mutationResult(state, { dirtyPages })
    return {
      result,
      transfer: mutationTransfer(result),
    }
  }
  if (request.type === 'createImage') {
    const addedBytes = request.imageData.byteLength
    withOperation(state, 'Insert PDF image', () => {
      createImageAnnotation(state, request.annotation, request.imageData)
    }, 'annotate')
    state.documentByteLength = (state.documentByteLength ?? 0) + addedBytes
    const result = mutationResult(state, {
      dirtyPages: [request.annotation.pageIndex],
      previewImageIds: new Set([request.annotation.id]),
    })
    return {
      result,
      transfer: mutationTransfer(result),
    }
  }
  if (request.type === 'createMarkup') {
    let affectedPage = request.annotation.pageIndex
    withOperation(state, 'Create PDF markup annotation', () => {
      affectedPage = createMarkupAnnotation(state, request.annotation)
    }, 'annotate')
    const result = mutationResult(state, { dirtyPages: [affectedPage] })
    return {
      result,
      transfer: mutationTransfer(result),
    }
  }
  if (request.type === 'updateMarkup') {
    let affectedPage = request.pageIndex ?? 0
    withOperation(state, 'Update PDF annotation', () => {
      affectedPage = updateReviewAnnotation(state, request.annotationId, request.patch, request.pageIndex)
    }, 'annotate')
    const result = mutationResult(state, { dirtyPages: [affectedPage] })
    return {
      result,
      transfer: mutationTransfer(result),
    }
  }
  if (request.type === 'updateGeometry') {
    let affectedPage = request.annotation.pageIndex
    withOperation(state, 'Move or resize PDF annotation', () => {
      affectedPage = updateAnnotationGeometry(state, request.annotation)
    }, 'annotate')
    const result = mutationResult(state, {
      dirtyPages: [affectedPage],
      ...(request.annotation.type === 'image'
        ? { previewImageIds: new Set([request.annotation.id]) }
        : {}),
    })
    return {
      result,
      transfer: mutationTransfer(result),
    }
  }
  if (request.type === 'deleteAnnotation') {
    let affectedPage: number | undefined
    withOperation(state, 'Delete PDF annotation', () => {
      affectedPage = deleteAnnotation(state, request.annotationId)
    }, 'annotate')
    const result = mutationResult(
      state,
      affectedPage !== undefined ? { dirtyPages: [affectedPage] } : undefined,
    )
    return {
      result,
      transfer: mutationTransfer(result),
    }
  }
  if (request.type === 'deletePageImage') {
    withOperation(state, 'Delete PDF image', () => {
      deletePageImage(state, request.pageIndex, request.rect)
    }, 'edit')
    const result = mutationResult(state, { dirtyPages: [request.pageIndex] })
    return {
      result,
      transfer: mutationTransfer(result),
    }
  }
  if (request.type === 'replacePageImage') {
    const addedBytes = request.imageData.byteLength
    withOperation(state, 'Replace PDF image', () => {
      replacePageImage(state, request.pageIndex, request.rect, request.annotation, request.imageData)
    }, 'edit')
    state.documentByteLength = (state.documentByteLength ?? 0) + addedBytes
    const result = mutationResult(state, {
      dirtyPages: [request.pageIndex],
      previewImageIds: new Set([request.annotation.id]),
    })
    return {
      result,
      transfer: mutationTransfer(result),
    }
  }
  if (request.type === 'replaceImageAnnotation') {
    const addedBytes = request.imageData.byteLength
    let affectedPage = request.annotation.pageIndex
    withOperation(state, 'Replace PDF image annotation', () => {
      affectedPage = replaceImageAnnotation(state, request.annotation, request.imageData)
    }, 'annotate')
    state.documentByteLength = (state.documentByteLength ?? 0) + addedBytes
    const result = mutationResult(state, {
      dirtyPages: [affectedPage],
      previewImageIds: new Set([request.annotation.id]),
    })
    return {
      result,
      transfer: mutationTransfer(result),
    }
  }
  if (request.type === 'rotatePages') {
    withOperation(state, 'Rotate PDF pages', () => {
      rotatePages(state, request.pageIndices, request.delta)
    }, 'assemble')
    const result = mutationResult(state, { includePages: true, fullRebuild: true })
    return {
      result,
      transfer: mutationTransfer(result),
    }
  }
  if (request.type === 'insertBlankPage') {
    withOperation(state, 'Insert blank PDF page', () => {
      insertBlankPage(state, request.index, request.width, request.height)
    }, 'assemble')
    const result = mutationResult(state, { includePages: true, fullRebuild: true })
    return {
      result,
      transfer: mutationTransfer(result),
    }
  }
  if (request.type === 'deletePages') {
    withOperation(state, 'Delete PDF pages', () => {
      deletePages(state, request.pageIndices)
    }, 'assemble')
    const result = mutationResult(state, { includePages: true, fullRebuild: true })
    return {
      result,
      transfer: mutationTransfer(result),
    }
  }
  if (request.type === 'reorderPages') {
    withOperation(state, 'Reorder PDF pages', () => {
      reorderPages(state, request.order)
    }, 'assemble')
    const result = mutationResult(state, { includePages: true, fullRebuild: true })
    return {
      result,
      transfer: mutationTransfer(result),
    }
  }
  if (request.type === 'mergePdf') {
    const addedBytes = request.data.byteLength
    withOperation(state, 'Merge PDF pages', () => {
      mergePdf(state, request.data, request.insertAt)
    }, 'assemble')
    state.documentByteLength = (state.documentByteLength ?? 0) + addedBytes
    const result = mutationResult(state, { includePages: true, fullRebuild: true })
    return {
      result,
      transfer: mutationTransfer(result),
    }
  }
  if (request.type === 'extractPages') {
    const result = extractPages(state, request.pageIndices, {
      ephemeralThresholdBytes: request.ephemeralThresholdBytes,
    })
    return { result, transfer: [result.data] }
  }
  if (request.type === 'undo' || request.type === 'redo') {
    if (!state.journalEnabled) throw new PdfWorkerError('editing-unavailable', 'PDF editing is unavailable')
    let batchRolledBack = false
    if (request.type === 'undo') {
      const undoOutcome = undoJournalOperation(state, {
        discardRedo: request.discardRedo,
        rollbackActiveBatch: request.rollbackActiveBatch,
      })
      batchRolledBack = undoOutcome.batchRolledBack
    }
    if (request.type === 'redo' && canRedoJournal(state)) {
      state.document.redo()
      state.hasSelectableText = 'unknown'
      state.selectableTextProbedThroughPage = 0
    }
    const baseResult = mutationResult(state, { fullRebuild: true, includePages: true })
    const result = batchRolledBack ? { ...baseResult, batchRolledBack: true } : baseResult
    return {
      result,
      transfer: mutationTransfer(result),
    }
  }
  if (request.type === 'beginBatch') {
    beginJournalBatch(state)
    return { result: { active: true } }
  }
  if (request.type === 'endBatch') {
    const checkpointed = endJournalBatch(state)
    const result = mutationResult(state, checkpointed ? { fullRebuild: true } : { dirtyPages: [] })
    return {
      result,
      transfer: mutationTransfer(result),
    }
  }
  if (request.type === 'getJournalState') {
    return { result: journalState(state) }
  }
  if (request.type === 'save') {
    const result = saveDocument(state, {
      ephemeralThresholdBytes: request.ephemeralThresholdBytes,
      skipSubsetting: request.skipSubsetting,
    })
    return { result, transfer: [result.data] }
  }
  if (request.type === 'markSaved') {
    markDocumentSaved(state, {
      journalPosition: request.journalPosition,
      journalEpoch: request.journalEpoch,
    })
    const result = mutationResult(state, { dirtyPages: [] })
    return {
      result,
      transfer: mutationTransfer(result),
    }
  }

  throw new PdfWorkerError('unsupported-request', 'Unsupported PDF worker request')
}

function postResponse(response: PdfWorkerResponse, transfer: Transferable[] = []): void {
  self.postMessage(response, { transfer })
}

function postError(
  request: PdfWorkerRequest,
  code: string,
  message: string,
  telemetry?: PdfWorkerMemoryTelemetry,
): void {
  postResponse({
    requestId: request.requestId,
    documentId: request.documentId,
    ok: false,
    error: { code, message },
    ...(telemetry ? { telemetry } : {}),
  })
}

function recordLatestRenderEpoch(
  scope: PdfRenderScope,
  documentId: string,
  epoch: number | undefined,
): void {
  if (epoch === undefined) return
  const currentScopeEpoch = latestRenderEpochByScope[scope]
  if (!currentScopeEpoch || currentScopeEpoch.documentId !== documentId) {
    latestRenderEpochByScope[scope] = { documentId, epoch }
  } else if (epoch > currentScopeEpoch.epoch) {
    currentScopeEpoch.epoch = epoch
  }
}

function clearRenderEpochs(documentId?: string): void {
  for (const scope of ['viewport', 'thumbnail', 'print'] as const) {
    if (documentId === undefined || latestRenderEpochByScope[scope]?.documentId === documentId) {
      latestRenderEpochByScope[scope] = null
    }
  }
}

function recordLatestSearchEpoch(documentId: string, epoch: number | undefined): void {
  if (epoch === undefined) return
  if (!latestSearchEpochByDoc || latestSearchEpochByDoc.documentId !== documentId) {
    latestSearchEpochByDoc = { documentId, epoch }
  } else if (epoch > latestSearchEpochByDoc.epoch) {
    latestSearchEpochByDoc.epoch = epoch
  }
}

function isSearchEpochStale(documentId: string, epoch: number | undefined): boolean {
  return Boolean(
    latestSearchEpochByDoc
    && latestSearchEpochByDoc.documentId === documentId
    && epoch !== undefined
    && epoch < latestSearchEpochByDoc.epoch,
  )
}

function cancelActiveSearch(
  documentId: string,
  minEpoch?: number,
  code = 'search-cancelled',
  message = 'Superseded by a newer search request',
): void {
  if (!activeSearch || activeSearch.request.documentId !== documentId) return
  const staleEpoch = minEpoch === undefined
    || (activeSearch.request.epoch !== undefined && activeSearch.request.epoch < minEpoch)
  if (staleEpoch) {
    const cancelled = activeSearch.request
    activeSearch = null
    postError(cancelled, code, message, collectWorkerTelemetry())
  }
}

function cancelQueuedSearches(documentId: string, minEpoch?: number): void {
  for (let i = pendingQueue.length - 1; i >= 0; i -= 1) {
    const existing = pendingQueue[i]
    if (existing.type !== 'searchText' || existing.documentId !== documentId) continue
    const staleEpoch = minEpoch === undefined
      || (existing.epoch !== undefined && existing.epoch < minEpoch)
    if (staleEpoch) {
      pendingQueue.splice(i, 1)
      postError(existing, 'search-cancelled', 'Superseded by a newer search request')
    }
  }
}

function cancelQueuedExtractText(documentId: string, targetRequestId: string): void {
  for (let i = pendingQueue.length - 1; i >= 0; i -= 1) {
    const existing = pendingQueue[i]
    if (
      existing.type === 'extractText'
      && existing.documentId === documentId
      && existing.requestId === targetRequestId
    ) {
      pendingQueue.splice(i, 1)
      postError(existing, 'extract-text-aborted', 'Text extraction was aborted')
    }
  }
}

function cancelQueuedRenders(
  documentId: string,
  keepPages?: readonly number[],
  minEpoch?: number,
  scope: PdfRenderScope = 'viewport',
): void {
  const keepSet = keepPages !== undefined ? new Set(keepPages) : null
  const cancelAllInScope = keepSet === null && minEpoch === undefined
  for (let i = pendingQueue.length - 1; i >= 0; i -= 1) {
    const existing = pendingQueue[i]
    if (existing.type !== 'render' || existing.documentId !== documentId) continue
    if (resolvePdfRenderScope(existing) !== scope) continue
    const outsideViewport = keepSet !== null && !keepSet.has(existing.pageIndex)
    const staleEpoch = minEpoch !== undefined
      && existing.epoch !== undefined
      && existing.epoch < minEpoch
    if (cancelAllInScope || outsideViewport || staleEpoch) {
      pendingQueue.splice(i, 1)
      postError(existing, 'render-superseded', 'Superseded by a newer viewport')
    }
  }
}

function cancelQueuedTextLayers(
  documentId: string,
  pages?: readonly number[],
  keepPages?: readonly number[],
): void {
  const cancelSet = pages !== undefined ? new Set(pages) : null
  const keepSet = keepPages !== undefined ? new Set(keepPages) : null
  for (let i = pendingQueue.length - 1; i >= 0; i -= 1) {
    const existing = pendingQueue[i]
    if (existing.type !== 'loadTextLayer' || existing.documentId !== documentId) continue
    const shouldCancel = (cancelSet !== null && cancelSet.has(existing.pageIndex))
      || (keepSet !== null && !keepSet.has(existing.pageIndex))
      || (cancelSet === null && keepSet === null)
    if (shouldCancel) {
      pendingQueue.splice(i, 1)
      postError(existing, 'text-layer-cancelled', 'Cancelled by a newer viewport')
    }
  }
}

function cancelQueuedPageLinks(
  documentId: string,
  pages?: readonly number[],
  keepPages?: readonly number[],
): void {
  const cancelSet = pages !== undefined ? new Set(pages) : null
  const keepSet = keepPages !== undefined ? new Set(keepPages) : null
  for (let i = pendingQueue.length - 1; i >= 0; i -= 1) {
    const existing = pendingQueue[i]
    if (existing.type !== 'loadPageLinks' || existing.documentId !== documentId) continue
    const shouldCancel = (cancelSet !== null && cancelSet.has(existing.pageIndex))
      || (keepSet !== null && !keepSet.has(existing.pageIndex))
      || (cancelSet === null && keepSet === null)
    if (shouldCancel) {
      pendingQueue.splice(i, 1)
      postError(existing, 'page-links-cancelled', 'Cancelled by a newer viewport')
    }
  }
}

function isBetterReadCandidate(candidate: PdfWorkerRequest, best: PdfWorkerRequest): boolean {
  const candidatePriority = readRequestPriority(candidate)
  const bestPriority = readRequestPriority(best)
  if (candidatePriority !== bestPriority) return candidatePriority < bestPriority
  // Within equal priority, prefer a newer render geometry epoch while keeping
  // FIFO order within the same epoch so center-out renderTargets ordering
  // ([visible0, visible1, +1, -1, +2, -2]) is preserved.
  if (candidate.type === 'render' && best.type === 'render') {
    const candidateEpoch = candidate.epoch ?? -1
    const bestEpoch = best.epoch ?? -1
    if (candidateEpoch !== bestEpoch) return candidateEpoch > bestEpoch
  }
  return false
}

function dequeueNextRequest(maxReadPriority?: number): PdfWorkerRequest | undefined {
  while (pendingQueue.length > 0) {
    // Mutations, open/close, authenticate, and save act as strict FIFO barriers:
    // read-only requests before the first barrier may be prioritized, while no
    // request may overtake a barrier.
    const firstBarrier = pendingQueue.findIndex(isBarrierRequest)
    if (firstBarrier === 0) {
      return maxReadPriority === undefined ? pendingQueue.shift() : undefined
    }
    const readWindowEnd = firstBarrier === -1 ? pendingQueue.length : firstBarrier
    // Evict any stale-epoch renders or searches before running.
    if (
      latestRenderEpochByScope.viewport
      || latestRenderEpochByScope.thumbnail
      || latestRenderEpochByScope.print
      || latestRenderEpochByScope.export
      || latestSearchEpochByDoc
    ) {
      let evicted = false
      for (let i = readWindowEnd - 1; i >= 0; i -= 1) {
        const item = pendingQueue[i]
        if (item.type === 'render') {
          const itemScope = resolvePdfRenderScope(item)
          const latestForScope = itemScope === 'exempt' ? null : latestRenderEpochByScope[itemScope]
          if (
            latestForScope
            && item.documentId === latestForScope.documentId
            && item.epoch !== undefined
            && item.epoch < latestForScope.epoch
          ) {
            pendingQueue.splice(i, 1)
            postError(item, 'render-superseded', 'Superseded by a newer render request')
            evicted = true
            continue
          }
        }
        if (
          latestSearchEpochByDoc
          && item.type === 'searchText'
          && item.documentId === latestSearchEpochByDoc.documentId
          && item.epoch !== undefined
          && item.epoch < latestSearchEpochByDoc.epoch
        ) {
          pendingQueue.splice(i, 1)
          postError(item, 'search-cancelled', 'Superseded by a newer search request')
          evicted = true
        }
      }
      if (evicted) continue
    }
    let bestIndex = 0
    for (let i = 1; i < readWindowEnd; i += 1) {
      if (isBetterReadCandidate(pendingQueue[i], pendingQueue[bestIndex])) {
        bestIndex = i
      }
    }
    if (maxReadPriority !== undefined && readRequestPriority(pendingQueue[bestIndex]) >= maxReadPriority) {
      return undefined
    }
    return pendingQueue.splice(bestIndex, 1)[0]
  }
  return undefined
}

function runActiveSearchChunk(job: ActiveSearchJob): void {
  if (activeSearch !== job) return
  if (isSearchEpochStale(job.request.documentId, job.request.epoch)) {
    activeSearch = null
    postError(
      job.request,
      'search-cancelled',
      'Superseded by a newer search request',
      collectWorkerTelemetry(),
    )
    return
  }
  if (!current || current.documentId !== job.request.documentId) {
    activeSearch = null
    postError(
      job.request,
      'stale-document',
      'The PDF request belongs to a closed document',
      collectWorkerTelemetry(),
    )
    return
  }
  try {
    requireAuthenticated(current)
    const chunk = searchDocumentTextChunk(current, job.needle, {
      startPage: job.nextPage,
      endPage: Math.min(job.endPage, job.nextPage + SEARCH_TEXT_CHUNK_PAGES),
      maxHits: job.maxHits,
      matches: job.matches,
      hasSelectableText: job.hasSelectableText,
      probedSelectablePages: job.probedSelectablePages,
      skipSelectableTextProbe: job.skipSelectableTextProbe,
    })
    job.nextPage = chunk.nextPage
    job.hasSelectableText = chunk.hasSelectableText
    job.probedSelectablePages = chunk.probedSelectablePages
    if (chunk.truncated || job.nextPage >= job.endPage) {
      activeSearch = null
      const result: PdfSearchTextResult = {
        query: job.needle,
        matches: job.matches,
        truncated: chunk.truncated,
        hasSelectableText: job.hasSelectableText,
        ...(current.hasSelectableText === false ? { selectableTextKnownFalse: true } : {}),
      }
      postResponse({
        requestId: job.request.requestId,
        documentId: job.request.documentId,
        ok: true,
        result,
        telemetry: collectWorkerTelemetry(),
      })
    }
  } catch (error) {
    if (activeSearch === job) activeSearch = null
    postError(
      job.request,
      error instanceof PdfWorkerError ? error.code : 'pdf-worker-error',
      error instanceof Error ? error.message : String(error),
      collectWorkerTelemetry(),
    )
  }
}

async function startSearchRequest(request: SearchTextRequest): Promise<void> {
  const startCancelSeq = searchCancelSeq
  await initializeMuPdf()
  if (searchCancelSeq !== startCancelSeq || isSearchEpochStale(request.documentId, request.epoch)) {
    throw new PdfWorkerError('search-cancelled', 'Superseded by a newer search request')
  }
  const state = requireDocument(request.documentId)
  requireAuthenticated(state)
  const needle = request.query.trim()
  const totalPages = state.document.countPages()
  if (!needle || totalPages <= 0) {
    const result: PdfSearchTextResult = {
      query: needle,
      matches: [],
      truncated: false,
      hasSelectableText: totalPages > 0 && state.hasSelectableText !== false,
      ...(state.hasSelectableText === false ? { selectableTextKnownFalse: true } : {}),
    }
    postResponse({
      requestId: request.requestId,
      documentId: request.documentId,
      ok: true,
      result,
      telemetry: collectWorkerTelemetry(),
    })
    return
  }
  if (state.hasSelectableText === false) {
    const result: PdfSearchTextResult = {
      query: needle,
      matches: [],
      truncated: false,
      hasSelectableText: false,
      selectableTextKnownFalse: true,
    }
    postResponse({
      requestId: request.requestId,
      documentId: request.documentId,
      ok: true,
      result,
      telemetry: collectWorkerTelemetry(),
    })
    return
  }
  const rawStartPage = Number.isFinite(request.startPage) ? Math.floor(request.startPage!) : 1
  if (rawStartPage > totalPages) {
    const result: PdfSearchTextResult = {
      query: needle,
      matches: [],
      truncated: false,
      hasSelectableText: state.hasSelectableText === true,
    }
    postResponse({
      requestId: request.requestId,
      documentId: request.documentId,
      ok: true,
      result,
      telemetry: collectWorkerTelemetry(),
    })
    return
  }
  const startPage = Math.max(1, rawStartPage)
  const endPage = Math.min(
    Math.max(startPage, Number.isFinite(request.endPage) ? Math.floor(request.endPage!) : totalPages),
    totalPages,
  )
  const job: ActiveSearchJob = {
    request,
    needle,
    endPage,
    maxHits: normalizeSearchMaxHits(request.maxHits),
    nextPage: startPage - 1,
    matches: [],
    hasSelectableText: state.hasSelectableText === true,
    probedSelectablePages: 0,
    skipSelectableTextProbe: request.skipSelectableTextProbe === true,
  }
  activeSearch = job
  runActiveSearchChunk(job)
}

async function runNextStep(): Promise<void> {
  const request = activeSearch
    ? dequeueNextRequest(readRequestPriority(activeSearch.request))
    : dequeueNextRequest()
  if (!request) {
    if (activeSearch) {
      runActiveSearchChunk(activeSearch)
    } else {
      draining = false
      return
    }
  } else if (request.type === 'searchText') {
    try {
      await startSearchRequest(request)
    } catch (error) {
      postError(
        request,
        error instanceof PdfWorkerError ? error.code : 'pdf-worker-error',
        error instanceof Error ? error.message : String(error),
        collectWorkerTelemetry(),
      )
    }
  } else {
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
      const includeTelemetry = request.type !== 'close' && request.type !== 'warmup'
      postError(
        request,
        error instanceof PdfWorkerError ? error.code : 'pdf-worker-error',
        error instanceof Error ? error.message : String(error),
        includeTelemetry ? collectWorkerTelemetry() : undefined,
      )
    }
  }
  if (activeSearch !== null || pendingQueue.length > 0) {
    // Cooperative macrotask yield so newly arrived high-priority renders,
    // zoom supersessions, search cancellations, or edits are ingested before
    // starting the next op or search chunk.
    scheduleMacrotask(() => { void runNextStep() })
  } else {
    draining = false
  }
}

self.addEventListener('message', (event: MessageEvent<PdfWorkerRequest>) => {
  const request = event.data
  if (request.type === 'cancelRenders') {
    const scope: PdfRenderScope = request.scope ?? 'viewport'
    recordLatestRenderEpoch(scope, request.documentId, request.minEpoch)
    cancelQueuedRenders(request.documentId, request.keepPages, request.minEpoch, scope)
    return
  }
  if (request.type === 'cancelTextLayers') {
    cancelQueuedTextLayers(request.documentId, request.pages, request.keepPages)
    return
  }
  if (request.type === 'cancelPageLinks') {
    cancelQueuedPageLinks(request.documentId, request.pages, request.keepPages)
    return
  }
  if (request.type === 'cancelSearch') {
    searchCancelSeq += 1
    recordLatestSearchEpoch(request.documentId, request.minEpoch)
    cancelQueuedSearches(request.documentId, request.minEpoch)
    cancelActiveSearch(request.documentId, request.minEpoch)
    return
  }
  if (request.type === 'cancelExtractText') {
    cancelQueuedExtractText(request.documentId, request.targetRequestId)
    return
  }
  if (request.type === 'render') {
    const renderScope = resolvePdfRenderScope(request)
    if (renderScope !== 'exempt') {
      recordLatestRenderEpoch(renderScope, request.documentId, request.epoch)
      for (let i = pendingQueue.length - 1; i >= 0; i -= 1) {
        const existing = pendingQueue[i]
        if (existing.type !== 'render' || existing.documentId !== request.documentId) continue
        if (resolvePdfRenderScope(existing) !== renderScope) continue
        const staleEpoch = request.epoch !== undefined
          && existing.epoch !== undefined
          && existing.epoch < request.epoch
        if (existing.pageIndex === request.pageIndex || staleEpoch) {
          pendingQueue.splice(i, 1)
          postError(existing, 'render-superseded', 'Superseded by a newer render request')
        }
      }
    }
  } else if (request.type === 'searchText') {
    if (isSearchEpochStale(request.documentId, request.epoch)) {
      postError(request, 'search-cancelled', 'Superseded by a newer search request')
      return
    }
    searchCancelSeq += 1
    recordLatestSearchEpoch(request.documentId, request.epoch)
    // Latest-request-wins: supersede any older queued or active search for this document.
    cancelQueuedSearches(request.documentId)
    cancelActiveSearch(request.documentId)
  } else if (request.type === 'loadTextLayer') {
    for (let i = pendingQueue.length - 1; i >= 0; i -= 1) {
      const existing = pendingQueue[i]
      if (
        existing.type === 'loadTextLayer'
        && existing.documentId === request.documentId
        && existing.pageIndex === request.pageIndex
      ) {
        pendingQueue.splice(i, 1)
        postError(existing, 'text-layer-cancelled', 'Superseded by a newer text layer request')
      }
    }
  } else if (request.type === 'loadPageLinks') {
    for (let i = pendingQueue.length - 1; i >= 0; i -= 1) {
      const existing = pendingQueue[i]
      if (
        existing.type === 'loadPageLinks'
        && existing.documentId === request.documentId
        && existing.pageIndex === request.pageIndex
      ) {
        pendingQueue.splice(i, 1)
        postError(existing, 'page-links-cancelled', 'Superseded by a newer page links request')
      }
    }
  } else if (request.type === 'open') {
    clearRenderEpochs()
    latestSearchEpochByDoc = null
  } else if (request.type === 'close') {
    searchCancelSeq += 1
    clearRenderEpochs(request.documentId)
    if (latestSearchEpochByDoc?.documentId === request.documentId) {
      latestSearchEpochByDoc = null
    }
    cancelActiveSearch(
      request.documentId,
      undefined,
      'stale-document',
      'The PDF request belongs to a closed document',
    )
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
    scheduleMacrotask(() => { void runNextStep() })
  }
})
