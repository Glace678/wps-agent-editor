import type {
  Cell as ExcelCell,
  Color as ExcelColor,
  Font as ExcelFont,
  RichText as ExcelRichText,
} from 'exceljs'
import type { Cell, Sheet } from '@fortune-sheet/core'
import {
  EXCEL_MAX_COLUMN,
  EXCEL_MAX_ROW,
  POINT_TO_PIXEL,
  extractWorkbookWorksheetPaths,
  parseCellAddress,
  resolveOpcPath,
  validCellCoord,
} from './xlsx-coordinates'

/** Plain text of an ExcelJS note (string or rich-text comment). */
function noteText(note: unknown): string {
  if (typeof note === 'string') return note
  if (note && typeof note === 'object') {
    const texts = (note as { texts?: unknown }).texts
    if (Array.isArray(texts)) {
      return texts
        .map((run) => String((run as { text?: unknown })?.text ?? ''))
        .join('')
    }
  }
  return ''
}

export type FortuneCommentBox = NonNullable<Cell['ps']> & {
  author?: string
  anchor?: string
  richText?: ExcelRichText[]
}

export type XlsxCommentDetail = {
  isShow: boolean
  author?: string
  width?: number | null
  height?: number | null
  anchor?: string
  richText?: ExcelRichText[]
}

export type FortuneCommentEntry = {
  r: number
  c: number
  value: string
  isShow?: boolean
  author?: string
  width?: number | null
  height?: number | null
  anchor?: string
  richText?: ExcelRichText[]
}

type ExtendedExcelColor = Partial<ExcelColor> & {
  tint?: number
  indexed?: number
}

function richTextToPlainText(runs: ExcelRichText[]): string {
  return runs.map((run) => String(run?.text ?? '')).join('')
}

function cloneRichTextFont(font: unknown): Partial<ExcelFont> | undefined {
  if (!font || typeof font !== 'object') return undefined
  const src = font as Partial<ExcelFont> & { color?: ExtendedExcelColor }
  const out: Partial<ExcelFont> = {}
  if (typeof src.bold === 'boolean') out.bold = src.bold
  if (typeof src.italic === 'boolean') out.italic = src.italic
  if (src.underline !== undefined) out.underline = src.underline
  if (typeof src.strike === 'boolean') out.strike = src.strike
  if (typeof src.size === 'number' && Number.isFinite(src.size) && src.size > 0) out.size = src.size
  if (typeof src.name === 'string' && src.name.length > 0) out.name = src.name
  if (typeof src.family === 'number' && Number.isFinite(src.family)) out.family = src.family
  if (typeof src.charset === 'number' && Number.isFinite(src.charset)) out.charset = src.charset
  if (src.scheme !== undefined) out.scheme = src.scheme
  if (src.vertAlign !== undefined) out.vertAlign = src.vertAlign
  if (typeof src.outline === 'boolean') out.outline = src.outline
  if (src.color && typeof src.color === 'object') {
    const color: ExtendedExcelColor = {}
    if (typeof src.color.argb === 'string' && src.color.argb.length > 0) {
      color.argb = src.color.argb
    } else if (typeof src.color.theme === 'number' && Number.isFinite(src.color.theme)) {
      color.theme = src.color.theme
      if (typeof src.color.tint === 'number' && Number.isFinite(src.color.tint)) {
        color.tint = src.color.tint
      }
    } else if (typeof src.color.indexed === 'number' && Number.isFinite(src.color.indexed)) {
      color.indexed = src.color.indexed
    }
    if (Object.keys(color).length > 0) {
      out.color = color
    }
  }
  return Object.keys(out).length > 0 ? out : undefined
}

function extractNoteRichText(note: unknown): ExcelRichText[] | undefined {
  if (!note || typeof note !== 'object') return undefined
  const texts = (note as { texts?: unknown }).texts
  if (!Array.isArray(texts) || texts.length === 0) return undefined
  let hasFormattedRun = false
  const runs: ExcelRichText[] = []
  for (const rawRun of texts) {
    const runObj = (rawRun && typeof rawRun === 'object')
      ? rawRun as { text?: unknown; font?: unknown }
      : {}
    const text = String(runObj.text ?? '')
    const font = cloneRichTextFont(runObj.font)
    if (font) {
      hasFormattedRun = true
      runs.push({ text, font })
    } else {
      runs.push({ text })
    }
  }
  return hasFormattedRun ? runs : undefined
}

export type XlsxCommentMetadata = {
  fallbackCommentsBySheet: Map<number, FortuneCommentEntry[]>
  visibleCommentsBySheet: Map<number, Set<string>>
  commentDetailsBySheet: Map<number, Map<string, XlsxCommentDetail>>
}

export type XlsxCommentExportPatch = {
  isShow?: boolean
  author?: string
  width?: number | null
  height?: number | null
  anchor?: string
}

const COMMENTS_MARKER_LOWER = [99, 111, 109, 109, 101, 110, 116, 115] // "comments"

/** Fast byte scan for case-insensitive ASCII "comments" in a raw ZIP buffer. */
function hasCommentsMarker(buffer: ArrayBuffer): boolean {
  const bytes = new Uint8Array(buffer)
  const len = bytes.byteLength
  const markerLen = COMMENTS_MARKER_LOWER.length
  if (len < markerLen) return false
  const limit = len - markerLen
  for (let i = 0; i <= limit; i += 1) {
    if ((bytes[i] | 0x20) !== COMMENTS_MARKER_LOWER[0]) continue
    let matched = true
    for (let j = 1; j < markerLen; j += 1) {
      if ((bytes[i + j] | 0x20) !== COMMENTS_MARKER_LOWER[j]) {
        matched = false
        break
      }
    }
    if (matched) return true
  }
  return false
}

const XML_ENTITY_PATTERN = /&(?:#x([0-9a-fA-F]+)|#(\d+)|([a-zA-Z]+));/g

function decodeXmlEntities(text: string): string {
  if (!text.includes('&')) return text
  return text.replace(XML_ENTITY_PATTERN, (full, hex?: string, dec?: string, named?: string) => {
    if (hex) {
      const code = Number.parseInt(hex, 16)
      return Number.isFinite(code) && code >= 0 && code <= 0x10ffff
        ? String.fromCodePoint(code)
        : full
    }
    if (dec) {
      const code = Number.parseInt(dec, 10)
      return Number.isFinite(code) && code >= 0 && code <= 0x10ffff
        ? String.fromCodePoint(code)
        : full
    }
    switch (named) {
      case 'amp': return '&'
      case 'lt': return '<'
      case 'gt': return '>'
      case 'quot': return '"'
      case 'apos': return '\''
      default: return full
    }
  })
}

function escapeXmlText(text: string): string {
  return text
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/g, '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;')
}

