import type {
  PdfAnnotationRecord,
  PdfAuxFontPayload,
  PdfBatchReplaceStep,
  PdfImageAnnotationRecord,
  PdfMarkupAnnotationRecord,
  PdfNormalizedRect,
  PdfNoteAnnotationRecord,
  PdfReviewAnnotationPatch,
  PdfRotation,
  PdfTextAnnotationRecord,
} from './mupdf-protocol'
import { DEFAULT_MAX_JOURNAL_STEPS, MAX_IMAGE_BYTES, MAX_IMAGE_PIXELS, sanitizeHexColor } from './worker/wae-limits'
import { destroyObject, withPdfHandles } from './worker/handles'
import { detectImageMime } from './pdf-image-header'
import { PdfWorkerError, mupdf, trimStore, type OpenDocumentState } from './mupdf-engine'
import { denormalizeQuad, denormalizeRect, getPageRotation, normalizePdfRotation, pageBounds } from './mupdf-geometry'
import { checkpointDocumentJournal, findAnnotationOnPage, findEditableAnnotation, getJournalStepCount, invalidateAnnotationIndex, isAnnotationIndexReady, readWaeRecord, writeMetadata } from './mupdf-annotations'
import { applyStampAppearance, applyTextAppearance, updateStampAppearanceRect, updateTextAppearanceRect } from './mupdf-appearance'
import { collectWaeAnnotationIds, graftPagesWithAnnotations } from './mupdf-graft'
import { removeTargetedPageImage } from './mupdf-image-delete'
import { collectPrunedOutlines, pruneAcroFormForKeptPages, writePrunedOutlines } from './mupdf-content'

/**
 * Temporarily detach all pre-existing `/Annots` entries on a page while running
 * `action` (e.g. `applyRedactions`), then restore them in their original order
 * inside the same `withOperation` journal transaction. Preserves `/AP` streams,
 * `WAE` metadata dictionaries, indirect object IDs, and unrelated `Redact`
 * annotations without re-rasterization.
 */
function withStashedPageAnnotations(
  state: OpenDocumentState,
  pageIndex: number,
  action: (page: InstanceType<typeof mupdf.PDFPage>) => void,
): void {
  const stashed: InstanceType<typeof mupdf.PDFObject>[] = []
  const pageObj = state.document.findPage(pageIndex)
  try {
    const existingAnnots = pageObj.get('Annots')
    try {
      if (existingAnnots.isArray()) {
        for (let i = 0; i < existingAnnots.length; i += 1) {
          stashed.push(existingAnnots.get(i))
        }
      }
    } finally {
      destroyObject(existingAnnots)
    }
    if (stashed.length > 0) {
      pageObj.delete('Annots')
    }
  } catch (error) {
    for (const item of stashed) destroyObject(item)
    throw error
  } finally {
    destroyObject(pageObj)
  }

  try {
    // Load a fresh PDFPage after detaching /Annots so MuPDF's C-side
    // page->annots list contains zero pre-existing annotations during redaction.
    const workPage = state.document.loadPage(pageIndex)
    try {
      action(workPage)
    } finally {
      destroyObject(workPage)
    }
  } finally {
    if (stashed.length > 0) {
      const restorePageObj = state.document.findPage(pageIndex)
      const restored = state.document.newArray()
      try {
        for (const item of stashed) {
          restored.push(item)
        }
        restorePageObj.put('Annots', restored)
      } finally {
        destroyObject(restored)
        destroyObject(restorePageObj)
        for (const item of stashed) destroyObject(item)
      }
    }
  }
}

export function maybeCheckpointDocumentJournal(state: OpenDocumentState): boolean {
  if ((state.journalCheckpointDeferDepth ?? 0) > 0) return false
  const maxSteps = state.maxJournalSteps ?? DEFAULT_MAX_JOURNAL_STEPS
  if (
    Number.isFinite(maxSteps)
    && maxSteps > 0
    && getJournalStepCount(state) >= maxSteps
  ) {
    return checkpointDocumentJournal(state, { markSaved: false })
  }
  return false
}

export function beginJournalBatch(state: OpenDocumentState): void {
  const prevDepth = state.journalCheckpointDeferDepth ?? 0
  state.journalCheckpointDeferDepth = prevDepth + 1
  if (prevDepth === 0) {
    state.journalBatchOperationOpen = false
    state.journalBatchStartPosition = state.journalEnabled && typeof state.document.getJournal === 'function'
      ? state.document.getJournal().position
      : 0
  }
}

export function endJournalBatch(state: OpenDocumentState): boolean {
  const depth = state.journalCheckpointDeferDepth ?? 0
  if (depth > 0) {
    state.journalCheckpointDeferDepth = depth - 1
  }
  if ((state.journalCheckpointDeferDepth ?? 0) === 0) {
    if (state.journalBatchOperationOpen) {
      state.document.endOperation()
      state.journalBatchOperationOpen = false
      state.hasSelectableText = 'unknown'
      state.selectableTextProbedThroughPage = 0
    }
    state.journalBatchStartPosition = undefined
    return maybeCheckpointDocumentJournal(state)
  }
  return false
}

