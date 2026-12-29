import { useEffect, useMemo } from 'react'
import { sameNumberArray } from '../pdf/pdf-viewer-utils'
import type { PdfPageInfo } from '../pdf/mupdf-protocol'

export interface PdfPageBand {
  index: number
  top: number
  bottom: number
}

export interface TextViewportBand {
  top: number
  bottom: number
}

export interface PageVisibilityResult {
  visible: number[]
  nearest: number
  visiblePages: number[]
  renderTargets: number[]
}

/**
 * Hysteresis threshold (px) around the last committed `textViewport`.
 * Set to half of `TEXT_LAYER_BUFFER` (800px) so visible text lines always keep
 * at least 400px of overscan while eliminating per-pixel React state updates.
 */
export const TEXT_VIEWPORT_HYSTERESIS_PX = 400

export function measurePageBands(element: HTMLElement): PdfPageBand[] {
  const viewport = element.getBoundingClientRect()
  const scrollTop = element.scrollTop
  const bands: PdfPageBand[] = []
  element.querySelectorAll<HTMLElement>('[data-page-num]').forEach((page) => {
    const index = Math.max(0, Number(page.dataset.pageNum) - 1)
    const rect = page.getBoundingClientRect()
    bands.push({
      index,
      top: rect.top - viewport.top + scrollTop,
      bottom: rect.bottom - viewport.top + scrollTop,
    })
  })
  bands.sort((a, b) => a.top - b.top || a.index - b.index)
  return bands
}

/**
 * Binary search over `bands` (sorted by `top`, then `index`) for the first
 * band whose row can intersect `viewTop` (`bottom >= viewTop`).
 * Handles two-page spreads where adjacent pages share identical `top` values
 * even when the left page is taller than the right page.
 */
export function findFirstIntersectingBand(
  bands: readonly PdfPageBand[],
  viewTop: number,
): number {
  let lo = 0
  let hi = bands.length
  while (lo < hi) {
    const mid = (lo + hi) >>> 1
    let effectiveBottom = bands[mid].bottom
    if (mid > 0 && bands[mid - 1].top === bands[mid].top && bands[mid - 1].bottom > effectiveBottom) {
      effectiveBottom = bands[mid - 1].bottom
    }
    if (effectiveBottom < viewTop) {
      lo = mid + 1
    } else {
      hi = mid
    }
  }
  return lo
}

export function computeRenderTargets(
  activeVisible: readonly number[],
  pageCount: number,
): number[] {
  if (activeVisible.length === 0 || pageCount <= 0) return []
  let first = activeVisible[0]
  let last = activeVisible[0]
  for (let i = 1; i < activeVisible.length; i += 1) {
    const idx = activeVisible[i]
    if (idx < first) first = idx
    if (idx > last) last = idx
  }
  // Order render targets center-out: visible pages first, then ±1, then ±2
  // so off-screen lookahead never blocks the page the user is looking at.
  const targets: number[] = []
  const seen = new Set<number>()
  const addTarget = (index: number) => {
    if (index >= 0 && index < pageCount && !seen.has(index)) {
      seen.add(index)
      targets.push(index)
    }
  }
  for (const index of activeVisible) addTarget(index)
  for (let delta = 1; delta <= 2; delta += 1) {
    addTarget(last + delta)
    addTarget(first - delta)
  }
  return targets
}

export function computeVisiblePageRange(
  bands: readonly PdfPageBand[],
  viewTop: number,
  viewBottom: number,
  fallbackNearest: number,
  pageCount: number,
): PageVisibilityResult {
  if (bands.length === 0) {
    const visiblePages = [fallbackNearest]
    return {
      visible: [],
      nearest: fallbackNearest,
      visiblePages,
      renderTargets: computeRenderTargets(visiblePages, pageCount),
    }
  }

  const start = findFirstIntersectingBand(bands, viewTop)
  const visible: number[] = []
  let end = start
  while (end < bands.length && bands[end].top <= viewBottom) {
    if (bands[end].bottom >= viewTop) {
      visible.push(bands[end].index)
    }
    end += 1
  }

  const viewCenter = (viewTop + viewBottom) / 2
  let nearest = fallbackNearest
  let nearestDistance = Number.POSITIVE_INFINITY
  // Evaluate intersecting pages plus up to 2 immediate boundary pages on each
  // side (covering both pages of an adjacent two-page spread row) in ascending
  // index order so tie-breaking and gap/boundary behavior match the linear scan.
  const candidateStart = Math.max(0, start - 2)
  const candidateEnd = Math.min(bands.length - 1, end + 1)
  for (let i = candidateStart; i <= candidateEnd; i += 1) {
    const band = bands[i]
    const distance = Math.abs((band.top + band.bottom) / 2 - viewCenter)
    if (
      distance < nearestDistance
      || (Math.abs(distance - nearestDistance) < 1e-3 && band.index === fallbackNearest)
    ) {
      nearest = band.index
      nearestDistance = Math.min(nearestDistance, distance)
    }
  }

  const visiblePages = visible.length > 0 ? visible : [nearest]
  return {
    visible,
    nearest,
    visiblePages,
    renderTargets: computeRenderTargets(visiblePages, pageCount),
  }
}