const ATTR_ID_PATTERN = /(?:^|\s)Id\s*=\s*(?:"([^"]*)"|'([^']*)')/i
const ATTR_TARGET_PATTERN = /(?:^|\s)Target\s*=\s*(?:"([^"]*)"|'([^']*)')/i
const ATTR_TYPE_PATTERN = /(?:^|\s)Type\s*=\s*(?:"([^"]*)"|'([^']*)')/i
const ATTR_TARGET_MODE_PATTERN = /(?:^|\s)TargetMode\s*=\s*(?:"([^"]*)"|'([^']*)')/i
const ATTR_REF_PATTERN = /(?:^|\s)ref\s*=\s*(?:"([^"]*)"|'([^']*)')/i
const ATTR_AUTHOR_ID_PATTERN = /(?:^|\s)authorId\s*=\s*(?:"([^"]*)"|'([^']*)')/i
const ATTR_VAL_PATTERN = /(?:^|\s)val\s*=\s*(?:"([^"]*)"|'([^']*)')/i
const ATTR_RGB_PATTERN = /(?:^|\s)rgb\s*=\s*(?:"([^"]*)"|'([^']*)')/i
const ATTR_THEME_PATTERN = /(?:^|\s)theme\s*=\s*(?:"([^"]*)"|'([^']*)')/i
const ATTR_TINT_PATTERN = /(?:^|\s)tint\s*=\s*(?:"([^"]*)"|'([^']*)')/i
const ATTR_INDEXED_PATTERN = /(?:^|\s)indexed\s*=\s*(?:"([^"]*)"|'([^']*)')/i
const ATTR_STYLE_PATTERN = /(?:^|\s)style\s*=\s*(?:"([^"]*)"|'([^']*)')/i
const ATTR_OBJECT_TYPE_PATTERN = /(?:^|\s)ObjectType\s*=\s*(?:"([^"]*)"|'([^']*)')/i

function extractAttr(attrs: string, pattern: RegExp): string | undefined {
  const match = pattern.exec(attrs)
  if (!match) return undefined
  return decodeXmlEntities(match[1] ?? match[2] ?? '')
}

function toRelsPath(partPath: string): string {
  const normalized = partPath.replace(/\\/g, '/').replace(/^\/+/, '')
  const slashIndex = normalized.lastIndexOf('/')
  if (slashIndex < 0) return `_rels/${normalized}.rels`
  return `${normalized.slice(0, slashIndex)}/_rels/${normalized.slice(slashIndex + 1)}.rels`
}

type ZipLike = {
  file(path: string): { async(type: 'string'): Promise<string> } | null
  files: Record<string, { async(type: 'string'): Promise<string> }>
}

function getZipEntry(zip: ZipLike, path: string): { async(type: 'string'): Promise<string> } | null {
  const normalized = path.replace(/^\/+/, '')
  const direct = zip.file(normalized)
  if (direct) return direct
  const lower = normalized.toLowerCase()
  for (const key of Object.keys(zip.files)) {
    if (key.toLowerCase() === lower) return zip.files[key]
  }
  return null
}

type OpcRelationship = {
  id: string
  target: string
  type: string
  external: boolean
}

function parseRelationshipsXml(xml: string): OpcRelationship[] {
  const rels: OpcRelationship[] = []
  const relPattern = /<(?:[A-Za-z_][\w.-]*:)?Relationship\b([^>]*)\/?>/gi
  let match: RegExpExecArray | null
  while ((match = relPattern.exec(xml)) !== null) {
    const attrs = match[1] ?? ''
    const id = extractAttr(attrs, ATTR_ID_PATTERN)
    const target = extractAttr(attrs, ATTR_TARGET_PATTERN)
    if (!id || !target) continue
    const type = extractAttr(attrs, ATTR_TYPE_PATTERN) ?? ''
    const targetMode = extractAttr(attrs, ATTR_TARGET_MODE_PATTERN) ?? ''
    rels.push({
      id,
      target,
      type,
      external: targetMode.toLowerCase() === 'external',
    })
  }
  return rels
}

function parseXmlBooleanFlag(attrs: string): boolean {
  const rawVal = extractAttr(attrs, ATTR_VAL_PATTERN)
  if (rawVal === undefined) return true
  const normalized = rawVal.trim().toLowerCase()
  return normalized !== '0' && normalized !== 'false'
}

function parseRunPropertiesXml(rPrBody: string): Partial<ExcelFont> | undefined {
  const font: Partial<ExcelFont> = {}

  const boldMatch = /<(?:[A-Za-z_][\w.-]*:)?b\b([^>]*)(?:\/>|>[\s\S]*?<\/(?:[A-Za-z_][\w.-]*:)?b>)/i.exec(rPrBody)
  if (boldMatch && parseXmlBooleanFlag(boldMatch[1] ?? '')) {
    font.bold = true
  }

  const italicMatch = /<(?:[A-Za-z_][\w.-]*:)?i\b([^>]*)(?:\/>|>[\s\S]*?<\/(?:[A-Za-z_][\w.-]*:)?i>)/i.exec(rPrBody)
  if (italicMatch && parseXmlBooleanFlag(italicMatch[1] ?? '')) {
    font.italic = true
  }

  const strikeMatch = /<(?:[A-Za-z_][\w.-]*:)?strike\b([^>]*)(?:\/>|>[\s\S]*?<\/(?:[A-Za-z_][\w.-]*:)?strike>)/i.exec(rPrBody)
  if (strikeMatch && parseXmlBooleanFlag(strikeMatch[1] ?? '')) {
    font.strike = true
  }

  const underlineMatch = /<(?:[A-Za-z_][\w.-]*:)?u\b([^>]*)(?:\/>|>[\s\S]*?<\/(?:[A-Za-z_][\w.-]*:)?u>)/i.exec(rPrBody)
  if (underlineMatch) {
    const rawVal = extractAttr(underlineMatch[1] ?? '', ATTR_VAL_PATTERN)
    if (rawVal === undefined) {
      font.underline = true
    } else {
      const normalized = rawVal.trim()
      if (normalized === 'single' || normalized === 'double' || normalized === 'singleAccounting' || normalized === 'doubleAccounting') {
        font.underline = normalized
      } else if (normalized.toLowerCase() === 'true' || normalized === '1') {
        font.underline = true
      }
    }
  }

  const sizeMatch = /<(?:[A-Za-z_][\w.-]*:)?sz\b([^>]*)(?:\/>|>[\s\S]*?<\/(?:[A-Za-z_][\w.-]*:)?sz>)/i.exec(rPrBody)
  if (sizeMatch) {
    const rawSize = extractAttr(sizeMatch[1] ?? '', ATTR_VAL_PATTERN)
    const size = rawSize !== undefined ? Number.parseFloat(rawSize) : Number.NaN
    if (Number.isFinite(size) && size > 0) {
      font.size = size
    }
  }

  const fontNameMatch = /<(?:[A-Za-z_][\w.-]*:)?(?:rFont|name)\b([^>]*)(?:\/>|>[\s\S]*?<\/(?:[A-Za-z_][\w.-]*:)?(?:rFont|name)>)/i.exec(rPrBody)
  if (fontNameMatch) {
    const name = extractAttr(fontNameMatch[1] ?? '', ATTR_VAL_PATTERN)
    if (name) {
      font.name = name
    }
  }

  const colorMatch = /<(?:[A-Za-z_][\w.-]*:)?color\b([^>]*)(?:\/>|>[\s\S]*?<\/(?:[A-Za-z_][\w.-]*:)?color>)/i.exec(rPrBody)
  if (colorMatch) {
    const colorAttrs = colorMatch[1] ?? ''
    const rgb = extractAttr(colorAttrs, ATTR_RGB_PATTERN)
    const themeRaw = extractAttr(colorAttrs, ATTR_THEME_PATTERN)
    const indexedRaw = extractAttr(colorAttrs, ATTR_INDEXED_PATTERN)
    const color: ExtendedExcelColor = {}
    if (rgb) {
      color.argb = rgb
    } else if (themeRaw !== undefined) {
      const theme = Number.parseInt(themeRaw, 10)
      if (Number.isFinite(theme)) {
        color.theme = theme
        const tintRaw = extractAttr(colorAttrs, ATTR_TINT_PATTERN)
        if (tintRaw !== undefined) {
          const tint = Number.parseFloat(tintRaw)
          if (Number.isFinite(tint)) color.tint = tint
        }
      }
    } else if (indexedRaw !== undefined) {
      const indexed = Number.parseInt(indexedRaw, 10)
      if (Number.isFinite(indexed)) {
        color.indexed = indexed
      }
    }
    if (Object.keys(color).length > 0) {
      font.color = color
    }
  }

  return Object.keys(font).length > 0 ? font : undefined
}

