import {
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
  type RefObject,
} from 'react'
import { isImeComposing } from '@/lib/ime'
import { hasOpenModalDialog } from '@/lib/use-modal-dialog'
import {
  BookOpen,
  ChevronDown,
  ChevronUp,
  Eye,
  FileText,
  Focus,
  Globe2,
  ListTree,
  Minus,
  Plus,
} from 'lucide-react'
import DOMPurify, { type Config as DOMPurifyConfig } from 'dompurify'
import { useDocumentZoom } from '@/components/layout/modules/DocumentZoom'
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from '@/components/ui/tooltip'
import { useTranslation } from '@/lib/i18n/runtime'
import { findWordScrollContainer } from './WordDocumentLayout'

export type WordViewMode = 'page' | 'outline' | 'reading' | 'web'

export interface WordOutlineItem {
  level: number
  text: string
  nodeId: string
  pos?: number
  ordinal?: number
}

export interface WordViewSnapshot {
  html: string
  outline: WordOutlineItem[]
}

interface WordAlternateViewProps {
  mode: Exclude<WordViewMode, 'page'>
  snapshot: WordViewSnapshot
  zoom: number
  onOutlineSelect?: (item: WordOutlineItem) => void
}

interface WordViewStatusBarProps {
  editorRootRef: RefObject<HTMLElement>
  eyeCare: boolean
  onEyeCareChange: (enabled: boolean) => void
  viewMode: WordViewMode
  onViewModeChange: (mode: WordViewMode) => void
}

type ZoomChoice = '200' | '100' | '75' | 'page-width' | 'text-width' | 'whole-page' | 'custom'
type FitZoomChoice = Extract<ZoomChoice, 'page-width' | 'text-width' | 'whole-page'>

const MIN_ZOOM_PERCENT = 10
const MAX_ZOOM_PERCENT = 500
const MAX_TEXT_WIDTH_SAMPLES = 24
const MAX_SANITIZE_CACHE_ENTRIES = 4
const ALTERNATE_HTML_SANITIZE_CACHE = new Map<string, string>()

export function sanitizeAlternateHtml(rawHtml: string): string {
  const cached = ALTERNATE_HTML_SANITIZE_CACHE.get(rawHtml)
  if (cached !== undefined) {
    ALTERNATE_HTML_SANITIZE_CACHE.delete(rawHtml)
    ALTERNATE_HTML_SANITIZE_CACHE.set(rawHtml, cached)
    return cached
  }
  const clean = DOMPurify.sanitize(rawHtml, {
    USE_PROFILES: { html: true },
    FORBID_TAGS: ['script', 'iframe', 'object', 'embed', 'form', 'base'],
    FORBID_ATTR: ['onerror', 'onload', 'onclick', 'onmouseover'],
  })
  ALTERNATE_HTML_SANITIZE_CACHE.set(rawHtml, clean)
  if (ALTERNATE_HTML_SANITIZE_CACHE.size > MAX_SANITIZE_CACHE_ENTRIES) {
    const oldestKey = ALTERNATE_HTML_SANITIZE_CACHE.keys().next().value
    if (oldestKey !== undefined) ALTERNATE_HTML_SANITIZE_CACHE.delete(oldestKey)
  }
  return clean
}
const ZOOM_SLIDER_VALUES = [
  10, 20, 30, 40, 50, 60, 70, 75, 80, 90, 100,
  110, 120, 130, 140, 150, 175, 200, 250, 350, 500,
] as const

function clampPercent(value: number): number {
  return Math.min(MAX_ZOOM_PERCENT, Math.max(MIN_ZOOM_PERCENT, Math.round(value)))
}

function fixedChoice(percent: number): ZoomChoice {
  if (percent === 200) return '200'
  if (percent === 100) return '100'
  if (percent === 75) return '75'
  return 'custom'
}

