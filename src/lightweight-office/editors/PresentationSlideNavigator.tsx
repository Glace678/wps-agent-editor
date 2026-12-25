import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent,
  type RefObject,
  type UIEvent,
} from 'react'
import type { PptxViewer } from '@aiden0z/pptx-renderer'
import { useTranslation } from '@/lib/i18n/runtime'
import {
  DEFAULT_THUMBNAIL_PANE_WIDTH,
  THUMBNAIL_ROW_CHROME_WIDTH,
} from '../utils/presentation-viewer-constants'
import { SlideOutlineItem, SlideThumbnail } from './presentation-controls'

export type SidebarView = 'outline' | 'slides'

export const DEFAULT_THUMBNAIL_OVERSCAN = 4
const FALLBACK_VIEWPORT_HEIGHT = 600
const THUMBNAIL_VERTICAL_PADDING_PX = 16
const THUMBNAIL_PANEL_VERTICAL_PADDING_PX = 4
const THUMBNAIL_HORIZONTAL_INNER_CHROME_PX = 32
const MIN_THUMBNAIL_ITEM_HEIGHT_PX = 48

export interface VirtualizedSlideRangeInput {
  slideCount: number
  scrollTop: number
  viewportHeight: number
  itemHeight: number
  overscan?: number
}

export interface VirtualizedSlideRange {
  startIndex: number
  endIndex: number
  totalHeight: number
  offsetTop: number
}

export function estimateThumbnailItemHeight(panelWidth: number, aspectRatio: number): number {
  const safeRatio = Number.isFinite(aspectRatio) && aspectRatio > 0 ? aspectRatio : 16 / 9
  const effectiveFrameWidth = panelWidth > 0
    ? Math.max(40, panelWidth - THUMBNAIL_HORIZONTAL_INNER_CHROME_PX)
    : Math.max(40, DEFAULT_THUMBNAIL_PANE_WIDTH - THUMBNAIL_ROW_CHROME_WIDTH)
  return Math.max(
    MIN_THUMBNAIL_ITEM_HEIGHT_PX,
    Math.round(effectiveFrameWidth / safeRatio + THUMBNAIL_VERTICAL_PADDING_PX),
  )
}

export function computeVirtualizedSlideRange({
  slideCount,
  scrollTop,
  viewportHeight,
  itemHeight,
  overscan = DEFAULT_THUMBNAIL_OVERSCAN,
}: VirtualizedSlideRangeInput): VirtualizedSlideRange {
  if (slideCount <= 0) {
    return { startIndex: 0, endIndex: 0, totalHeight: 0, offsetTop: 0 }
  }
  const safeItemHeight = Math.max(1, itemHeight)
  const safeViewportHeight = Math.max(safeItemHeight, viewportHeight > 0 ? viewportHeight : FALLBACK_VIEWPORT_HEIGHT)
  const safeScrollTop = Math.max(0, scrollTop)
  const safeOverscan = Math.max(0, Math.floor(overscan))

  const firstVisible = Math.min(slideCount - 1, Math.floor(safeScrollTop / safeItemHeight))
  const lastVisible = Math.min(
    slideCount - 1,
    Math.floor((safeScrollTop + safeViewportHeight) / safeItemHeight),
  )
  const startIndex = Math.max(0, firstVisible - safeOverscan)
  const endIndex = Math.min(slideCount, lastVisible + safeOverscan + 1)
  return {
    startIndex,
    endIndex,
    totalHeight: slideCount * safeItemHeight,
    offsetTop: startIndex * safeItemHeight,
  }
}

interface SlideNavigatorProps {
  thumbnailPaneRef: RefObject<HTMLElement>
  thumbnailPaneStyle: CSSProperties
  sidebarView: SidebarView
  setSidebarView: (view: SidebarView) => void
  presentationOutline: ReadonlyArray<{ title: string; body: string }>
  viewer: PptxViewer | null
  slideCount: number
  currentSlide: number
  aspectRatio: number
  goToSlide: (index: number) => void
  overscan?: number
}

