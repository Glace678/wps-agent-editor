import {
  isPdfImageMimeType,
  type PdfAnnotationRecord,
  type PdfExternalAnnotationRecord,
  PdfExternalAnnotationSubtype,
  PdfImageAnnotationRecord,
  PdfMarkupAnnotationRecord,
  PdfMarkupAnnotationType,
  PdfMutationResult,
  PdfNormalizedQuad,
  PdfNoteAnnotationRecord,
  PdfOpenResult,
  PdfPageInfo,
  PdfRotation,
  PdfStampPreviewResult,
  PdfTextAnnotationRecord,
  PdfTextSpan,
} from './mupdf-protocol'
import { DEFAULT_SAVE_CHECKPOINT_JOURNAL_STEPS, parseWaePayload, readPdfObjectString, sanitizeAppearanceRotation, sanitizeHexColor, sanitizeLineSpans, validFontDescriptor, validNormalizedRect, WAE_METADATA_VERSION, WAE_NAME_PATTERN } from './worker/wae-limits'
import { destroyObject, withPdfHandles } from './worker/handles'
import { PdfWorkerError, copyArrayBuffer, mupdf, requireAuthenticated, trimStore, type LocatedAnnotation, type OpenDocumentState } from './mupdf-engine'
import { getPageRotation, normalizeQuad, normalizeRect, pageBounds } from './mupdf-geometry'

export type ImagePreviewSelection = boolean | ReadonlySet<string>

export const INITIAL_EAGER_STAMP_PREVIEW_PAGES = 3
export const INITIAL_EAGER_STAMP_PREVIEW_CAP = 24
const MAX_ACROFORM_DEPTH = 64

function rasterizeStampPreview(annotation: InstanceType<typeof mupdf.PDFAnnotation>): ArrayBuffer {
  const annotationRect = annotation.getRect()
  const width = Math.max(1, annotationRect[2] - annotationRect[0])
  const height = Math.max(1, annotationRect[3] - annotationRect[1])
  const scale = Math.min(2, 2048 / Math.max(width, height), Math.sqrt(4_000_000 / (width * height)))
  const pixmap = annotation.toPixmap(
    mupdf.Matrix.scale(scale, scale),
    mupdf.ColorSpace.DeviceRGB,
    true,
  )
  try {
    return copyArrayBuffer(pixmap.asPNG())
  } finally {
    destroyObject(pixmap)
  }
}

export function readWaeRecord(
  page: InstanceType<typeof mupdf.PDFPage>,
  pageIndex: number,
  annotation: InstanceType<typeof mupdf.PDFAnnotation>,
  includeImagePreview: ImagePreviewSelection,
  fallbackAppearanceRotation?: PdfRotation,
): PdfTextAnnotationRecord | PdfImageAnnotationRecord | null {
  const match = WAE_NAME_PATTERN.exec(annotation.getName())
  if (!match) return null

  try {
    return withPdfHandles((own) => {
      const metadata = own(own(annotation.getObject()).get('WAE'))
      if (!metadata.isDictionary()) return null
      const versionObject = own(metadata.get('Version'))
      const kindObject = own(metadata.get('Kind'))
      const payloadObject = own(metadata.get('Payload'))
      if (!versionObject.isNumber() || versionObject.asNumber() !== WAE_METADATA_VERSION) return null
      const kind = readPdfObjectString(kindObject)
      if (!kind || !payloadObject.isString()) return null
      const payload = parseWaePayload(payloadObject.asString())
      if (!payload) return null
      if (payload.id !== match[1] || !validNormalizedRect(payload.rect)) return null

      const rect = normalizeRect(page, annotation.getRect())
      const appearanceRotation = sanitizeAppearanceRotation(payload.appearanceRotation)
        ?? fallbackAppearanceRotation
        ?? getPageRotation(page)
      if (kind === 'Text' && annotation.getType() === 'FreeText' && validFontDescriptor(payload.font)) {
        const color = sanitizeHexColor(payload.color, '#000000')
        const contents = annotation.getContents()
        const rawLineSpans = sanitizeLineSpans(payload.lineSpans)
        const spansMatchContents = rawLineSpans !== undefined
          && rawLineSpans.map((row) => row.map((s) => s.text).join('')).join('\n') === contents.replace(/\r\n?/g, '\n')
        const fontSize = typeof payload.fontSize === 'number' && Number.isFinite(payload.fontSize)
          ? Math.min(Math.max(payload.fontSize, 0.1), 288)
          : 14
        return {
          id: match[1],
          type: 'text',
          pageIndex,
          rect,
          text: contents,
          font: payload.font,
          fontSize,
          baseline: typeof payload.baseline === 'number' && Number.isFinite(payload.baseline)
            && payload.baseline >= 0 ? payload.baseline : undefined,
          lineHeight: typeof payload.lineHeight === 'number' && Number.isFinite(payload.lineHeight)
            && payload.lineHeight > 0 ? payload.lineHeight : undefined,
          firstLineIndent: typeof payload.firstLineIndent === 'number' && Number.isFinite(payload.firstLineIndent)
            && payload.firstLineIndent >= 0 ? payload.firstLineIndent : undefined,
          paragraph: payload.paragraph === true,
          align: payload.align === 'center' || payload.align === 'right' ? payload.align : 'left',
          lineSpans: spansMatchContents ? rawLineSpans : undefined,
          fontMono: payload.fontMono === true,
          letterSpacingPt: typeof payload.letterSpacingPt === 'number' && Number.isFinite(payload.letterSpacingPt)
            ? payload.letterSpacingPt : undefined,
          underline: payload.underline === true,
          color,
          appearanceRotation,
        }
      }

      if (kind === 'Image' && annotation.getType() === 'Stamp') {
        const mimeType = isPdfImageMimeType(payload.mimeType) ? payload.mimeType : 'image/png'
        const result: PdfImageAnnotationRecord = {
          id: match[1],
          type: 'image',
          pageIndex,
          rect,
          mimeType,
          appearanceRotation,
        }
        const shouldIncludePreview = includeImagePreview === true
          || (includeImagePreview !== false && includeImagePreview.has(match[1]))
        if (shouldIncludePreview) {
          result.previewPng = rasterizeStampPreview(annotation)
        }
        return result
      }
      return null
    })
  } catch {
    // A non-WAE or unreadable annotation must still render as an ordinary PDF annotation.
    return null
  }
}