export function undoJournalOperation(
  state: OpenDocumentState,
  options?: { discardRedo?: boolean; rollbackActiveBatch?: boolean },
): { batchRolledBack: boolean } {
  if (!state.journalEnabled) {
    throw new PdfWorkerError('editing-unavailable', 'PDF editing is unavailable')
  }
  let batchRolledBack = false
  if (options?.rollbackActiveBatch && state.journalBatchOperationOpen) {
    state.document.endOperation()
    state.journalBatchOperationOpen = false
    batchRolledBack = true
  }
  if (!state.document.canUndo()) {
    throw new PdfWorkerError('nothing-to-undo', 'There are no edits to undo')
  }
  state.document.undo()
  state.hasSelectableText = 'unknown'
  state.selectableTextProbedThroughPage = 0
  if (options?.discardRedo && typeof state.document.getJournal === 'function') {
    state.maxJournalRedoPosition = state.document.getJournal().position
  }
  return { batchRolledBack }
}

export type PdfWritePermission = 'annotate' | 'edit' | 'assemble'

const WRITE_PERMISSION_ERRORS: Record<PdfWritePermission, { code: string; message: string }> = {
  annotate: {
    code: 'annotation-denied',
    message: 'This PDF does not permit annotation changes',
  },
  edit: {
    code: 'edit-denied',
    message: 'This PDF does not permit content modifications',
  },
  assemble: {
    code: 'assemble-denied',
    message: 'This PDF does not permit page assembly or structural changes',
  },
}

export function withOperation(
  state: OpenDocumentState,
  name: string,
  operation: () => void,
  requiredPermission: PdfWritePermission | readonly PdfWritePermission[] = 'annotate',
): void {
  const required: readonly PdfWritePermission[] = Array.isArray(requiredPermission)
    ? requiredPermission
    : [requiredPermission]
  if (required.length === 0) {
    if (!state.journalEnabled) {
      throw new PdfWorkerError('editing-unavailable', 'PDF editing is unavailable')
    }
  } else {
    for (const permission of required) {
      if (!state.journalEnabled || !state.document.hasPermission(permission)) {
        const denied = WRITE_PERMISSION_ERRORS[permission]
        throw new PdfWorkerError(denied.code, denied.message)
      }
    }
  }
  const canReadJournal = !state.journalBatchOperationOpen && typeof state.document.getJournal === 'function'
  const previousJournal = canReadJournal
    ? state.document.getJournal()
    : null
  const previousPosition = previousJournal?.position ?? (state.journalBatchStartPosition ?? 0)
  const previousStepCount = previousJournal?.steps.length ?? previousPosition
  const inBatch = (state.journalCheckpointDeferDepth ?? 0) > 0
  let openedBatchOperation = false
  if (inBatch && !state.journalBatchOperationOpen) {
    state.document.beginOperation('Agent batch')
    state.journalBatchOperationOpen = true
    openedBatchOperation = true
  }
  state.document.beginOperation(name)
  try {
    operation()
    state.document.endOperation()
    state.maxJournalRedoPosition = null
    state.hasSelectableText = 'unknown'
    state.selectableTextProbedThroughPage = 0
    if (previousPosition < previousStepCount) {
      state.journalEpoch = (state.journalEpoch ?? 0) + 1
    }
    if (
      state.savedJournalPosition !== undefined
      && state.savedJournalPosition !== null
      && previousPosition < state.savedJournalPosition
    ) {
      state.savedJournalPosition = null
    }
  } catch (error) {
    state.document.abandonOperation()
    if (openedBatchOperation && state.journalBatchOperationOpen) {
      state.document.abandonOperation()
      state.journalBatchOperationOpen = false
    }
    state.hasSelectableText = 'unknown'
    state.selectableTextProbedThroughPage = 0
    const currentStepCount = !state.journalBatchOperationOpen && typeof state.document.getJournal === 'function'
      ? state.document.getJournal().steps.length
      : previousStepCount
    if (currentStepCount < previousStepCount) {
      state.journalEpoch = (state.journalEpoch ?? 0) + 1
    }
    if (
      state.savedJournalPosition !== undefined
      && state.savedJournalPosition !== null
      && currentStepCount < state.savedJournalPosition
    ) {
      state.savedJournalPosition = null
    }
    invalidateAnnotationIndex(state)
    throw error
  }
  maybeCheckpointDocumentJournal(state)
}

function openValidatedPdfImage(
  imageData: ArrayBuffer,
  expectedMimeType: PdfImageAnnotationRecord['mimeType'],
): InstanceType<typeof mupdf.Image> {
  if (imageData.byteLength === 0 || imageData.byteLength > MAX_IMAGE_BYTES) {
    throw new PdfWorkerError('image-too-large', 'Images must be no larger than 25 MiB')
  }
  const detectedType = detectImageMime(new Uint8Array(imageData))
  if (!detectedType || detectedType !== expectedMimeType) {
    throw new PdfWorkerError('invalid-image', 'The image MIME type does not match its file signature')
  }
  const image = new mupdf.Image(imageData)
  try {
    if (image.getWidth() * image.getHeight() > MAX_IMAGE_PIXELS) {
      throw new PdfWorkerError('image-too-large', 'Images must contain no more than 40 million pixels')
    }
    return image
  } catch (error) {
    destroyObject(image)
    throw error
  }
}

function attachImageStamp(
  state: OpenDocumentState,
  page: InstanceType<typeof mupdf.PDFPage>,
  record: PdfImageAnnotationRecord,
  image: InstanceType<typeof mupdf.Image>,
): void {
  const annotation = page.createAnnotation('Stamp')
  try {
    annotation.setName(`WAE:${record.id}`)
    applyStampAppearance(state, page, annotation, record, image)
  } finally {
    destroyObject(annotation)
  }
}

export function createImageAnnotation(
  state: OpenDocumentState,
  record: PdfImageAnnotationRecord,
  imageData: ArrayBuffer,
): void {
  const image = openValidatedPdfImage(imageData, record.mimeType)
  try {
    const page = state.document.loadPage(record.pageIndex)
    try {
      attachImageStamp(state, page, record, image)
    } finally {
      destroyObject(page)
    }
  } finally {
    destroyObject(image)
  }
}

