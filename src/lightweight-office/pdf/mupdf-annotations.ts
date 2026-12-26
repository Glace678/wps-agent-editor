import type { PdfAnnotationRecord, PdfImageAnnotationRecord, PdfMutationResult, PdfOpenResult, PdfPageInfo, PdfTextAnnotationRecord, PdfTextSpan } from './mupdf-protocol'
import { parseWaePayload, readPdfObjectString, sanitizeHexColor, sanitizeLineSpans, validFontDescriptor, validNormalizedRect, WAE_METADATA_VERSION, WAE_NAME_PATTERN } from './worker/wae-limits'
import { destroyObject, withPdfHandles } from './worker/handles'
import { copyArrayBuffer, mupdf, requireAuthenticated, trimStore, type LocatedAnnotation, type OpenDocumentState } from './mupdf-engine'
import { normalizeRect, pageBounds } from './mupdf-geometry'

export type ImagePreviewSelection = boolean | ReadonlySet<string>

export function readWaeRecord(
  page: InstanceType<typeof mupdf.PDFPage>,
  pageIndex: number,
  annotation: InstanceType<typeof mupdf.PDFAnnotation>,
  includeImagePreview: ImagePreviewSelection,
): PdfAnnotationRecord | null {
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
        }
      }

      if (kind === 'Image' && annotation.getType() === 'Stamp') {
        const mimeType = payload.mimeType === 'image/jpeg' || payload.mimeType === 'image/webp'
          ? payload.mimeType
          : 'image/png'
        const result: PdfImageAnnotationRecord = {
          id: match[1],
          type: 'image',
          pageIndex,
          rect,
          mimeType,
        }
        const shouldIncludePreview = includeImagePreview === true
          || (includeImagePreview !== false && includeImagePreview.has(match[1]))
        if (shouldIncludePreview) {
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
            result.previewPng = copyArrayBuffer(pixmap.asPNG())
          } finally {
            destroyObject(pixmap)
          }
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
    for (const annotation of annotations) {
      const record = readWaeRecord(page, pageIndex, annotation, includeImagePreview)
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

/**
 * Inspect page bounds, signature fields, and WAE annotations in a single pass
 * over the document (1×N `loadPage` WASM crossings instead of 3×N).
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
  let hasSignatures = false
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
        const pageRecords = readPageAnnotations(page, pageIndex, true)
        const cachedRecords: PdfAnnotationRecord[] = []
        for (const record of pageRecords) {
          annotations.push(record)
          cachedRecords.push(stripImagePreview(record))
          annotationPageById.set(record.id, pageIndex)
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

function journalState(state: OpenDocumentState): Pick<PdfMutationResult, 'canUndo' | 'canRedo' | 'dirty'> {
  if (!state.journalEnabled) return { canUndo: false, canRedo: false, dirty: false }
  const journal = state.document.getJournal()
  return {
    canUndo: state.document.canUndo(),
    canRedo: state.document.canRedo(),
    dirty: journal.position > 0,
  }
}

export function openResult(state: OpenDocumentState): PdfOpenResult {
  requireAuthenticated(state)
  if (!state.journalEnabled) {
    try {
      state.document.enableJournal()
      state.journalEnabled = true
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
  /**
   * Force a full-document annotation index rebuild (e.g. after undo/redo).
   */
  fullRebuild?: boolean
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
    match = annotations.find((annotation) => (
      readWaeRecord(page, pageIndex, annotation, false)?.id === annotationId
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

function compactLineSpans(
  lineSpans: PdfTextSpan[][] | undefined,
  baseColor: string,
  baseBold: boolean,
  baseItalic: boolean,
): PdfTextSpan[][] | undefined {
  if (!lineSpans || lineSpans.length === 0) return undefined
  const normalizedBaseColor = sanitizeHexColor(baseColor, '#000000')
  return lineSpans.map((row) => row.map((span) => {
    const out: PdfTextSpan = { text: span.text }
    if (span.color) {
      const cleanColor = sanitizeHexColor(span.color, normalizedBaseColor)
      if (cleanColor !== normalizedBaseColor) out.color = cleanColor
    }
    if (span.bold !== undefined && span.bold !== baseBold) out.bold = span.bold
    if (span.italic !== undefined && span.italic !== baseItalic) out.italic = span.italic
    if (span.spaceWidthPt && Number.isFinite(span.spaceWidthPt) && span.spaceWidthPt > 0) {
      out.spaceWidthPt = span.spaceWidthPt
    }
    return out
  }))
}

export function writeMetadata(
  state: OpenDocumentState,
  annotation: InstanceType<typeof mupdf.PDFAnnotation>,
  record: PdfAnnotationRecord,
): void {
  let payload: Record<string, unknown>
  if (record.type === 'text') {
    const { text: _omittedText, lineSpans, ...rest } = record
    const cleanColor = sanitizeHexColor(rest.color, '#000000')
    const compact = compactLineSpans(
      lineSpans,
      cleanColor,
      rest.font.weight >= 700,
      rest.font.style !== 'normal',
    )
    payload = {
      ...rest,
      color: cleanColor,
      ...(compact ? { lineSpans: compact } : {}),
    }
  } else {
    payload = {
      id: record.id,
      type: record.type,
      pageIndex: record.pageIndex,
      rect: record.rect,
      mimeType: record.mimeType,
    }
  }
  withPdfHandles((own) => {
    const metadata = own(state.document.newDictionary())
    metadata.put('Version', own(state.document.newInteger(WAE_METADATA_VERSION)))
    metadata.put('Kind', own(state.document.newName(record.type === 'text' ? 'Text' : 'Image')))
    metadata.put('Payload', own(state.document.newString(JSON.stringify(payload))))
    own(annotation.getObject()).put('WAE', metadata)
  })
}