const INTERACTIVE_EXTERNAL_SUBTYPES = new Set<PdfExternalAnnotationSubtype>([
  'FreeText',
  'Highlight',
  'Underline',
  'StrikeOut',
  'Text',
])

const SUBTYPE_DEFAULT_COLOR: Record<PdfExternalAnnotationSubtype, string> = {
  Highlight: '#ffe066',
  Underline: '#2563eb',
  StrikeOut: '#ef4444',
  Text: '#ffe066',
  FreeText: '#111827',
}

function pdfColorArrayToHex(color: number[] | null | undefined, fallback: string): string {
  if (!Array.isArray(color) || color.length === 0) return fallback
  const toByte = (v: number) => Math.min(Math.max(Math.round((Number.isFinite(v) ? v : 0) * 255), 0), 255)
    .toString(16)
    .padStart(2, '0')
  if (color.length === 1) {
    const g = toByte(color[0]!)
    return `#${g}${g}${g}`
  }
  if (color.length >= 4) {
    const c = Math.min(Math.max(color[0]!, 0), 1)
    const m = Math.min(Math.max(color[1]!, 0), 1)
    const y = Math.min(Math.max(color[2]!, 0), 1)
    const k = Math.min(Math.max(color[3]!, 0), 1)
    return `#${toByte((1 - c) * (1 - k))}${toByte((1 - m) * (1 - k))}${toByte((1 - y) * (1 - k))}`
  }
  if (color.length >= 3) {
    return `#${toByte(color[0]!)}${toByte(color[1]!)}${toByte(color[2]!)}`
  }
  return fallback
}

function subtypeToWaeMarkupType(subtype: PdfExternalAnnotationSubtype): PdfMarkupAnnotationType | null {
  if (subtype === 'Highlight') return 'highlight'
  if (subtype === 'Underline') return 'underline'
  if (subtype === 'StrikeOut') return 'strikeout'
  return null
}

function readAnnotationQuadPoints(
  page: InstanceType<typeof mupdf.PDFPage>,
  annotation: InstanceType<typeof mupdf.PDFAnnotation>,
): PdfNormalizedQuad[] | undefined {
  try {
    if (typeof annotation.hasQuadPoints === 'function' && !annotation.hasQuadPoints()) {
      return undefined
    }
    const rawQuads = annotation.getQuadPoints()
    if (!Array.isArray(rawQuads) || rawQuads.length === 0) return undefined
    const normalized: PdfNormalizedQuad[] = []
    for (const quad of rawQuads) {
      if (Array.isArray(quad) && quad.length >= 8 && quad.slice(0, 8).every(Number.isFinite)) {
        normalized.push(normalizeQuad(page, quad))
      }
    }
    return normalized.length > 0 ? normalized : undefined
  } catch {
    return undefined
  }
}

function readAnnotationBoundsRect(
  page: InstanceType<typeof mupdf.PDFPage>,
  annotation: InstanceType<typeof mupdf.PDFAnnotation>,
) {
  const rawRect = typeof annotation.hasRect === 'function' && annotation.hasRect()
    ? annotation.getRect()
    : annotation.getBounds()
  return normalizeRect(page, rawRect)
}

function stableExternalAnnotationId(
  pageIndex: number,
  annotation: InstanceType<typeof mupdf.PDFAnnotation>,
  annotIndex: number,
): string {
  const objNum = withPdfHandles((own) => own(annotation.getObject()).asIndirect())
  if (typeof objNum === 'number' && Number.isInteger(objNum) && objNum > 0) {
    return `ext:p${pageIndex}:o${objNum}`
  }
  const rawName = annotation.getName()?.trim()
  if (rawName) {
    return `ext:p${pageIndex}:n${rawName}`
  }
  return `ext:p${pageIndex}:i${annotIndex}`
}

