import { useCallback, useEffect, useRef, useState, type CSSProperties, type DragEvent as ReactDragEvent, type KeyboardEvent, type RefObject } from 'react'
import type { PptxViewer } from '@aiden0z/pptx-renderer'
import { useTranslation } from '@/lib/i18n/runtime'
import { isWindowEffectivelyHidden, subscribeWindowOccluded } from '@/lib/window-events'
import {
  computeDragAutoScrollDelta,
  computeDropPlacement,
  computeMoveTargetIndex,
  type SlideDropTarget,
} from '../utils/presentation-slide-reorder'
import {
  areNumberSetsEqual,
  computeFallbackThumbnailWindow,
  computeRetainedThumbnails,
} from '../utils/presentation-thumbnail-lru'
import {
  THUMBNAIL_OBSERVER_ROOT_MARGIN,
  resolveThumbnailLruCapacity,
} from '../utils/presentation-viewer-constants'
import { SlideOutlineItem, SlideThumbnail } from './presentation-controls'
import type { PresentationCacheEvictionReason } from './use-presentation-slides'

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
  canReorderSlides?: boolean
  onMoveSlide?: (fromIndex: number, toIndex: number) => void | Promise<void>
  maxRenderedThumbnails?: number
  registerThumbnailEvictor?: (evictor: ((reason: PresentationCacheEvictionReason) => number) | null) => void
}

