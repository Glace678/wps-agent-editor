import type { PdfAnnotationRecord, PdfAuxFontPayload, PdfBatchReplaceStep, PdfImageAnnotationRecord, PdfNormalizedRect, PdfTextAnnotationRecord } from './mupdf-protocol'
import { DEFAULT_MAX_JOURNAL_STEPS, MAX_IMAGE_BYTES, MAX_IMAGE_PIXELS } from './worker/wae-limits'
import { destroyObject, withPdfHandles } from './worker/handles'
import { detectImageMime } from './pdf-image-header'
import { PdfWorkerError, mupdf, trimStore, type OpenDocumentState } from './mupdf-engine'
import { denormalizeRect, pageBounds } from './mupdf-geometry'
import { checkpointDocumentJournal, findAnnotationOnPage, findEditableAnnotation, getJournalStepCount, invalidateAnnotationIndex, isAnnotationIndexReady, readWaeRecord } from './mupdf-annotations'
import { applyStampAppearance, applyTextAppearance, reorientExistingAnnotationAppearance, updateStampAppearanceRect } from './mupdf-appearance'
import { removeTargetedPageImage } from './mupdf-image-delete'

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

export function withOperation(
  state: OpenDocumentState,
  name: string,
  operation: () => void,
): void {
  if (!state.journalEnabled || !state.document.hasPermission('annotate')) {
    throw new PdfWorkerError('annotation-denied', 'This PDF does not permit annotation changes')
  }
  const previousPosition = typeof state.document.getJournal === 'function'
    ? state.document.getJournal().position
    : 0
  state.document.beginOperation(name)
  try {
    operation()
    state.document.endOperation()
    if (
      state.savedJournalPosition !== undefined
      && state.savedJournalPosition !== null
      && previousPosition < state.savedJournalPosition
    ) {
      state.savedJournalPosition = null
    }
  } catch (error) {
    state.document.abandonOperation()
    if (
      state.savedJournalPosition !== undefined
      && state.savedJournalPosition !== null
      && typeof state.document.getJournal === 'function'
      && state.document.getJournal().steps.length < state.savedJournalPosition
    ) {
      state.savedJournalPosition = null
    }
    invalidateAnnotationIndex(state)
    throw error
  }
  const maxSteps = state.maxJournalSteps ?? DEFAULT_MAX_JOURNAL_STEPS
  if (
    !state.encrypted
    && Number.isFinite(maxSteps)
    && maxSteps > 0
    && getJournalStepCount(state) >= maxSteps
  ) {
    checkpointDocumentJournal(state, { markSaved: false })
  }
}

export function createImageAnnotation(
  state: OpenDocumentState,
  record: PdfImageAnnotationRecord,
  imageData: ArrayBuffer,
): void {
  if (imageData.byteLength === 0 || imageData.byteLength > MAX_IMAGE_BYTES) {
    throw new PdfWorkerError('image-too-large', 'Images must be no larger than 25 MiB')
  }
  const detectedType = detectImageMime(new Uint8Array(imageData))
  if (!detectedType || detectedType !== record.mimeType) {
    throw new PdfWorkerError('invalid-image', 'The image MIME type does not match its file signature')
  }
  const page = state.document.loadPage(record.pageIndex)
  try {
    const image = new mupdf.Image(imageData)
    try {
      if (image.getWidth() * image.getHeight() > MAX_IMAGE_PIXELS) {
        throw new PdfWorkerError('image-too-large', 'Images must contain no more than 40 million pixels')
      }
      const annotation = page.createAnnotation('Stamp')
      try {
        annotation.setName(`WAE:${record.id}`)
        applyStampAppearance(state, page, annotation, record, image)
      } finally {
        destroyObject(annotation)
      }
    } finally {
      destroyObject(image)
    }
  } finally {
    destroyObject(page)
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
      applyTextAppearance(state, located.page, located.annotation, record)
    } else {
      updateStampAppearanceRect(state, located.page, located.annotation, record)
    }
    return located.pageIndex
  } finally {
    destroyObject(located.annotation)
    destroyObject(located.page)
  }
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
          applyTextAppearance(state, page, existing, record, fontData, auxFonts)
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
      applyTextAppearance(state, located.page, located.annotation, record, fontData, auxFonts)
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
  if (imageData.byteLength === 0 || imageData.byteLength > MAX_IMAGE_BYTES) {
    throw new PdfWorkerError('image-too-large', 'Images must be no larger than 25 MiB')
  }
  const detectedType = detectImageMime(new Uint8Array(imageData))
  if (!detectedType || detectedType !== record.mimeType) {
    throw new PdfWorkerError('invalid-image', 'The image MIME type does not match its file signature')
  }
  const image = new mupdf.Image(imageData)
  try {
    if (image.getWidth() * image.getHeight() > MAX_IMAGE_PIXELS) {
      throw new PdfWorkerError('image-too-large', 'Images must contain no more than 40 million pixels')
    }
    // Use targeted content-stream removal + annotation stashing (#300) so overlapping
    // WAE notes/stamps and adjacent embedded images are never destroyed.
    removeTargetedPageImage(state, pageIndex, rect, withStashedPageAnnotations)

    const page = state.document.loadPage(pageIndex)
    try {
      const normalizedRecord: PdfImageAnnotationRecord = {
        ...record,
        pageIndex,
      }
      const annotation = page.createAnnotation('Stamp')
      try {
        annotation.setName(`WAE:${normalizedRecord.id}`)
        // Build rotated-page-safe appearance stream (#287).
        applyStampAppearance(state, page, annotation, normalizedRecord, image)
      } finally {
        destroyObject(annotation)
      }
    } finally {
      destroyObject(page)
    }
  } finally {
    destroyObject(image)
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
    withPdfHandles((own) => {
      const pageObj = own(state.document.findPage(pageIndex))
      const rotateObj = own(pageObj.getInheritable('Rotate'))
      const current = rotateObj.isNumber() ? rotateObj.asNumber() : 0
      const next = (((current + delta) % 360) + 360) % 360
      pageObj.put('Rotate', own(state.document.newInteger(next)))
    })
    // Re-orient existing WAE annotation appearances on this page for the new /Rotate.
    const page = state.document.loadPage(pageIndex)
    try {
      const annotations = page.getAnnotations()
      try {
        for (const annotation of annotations) {
          const record = readWaeRecord(page, pageIndex, annotation, false)
          if (record) {
            reorientExistingAnnotationAppearance(state, page, annotation, record)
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
  unique.sort((a, b) => b - a)
  for (const pageIndex of unique) {
    state.document.deletePage(pageIndex)
  }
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
    if (sourceDoc.needsPassword()) {
      throw new PdfWorkerError('password-required', 'Encrypted PDFs cannot be merged directly')
    }
    const sourceCount = sourceDoc.countPages()
    if (sourceCount <= 0) {
      throw new PdfWorkerError('invalid-pdf', 'The selected PDF has no pages to merge')
    }
    for (let i = 0; i < sourceCount; i += 1) {
      state.document.graftPage(targetIndex + i, sourceDoc, i)
      if ((i + 1) % MERGE_GRAFT_SHRINK_INTERVAL === 0) {
        trimStore(0)
      }
    }
  } finally {
    destroyObject(sourceDoc)
    trimStore(0)
  }
  invalidateAnnotationIndex(state)
}
