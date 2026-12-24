import { useCallback, type CSSProperties, type KeyboardEvent, type RefObject } from 'react'
import type { PptxViewer } from '@aiden0z/pptx-renderer'
import { useTranslation } from '@/lib/i18n/runtime'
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
}

export function PresentationSlideNavigator({
  thumbnailPaneRef, thumbnailPaneStyle, sidebarView, setSidebarView, presentationOutline,
  viewer, slideCount, currentSlide, aspectRatio, goToSlide,
}: SlideNavigatorProps) {
  const { t } = useTranslation()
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
                  onSelect={(next) => void goToSlide(next)}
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
