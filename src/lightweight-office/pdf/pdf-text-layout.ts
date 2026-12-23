import type { PdfTextAnnotationRecord } from './mupdf-protocol'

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

/** True when a text annotation contains inline color/weight/italic variations. */
export function hasHeterogeneousSpans(record: PdfTextAnnotationRecord): boolean {
  const lines = record.lineSpans
  if (!lines || lines.length === 0) return false
  const baseColor = record.color.toLowerCase()
  const baseBold = record.font.weight >= 700
  const baseItalic = record.font.style !== 'normal'
  for (const spans of lines) {
    for (const span of spans) {
      if (!span.text) continue
      if (span.color && span.color.toLowerCase() !== baseColor) return true
      if (span.bold !== undefined && span.bold !== baseBold) return true
      if (span.italic !== undefined && span.italic !== baseItalic) return true
    }
  }
  return false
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
  let widthPt = 0
  if (measurement) {
    measurement.font = `${record.font.style} ${record.font.weight} ${fontSize}px ${pdfTextFontFamily(record)}`
    sourceLines.forEach((line, idx) => {
      const w = measurement.measureText(line).width + (idx === 0 ? firstLineIndent : 0)
      if (w > widthPt) widthPt = w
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
