import type {
  PdfNormalizedQuad,
  PdfNormalizedRect,
  PdfPageInfo,
  PdfRotation,
  PdfTextLine,
} from './mupdf-protocol'

export interface PdfNormalizedPoint {
  x: number
  y: number
}

export interface PdfNormalizedSegment {
  x1: number
  y1: number
  x2: number
  y2: number
}

function clampUnit(value: number): number {
  return Math.min(Math.max(value, 0), 1)
}

export function normalizePdfRect(rect: PdfNormalizedRect): PdfNormalizedRect {
  const width = Math.min(Math.max(rect.width, 0), 1)
  const height = Math.min(Math.max(rect.height, 0), 1)
  return {
    x: Math.min(clampUnit(rect.x), 1 - width),
    y: Math.min(clampUnit(rect.y), 1 - height),
    width,
    height,
  }
}

export function pdfViewSize(
  page: Pick<PdfPageInfo, 'width' | 'height'>,
  rotation: PdfRotation,
): { width: number; height: number } {
  return rotation === 90 || rotation === 270
    ? { width: page.height, height: page.width }
    : { width: page.width, height: page.height }
}

export function pdfCanonicalToViewRect(
  value: PdfNormalizedRect,
  rotation: PdfRotation,
): PdfNormalizedRect {
  const rect = normalizePdfRect(value)
  switch (rotation) {
    case 90:
      return {
        x: 1 - rect.y - rect.height,
        y: rect.x,
        width: rect.height,
        height: rect.width,
      }
    case 180:
      return {
        x: 1 - rect.x - rect.width,
        y: 1 - rect.y - rect.height,
        width: rect.width,
        height: rect.height,
      }
    case 270:
      return {
        x: rect.y,
        y: 1 - rect.x - rect.width,
        width: rect.height,
        height: rect.width,
      }
    default:
      return rect
  }
}


export function pdfViewToCanonicalRect(
  value: PdfNormalizedRect,
  rotation: PdfRotation,
): PdfNormalizedRect {
  const rect = normalizePdfRect(value)
  switch (rotation) {
    case 90:
      return normalizePdfRect({
        x: rect.y,
        y: 1 - rect.x - rect.width,
        width: rect.height,
        height: rect.width,
      })
    case 180:
      return normalizePdfRect({
        x: 1 - rect.x - rect.width,
        y: 1 - rect.y - rect.height,
        width: rect.width,
        height: rect.height,
      })
    case 270:
      return normalizePdfRect({
        x: 1 - rect.y - rect.height,
        y: rect.x,
        width: rect.height,
        height: rect.width,
      })
    default:
      return rect
  }
}

const ROTATE_EDGE_CW: Record<'n' | 'e' | 's' | 'w', 'n' | 'e' | 's' | 'w'> = {
  n: 'e',
  e: 's',
  s: 'w',
  w: 'n',
}

/** Map a canonical resize handle corner (`nw`, `e`, ...) to view-space directions under page rotation. */
export function rotateResizeCorner(corner: string, rotation: PdfRotation): string {
  const steps = ((rotation / 90) % 4 + 4) % 4
  if (steps === 0) return corner
  let vertical = ''
  let horizontal = ''
  for (const ch of corner) {
    if (ch !== 'n' && ch !== 'e' && ch !== 's' && ch !== 'w') continue
    let dir: 'n' | 'e' | 's' | 'w' = ch
    for (let i = 0; i < steps; i += 1) dir = ROTATE_EDGE_CW[dir]
    if (dir === 'n' || dir === 's') vertical = dir
    else horizontal = dir
  }
  return `${vertical}${horizontal}`
}

/** Axis-aligned bounding box of a normalized 4-vertex quad (used for hit targets and selection rings). */
export function pdfQuadToRect(quad: PdfNormalizedQuad): PdfNormalizedRect {
  const minX = clampUnit(Math.min(quad[0], quad[2], quad[4], quad[6]))
  const maxX = clampUnit(Math.max(quad[0], quad[2], quad[4], quad[6]))
  const minY = clampUnit(Math.min(quad[1], quad[3], quad[5], quad[7]))
  const maxY = clampUnit(Math.max(quad[1], quad[3], quad[5], quad[7]))
  return {
    x: minX,
    y: minY,
    width: Math.max(0.002, maxX - minX),
    height: Math.max(0.002, maxY - minY),
  }
}

const POINT_ON_SEGMENT_EPSILON = 1e-9

