import type { Alignment as ExcelAlignment, Cell as ExcelCell, Color as ExcelColor, FillPattern as ExcelFillPattern, Font as ExcelFont, Protection as ExcelProtection, RichText as ExcelRichText, Style as ExcelStyle } from 'exceljs'
import { locale } from '@fortune-sheet/core'
import type { Cell, Context } from '@fortune-sheet/core'
import { DEFAULT_SPREADSHEET_FONT, DEFAULT_SPREADSHEET_FONT_SIZE } from './xlsx-defaults'

export { DEFAULT_SPREADSHEET_FONT, DEFAULT_SPREADSHEET_FONT_SIZE }

export type ExtendedExcelColor = Partial<ExcelColor> & {
  auto?: boolean
  indexed?: number
  tint?: number
}

const DEFAULT_THEME_COLORS = [
  'FFFFFF', '000000', 'EEECE1', '1F497D', '4F81BD', 'C0504D',
  '9BBB59', '8064A2', '4BACC6', 'F79646', '0000FF', '800080',
]

// Standard 64-entry OOXML indexed color palette (ECMA-376 Part 1, §18.8.27).
// Indices 64 and 65 are system foreground/background colors and remain implicit.
const INDEXED_COLORS = [
  '000000', 'FFFFFF', 'FF0000', '00FF00', '0000FF', 'FFFF00', 'FF00FF', '00FFFF',
  '000000', 'FFFFFF', 'FF0000', '00FF00', '0000FF', 'FFFF00', 'FF00FF', '00FFFF',
  '800000', '008000', '000080', '808000', '800080', '008080', 'C0C0C0', '808080',
  '9999FF', '993366', 'FFFFCC', 'CCFFFF', '660066', 'FF8080', '0066CC', 'CCCCFF',
  '000080', 'FF00FF', 'FFFF00', '00FFFF', '800080', '800000', '008080', '0000FF',
  '00CCFF', 'CCFFFF', 'CCFFCC', 'FFFF99', '99CCFF', 'FF99CC', 'CC99FF', 'FFCC99',
  '3366FF', '33CCCC', '99CC00', 'FFCC00', 'FF9900', 'FF6600', '666699', '969696',
  '003366', '339966', '003300', '333300', '993300', '993366', '333399', '333333',
] as const

/* Spreadsheet default font constants are defined in ./xlsx-defaults and re-exported above. */

export function normalizeRgb(value: string | undefined): string | undefined {
  if (!value) return undefined
  const trimmed = value.trim()

  const shortHex = /^#?([0-9a-f]{3})$/i.exec(trimmed)
  if (shortHex) {
    return shortHex[1]
      .split('')
      .map((channel) => channel + channel)
      .join('')
      .toUpperCase()
  }

  const shortCssHexAlpha = /^#([0-9a-f]{3})([0-9a-f])$/i.exec(trimmed)
  if (shortCssHexAlpha) {
    if (shortCssHexAlpha[2] === '0') return undefined
    return shortCssHexAlpha[1]
      .split('')
      .map((channel) => channel + channel)
      .join('')
      .toUpperCase()
  }

  const hex6 = /^#?([0-9a-f]{6})$/i.exec(trimmed)
  if (hex6) return hex6[1].toUpperCase()

  const cssHex8 = /^#([0-9a-f]{6})([0-9a-f]{2})$/i.exec(trimmed)
  if (cssHex8) {
    if (cssHex8[2] === '00') return undefined
    return cssHex8[1].toUpperCase()
  }

  const ooxmlHex8 = /^([0-9a-f]{2})([0-9a-f]{6})$/i.exec(trimmed)
  if (ooxmlHex8) {
    if (ooxmlHex8[1] === '00') return undefined
    return ooxmlHex8[2].toUpperCase()
  }

  const rgb = /^rgba?\(\s*(\d{1,3})(?:\.\d+)?\s*,\s*(\d{1,3})(?:\.\d+)?\s*,\s*(\d{1,3})(?:\.\d+)?(?:\s*,\s*(\d+(?:\.\d+)?|\.\d+))?\s*\)$/i.exec(trimmed)
  if (!rgb) return undefined
  if (rgb[4] !== undefined && Number(rgb[4]) <= 0) return undefined

  return rgb
    .slice(1, 4)
    .map((channel) => {
      const value = Math.max(0, Math.min(255, Number(channel)))
      return Math.round(value).toString(16).padStart(2, '0')
    })
    .join('')
    .toUpperCase()
}

