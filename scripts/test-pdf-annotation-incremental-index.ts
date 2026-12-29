import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import {
  getShrinkStoreCalls,
  initializeMuPdf,
  mupdf,
  type OpenDocumentState,
} from '../src/lightweight-office/pdf/mupdf-engine'
import {
  findEditableAnnotation,
  invalidateAnnotationIndex,
  isAnnotationIndexReady,
  listAnnotations,
  markDocumentSaved,
  mutationResult,
  mutationTransfer,
  openResult,
} from '../src/lightweight-office/pdf/mupdf-annotations'
import {
  createImageAnnotation,
  deleteAnnotation,
  deletePageImage,
  replaceBodyText,
  updateAnnotationGeometry,
  upsertTextAnnotation,
  withOperation,
} from '../src/lightweight-office/pdf/mupdf-edits'
import type {
  PdfAnnotationRecord,
  PdfImageAnnotationRecord,
  PdfMutationResult,
  PdfTextAnnotationRecord,
  PdfWorkerRequest,
  PdfWorkerResponse,
} from '../src/lightweight-office/pdf/mupdf-protocol'
import { PdfFontLruCache } from '../src/lightweight-office/pdf/worker/font-cache'
import { destroyObject, withPdfHandles } from '../src/lightweight-office/pdf/worker/handles'

const PNG_1X1 = Uint8Array.from([
  137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82,
  0, 0, 0, 1, 0, 0, 0, 1, 8, 2, 0, 0, 0, 144, 119, 83, 222,
  0, 0, 0, 12, 73, 68, 65, 84, 8, 215, 99, 248, 207, 192, 0, 0, 3, 1, 1, 0, 24, 221, 141, 176,
  0, 0, 0, 0, 73, 69, 78, 68, 174, 66, 96, 130,
])

function createMultiPagePdf(pageCount: number): Uint8Array {
  return withPdfHandles((own) => {
    const doc = own(new mupdf.PDFDocument())
    const font = own(doc.addSimpleFont(own(new mupdf.Font('Helvetica'))))
    for (let i = 0; i < pageCount; i += 1) {
      const page = own(
        doc.addPage(
          [0, 0, 400, 500],
          0,
          { Font: { F1: font } },
          `BT /F1 12 Tf 36 440 Td (Page ${i + 1} body text) Tj ET`,
        ),
      )
      doc.insertPage(-1, page)
    }
    const buf = own(doc.saveToBuffer(''))
    return Uint8Array.from(buf.asUint8Array())
  })
}

function createDocumentState(pdfBytes: Uint8Array, id: string): OpenDocumentState {
  return {
    documentId: id,
    document: new mupdf.PDFDocument(pdfBytes),
    encrypted: false,
    authenticated: true,
    journalEnabled: false,
    savedJournalPosition: 0,
    fonts: new PdfFontLruCache(),
    fontDescriptors: new Map(),
    annotationsByPage: new Map(),
    annotationPageById: new Map(),
  }
}

function destroyDocumentState(state: OpenDocumentState): void {
  state.fonts.clear()
  state.fontDescriptors.clear()
  state.annotationsByPage?.clear()
  state.annotationPageById?.clear()
  destroyObject(state.document)
}

function makeTextRecord(pageIndex: number, text: string, id = crypto.randomUUID()): PdfTextAnnotationRecord {
  return {
    id,
    type: 'text',
    pageIndex,
    rect: { x: 0.1, y: 0.2, width: 0.5, height: 0.12 },
    text,
    font: {
      fontId: 'builtin:Helvetica',
      familyName: 'Helvetica',
      faceIndex: 0,
      weight: 400,
      style: 'normal',
    },
    fontSize: 14,
    underline: false,
    color: '#112233',
    align: 'left',
  }
}

function makeImageRecord(pageIndex: number, id = crypto.randomUUID()): PdfImageAnnotationRecord {
  return {
    id,
    type: 'image',
    pageIndex,
    rect: { x: 0.15, y: 0.15, width: 0.2, height: 0.2 },
    mimeType: 'image/png',
  }
}