/**
 * Unified annotation reader: parses WAE FreeText/Stamp records first, then
 * WAE-authored review markup/note annotations, and finally standard third-party
 * PDF review annotations (FreeText, Highlight, Underline, StrikeOut, Text).
 * Unsupported third-party subtypes (Ink, Stamp, Link, Widget, etc.) return null
 * so renderPage rasterizes them safely onto the page bitmap.
 */
export function readAnnotationRecord(
  page: InstanceType<typeof mupdf.PDFPage>,
  pageIndex: number,
  annotation: InstanceType<typeof mupdf.PDFAnnotation>,
  includeImagePreview: ImagePreviewSelection,
  annotIndex = 0,
): PdfAnnotationRecord | null {
  const waeRecord = readWaeRecord(page, pageIndex, annotation, includeImagePreview)
  if (waeRecord) return waeRecord

  try {
    const rawType = annotation.getType()
    if (!INTERACTIVE_EXTERNAL_SUBTYPES.has(rawType as PdfExternalAnnotationSubtype)) {
      return null
    }
    const subtype = rawType as PdfExternalAnnotationSubtype
    const rect = readAnnotationBoundsRect(page, annotation)
    const quadPoints = readAnnotationQuadPoints(page, annotation)
    const color = pdfColorArrayToHex(annotation.getColor(), SUBTYPE_DEFAULT_COLOR[subtype])
    const rawOpacity = annotation.getOpacity()
    const opacity = typeof rawOpacity === 'number' && Number.isFinite(rawOpacity)
      ? Math.min(Math.max(rawOpacity, 0), 1)
      : (subtype === 'Highlight' ? 0.4 : 1)
    const contents = typeof annotation.getContents === 'function' ? (annotation.getContents() ?? '') : ''
    let author: string | undefined
    try {
      if (typeof annotation.hasAuthor !== 'function' || annotation.hasAuthor()) {
        const rawAuthor = annotation.getAuthor()?.trim()
        if (rawAuthor) author = rawAuthor
      }
    } catch {
      // Ignore missing author property.
    }
    return buildReviewOrExternalRecord(pageIndex, annotation, annotIndex, subtype, rect, quadPoints, color, opacity, contents, author)
  } catch {
    return null
  }
}

function buildReviewOrExternalRecord(
  pageIndex: number,
  annotation: InstanceType<typeof mupdf.PDFAnnotation>,
  annotIndex: number,
  subtype: PdfExternalAnnotationSubtype,
  rect: PdfAnnotationRecord['rect'],
  quadPoints: PdfNormalizedQuad[] | undefined,
  color: string,
  opacity: number,
  contents: string,
  author: string | undefined,
): PdfAnnotationRecord {
  const waeMatch = WAE_NAME_PATTERN.exec(annotation.getName())
  if (waeMatch && subtype !== 'FreeText') {
    const markupType = subtypeToWaeMarkupType(subtype)
    if (markupType) {
      const fallbackQuad: PdfNormalizedQuad = [
        rect.x, rect.y,
        rect.x + rect.width, rect.y,
        rect.x, rect.y + rect.height,
        rect.x + rect.width, rect.y + rect.height,
      ]
      const record: PdfMarkupAnnotationRecord = {
        id: waeMatch[1],
        type: markupType,
        pageIndex,
        rect,
        quadPoints: quadPoints && quadPoints.length > 0 ? quadPoints : [fallbackQuad],
        color,
        opacity,
        contents,
        ...(author ? { author } : {}),
        origin: 'wae',
      }
      return record
    }
    if (subtype === 'Text') {
      let icon: string | undefined
      try {
        const rawIcon = annotation.getIcon?.()?.trim()
        if (rawIcon) icon = rawIcon
      } catch {
        // Ignore missing icon property.
      }
      const record: PdfNoteAnnotationRecord = {
        id: waeMatch[1],
        type: 'note',
        pageIndex,
        rect,
        ...(quadPoints ? { quadPoints } : {}),
        color,
        opacity,
        contents,
        ...(author ? { author } : {}),
        ...(icon ? { icon } : {}),
        origin: 'wae',
      }
      return record
    }
  }

  const externalRecord: PdfExternalAnnotationRecord = {
    id: stableExternalAnnotationId(pageIndex, annotation, annotIndex),
    type: 'external',
    subtype,
    pageIndex,
    rect,
    ...(quadPoints ? { quadPoints } : {}),
    color,
    opacity,
    contents,
    ...(author ? { author } : {}),
    origin: 'external',
  }
  return externalRecord
}

/** Collect active WAE text annotations for a single already-loaded page (no image previews). */
export function pageTextAnnotations(
  page: InstanceType<typeof mupdf.PDFPage>,
  pageIndex: number,
): PdfTextAnnotationRecord[] {
  const records: PdfTextAnnotationRecord[] = []
  const annotations = page.getAnnotations()
  try {
    for (const annotation of annotations) {
      const record = readWaeRecord(page, pageIndex, annotation, false)
      if (record?.type === 'text' && record.text.trim().length > 0) records.push(record)
    }
  } finally {
    annotations.forEach(destroyObject)
  }
  return records
}

function stripImagePreview(record: PdfAnnotationRecord): PdfAnnotationRecord {
  if (record.type === 'image' && record.previewPng !== undefined) {
    const { previewPng: _omitted, ...rest } = record
    return rest
  }
  return record
}

