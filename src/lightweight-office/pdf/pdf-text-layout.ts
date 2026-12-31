import type { PdfTextAnnotationRecord, PdfTextLine, PdfTextSpan } from './mupdf-protocol'

let measurementContext: CanvasRenderingContext2D | null | undefined

export function pdfTextFontFamily(record: PdfTextAnnotationRecord): string {
  const fallback = record.fontMono ? 'monospace' : 'sans-serif'
  if (record.font.fontId.startsWith('builtin:')) {
    return record.fontMono
      ? '"Courier New", Consolas, monospace'
      : 'Helvetica, Arial, sans-serif'
  }
  return `${JSON.stringify(record.font.familyName)}, ${fallback}`
}

/** True when a text annotation contains inline color/weight/italic/wide-space variations. */
export function hasHeterogeneousSpans(record: PdfTextAnnotationRecord): boolean {
  const lines = record.lineSpans
  if (!Array.isArray(lines) || lines.length === 0) return false
  const baseColor = record.color.toLowerCase()
  const baseBold = record.font.weight >= 700
  const baseItalic = record.font.style !== 'normal'
  for (const spans of lines) {
    if (!Array.isArray(spans)) continue
    for (const span of spans) {
      if (!span || typeof span.text !== 'string' || !span.text) continue
      if (span.spaceWidthPt) return true
      if (span.color && span.color.toLowerCase() !== baseColor) return true
      if (span.bold !== undefined && span.bold !== baseBold) return true
      if (span.italic !== undefined && span.italic !== baseItalic) return true
    }
  }
  return false
}

export function measureSpaceWidthPt(record: PdfTextAnnotationRecord): number {
  const measurement = getMeasurementContext()
  if (!measurement) return record.fontSize * 0.28
  measurement.font = `${record.font.style} ${record.font.weight} ${record.fontSize}px ${pdfTextFontFamily(record)}`
  return measurement.measureText(' ').width || record.fontSize * 0.28
}

function measureStyledLineWidthPt(
  measurement: CanvasRenderingContext2D,
  lineText: string,
  spans: PdfTextSpan[] | undefined,
  letterSpacingPt: number,
): number {
  let width = 0
  let chars = 0
  if (spans && spans.length > 0) {
    for (const span of spans) {
      if (!span.text) continue
      if (span.spaceWidthPt && span.text === ' ') {
        width += span.spaceWidthPt
      } else {
        width += measurement.measureText(span.text).width
      }
      chars += Array.from(span.text).length
    }
  } else {
    width = measurement.measureText(lineText).width
    chars = Array.from(lineText).length
  }
  if (letterSpacingPt !== 0 && chars > 1) width += letterSpacingPt * (chars - 1)
  return width
}

/**
 * Derive exact per-character tracking (pt) by comparing PDF's actual rendered
 * line widths against the matched browser font's advance, recovering PDF `Tc`
 * tracking (e.g. -0.0104 Tc in PowerPoint exports) so text stays stationary.
 */
export function computeBodyLetterSpacingPt(
  record: PdfTextAnnotationRecord,
  lines: PdfTextLine[],
  pageWidthPt: number,
): number | undefined {
  const measurement = getMeasurementContext()
  if (!measurement || pageWidthPt <= 0) return undefined
  measurement.font = `${record.font.style} ${record.font.weight} ${record.fontSize}px ${pdfTextFontFamily(record)}`
  const samples: number[] = []
  for (const line of lines) {
    const chars = Array.from(line.text).length
    if (chars < 5) continue
    const pdfW = line.width * pageWidthPt
    const browserW = measureStyledLineWidthPt(measurement, line.text, line.spans, 0)
    if (pdfW <= 0 || browserW <= 0) continue
    samples.push((pdfW - browserW) / (chars - 1))
  }
  if (samples.length === 0) return undefined
  samples.sort((a, b) => a - b)
  const median = samples[Math.floor(samples.length / 2)]
  const minTrack = -record.fontSize * 0.08
  const maxTrack = record.fontSize * 0.03
  const clamped = Math.min(maxTrack, Math.max(minTrack, median))
  return Math.abs(clamped) >= 0.03 ? Number(clamped.toFixed(3)) : undefined
}