function hexToRgbComponents(value: string): [number, number, number] {
  const sanitized = sanitizeHexColor(value, '#ffe066')
  const num = Number.parseInt(sanitized.slice(1), 16)
  return [
    ((num >> 16) & 0xff) / 255,
    ((num >> 8) & 0xff) / 255,
    (num & 0xff) / 255,
  ]
}

function clampOpacity(value: number | undefined, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback
  return Math.min(Math.max(value, 0), 1)
}

function markupRecordSubtype(type: PdfMarkupAnnotationRecord['type'] | PdfNoteAnnotationRecord['type']): 'Highlight' | 'Underline' | 'StrikeOut' | 'Text' {
  switch (type) {
    case 'highlight': return 'Highlight'
    case 'underline': return 'Underline'
    case 'strikeout': return 'StrikeOut'
    case 'note': return 'Text'
  }
}

export function createMarkupAnnotation(
  state: OpenDocumentState,
  record: PdfMarkupAnnotationRecord | PdfNoteAnnotationRecord,
): number {
  if (!Number.isInteger(record.pageIndex) || record.pageIndex < 0 || record.pageIndex >= state.document.countPages()) {
    throw new PdfWorkerError('invalid-page', 'The requested PDF page is out of range')
  }
  const page = state.document.loadPage(record.pageIndex)
  try {
    const subtype = markupRecordSubtype(record.type)
    const annotation = page.createAnnotation(subtype)
    try {
      annotation.setName(`WAE:${record.id}`)
      const now = new Date()
      annotation.setCreationDate(now)
      annotation.setModificationDate(now)
      if (record.type === 'note') {
        annotation.setRect(denormalizeRect(page, record.rect))
        annotation.setIcon(record.icon?.trim() || 'Comment')
      } else {
        const quads = record.quadPoints.length > 0
          ? record.quadPoints.map((quad) => denormalizeQuad(page, quad))
          : (() => {
              const r = denormalizeRect(page, record.rect)
              return [[r[0], r[1], r[2], r[1], r[0], r[3], r[2], r[3]] as [number, number, number, number, number, number, number, number]]
            })()
        annotation.setQuadPoints(quads)
      }
      annotation.setColor(hexToRgbComponents(record.color))
      annotation.setOpacity(clampOpacity(record.opacity, record.type === 'highlight' ? 0.4 : 1))
      annotation.setContents(record.contents ?? '')
      if (record.author?.trim()) {
        annotation.setAuthor(record.author.trim())
      }
      annotation.update()
    } finally {
      destroyObject(annotation)
    }
    return record.pageIndex
  } finally {
    destroyObject(page)
  }
}

export function updateReviewAnnotation(
  state: OpenDocumentState,
  annotationId: string,
  patch: PdfReviewAnnotationPatch,
  pageIndexHint?: number,
): number {
  const located = findEditableAnnotation(state, annotationId, pageIndexHint)
  if (!located) throw new PdfWorkerError('annotation-not-found', 'The annotation no longer exists')
  try {
    const { page, annotation } = located
    if (patch.contents !== undefined) {
      annotation.setContents(patch.contents)
    }
    if (patch.color !== undefined) {
      annotation.setColor(hexToRgbComponents(patch.color))
    }
    if (patch.opacity !== undefined) {
      annotation.setOpacity(clampOpacity(patch.opacity, 1))
    }
    if (patch.author !== undefined) {
      annotation.setAuthor(patch.author)
    }
    if (patch.quadPoints !== undefined && patch.quadPoints.length > 0 && annotation.hasQuadPoints()) {
      annotation.setQuadPoints(patch.quadPoints.map((quad) => denormalizeQuad(page, quad)))
    }
    if (patch.rect !== undefined && annotation.hasRect()) {
      annotation.setRect(denormalizeRect(page, patch.rect))
    }
    annotation.setModificationDate(new Date())
    annotation.update()
    return located.pageIndex
  } finally {
    destroyObject(located.annotation)
    destroyObject(located.page)
  }
}

export function updateAnnotationGeometry(
  state: OpenDocumentState,
  record: PdfAnnotationRecord,
): number {
  const located = findEditableAnnotation(state, record.id, record.pageIndex)
  if (!located) throw new PdfWorkerError('annotation-not-found', 'The annotation no longer exists')
  try {
    if (record.type === 'text') {
      const pageRotation = getPageRotation(located.page)
      const existing = record.appearanceRotation === undefined
        ? readWaeRecord(located.page, located.pageIndex, located.annotation, false)
        : null
      const appearanceRotation = record.appearanceRotation ?? existing?.appearanceRotation ?? pageRotation
      if (appearanceRotation !== pageRotation) {
        updateTextAppearanceRect(state, located.page, located.annotation, {
          ...record,
          appearanceRotation,
        })
      } else {
        applyTextAppearance(state, located.page, located.annotation, record)
      }
    } else if (record.type === 'image') {
      updateStampAppearanceRect(state, located.page, located.annotation, record)
    } else if (located.annotation.hasRect()) {
      located.annotation.setRect(denormalizeRect(located.page, record.rect))
      located.annotation.setModificationDate(new Date())
      located.annotation.update()
    }
    return located.pageIndex
  } finally {
    destroyObject(located.annotation)
    destroyObject(located.page)
  }
}

