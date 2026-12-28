import type { PdfNormalizedRect, PdfRotation, PdfSearchMatch } from './mupdf-protocol'
import { pdfCanonicalToViewRect } from './pdf-coordinates'

export const DEFAULT_PDF_SEARCH_MAX_HITS = 1_000
export const MAX_PDF_SEARCH_MAX_HITS = 5_000

/**
 * Convert an 8-element MuPDF quad `[ul_x, ul_y, ur_x, ur_y, ll_x, ll_y, lr_x, lr_y]`
 * into a `[minX, minY, maxX, maxY]` bounding box.
 */
export function quadToBBox(quad: readonly number[]): [number, number, number, number] | null {
  if (quad.length < 8) return null
  const x0 = quad[0]
  const y0 = quad[1]
  const x1 = quad[2]
  const y1 = quad[3]
  const x2 = quad[4]
  const y2 = quad[5]
  const x3 = quad[6]
  const y3 = quad[7]
  if (
    !Number.isFinite(x0) || !Number.isFinite(y0)
    || !Number.isFinite(x1) || !Number.isFinite(y1)
    || !Number.isFinite(x2) || !Number.isFinite(y2)
    || !Number.isFinite(x3) || !Number.isFinite(y3)
  ) {
    return null
  }
  return [
    Math.min(x0, x1, x2, x3),
    Math.min(y0, y1, y2, y3),
    Math.max(x0, x1, x2, x3),
    Math.max(y0, y1, y2, y3),
  ]
}

/**
 * Normalize a MuPDF quad against a page's CropBox bounds `[bx0, by0, bx1, by1]`
 * into canonical 0..1 coordinates. Returns null for invalid or zero-area quads.
 */
export function normalizeQuadToRect(
  quad: readonly number[],
  bounds: readonly [number, number, number, number],
): PdfNormalizedRect | null {
  const bbox = quadToBBox(quad)
  if (!bbox) return null
  const pageWidth = bounds[2] - bounds[0]
  const pageHeight = bounds[3] - bounds[1]
  if (!Number.isFinite(pageWidth) || !Number.isFinite(pageHeight) || pageWidth <= 0 || pageHeight <= 0) {
    return null
  }
  const x0 = Math.min(Math.max((bbox[0] - bounds[0]) / pageWidth, 0), 1)
  const y0 = Math.min(Math.max((bbox[1] - bounds[1]) / pageHeight, 0), 1)
  const x1 = Math.min(Math.max((bbox[2] - bounds[0]) / pageWidth, 0), 1)
  const y1 = Math.min(Math.max((bbox[3] - bounds[1]) / pageHeight, 0), 1)
  const width = Math.max(0, x1 - x0)
  const height = Math.max(0, y1 - y0)
  if (width <= 0 || height <= 0) return null
  return { x: x0, y: y0, width, height }
}

/**
 * Step forward (+1) or backward (-1) through search matches with wrap-around.
 */
export function stepPdfSearchIndex(currentIndex: number, total: number, delta: 1 | -1): number {
  if (total <= 0) return -1
  if (currentIndex < 0 || currentIndex >= total) {
    return delta > 0 ? 0 : total - 1
  }
  return (currentIndex + delta + total) % total
}

/**
 * Pick the initial active match index: first match on or after `currentPageIndex`,
 * wrapping around to 0 when all matches precede `currentPageIndex`.
 */
export function findInitialMatchIndex(
  matches: readonly PdfSearchMatch[],
  currentPageIndex: number,
): number {
  if (matches.length === 0) return -1
  const found = matches.findIndex((match) => match.pageIndex >= currentPageIndex)
  return found >= 0 ? found : 0
}

export interface PdfPageSearchMatch {
  matchIndex: number
  rects: PdfNormalizedRect[]
}

/**
 * Group document-wide matches by `pageIndex` while retaining each match's global index.
 */
export function groupPdfMatchesByPage(
  matches: readonly PdfSearchMatch[],
): Map<number, PdfPageSearchMatch[]> {
  const byPage = new Map<number, PdfPageSearchMatch[]>()
  for (let matchIndex = 0; matchIndex < matches.length; matchIndex += 1) {
    const match = matches[matchIndex]!
    let bucket = byPage.get(match.pageIndex)
    if (!bucket) {
      bucket = []
      byPage.set(match.pageIndex, bucket)
    }
    bucket.push({ matchIndex, rects: match.rects })
  }
  return byPage
}

/**
 * Compute target scrollTop to bring a canonical match rect comfortably into the viewport
 * under the active viewer rotation.
 */
export function computeMatchScrollTop(
  pageTop: number,
  pageHeight: number,
  rect: PdfNormalizedRect | undefined,
  rotation: PdfRotation,
  viewportHeight: number,
): number {
  if (!rect) return Math.max(0, pageTop - 16)
  const viewRect = pdfCanonicalToViewRect(rect, rotation)
  const matchTop = pageTop + viewRect.y * pageHeight
  const matchHeight = viewRect.height * pageHeight
  const offset = viewportHeight > 0
    ? Math.max(48, (viewportHeight - matchHeight) / 2)
    : 48
  return Math.max(0, Math.round(matchTop - offset))
}

/**
 * Compute target scrollLeft to bring a canonical match rect comfortably into the viewport
 * under the active viewer rotation, clamping to horizontal overflow bounds when known.
 */
export function computeMatchScrollLeft(
  pageLeft: number,
  pageWidth: number,
  rect: PdfNormalizedRect | undefined,
  rotation: PdfRotation,
  viewportWidth: number,
  scrollWidth?: number,
): number {
  const clamp = (value: number): number => {
    const nonNegative = Math.max(0, Math.round(value))
    if (scrollWidth !== undefined && Number.isFinite(scrollWidth) && viewportWidth > 0) {
      const maxScrollLeft = Math.max(0, Math.round(scrollWidth - viewportWidth))
      return Math.min(nonNegative, maxScrollLeft)
    }
    return nonNegative
  }
  if (!rect) return clamp(pageLeft - 16)
  const viewRect = pdfCanonicalToViewRect(rect, rotation)
  const matchLeft = pageLeft + viewRect.x * pageWidth
  const matchWidth = viewRect.width * pageWidth
  const offset = viewportWidth > 0
    ? Math.max(48, (viewportWidth - matchWidth) / 2)
    : 48
  return clamp(matchLeft - offset)
}
