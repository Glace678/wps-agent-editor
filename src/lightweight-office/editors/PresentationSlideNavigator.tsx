import { useCallback, useEffect, useRef, useState, type CSSProperties, type KeyboardEvent, type RefObject } from 'react'
import type { PptxViewer } from '@aiden0z/pptx-renderer'
import { useTranslation } from '@/lib/i18n/runtime'
import {
  areNumberSetsEqual,
  computeFallbackThumbnailWindow,
  computeRetainedThumbnails,
} from '../utils/presentation-thumbnail-lru'
import {
  THUMBNAIL_LRU_CAPACITY,
  THUMBNAIL_OBSERVER_ROOT_MARGIN,
} from '../utils/presentation-viewer-constants'
import { SlideOutlineItem, SlideThumbnail } from './presentation-controls'

export type SidebarView = 'outline' | 'slides'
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
  maxRenderedThumbnails?: number
}

export function PresentationSlideNavigator({
  thumbnailPaneRef, thumbnailPaneStyle, sidebarView, setSidebarView, presentationOutline,
  viewer, slideCount, currentSlide, aspectRatio, goToSlide,
  maxRenderedThumbnails = THUMBNAIL_LRU_CAPACITY,
}: SlideNavigatorProps) {
  const { t } = useTranslation()
  const scrollContainerRef = useRef<HTMLDivElement>(null)
  const observerRef = useRef<IntersectionObserver | null>(null)
  const observedElementsRef = useRef<Map<number, HTMLButtonElement>>(new Map())
  const elementToIndexRef = useRef<WeakMap<Element, number>>(new WeakMap())
  const intersectingRef = useRef<Set<number>>(new Set())
  const lruOrderRef = useRef<number[]>([])
  const latestStateRef = useRef({ currentSlide, slideCount, maxRenderedThumbnails })
  latestStateRef.current = { currentSlide, slideCount, maxRenderedThumbnails }

  const [mountedSlides, setMountedSlides] = useState<ReadonlySet<number>>(() => new Set())

  const syncMountedSlides = useCallback(() => {
    const {
      currentSlide: activeIndex,
      slideCount: totalSlides,
      maxRenderedThumbnails: capacity,
    } = latestStateRef.current
    const nextOrder = typeof IntersectionObserver === 'undefined'
      ? computeFallbackThumbnailWindow(activeIndex, totalSlides, capacity)
      : computeRetainedThumbnails(lruOrderRef.current, intersectingRef.current, activeIndex, totalSlides, capacity)
    lruOrderRef.current = nextOrder
    const nextSet = new Set(nextOrder)
    setMountedSlides((prev) => (areNumberSetsEqual(prev, nextSet) ? prev : nextSet))
  }, [])

  const registerThumbnailElement = useCallback((index: number, element: HTMLButtonElement | null) => {
    const observer = observerRef.current
    const previous = observedElementsRef.current.get(index)
    if (previous && previous !== element) {
      observer?.unobserve(previous)
      observedElementsRef.current.delete(index)
    }
    if (element) {
      observedElementsRef.current.set(index, element)
      elementToIndexRef.current.set(element, index)
      observer?.observe(element)
    } else {
      intersectingRef.current.delete(index)
    }
  }, [])

  useEffect(() => {
    if (sidebarView !== 'slides' || !viewer) {
      intersectingRef.current.clear()
      lruOrderRef.current = []
      setMountedSlides((prev) => (prev.size === 0 ? prev : new Set()))
      return
    }

    const root = scrollContainerRef.current
    if (!root) return

    intersectingRef.current.clear()
    lruOrderRef.current = []

    if (typeof IntersectionObserver === 'undefined') {
      syncMountedSlides()
      return
    }

    const observer = new IntersectionObserver(
      (entries) => {
        let changed = false
        for (const entry of entries) {
          const index = elementToIndexRef.current.get(entry.target)
          if (index === undefined) continue
          if (entry.isIntersecting) {
            if (!intersectingRef.current.has(index)) {
              intersectingRef.current.add(index)
              changed = true
            }
          } else if (intersectingRef.current.delete(index)) {
            changed = true
          }
        }
        if (changed) syncMountedSlides()
      },
      { root, rootMargin: THUMBNAIL_OBSERVER_ROOT_MARGIN },
    )

    observerRef.current = observer
    for (const element of observedElementsRef.current.values()) {
      observer.observe(element)
    }
    syncMountedSlides()

    return () => {
      observer.disconnect()
      if (observerRef.current === observer) observerRef.current = null
      intersectingRef.current.clear()
    }
  }, [sidebarView, syncMountedSlides, viewer])

  useEffect(() => {
    if (sidebarView !== 'slides' || !viewer) return
    for (const index of intersectingRef.current) {
      if (index < 0 || index >= slideCount) intersectingRef.current.delete(index)
    }
    syncMountedSlides()
  }, [currentSlide, maxRenderedThumbnails, sidebarView, slideCount, syncMountedSlides, viewer])

  const handleSelectSlide = useCallback((next: number) => {
    void goToSlide(next)
  }, [goToSlide])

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
          ref={scrollContainerRef}
          id="presentation-slides-panel"
          className="presentation-sidebar-panel py-1"
          role="tabpanel"
          aria-labelledby="presentation-slides-tab"
          data-testid="presentation-thumbnails"
        >
          {viewer
            ? Array.from({ length: slideCount }, (_, index) => (
                <SlideThumbnail
                  key={index}
                  viewer={viewer}
                  index={index}
                  active={index === currentSlide}
                  label={t('presentationViewer.slideLabel', { number: index + 1 })}
                  aspectRatio={aspectRatio}
                  onSelect={handleSelectSlide}
                  shouldRender={mountedSlides.has(index)}
                  registerElement={registerThumbnailElement}
                />
              ))
            : null}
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
