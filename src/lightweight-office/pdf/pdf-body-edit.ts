import type {
  PdfNormalizedRect,
  PdfPageInfo,
  PdfTextAnnotationRecord,
  PdfTextLine,
  PdfTextParagraph,
} from './mupdf-protocol'
import { normalizePdfRect } from './pdf-coordinates'
import { measureBodyEditMinSizePt } from './pdf-text-layout'

const BODY_BOUNDS_PAGE_MARGIN = 0.004
const BODY_BOUNDS_EXPAND_EPSILON = 1e-4

export interface ExpandBodyReplacementBoundsResult {
  rect: PdfNormalizedRect
  expandedWidth: boolean
  expandedHeight: boolean
  wrappedOverflow: boolean
}

/**
 * Single source of truth for whether a PDF body paragraph can be safely
 * edited/replaced in place as horizontal 0-degree text.
 * Excludes vertical writing mode and any non-0 normalized rotation (90/180/270).
 */
export function isEditablePdfBodyParagraph(
  paragraph: Pick<PdfTextLine, 'vertical' | 'angle'>,
): boolean {
  if (paragraph.vertical) {
    return false
  }
  if (paragraph.angle === undefined) {
    return true
  }
  if (!Number.isFinite(paragraph.angle)) {
    return false
  }
  const normalizedAngle = ((paragraph.angle % 360) + 360) % 360
  return normalizedAngle === 0
}

/**
 * Expand a body replacement text box from `baseRect` so `sourceLines` fit
 * without clipping trailing glyphs or overflow lines, while clamping to `[0, 1]`.
 */
export function expandBodyReplacementBounds(
  baseRect: PdfNormalizedRect,
  record: PdfTextAnnotationRecord,
  sourceLines: readonly string[],
  pageSize: Pick<PdfPageInfo, 'width' | 'height'>,
): ExpandBodyReplacementBoundsResult {
  const normalizedBase = normalizePdfRect(baseRect)
  if (pageSize.width <= 0 || pageSize.height <= 0) {
    return {
      rect: normalizedBase,
      expandedWidth: false,
      expandedHeight: false,
      wrappedOverflow: false,
    }
  }

  const { widthPt, heightPt } = measureBodyEditMinSizePt(record, [...sourceLines])
  const neededW = widthPt > 0 ? (widthPt + 4) / pageSize.width : 0
  let nextRect: PdfNormalizedRect = { ...normalizedBase }

  if (neededW > normalizedBase.width) {
    if (record.align === 'right') {
      const right = normalizedBase.x + normalizedBase.width
      const nextX = Math.max(BODY_BOUNDS_PAGE_MARGIN, right - neededW)
      const nextW = Math.min(
        1 - nextX - BODY_BOUNDS_PAGE_MARGIN,
        Math.max(normalizedBase.width, right - nextX, neededW),
      )
      nextRect = {
        ...nextRect,
        x: nextX,
        width: Math.max(normalizedBase.width, nextW),
      }
    } else if (record.align === 'center') {
      const center = normalizedBase.x + normalizedBase.width / 2
      const targetW = Math.min(1 - BODY_BOUNDS_PAGE_MARGIN * 2, neededW)
      const nextX = Math.min(
        Math.max(BODY_BOUNDS_PAGE_MARGIN, center - targetW / 2),
        1 - targetW - BODY_BOUNDS_PAGE_MARGIN,
      )
      nextRect = {
        ...nextRect,
        x: nextX,
        width: Math.max(normalizedBase.width, targetW),
      }
    } else {
      const maxW = Math.max(normalizedBase.width, 1 - normalizedBase.x - BODY_BOUNDS_PAGE_MARGIN)
      nextRect = {
        ...nextRect,
        width: Math.min(maxW, neededW),
      }
    }
  }

  const wrappedOverflow = neededW > nextRect.width + BODY_BOUNDS_EXPAND_EPSILON
  let neededH = heightPt > 0 ? heightPt / pageSize.height : 0
  if (wrappedOverflow && sourceLines.length > 0 && nextRect.width > 0) {
    const availableWidthPt = Math.max(1, nextRect.width * pageSize.width - 4)
    const fontSize = record.fontSize
    const lineHeight = record.lineHeight ?? fontSize * 1.2
    const estimatedVisualLines = Math.max(
      sourceLines.length,
      Math.ceil(widthPt / availableWidthPt),
    )
    if (estimatedVisualLines > 1) {
      const wrappedHeightPt = (record.baseline ?? fontSize)
        + (estimatedVisualLines - 1) * lineHeight
        + fontSize * 0.45
      neededH = Math.max(neededH, wrappedHeightPt / pageSize.height)
    }
  }

  const maxH = Math.max(normalizedBase.height, 1 - normalizedBase.y - BODY_BOUNDS_PAGE_MARGIN)
  if (neededH > nextRect.height + 0.001) {
    nextRect = {
      ...nextRect,
      height: Math.min(maxH, neededH),
    }
  }

  const clamped = normalizePdfRect(nextRect)
  return {
    rect: clamped,
    expandedWidth: clamped.width > normalizedBase.width + BODY_BOUNDS_EXPAND_EPSILON,
    expandedHeight: clamped.height > normalizedBase.height + BODY_BOUNDS_EXPAND_EPSILON,
    wrappedOverflow,
  }
}

/**
 * Only recover original PDF per-character tracking for unexpanded single-line
 * horizontal replacements of similar length, so longer replacements do not get
 * squeezed by negative tracking derived from the original short box.
 */
export function shouldComputeBodyLetterSpacing(
  paragraph: Pick<PdfTextParagraph, 'vertical' | 'angle' | 'text' | 'lines'>,
  nextLines: readonly string[],
  boundsExpanded: boolean,
): boolean {
  if (boundsExpanded || !isEditablePdfBodyParagraph(paragraph)) {
    return false
  }
  if (paragraph.lines.length !== 1 || nextLines.length !== 1) {
    return false
  }
  const origLen = Array.from(paragraph.text.trim()).length
  const nextLen = Array.from(nextLines[0].trim()).length
  if (origLen === 0 || nextLen === 0) {
    return false
  }
  const ratio = nextLen / origLen
  return ratio >= 0.5 && ratio <= 1.35
}