function ensureAnnotationIndex(state: OpenDocumentState): {
  annotationsByPage: Map<number, PdfAnnotationRecord[]>
  annotationPageById: Map<string, number>
} {
  if (!state.annotationsByPage) state.annotationsByPage = new Map()
  if (!state.annotationPageById) state.annotationPageById = new Map()
  return {
    annotationsByPage: state.annotationsByPage,
    annotationPageById: state.annotationPageById,
  }
}

export function isAnnotationIndexReady(state: OpenDocumentState): boolean {
  if (!state.annotationsByPage || !state.annotationPageById) return false
  const count = state.document.countPages()
  return count > 0 && state.annotationsByPage.size === count
}

export function invalidateAnnotationIndex(state: OpenDocumentState): void {
  state.annotationsByPage?.clear()
  state.annotationPageById?.clear()
}

function readPageAnnotations(
  page: InstanceType<typeof mupdf.PDFPage>,
  pageIndex: number,
  includeImagePreview: ImagePreviewSelection,
): PdfAnnotationRecord[] {
  const records: PdfAnnotationRecord[] = []
  const annotations = page.getAnnotations()
  try {
    for (let i = 0; i < annotations.length; i += 1) {
      const record = readAnnotationRecord(page, pageIndex, annotations[i]!, includeImagePreview, i)
      if (record) records.push(record)
    }
  } finally {
    annotations.forEach(destroyObject)
  }
  return records
}

export function listAnnotations(
  state: OpenDocumentState,
  includeImagePreview: ImagePreviewSelection = false,
): PdfAnnotationRecord[] {
  const { annotationsByPage, annotationPageById } = ensureAnnotationIndex(state)
  annotationsByPage.clear()
  annotationPageById.clear()

  const records: PdfAnnotationRecord[] = []
  try {
    const count = state.document.countPages()
    for (let pageIndex = 0; pageIndex < count; pageIndex += 1) {
      const page = state.document.loadPage(pageIndex)
      try {
        const pageRecords = readPageAnnotations(page, pageIndex, includeImagePreview)
        const cachedRecords: PdfAnnotationRecord[] = []
        for (const record of pageRecords) {
          records.push(record)
          cachedRecords.push(stripImagePreview(record))
          annotationPageById.set(record.id, pageIndex)
        }
        annotationsByPage.set(pageIndex, cachedRecords)
      } finally {
        destroyObject(page)
      }
    }
    return records
  } catch (error) {
    invalidateAnnotationIndex(state)
    throw error
  } finally {
    trimStore(0)
  }
}

function refreshDirtyPages(
  state: OpenDocumentState,
  dirtyPages: readonly number[],
  includeImagePreview: ImagePreviewSelection,
): PdfAnnotationRecord[] {
  const { annotationsByPage, annotationPageById } = ensureAnnotationIndex(state)
  const count = state.document.countPages()
  const uniqueDirty = new Set<number>()
  for (const pageIndex of dirtyPages) {
    if (!Number.isInteger(pageIndex) || pageIndex < 0 || pageIndex >= count) {
      return listAnnotations(state, includeImagePreview)
    }
    uniqueDirty.add(pageIndex)
  }
  if (includeImagePreview instanceof Set) {
    for (const id of includeImagePreview) {
      const indexedPage = annotationPageById.get(id)
      if (indexedPage !== undefined && indexedPage >= 0 && indexedPage < count) {
        uniqueDirty.add(indexedPage)
      }
    }
  }

  const freshByPage = new Map<number, PdfAnnotationRecord[]>()
  try {
    for (const pageIndex of uniqueDirty) {
      const previous = annotationsByPage.get(pageIndex)
      if (previous) {
        for (const oldRecord of previous) {
          if (annotationPageById.get(oldRecord.id) === pageIndex) {
            annotationPageById.delete(oldRecord.id)
          }
        }
      }
      const page = state.document.loadPage(pageIndex)
      try {
        const pageRecords = readPageAnnotations(page, pageIndex, includeImagePreview)
        const cachedRecords: PdfAnnotationRecord[] = []
        for (const record of pageRecords) {
          cachedRecords.push(stripImagePreview(record))
          annotationPageById.set(record.id, pageIndex)
        }
        annotationsByPage.set(pageIndex, cachedRecords)
        freshByPage.set(pageIndex, pageRecords)
      } finally {
        destroyObject(page)
      }
    }
  } catch (error) {
    invalidateAnnotationIndex(state)
    throw error
  }

  const flattened: PdfAnnotationRecord[] = []
  for (const [pageIndex, cachedRecords] of annotationsByPage) {
    const pageRecords = freshByPage.get(pageIndex) ?? cachedRecords
    for (const record of pageRecords) {
      flattened.push(record)
    }
  }
  return flattened
}

