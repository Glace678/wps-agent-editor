import type { PdfExtractTextOptions, PdfNormalizedRect, PdfOutlineItem, PdfPageImage, PdfPageLink, PdfRenderFormat, PdfRenderResult, PdfRotation, PdfSaveResult, PdfSearchMatch, PdfSearchTextOptions, PdfSearchTextResult, PdfTextLayer, PdfTextLine, PdfTextSpan } from './mupdf-protocol'
import { normalizeSafePdfExternalUrl } from './pdf-links'
import { DEFAULT_PDF_SEARCH_MAX_HITS, MAX_PDF_SEARCH_MAX_HITS, normalizeQuadToRect } from './pdf-search'
import { inferBlockAlign, textParagraphs } from './pdf-text-paragraphs'
import { normalizePdfUnicodeText, parsePdfFontName } from './pdf-text-normalize'
import { MAX_PAGE_PIXELS, MAX_PAGE_SIDE, MAX_SAVE_BYTES } from './worker/wae-limits'
import { destroyObject, withPdfHandles } from './worker/handles'
import { PdfWorkerError, copyArrayBuffer, mupdf, trimStore, type OpenDocumentState } from './mupdf-engine'
import { normalizeRect, pageBounds, rotationMatrix } from './mupdf-geometry'
import { journalState, pageTextAnnotations, readAnnotationRecord } from './mupdf-annotations'
import { graftPagesWithAnnotations } from './mupdf-graft'

export interface RenderPageOptions {
  includeWaeAnnotations?: boolean
  format?: PdfRenderFormat
}

export async function renderPage(
  state: OpenDocumentState,
  pageIndex: number,
  targetWidth: number,
  rotation: PdfRotation,
  options?: RenderPageOptions,
): Promise<PdfRenderResult> {
  if (!Number.isInteger(pageIndex) || pageIndex < 0 || pageIndex >= state.document.countPages()) {
    throw new PdfWorkerError('invalid-page', 'The requested PDF page is out of range')
  }
  const includeWaeAnnotations = options?.includeWaeAnnotations === true
  const wantPng = options?.format === 'png'
  let width = 0
  let height = 0
  let rgba: ArrayBuffer | undefined
  let png: ArrayBuffer | undefined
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
    const rendered = withPdfHandles((own) => {
      const pixmap = own(new mupdf.Pixmap(mupdf.ColorSpace.DeviceRGB, transformedBounds, !wantPng))
      const device = own(new mupdf.DrawDevice(mupdf.Matrix.identity, pixmap))
      pixmap.clear(255)
      page.runPageContents(device, matrix)
      const annotations = page.getAnnotations()
      try {
        for (let i = 0; i < annotations.length; i += 1) {
          const annotation = annotations[i]!
          const record = includeWaeAnnotations ? null : readAnnotationRecord(page, pageIndex, annotation, false, i)
          // Keep third-party FreeText rasterized by MuPDF so original font/border/AP fidelity is preserved.
          if (includeWaeAnnotations || !record || (record.type === 'external' && record.subtype === 'FreeText')) {
            annotation.run(device, matrix)
          }
        }
      } finally {
        annotations.forEach(destroyObject)
      }
      page.runPageWidgets(device, matrix)
      device.close()
      return wantPng
        ? { width: pixmap.getWidth(), height: pixmap.getHeight(), png: copyArrayBuffer(pixmap.asPNG()) }
        : { width: pixmap.getWidth(), height: pixmap.getHeight(), rgba: copyArrayBuffer(pixmap.getPixels()) }
    })
    width = rendered.width
    height = rendered.height
    png = rendered.png
    rgba = rendered.rgba
  } finally {
    destroyObject(page)
  }

  if (wantPng && png) {
    return { pageIndex, width, height, png }
  }
  if (rgba && typeof createImageBitmap === 'function' && typeof ImageData === 'function') {
    try {
      const imageData = new ImageData(new Uint8ClampedArray(rgba), width, height)
      const bitmap = await createImageBitmap(imageData)
      return { pageIndex, width, height, bitmap }
    } catch {
      // Fall back to transferring the raw RGBA ArrayBuffer if ImageBitmap creation fails.
    }
  }
  return { pageIndex, width, height, rgba }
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

