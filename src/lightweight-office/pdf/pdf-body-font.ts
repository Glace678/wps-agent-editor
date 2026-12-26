import { isChineseFontFamily, type SystemFontFace } from '../utils/system-fonts'
import type { PdfTextParagraph } from './mupdf-protocol'
import { PDF_BASE_FONT, PDF_BASE_FONTS } from './pdf-messages'
import { normalizeFontMatchKey, parsePdfFontName } from './pdf-text-normalize'

const CJK_GLYPH_RE = /[\u3000-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uff00-\uffef]/
const PREFERRED_CJK_FAMILIES = ['DengXian', 'Microsoft YaHei', 'SimSun', 'SimHei', 'KaiTi', 'FangSong']

export function hasCjkCharacters(text: string): boolean {
  return CJK_GLYPH_RE.test(text)
}

function pickBestFace(faces: SystemFontFace[], weight: number, italic: boolean): SystemFontFace | undefined {
  let best: SystemFontFace | undefined
  let weightDistance = Infinity
  let styleDistance = Infinity
  for (const face of faces) {
    const nextWeight = Math.abs(face.weight - weight)
    const nextStyle = Number((face.style !== 'normal') !== italic)
    if (nextWeight > weightDistance || (nextWeight === weightDistance && nextStyle >= styleDistance)) continue
    best = face
    weightDistance = nextWeight
    styleDistance = nextStyle
  }
  return best
}

/** Pick an embeddable CJK font face so Latin-only active fonts do not emit tofu glyphs in MuPDF. */
export function findPdfCjkFallbackFont(
  eligible: SystemFontFace[],
  weight = 400,
  italic = false,
): SystemFontFace | null {
  const nonBuiltin = eligible.filter((face) => !face.fontId.startsWith('builtin:'))
  for (const name of PREFERRED_CJK_FAMILIES) {
    const key = normalizeFontMatchKey(name)
    const match = pickBestFace(
      nonBuiltin.filter((face) => normalizeFontMatchKey(face.familyName) === key),
      weight,
      italic,
    )
    if (match) return match
  }
  const anyCjk = pickBestFace(
    nonBuiltin.filter((face) => isChineseFontFamily(face.familyName, face.displayName)),
    weight,
    italic,
  )
  return anyCjk ?? null
}

/** Prefer the source PDF face, then monospace/CJK fallbacks. Keep the first face on exact ties. */
export function matchPdfBodyFont(eligible: SystemFontFace[], paragraph: PdfTextParagraph): SystemFontFace {
  const parsed = parsePdfFontName(paragraph.fontFamily)
  const weight = paragraph.fontWeight ?? parsed.weightHint ?? (paragraph.fontBold ? 700 : 400)
  const italic = Boolean(paragraph.fontItalic || parsed.italicHint)
  const bestFace = (faces: SystemFontFace[]) => pickBestFace(faces, weight, italic)
  if (parsed.aliases.length > 0) {
    const names = new Set(parsed.aliases)
    const match = bestFace(eligible.filter(face =>
      names.has(normalizeFontMatchKey(face.familyName)) || names.has(normalizeFontMatchKey(face.displayName))))
    if (match) return match
  }
  const preferred: string[] = []
  const hasCjk = hasCjkCharacters(paragraph.text)
  if (paragraph.fontMono || parsed.monoHint) preferred.push('Courier New', 'Consolas')
  if (hasCjk) preferred.push('DengXian', 'Microsoft YaHei', 'SimSun')
  for (const name of preferred) {
    const key = normalizeFontMatchKey(name)
    const match = bestFace(eligible.filter(face => normalizeFontMatchKey(face.familyName) === key))
    if (match) return match
  }
  if (hasCjk) {
    const cjkFallback = findPdfCjkFallbackFont(eligible, weight, italic)
    if (cjkFallback) return cjkFallback
  }
  return bestFace(PDF_BASE_FONTS) ?? PDF_BASE_FONT
}