function extractCommentContentFromXml(commentBody: string): { value: string; richText?: ExcelRichText[] } {
  const cleanedBody = commentBody
    .replace(/<(?:[A-Za-z_][\w.-]*:)?text\b[^>]*\/>/gi, '')
  const textMatch = /<(?:[A-Za-z_][\w.-]*:)?text\b[^>]*>([\s\S]*?)<\/(?:[A-Za-z_][\w.-]*:)?text>/i.exec(cleanedBody)
  if (!textMatch) return { value: '' }
  const textBody = textMatch[1]
    .replace(/<(?:[A-Za-z_][\w.-]*:)?rPh\b[^>]*>[\s\S]*?<\/(?:[A-Za-z_][\w.-]*:)?rPh>/gi, '')

  const rPattern = /<(?:[A-Za-z_][\w.-]*:)?r\b[^>]*>([\s\S]*?)<\/(?:[A-Za-z_][\w.-]*:)?r>/gi
  const runs: ExcelRichText[] = []
  let hasFormattedRun = false
  let rMatch: RegExpExecArray | null
  while ((rMatch = rPattern.exec(textBody)) !== null) {
    const runBody = rMatch[1] ?? ''
    const rPrMatch = /<(?:[A-Za-z_][\w.-]*:)?rPr\b[^>]*>([\s\S]*?)<\/(?:[A-Za-z_][\w.-]*:)?rPr>/i.exec(runBody)
    const font = rPrMatch ? parseRunPropertiesXml(rPrMatch[1] ?? '') : undefined
    const tMatch = /<(?:[A-Za-z_][\w.-]*:)?t\b[^>]*(?:\/>|>([\s\S]*?)<\/(?:[A-Za-z_][\w.-]*:)?t>)/i.exec(runBody)
    const text = decodeXmlEntities(tMatch?.[1] ?? '')
    if (font) {
      hasFormattedRun = true
      runs.push({ text, font })
    } else {
      runs.push({ text })
    }
  }
  if (runs.length > 0) {
    return {
      value: richTextToPlainText(runs),
      ...(hasFormattedRun ? { richText: runs } : {}),
    }
  }

  const cleanedTextBody = textBody.replace(/<(?:[A-Za-z_][\w.-]*:)?t\b[^>]*\/>/gi, '')
  const tPattern = /<(?:[A-Za-z_][\w.-]*:)?t\b[^>]*>([\s\S]*?)<\/(?:[A-Za-z_][\w.-]*:)?t>/gi
  let result = ''
  let matchedRun = false
  let runMatch: RegExpExecArray | null
  while ((runMatch = tPattern.exec(cleanedTextBody)) !== null) {
    matchedRun = true
    result += decodeXmlEntities(runMatch[1] ?? '')
  }
  if (matchedRun) return { value: result }
  const plain = cleanedTextBody.replace(/<[^>]+>/g, '')
  return { value: decodeXmlEntities(plain) }
}

function parseCommentAuthors(xml: string): string[] {
  const authorsBlockMatch = /<(?:[A-Za-z_][\w.-]*:)?authors\b[^>]*>([\s\S]*?)<\/(?:[A-Za-z_][\w.-]*:)?authors>/i.exec(xml)
  if (!authorsBlockMatch) return []
  const body = authorsBlockMatch[1] ?? ''
  const authors: string[] = []
  const authorPattern = /<(?:[A-Za-z_][\w.-]*:)?author\b[^>]*\/>|<(?:[A-Za-z_][\w.-]*:)?author\b[^>]*>([\s\S]*?)<\/(?:[A-Za-z_][\w.-]*:)?author>/gi
  let match: RegExpExecArray | null
  while ((match = authorPattern.exec(body)) !== null) {
    authors.push(match[1] !== undefined ? decodeXmlEntities(match[1]) : '')
  }
  return authors
}

function parseCommentsXml(xml: string): FortuneCommentEntry[] {
  const comments: FortuneCommentEntry[] = []
  const authors = parseCommentAuthors(xml)
  const cleanedXml = xml.replace(/<(?:[A-Za-z_][\w.-]*:)?comment\b[^>]*\/>/gi, '')
  const commentPattern = /<(?:[A-Za-z_][\w.-]*:)?comment\b([^>]*)>([\s\S]*?)<\/(?:[A-Za-z_][\w.-]*:)?comment>/gi
  let match: RegExpExecArray | null
  while ((match = commentPattern.exec(cleanedXml)) !== null) {
    const commentAttrs = match[1] ?? ''
    const ref = extractAttr(commentAttrs, ATTR_REF_PATTERN)
    if (!ref) continue
    const parsed = parseCellAddress(ref)
    if (!parsed || parsed.r1 !== parsed.r2 || parsed.c1 !== parsed.c2) continue
    if (!validCellCoord(parsed.r1, parsed.c1)) continue
    const { value, richText } = extractCommentContentFromXml(match[2] ?? '')
    if (!value) continue
    const authorIdRaw = extractAttr(commentAttrs, ATTR_AUTHOR_ID_PATTERN)
    let author: string | undefined
    if (authorIdRaw !== undefined) {
      const authorId = Number.parseInt(authorIdRaw, 10)
      if (Number.isInteger(authorId) && authorId >= 0 && authorId < authors.length) {
        const candidate = authors[authorId].trim()
        if (candidate) author = candidate
      }
    }
    comments.push({
      r: parsed.r1,
      c: parsed.c1,
      value,
      ...(author ? { author } : {}),
      ...(richText ? { richText } : {}),
    })
  }
  return comments
}

