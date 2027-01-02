import { isSafePdfExternalUrl } from './pdf-links'

export type PdfRotation = 0 | 90 | 180 | 270

export type PdfTextAlign = 'left' | 'center' | 'right'

export type PdfRenderFormat = 'bitmap' | 'png'

export type PdfRenderScope = 'viewport' | 'thumbnail' | 'print' | 'export'

export function resolvePdfRenderScope(request: {
  scope?: PdfRenderScope
  includeWaeAnnotations?: boolean
}): PdfRenderScope | 'exempt' {
  if (
    request.scope === 'thumbnail'
    || request.scope === 'viewport'
    || request.scope === 'print'
    || request.scope === 'export'
  ) {
    return request.scope
  }
  if (request.includeWaeAnnotations) {
    return 'exempt'
  }
  return 'viewport'
}

export interface PdfPageInfo {
  index: number
  width: number
  height: number
  /** Effective page `/Rotate` angle (0 | 90 | 180 | 270), including inherited `/Pages /Rotate`. */
  rotation?: PdfRotation
}

export interface PdfNormalizedRect {
  x: number
  y: number
  width: number
  height: number
}

export interface PdfFontDescriptor {
  fontId: string
  familyName: string
  faceIndex: number
  weight: number
  style: 'normal' | 'italic' | 'oblique'
}

export interface PdfTextSpan {
  text: string
  color?: string
  bold?: boolean
  italic?: boolean
  fontSize?: number
  fontFamily?: string
  spaceWidthPt?: number
}

export interface PdfPageImage {
  x: number
  y: number
  width: number
  height: number
}

export type PdfAnnotationOrigin = 'wae' | 'external'

export type PdfMarkupAnnotationType = 'highlight' | 'underline' | 'strikeout'

export type PdfExternalAnnotationSubtype = 'FreeText' | 'Highlight' | 'Underline' | 'StrikeOut' | 'Text'

/** Normalized 8-number quad in canonical unrotated page coordinates (0..1): [x0, y0, x1, y1, x2, y2, x3, y3]. */
export type PdfNormalizedQuad = [number, number, number, number, number, number, number, number]

export interface PdfTextAnnotationRecord {
  id: string
  type: 'text'
  pageIndex: number
  rect: PdfNormalizedRect
  text: string
  font: PdfFontDescriptor
  fontSize: number
  /** Original body-text baseline, in PDF points below the top of rect. */
  baseline?: number
  /** Body paragraphs retain their original leading and first-line indent (PDF points). */
  lineHeight?: number
  firstLineIndent?: number
  paragraph?: boolean
  /** Horizontal alignment of each rendered line within rect. Defaults to left. */
  align?: PdfTextAlign
  lineSpans?: PdfTextSpan[][]
  fontMono?: boolean
  letterSpacingPt?: number
  underline: boolean
  color: string
  /** Page `/Rotate` angle (0 | 90 | 180 | 270) at which this annotation's `/AP /N` was authored. */
  appearanceRotation?: PdfRotation
  origin?: 'wae'
}

export const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] as const

export const PDF_IMAGE_MIME_TYPES = ['image/png', 'image/jpeg', 'image/webp'] as const

export type PdfImageMimeType = (typeof PDF_IMAGE_MIME_TYPES)[number]

export interface PdfImageAnnotationRecord {
  id: string
  type: 'image'
  pageIndex: number
  rect: PdfNormalizedRect
  mimeType: PdfImageMimeType
  previewPng?: ArrayBuffer
  /** Page `/Rotate` angle (0 | 90 | 180 | 270) at which this annotation's `/AP /N` was authored. */
  appearanceRotation?: PdfRotation
  origin?: 'wae'
}

export function isPdfImageMimeType(value: unknown): value is PdfImageAnnotationRecord['mimeType'] {
  return typeof value === 'string' && (PDF_IMAGE_MIME_TYPES as readonly string[]).includes(value)
}

export interface PdfMarkupAnnotationRecord {
  id: string
  type: PdfMarkupAnnotationType
  pageIndex: number
  rect: PdfNormalizedRect
  quadPoints: PdfNormalizedQuad[]
  color: string
  opacity: number
  contents: string
  author?: string
  origin: PdfAnnotationOrigin
}