function stripPreviews(records: readonly PdfAnnotationRecord[]): PdfAnnotationRecord[] {
  return records.map((record) => {
    if (record.type === 'image' && record.previewPng !== undefined) {
      const { previewPng: _omitted, ...rest } = record
      return rest
    }
    return record
  })
}

function freshFullScan(state: OpenDocumentState): PdfAnnotationRecord[] {
  const shadow: OpenDocumentState = {
    documentId: `${state.documentId}-shadow`,
    document: state.document,
    encrypted: state.encrypted,
    authenticated: state.authenticated,
    journalEnabled: state.journalEnabled,
    savedJournalPosition: state.savedJournalPosition,
    fonts: state.fonts,
    fontDescriptors: state.fontDescriptors,
    annotationsByPage: new Map(),
    annotationPageById: new Map(),
  }
  return listAnnotations(shadow, false)
}

function assertMatchesFreshScan(
  label: string,
  state: OpenDocumentState,
  actual: readonly PdfAnnotationRecord[],
): void {
  const expected = freshFullScan(state)
  assert.deepEqual(
    stripPreviews(actual),
    expected,
    `${label}: incremental annotation list diverged from fresh full-document scan`,
  )
  for (let i = 1; i < actual.length; i += 1) {
    assert.ok(
      actual[i]!.pageIndex >= actual[i - 1]!.pageIndex,
      `${label}: annotations must remain ordered by ascending pageIndex`,
    )
  }
}

function assertLoadedOnlyPage(loadedPages: readonly number[], targetPage: number, label: string): void {
  assert.ok(
    loadedPages.length > 0 && loadedPages.every((p) => p === targetPage),
    `${label}: expected only page ${targetPage} to be loaded, got [${loadedPages.join(',')}]`,
  )
}

