import { useCallback, useEffect, useRef, useState, type RefObject, type MutableRefObject } from 'react'
import { registerDocumentZoomOverride } from '@/components/layout/modules/DocumentZoom'
import type { PdfFitMode, PdfPageLayout } from '../components/PdfToolbar'
import type { PdfPageInfo, PdfRotation } from '../pdf/mupdf-protocol'
import { clampZoom } from '../pdf/pdf-viewer-utils'
import { basePageWidth, PAGE_GAP, pdfFitZoom } from './pdf-view-layout'
import {
  DEFAULT_PDF_FIT_MODE,
  DEFAULT_PDF_LAYOUT,
  DEFAULT_PDF_ZOOM,
  type PdfViewStateSnapshot,
} from './pdf-view-state-cache'

const PDF_ZOOM_STEP = 0.1

export type PdfViewportState = Pick<PdfViewStateSnapshot, 'zoom' | 'layout' | 'fitMode'>

export interface PdfGoToPageOptions {
  normalizedY?: number
}

export interface PdfGoToPageEvent {
  pageNumber: number
  previousPage: number
  fitMode: PdfFitMode
  targetScrollTop: number
  normalizedY?: number
}

interface Viewport {
  scrollRef: RefObject<HTMLDivElement>
  pages: PdfPageInfo[]
  currentPage: number
  currentPageRef: MutableRefObject<number>
  setCurrentPage: (page: number) => void
  rotation: PdfRotation
  initialViewport?: PdfViewportState | null
  onGoToPage?: (event: PdfGoToPageEvent) => void
}

function normalizePdfZoom(value: number): number {
  return clampZoom(Math.round(value * 100) / 100)
}

