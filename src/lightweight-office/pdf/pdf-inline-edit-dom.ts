import type { PdfNormalizedRect, PdfTextAnnotationRecord, PdfTextSpan } from './mupdf-protocol'

function escapeHtml(text: string): string {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;')
}

/**
 * Render heterogeneous inline-styled lines as sanitized HTML so React never
 * reconciles individual <span> fibers inside a browser-mutated contentEditable.
 */
export function renderLineSpansHtml(
  record: PdfTextAnnotationRecord,
  fontScale = 1,
  normalSpacePt = record.fontSize * 0.28,
): string {
  const lines = record.lineSpans
  if (!Array.isArray(lines) || lines.length === 0) return escapeHtml(record.text)
  const safeBaseColor = rgbCssToHex(record.color, '#000000')
  const baseBold = record.font.weight >= 700
  const baseItalic = record.font.style !== 'normal'
  return lines
    .map((spans) => {
      if (!Array.isArray(spans)) return ''
      return spans.map((span) => {
        if (!span || typeof span.text !== 'string') return ''
        const styles: string[] = [
          `color:${rgbCssToHex(span.color, safeBaseColor)}`,
          `font-weight:${(span.bold ?? baseBold) ? '700' : '400'}`,
          `font-style:${(span.italic ?? baseItalic) ? 'italic' : 'normal'}`,
        ]
        let attrs = `style="${styles.join(';')}"`
        if (typeof span.spaceWidthPt === 'number' && Number.isFinite(span.spaceWidthPt) && span.spaceWidthPt > 0 && span.text === ' ') {
          const extraPx = Math.max(0, (span.spaceWidthPt - normalSpacePt) * fontScale)
          if (extraPx > 0.25) {
            styles.push(`word-spacing:${extraPx.toFixed(2)}px`)
            attrs = `data-space-pt="${span.spaceWidthPt.toFixed(2)}" style="${styles.join(';')}"`
          }
        }
        return `<span ${attrs}>${escapeHtml(span.text)}</span>`
      }).join('')
    })
    .join('\n')
}