const CJK_OR_FULLWIDTH_RE = /[\u1100-\u11ff\u2e80-\u9fff\uac00-\ud7af\uf900-\ufaff\ufe10-\ufe6f\uff00-\uff60\uffe0-\uffe6]/
const NARROW_ASCII_RE = /^[ijlI1|!.,;:'"`]$/
const WIDE_ASCII_RE = /^[MWmw@%]$/
const UPPER_ASCII_RE = /^[A-Z]$/

function estimateCharWidthPt(ch: string, fontSize: number, bold: boolean): number {
  let factor = 0.56
  if (ch === ' ') {
    factor = 0.28
  } else if (CJK_OR_FULLWIDTH_RE.test(ch)) {
    factor = 1.0
  } else if (NARROW_ASCII_RE.test(ch)) {
    factor = 0.35
  } else if (WIDE_ASCII_RE.test(ch)) {
    factor = 0.85
  } else if (UPPER_ASCII_RE.test(ch)) {
    factor = 0.68
  }
  return fontSize * factor * (bold ? 1.06 : 1)
}

function estimateStyledLineWidthPt(
  record: PdfTextAnnotationRecord,
  lineText: string,
  spans: PdfTextSpan[] | undefined,
  letterSpacingPt: number,
): number {
  const baseBold = record.font.weight >= 700
  const fontSize = record.fontSize
  let width = 0
  let chars = 0
  if (spans && spans.length > 0) {
    for (const span of spans) {
      if (!span.text) {
        continue
      }
      if (span.spaceWidthPt && span.text === ' ') {
        width += span.spaceWidthPt
        chars += 1
        continue
      }
      const spanBold = span.bold ?? baseBold
      for (const ch of span.text) {
        width += estimateCharWidthPt(ch, fontSize, spanBold)
        chars += 1
      }
    }
  } else {
    for (const ch of lineText) {
      width += estimateCharWidthPt(ch, fontSize, baseBold)
      chars += 1
    }
  }
  if (letterSpacingPt !== 0 && chars > 1) {
    width += letterSpacingPt * (chars - 1)
  }
  return width
}

/**
 * Measure the minimum width/height (in PDF points) needed so initial body
 * lines never clip trailing glyphs or wrap onto extra lines in browser fonts.
 */
export function measureBodyEditMinSizePt(
  record: PdfTextAnnotationRecord,
  sourceLines: string[],
): { widthPt: number; heightPt: number } {
  const measurement = getMeasurementContext()
  const fontSize = record.fontSize
  const lineHeight = record.lineHeight ?? fontSize * 1.2
  const firstLineIndent = record.firstLineIndent ?? 0
  const letterSpacingPt = record.letterSpacingPt ?? 0
  let widthPt = 0
  if (measurement) {
    measurement.font = `${record.font.style} ${record.font.weight} ${fontSize}px ${pdfTextFontFamily(record)}`
    sourceLines.forEach((line, idx) => {
      const w = measureStyledLineWidthPt(measurement, line, record.lineSpans?.[idx], letterSpacingPt)
        + (idx === 0 ? firstLineIndent : 0)
      if (w > widthPt) {
        widthPt = w
      }
    })
  } else {
    sourceLines.forEach((line, idx) => {
      const w = estimateStyledLineWidthPt(record, line, record.lineSpans?.[idx], letterSpacingPt)
        + (idx === 0 ? firstLineIndent : 0)
      if (w > widthPt) {
        widthPt = w
      }
    })
  }
  const heightPt = sourceLines.length > 1
    ? (record.baseline ?? fontSize) + (sourceLines.length - 1) * lineHeight + fontSize * 0.45
    : 0
  return { widthPt, heightPt }
}

/** True only when a 2D canvas measurement context can be obtained (browser). */
function getMeasurementContext(): CanvasRenderingContext2D | null {
  // Guarded for non-browser (SSR/Node) environments where `document` is absent.
  if (typeof document === 'undefined' || typeof document.createElement !== 'function') {
    return null
  }
  if (measurementContext === undefined) {
    measurementContext = document.createElement('canvas').getContext('2d')
  }
  return measurementContext
}

/** Align the browser's alphabetic baseline with the original PDF baseline. */
export function pdfTextBaselineShift(record: PdfTextAnnotationRecord, scale: number): number {
  if (record.baseline === undefined) return 0
  const measurement = getMeasurementContext()
  if (!measurement) return 0
  const fontSize = record.fontSize * scale
  measurement.font = `${record.font.style} ${record.font.weight} ${fontSize}px ${pdfTextFontFamily(record)}`
  const metrics = measurement.measureText('Mg')
  const ascent = metrics.fontBoundingBoxAscent ?? metrics.actualBoundingBoxAscent
  const descent = metrics.fontBoundingBoxDescent ?? metrics.actualBoundingBoxDescent
  const lineHeight = (record.lineHeight ?? record.fontSize * 1.2) * scale
  const browserBaseline = (lineHeight - ascent - descent) / 2 + ascent
  return record.baseline * scale - browserBaseline
}
