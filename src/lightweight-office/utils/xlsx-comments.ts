import ExcelJS from 'exceljs'
import type { Cell as ExcelCell } from 'exceljs'
import type { Cell, Sheet } from '@fortune-sheet/core'
import { parseCellAddress, validCellCoord } from './xlsx-coordinates'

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

export type FortuneCommentEntry = {
  r: number
  c: number
  value: string
  isShow?: boolean
  author?: string
  richText?: ExcelJS.RichText[]
}

type ExtendedFortuneComment = NonNullable<Cell['ps']> & {
  author?: string
  richText?: ExcelJS.RichText[]
}

type ExtendedExcelColor = Partial<ExcelJS.Color> & {
  tint?: number
  indexed?: number
}

function richTextToPlainText(runs: ExcelJS.RichText[]): string {
  return runs.map((run) => String(run?.text ?? '')).join('')
}

function cloneRichTextFont(font: unknown): Partial<ExcelJS.Font> | undefined {
  if (!font || typeof font !== 'object') return undefined
  const src = font as Partial<ExcelJS.Font> & { color?: ExtendedExcelColor }
  const out: Partial<ExcelJS.Font> = {}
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

function extractNoteRichText(note: unknown): ExcelJS.RichText[] | undefined {
  if (!note || typeof note !== 'object') return undefined
  const texts = (note as { texts?: unknown }).texts
  if (!Array.isArray(texts) || texts.length === 0) return undefined
  let hasFormattedRun = false
  const runs: ExcelJS.RichText[] = []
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

const ATTR_REL_ID_PATTERN = /(?:^|\s)(?:[A-Za-z_][\w.-]*:)?id\s*=\s*(?:"([^"]*)"|'([^']*)')/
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

function escapeXmlText(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;')
}

function extractAttr(attrs: string, pattern: RegExp): string | undefined {
  const match = pattern.exec(attrs)
  if (!match) return undefined
  return decodeXmlEntities(match[1] ?? match[2] ?? '')
}

function resolveOpcPath(baseFile: string, target: string): string {
  const normalizedTarget = target.trim().replace(/\\/g, '/')
  const rawSegments = normalizedTarget.startsWith('/')
    ? normalizedTarget.slice(1).split('/')
    : [...baseFile.replace(/\\/g, '/').split('/').slice(0, -1), ...normalizedTarget.split('/')]
  const resolved: string[] = []
  for (const segment of rawSegments) {
    if (!segment || segment === '.') continue
    if (segment === '..') {
      resolved.pop()
    } else {
      resolved.push(segment)
    }
  }
  return resolved.join('/')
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

function parseWorkbookSheetRelIds(workbookXml: string): string[] {
  const relIds: string[] = []
  const sheetPattern = /<(?:[A-Za-z_][\w.-]*:)?sheet\b([^>]*)\/?>/gi
  let match: RegExpExecArray | null
  while ((match = sheetPattern.exec(workbookXml)) !== null) {
    const relId = extractAttr(match[1] ?? '', ATTR_REL_ID_PATTERN)
    relIds.push(relId ?? '')
  }
  return relIds
}

function parseXmlBooleanFlag(attrs: string): boolean {
  const rawVal = extractAttr(attrs, ATTR_VAL_PATTERN)
  if (rawVal === undefined) return true
  const normalized = rawVal.trim().toLowerCase()
  return normalized !== '0' && normalized !== 'false'
}

function parseRunPropertiesXml(rPrBody: string): Partial<ExcelJS.Font> | undefined {
  const font: Partial<ExcelJS.Font> = {}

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

function parseAuthorsXml(xml: string): string[] {
  const authors: string[] = []
  const authorsBlockMatch = /<(?:[A-Za-z_][\w.-]*:)?authors\b[^>]*>([\s\S]*?)<\/(?:[A-Za-z_][\w.-]*:)?authors>/i.exec(xml)
  if (!authorsBlockMatch) return authors
  const authorsBody = authorsBlockMatch[1] ?? ''
  const authorPattern = /<(?:[A-Za-z_][\w.-]*:)?author\b[^>]*(?:\/>|>([\s\S]*?)<\/(?:[A-Za-z_][\w.-]*:)?author>)/gi
  let match: RegExpExecArray | null
  while ((match = authorPattern.exec(authorsBody)) !== null) {
    authors.push(decodeXmlEntities(match[1] ?? ''))
  }
  return authors
}

function extractCommentContentFromXml(commentBody: string): { value: string; richText?: ExcelJS.RichText[] } {
  const cleanedBody = commentBody
    .replace(/<(?:[A-Za-z_][\w.-]*:)?text\b[^>]*\/>/gi, '')
  const textMatch = /<(?:[A-Za-z_][\w.-]*:)?text\b[^>]*>([\s\S]*?)<\/(?:[A-Za-z_][\w.-]*:)?text>/i.exec(cleanedBody)
  if (!textMatch) return { value: '' }
  const textBody = textMatch[1]
    .replace(/<(?:[A-Za-z_][\w.-]*:)?rPh\b[^>]*>[\s\S]*?<\/(?:[A-Za-z_][\w.-]*:)?rPh>/gi, '')

  const rPattern = /<(?:[A-Za-z_][\w.-]*:)?r\b[^>]*>([\s\S]*?)<\/(?:[A-Za-z_][\w.-]*:)?r>/gi
  const runs: ExcelJS.RichText[] = []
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

function parseCommentsXml(xml: string): FortuneCommentEntry[] {
  const comments: FortuneCommentEntry[] = []
  const authors = parseAuthorsXml(xml)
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
    const authorId = authorIdRaw !== undefined ? Number.parseInt(authorIdRaw, 10) : -1
    const rawAuthor = Number.isInteger(authorId) && authorId >= 0 && authorId < authors.length
      ? authors[authorId]
      : undefined
    const author = rawAuthor && rawAuthor.trim().length > 0 ? rawAuthor : undefined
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

function parseVmlVisibleComments(vmlXml: string): Set<string> {
  const visible = new Set<string>()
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
        const styleAttr = extractAttr(shapeAttrs, ATTR_STYLE_PATTERN) ?? ''
        const cssVisMatch = /(?:^|;)\s*visibility\s*:\s*([^;\s]+)/i.exec(styleAttr)
        if (cssVisMatch && cssVisMatch[1].toLowerCase() === 'visible') {
          isVisible = true
        }
      }
    }

    if (isVisible) {
      visible.add(`${r}_${c}`)
    }
  }
  return visible
}

function isNonWorksheetRelationship(target: string, type: string): boolean {
  if (type) {
    return /\/(?:chartsheet|dialogsheet|xl?macrosheet)$/i.test(type)
  }
  return /^xl\/(?:chartsheets|dialogsheets|macrosheets)\//i.test(target)
}

/**
 * Extract fallback comments (for blank cells omitted from `<sheetData>`) and
 * VML comment visibility metadata in a single ZIP pass.
 * Fast-paths out before loading JSZip when the archive has no comment parts.
 */
export async function extractXlsxCommentMetadata(
  buffer: ArrayBuffer,
): Promise<XlsxCommentMetadata> {
  const fallbackCommentsBySheet = new Map<number, FortuneCommentEntry[]>()
  const visibleCommentsBySheet = new Map<number, Set<string>>()
  if (!hasCommentsMarker(buffer)) {
    return { fallbackCommentsBySheet, visibleCommentsBySheet }
  }

  try {
    const { default: JSZip } = await import('jszip')
    const zip = await JSZip.loadAsync(buffer) as unknown as ZipLike
    const workbookEntry = getZipEntry(zip, 'xl/workbook.xml')
    const workbookRelsEntry = getZipEntry(zip, 'xl/_rels/workbook.xml.rels')
    if (!workbookEntry || !workbookRelsEntry) {
      return { fallbackCommentsBySheet, visibleCommentsBySheet }
    }

    const [workbookXml, workbookRelsXml] = await Promise.all([
      workbookEntry.async('string'),
      workbookRelsEntry.async('string'),
    ])
    const sheetRelIds = parseWorkbookSheetRelIds(workbookXml)
    const workbookRelById = new Map<string, { target: string; type: string }>()
    for (const rel of parseRelationshipsXml(workbookRelsXml)) {
      if (rel.external) continue
      workbookRelById.set(rel.id, {
        target: resolveOpcPath('xl/workbook.xml', rel.target),
        type: rel.type,
      })
    }

    let worksheetIndex = 0
    for (const relId of sheetRelIds) {
      if (!relId) continue
      const sheetRel = workbookRelById.get(relId)
      if (!sheetRel) continue
      if (isNonWorksheetRelationship(sheetRel.target, sheetRel.type)) continue
      const currentWorksheetIndex = worksheetIndex
      worksheetIndex += 1

      try {
        const sheetPath = sheetRel.target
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

        const visibleCoords = new Set<string>()
        for (const vmlPath of vmlPaths) {
          try {
            const vmlEntry = getZipEntry(zip, vmlPath)
            if (!vmlEntry) continue
            const vmlXml = await vmlEntry.async('string')
            for (const coord of parseVmlVisibleComments(vmlXml)) {
              visibleCoords.add(coord)
            }
          } catch {
            // Swallow corrupt VML XML so workbook opening never crashes.
          }
        }
        if (visibleCoords.size > 0) {
          visibleCommentsBySheet.set(currentWorksheetIndex, visibleCoords)
        }

        const commentPaths = sheetRels
          .filter((rel) => !rel.external && (
            /\/comments$/i.test(rel.type)
            || (!rel.type && /(?:^|\/)comments\d*\.xml$/i.test(rel.target))
          ))
          .map((rel) => resolveOpcPath(sheetPath, rel.target))
        if (commentPaths.length === 0) continue

        const sheetComments: FortuneCommentEntry[] = []
        for (const commentPath of commentPaths) {
          try {
            const commentEntry = getZipEntry(zip, commentPath)
            if (!commentEntry) continue
            const commentXml = await commentEntry.async('string')
            for (const comment of parseCommentsXml(commentXml)) {
              sheetComments.push({
                ...comment,
                isShow: visibleCoords.has(`${comment.r}_${comment.c}`),
              })
            }
          } catch {
            // Swallow corrupt comment XML so workbook opening never crashes.
          }
        }
        if (sheetComments.length > 0) {
          fallbackCommentsBySheet.set(currentWorksheetIndex, sheetComments)
        }
      } catch {
        // Swallow per-sheet relationship errors and continue with other sheets.
      }
    }
  } catch {
    return { fallbackCommentsBySheet: new Map(), visibleCommentsBySheet: new Map() }
  }

  return { fallbackCommentsBySheet, visibleCommentsBySheet }
}

/**
 * Fallback comment reader for blank cells omitted from `<sheetData>`.
 * Fast-paths out before loading JSZip when the archive has no comment parts.
 */
export async function extractFallbackXlsxComments(
  buffer: ArrayBuffer,
): Promise<Map<number, FortuneCommentEntry[]>> {
  const { fallbackCommentsBySheet } = await extractXlsxCommentMetadata(buffer)
  return fallbackCommentsBySheet
}

/** Extract a Fortune `ps` comment descriptor for a single cell (single-pass import). */
export function extractFortuneCellComment(
  cell: ExcelCell,
  isShow = false,
): Cell['ps'] | undefined {
  const rawNote = (cell as { note?: unknown }).note
  const value = noteText(rawNote)
  if (!value) return undefined
  const richText = extractNoteRichText(rawNote)
  const ps: ExtendedFortuneComment = {
    left: null,
    top: null,
    width: null,
    height: null,
    value,
    isShow,
    ...(richText ? { richText } : {}),
  }
  return ps
}

/** F2: collect notes/threads comments as Fortune `ps` descriptors. */
export function collectFortuneComments(
  worksheet: ExcelJS.Worksheet,
): FortuneCommentEntry[] {
  const comments: FortuneCommentEntry[] = []
  // The callback numeric params carry the coordinates; the typed Cell's
  // row/col fields are address strings (see exceljs Address).
  worksheet.eachRow({ includeEmpty: true }, (row, rowNumber) => {
    row.eachCell({ includeEmpty: true }, (cell, columnNumber) => {
      const value = noteText((cell as { note?: unknown }).note)
      if (value) comments.push({ r: rowNumber - 1, c: columnNumber - 1, value })
    })
  })
  return comments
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
      const existingPs = celldata[index].v.ps as ExtendedFortuneComment
      const nextAuthor = !existingPs.author && comment.author ? comment.author : undefined
      const nextRichText = (!existingPs.richText || existingPs.richText.length === 0)
        && comment.richText
        && comment.richText.length > 0
        && richTextToPlainText(comment.richText) === existingPs.value
        ? comment.richText
        : undefined
      if (nextAuthor || nextRichText) {
        const mergedPs: ExtendedFortuneComment = {
          ...existingPs,
          ...(nextAuthor ? { author: nextAuthor } : {}),
          ...(nextRichText ? { richText: nextRichText } : {}),
        }
        celldata[index] = { ...celldata[index], v: { ...celldata[index].v, ps: mergedPs } }
      }
      continue
    }
    // Geometry null: Fortune positions the comment box from the cell.
    const ps: ExtendedFortuneComment = {
      left: null,
      top: null,
      width: null,
      height: null,
      value: comment.value,
      isShow: Boolean(comment.isShow),
      ...(comment.author ? { author: comment.author } : {}),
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

const pendingCommentAuthorsBySheetId = new Map<number, Map<string, string>>()

/** F2 export: a Fortune `ps` descriptor becomes an ExcelJS cell note. Returns true if a note was written. */
export function applyFortuneCellComment(excelCell: ExcelCell, cell: Cell | null | undefined): boolean {
  const ps = cell?.ps as ExtendedFortuneComment | undefined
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
    const author = typeof ps?.author === 'string' && ps.author.trim().length > 0
      ? ps.author
      : undefined
    const worksheetId = excelCell.worksheet?.id
    const cellRef = typeof excelCell.address === 'string' ? excelCell.address.toUpperCase() : ''
    if (author && typeof worksheetId === 'number' && cellRef) {
      let authorsByRef = pendingCommentAuthorsBySheetId.get(worksheetId)
      if (!authorsByRef) {
        authorsByRef = new Map<string, string>()
        pendingCommentAuthorsBySheetId.set(worksheetId, authorsByRef)
      }
      authorsByRef.set(cellRef, author)
    }
    return true
  }
  return false
}

function setVmlStyleVisible(shapeAttrs: string): string {
  const styleAttrPattern = /(\sstyle\s*=\s*)(?:"([^"]*)"|'([^']*)')/i
  if (styleAttrPattern.test(shapeAttrs)) {
    return shapeAttrs.replace(styleAttrPattern, (_full, prefix: string, dq?: string, sq?: string) => {
      const quote = dq !== undefined ? '"' : '\''
      const rawStyle = dq ?? sq ?? ''
      const nextStyle = /(?:^|;)\s*visibility\s*:\s*[^;]+/i.test(rawStyle)
        ? rawStyle.replace(/(^|;)(\s*visibility\s*:\s*)[^;]+/i, '$1$2visible')
        : `${rawStyle.replace(/;\s*$/, '')};visibility:visible`
      return `${prefix}${quote}${nextStyle}${quote}`
    })
  }
  return `${shapeAttrs} style="visibility:visible"`
}

function patchVmlVisibleShapes(vmlXml: string, visibleCoords: Set<string>): { xml: string; modified: boolean } {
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
      if (!visibleCoords.has(`${r}_${c}`)) return full

      const nextAttrs = setVmlStyleVisible(shapeAttrs)
      const nextBody = shapeBody.replace(
        clientDataPattern,
        (_cdFull, cdOpen: string, _cdAttrs: string, cdInner: string, cdClose: string) => {
          if (/<(?:[A-Za-z_][\w.-]*:)?Visible\b[^>]*\/>/i.test(cdInner)) {
            return `${cdOpen}${cdInner}${cdClose}`
          }
          if (/<(?:[A-Za-z_][\w.-]*:)?Visible\b[^>]*>[\s\S]*?<\/(?:[A-Za-z_][\w.-]*:)?Visible>/i.test(cdInner)) {
            return `${cdOpen}${cdInner.replace(/<(?:[A-Za-z_][\w.-]*:)?Visible\b[^>]*>[\s\S]*?<\/(?:[A-Za-z_][\w.-]*:)?Visible>/i, '<x:Visible/>')}${cdClose}`
          }
          return `${cdOpen}${cdInner}<x:Visible/>${cdClose}`
        },
      )
      modified = true
      return `${openPrefix}${nextAttrs}${openSuffix}${nextBody}${closeTag}`
    },
  )
  return { xml: patched, modified }
}

