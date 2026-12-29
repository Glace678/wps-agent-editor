import { PptxViewer, type SlideHandle } from '@aiden0z/pptx-renderer'
import { Presentation } from 'lucide-react'
import { memo, useCallback, useEffect, useRef, useState, type DragEvent as ReactDragEvent, type ReactNode } from 'react'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { cn } from '@/lib/utils'
import type { SlideDropPlacement } from '../utils/presentation-slide-reorder'
import { THUMBNAIL_RENDER_WIDTH } from '../utils/presentation-viewer-constants'
import { normalizeRenderedPresentationSpaces } from '../utils/presentation-spaces'

export function PresentationToolbarTooltip({ label, children }: { label: string; children: ReactNode }) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <span className="inline-flex shrink-0 items-center">{children}</span>
      </TooltipTrigger>
      <TooltipContent
        side="bottom"
        sideOffset={7}
        className="whitespace-nowrap rounded-xl border border-[#7a7a7a] bg-[#555] px-3.5 py-1.5 text-center text-[15px] font-medium leading-normal text-white shadow-md"
        data-testid="presentation-toolbar-tooltip"
      >
        {label}
      </TooltipContent>
    </Tooltip>
  )
}

export const SlideThumbnail = memo(function SlideThumbnail({
  viewer,
  index,
  active,
  label,
  aspectRatio,
  onSelect,
  shouldRender = true,
  registerElement,
  draggable = false,
  isDragging = false,
  dropIndicator = null,
  onDragStart,
  onDragOver,
  onDrop,
  onDragEnd,
}: {
  viewer: PptxViewer
  index: number
  active: boolean
  label: string
  aspectRatio: number
  onSelect: (index: number) => void
  shouldRender?: boolean
  registerElement?: (index: number, element: HTMLButtonElement | null) => void
  draggable?: boolean
  isDragging?: boolean
  dropIndicator?: SlideDropPlacement | null
  onDragStart?: (index: number, event: ReactDragEvent<HTMLButtonElement>) => void
  onDragOver?: (index: number, event: ReactDragEvent<HTMLButtonElement>) => void
  onDrop?: (index: number, event: ReactDragEvent<HTMLButtonElement>) => void
  onDragEnd?: () => void
}) {
  const itemRef = useRef<HTMLButtonElement | null>(null)
  const hostRef = useRef<HTMLSpanElement>(null)
  const handleRef = useRef<SlideHandle | null>(null)
  const [renderFailed, setRenderFailed] = useState(false)

  const setButtonRef = useCallback(
    (node: HTMLButtonElement | null) => {
      itemRef.current = node
      registerElement?.(index, node)
    },
    [index, registerElement],
  )

  useEffect(() => {
    const host = hostRef.current
    if (!host) return

    let disposed = false

    const dispose = () => {
      disposed = true
      const current = handleRef.current
      handleRef.current = null
      try {
        current?.dispose()
      } finally {
        host.replaceChildren()
      }
    }

    if (!shouldRender) {
      dispose()
      setRenderFailed(false)
      return
    }

    setRenderFailed(false)
    const handle = viewer.renderThumbnailToContainer(index, host, { width: THUMBNAIL_RENDER_WIDTH })
    if (!handle) {
      setRenderFailed(true)
      return dispose
    }
    handleRef.current = handle
    void handle.ready
      .then(() => {
        if (disposed || handleRef.current !== handle) return
        normalizeRenderedPresentationSpaces(host)
      })
      .catch(() => {
        if (disposed || handleRef.current !== handle) return
        setRenderFailed(true)
      })

    return dispose
  }, [aspectRatio, index, shouldRender, viewer])

  useEffect(() => {
    if (active) itemRef.current?.scrollIntoView({ block: 'nearest' })
  }, [active])

  return (
    <button
      ref={setButtonRef}
      type="button"
      draggable={draggable}
      className={cn(
        'presentation-thumbnail group relative flex w-full items-start gap-1 border-l-2 py-2 pl-0.5 pr-1.5 text-left',
        active
          ? 'border-[#d24726] bg-black/[0.06] dark:bg-white/[0.07]'
          : 'border-transparent hover:bg-black/[0.04] dark:hover:bg-white/[0.05]',
        draggable && 'presentation-slide-item--draggable',
        isDragging && 'presentation-slide-item--dragging',
        dropIndicator === 'before' && 'presentation-slide-item--drop-before',
        dropIndicator === 'after' && 'presentation-slide-item--drop-after',
      )}
      aria-current={active ? 'page' : undefined}
      aria-label={label}
      data-testid={`presentation-thumbnail-${index + 1}`}
      data-dragging={isDragging ? 'true' : undefined}
      data-drop-indicator={dropIndicator ?? undefined}
      onClick={() => onSelect(index)}
      onDragStart={draggable && onDragStart ? (event) => onDragStart(index, event) : undefined}
      onDragOver={onDragOver ? (event) => onDragOver(index, event) : undefined}
      onDrop={onDrop ? (event) => onDrop(index, event) : undefined}
      onDragEnd={onDragEnd}
    >
      <span className="w-[18px] shrink-0 pt-1 text-right text-[10px] tabular-nums text-muted-foreground">
        {index + 1}
      </span>
      <span
        className={cn(
          'presentation-thumbnail-frame relative block min-w-0 flex-1 overflow-hidden bg-white shadow-sm',
          active ? 'ring-2 ring-[#d24726]' : 'ring-1 ring-black/15 dark:ring-white/20',
        )}
        style={{ aspectRatio }}
        aria-hidden="true"
      >
        <span ref={hostRef} className="presentation-thumbnail-host block" />
        {renderFailed ? (
          <span className="absolute inset-0 flex items-center justify-center bg-[#f4f4f4] text-[#888]">
            <Presentation className="h-5 w-5" />
          </span>
        ) : null}
      </span>
    </button>
  )
})

