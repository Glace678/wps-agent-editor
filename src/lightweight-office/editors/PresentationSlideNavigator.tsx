import { useCallback, useEffect, useRef, useState, type CSSProperties, type KeyboardEvent, type PointerEvent as ReactPointerEvent, type RefObject } from 'react'
import type { PptxViewer } from '@aiden0z/pptx-renderer'
import { useTranslation } from '@/lib/i18n/runtime'
import { startPointerDrag, type PointerDragHandle } from '@/lib/pointer-drag'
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
  registerThumbnailEvictor?: (evictor: (() => number) | null) => void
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
  const activeDragRef = useRef<PointerDragHandle | null>(null)
  const reorderEnabled = canReorderSlides && slideCount > 1 && Boolean(onMoveSlide)

  const clearDragState = useCallback(() => {
    draggingIndexRef.current = null
    dropTargetRef.current = null
    activeDragRef.current = null
    setDraggingIndex(null)
    setDropTarget(null)
  }, [])

  useEffect(() => {
    if (!reorderEnabled) {
      activeDragRef.current?.cancel()
      clearDragState()
    }
  }, [clearDragState, reorderEnabled, sidebarView])

  useEffect(() => () => {
    activeDragRef.current?.cancel()
    activeDragRef.current = null
  }, [])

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

  const handleItemPointerDown = useCallback((index: number, event: ReactPointerEvent<HTMLButtonElement>) => {
    if (!reorderEnabled || event.button !== 0) {
      return
    }
    const label = t('presentationViewer.slideLabel', { number: index + 1 })
    const handle = startPointerDrag(event, {
      preview: { label },
      onStart: () => {
        if (!reorderEnabled) {
          return false
        }
        draggingIndexRef.current = index
        dropTargetRef.current = null
        setDraggingIndex(index)
        setDropTarget(null)
        return true
      },
      onMove: (state) => {
        const from = draggingIndexRef.current
        if (!reorderEnabled || from === null) {
          return
        }
        const container = sidebarView === 'slides'
          ? scrollContainerRef.current
          : outlineScrollContainerRef.current
        if (!container) {
          return
        }
        autoScrollPanel(state.clientY)
        const containerRect = container.getBoundingClientRect()
        if (
          containerRect.width > 0
          && containerRect.height > 0
          && (
            state.clientX < containerRect.left
            || state.clientX > containerRect.right
            || state.clientY < containerRect.top
            || state.clientY > containerRect.bottom
          )
        ) {
          updateDropTarget(from, null)
          return
        }

        const itemButtons = container.querySelectorAll<HTMLButtonElement>('[data-slide-index]')
        let firstMeasured: { index: number; top: number } | null = null
        let lastMeasured: { index: number; bottom: number } | null = null
        let matchedTarget: SlideDropTarget | null = null

        for (const button of itemButtons) {
          const rawIndex = button.getAttribute('data-slide-index')
          const itemIndex = rawIndex !== null ? Number(rawIndex) : Number.NaN
          if (!Number.isInteger(itemIndex)) {
            continue
          }
          const rect = button.getBoundingClientRect()
          if (rect.height <= 0) {
            continue
          }
          if (!firstMeasured || rect.top < firstMeasured.top) {
            firstMeasured = { index: itemIndex, top: rect.top }
          }
          if (!lastMeasured || rect.bottom > lastMeasured.bottom) {
            lastMeasured = { index: itemIndex, bottom: rect.bottom }
          }
          if (state.clientY >= rect.top && state.clientY <= rect.bottom) {
            const placement = computeDropPlacement(state.clientY, rect.top, rect.height)
            matchedTarget = { index: itemIndex, placement }
            break
          }
        }

        if (!matchedTarget) {
          if (lastMeasured && state.clientY > lastMeasured.bottom) {
            matchedTarget = { index: slideCount - 1, placement: 'after' }
          } else if (firstMeasured && state.clientY < firstMeasured.top) {
            matchedTarget = { index: 0, placement: 'before' }
          }
        }

        updateDropTarget(from, matchedTarget)
      },
      onDrop: () => {
        const from = draggingIndexRef.current
        const target = dropTargetRef.current
        clearDragState()
        if (!reorderEnabled || from === null || !target) {
          return
        }
        const toIndex = computeMoveTargetIndex(from, target, slideCount)
        if (toIndex === null) {
          return
        }
        void onMoveSlide?.(from, toIndex)
      },
      onCancel: () => {
        clearDragState()
      },
    })
    activeDragRef.current = handle
  }, [autoScrollPanel, clearDragState, onMoveSlide, reorderEnabled, sidebarView, slideCount, t, updateDropTarget])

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

  const evictNonCurrentThumbnails = useCallback((): number => {
    const { currentSlide: activeIndex, slideCount: totalSlides } = latestStateRef.current
    const prevCount = lruOrderRef.current.length
    if (prevCount === 0) {
      return 0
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
                  reorderable={reorderEnabled}
                  isDragging={draggingIndex === index}
                  dropIndicator={dropTarget?.index === index ? dropTarget.placement : null}
                  onPointerDown={handleItemPointerDown}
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
                reorderable={reorderEnabled}
                isDragging={draggingIndex === index}
                dropIndicator={dropTarget?.index === index ? dropTarget.placement : null}
                onPointerDown={handleItemPointerDown}
              />
            )
          })}
        </div>
      )}
    </aside>
  )
}
