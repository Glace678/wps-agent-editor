import { useCallback, useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type MutableRefObject, type PointerEvent as ReactPointerEvent } from 'react'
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
import { registerCacheEvictionParticipant } from '@/lib/cache-lifecycle'
import { useTranslation } from '@/lib/i18n/runtime'
import { startPointerDrag, type PointerDragHandle } from '@/lib/pointer-drag'
import { cn } from '@/lib/utils'
import { isWindowEffectivelyHidden, subscribeWindowOccluded } from '@/lib/window-events'
import { computeDragAutoScrollDelta } from '../utils/presentation-slide-reorder'
import { MuPdfClientError, type MuPdfWorkerClient } from '../pdf/mupdf-client'
import type { PdfPageInfo, PdfRotation } from '../pdf/mupdf-protocol'
import { pdfViewSize } from '../pdf/pdf-coordinates'
import {
  MAX_ORGANIZER_THUMBNAILS,
  clearOrganizerThumbnailLru,
  deleteOrganizerThumbnailLru,
  evictOrganizerThumbnailLru,
  releaseOrganizerThumbnail,
  setOrganizerThumbnailLru,
  touchOrganizerThumbnailLru,
  type RenderedOrganizerThumbnail,
} from './pdf-organizer-thumbnails'
import type { PdfExportFormat } from './use-pdf-save'

interface PdfPageOrganizerProps {
  pages: PdfPageInfo[]
  currentPage: number
  selectedPages: number[]
  canAssemble: boolean
  canExport?: boolean
  busy: boolean
  clientRef: MutableRefObject<MuPdfWorkerClient | null>
  thumbnailVersion: number
  thumbnailPageVersions?: ReadonlyMap<number, number>
  rotation: PdfRotation
  onSelectPages: (indices: number[]) => void
  onGoToPage: (pageNumber: number) => void
  onInsertBlankPage: (index: number) => void
  onMergePdf: (insertAt: number) => void
  onRotatePages: (pageIndices: number[], delta: 90 | 270) => void
  onDeletePages: (pageIndices: number[]) => void
  onReorderPages: (order: number[]) => void
  onExportPages: (format: PdfExportFormat, pageIndices: number[]) => void
  embedded?: boolean
}

const THUMBNAIL_WIDTH = 160
const EAGER_THUMBNAIL_CAP = 24
let nextOrganizerCacheParticipantSeq = 0
const SILENT_THUMBNAIL_ERROR_CODES = new Set([
  'render-superseded',
  'pdf-worker-closed',
  'stale-document',
])

type PendingThumbnailFlush =
  | { kind: 'raf'; id: number }
  | { kind: 'microtask'; cancelled: boolean }

function PdfOrganizerThumbnailCanvas({
  rendered,
  pageNumber,
  ariaLabel,
}: {
  rendered: RenderedOrganizerThumbnail
  pageNumber: number
  ariaLabel: string
}) {
  const canvasRef = useRef<HTMLCanvasElement>(null)

  useLayoutEffect(() => {
    const canvas = canvasRef.current
    if (!canvas) return
    const width = Math.max(1, Math.round(rendered.width))
    const height = Math.max(1, Math.round(rendered.height))
    if (canvas.width !== width) canvas.width = width
    if (canvas.height !== height) canvas.height = height
    const ctx = canvas.getContext('2d')
    if (!ctx) return
    if (rendered.bitmap && rendered.bitmap.width > 0 && rendered.bitmap.height > 0) {
      ctx.clearRect(0, 0, width, height)
      ctx.drawImage(rendered.bitmap, 0, 0, width, height)
    } else if (rendered.rgba && typeof ImageData === 'function') {
      const expectedBytes = width * height * 4
      if (rendered.rgba.byteLength === expectedBytes) {
        const imageData = new ImageData(new Uint8ClampedArray(rendered.rgba), width, height)
        ctx.putImageData(imageData, 0, 0)
      }
    }
  }, [rendered])

  useEffect(() => {
    const canvas = canvasRef.current
    return () => {
      if (canvas) {
        canvas.width = 0
        canvas.height = 0
      }
    }
  }, [])

  return (
    <canvas
      ref={canvasRef}
      role="img"
      aria-label={ariaLabel}
      data-pdf-organizer-canvas={pageNumber}
      data-render-id={rendered.renderId}
      className="block h-full w-full select-none object-contain"
      draggable={false}
    />
  )
}