export function shouldUpdateTextViewport(
  previous: TextViewportBand | null,
  nextTop: number,
  nextBottom: number,
  hysteresis = TEXT_VIEWPORT_HYSTERESIS_PX,
): boolean {
  if (!previous) return true
  if (previous.top === nextTop && previous.bottom === nextBottom) return false
  if (previous.bottom - previous.top !== nextBottom - nextTop) return true
  return Math.abs(nextTop - previous.top) >= hysteresis
}

export function computePagesGeometryKey(pages: readonly PdfPageInfo[]): string {
  if (pages.length === 0) return ''
  return pages.map((page) => `${page.index}:${page.width}x${page.height}`).join('|')
}

export interface PdfAnchoredPageLock {
  pageNumber: number
  scrollTop: number
}

interface PdfPageVisibilityOptions {
  scrollRef: React.RefObject<HTMLDivElement>
  pages: PdfPageInfo[]
  pagesGeometryKey?: string
  currentPageRef: React.MutableRefObject<number>
  setCurrentPage: React.Dispatch<React.SetStateAction<number>>
  setTextViewport: React.Dispatch<React.SetStateAction<{ top: number; bottom: number; }>>
  setVisiblePages: React.Dispatch<React.SetStateAction<number[]>>
  setRenderTargets: React.Dispatch<React.SetStateAction<number[]>>
  displayWidth: number
  viewportHeight: number
  layout: string
  rotation: number
  anchoredPageRef?: React.MutableRefObject<PdfAnchoredPageLock | null>
}

export function computePagesGeometrySignature(pages: readonly PdfPageInfo[]): string {
  if (pages.length === 0) return ''
  const parts = new Array<string>(pages.length)
  for (let i = 0; i < pages.length; i += 1) {
    const page = pages[i]
    const width = Number.isFinite(page.width) && page.width > 0 ? Math.round(page.width * 100) : 0
    const height = Number.isFinite(page.height) && page.height > 0 ? Math.round(page.height * 100) : 0
    parts[i] = `${width}x${height}`
  }
  return parts.join(',')
}

export function usePdfPageVisibility({
    scrollRef, pages, pagesGeometryKey, currentPageRef, setCurrentPage, setTextViewport, setVisiblePages, setRenderTargets, displayWidth,
    viewportHeight, layout, rotation, anchoredPageRef
}: PdfPageVisibilityOptions) {
  const geometryKey = useMemo(
    () => pagesGeometryKey ?? computePagesGeometrySignature(pages),
    [pages, pagesGeometryKey],
  )
  useEffect(() => {
    const element = scrollRef.current
    if (!element || pages.length === 0) return
    let frame = 0
    let pageBands = measurePageBands(element)
    let committedTextViewport: TextViewportBand | null = null
    const update = () => {
      frame = 0
      if (pageBands.length !== pages.length) {
        pageBands = measurePageBands(element)
      }
      const viewTop = element.scrollTop
      const viewBottom = viewTop + element.clientHeight
      const { nearest, visiblePages, renderTargets } = computeVisiblePageRange(
        pageBands,
        viewTop,
        viewBottom,
        currentPageRef.current - 1,
        pages.length,
      )
      let pageNumber = nearest + 1
      const anchored = anchoredPageRef?.current ?? null
      if (anchored) {
        if (Math.abs(viewTop - anchored.scrollTop) <= 2) {
          pageNumber = Math.min(Math.max(anchored.pageNumber, 1), pages.length)
        } else if (anchoredPageRef) {
          anchoredPageRef.current = null
        }
      }
      if (pageNumber !== currentPageRef.current) {
        currentPageRef.current = pageNumber
        setCurrentPage(pageNumber)
      }
      // F10: expose the scroller's visible band for line virtualization with
      // hysteresis so 1px scroll deltas do not re-render PdfViewer/PdfToolbar.
      if (shouldUpdateTextViewport(committedTextViewport, viewTop, viewBottom)) {
        committedTextViewport = { top: viewTop, bottom: viewBottom }
        setTextViewport((previous) => (
          previous.top === viewTop && previous.bottom === viewBottom
            ? previous
            : { top: viewTop, bottom: viewBottom }
        ))
      }
      setVisiblePages((previous) => sameNumberArray(previous, visiblePages) ? previous : visiblePages)
      setRenderTargets((previous) => sameNumberArray(previous, renderTargets) ? previous : renderTargets)
    }
    const schedule = () => {
      if (!frame) frame = requestAnimationFrame(update)
    }
    element.addEventListener('scroll', schedule, { passive: true })
    update()
    return () => {
      element.removeEventListener('scroll', schedule)
      if (frame) cancelAnimationFrame(frame)
    }
  }, [displayWidth, geometryKey, layout, pages.length, rotation, viewportHeight])
}