function testTargetedLookupParityAndStoreTrimming(): void {
  const pageCount = 200
  const pdfBytes = createMultiPagePdf(pageCount)
  const state = createDocumentState(pdfBytes, 'targeted-200p')

  const originalLoadPage = state.document.loadPage.bind(state.document)
  let loadedPages: number[] = []
  state.document.loadPage = ((pageIndex: number) => {
    loadedPages.push(pageIndex)
    return originalLoadPage(pageIndex)
  }) as typeof state.document.loadPage

  try {
    const trimsBeforeOpen = getShrinkStoreCalls()
    const opened = openResult(state)
    assert.equal(opened.pages.length, pageCount)
    assert.equal(isAnnotationIndexReady(state), true, 'openResult must populate the incremental index')
    assert.equal(state.annotationsByPage?.size, pageCount)
    assert.equal(loadedPages.length, pageCount, 'openResult performs a single 1xN pass')
    assert.ok(getShrinkStoreCalls() > trimsBeforeOpen, 'openResult must invoke trimStore(0)')

    const text120 = makeTextRecord(120, 'Initial note on page 120')
    loadedPages = []
    const trimsBeforeCreate = getShrinkStoreCalls()
    let affected = -1
    withOperation(state, 'Create text', () => {
      affected = upsertTextAnnotation(state, text120)
    })
    assert.equal(affected, 120)
    const afterCreateText = mutationResult(state, { dirtyPages: [affected] })
    assertLoadedOnlyPage(loadedPages, 120, 'create text')
    assert.equal(getShrinkStoreCalls(), trimsBeforeCreate, 'O(1) create text must not trigger full-scan trimStore')
    assert.equal(mutationTransfer(afterCreateText).length, 0)
    assertMatchesFreshScan('create text on page 120', state, afterCreateText.annotations)

    const edited120: PdfTextAnnotationRecord = { ...text120, text: 'Updated note on page 120' }
    loadedPages = []
    withOperation(state, 'Update text', () => {
      affected = upsertTextAnnotation(state, edited120)
    })
    assert.equal(affected, 120)
    const afterEditText = mutationResult(state, { dirtyPages: [affected] })
    assertLoadedOnlyPage(loadedPages, 120, 'edit text')
    assertMatchesFreshScan('edit text on page 120', state, afterEditText.annotations)

    const moved120: PdfTextAnnotationRecord = {
      ...edited120,
      rect: { x: 0.25, y: 0.35, width: 0.5, height: 0.14 },
    }
    loadedPages = []
    withOperation(state, 'Move text', () => {
      affected = updateAnnotationGeometry(state, moved120)
    })
    assert.equal(affected, 120)
    const afterMoveText = mutationResult(state, { dirtyPages: [affected] })
    assertLoadedOnlyPage(loadedPages, 120, 'move text')
    assertMatchesFreshScan('move text on page 120', state, afterMoveText.annotations)

    const img15 = makeImageRecord(15)
    loadedPages = []
    withOperation(state, 'Create image', () => {
      createImageAnnotation(state, img15, PNG_1X1.buffer.slice(0))
    })
    const afterCreateImg = mutationResult(state, {
      dirtyPages: [img15.pageIndex],
      previewImageIds: new Set([img15.id]),
    })
    assertLoadedOnlyPage(loadedPages, 15, 'create image')
    assert.equal(mutationTransfer(afterCreateImg).length, 1, 'createImage must transfer 1 previewPng buffer')
    const imgRecord = afterCreateImg.annotations.find((r) => r.id === img15.id)
    assert.ok(imgRecord?.type === 'image' && imgRecord.previewPng instanceof ArrayBuffer)
    const cachedPage15 = state.annotationsByPage?.get(15) ?? []
    assert.equal(
      cachedPage15.some((r) => r.type === 'image' && r.previewPng !== undefined),
      false,
      'cached annotationsByPage must strip previewPng to avoid retaining detached buffers',
    )
    assertMatchesFreshScan('create image on page 15', state, afterCreateImg.annotations)

    const movedImg15: PdfImageAnnotationRecord = {
      ...img15,
      rect: { x: 0.3, y: 0.3, width: 0.25, height: 0.25 },
    }
    loadedPages = []
    withOperation(state, 'Move image', () => {
      affected = updateAnnotationGeometry(state, movedImg15)
    })
    assert.equal(affected, 15)
    const afterMoveImg = mutationResult(state, {
      dirtyPages: [affected],
      previewImageIds: new Set([movedImg15.id]),
    })
    assertLoadedOnlyPage(loadedPages, 15, 'move image')
    assert.equal(mutationTransfer(afterMoveImg).length, 1)
    assertMatchesFreshScan('move image on page 15', state, afterMoveImg.annotations)

    const replaced80 = makeTextRecord(80, 'Replaced body text on page 80')
    loadedPages = []
    withOperation(state, 'Replace body text', () => {
      replaceBodyText(state, 80, { x: 0.05, y: 0.05, width: 0.4, height: 0.08 }, replaced80)
    })
    const afterReplace = mutationResult(state, { dirtyPages: [80] })
    assertLoadedOnlyPage(loadedPages, 80, 'replaceBodyText')
    assert.equal(mutationTransfer(afterReplace).length, 0, 'replaceBodyText must not re-rasterize untouched image stamps')
    assertMatchesFreshScan('replaceBodyText on page 80', state, afterReplace.annotations)

    loadedPages = []
    withOperation(state, 'Delete page image', () => {
      deletePageImage(state, 15, { x: 0.6, y: 0.6, width: 0.2, height: 0.2 })
    })
    const afterDeletePageImg = mutationResult(state, { dirtyPages: [15] })
    assertLoadedOnlyPage(loadedPages, 15, 'deletePageImage')
    assertMatchesFreshScan('deletePageImage on page 15', state, afterDeletePageImg.annotations)

    loadedPages = []
    withOperation(state, 'Delete text annotation', () => {
      affected = deleteAnnotation(state, text120.id)
    })
    assert.equal(affected, 120)
    const afterDelete = mutationResult(state, { dirtyPages: [affected] })
    assertLoadedOnlyPage(loadedPages, 120, 'deleteAnnotation')
    assert.equal(state.annotationPageById?.has(text120.id), false)
    assertMatchesFreshScan('deleteAnnotation on page 120', state, afterDelete.annotations)

    state.annotationPageById?.delete(replaced80.id)
    const trimsBeforeFallback = getShrinkStoreCalls()
    loadedPages = []
    const locatedFallback = findEditableAnnotation(state, replaced80.id, 0)
    assert.ok(locatedFallback, 'fallback full scan must still locate annotation on page 80')
    assert.equal(locatedFallback.pageIndex, 80)
    destroyObject(locatedFallback.annotation)
    destroyObject(locatedFallback.page)
    assert.ok(loadedPages.includes(0) && loadedPages.includes(80), 'fallback must check hint page 0 then scan to page 80')
    assert.ok(getShrinkStoreCalls() > trimsBeforeFallback, 'fallback full scan in findEditableAnnotation must call trimStore(0)')
    state.annotationPageById?.set(replaced80.id, 80)

    const trimsBeforeUndo = getShrinkStoreCalls()
    state.document.undo()
    const afterUndo = mutationResult(state, { previewImageIds: 'all', fullRebuild: true })
    assert.ok(getShrinkStoreCalls() > trimsBeforeUndo, 'undo full rebuild must call trimStore(0)')
    assert.ok(afterUndo.annotations.some((r) => r.id === text120.id), 'undo must restore deleted text annotation')
    const undoImg = afterUndo.annotations.find((r) => r.id === img15.id)
    assert.ok(undoImg?.type === 'image' && undoImg.previewPng instanceof ArrayBuffer, 'undo must restore image previewPng')
    assertMatchesFreshScan('undo after delete', state, afterUndo.annotations)

    const trimsBeforeRedo = getShrinkStoreCalls()
    state.document.redo()
    const afterRedo = mutationResult(state, { previewImageIds: 'all', fullRebuild: true })
    assert.ok(getShrinkStoreCalls() > trimsBeforeRedo, 'redo full rebuild must call trimStore(0)')
    assert.equal(afterRedo.annotations.some((r) => r.id === text120.id), false, 'redo must re-delete text annotation')
    assertMatchesFreshScan('redo after undo', state, afterRedo.annotations)

    assert.throws(() => {
      withOperation(state, 'Failing op', () => {
        upsertTextAnnotation(state, makeTextRecord(50, 'Transient note'))
        throw new Error('simulated failure inside withOperation')
      })
    }, /simulated failure/)
    assert.equal(isAnnotationIndexReady(state), false, 'aborted withOperation must invalidate the incremental index')
    const afterRecovery = mutationResult(state, { dirtyPages: [50] })
    assert.equal(isAnnotationIndexReady(state), true, 'subsequent mutationResult must rebuild the invalidated index')
    assertMatchesFreshScan('recovery after aborted withOperation', state, afterRecovery.annotations)

    // markSaved with dirtyPages: [] takes the O(1) incremental path (0 loadPage calls) when index is ready.
    loadedPages = []
    const trimsBeforeMarkSaved = getShrinkStoreCalls()
    const savedInfo = markDocumentSaved(state)
    assert.equal(savedInfo.checkpointed, false)
    const afterMarkSaved = mutationResult(state, { dirtyPages: [] })
    assert.equal(loadedPages.length, 0, `incremental markSaved must load 0 pages, loaded [${loadedPages.join(',')}]`)
    assert.equal(getShrinkStoreCalls(), trimsBeforeMarkSaved, 'incremental markSaved must not trigger full-scan trimStore')
    assert.equal(afterMarkSaved.dirty, false, 'markSaved must clear dirty state')
    assertMatchesFreshScan('incremental markSaved', state, afterMarkSaved.annotations)

    // When markDocumentSaved triggers a journal checkpoint (invalidating the index),
    // mutationResult(state, { dirtyPages: [] }) must automatically fall back to listAnnotations.
    state.saveCheckpointJournalSteps = 1
    const postSaveNote = makeTextRecord(42, 'Triggers checkpoint on save')
    withOperation(state, 'Edit before checkpoint save', () => {
      upsertTextAnnotation(state, postSaveNote)
    })
    mutationResult(state, { dirtyPages: [42] })
    const checkpointedSave = markDocumentSaved(state)
    assert.equal(checkpointedSave.checkpointed, true, 'expected journal checkpoint when step threshold is reached')
    assert.equal(isAnnotationIndexReady(state), false, 'checkpointDocumentJournal must invalidate annotation index')
    loadedPages = []
    const origCheckpointedLoadPage = state.document.loadPage.bind(state.document)
    state.document.loadPage = ((pageIndex: number) => {
      loadedPages.push(pageIndex)
      return origCheckpointedLoadPage(pageIndex)
    }) as typeof state.document.loadPage
    const afterCheckpointMarkSaved = mutationResult(state, { dirtyPages: [] })
    assert.equal(afterCheckpointMarkSaved.dirty, false)
    assert.equal(isAnnotationIndexReady(state), true, 'fallback listAnnotations must rebuild the index after checkpoint')
    assert.equal(loadedPages.length, pageCount, 'fallback after checkpoint must scan all pages once to rebuild index')
    assertMatchesFreshScan('markSaved fallback after checkpoint', state, afterCheckpointMarkSaved.annotations)
  } finally {
    destroyDocumentState(state)
  }
}

