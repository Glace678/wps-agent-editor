import { RefreshCw, Trash2 } from 'lucide-react'
import { cn } from '@/lib/utils'
import type { PdfNormalizedRect, PdfPageImage, PdfRotation, PdfTextLine, PdfTextParagraph } from '../pdf/mupdf-protocol'
import { pdfCanonicalToViewRect } from '../pdf/pdf-coordinates'
import type { PdfPageSearchMatch } from '../pdf/pdf-search'

type InViewport = (rect: PdfNormalizedRect) => boolean

export function PdfSelectableTextLayer({ pageIndex, lines, editMode, canonicalWidth, canonicalHeight, textEntryVisible }: {
  pageIndex: number
  lines: PdfTextLine[]
  editMode: boolean
  canonicalWidth?: number
  canonicalHeight: number
  textEntryVisible: InViewport
}) {
  const verticalFontRefWidth = canonicalWidth ?? canonicalHeight
  return (
    <div
      className="absolute inset-0"
      data-testid={`pdf-text-layer-${pageIndex}`}
      style={{
        pointerEvents: editMode ? 'none' : 'auto',
        cursor: editMode ? 'default' : 'text',
      }}
    >
      {lines
        .map((line, lineIndex) => ({ line, lineIndex }))
        .filter(({ line }) => textEntryVisible(line))
        .map(({ line, lineIndex }) => {
          const isVerticalBox = line.angle === 90 || line.angle === 270 || (line.vertical === true && line.angle === undefined)
          const rotate180 = line.angle === 180 || line.angle === 270
          return (
            <div
              key={lineIndex}
              data-pdf-text-line
              data-pdf-text-vertical={isVerticalBox ? 'true' : undefined}
              data-pdf-text-angle={line.angle !== undefined ? String(line.angle) : undefined}
              className="absolute select-text whitespace-pre text-transparent [&::selection]:bg-blue-600/25"
              style={{
                left: `${line.x * 100}%`,
                top: `${line.y * 100}%`,
                width: `${line.width * 100}%`,
                height: `${line.height * 100}%`,
                fontSize: `${isVerticalBox ? line.width * verticalFontRefWidth : line.height * canonicalHeight}px`,
                lineHeight: 1,
                writingMode: isVerticalBox ? 'vertical-rl' : undefined,
                transform: rotate180 ? 'rotate(180deg)' : undefined,
              }}
            >
              <span
                data-pdf-text-line-content
                className="inline-block [&::selection]:bg-blue-600/25"
                style={{ transformOrigin: isVerticalBox ? 'center top' : 'left center' }}
              >
                {line.text}
              </span>
            </div>
          )
        })}
    </div>
  )
}

export function PdfPageImageLayer({ pageIndex, images, selectedIndex, deleteLabel, replaceLabel, onSelect, onDelete, onReplace }: {
  pageIndex: number
  images: PdfPageImage[]
  selectedIndex: number | null
  deleteLabel: string
  replaceLabel?: string
  onSelect: (index: number, rect: PdfPageImage) => void
  onDelete: () => void
  onReplace?: () => void
}) {
  return (
    <div
      className="absolute inset-0"
      data-testid={`pdf-page-images-layer-${pageIndex}`}
      style={{ pointerEvents: 'none' }}
    >
      {images.map((imgRect, imgIndex) => {
        const isSelectedImg = selectedIndex === imgIndex
        return (
          <div
            key={`img-${imgIndex}`}
            data-pdf-page-image={`${pageIndex}-${imgIndex}`}
            role="button"
            tabIndex={0}
            aria-label={deleteLabel}
            className={cn(
              'absolute rounded-[2px] border border-transparent transition-colors hover:border-[#0f6cbd]/60 hover:bg-[#0f6cbd]/5',
              isSelectedImg && 'border-[#0f6cbd] ring-2 ring-[#0f6cbd] ring-offset-1 dark:border-[#60a5fa] dark:ring-[#60a5fa]',
            )}
            style={{
              left: `${imgRect.x * 100}%`,
              top: `${imgRect.y * 100}%`,
              width: `${imgRect.width * 100}%`,
              height: `${imgRect.height * 100}%`,
              pointerEvents: 'auto',
              cursor: 'pointer',
            }}
            onPointerDown={(event) => {
              event.preventDefault()
              event.stopPropagation()
              onSelect(imgIndex, imgRect)
            }}
          >
            {isSelectedImg && (
              <div className="absolute -right-2 -top-2 z-20 flex items-center gap-1">
                {onReplace && (
                  <button
                    type="button"
                    data-testid="pdf-page-image-replace-btn"
                    title={replaceLabel}
                    className="flex h-6 w-6 items-center justify-center rounded-full bg-[#0f6cbd] text-white shadow hover:bg-[#0f6cbd]/90"
                    onPointerDown={(event) => {
                      event.preventDefault()
                      event.stopPropagation()
                    }}
                    onClick={(event) => {
                      event.preventDefault()
                      event.stopPropagation()
                      onReplace()
                    }}
                  >
                    <RefreshCw className="h-3.5 w-3.5" />
                  </button>
                )}
                <button
                  type="button"
                  data-testid="pdf-page-image-delete-btn"
                  title={deleteLabel}
                  className="flex h-6 w-6 items-center justify-center rounded-full bg-destructive text-destructive-foreground shadow hover:bg-destructive/90"
                  onPointerDown={(event) => {
                    event.preventDefault()
                    event.stopPropagation()
                  }}
                  onClick={(event) => {
                    event.preventDefault()
                    event.stopPropagation()
                    onDelete()
                  }}
                >
                  <Trash2 className="h-3.5 w-3.5" />
                </button>
              </div>
            )}
          </div>
        )
      })}
    </div>
  )
}