function isFitChoice(choice: ZoomChoice): choice is FitZoomChoice {
  return choice === 'page-width' || choice === 'text-width' || choice === 'whole-page'
}

function nearestSliderIndex(percent: number): number {
  let nearest = 0
  let distance = Number.POSITIVE_INFINITY
  ZOOM_SLIDER_VALUES.forEach((value, index) => {
    const nextDistance = Math.abs(value - percent)
    if (nextDistance < distance) {
      distance = nextDistance
      nearest = index
    }
  })
  return nearest
}

function measureTextBaseWidth(
  page: HTMLElement,
  currentScale: number,
  pageRect = page.getBoundingClientRect(),
): number {
  const contentBox = typeof page.querySelector === 'function'
    ? page.querySelector<HTMLElement>(
        '.superdoc-page-body, .superdoc-page-content, .superdoc-page__content',
      )
    : null
  if (contentBox) {
    const contentRect = contentBox.getBoundingClientRect()
    if (contentRect.width > 0 && contentRect.width < pageRect.width) {
      return Math.max(page.offsetWidth * 0.45, contentRect.width / Math.max(currentScale, 0.01))
    }
  }

  const candidates = typeof page.querySelectorAll === 'function'
    ? page.querySelectorAll<HTMLElement>(
        '.superdoc-line, [data-layout-fragment-id], [data-pm-start]',
      )
    : []
  const step = candidates.length > MAX_TEXT_WIDTH_SAMPLES
    ? Math.ceil(candidates.length / MAX_TEXT_WIDTH_SAMPLES)
    : 1
  let left = Number.POSITIVE_INFINITY
  let right = Number.NEGATIVE_INFINITY
  for (let i = 0; i < candidates.length; i += step) {
    const rect = candidates[i].getBoundingClientRect()
    if (rect.width <= 0 || rect.height <= 0) continue
    if (rect.right < pageRect.left || rect.left > pageRect.right) continue
    left = Math.min(left, Math.max(pageRect.left, rect.left))
    right = Math.max(right, Math.min(pageRect.right, rect.right))
  }
  const visualWidth = right > left ? right - left : pageRect.width * 0.78
  return Math.max(page.offsetWidth * 0.45, visualWidth / Math.max(currentScale, 0.01))
}

function resolveFitViewport(editorRoot: ParentNode): HTMLElement | null {
  return (
    findWordScrollContainer(editorRoot) ??
    editorRoot.querySelector<HTMLElement>('.superdoc__sub-document')
  )
}

function hasPositiveRect(rect: DOMRect | DOMRectReadOnly): boolean {
  return (
    Number.isFinite(rect.top) &&
    Number.isFinite(rect.bottom) &&
    Number.isFinite(rect.width) &&
    Number.isFinite(rect.height) &&
    rect.width > 0 &&
    rect.height > 0
  )
}

export function selectFitTargetPage(
  editorRoot: ParentNode,
  viewportOverride?: HTMLElement | null,
): HTMLElement | null {
  const viewport = viewportOverride ?? resolveFitViewport(editorRoot)
  if (!viewport) return null
  const vpRect = viewport.getBoundingClientRect()
  if (!hasPositiveRect(vpRect)) return null

  const validPages: Array<{ page: HTMLElement; rect: DOMRect }> = []
  for (const page of Array.from(editorRoot.querySelectorAll<HTMLElement>('.superdoc-page'))) {
    const rect = page.getBoundingClientRect()
    if (hasPositiveRect(rect)) validPages.push({ page, rect })
  }
  if (validPages.length === 0) return null

  const viewportCenterY = (vpRect.top + vpRect.bottom) / 2
  let centerMatch: { page: HTMLElement; rect: DOMRect } | null = null
  for (const entry of validPages) {
    if (entry.rect.top <= viewportCenterY && entry.rect.bottom >= viewportCenterY) {
      if (!centerMatch || entry.rect.width > centerMatch.rect.width) centerMatch = entry
    }
  }
  if (centerMatch) return centerMatch.page

  const OVERLAP_TIE_EPSILON = 0.5
  let bestOverlap: { page: HTMLElement; rect: DOMRect; overlap: number } | null = null
  for (const entry of validPages) {
    const overlap = Math.min(entry.rect.bottom, vpRect.bottom) - Math.max(entry.rect.top, vpRect.top)
    if (overlap <= 0) continue
    if (
      !bestOverlap ||
      overlap > bestOverlap.overlap + OVERLAP_TIE_EPSILON ||
      (Math.abs(overlap - bestOverlap.overlap) <= OVERLAP_TIE_EPSILON &&
        entry.rect.width > bestOverlap.rect.width)
    ) {
      bestOverlap = { ...entry, overlap }
    }
  }
  if (bestOverlap) return bestOverlap.page
  return validPages[0].page
}