export function fortuneColorToArgb(value: string | undefined): string | undefined {
  const rgb = normalizeRgb(value)
  return rgb ? `FF${rgb}` : undefined
}

function hueToRgb(p: number, q: number, t: number): number {
  let wrapped = t
  if (wrapped < 0) wrapped += 1
  if (wrapped > 1) wrapped -= 1
  if (wrapped < 1 / 6) return p + (q - p) * 6 * wrapped
  if (wrapped < 1 / 2) return q
  if (wrapped < 2 / 3) return p + (q - p) * (2 / 3 - wrapped) * 6
  return p
}

function applyTint(rgb: string, tint = 0): string {
  if (!Number.isFinite(tint) || tint === 0) return rgb
  const amount = Math.max(-1, Math.min(1, tint))
  const r = Number.parseInt(rgb.slice(0, 2), 16) / 255
  const g = Number.parseInt(rgb.slice(2, 4), 16) / 255
  const b = Number.parseInt(rgb.slice(4, 6), 16) / 255

  const max = Math.max(r, g, b)
  const min = Math.min(r, g, b)
  let h = 0
  let s = 0
  let l = (max + min) / 2

  if (max !== min) {
    const d = max - min
    s = l > 0.5 ? d / (2 - max - min) : d / (max + min)
    if (max === r) h = ((g - b) / d + (g < b ? 6 : 0)) / 6
    else if (max === g) h = ((b - r) / d + 2) / 6
    else h = ((r - g) / d + 4) / 6
  }

  l = amount < 0 ? l * (1 + amount) : l * (1 - amount) + amount
  l = Math.max(0, Math.min(1, l))

  let outR: number
  let outG: number
  let outB: number
  if (s === 0) {
    outR = l
    outG = l
    outB = l
  } else {
    const q = l < 0.5 ? l * (1 + s) : l + s - l * s
    const p = 2 * l - q
    outR = hueToRgb(p, q, h + 1 / 3)
    outG = hueToRgb(p, q, h)
    outB = hueToRgb(p, q, h - 1 / 3)
  }

  return [outR, outG, outB]
    .map((channel) => Math.round(Math.max(0, Math.min(1, channel)) * 255).toString(16).padStart(2, '0'))
    .join('')
    .toUpperCase()
}

function getThemeXml(themes: unknown): string | undefined {
  if (Array.isArray(themes)) return themes.find((value): value is string => typeof value === 'string')
  if (!themes || typeof themes !== 'object') return undefined
  return Object.values(themes).find((value): value is string => typeof value === 'string')
}

const THEME_KEYS = [
  'lt1', 'dk1', 'lt2', 'dk2', 'accent1', 'accent2',
  'accent3', 'accent4', 'accent5', 'accent6', 'hlink', 'folHlink',
] as const

const THEME_KEY_PATTERNS = THEME_KEYS.map(
  (key) => new RegExp(
    `<(?:[A-Za-z0-9_-]+:)?${key}\\b[^>]*>([\\s\\S]*?)<\\/(?:[A-Za-z0-9_-]+:)?${key}>`,
  ),
)

function extractThemeColorFromInnerXml(innerXml: string): string | undefined {
  // Match the first child element inside <a:lt1>...</a:lt1> (e.g. <a:srgbClr val="4472C4"/>
  // or <a:sysClr val="windowText" lastClr="000000"/>). Works identically in browser main
  // thread, Web Workers (no DOMParser), and Node.js.
  const firstTag = /<([A-Za-z0-9_:-]+)\b([^>]*?)\/?>/.exec(innerXml)
  if (!firstTag) return undefined
  const attrs = firstTag[2]
  const valMatch = /\bval\s*=\s*(?:"([^"]*)"|'([^']*)')/.exec(attrs)
  const valRgb = normalizeRgb(valMatch?.[1] ?? valMatch?.[2])
  if (valRgb) return valRgb
  const lastClrMatch = /\blastClr\s*=\s*(?:"([^"]*)"|'([^']*)')/.exec(attrs)
  return normalizeRgb(lastClrMatch?.[1] ?? lastClrMatch?.[2])
}