export function PdfMatchHighlightLayer({
  pageIndex,
  matches,
  activeMatchIndex,
  rotation,
}: {
  pageIndex: number
  matches: readonly PdfPageSearchMatch[]
  activeMatchIndex: number
  rotation: PdfRotation
}) {
  if (matches.length === 0) return null
  return (
    <div
      className="pointer-events-none absolute inset-0"
      data-testid={`pdf-search-highlights-${pageIndex}`}
    >
      {matches.map((match) => {
        const isActive = match.matchIndex === activeMatchIndex
        return match.rects.map((rect, rectIndex) => {
          const viewRect = pdfCanonicalToViewRect(rect, rotation)
          return (
            <div
              key={`${match.matchIndex}-${rectIndex}`}
              data-pdf-search-match={match.matchIndex}
              data-pdf-search-active={isActive ? 'true' : undefined}
              className={cn(
                'absolute rounded-[2px] mix-blend-multiply',
                isActive
                  ? 'bg-amber-500/60 ring-1 ring-amber-600/80'
                  : 'bg-yellow-300/45',
              )}
              style={{
                left: `${viewRect.x * 100}%`,
                top: `${viewRect.y * 100}%`,
                width: `${viewRect.width * 100}%`,
                height: `${viewRect.height * 100}%`,
              }}
            />
          )
        })
      })}
    </div>
  )
}

export function PdfBodyEditLayer({ pageIndex, paragraphs, textEntryVisible, hint, onStart }: {
  pageIndex: number
  paragraphs: PdfTextParagraph[]
  textEntryVisible: InViewport
  hint: string
  onStart: (pageIndex: number, paragraph: PdfTextParagraph, x: number, y: number) => void
}) {
  return (
    <div
      className="absolute inset-0"
      data-testid={`pdf-body-edit-layer-${pageIndex}`}
      style={{ pointerEvents: 'none' }}
    >
      {paragraphs
        .map((paragraph, paragraphIndex) => ({ paragraph, paragraphIndex }))
        .filter(({ paragraph }) => textEntryVisible(paragraph))
        .map(({ paragraph, paragraphIndex }) => (
        <button
          type="button"
          key={`body-${paragraphIndex}`}
          data-pdf-body-paragraph
          title={hint}
          className="absolute whitespace-nowrap rounded-[2px] border border-transparent text-transparent outline-none transition-colors hover:border-[#0f6cbd]/60 hover:bg-[#0f6cbd]/10 focus:border-[#0f6cbd]/60 focus:bg-[#0f6cbd]/10 dark:hover:border-[#60a5fa]/70"
          style={{
            left: `${paragraph.x * 100}%`,
            top: `${paragraph.y * 100}%`,
            width: `${paragraph.width * 100}%`,
            height: `${paragraph.height * 100}%`,
            pointerEvents: 'auto',
            cursor: 'text',
            padding: 0,
          }}
          onPointerDown={(event) => {
            event.preventDefault()
            event.stopPropagation()
          }}
          onClick={(event) => {
            event.preventDefault()
            event.stopPropagation()
            onStart(pageIndex, paragraph, event.clientX, event.clientY)
          }}
        />
      ))}
    </div>
  )
}
