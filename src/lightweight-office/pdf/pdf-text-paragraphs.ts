import type { PdfTextAlign, PdfTextLine, PdfTextParagraph } from './mupdf-protocol'

// PDF/browser font metrics and CSS subpixel rounding differ slightly. Allow a
// fraction of a point for wrapping; the original rectangle still clips ink.
export const PDF_TEXT_WRAP_TOLERANCE = 0.1

/**
 * Detect alignment of a single text block from the shared edge of its lines.
 * Multi-line blocks share a left or right edge; single ambiguous lines are
 * treated as right-aligned only when they look like numeric/amount content
 * (the common case for lottery/financial table cells edited in place).
 */
export function inferBlockAlign(
  lines: PdfTextLine[],
  pageWidth: number,
): PdfTextAlign {
  if (lines.length === 0 || lines.some((line) => line.vertical)) return 'left'
  if (lines.length <= 1) {
    const text = lines[0]?.text ?? ''
    return /\d/.test(text) && !/[A-Za-z\u4e00-\u9fff]{2,}/.test(text) ? 'right' : 'left'
  }
  const tolerance = 0.008
  const first = lines[0]
  let leftHits = 0
  let rightHits = 0
  let centerHits = 0
  for (const line of lines.slice(1)) {
    const leftDelta = Math.abs(line.x - first.x) * pageWidth
    const rightDelta = Math.abs((line.x + line.width) - (first.x + first.width)) * pageWidth
    const centerDelta = Math.abs((line.x + line.width / 2) - (first.x + first.width / 2)) * pageWidth
    if (centerDelta <= tolerance * (line.fontSize ?? 12) * 2) centerHits += 1
    if (leftDelta <= tolerance * (line.fontSize ?? 12) * 2) leftHits += 1
    if (rightDelta <= tolerance * (line.fontSize ?? 12) * 2) rightHits += 1
  }
  if (centerHits > Math.max(leftHits, rightHits) && centerHits >= lines.length - 2) return 'center'
  if (lines.length >= 3 && first.x > lines[1].x) {
    const bodyLeftAligned = lines.slice(2).every(
      (line) => Math.abs(line.x - lines[1].x) * pageWidth <= tolerance * (line.fontSize ?? 12) * 2,
    )
    if (bodyLeftAligned) return 'left'
  }
  if (lines.length === 2 && first.x > lines[1].x) {
    const fontSize = first.fontSize ?? lines[1].fontSize ?? 12
    const indentPt = (first.x - lines[1].x) * pageWidth
    if (indentPt >= fontSize * 0.5 && indentPt <= fontSize * 3
      && /[A-Za-z\u4e00-\u9fff]{2,}/.test(first.text)) {
      return 'left'
    }
  }
  if (rightHits > leftHits && rightHits >= lines.length - 2) return 'right'
  if (leftHits >= lines.length - 2) return 'left'
  return 'left'
}

/** Split a MuPDF text block at columns, paragraph gaps, or changes of body style. */
export function textParagraphs(
  lines: PdfTextLine[],
  pageWidth: number,
  pageHeight: number,
  blockAlign?: PdfTextAlign,
): PdfTextParagraph[] {
  const align = blockAlign ?? inferBlockAlign(lines, pageWidth)
  const anchor = (line: PdfTextLine) => {
    if (align === 'right') return line.x + line.width
    if (align === 'center') return line.x + line.width / 2
    return line.x
  }
  const groups: PdfTextLine[][] = []
  for (const line of lines) {
    const group = groups.at(-1)
    const previous = group?.at(-1)
    const fontSize = line.fontSize ?? 12
    const baseline = (item: PdfTextLine) => item.y * pageHeight + (item.baseline ?? 0)
    const advance = previous ? baseline(line) - baseline(previous) : 0
    const anchorDelta = previous ? Math.abs(anchor(line) - anchor(previous)) * pageWidth : 0
    const sameStyle = previous && previous.fontFamily === line.fontFamily
      && Math.abs((previous.fontSize ?? 12) - fontSize) <= 0.15
      && previous.fontBold === line.fontBold && previous.fontItalic === line.fontItalic
      && previous.color === line.color
      && !previous.vertical && !line.vertical
      && (previous.angle ?? 0) === (line.angle ?? 0)
    // The first line may be indented. Later lines should share a left edge.
    const aligned = group && anchorDelta <= fontSize * (align === 'left' && group.length === 1 ? 3 : 0.25)
    const overlaps = previous && Math.min(previous.x + previous.width, line.x + line.width)
      > Math.max(previous.x, line.x)
    const previousAdvance = group && group.length > 1
      ? baseline(previous!) - baseline(group[group.length - 2]) : advance
    if (group && sameStyle && aligned && overlaps
      && advance >= fontSize * 0.75 && advance <= fontSize * 2.2
      && Math.abs(advance - previousAdvance) <= fontSize * 0.3) {
      group.push(line)
    } else {
      groups.push([line])
    }
  }
  return groups.map((group) => {
    const first = group[0]
    const last = group[group.length - 1]
    const x = Math.min(...group.map((line) => line.x))
    const y = Math.min(...group.map((line) => line.y))
    // When a MuPDF block splits into independent columns/paragraphs (e.g. a label
    // column and a numeric table cell on the same baseline), infer each group's
    // alignment independently rather than forcing the multi-column block's 'left'.
    const groupAlign = groups.length > 1 ? inferBlockAlign(group, pageWidth) : align
    return {
      ...first,
      x,
      y,
      width: Math.max(...group.map((line) => line.x + line.width)) - x,
      height: Math.max(...group.map((line) => line.y + line.height)) - y,
      text: group.map((line) => line.text).join('\n'),
      lineSpans: group.map((line) => (
        line.spans && line.spans.length > 0
          ? line.spans
          : [{ text: line.text, color: line.color, bold: line.fontBold, italic: line.fontItalic }]
      )),
      baseline: (first.baseline ?? 0) + (first.y - y) * pageHeight,
      lineHeight: group.length > 1
        ? ((last.y - first.y) * pageHeight + (last.baseline ?? 0) - (first.baseline ?? 0)) / (group.length - 1)
        : undefined,
      firstLineIndent: groupAlign === 'left' ? (first.x - x) * pageWidth : 0,
      align: groupAlign,
      lines: group,
    }
  })
}