function median(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  return sorted.length % 2 === 0
    ? (sorted[mid - 1]! + sorted[mid]!) / 2
    : sorted[mid]!
}

async function testMarkSavedWorkerReusesAnnotationIndex(): Promise<void> {
  const pageCount = 20
  const pdfBytes = createMultiPagePdf(pageCount)
  const listeners: Array<(event: { data: PdfWorkerRequest }) => void> = []
  const pendingResponses = new Map<string, (response: PdfWorkerResponse) => void>()

  const workerSelf = {
    addEventListener(type: string, listener: (event: { data: PdfWorkerRequest }) => void) {
      if (type === 'message') listeners.push(listener)
    },
    postMessage(response: PdfWorkerResponse) {
      const resolve = pendingResponses.get(response.requestId)
      if (resolve) {
        pendingResponses.delete(response.requestId)
        resolve(response)
      }
    },
  }

  const hadSelf = Object.prototype.hasOwnProperty.call(globalThis, 'self')
  const previousSelf = (globalThis as { self?: unknown }).self
  Object.defineProperty(globalThis, 'self', {
    value: workerSelf,
    configurable: true,
    writable: true,
  })

  const sendWorkerRequest = (request: PdfWorkerRequest): Promise<PdfWorkerResponse> => new Promise((resolve) => {
    pendingResponses.set(request.requestId, resolve)
    for (const listener of listeners) {
      listener({ data: request })
    }
  })

  const originalProtoLoadPage = mupdf.PDFDocument.prototype.loadPage
  try {
    await import('../src/lightweight-office/pdf/mupdf.worker')

    const documentId = 'mark-saved-worker-20p'
    const openResp = await sendWorkerRequest({
      type: 'open',
      requestId: 'req-open',
      documentId,
      data: Uint8Array.from(pdfBytes).buffer,
    })
    assert.equal(openResp.ok, true, 'worker open must succeed')

    const noteOnPage7 = makeTextRecord(7, 'Note before markSaved')
    const upsertResp = await sendWorkerRequest({
      type: 'upsertText',
      requestId: 'req-upsert',
      documentId,
      annotation: noteOnPage7,
    })
    assert.equal(upsertResp.ok, true, 'worker upsertText must succeed')
    const afterUpsert = upsertResp.result as PdfMutationResult
    assert.equal(afterUpsert.dirty, true, 'document must be dirty after upsertText')
    assert.equal(afterUpsert.canUndo, true, 'canUndo must be true after upsertText')
    assert.equal(afterUpsert.annotations.length, 1, 'expected 1 annotation after upsertText')

    let markSavedLoadPageCalls = 0
    mupdf.PDFDocument.prototype.loadPage = function patchedLoadPage(
      this: InstanceType<typeof mupdf.PDFDocument>,
      pageIndex: number,
    ) {
      markSavedLoadPageCalls += 1
      return originalProtoLoadPage.call(this, pageIndex)
    }

    const markSavedResp = await sendWorkerRequest({
      type: 'markSaved',
      requestId: 'req-mark-saved',
      documentId,
    })
    mupdf.PDFDocument.prototype.loadPage = originalProtoLoadPage

    assert.equal(markSavedResp.ok, true, 'worker markSaved must succeed')
    const afterMarkSaved = markSavedResp.result as PdfMutationResult
    assert.equal(afterMarkSaved.dirty, false, 'markSaved must clear dirty flag')
    assert.equal(afterMarkSaved.canUndo, true, 'markSaved must preserve canUndo')
    assert.equal(afterMarkSaved.canRedo, false, 'markSaved must preserve canRedo')
    assert.deepEqual(
      afterMarkSaved.annotations,
      afterUpsert.annotations,
      'markSaved must return annotations identical to pre-save state',
    )
    assert.equal(
      markSavedLoadPageCalls,
      0,
      `markSaved must reuse the incremental annotation index with 0 loadPage calls, got ${markSavedLoadPageCalls}`,
    )

    const closeResp = await sendWorkerRequest({
      type: 'close',
      requestId: 'req-close',
      documentId,
    })
    assert.equal(closeResp.ok, true, 'worker close must succeed')
  } finally {
    mupdf.PDFDocument.prototype.loadPage = originalProtoLoadPage
    if (hadSelf) {
      Object.defineProperty(globalThis, 'self', {
        value: previousSelf,
        configurable: true,
        writable: true,
      })
    } else {
      delete (globalThis as { self?: unknown }).self
    }
  }

  // Edge case: when the annotation index is invalidated (e.g. after journal checkpoint),
  // mutationResult(state, { dirtyPages: [] }) must safely fall back to listAnnotations.
  const fallbackState = createDocumentState(pdfBytes, 'mark-saved-fallback-20p')
  try {
    openResult(fallbackState)
    const note = makeTextRecord(3, 'Note surviving invalidated index')
    withOperation(fallbackState, 'Add note', () => {
      upsertTextAnnotation(fallbackState, note)
    })
    mutationResult(fallbackState, { dirtyPages: [3] })
    invalidateAnnotationIndex(fallbackState)
    assert.equal(isAnnotationIndexReady(fallbackState), false)

    markDocumentSaved(fallbackState)
    const fallbackResult = mutationResult(fallbackState, { dirtyPages: [] })
    assert.equal(fallbackResult.dirty, false)
    assert.equal(isAnnotationIndexReady(fallbackState), true, 'fallback must rebuild annotation index')
    assert.equal(fallbackResult.annotations.length, 1)
    assert.equal(fallbackResult.annotations[0]?.id, note.id)
    assertMatchesFreshScan('markSaved fallback after index invalidation', fallbackState, fallbackResult.annotations)
  } finally {
    destroyDocumentState(fallbackState)
  }
}