export interface PdfNoteAnnotationRecord {
  id: string
  type: 'note'
  pageIndex: number
  rect: PdfNormalizedRect
  quadPoints?: PdfNormalizedQuad[]
  color: string
  opacity: number
  contents: string
  author?: string
  icon?: string
  origin: PdfAnnotationOrigin
}

export interface PdfExternalAnnotationRecord {
  id: string
  type: 'external'
  subtype: PdfExternalAnnotationSubtype
  pageIndex: number
  rect: PdfNormalizedRect
  quadPoints?: PdfNormalizedQuad[]
  color: string
  opacity: number
  contents: string
  author?: string
  origin: 'external'
}

export type PdfReviewAnnotationRecord =
  | PdfMarkupAnnotationRecord
  | PdfNoteAnnotationRecord
  | PdfExternalAnnotationRecord

export interface PdfReviewAnnotationPatch {
  contents?: string
  color?: string
  opacity?: number
  author?: string
  rect?: PdfNormalizedRect
  quadPoints?: PdfNormalizedQuad[]
}

export type PdfAnnotationRecord =
  | PdfTextAnnotationRecord
  | PdfImageAnnotationRecord
  | PdfMarkupAnnotationRecord
  | PdfNoteAnnotationRecord
  | PdfExternalAnnotationRecord

export interface PdfOpenResult {
  needsPassword: boolean
  encrypted: boolean
  canAnnotate: boolean
  canEdit: boolean
  canAssemble: boolean
  canPrint: boolean
  canCopy: boolean
  hasSignatures: boolean
  pages: PdfPageInfo[]
  annotations: PdfAnnotationRecord[]
  canUndo: boolean
  canRedo: boolean
  dirty: boolean
}

export interface PdfJournalState {
  canUndo: boolean
  canRedo: boolean
  dirty: boolean
}

export interface PdfMutationResult {
  annotations: PdfAnnotationRecord[]
  pages?: PdfPageInfo[]
  canUndo: boolean
  canRedo: boolean
  dirty: boolean
  batchRolledBack?: boolean
}

export interface PdfAuxFontPayload {
  descriptor: PdfFontDescriptor
  data?: ArrayBuffer
}

export type PdfBatchReplaceStep =
  | {
      kind: 'annotation'
      annotation: PdfTextAnnotationRecord
      fontData?: ArrayBuffer
      auxFonts?: PdfAuxFontPayload[]
    }
  | {
      kind: 'delete'
      annotationId: string
    }
  | {
      kind: 'body'
      pageIndex: number
      redactionRect: PdfNormalizedRect
      redactionRects?: PdfNormalizedRect[]
      annotation: PdfTextAnnotationRecord
      fontData?: ArrayBuffer
      auxFonts?: PdfAuxFontPayload[]
    }

export interface PdfExtractTextOptions {
  startPage?: number
  endPage?: number
  search?: string
  /** When true, return clean plain document text without Agent page/status headers (for clipboard copy). */
  plain?: boolean
  signal?: AbortSignal
}

export interface PdfSearchMatch {
  pageIndex: number
  rects: PdfNormalizedRect[]
}

export interface PdfSearchTextOptions {
  maxHits?: number
  epoch?: number
  /** 1-based inclusive start page (defaults to 1), matching PdfExtractTextOptions. */
  startPage?: number
  /** 1-based inclusive end page (defaults to totalPages), matching PdfExtractTextOptions. */
  endPage?: number
  /** When true, skip the fallback page.toStructuredText('') probe on no-match pages. */
  skipSelectableTextProbe?: boolean
}

export interface PdfSearchTextResult {
  query: string
  matches: PdfSearchMatch[]
  truncated: boolean
  hasSelectableText: boolean
  /** True when the worker has confirmed the entire document has no selectable text. */
  selectableTextKnownFalse?: boolean
}

export interface PdfOutlineItem {
  title: string
  pageIndex: number | null
  /** Normalized vertical destination offset within the target page (0 = top, 1 = bottom). */
  destY?: number
  open?: boolean
  children: PdfOutlineItem[]
}