const DEFAULT_VML_COL_PX = 64
const DEFAULT_VML_ROW_PX = 20
const DEFAULT_VML_COMMENT_WIDTH_PX = 130
const DEFAULT_VML_COMMENT_HEIGHT_PX = 79

function roundTwoDecimals(value: number): number {
  return Math.round(value * 100) / 100
}

function parseVmlCssLengthToPx(raw: string | undefined): number | null {
  if (!raw) return null
  const match = /^\s*([+-]?\d+(?:\.\d+)?)\s*(pt|px|in|cm|mm)?\s*$/i.exec(raw)
  if (!match) return null
  const amount = Number.parseFloat(match[1])
  if (!Number.isFinite(amount) || amount <= 0) return null
  const unit = (match[2] ?? 'px').toLowerCase()
  let px: number
  switch (unit) {
    case 'pt': px = amount * POINT_TO_PIXEL; break
    case 'in': px = amount * 96; break
    case 'cm': px = amount * (96 / 2.54); break
    case 'mm': px = amount * (96 / 25.4); break
    default: px = amount; break
  }
  return Number.isFinite(px) && px > 0 ? roundTwoDecimals(px) : null
}

function extractCssProperty(styleAttr: string, propName: string): string | undefined {
  const pattern = new RegExp(`(?:^|;)\\s*${propName}\\s*:\\s*([^;]+)`, 'i')
  const match = pattern.exec(styleAttr)
  return match ? match[1].trim() : undefined
}

type ParsedVmlAnchor = {
  values: [number, number, number, number, number, number, number, number]
  normalized: string
}

function parseVmlAnchor(raw: string | undefined): ParsedVmlAnchor | null {
  if (!raw) return null
  const parts = raw.split(',').map((part) => part.trim())
  if (parts.length !== 8) return null
  const nums: number[] = []
  for (const part of parts) {
    if (!/^\d+$/.test(part)) return null
    const value = Number.parseInt(part, 10)
    if (!Number.isSafeInteger(value) || value < 0) return null
    nums.push(value)
  }
  return {
    values: nums as [number, number, number, number, number, number, number, number],
    normalized: nums.join(', '),
  }
}

type VmlCommentMeta = {
  isShow: boolean
  width: number | null
  height: number | null
  anchor?: string
}

function parseVmlCommentMetadata(vmlXml: string): Map<string, VmlCommentMeta> {
  const byCoord = new Map<string, VmlCommentMeta>()
  const shapePattern = /<(?:[A-Za-z_][\w.-]*:)?shape\b([^>]*)>([\s\S]*?)<\/(?:[A-Za-z_][\w.-]*:)?shape>/gi
  let match: RegExpExecArray | null
  while ((match = shapePattern.exec(vmlXml)) !== null) {
    const shapeAttrs = match[1] ?? ''
    const shapeBody = match[2] ?? ''
    const clientDataMatch = /<(?:[A-Za-z_][\w.-]*:)?ClientData\b([^>]*)>([\s\S]*?)<\/(?:[A-Za-z_][\w.-]*:)?ClientData>/i.exec(shapeBody)
    if (!clientDataMatch) continue
    const objectType = extractAttr(clientDataMatch[1] ?? '', ATTR_OBJECT_TYPE_PATTERN)
    if (objectType?.toLowerCase() !== 'note') continue

    const clientDataBody = clientDataMatch[2] ?? ''
    const rowMatch = /<(?:[A-Za-z_][\w.-]*:)?Row\b[^>]*>\s*(\d+)\s*<\/(?:[A-Za-z_][\w.-]*:)?Row>/i.exec(clientDataBody)
    const colMatch = /<(?:[A-Za-z_][\w.-]*:)?Column\b[^>]*>\s*(\d+)\s*<\/(?:[A-Za-z_][\w.-]*:)?Column>/i.exec(clientDataBody)
    if (!rowMatch || !colMatch) continue
    const r = Number.parseInt(rowMatch[1], 10)
    const c = Number.parseInt(colMatch[1], 10)
    if (!validCellCoord(r, c)) continue

    const styleAttr = extractAttr(shapeAttrs, ATTR_STYLE_PATTERN) ?? ''
    let isVisible = false
    const selfClosingVisible = /<(?:[A-Za-z_][\w.-]*:)?Visible\b[^>]*\/>/i.test(clientDataBody)
    if (selfClosingVisible) {
      isVisible = true
    } else {
      const visibleTagMatch = /<(?:[A-Za-z_][\w.-]*:)?Visible\b[^>]*>([\s\S]*?)<\/(?:[A-Za-z_][\w.-]*:)?Visible>/i.exec(clientDataBody)
      if (visibleTagMatch) {
        const rawText = (visibleTagMatch[1] ?? '').trim().toLowerCase()
        isVisible = rawText === '' || rawText === 'true' || rawText === 't' || rawText === '1'
      } else {
        const cssVis = extractCssProperty(styleAttr, 'visibility')
        if (cssVis && cssVis.toLowerCase() === 'visible') {
          isVisible = true
        }
      }
    }

    let width = parseVmlCssLengthToPx(extractCssProperty(styleAttr, 'width'))
    let height = parseVmlCssLengthToPx(extractCssProperty(styleAttr, 'height'))

    const anchorMatch = /<(?:[A-Za-z_][\w.-]*:)?Anchor\b[^>]*>([\s\S]*?)<\/(?:[A-Za-z_][\w.-]*:)?Anchor>/i.exec(clientDataBody)
    const parsedAnchor = anchorMatch ? parseVmlAnchor(anchorMatch[1]) : null
    if (parsedAnchor) {
      const [c1, dx1, r1, dy1, c2, dx2, r2, dy2] = parsedAnchor.values
      if (width === null) {
        const anchorW = (c2 - c1) * DEFAULT_VML_COL_PX + (dx2 - dx1)
        if (anchorW > 0) width = roundTwoDecimals(anchorW)
      }
      if (height === null) {
        const anchorH = (r2 - r1) * DEFAULT_VML_ROW_PX + (dy2 - dy1)
        if (anchorH > 0) height = roundTwoDecimals(anchorH)
      }
    }

    byCoord.set(`${r}_${c}`, {
      isShow: isVisible,
      width,
      height,
      ...(parsedAnchor ? { anchor: parsedAnchor.normalized } : {}),
    })
  }
  return byCoord
}

