import { ChevronDown, Minimize2, Play, Scan, ZoomIn, ZoomOut } from 'lucide-react'
import * as DropdownMenu from '@radix-ui/react-dropdown-menu'
import { useTranslation } from '@/lib/i18n/runtime'
import { MAX_ZOOM, MIN_ZOOM, ZOOM_STEP, presentationMenuContentClass, presentationMenuItemClass } from '../utils/presentation-viewer-constants'
import { PresentationToolbarTooltip } from './presentation-controls'

export function PresentationZoomControls({ zoom, onZoom, onFit }: {
  zoom: number
  onZoom: (value: number) => void
  onFit: () => void
}) {
  const { t } = useTranslation()
  return (
  <div className="presentation-zoom-controls contents">
    <div className="presentation-toolbar-separator" />
    <PresentationToolbarTooltip label={t('menu.zoomOut')}>
      <button
        type="button"
        className="presentation-icon-button"
        disabled={zoom <= MIN_ZOOM}
        aria-label={t('menu.zoomOut')}
        data-testid="presentation-zoom-out"
        onClick={() => onZoom(zoom - ZOOM_STEP)}
      >
        <ZoomOut />
      </button>
    </PresentationToolbarTooltip>
    <PresentationToolbarTooltip label={t('presentationViewer.fitSlide')}>
      <button
        type="button"
        className="presentation-zoom-value"
        aria-label={t('presentationViewer.fitSlide')}
        data-testid="presentation-zoom-value"
        onClick={() => onFit()}
      >
        {zoom}%
      </button>
    </PresentationToolbarTooltip>
    <PresentationToolbarTooltip label={t('menu.zoomIn')}>
      <button
        type="button"
        className="presentation-icon-button"
        disabled={zoom >= MAX_ZOOM}
        aria-label={t('menu.zoomIn')}
        data-testid="presentation-zoom-in"
        onClick={() => onZoom(zoom + ZOOM_STEP)}
      >
        <ZoomIn />
      </button>
    </PresentationToolbarTooltip>
    <PresentationToolbarTooltip label={t('presentationViewer.fitSlide')}>
      <button
        type="button"
        className="presentation-icon-button"
        aria-label={t('presentationViewer.fitSlide')}
        data-testid="presentation-fit-slide"
        onClick={() => onFit()}
      >
        <Scan />
      </button>
    </PresentationToolbarTooltip>
  </div>
  )
}

export function PresentationSlideshowControls({ isPresenting, disabled, onStart, onStop }: {
  isPresenting: boolean
  disabled: boolean
  onStart: (fromBeginning: boolean) => void
  onStop: () => void
}) {
  const { t } = useTranslation()
  return isPresenting ? (
    <PresentationToolbarTooltip label={t('presentationViewer.exitSlideshow')}>
      <button
        type="button"
        className="presentation-icon-button"
        aria-label={t('presentationViewer.exitSlideshow')}
        data-testid="presentation-exit-slideshow"
        onClick={() => void onStop()}
      >
        <Minimize2 />
      </button>
    </PresentationToolbarTooltip>
  ) : (
    <div className="presentation-split-command presentation-slideshow-button">
      <button
        type="button"
        className="presentation-command-button presentation-split-command-main"
        disabled={disabled}
        aria-label={t('presentationViewer.startSlideshow')}
        data-testid="presentation-start-slideshow"
        onClick={() => void onStart(false)}
      >
        <Play className="h-4 w-4 fill-current" />
        <span>{t('presentationViewer.slideshow')}</span>
      </button>
      <DropdownMenu.Root modal={false}>
        <DropdownMenu.Trigger asChild>
          <button
            type="button"
            className="presentation-split-command-arrow"
            disabled={disabled}
            aria-label={t('presentationViewer.slideshowOptions')}
            data-testid="presentation-slideshow-menu"
          >
            <ChevronDown />
          </button>
        </DropdownMenu.Trigger>
        <DropdownMenu.Portal>
          <DropdownMenu.Content sideOffset={4} align="end" className={presentationMenuContentClass}>
            <DropdownMenu.Item
              className={presentationMenuItemClass}
              data-testid="presentation-start-from-beginning"
              onSelect={() => void onStart(true)}
            >
              <Play className="h-4 w-4 fill-current" />
              <span className="flex-1">{t('presentationViewer.startFromBeginning')}</span>
              <span className="text-[11px] text-muted-foreground">F5</span>
            </DropdownMenu.Item>
            <DropdownMenu.Item
              className={presentationMenuItemClass}
              data-testid="presentation-start-from-current"
              onSelect={() => void onStart(false)}
            >
              <Play className="h-4 w-4" />
              <span className="flex-1">{t('presentationViewer.startFromCurrent')}</span>
              <span className="text-[11px] text-muted-foreground">Shift+F5</span>
            </DropdownMenu.Item>
          </DropdownMenu.Content>
        </DropdownMenu.Portal>
      </DropdownMenu.Root>
    </div>
  )
}