function isPointOnSegment(
  point: PdfNormalizedPoint,
  start: PdfNormalizedPoint,
  end: PdfNormalizedPoint,
): boolean {
  const minX = Math.min(start.x, end.x) - POINT_ON_SEGMENT_EPSILON
  const maxX = Math.max(start.x, end.x) + POINT_ON_SEGMENT_EPSILON
  const minY = Math.min(start.y, end.y) - POINT_ON_SEGMENT_EPSILON
  const maxY = Math.max(start.y, end.y) + POINT_ON_SEGMENT_EPSILON
  if (point.x < minX || point.x > maxX || point.y < minY || point.y > maxY) {
    return false
  }
  const dx = end.x - start.x
  const dy = end.y - start.y
  const length = Math.hypot(dx, dy)
  if (length <= POINT_ON_SEGMENT_EPSILON) {
    return Math.hypot(point.x - start.x, point.y - start.y) <= POINT_ON_SEGMENT_EPSILON
  }
  const cross = Math.abs((point.x - start.x) * dy - (point.y - start.y) * dx)
  return cross / length <= POINT_ON_SEGMENT_EPSILON
}

/** Check whether a normalized point lies inside (or on the boundary of) a normalized rect. */
export function isPointInPdfRect(
  point: PdfNormalizedPoint,
  rect: PdfNormalizedRect,
): boolean {
  if (!Number.isFinite(point.x) || !Number.isFinite(point.y)) {
    return false
  }
  const normalized = normalizePdfRect(rect)
  return (
    point.x >= normalized.x - POINT_ON_SEGMENT_EPSILON
    && point.x <= normalized.x + normalized.width + POINT_ON_SEGMENT_EPSILON
    && point.y >= normalized.y - POINT_ON_SEGMENT_EPSILON
    && point.y <= normalized.y + normalized.height + POINT_ON_SEGMENT_EPSILON
  )
}

/** Check whether a normalized point lies inside (or on the boundary of) a normalized 4-vertex quad. */
export function isPointInPdfQuad(
  point: PdfNormalizedPoint,
  quad: PdfNormalizedQuad,
): boolean {
  if (!Number.isFinite(point.x) || !Number.isFinite(point.y)) {
    return false
  }
  const poly = pdfQuadPolygonPoints(quad)
  let twiceArea = 0
  for (let i = 0; i < poly.length; i += 1) {
    const current = poly[i]!
    const next = poly[(i + 1) % poly.length]!
    twiceArea += current.x * next.y - next.x * current.y
  }
  if (Math.abs(twiceArea) < 1e-12) {
    return isPointInPdfRect(point, pdfQuadToRect(quad))
  }
  let inside = false
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i, i += 1) {
    const a = poly[i]!
    const b = poly[j]!
    if (isPointOnSegment(point, a, b)) {
      return true
    }
    const intersects = (a.y > point.y) !== (b.y > point.y)
      && point.x < ((b.x - a.x) * (point.y - a.y)) / (b.y - a.y) + a.x
    if (intersects) {
      inside = !inside
    }
  }
  return inside
}

/** Quad vertices in perimeter polygon order (TL -> TR -> BR -> BL) for SVG highlight fill. */
export function pdfQuadPolygonPoints(
  quad: PdfNormalizedQuad,
): [PdfNormalizedPoint, PdfNormalizedPoint, PdfNormalizedPoint, PdfNormalizedPoint] {
  return [
    { x: quad[0], y: quad[1] },
    { x: quad[2], y: quad[3] },
    { x: quad[6], y: quad[7] },
    { x: quad[4], y: quad[5] },
  ]
}

/**
 * Underline segment along the quad's baseline edge `(P2 -> P3)`, optionally inset
 * slightly toward the top edge `(P0 -> P1)` to align with MuPDF's underline position.
 */
export function pdfQuadUnderlineSegment(
  quad: PdfNormalizedQuad,
  insetRatio = 0.1,
): PdfNormalizedSegment {
  const inset = Math.min(Math.max(insetRatio, 0), 0.5)
  return {
    x1: clampUnit(quad[4] + inset * (quad[0] - quad[4])),
    y1: clampUnit(quad[5] + inset * (quad[1] - quad[5])),
    x2: clampUnit(quad[6] + inset * (quad[2] - quad[6])),
    y2: clampUnit(quad[7] + inset * (quad[3] - quad[7])),
  }
}

/** StrikeOut midline connecting the left-edge midpoint `(P0+P2)/2` to the right-edge midpoint `(P1+P3)/2`. */
export function pdfQuadStrikeoutSegment(quad: PdfNormalizedQuad): PdfNormalizedSegment {
  return {
    x1: clampUnit((quad[0] + quad[4]) / 2),
    y1: clampUnit((quad[1] + quad[5]) / 2),
    x2: clampUnit((quad[2] + quad[6]) / 2),
    y2: clampUnit((quad[3] + quad[7]) / 2),
  }
}