export function parseThemeColors(themes: unknown): string[] {
  const xml = getThemeXml(themes)
  if (!xml) return DEFAULT_THEME_COLORS

  // Prefer the <a:clrScheme> block when present so unrelated elements cannot collide.
  const clrSchemeMatch = /<(?:[A-Za-z0-9_-]+:)?clrScheme\b[^>]*>([\s\S]*?)<\/(?:[A-Za-z0-9_-]+:)?clrScheme>/.exec(xml)
  const scope = clrSchemeMatch ? clrSchemeMatch[1] : xml

  return THEME_KEY_PATTERNS.map((pattern, index) => {
    const match = pattern.exec(scope)
    if (!match) return DEFAULT_THEME_COLORS[index]
    return extractThemeColorFromInnerXml(match[1]) ?? DEFAULT_THEME_COLORS[index]
  })
}

export function resolveExcelColor(
  color: ExtendedExcelColor | undefined,
  themeColors: string[],
): string | undefined {
  if (!color || color.auto) return undefined
  const direct = normalizeRgb(color.argb)
  const themed = color.theme !== undefined ? themeColors[color.theme] : undefined
  // OOXML system color indices 64 (system foreground) and 65 (system background)
  // and out-of-range values resolve to undefined so automatic colors stay implicit.
  const indexed = color.indexed !== undefined
    && Number.isInteger(color.indexed)
    && color.indexed >= 0
    && color.indexed < INDEXED_COLORS.length
    ? INDEXED_COLORS[color.indexed]
    : undefined
  const rgb = direct ?? themed ?? indexed
  return rgb ? `#${applyTint(rgb, color.tint)}` : undefined
}

export type ExtendedExcelHorizontalAlignment = 'justify' | 'distributed'
export type ExtendedExcelVerticalAlignment = 'justify' | 'distributed'
export type ExtendedExcelUnderline = 'double'
export type ExtendedExcelVertAlign = 'superscript' | 'subscript'

export interface XlsxCellProtection {
  locked?: boolean
  hidden?: boolean
}

export interface ExtendedFortuneCellStyle {
  xlsxIndent?: number
  xlsxShrinkToFit?: boolean
  xlsxHorizontalAlign?: ExtendedExcelHorizontalAlignment
  xlsxVerticalAlign?: ExtendedExcelVerticalAlignment
  xlsxUnderline?: ExtendedExcelUnderline
  xlsxVertAlign?: ExtendedExcelVertAlign
  _xlsxProtection?: XlsxCellProtection
}

export type FortuneCellWithXlsxStyle = Partial<Cell> & ExtendedFortuneCellStyle

