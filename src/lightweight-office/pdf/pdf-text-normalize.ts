/**
 * Normalization helpers for PDF text extraction, font matching, and toolbar display.
 */

// Kangxi Radicals (U+2F00..U+2FDF) and CJK Compatibility Ideographs (U+F900..U+FAFF,
// U+2F800..U+2FA1F) commonly emitted by macOS/PowerPoint/WPS PDF ToUnicode CMaps.
const PDF_COMPAT_CJK_RE = /[\u2F00-\u2FDF\uF900-\uFAFF\u{2F800}-\u{2FA1F}]/gu

export function normalizePdfUnicodeText(text: string): string {
  if (!text) return text
  return text.replace(PDF_COMPAT_CJK_RE, (ch) => ch.normalize('NFKC'))
}

/**
 * Format raw PDF point sizes (e.g. 16.00935173034668) into clean toolbar labels
 * without losing half-point sizes like 10.5 or 7.5.
 */
export function formatPdfFontSizeLabel(size: number): string {
  if (!Number.isFinite(size) || size <= 0) return '12'
  const nearestHalf = Math.round(size * 2) / 2
  if (Math.abs(size - nearestHalf) <= 0.08) {
    return Number.isInteger(nearestHalf) ? String(nearestHalf) : nearestHalf.toFixed(1)
  }
  const oneDecimal = Math.round(size * 10) / 10
  return Number.isInteger(oneDecimal) ? String(oneDecimal) : oneDecimal.toFixed(1)
}

export interface ParsedPdfFontName {
  canonicalKey: string
  aliases: string[]
  weightHint?: number
  italicHint?: boolean
  monoHint: boolean
}

const PDF_FONT_ALIAS_MAP: Record<string, string[]> = {
  dengxian: ['dengxian', '等线'],
  microsoftyahei: ['microsoftyahei', '微软雅黑'],
  microsoftyaheiui: ['microsoftyaheiui', '微软雅黑ui'],
  simsun: ['simsun', '宋体'],
  nsimsun: ['nsimsun', '新宋体'],
  simhei: ['simhei', '黑体'],
  kaiti: ['kaiti', '楷体'],
  fangsong: ['fangsong', '仿宋'],
  stsong: ['stsong', '华文宋体', 'simsun', '宋体'],
  stxihei: ['stxihei', '华文细黑', 'dengxian', '等线'],
  stheiti: ['stheiti', '华文黑体', 'simhei', '黑体'],
  stkaiti: ['stkaiti', '华文楷体', 'kaiti', '楷体'],
  couriernew: ['couriernew', 'consolas'],
  courier: ['couriernew', 'consolas'],
  timesnewroman: ['timesnewroman'],
  arial: ['arial'],
  calibri: ['calibri'],
}

export function normalizeFontMatchKey(name: string): string {
  return name.trim().replace(/["']/g, '').toLowerCase().replace(/[\s_-]+/g, '')
}

const PDF_FONT_STYLE_TOKEN_PATTERN =
  '(?:ExtraBold|UltraBold|SemiBold|DemiBold|ExtraLight|UltraLight|Bold|Italic|Oblique|Regular|Light|Medium|Thin|Black|Heavy|Roman|Normal)'
const PDF_FONT_CID_SUFFIX_RE = /[-_](?:Identity-[HV]|Uni(?:GB|CNS|JIS|KS)-[^,\s]+)$/i
const PDF_FONT_SUFFIX_RE = new RegExp(
  `(?:PS)?[-,]${PDF_FONT_STYLE_TOKEN_PATTERN}(?:[-,]?${PDF_FONT_STYLE_TOKEN_PATTERN})*(?:MT)?$`,
  'i',
)
const PDF_FONT_NO_DELIM_SUFFIX_RE = new RegExp(`(?:${PDF_FONT_STYLE_TOKEN_PATTERN})+$`, 'i')

export function parsePdfFontName(rawName: string | undefined): ParsedPdfFontName {
  if (!rawName) return { canonicalKey: '', aliases: [], monoHint: false }
  const stripped = rawName.replace(/^[A-Z]{6}\+/, '').trim()
  const lower = stripped.toLowerCase()
  const italicHint = /italic|oblique/.test(lower)
  let weightHint: number | undefined
  if (/extrabold|ultrabold|black|heavy/.test(lower)) weightHint = 800
  else if (/semibold|demibold/.test(lower)) weightHint = 600
  else if (/bold/.test(lower)) weightHint = 700
  else if (/medium/.test(lower)) weightHint = 500
  else if (/thin|extralight|ultralight/.test(lower)) weightHint = 200
  else if (/light/.test(lower)) weightHint = 300
  else if (/regular|roman|normal/.test(lower)) weightHint = 400

  const monoHint = /courier|consolas|mono|menlo|monaco|code|fixed/.test(lower)
  const base = stripped
    .replace(PDF_FONT_CID_SUFFIX_RE, '')
    .replace(PDF_FONT_SUFFIX_RE, '')
    .replace(/(?:PS)?MT$/i, '')
    .replace(/[-,\s]+$/g, '')
  const canonicalKey = normalizeFontMatchKey(base || stripped)
  const directAliases = PDF_FONT_ALIAS_MAP[canonicalKey]
  let aliases: string[]
  if (directAliases) {
    aliases = directAliases
  } else {
    const fallbackBase = base.replace(PDF_FONT_NO_DELIM_SUFFIX_RE, '').replace(/[-,\s]+$/g, '')
    const fallbackKey = fallbackBase ? normalizeFontMatchKey(fallbackBase) : ''
    const fallbackAliases = fallbackKey ? PDF_FONT_ALIAS_MAP[fallbackKey] : undefined
    aliases = fallbackAliases
      ? Array.from(new Set([canonicalKey, ...fallbackAliases]))
      : [canonicalKey]
  }
  return { canonicalKey, aliases, weightHint, italicHint, monoHint }
}
