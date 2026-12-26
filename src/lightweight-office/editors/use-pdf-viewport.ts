import { useCallback, useEffect, useRef, useState, type RefObject, type MutableRefObject } from 'react'
import { registerDocumentZoomOverride, useDocumentZoom } from '@/components/layout/modules/DocumentZoom'
import type { PdfFitMode, PdfPageLayout } from '../components/PdfToolbar'
import type { PdfPageInfo, PdfRotation } from '../pdf/mupdf-protocol'
import { clampZoom } from '../pdf/pdf-viewer-utils'
import { basePageWidth, PAGE_GAP, pdfFitZoom } from './pdf-view-layout'

interface Viewport {
  scrollRef: RefObject<HTMLDivElement>
  pages: PdfPageInfo[]
  currentPage: number
  currentPageRef: MutableRefObject<number>
  setCurrentPage: (page: number) => void
  rotation: PdfRotation
}

export function usePdfViewport({scrollRef, pages, currentPage, currentPageRef, setCurrentPage, rotation}: Viewport) {
  const { zoom, zoomIn, zoomOut, zoomReset, setZoomPercent } = useDocumentZoom()
  const [layout, setLayoutMode] = useState<PdfPageLayout>('single')
  const [fitMode, setFitMode] = useState<PdfFitMode>('custom')
  const restoreZoom = useRef<number | null>(null)
  const [box, setBox] = useState({width: 0, height: 0})

  useEffect(() => {
    const el = scrollRef.current
    if (!el) return
    const measure = () => {
      const width = el.clientWidth, height = el.clientHeight
      if (width <= 0 || height <= 0) return
      setBox(previous => previous.width === width && previous.height === height ? previous : {width, height})
    }
    measure()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(measure)
    observer.observe(el)
    return () => observer.disconnect()
  }, [scrollRef])

  const fitted = pdfFitZoom(fitMode, layout, rotation, pages[currentPage-1] ?? pages[0], box.width, box.height)
  const effective = fitted ?? clampZoom(zoom)
  const effectiveRef = useRef(effective)
  effectiveRef.current = effective
  const displayWidth = Math.max(64, Math.round(basePageWidth(box.width) * effective))
  const displayPercent = Math.round(effective * 100)

  const exitFit = useCallback(() => {
    if (fitMode === 'custom') return
    setFitMode('custom')
    const original = restoreZoom.current
    restoreZoom.current = null
    if (original != null) setZoomPercent(Math.round(original * 100))
  }, [fitMode, setZoomPercent])

  const toggleFit = useCallback((mode: 'page' | 'width') => {
    if (fitMode === mode) { exitFit(); return }
    if (fitMode === 'custom') restoreZoom.current = clampZoom(zoom)
    setFitMode(mode)
  }, [exitFit, fitMode, zoom])
  const zoomInPdf = useCallback(() => {
    if (fitMode !== 'custom') {
      setFitMode('custom')
      restoreZoom.current = null
      setZoomPercent(Math.round(clampZoom(effectiveRef.current + 0.1) * 100))
      return
    }
    zoomIn()
  }, [fitMode, setZoomPercent, zoomIn])
  const zoomOutPdf = useCallback(() => {
    if (fitMode !== 'custom') {
      setFitMode('custom')
      restoreZoom.current = null
      setZoomPercent(Math.round(clampZoom(effectiveRef.current - 0.1) * 100))
      return
    }
    zoomOut()
  }, [fitMode, setZoomPercent, zoomOut])
  const zoomResetPdf = useCallback(() => {
    if (fitMode !== 'custom') {
      setFitMode('custom')
      restoreZoom.current = null
    }
    zoomReset()
  }, [fitMode, zoomReset])

  useEffect(
    () => registerDocumentZoomOverride({ zoomIn: zoomInPdf, zoomOut: zoomOutPdf, zoomReset: zoomResetPdf }),
    [zoomInPdf, zoomOutPdf, zoomResetPdf],
  )

  const goToPage = useCallback((value: number) => {
    const el = scrollRef.current
    if (!el || !pages.length) return
    const pageNumber = Math.min(Math.max(Math.round(value) || 1, 1), pages.length)
    const page = el.querySelector<HTMLElement>(`[data-page-num="${pageNumber}"]`)
    if (!page) return
    const top = page.getBoundingClientRect().top - el.getBoundingClientRect().top + el.scrollTop
    el.scrollTo({top: Math.max(0, top - PAGE_GAP)})
    currentPageRef.current = pageNumber
    setCurrentPage(pageNumber)
  }, [currentPageRef, pages.length, scrollRef, setCurrentPage])

  return { layout, setLayoutMode, fitMode, displayWidth, displayPercent, viewportHeight: box.height, toggleFit, zoomInPdf, zoomOutPdf, zoomResetPdf, goToPage }
}