interface BenchmarkSummary {
  pageCount: number
  baselineMedianMs: number
  incrementalMedianMs: number
  baselineRssDeltaMiB: number
  incrementalRssDeltaMiB: number
  speedup: number
}

function untrimmedFullLookup(
  doc: InstanceType<typeof mupdf.PDFDocument>,
  annotationId: string,
): { page: InstanceType<typeof mupdf.PDFPage>; annotation: InstanceType<typeof mupdf.PDFAnnotation> } | null {
  for (let pageIndex = 0; pageIndex < doc.countPages(); pageIndex += 1) {
    const page = doc.loadPage(pageIndex)
    let match: InstanceType<typeof mupdf.PDFAnnotation> | undefined
    try {
      const annotations = page.getAnnotations()
      try {
        match = annotations.find((annotation) => annotation.getName() === `WAE:${annotationId}`)
        if (match) return { page, annotation: match }
      } finally {
        for (const annotation of annotations) if (annotation !== match) destroyObject(annotation)
      }
    } finally {
      if (!match) destroyObject(page)
    }
  }
  return null
}

function untrimmedFullList(doc: InstanceType<typeof mupdf.PDFDocument>): number {
  let count = 0
  for (let pageIndex = 0; pageIndex < doc.countPages(); pageIndex += 1) {
    const page = doc.loadPage(pageIndex)
    try {
      const annotations = page.getAnnotations()
      try {
        count += annotations.length
      } finally {
        annotations.forEach(destroyObject)
      }
    } finally {
      destroyObject(page)
    }
  }
  return count
}