export function calculateFitPercent(
  editorRoot: HTMLElement,
  choice: FitZoomChoice,
  currentZoom: number,
): number | null {
  const viewport = resolveFitViewport(editorRoot)
  const page = selectFitTargetPage(editorRoot, viewport)
  if (!viewport || !page) return null

  let cachedPageRect: DOMRect | null = null
  const getPageRect = () => {
    if (cachedPageRect === null) cachedPageRect = page.getBoundingClientRect()
    return cachedPageRect
  }
  const baseWidth = page.offsetWidth || getPageRect().width / Math.max(currentZoom, 0.01)
  const baseHeight = page.offsetHeight || getPageRect().height / Math.max(currentZoom, 0.01)
  if (!baseWidth || !baseHeight) return null

  const rightSidebar = editorRoot.querySelector<HTMLElement>('.superdoc__right-sidebar')
  const sidebarWidth = rightSidebar ? rightSidebar.offsetWidth : 0
  const availableWidth = Math.max(1, viewport.clientWidth - sidebarWidth - 36)
  const availableHeight = Math.max(1, viewport.clientHeight - 28)

  if (choice === 'page-width') {
    return clampPercent((availableWidth / baseWidth) * 100)
  }
  if (choice === 'text-width') {
    const pageRect = getPageRect()
    const measuredScale = pageRect.width > 0 ? pageRect.width / baseWidth : currentZoom
    const textWidth = measureTextBaseWidth(page, measuredScale, pageRect)
    return clampPercent((availableWidth / textWidth) * 100)
  }
  return clampPercent(Math.min(availableWidth / baseWidth, availableHeight / baseHeight) * 100)
}

function ControlTooltip({ label, children }: { label: string; children: ReactNode }) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>{children}</TooltipTrigger>
      <TooltipContent side="top" className="whitespace-nowrap rounded-md px-2 py-1 text-xs">
        {label}
      </TooltipContent>
    </Tooltip>
  )
}

export const WORD_ALTERNATE_VIEW_PURIFY_CONFIG: DOMPurifyConfig = {
  USE_PROFILES: { html: true },
  ALLOW_DATA_ATTR: false,
  FORBID_TAGS: [
    'script',
    'style',
    'iframe',
    'object',
    'embed',
    'form',
    'input',
    'button',
    'textarea',
    'select',
    'option',
    'fieldset',
    'legend',
    'base',
    'link',
    'meta',
  ],
  FORBID_ATTR: [
    'formaction',
    'srcdoc',
    'autofocus',
    'onerror',
    'onload',
    'onclick',
    'onmouseover',
  ],
}

export function sanitizeWordAlternateViewHtml(html: string): string {
  return DOMPurify.sanitize(html, WORD_ALTERNATE_VIEW_PURIFY_CONFIG)
}

function getOutlineItemTabIndex(
  interactive: boolean,
  index: number,
  activeIndex: number,
): number | undefined {
  if (!interactive) return undefined
  return index === activeIndex ? 0 : -1
}

