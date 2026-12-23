import type {
  PdfAnnotationRecord,
  PdfFontDescriptor,
  PdfImageAnnotationRecord,
  PdfMutationResult,
  PdfNormalizedRect,
  PdfOpenResult,
  PdfPageImage,
  PdfPageInfo,
  PdfRenderResult,
  PdfRotation,
  PdfSaveResult,
  PdfTextAnnotationRecord,
  PdfTextLayer,
  PdfTextLine,
  PdfTextSpan,
  PdfWorkerRequest,
  PdfWorkerResponse,
} from './mupdf-protocol'
import { PDF_TEXT_WRAP_TOLERANCE, inferBlockAlign, textParagraphs } from './pdf-text-paragraphs'
import { normalizePdfUnicodeText, parsePdfFontName } from './pdf-text-normalize'
import {
  BUILTIN_PDF_FONTS,
  MAX_FONT_BYTES,
  MAX_IMAGE_BYTES,
  MAX_IMAGE_PIXELS,
  MAX_PAGE_PIXELS,
  MAX_PAGE_SIDE,
  MAX_SAVE_BYTES,
  parseWaePayload,
  readPdfObjectString,
  validFontDescriptor,
  validNormalizedRect,
  WAE_METADATA_VERSION,
  WAE_NAME_PATTERN,
} from './worker/wae-limits'
import { destroyObject, withPdfHandles } from './worker/handles'
import { detectImageMime } from './pdf-image-header'

type MuPdfApi = typeof import('mupdf').default

interface OpenDocumentState {
  documentId: string
  document: InstanceType<typeof mupdf.PDFDocument>
  encrypted: boolean
  authenticated: boolean
  journalEnabled: boolean
  fonts: Map<string, InstanceType<typeof mupdf.Font>>
}

interface WorkerResult {
  result: unknown
  transfer?: Transferable[]
}

interface LocatedAnnotation {
  page: InstanceType<typeof mupdf.PDFPage>
  annotation: InstanceType<typeof mupdf.PDFAnnotation>
}

class PdfWorkerError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message)
  }
}

let current: OpenDocumentState | null = null
let requestQueue = Promise.resolve()
let mupdf: MuPdfApi
let emptyStore: () => void = () => undefined
let mupdfReady: Promise<void> | null = null

function initializeMuPdf(): Promise<void> {
  if (!mupdfReady) {
    mupdfReady = import('mupdf')
      .then((module) => {
        mupdf = module.default
        emptyStore = module.emptyStore
      })
      .catch((error) => {
        // 一次性打包/CDN 失败不应永久污染：复位为未初始化状态，让下一请求重新 import。
        // 同时抛出专用错误码，与文档级错误区分。
        mupdfReady = null
        throw new PdfWorkerError(
          'mupdf-load-failed',
          error instanceof Error ? error.message : 'Could not load the MuPDF module',
        )
      })
  }
  return mupdfReady
}

function copyArrayBuffer(bytes: Uint8Array<ArrayBufferLike>): ArrayBuffer {
  const copy = new Uint8Array(bytes.byteLength)
  copy.set(bytes)
  return copy.buffer
}

function disposeCurrent(): void {
  if (!current) return
  for (const font of current.fonts.values()) destroyObject(font)
  destroyObject(current.document)
  current = null
  try {
    emptyStore()
  } catch {
    // The shared MuPDF store can already be empty.
  }
}

function requireDocument(documentId: string): OpenDocumentState {
  if (!current || current.documentId !== documentId) {
    throw new PdfWorkerError('stale-document', 'The PDF request belongs to a closed document')
  }
  return current
}

function requireAuthenticated(state: OpenDocumentState): void {
  if (!state.authenticated) {
    throw new PdfWorkerError('password-required', 'The PDF password is required')
  }
}

function pageBounds(page: InstanceType<typeof mupdf.PDFPage>): [number, number, number, number] {
  const bounds = page.getBounds('CropBox')
  const width = bounds[2] - bounds[0]
  const height = bounds[3] - bounds[1]
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
    throw new PdfWorkerError('invalid-page', 'The PDF page has an invalid CropBox')
  }
  return bounds
}

function normalizeRect(
  page: InstanceType<typeof mupdf.PDFPage>,
  rect: [number, number, number, number],
): PdfNormalizedRect {
  const bounds = pageBounds(page)
  const pageWidth = bounds[2] - bounds[0]
  const pageHeight = bounds[3] - bounds[1]
  const x = (rect[0] - bounds[0]) / pageWidth
  const y = (rect[1] - bounds[1]) / pageHeight
  const width = (rect[2] - rect[0]) / pageWidth
  const height = (rect[3] - rect[1]) / pageHeight
  return {
    x: Math.min(Math.max(x, 0), 1),
    y: Math.min(Math.max(y, 0), 1),
    width: Math.min(Math.max(width, 0), 1),
    height: Math.min(Math.max(height, 0), 1),
  }
}