export function usePdfViewport({
  scrollRef,
  pages,
  currentPage,
  currentPageRef,
  setCurrentPage,
  rotation,
  initialViewport,
  onGoToPage,
}: Viewport) {
  const [zoom, setZoom] = useState<number>(() =>
    normalizePdfZoom(initialViewport?.zoom ?? DEFAULT_PDF_ZOOM),
  )
  const [layout, setLayoutState] = useState<PdfPageLayout>(
    () => initialViewport?.layout ?? DEFAULT_PDF_LAYOUT,
  )
  const [fitMode, setFitModeState] = useState<PdfFitMode>(
    () => initialViewport?.fitMode ?? DEFAULT_PDF_FIT_MODE,
  )
  const zoomRef = useRef(zoom)
  const layoutRef = useRef(layout)
  const fitModeRef = useRef(fitMode)
  zoomRef.current = zoom
  layoutRef.current = layout
  fitModeRef.current = fitMode

  const restoreZoom = useRef<number | null>(null)
  const [box, setBox] = useState({ width: 0, height: 0 })

  useEffect(() => {
    const el = scrollRef.current
    if (!el) return
    const measure = () => {
      const width = el.clientWidth, height = el.clientHeight
      if (width <= 0 || height <= 0) return
      setBox(previous => previous.width === width && previous.height === height ? previous : { width, height })
    }
    measure()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(measure)
    observer.observe(el)
    return () => observer.disconnect()
  }, [scrollRef])

  const fitted = pdfFitZoom(fitMode, layout, rotation, pages[currentPage - 1] ?? pages[0], box.width, box.height)
  const effective = fitted ?? clampZoom(zoom)
  const effectiveRef = useRef(effective)
  effectiveRef.current = effective
  const displayWidth = Math.max(64, Math.round(basePageWidth(box.width) * effective))
  const displayPercent = Math.round(effective * 100)

  const applyZoom = useCallback((next: number) => {
    const clamped = normalizePdfZoom(next)
    zoomRef.current = clamped
    setZoom(clamped)
  }, [])

  const setLayoutMode = useCallback((next: PdfPageLayout) => {
    layoutRef.current = next
    setLayoutState(next)
  }, [])

  const setFitMode = useCallback((next: PdfFitMode) => {
    fitModeRef.current = next
    setFitModeState(next)
  }, [])

  const exitFit = useCallback(() => {
    if (fitModeRef.current === 'custom') return
    setFitMode('custom')
    const original = restoreZoom.current
    restoreZoom.current = null
    if (original != null) applyZoom(original)
  }, [applyZoom, setFitMode])

  const toggleFit = useCallback((mode: 'page' | 'width') => {
    if (fitModeRef.current === mode) { exitFit(); return }
    if (fitModeRef.current === 'custom') restoreZoom.current = clampZoom(zoomRef.current)
    setFitMode(mode)
  }, [exitFit, setFitMode])

  const zoomInPdf = useCallback(() => {
    if (fitModeRef.current !== 'custom') {
      setFitMode('custom')
      restoreZoom.current = null
      applyZoom(effectiveRef.current + PDF_ZOOM_STEP)
      return
    }
    applyZoom(zoomRef.current + PDF_ZOOM_STEP)
  }, [applyZoom, setFitMode])

  const zoomOutPdf = useCallback(() => {
    if (fitModeRef.current !== 'custom') {
      setFitMode('custom')
      restoreZoom.current = null
      applyZoom(effectiveRef.current - PDF_ZOOM_STEP)
      return
    }
    applyZoom(zoomRef.current - PDF_ZOOM_STEP)
  }, [applyZoom, setFitMode])

  const zoomResetPdf = useCallback(() => {
    if (fitModeRef.current !== 'custom') {
      setFitMode('custom')
      restoreZoom.current = null
    }
    applyZoom(DEFAULT_PDF_ZOOM)
  }, [applyZoom, setFitMode])

  const restoreViewport = useCallback((snapshot?: PdfViewportState | null) => {
    const nextZoom = normalizePdfZoom(snapshot?.zoom ?? DEFAULT_PDF_ZOOM)
    const nextLayout: PdfPageLayout = snapshot?.layout === 'two' ? 'two' : DEFAULT_PDF_LAYOUT
    const nextFitMode: PdfFitMode = snapshot?.fitMode === 'page' || snapshot?.fitMode === 'width'
      ? snapshot.fitMode
      : DEFAULT_PDF_FIT_MODE
    restoreZoom.current = null
    zoomRef.current = nextZoom
    layoutRef.current = nextLayout
    fitModeRef.current = nextFitMode
    setZoom(nextZoom)
    setLayoutState(nextLayout)
    setFitModeState(nextFitMode)
  }, [])

  const getViewportSnapshot = useCallback((): PdfViewportState => ({
    zoom: zoomRef.current,
    layout: layoutRef.current,
    fitMode: fitModeRef.current,
  }), [])

  useEffect(
    () => registerDocumentZoomOverride({ zoomIn: zoomInPdf, zoomOut: zoomOutPdf, zoomReset: zoomResetPdf }),
    [zoomInPdf, zoomOutPdf, zoomResetPdf],
  )

  const goToPage = useCallback((raw: number, options?: PdfGoToPageOptions) => {
    if (pages.length === 0) return
    const pageNumber = Math.min(Math.max(Math.round(raw), 1), pages.length)
    const el = scrollRef.current
    if (!el) return
    const page = el.querySelector<HTMLElement>(`[data-page-num="${pageNumber}"]`)
    if (!page) return
    const rawNormalizedY = options?.normalizedY
    const normalizedY = typeof rawNormalizedY === 'number' && Number.isFinite(rawNormalizedY)
      ? Math.min(1, Math.max(0, rawNormalizedY))
      : 0
    const pageRect = page.getBoundingClientRect()
    const top = pageRect.top - el.getBoundingClientRect().top + el.scrollTop
    const parsedStyleHeight = Number.parseFloat(page.style.height)
    const pageHeight = pageRect.height > 0
      ? pageRect.height
      : page.offsetHeight > 0
        ? page.offsetHeight
        : Number.isFinite(parsedStyleHeight) && parsedStyleHeight > 0
          ? parsedStyleHeight
          : 0
    const yOffset = normalizedY > 0 && pageHeight > 0 ? normalizedY * pageHeight : 0
    const rawTargetScrollTop = Math.max(0, top - PAGE_GAP + yOffset)
    const hasScrollMetrics = el.scrollHeight > 0 || el.clientHeight > 0
    const maxScrollTop = Math.max(0, el.scrollHeight - el.clientHeight)
    const targetScrollTop = hasScrollMetrics
      ? Math.min(maxScrollTop, rawTargetScrollTop)
      : rawTargetScrollTop
    const previousPage = currentPageRef.current
    currentPageRef.current = pageNumber
    onGoToPage?.({
      pageNumber,
      previousPage,
      fitMode: fitModeRef.current,
      targetScrollTop,
      normalizedY,
    })
    el.scrollTo({ top: targetScrollTop })
    setCurrentPage(pageNumber)
  }, [currentPageRef, onGoToPage, pages.length, scrollRef, setCurrentPage])

  return {
    zoom,
    layout,
    setLayoutMode,
    fitMode,
    displayWidth,
    displayPercent,
    viewportHeight: box.height,
    toggleFit,
    zoomInPdf,
    zoomOutPdf,
    zoomResetPdf,
    goToPage,
    restoreViewport,
    getViewportSnapshot,
  }
}