export function rgbCssToHex(value: string | null | undefined, fallback = '#000000'): string {
  const safeFallback = /^#[0-9a-f]{6}$/i.test(fallback.trim()) ? fallback.trim().toLowerCase() : '#000000'
  if (!value) return safeFallback
  const trimmed = value.trim()
  if (/^#[0-9a-f]{6}$/i.test(trimmed)) return trimmed.toLowerCase()
  const match = /^rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/i.exec(trimmed)
  if (!match) return safeFallback
  const toHex = (raw: string) => Math.min(255, Math.max(0, Number(raw))).toString(16).padStart(2, '0')
  return `#${toHex(match[1])}${toHex(match[2])}${toHex(match[3])}`
}

/**
 * Sample the background color right around a paragraph bounding box from the
 * rendered PDF page image so inline body edits blend seamlessly onto colored
 * callouts/code boxes instead of pasting a stark white rectangle.
 */
export function samplePageBackgroundColor(
  source: HTMLCanvasElement | HTMLImageElement | null | undefined,
  rect: PdfNormalizedRect,
): string {
  if (!source) return '#ffffff'
  let nw = 0
  let nh = 0
  if (typeof HTMLCanvasElement !== 'undefined' && source instanceof HTMLCanvasElement) {
    nw = source.width
    nh = source.height
  } else if ('naturalWidth' in source && 'naturalHeight' in source) {
    if (!source.complete) return '#ffffff'
    nw = source.naturalWidth
    nh = source.naturalHeight
  } else if ('width' in source && 'height' in source && typeof (source as HTMLCanvasElement).getContext === 'function') {
    nw = (source as HTMLCanvasElement).width
    nh = (source as HTMLCanvasElement).height
  }
  if (nw <= 0 || nh <= 0) return '#ffffff'
  let canvas: HTMLCanvasElement | null = null
  try {
    const pad = 6
    const sx = Math.max(0, Math.floor(rect.x * nw) - pad)
    const sy = Math.max(0, Math.floor(rect.y * nh) - pad)
    const ex = Math.min(nw, Math.ceil((rect.x + rect.width) * nw) + pad)
    const ey = Math.min(nh, Math.ceil((rect.y + rect.height) * nh) + pad)
    const cw = Math.max(1, ex - sx)
    const ch = Math.max(1, ey - sy)
    canvas = document.createElement('canvas')
    canvas.width = cw
    canvas.height = ch
    const ctx = canvas.getContext('2d', { willReadFrequently: true })
    if (!ctx) return '#ffffff'
    ctx.drawImage(source, sx, sy, cw, ch, 0, 0, cw, ch)
    const data = ctx.getImageData(0, 0, cw, ch).data
    const rs: number[] = []
    const gs: number[] = []
    const bs: number[] = []
    const pushPx = (x: number, y: number) => {
      const idx = (y * cw + x) * 4
      if (data[idx + 3] < 200) return
      rs.push(data[idx]); gs.push(data[idx + 1]); bs.push(data[idx + 2])
    }
    const stepX = Math.max(1, Math.floor(cw / 24))
    const stepY = Math.max(1, Math.floor(ch / 16))
    for (let x = 0; x < cw; x += stepX) { pushPx(x, 0); pushPx(x, ch - 1) }
    for (let y = 1; y < ch - 1; y += stepY) { pushPx(0, y); pushPx(cw - 1, y) }
    if (rs.length === 0) return '#ffffff'
    const median = (arr: number[]) => arr.sort((a, b) => a - b)[Math.floor(arr.length / 2)]
    const hex = (n: number) => n.toString(16).padStart(2, '0')
    return `#${hex(median(rs))}${hex(median(gs))}${hex(median(bs))}`
  } catch {
    return '#ffffff'
  } finally {
    if (canvas) {
      canvas.width = 0
      canvas.height = 0
    }
  }
}

const BLOCK_TAGS = new Set([
  'DIV',
  'P',
  'TR',
  'LI',
  'H1',
  'H2',
  'H3',
  'H4',
  'H5',
  'H6',
  'BLOCKQUOTE',
  'PRE',
])

const SKIP_TAGS = new Set(['SCRIPT', 'STYLE'])

const TABLE_CELL_TAGS = new Set(['TD', 'TH'])

const STRUCTURAL_WHITESPACE_CONTAINER_TAGS = new Set([
  'TABLE',
  'THEAD',
  'TBODY',
  'TFOOT',
  'TR',
  'UL',
  'OL',
])

export function normalizeClipboardLineEndings(text: string): string {
  return text.replace(/\r\n?/g, '\n')
}

/**
 * Extract normalized plain text from a clipboard payload.
 * Falls back to serializing `text/html` through an inert `DOMParser` document
 * and `extractEditedLineSpans` when `text/plain` is empty.
 */
export function extractClipboardPlainText(
  clipboardData: Pick<DataTransfer, 'getData'> | null | undefined,
  fallbackColor = '#000000',
  fallbackBold = false,
  fallbackItalic = false,
): string {
  if (!clipboardData) return ''
  const rawPlain = clipboardData.getData('text/plain')
  if (rawPlain) return normalizeClipboardLineEndings(rawPlain)
  const rawHtml = clipboardData.getData('text/html')
  if (!rawHtml || typeof DOMParser === 'undefined') return ''
  const container = new DOMParser().parseFromString(rawHtml, 'text/html').body
  if (!container) return ''
  return normalizeClipboardLineEndings(
    extractEditedLineSpans(container, fallbackColor, fallbackBold, fallbackItalic).text,
  )
}

/**
 * Serialize a contentEditable PDF text box back into plain text + per-line
 * styled runs so inline colors and weights survive editing and saving.
 */
export function extractEditedLineSpans(
  root: HTMLElement,
  fallbackColor: string,
  fallbackBold: boolean,
  fallbackItalic: boolean,
): { text: string; lineSpans: PdfTextSpan[][] } {
  const lines: PdfTextSpan[][] = [[]]
  const appendRun = (
    text: string,
    color: string,
    bold: boolean,
    italic: boolean,
    spaceWidthPt?: number,
  ) => {
    if (!text) return
    const current = lines[lines.length - 1]
    const prev = current[current.length - 1]
    if (
      !spaceWidthPt
      && prev
      && !prev.spaceWidthPt
      && prev.color === color
      && prev.bold === bold
      && prev.italic === italic
    ) {
      prev.text += text
    } else {
      current.push(spaceWidthPt ? { text, color, bold, italic, spaceWidthPt } : { text, color, bold, italic })
    }
  }
  const walk = (node: Node, color: string, bold: boolean, italic: boolean, spaceWidthPt?: number, parentIsBlock = false) => {
    if (node.nodeType === Node.TEXT_NODE) {
      const parts = (node.textContent ?? '').replace(/\r\n?/g, '\n').split('\n')
      parts.forEach((part, idx) => {
        if (idx > 0) lines.push([])
        appendRun(part, color, bold, italic, part === ' ' ? spaceWidthPt : undefined)
      })
      return
    }
    if (!(node instanceof HTMLElement)) return
    if (SKIP_TAGS.has(node.tagName)) return
    if (node.tagName === 'BR') {
      if (parentIsBlock && !node.nextSibling) return
      lines.push([])
      return
    }
    const isBlock = node !== root && BLOCK_TAGS.has(node.tagName)
    if (isBlock && lines[lines.length - 1].length > 0) lines.push([])
    const nextColor = node.style.color ? rgbCssToHex(node.style.color, color) : color
    const fw = node.style.fontWeight
    const nextBold = fw ? (fw === 'bold' || Number(fw) >= 600) : (node.tagName === 'B' || node.tagName === 'STRONG' ? true : bold)
    const nextItalic = node.style.fontStyle ? node.style.fontStyle !== 'normal' : (node.tagName === 'I' || node.tagName === 'EM' ? true : italic)
    const rawSpacePt = node.dataset.spacePt ? Number.parseFloat(node.dataset.spacePt) : Number.NaN
    const nextSpacePt = Number.isFinite(rawSpacePt) && rawSpacePt > 0 ? rawSpacePt : undefined
    const skipWhitespaceTextChildren = STRUCTURAL_WHITESPACE_CONTAINER_TAGS.has(node.tagName)
    let seenTableCell = false
    for (const child of Array.from(node.childNodes)) {
      if (
        skipWhitespaceTextChildren
        && child.nodeType === Node.TEXT_NODE
        && /^\s*$/.test(child.textContent ?? '')
      ) {
        continue
      }
      if (child instanceof HTMLElement && TABLE_CELL_TAGS.has(child.tagName)) {
        if (seenTableCell) appendRun('\t', nextColor, nextBold, nextItalic)
        seenTableCell = true
      }
      walk(child, nextColor, nextBold, nextItalic, nextSpacePt, isBlock)
    }
    if (isBlock && node.nextSibling) {
      const lastChild = node.childNodes[node.childNodes.length - 1]
      const hasTrailingBr = lastChild instanceof HTMLElement && lastChild.tagName === 'BR'
      if (lines[lines.length - 1].length > 0 || hasTrailingBr) {
        lines.push([])
      }
    }
  }
  walk(root, fallbackColor, fallbackBold, fallbackItalic)
  while (lines.length > 1 && lines[lines.length - 1].length === 0) lines.pop()
  const text = lines.map((spans) => spans.map((s) => s.text).join('')).join('\n')
  return { text, lineSpans: lines }
}
