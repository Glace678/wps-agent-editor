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
          const record = readWaeRecord(page, pageIndex, annotation, true)
          if (record) annotations.push(record)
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

export function getJournalStepCount(state: OpenDocumentState): number {
  if (!state.journalEnabled || typeof state.document.getJournal !== 'function') return 0
  return state.document.getJournal().steps.length
}

export function journalState(state: OpenDocumentState): Pick<PdfMutationResult, 'canUndo' | 'canRedo' | 'dirty'> {
  if (!state.journalEnabled || typeof state.document.getJournal !== 'function') {
    return { canUndo: false, canRedo: false, dirty: false }
  }
  const journal = state.document.getJournal()
  const savedPosition = state.savedJournalPosition === undefined ? 0 : state.savedJournalPosition
  return {
    canUndo: typeof state.document.canUndo === 'function' ? state.document.canUndo() : false,
    canRedo: typeof state.document.canRedo === 'function' ? state.document.canRedo() : false,
    dirty: savedPosition === null ? true : journal.position !== savedPosition,
  }
}

export interface CheckpointJournalOptions {
  /**
   * True when checkpointing at a save boundary (`savedJournalPosition = 0`, `dirty = false`).
   * False when checkpointing mid-session after unsaved edits (`savedJournalPosition = null`, `dirty = true`).
   */
  markSaved?: boolean
  /** Optional already-serialized PDF buffer (e.g. `finalBuffer` from `saveDocument`) to avoid re-serializing. */
  serializedBuffer?: InstanceType<typeof mupdf.Buffer>
}

/**
 * MuPDF WASM does not expose partial journal trimming, so we checkpoint by
 * reopening a clean journaled PDFDocument from the current serialized state,
 * destroying the previous handle, and trimming the shared MuPDF store.
 *
 * Encrypted documents are skipped because the worker does not retain user
 * passwords after unlock and cannot reopen an encrypted buffer.
 */
export function checkpointDocumentJournal(
  state: OpenDocumentState,
  options?: CheckpointJournalOptions,
): boolean {
  if (!state.journalEnabled || state.encrypted) return false
  let ownedBuffer: InstanceType<typeof mupdf.Buffer> | undefined
  let replacement: InstanceType<typeof mupdf.PDFDocument> | undefined
  try {
    const sourceBuffer = options?.serializedBuffer
      ?? (ownedBuffer = state.document.saveToBuffer('compress=yes,compress-fonts=yes'))
    if (sourceBuffer.length <= 0) return false
    replacement = new mupdf.PDFDocument(sourceBuffer)
    replacement.enableJournal()
    const previous = state.document
    state.document = replacement
    replacement = undefined
    state.savedJournalPosition = options?.markSaved ? 0 : null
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