function hasSignatureAcroFormField(
  field: InstanceType<typeof mupdf.PDFObject>,
  visited: Set<number>,
  depth: number,
): boolean {
  if (depth >= MAX_ACROFORM_DEPTH || !field.isDictionary()) {
    return false
  }
  const indirect = field.isIndirect() ? field.asIndirect() : null
  if (indirect !== null) {
    if (visited.has(indirect)) {
      return false
    }
    visited.add(indirect)
  }
  return withPdfHandles((own) => {
    const fieldType = own(field.get('FT'))
    if (fieldType.isName() && fieldType.asName() === 'Sig') {
      return true
    }
    const kids = own(field.get('Kids'))
    if (!kids.isArray()) {
      return false
    }
    for (let i = 0; i < kids.length; i += 1) {
      const kid = own(kids.get(i))
      if (hasSignatureAcroFormField(kid, visited, depth + 1)) {
        return true
      }
    }
    return false
  })
}

/**
 * Inspect ISO 32000-1 document-level signature signals (`/Root /Perms` DocMDP/UR3,
 * `/Root /AcroForm /SigFlags` SignaturesExist bit, and `/Root /AcroForm /Fields`
 * including nested `/Kids` with `/FT /Sig`) so invisible or certification
 * signatures without page widgets are detected on open.
 */
function hasDocumentLevelSignatures(doc: InstanceType<typeof mupdf.PDFDocument>): boolean {
  try {
    return withPdfHandles((own) => {
      const trailer = own(doc.getTrailer())
      if (!trailer.isDictionary()) {
        return false
      }
      const root = own(trailer.get('Root'))
      if (!root.isDictionary()) {
        return false
      }

      const perms = own(root.get('Perms'))
      if (perms.isDictionary()) {
        const docMdp = own(perms.get('DocMDP'))
        if (!docMdp.isNull() && docMdp.isDictionary()) {
          return true
        }
        const ur3 = own(perms.get('UR3'))
        if (!ur3.isNull() && ur3.isDictionary()) {
          return true
        }
      }

      const acroForm = own(root.get('AcroForm'))
      if (!acroForm.isDictionary()) {
        return false
      }

      const sigFlags = own(acroForm.get('SigFlags'))
      if (sigFlags.isNumber()) {
        const flags = sigFlags.asNumber()
        if (Number.isFinite(flags) && (Math.trunc(flags) & 1) !== 0) {
          return true
        }
      }

      const fields = own(acroForm.get('Fields'))
      if (!fields.isArray()) {
        return false
      }
      const visited = new Set<number>()
      for (let i = 0; i < fields.length; i += 1) {
        const field = own(fields.get(i))
        if (hasSignatureAcroFormField(field, visited, 0)) {
          return true
        }
      }
      return false
    })
  } catch (error) {
    console.warn('Could not inspect document-level PDF signatures', error)
    return false
  }
}

/**
 * Inspect page bounds, signature fields, and WAE annotations in a single pass
 * over the document (1×N `loadPage` WASM crossings instead of 3×N), while
 * populating the incremental annotation index and capping eager Stamp previews.
 */
function inspectDocumentPages(state: OpenDocumentState): {
  pages: PdfPageInfo[]
  annotations: PdfAnnotationRecord[]
  hasSignatures: boolean
} {
  const { annotationsByPage, annotationPageById } = ensureAnnotationIndex(state)
  annotationsByPage.clear()
  annotationPageById.clear()

  const pages: PdfPageInfo[] = []
  const annotations: PdfAnnotationRecord[] = []
  let hasSignatures = hasDocumentLevelSignatures(state.document)
  let eagerStampPreviews = 0
  try {
    const count = state.document.countPages()
    for (let pageIndex = 0; pageIndex < count; pageIndex += 1) {
      const page = state.document.loadPage(pageIndex)
      try {
        const bounds = pageBounds(page)
        pages.push({
          index: pageIndex,
          width: bounds[2] - bounds[0],
          height: bounds[3] - bounds[1],
          rotation: getPageRotation(page),
        })
        if (!hasSignatures) {
          const widgets = page.getWidgets()
          try {
            if (widgets.some((widget) => widget.getFieldType() === 'signature')) {
              hasSignatures = true
            }
          } finally {
            widgets.forEach(destroyObject)
          }
        }
        const pageAnnots = page.getAnnotations()
        const cachedRecords: PdfAnnotationRecord[] = []
        try {
          for (let i = 0; i < pageAnnots.length; i += 1) {
            const annotation = pageAnnots[i]!
            const allowEagerPreview = pageIndex < INITIAL_EAGER_STAMP_PREVIEW_PAGES
              && eagerStampPreviews < INITIAL_EAGER_STAMP_PREVIEW_CAP
            const record = readAnnotationRecord(page, pageIndex, annotation, allowEagerPreview, i)
            if (record) {
              if (record.type === 'image' && record.previewPng) eagerStampPreviews += 1
              annotations.push(record)
              cachedRecords.push(stripImagePreview(record))
              annotationPageById.set(record.id, pageIndex)
            }
          }
        } finally {
          pageAnnots.forEach(destroyObject)
        }
        annotationsByPage.set(pageIndex, cachedRecords)
      } finally {
        destroyObject(page)
      }
    }
    return { pages, annotations, hasSignatures }
  } catch (error) {
    invalidateAnnotationIndex(state)
    throw error
  } finally {
    trimStore(0)
  }
}