export function SlideOutlineItem({
  index,
  active,
  title,
  body,
  fallbackTitle,
  onSelect,
  draggable = false,
  isDragging = false,
  dropIndicator = null,
  onDragStart,
  onDragOver,
  onDrop,
  onDragEnd,
}: {
  index: number
  active: boolean
  title: string
  body: string
  fallbackTitle: string
  onSelect: (index: number) => void
  draggable?: boolean
  isDragging?: boolean
  dropIndicator?: SlideDropPlacement | null
  onDragStart?: (index: number, event: ReactDragEvent<HTMLButtonElement>) => void
  onDragOver?: (index: number, event: ReactDragEvent<HTMLButtonElement>) => void
  onDrop?: (index: number, event: ReactDragEvent<HTMLButtonElement>) => void
  onDragEnd?: () => void
}) {
  const itemRef = useRef<HTMLButtonElement>(null)

  useEffect(() => {
    if (active) itemRef.current?.scrollIntoView({ block: 'nearest' })
  }, [active])

  return (
    <button
      ref={itemRef}
      type="button"
      draggable={draggable}
      className={cn(
        'presentation-outline-item relative flex w-full items-start text-left',
        active && 'presentation-outline-item--active',
        draggable && 'presentation-slide-item--draggable',
        isDragging && 'presentation-slide-item--dragging',
        dropIndicator === 'before' && 'presentation-slide-item--drop-before',
        dropIndicator === 'after' && 'presentation-slide-item--drop-after',
      )}
      aria-current={active ? 'page' : undefined}
      aria-label={title ? `${fallbackTitle}: ${title}` : fallbackTitle}
      data-testid={`presentation-outline-slide-${index + 1}`}
      data-dragging={isDragging ? 'true' : undefined}
      data-drop-indicator={dropIndicator ?? undefined}
      onClick={() => onSelect(index)}
      onDragStart={draggable && onDragStart ? (event) => onDragStart(index, event) : undefined}
      onDragOver={onDragOver ? (event) => onDragOver(index, event) : undefined}
      onDrop={onDrop ? (event) => onDrop(index, event) : undefined}
      onDragEnd={onDragEnd}
    >
      <span className="presentation-outline-number" aria-hidden="true">{index + 1}</span>
      <span className="min-w-0 flex-1">
        <span className="presentation-outline-title">{title || fallbackTitle}</span>
        {body ? (
          <span className="presentation-outline-body">
            {body.split('\n').map((line, lineIndex) => (
              <span key={`${lineIndex}-${line}`}>{line}</span>
            ))}
          </span>
        ) : null}
      </span>
    </button>
  )
}