export type PdfPageLink =
  | {
      kind: 'internal'
      rect: PdfNormalizedRect
      pageIndex: number
      /** Normalized vertical destination offset within the target page (0 = top, 1 = bottom). */
      destY?: number
    }
  | {
      kind: 'external'
      rect: PdfNormalizedRect
      url: string
    }

export type PdfWorkerRequest =
  | {
      type: 'warmup'
      requestId: string
      documentId: string
    }
  | {
      type: 'open'
      requestId: string
      documentId: string
      data: ArrayBuffer
    }
  | {
      type: 'authenticate'
      requestId: string
      documentId: string
      password: string
    }
  | {
      type: 'render'
      requestId: string
      documentId: string
      pageIndex: number
      targetWidth: number
      rotation: PdfRotation
      priority?: 'high' | 'low'
      epoch?: number
      includeWaeAnnotations?: boolean
      format?: PdfRenderFormat
      scope?: PdfRenderScope
    }
  | {
      type: 'extractText'
      requestId: string
      documentId: string
      startPage?: number
      endPage?: number
      search?: string
      plain?: boolean
    }
  | {
      type: 'cancelExtractText'
      requestId: string
      documentId: string
      targetRequestId: string
    }
  | {
      type: 'searchText'
      requestId: string
      documentId: string
      query: string
      maxHits?: number
      epoch?: number
      startPage?: number
      endPage?: number
      skipSelectableTextProbe?: boolean
    }
  | {
      type: 'cancelSearch'
      requestId: string
      documentId: string
      minEpoch?: number
    }
  | {
      type: 'loadTextLayer'
      requestId: string
      documentId: string
      pageIndex: number
      priority?: 'high' | 'low'
    }
  | {
      type: 'loadOutline'
      requestId: string
      documentId: string
    }
  | {
      type: 'loadPageLinks'
      requestId: string
      documentId: string
      pageIndex: number
      priority?: 'high' | 'low'
    }
  | {
      type: 'renderStampPreview'
      requestId: string
      documentId: string
      annotationId: string
      pageIndex?: number
    }
  | {
      type: 'cancelRenders'
      requestId: string
      documentId: string
      keepPages?: number[]
      minEpoch?: number
      scope?: PdfRenderScope
    }
  | {
      type: 'cancelTextLayers'
      requestId: string
      documentId: string
      pages?: number[]
      keepPages?: number[]
    }
  | {
      type: 'cancelPageLinks'
      requestId: string
      documentId: string
      pages?: number[]
      keepPages?: number[]
    }
  | {
      type: 'trimStore'
      requestId: string
      documentId: string
      percent?: number
    }
  | {
      type: 'upsertText'
      requestId: string
      documentId: string
      annotation: PdfTextAnnotationRecord
      fontData?: ArrayBuffer
      auxFonts?: PdfAuxFontPayload[]
    }
  | {
      // 修改正文段落：按源行范围抹除原字，再在段落位置写入 WAE FreeText。
      // text 为空表示仅抹除原文。
      type: 'replaceBodyText'
      requestId: string
      documentId: string
      pageIndex: number
      redactionRect: PdfNormalizedRect
      redactionRects?: PdfNormalizedRect[]
      annotation: PdfTextAnnotationRecord
      fontData?: ArrayBuffer
      auxFonts?: PdfAuxFontPayload[]
    }
  | {
      type: 'batchReplaceText'
      requestId: string
      documentId: string
      steps: PdfBatchReplaceStep[]
    }
  | {
      type: 'createImage'
      requestId: string
      documentId: string
      annotation: PdfImageAnnotationRecord
      imageData: ArrayBuffer
    }
  | {
      type: 'createMarkup'
      requestId: string
      documentId: string
      annotation: PdfMarkupAnnotationRecord | PdfNoteAnnotationRecord
    }
  | {
      type: 'updateMarkup'
      requestId: string
      documentId: string
      annotationId: string
      pageIndex?: number
      patch: PdfReviewAnnotationPatch
    }
  | {
      type: 'updateGeometry'
      requestId: string
      documentId: string
      annotation: PdfAnnotationRecord
    }
  | {
      type: 'deleteAnnotation'
      requestId: string
      documentId: string
      annotationId: string
    }
  | {
      type: 'deletePageImage'
      requestId: string
      documentId: string
      pageIndex: number
      rect: PdfNormalizedRect
    }
  | {
      type: 'replacePageImage'
      requestId: string
      documentId: string
      pageIndex: number
      rect: PdfNormalizedRect
      annotation: PdfImageAnnotationRecord
      imageData: ArrayBuffer
    }
  | {
      type: 'replaceImageAnnotation'
      requestId: string
      documentId: string
      annotation: PdfImageAnnotationRecord
      imageData: ArrayBuffer
    }
  | {
      type: 'rotatePages'
      requestId: string
      documentId: string
      pageIndices: number[]
      delta: 90 | 180 | 270
    }
  | {
      type: 'insertBlankPage'
      requestId: string
      documentId: string
      index: number
      width?: number
      height?: number
    }
  | {
      type: 'deletePages'
      requestId: string
      documentId: string
      pageIndices: number[]
    }
  | {
      type: 'reorderPages'
      requestId: string
      documentId: string
      order: number[]
    }
  | {
      type: 'mergePdf'
      requestId: string
      documentId: string
      data: ArrayBuffer
      insertAt?: number
    }
  | {
      type: 'extractPages'
      requestId: string
      documentId: string
      pageIndices: number[]
      ephemeralThresholdBytes?: number
    }
  | {
      type: 'extractPagesFromBuffer'
      requestId: string
      documentId: string
      data: ArrayBuffer
      pageIndices: number[]
      encrypted?: boolean
      password?: string
    }
  | {
      type: 'save'
      requestId: string
      documentId: string
      ephemeralThresholdBytes?: number
      skipSubsetting?: boolean
    }
  | {
      type: 'optimizeSavedPdf'
      requestId: string
      documentId: string
      data: ArrayBuffer
      encrypted?: boolean
      password?: string
    }
  | {
      type: 'markSaved'
      requestId: string
      documentId: string
      journalPosition?: number
      journalEpoch?: number
    }
  | {
      type: 'undo'
      requestId: string
      documentId: string
      discardRedo?: boolean
      rollbackActiveBatch?: boolean
    }
  | {
      type: 'redo' | 'beginBatch' | 'endBatch' | 'getJournalState' | 'close'
      requestId: string
      documentId: string
    }