export function PresentationSlideNavigator({
  thumbnailPaneRef, thumbnailPaneStyle, sidebarView, setSidebarView, presentationOutline,
  viewer, slideCount, currentSlide, aspectRatio, goToSlide,
  canReorderSlides = false,
  onMoveSlide,
  maxRenderedThumbnails,
  registerThumbnailEvictor,
}: SlideNavigatorProps) {
  const effectiveMaxRenderedThumbnails = maxRenderedThumbnails ?? resolveThumbnailLruCapacity()
  const { t } = useTranslation()
  const scrollContainerRef = useRef<HTMLDivElement>(null)
  const outlineScrollContainerRef = useRef<HTMLDivElement>(null)
  const observerRef = useRef<IntersectionObserver | null>(null)
  const observedElementsRef = useRef<Map<number, HTMLButtonElement>>(new Map())
  const elementToIndexRef = useRef<WeakMap<Element, number>>(new WeakMap())
  const intersectingRef = useRef<Set<number>>(new Set())
  const lruOrderRef = useRef<number[]>([])
  const evictedWhileHiddenRef = useRef(false)
  const restoreRafRef = useRef<number | null>(null)
  const latestStateRef = useRef({
    currentSlide,
    slideCount,
    maxRenderedThumbnails: effectiveMaxRenderedThumbnails,
  })
  latestStateRef.current = {
    currentSlide,
    slideCount,
    maxRenderedThumbnails: effectiveMaxRenderedThumbnails,
  }

  const [mountedSlides, setMountedSlides] = useState<ReadonlySet<number>>(() => new Set())
  const [draggingIndex, setDraggingIndex] = useState<number | null>(null)
  const [dropTarget, setDropTarget] = useState<SlideDropTarget | null>(null)
  const draggingIndexRef = useRef<number | null>(null)
  const dropTargetRef = useRef<SlideDropTarget | null>(null)
  const dragCancelledRef = useRef(false)
  const reorderEnabled = canReorderSlides && slideCount > 1 && Boolean(onMoveSlide)

  const clearDragState = useCallback(() => {
    draggingIndexRef.current = null
    dropTargetRef.current = null
    setDraggingIndex(null)
    setDropTarget(null)
  }, [])

  useEffect(() => {
    if (!reorderEnabled) {
      dragCancelledRef.current = false
      clearDragState()
    }
  }, [clearDragState, reorderEnabled, sidebarView])

  useEffect(() => {
    if (draggingIndex === null) return
    const onWindowKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key !== 'Escape') return
      event.preventDefault()
      dragCancelledRef.current = true
      clearDragState()
    }
    window.addEventListener('keydown', onWindowKeyDown, true)
    return () => window.removeEventListener('keydown', onWindowKeyDown, true)
  }, [clearDragState, draggingIndex])

  const autoScrollPanel = useCallback((clientY: number) => {
    const container = sidebarView === 'slides'
      ? scrollContainerRef.current
      : outlineScrollContainerRef.current
    if (!container) return
    const rect = container.getBoundingClientRect()
    const delta = computeDragAutoScrollDelta(clientY, rect.top, rect.bottom)
    if (delta !== 0) {
      container.scrollTop += delta
    }
  }, [sidebarView])

  const updateDropTarget = useCallback((fromIndex: number, candidate: SlideDropTarget | null) => {
    const valid = candidate && computeMoveTargetIndex(fromIndex, candidate, slideCount) !== null
      ? candidate
      : null
    dropTargetRef.current = valid
    setDropTarget((prev) => {
      if (prev === valid) return prev
      if (prev && valid && prev.index === valid.index && prev.placement === valid.placement) return prev
      return valid
    })
  }, [slideCount])

  const handleItemDragStart = useCallback((index: number, event: ReactDragEvent<HTMLButtonElement>) => {
    if (!reorderEnabled) {
      event.preventDefault()
      return
    }
    dragCancelledRef.current = false
    draggingIndexRef.current = index
    dropTargetRef.current = null
    setDraggingIndex(index)
    setDropTarget(null)
    try {
      if (event.dataTransfer) {
        event.dataTransfer.effectAllowed = 'move'
        event.dataTransfer.setData('text/plain', String(index))
      }
    } catch {
      /* ignore synthetic or restricted dataTransfer implementations */
    }
  }, [reorderEnabled])

  const handleItemDragOver = useCallback((index: number, event: ReactDragEvent<HTMLButtonElement>) => {
    const from = draggingIndexRef.current
    if (!reorderEnabled || from === null || dragCancelledRef.current) return
    event.preventDefault()
    if (event.dataTransfer) event.dataTransfer.dropEffect = 'move'
    autoScrollPanel(event.clientY)
    const rect = event.currentTarget.getBoundingClientRect()
    const placement = computeDropPlacement(event.clientY, rect.top, rect.height)
    updateDropTarget(from, { index, placement })
  }, [autoScrollPanel, reorderEnabled, updateDropTarget])

  const handlePanelDragOver = useCallback((event: ReactDragEvent<HTMLDivElement>) => {
    const from = draggingIndexRef.current
    if (!reorderEnabled || from === null || dragCancelledRef.current) return
    event.preventDefault()
    if (event.dataTransfer) event.dataTransfer.dropEffect = 'move'
    autoScrollPanel(event.clientY)
    if (event.target === event.currentTarget && slideCount > 0) {
      updateDropTarget(from, { index: slideCount - 1, placement: 'after' })
    }
  }, [autoScrollPanel, reorderEnabled, slideCount, updateDropTarget])

  const handlePanelDragLeave = useCallback((event: ReactDragEvent<HTMLDivElement>) => {
    if (draggingIndexRef.current === null) return
    const related = event.relatedTarget
    if (related instanceof Node && event.currentTarget.contains(related)) return
    dropTargetRef.current = null
    setDropTarget(null)
  }, [])

  const handleDrop = useCallback((event: ReactDragEvent<HTMLElement>) => {
    const from = draggingIndexRef.current
    const target = dropTargetRef.current
    const cancelled = dragCancelledRef.current
    dragCancelledRef.current = false
    clearDragState()
    if (!reorderEnabled || cancelled || from === null || !target) return
    event.preventDefault()
    event.stopPropagation()
    const toIndex = computeMoveTargetIndex(from, target, slideCount)
    if (toIndex === null) return
    void onMoveSlide?.(from, toIndex)
  }, [clearDragState, onMoveSlide, reorderEnabled, slideCount])

  const handleItemDrop = useCallback((_index: number, event: ReactDragEvent<HTMLButtonElement>) => {
    handleDrop(event)
  }, [handleDrop])

  const handleDragEnd = useCallback(() => {
    dragCancelledRef.current = false
    clearDragState()
  }, [clearDragState])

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

  const evictNonCurrentThumbnails = useCallback((
    reason: PresentationCacheEvictionReason = 'clear',
  ): number => {
    const { currentSlide: activeIndex, slideCount: totalSlides } = latestStateRef.current
    const prevOrder = lruOrderRef.current
    const prevCount = prevOrder.length
    if (prevCount === 0) {
      return 0
    }
    if (reason === 'idle') {
      if (typeof IntersectionObserver === 'undefined' || intersectingRef.current.size === 0) {
        return 0
      }
      const retained = prevOrder.filter((index) => (
        index >= 0
        && index < totalSlides
        && (index === activeIndex || intersectingRef.current.has(index))
      ))
      const evicted = Math.max(0, prevCount - retained.length)
      if (evicted === 0) {
        return 0
      }
      lruOrderRef.current = retained
      const nextSet = new Set(retained)
      setMountedSlides((prev) => {
        if (areNumberSetsEqual(prev, nextSet)) {
          return prev
        }
        return nextSet
      })
      return evicted
    }
    const retained: number[] = []
    if (activeIndex >= 0 && activeIndex < totalSlides) {
      retained.push(activeIndex)
    }
    const evicted = Math.max(0, prevCount - retained.length)
    lruOrderRef.current = retained
    const nextSet = new Set(retained)
    setMountedSlides((prev) => {
      if (areNumberSetsEqual(prev, nextSet)) {
        return prev
      }
      return nextSet
    })
    if (evicted > 0) {
      evictedWhileHiddenRef.current = true
    }
    return evicted
  }, [])

  useEffect(() => {
    if (!registerThumbnailEvictor) {
      return
    }
    registerThumbnailEvictor(evictNonCurrentThumbnails)
    return () => {
      registerThumbnailEvictor(null)
    }
  }, [evictNonCurrentThumbnails, registerThumbnailEvictor])

  useEffect(() => {
    if (sidebarView !== 'slides' || !viewer) {
      return
    }
    const scheduleRestoreIfVisible = () => {
      if (isWindowEffectivelyHidden() || !evictedWhileHiddenRef.current) {
        return
      }
      evictedWhileHiddenRef.current = false
      if (restoreRafRef.current !== null) {
        cancelAnimationFrame(restoreRafRef.current)
      }
      restoreRafRef.current = requestAnimationFrame(() => {
        restoreRafRef.current = null
        syncMountedSlides()
      })
    }
    const onVisibilityChange = () => {
      scheduleRestoreIfVisible()
    }
    if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
      document.addEventListener('visibilitychange', onVisibilityChange)
    }
    const unsubscribeOccluded = subscribeWindowOccluded(() => {
      scheduleRestoreIfVisible()
    })
    return () => {
      unsubscribeOccluded()
      if (typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
        document.removeEventListener('visibilitychange', onVisibilityChange)
      }
      if (restoreRafRef.current !== null) {
        cancelAnimationFrame(restoreRafRef.current)
        restoreRafRef.current = null
      }
    }
  }, [sidebarView, syncMountedSlides, viewer])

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
  }, [currentSlide, effectiveMaxRenderedThumbnails, sidebarView, slideCount, syncMountedSlides, viewer])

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
          onDragOver={handlePanelDragOver}
          onDragLeave={handlePanelDragLeave}
          onDrop={handleDrop}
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
                  draggable={reorderEnabled}
                  isDragging={draggingIndex === index}
                  dropIndicator={dropTarget?.index === index ? dropTarget.placement : null}
                  onDragStart={handleItemDragStart}
                  onDragOver={handleItemDragOver}
                  onDrop={handleItemDrop}
                  onDragEnd={handleDragEnd}
                />
              ))
            : null}
        </div>
      ) : (
        <div
          ref={outlineScrollContainerRef}
          id="presentation-outline-panel"
          className="presentation-sidebar-panel presentation-outline-panel"
          role="tabpanel"
          aria-labelledby="presentation-outline-tab"
          data-testid="presentation-outline"
          onDragOver={handlePanelDragOver}
          onDragLeave={handlePanelDragLeave}
          onDrop={handleDrop}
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
                onSelect={handleSelectSlide}
                draggable={reorderEnabled}
                isDragging={draggingIndex === index}
                dropIndicator={dropTarget?.index === index ? dropTarget.placement : null}
                onDragStart={handleItemDragStart}
                onDragOver={handleItemDragOver}
                onDrop={handleItemDrop}
                onDragEnd={handleDragEnd}
              />
            )
          })}
        </div>
      )}
    </aside>
  )
}