export function toFortuneStyle(cell: ExcelCell, themeColors: string[]): FortuneCellWithXlsxStyle {
  const style: FortuneCellWithXlsxStyle = {}
  const font = cell.font
  const fill = cell.fill
  const alignment = cell.alignment

  style.ff = font?.name || DEFAULT_SPREADSHEET_FONT
  style.fs = font?.size || DEFAULT_SPREADSHEET_FONT_SIZE
  if (font?.bold) style.bl = 1
  if (font?.italic) style.it = 1
  if (font?.underline && font.underline !== 'none') {
    style.un = 1
    if (font.underline === 'double') style.xlsxUnderline = 'double'
  }
  if (font?.vertAlign === 'superscript' || font?.vertAlign === 'subscript') {
    style.xlsxVertAlign = font.vertAlign
  }
  if (font?.strike) style.cl = 1
  const fontColor = resolveExcelColor(font?.color as ExtendedExcelColor | undefined, themeColors)
  // Keep Excel's automatic font color implicit. The renderer can then use a
  // readable theme default without confusing it with a color the user chose.
  if (fontColor) style.fc = fontColor

  if (fill?.type === 'pattern' && fill.pattern && fill.pattern !== 'none') {
    const fillColor =
      resolveExcelColor(fill.fgColor as ExtendedExcelColor | undefined, themeColors)
      ?? resolveExcelColor(fill.bgColor as ExtendedExcelColor | undefined, themeColors)
    if (fillColor) style.bg = fillColor
  }

  if (alignment?.horizontal === 'center') style.ht = 0
  else if (alignment?.horizontal === 'right') style.ht = 2
  else if (alignment?.horizontal === 'left') style.ht = 1
  else if (alignment?.horizontal === 'justify' || alignment?.horizontal === 'distributed') {
    style.xlsxHorizontalAlign = alignment.horizontal
  }

  if (alignment?.vertical === 'middle') style.vt = 0
  else if (alignment?.vertical === 'top') style.vt = 1
  else if (alignment?.vertical === 'bottom') style.vt = 2
  else if (alignment?.vertical === 'justify' || alignment?.vertical === 'distributed') {
    style.xlsxVerticalAlign = alignment.vertical
  }

  if (typeof alignment?.indent === 'number' && Number.isFinite(alignment.indent) && alignment.indent > 0) {
    style.xlsxIndent = Math.trunc(alignment.indent)
  }
  if (alignment?.shrinkToFit === true) style.xlsxShrinkToFit = true

  if (alignment?.wrapText === true) style.tb = '2'

  if (alignment?.textRotation === 'vertical') {
    style.tr = '3'
  } else if (typeof alignment?.textRotation === 'number' && alignment.textRotation !== 0) {
    style.rt = alignment.textRotation
    if (alignment.textRotation === 90) style.tr = '4'
    else if (alignment.textRotation === -90) style.tr = '5'
    else if (alignment.textRotation > 0) style.tr = '1'
    else style.tr = '2'
  }

  const numberFormat = cell.numFmt?.trim()
  if (numberFormat && numberFormat.toLowerCase() !== 'general') {
    style.ct = { fa: numberFormat, t: 'g' }
  }

  const protection = cell.protection
  if (protection && (protection.locked === false || protection.hidden === true)) {
    style._xlsxProtection = {
      locked: protection.locked !== false,
      hidden: protection.hidden === true,
    }
  }

  return style
}

export interface CachedFortuneStyle {
  style: Partial<Cell>
  visible: boolean
}

const DEFAULT_CACHED_STYLE: CachedFortuneStyle = {
  style: {
    ff: DEFAULT_SPREADSHEET_FONT,
    fs: DEFAULT_SPREADSHEET_FONT_SIZE,
  },
  visible: false,
}

/**
 * Create a per-workbook memoized style converter. ExcelJS shares `cell.style`
 * (and its `font` / `fill` / `alignment` sub-objects) across all cells referencing
 * the same style index in `styles.xml`, so WeakMap memoization avoids >95% of
 * redundant style/color conversions on large workbooks.
 *
 * Callers must never mutate the returned `style` object directly (spread/copy it).
 */
export function createFortuneStyleConverter(
  themeColors: string[],
): (cell: ExcelCell) => CachedFortuneStyle {
  const styleCache = new WeakMap<object, CachedFortuneStyle>()

  return (cell: ExcelCell): CachedFortuneStyle => {
    const rawStyle = cell.style as object | undefined
    if (!rawStyle) return DEFAULT_CACHED_STYLE
    const cached = styleCache.get(rawStyle)
    if (cached) return cached
    const style = toFortuneStyle(cell, themeColors)
    const entry: CachedFortuneStyle = {
      style,
      visible: hasVisibleExplicitStyle(style),
    }
    styleCache.set(rawStyle, entry)
    return entry
  }
}

export type FortuneInlineStringRun = FortuneCellWithXlsxStyle & {
  v?: string | number | boolean
}

