import { useEffect } from 'react'
import { sameNumberArray } from '../pdf/pdf-viewer-utils'
import type { PdfPageInfo } from '../pdf/mupdf-protocol'

interface PdfPageVisibilityOptions {
  scrollRef: React.RefObject<HTMLDivElement>
  pages: PdfPageInfo[]
  currentPageRef: React.MutableRefObject<number>
  setCurrentPage: React.Dispatch<React.SetStateAction<number>>
  setTextViewport: React.Dispatch<React.SetStateAction<{ top: number; bottom: number; }>>
  setVisiblePages: React.Dispatch<React.SetStateAction<number[]>>
  setRenderTargets: React.Dispatch<React.SetStateAction<number[]>>
  displayWidth: number
  viewportHeight: number
  layout: string
  rotation: number
}

export function usePdfPageVisibility({
    scrollRef, pages, currentPageRef, setCurrentPage, setTextViewport, setVisiblePages, setRenderTargets, displayWidth,
    viewportHeight, layout, rotation
}: PdfPageVisibilityOptions) {
  useEffect(() => {
    const element = scrollRef.current
    if (!element || pages.length === 0) return
    let frame = 0
    const update = () => {
      frame = 0
      const viewport = element.getBoundingClientRect()
      const visible: number[] = []
      let nearest = currentPageRef.current - 1
      let nearestDistance = Number.POSITIVE_INFINITY
      element.querySelectorAll<HTMLElement>('[data-page-num]').forEach((page) => {
        const index = Math.max(0, Number(page.dataset.pageNum) - 1)
        const rect = page.getBoundingClientRect()
        if (rect.bottom >= viewport.top && rect.top <= viewport.bottom) visible.push(index)
        const distance = Math.abs((rect.top + rect.bottom) / 2 - (viewport.top + viewport.height / 2))
        if (distance < nearestDistance) {
          nearest = index
          nearestDistance = distance
        }
      })
      const pageNumber = nearest + 1
      if (pageNumber !== currentPageRef.current) {
        currentPageRef.current = pageNumber
        setCurrentPage(pageNumber)
      }
      // F10: expose the scroller's visible band for line virtualization.
      const viewTop = element.scrollTop
      const viewBottom = viewTop + element.clientHeight
      setTextViewport((previous) => (
        previous.top === viewTop && previous.bottom === viewBottom
          ? previous
          : { top: viewTop, bottom: viewBottom }
      ))
      const first = visible.length > 0 ? Math.min(...visible) : nearest
      const last = visible.length > 0 ? Math.max(...visible) : nearest
      const activeVisible = visible.length > 0 ? visible : [nearest]
      setVisiblePages((previous) => sameNumberArray(previous, activeVisible) ? previous : activeVisible)
      // Order render targets center-out: visible pages first, then ±1, then ±2
      // so off-screen lookahead never blocks the page the user is looking at.
      const targets: number[] = []
      const seen = new Set<number>()
      const addTarget = (index: number) => {
        if (index >= 0 && index < pages.length && !seen.has(index)) {
          seen.add(index)
          targets.push(index)
        }
      }
      for (const index of activeVisible) addTarget(index)
      for (let delta = 1; delta <= 2; delta += 1) {
        addTarget(last + delta)
        addTarget(first - delta)
      }
      setRenderTargets((previous) => sameNumberArray(previous, targets) ? previous : targets)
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
  }, [displayWidth, layout, pages.length, rotation, viewportHeight])
}
