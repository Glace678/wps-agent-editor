import { PptxViewer, type SlideHandle } from '@aiden0z/pptx-renderer'
import { Presentation } from 'lucide-react'
import { useEffect, useRef, useState, type ReactNode } from 'react'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { cn } from '@/lib/utils'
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

export type SlideThumbnailVisibilityObserver = (
  element: Element,
  onVisibilityChange: (visible: boolean) => void,
) => () => void

export function SlideThumbnail({
  viewer,
  index,
  active,
  label,
  aspectRatio,
  onSelect,
  observeVisibility,
  virtualized = true,
}: {
  viewer: PptxViewer
  index: number
  active: boolean
  label: string
  aspectRatio: number
  onSelect: (index: number) => void
  observeVisibility?: SlideThumbnailVisibilityObserver
  virtualized?: boolean
}) {
  const itemRef = useRef<HTMLButtonElement>(null)
  const hostRef = useRef<HTMLDivElement>(null)
  const handleRef = useRef<SlideHandle | null>(null)
  const [renderFailed, setRenderFailed] = useState(false)

  useEffect(() => {
    const item = itemRef.current
    const host = hostRef.current
    if (!item || !host) return

    let disposed = false
    const dispose = () => {
      handleRef.current?.dispose()
      handleRef.current = null
      host.replaceChildren()
    }
    const render = () => {
      if (disposed || handleRef.current) return
      setRenderFailed(false)
      const handle = viewer.renderThumbnailToContainer(index, host, { width: THUMBNAIL_RENDER_WIDTH })
      if (!handle) {
        if (!disposed) setRenderFailed(true)
        return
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
    }

    if (observeVisibility) {
      const unobserve = observeVisibility(item, (visible) => {
        if (visible) render()
        else dispose()
      })
      return () => {
        disposed = true
        unobserve()
        dispose()
      }
    }

    render()
    return () => {
      disposed = true
      dispose()
    }
  }, [aspectRatio, index, observeVisibility, viewer])

  useEffect(() => {
    if (!virtualized && active) itemRef.current?.scrollIntoView({ block: 'nearest' })
  }, [active, virtualized])

  return (
    <button
      ref={itemRef}
      type="button"
      className={cn(
        'presentation-thumbnail group flex w-full items-start gap-1 border-l-2 py-2 pl-0.5 pr-1.5 text-left',
        active
          ? 'border-[#d24726] bg-black/[0.06] dark:bg-white/[0.07]'
          : 'border-transparent hover:bg-black/[0.04] dark:hover:bg-white/[0.05]',
      )}
      aria-current={active ? 'page' : undefined}
      aria-label={label}
      data-testid={`presentation-thumbnail-${index + 1}`}
      onClick={() => onSelect(index)}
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
}

export function SlideOutlineItem({
  index,
  active,
  title,
  body,
  fallbackTitle,
  onSelect,
}: {
  index: number
  active: boolean
  title: string
  body: string
  fallbackTitle: string
  onSelect: (index: number) => void
}) {
  const itemRef = useRef<HTMLButtonElement>(null)

  useEffect(() => {
    if (active) itemRef.current?.scrollIntoView({ block: 'nearest' })
  }, [active])

  return (
    <button
      ref={itemRef}
      type="button"
      className={cn(
        'presentation-outline-item flex w-full items-start text-left',
        active && 'presentation-outline-item--active',
      )}
      aria-current={active ? 'page' : undefined}
      aria-label={title ? `${fallbackTitle}: ${title}` : fallbackTitle}
      data-testid={`presentation-outline-slide-${index + 1}`}
      onClick={() => onSelect(index)}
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