function resolveExistingTextAppearanceRotation(
  page: InstanceType<typeof mupdf.PDFPage>,
  pageIndex: number,
  annotation: InstanceType<typeof mupdf.PDFAnnotation>,
  record: PdfTextAnnotationRecord,
): PdfTextAnnotationRecord {
  if (record.appearanceRotation !== undefined) return record
  const existing = readWaeRecord(page, pageIndex, annotation, false)
  if (existing?.appearanceRotation === undefined) return record
  return { ...record, appearanceRotation: existing.appearanceRotation }
}

export function upsertTextAnnotation(
  state: OpenDocumentState,
  record: PdfTextAnnotationRecord,
  fontData?: ArrayBuffer,
  auxFonts?: PdfAuxFontPayload[],
): number {
  const indexReady = isAnnotationIndexReady(state)
  const indexedPage = state.annotationPageById?.get(record.id)
  if (indexReady && indexedPage === undefined) {
    const page = state.document.loadPage(record.pageIndex)
    try {
      const existing = findAnnotationOnPage(page, record.pageIndex, record.id)
      if (existing) {
        try {
          const resolved = resolveExistingTextAppearanceRotation(page, record.pageIndex, existing, record)
          applyTextAppearance(state, page, existing, resolved, fontData, auxFonts)
        } finally {
          destroyObject(existing)
        }
        return record.pageIndex
      }
      const annotation = page.createAnnotation('FreeText')
      try {
        annotation.setName(`WAE:${record.id}`)
        annotation.setCreationDate(new Date())
        applyTextAppearance(state, page, annotation, record, fontData, auxFonts)
      } finally {
        destroyObject(annotation)
      }
      return record.pageIndex
    } finally {
      destroyObject(page)
    }
  }

  const located = findEditableAnnotation(state, record.id, record.pageIndex)
  if (located) {
    try {
      const resolved = resolveExistingTextAppearanceRotation(located.page, located.pageIndex, located.annotation, record)
      applyTextAppearance(state, located.page, located.annotation, resolved, fontData, auxFonts)
      return located.pageIndex
    } finally {
      destroyObject(located.annotation)
      destroyObject(located.page)
    }
  }

  const page = state.document.loadPage(record.pageIndex)
  try {
    const annotation = page.createAnnotation('FreeText')
    try {
      annotation.setName(`WAE:${record.id}`)
      annotation.setCreationDate(new Date())
      applyTextAppearance(state, page, annotation, record, fontData, auxFonts)
    } finally {
      destroyObject(annotation)
    }
    return record.pageIndex
  } finally {
    destroyObject(page)
  }
}

/**
 * 直接修改 PDF 正文段落：在同一个 journal 操作内
 * 1) 按各源行的范围抹除原有字形（不涂黑块、不动图片与矢量内容、暂存既有注释）；
 * 2) 在同位置创建 WAE FreeText 注释写入新文字。空文本表示仅抹除。
 */
export function replaceBodyText(
  state: OpenDocumentState,
  pageIndex: number,
  redactionRect: PdfNormalizedRect,
  record: PdfTextAnnotationRecord,
  fontData?: ArrayBuffer,
  redactionRects: PdfNormalizedRect[] = [redactionRect],
  auxFonts?: PdfAuxFontPayload[],
): void {
  if (!Number.isInteger(pageIndex) || pageIndex < 0 || pageIndex >= state.document.countPages()) {
    throw new PdfWorkerError('invalid-page', 'The requested PDF page is out of range')
  }
  // An explicit empty list would create no redactions (erasure skipped) yet still
  // insert the replacement FreeText, leaving the original and new text overlapping.
  // Fall back to the main rect so erasure always happens together with insertion.
  const rects = redactionRects.length > 0 ? redactionRects : [redactionRect]

  // Stash pre-existing /Annots around applyRedactions so overlapping WAE notes,
  // stamps, and unrelated pending Redact annotations are never disturbed.
  withStashedPageAnnotations(state, pageIndex, (workPage) => {
    const redactions: InstanceType<typeof mupdf.PDFAnnotation>[] = []
    try {
      // Redact each source line, so gaps/indents in a paragraph cannot erase nearby text.
      for (const rect of rects) {
        const sourceRect = denormalizeRect(workPage, rect)
        const lineHeight = sourceRect[3] - sourceRect[1]
        const padding = Math.min(1, Math.max(0.2, lineHeight * 0.12))
        const redaction = workPage.createAnnotation('Redact')
        redactions.push(redaction)
        redaction.setRect([
          sourceRect[0] - padding, sourceRect[1] - padding,
          sourceRect[2] + padding, sourceRect[3] + padding,
        ])
        redaction.update()
      }
      // black_boxes=false：不绘制填充块；图片/矢量保持原样（NONE）；只移除文字。
      workPage.applyRedactions(
        false,
        mupdf.PDFPage.REDACT_IMAGE_NONE,
        mupdf.PDFPage.REDACT_LINE_ART_NONE,
        mupdf.PDFPage.REDACT_TEXT_REMOVE,
      )
    } finally {
      // applyRedactions 会一并删除 Redact 注释本身；这里兜底释放引用。
      for (const redaction of redactions) {
        try {
          workPage.deleteAnnotation(redaction)
        } catch {
          // 注释已被 applyRedactions 移除。
        }
        destroyObject(redaction)
      }
    }
  })

  if (record.text) {
    // Load a fresh PDFPage after /Annots restoration so the new FreeText
    // appends cleanly to the restored annotation list.
    const page = state.document.loadPage(pageIndex)
    try {
      const annotation = page.createAnnotation('FreeText')
      try {
        annotation.setName(`WAE:${record.id}`)
        annotation.setCreationDate(new Date())
        applyTextAppearance(state, page, annotation, record, fontData, auxFonts)
      } finally {
        destroyObject(annotation)
      }
    } finally {
      destroyObject(page)
    }
  }
}