export interface PdfRenderResult {
  pageIndex: number
  width: number
  height: number
  bitmap?: ImageBitmap
  rgba?: ArrayBuffer
  png?: ArrayBuffer
}

export interface PdfStampPreviewResult {
  annotationId: string
  previewPng: ArrayBuffer
}

export interface PdfSaveResult {
  data: ArrayBuffer
  needsOptimization?: boolean
  needsEphemeralExtract?: boolean
  encrypted?: boolean
  canUndo?: boolean
  canRedo?: boolean
  dirty?: boolean
  checkpointed?: boolean
  journalPosition?: number
  journalEpoch?: number
}

/** 一行可选文字（坐标已归一化到页面 CropBox 的 0..1，未旋转坐标系） */
export interface PdfTextLine {
  text: string
  x: number
  y: number
  width: number
  height: number
  /** Whether the line is vertical (vertical writing mode or 90/270-degree rotated). */
  vertical?: boolean
  /** Cardinal text flow angle in visual page space (0 = LTR, 90 = TTB, 180 = RTL, 270 = BTT). */
  angle?: PdfRotation
  /** 正文行的字体信息（用于“点原文直接改”时的就地编辑匹配） */
  fontFamily?: string
  fontSize?: number
  /** Baseline offset from the top of this line, in PDF points. */
  baseline?: number
  fontBold?: boolean
  fontItalic?: boolean
  fontMono?: boolean
  fontWeight?: number
  color?: string
  spans?: PdfTextSpan[]
}

export interface PdfTextLayer {
  pageIndex: number
  lines: PdfTextLine[]
  paragraphs: PdfTextParagraph[]
  images: PdfPageImage[]
}

/** A contiguous body paragraph, with source lines retained for precise redaction. */
export interface PdfTextParagraph extends PdfTextLine {
  lines: PdfTextLine[]
  lineSpans?: PdfTextSpan[][]
  lineHeight?: number
  firstLineIndent?: number
  align?: PdfTextAlign
}