export function WordAlternateView({ mode, snapshot, zoom, onOutlineSelect }: WordAlternateViewProps) {
  const { t } = useTranslation()
  const style = { '--word-alternate-zoom': String(zoom) } as CSSProperties
  const outlineTreeRef = useRef<HTMLDivElement>(null)
  const [activeOutlineIndex, setActiveOutlineIndex] = useState(0)

  useEffect(() => {
    setActiveOutlineIndex((current) => {
      if (snapshot.outline.length === 0) return 0
      return Math.min(current, snapshot.outline.length - 1)
    })
  }, [snapshot.outline.length])

  // snapshot.html may originate from imports, collaboration, or other untrusted
  // sources. Sanitize here in the component that renders it, rather than relying
  // on every upstream caller to sanitize. The safe-HTML profile keeps document
  // structure/styling while stripping scripts, <style> blocks, form controls,
  // metadata tags, event handlers, data-* attributes, and javascript: URLs.
  const sanitizedHtml = useMemo(
    () => (mode === 'outline' ? '' : sanitizeWordAlternateViewHtml(snapshot.html)),
    [mode, snapshot.html],
  )

  const clampedOutlineIndex = Math.min(activeOutlineIndex, Math.max(0, snapshot.outline.length - 1))
  const interactive = Boolean(onOutlineSelect)

  const handleOutlineItemKeyDown = (
    event: ReactKeyboardEvent<HTMLDivElement>,
    item: WordOutlineItem,
    index: number,
    selectOutline: (selected: WordOutlineItem) => void,
  ) => {
    if (isImeComposing(event)) return
    const total = snapshot.outline.length
    let nextIndex: number
    switch (event.key) {
      case 'Enter':
      case ' ':
        event.preventDefault()
        selectOutline(item)
        return
      case 'ArrowDown':
        nextIndex = Math.min(total - 1, index + 1)
        break
      case 'ArrowUp':
        nextIndex = Math.max(0, index - 1)
        break
      case 'Home':
        nextIndex = 0
        break
      case 'End':
        nextIndex = total - 1
        break
      default:
        return
    }
    event.preventDefault()
    setActiveOutlineIndex(nextIndex)
    const target = outlineTreeRef.current?.querySelector<HTMLElement>(
      `[data-outline-index="${nextIndex}"]`,
    )
    target?.focus()
    target?.scrollIntoView({ block: 'nearest' })
  }

  const renderBody = () => {
    if (mode !== 'outline') {
      return (
        <div className="word-alternate-surface">
          <div
            className="word-alternate-content"
            dangerouslySetInnerHTML={{ __html: sanitizedHtml }}
          />
        </div>
      )
    }

    let outlineContent: ReactNode
    if (snapshot.outline.length === 0) {
      outlineContent = <p className="word-outline-empty">{t('wordLayout.outlineEmpty')}</p>
    } else {
      outlineContent = snapshot.outline.map((item, index) => (
        <div
          key={`${item.nodeId}:${index}`}
          className={interactive ? 'word-outline-item word-outline-item--interactive' : 'word-outline-item'}
          data-outline-level={item.level}
          data-outline-index={index}
          role="treeitem"
          tabIndex={getOutlineItemTabIndex(interactive, index, clampedOutlineIndex)}
          aria-level={item.level}
          style={{
            paddingInlineStart: `${Math.max(0, item.level - 1) * 22}px`,
            fontSize: `${Math.max(0.9, 1.2 - item.level * 0.06)}em`,
          }}
          onClick={onOutlineSelect ? () => onOutlineSelect(item) : undefined}
          onFocus={onOutlineSelect ? () => setActiveOutlineIndex(index) : undefined}
          onKeyDown={
            onOutlineSelect
              ? (event) => handleOutlineItemKeyDown(event, item, index, onOutlineSelect)
              : undefined
          }
        >
          <span className="word-outline-marker" aria-hidden="true" />
          <span>{item.text}</span>
        </div>
      ))
    }

    return (
      <div
        ref={outlineTreeRef}
        className="word-outline-surface"
        role="tree"
        aria-label={t('wordLayout.outlineView')}
      >
        {outlineContent}
      </div>
    )
  }

  return (
    <div
      className={`word-alternate-view word-alternate-view--${mode}`}
      data-testid={`word-${mode}-view`}
      data-word-alternate-view={mode}
      style={style}
      role="document"
      aria-label={t(`wordLayout.${mode}View`)}
    >
      {renderBody()}
    </div>
  )
}