export function batchReplaceText(
  state: OpenDocumentState,
  steps: PdfBatchReplaceStep[],
): number[] {
  const dirtyPages = new Set<number>()
  for (const step of steps) {
    if (step.kind === 'annotation') {
      const pageIndex = upsertTextAnnotation(state, step.annotation, step.fontData, step.auxFonts)
      dirtyPages.add(pageIndex)
    } else if (step.kind === 'delete') {
      const pageIndex = deleteAnnotation(state, step.annotationId)
      dirtyPages.add(pageIndex)
    } else {
      replaceBodyText(
        state,
        step.pageIndex,
        step.redactionRect,
        step.annotation,
        step.fontData,
        step.redactionRects,
        step.auxFonts,
      )
      dirtyPages.add(step.pageIndex)
    }
  }
  return [...dirtyPages]
}

export function deleteAnnotation(state: OpenDocumentState, annotationId: string): number {
  const pageIndexHint = state.annotationPageById?.get(annotationId)
  const located = findEditableAnnotation(state, annotationId, pageIndexHint)
  if (!located) throw new PdfWorkerError('annotation-not-found', 'The annotation no longer exists')
  try {
    located.page.deleteAnnotation(located.annotation)
    return located.pageIndex
  } finally {
    destroyObject(located.annotation)
    destroyObject(located.page)
  }
}

export function deletePageImage(
  state: OpenDocumentState,
  pageIndex: number,
  rect: PdfNormalizedRect,
): void {
  if (!Number.isInteger(pageIndex) || pageIndex < 0 || pageIndex >= state.document.countPages()) {
    throw new PdfWorkerError('invalid-page', 'The requested PDF page is out of range')
  }
  removeTargetedPageImage(state, pageIndex, rect, withStashedPageAnnotations)
}

export function replacePageImage(
  state: OpenDocumentState,
  pageIndex: number,
  rect: PdfNormalizedRect,
  record: PdfImageAnnotationRecord,
  imageData: ArrayBuffer,
): void {
  if (!Number.isInteger(pageIndex) || pageIndex < 0 || pageIndex >= state.document.countPages()) {
    throw new PdfWorkerError('invalid-page', 'The requested PDF page is out of range')
  }
  const image = openValidatedPdfImage(imageData, record.mimeType)
  try {
    // Use targeted content-stream removal + annotation stashing (#300) so overlapping
    // WAE notes/stamps and adjacent embedded images are never destroyed.
    removeTargetedPageImage(state, pageIndex, rect, withStashedPageAnnotations)

    const page = state.document.loadPage(pageIndex)
    try {
      const normalizedRecord: PdfImageAnnotationRecord = {
        ...record,
        pageIndex,
      }
      attachImageStamp(state, page, normalizedRecord, image)
    } finally {
      destroyObject(page)
    }
  } finally {
    destroyObject(image)
  }
}

export function replaceImageAnnotation(
  state: OpenDocumentState,
  record: PdfImageAnnotationRecord,
  imageData: ArrayBuffer,
): number {
  if (imageData.byteLength === 0 || imageData.byteLength > MAX_IMAGE_BYTES) {
    throw new PdfWorkerError('image-too-large', 'Images must be no larger than 25 MiB')
  }
  const detectedType = detectImageMime(new Uint8Array(imageData))
  if (!detectedType || detectedType !== record.mimeType) {
    throw new PdfWorkerError('invalid-image', 'The image MIME type does not match its file signature')
  }
  const located = findEditableAnnotation(state, record.id, record.pageIndex)
  if (!located) throw new PdfWorkerError('annotation-not-found', 'The annotation no longer exists')
  try {
    if (located.annotation.getType() !== 'Stamp') {
      throw new PdfWorkerError('invalid-annotation', 'Only image annotations can be replaced')
    }
    const image = new mupdf.Image(imageData)
    try {
      if (image.getWidth() * image.getHeight() > MAX_IMAGE_PIXELS) {
        throw new PdfWorkerError('image-too-large', 'Images must contain no more than 40 million pixels')
      }
      const normalizedRecord: PdfImageAnnotationRecord = {
        ...record,
        pageIndex: located.pageIndex,
      }
      applyStampAppearance(state, located.page, located.annotation, normalizedRecord, image)
      return located.pageIndex
    } finally {
      destroyObject(image)
    }
  } finally {
    destroyObject(located.annotation)
    destroyObject(located.page)
  }
}

