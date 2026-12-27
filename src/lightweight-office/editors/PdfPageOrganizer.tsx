import { useCallback, useEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type MutableRefObject } from 'react'
import {
  ArrowDown,
  ArrowUp,
  Download,
  FilePlus2,
  FolderPlus,
  Image as ImageIcon,
  RotateCw,
  Trash2,
} from 'lucide-react'
import { useTranslation } from '@/lib/i18n/runtime'
import { cn } from '@/lib/utils'
import { MuPdfClientError, type MuPdfWorkerClient } from '../pdf/mupdf-client'
import type { PdfPageInfo, PdfRotation } from '../pdf/mupdf-protocol'
import { pdfViewSize } from '../pdf/pdf-coordinates'
import { scheduleBlobUrlRevoke } from '../pdf/pdf-viewer-utils'
import type { PdfExportFormat } from './use-pdf-save'

interface PdfPageOrganizerProps {
  pages: PdfPageInfo[]
  currentPage: number
  selectedPages: number[]
  canEdit: boolean
  busy: boolean
  clientRef: MutableRefObject<MuPdfWorkerClient | null>
  thumbnailVersion: number
  rotation: PdfRotation
  onSelectPages: (indices: number[]) => void
  onGoToPage: (pageNumber: number) => void
  onInsertBlankPage: (index: number) => void
  onMergePdf: (insertAt: number) => void
  onRotatePages: (pageIndices: number[], delta: 90 | 270) => void
  onDeletePages: (pageIndices: number[]) => void
  onReorderPages: (order: number[]) => void
  onExportPages: (format: PdfExportFormat, pageIndices: number[]) => void
}

const THUMBNAIL_WIDTH = 160
const EAGER_THUMBNAIL_CAP = 24