function runAbBenchmark(pageCount: number, runs = 5): BenchmarkSummary {
  const pdfBytes = createMultiPagePdf(pageCount)
  const targetPage = Math.floor(pageCount / 2)

  const baselineLatencies: number[] = []
  const baselineState = createDocumentState(pdfBytes, `bench-baseline-${pageCount}`)
  let baselineRssDeltaMiB = 0
  try {
    openResult(baselineState)
    const note = makeTextRecord(targetPage, 'Baseline note')
    withOperation(baselineState, 'Seed baseline', () => {
      upsertTextAnnotation(baselineState, note)
    })
    mutationResult(baselineState, { dirtyPages: [targetPage] })

    const rssStart = process.memoryUsage().rss
    for (let run = 0; run < runs; run += 1) {
      const moved: PdfTextAnnotationRecord = {
        ...note,
        rect: { x: 0.1 + run * 0.02, y: 0.25, width: 0.5, height: 0.12 },
      }
      const t0 = performance.now()
      withOperation(baselineState, 'Baseline move', () => {
        const located = untrimmedFullLookup(baselineState.document, moved.id)
        assert.ok(located)
        try {
          updateAnnotationGeometry(baselineState, moved)
        } finally {
          destroyObject(located.annotation)
          destroyObject(located.page)
        }
      })
      assert.ok(untrimmedFullList(baselineState.document) >= 1)
      baselineLatencies.push(performance.now() - t0)
    }
    baselineRssDeltaMiB = (process.memoryUsage().rss - rssStart) / (1024 * 1024)
  } finally {
    destroyDocumentState(baselineState)
  }

  const incrementalLatencies: number[] = []
  const incState = createDocumentState(pdfBytes, `bench-incremental-${pageCount}`)
  let incrementalRssDeltaMiB = 0
  try {
    openResult(incState)
    const note = makeTextRecord(targetPage, 'Incremental note')
    let seedPage = targetPage
    withOperation(incState, 'Seed incremental', () => {
      seedPage = upsertTextAnnotation(incState, note)
    })
    mutationResult(incState, { dirtyPages: [seedPage] })

    withOperation(incState, 'Warmup move', () => {
      seedPage = updateAnnotationGeometry(incState, {
        ...note,
        rect: { x: 0.11, y: 0.25, width: 0.5, height: 0.12 },
      })
    })
    mutationResult(incState, { dirtyPages: [seedPage] })

    const rssStart = process.memoryUsage().rss
    for (let run = 0; run < runs; run += 1) {
      const moved: PdfTextAnnotationRecord = {
        ...note,
        rect: { x: 0.12 + run * 0.02, y: 0.25, width: 0.5, height: 0.12 },
      }
      const t0 = performance.now()
      let dirtyPage = moved.pageIndex
      withOperation(incState, 'Incremental move', () => {
        dirtyPage = updateAnnotationGeometry(incState, moved)
      })
      mutationResult(incState, { dirtyPages: [dirtyPage] })
      incrementalLatencies.push(performance.now() - t0)
    }
    incrementalRssDeltaMiB = (process.memoryUsage().rss - rssStart) / (1024 * 1024)
  } finally {
    destroyDocumentState(incState)
  }

  const baselineMedianMs = median(baselineLatencies)
  const incrementalMedianMs = median(incrementalLatencies)
  return {
    pageCount,
    baselineMedianMs,
    incrementalMedianMs,
    baselineRssDeltaMiB,
    incrementalRssDeltaMiB,
    speedup: baselineMedianMs / Math.max(incrementalMedianMs, 0.001),
  }
}