export function PresentationSlideNavigator({
  thumbnailPaneRef, thumbnailPaneStyle, sidebarView, setSidebarView, presentationOutline,
  viewer, slideCount, currentSlide, aspectRatio, goToSlide, overscan = DEFAULT_THUMBNAIL_OVERSCAN,
}: SlideNavigatorProps) {
  const { t } = useTranslation()
  const slidesPanelRef = useRef<HTMLDivElement>(null)
  const [scrollTop, setScrollTop] = useState(0)
  const [viewportHeight, setViewportHeight] = useState(FALLBACK_VIEWPORT_HEIGHT)
  const [itemHeight, setItemHeight] = useState(() => estimateThumbnailItemHeight(0, aspectRatio))
  const itemHeightRef = useRef(itemHeight)
  itemHeightRef.current = itemHeight

  const measurePanel = useCallback(() => {
    const panel = slidesPanelRef.current
    if (!panel) return
    if (panel.clientHeight > 0) {
      setViewportHeight((prev) => (Math.abs(prev - panel.clientHeight) > 0.5 ? panel.clientHeight : prev))
    }
    const firstThumbnail = panel.querySelector<HTMLElement>('.presentation-thumbnail')
    const measuredHeight = firstThumbnail?.getBoundingClientRect().height ?? 0
    const nextItemHeight = measuredHeight >= MIN_THUMBNAIL_ITEM_HEIGHT_PX
      ? measuredHeight
      : estimateThumbnailItemHeight(panel.clientWidth, aspectRatio)
    setItemHeight((prev) => (Math.abs(prev - nextItemHeight) > 0.5 ? nextItemHeight : prev))
  }, [aspectRatio])

  useLayoutEffect(() => {
    if (sidebarView !== 'slides') return
    measurePanel()
  }, [aspectRatio, measurePanel, sidebarView, slideCount, viewer])

  useEffect(() => {
    if (sidebarView !== 'slides') return
    const panel = slidesPanelRef.current
    if (!panel || typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(measurePanel)
    observer.observe(panel)
    return () => observer.disconnect()
  }, [measurePanel, sidebarView])

  useEffect(() => {
    if (sidebarView !== 'slides' || slideCount <= 0) return
    const panel = slidesPanelRef.current
    if (!panel) return
    const rowHeight = itemHeightRef.current
    const visibleHeight = panel.clientHeight > 0 ? panel.clientHeight : viewportHeight
    const itemTop = THUMBNAIL_PANEL_VERTICAL_PADDING_PX + currentSlide * rowHeight
    const itemBottom = itemTop + rowHeight
    let nextScrollTop = panel.scrollTop
    if (itemTop < panel.scrollTop) {
      nextScrollTop = Math.max(0, itemTop - THUMBNAIL_PANEL_VERTICAL_PADDING_PX)
    } else if (itemBottom > panel.scrollTop + visibleHeight) {
      nextScrollTop = Math.max(0, itemBottom - visibleHeight + THUMBNAIL_PANEL_VERTICAL_PADDING_PX)
    }
    if (Math.abs(nextScrollTop - panel.scrollTop) > 0.5) {
      panel.scrollTop = nextScrollTop
      setScrollTop(nextScrollTop)
    }
  }, [currentSlide, sidebarView, slideCount, viewportHeight])

  const onSlidesPanelScroll = useCallback((event: UIEvent<HTMLDivElement>) => {
    setScrollTop(event.currentTarget.scrollTop)
  }, [])

  const virtualRange = useMemo(
    () => computeVirtualizedSlideRange({
      slideCount,
      scrollTop,
      viewportHeight,
      itemHeight,
      overscan,
    }),
    [itemHeight, overscan, scrollTop, slideCount, viewportHeight],
  )

  const onSidebarTabKeyDown = useCallback((event: KeyboardEvent<HTMLButtonElement>) => {
    let nextView: SidebarView | null = null
    if (event.key === 'ArrowLeft' || event.key === 'Home') nextView = 'outline'
    else if (event.key === 'ArrowRight' || event.key === 'End') nextView = 'slides'
    if (!nextView) return

    event.preventDefault()
    setSidebarView(nextView)
    thumbnailPaneRef.current
      ?.querySelector<HTMLButtonElement>(`[data-testid="presentation-${nextView}-tab"]`)
      ?.focus()
  }, [setSidebarView, thumbnailPaneRef])

  const visibleIndices = useMemo(() => {
    const count = Math.max(0, virtualRange.endIndex - virtualRange.startIndex)
    return Array.from({ length: count }, (_, offset) => virtualRange.startIndex + offset)
  }, [virtualRange.endIndex, virtualRange.startIndex])

  return (
    <aside
      ref={thumbnailPaneRef}
      className="presentation-thumbnail-pane flex shrink-0 flex-col overflow-hidden bg-[#f5f5f5] dark:bg-[#191b1d]"
      style={thumbnailPaneStyle}
      aria-label={t('presentationViewer.thumbnails')}
      data-testid="presentation-sidebar"
    >
      <div
        className="presentation-sidebar-tabs"
        role="tablist"
        aria-label={`${t('presentationViewer.outlineTab')} / ${t('presentationViewer.slidesTab')}`}
        data-testid="presentation-sidebar-tabs"
      >
        <button
          type="button"
          id="presentation-outline-tab"
          className="presentation-sidebar-tab"
          role="tab"
          aria-selected={sidebarView === 'outline'}
          aria-controls="presentation-outline-panel"
          tabIndex={sidebarView === 'outline' ? 0 : -1}
          data-testid="presentation-outline-tab"
          onClick={() => setSidebarView('outline')}
          onKeyDown={onSidebarTabKeyDown}
        >
          {t('presentationViewer.outlineTab')}
        </button>
        <button
          type="button"
          id="presentation-slides-tab"
          className="presentation-sidebar-tab"
          role="tab"
          aria-selected={sidebarView === 'slides'}
          aria-controls="presentation-slides-panel"
          tabIndex={sidebarView === 'slides' ? 0 : -1}
          data-testid="presentation-slides-tab"
          onClick={() => setSidebarView('slides')}
          onKeyDown={onSidebarTabKeyDown}
        >
          {t('presentationViewer.slidesTab')}
        </button>
      </div>

      {sidebarView === 'slides' ? (
        <div
          ref={slidesPanelRef}
          id="presentation-slides-panel"
          className="presentation-sidebar-panel py-1"
          role="tabpanel"
          aria-labelledby="presentation-slides-tab"
          data-testid="presentation-thumbnails"
          onScroll={onSlidesPanelScroll}
        >
          {viewer && slideCount > 0 ? (
            <div
              className="relative w-full"
              style={{ height: virtualRange.totalHeight }}
              data-testid="presentation-thumbnails-virtual-track"
            >
              <div
                className="absolute left-0 right-0"
                style={{ top: virtualRange.offsetTop }}
              >
                {visibleIndices.map((index) => (
                  <SlideThumbnail
                    key={index}
                    viewer={viewer}
                    index={index}
                    active={index === currentSlide}
                    label={t('presentationViewer.slideLabel', { number: index + 1 })}
                    aspectRatio={aspectRatio}
                    onSelect={(next) => void goToSlide(next)}
                    virtualized
                  />
                ))}
              </div>
            </div>
          ) : null}
        </div>
      ) : (
        <div
          id="presentation-outline-panel"
          className="presentation-sidebar-panel presentation-outline-panel"
          role="tabpanel"
          aria-labelledby="presentation-outline-tab"
          data-testid="presentation-outline"
        >
          {Array.from({ length: slideCount }, (_, index) => {
            const slide = presentationOutline[index]
            const fallbackTitle = t('presentationViewer.slideLabel', { number: index + 1 })
            return (
              <SlideOutlineItem
                key={index}
                index={index}
                active={index === currentSlide}
                title={slide?.title ?? ''}
                body={slide?.body ?? ''}
                fallbackTitle={fallbackTitle}
                onSelect={(next) => void goToSlide(next)}
              />
            )
          })}
        </div>
      )}
    </aside>
  )
}