/**
 * Extract fallback comments (for blank cells omitted from `<sheetData>`),
 * author/rich-text metadata, and VML comment visibility/geometry in a single ZIP pass.
 * Fast-paths out before loading JSZip when the archive has no comment parts.
 */
export async function extractXlsxCommentMetadata(
  buffer: ArrayBuffer,
  existingZip?: unknown,
): Promise<XlsxCommentMetadata> {
  const fallbackCommentsBySheet = new Map<number, FortuneCommentEntry[]>()
  const visibleCommentsBySheet = new Map<number, Set<string>>()
  const commentDetailsBySheet = new Map<number, Map<string, XlsxCommentDetail>>()
  if (!existingZip && !hasCommentsMarker(buffer)) {
    return { fallbackCommentsBySheet, visibleCommentsBySheet, commentDetailsBySheet }
  }

  try {
    let zip: ZipLike
    if (existingZip) {
      zip = existingZip as ZipLike
    } else {
      const { default: JSZip } = await import('jszip')
      zip = await JSZip.loadAsync(buffer) as unknown as ZipLike
    }
    const workbookEntry = getZipEntry(zip, 'xl/workbook.xml')
    const workbookRelsEntry = getZipEntry(zip, 'xl/_rels/workbook.xml.rels')
    if (!workbookEntry || !workbookRelsEntry) {
      return { fallbackCommentsBySheet, visibleCommentsBySheet, commentDetailsBySheet }
    }

    const [workbookXml, workbookRelsXml] = await Promise.all([
      workbookEntry.async('string'),
      workbookRelsEntry.async('string'),
    ])
    const worksheetPaths = extractWorkbookWorksheetPaths(workbookXml, workbookRelsXml)

    for (let sheetIndex = 0; sheetIndex < worksheetPaths.length; sheetIndex += 1) {
      try {
        const sheetPath = worksheetPaths[sheetIndex]
        if (!sheetPath) continue
        const sheetRelsEntry = getZipEntry(zip, toRelsPath(sheetPath))
        if (!sheetRelsEntry) continue

        const sheetRelsXml = await sheetRelsEntry.async('string')
        const sheetRels = parseRelationshipsXml(sheetRelsXml)

        const vmlPaths = sheetRels
          .filter((rel) => !rel.external && (
            /\/vmlDrawing$/i.test(rel.type)
            || (!rel.type && /(?:^|\/)vmlDrawing\d*\.vml$/i.test(rel.target))
          ))
          .map((rel) => resolveOpcPath(sheetPath, rel.target))

        const vmlMetaByCoord = new Map<string, VmlCommentMeta>()
        const visibleCoords = new Set<string>()
        for (const vmlPath of vmlPaths) {
          try {
            const vmlEntry = getZipEntry(zip, vmlPath)
            if (!vmlEntry) continue
            const vmlXml = await vmlEntry.async('string')
            for (const [coord, meta] of parseVmlCommentMetadata(vmlXml)) {
              vmlMetaByCoord.set(coord, meta)
              if (meta.isShow) visibleCoords.add(coord)
            }
          } catch {
            // Swallow corrupt VML XML so workbook opening never crashes.
          }
        }
        if (visibleCoords.size > 0) {
          visibleCommentsBySheet.set(sheetIndex, visibleCoords)
        }

        const sheetDetails = new Map<string, XlsxCommentDetail>()
        for (const [coord, meta] of vmlMetaByCoord) {
          sheetDetails.set(coord, {
            isShow: meta.isShow,
            width: meta.width,
            height: meta.height,
            ...(meta.anchor ? { anchor: meta.anchor } : {}),
          })
        }

        const commentPaths = sheetRels
          .filter((rel) => !rel.external && (
            /\/comments$/i.test(rel.type)
            || (!rel.type && /(?:^|\/)comments\d*\.xml$/i.test(rel.target))
          ))
          .map((rel) => resolveOpcPath(sheetPath, rel.target))

        if (commentPaths.length > 0) {
          const sheetComments: FortuneCommentEntry[] = []
          for (const commentPath of commentPaths) {
            try {
              const commentEntry = getZipEntry(zip, commentPath)
              if (!commentEntry) continue
              const commentXml = await commentEntry.async('string')
              for (const comment of parseCommentsXml(commentXml)) {
                const coord = `${comment.r}_${comment.c}`
                const vmlMeta = vmlMetaByCoord.get(coord)
                const detail: XlsxCommentDetail = {
                  isShow: vmlMeta?.isShow ?? false,
                  width: vmlMeta?.width ?? null,
                  height: vmlMeta?.height ?? null,
                  ...(comment.author ? { author: comment.author } : {}),
                  ...(vmlMeta?.anchor ? { anchor: vmlMeta.anchor } : {}),
                  ...(comment.richText ? { richText: comment.richText } : {}),
                }
                sheetDetails.set(coord, detail)
                sheetComments.push({
                  ...comment,
                  isShow: detail.isShow,
                  width: detail.width,
                  height: detail.height,
                  ...(detail.anchor ? { anchor: detail.anchor } : {}),
                })
              }
            } catch {
              // Swallow corrupt comment XML so workbook opening never crashes.
            }
          }
          if (sheetComments.length > 0) {
            fallbackCommentsBySheet.set(sheetIndex, sheetComments)
          }
        }

        if (sheetDetails.size > 0) {
          commentDetailsBySheet.set(sheetIndex, sheetDetails)
        }
      } catch {
        // Swallow per-sheet relationship errors and continue with other sheets.
      }
    }
  } catch {
    return {
      fallbackCommentsBySheet: new Map(),
      visibleCommentsBySheet: new Map(),
      commentDetailsBySheet: new Map(),
    }
  }

  return { fallbackCommentsBySheet, visibleCommentsBySheet, commentDetailsBySheet }
}

