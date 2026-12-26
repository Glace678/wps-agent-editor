import type { PdfAnnotationRecord, PdfImageAnnotationRecord, PdfMutationResult, PdfOpenResult, PdfPageInfo, PdfStampPreviewResult, PdfTextAnnotationRecord, PdfTextSpan } from './mupdf-protocol'
import { parseWaePayload, readPdfObjectString, sanitizeHexColor, sanitizeLineSpans, validFontDescriptor, validNormalizedRect, WAE_METADATA_VERSION, WAE_NAME_PATTERN } from './worker/wae-limits'
import { destroyObject, withPdfHandles } from './worker/handles'
import { PdfWorkerError, copyArrayBuffer, mupdf, requireAuthenticated, type LocatedAnnotation, type OpenDocumentState } from './mupdf-engine'
import { normalizeRect, pageBounds } from './mupdf-geometry'

export type ImagePreviewSelection = boolean | ReadonlySet<string>

export const INITIAL_EAGER_STAMP_PREVIEW_PAGES = 3
export const INITIAL_EAGER_STAMP_PREVIEW_CAP = 24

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

function listAnnotations(
  state: OpenDocumentState,
  includeImagePreview: ImagePreviewSelection = false,
): PdfAnnotationRecord[] {
  const records: PdfAnnotationRecord[] = []
  for (let pageIndex = 0; pageIndex < state.document.countPages(); pageIndex += 1) {
    const page = state.document.loadPage(pageIndex)
    try {
      const annotations = page.getAnnotations()
      try {
        for (const annotation of annotations) {
          const record = readWaeRecord(page, pageIndex, annotation, includeImagePreview)
          if (record) records.push(record)
        }
      } finally {
        annotations.forEach(destroyObject)
      }
    } finally {
      destroyObject(page)
    }
  }
  return records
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
  const pages: PdfPageInfo[] = []
  const annotations: PdfAnnotationRecord[] = []
  let hasSignatures = false
  let eagerStampPreviews = 0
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
      const pageAnnots = page.getAnnotations()
      try {
        for (const annotation of pageAnnots) {
          const allowEagerPreview = pageIndex < INITIAL_EAGER_STAMP_PREVIEW_PAGES
            && eagerStampPreviews < INITIAL_EAGER_STAMP_PREVIEW_CAP
          const record = readWaeRecord(page, pageIndex, annotation, allowEagerPreview)
          if (record) {
            if (record.type === 'image' && record.previewPng) eagerStampPreviews += 1
            annotations.push(record)
          }
        }
      } finally {
        pageAnnots.forEach(destroyObject)
      }
    } finally {
      destroyObject(page)
    }
  }
  return { pages, annotations, hasSignatures }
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
  return {
    annotations: listAnnotations(state, previewSelection),
    ...journalState(state),
  }
}

/** 图片注释的 previewPng 是 ArrayBuffer，需要随响应 transfer 给 UI 线程。 */
export function mutationTransfer(result: PdfMutationResult): Transferable[] {
  return result.annotations.flatMap((record) => (
    record.type === 'image' && record.previewPng ? [record.previewPng] : []
  ))
}

function findImageAnnotationOnPage(
  state: OpenDocumentState,
  pageIndex: number,
  annotationId: string,
): LocatedAnnotation | null {
  const page = state.document.loadPage(pageIndex)
  let match: LocatedAnnotation['annotation'] | undefined
  try {
    const annotations = page.getAnnotations()
    try {
      match = annotations.find((annotation) => {
        const record = readWaeRecord(page, pageIndex, annotation, false)
        return record?.type === 'image' && record.id === annotationId
      })
      if (match) return { page, annotation: match }
    } finally {
      for (const annotation of annotations) if (annotation !== match) destroyObject(annotation)
    }
  } finally {
    if (!match) destroyObject(page)
  }
  return null
}

export function renderStampPreview(
  state: OpenDocumentState,
  annotationId: string,
  pageIndexHint?: number,
): PdfStampPreviewResult {
  const pageCount = state.document.countPages()
  let located: LocatedAnnotation | null = null
  const hasValidHint = typeof pageIndexHint === 'number'
    && Number.isInteger(pageIndexHint)
    && pageIndexHint >= 0
    && pageIndexHint < pageCount
  if (hasValidHint) {
    located = findImageAnnotationOnPage(state, pageIndexHint, annotationId)
  }
  if (!located) {
    for (let pageIndex = 0; pageIndex < pageCount; pageIndex += 1) {
      if (hasValidHint && pageIndex === pageIndexHint) continue
      located = findImageAnnotationOnPage(state, pageIndex, annotationId)
      if (located) break
    }
  }
  if (!located) {
    throw new PdfWorkerError('annotation-not-found', 'The requested PDF image annotation was not found')
  }
  try {
    return {
      annotationId,
      previewPng: rasterizeStampPreview(located.annotation),
    }
  } finally {
    destroyObject(located.annotation)
    destroyObject(located.page)
  }
}

export function findEditableAnnotation(state: OpenDocumentState, annotationId: string): LocatedAnnotation | null {
  for (let pageIndex = 0; pageIndex < state.document.countPages(); pageIndex += 1) {
    const page = state.document.loadPage(pageIndex)
    let match: LocatedAnnotation['annotation'] | undefined
    try {
      const annotations = page.getAnnotations()
      try {
        match = annotations.find((annotation) => (
          readWaeRecord(page, pageIndex, annotation, false)?.id === annotationId
        ))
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