export function toFortuneInlineStringRuns(
  cell: ExcelCell,
  themeColors: string[],
  precomputedStyle?: FortuneCellWithXlsxStyle,
): FortuneInlineStringRun[] | undefined {
  const value = cell.value
  const richText = (
    value && typeof value === 'object' && 'richText' in value && Array.isArray(value.richText)
  )
    ? value.richText
    : (
        value && typeof value === 'object' && 'text' in value
        && value.text && typeof value.text === 'object' && 'richText' in value.text
        && Array.isArray((value.text as { richText?: unknown }).richText)
      )
        ? (value.text as { richText: ExcelRichText[] }).richText
        : undefined
  if (!richText || richText.length === 0) return undefined

  const cellStyle: FortuneCellWithXlsxStyle = precomputedStyle ?? toFortuneStyle(cell, themeColors)
  return richText.map((run) => {
    const font = run.font
    const fontColor = resolveExcelColor(
      font?.color as ExtendedExcelColor | undefined,
      themeColors,
    ) ?? cellStyle.fc
    const underline = font?.underline === undefined
      ? (cellStyle.un ?? 0)
      : font.underline && font.underline !== 'none' ? 1 : 0
    const xlsxUnderline: ExtendedExcelUnderline | undefined = font?.underline === undefined
      ? cellStyle.xlsxUnderline
      : font.underline === 'double'
        ? 'double'
        : undefined
    const xlsxVertAlign: ExtendedExcelVertAlign | undefined = font?.vertAlign === 'superscript' || font?.vertAlign === 'subscript'
      ? font.vertAlign
      : font?.vertAlign === undefined
        ? cellStyle.xlsxVertAlign
        : undefined
    return {
      v: run.text,
      ff: font?.name || cellStyle.ff || DEFAULT_SPREADSHEET_FONT,
      fs: font?.size || cellStyle.fs || DEFAULT_SPREADSHEET_FONT_SIZE,
      bl: font?.bold === undefined ? (cellStyle.bl ?? 0) : font.bold ? 1 : 0,
      it: font?.italic === undefined ? (cellStyle.it ?? 0) : font.italic ? 1 : 0,
      un: underline,
      cl: font?.strike === undefined ? (cellStyle.cl ?? 0) : font.strike ? 1 : 0,
      ...(fontColor ? { fc: fontColor } : {}),
      ...(xlsxUnderline ? { xlsxUnderline } : {}),
      ...(xlsxVertAlign ? { xlsxVertAlign } : {}),
    }
  })
}

function resolveFortuneFontFamily(value: Cell['ff']): string | undefined {
  if (typeof value === 'string') {
    const trimmed = value.trim()
    return trimmed || undefined
  }
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) return undefined
  const localeData = locale({ lang: 'en' } as unknown as Context) as unknown as {
    fontarray?: unknown[]
  }
  const family = localeData.fontarray?.[value]
  return typeof family === 'string' && family.trim() ? family.trim() : undefined
}

function toOptionalInt(value: unknown): number | undefined {
  if (typeof value === 'number') return Number.isInteger(value) ? value : undefined
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (!/^-?\d+$/.test(trimmed)) return undefined
    const parsed = Number.parseInt(trimmed, 10)
    return Number.isSafeInteger(parsed) ? parsed : undefined
  }
  return undefined
}

function isFortuneFlagOn(value: unknown): boolean {
  return value === 1 || value === '1' || value === true
}

function resolveExcelHorizontalAlignment(value: Cell['ht']): ExcelAlignment['horizontal'] | undefined {
  const code = toOptionalInt(value)
  if (code === 0) return 'center'
  if (code === 1) return 'left'
  if (code === 2) return 'right'
  return undefined
}

function resolveExcelVerticalAlignment(value: Cell['vt']): ExcelAlignment['vertical'] | undefined {
  const code = toOptionalInt(value)
  if (code === 0) return 'middle'
  if (code === 1) return 'top'
  if (code === 2) return 'bottom'
  return undefined
}

function resolveExcelTextRotation(
  tr: unknown,
  rt: unknown,
): ExcelAlignment['textRotation'] | undefined {
  const trCode = toOptionalInt(tr)
  if (trCode === 3) return 'vertical'
  const rtNum = typeof rt === 'number'
    ? rt
    : typeof rt === 'string' && rt.trim() !== ''
      ? Number(rt)
      : Number.NaN
  if (Number.isFinite(rtNum) && rtNum !== 0) {
    return Math.max(-90, Math.min(90, Math.round(rtNum)))
  }
  if (trCode === 1) return 45
  if (trCode === 2) return -45
  if (trCode === 4) return 90
  if (trCode === 5) return -90
  return undefined
}

