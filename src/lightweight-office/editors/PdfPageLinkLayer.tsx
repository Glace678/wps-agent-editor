import type { PdfPageLink } from '../pdf/mupdf-protocol'
import type { PdfNormalizedPoint } from '../pdf/pdf-coordinates'
import { cn } from '@/lib/utils'

interface PdfPageLinkLayerProps {
  pageIndex: number
  links: readonly PdfPageLink[]
  editMode: boolean
  hoveredLinkIndex?: number | null
  onNavigateInternal: (pageNumber: number, options?: { normalizedY?: number }) => void
  onOpenExternal: (url: string) => void
  formatInternalTitle?: (pageNumber: number) => string
}

export const PDF_LINK_CLICK_DRAG_THRESHOLD_PX = 4

export function findPdfPageLinkIndexAtPoint(
  links: readonly PdfPageLink[],
  point: PdfNormalizedPoint,
): number {
  for (let i = 0; i < links.length; i += 1) {
    const { rect } = links[i]!
    if (
      point.x >= rect.x
      && point.x <= rect.x + rect.width
      && point.y >= rect.y
      && point.y <= rect.y + rect.height
    ) {
      return i
    }
  }
  return -1
}

export function hasNonEmptyWindowSelection(): boolean {
  const selection = typeof window !== 'undefined' ? window.getSelection?.() : null
  if (!selection) return false
  return selection.toString().trim().length > 0
}

export function PdfPageLinkLayer({
  pageIndex,
  links,
  editMode,
  hoveredLinkIndex = null,
  onNavigateInternal,
  onOpenExternal,
  formatInternalTitle,
}: PdfPageLinkLayerProps) {
  if (editMode || links.length === 0) return null

  return (
    <div
      className="absolute inset-0"
      data-testid={`pdf-link-layer-${pageIndex}`}
      style={{ pointerEvents: 'none' }}
    >
      {links.map((link, linkIndex) => {
        const isHovered = hoveredLinkIndex === linkIndex
        const rectStyle: React.CSSProperties = {
          left: `${link.rect.x * 100}%`,
          top: `${link.rect.y * 100}%`,
          width: `${link.rect.width * 100}%`,
          height: `${link.rect.height * 100}%`,
          pointerEvents: 'none',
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
              data-pdf-link-dest-y={link.destY !== undefined ? String(link.destY) : undefined}
              data-pdf-link-hovered={isHovered ? 'true' : undefined}
              title={title}
              aria-label={title}
              className={cn(
                'absolute rounded-[2px] border p-0 transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[#0f6cbd]',
                isHovered
                  ? 'border-[#0f6cbd]/40 bg-[#0f6cbd]/10'
                  : 'border-transparent bg-transparent',
              )}
              style={rectStyle}
              onClick={(event) => {
                event.preventDefault()
                event.stopPropagation()
                onNavigateInternal(
                  targetPageNumber,
                  link.destY !== undefined ? { normalizedY: link.destY } : undefined,
                )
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
            data-pdf-link-hovered={isHovered ? 'true' : undefined}
            title={link.url}
            aria-label={link.url}
            className={cn(
              'absolute block rounded-[2px] border transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[#0f6cbd]',
              isHovered
                ? 'border-[#0f6cbd]/40 bg-[#0f6cbd]/10'
                : 'border-transparent bg-transparent',
            )}
            style={rectStyle}
            onClick={(event) => {
              event.preventDefault()
              event.stopPropagation()
              onOpenExternal(link.url)
            }}
          />
        )
      })}
    </div>
  )
}