/** Extract a Fortune `ps` comment descriptor for a single cell (single-pass import). */
export function extractFortuneCellComment(
  cell: ExcelCell,
  isShowOrDetail: boolean | XlsxCommentDetail = false,
): FortuneCommentBox | undefined {
  const rawNote = (cell as { note?: unknown }).note
  const value = noteText(rawNote)
  if (!value) return undefined
  const detail = typeof isShowOrDetail === 'object' && isShowOrDetail !== null
    ? isShowOrDetail
    : undefined
  const isShow = detail ? Boolean(detail.isShow) : Boolean(isShowOrDetail)
  const width = typeof detail?.width === 'number' && Number.isFinite(detail.width) && detail.width > 0
    ? detail.width
    : null
  const height = typeof detail?.height === 'number' && Number.isFinite(detail.height) && detail.height > 0
    ? detail.height
    : null
  const richText = extractNoteRichText(rawNote)
    ?? (detail?.richText && detail.richText.length > 0 && richTextToPlainText(detail.richText) === value
      ? detail.richText
      : undefined)
  return {
    left: null,
    top: null,
    width,
    height,
    value,
    isShow,
    ...(detail?.author ? { author: detail.author } : {}),
    ...(detail?.anchor ? { anchor: detail.anchor } : {}),
    ...(richText ? { richText } : {}),
  }
}

/** Attach collected comments to celldata entries (or add blank entries) without overwriting existing notes. */
export function applyCommentsToCelldata(
  celldata: NonNullable<Sheet['celldata']>,
  comments: FortuneCommentEntry[],
): void {
  if (comments.length === 0) return
  const indexByCoord = new Map<string, number>()
  for (let i = 0; i < celldata.length; i += 1) {
    indexByCoord.set(`${celldata[i].r}_${celldata[i].c}`, i)
  }
  for (const comment of comments) {
    const key = `${comment.r}_${comment.c}`
    const index = indexByCoord.get(key)
    if (index !== undefined && celldata[index].v?.ps) {
      const existingPs = celldata[index].v.ps as FortuneCommentBox
      const nextAuthor = !existingPs.author && comment.author ? comment.author : undefined
      const nextRichText = (!existingPs.richText || existingPs.richText.length === 0)
        && comment.richText
        && comment.richText.length > 0
        && richTextToPlainText(comment.richText) === existingPs.value
        ? comment.richText
        : undefined
      if (nextAuthor || nextRichText) {
        const mergedPs: FortuneCommentBox = {
          ...existingPs,
          ...(nextAuthor ? { author: nextAuthor } : {}),
          ...(nextRichText ? { richText: nextRichText } : {}),
        }
        celldata[index] = { ...celldata[index], v: { ...celldata[index].v, ps: mergedPs } }
      }
      continue
    }
    const width = typeof comment.width === 'number' && Number.isFinite(comment.width) && comment.width > 0
      ? comment.width
      : null
    const height = typeof comment.height === 'number' && Number.isFinite(comment.height) && comment.height > 0
      ? comment.height
      : null
    const ps: FortuneCommentBox = {
      left: null,
      top: null,
      width,
      height,
      value: comment.value,
      isShow: Boolean(comment.isShow),
      ...(comment.author ? { author: comment.author } : {}),
      ...(comment.anchor ? { anchor: comment.anchor } : {}),
      ...(comment.richText ? { richText: comment.richText } : {}),
    }
    if (index !== undefined && celldata[index].v) {
      celldata[index] = { ...celldata[index], v: { ...celldata[index].v, ps } }
    } else if (index !== undefined) {
      celldata[index] = { ...celldata[index], v: { ps } }
    } else {
      indexByCoord.set(key, celldata.length)
      celldata.push({ r: comment.r, c: comment.c, v: { ps } })
    }
  }
}

/** F2 export: a Fortune `ps` descriptor becomes an ExcelJS cell note. Returns true if a note was written. */
export function applyFortuneCellComment(excelCell: ExcelCell, cell: Cell | null | undefined): boolean {
  const ps = cell?.ps as FortuneCommentBox | undefined
  const value = ps?.value
  if (typeof value === 'string' && value.trim()) {
    if (
      Array.isArray(ps?.richText)
      && ps.richText.length > 0
      && richTextToPlainText(ps.richText) === value
    ) {
      excelCell.note = { texts: ps.richText }
    } else {
      excelCell.note = value
    }
    return true
  }
  return false
}

/** Extract comment export patch metadata (visibility, author, box geometry) from a Fortune cell. */
export function extractFortuneCommentExportPatch(
  cell: Cell | null | undefined,
): XlsxCommentExportPatch | undefined {
  const ps = cell?.ps as FortuneCommentBox | undefined
  if (!ps) return undefined
  const isShow = ps.isShow === true
  const author = typeof ps.author === 'string' && ps.author.trim() ? ps.author.trim() : undefined
  const width = typeof ps.width === 'number' && Number.isFinite(ps.width) && ps.width > 0
    ? roundTwoDecimals(ps.width)
    : undefined
  const height = typeof ps.height === 'number' && Number.isFinite(ps.height) && ps.height > 0
    ? roundTwoDecimals(ps.height)
    : undefined
  const anchor = typeof ps.anchor === 'string'
    ? parseVmlAnchor(ps.anchor)?.normalized
    : undefined
  if (!isShow && !author && width === undefined && height === undefined && !anchor) {
    return undefined
  }
  return {
    ...(isShow ? { isShow: true } : {}),
    ...(author ? { author } : {}),
    ...(width !== undefined ? { width } : {}),
    ...(height !== undefined ? { height } : {}),
    ...(anchor ? { anchor } : {}),
  }
}

function upsertVmlStyleProp(rawStyle: string, prop: string, value: string): string {
  const existingPattern = new RegExp(`(^|;)(\\s*${prop}\\s*:\\s*)[^;]+`, 'i')
  if (existingPattern.test(rawStyle)) {
    return rawStyle.replace(existingPattern, `$1$2${value}`)
  }
  const trimmed = rawStyle.replace(/;\s*$/, '')
  return trimmed ? `${trimmed};${prop}:${value}` : `${prop}:${value}`
}

function patchVmlShapeStyle(shapeAttrs: string, updates: Array<[string, string]>): string {
  if (updates.length === 0) return shapeAttrs
  const styleAttrPattern = /(\sstyle\s*=\s*)(?:"([^"]*)"|'([^']*)')/i
  if (styleAttrPattern.test(shapeAttrs)) {
    return shapeAttrs.replace(styleAttrPattern, (_full, prefix: string, dq?: string, sq?: string) => {
      const quote = dq !== undefined ? '"' : '\''
      let nextStyle = dq ?? sq ?? ''
      for (const [prop, val] of updates) {
        nextStyle = upsertVmlStyleProp(nextStyle, prop, val)
      }
      return `${prefix}${quote}${nextStyle}${quote}`
    })
  }
  const styleText = updates.map(([prop, val]) => `${prop}:${val}`).join(';')
  return `${shapeAttrs} style="${styleText}"`
}

