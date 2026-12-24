import type { SystemFontFace } from '../utils/system-fonts'
import type { PdfTextParagraph } from './mupdf-protocol'
import { PDF_BASE_FONT, PDF_BASE_FONTS } from './pdf-messages'
import { normalizeFontMatchKey, parsePdfFontName } from './pdf-text-normalize'

/** Prefer the source PDF face, then monospace/CJK fallbacks. Keep the first face on exact ties. */
export function matchPdfBodyFont(eligible: SystemFontFace[], paragraph: PdfTextParagraph): SystemFontFace {
  const parsed = parsePdfFontName(paragraph.fontFamily)
  const weight = paragraph.fontWeight ?? parsed.weightHint ?? (paragraph.fontBold ? 700 : 400)
  const italic = Boolean(paragraph.fontItalic || parsed.italicHint)
  const bestFace = (faces: SystemFontFace[]) => {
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
  if (parsed.aliases.length > 0) {
    const names = new Set(parsed.aliases)
    const match = bestFace(eligible.filter(face =>
      names.has(normalizeFontMatchKey(face.familyName)) || names.has(normalizeFontMatchKey(face.displayName))))
    if (match) return match
  }
  const preferred: string[] = []
  if (paragraph.fontMono || parsed.monoHint) preferred.push('Courier New', 'Consolas')
  if (/[㐀-䶿一-鿿豈-﫿]/.test(paragraph.text)) preferred.push('DengXian', 'Microsoft YaHei', 'SimSun')
  for (const name of preferred) {
    const key = normalizeFontMatchKey(name)
    const match = bestFace(eligible.filter(face => normalizeFontMatchKey(face.familyName) === key))
    if (match) return match
  }
  return bestFace(PDF_BASE_FONTS) ?? PDF_BASE_FONT
}