interface ExportStyleCache {
  fonts: Map<string, Partial<ExcelFont>>
  fills: Map<string, ExcelFillPattern>
  alignments: Map<string, Partial<ExcelAlignment>>
  styles: Map<string, Partial<ExcelStyle>>
  defaultFont: Partial<ExcelFont>
  defaultStyle: Partial<ExcelStyle>
}

const DEFAULT_FONT_KEY = `${DEFAULT_SPREADSHEET_FONT}\u0000${DEFAULT_SPREADSHEET_FONT_SIZE}\u0000\u00000000\u0000`
const DEFAULT_STYLE_KEY = `${DEFAULT_FONT_KEY}\u0001\u0001\u0001\u0001\u0001`

function createDefaultExcelFont(): Partial<ExcelFont> {
  return {
    name: DEFAULT_SPREADSHEET_FONT,
    size: DEFAULT_SPREADSHEET_FONT_SIZE,
    color: undefined,
    bold: false,
    italic: false,
    underline: undefined,
    strike: false,
  }
}

const exportStyleCacheByWorkbook = new WeakMap<object, ExportStyleCache>()

function getExportStyleCache(excelCell: ExcelCell): ExportStyleCache | undefined {
  const workbook = (excelCell as { worksheet?: { workbook?: object } }).worksheet?.workbook
  if (!workbook || typeof workbook !== 'object') return undefined
  let cache = exportStyleCacheByWorkbook.get(workbook)
  if (!cache) {
    const defaultFont = createDefaultExcelFont()
    const defaultStyle: Partial<ExcelStyle> = { font: defaultFont }
    const fonts = new Map<string, Partial<ExcelFont>>()
    fonts.set(DEFAULT_FONT_KEY, defaultFont)
    const styles = new Map<string, Partial<ExcelStyle>>()
    styles.set(DEFAULT_STYLE_KEY, defaultStyle)
    cache = {
      fonts,
      fills: new Map(),
      alignments: new Map(),
      styles,
      defaultFont,
      defaultStyle,
    }
    exportStyleCacheByWorkbook.set(workbook, cache)
  }
  return cache
}

function resolveExtendedHorizontalAlignment(
  value: unknown,
): ExtendedExcelHorizontalAlignment | undefined {
  return value === 'justify' || value === 'distributed' ? value : undefined
}

function resolveExtendedVerticalAlignment(
  value: unknown,
): ExtendedExcelVerticalAlignment | undefined {
  return value === 'justify' || value === 'distributed' ? value : undefined
}

function resolveExcelIndent(value: unknown): number | undefined {
  const parsed = toOptionalInt(value)
  return parsed !== undefined && parsed > 0 ? parsed : undefined
}