export function PdfPageOrganizer({
  pages,
  currentPage,
  selectedPages,
  canAssemble,
  canExport = true,
  busy,
  clientRef,
  thumbnailVersion,
  thumbnailPageVersions,
  rotation,
  onSelectPages,
  onGoToPage,
  onInsertBlankPage,
  onMergePdf,
  onRotatePages,
  onDeletePages,
  onReorderPages,
  onExportPages,
  embedded = false,
}: PdfPageOrganizerProps) {
  const { t } = useTranslation()
  const [, setThumbnailRevision] = useState(0)
  const thumbnailsRef = useRef<Map<number, RenderedOrganizerThumbnail>>(new Map())
  const inFlightThumbnailsRef = useRef<Map<number, number>>(new Map())
  const inFlightTokenRef = useRef<Map<number, number>>(new Map())
  const nextInFlightTokenRef = useRef(1)
  const failedThumbnailsRef = useRef<Set<number>>(new Set())
  const visibleIndicesRef = useRef<Set<number>>(new Set())
  const thumbnailPageVersionsRef = useRef<ReadonlyMap<number, number> | undefined>(thumbnailPageVersions)
  thumbnailPageVersionsRef.current = thumbnailPageVersions
  const appliedPageVersionsRef = useRef<Map<number, number>>(new Map())
  const mountedRef = useRef(true)
  const organizerEpochRef = useRef(0)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])
  const nextThumbnailRenderIdRef = useRef(1)
  const flushPendingRef = useRef<PendingThumbnailFlush | null>(null)
  const listRef = useRef<HTMLDivElement>(null)
  const cardRefs = useRef<Map<number, HTMLDivElement>>(new Map())
  const optionRefs = useRef<Map<number, HTMLDivElement>>(new Map())
  const [visibleIndices, setVisibleIndices] = useState<number[]>([])
  visibleIndicesRef.current = new Set(visibleIndices)
  const evictedWhileHiddenRef = useRef(false)
  const [hiddenRestoreTick, setHiddenRestoreTick] = useState(0)
  const [dragSourceIndex, setDragSourceIndex] = useState<number | null>(null)
  const [dragOverIndex, setDragOverIndex] = useState<number | null>(null)
  const dragSourceIndexRef = useRef<number | null>(null)
  const dragOverIndexRef = useRef<number | null>(null)
  const activeDragRef = useRef<PointerDragHandle | null>(null)
  const [focusedIndex, setFocusedIndex] = useState<number>(() => {
    if (selectedPages.length > 0) return Math.min(Math.max(selectedPages[0]!, 0), Math.max(pages.length - 1, 0))
    return Math.min(Math.max(currentPage - 1, 0), Math.max(pages.length - 1, 0))
  })
  const selectionAnchorRef = useRef<number | null>(null)

  useEffect(() => {
    if (pages.length === 0) return
    setFocusedIndex((prev) => Math.min(Math.max(prev, 0), pages.length - 1))
  }, [pages.length])

  const clearCardDragState = useCallback(() => {
    dragSourceIndexRef.current = null
    dragOverIndexRef.current = null
    activeDragRef.current = null
    setDragSourceIndex(null)
    setDragOverIndex(null)
  }, [])

  useEffect(() => {
    if (!canAssemble || busy) {
      activeDragRef.current?.cancel()
      clearCardDragState()
    }
  }, [busy, canAssemble, clearCardDragState])

  useEffect(() => () => {
    activeDragRef.current?.cancel()
    activeDragRef.current = null
  }, [])

  const cancelScheduledFlush = useCallback(() => {
    const pending = flushPendingRef.current
    if (!pending) return
    flushPendingRef.current = null
    if (pending.kind === 'raf' && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(pending.id)
    } else if (pending.kind === 'microtask') {
      pending.cancelled = true
    }
  }, [])

  const scheduleThumbnailFlush = useCallback(() => {
    if (flushPendingRef.current) return
    if (typeof requestAnimationFrame === 'function') {
      const id = requestAnimationFrame(() => {
        flushPendingRef.current = null
        setThumbnailRevision((value) => value + 1)
      })
      flushPendingRef.current = { kind: 'raf', id }
    } else {
      const token = { kind: 'microtask' as const, cancelled: false }
      flushPendingRef.current = token
      queueMicrotask(() => {
        if (token.cancelled) return
        flushPendingRef.current = null
        setThumbnailRevision((value) => value + 1)
      })
    }
  }, [])

  const clearThumbnails = useCallback(() => {
    organizerEpochRef.current += 1
    inFlightThumbnailsRef.current.clear()
    inFlightTokenRef.current.clear()
    const hadFailed = failedThumbnailsRef.current.size > 0
    failedThumbnailsRef.current.clear()
    appliedPageVersionsRef.current = new Map(thumbnailPageVersionsRef.current ?? [])
    clientRef.current?.cancelRenders({
      keepPages: [],
      minEpoch: organizerEpochRef.current,
      scope: 'thumbnail',
    })
    cancelScheduledFlush()
    const hadThumbnails = clearOrganizerThumbnailLru(thumbnailsRef.current)
    if (hadThumbnails || hadFailed) {
      setThumbnailRevision((value) => value + 1)
    }
  }, [cancelScheduledFlush, clientRef])

  // Clear thumbnails whenever the document page structure, rotation, or version changes.
  useEffect(() => {
    clearThumbnails()
  }, [clearThumbnails, pages, rotation, thumbnailVersion])

  // Selectively invalidate individual page thumbnails after targeted annotation edits.
  useEffect(() => {
    if (!thumbnailPageVersions || thumbnailPageVersions.size === 0) return
    const invalidatedPages: number[] = []
    for (const [pageIndex, version] of thumbnailPageVersions) {
      if ((appliedPageVersionsRef.current.get(pageIndex) ?? 0) !== version) {
        appliedPageVersionsRef.current.set(pageIndex, version)
        invalidatedPages.push(pageIndex)
      }
    }
    if (invalidatedPages.length === 0) return

    let changed = false
    let cancelledInFlight = false
    for (const pageIndex of invalidatedPages) {
      if (deleteOrganizerThumbnailLru(thumbnailsRef.current, pageIndex)) {
        changed = true
      }
      if (failedThumbnailsRef.current.delete(pageIndex)) {
        changed = true
      }
      if (inFlightThumbnailsRef.current.delete(pageIndex)) {
        inFlightTokenRef.current.delete(pageIndex)
        cancelledInFlight = true
      }
    }
    if (cancelledInFlight) {
      clientRef.current?.cancelRenders({
        keepPages: [...inFlightThumbnailsRef.current.keys()],
        minEpoch: organizerEpochRef.current,
        scope: 'thumbnail',
      })
    }
    if (changed) {
      scheduleThumbnailFlush()
    }
  }, [clientRef, scheduleThumbnailFlush, thumbnailPageVersions])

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

  // Sequentially rasterize visible thumbnails not yet in cache using ImageBitmap + baked WAE annotations.
  useEffect(() => {
    const client = clientRef.current
    const visibleSet = new Set(visibleIndices)
    visibleIndicesRef.current = visibleSet
    if (!client || pages.length === 0 || visibleIndices.length === 0) return
    let effectSuperseded = false
    const epoch = organizerEpochRef.current

    for (const [inFlightPage, inFlightEpoch] of inFlightThumbnailsRef.current) {
      if (inFlightEpoch !== epoch || !visibleSet.has(inFlightPage)) {
        inFlightThumbnailsRef.current.delete(inFlightPage)
        inFlightTokenRef.current.delete(inFlightPage)
      }
    }

    let prunedFailed = false
    for (const failedPage of failedThumbnailsRef.current) {
      if (!visibleSet.has(failedPage)) {
        failedThumbnailsRef.current.delete(failedPage)
        prunedFailed = true
      }
    }

    for (const pageIndex of visibleIndices) {
      touchOrganizerThumbnailLru(thumbnailsRef.current, pageIndex)
    }
    if (evictOrganizerThumbnailLru(thumbnailsRef.current, visibleSet, MAX_ORGANIZER_THUMBNAILS) || prunedFailed) {
      scheduleThumbnailFlush()
    }

    client.cancelRenders({
      keepPages: visibleIndices,
      minEpoch: epoch,
      scope: 'thumbnail',
    })

    const renderVisible = async () => {
      for (const pageIndex of visibleIndices) {
        if (effectSuperseded || !mountedRef.current || clientRef.current !== client || organizerEpochRef.current !== epoch) {
          return
        }
        if (pageIndex < 0 || pageIndex >= pages.length) continue
        if (thumbnailsRef.current.has(pageIndex)) continue
        if (failedThumbnailsRef.current.has(pageIndex)) continue
        if (inFlightThumbnailsRef.current.get(pageIndex) === epoch) continue

        const requestToken = nextInFlightTokenRef.current++
        const pageVersionAtStart = appliedPageVersionsRef.current.get(pageIndex) ?? 0
        inFlightThumbnailsRef.current.set(pageIndex, epoch)
        inFlightTokenRef.current.set(pageIndex, requestToken)
        try {
          const result = await client.render(pageIndex, THUMBNAIL_WIDTH, rotation, {
            priority: 'low',
            epoch,
            includeWaeAnnotations: true,
            format: 'bitmap',
            scope: 'thumbnail',
          })
          const isStale = !mountedRef.current
            || clientRef.current !== client
            || organizerEpochRef.current !== epoch
            || !visibleIndicesRef.current.has(pageIndex)
            || (appliedPageVersionsRef.current.get(pageIndex) ?? 0) !== pageVersionAtStart
          if (isStale) {
            result.bitmap?.close()
            if (effectSuperseded) return
            continue
          }
          if (!result.bitmap && !result.rgba) {
            if (effectSuperseded) return
            continue
          }
          const entry: RenderedOrganizerThumbnail = {
            bitmap: result.bitmap,
            rgba: result.rgba,
            width: result.width,
            height: result.height,
            renderId: nextThumbnailRenderIdRef.current++,
          }
          failedThumbnailsRef.current.delete(pageIndex)
          setOrganizerThumbnailLru(
            thumbnailsRef.current,
            pageIndex,
            entry,
            visibleIndicesRef.current,
            MAX_ORGANIZER_THUMBNAILS,
          )
          scheduleThumbnailFlush()
          if (effectSuperseded) return
        } catch (cause) {
          if (
            cause instanceof MuPdfClientError
            && SILENT_THUMBNAIL_ERROR_CODES.has(cause.code)
          ) {
            return
          }
          const stillCurrent = mountedRef.current
            && clientRef.current === client
            && organizerEpochRef.current === epoch
            && (appliedPageVersionsRef.current.get(pageIndex) ?? 0) === pageVersionAtStart
          if (stillCurrent) {
            console.warn('[PdfPageOrganizer] Thumbnail render failed:', {
              pageIndex,
              epoch,
              rotation,
              cause,
            })
            if (visibleIndicesRef.current.has(pageIndex)) {
              failedThumbnailsRef.current.add(pageIndex)
              scheduleThumbnailFlush()
            }
          }
          if (effectSuperseded) return
        } finally {
          if (inFlightTokenRef.current.get(pageIndex) === requestToken) {
            inFlightThumbnailsRef.current.delete(pageIndex)
            inFlightTokenRef.current.delete(pageIndex)
          }
        }
      }
    }

    void renderVisible()
    return () => {
      effectSuperseded = true
    }
  }, [clientRef, hiddenRestoreTick, pages, rotation, scheduleThumbnailFlush, thumbnailPageVersions, thumbnailVersion, visibleIndices])

  // Participate in cache-lifecycle idle sweeps and hidden/occluded eviction so
  // off-screen or background thumbnail ImageBitmaps are closed promptly.
  useEffect(() => {
    nextOrganizerCacheParticipantSeq += 1
    const participantId = `pdfPageOrganizer:${nextOrganizerCacheParticipantSeq}`
    const unregisterCache = registerCacheEvictionParticipant({
      id: participantId,
      evictIdle: () => {
        const visibleSet = visibleIndicesRef.current
        let evicted = 0
        for (const [pageIndex, entry] of [...thumbnailsRef.current.entries()]) {
          if (visibleSet.has(pageIndex)) continue
          releaseOrganizerThumbnail(entry)
          thumbnailsRef.current.delete(pageIndex)
          evicted += 1
        }
        if (evicted > 0) {
          scheduleThumbnailFlush()
        }
        return evicted
      },
      clear: () => {
        evictedWhileHiddenRef.current = true
        clearThumbnails()
      },
    })
    const onRestoreVisibility = () => {
      if (!evictedWhileHiddenRef.current || isWindowEffectivelyHidden()) return
      evictedWhileHiddenRef.current = false
      setHiddenRestoreTick((value) => value + 1)
    }
    if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
      document.addEventListener('visibilitychange', onRestoreVisibility)
    }
    const unsubscribeOccluded = subscribeWindowOccluded(() => {
      onRestoreVisibility()
    })
    return () => {
      unregisterCache()
      unsubscribeOccluded()
      if (typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
        document.removeEventListener('visibilitychange', onRestoreVisibility)
      }
    }
  }, [clearThumbnails, scheduleThumbnailFlush])

  useEffect(() => () => {
    organizerEpochRef.current += 1
    inFlightThumbnailsRef.current.clear()
    inFlightTokenRef.current.clear()
    failedThumbnailsRef.current.clear()
    clientRef.current?.cancelRenders({
      keepPages: [],
      minEpoch: organizerEpochRef.current,
      scope: 'thumbnail',
    })
    cancelScheduledFlush()
    clearOrganizerThumbnailLru(thumbnailsRef.current)
  }, [cancelScheduledFlush, clientRef])

  const selectedSet = new Set(selectedPages)
  const activeTargets = selectedPages.length > 0
    ? selectedPages
    : pages.length > 0
      ? [Math.min(Math.max(currentPage - 1, 0), pages.length - 1)]
      : []
  const insertAnchor = activeTargets.length > 0
    ? Math.min(Math.max(...activeTargets) + 1, pages.length)
    : pages.length
  const canDeleteActive = canAssemble && !busy && pages.length > 1 && activeTargets.length > 0 && activeTargets.length < pages.length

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
    const optionEl = optionRefs.current.get(clamped)
    optionEl?.focus()
    cardRefs.current.get(clamped)?.scrollIntoView({ block: 'nearest' })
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
    if (!canAssemble || busy || fromIndex === toIndex || toIndex < 0 || toIndex >= pages.length) {
      return
    }
    const order = pages.map((_, idx) => idx)
    const [moved] = order.splice(fromIndex, 1)
    order.splice(toIndex, 0, moved!)
    setFocusedIndex(toIndex)
    selectionAnchorRef.current = toIndex
    onReorderPages(order)
    onSelectPages([toIndex])
  }

  const handleCardPointerDown = (index: number, pageLabel: string, event: ReactPointerEvent<HTMLDivElement>) => {
    if (!canAssemble || busy || event.button !== 0) {
      return
    }
    if (typeof Element !== 'undefined' && event.target instanceof Element && event.target.closest('button')) {
      return
    }
    const handle = startPointerDrag(event, {
      preview: { label: pageLabel },
      onStart: () => {
        if (!canAssemble || busy) {
          return false
        }
        dragSourceIndexRef.current = index
        dragOverIndexRef.current = null
        setDragSourceIndex(index)
        setDragOverIndex(null)
        return true
      },
      onMove: (state) => {
        if (!canAssemble || busy || dragSourceIndexRef.current === null) {
          return
        }
        const list = listRef.current
        if (list) {
          const listRect = list.getBoundingClientRect()
          if (listRect.height > 0) {
            const delta = computeDragAutoScrollDelta(state.clientY, listRect.top, listRect.bottom)
            if (delta !== 0) {
              list.scrollTop += delta
            }
          }
          if (
            listRect.width > 0
            && listRect.height > 0
            && (
              state.clientX < listRect.left
              || state.clientX > listRect.right
              || state.clientY < listRect.top
              || state.clientY > listRect.bottom
            )
          ) {
            if (dragOverIndexRef.current !== null) {
              dragOverIndexRef.current = null
              setDragOverIndex(null)
            }
            return
          }
        }

        let matchedIndex: number | null = null
        for (const [cardIndex, cardEl] of cardRefs.current.entries()) {
          const rect = cardEl.getBoundingClientRect()
          if (rect.height <= 0) {
            continue
          }
          if (
            state.clientY >= rect.top
            && state.clientY <= rect.bottom
            && (rect.width <= 0 || (state.clientX >= rect.left && state.clientX <= rect.right))
          ) {
            matchedIndex = cardIndex
            break
          }
        }

        if (matchedIndex !== dragOverIndexRef.current) {
          dragOverIndexRef.current = matchedIndex
          setDragOverIndex(matchedIndex)
        }
      },
      onDrop: () => {
        const source = dragSourceIndexRef.current
        const target = dragOverIndexRef.current
        clearCardDragState()
        if (source !== null && target !== null && source !== target) {
          movePage(source, target)
        }
      },
      onCancel: () => {
        clearCardDragState()
      },
    })
    activeDragRef.current = handle
  }

  return (
    <aside
      data-testid="pdf-page-organizer"
      data-pdf-print-hide="true"
      aria-label={t('pdfViewer.toolbarOrganizer')}
      className={cn(
        'flex flex-col bg-background',
        embedded
          ? 'min-h-0 flex-1'
          : 'w-56 shrink-0 border-r border-black/10 dark:border-white/10',
      )}
    >
      <div className="flex flex-wrap items-center gap-1 border-b border-black/10 px-2 py-1.5 dark:border-white/10">
        <button
          type="button"
          data-testid="pdf-organizer-insert-blank"
          title={t('pdfViewer.organizerInsertBlank')}
          aria-label={t('pdfViewer.organizerInsertBlank')}
          disabled={!canAssemble || busy}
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
          disabled={!canAssemble || busy}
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
          disabled={!canAssemble || busy || activeTargets.length === 0}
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
        <div className="mx-0.5 h-4 w-px bg-black/10 dark:bg-white/10" aria-hidden="true" />
        <button
          type="button"
          data-testid="pdf-organizer-export-pdf"
          title={t('pdfViewer.exportSelectedPdf')}
          aria-label={t('pdfViewer.exportSelectedPdf')}
          disabled={!canExport || busy || activeTargets.length === 0}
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
          disabled={!canExport || busy || activeTargets.length === 0}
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
          const thumb = thumbnailsRef.current.get(index)
          const isFailed = !thumb && failedThumbnailsRef.current.has(index)
          const view = pdfViewSize(page, rotation)
          const aspectRatio = view.width > 0 && view.height > 0 ? view.width / view.height : 0.75
          const intrinsicHeight = Math.max(96, Math.min(360, Math.round(144 / aspectRatio + 44)))
          const pageLabel = t('pdfViewer.pageNumber', { number: index + 1 })
          return (
            <div
              key={`thumb-${index}-${pages.length}`}
              ref={(el) => {
                if (el) cardRefs.current.set(index, el)
                else cardRefs.current.delete(index)
              }}
              data-organizer-page-index={index}
              data-testid={`pdf-organizer-page-${index + 1}`}
              data-selected={isSelected ? 'true' : 'false'}
              data-dragging={dragSourceIndex === index ? 'true' : undefined}
              data-drop-target={dragOverIndex === index ? 'true' : undefined}
              style={{
                contentVisibility: 'auto',
                containIntrinsicSize: `184px ${intrinsicHeight}px`,
              }}
              onPointerDown={(event) => handleCardPointerDown(index, pageLabel, event)}
              onClick={(event) => handleCardClick(index, event)}
              className={cn(
                'group relative cursor-pointer rounded-md border p-2 transition-colors',
                isSelected
                  ? 'border-[#0f6cbd] bg-[#0f6cbd]/10 dark:border-[#60a5fa] dark:bg-[#60a5fa]/15'
                  : isCurrent
                    ? 'border-black/25 bg-black/[0.03] dark:border-white/25 dark:bg-white/[0.04]'
                    : 'border-black/10 hover:border-black/20 dark:border-white/10 dark:hover:border-white/20',
                dragOverIndex === index && 'ring-2 ring-[#0f6cbd] dark:ring-[#60a5fa]',
              )}
            >
              <div
                ref={(el) => {
                  if (el) optionRefs.current.set(index, el)
                  else optionRefs.current.delete(index)
                }}
                role="option"
                tabIndex={index === rovingIndex ? 0 : -1}
                aria-selected={isSelected}
                aria-label={pageLabel}
                onFocus={(event) => {
                  if (event.target === event.currentTarget) {
                    setFocusedIndex(index)
                  }
                }}
                onKeyDown={(event) => handleCardKeyDown(index, event)}
                className="rounded-[2px] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-1"
              >
                <div
                  className="mx-auto flex w-full max-w-[144px] items-center justify-center overflow-hidden rounded-[2px] bg-white shadow-xs"
                  style={{ aspectRatio: String(aspectRatio) }}
                >
                  {thumb ? (
                    <PdfOrganizerThumbnailCanvas
                      rendered={thumb}
                      pageNumber={index + 1}
                      ariaLabel={pageLabel}
                    />
                  ) : (
                    <span
                      data-testid={`pdf-organizer-page-placeholder-${index + 1}`}
                      data-thumbnail-error={isFailed ? 'true' : undefined}
                      className="text-[11px] font-medium text-slate-600"
                    >
                      {index + 1}
                    </span>
                  )}
                </div>
              </div>

              <div className="mt-1.5 flex items-center justify-between gap-1 text-[11px] text-foreground/80">
                <span className="font-medium tabular-nums">
                  {pageLabel}
                </span>
                {canAssemble && (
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
