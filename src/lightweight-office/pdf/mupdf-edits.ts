import type { PdfAnnotationRecord, PdfAuxFontPayload, PdfImageAnnotationRecord, PdfNormalizedRect, PdfTextAnnotationRecord } from './mupdf-protocol'
import { MAX_IMAGE_BYTES, MAX_IMAGE_PIXELS } from './worker/wae-limits'
import { destroyObject } from './worker/handles'
import { detectImageMime } from './pdf-image-header'
import { PdfWorkerError, mupdf, type OpenDocumentState } from './mupdf-engine'
import { denormalizeRect } from './mupdf-geometry'
import { findAnnotationOnPage, findEditableAnnotation, invalidateAnnotationIndex, isAnnotationIndexReady, writeMetadata } from './mupdf-annotations'
import { applyTextAppearance } from './mupdf-appearance'

export function withOperation(
  state: OpenDocumentState,
  name: string,
  operation: () => void,
): void {
  if (!state.journalEnabled || !state.document.hasPermission('annotate')) {
    throw new PdfWorkerError('annotation-denied', 'This PDF does not permit annotation changes')
  }
  state.document.beginOperation(name)
  try {
    operation()
    state.document.endOperation()
  } catch (error) {
    state.document.abandonOperation()
    invalidateAnnotationIndex(state)
    throw error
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
        annotation.setRect(denormalizeRect(page, record.rect))
        annotation.setStampImage(image)
        annotation.setFlags(annotation.getFlags() | mupdf.PDFAnnotation.IS_PRINT)
        annotation.setModificationDate(new Date())
        annotation.update()
        writeMetadata(state, annotation, record)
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
      located.annotation.setRect(denormalizeRect(located.page, record.rect))
      located.annotation.setModificationDate(new Date())
      located.annotation.update()
      writeMetadata(state, located.annotation, record)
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
 * 1) 按各源行的范围抹除原有字形（不涂黑块、不动图片与矢量内容）；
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
  // An explicit empty list would create no redactions (erasure skipped) yet still
  // insert the replacement FreeText, leaving the original and new text overlapping.
  // Fall back to the main rect so erasure always happens together with insertion.
  const rects = redactionRects.length > 0 ? redactionRects : [redactionRect]
  const page = state.document.loadPage(pageIndex)
  try {
    const redactions: InstanceType<typeof mupdf.PDFAnnotation>[] = []
    try {
      // Redact each source line, so gaps/indents in a paragraph cannot erase nearby text.
      for (const rect of rects) {
        const sourceRect = denormalizeRect(page, rect)
        const lineHeight = sourceRect[3] - sourceRect[1]
        const padding = Math.min(1, Math.max(0.2, lineHeight * 0.12))
        const redaction = page.createAnnotation('Redact')
        redactions.push(redaction)
        redaction.setRect([
          sourceRect[0] - padding, sourceRect[1] - padding,
          sourceRect[2] + padding, sourceRect[3] + padding,
        ])
        redaction.update()
      }
      // black_boxes=false：不绘制填充块；图片/矢量保持原样（NONE）；只移除文字。
      page.applyRedactions(
        false,
        mupdf.PDFPage.REDACT_IMAGE_NONE,
        mupdf.PDFPage.REDACT_LINE_ART_NONE,
        mupdf.PDFPage.REDACT_TEXT_REMOVE,
      )
    } finally {
      // applyRedactions 会一并删除 Redact 注释本身；这里兜底释放引用。
      for (const redaction of redactions) {
        try {
          page.deleteAnnotation(redaction)
        } catch {
          // 注释已被 applyRedactions 移除。
        }
        destroyObject(redaction)
      }
    }

    if (record.text) {
      const annotation = page.createAnnotation('FreeText')
      try {
        annotation.setName(`WAE:${record.id}`)
        annotation.setCreationDate(new Date())
        applyTextAppearance(state, page, annotation, record, fontData, auxFonts)
      } finally {
        destroyObject(annotation)
      }
    }
  } finally {
    destroyObject(page)
  }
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
  const page = state.document.loadPage(pageIndex)
  try {
    const sourceRect = denormalizeRect(page, rect)
    const redaction = page.createAnnotation('Redact')
    try {
      redaction.setRect(sourceRect)
      redaction.update()
      page.applyRedactions(
        false,
        mupdf.PDFPage.REDACT_IMAGE_REMOVE,
        mupdf.PDFPage.REDACT_LINE_ART_NONE,
        mupdf.PDFPage.REDACT_TEXT_NONE,
      )
    } finally {
      try {
        page.deleteAnnotation(redaction)
      } catch {
        // Redact annotation already removed by applyRedactions.
      }
      destroyObject(redaction)
    }
  } finally {
    destroyObject(page)
  }
}