export function rotatePages(
  state: OpenDocumentState,
  pageIndices: number[],
  delta: 90 | 180 | 270,
): void {
  if (delta !== 90 && delta !== 180 && delta !== 270) {
    throw new PdfWorkerError('invalid-rotation', 'Rotation delta must be 90, 180, or 270 degrees')
  }
  const count = state.document.countPages()
  if (!Array.isArray(pageIndices) || pageIndices.length === 0) {
    throw new PdfWorkerError('invalid-page', 'At least one PDF page must be specified')
  }
  const unique: number[] = []
  const seen = new Set<number>()
  for (const pageIndex of pageIndices) {
    if (!Number.isInteger(pageIndex) || pageIndex < 0 || pageIndex >= count) {
      throw new PdfWorkerError('invalid-page', 'The requested PDF page is out of range')
    }
    if (!seen.has(pageIndex)) {
      seen.add(pageIndex)
      unique.push(pageIndex)
    }
  }
  for (const pageIndex of unique) {
    let previousRotation: PdfRotation = 0
    withPdfHandles((own) => {
      const pageObj = own(state.document.findPage(pageIndex))
      const rotateObj = own(pageObj.getInheritable('Rotate'))
      const current = rotateObj.isNumber() ? rotateObj.asNumber() : 0
      previousRotation = normalizePdfRotation(current)
      const next = (((current + delta) % 360) + 360) % 360
      pageObj.put('Rotate', own(state.document.newInteger(next)))
    })
    // Keep each existing WAE annotation's PDF user-space /Rect and /AP /N
    // unchanged so MuPDF rotates it naturally with /Rotate, and synchronize
    // only WAE.Payload.rect (preserving appearanceRotation) to the new visual rect.
    const page = state.document.loadPage(pageIndex)
    try {
      const annotations = page.getAnnotations()
      try {
        for (const annotation of annotations) {
          const record = readWaeRecord(page, pageIndex, annotation, false, previousRotation)
          if (record) {
            writeMetadata(state, annotation, record)
          }
        }
      } finally {
        annotations.forEach(destroyObject)
      }
    } finally {
      destroyObject(page)
    }
  }
  invalidateAnnotationIndex(state)
}

const DEFAULT_BLANK_PAGE_WIDTH = 595
const DEFAULT_BLANK_PAGE_HEIGHT = 842

export function insertBlankPage(
  state: OpenDocumentState,
  index: number,
  width?: number,
  height?: number,
): void {
  const count = state.document.countPages()
  if (!Number.isInteger(index) || index < 0 || index > count) {
    throw new PdfWorkerError('invalid-page', 'The target page insertion index is out of range')
  }
  let pageWidth = typeof width === 'number' && Number.isFinite(width) && width > 0 ? width : 0
  let pageHeight = typeof height === 'number' && Number.isFinite(height) && height > 0 ? height : 0
  if ((pageWidth <= 0 || pageHeight <= 0) && count > 0) {
    const refIndex = Math.min(Math.max(index - 1, 0), count - 1)
    const refPage = state.document.loadPage(refIndex)
    try {
      const bounds = pageBounds(refPage)
      pageWidth = bounds[2] - bounds[0]
      pageHeight = bounds[3] - bounds[1]
    } finally {
      destroyObject(refPage)
    }
  }
  if (pageWidth <= 0 || pageHeight <= 0) {
    pageWidth = DEFAULT_BLANK_PAGE_WIDTH
    pageHeight = DEFAULT_BLANK_PAGE_HEIGHT
  }
  withPdfHandles((own) => {
    const resources = own(state.document.newDictionary())
    const pageObj = own(state.document.addPage([0, 0, pageWidth, pageHeight], 0, resources, ''))
    const cropBox = own(state.document.newArray())
    cropBox.push(own(state.document.newReal(0)))
    cropBox.push(own(state.document.newReal(0)))
    cropBox.push(own(state.document.newReal(pageWidth)))
    cropBox.push(own(state.document.newReal(pageHeight)))
    pageObj.put('CropBox', cropBox)
    state.document.insertPage(index, pageObj)
  })
  invalidateAnnotationIndex(state)
}

const MAX_ACTION_CHAIN_DEPTH = 32

function isDanglingDestArray(
  destObj: InstanceType<typeof mupdf.PDFObject>,
  deletedPageIndirects: ReadonlySet<number>,
): boolean {
  if (!destObj.isArray() || destObj.length === 0) {
    return false
  }
  return withPdfHandles((own) => {
    const first = own(destObj.get(0))
    return first.isIndirect() && deletedPageIndirects.has(first.asIndirect())
  })
}

function isDanglingGoToAction(
  actionObj: InstanceType<typeof mupdf.PDFObject>,
  deletedPageIndirects: ReadonlySet<number>,
): boolean {
  return withPdfHandles((own) => {
    const subtype = own(actionObj.get('S'))
    if (!subtype.isName() || subtype.asName() !== 'GoTo') {
      return false
    }
    const dest = own(actionObj.get('D'))
    return isDanglingDestArray(dest, deletedPageIndirects)
  })
}

function pruneActionNextInPlace(
  doc: InstanceType<typeof mupdf.PDFDocument>,
  actionObj: InstanceType<typeof mupdf.PDFObject>,
  deletedPageIndirects: ReadonlySet<number>,
  visited: Set<number>,
  depth: number,
): void {
  if (depth >= MAX_ACTION_CHAIN_DEPTH) {
    return
  }
  withPdfHandles((own) => {
    const nextObj = own(actionObj.get('Next'))
    if (nextObj.isNull()) {
      return
    }
    if (nextObj.isDictionary()) {
      const replacement = pruneActionNode(doc, nextObj, deletedPageIndirects, visited, depth + 1, own)
      if (replacement === null) {
        actionObj.delete('Next')
      } else if (replacement !== nextObj) {
        actionObj.put('Next', replacement)
      }
      return
    }
    if (nextObj.isArray()) {
      const newNext = own(doc.newArray())
      let changed = false
      for (let i = 0; i < nextObj.length; i += 1) {
        const entry = own(nextObj.get(i))
        if (entry.isDictionary()) {
          const replacement = pruneActionNode(doc, entry, deletedPageIndirects, visited, depth + 1, own)
          if (replacement === null) {
            changed = true
          } else {
            if (replacement !== entry) {
              changed = true
            }
            newNext.push(replacement)
          }
        } else {
          newNext.push(entry)
        }
      }
      if (changed) {
        if (newNext.length > 0) {
          actionObj.put('Next', newNext)
        } else {
          actionObj.delete('Next')
        }
      }
    }
  })
}