function denormalizeRect(
  page: InstanceType<typeof mupdf.PDFPage>,
  rect: PdfNormalizedRect,
): [number, number, number, number] {
  const bounds = pageBounds(page)
  const pageWidth = bounds[2] - bounds[0]
  const pageHeight = bounds[3] - bounds[1]
  const width = Math.min(Math.max(rect.width, 0.002), 1)
  const height = Math.min(Math.max(rect.height, 0.002), 1)
  const x = Math.min(Math.max(rect.x, 0), 1 - width)
  const y = Math.min(Math.max(rect.y, 0), 1 - height)
  return [
    bounds[0] + x * pageWidth,
    bounds[1] + y * pageHeight,
    bounds[0] + (x + width) * pageWidth,
    bounds[1] + (y + height) * pageHeight,
  ]
}

function readWaeRecord(
  page: InstanceType<typeof mupdf.PDFPage>,
  pageIndex: number,
  annotation: InstanceType<typeof mupdf.PDFAnnotation>,
  includeImagePreview: boolean,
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
        const color = typeof payload.color === 'string' ? payload.color : '#000000'
        const fontSize = typeof payload.fontSize === 'number' && Number.isFinite(payload.fontSize)
          ? Math.min(Math.max(payload.fontSize, 0.1), 288)
          : 14
        return {
          id: match[1],
          type: 'text',
          pageIndex,
          rect,
          text: annotation.getContents(),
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
          lineSpans: Array.isArray(payload.lineSpans) ? payload.lineSpans as PdfTextSpan[][] : undefined,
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
        if (includeImagePreview) {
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

function listAnnotations(state: OpenDocumentState): PdfAnnotationRecord[] {
  const records: PdfAnnotationRecord[] = []
  for (let pageIndex = 0; pageIndex < state.document.countPages(); pageIndex += 1) {
    const page = state.document.loadPage(pageIndex)
    try {
      const annotations = page.getAnnotations()
      try {
        for (const annotation of annotations) {
          const record = readWaeRecord(page, pageIndex, annotation, true)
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

function pageInfos(state: OpenDocumentState): PdfPageInfo[] {
  const pages: PdfPageInfo[] = []
  for (let index = 0; index < state.document.countPages(); index += 1) {
    const page = state.document.loadPage(index)
    try {
      const bounds = pageBounds(page)
      pages.push({
        index,
        width: bounds[2] - bounds[0],
        height: bounds[3] - bounds[1],
      })
    } finally {
      destroyObject(page)
    }
  }
  return pages
}

function hasSignatureFields(state: OpenDocumentState): boolean {
  for (let index = 0; index < state.document.countPages(); index += 1) {
    const page = state.document.loadPage(index)
    try {
      const widgets = page.getWidgets()
      try {
        if (widgets.some((widget) => widget.getFieldType() === 'signature')) return true
      } finally {
        widgets.forEach(destroyObject)
      }
    } finally {
      destroyObject(page)
    }
  }
  return false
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

function openResult(state: OpenDocumentState): PdfOpenResult {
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
  return {
    needsPassword: false,
    encrypted: state.encrypted,
    canAnnotate: state.journalEnabled && state.document.hasPermission('annotate'),
    hasSignatures: hasSignatureFields(state),
    pages: pageInfos(state),
    annotations: listAnnotations(state),
    ...journal,
  }
}

function mutationResult(state: OpenDocumentState): PdfMutationResult {
  return {
    annotations: listAnnotations(state),
    ...journalState(state),
  }
}

/** 图片注释的 previewPng 是 ArrayBuffer，需要随响应 transfer 给 UI 线程。 */
function mutationTransfer(result: PdfMutationResult): Transferable[] {
  return result.annotations.flatMap((record) => (
    record.type === 'image' && record.previewPng ? [record.previewPng] : []
  ))
}

function findEditableAnnotation(state: OpenDocumentState, annotationId: string): LocatedAnnotation | null {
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

function withOperation(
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

function colorComponents(value: string): [number, number, number] {
  const match = /^#([0-9a-f]{6})$/i.exec(value)
  if (!match) return [0, 0, 0]
  const number = Number.parseInt(match[1], 16)
  return [
    ((number >> 16) & 0xff) / 255,
    ((number >> 8) & 0xff) / 255,
    (number & 0xff) / 255,
  ]
}

function loadFont(
  state: OpenDocumentState,
  descriptor: PdfFontDescriptor,
  fontData?: ArrayBuffer,
): InstanceType<typeof mupdf.Font> {
  const cached = state.fonts.get(descriptor.fontId)
  if (cached) return cached

  let font: InstanceType<typeof mupdf.Font>
  if (descriptor.fontId.startsWith('builtin:')) {
    const name = descriptor.fontId.slice('builtin:'.length)
    if (!BUILTIN_PDF_FONTS.has(name)) {
      throw new PdfWorkerError('invalid-font', 'The PDF annotation uses an unsupported built-in font')
    }
    font = new mupdf.Font(name)
  } else {
    if (!fontData || fontData.byteLength === 0) {
      throw new PdfWorkerError('font-data-required', 'The selected font has not been loaded')
    }
    if (fontData.byteLength > MAX_FONT_BYTES) {
      throw new PdfWorkerError('font-too-large', 'The selected font exceeds 32 MiB')
    }
    font = new mupdf.Font(descriptor.familyName, fontData, descriptor.faceIndex)
  }
  state.fonts.set(descriptor.fontId, font)
  return font
}

function glyphAdvance(font: InstanceType<typeof mupdf.Font>, text: string, fontSize: number): number {
  let width = 0
  for (const character of text) {
    const glyph = font.encodeCharacter(character)
    width += Math.max(font.advanceGlyph(glyph), 0.25) * fontSize
  }
  return width
}

function wrapText(
  font: InstanceType<typeof mupdf.Font>,
  text: string,
  fontSize: number,
  maxWidth: number,
  firstLineIndent = 0,
  wrapWords = false,
): string[] {
  const lines: string[] = []
  for (const paragraph of text.replaceAll('\r\n', '\n').split('\n')) {
    if (!paragraph) {
      lines.push('')
      continue
    }
    let line = ''
    // F10: maintain the current line's width incrementally instead of
    // re-measuring the whole candidate per character (was O(n^2) calls into
    // encodeCharacter/advanceGlyph on long paragraphs).
    let lineWidth = 0
    for (const character of paragraph) {
      const charWidth = glyphAdvance(font, character, fontSize)
      const availableWidth = Math.max(1, maxWidth - (lines.length === 0 ? firstLineIndent : 0))
      if (line && lineWidth + charWidth > availableWidth + PDF_TEXT_WRAP_TOLERANCE) {
        const candidate = line + character
        const breakAt = wrapWords ? candidate.lastIndexOf(' ') : -1
        if (breakAt > 0) {
          lines.push(candidate.slice(0, breakAt))
          line = candidate.slice(breakAt + 1)
          // The new `line` is the trailing word only; each character is
          // re-measured at most once across successive word breaks, so the
          // whole wrap stays linear in the paragraph length.
          lineWidth = glyphAdvance(font, line, fontSize)
        } else {
          lines.push(line)
          line = character
          lineWidth = charWidth
        }
      } else {
        line += character
        lineWidth += charWidth
      }
    }
    lines.push(line)
  }
  return lines
}

function writeMetadata(
  state: OpenDocumentState,
  annotation: InstanceType<typeof mupdf.PDFAnnotation>,
  record: PdfAnnotationRecord,
): void {
  const payload = record.type === 'text'
    ? record
    : {
        id: record.id,
        type: record.type,
        pageIndex: record.pageIndex,
        rect: record.rect,
        mimeType: record.mimeType,
      }
  withPdfHandles((own) => {
    const metadata = own(state.document.newDictionary())
    metadata.put('Version', own(state.document.newInteger(WAE_METADATA_VERSION)))
    metadata.put('Kind', own(state.document.newName(record.type === 'text' ? 'Text' : 'Image')))
    metadata.put('Payload', own(state.document.newString(JSON.stringify(payload))))
    own(annotation.getObject()).put('WAE', metadata)
  })
}

function applyTextAppearance(
  state: OpenDocumentState,
  page: InstanceType<typeof mupdf.PDFPage>,
  annotation: InstanceType<typeof mupdf.PDFAnnotation>,
  record: PdfTextAnnotationRecord,
  fontData?: ArrayBuffer,
): void {
  const bounds = pageBounds(page)
  const rect = denormalizeRect(page, record.rect)
  let width = Math.max(1, rect[2] - rect[0])
  let height = Math.max(1, rect[3] - rect[1])
  const fontSize = Math.min(Math.max(record.fontSize, 0.1), 288)
  const defaultColor = colorComponents(record.color)
  const font = loadFont(state, record.font, fontData)
  const padding = record.baseline === undefined ? Math.min(4, width / 8, height / 8) : 0
  const lineHeight = record.lineHeight ?? fontSize * 1.2
  const firstLineIndent = record.firstLineIndent ?? 0
  const isBodySingleLine = record.baseline !== undefined && !record.paragraph
  const logicalParas = record.text.replaceAll('\r\n', '\n').split('\n')
  const rawLines: string[] = []
  const visualSpans: PdfTextSpan[][] = []
  const sliceLineSpans = (para: string, spans: PdfTextSpan[] | undefined, wrapped: string[]) => {
    if (!spans?.length) {
      wrapped.forEach((line) => visualSpans.push([{ text: line, color: record.color }]))
      return
    }
    const charMeta: Array<{ color: string; spaceWidthPt?: number }> = []
    for (const sp of spans) {
      const c = sp.color ?? record.color
      if (sp.spaceWidthPt && sp.text === ' ') {
        charMeta.push({ color: c, spaceWidthPt: sp.spaceWidthPt })
      } else {
        for (const _ of sp.text) charMeta.push({ color: c })
      }
    }
    let pos = 0
    for (const line of wrapped) {
      const idx = para.indexOf(line, pos)
      const start = idx >= 0 ? idx : pos
      const out: PdfTextSpan[] = []
      let ci = start
      for (const ch of line) {
        const meta = charMeta[ci] ?? { color: record.color }
        const prev = out[out.length - 1]
        if (!meta.spaceWidthPt && prev && !prev.spaceWidthPt && prev.color === meta.color) {
          prev.text += ch
        } else {
          out.push(meta.spaceWidthPt ? { text: ch, color: meta.color, spaceWidthPt: meta.spaceWidthPt } : { text: ch, color: meta.color })
        }
        ci += 1
      }
      visualSpans.push(out.length > 0 ? out : [{ text: line, color: record.color }])
      pos = ci
    }
  }
  if (isBodySingleLine) {
    logicalParas.forEach((para, idx) => {
      rawLines.push(para)
      visualSpans.push(record.lineSpans?.[idx]?.length ? record.lineSpans[idx] : [{ text: para, color: record.color }])
    })
    const neededWidth = rawLines.reduce((max, line, idx) => (
      Math.max(max, glyphAdvance(font, line, fontSize) + (idx === 0 ? firstLineIndent : 0) + 2)
    ), width)
    const maxPageWidth = Math.max(width, bounds[2] - rect[0] - 2)
    width = Math.min(maxPageWidth, Math.max(width, neededWidth))
    rect[2] = rect[0] + width
  } else {
    logicalParas.forEach((para, idx) => {
      const wrapped = wrapText(
        font,
        para,
        fontSize,
        Math.max(1, width - padding * 2),
        idx === 0 ? firstLineIndent : 0,
        record.paragraph,
      )
      wrapped.forEach((line) => rawLines.push(line))
      sliceLineSpans(para, record.lineSpans?.[idx], wrapped)
    })
  }
  if (record.baseline !== undefined && rawLines.length > 1) {
    const neededHeight = (record.baseline ?? fontSize) + (rawLines.length - 1) * lineHeight + fontSize * 0.45
    const maxPageHeight = Math.max(height, bounds[3] - rect[1] - 2)
    height = Math.min(maxPageHeight, Math.max(height, neededHeight))
    rect[3] = rect[1] + height
  }
  const normalizedRect = normalizeRect(page, rect)
  const storedRecord: PdfTextAnnotationRecord = { ...record, rect: normalizedRect }
  const fallbackFont = [...state.fonts.values()].find((candidate) => candidate !== font)
  const resolveCharFont = (ch: string) => (
    font.encodeCharacter(ch) !== 0 || !fallbackFont || fallbackFont.encodeCharacter(ch) === 0
      ? font
      : fallbackFont
  )
  withPdfHandles((own) => {
    const displayList = own(new mupdf.DisplayList([0, 0, width, height]))
    const device = own(new mupdf.DisplayListDevice(displayList))
    const clip = own(new mupdf.Path())
    clip.rect(0, 0, width, height)
    device.clipPath(clip, false, mupdf.Matrix.identity)
    let baseline = record.baseline ?? padding + fontSize
    for (const [lineIndex, line] of rawLines.entries()) {
      if (record.baseline === undefined && baseline > height - padding + fontSize * 0.25) break
      const firstLineExtra = lineIndex === 0 ? firstLineIndent : 0
      const lineAdv = glyphAdvance(font, line, fontSize)
      let left = record.align === 'right'
        ? width - padding - lineAdv - firstLineExtra
        : record.align === 'center'
          ? padding + (width - padding * 2 - lineAdv) / 2 - firstLineExtra
          : padding + firstLineExtra
      const spans: PdfTextSpan[] = visualSpans[lineIndex]?.length
        ? visualSpans[lineIndex]
        : [{ text: line, color: record.color }]
      const track = record.letterSpacingPt ?? 0
      let cursorX = left
      for (const span of spans) {
        if (!span.text) continue
        if (span.spaceWidthPt && span.text === ' ') {
          cursorX += span.spaceWidthPt + track
          continue
        }
        const spanColor = span.color ? colorComponents(span.color) : defaultColor
        if (track !== 0) {
          for (const ch of span.text) {
            const cf = resolveCharFont(ch)
            const textObj = new mupdf.Text()
            try {
              textObj.showString(cf, [fontSize, 0, 0, -fontSize, cursorX, baseline], ch)
              device.fillText(textObj, mupdf.Matrix.identity, mupdf.ColorSpace.DeviceRGB, spanColor, 1)
            } finally {
              destroyObject(textObj)
            }
            cursorX += glyphAdvance(cf, ch, fontSize) + track
          }
          continue
        }
        let seg = ''
        let segFont = font
        const flushSeg = () => {
          if (!seg) return
          const textObj = new mupdf.Text()
          try {
            textObj.showString(segFont, [fontSize, 0, 0, -fontSize, cursorX, baseline], seg)
            device.fillText(textObj, mupdf.Matrix.identity, mupdf.ColorSpace.DeviceRGB, spanColor, 1)
          } finally {
            destroyObject(textObj)
          }
          cursorX += glyphAdvance(segFont, seg, fontSize)
          seg = ''
        }
        for (const ch of span.text) {
          const cf = resolveCharFont(ch)
          if (cf !== segFont && seg) flushSeg()
          segFont = cf
          seg += ch
        }
        flushSeg()
      }
      if (record.underline && line) {
        withPdfHandles((ownLine) => {
          const path = ownLine(new mupdf.Path())
          const lineWidth = Math.max(0, Math.min(cursorX - left, width - padding - left))
          path.moveTo(left, baseline + Math.max(1, fontSize * 0.08))
          path.lineTo(left + lineWidth, baseline + Math.max(1, fontSize * 0.08))
          const stroke = ownLine(new mupdf.StrokeState({
            lineCap: 'Butt',
            lineJoin: 'Miter',
            lineWidth: Math.max(0.6, fontSize / 18),
            miterLimit: 10,
          }))
          device.strokePath(path, stroke, mupdf.Matrix.identity, mupdf.ColorSpace.DeviceRGB, defaultColor, 1)
        })
      }
      baseline += lineHeight
    }
    device.popClip()
    device.close()
    annotation.setRect(rect)
    annotation.setContents(record.text)
    annotation.setBorderWidth(0)
    annotation.setDefaultAppearance('Helvetica', fontSize, defaultColor)
    annotation.setFlags(annotation.getFlags() | mupdf.PDFAnnotation.IS_PRINT)
    annotation.setModificationDate(new Date())
    annotation.update()
    writeMetadata(state, annotation, storedRecord)
    annotation.setAppearanceFromDisplayList(
      null,
      null,
      mupdf.Matrix.translate(rect[0], rect[1]),
      displayList,
    )
  })
}

function createImageAnnotation(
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

function updateImageAnnotation(
  state: OpenDocumentState,
  record: PdfImageAnnotationRecord,
): void {
  const located = findEditableAnnotation(state, record.id)
  if (!located) throw new PdfWorkerError('annotation-not-found', 'The image annotation no longer exists')
  try {
    located.annotation.setRect(denormalizeRect(located.page, record.rect))
    located.annotation.setModificationDate(new Date())
    located.annotation.update()
    writeMetadata(state, located.annotation, record)
  } finally {
    destroyObject(located.annotation)
    destroyObject(located.page)
  }
}

function updateAnnotationGeometry(
  state: OpenDocumentState,
  record: PdfAnnotationRecord,
): void {
  const located = findEditableAnnotation(state, record.id)
  if (!located) throw new PdfWorkerError('annotation-not-found', 'The annotation no longer exists')
  try {
    located.annotation.setRect(denormalizeRect(located.page, record.rect))
    located.annotation.setModificationDate(new Date())
    located.annotation.update()
    writeMetadata(state, located.annotation, record)
  } finally {
    destroyObject(located.annotation)
    destroyObject(located.page)
  }
}

function upsertTextAnnotation(
  state: OpenDocumentState,
  record: PdfTextAnnotationRecord,
  fontData?: ArrayBuffer,
): void {
  const located = findEditableAnnotation(state, record.id)
  if (located) {
    try {
      applyTextAppearance(state, located.page, located.annotation, record, fontData)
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
      applyTextAppearance(state, page, annotation, record, fontData)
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
function replaceBodyText(
  state: OpenDocumentState,
  pageIndex: number,
  redactionRect: PdfNormalizedRect,
  record: PdfTextAnnotationRecord,
  fontData?: ArrayBuffer,
  redactionRects: PdfNormalizedRect[] = [redactionRect],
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
        applyTextAppearance(state, page, annotation, record, fontData)
      } finally {
        destroyObject(annotation)
      }
    }
  } finally {
    destroyObject(page)
  }
}

function deleteAnnotation(state: OpenDocumentState, annotationId: string): void {
  const located = findEditableAnnotation(state, annotationId)
  if (!located) throw new PdfWorkerError('annotation-not-found', 'The annotation no longer exists')
  try {
    located.page.deleteAnnotation(located.annotation)
  } finally {
    destroyObject(located.annotation)
    destroyObject(located.page)
  }
}

function deletePageImage(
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

function rotationMatrix(rotation: PdfRotation, scale: number): [number, number, number, number, number, number] {
  return mupdf.Matrix.concat(mupdf.Matrix.rotate(rotation), mupdf.Matrix.scale(scale, scale))
}

function renderPage(
  state: OpenDocumentState,
  pageIndex: number,
  targetWidth: number,
  rotation: PdfRotation,
): PdfRenderResult {
  if (!Number.isInteger(pageIndex) || pageIndex < 0 || pageIndex >= state.document.countPages()) {
    throw new PdfWorkerError('invalid-page', 'The requested PDF page is out of range')
  }
  const page = state.document.loadPage(pageIndex)
  try {
    const bounds = pageBounds(page)
    const baseWidth = bounds[2] - bounds[0]
    const baseHeight = bounds[3] - bounds[1]
    const rotatedWidth = rotation === 90 || rotation === 270 ? baseHeight : baseWidth
    const rotatedHeight = rotation === 90 || rotation === 270 ? baseWidth : baseHeight
    const requestedScale = Math.max(0.05, targetWidth / rotatedWidth)
    const pixelScale = Math.sqrt(MAX_PAGE_PIXELS / (rotatedWidth * rotatedHeight))
    const sideScale = MAX_PAGE_SIDE / Math.max(rotatedWidth, rotatedHeight)
    const scale = Math.min(requestedScale, pixelScale, sideScale)
    const matrix = rotationMatrix(rotation, scale)
    const transformedBounds = mupdf.Rect.transform(bounds, matrix)
    return withPdfHandles((own) => {
      const pixmap = own(new mupdf.Pixmap(mupdf.ColorSpace.DeviceRGB, transformedBounds, false))
      const device = own(new mupdf.DrawDevice(mupdf.Matrix.identity, pixmap))
      pixmap.clear(255)
      page.runPageContents(device, matrix)
      const annotations = page.getAnnotations()
      try {
        for (const annotation of annotations) {
          if (!readWaeRecord(page, pageIndex, annotation, false)) annotation.run(device, matrix)
        }
      } finally {
        annotations.forEach(destroyObject)
      }
      page.runPageWidgets(device, matrix)
      device.close()
      return {
        pageIndex,
        width: pixmap.getWidth(),
        height: pixmap.getHeight(),
        png: copyArrayBuffer(pixmap.asPNG()),
      }
    })
  } finally {
    destroyObject(page)
  }
}

const MAX_TEXT_LINES_PER_PAGE = 8_000
const MAX_TEXT_LINE_CHARS = 4_096

/** MuPDF 结构化文本里的子集字体会带 6 字母前缀，如 "LNUHNF+SimSun"。 */
function stripSubsetFontPrefix(name: string): string {
  return name.replace(/^[A-Z]{6}\+/, '')
}

function colorToHex(color: number[] | null | undefined): string | undefined {
  if (!Array.isArray(color) || color.length < 3) return undefined
  const channel = (value: number) => Math.min(Math.max(Math.round(value * 255), 0), 255)
    .toString(16)
    .padStart(2, '0')
  return `#${channel(color[0])}${channel(color[1])}${channel(color[2])}`
}

interface ActiveTextLine {
  truncated?: boolean
  bbox: [number, number, number, number]
  wmode: number
  horizontal: boolean
  text: string
  spans: PdfTextSpan[]
  hasBodyStyle: boolean
  fontFamily?: string
  fontSize?: number
  baseline?: number
  fontBold?: boolean
  fontItalic?: boolean
  fontMono?: boolean
  fontWeight?: number
  color?: string
}

const LEADING_BULLET_OR_SPACE_RE = /^[\s•·▪▫◦●○■□◆◇▸▹►▶\-–—]+$/

function trimLineSpans(spans: PdfTextSpan[]): PdfTextSpan[] {
  const out = spans.map((s) => ({ ...s }))
  while (out.length > 0 && /^\s+$/.test(out[0].text)) out.shift()
  if (out.length > 0) out[0].text = out[0].text.replace(/^\s+/, '')
  while (out.length > 0 && /^\s+$/.test(out[out.length - 1].text)) out.pop()
  if (out.length > 0) out[out.length - 1].text = out[out.length - 1].text.replace(/\s+$/, '')
  return out.filter((s) => s.text.length > 0)
}

function textLayerForPage(
  state: OpenDocumentState,
  pageIndex: number,
): PdfTextLayer {
  const page = state.document.loadPage(pageIndex)
  try {
    const lines: PdfTextLine[] = []
    const paragraphs: PdfTextLayer['paragraphs'] = []
    const images: PdfPageImage[] = []
    const bounds = pageBounds(page)
    let blockStart = 0
    let active: ActiveTextLine | null = null
    let blockLineStart = 0
    const finalizeLine = () => {
      if (!active) return
      const line = active
      active = null
      if (lines.length >= MAX_TEXT_LINES_PER_PAGE || line.wmode === 1 || !line.horizontal || line.truncated) return
      const text = line.text.trim()
      const [x0, y0, x1, y1] = line.bbox
      if (!text || x1 - x0 <= 0 || y1 - y0 <= 0) return
      const rect = normalizeRect(page, line.bbox)
      if (rect.width <= 0 || rect.height <= 0) return
      const spans = trimLineSpans(line.spans)
      lines.push({
        text: text.length > MAX_TEXT_LINE_CHARS ? text.slice(0, MAX_TEXT_LINE_CHARS) : text,
        x: rect.x,
        y: rect.y,
        width: rect.width,
        height: rect.height,
        fontFamily: line.fontFamily,
        fontSize: typeof line.fontSize === 'number' && Number.isFinite(line.fontSize)
          ? Math.min(Math.max(line.fontSize, 0.1), 288)
          : undefined,
        baseline: line.baseline,
        fontBold: line.fontBold,
        fontItalic: line.fontItalic,
        fontMono: line.fontMono,
        fontWeight: line.fontWeight,
        color: line.color,
        spans: spans.length > 0 ? spans : undefined,
      })
    }
    const structuredText = page.toStructuredText('preserve-images')
    try {
      structuredText.walk({
        beginTextBlock() {
          blockStart = lines.length
          blockLineStart = lines.length
        },
        beginLine(bbox, wmode, direction) {
          finalizeLine()
          active = {
            bbox: [bbox[0], bbox[1], bbox[2], bbox[3]],
            wmode,
            horizontal: Math.abs(direction[1]) <= 0.1 && Math.abs(direction[0]) >= 0.9,
            text: '',
            spans: [],
            hasBodyStyle: false,
          }
        },
        onChar(c, origin, font, size, quad, color) {
          try {
            if (!active || active.truncated) return
            const normalized = normalizePdfUnicodeText(c)
            if (active.text.length + normalized.length > MAX_TEXT_LINE_CHARS) {
              active.truncated = true
              return
            }
            active.text += normalized
            const rawFont = stripSubsetFontPrefix(font.getName())
            const parsedFont = parsePdfFontName(rawFont)
            const hexColor = colorToHex(color)
            const bold = font.isBold() || (parsedFont.weightHint ?? 400) >= 600
            const italic = font.isItalic() || Boolean(parsedFont.italicHint)
            const mono = Boolean(font.isMono?.() || parsedFont.monoHint)
            const weight = parsedFont.weightHint ?? (bold ? 700 : 400)
            const isBodyChar = !LEADING_BULLET_OR_SPACE_RE.test(normalized)
            if (active.fontFamily === undefined || (!active.hasBodyStyle && isBodyChar)) {
              active.fontFamily = rawFont
              active.fontSize = size
              active.baseline = origin[1] - active.bbox[1]
              active.fontBold = bold
              active.fontItalic = italic
              active.fontMono = mono
              active.fontWeight = weight
              active.color = hexColor
              if (isBodyChar) active.hasBodyStyle = true
            }
            const quadW = Math.hypot(quad[2] - quad[0], quad[3] - quad[1])
            const spaceWidthPt = normalized === ' ' && quadW > size * 0.38 ? Number(quadW.toFixed(2)) : undefined
            const lastSpan = active.spans[active.spans.length - 1]
            if (
              !spaceWidthPt
              && lastSpan
              && !lastSpan.spaceWidthPt
              && lastSpan.color === hexColor
              && lastSpan.bold === bold
              && lastSpan.italic === italic
            ) {
              lastSpan.text += normalized
            } else {
              active.spans.push(
                spaceWidthPt
                  ? { text: normalized, color: hexColor, bold, italic, spaceWidthPt }
                  : { text: normalized, color: hexColor, bold, italic },
              )
            }
          } finally {
            destroyObject(font)
          }
        },
        endLine() {
          finalizeLine()
        },
        endTextBlock() {
          finalizeLine()
          const blockLines = lines.slice(blockLineStart)
          const blockAlign = inferBlockAlign(blockLines, bounds[2] - bounds[0])
          paragraphs.push(...textParagraphs(
            lines.slice(blockStart), bounds[2] - bounds[0], bounds[3] - bounds[1], blockAlign,
          ))
        },
        onImageBlock(bbox, _matrix, image) {
          try {
            const rect = normalizeRect(page, bbox)
            if (rect.width < 0.008 || rect.height < 0.008) return
            const dup = images.some((item) => (
              Math.abs(item.x - rect.x) < 0.004 && Math.abs(item.y - rect.y) < 0.004
              && Math.abs(item.width - rect.width) < 0.004 && Math.abs(item.height - rect.height) < 0.004
            ))
            if (!dup) images.push(rect)
          } finally {
            destroyObject(image)
          }
        },
      })
      finalizeLine()
    } finally {
      destroyObject(structuredText)
    }
    return { pageIndex, lines, paragraphs, images }
  } finally {
    destroyObject(page)
  }
}

function extractText(state: OpenDocumentState): string {
  const pages: string[] = []
  for (let index = 0; index < state.document.countPages(); index += 1) {
    const page = state.document.loadPage(index)
    try {
      const structuredText = page.toStructuredText({})
      try {
        pages.push(structuredText.asText())
      } finally {
        destroyObject(structuredText)
      }
    } finally {
      destroyObject(page)
    }
  }
  return pages.join('\n\n')
}

function saveDocument(state: OpenDocumentState): PdfSaveResult {
  // subsetFonts()/garbage 收集会改写 PDF 对象，必须处于 operation 中，否则 MuPDF
  // 会对每次改写报 “Can't alter an object other than in an operation”。
  // 用隐式操作：保存属于内部维护，不应进入用户的撤销栈。
  state.document.beginImplicitOperation()
  let buffer: InstanceType<typeof mupdf.Buffer> | undefined
  let finished = false
  try {
    try {
      state.document.subsetFonts()
    } catch (error) {
      throw new PdfWorkerError(
        'font-subset-failed',
        error instanceof Error ? error.message : 'Could not subset embedded fonts',
      )
    }
    buffer = state.document.saveToBuffer(
      'compress=yes,compress-fonts=yes,garbage=deduplicate,encrypt=keep',
    )
    if (buffer.length <= 0) {
      throw new PdfWorkerError('save-failed', 'MuPDF returned an empty PDF')
    }
    if (buffer.length > MAX_SAVE_BYTES) {
      throw new PdfWorkerError('pdf-too-large', 'The edited PDF exceeds the 100 MiB save limit')
    }
    const data = copyArrayBuffer(buffer.asUint8Array())
    state.document.endOperation()
    finished = true
    return { data }
  } finally {
    destroyObject(buffer)
    if (!finished) state.document.abandonOperation()
  }
}

async function handleRequest(request: PdfWorkerRequest): Promise<WorkerResult> {
  await initializeMuPdf()
  if (request.type === 'open') {
    // Construct the new document BEFORE disposing the current one: if opening
    // fails we must not have already destroyed the (possibly dirty) previous doc.
    let document: InstanceType<typeof mupdf.PDFDocument>
    try {
      document = new mupdf.PDFDocument(request.data)
    } catch (error) {
      throw new PdfWorkerError(
        'invalid-pdf',
        error instanceof Error ? error.message : 'Could not open the PDF',
      )
    }
    // Construct *and inspect* the replacement before changing the active state.
    // A later page/metadata error must not close an otherwise valid, dirty document.
    try {
      const needsPassword = document.needsPassword()
      const encryption = needsPassword ? undefined : document.getMetaData(mupdf.Document.META_ENCRYPTION)?.trim().toLowerCase()
      const next: OpenDocumentState = {
        documentId: request.documentId,
        document,
        encrypted: needsPassword || Boolean(encryption && encryption !== 'none'),
        authenticated: !needsPassword,
        journalEnabled: false,
        fonts: new Map(),
      }
      const result: PdfOpenResult = needsPassword ? {
        needsPassword: true,
        encrypted: true,
        canAnnotate: false,
        hasSignatures: false,
        pages: [],
        annotations: [],
        canUndo: false,
        canRedo: false,
        dirty: false,
      } : openResult(next)
      disposeCurrent()
      current = next
      return { result }
    } catch (error) {
      destroyObject(document)
      throw error
    }
  }

  if (request.type === 'close') {
    // Idempotent close (behavior change, wps_09 A-5): closing an already
    // closed or stale document returns { closed: true } instead of throwing
    // stale-document, so a duplicated close (unmount + tab switch) cannot
    // surface a spurious error. Registered here as the externally observable
    // protocol change; no renderer path relies on the stale throw.
    if (current && current.documentId === request.documentId) disposeCurrent()
    return { result: { closed: true } }
  }

  const state = requireDocument(request.documentId)
  if (request.type === 'authenticate') {
    if (state.authenticated) return { result: { authenticated: true, document: openResult(state) } }
    if (state.document.authenticatePassword(request.password) <= 0) {
      return { result: { authenticated: false } }
    }
    // MuPDF's needsPassword() remains true for an encrypted file after a
    // successful unlock. Retain that authorization only on this document.
    state.authenticated = true
    return { result: { authenticated: true, document: openResult(state) } }
  }

  requireAuthenticated(state)
  if (request.type === 'render') {
    const result = renderPage(
      state,
      request.pageIndex,
      request.targetWidth,
      request.rotation,
    )
    return { result, transfer: [result.png] }
  }
  if (request.type === 'extractText') return { result: extractText(state) }
  if (request.type === 'loadTextLayer') {
    if (
      !Number.isInteger(request.pageIndex)
      || request.pageIndex < 0
      || request.pageIndex >= state.document.countPages()
    ) {
      throw new PdfWorkerError('invalid-page', 'The requested PDF page is out of range')
    }
    return { result: textLayerForPage(state, request.pageIndex) }
  }
  if (request.type === 'upsertText') {
    withOperation(state, 'Edit PDF text', () => {
      upsertTextAnnotation(state, request.annotation, request.fontData)
    })
    const result = mutationResult(state)
    return {
      result,
      transfer: mutationTransfer(result),
    }
  }
  if (request.type === 'replaceBodyText') {
    withOperation(state, 'Edit PDF text', () => {
      replaceBodyText(
        state,
        request.pageIndex,
        request.redactionRect,
        request.annotation,
        request.fontData,
        request.redactionRects,
      )
    })
    const result = mutationResult(state)
    return {
      result,
      transfer: mutationTransfer(result),
    }
  }
  if (request.type === 'createImage') {
    withOperation(state, 'Insert PDF image', () => {
      createImageAnnotation(state, request.annotation, request.imageData)
    })
    const result = mutationResult(state)
    return {
      result,
      transfer: mutationTransfer(result),
    }
  }
  if (request.type === 'updateImage') {
    withOperation(state, 'Move or resize PDF image', () => {
      updateImageAnnotation(state, request.annotation)
    })
    const result = mutationResult(state)
    return {
      result,
      transfer: mutationTransfer(result),
    }
  }
  if (request.type === 'updateGeometry') {
    withOperation(state, 'Move or resize PDF annotation', () => {
      updateAnnotationGeometry(state, request.annotation)
    })
    const result = mutationResult(state)
    return {
      result,
      transfer: mutationTransfer(result),
    }
  }
  if (request.type === 'deleteAnnotation') {
    withOperation(state, 'Delete PDF annotation', () => {
      deleteAnnotation(state, request.annotationId)
    })
    const result = mutationResult(state)
    return {
      result,
      transfer: mutationTransfer(result),
    }
  }
  if (request.type === 'deletePageImage') {
    withOperation(state, 'Delete PDF image', () => {
      deletePageImage(state, request.pageIndex, request.rect)
    })
    const result = mutationResult(state)
    return {
      result,
      transfer: mutationTransfer(result),
    }
  }
  if (request.type === 'undo' || request.type === 'redo') {
    if (!state.journalEnabled) throw new PdfWorkerError('editing-unavailable', 'PDF editing is unavailable')
    if (request.type === 'undo' && state.document.canUndo()) state.document.undo()
    if (request.type === 'redo' && state.document.canRedo()) state.document.redo()
    const result = mutationResult(state)
    return {
      result,
      transfer: mutationTransfer(result),
    }
  }
  if (request.type === 'save') {
    const result = saveDocument(state)
    return { result, transfer: [result.data] }
  }

  throw new PdfWorkerError('unsupported-request', 'Unsupported PDF worker request')
}

function postResponse(response: PdfWorkerResponse, transfer: Transferable[] = []): void {
  self.postMessage(response, { transfer })
}

self.addEventListener('message', (event: MessageEvent<PdfWorkerRequest>) => {
  const request = event.data
  requestQueue = requestQueue.then(async () => {
    try {
      const response = await handleRequest(request)
      postResponse({
        requestId: request.requestId,
        documentId: request.documentId,
        ok: true,
        result: response.result,
      }, response.transfer)
    } catch (error) {
      postResponse({
        requestId: request.requestId,
        documentId: request.documentId,
        ok: false,
        error: {
          code: error instanceof PdfWorkerError ? error.code : 'pdf-worker-error',
          message: error instanceof Error ? error.message : String(error),
        },
      })
    }
  })
})
