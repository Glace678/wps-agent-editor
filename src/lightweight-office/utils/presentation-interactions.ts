import type { CSSProperties } from 'react'
import {
  THUMBNAIL_RENDER_WIDTH,
  THUMBNAIL_ROW_CHROME_WIDTH,
} from './presentation-viewer-constants'

const INTERACTIVE_CONTROL_SELECTOR = 'button, a, [role="tab"], [role="button"], [role="menuitem"], [role="separator"]'
const TAB_OR_WIDGET_CONTROL_SELECTOR = '[role="tab"], [role="menuitem"], [role="separator"]'
const TAB_OR_WIDGET_NAVIGATION_KEYS = new Set(['ArrowLeft', 'ArrowRight', 'Home', 'End'])

export function isInlineEditWheelTarget(target: EventTarget | null): boolean {
  return target instanceof Element && Boolean(target.closest('[data-presentation-inline-edit]'))
}

export function shouldDeferPresentationKeyToControl(target: EventTarget | null, key: string): boolean {
  if (!(target instanceof Element)) return false
  if ((key === ' ' || key === 'Enter') && target.closest(INTERACTIVE_CONTROL_SELECTOR)) return true
  if (TAB_OR_WIDGET_NAVIGATION_KEYS.has(key) && target.closest(TAB_OR_WIDGET_CONTROL_SELECTOR)) return true
  return false
}

export function measureThumbnailPaneScale(pane: HTMLElement, fallbackPaneWidth: number): number {
  const frame = pane.querySelector<HTMLElement>('.presentation-thumbnail-frame')
  const measuredFrameWidth = frame?.clientWidth ?? 0
  const measuredPaneWidth = pane.clientWidth > 0 ? pane.clientWidth : fallbackPaneWidth
  const previewWidth = measuredFrameWidth > 0
    ? measuredFrameWidth
    : Math.max(1, measuredPaneWidth - THUMBNAIL_ROW_CHROME_WIDTH)
  return previewWidth / THUMBNAIL_RENDER_WIDTH
}

export function buildThumbnailPaneStyle(thumbnailPaneWidth: number): CSSProperties {
  return { width: thumbnailPaneWidth }
}