function pruneActionNode(
  doc: InstanceType<typeof mupdf.PDFDocument>,
  actionObj: InstanceType<typeof mupdf.PDFObject>,
  deletedPageIndirects: ReadonlySet<number>,
  visited: Set<number>,
  depth: number,
  own: <V extends { destroy(): void }>(handle: V) => V,
): InstanceType<typeof mupdf.PDFObject> | null {
  if (depth >= MAX_ACTION_CHAIN_DEPTH || !actionObj.isDictionary()) {
    return null
  }
  const indirect = actionObj.isIndirect() ? actionObj.asIndirect() : null
  if (indirect !== null) {
    if (visited.has(indirect)) {
      return null
    }
    visited.add(indirect)
  }
  try {
    pruneActionNextInPlace(doc, actionObj, deletedPageIndirects, visited, depth)
    if (!isDanglingGoToAction(actionObj, deletedPageIndirects)) {
      return actionObj
    }
    const survivingNext = own(actionObj.get('Next'))
    if (survivingNext.isDictionary()) {
      return survivingNext
    }
    if (survivingNext.isArray() && survivingNext.length > 0) {
      const firstSurviving = own(survivingNext.get(0))
      if (firstSurviving.isDictionary()) {
        return firstSurviving
      }
    }
    return null
  } finally {
    if (indirect !== null) {
      visited.delete(indirect)
    }
  }
}

function pruneDanglingLinkAnnotation(
  doc: InstanceType<typeof mupdf.PDFDocument>,
  annot: InstanceType<typeof mupdf.PDFObject>,
  deletedPageIndirects: ReadonlySet<number>,
): void {
  withPdfHandles((own) => {
    const subtype = own(annot.get('Subtype'))
    if (!subtype.isName() || subtype.asName() !== 'Link') {
      return
    }
    const dest = own(annot.get('Dest'))
    if (isDanglingDestArray(dest, deletedPageIndirects)) {
      annot.delete('Dest')
    }
    const action = own(annot.get('A'))
    if (action.isDictionary()) {
      const replacement = pruneActionNode(doc, action, deletedPageIndirects, new Set(), 0, own)
      if (replacement === null) {
        annot.delete('A')
      } else if (replacement !== action) {
        annot.put('A', replacement)
      }
    }
  })
}

export function deletePages(
  state: OpenDocumentState,
  pageIndices: number[],
): void {
  const count = state.document.countPages()
  if (!Array.isArray(pageIndices) || pageIndices.length === 0) {
    throw new PdfWorkerError('invalid-page', 'At least one PDF page must be selected')
  }
  const unique: number[] = []
  const seen = new Set<number>()
  for (const pageIndex of pageIndices) {
    if (!Number.isInteger(pageIndex) || pageIndex < 0 || pageIndex >= count) {
      throw new PdfWorkerError('invalid-page', 'The requested PDF page is out of range')
    }
    if (!seen.has(pageIndex)) {
      seen.add(pageIndex)
      unique.push(pageIndex)
    }
  }
  if (unique.length >= count) {
    throw new PdfWorkerError('cannot-delete-last-page', 'Cannot delete the last remaining page of a PDF document')
  }

  const keptPageIndices: number[] = []
  for (let i = 0; i < count; i += 1) {
    if (!seen.has(i)) {
      keptPageIndices.push(i)
    }
  }
  const prunedOutlines = collectPrunedOutlines(state.document, keptPageIndices)
  const deletedPageIndirects = new Set<number>()
  for (const pageIndex of unique) {
    withPdfHandles((own) => {
      const pageObj = own(state.document.findPage(pageIndex))
      if (pageObj.isIndirect()) {
        deletedPageIndirects.add(pageObj.asIndirect())
      }
    })
  }

  unique.sort((a, b) => b - a)
  for (const pageIndex of unique) {
    state.document.deletePage(pageIndex)
  }

  withPdfHandles((own) => {
    const trailer = own(state.document.getTrailer())
    const root = own(trailer.get('Root'))
    if (root.isDictionary() && prunedOutlines.hadOutlines) {
      writePrunedOutlines(state.document, root, prunedOutlines.nodes)
    }

    const keptAnnotIndirects = new Set<number>()
    const remainingCount = state.document.countPages()
    for (let pageIndex = 0; pageIndex < remainingCount; pageIndex += 1) {
      withPdfHandles((ownPage) => {
        const pageObj = ownPage(state.document.findPage(pageIndex))
        const annots = ownPage(pageObj.get('Annots'))
        if (!annots.isArray()) {
          return
        }
        for (let i = 0; i < annots.length; i += 1) {
          const annot = ownPage(annots.get(i))
          if (annot.isIndirect()) {
            keptAnnotIndirects.add(annot.asIndirect())
          }
          if (deletedPageIndirects.size > 0 && annot.isDictionary()) {
            pruneDanglingLinkAnnotation(state.document, annot, deletedPageIndirects)
          }
        }
      })
    }

    if (root.isDictionary()) {
      pruneAcroFormForKeptPages(state.document, root, keptAnnotIndirects)
    }
  })

  invalidateAnnotationIndex(state)
}

