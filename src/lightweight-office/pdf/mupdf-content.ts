import type { PdfExtractTextOptions, PdfPageImage, PdfRenderResult, PdfRotation, PdfSaveResult, PdfTextLayer, PdfTextLine, PdfTextSpan } from './mupdf-protocol'
import { inferBlockAlign, textParagraphs } from './pdf-text-paragraphs'
import { normalizePdfUnicodeText, parsePdfFontName } from './pdf-text-normalize'
import { MAX_PAGE_PIXELS, MAX_PAGE_SIDE, MAX_SAVE_BYTES } from './worker/wae-limits'
import { destroyObject, withPdfHandles } from './worker/handles'
import { PdfWorkerError, copyArrayBuffer, mupdf, trimStore, type OpenDocumentState } from './mupdf-engine'
import { normalizeRect, pageBounds, rotationMatrix } from './mupdf-geometry'
import { pageTextAnnotations, readWaeRecord } from './mupdf-annotations'

export function renderPage(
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

export function textLayerForPage(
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
    // Cache parsed font metadata per unique MuPDF font name on this page
    // (avoids 3k–10k redundant regex parses & WASM property lookups per page).
    const fontMetaCache = new Map<string, {
      rawFont: string
      bold: boolean
      italic: boolean
      mono: boolean
      weight: number
    }>()
    try {
      structuredText.walk({
        beginTextBlock() {
          blockStart = lines.length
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
            const fontKey = font.getName()
            let meta = fontMetaCache.get(fontKey)
            if (!meta) {
              const rawFont = stripSubsetFontPrefix(fontKey)
              const parsedFont = parsePdfFontName(rawFont)
              const bold = font.isBold() || (parsedFont.weightHint ?? 400) >= 600
              const italic = font.isItalic() || Boolean(parsedFont.italicHint)
              const mono = Boolean(font.isMono?.() || parsedFont.monoHint)
              const weight = parsedFont.weightHint ?? (bold ? 700 : 400)
              meta = { rawFont, bold, italic, mono, weight }
              fontMetaCache.set(fontKey, meta)
            }
            const { rawFont, bold, italic, mono, weight } = meta
            const hexColor = colorToHex(color)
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
          const blockLines = lines.slice(blockStart)
          const blockAlign = inferBlockAlign(blockLines, bounds[2] - bounds[0])
          paragraphs.push(...textParagraphs(
            blockLines, bounds[2] - bounds[0], bounds[3] - bounds[1], blockAlign,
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

const EXTRACT_TEXT_SHRINK_INTERVAL = 10

export function extractText(
  state: OpenDocumentState,
  options?: PdfExtractTextOptions,
): string {
  const totalPages = state.document.countPages()
  if (totalPages <= 0) return '[PDF Document: 0 pages]'
  const startPage = Math.min(
    Math.max(1, Number.isFinite(options?.startPage) ? Math.floor(options!.startPage!) : 1),
    totalPages,
  )
  const endPage = Math.min(
    Math.max(startPage, Number.isFinite(options?.endPage) ? Math.floor(options!.endPage!) : totalPages),
    totalPages,
  )
  const searchQuery = options?.search?.trim() ?? ''
  const searchLower = searchQuery.toLowerCase()
  const flags: string[] = []
  if (state.encrypted) flags.push('encrypted')
  if (!state.journalEnabled || !state.document.hasPermission('annotate')) flags.push('read-only')
  const flagSuffix = flags.length > 0 ? ` | ${flags.join(', ')}` : ''
  const sections: string[] = []
  for (let index = startPage - 1; index < endPage; index += 1) {
    const pageNum = index + 1
    const page = state.document.loadPage(index)
    try {
      const structuredText = page.toStructuredText('preserve-images')
      let bodyText = ''
      let hasImages = false
      try {
        bodyText = structuredText.asText().trim()
        if (!bodyText) {
          structuredText.walk({
            onImageBlock(_bbox, _matrix, image) {
              hasImages = true
              destroyObject(image)
            },
          })
        }
      } finally {
        destroyObject(structuredText)
      }
      const annotations = pageTextAnnotations(page, index)
      const bodyEdits = annotations.filter((a) => a.baseline !== undefined)
      const freeNotes = annotations.filter((a) => a.baseline === undefined)
      const parts: string[] = []
      if (bodyText) {
        parts.push(bodyText)
      } else if (bodyEdits.length === 0 && freeNotes.length === 0) {
        parts.push(
          hasImages
            ? `[Page ${pageNum}: no selectable text; image-only/scanned]`
            : `[Page ${pageNum}: blank page]`,
        )
      }
      if (bodyEdits.length > 0) {
        parts.push(`[Edited Body Text on Page ${pageNum}]\n${bodyEdits.map((a) => a.text).join('\n')}`)
      }
      if (freeNotes.length > 0) {
        parts.push(`[Annotations on Page ${pageNum}]\n${freeNotes.map((a) => `- ${a.text}`).join('\n')}`)
      }
      const pageContent = parts.join('\n\n')
      if (searchLower && !pageContent.toLowerCase().includes(searchLower)) continue
      sections.push(`--- Page ${pageNum} / ${totalPages} ---\n${pageContent}`)
    } finally {
      destroyObject(page)
      const processedPages = index - (startPage - 1) + 1
      if (processedPages % EXTRACT_TEXT_SHRINK_INTERVAL === 0) {
        trimStore(0)
      }
    }
  }
  if (searchQuery) {
    const header = `[PDF Search "${searchQuery}": ${sections.length} matching page(s) in pages ${startPage}-${endPage} of ${totalPages}${flagSuffix}]`
    return sections.length > 0 ? `${header}\n\n${sections.join('\n\n')}` : header
  }
  const rangeLabel = startPage === 1 && endPage === totalPages
    ? `${totalPages} page${totalPages === 1 ? '' : 's'}`
    : `pages ${startPage}-${endPage} of ${totalPages}`
  return `[PDF Document: ${rangeLabel}${flagSuffix}]\n\n${sections.join('\n\n')}`
}

export interface SaveDocumentOptions {
  ephemeralThresholdBytes?: number
}

export function optimizeSavedPdfBuffer(rawData: ArrayBuffer | Uint8Array): PdfSaveResult {
  trimStore(0)
  let scratch: InstanceType<typeof mupdf.PDFDocument> | undefined
  let finalBuffer: InstanceType<typeof mupdf.Buffer> | undefined
  try {
    const bytes = rawData instanceof Uint8Array ? rawData : new Uint8Array(rawData)
    if (bytes.byteLength <= 0) {
      throw new PdfWorkerError('save-failed', 'MuPDF returned an empty PDF')
    }
    scratch = new mupdf.PDFDocument(bytes)
    try {
      scratch.subsetFonts()
    } catch (error) {
      throw new PdfWorkerError(
        'font-subset-failed',
        error instanceof Error ? error.message : 'Could not subset embedded fonts',
      )
    }
    finalBuffer = scratch.saveToBuffer(
      'compress=yes,compress-fonts=yes,garbage=deduplicate',
    )
    destroyObject(scratch)
    scratch = undefined
    if (finalBuffer.length <= 0) {
      throw new PdfWorkerError('save-failed', 'MuPDF returned an empty PDF')
    }
    if (finalBuffer.length > MAX_SAVE_BYTES) {
      throw new PdfWorkerError('pdf-too-large', 'The edited PDF exceeds the 100 MiB save limit')
    }
    const data = copyArrayBuffer(finalBuffer.asUint8Array())
    destroyObject(finalBuffer)
    finalBuffer = undefined
    return { data }
  } finally {
    destroyObject(finalBuffer)
    destroyObject(scratch)
    trimStore(0)
  }
}

export function saveDocument(
  state: OpenDocumentState,
  options?: SaveDocumentOptions,
): PdfSaveResult {
  // Never run subsetFonts() or garbage=deduplicate on the live journaled document:
  // renumbering xref objects in place corrupts MuPDF's undo/redo journal.
  trimStore(0)
  if (state.encrypted) {
    // The worker does not retain the user password after unlock, so encrypted
    // documents cannot be reopened in a scratch copy; serialize directly with
    // encrypt=keep and without renumbering to keep encryption and undo intact.
    let buffer: InstanceType<typeof mupdf.Buffer> | undefined
    try {
      buffer = state.document.saveToBuffer(
        'compress=yes,compress-fonts=yes,encrypt=keep',
      )
      if (buffer.length <= 0) {
        throw new PdfWorkerError('save-failed', 'MuPDF returned an empty PDF')
      }
      if (buffer.length > MAX_SAVE_BYTES) {
        throw new PdfWorkerError('pdf-too-large', 'The edited PDF exceeds the 100 MiB save limit')
      }
      const data = copyArrayBuffer(buffer.asUint8Array())
      destroyObject(buffer)
      buffer = undefined
      return { data }
    } finally {
      destroyObject(buffer)
      trimStore(0)
    }
  }

  let rawBuffer: InstanceType<typeof mupdf.Buffer> | undefined
  let scratch: InstanceType<typeof mupdf.PDFDocument> | undefined
  let finalBuffer: InstanceType<typeof mupdf.Buffer> | undefined
  try {
    rawBuffer = state.document.saveToBuffer('compress=yes,compress-fonts=yes')
    if (rawBuffer.length <= 0) {
      throw new PdfWorkerError('save-failed', 'MuPDF returned an empty PDF')
    }
    const threshold = options?.ephemeralThresholdBytes
    if (
      typeof threshold === 'number'
      && Number.isFinite(threshold)
      && threshold >= 0
      && rawBuffer.length >= threshold
    ) {
      const rawData = copyArrayBuffer(rawBuffer.asUint8Array())
      destroyObject(rawBuffer)
      rawBuffer = undefined
      return { data: rawData, needsOptimization: true }
    }
    scratch = new mupdf.PDFDocument(rawBuffer)
    // Release rawBuffer immediately once scratch owns its internal stream copy.
    destroyObject(rawBuffer)
    rawBuffer = undefined
    try {
      scratch.subsetFonts()
    } catch (error) {
      throw new PdfWorkerError(
        'font-subset-failed',
        error instanceof Error ? error.message : 'Could not subset embedded fonts',
      )
    }
    finalBuffer = scratch.saveToBuffer(
      'compress=yes,compress-fonts=yes,garbage=deduplicate',
    )
    // Release scratch before validating/copying finalBuffer into JS memory.
    destroyObject(scratch)
    scratch = undefined
    if (finalBuffer.length <= 0) {
      throw new PdfWorkerError('save-failed', 'MuPDF returned an empty PDF')
    }
    if (finalBuffer.length > MAX_SAVE_BYTES) {
      throw new PdfWorkerError('pdf-too-large', 'The edited PDF exceeds the 100 MiB save limit')
    }
    const data = copyArrayBuffer(finalBuffer.asUint8Array())
    destroyObject(finalBuffer)
    finalBuffer = undefined
    return { data }
  } finally {
    destroyObject(finalBuffer)
    destroyObject(scratch)
    destroyObject(rawBuffer)
    trimStore(0)
  }
}