function resolveExcelFontWithKey(
  style: FortuneCellWithXlsxStyle,
  fallback?: FortuneCellWithXlsxStyle,
  fontCache?: Map<string, Partial<ExcelFont>>,
): { font: Partial<ExcelFont>; key: string } {
  const fontName = resolveFortuneFontFamily(style.ff ?? fallback?.ff)
    || DEFAULT_SPREADSHEET_FONT
  const fontColor = fortuneColorToArgb(style.fc ?? fallback?.fc)
  const rawSize: unknown = style.fs ?? fallback?.fs
  const parsedSize = typeof rawSize === 'number'
    ? rawSize
    : typeof rawSize === 'string' && rawSize.trim() !== ''
      ? Number(rawSize)
      : Number.NaN
  const fontSize = Number.isFinite(parsedSize) && parsedSize > 0
    ? parsedSize
    : DEFAULT_SPREADSHEET_FONT_SIZE
  const bold = isFortuneFlagOn(style.bl ?? fallback?.bl)
  const italic = isFortuneFlagOn(style.it ?? fallback?.it)
  const hasExplicitUn = style.un !== undefined
  const underlineOn = isFortuneFlagOn(hasExplicitUn ? style.un : fallback?.un)
  const rawUnderlineStyle = hasExplicitUn
    ? style.xlsxUnderline
    : (style.xlsxUnderline ?? fallback?.xlsxUnderline)
  const underline: ExcelFont['underline'] | undefined = underlineOn
    ? (rawUnderlineStyle === 'double' ? 'double' : true)
    : undefined
  const rawVertAlign = style.xlsxVertAlign ?? fallback?.xlsxVertAlign
  const vertAlign: ExcelFont['vertAlign'] | undefined =
    rawVertAlign === 'superscript' || rawVertAlign === 'subscript'
      ? rawVertAlign
      : undefined
  const strike = isFortuneFlagOn(style.cl ?? fallback?.cl)
  const underlineKey = underline === 'double' ? '2' : underline ? '1' : '0'
  const key = `${fontName}\u0000${fontSize}\u0000${fontColor ?? ''}\u0000${bold ? 1 : 0}${italic ? 1 : 0}${underlineKey}${strike ? 1 : 0}\u0000${vertAlign ?? ''}`

  if (fontCache) {
    const cached = fontCache.get(key)
    if (cached) return { font: cached, key }
    const font: Partial<ExcelFont> = {
      name: fontName,
      size: fontSize,
      color: fontColor ? { argb: fontColor } : undefined,
      bold,
      italic,
      underline,
      strike,
      ...(vertAlign ? { vertAlign } : {}),
    }
    fontCache.set(key, font)
    return { font, key }
  }

  return {
    font: {
      name: fontName,
      size: fontSize,
      color: fontColor ? { argb: fontColor } : undefined,
      bold,
      italic,
      underline,
      strike,
      ...(vertAlign ? { vertAlign } : {}),
    },
    key,
  }
}

export function fortuneStyleToExcelFont(
  style: FortuneCellWithXlsxStyle,
  fallback?: FortuneCellWithXlsxStyle,
): Partial<ExcelFont> {
  return resolveExcelFontWithKey(style, fallback).font
}