function buildVmlAnchorFromSize(
  r: number,
  c: number,
  widthPx: number | null | undefined,
  heightPx: number | null | undefined,
): string {
  const fromCol = Math.min(EXCEL_MAX_COLUMN, c + 1)
  const fromColOff = 15
  const fromRow = Math.max(0, r - 1)
  const fromRowOff = 10
  const w = Math.max(1, Math.round(widthPx ?? DEFAULT_VML_COMMENT_WIDTH_PX))
  const h = Math.max(1, Math.round(heightPx ?? DEFAULT_VML_COMMENT_HEIGHT_PX))
  const totalX = fromColOff + w
  const toCol = Math.min(EXCEL_MAX_COLUMN, fromCol + Math.floor(totalX / DEFAULT_VML_COL_PX))
  const toColOff = totalX % DEFAULT_VML_COL_PX
  const totalY = fromRowOff + h
  const toRow = Math.min(EXCEL_MAX_ROW, fromRow + Math.floor(totalY / DEFAULT_VML_ROW_PX))
  const toRowOff = totalY % DEFAULT_VML_ROW_PX
  return `${fromCol}, ${fromColOff}, ${fromRow}, ${fromRowOff}, ${toCol}, ${toColOff}, ${toRow}, ${toRowOff}`
}

function patchVmlCommentShapes(
  vmlXml: string,
  patchesByCoord: Map<string, XlsxCommentExportPatch>,
): { xml: string; modified: boolean } {
  let modified = false
  const shapePattern = /(<(?:[A-Za-z_][\w.-]*:)?shape\b)([^>]*)(>)([\s\S]*?)(<\/(?:[A-Za-z_][\w.-]*:)?shape>)/gi
  const patched = vmlXml.replace(
    shapePattern,
    (full, openPrefix: string, shapeAttrs: string, openSuffix: string, shapeBody: string, closeTag: string) => {
      const clientDataPattern = /(<(?:[A-Za-z_][\w.-]*:)?ClientData\b([^>]*)>)([\s\S]*?)(<\/(?:[A-Za-z_][\w.-]*:)?ClientData>)/i
      const clientDataMatch = clientDataPattern.exec(shapeBody)
      if (!clientDataMatch) return full
      const objectType = extractAttr(clientDataMatch[2] ?? '', ATTR_OBJECT_TYPE_PATTERN)
      if (objectType?.toLowerCase() !== 'note') return full

      const clientDataBody = clientDataMatch[3] ?? ''
      const rowMatch = /<(?:[A-Za-z_][\w.-]*:)?Row\b[^>]*>\s*(\d+)\s*<\/(?:[A-Za-z_][\w.-]*:)?Row>/i.exec(clientDataBody)
      const colMatch = /<(?:[A-Za-z_][\w.-]*:)?Column\b[^>]*>\s*(\d+)\s*<\/(?:[A-Za-z_][\w.-]*:)?Column>/i.exec(clientDataBody)
      if (!rowMatch || !colMatch) return full
      const r = Number.parseInt(rowMatch[1], 10)
      const c = Number.parseInt(colMatch[1], 10)
      const patch = patchesByCoord.get(`${r}_${c}`)
      if (!patch) return full

      const hasWidth = typeof patch.width === 'number' && Number.isFinite(patch.width) && patch.width > 0
      const hasHeight = typeof patch.height === 'number' && Number.isFinite(patch.height) && patch.height > 0
      const validAnchor = patch.anchor ? parseVmlAnchor(patch.anchor)?.normalized : undefined
      if (!patch.isShow && !hasWidth && !hasHeight && !validAnchor) return full

      const styleUpdates: Array<[string, string]> = []
      if (patch.isShow) {
        styleUpdates.push(['visibility', 'visible'])
      }
      if (hasWidth) {
        styleUpdates.push(['width', `${roundTwoDecimals(patch.width! / POINT_TO_PIXEL)}pt`])
      }
      if (hasHeight) {
        styleUpdates.push(['height', `${roundTwoDecimals(patch.height! / POINT_TO_PIXEL)}pt`])
      }
      const nextAttrs = patchVmlShapeStyle(shapeAttrs, styleUpdates)

      const nextAnchor = validAnchor
        ?? ((hasWidth || hasHeight) ? buildVmlAnchorFromSize(r, c, patch.width, patch.height) : undefined)

      const nextBody = shapeBody.replace(
        clientDataPattern,
        (_cdFull, cdOpen: string, _cdAttrs: string, cdInner: string, cdClose: string) => {
          let inner = cdInner
          if (nextAnchor) {
            const anchorTagPattern = /<(?:[A-Za-z_][\w.-]*:)?Anchor\b[^>]*>[\s\S]*?<\/(?:[A-Za-z_][\w.-]*:)?Anchor>/i
            if (anchorTagPattern.test(inner)) {
              inner = inner.replace(anchorTagPattern, `<x:Anchor>${nextAnchor}</x:Anchor>`)
            } else {
              inner = `<x:Anchor>${nextAnchor}</x:Anchor>${inner}`
            }
          }
          if (patch.isShow) {
            if (!/<(?:[A-Za-z_][\w.-]*:)?Visible\b[^>]*\/>/i.test(inner)) {
              const visiblePairPattern = /<(?:[A-Za-z_][\w.-]*:)?Visible\b[^>]*>[\s\S]*?<\/(?:[A-Za-z_][\w.-]*:)?Visible>/i
              if (visiblePairPattern.test(inner)) {
                inner = inner.replace(visiblePairPattern, '<x:Visible/>')
              } else {
                inner = `${inner}<x:Visible/>`
              }
            }
          }
          return `${cdOpen}${inner}${cdClose}`
        },
      )
      modified = true
      return `${openPrefix}${nextAttrs}${openSuffix}${nextBody}${closeTag}`
    },
  )
  return { xml: patched, modified }
}