export function PdfPageOrganizer({
  pages,
  currentPage,
  selectedPages,
  canEdit,
  busy,
  clientRef,
  thumbnailVersion,
  rotation,
  onSelectPages,
  onGoToPage,
  onInsertBlankPage,
  onMergePdf,
  onRotatePages,
  onDeletePages,
  onReorderPages,
  onExportPages,
}: PdfPageOrganizerProps) {
  const { t } = useTranslation()
  const [thumbnails, setThumbnails] = useState<Map<number, string>>(() => new Map())
  const thumbnailsRef = useRef<Map<number, string>>(new Map())
  const listRef = useRef<HTMLDivElement>(null)
  const cardRefs = useRef<Map<number, HTMLDivElement>>(new Map())
  const [visibleIndices, setVisibleIndices] = useState<number[]>([])
  const [dragSourceIndex, setDragSourceIndex] = useState<number | null>(null)
  const [dragOverIndex, setDragOverIndex] = useState<number | null>(null)
  const [focusedIndex, setFocusedIndex] = useState<number>(() => {
    if (selectedPages.length > 0) return Math.min(Math.max(selectedPages[0]!, 0), Math.max(pages.length - 1, 0))
    return Math.min(Math.max(currentPage - 1, 0), Math.max(pages.length - 1, 0))
  })
  const selectionAnchorRef = useRef<number | null>(null)

  useEffect(() => {
    if (pages.length === 0) return
    setFocusedIndex((prev) => Math.min(Math.max(prev, 0), pages.length - 1))
  }, [pages.length])

  const clearThumbnails = useCallback(() => {
    for (const url of thumbnailsRef.current.values()) {
      scheduleBlobUrlRevoke(url)
    }
    thumbnailsRef.current = new Map()
    setThumbnails(new Map())
  }, [])

  // Clear thumbnails whenever the document page structure, rotation, or version changes.
  useEffect(() => {
    clearThumbnails()
  }, [clearThumbnails, pages, rotation, thumbnailVersion])

  // Observe organizer cards so large 500-page PDFs only rasterize thumbnails near the sidebar viewport.
  useEffect(() => {
    if (pages.length === 0) {
      setVisibleIndices([])
      return
    }
    if (pages.length <= EAGER_THUMBNAIL_CAP || typeof IntersectionObserver === 'undefined') {
      setVisibleIndices(pages.map((_, idx) => idx))
      return
    }
    const root = listRef.current
    const visibleSet = new Set<number>()
    const initialCount = Math.min(pages.length, 12)
    for (let i = 0; i < initialCount; i += 1) visibleSet.add(i)
    setVisibleIndices([...visibleSet].sort((a, b) => a - b))

    const observer = new IntersectionObserver(
      (entries) => {
        let changed = false
        for (const entry of entries) {
          const raw = (entry.target as HTMLElement).dataset.organizerPageIndex
          const idx = raw !== undefined ? Number.parseInt(raw, 10) : Number.NaN
          if (!Number.isInteger(idx)) continue
          if (entry.isIntersecting) {
            if (!visibleSet.has(idx)) {
              visibleSet.add(idx)
              changed = true
            }
          } else if (visibleSet.has(idx)) {
            visibleSet.delete(idx)
            changed = true
          }
        }
        if (changed) {
          setVisibleIndices([...visibleSet].sort((a, b) => a - b))
        }
      },
      { root, rootMargin: '200px 0px', threshold: 0.01 },
    )
    for (const el of cardRefs.current.values()) {
      observer.observe(el)
    }
    return () => observer.disconnect()
  }, [pages])

  // Sequentially rasterize visible thumbnails not yet in cache using PNG format + baked WAE annotations.
  useEffect(() => {
    const client = clientRef.current
    if (!client || pages.length === 0 || visibleIndices.length === 0) return
    let cancelled = false

    const renderVisible = async () => {
      for (const pageIndex of visibleIndices) {
        if (cancelled || clientRef.current !== client) return
        if (pageIndex < 0 || pageIndex >= pages.length) continue
        if (thumbnailsRef.current.has(pageIndex)) continue
        let attempts = 0
        while (attempts < 4) {
          if (cancelled || clientRef.current !== client) return
          attempts += 1
          try {
            const result = await client.render(pageIndex, THUMBNAIL_WIDTH, rotation, {
              priority: 'low',
              includeWaeAnnotations: true,
              format: 'png',
            })
            if (cancelled || clientRef.current !== client) {
              result.bitmap?.close()
              return
            }
            if (!result.png) {
              result.bitmap?.close()
              break
            }
            const url = URL.createObjectURL(new Blob([result.png], { type: 'image/png' }))
            const prev = thumbnailsRef.current.get(pageIndex)
            if (prev) scheduleBlobUrlRevoke(prev)
            const next = new Map(thumbnailsRef.current)
            next.set(pageIndex, url)
            thumbnailsRef.current = next
            setThumbnails(next)
            break
          } catch (cause) {
            if (cause instanceof MuPdfClientError && cause.code === 'render-superseded') {
              await new Promise((resolve) => window.setTimeout(resolve, 60))
              continue
            }
            if (cause instanceof MuPdfClientError && ['pdf-worker-closed', 'stale-document'].includes(cause.code)) {
              return
            }
            break
          }
        }
      }
    }

    void renderVisible()
    return () => {
      cancelled = true
    }
  }, [clientRef, pages, rotation, thumbnailVersion, visibleIndices])

  useEffect(() => () => {
    for (const url of thumbnailsRef.current.values()) {
      scheduleBlobUrlRevoke(url)
    }
    thumbnailsRef.current.clear()
  }, [])

  const selectedSet = new Set(selectedPages)
  const activeTargets = selectedPages.length > 0
    ? selectedPages
    : pages.length > 0
      ? [Math.min(Math.max(currentPage - 1, 0), pages.length - 1)]
      : []
  const insertAnchor = activeTargets.length > 0
    ? Math.min(Math.max(...activeTargets) + 1, pages.length)
    : pages.length
  const canDeleteActive = canEdit && !busy && pages.length > 1 && activeTargets.length > 0 && activeTargets.length < pages.length

  const rovingIndex = pages.length > 0 ? Math.min(Math.max(focusedIndex, 0), pages.length - 1) : 0

  const selectRange = (anchor: number, target: number) => {
    const start = Math.min(anchor, target)
    const end = Math.max(anchor, target)
    const range: number[] = []
    for (let i = start; i <= end; i += 1) range.push(i)
    onSelectPages(range)
  }

  const toggleSelection = (pageIndex: number) => {
    const next = new Set(selectedPages)
    if (next.has(pageIndex)) {
      next.delete(pageIndex)
    } else {
      next.add(pageIndex)
    }
    onSelectPages([...next].sort((a, b) => a - b))
  }

  const focusCard = (targetIndex: number) => {
    if (pages.length === 0) return
    const clamped = Math.min(Math.max(targetIndex, 0), pages.length - 1)
    setFocusedIndex(clamped)
    const card = cardRefs.current.get(clamped)
    card?.focus()
    card?.scrollIntoView({ block: 'nearest' })
  }

  const handleCardClick = (pageIndex: number, event: React.MouseEvent) => {
    setFocusedIndex(pageIndex)
    if (event.metaKey || event.ctrlKey) {
      toggleSelection(pageIndex)
      selectionAnchorRef.current = pageIndex
    } else if (event.shiftKey && (selectionAnchorRef.current !== null || selectedPages.length > 0)) {
      const anchor = selectionAnchorRef.current ?? selectedPages[selectedPages.length - 1]!
      selectionAnchorRef.current = anchor
      selectRange(anchor, pageIndex)
    } else {
      selectionAnchorRef.current = pageIndex
      onSelectPages([pageIndex])
    }
    onGoToPage(pageIndex + 1)
  }

  const handleCardKeyDown = (pageIndex: number, event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.target !== event.currentTarget || pages.length === 0) return
    const key = event.key
    let targetIndex: number | null = null
    if (key === 'ArrowDown') {
      targetIndex = Math.min(pageIndex + 1, pages.length - 1)
    } else if (key === 'ArrowUp') {
      targetIndex = Math.max(pageIndex - 1, 0)
    } else if (key === 'Home') {
      targetIndex = 0
    } else if (key === 'End') {
      targetIndex = pages.length - 1
    }

    if (targetIndex !== null) {
      event.preventDefault()
      event.stopPropagation()
      focusCard(targetIndex)
      if (event.shiftKey) {
        const anchor = selectionAnchorRef.current ?? (selectedPages.length > 0 ? selectedPages[0]! : pageIndex)
        selectionAnchorRef.current = anchor
        selectRange(anchor, targetIndex)
      } else if (!(event.ctrlKey || event.metaKey)) {
        selectionAnchorRef.current = targetIndex
        onSelectPages([targetIndex])
        onGoToPage(targetIndex + 1)
      }
      return
    }

    if (key === 'Enter' || key === ' ') {
      event.preventDefault()
      event.stopPropagation()
      if (event.shiftKey) {
        const anchor = selectionAnchorRef.current ?? (selectedPages.length > 0 ? selectedPages[selectedPages.length - 1]! : pageIndex)
        selectionAnchorRef.current = anchor
        selectRange(anchor, pageIndex)
      } else if (event.ctrlKey || event.metaKey || key === ' ') {
        toggleSelection(pageIndex)
        selectionAnchorRef.current = pageIndex
      } else {
        selectionAnchorRef.current = pageIndex
        onSelectPages([pageIndex])
      }
      onGoToPage(pageIndex + 1)
    }
  }

  const movePage = (fromIndex: number, toIndex: number) => {
    if (!canEdit || busy || fromIndex === toIndex || toIndex < 0 || toIndex >= pages.length) return
    const order = pages.map((_, idx) => idx)
    const [moved] = order.splice(fromIndex, 1)
    order.splice(toIndex, 0, moved!)
    setFocusedIndex(toIndex)
    selectionAnchorRef.current = toIndex
    onReorderPages(order)
    onSelectPages([toIndex])
  }

  return (
    <aside
      data-testid="pdf-page-organizer"
      data-pdf-print-hide="true"
      aria-label={t('pdfViewer.toolbarOrganizer')}
      className="flex w-56 shrink-0 flex-col border-r border-black/10 bg-background dark:border-white/10"
    >
      <div className="flex flex-wrap items-center gap-1 border-b border-black/10 px-2 py-1.5 dark:border-white/10">
        <button
          type="button"
          data-testid="pdf-organizer-insert-blank"
          title={t('pdfViewer.organizerInsertBlank')}
          aria-label={t('pdfViewer.organizerInsertBlank')}
          disabled={!canEdit || busy}
          className="flex h-7 w-7 items-center justify-center rounded-[4px] text-foreground/80 hover:bg-black/[0.07] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-default disabled:opacity-40 dark:hover:bg-white/[0.08]"
          onClick={() => onInsertBlankPage(insertAnchor)}
        >
          <FilePlus2 className="h-4 w-4" />
        </button>
        <button
          type="button"
          data-testid="pdf-organizer-merge-pdf"
          title={t('pdfViewer.organizerMergePdf')}
          aria-label={t('pdfViewer.organizerMergePdf')}
          disabled={!canEdit || busy}
          className="flex h-7 w-7 items-center justify-center rounded-[4px] text-foreground/80 hover:bg-black/[0.07] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-default disabled:opacity-40 dark:hover:bg-white/[0.08]"
          onClick={() => onMergePdf(insertAnchor)}
        >
          <FolderPlus className="h-4 w-4" />
        </button>
        <button
          type="button"
          data-testid="pdf-organizer-rotate"
          title={t('pdfViewer.organizerRotateSelected')}
          aria-label={t('pdfViewer.organizerRotateSelected')}
          disabled={!canEdit || busy || activeTargets.length === 0}
          className="flex h-7 w-7 items-center justify-center rounded-[4px] text-foreground/80 hover:bg-black/[0.07] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-default disabled:opacity-40 dark:hover:bg-white/[0.08]"
          onClick={() => onRotatePages(activeTargets, 90)}
        >
          <RotateCw className="h-4 w-4" />
        </button>
        <button
          type="button"
          data-testid="pdf-organizer-delete"
          title={t('pdfViewer.organizerDeletePages')}
          aria-label={t('pdfViewer.organizerDeletePages')}
          disabled={!canDeleteActive}
          className="flex h-7 w-7 items-center justify-center rounded-[4px] text-foreground/80 hover:bg-black/[0.07] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-default disabled:opacity-40 dark:hover:bg-white/[0.08]"
          onClick={() => onDeletePages(activeTargets)}
        >
          <Trash2 className="h-4 w-4" />
        </button>
        <div className="mx-0.5 h-4 w-px bg-black/10 dark:bg-white/10" />
        <button
          type="button"
          data-testid="pdf-organizer-export-pdf"
          title={t('pdfViewer.exportSelectedPdf')}
          aria-label={t('pdfViewer.exportSelectedPdf')}
          disabled={busy || activeTargets.length === 0}
          className="flex h-7 w-7 items-center justify-center rounded-[4px] text-foreground/80 hover:bg-black/[0.07] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-default disabled:opacity-40 dark:hover:bg-white/[0.08]"
          onClick={() => onExportPages('pdf', activeTargets)}
        >
          <Download className="h-4 w-4" />
        </button>
        <button
          type="button"
          data-testid="pdf-organizer-export-png"
          title={t('pdfViewer.exportSelectedPng')}
          aria-label={t('pdfViewer.exportSelectedPng')}
          disabled={busy || activeTargets.length === 0}
          className="flex h-7 w-7 items-center justify-center rounded-[4px] text-foreground/80 hover:bg-black/[0.07] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-default disabled:opacity-40 dark:hover:bg-white/[0.08]"
          onClick={() => onExportPages('png', activeTargets)}
        >
          <ImageIcon className="h-4 w-4" />
        </button>
      </div>

      <div
        ref={listRef}
        role="listbox"
        aria-label={t('pdfViewer.toolbarOrganizer')}
        aria-multiselectable="true"
        className="min-h-0 flex-1 space-y-2 overflow-y-auto p-2"
      >
        {pages.map((page, index) => {
          const isCurrent = currentPage === index + 1
          const isSelected = selectedSet.has(index)
          const thumbUrl = thumbnails.get(index)
          const view = pdfViewSize(page, rotation)
          const aspectRatio = view.width > 0 && view.height > 0 ? view.width / view.height : 0.75
          const pageLabel = t('pdfViewer.pageNumber', { number: index + 1 })
          return (
            <div
              key={`thumb-${index}-${pages.length}`}
              ref={(el) => {
                if (el) cardRefs.current.set(index, el)
                else cardRefs.current.delete(index)
              }}
              role="option"
              tabIndex={index === rovingIndex ? 0 : -1}
              aria-selected={isSelected}
              aria-label={pageLabel}
              data-organizer-page-index={index}
              data-testid={`pdf-organizer-page-${index + 1}`}
              data-selected={isSelected ? 'true' : 'false'}
              draggable={canEdit && !busy}
              onFocus={(event) => {
                if (event.target === event.currentTarget) {
                  setFocusedIndex(index)
                }
              }}
              onKeyDown={(event) => handleCardKeyDown(index, event)}
              onDragStart={(event) => {
                if (!canEdit || busy) return
                setDragSourceIndex(index)
                event.dataTransfer.effectAllowed = 'move'
                event.dataTransfer.setData('text/plain', String(index))
              }}
              onDragOver={(event) => {
                if (!canEdit || busy || dragSourceIndex === null) return
                event.preventDefault()
                event.dataTransfer.dropEffect = 'move'
                if (dragOverIndex !== index) setDragOverIndex(index)
              }}
              onDragLeave={() => {
                if (dragOverIndex === index) setDragOverIndex(null)
              }}
              onDrop={(event) => {
                event.preventDefault()
                const source = dragSourceIndex
                setDragSourceIndex(null)
                setDragOverIndex(null)
                if (source !== null && source !== index) {
                  movePage(source, index)
                }
              }}
              onDragEnd={() => {
                setDragSourceIndex(null)
                setDragOverIndex(null)
              }}
              onClick={(event) => handleCardClick(index, event)}
              className={cn(
                'group relative cursor-pointer rounded-md border p-2 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-1',
                isSelected
                  ? 'border-[#0f6cbd] bg-[#0f6cbd]/10 dark:border-[#60a5fa] dark:bg-[#60a5fa]/15'
                  : isCurrent
                    ? 'border-black/25 bg-black/[0.03] dark:border-white/25 dark:bg-white/[0.04]'
                    : 'border-black/10 hover:border-black/20 dark:border-white/10 dark:hover:border-white/20',
                dragOverIndex === index && 'ring-2 ring-[#0f6cbd] dark:ring-[#60a5fa]',
              )}
            >
              <div
                className="mx-auto flex w-full max-w-[144px] items-center justify-center overflow-hidden rounded-[2px] bg-white shadow-xs"
                style={{ aspectRatio: String(aspectRatio) }}
              >
                {thumbUrl ? (
                  <img
                    src={thumbUrl}
                    alt={pageLabel}
                    className="h-full w-full select-none object-contain"
                    draggable={false}
                  />
                ) : (
                  <span data-testid={`pdf-organizer-page-placeholder-${index + 1}`} className="text-[11px] font-medium text-slate-600">{index + 1}</span>
                )}
              </div>

              <div className="mt-1.5 flex items-center justify-between gap-1 text-[11px] text-foreground/80">
                <span className="font-medium tabular-nums">
                  {pageLabel}
                </span>
                {canEdit && (
                  <div className="flex items-center gap-0.5 opacity-80 transition-opacity group-hover:opacity-100 group-focus-within:opacity-100">
                    <button
                      type="button"
                      data-testid={`pdf-organizer-move-up-${index + 1}`}
                      title={t('pdfViewer.organizerMoveUp')}
                      aria-label={t('pdfViewer.organizerMoveUp')}
                      disabled={busy || index === 0}
                      className="flex h-5 w-5 items-center justify-center rounded hover:bg-black/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-30 dark:hover:bg-white/10"
                      onClick={(event) => {
                        event.stopPropagation()
                        movePage(index, index - 1)
                      }}
                    >
                      <ArrowUp className="h-3 w-3" />
                    </button>
                    <button
                      type="button"
                      data-testid={`pdf-organizer-move-down-${index + 1}`}
                      title={t('pdfViewer.organizerMoveDown')}
                      aria-label={t('pdfViewer.organizerMoveDown')}
                      disabled={busy || index === pages.length - 1}
                      className="flex h-5 w-5 items-center justify-center rounded hover:bg-black/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-30 dark:hover:bg-white/10"
                      onClick={(event) => {
                        event.stopPropagation()
                        movePage(index, index + 1)
                      }}
                    >
                      <ArrowDown className="h-3 w-3" />
                    </button>
                    <button
                      type="button"
                      data-testid={`pdf-organizer-rotate-${index + 1}`}
                      title={t('pdfViewer.organizerRotateSelected')}
                      aria-label={t('pdfViewer.organizerRotateSelected')}
                      disabled={busy}
                      className="flex h-5 w-5 items-center justify-center rounded hover:bg-black/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-30 dark:hover:bg-white/10"
                      onClick={(event) => {
                        event.stopPropagation()
                        onRotatePages([index], 90)
                      }}
                    >
                      <RotateCw className="h-3 w-3" />
                    </button>
                    <button
                      type="button"
                      data-testid={`pdf-organizer-delete-${index + 1}`}
                      title={t('pdfViewer.organizerDeletePages')}
                      aria-label={t('pdfViewer.organizerDeletePages')}
                      disabled={busy || pages.length <= 1}
                      className="flex h-5 w-5 items-center justify-center rounded text-destructive hover:bg-destructive/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-30"
                      onClick={(event) => {
                        event.stopPropagation()
                        onDeletePages([index])
                      }}
                    >
                      <Trash2 className="h-3 w-3" />
                    </button>
                  </div>
                )}
              </div>
            </div>
          )
        })}
      </div>
    </aside>
  )
}