export function pdfViewToCanonicalPoint(
  point: PdfNormalizedPoint,
  rotation: PdfRotation,
): PdfNormalizedPoint {
  const x = clampUnit(point.x)
  const y = clampUnit(point.y)
  switch (rotation) {
    case 90:
      return { x: y, y: 1 - x }
    case 180:
      return { x: 1 - x, y: 1 - y }
    case 270:
      return { x: 1 - y, y: x }
    default:
      return { x, y }
  }
}

export function pdfViewToCanonicalQuad(
  quad: PdfNormalizedQuad,
  rotation: PdfRotation,
): PdfNormalizedQuad {
  const p0 = pdfViewToCanonicalPoint({ x: quad[0], y: quad[1] }, rotation)
  const p1 = pdfViewToCanonicalPoint({ x: quad[2], y: quad[3] }, rotation)
  const p2 = pdfViewToCanonicalPoint({ x: quad[4], y: quad[5] }, rotation)
  const p3 = pdfViewToCanonicalPoint({ x: quad[6], y: quad[7] }, rotation)
  return [p0.x, p0.y, p1.x, p1.y, p2.x, p2.y, p3.x, p3.y]
}

/**
 * Build an ISO 32000-1 / MuPDF `QuadPoints` vertex sequence `[TL, TR, BL, BR]`
 * for a normalized bounding box whose text runs at cardinal angle `0 | 90 | 180 | 270`.
 */
export function pdfRectToOrientedQuad(
  value: PdfNormalizedRect,
  angle: PdfRotation = 0,
): PdfNormalizedQuad {
  const rect = normalizePdfRect(value)
  const x0 = rect.x
  const y0 = rect.y
  const x1 = Math.min(1, rect.x + rect.width)
  const y1 = Math.min(1, rect.y + rect.height)
  switch (angle) {
    case 90:
      return [x1, y0, x1, y1, x0, y0, x0, y1]
    case 180:
      return [x1, y1, x0, y1, x1, y0, x0, y0]
    case 270:
      return [x0, y1, x0, y0, x1, y1, x1, y0]
    default:
      return [x0, y0, x1, y0, x0, y1, x1, y1]
  }
}

export type PdfTextLineOrientationSource = Pick<
  PdfTextLine,
  'x' | 'y' | 'width' | 'height' | 'angle' | 'vertical'
>

/**
 * Resolve the canonical text orientation (`0 | 90 | 180 | 270`) for a selection
 * rect by finding the text line with the largest positive overlap area.
 */
export function resolvePdfTextAngleForRect(
  canonicalRect: PdfNormalizedRect,
  lines: readonly PdfTextLineOrientationSource[] | undefined,
): PdfRotation | undefined {
  if (!lines || lines.length === 0) {
    return undefined
  }
  const rx0 = canonicalRect.x
  const ry0 = canonicalRect.y
  const rx1 = rx0 + canonicalRect.width
  const ry1 = ry0 + canonicalRect.height
  let bestLine: PdfTextLineOrientationSource | null = null
  let bestOverlap = 0
  for (const line of lines) {
    const overlapW = Math.min(rx1, line.x + line.width) - Math.max(rx0, line.x)
    const overlapH = Math.min(ry1, line.y + line.height) - Math.max(ry0, line.y)
    if (overlapW <= 0 || overlapH <= 0) {
      continue
    }
    const overlapArea = overlapW * overlapH
    if (overlapArea > bestOverlap) {
      bestOverlap = overlapArea
      bestLine = line
    }
  }
  if (!bestLine) {
    return undefined
  }
  if (bestLine.angle === 0 || bestLine.angle === 90 || bestLine.angle === 180 || bestLine.angle === 270) {
    return bestLine.angle
  }
  if (bestLine.vertical === true) {
    return 90
  }
  return 0
}

/**
 * Convert a viewport-space selection rectangle into a canonical `PdfNormalizedQuad`
 * honoring both temporary view rotation and the underlying text line orientation.
 */
export function pdfSelectionViewRectToCanonicalQuad(
  viewRect: PdfNormalizedRect,
  viewRotation: PdfRotation,
  textAngle?: PdfRotation,
): PdfNormalizedQuad {
  const viewAngle: PdfRotation = textAngle === undefined
    ? 0
    : (((textAngle + viewRotation) % 360) as PdfRotation)
  const viewQuad = pdfRectToOrientedQuad(viewRect, viewAngle)
  return pdfViewToCanonicalQuad(viewQuad, viewRotation)
}
