import type { PdfAnnotationRecord, PdfAuxFontPayload, PdfImageAnnotationRecord, PdfNormalizedRect, PdfRotation, PdfTextAnnotationRecord } from './mupdf-protocol'
import { MAX_IMAGE_BYTES, MAX_IMAGE_PIXELS } from './worker/wae-limits'
import { destroyObject, withPdfHandles } from './worker/handles'
import { detectImageMime } from './pdf-image-header'
import { PdfWorkerError, mupdf, type OpenDocumentState } from './mupdf-engine'
import { denormalizeRect, normalizeRect } from './mupdf-geometry'
import { findEditableAnnotation, writeMetadata } from './mupdf-annotations'
import { applyTextAppearance } from './mupdf-appearance'

function readPageRotation(page: InstanceType<typeof mupdf.PDFPage>): PdfRotation {
  return withPdfHandles((own) => {
    const rotateObj = own(own(page.getObject()).getInheritable('Rotate'))
    if (!rotateObj.isNumber()) return 0
    const normalized = ((Math.trunc(rotateObj.asNumber()) % 360) + 360) % 360
    return normalized === 90 || normalized === 180 || normalized === 270 ? normalized : 0
  })
}

function rotateStampImage(
  image: InstanceType<typeof mupdf.Image>,
  cwDegrees: PdfRotation,
): InstanceType<typeof mupdf.Image> {
  if (cwDegrees === 0) return image
  const srcRaw = image.toPixmap()
  let src: InstanceType<typeof mupdf.Pixmap> = srcRaw
  let colorSpace: InstanceType<typeof mupdf.ColorSpace> | null = null
  let dst: InstanceType<typeof mupdf.Pixmap> | null = null
  try {
    const hasAlpha = srcRaw.getAlpha() !== 0
    colorSpace = srcRaw.getColorSpace()
    if (!colorSpace?.isRGB()) {
      src = srcRaw.convertToColorSpace(mupdf.ColorSpace.DeviceRGB, hasAlpha)
    }
    const width = src.getWidth()
    const height = src.getHeight()
    const dstWidth = cwDegrees === 90 || cwDegrees === 270 ? height : width
    const dstHeight = cwDegrees === 90 || cwDegrees === 270 ? width : height
    if (dstWidth <= 0 || dstHeight <= 0 || dstWidth * dstHeight > MAX_IMAGE_PIXELS) {
      throw new PdfWorkerError('image-too-large', 'Images must contain no more than 40 million pixels')
    }
    const channels = src.getNumberOfComponents()
    dst = new mupdf.Pixmap(mupdf.ColorSpace.DeviceRGB, [0, 0, dstWidth, dstHeight], src.getAlpha() !== 0)
    const srcPixels = src.getPixels()
    const dstPixels = dst.getPixels()
    const srcStride = src.getStride()
    const dstStride = dst.getStride()
    for (let y = 0; y < height; y += 1) {
      const srcRow = y * srcStride
      for (let x = 0; x < width; x += 1) {
        let dx: number
        let dy: number
        if (cwDegrees === 90) {
          dx = height - 1 - y
          dy = x
        } else if (cwDegrees === 180) {
          dx = width - 1 - x
          dy = height - 1 - y
        } else {
          dx = y
          dy = width - 1 - x
        }
        const si = srcRow + x * channels
        const di = dy * dstStride + dx * channels
        for (let c = 0; c < channels; c += 1) {
          dstPixels[di + c] = srcPixels[si + c]
        }
      }
    }
    return new mupdf.Image(dst)
  } finally {
    destroyObject(dst)
    destroyObject(colorSpace)
    if (src !== srcRaw) destroyObject(src)
    destroyObject(srcRaw)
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
  state.document.beginOperation(name)
  try {
    operation()
    state.document.endOperation()
  } catch (error) {
    state.document.abandonOperation()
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
    let stampImage: InstanceType<typeof mupdf.Image> = image
    try {
      if (image.getWidth() * image.getHeight() > MAX_IMAGE_PIXELS) {
        throw new PdfWorkerError('image-too-large', 'Images must contain no more than 40 million pixels')
      }
      const pageRotation = readPageRotation(page)
      const counterRotate = ((360 - pageRotation) % 360) as PdfRotation
      if (counterRotate !== 0) {
        stampImage = rotateStampImage(image, counterRotate)
      }
      const annotation = page.createAnnotation('Stamp')
      try {
        const pdfRect = denormalizeRect(page, record.rect)
        const storedRecord: PdfImageAnnotationRecord = {
          ...record,
          rect: normalizeRect(page, pdfRect),
        }
        annotation.setName(`WAE:${record.id}`)
        annotation.setRect(pdfRect)
        annotation.setStampImage(stampImage)
        annotation.setFlags(annotation.getFlags() | mupdf.PDFAnnotation.IS_PRINT)
        annotation.setModificationDate(new Date())
        annotation.update()
        writeMetadata(state, annotation, storedRecord)
      } finally {
        destroyObject(annotation)
      }
    } finally {
      if (stampImage !== image) destroyObject(stampImage)
      destroyObject(image)
    }
  } finally {
    destroyObject(page)
  }
}

export function updateAnnotationGeometry(
  state: OpenDocumentState,
  record: PdfAnnotationRecord,
): void {
  const located = findEditableAnnotation(state, record.id)
  if (!located) throw new PdfWorkerError('annotation-not-found', 'The annotation no longer exists')
  try {
    if (record.type === 'text') {
      applyTextAppearance(state, located.page, located.annotation, record)
    } else {
      const pdfRect = denormalizeRect(located.page, record.rect)
      const storedRecord: PdfImageAnnotationRecord = {
        ...record,
        rect: normalizeRect(located.page, pdfRect),
      }
      located.annotation.setRect(pdfRect)
      located.annotation.setModificationDate(new Date())
      located.annotation.update()
      writeMetadata(state, located.annotation, storedRecord)
    }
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
): void {
  const located = findEditableAnnotation(state, record.id)
  if (located) {
    try {
      applyTextAppearance(state, located.page, located.annotation, record, fontData, auxFonts)
    } finally {
      destroyObject(located.annotation)
      destroyObject(located.page)
    }
    return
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

export function deleteAnnotation(state: OpenDocumentState, annotationId: string): void {
  const located = findEditableAnnotation(state, annotationId)
  if (!located) throw new PdfWorkerError('annotation-not-found', 'The annotation no longer exists')
  try {
    located.page.deleteAnnotation(located.annotation)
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
