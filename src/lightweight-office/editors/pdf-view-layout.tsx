
import type { PdfNormalizedRect, PdfPageInfo, PdfRotation } from '../pdf/mupdf-protocol'
import { pdfViewSize } from '../pdf/pdf-coordinates'
import { clampZoom } from '../pdf/pdf-viewer-utils'
import type { PdfFitMode, PdfPageLayout } from '../components/PdfToolbar'

const MAX_PAGE_CSS_WIDTH = 896

export const CONTAINER_H_PADDING = 32

export const PAGE_GAP = 16

/**
 * Compute the target page when stepping backward (`-1`) or forward (`1`).
 * In two-page spread layout, align to the current spread's odd start page
 * and step by ±2 so navigation advances to the adjacent spread row instead
 * of landing on the paired page in the same row.
 */
export function stepPdfPage(
  currentPage: number,
  direction: -1 | 1,
  layout: PdfPageLayout,
): number {
  if (layout === 'two') {
    const spreadStart = currentPage % 2 === 0 ? currentPage - 1 : currentPage
    return spreadStart + direction * 2
  }
  return currentPage + direction
}

export function basePageWidth(clientWidth: number): number {
  return Math.max(64, Math.min(MAX_PAGE_CSS_WIDTH, clientWidth - CONTAINER_H_PADDING))
}

/** Use both viewport axes and the particular active page, not the last selected fit button. */
export function pdfFitZoom(
  mode: PdfFitMode, layout: PdfPageLayout, rotation: PdfRotation,
  page: PdfPageInfo | undefined, clientWidth: number, clientHeight: number,
): number | null {
  if (mode === 'custom' || !page) return null
  const insideWidth = clientWidth - CONTAINER_H_PADDING, insideHeight = clientHeight - CONTAINER_H_PADDING
  if (insideWidth <= 40 || insideHeight <= 40) return null
  const base = basePageWidth(clientWidth), view = pdfViewSize(page, rotation)
  const perPage = layout === 'two' ? (insideWidth - PAGE_GAP) / 2 : insideWidth
  const width = perPage / base
  return clampZoom(mode === 'width' ? width : Math.min(width, insideHeight * view.width / (base * view.height)))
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