export function listPages(state: OpenDocumentState): PdfPageInfo[] {
  const pages: PdfPageInfo[] = []
  const count = state.document.countPages()
  for (let pageIndex = 0; pageIndex < count; pageIndex += 1) {
    const page = state.document.loadPage(pageIndex)
    try {
      const bounds = pageBounds(page)
      pages.push({
        index: pageIndex,
        width: bounds[2] - bounds[0],
        height: bounds[3] - bounds[1],
        rotation: getPageRotation(page),
      })
    } finally {
      destroyObject(page)
    }
  }
  return pages
}

export function getJournalStepCount(state: OpenDocumentState): number {
  if (!state.journalEnabled || state.journalBatchOperationOpen || typeof state.document.getJournal !== 'function') {
    return 0
  }
  return state.document.getJournal().steps.length
}

export function canRedoJournal(state: OpenDocumentState): boolean {
  if (!state.journalEnabled || state.journalBatchOperationOpen || typeof state.document.canRedo !== 'function') {
    return false
  }
  if (!state.document.canRedo()) return false
  if (
    typeof state.maxJournalRedoPosition === 'number'
    && Number.isFinite(state.maxJournalRedoPosition)
    && typeof state.document.getJournal === 'function'
  ) {
    return state.document.getJournal().position < state.maxJournalRedoPosition
  }
  return true
}

export function journalState(state: OpenDocumentState): Pick<PdfMutationResult, 'canUndo' | 'canRedo' | 'dirty'> {
  if (!state.journalEnabled || typeof state.document.getJournal !== 'function') {
    return { canUndo: false, canRedo: false, dirty: false }
  }
  if (state.journalBatchOperationOpen) {
    return { canUndo: true, canRedo: false, dirty: true }
  }
  const journal = state.document.getJournal()
  const savedPosition = state.savedJournalPosition === undefined ? 0 : state.savedJournalPosition
  return {
    canUndo: typeof state.document.canUndo === 'function' ? state.document.canUndo() : false,
    canRedo: canRedoJournal(state),
    dirty: savedPosition === null ? true : journal.position !== savedPosition,
  }
}

export interface CheckpointJournalOptions {
  /**
   * True when checkpointing at a save boundary (`savedJournalPosition = 0`, `dirty = false`).
   * False when checkpointing mid-session after unsaved edits (`savedJournalPosition = null`, `dirty = true`).
   */
  markSaved?: boolean
  /** Optional already-serialized PDF buffer (e.g. `finalBuffer`) to avoid re-serializing. */
  serializedBuffer?: InstanceType<typeof mupdf.Buffer>
}

/**
 * MuPDF WASM does not expose partial journal trimming, so we checkpoint by
 * reopening a clean journaled PDFDocument from the current serialized state,
 * destroying the previous handle, invalidating the annotation index, and
 * trimming the shared MuPDF store.
 *
 * Encrypted documents preserve encryption via `encrypt=keep` and must
 * re-authenticate cleanly before swapping the live document handle.
 */
export function checkpointDocumentJournal(
  state: OpenDocumentState,
  options?: CheckpointJournalOptions,
): boolean {
  if (!state.journalEnabled) return false
  let ownedBuffer: InstanceType<typeof mupdf.Buffer> | undefined
  let replacement: InstanceType<typeof mupdf.PDFDocument> | undefined
  try {
    const saveOptions = state.encrypted
      ? 'compress=yes,compress-fonts=yes,encrypt=keep'
      : 'compress=yes,compress-fonts=yes'
    const sourceBuffer = options?.serializedBuffer
      ?? (ownedBuffer = state.document.saveToBuffer(saveOptions))
    if (sourceBuffer.length <= 0) return false
    replacement = new mupdf.PDFDocument(sourceBuffer)
    if (state.encrypted) {
      const secret = state.password ?? ''
      if (replacement.authenticatePassword(secret) <= 0) {
        console.warn('Could not re-authenticate encrypted PDF during journal checkpoint')
        destroyObject(replacement)
        replacement = undefined
        return false
      }
    }
    replacement.enableJournal()
    const previous = state.document
    state.document = replacement
    replacement = undefined
    state.journalEpoch = (state.journalEpoch ?? 0) + 1
    state.savedJournalPosition = options?.markSaved ? 0 : null
    state.maxJournalRedoPosition = null
    invalidateAnnotationIndex(state)
    destroyObject(previous)
    trimStore(0)
    return true
  } catch (error) {
    console.warn('Could not checkpoint the MuPDF journal', error)
    destroyObject(replacement)
    return false
  } finally {
    destroyObject(ownedBuffer)
  }
}

export interface MarkDocumentSavedOptions {
  journalPosition?: number
  journalEpoch?: number
}

/**
 * Record that the document state captured at `journalPosition`/`journalEpoch`
 * has been durably written to disk. When the journal has grown past the save
 * checkpoint threshold AND no newer unsaved edits exist beyond `journalPosition`
 * AND no deferred batch is active, checkpoints the journal here to cap WASM RAM.
 */