function setCommentAuthorIdAttr(commentAttrs: string, authorId: number): string {
  const authorIdAttrPattern = /(\sauthorId\s*=\s*)(?:"[^"]*"|'[^']*')/i
  if (authorIdAttrPattern.test(commentAttrs)) {
    return commentAttrs.replace(authorIdAttrPattern, `$1"${authorId}"`)
  }
  return `${commentAttrs} authorId="${authorId}"`
}

function patchCommentAuthorsXml(
  commentXml: string,
  authorsByRef: Map<string, string>,
): { xml: string; modified: boolean } {
  if (authorsByRef.size === 0) return { xml: commentXml, modified: false }

  const existingAuthors = parseAuthorsXml(commentXml)
  const nextAuthors: string[] = []
  const authorIndexByName = new Map<string, number>()
  const getOrAddAuthorId = (name: string): number => {
    const existing = authorIndexByName.get(name)
    if (existing !== undefined) return existing
    const id = nextAuthors.length
    nextAuthors.push(name)
    authorIndexByName.set(name, id)
    return id
  }

  let anyAuthorIdChanged = false
  const commentOpenPattern = /(<(?:[A-Za-z_][\w.-]*:)?comment\b)([^>]*?)(\/?>)/gi
  const patchedComments = commentXml.replace(
    commentOpenPattern,
    (full, openPrefix: string, attrs: string, closeSuffix: string) => {
      const ref = extractAttr(attrs, ATTR_REF_PATTERN)
      if (!ref) return full
      const existingAuthorIdRaw = extractAttr(attrs, ATTR_AUTHOR_ID_PATTERN)
      const existingAuthorId = existingAuthorIdRaw !== undefined ? Number.parseInt(existingAuthorIdRaw, 10) : 0
      const fallbackAuthor = Number.isInteger(existingAuthorId) && existingAuthorId >= 0 && existingAuthorId < existingAuthors.length
        ? existingAuthors[existingAuthorId]
        : 'Author'
      const desiredAuthor = authorsByRef.get(ref.toUpperCase()) ?? fallbackAuthor
      const nextAuthorId = getOrAddAuthorId(desiredAuthor)
      if (nextAuthorId !== existingAuthorId || existingAuthorIdRaw === undefined) {
        anyAuthorIdChanged = true
        return `${openPrefix}${setCommentAuthorIdAttr(attrs, nextAuthorId)}${closeSuffix}`
      }
      return full
    },
  )

  const authorsListChanged = nextAuthors.length > 0 && (
    nextAuthors.length !== existingAuthors.length
    || nextAuthors.some((name, idx) => name !== existingAuthors[idx])
  )
  if (!authorsListChanged && !anyAuthorIdChanged) {
    return { xml: commentXml, modified: false }
  }

  const authorsInner = nextAuthors.map((name) => `<author>${escapeXmlText(name)}</author>`).join('')
  const authorsBlockPattern = /<(?:[A-Za-z_][\w.-]*:)?authors\b[^>]*(?:\/>|>[\s\S]*?<\/(?:[A-Za-z_][\w.-]*:)?authors>)/i
  const patchedXml = authorsBlockPattern.test(patchedComments)
    ? patchedComments.replace(authorsBlockPattern, `<authors>${authorsInner}</authors>`)
    : patchedComments
  return { xml: patchedXml, modified: patchedXml !== commentXml }
}