export interface PdfWorkerMemoryTelemetry {
  wasmMemoryBytes?: number
  shrinkStoreCalls?: number
  cachedCustomFonts?: number
  cachedCustomFontBytes?: number
  journalSteps?: number
}

export type PdfWorkerSuccess = {
  requestId: string
  documentId: string
  ok: true
  result: unknown
  telemetry?: PdfWorkerMemoryTelemetry
}

export type PdfWorkerFailure = {
  requestId: string
  documentId: string
  ok: false
  error: {
    code: string
    message: string
  }
  telemetry?: PdfWorkerMemoryTelemetry
}

export type PdfWorkerResponse = PdfWorkerSuccess | PdfWorkerFailure

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** Only a matching operation may consume a worker response. Fail before passing
 * invalid bytes or annotation lists on to the editor or the save pipeline. */
export function isPdfWorkerResponse(value: unknown): value is PdfWorkerResponse {
  return record(value) && typeof value.requestId === 'string' && typeof value.documentId === 'string'
    && ((value.ok === true && 'result' in value) || (value.ok === false && record(value.error)
      && typeof value.error.code === 'string' && typeof value.error.message === 'string'))
}

function validTextLineAngle(value: unknown): boolean {
  return value === undefined || value === 0 || value === 90 || value === 180 || value === 270
}

function textLine(value: unknown): boolean {
  return record(value) && typeof value.text === 'string'
    && [value.x, value.y, value.width, value.height].every(Number.isFinite)
    && (value.vertical === undefined || typeof value.vertical === 'boolean')
    && validTextLineAngle(value.angle)
}

const HEX_COLOR_RE = /^#[0-9a-f]{6}$/i

function validLineSpans(value: unknown): boolean {
  if (value === undefined) return true
  return Array.isArray(value) && value.every((row) => Array.isArray(row) && row.every((span) => (
    record(span)
    && typeof span.text === 'string'
    && (span.color === undefined || (typeof span.color === 'string' && HEX_COLOR_RE.test(span.color)))
    && (span.bold === undefined || typeof span.bold === 'boolean')
    && (span.italic === undefined || typeof span.italic === 'boolean')
    && (span.spaceWidthPt === undefined || (typeof span.spaceWidthPt === 'number' && Number.isFinite(span.spaceWidthPt) && span.spaceWidthPt > 0))
  )))
}

const EXTERNAL_SUBTYPES = new Set<string>(['FreeText', 'Highlight', 'Underline', 'StrikeOut', 'Text'])

function validQuadPoints(value: unknown, required: boolean): boolean {
  if (value === undefined) return !required
  return Array.isArray(value) && value.every((quad) => (
    Array.isArray(quad) && quad.length === 8 && quad.every((n) => typeof n === 'number' && Number.isFinite(n))
  ))
}

function validReviewFields(value: Record<string, unknown>, requireQuads: boolean): boolean {
  return typeof value.color === 'string' && HEX_COLOR_RE.test(value.color)
    && typeof value.opacity === 'number' && Number.isFinite(value.opacity) && value.opacity >= 0 && value.opacity <= 1
    && typeof value.contents === 'string'
    && (value.author === undefined || typeof value.author === 'string')
    && (value.origin === 'wae' || value.origin === 'external')
    && validQuadPoints(value.quadPoints, requireQuads)
}

function annotation(value: unknown): boolean {
  if (!record(value) || typeof value.id !== 'string' || !Number.isInteger(value.pageIndex)
      || !record(value.rect) || ![value.rect.x, value.rect.y, value.rect.width, value.rect.height].every(Number.isFinite)) return false
  if (value.type === 'image') return isPdfImageMimeType(value.mimeType)
    && (value.previewPng === undefined || value.previewPng instanceof ArrayBuffer)
  if (value.type === 'highlight' || value.type === 'underline' || value.type === 'strikeout') {
    return validReviewFields(value, true)
  }
  if (value.type === 'note') {
    return validReviewFields(value, false)
      && (value.icon === undefined || typeof value.icon === 'string')
  }
  if (value.type === 'external') {
    return typeof value.subtype === 'string' && EXTERNAL_SUBTYPES.has(value.subtype)
      && value.origin === 'external'
      && validReviewFields(value, false)
  }
  return value.type === 'text' && typeof value.text === 'string' && typeof value.underline === 'boolean'
    && typeof value.color === 'string' && HEX_COLOR_RE.test(value.color) && Number.isFinite(value.fontSize)
    && (value.align === undefined || value.align === 'left' || value.align === 'center' || value.align === 'right')
    && validLineSpans(value.lineSpans)
    && record(value.font) && typeof value.font.fontId === 'string' && typeof value.font.familyName === 'string'
    && typeof value.font.faceIndex === 'number' && Number.isInteger(value.font.faceIndex) && value.font.faceIndex >= 0
    && Number.isFinite(value.font.weight)
    && (value.font.style === 'normal' || value.font.style === 'italic' || value.font.style === 'oblique')
}