export function applyFortuneCellStyle(excelCell: ExcelCell, cell: Cell | null | undefined): void {
  if (!cell) return
  const extCell = cell as FortuneCellWithXlsxStyle

  const cache = getExportStyleCache(excelCell)

  // O(1) fast path for unstyled non-Date cells: bypass resolveExcelFontWithKey,
  // color/alignment normalization, and composite style-key string allocation.
  if (!hasVisibleExplicitStyle(cell) && !(excelCell.value instanceof Date)) {
    if (cache) {
      if (!excelCell.border) {
        excelCell.style = cache.defaultStyle
      } else {
        excelCell.font = cache.defaultFont
      }
      return
    }
    excelCell.font = createDefaultExcelFont()
    return
  }

  const { font, key: fontKey } = resolveExcelFontWithKey(extCell, undefined, cache?.fonts)

  const fillColor = fortuneColorToArgb(cell.bg)
  let fill: ExcelFillPattern | undefined
  if (fillColor) {
    fill = cache?.fills.get(fillColor)
    if (!fill) {
      fill = {
        type: 'pattern',
        pattern: 'solid',
        fgColor: { argb: fillColor },
        bgColor: { argb: fillColor },
      }
      cache?.fills.set(fillColor, fill)
    }
  }

  const horizontal = resolveExcelHorizontalAlignment(cell.ht)
    ?? resolveExtendedHorizontalAlignment(extCell.xlsxHorizontalAlign)
  const vertical = resolveExcelVerticalAlignment(cell.vt)
    ?? resolveExtendedVerticalAlignment(extCell.xlsxVerticalAlign)
  const wrapText = toOptionalInt(cell.tb) === 2 ? true : undefined
  const textRotation = resolveExcelTextRotation(cell.tr, cell.rt)
  const indent = resolveExcelIndent(extCell.xlsxIndent)
  const shrinkToFit = extCell.xlsxShrinkToFit === true ? true : undefined

  let alignment: Partial<ExcelAlignment> | undefined
  let alignmentKey = ''
  if (
    horizontal
    || vertical
    || wrapText
    || textRotation !== undefined
    || indent !== undefined
    || shrinkToFit
  ) {
    alignmentKey = `${horizontal ?? ''}\u0000${vertical ?? ''}\u0000${wrapText ? 1 : 0}\u0000${textRotation ?? ''}\u0000${indent ?? ''}\u0000${shrinkToFit ? 1 : 0}`
    alignment = cache?.alignments.get(alignmentKey)
    if (!alignment) {
      alignment = {
        horizontal,
        vertical,
        wrapText,
        textRotation,
        ...(indent !== undefined ? { indent } : {}),
        ...(shrinkToFit ? { shrinkToFit } : {}),
      }
      cache?.alignments.set(alignmentKey, alignment)
    }
  }

  const rawNumberFormat = cell.ct?.fa?.trim()
  const numberFormat = rawNumberFormat && rawNumberFormat.toLowerCase() !== 'general'
    ? rawNumberFormat
    : undefined

  const rawProtection = extCell._xlsxProtection
  const protection: Partial<ExcelProtection> | undefined =
    rawProtection
    && typeof rawProtection === 'object'
    && (rawProtection.locked === false || rawProtection.hidden === true)
      ? {
          locked: rawProtection.locked !== false,
          hidden: rawProtection.hidden === true,
        }
      : undefined
  const protectionKey = protection
    ? `${protection.locked ? 1 : 0}${protection.hidden ? 1 : 0}`
    : ''

  // Share the composite `cell.style` object per workbook pass so ExcelJS's
  // StylesXform WeakMap hits in O(1) during serialization.
  if (cache && !excelCell.border) {
    const dateDiscriminator = !numberFormat && excelCell.value instanceof Date ? 'D' : ''
    const styleKey = `${fontKey}\u0001${fillColor ?? ''}\u0001${alignmentKey}\u0001${numberFormat ?? ''}\u0001${dateDiscriminator}\u0001${protectionKey}`
    let sharedStyle = cache.styles.get(styleKey)
    if (!sharedStyle) {
      sharedStyle = { font }
      if (fill) sharedStyle.fill = fill
      if (alignment) sharedStyle.alignment = alignment
      if (numberFormat) sharedStyle.numFmt = numberFormat
      if (protection) sharedStyle.protection = protection
      cache.styles.set(styleKey, sharedStyle)
    }
    excelCell.style = sharedStyle
    return
  }

  excelCell.font = font
  if (fill) excelCell.fill = fill
  if (alignment) excelCell.alignment = alignment
  if (numberFormat) excelCell.numFmt = numberFormat
  if (protection) excelCell.protection = protection
}

/** True when an empty cell carries formatting visible on its blank background. */
export function hasVisibleExplicitStyle(style: FortuneCellWithXlsxStyle): boolean {
  if (style.bl || style.it || style.un || style.cl || style.fc || style.bg) return true
  if (style.ht !== undefined || style.vt !== undefined || style.tb !== undefined
    || style.tr !== undefined || style.rt !== undefined) return true
  if (style.xlsxIndent !== undefined && style.xlsxIndent > 0) return true
  if (style.xlsxShrinkToFit === true) return true
  if (style.xlsxHorizontalAlign !== undefined || style.xlsxVerticalAlign !== undefined) return true
  if (style.xlsxUnderline !== undefined || style.xlsxVertAlign !== undefined) return true
  if (
    style._xlsxProtection
    && typeof style._xlsxProtection === 'object'
    && (style._xlsxProtection.locked === false || style._xlsxProtection.hidden === true)
  ) {
    return true
  }
  if (style.ff !== undefined && style.ff !== DEFAULT_SPREADSHEET_FONT) return true
  if (style.fs !== undefined && style.fs !== DEFAULT_SPREADSHEET_FONT_SIZE) return true
  const rawFa = style.ct?.fa
  if (typeof rawFa === 'string' && rawFa !== '' && rawFa !== 'General') {
    const numberFormat = rawFa.trim()
    if (numberFormat && numberFormat.toLowerCase() !== 'general') return true
  }
  return false
}
