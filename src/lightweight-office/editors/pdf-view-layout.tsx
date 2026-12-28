
import type { PdfNormalizedRect, PdfPageInfo, PdfRotation } from '../pdf/mupdf-protocol'
import { pdfViewSize } from '../pdf/pdf-coordinates'
import { clampZoom } from '../pdf/pdf-viewer-utils'
import type { PdfFitMode, PdfPageLayout } from '../components/PdfToolbar'

const MAX_PAGE_CSS_WIDTH = 896

export const CONTAINER_H_PADDING = 32

export const CONTAINER_PADDING = CONTAINER_H_PADDING / 2

export const PAGE_GAP = 16

export interface PdfLayoutPageBand {
  index: number
  top: number
  height: number
  bottom: number
}

export interface PdfScrollAnchor {
  pageIndex: number
  /** Normalized vertical offset inside the anchored page, clamped to [0, 1]. */
  offsetRatio: number
  /**
   * - 'center': `offsetRatio` tracks the viewport center (`scrollTop + clientHeight / 2`).
   * - 'top': align viewport top to `band.top - PAGE_GAP` (used by explicit `goToPage` jumps).
   */
  align?: 'center' | 'top'
}

/**
 * Compute content-relative vertical page bands (px) matching the JSX layout:
 * scroller has `p-4` (`CONTAINER_PADDING = 16`), both `flex-col` and `grid`
 * gaps are `PAGE_GAP = 16`, and two-page rows (`grid-cols-2 items-start`)
 * advance by the taller page in each row.
 */
export function computePdfPageBands(
  pages: readonly PdfPageInfo[],
  rotation: PdfRotation,
  displayWidth: number,
  layout: PdfPageLayout,
): PdfLayoutPageBand[] {
  if (pages.length === 0) return []
  const heights = pages.map((page) => {
    const view = pdfViewSize(page, rotation)
    return Math.max(64, Math.round(displayWidth * view.height / view.width))
  })
  const bands: PdfLayoutPageBand[] = new Array(heights.length)
  let cursor = CONTAINER_PADDING
  if (layout === 'two') {
    for (let index = 0; index < heights.length; index += 2) {
      const leftHeight = heights[index]
      const rightHeight = heights[index + 1]
      const rowHeight = Math.max(leftHeight, rightHeight ?? 0)
      bands[index] = {
        index,
        top: cursor,
        height: leftHeight,
        bottom: cursor + leftHeight,
      }
      if (rightHeight !== undefined) {
        bands[index + 1] = {
          index: index + 1,
          top: cursor,
          height: rightHeight,
          bottom: cursor + rightHeight,
        }
      }
      cursor += rowHeight + PAGE_GAP
    }
  } else {
    for (let index = 0; index < heights.length; index += 1) {
      const height = heights[index]
      bands[index] = {
        index,
        top: cursor,
        height,
        bottom: cursor + height,
      }
      cursor += height + PAGE_GAP
    }
  }
  return bands
}

function clampUnit(value: number): number {
  if (!Number.isFinite(value)) return 0
  return Math.min(1, Math.max(0, value))
}

function rowBoundsAt(
  bands: readonly PdfLayoutPageBand[],
  index: number,
): { start: number; end: number; top: number; bottom: number } {
  const top = bands[index].top
  const start = index > 0 && bands[index - 1].top === top ? index - 1 : index
  const end = index + 1 < bands.length && bands[index + 1].top === top ? index + 1 : index
  let bottom = bands[start].bottom
  for (let i = start + 1; i <= end; i += 1) {
    if (bands[i].bottom > bottom) bottom = bands[i].bottom
  }
  return { start, end, top, bottom }
}

function pickRowPage(
  bands: readonly PdfLayoutPageBand[],
  row: { start: number; end: number },
  viewCenter: number,
  preferredPageIndex?: number,
): PdfLayoutPageBand {
  if (
    preferredPageIndex !== undefined
    && preferredPageIndex >= row.start
    && preferredPageIndex <= row.end
  ) {
    const preferred = bands[preferredPageIndex]
    if (viewCenter >= preferred.top && viewCenter <= preferred.bottom) {
      return preferred
    }
  }
  for (let i = row.start; i <= row.end; i += 1) {
    if (viewCenter >= bands[i].top && viewCenter <= bands[i].bottom) {
      return bands[i]
    }
  }
  // When viewCenter is outside all bands in the row (e.g. above first row or below last row),
  // prefer `preferredPageIndex` if it belongs to this row, otherwise the tallest page in the row.
  if (
    preferredPageIndex !== undefined
    && preferredPageIndex >= row.start
    && preferredPageIndex <= row.end
  ) {
    return bands[preferredPageIndex]
  }
  let tallest = bands[row.start]
  for (let i = row.start + 1; i <= row.end; i += 1) {
    if (bands[i].height > tallest.height) tallest = bands[i]
  }
  return tallest
}

/**
 * Capture the page-relative vertical anchor at the viewport center using O(log N)
 * binary search over `bands` (no DOM traversal). Handles two-page rows with unequal
 * page heights and viewport centers falling inside a `PAGE_GAP`.
 */