function validPageInfo(page: unknown): boolean {
  return record(page)
    && Number.isInteger(page.index)
    && Number.isFinite(page.width)
    && Number.isFinite(page.height)
    && (page.rotation === undefined || page.rotation === 0 || page.rotation === 90 || page.rotation === 180 || page.rotation === 270)
}

export function isPdfMutationResult(value: unknown): value is PdfMutationResult {
  return record(value) && typeof value.canUndo === 'boolean' && typeof value.canRedo === 'boolean'
    && typeof value.dirty === 'boolean' && Array.isArray(value.annotations) && value.annotations.every(annotation)
    && (value.pages === undefined || (Array.isArray(value.pages) && value.pages.every(validPageInfo)))
    && (value.batchRolledBack === undefined || typeof value.batchRolledBack === 'boolean')
}

const OPEN_RESULT_BOOLEAN_KEYS = [
  'encrypted',
  'hasSignatures',
  'canAnnotate',
  'canEdit',
  'canAssemble',
  'canPrint',
  'canCopy',
  'needsPassword',
] as const

function openResult(value: unknown): boolean {
  return record(value) && OPEN_RESULT_BOOLEAN_KEYS.every((key) => typeof value[key] === 'boolean')
    && Array.isArray(value.pages) && value.pages.every(validPageInfo)
    && isPdfMutationResult(value)
}

function hasHeader(value: unknown, bytes: readonly number[]): boolean {
  if (!(value instanceof ArrayBuffer) || value.byteLength < bytes.length) return false
  const header = new Uint8Array(value, 0, bytes.length)
  return bytes.every((byte, index) => header[index] === byte)
}

function validRenderResult(value: unknown): boolean {
  if (
    !record(value)
    || !Number.isInteger(value.pageIndex)
    || (value.pageIndex as number) < 0
    || !Number.isInteger(value.width)
    || (value.width as number) <= 0
    || !Number.isInteger(value.height)
    || (value.height as number) <= 0
  ) {
    return false
  }
  const width = value.width as number
  const height = value.height as number
  const hasBitmap = typeof ImageBitmap !== 'undefined'
    && value.bitmap instanceof ImageBitmap
    && value.bitmap.width === width
    && value.bitmap.height === height
  const hasRgba = value.rgba instanceof ArrayBuffer
    && value.rgba.byteLength === width * height * 4
  const hasPng = hasHeader(value.png, PNG_SIGNATURE)
  return hasBitmap || hasRgba || hasPng
}

function validNormalizedRect(value: unknown): boolean {
  return record(value)
    && [value.x, value.y, value.width, value.height].every(Number.isFinite)
    && (value.width as number) >= 0
    && (value.height as number) >= 0
}

const MAX_OUTLINE_VALIDATION_DEPTH = 64

function validDestY(value: unknown): boolean {
  return value === undefined || (typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1)
}

function validOutlineItem(value: unknown, depth = 0): boolean {
  if (depth > MAX_OUTLINE_VALIDATION_DEPTH || !record(value)) return false
  if (typeof value.title !== 'string') return false
  if (value.pageIndex !== null && (!Number.isInteger(value.pageIndex) || (value.pageIndex as number) < 0)) {
    return false
  }
  if (!validDestY(value.destY)) return false
  if (value.open !== undefined && typeof value.open !== 'boolean') return false
  return Array.isArray(value.children) && value.children.every((child) => validOutlineItem(child, depth + 1))
}