function cardinalLineAngle(direction: [number, number], wmode: number): PdfRotation | undefined {
  const [dx, dy] = direction
  if (!Number.isFinite(dx) || !Number.isFinite(dy)) return undefined
  if (Math.abs(dy) <= 0.1 && dx >= 0.9) return 0
  if (Math.abs(dy) <= 0.1 && dx <= -0.9) return 180
  if (Math.abs(dx) <= 0.1 && dy >= 0.9) return 90
  if (Math.abs(dx) <= 0.1 && dy <= -0.9) return 270
  if (wmode === 1 && Math.hypot(dx, dy) < 0.1) return 90
  return undefined
}

function computeInvertedBaseline(
  bbox: [number, number, number, number],
  originY: number,
  size: number,
): number {
  const lineHeight = bbox[3] - bbox[1]
  const safeHeight = Number.isFinite(lineHeight) && lineHeight > 0 ? lineHeight : 0
  const offset = bbox[3] - originY
  if (Number.isFinite(offset) && offset > 0 && offset <= safeHeight) {
    return offset
  }
  const ascentEstimate = Number.isFinite(size) && size > 0 ? size * 0.8 : safeHeight * 0.8
  return Math.min(safeHeight, Math.max(0, ascentEstimate))
}

interface ActiveTextLine {
  truncated?: boolean
  bbox: [number, number, number, number]
  wmode: number
  angle?: PdfRotation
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
  if (!state.document.hasPermission('copy') && !state.document.hasPermission('edit')) {
    return { pageIndex, lines: [], paragraphs: [], images: [] }
  }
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
      if (lines.length >= MAX_TEXT_LINES_PER_PAGE || line.angle === undefined || line.truncated) return
      const text = line.text.trim()
      const [x0, y0, x1, y1] = line.bbox
      if (!text || x1 - x0 <= 0 || y1 - y0 <= 0) return
      const rect = normalizeRect(page, line.bbox)
      if (rect.width <= 0 || rect.height <= 0) return
      const spans = trimLineSpans(line.spans)
      const isVertical = line.wmode === 1 || line.angle === 90 || line.angle === 270
      lines.push({
        text: text.length > MAX_TEXT_LINE_CHARS ? text.slice(0, MAX_TEXT_LINE_CHARS) : text,
        x: rect.x,
        y: rect.y,
        width: rect.width,
        height: rect.height,
        ...(isVertical ? { vertical: true } : {}),
        ...(line.angle !== 0 ? { angle: line.angle } : {}),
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
            angle: cardinalLineAngle(direction, wmode),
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
              const rawBaseline = active.angle === 90
                ? active.bbox[2] - origin[0]
                : active.angle === 270
                  ? origin[0] - active.bbox[0]
                  : active.angle === 180
                    ? computeInvertedBaseline(active.bbox, origin[1], size)
                    : origin[1] - active.bbox[1]
              active.baseline = Number.isFinite(rawBaseline) ? rawBaseline : undefined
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
          if (blockLines.length === 0) return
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
const SEARCH_TEXT_SHRINK_INTERVAL = 10

function appendWaeTextAnnotationMatches(
  page: InstanceType<typeof mupdf.PDFPage>,
  pageIndex: number,
  needleLower: string,
  maxHits: number,
  matches: PdfSearchMatch[],
): { hasText: boolean; truncated: boolean } {
  const annotations = pageTextAnnotations(page, pageIndex)
  if (annotations.length === 0) return { hasText: false, truncated: false }
  let truncated = false
  for (const annotation of annotations) {
    if (annotation.rect.width <= 0 || annotation.rect.height <= 0) continue
    const haystack = annotation.text.toLowerCase()
    let offset = 0
    while (offset <= haystack.length - needleLower.length) {
      const found = haystack.indexOf(needleLower, offset)
      if (found < 0) break
      if (matches.length >= maxHits) {
        truncated = true
        break
      }
      matches.push({ pageIndex, rects: [{ ...annotation.rect }] })
      offset = found + needleLower.length
    }
    if (truncated) break
  }
  return { hasText: true, truncated }
}

export function searchDocumentText(
  state: OpenDocumentState,
  query: string,
  options?: PdfSearchTextOptions,
): PdfSearchTextResult {
  const needle = query.trim()
  const totalPages = state.document.countPages()
  if (!needle || totalPages <= 0) {
    return {
      query: needle,
      matches: [],
      truncated: false,
      hasSelectableText: totalPages > 0 && state.hasSelectableText !== false,
      ...(state.hasSelectableText === false ? { selectableTextKnownFalse: true } : {}),
    }
  }
  if (state.hasSelectableText === false) {
    return {
      query: needle,
      matches: [],
      truncated: false,
      hasSelectableText: false,
      selectableTextKnownFalse: true,
    }
  }
  const rawStartPage = Number.isFinite(options?.startPage) ? Math.floor(options!.startPage!) : 1
  if (rawStartPage > totalPages) {
    return {
      query: needle,
      matches: [],
      truncated: false,
      hasSelectableText: state.hasSelectableText === true,
    }
  }
  const startPage = Math.max(1, rawStartPage)
  const endPage = Math.min(
    Math.max(startPage, Number.isFinite(options?.endPage) ? Math.floor(options!.endPage!) : totalPages),
    totalPages,
  )
  const maxHits = Math.max(
    1,
    Math.min(
      Number.isFinite(options?.maxHits) ? Math.floor(options!.maxHits!) : DEFAULT_PDF_SEARCH_MAX_HITS,
      MAX_PDF_SEARCH_MAX_HITS,
    ),
  )
  const needleLower = needle.toLowerCase()
  const matches: PdfSearchMatch[] = []
  let truncated = false
  const cachedSelectable = state.hasSelectableText
  let hasSelectableText = cachedSelectable === true
  const skipProbe = options?.skipSelectableTextProbe === true || cachedSelectable === true
  let processedPages = 0

  try {
    for (let pageIndex = startPage - 1; pageIndex < endPage; pageIndex += 1) {
      const page = state.document.loadPage(pageIndex)
      try {
        const bounds = pageBounds(page)
        const rawHits = page.search(needle, 'ignore-case')
        if (rawHits.length > 0) {
          hasSelectableText = true
          state.hasSelectableText = true
          for (const hitQuads of rawHits) {
            const rects: PdfNormalizedRect[] = []
            for (const quad of hitQuads) {
              const rect = normalizeQuadToRect(quad, bounds)
              if (rect) rects.push(rect)
            }
            if (rects.length === 0) continue
            if (matches.length >= maxHits) {
              truncated = true
              break
            }
            matches.push({ pageIndex, rects })
          }
        }
        if (!truncated) {
          const waeHits = appendWaeTextAnnotationMatches(page, pageIndex, needleLower, maxHits, matches)
          if (waeHits.hasText) {
            hasSelectableText = true
            state.hasSelectableText = true
          }
          if (waeHits.truncated) truncated = true
        }
        if (!truncated && !hasSelectableText && !skipProbe) {
          const probedThrough = state.selectableTextProbedThroughPage ?? 0
          if (pageIndex >= probedThrough) {
            const structuredText = page.toStructuredText('')
            try {
              if (structuredText.asText().trim().length > 0) {
                hasSelectableText = true
                state.hasSelectableText = true
              } else if (pageIndex === probedThrough) {
                state.selectableTextProbedThroughPage = pageIndex + 1
              }
            } finally {
              destroyObject(structuredText)
            }
          }
        }
        if (truncated) break
      } finally {
        destroyObject(page)
        processedPages += 1
        if (processedPages % SEARCH_TEXT_SHRINK_INTERVAL === 0) {
          trimStore(0)
        }
      }
    }
  } finally {
    if (processedPages > 0 && processedPages % SEARCH_TEXT_SHRINK_INTERVAL !== 0) {
      trimStore(0)
    }
  }

  if (!hasSelectableText && !skipProbe && !truncated && (state.selectableTextProbedThroughPage ?? 0) >= totalPages) {
    state.hasSelectableText = false
  }

  return {
    query: needle,
    matches,
    truncated,
    hasSelectableText,
    ...(state.hasSelectableText === false ? { selectableTextKnownFalse: true } : {}),
  }
}

export function extractText(
  state: OpenDocumentState,
  options?: PdfExtractTextOptions,
): string {
  if (!state.document.hasPermission('copy')) {
    throw new PdfWorkerError('copy-not-permitted', 'This PDF does not allow copying or extracting text')
  }
  const plain = options?.plain === true
  const totalPages = state.document.countPages()
  if (totalPages <= 0) {
    return plain ? '' : '[PDF Document: 0 pages]'
  }
  const rawStartPage = Number.isFinite(options?.startPage) ? Math.floor(options!.startPage!) : 1
  const searchQuery = options?.search?.trim() ?? ''
  const flags: string[] = []
  if (!plain) {
    if (state.encrypted) {
      flags.push('encrypted')
    }
    const canAnnotate = state.journalEnabled && state.document.hasPermission('annotate')
    const canEdit = state.journalEnabled && state.document.hasPermission('edit')
    const canAssemble = state.journalEnabled && state.document.hasPermission('assemble')
    const canPrint = state.document.hasPermission('print') || state.document.hasPermission('print-hq')
    if (!canAnnotate && !canEdit) {
      flags.push('read-only')
    } else {
      if (!canAnnotate) {
        flags.push('no-annotate')
      }
      if (!canEdit) {
        flags.push('no-edit')
      }
    }
    if (!canAssemble) {
      flags.push('no-assemble')
    }
    if (!canPrint) {
      flags.push('no-print')
    }
  }
  const flagSuffix = flags.length > 0 ? ` | ${flags.join(', ')}` : ''
  if (rawStartPage > totalPages) {
    if (plain) return ''
    if (searchQuery) {
      return `[PDF Search "${searchQuery}": 0 matching page(s) in 0 pages of ${totalPages}${flagSuffix}]`
    }
    return `[PDF Document: 0 pages of ${totalPages}${flagSuffix}]`
  }
  const startPage = Math.max(1, rawStartPage)
  const endPage = Math.min(
    Math.max(startPage, Number.isFinite(options?.endPage) ? Math.floor(options!.endPage!) : totalPages),
    totalPages,
  )
  const searchLower = searchQuery.toLowerCase()
  const sections: string[] = []
  let processedPages = 0
  try {
    for (let index = startPage - 1; index < endPage; index += 1) {
      const pageNum = index + 1
      const page = state.document.loadPage(index)
      try {
        const structuredText = page.toStructuredText(plain ? '' : 'preserve-images')
        let bodyText = ''
        let hasImages = false
        try {
          bodyText = structuredText.asText().trim()
          if (!plain && !bodyText) {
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
        if (plain) {
          const plainParts: string[] = []
          if (bodyText) plainParts.push(bodyText)
          if (bodyEdits.length > 0) plainParts.push(bodyEdits.map((a) => a.text).join('\n'))
          if (freeNotes.length > 0) plainParts.push(freeNotes.map((a) => a.text).join('\n'))
          const pageContent = plainParts.join('\n')
          if (pageContent && (!searchLower || pageContent.toLowerCase().includes(searchLower))) {
            sections.push(pageContent)
          }
          continue
        }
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
        processedPages += 1
        if (processedPages % EXTRACT_TEXT_SHRINK_INTERVAL === 0) {
          trimStore(0)
        }
      }
    }
  } finally {
    if (processedPages > 0 && processedPages % EXTRACT_TEXT_SHRINK_INTERVAL !== 0) {
      trimStore(0)
    }
  }
  if (plain) return sections.join('\n\n')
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
  skipSubsetting?: boolean
}

export interface OptimizeSavedPdfOptions {
  encrypted?: boolean
  password?: string
}

export function optimizeSavedPdfBuffer(
  rawData: ArrayBuffer | Uint8Array,
  options?: OptimizeSavedPdfOptions,
): PdfSaveResult {
  trimStore(0)
  const encrypted = options?.encrypted === true
  let secret = options?.password
  let scratch: InstanceType<typeof mupdf.PDFDocument> | undefined
  let finalBuffer: InstanceType<typeof mupdf.Buffer> | undefined
  try {
    const bytes = rawData instanceof Uint8Array ? rawData : new Uint8Array(rawData)
    if (bytes.byteLength <= 0) {
      throw new PdfWorkerError('save-failed', 'MuPDF returned an empty PDF')
    }
    scratch = new mupdf.PDFDocument(bytes)
    if (encrypted) {
      if (scratch.authenticatePassword(secret ?? '') <= 0) {
        throw new PdfWorkerError(
          'optimize-auth-failed',
          'Could not authenticate encrypted PDF for optimization',
        )
      }
    } else if (scratch.needsPassword()) {
      throw new PdfWorkerError(
        'optimize-auth-failed',
        'Could not authenticate encrypted PDF for optimization',
      )
    }
    try {
      scratch.subsetFonts()
    } catch (error) {
      throw new PdfWorkerError(
        'font-subset-failed',
        error instanceof Error ? error.message : 'Could not subset embedded fonts',
      )
    }
    const finalSaveOptions = encrypted
      ? 'compress=yes,compress-fonts=yes,encrypt=keep,garbage=deduplicate'
      : 'compress=yes,compress-fonts=yes,garbage=deduplicate'
    finalBuffer = scratch.saveToBuffer(finalSaveOptions)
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
    secret = undefined
    if (options && 'password' in options) {
      options.password = undefined
    }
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
  // Also never checkpoint the live journal here before disk persistence completes;
  // post-save checkpointing runs inside `markDocumentSaved` after `saveBinary` succeeds.
  trimStore(0)
  let rawBuffer: InstanceType<typeof mupdf.Buffer> | undefined
  let scratch: InstanceType<typeof mupdf.PDFDocument> | undefined
  let finalBuffer: InstanceType<typeof mupdf.Buffer> | undefined
  const journalSnapshot = state.journalEnabled && typeof state.document.getJournal === 'function'
    ? {
        journalPosition: state.document.getJournal().position,
        journalEpoch: state.journalEpoch ?? 0,
      }
    : {}
  try {
    const rawSaveOptions = state.encrypted
      ? 'compress=yes,compress-fonts=yes,encrypt=keep'
      : 'compress=yes,compress-fonts=yes'
    rawBuffer = state.document.saveToBuffer(rawSaveOptions)
    if (rawBuffer.length <= 0) {
      throw new PdfWorkerError('save-failed', 'MuPDF returned an empty PDF')
    }

    if (options?.skipSubsetting) {
      if (rawBuffer.length > MAX_SAVE_BYTES) {
        throw new PdfWorkerError('pdf-too-large', 'The edited PDF exceeds the 100 MiB save limit')
      }
      const data = copyArrayBuffer(rawBuffer.asUint8Array())
      destroyObject(rawBuffer)
      rawBuffer = undefined
      return {
        data,
        ...journalState(state),
        ...journalSnapshot,
        checkpointed: false,
      }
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
      return {
        data: rawData,
        needsOptimization: true,
        ...(state.encrypted ? { encrypted: true } : {}),
        ...journalState(state),
        ...journalSnapshot,
        checkpointed: false,
      }
    }

    let subsetSucceeded = false
    try {
      scratch = new mupdf.PDFDocument(rawBuffer)
      if (state.encrypted && scratch.needsPassword()) {
        if (scratch.authenticatePassword(state.password ?? '') <= 0) {
          console.warn('Could not authenticate scratch PDF copy for font subsetting; falling back to raw save buffer')
        } else {
          scratch.subsetFonts()
          subsetSucceeded = true
        }
      } else {
        scratch.subsetFonts()
        subsetSucceeded = true
      }
    } catch (error) {
      console.warn('Font subsetting failed on scratch PDF copy; falling back to raw save buffer', error)
    }

    if (!subsetSucceeded) {
      destroyObject(scratch)
      scratch = undefined
      if (rawBuffer.length > MAX_SAVE_BYTES) {
        throw new PdfWorkerError('pdf-too-large', 'The edited PDF exceeds the 100 MiB save limit')
      }
      const data = copyArrayBuffer(rawBuffer.asUint8Array())
      destroyObject(rawBuffer)
      rawBuffer = undefined
      return {
        data,
        ...journalState(state),
        ...journalSnapshot,
        checkpointed: false,
      }
    }

    // Release rawBuffer before allocating finalBuffer so peak WASM buffer memory stays bounded.
    destroyObject(rawBuffer)
    rawBuffer = undefined

    const finalSaveOptions = state.encrypted
      ? 'compress=yes,compress-fonts=yes,encrypt=keep,garbage=deduplicate'
      : 'compress=yes,compress-fonts=yes,garbage=deduplicate'
    finalBuffer = scratch!.saveToBuffer(finalSaveOptions)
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
    return {
      data,
      ...journalState(state),
      ...journalSnapshot,
      checkpointed: false,
    }
  } finally {
    destroyObject(finalBuffer)
    destroyObject(scratch)
    destroyObject(rawBuffer)
    trimStore(0)
  }
}

const EXPORT_GRAFT_SHRINK_INTERVAL = 10

export interface ExtractPagesOptions {
  ephemeralThresholdBytes?: number
}

export interface ExtractPagesFromBufferOptions {
  encrypted?: boolean
  password?: string
}

function validateExtractPageIndices(pageIndices: number[], totalPages: number): void {
  if (!Array.isArray(pageIndices) || pageIndices.length === 0) {
    throw new PdfWorkerError('invalid-page', 'At least one PDF page must be selected for export')
  }
  for (const pageIndex of pageIndices) {
    if (!Number.isInteger(pageIndex) || pageIndex < 0 || pageIndex >= totalPages) {
      throw new PdfWorkerError('invalid-page', 'The requested PDF page is out of range')
    }
  }
}

export function extractPagesFromBuffer(
  rawData: ArrayBuffer | Uint8Array,
  pageIndices: number[],
  options?: ExtractPagesFromBufferOptions,
): PdfSaveResult {
  trimStore(0)
  const encrypted = options?.encrypted === true
  let secret = options?.password
  let source: InstanceType<typeof mupdf.PDFDocument> | undefined
  let output: InstanceType<typeof mupdf.PDFDocument> | undefined
  let finalBuffer: InstanceType<typeof mupdf.Buffer> | undefined
  try {
    const bytes = rawData instanceof Uint8Array ? rawData : new Uint8Array(rawData)
    if (bytes.byteLength <= 0) {
      throw new PdfWorkerError('save-failed', 'MuPDF returned an empty PDF')
    }
    source = new mupdf.PDFDocument(bytes)
    if (source.needsPassword()) {
      if (!encrypted || source.authenticatePassword(secret ?? '') <= 0) {
        throw new PdfWorkerError('password-required', 'Could not authenticate encrypted PDF for page export')
      }
    }
    if (!source.hasPermission('copy')) {
      throw new PdfWorkerError('copy-not-permitted', 'This PDF does not allow copying or extracting pages')
    }
    validateExtractPageIndices(pageIndices, source.countPages())

    if (encrypted) {
      source.rearrangePages(pageIndices)
      try {
        source.subsetFonts()
      } catch (error) {
        console.warn('Font subsetting failed on encrypted scratch PDF copy during page export', error)
      }
      finalBuffer = source.saveToBuffer('compress=yes,compress-fonts=yes,encrypt=keep,garbage=deduplicate')
      destroyObject(source)
      source = undefined
    } else {
      output = new mupdf.PDFDocument()
      graftPagesWithAnnotations({
        destDoc: output,
        sourceDoc: source,
        pages: pageIndices.map((sourcePageIndex) => ({
          sourcePageIndex,
          destPageIndex: -1,
        })),
        shrinkInterval: EXPORT_GRAFT_SHRINK_INTERVAL,
      })
      destroyObject(source)
      source = undefined
      try {
        output.subsetFonts()
      } catch (error) {
        console.warn('Font subsetting failed on grafted PDF copy during page export', error)
      }
      finalBuffer = output.saveToBuffer('compress=yes,compress-fonts=yes,garbage=deduplicate')
      destroyObject(output)
      output = undefined
    }
    if (finalBuffer.length <= 0) {
      throw new PdfWorkerError('save-failed', 'MuPDF returned an empty PDF')
    }
    if (finalBuffer.length > MAX_SAVE_BYTES) {
      throw new PdfWorkerError('pdf-too-large', 'The exported PDF exceeds the 100 MiB save limit')
    }
    const data = copyArrayBuffer(finalBuffer.asUint8Array())
    destroyObject(finalBuffer)
    finalBuffer = undefined
    return { data }
  } finally {
    secret = undefined
    if (options && 'password' in options) {
      options.password = undefined
    }
    destroyObject(finalBuffer)
    destroyObject(output)
    destroyObject(source)
    trimStore(0)
  }
}

export function extractPages(
  state: OpenDocumentState,
  pageIndices: number[],
  options?: ExtractPagesOptions,
): PdfSaveResult {
  if (!state.document.hasPermission('copy')) {
    throw new PdfWorkerError('copy-not-permitted', 'This PDF does not allow copying or extracting pages')
  }
  validateExtractPageIndices(pageIndices, state.document.countPages())

  const threshold = options?.ephemeralThresholdBytes
  const hasThreshold = typeof threshold === 'number' && Number.isFinite(threshold) && threshold >= 0

  if (hasThreshold && (state.documentByteLength ?? 0) >= threshold) {
    trimStore(0)
    let rawBuffer: InstanceType<typeof mupdf.Buffer> | undefined
    try {
      const rawSaveOptions = state.encrypted
        ? 'compress=yes,compress-fonts=yes,encrypt=keep'
        : 'compress=yes,compress-fonts=yes'
      rawBuffer = state.document.saveToBuffer(rawSaveOptions)
      if (rawBuffer.length <= 0) {
        throw new PdfWorkerError('save-failed', 'MuPDF returned an empty PDF')
      }
      const rawData = copyArrayBuffer(rawBuffer.asUint8Array())
      destroyObject(rawBuffer)
      rawBuffer = undefined
      return {
        data: rawData,
        needsEphemeralExtract: true,
        ...(state.encrypted ? { encrypted: true } : {}),
      }
    } finally {
      destroyObject(rawBuffer)
      trimStore(0)
    }
  }

  if (state.encrypted) {
    trimStore(0)
    let rawBuffer: InstanceType<typeof mupdf.Buffer> | undefined
    let scratch: InstanceType<typeof mupdf.PDFDocument> | undefined
    let finalBuffer: InstanceType<typeof mupdf.Buffer> | undefined
    try {
      rawBuffer = state.document.saveToBuffer('compress=yes,compress-fonts=yes,encrypt=keep')
      if (rawBuffer.length <= 0) {
        throw new PdfWorkerError('save-failed', 'MuPDF returned an empty PDF')
      }
      if (hasThreshold && rawBuffer.length >= threshold) {
        const rawData = copyArrayBuffer(rawBuffer.asUint8Array())
        destroyObject(rawBuffer)
        rawBuffer = undefined
        return {
          data: rawData,
          needsEphemeralExtract: true,
          encrypted: true,
        }
      }
      scratch = new mupdf.PDFDocument(rawBuffer)
      // Release rawBuffer before rearranging pages and allocating finalBuffer to bound WASM heap peaks.
      destroyObject(rawBuffer)
      rawBuffer = undefined

      if (scratch.needsPassword()) {
        if (scratch.authenticatePassword(state.password ?? '') <= 0) {
          throw new PdfWorkerError('password-required', 'Could not authenticate encrypted PDF for page export')
        }
      }
      scratch.rearrangePages(pageIndices)
      try {
        scratch.subsetFonts()
      } catch (error) {
        console.warn('Font subsetting failed on encrypted scratch PDF copy during page export', error)
      }
      finalBuffer = scratch.saveToBuffer('compress=yes,compress-fonts=yes,encrypt=keep,garbage=deduplicate')
      destroyObject(scratch)
      scratch = undefined
      if (finalBuffer.length <= 0) {
        throw new PdfWorkerError('save-failed', 'MuPDF returned an empty PDF')
      }
      if (finalBuffer.length > MAX_SAVE_BYTES) {
        throw new PdfWorkerError('pdf-too-large', 'The exported PDF exceeds the 100 MiB save limit')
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

  let output: InstanceType<typeof mupdf.PDFDocument> | undefined = new mupdf.PDFDocument()
  let buffer: InstanceType<typeof mupdf.Buffer> | undefined
  try {
    graftPagesWithAnnotations({
      destDoc: output,
      sourceDoc: state.document,
      pages: pageIndices.map((sourcePageIndex) => ({
        sourcePageIndex,
        destPageIndex: -1,
      })),
      shrinkInterval: EXPORT_GRAFT_SHRINK_INTERVAL,
    })
    try {
      output.subsetFonts()
    } catch (error) {
      console.warn('Font subsetting failed on grafted PDF copy during page export', error)
    }
    buffer = output.saveToBuffer('compress=yes,compress-fonts=yes,garbage=deduplicate')
    destroyObject(output)
    output = undefined
    if (buffer.length <= 0) {
      throw new PdfWorkerError('save-failed', 'MuPDF returned an empty PDF')
    }
    if (buffer.length > MAX_SAVE_BYTES) {
      throw new PdfWorkerError('pdf-too-large', 'The exported PDF exceeds the 100 MiB save limit')
    }
    const data = copyArrayBuffer(buffer.asUint8Array())
    destroyObject(buffer)
    buffer = undefined
    return { data }
  } finally {
    destroyObject(buffer)
    destroyObject(output)
    trimStore(0)
  }
}

const MAX_OUTLINE_DEPTH = 32
const MAX_OUTLINE_NODES = 10_000
const MAX_PAGE_LINKS = 1_000
const EXTERNAL_URI_SCHEME_RE = /^\w[\w+-.]*:/

type RawMuPdfOutlineItem = {
  title?: string
  uri?: string
  open?: boolean
  page?: number
  down?: RawMuPdfOutlineItem[]
}

export function loadOutline(state: OpenDocumentState): PdfOutlineItem[] {
  const raw = state.document.loadOutline() as RawMuPdfOutlineItem[] | null
  if (!Array.isArray(raw) || raw.length === 0) return []
  const pageCount = state.document.countPages()
  let visitedNodes = 0

  const convert = (items: RawMuPdfOutlineItem[], depth: number): PdfOutlineItem[] => {
    if (depth > MAX_OUTLINE_DEPTH || visitedNodes >= MAX_OUTLINE_NODES) return []
    const out: PdfOutlineItem[] = []
    for (const item of items) {
      if (visitedNodes >= MAX_OUTLINE_NODES) break
      if (!item || typeof item !== 'object') continue
      visitedNodes += 1
      const title = typeof item.title === 'string' ? item.title.trim() : ''
      let pageIndex: number | null = null
      if (
        typeof item.page === 'number'
        && Number.isInteger(item.page)
        && item.page >= 0
        && item.page < pageCount
      ) {
        pageIndex = item.page
      } else if (
        typeof item.uri === 'string'
        && item.uri.length > 0
        && !EXTERNAL_URI_SCHEME_RE.test(item.uri)
      ) {
        try {
          const resolved = state.document.resolveLink(item.uri)
          if (Number.isInteger(resolved) && resolved >= 0 && resolved < pageCount) {
            pageIndex = resolved
          }
        } catch {
          // Ignore unresolvable outline destinations so sibling bookmarks still load.
        }
      }
      const children = Array.isArray(item.down) && item.down.length > 0
        ? convert(item.down, depth + 1)
        : []
      if (!title && children.length === 0) continue
      out.push({
        title,
        pageIndex,
        ...(typeof item.open === 'boolean' ? { open: item.open } : {}),
        children,
      })
    }
    return out
  }

  return convert(raw, 0)
}

export function loadPageLinks(state: OpenDocumentState, pageIndex: number): PdfPageLink[] {
  const pageCount = state.document.countPages()
  if (!Number.isInteger(pageIndex) || pageIndex < 0 || pageIndex >= pageCount) {
    throw new PdfWorkerError('invalid-page', 'The requested PDF page is out of range')
  }
  const page = state.document.loadPage(pageIndex)
  try {
    const links = page.getLinks()
    try {
      const results: PdfPageLink[] = []
      for (const link of links) {
        if (results.length >= MAX_PAGE_LINKS) break
        const bounds = link.getBounds()
        const rect = normalizeRect(page, bounds)
        if (rect.width <= 0 || rect.height <= 0) continue
        const uri = link.getURI()
        if (!uri) continue
        if (link.isExternal()) {
          const safeUrl = normalizeSafePdfExternalUrl(uri)
          if (safeUrl) {
            results.push({ kind: 'external', rect, url: safeUrl })
          }
          continue
        }
        try {
          const targetPage = state.document.resolveLink(link)
          if (Number.isInteger(targetPage) && targetPage >= 0 && targetPage < pageCount) {
            results.push({ kind: 'internal', rect, pageIndex: targetPage })
          }
        } catch {
          // Ignore unresolvable internal link targets.
        }
      }
      return results
    } finally {
      links.forEach(destroyObject)
    }
  } finally {
    destroyObject(page)
  }
}
