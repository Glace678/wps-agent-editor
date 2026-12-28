import type { PdfFontDescriptor, PdfNormalizedRect, PdfRotation, PdfTextSpan } from '../mupdf-protocol'

export const MAX_PAGE_PIXELS = 16_777_216
export const MAX_PAGE_SIDE = 16_384
export const MAX_IMAGE_BYTES = 25 * 1024 * 1024
export const MAX_IMAGE_PIXELS = 40_000_000
export const MAX_FONT_BYTES = 32 * 1024 * 1024
export const DEFAULT_MAX_CACHED_CUSTOM_FONTS = 8
export const DEFAULT_MAX_CACHED_CUSTOM_FONT_BYTES = 48 * 1024 * 1024
export const DEFAULT_MAX_JOURNAL_STEPS = 50
export const DEFAULT_SAVE_CHECKPOINT_JOURNAL_STEPS = 20
export const MAX_SAVE_BYTES = 100 * 1024 * 1024
export const DEFAULT_EPHEMERAL_SAVE_THRESHOLD_BYTES = 2 * 1024 * 1024
export const WAE_METADATA_VERSION = 1
// Bound the WAE annotation Payload so a malicious/complex PDF cannot make
// JSON.parse (or the resulting object walk) consume unbounded memory/time,
// while still accommodating multi-line styled paragraphs with inline spans.
export const MAX_WAE_PAYLOAD_CHARS = 64 * 1024
export const MAX_WAE_PAYLOAD_KEYS = 2_000
export const MAX_WAE_PAYLOAD_DEPTH = 6
export const HEX_COLOR_PATTERN = /^#[0-9a-f]{6}$/i
export const WAE_NAME_PATTERN = /^WAE:([0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})$/i
export const BUILTIN_PDF_FONTS = new Set([
  'Helvetica',
  'Helvetica-Bold',
  'Helvetica-Oblique',
  'Helvetica-BoldOblique',
])

export function readPdfObjectString(object: {
  isName(): boolean
  asName(): string
  isString(): boolean
  asString(): string
}): string | null {
  if (object.isName()) return object.asName()
  if (object.isString()) return object.asString()
  return null
}

export function sanitizeHexColor(value: unknown, fallback = '#000000'): string {
  if (typeof value === 'string' && HEX_COLOR_PATTERN.test(value.trim())) {
    return value.trim().toLowerCase()
  }
  return HEX_COLOR_PATTERN.test(fallback) ? fallback.toLowerCase() : '#000000'
}

export function sanitizeLineSpans(value: unknown): PdfTextSpan[][] | undefined {
  if (!Array.isArray(value) || value.length === 0) return undefined
  const rows: PdfTextSpan[][] = []
  for (const row of value) {
    if (!Array.isArray(row)) return undefined
    const cleanRow: PdfTextSpan[] = []
    for (const item of row) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) return undefined
      const raw = item as Record<string, unknown>
      if (typeof raw.text !== 'string') return undefined
      const span: PdfTextSpan = { text: raw.text }
      if (typeof raw.color === 'string' && HEX_COLOR_PATTERN.test(raw.color.trim())) {
        span.color = raw.color.trim().toLowerCase()
      }
      if (typeof raw.bold === 'boolean') span.bold = raw.bold
      if (typeof raw.italic === 'boolean') span.italic = raw.italic
      if (typeof raw.fontSize === 'number' && Number.isFinite(raw.fontSize) && raw.fontSize > 0 && raw.fontSize <= 288) {
        span.fontSize = raw.fontSize
      }
      if (typeof raw.fontFamily === 'string') span.fontFamily = raw.fontFamily
      if (typeof raw.spaceWidthPt === 'number' && Number.isFinite(raw.spaceWidthPt) && raw.spaceWidthPt > 0 && raw.spaceWidthPt <= 1_000) {
        span.spaceWidthPt = raw.spaceWidthPt
      }
      cleanRow.push(span)
    }
    rows.push(cleanRow)
  }
  return rows
}

export function validFontDescriptor(value: unknown): value is PdfFontDescriptor {
  if (!value || typeof value !== 'object') return false
  const font = value as Partial<PdfFontDescriptor>
  return typeof font.fontId === 'string'
    && typeof font.familyName === 'string'
    && Number.isInteger(font.faceIndex)
    && Number(font.faceIndex) >= 0
    && typeof font.weight === 'number'
    && Number.isFinite(font.weight)
    && (font.style === 'normal' || font.style === 'italic' || font.style === 'oblique')
}

export function validNormalizedRect(value: unknown): value is PdfNormalizedRect {
  if (!value || typeof value !== 'object') return false
  const rect = value as Partial<PdfNormalizedRect>
  return [rect.x, rect.y, rect.width, rect.height].every(Number.isFinite)
    && Number(rect.width) > 0
    && Number(rect.height) > 0
}

export function sanitizeAppearanceRotation(value: unknown): PdfRotation | undefined {
  if (value === 0 || value === 90 || value === 180 || value === 270) {
    return value
  }
  return undefined
}

/**
 * Parse a WAE Payload JSON string with hard limits: raw char length, total key
 * count, and nesting depth. Returns null when any bound is exceeded so a hostile
 * annotation is skipped instead of hanging the worker.
 */
export function parseWaePayload(raw: string): Record<string, unknown> | null {
  if (typeof raw !== 'string' || raw.length === 0) return null
  if (raw.length > MAX_WAE_PAYLOAD_CHARS) return null
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return null
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null

  let keys = 0
  const walk = (value: unknown, depth: number): boolean => {
    if (depth > MAX_WAE_PAYLOAD_DEPTH) return false
    if (Array.isArray(value)) {
      for (const item of value) {
        if (!walk(item, depth + 1)) return false
      }
      return true
    }
    if (value && typeof value === 'object') {
      for (const key of Object.keys(value as Record<string, unknown>)) {
        keys += 1
        if (keys > MAX_WAE_PAYLOAD_KEYS) return false
        if (!walk((value as Record<string, unknown>)[key], depth + 1)) return false
      }
    }
    return true
  }
  if (!walk(parsed, 0)) return null
  return parsed as Record<string, unknown>
}