function validPageLink(value: unknown): boolean {
  if (!record(value) || !validNormalizedRect(value.rect)) return false
  if (value.kind === 'internal') {
    return Number.isInteger(value.pageIndex) && (value.pageIndex as number) >= 0 && validDestY(value.destY)
  }
  if (value.kind === 'external') {
    return typeof value.url === 'string' && isSafePdfExternalUrl(value.url)
  }
  return false
}

export function validPdfResult(type: PdfWorkerRequest['type'], value: unknown): boolean {
  switch (type) {
    case 'open': return openResult(value)
    case 'authenticate': return record(value) && (value.authenticated === false || (value.authenticated === true && openResult(value.document)))
    case 'render': return validRenderResult(value)
    case 'save': return record(value) && hasHeader(value.data, [37, 80, 68, 70, 45])
      && (value.needsOptimization === undefined || typeof value.needsOptimization === 'boolean')
      && (value.encrypted === undefined || typeof value.encrypted === 'boolean')
      && (value.canUndo === undefined || typeof value.canUndo === 'boolean')
      && (value.canRedo === undefined || typeof value.canRedo === 'boolean')
      && (value.dirty === undefined || typeof value.dirty === 'boolean')
      && (value.checkpointed === undefined || typeof value.checkpointed === 'boolean')
      && (value.journalPosition === undefined || Number.isInteger(value.journalPosition))
      && (value.journalEpoch === undefined || Number.isInteger(value.journalEpoch))
    case 'extractPages':
      return record(value) && hasHeader(value.data, [37, 80, 68, 70, 45])
        && (value.needsEphemeralExtract === undefined || typeof value.needsEphemeralExtract === 'boolean')
        && (value.encrypted === undefined || typeof value.encrypted === 'boolean')
    case 'optimizeSavedPdf':
    case 'extractPagesFromBuffer':
      return record(value) && hasHeader(value.data, [37, 80, 68, 70, 45])
    case 'extractText': return typeof value === 'string'
    case 'searchText': return record(value)
      && typeof value.query === 'string'
      && typeof value.truncated === 'boolean'
      && typeof value.hasSelectableText === 'boolean'
      && (value.selectableTextKnownFalse === undefined || typeof value.selectableTextKnownFalse === 'boolean')
      && Array.isArray(value.matches)
      && value.matches.every((match: unknown) => (
        record(match)
        && Number.isInteger(match.pageIndex)
        && (match.pageIndex as number) >= 0
        && Array.isArray(match.rects)
        && match.rects.every((rect: unknown) => (
          record(rect)
          && [rect.x, rect.y, rect.width, rect.height].every(Number.isFinite)
        ))
      ))
    case 'renderStampPreview': return record(value) && typeof value.annotationId === 'string'
      && hasHeader(value.previewPng, PNG_SIGNATURE)
    case 'loadTextLayer': return record(value) && Number.isInteger(value.pageIndex) && Array.isArray(value.lines)
      && Array.isArray(value.images) && value.images.every((image) =>
        record(image) && [image.x, image.y, image.width, image.height].every(Number.isFinite))
      && value.lines.every(textLine) && Array.isArray(value.paragraphs) && value.paragraphs.every((paragraph: unknown) =>
        record(paragraph) && textLine(paragraph) && Array.isArray(paragraph.lines) && paragraph.lines.every(textLine))
    case 'loadOutline': return Array.isArray(value) && value.every((item) => validOutlineItem(item, 0))
    case 'loadPageLinks': return Array.isArray(value) && value.every(validPageLink)
    case 'warmup': return record(value) && value.ready === true
    case 'trimStore': return record(value) && typeof value.trimmed === 'boolean'
    case 'beginBatch': return record(value) && value.active === true
    case 'getJournalState': return record(value)
      && typeof value.canUndo === 'boolean'
      && typeof value.canRedo === 'boolean'
      && typeof value.dirty === 'boolean'
    case 'close': return record(value) && value.closed === true
    case 'cancelRenders':
    case 'cancelTextLayers':
    case 'cancelPageLinks':
    case 'cancelSearch':
    case 'cancelExtractText':
      return false
    default: return isPdfMutationResult(value)
  }
}
