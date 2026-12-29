import { useRef } from 'react'
import type { PdfPageLink } from '../pdf/mupdf-protocol'

interface PdfPageLinkLayerProps {
  pageIndex: number
  links: readonly PdfPageLink[]
  editMode: boolean
  onNavigateInternal: (pageNumber: number) => void
  onOpenExternal: (url: string) => void
  formatInternalTitle?: (pageNumber: number) => string
}

const CLICK_DRAG_THRESHOLD_PX = 4

export function PdfPageLinkLayer({
  pageIndex,
  links,
  editMode,
  onNavigateInternal,
  onOpenExternal,
  formatInternalTitle,
}: PdfPageLinkLayerProps) {
  const pointerDownPosRef = useRef<{ x: number; y: number } | null>(null)

  if (editMode || links.length === 0) return null

  const shouldSuppressClick = (clientX: number, clientY: number): boolean => {
    const start = pointerDownPosRef.current
    pointerDownPosRef.current = null
    if (start && Math.hypot(clientX - start.x, clientY - start.y) > CLICK_DRAG_THRESHOLD_PX) {
      return true
    }
    const selection = typeof window !== 'undefined' ? window.getSelection?.()?.toString() : ''
    return Boolean(selection && selection.trim().length > 0)
  }

  return (
    <div
      className="absolute inset-0"
      data-testid={`pdf-link-layer-${pageIndex}`}
      style={{ pointerEvents: 'none' }}
    >
      {links.map((link, linkIndex) => {
        const rectStyle: React.CSSProperties = {
          left: `${link.rect.x * 100}%`,
          top: `${link.rect.y * 100}%`,
          width: `${link.rect.width * 100}%`,
          height: `${link.rect.height * 100}%`,
          pointerEvents: editMode ? 'none' : 'auto',
        }

        if (link.kind === 'internal') {
          const targetPageNumber = link.pageIndex + 1
          const title = formatInternalTitle ? formatInternalTitle(targetPageNumber) : `Page ${targetPageNumber}`
          return (
            <button
              key={`internal-${linkIndex}`}
              type="button"
              data-pdf-link-kind="internal"
              data-pdf-link-page={targetPageNumber}
              title={title}
              aria-label={title}
              className="absolute cursor-pointer rounded-[2px] border border-transparent bg-transparent p-0 transition-colors hover:border-[#0f6cbd]/40 hover:bg-[#0f6cbd]/10 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[#0f6cbd]"
              style={rectStyle}
              onPointerDown={(event) => {
                pointerDownPosRef.current = { x: event.clientX, y: event.clientY }
              }}
              onClick={(event) => {
                event.preventDefault()
                event.stopPropagation()
                if (shouldSuppressClick(event.clientX, event.clientY)) return
                onNavigateInternal(targetPageNumber)
              }}
            />
          )
        }

        return (
          <a
            key={`external-${linkIndex}`}
            href={link.url}
            target="_blank"
            rel="noopener noreferrer"
            draggable={false}
            data-pdf-link-kind="external"
            data-pdf-link-url={link.url}
            title={link.url}
            aria-label={link.url}
            className="absolute block cursor-pointer rounded-[2px] border border-transparent bg-transparent transition-colors hover:border-[#0f6cbd]/40 hover:bg-[#0f6cbd]/10 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[#0f6cbd]"
            style={rectStyle}
            onPointerDown={(event) => {
              pointerDownPosRef.current = { x: event.clientX, y: event.clientY }
            }}
            onClick={(event) => {
              event.preventDefault()
              event.stopPropagation()
              if (shouldSuppressClick(event.clientX, event.clientY)) return
              onOpenExternal(link.url)
            }}
          />
        )
      })}
    </div>
  )
}