export function capturePdfScrollAnchor(
  bands: readonly PdfLayoutPageBand[],
  scrollTop: number,
  clientHeight: number,
  preferredPageIndex?: number,
): PdfScrollAnchor | null {
  if (bands.length === 0) return null
  const viewCenter = scrollTop + clientHeight / 2

  // Binary search for the first band whose row bottom is >= viewCenter.
  let lo = 0
  let hi = bands.length
  while (lo < hi) {
    const mid = (lo + hi) >>> 1
    const row = rowBoundsAt(bands, mid)
    if (row.bottom < viewCenter) {
      lo = mid + 1
    } else {
      hi = mid
    }
  }

  if (lo >= bands.length) {
    const lastRow = rowBoundsAt(bands, bands.length - 1)
    const band = pickRowPage(bands, lastRow, lastRow.bottom, preferredPageIndex)
    return { pageIndex: band.index, offsetRatio: 1, align: 'center' }
  }

  const row = rowBoundsAt(bands, lo)
  if (viewCenter < row.top) {
    // Above the first page
    if (row.start === 0) {
      const band = pickRowPage(bands, row, row.top, preferredPageIndex)
      return { pageIndex: band.index, offsetRatio: 0, align: 'center' }
    }
    // Inside the PAGE_GAP between the previous row and `row`
    const prevRow = rowBoundsAt(bands, row.start - 1)
    const distToPrev = viewCenter - prevRow.bottom
    const distToNext = row.top - viewCenter
    if (distToPrev <= distToNext) {
      const band = pickRowPage(bands, prevRow, prevRow.bottom, preferredPageIndex)
      return { pageIndex: band.index, offsetRatio: 1, align: 'center' }
    }
    const band = pickRowPage(bands, row, row.top, preferredPageIndex)
    return { pageIndex: band.index, offsetRatio: 0, align: 'center' }
  }

  const band = pickRowPage(bands, row, viewCenter, preferredPageIndex)
  const ratio = band.height > 0 ? (viewCenter - band.top) / band.height : 0
  return {
    pageIndex: band.index,
    offsetRatio: clampUnit(ratio),
    align: 'center',
  }
}

/**
 * Resolve the target `scrollTop` for `anchor` against the new `bands` geometry,
 * clamped to the valid scroll range `[0, maxScrollTop]`.
 */
export function resolvePdfScrollTop(
  bands: readonly PdfLayoutPageBand[],
  anchor: PdfScrollAnchor,
  clientHeight: number,
  scrollHeight?: number,
): number {
  if (bands.length === 0) return 0
  const pageIndex = Math.min(Math.max(Math.round(anchor.pageIndex), 0), bands.length - 1)
  const band = bands[pageIndex]
  const rawTop = anchor.align === 'top'
    ? band.top - PAGE_GAP
    : band.top + clampUnit(anchor.offsetRatio) * band.height - clientHeight / 2

  const lastRow = rowBoundsAt(bands, bands.length - 1)
  const effectiveScrollHeight = (
    scrollHeight !== undefined && Number.isFinite(scrollHeight) && scrollHeight > 0
  )
    ? scrollHeight
    : lastRow.bottom + CONTAINER_PADDING
  const maxScrollTop = Math.max(0, effectiveScrollHeight - Math.max(0, clientHeight))
  return Math.min(maxScrollTop, Math.max(0, rawTop))
}

function pdfContentWidth(displayWidth: number, layout: PdfPageLayout): number {
  return layout === 'two' ? displayWidth * 2 + PAGE_GAP : displayWidth
}

/**
 * Map horizontal `scrollLeft` across a `displayWidth` (and optional `layout`) change
 * by subtracting container horizontal padding and `mx-auto` centering margin before
 * scaling the viewport center relative to the page content width.
 */
export function resolvePdfScrollLeft(
  scrollLeft: number,
  clientWidth: number,
  previousDisplayWidth: number,
  nextDisplayWidth: number,
  previousLayout: PdfPageLayout,
  nextLayout: PdfPageLayout = previousLayout,
): number {
  if (previousDisplayWidth <= 0 || nextDisplayWidth <= 0 || clientWidth <= 0) {
    return Math.max(0, scrollLeft)
  }
  const prevContentWidth = pdfContentWidth(previousDisplayWidth, previousLayout)
  const nextContentWidth = pdfContentWidth(nextDisplayWidth, nextLayout)
  if (prevContentWidth <= 0 || nextContentWidth <= 0) {
    return Math.max(0, scrollLeft)
  }
  const innerWidth = Math.max(0, clientWidth - CONTAINER_H_PADDING)
  const prevContentLeft = CONTAINER_PADDING + Math.max(0, (innerWidth - prevContentWidth) / 2)
  const nextContentLeft = CONTAINER_PADDING + Math.max(0, (innerWidth - nextContentWidth) / 2)
  const ratioX = (scrollLeft + clientWidth / 2 - prevContentLeft) / prevContentWidth
  const rawScrollLeft = nextContentLeft + ratioX * nextContentWidth - clientWidth / 2
  const maxScrollLeft = Math.max(0, nextContentWidth + CONTAINER_H_PADDING - clientWidth)
  return Math.min(maxScrollLeft, Math.max(0, rawScrollLeft))
}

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