function runMarkSavedAbBenchmark(pageCount: number, runs = 5): {
  fullScanMedianMs: number
  incrementalMedianMs: number
  speedup: number
} {
  const pdfBytes = createMultiPagePdf(pageCount)
  const state = createDocumentState(pdfBytes, `bench-marksaved-${pageCount}`)
  try {
    openResult(state)
    const note = makeTextRecord(Math.floor(pageCount / 2), 'Saved note')
    withOperation(state, 'Seed markSaved bench', () => {
      upsertTextAnnotation(state, note)
    })
    mutationResult(state, { dirtyPages: [note.pageIndex] })

    // Warmup both paths.
    markDocumentSaved(state)
    mutationResult(state)
    markDocumentSaved(state)
    mutationResult(state, { dirtyPages: [] })

    const fullScanLatencies: number[] = []
    const incrementalLatencies: number[] = []
    for (let run = 0; run < runs; run += 1) {
      const tFull = performance.now()
      markDocumentSaved(state)
      mutationResult(state)
      fullScanLatencies.push(performance.now() - tFull)

      const tInc = performance.now()
      markDocumentSaved(state)
      mutationResult(state, { dirtyPages: [] })
      incrementalLatencies.push(performance.now() - tInc)
    }

    const fullScanMedianMs = median(fullScanLatencies)
    const incrementalMedianMs = median(incrementalLatencies)
    return {
      fullScanMedianMs,
      incrementalMedianMs,
      speedup: fullScanMedianMs / Math.max(incrementalMedianMs, 0.001),
    }
  } finally {
    destroyDocumentState(state)
  }
}