export function markDocumentSaved(
  state: OpenDocumentState,
  options?: MarkDocumentSavedOptions,
): {
  checkpointed: boolean
  canUndo: boolean
  canRedo: boolean
  dirty: boolean
} {
  if (!state.journalEnabled || typeof state.document.getJournal !== 'function') {
    return { checkpointed: false, ...journalState(state) }
  }
  const journal = state.document.getJournal()
  const currentPosition = journal.position
  const currentSteps = journal.steps.length
  const currentEpoch = state.journalEpoch ?? 0

  const targetPosition = options?.journalPosition ?? currentPosition
  const targetEpoch = options?.journalEpoch ?? currentEpoch

  const positionValid = Number.isInteger(targetPosition)
    && targetPosition >= 0
    && targetPosition <= currentSteps
  if (targetEpoch !== currentEpoch || !positionValid) {
    state.savedJournalPosition = null
    return { checkpointed: false, ...journalState(state) }
  }

  const checkpointThreshold = state.saveCheckpointJournalSteps ?? DEFAULT_SAVE_CHECKPOINT_JOURNAL_STEPS
  if (
    currentPosition === targetPosition
    && (state.journalCheckpointDeferDepth ?? 0) === 0
    && Number.isFinite(checkpointThreshold)
    && checkpointThreshold > 0
    && currentSteps >= checkpointThreshold
  ) {
    const checkpointed = checkpointDocumentJournal(state, { markSaved: true })
    if (checkpointed) return { checkpointed: true, ...journalState(state) }
  }
  state.savedJournalPosition = targetPosition
  return { checkpointed: false, ...journalState(state) }
}

export function openResult(state: OpenDocumentState): PdfOpenResult {
  requireAuthenticated(state)
  if (!state.journalEnabled) {
    try {
      state.document.enableJournal()
      state.journalEnabled = true
      if (state.savedJournalPosition === undefined) state.savedJournalPosition = 0
    } catch {
      state.journalEnabled = false
    }
  }
  const journal = journalState(state)
  const inspected = inspectDocumentPages(state)
  return {
    needsPassword: false,
    encrypted: state.encrypted,
    canAnnotate: state.journalEnabled && state.document.hasPermission('annotate'),
    canEdit: state.journalEnabled && state.document.hasPermission('edit'),
    canAssemble: state.journalEnabled && state.document.hasPermission('assemble'),
    canPrint: state.document.hasPermission('print') || state.document.hasPermission('print-hq'),
    canCopy: state.document.hasPermission('copy'),
    hasSignatures: inspected.hasSignatures,
    pages: inspected.pages,
    annotations: inspected.annotations,
    ...journal,
  }
}

export interface MutationResultOptions {
  /**
   * Stamp image annotation IDs whose previewPng should be rasterized, or
   * `'all'` when history transitions (undo/redo) may resurrect previously
   * removed Stamp annotations. Defaults to no Stamp re-rasterization.
   */
  previewImageIds?: ReadonlySet<string> | 'all'
  /**
   * Page indices modified by the mutation. When provided and the incremental
   * per-page annotation index is populated, only these pages are reloaded.
   */
  dirtyPages?: readonly number[]
  /** Force a full-document annotation index rebuild (e.g. after undo/redo or page changes). */
  fullRebuild?: boolean
  /** Include updated page dimensions/indices after structural or rotation edits. */
  includePages?: boolean
}

export function mutationResult(
  state: OpenDocumentState,
  options?: MutationResultOptions,
): PdfMutationResult {
  const previewSelection: ImagePreviewSelection = options?.previewImageIds === 'all'
    ? true
    : (options?.previewImageIds && options.previewImageIds.size > 0
        ? options.previewImageIds
        : false)
  const useIncremental = !options?.fullRebuild
    && options?.dirtyPages !== undefined
    && previewSelection !== true
    && isAnnotationIndexReady(state)
  return {
    annotations: useIncremental
      ? refreshDirtyPages(state, options.dirtyPages!, previewSelection)
      : listAnnotations(state, previewSelection),
    ...(options?.includePages ? { pages: listPages(state) } : {}),
    ...journalState(state),
  }
}

/** 图片注释的 previewPng 是 ArrayBuffer，需要随响应 transfer 给 UI 线程。 */
export function mutationTransfer(result: PdfMutationResult): Transferable[] {
  return result.annotations.flatMap((record) => (
    record.type === 'image' && record.previewPng ? [record.previewPng] : []
  ))
}

export function findAnnotationOnPage(
  page: InstanceType<typeof mupdf.PDFPage>,
  pageIndex: number,
  annotationId: string,
): InstanceType<typeof mupdf.PDFAnnotation> | null {
  const annotations = page.getAnnotations()
  let match: InstanceType<typeof mupdf.PDFAnnotation> | undefined
  try {
    match = annotations.find((annotation, index) => (
      readAnnotationRecord(page, pageIndex, annotation, false, index)?.id === annotationId
    ))
    return match ?? null
  } finally {
    for (const annotation of annotations) {
      if (annotation !== match) destroyObject(annotation)
    }
  }
}

function findEditableAnnotationOnPage(
  state: OpenDocumentState,
  pageIndex: number,
  annotationId: string,
): LocatedAnnotation | null {
  const page = state.document.loadPage(pageIndex)
  let match: LocatedAnnotation['annotation'] | null = null
  try {
    match = findAnnotationOnPage(page, pageIndex, annotationId)
    if (match) return { page, annotation: match, pageIndex }
    return null
  } finally {
    if (!match) destroyObject(page)
  }
}