function materializeInheritedPageAttributes(
  document: InstanceType<typeof mupdf.PDFDocument>,
  pageObj: InstanceType<typeof mupdf.PDFObject>,
  own: <V extends { destroy(): void }>(handle: V) => V,
): void {
  const directMediaBox = own(pageObj.get('MediaBox'))
  if (directMediaBox.isNull()) {
    const inheritedMediaBox = own(pageObj.getInheritable('MediaBox'))
    if (!inheritedMediaBox.isNull()) {
      pageObj.put('MediaBox', inheritedMediaBox)
    }
  }

  const directCropBox = own(pageObj.get('CropBox'))
  if (directCropBox.isNull()) {
    const inheritedCropBox = own(pageObj.getInheritable('CropBox'))
    if (!inheritedCropBox.isNull()) {
      pageObj.put('CropBox', inheritedCropBox)
    } else {
      const effectiveMediaBox = own(pageObj.get('MediaBox'))
      if (!effectiveMediaBox.isNull()) {
        pageObj.put('CropBox', effectiveMediaBox)
      }
    }
  }

  const directRotate = own(pageObj.get('Rotate'))
  if (directRotate.isNull()) {
    const inheritedRotate = own(pageObj.getInheritable('Rotate'))
    const rotation = inheritedRotate.isNumber() ? inheritedRotate.asNumber() : 0
    pageObj.put('Rotate', own(document.newInteger(rotation)))
  }

  const directResources = own(pageObj.get('Resources'))
  if (directResources.isNull()) {
    const inheritedResources = own(pageObj.getInheritable('Resources'))
    if (!inheritedResources.isNull()) {
      if (!inheritedResources.isIndirect() && inheritedResources.isDictionary()) {
        const copiedResources = own(document.newDictionary())
        inheritedResources.forEach((value, key) => {
          const ownedValue = own(value)
          if (typeof key === 'string') {
            copiedResources.put(key, ownedValue)
          }
        })
        pageObj.put('Resources', copiedResources)
      } else {
        pageObj.put('Resources', inheritedResources)
      }
    }
  }
}

export function reorderPages(
  state: OpenDocumentState,
  order: number[],
): void {
  const count = state.document.countPages()
  if (!Array.isArray(order) || order.length !== count) {
    throw new PdfWorkerError('invalid-page-order', 'Page order must contain every page exactly once')
  }
  const seen = new Set<number>()
  for (const index of order) {
    if (!Number.isInteger(index) || index < 0 || index >= count || seen.has(index)) {
      throw new PdfWorkerError('invalid-page-order', 'Page order must be a valid permutation of existing pages')
    }
    seen.add(index)
  }
  const currentOrder = Array.from({ length: count }, (_, i) => i)
  for (let targetPos = 0; targetPos < order.length; targetPos += 1) {
    const desiredOriginal = order[targetPos]!
    const currentPos = currentOrder.indexOf(desiredOriginal)
    if (currentPos === targetPos) continue
    withPdfHandles((own) => {
      const pageObj = own(state.document.findPage(currentPos))
      materializeInheritedPageAttributes(state.document, pageObj, own)
      state.document.insertPage(targetPos, pageObj)
      state.document.deletePage(currentPos + 1)
    })
    currentOrder.splice(currentPos, 1)
    currentOrder.splice(targetPos, 0, desiredOriginal)
  }
  invalidateAnnotationIndex(state)
}

const MERGE_GRAFT_SHRINK_INTERVAL = 10

export function mergePdf(
  state: OpenDocumentState,
  data: ArrayBuffer,
  insertAt?: number,
): void {
  if (!state.document.hasPermission('assemble')) {
    throw new PdfWorkerError('assemble-denied', 'This PDF does not allow assembling or merging pages')
  }
  if (!(data instanceof ArrayBuffer) || data.byteLength === 0) {
    throw new PdfWorkerError('invalid-pdf', 'The PDF file to merge is empty or invalid')
  }
  const count = state.document.countPages()
  const targetIndex = insertAt === undefined ? count : insertAt
  if (!Number.isInteger(targetIndex) || targetIndex < 0 || targetIndex > count) {
    throw new PdfWorkerError('invalid-page', 'The merge insertion index is out of range')
  }
  let sourceDoc: InstanceType<typeof mupdf.PDFDocument>
  try {
    sourceDoc = new mupdf.PDFDocument(data)
  } catch (error) {
    throw new PdfWorkerError(
      'invalid-pdf',
      error instanceof Error ? error.message : 'Could not open the PDF to merge',
    )
  }
  try {
    const needsPassword = sourceDoc.needsPassword()
    const encryption = needsPassword
      ? undefined
      : sourceDoc.getMetaData(mupdf.Document.META_ENCRYPTION)?.trim().toLowerCase()
    if (needsPassword || (encryption && encryption !== 'none')) {
      throw new PdfWorkerError('password-required', 'Encrypted PDFs cannot be merged directly')
    }
    if (!sourceDoc.hasPermission('copy') || !sourceDoc.hasPermission('assemble')) {
      throw new PdfWorkerError(
        'copy-not-permitted',
        'This PDF does not allow copying or assembling pages for merge',
      )
    }
    const sourceCount = sourceDoc.countPages()
    if (sourceCount <= 0) {
      throw new PdfWorkerError('invalid-pdf', 'The selected PDF has no pages to merge')
    }
    const usedWaeIds = collectWaeAnnotationIds(state.document)
    const pages = Array.from({ length: sourceCount }, (_, i) => ({
      sourcePageIndex: i,
      destPageIndex: targetIndex + i,
    }))
    graftPagesWithAnnotations({
      destDoc: state.document,
      sourceDoc,
      pages,
      shrinkInterval: MERGE_GRAFT_SHRINK_INTERVAL,
      usedWaeIds,
    })
  } finally {
    destroyObject(sourceDoc)
    trimStore(0)
  }
  invalidateAnnotationIndex(state)
}