function isZoomShortcutEditableTarget(target: EventTarget | null): boolean {
  const element = target instanceof HTMLElement
    ? target
    : target instanceof Node
      ? target.parentElement
      : null
  if (!element) return false
  if (element.isContentEditable) return true
  const editableAttr = element.getAttribute('contenteditable')
  if (editableAttr === '' || editableAttr === 'true') return true
  if (editableAttr !== 'false') {
    const editableAncestor = element.closest?.('[contenteditable]')
    const ancestorAttr = editableAncestor?.getAttribute('contenteditable')
    if (ancestorAttr === '' || ancestorAttr === 'true') return true
  }
  if (element.tagName === 'TEXTAREA' || element.tagName === 'SELECT') return true
  if (element.tagName === 'INPUT') {
    const type = (element as HTMLInputElement).type.toLowerCase()
    return type !== 'radio'
      && type !== 'checkbox'
      && type !== 'button'
      && type !== 'submit'
      && type !== 'reset'
  }
  return false
}

export function WordViewStatusBar({
  editorRootRef,
  eyeCare,
  onEyeCareChange,
  viewMode,
  onViewModeChange,
}: WordViewStatusBarProps) {
  const { t } = useTranslation()
  const { percent, setZoomPercent } = useDocumentZoom()
  const radioName = useId()
  const menuRef = useRef<HTMLDivElement>(null)
  const customInputRef = useRef<HTMLInputElement>(null)
  const expectedPercentRef = useRef<number | null>(null)
  const applyFitRef = useRef<(choice: FitZoomChoice) => void>(() => {})
  const triggerRef = useRef<HTMLButtonElement>(null)
  const viewModeRef = useRef(viewMode)
  viewModeRef.current = viewMode

  const restoreFocusAfterZoomClose = () => {
    requestAnimationFrame(() => {
      if (hasOpenModalDialog()) return
      const editorSurface = editorRootRef.current?.querySelector<HTMLElement>('.ProseMirror')
        ?? document.querySelector<HTMLElement>('.ProseMirror')
      if (viewModeRef.current === 'page' && editorSurface?.isConnected) {
        editorSurface.focus({ preventScroll: true })
        return
      }
      if (triggerRef.current?.isConnected) {
        triggerRef.current.focus({ preventScroll: true })
      }
    })
  }
  const sliderFrameRef = useRef<number | null>(null)
  const pendingSliderIndex = useRef(0)
  const [menuOpen, setMenuOpen] = useState(false)
  const [zoomChoice, setZoomChoice] = useState<ZoomChoice>(() => fixedChoice(percent))
  const [customPercent, setCustomPercent] = useState(String(percent))

  const sliderIndex = useMemo(() => nearestSliderIndex(percent), [percent])
  const sliderProgress = (sliderIndex / (ZOOM_SLIDER_VALUES.length - 1)) * 100

  const applyPercent = (value: number, choice = fixedChoice(clampPercent(value))) => {
    const next = clampPercent(value)
    expectedPercentRef.current = next === percent ? null : next
    setZoomChoice(choice)
    setCustomPercent(String(next))
    setZoomPercent(next)
  }

  const applyFit = (choice: FitZoomChoice) => {
    setZoomChoice(choice)
    const editorRoot = editorRootRef.current
    if (!editorRoot) return
    const next = calculateFitPercent(editorRoot, choice, percent / 100)
    if (next !== null) applyPercent(next, choice)
  }
  applyFitRef.current = applyFit

  useEffect(() => {
    const expected = expectedPercentRef.current
    if (expected !== null && Math.abs(expected - percent) <= 1) {
      expectedPercentRef.current = null
    } else if (expected === null) {
      setZoomChoice(fixedChoice(percent))
    } else {
      expectedPercentRef.current = null
      setZoomChoice(fixedChoice(percent))
    }
    setCustomPercent(String(percent))
  }, [percent])

  useEffect(() => {
    if (!menuOpen) return
    const isInside = (target: EventTarget | null) =>
      target instanceof Node
      && Boolean(menuRef.current?.contains(target) || triggerRef.current?.contains(target))
    const onPointerDown = (event: PointerEvent) => {
      if (!isInside(event.target)) setMenuOpen(false)
    }
    const onFocusIn = (event: FocusEvent) => {
      if (!isInside(event.target)) setMenuOpen(false)
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (isImeComposing(event)) return
      if (event.defaultPrevented || hasOpenModalDialog()) return
      const insideMenu = isInside(event.target)
      const isDocumentTarget =
        event.target === document
        || event.target === document.body
        || event.target === document.documentElement
      if (event.key === 'Escape') {
        if (!insideMenu && (!isDocumentTarget || isZoomShortcutEditableTarget(document.activeElement))) {
          return
        }
        event.preventDefault()
        event.stopPropagation()
        setMenuOpen(false)
        restoreFocusAfterZoomClose()
        return
      }
      if (event.ctrlKey || event.metaKey || event.altKey) return
      if (!insideMenu && (!isDocumentTarget || isZoomShortcutEditableTarget(document.activeElement))) {
        return
      }
      if (isZoomShortcutEditableTarget(event.target)) return
      const key = event.key.toLowerCase()
      if (key === 'p') {
        event.preventDefault()
        applyFitRef.current('page-width')
      } else if (key === 't') {
        event.preventDefault()
        applyFitRef.current('text-width')
      } else if (key === 'w') {
        event.preventDefault()
        applyFitRef.current('whole-page')
      } else if (key === 'e') {
        event.preventDefault()
        setZoomChoice('custom')
        customInputRef.current?.focus()
        customInputRef.current?.select()
      }
    }
    document.addEventListener('pointerdown', onPointerDown, true)
    document.addEventListener('focusin', onFocusIn, true)
    document.addEventListener('keydown', onKeyDown, true)
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true)
      document.removeEventListener('focusin', onFocusIn, true)
      document.removeEventListener('keydown', onKeyDown, true)
    }
  }, [menuOpen])

  useEffect(() => {
    if (!isFitChoice(zoomChoice) || viewMode !== 'page') return
    const editorRoot = editorRootRef.current
    if (!editorRoot) return
    let frame: number | null = null
    let pendingAfterDrag = false
    const schedule = () => {
      if (frame !== null) return
      frame = requestAnimationFrame(() => {
        frame = null
        if (editorRoot.closest('[data-panel-resizing="true"]')) {
          pendingAfterDrag = true
          return
        }
        pendingAfterDrag = false
        applyFitRef.current(zoomChoice)
      })
    }
    const observer = new ResizeObserver(schedule)
    observer.observe(editorRoot)
    const panelLayout = editorRoot.closest('[data-panel="document-editor"]')?.parentElement ?? null
    const panelResizeObserver = panelLayout
      ? new MutationObserver(() => {
          if (pendingAfterDrag && !editorRoot.closest('[data-panel-resizing="true"]')) {
            pendingAfterDrag = false
            schedule()
          }
        })
      : null
    if (panelLayout) {
      panelResizeObserver?.observe(panelLayout, {
        attributes: true,
        attributeFilter: ['data-panel-resizing'],
      })
    }
    return () => {
      observer.disconnect()
      panelResizeObserver?.disconnect()
      if (frame !== null) cancelAnimationFrame(frame)
    }
  }, [editorRootRef, zoomChoice, viewMode])

  // Cancel a pending slider rAF on unmount so it cannot write to shared zoom
  // state after the component (or its document) has been torn down.
  useEffect(
    () => () => {
      if (sliderFrameRef.current !== null) cancelAnimationFrame(sliderFrameRef.current)
    },
    [],
  )

  const commitCustomPercent = () => {
    const next = Number(customPercent)
    if (Number.isFinite(next)) applyPercent(next, 'custom')
    else setCustomPercent(String(percent))
  }

  const viewControls = [
    { mode: 'page' as const, label: t('wordLayout.pageView'), Icon: FileText },
    { mode: 'outline' as const, label: t('wordLayout.outlineView'), Icon: ListTree },
    { mode: 'reading' as const, label: t('wordLayout.readingView'), Icon: BookOpen },
    { mode: 'web' as const, label: t('wordLayout.webView'), Icon: Globe2 },
  ]

  const zoomOptions: Array<{
    choice: Exclude<ZoomChoice, 'custom'>
    label: string
    shortcut?: string
    percent?: number
  }> = [
    { choice: '200', label: '200%', percent: 200 },
    { choice: '100', label: '100%', percent: 100 },
    { choice: '75', label: '75%', percent: 75 },
    { choice: 'page-width', label: t('wordLayout.pageWidth'), shortcut: 'P' },
    { choice: 'text-width', label: t('wordLayout.textWidth'), shortcut: 'T' },
    { choice: 'whole-page', label: t('wordLayout.wholePage'), shortcut: 'W' },
  ]

  return (
    <TooltipProvider delayDuration={450}>
      <div className="word-status-bar" data-testid="word-status-bar" dir="ltr">
        <div className="word-status-controls">
          <ControlTooltip label={t('wordLayout.eyeCare')}>
            <button
              type="button"
              className="word-status-icon-button"
              data-active={eyeCare ? 'true' : 'false'}
              data-testid="word-eye-care"
              aria-label={t('wordLayout.eyeCare')}
              aria-pressed={eyeCare}
              onClick={() => onEyeCareChange(!eyeCare)}
            >
              <Eye aria-hidden="true" />
            </button>
          </ControlTooltip>

          <span className="word-status-separator" aria-hidden="true" />

          {viewControls.map(({ mode, label, Icon }) => (
            <ControlTooltip key={mode} label={label}>
              <button
                type="button"
                className="word-status-icon-button"
                data-active={viewMode === mode ? 'true' : 'false'}
                data-testid={`word-view-${mode}`}
                aria-label={label}
                aria-pressed={viewMode === mode}
                onClick={() => onViewModeChange(mode)}
              >
                <Icon aria-hidden="true" />
              </button>
            </ControlTooltip>
          ))}

          <span className="word-status-separator" aria-hidden="true" />

          <ControlTooltip label={t('wordLayout.wholePage')}>
            <button
              type="button"
              className="word-status-icon-button"
              data-active={zoomChoice === 'whole-page' ? 'true' : 'false'}
              data-testid="word-zoom-fit"
              aria-label={t('wordLayout.wholePage')}
              onClick={() => applyFit('whole-page')}
            >
              <Focus aria-hidden="true" />
            </button>
          </ControlTooltip>

          <div className="word-zoom-menu-anchor" ref={menuRef}>
            <button
              ref={triggerRef}
              type="button"
              className="word-zoom-trigger"
              data-testid="word-zoom-trigger"
              aria-label={t('wordLayout.displayScale')}
              aria-haspopup="dialog"
              aria-expanded={menuOpen}
              onClick={() => setMenuOpen((open) => !open)}
            >
              <span>{percent}%</span>
              {menuOpen ? <ChevronUp aria-hidden="true" /> : <ChevronDown aria-hidden="true" />}
            </button>

            {menuOpen && (
              <div
                className="word-zoom-popup"
                data-testid="word-zoom-popup"
                role="dialog"
                aria-label={t('wordLayout.displayScale')}
              >
                <div className="word-zoom-popup-title">{t('wordLayout.displayScale')}</div>
                <div className="word-zoom-options" role="radiogroup">
                  {zoomOptions.map((option) => (
                    <label key={option.choice} className="word-zoom-option">
                      <input
                        type="radio"
                        name={radioName}
                        value={option.choice}
                        checked={zoomChoice === option.choice}
                        data-testid={`word-zoom-option-${option.choice}`}
                        onChange={() => {
                          if (typeof option.percent === 'number') {
                            applyPercent(option.percent, option.choice)
                          } else {
                            applyFit(option.choice as FitZoomChoice)
                          }
                        }}
                      />
                      <span>{option.label}</span>
                      {option.shortcut && <span className="word-zoom-shortcut">({option.shortcut})</span>}
                    </label>
                  ))}
                </div>
                <label className="word-zoom-custom-row">
                  <span>{t('wordLayout.percentage')} (E):</span>
                  <span className="word-zoom-number-field">
                    <input
                      ref={customInputRef}
                      type="number"
                      min={MIN_ZOOM_PERCENT}
                      max={MAX_ZOOM_PERCENT}
                      step={1}
                      value={customPercent}
                      data-testid="word-zoom-custom-input"
                      aria-label={t('wordLayout.percentage')}
                      onFocus={() => setZoomChoice('custom')}
                      onChange={(event) => setCustomPercent(event.target.value)}
                      onBlur={commitCustomPercent}
                      onKeyDown={(event) => {
                        if (isImeComposing(event)) return
                        if (event.key === 'Enter') {
                          event.preventDefault()
                          commitCustomPercent()
                          setMenuOpen(false)
                          restoreFocusAfterZoomClose()
                        }
                      }}
                    />
                    <span aria-hidden="true">%</span>
                  </span>
                </label>
              </div>
            )}
          </div>

          <ControlTooltip label={t('wordLayout.zoomOut')}>
            <button
              type="button"
              className="word-status-icon-button word-zoom-step-button"
              data-testid="word-zoom-out"
              aria-label={t('wordLayout.zoomOut')}
              disabled={percent <= MIN_ZOOM_PERCENT}
              onClick={() => applyPercent(percent - 10)}
            >
              <Minus aria-hidden="true" />
            </button>
          </ControlTooltip>

          <input
            type="range"
            className="word-zoom-slider"
            min={0}
            max={ZOOM_SLIDER_VALUES.length - 1}
            step={1}
            value={sliderIndex}
            style={{ '--word-zoom-progress': `${sliderProgress}%` } as CSSProperties}
            data-testid="word-zoom-slider"
            aria-label={t('wordLayout.displayScale')}
            aria-valuetext={`${percent}%`}
            onChange={(event) => {
              pendingSliderIndex.current = Number(event.target.value)
              if (sliderFrameRef.current !== null) return
              sliderFrameRef.current = requestAnimationFrame(() => {
                sliderFrameRef.current = null
                applyPercent(ZOOM_SLIDER_VALUES[pendingSliderIndex.current] ?? 100)
              })
            }}
          />

          <ControlTooltip label={t('wordLayout.zoomIn')}>
            <button
              type="button"
              className="word-status-icon-button word-zoom-step-button"
              data-testid="word-zoom-in"
              aria-label={t('wordLayout.zoomIn')}
              disabled={percent >= MAX_ZOOM_PERCENT}
              onClick={() => applyPercent(percent + 10)}
            >
              <Plus aria-hidden="true" />
            </button>
          </ControlTooltip>
        </div>
      </div>
    </TooltipProvider>
  )
}