async function main(): Promise<void> {
  await initializeMuPdf()

  testTargetedLookupParityAndStoreTrimming()
  await testMarkSavedWorkerReusesAnnotationIndex()

  const budgetFactor = Math.max(1, Number(process.env.WAE_PERF_BUDGET_FACTOR ?? '1') || 1)

  for (const pageCount of [200, 500]) {
    const summary = runAbBenchmark(pageCount, 5)
    console.log(
      `[bench ${summary.pageCount}p] baseline=${summary.baselineMedianMs.toFixed(2)}ms `
      + `incremental=${summary.incrementalMedianMs.toFixed(2)}ms `
      + `speedup=${summary.speedup.toFixed(1)}x `
      + `rssDelta(base=${summary.baselineRssDeltaMiB.toFixed(2)}MiB, inc=${summary.incrementalRssDeltaMiB.toFixed(2)}MiB)`,
    )
    assert.ok(
      summary.incrementalMedianMs < summary.baselineMedianMs,
      `${pageCount}p: expected incremental median (${summary.incrementalMedianMs.toFixed(2)}ms) < baseline (${summary.baselineMedianMs.toFixed(2)}ms)`,
    )
    assert.ok(
      summary.incrementalMedianMs < 15 * budgetFactor,
      `${pageCount}p: expected incremental median < ${(15 * budgetFactor).toFixed(2)}ms, got ${summary.incrementalMedianMs.toFixed(2)}ms`,
    )
    assert.ok(
      summary.incrementalRssDeltaMiB <= Math.max(summary.baselineRssDeltaMiB + 2, 8),
      `${pageCount}p: expected incremental RSS growth (${summary.incrementalRssDeltaMiB.toFixed(2)}MiB) to remain bounded`,
    )
  }

  const markSavedBench = runMarkSavedAbBenchmark(500, 5)
  console.log(
    `[bench markSaved 500p] fullScan=${markSavedBench.fullScanMedianMs.toFixed(3)}ms `
    + `incremental=${markSavedBench.incrementalMedianMs.toFixed(3)}ms `
    + `speedup=${markSavedBench.speedup.toFixed(1)}x`,
  )
  assert.ok(
    markSavedBench.incrementalMedianMs < markSavedBench.fullScanMedianMs,
    `markSaved 500p: expected incremental (${markSavedBench.incrementalMedianMs.toFixed(3)}ms) < fullScan (${markSavedBench.fullScanMedianMs.toFixed(3)}ms)`,
  )
  assert.ok(
    markSavedBench.speedup >= 5 / budgetFactor,
    `markSaved 500p: expected at least ${(5 / budgetFactor).toFixed(1)}x speedup, got ${markSavedBench.speedup.toFixed(1)}x`,
  )

  console.log('PASS: PDF incremental annotation index, targeted lookup, store trimming, and A/B benchmarks')
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
