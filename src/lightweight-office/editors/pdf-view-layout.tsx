
import type { PdfNormalizedRect, PdfRotation } from '../pdf/mupdf-protocol'

const MAX_PAGE_CSS_WIDTH = 896

export const CONTAINER_H_PADDING = 32

export const PAGE_GAP = 16

export function basePageWidth(clientWidth: number): number {
  return Math.max(64, Math.min(MAX_PAGE_CSS_WIDTH, clientWidth - CONTAINER_H_PADDING))
}

export function isPdfTextInVisibleBand(
  entry: PdfNormalizedRect, rotation: PdfRotation, band: { top: number; height: number } | undefined,
  viewport: { top: number; bottom: number }, overscan: number,
): boolean {
  if (!band) return true
  let top: number
  let bottom: number
  switch (rotation) {
    case 90: top = entry.x; bottom = entry.x + entry.width; break
    case 270: top = 1 - (entry.x + entry.width); bottom = 1 - entry.x; break
    case 180: top = 1 - (entry.y + entry.height); bottom = 1 - entry.y; break
    default: top = entry.y; bottom = entry.y + entry.height
  }
  return band.top + bottom * band.height >= viewport.top - overscan
    && band.top + top * band.height <= viewport.bottom + overscan
}