export function findEditableAnnotation(
  state: OpenDocumentState,
  annotationId: string,
  pageIndexHint?: number,
): LocatedAnnotation | null {
  const count = state.document.countPages()
  const checkedPages = new Set<number>()
  const candidatePages: number[] = []

  if (pageIndexHint !== undefined && Number.isInteger(pageIndexHint) && pageIndexHint >= 0 && pageIndexHint < count) {
    candidatePages.push(pageIndexHint)
  }
  const indexedPage = state.annotationPageById?.get(annotationId)
  if (
    indexedPage !== undefined
    && Number.isInteger(indexedPage)
    && indexedPage >= 0
    && indexedPage < count
    && !candidatePages.includes(indexedPage)
  ) {
    candidatePages.push(indexedPage)
  }

  for (const pageIndex of candidatePages) {
    checkedPages.add(pageIndex)
    const found = findEditableAnnotationOnPage(state, pageIndex, annotationId)
    if (found) return found
  }

  try {
    for (let pageIndex = 0; pageIndex < count; pageIndex += 1) {
      if (checkedPages.has(pageIndex)) continue
      const found = findEditableAnnotationOnPage(state, pageIndex, annotationId)
      if (found) return found
    }
    return null
  } finally {
    trimStore(0)
  }
}

export function renderStampPreview(
  state: OpenDocumentState,
  annotationId: string,
  pageIndexHint?: number,
): PdfStampPreviewResult {
  const located = findEditableAnnotation(state, annotationId, pageIndexHint)
  if (!located) {
    throw new PdfWorkerError('annotation-not-found', 'The requested PDF image annotation was not found')
  }
  try {
    const record = readWaeRecord(located.page, located.pageIndex, located.annotation, false)
    if (record?.type !== 'image') {
      throw new PdfWorkerError('annotation-not-found', 'The requested PDF image annotation was not found')
    }
    return {
      annotationId,
      previewPng: rasterizeStampPreview(located.annotation),
    }
  } finally {
    destroyObject(located.annotation)
    destroyObject(located.page)
  }
}

function compactLineSpans(record: PdfTextAnnotationRecord): PdfTextSpan[][] | undefined {
  if (!record.lineSpans || record.lineSpans.length === 0) return undefined
  const baseColor = record.color.toLowerCase()
  const baseBold = record.font.weight >= 700
  const baseItalic = record.font.style !== 'normal'
  let hasDiff = false
  const compacted = record.lineSpans.map((row) => row.map((span) => {
    const out: PdfTextSpan = { text: span.text }
    if (span.color && span.color.toLowerCase() !== baseColor) { out.color = span.color.toLowerCase(); hasDiff = true }
    if (span.bold !== undefined && span.bold !== baseBold) { out.bold = span.bold; hasDiff = true }
    if (span.italic !== undefined && span.italic !== baseItalic) { out.italic = span.italic; hasDiff = true }
    if (span.spaceWidthPt && span.spaceWidthPt > 0 && span.text === ' ') { out.spaceWidthPt = span.spaceWidthPt; hasDiff = true }
    return out
  }))
  return hasDiff ? compacted : undefined
}

export function writeMetadata(
  state: OpenDocumentState,
  annotation: InstanceType<typeof mupdf.PDFAnnotation>,
  record: PdfTextAnnotationRecord | PdfImageAnnotationRecord,
): void {
  withPdfHandles((own) => {
    const payload: Record<string, unknown> = record.type === 'text'
      ? {
          id: record.id,
          rect: record.rect,
          font: record.font,
          fontSize: record.fontSize,
          ...(record.baseline !== undefined ? { baseline: record.baseline } : {}),
          ...(record.lineHeight !== undefined ? { lineHeight: record.lineHeight } : {}),
          ...(record.firstLineIndent !== undefined ? { firstLineIndent: record.firstLineIndent } : {}),
          ...(record.paragraph ? { paragraph: true } : {}),
          ...(record.align && record.align !== 'left' ? { align: record.align } : {}),
          ...(compactLineSpans(record) ? { lineSpans: compactLineSpans(record) } : {}),
          ...(record.fontMono ? { fontMono: true } : {}),
          ...(record.letterSpacingPt ? { letterSpacingPt: record.letterSpacingPt } : {}),
          underline: record.underline,
          color: record.color,
          ...(record.appearanceRotation !== undefined ? { appearanceRotation: record.appearanceRotation } : {}),
        }
      : {
          id: record.id,
          rect: record.rect,
          mimeType: record.mimeType,
          ...(record.appearanceRotation !== undefined ? { appearanceRotation: record.appearanceRotation } : {}),
        }
    const metadata = own(state.document.newDictionary())
    metadata.put('Version', own(state.document.newInteger(WAE_METADATA_VERSION)))
    metadata.put('Kind', own(state.document.newName(record.type === 'text' ? 'Text' : 'Image')))
    metadata.put('Payload', own(state.document.newString(JSON.stringify(payload))))
    own(annotation.getObject()).put('WAE', metadata)
  })
}