/**
 * ExcelJS 4.4.0 hardcodes `visibility:hidden` and omits `<x:Visible/>` in
 * `xl/drawings/vmlDrawing*.vml`, and hardcodes `<author>Author</author>` in
 * `xl/comments*.xml`. Patch exported VML shapes and comment authors in one
 * JSZip pass while keeping the fast path when no patch is needed.
 */
export async function patchVisibleCommentsInXlsxBuffer(
  visibleCommentsBySheetId: Map<number, Set<string>>,
  buffer: ArrayBuffer,
): Promise<ArrayBuffer> {
  const pendingAuthorsBySheetId = new Map(pendingCommentAuthorsBySheetId)
  pendingCommentAuthorsBySheetId.clear()

  try {
    const hasVisibilityPatches = Array.from(visibleCommentsBySheetId.values()).some((coords) => coords.size > 0)
    const hasAuthorPatches = Array.from(pendingAuthorsBySheetId.values()).some((authorsByRef) =>
      Array.from(authorsByRef.values()).some((author) => author !== 'Author'),
    )
    if (!hasVisibilityPatches && !hasAuthorPatches) return buffer

    const { default: JSZip } = await import('jszip')
    const zip = await JSZip.loadAsync(buffer)
    const zipLike = zip as unknown as ZipLike
    let modified = false

    const sheetIds = new Set<number>([
      ...visibleCommentsBySheetId.keys(),
      ...pendingAuthorsBySheetId.keys(),
    ])

    for (const worksheetId of sheetIds) {
      const visibleCoords = visibleCommentsBySheetId.get(worksheetId)
      const authorsByRef = pendingAuthorsBySheetId.get(worksheetId)
      const needsVml = Boolean(visibleCoords && visibleCoords.size > 0)
      const needsAuthors = Boolean(
        authorsByRef && Array.from(authorsByRef.values()).some((author) => author !== 'Author'),
      )
      if (!needsVml && !needsAuthors) continue

      const sheetPath = `xl/worksheets/sheet${worksheetId}.xml`
      const vmlPaths: string[] = []
      const commentPaths: string[] = []
      const relsEntry = getZipEntry(zipLike, toRelsPath(sheetPath))
      if (relsEntry) {
        const relsXml = await relsEntry.async('string')
        for (const rel of parseRelationshipsXml(relsXml)) {
          if (rel.external) continue
          if (
            /\/vmlDrawing$/i.test(rel.type)
            || (!rel.type && /(?:^|\/)vmlDrawing\d*\.vml$/i.test(rel.target))
          ) {
            vmlPaths.push(resolveOpcPath(sheetPath, rel.target))
          } else if (
            /\/comments$/i.test(rel.type)
            || (!rel.type && /(?:^|\/)comments\d*\.xml$/i.test(rel.target))
          ) {
            commentPaths.push(resolveOpcPath(sheetPath, rel.target))
          }
        }
      }

      if (needsVml && visibleCoords) {
        if (vmlPaths.length === 0) {
          vmlPaths.push(`xl/drawings/vmlDrawing${worksheetId}.vml`)
        }
        for (const vmlPath of vmlPaths) {
          const vmlFile = zip.file(vmlPath)
          if (!vmlFile) continue
          const vmlXml = await vmlFile.async('string')
          const patched = patchVmlVisibleShapes(vmlXml, visibleCoords)
          if (patched.modified) {
            zip.file(vmlPath, patched.xml)
            modified = true
          }
        }
      }

      if (needsAuthors && authorsByRef) {
        if (commentPaths.length === 0) {
          commentPaths.push(`xl/comments${worksheetId}.xml`)
        }
        for (const commentPath of commentPaths) {
          const commentFile = zip.file(commentPath)
          if (!commentFile) continue
          const commentXml = await commentFile.async('string')
          const patched = patchCommentAuthorsXml(commentXml, authorsByRef)
          if (patched.modified) {
            zip.file(commentPath, patched.xml)
            modified = true
          }
        }
      }
    }

    if (!modified) return buffer
    return zip.generateAsync({ type: 'arraybuffer', compression: 'DEFLATE' })
  } finally {
    pendingCommentAuthorsBySheetId.clear()
  }
}