function patchCommentsXmlAuthors(
  commentsXml: string,
  patchesByCoord: Map<string, XlsxCommentExportPatch>,
): { xml: string; modified: boolean } {
  const existingAuthors = parseCommentAuthors(commentsXml)
  const fallbackAuthor = existingAuthors[0]?.trim() || 'Author'
  const authors: string[] = []
  const authorIndexByName = new Map<string, number>()
  const internAuthor = (name: string): number => {
    const existing = authorIndexByName.get(name)
    if (existing !== undefined) return existing
    const idx = authors.length
    authors.push(name)
    authorIndexByName.set(name, idx)
    return idx
  }

  let hasCustomAuthor = false
  const commentOpenPattern = /(<(?:[A-Za-z_][\w.-]*:)?comment\b)([^>]*?)(\/?>)/gi
  const updatedComments = commentsXml.replace(
    commentOpenPattern,
    (_full, prefix: string, attrs: string, suffix: string) => {
      const ref = extractAttr(attrs, ATTR_REF_PATTERN)
      let desiredAuthor = fallbackAuthor
      if (ref) {
        const parsed = parseCellAddress(ref)
        if (parsed && parsed.r1 === parsed.r2 && parsed.c1 === parsed.c2) {
          const patch = patchesByCoord.get(`${parsed.r1}_${parsed.c1}`)
          if (patch?.author) {
            desiredAuthor = patch.author
            hasCustomAuthor = true
          }
        }
      }
      const authorId = internAuthor(desiredAuthor)
      const nextAttrs = ATTR_AUTHOR_ID_PATTERN.test(attrs)
        ? attrs.replace(/(\sauthorId\s*=\s*)(?:"[^"]*"|'[^']*')/i, `$1"${authorId}"`)
        : `${attrs} authorId="${authorId}"`
      return `${prefix}${nextAttrs}${suffix}`
    },
  )

  if (!hasCustomAuthor || authors.length === 0) {
    return { xml: commentsXml, modified: false }
  }

  const authorsXml = `<authors>${authors.map((name) => `<author>${escapeXmlText(name)}</author>`).join('')}</authors>`
  const authorsBlockPattern = /<(?:[A-Za-z_][\w.-]*:)?authors\b[^>]*>[\s\S]*?<\/(?:[A-Za-z_][\w.-]*:)?authors>|<(?:[A-Za-z_][\w.-]*:)?authors\b[^>]*\/>/i
  const patchedXml = authorsBlockPattern.test(updatedComments)
    ? updatedComments.replace(authorsBlockPattern, () => authorsXml)
    : updatedComments.replace(
      /(<(?:[A-Za-z_][\w.-]*:)?commentList\b)/i,
      (_m, tag: string) => `${authorsXml}${tag}`,
    )

  return { xml: patchedXml, modified: patchedXml !== commentsXml }
}

type WritableZip = ZipLike & {
  file(path: string, data: string): unknown
}

export function hasPendingCommentPatches(
  commentPatchesBySheetId: Map<number, Map<string, XlsxCommentExportPatch>>,
): boolean {
  for (const patchesByCoord of commentPatchesBySheetId.values()) {
    for (const patch of patchesByCoord.values()) {
      if (patch.isShow || patch.width != null || patch.height != null || patch.anchor || patch.author) {
        return true
      }
    }
  }
  return false
}

export async function applyCommentPatchesToZip(
  zip: WritableZip,
  commentPatchesBySheetId: Map<number, Map<string, XlsxCommentExportPatch>>,
): Promise<boolean> {
  let modified = false

  for (const [worksheetId, patchesByCoord] of commentPatchesBySheetId) {
    if (patchesByCoord.size === 0) continue

    let needsVmlPatch = false
    let needsAuthorPatch = false
    for (const patch of patchesByCoord.values()) {
      if (patch.isShow || patch.width != null || patch.height != null || patch.anchor) {
        needsVmlPatch = true
      }
      if (patch.author) {
        needsAuthorPatch = true
      }
    }
    if (!needsVmlPatch && !needsAuthorPatch) continue

    const sheetPath = `xl/worksheets/sheet${worksheetId}.xml`
    const vmlPaths: string[] = []
    const commentPaths: string[] = []
    const relsEntry = getZipEntry(zip, toRelsPath(sheetPath))
    if (relsEntry) {
      const relsXml = await relsEntry.async('string')
      for (const rel of parseRelationshipsXml(relsXml)) {
        if (rel.external) continue
        if (/\/vmlDrawing$/i.test(rel.type) || (!rel.type && /(?:^|\/)vmlDrawing\d*\.vml$/i.test(rel.target))) {
          vmlPaths.push(resolveOpcPath(sheetPath, rel.target))
        } else if (/\/comments$/i.test(rel.type) || (!rel.type && /(?:^|\/)comments\d*\.xml$/i.test(rel.target))) {
          commentPaths.push(resolveOpcPath(sheetPath, rel.target))
        }
      }
    }
    if (vmlPaths.length === 0) {
      vmlPaths.push(`xl/drawings/vmlDrawing${worksheetId}.vml`)
    }
    if (commentPaths.length === 0) {
      commentPaths.push(`xl/comments${worksheetId}.xml`)
    }

    if (needsVmlPatch) {
      for (const vmlPath of vmlPaths) {
        const vmlFile = getZipEntry(zip, vmlPath)
        if (!vmlFile) continue
        const vmlXml = await vmlFile.async('string')
        const patched = patchVmlCommentShapes(vmlXml, patchesByCoord)
        if (patched.modified) {
          zip.file(vmlPath, patched.xml)
          modified = true
        }
      }
    }

    if (needsAuthorPatch) {
      for (const commentPath of commentPaths) {
        const commentFile = getZipEntry(zip, commentPath)
        if (!commentFile) continue
        const commentsXml = await commentFile.async('string')
        const patched = patchCommentsXmlAuthors(commentsXml, patchesByCoord)
        if (patched.modified) {
          zip.file(commentPath, patched.xml)
          modified = true
        }
      }
    }
  }

  return modified
}

/**
 * ExcelJS 4.4.0 hardcodes `<author>Author</author>`, `visibility:hidden`, and
 * default VML geometry in exported comment/VML parts. Patch exported comment
 * XML and VML shapes to preserve authors, pinned visibility, and custom box
 * dimensions/anchors.
 */
export async function patchCommentsInXlsxBuffer(
  commentPatchesBySheetId: Map<number, Map<string, XlsxCommentExportPatch>>,
  buffer: ArrayBuffer,
): Promise<ArrayBuffer> {
  if (!hasPendingCommentPatches(commentPatchesBySheetId)) return buffer

  const { default: JSZip } = await import('jszip')
  const zip = await JSZip.loadAsync(buffer)
  const modified = await applyCommentPatchesToZip(
    zip as unknown as WritableZip,
    commentPatchesBySheetId,
  )

  if (!modified) return buffer
  return zip.generateAsync({ type: 'arraybuffer', compression: 'DEFLATE' })
}

/**
 * Backward-compatible helper that patches pinned comment visibility in VML.
 */
export async function patchVisibleCommentsInXlsxBuffer(
  visibleCommentsBySheetId: Map<number, Set<string>>,
  buffer: ArrayBuffer,
): Promise<ArrayBuffer> {
  if (visibleCommentsBySheetId.size === 0) return buffer
  const patchesBySheetId = new Map<number, Map<string, XlsxCommentExportPatch>>()
  for (const [worksheetId, coords] of visibleCommentsBySheetId) {
    if (coords.size === 0) continue
    const sheetPatches = new Map<string, XlsxCommentExportPatch>()
    for (const coord of coords) {
      sheetPatches.set(coord, { isShow: true })
    }
    patchesBySheetId.set(worksheetId, sheetPatches)
  }
  return patchCommentsInXlsxBuffer(patchesBySheetId, buffer)
}
