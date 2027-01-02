import { placeCaretAtPoint } from '../pdf/pdf-caret'
import { usePdfViewport, type PdfGoToPageEvent } from './use-pdf-viewport'
import { usePdfWorkerFonts } from './use-pdf-worker-fonts'
import { RefreshCw } from 'lucide-react'
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { WaitingText } from '@/components/ui/animated-ellipsis'
import { LiveFeedback } from '@/components/ui/live-feedback'
import { registerCacheEvictionParticipant } from '@/lib/cache-lifecycle'
import { isImeComposing } from '@/lib/ime'
import { useTranslation } from '@/lib/i18n/runtime'
import { isSamePath } from '@/lib/path'
import { useModalDialog } from '@/lib/use-modal-dialog'
import { cn } from '@/lib/utils'
import { subscribeWindowScaleFactor } from '@/lib/window-events'
import { desktopApi } from '@/platform'
import { errorMessage } from '@/platform/app-error'
import { alertDialog } from '@/platform/dialogs'
import { registerDocumentDirtyProbe } from '@/stores/editor.store'
import type { FileStatInfo } from '@/types/file'
import { PdfFindBar } from '../components/PdfFindBar'
import { PDF_MARKUP_COLORS, PdfToolbar, type PdfEditTool, type PdfPageLayout, type PdfSidebarTab } from '../components/PdfToolbar'
import { DEFAULT_OFFICE_FONT_FAMILY, getCachedSystemFontFaces, loadSystemFontFaces, normalizeSystemFontFamilyName, type SystemFontFace } from '../utils/system-fonts'
import { MuPdfClientError, MuPdfWorkerClient } from '../pdf/mupdf-client'
import { extractEditedLineSpans, samplePageBackgroundColor } from '../pdf/pdf-inline-edit-dom'
import { computeBodyLetterSpacingPt, hasHeterogeneousSpans, measureBodyEditMinSizePt } from '../pdf/pdf-text-layout'
import { PDF_BASE_FONTS, pdfMessage } from '../pdf/pdf-messages'
import { canonicalLayerStyle, fontDescriptor, isEditableTarget, isPdfEmbeddableFont, RESIZE_HANDLE_STYLES, scheduleBlobUrlRevoke } from '../pdf/pdf-viewer-utils'
import {
  normalizePdfRect,
  pdfCanonicalToViewRect,
  pdfSelectionViewRectToCanonicalQuad,
  pdfViewSize,
  pdfViewToCanonicalPoint,
  pdfViewToCanonicalRect,
  resolvePdfTextAngleForRect,
} from '../pdf/pdf-coordinates'
import { computeMatchScrollLeft, computeMatchScrollTop, DEFAULT_PDF_SEARCH_MAX_HITS, findInitialMatchIndex, groupPdfMatchesByPage, stepPdfSearchIndex } from '../pdf/pdf-search'
import { openSafePdfExternalUrl } from '../pdf/pdf-links'
import type { PdfAnnotationRecord, PdfExternalAnnotationRecord, PdfFontDescriptor, PdfImageAnnotationRecord, PdfMarkupAnnotationRecord, PdfMarkupAnnotationType, PdfMutationResult, PdfNormalizedQuad, PdfNormalizedRect, PdfNoteAnnotationRecord, PdfOutlineItem, PdfPageImage, PdfPageInfo, PdfPageLink, PdfReviewAnnotationPatch, PdfRotation, PdfSearchMatch, PdfTextAnnotationRecord, PdfTextLayer, PdfTextParagraph, PdfTextSpan, PdfWorkerRequest } from '../pdf/mupdf-protocol'
import {
  PAGE_GAP,
  capturePdfScrollAnchor,
  computePdfPageBands,
  isPdfTextInVisibleBand,
  resolvePdfScrollLeft,
  resolvePdfScrollTop,
  stepPdfPage,
  type PdfLayoutPageBand,
  type PdfScrollAnchor,
} from './pdf-view-layout'
import {
  MAX_STAMP_PREVIEW_URLS,
  canCommitStampPreview,
  evictOffscreenStampPreviews,
  evictStampPreviewLru,
  reconcileInstalledStampPreviews,
  setStampPreviewLru,
  stampRectDimsKey,
  touchStampPreviewLru,
  type StampPreviewInFlightToken,
} from './pdf-stamp-preview-cache'
import {
  canCommitTextLayerResponse,
  invalidateAndRefreshPdfTextLayer,
  invalidateTextLayersForStructureChange,
} from './pdf-text-layer-refresh'
import {
  computeRestoredPdfPageTargets,
  pdfViewStateCache,
  type PdfViewStateSnapshot,
} from './pdf-view-state-cache'
import { computePagesGeometryKey, usePdfPageVisibility, type PdfAnchoredPageLock } from './use-pdf-page-visibility'
import { evictNonVisibleRenderedPages, releaseRenderedPage, usePdfVisibleRenders } from './use-pdf-visible-renders'
import { usePdfAnnotationDrag } from './use-pdf-annotation-drag'
import { PdfAnnotationText } from './PdfAnnotationText'
import { isBlockedShortcutTarget, usePdfEditShortcuts, usePdfViewShortcuts } from './use-pdf-shortcuts'
import { usePdfDocumentSession, type PdfWorkerWarning } from './use-pdf-document-session'
import { usePdfSave, type PdfExportFormat } from './use-pdf-save'
import { registerActiveEditorCommands } from '../document-shortcuts'
import { documentBridge } from '../agent/document-bridge'
import { usePdfBridgeAdapter } from './use-pdf-bridge-adapter'
import { PdfBodyEditLayer, PdfLocateHighlightLayer, PdfMatchHighlightLayer, PdfPageImageLayer, PdfSelectableTextLayer } from './PdfPageTextLayers'
import { PdfOutlinePanel } from './PdfOutlinePanel'
import {
  findPdfPageLinkIndexAtPoint,
  hasNonEmptyWindowSelection,
  PDF_LINK_CLICK_DRAG_THRESHOLD_PX,
  PdfPageLinkLayer,
} from './PdfPageLinkLayer'
import { PdfPageOrganizer } from './PdfPageOrganizer'
import {
  isReviewAnnotation,
  PdfAnnotationSidebar,
  PdfReviewAnnotationOverlay,
  type PdfAnnotationSidebarHandle,
} from './PdfAnnotationSidebar'
import { matchPdfBodyFont } from '../pdf/pdf-body-font'
import { preparePdfImage, preparePdfImageBytes } from '../pdf/pdf-image-import'
import { createPdfPrintController, type PdfPrintController, type PdfPrintProgress } from '../pdf-print'
import {
  cancelPendingConflictReload,
  rejectPendingConflictReload,
  resolvePendingConflictReload,
  type PendingConflictReload,
} from '../pdf/pdf-conflict-reload'

interface PdfViewerProps {
  filePath: string
  onReady: () => void
  onDirty?: () => void
  onDirtyChange?: (dirty: boolean) => void
  onSaveSuccess: (savedPath?: string) => void
  onRegisterSave: (fn: (() => Promise<void>) | null) => void
  onRegisterPrint?: (fn: (() => void) | null) => void
  onRegisterUndo?: (fn: (() => boolean) | null) => void
  onRegisterRedo?: (fn: (() => boolean) | null) => void
  onRegisterSelectAll?: (fn: (() => boolean) | null) => void
  onRegisterCopy?: (fn: (() => boolean) | null) => void
}

type PdfUiImageAnnotation = Omit<PdfImageAnnotationRecord, 'previewPng'>

export type PdfUiAnnotation =
  | PdfTextAnnotationRecord
  | PdfUiImageAnnotation
  | PdfMarkupAnnotationRecord
  | PdfNoteAnnotationRecord
  | PdfExternalAnnotationRecord

function isMarkupTool(tool: PdfEditTool): tool is PdfMarkupAnnotationType {
  return tool === 'highlight' || tool === 'underline' || tool === 'strikeout'
}

type PdfTextPatch = Partial<Omit<PdfTextAnnotationRecord, 'id' | 'type' | 'pageIndex' | 'rect'>>

type PdfTextUpdate = PdfTextPatch | ((record: PdfTextAnnotationRecord) => PdfTextAnnotationRecord)

export interface RenderedPage {
  bitmap?: ImageBitmap
  rgba?: ArrayBuffer
  /** Monotonic per-render identifier so canvas blits detect replacements. */
  renderId: number
  targetWidth: number
  rotation: PdfRotation
  /** Effective pixel scale the bitmap was rasterized at (F14). */
  deviceScale: number
  /** Rasterized bitmap dimensions in pixels (used for RGBA byte budgeting and canvas sizing). */
  width: number
  height: number
  /** Decoded RGBA memory footprint in bytes (width * height * 4). */
  decodedBytes: number
}

export const MAX_TEXT_LAYERS = 20

/**
 * Insert or refresh a page's text layer as MRU and immediately enforce the
 * viewport-aware LRU cap so off-screen pages cannot accumulate past `maxEntries`.
 */
export function upsertPdfTextLayerLru(
  cache: Map<number, PdfTextLayer>,
  pageIndex: number,
  layer: PdfTextLayer,
  protectedPages: ReadonlySet<number>,
  maxEntries = MAX_TEXT_LAYERS,
): void {
  const cap = Math.max(1, maxEntries)
  cache.delete(pageIndex)
  cache.set(pageIndex, layer)
  if (cache.size > cap) {
    for (const key of [...cache.keys()]) {
      if (cache.size <= cap) break
      if (!protectedPages.has(key)) cache.delete(key)
    }
  }
}

export interface PdfPinnedSelectionSpan {
  minPage: number
  maxPage: number
}

export const MAX_PINNED_SELECTION_PAGES = 30

function resolvePdfSelectionNodePageIndex(
  node: Node | null,
  container: HTMLElement,
): number | null {
  if (!node) return null
  const element = node.nodeType === 1 ? (node as Element) : node.parentElement
  if (!element || !container.contains(element)) return null
  const pageEl = element.closest<HTMLElement>('[data-page-num]')
  if (!pageEl || !container.contains(pageEl)) return null
  const pageNum = Number(pageEl.dataset.pageNum)
  if (!Number.isFinite(pageNum) || pageNum < 1) return null
  return Math.floor(pageNum) - 1
}

export function clampPinnedSelectionSpan(
  anchorPage: number | null,
  focusPage: number | null,
  totalPages: number,
  maxPages = MAX_PINNED_SELECTION_PAGES,
): PdfPinnedSelectionSpan | null {
  if (totalPages <= 0 || maxPages <= 0) return null
  const validAnchor = anchorPage !== null && anchorPage >= 0 && anchorPage < totalPages ? anchorPage : null
  const validFocus = focusPage !== null && focusPage >= 0 && focusPage < totalPages ? focusPage : null
  if (validAnchor === null && validFocus === null) return null
  const start = validAnchor ?? validFocus!
  const end = validFocus ?? validAnchor!
  let minPage = Math.min(start, end)
  let maxPage = Math.max(start, end)
  if (maxPage - minPage + 1 > maxPages) {
    if (end >= start) {
      minPage = start
      maxPage = Math.min(totalPages - 1, start + maxPages - 1)
    } else {
      maxPage = start
      minPage = Math.max(0, start - maxPages + 1)
    }
  }
  return { minPage, maxPage }
}

function PdfPageCanvas({
  rendered,
  pageNumber,
  delta,
  displayWidth,
  pageHeight,
  ariaLabel,
}: {
  rendered: RenderedPage
  pageNumber: number
  delta: PdfRotation
  displayWidth: number
  pageHeight: number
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
      data-pdf-page-canvas={pageNumber}
      data-render-id={rendered.renderId}
      className={delta === 0 ? 'block h-full w-full select-none' : 'absolute left-0 top-0 block select-none'}
      style={delta === 0 ? undefined : canonicalLayerStyle(delta, displayWidth, pageHeight)}
      draggable={false}
    />
  )
}

/**
 * Compute the set of page indices allowed to mount live page canvas elements:
 * active viewport pages plus a bounded 1-page to 2-page overscan band.
 */
export function computePdfPinnedSelectionSpan(
  selection: Selection | null,
  container: HTMLElement | null,
  totalPages: number,
  maxPages = MAX_PINNED_SELECTION_PAGES,
): PdfPinnedSelectionSpan | null {
  if (!selection || !container || selection.isCollapsed || selection.rangeCount === 0 || totalPages <= 0) {
    return null
  }
  const anchorPage = resolvePdfSelectionNodePageIndex(selection.anchorNode, container)
  const focusPage = resolvePdfSelectionNodePageIndex(selection.focusNode, container)
  return clampPinnedSelectionSpan(anchorPage, focusPage, totalPages, maxPages)
}

export function isPageInPinnedSpan(
  pageIndex: number,
  span: PdfPinnedSelectionSpan | null | undefined,
): boolean {
  return span != null && pageIndex >= span.minPage && pageIndex <= span.maxPage
}

function isMenuChromeTarget(target: EventTarget | null): boolean {
  return target instanceof Element
    && Boolean(target.closest('[role="menubar"], [role="menu"], [role="menuitem"]'))
}

export function computeMountedPdfPages(
  visiblePages: readonly number[],
  renderTargets: readonly number[],
  totalPages: number,
  overscan = 2,
  pinnedSpan?: PdfPinnedSelectionSpan | null,
): Set<number> {
  const mounted = new Set<number>()
  if (totalPages <= 0) return mounted
  const addPinned = () => {
    if (!pinnedSpan) return
    const start = Math.max(0, pinnedSpan.minPage)
    const end = Math.min(totalPages - 1, pinnedSpan.maxPage)
    for (let index = start; index <= end; index += 1) mounted.add(index)
  }
  if (visiblePages.length > 0) {
    let minPage = totalPages - 1
    let maxPage = 0
    for (const index of visiblePages) {
      if (index >= 0 && index < totalPages) {
        mounted.add(index)
        if (index < minPage) minPage = index
        if (index > maxPage) maxPage = index
      }
    }
    if (mounted.size > 0) {
      const start = Math.max(0, minPage - overscan)
      const end = Math.min(totalPages - 1, maxPage + overscan)
      for (let index = start; index <= end; index += 1) mounted.add(index)
      addPinned()
      return mounted
    }
  }
  for (const index of renderTargets) {
    if (index >= 0 && index < totalPages) mounted.add(index)
  }
  addPinned()
  return mounted
}

/**
 * Batch geometry reads before transform writes for transparent PDF text lines
 * so the browser performs at most one layout pass per alignment update.
 */
export function alignPdfTextLines(root: ParentNode): void {
  const pending: Array<{ content: HTMLElement; nextTransform: string }> = []
  root.querySelectorAll<HTMLElement>('[data-pdf-text-line]').forEach((element) => {
    const content = element.querySelector<HTMLElement>('[data-pdf-text-line-content]')
    if (!content) return
    const vertical = element.dataset?.pdfTextVertical === 'true'
    const natural = vertical ? content.offsetHeight : content.offsetWidth
    const target = vertical ? element.clientHeight : element.clientWidth
    if (natural <= 0 || target <= 0) return
    const ratio = target / natural
    const nextTransform = Math.abs(ratio - 1) < 0.005
      ? ''
      : vertical ? `scaleY(${ratio})` : `scaleX(${ratio})`
    pending.push({ content, nextTransform })
  })
  for (const { content, nextTransform } of pending) {
    if (content.style.transform !== nextTransform) {
      content.style.transform = nextTransform
    }
  }
}

export interface DragState {
  annotationId: string
  pageIndex: number
  startX: number
  startY: number
  originalCanonicalRect: PdfNormalizedRect
  originalViewRect: PdfNormalizedRect
  latestCanonicalRect?: PdfNormalizedRect
  latestClientX?: number
  latestClientY?: number
  element?: HTMLElement | null
  rafId?: number | null
  pageWidth: number
  pageHeight: number
  resizeCorner: string | null
  moved: boolean
}

const EMPTY_PAGE_ANNOTATIONS: PdfUiAnnotation[] = []

export function groupPdfAnnotationsByPage<T extends { pageIndex: number }>(
  annotations: readonly T[],
): Map<number, T[]> {
  const byPage = new Map<number, T[]>()
  for (const record of annotations) {
    let bucket = byPage.get(record.pageIndex)
    if (!bucket) {
      bucket = []
      byPage.set(record.pageIndex, bucket)
    }
    bucket.push(record)
  }
  return byPage
}

interface BodyDraftStyle {
  font: PdfFontDescriptor
  fontSize: number
  underline: boolean
  color: string
}

interface BodyDraft {
  annotation: PdfTextAnnotationRecord
  redactionRect: PdfNormalizedRect
  redactionRects: PdfNormalizedRect[]
  originalText: string
  originalLineSpans?: PdfTextSpan[][]
  originalStyle: BodyDraftStyle
  backgroundColor: string
}

function isBodyDraftStyleModified(draft: BodyDraft, record: PdfTextAnnotationRecord): boolean {
  const base = draft.originalStyle
  return record.font.fontId !== base.font.fontId
    || record.font.familyName !== base.font.familyName
    || record.font.weight !== base.font.weight
    || record.font.style !== base.font.style
    || Math.abs(record.fontSize - base.fontSize) > 0.01
    || record.underline !== base.underline
    || record.color.toLowerCase() !== base.color.toLowerCase()
}

function isBodyDraftModified(
  draft: BodyDraft,
  record: PdfTextAnnotationRecord,
  rawText: string,
  editedLineSpans?: PdfTextSpan[][],
): boolean {
  if (rawText !== draft.originalText) return true
  if (isBodyDraftStyleModified(draft, record)) return true
  return editedLineSpans !== undefined
    && JSON.stringify(editedLineSpans) !== JSON.stringify(draft.originalLineSpans)
}

function applyLiveDomStyleUpdate(
  element: HTMLElement | null | undefined,
  previous: PdfTextAnnotationRecord,
  next: PdfTextAnnotationRecord,
): void {
  if (!element || !element.isContentEditable) return
  const colorChanged = next.color.toLowerCase() !== previous.color.toLowerCase()
  const boldChanged = (next.font.weight >= 700) !== (previous.font.weight >= 700)
  const italicChanged = (next.font.style !== 'normal') !== (previous.font.style !== 'normal')
  if (!colorChanged && !boldChanged && !italicChanged) return
  element.querySelectorAll<HTMLElement>('span').forEach((span) => {
    if (colorChanged) span.style.color = next.color
    if (boldChanged) span.style.fontWeight = next.font.weight >= 700 ? '700' : '400'
    if (italicChanged) span.style.fontStyle = next.font.style !== 'normal' ? 'italic' : 'normal'
  })
}

export interface DeferredPdfUserEditBridge {
  isAgentMutating: () => boolean
  markUserEdit: () => void
  subscribeDocumentEvents: (listener: (event: { type: string }) => void) => () => void
  subscribeIdentityReset: (listener: () => void) => () => void
}

export interface DeferredPdfUserEditTracker {
  recordUserEdit: () => void
  flush: () => void
  scheduleFlush: () => void
  reset: () => void
  hasPendingUserEdit: () => boolean
  attach: () => () => void
}

export function createDeferredPdfUserEditTracker(
  bridge: DeferredPdfUserEditBridge = documentBridge,
): DeferredPdfUserEditTracker {
  let pending = false
  let flushScheduled = false

  const flush = (): void => {
    if (!pending || bridge.isAgentMutating()) return
    pending = false
    bridge.markUserEdit()
  }

  const scheduleFlush = (): void => {
    if (!pending || flushScheduled) return
    flushScheduled = true
    queueMicrotask(() => {
      flushScheduled = false
      flush()
    })
  }

  const reset = (): void => {
    pending = false
  }

  const recordUserEdit = (): void => {
    if (!bridge.isAgentMutating()) {
      pending = false
      bridge.markUserEdit()
      return
    }
    pending = true
  }

  const attach = (): (() => void) => {
    const unsubscribeEvents = bridge.subscribeDocumentEvents((event) => {
      if (event.type === 'operation-applied' || event.type === 'operation-rejected') {
        scheduleFlush()
      }
    })
    const unsubscribeIdentity = bridge.subscribeIdentityReset(() => {
      reset()
    })
    return () => {
      unsubscribeEvents()
      unsubscribeIdentity()
    }
  }

  return { recordUserEdit, flush, scheduleFlush, reset, hasPendingUserEdit: () => pending, attach }
}

export type PdfViewerEvictionClient = Partial<
  Pick<
    MuPdfWorkerClient,
    'cancelRenders' | 'cancelTextLayers' | 'cancelPageLinks' | 'evictOffscreenCaches' | 'trimStore'
  >
>

export interface RegisterPdfViewerCacheEvictionOptions {
  filePath: string
  clientRef: React.MutableRefObject<PdfViewerEvictionClient | null>
  getVisiblePages: () => Set<number>
  getIdleProtectedPages: () => Set<number>
  getPinnedSelectionSpan: () => PdfPinnedSelectionSpan | null
  getAnnotations: () => readonly PdfUiAnnotation[]
  renderedPagesRef: React.MutableRefObject<Map<number, RenderedPage>>
  inFlightRendersRef: React.MutableRefObject<Map<number, unknown>>
  textLayersRef: React.MutableRefObject<Map<number, PdfTextLayer>>
  pageLinksRef: React.MutableRefObject<Map<number, PdfPageLink[]>>
  previewUrlsRef: React.MutableRefObject<Map<string, string>>
  previewRectDimsRef: React.MutableRefObject<Map<string, string>>
  onRenderedPagesChanged: () => void
  onTextLayersChanged: () => void
  onPageLinksChanged: () => void
  onPreviewUrlsChanged: () => void
  revokeBlobUrl?: (url: string) => void
}

let nextPdfViewerCacheParticipantSeq = 0

export function registerPdfViewerCacheEviction(
  options: RegisterPdfViewerCacheEvictionOptions,
): () => void {
  nextPdfViewerCacheParticipantSeq += 1
  const participantId = `pdfViewer:${nextPdfViewerCacheParticipantSeq}:${options.filePath}`
  const revokeBlobUrl = options.revokeBlobUrl ?? scheduleBlobUrlRevoke

  const evictOutside = (protectedPages: ReadonlySet<number>, cancelAndTrim: boolean): number => {
    const client = options.clientRef.current
    const keepPages = [...protectedPages]
    if (cancelAndTrim) {
      client?.cancelRenders?.({ keepPages, scope: 'viewport' })
      client?.cancelTextLayers?.({ keepPages })
      client?.cancelPageLinks?.({ keepPages })
      for (const pageIndex of [...options.inFlightRendersRef.current.keys()]) {
        if (!protectedPages.has(pageIndex)) {
          options.inFlightRendersRef.current.delete(pageIndex)
        }
      }
    }

    const evictedRendered = evictNonVisibleRenderedPages(
      options.renderedPagesRef.current,
      protectedPages,
      releaseRenderedPage,
    )
    if (evictedRendered > 0) {
      options.onRenderedPagesChanged()
    }

    const pinnedSpan = options.getPinnedSelectionSpan()
    let evictedTextLayers = 0
    for (const pageIndex of [...options.textLayersRef.current.keys()]) {
      if (protectedPages.has(pageIndex) || isPageInPinnedSpan(pageIndex, pinnedSpan)) continue
      options.textLayersRef.current.delete(pageIndex)
      evictedTextLayers += 1
    }
    if (evictedTextLayers > 0) {
      options.onTextLayersChanged()
    }

    let evictedPageLinks = 0
    for (const pageIndex of [...options.pageLinksRef.current.keys()]) {
      if (protectedPages.has(pageIndex)) continue
      options.pageLinksRef.current.delete(pageIndex)
      evictedPageLinks += 1
    }
    if (evictedPageLinks > 0) {
      options.onPageLinksChanged()
    }

    const protectedStampIds = new Set<string>()
    for (const record of options.getAnnotations()) {
      if (record.type === 'image' && protectedPages.has(record.pageIndex)) {
        protectedStampIds.add(record.id)
      }
    }
    const evictedPreviews = evictOffscreenStampPreviews(
      options.previewUrlsRef.current,
      protectedStampIds,
      revokeBlobUrl,
    )
    if (evictedPreviews > 0) {
      for (const id of [...options.previewRectDimsRef.current.keys()]) {
        if (!options.previewUrlsRef.current.has(id)) {
          options.previewRectDimsRef.current.delete(id)
        }
      }
      options.onPreviewUrlsChanged()
    }

    const evictedClientMetadata = client?.evictOffscreenCaches?.(keepPages) ?? 0
    if (cancelAndTrim) {
      void client?.trimStore?.(0)?.catch(() => {})
    }
    return evictedRendered + evictedTextLayers + evictedPageLinks + evictedPreviews + evictedClientMetadata
  }

  return registerCacheEvictionParticipant({
    id: participantId,
    evictIdle: () => evictOutside(options.getIdleProtectedPages(), false),
    clear: () => {
      evictOutside(options.getVisiblePages(), true)
    },
  })
}

export function PdfViewer({
  filePath,
  onReady,
  onDirty,
  onDirtyChange,
  onSaveSuccess,
  onRegisterSave,
  onRegisterPrint,
  onRegisterUndo,
  onRegisterRedo,
  onRegisterSelectAll,
  onRegisterCopy,
}: PdfViewerProps) {
  const { t, language } = useTranslation()

  const [pages, setPages] = useState<PdfPageInfo[]>([])
  const [annotations, setAnnotations] = useState<PdfUiAnnotation[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [errorCode, setErrorCode] = useState<string | null>(null)
  const [rotation, setRotation] = useState<PdfRotation>(0)
  const [currentPage, setCurrentPage] = useState(1)
  const [visiblePages, setVisiblePages] = useState<number[]>([])
  const visiblePagesRef = useRef<number[]>([])
  visiblePagesRef.current = visiblePages
  const [renderTargets, setRenderTargets] = useState<number[]>([])
  // Repaint-only tick: bumped when the ref-held rendered-page map mutates
  // (new bitmap ready, off-target bitmap revoked). It never re-dispatches
  // renders (F8).
  const [, setRenderRevision] = useState(0)
  const [previewRevision, setPreviewRevision] = useState(0)
  // Drives the render-dispatch effect only when a forced single-page
  // re-render is needed.
  const [renderDispatchTick, setRenderDispatchTick] = useState(0)
  // Content-relative visible band (px) of the PDF scroller; drives text-layer
  // line virtualization so a dense page never mounts thousands of line nodes
  // (F10).
  const [textViewport, setTextViewport] = useState({ top: 0, bottom: 0 })
  const [pinnedSelectionSpan, setPinnedSelectionSpan] = useState<PdfPinnedSelectionSpan | null>(null)
  const pinnedSelectionSpanRef = useRef<PdfPinnedSelectionSpan | null>(null)
  pinnedSelectionSpanRef.current = pinnedSelectionSpan
  const [documentSelectAllActive, setDocumentSelectAllActive] = useState(false)
  const documentSelectAllActiveRef = useRef(false)
  documentSelectAllActiveRef.current = documentSelectAllActive
  // F14: track devicePixelRatio across monitors (dragging the window to a
  // HiDPI screen does not necessarily resize it, so resize events miss it);
  // the resolution media query re-subscribes whenever the value changes.
  const [devicePixelRatio, setDevicePixelRatio] = useState(() => window.devicePixelRatio || 1)
  const [canAnnotate, setCanAnnotate] = useState(false)
  const canAnnotateRef = useRef(false)
  canAnnotateRef.current = canAnnotate
  const [canEdit, setCanEdit] = useState(false)
  const canEditRef = useRef(false)
  canEditRef.current = canEdit
  const [canAssemble, setCanAssemble] = useState(false)
  const [canPrint, setCanPrint] = useState(false)
  const canPrintRef = useRef(false)
  canPrintRef.current = canPrint
  const [canCopy, setCanCopy] = useState(false)
  const canCopyRef = useRef(false)
  canCopyRef.current = canCopy
  const [hasSignatures, setHasSignatures] = useState(false)
  const [reloadToken, setReloadToken] = useState(0)

  const [editMode, setEditMode] = useState(false)
  const [currentTool, setCurrentTool] = useState<PdfEditTool>(null)
  const [selectedAnnotId, setSelectedAnnotId] = useState<string | null>(null)
  const [selectedPageImage, setSelectedPageImage] = useState<{
    pageIndex: number
    index: number
    rect: PdfPageImage
  } | null>(null)
  const [editFontFamily, setEditFontFamily] = useState(DEFAULT_OFFICE_FONT_FAMILY)
  const [editFontSize, setEditFontSize] = useState(14)
  const [editFontBold, setEditFontBold] = useState(false)
  const [editFontItalic, setEditFontItalic] = useState(false)
  const [editFontUnderline, setEditFontUnderline] = useState(false)
  const [editFontColor, setEditFontColor] = useState('#000000')
  const [systemFontFaces, setSystemFontFaces] = useState<SystemFontFace[]>(() => getCachedSystemFontFaces(language) ?? [])
  const [systemFontsLoaded, setSystemFontsLoaded] = useState(() => getCachedSystemFontFaces(language) !== null)
  const [canUndoEdit, setCanUndoEdit] = useState(false)
  const [canRedoEdit, setCanRedoEdit] = useState(false)
  const [organizerOpen, setOrganizerOpen] = useState(false)
  const [sidebarTab, setSidebarTab] = useState<PdfSidebarTab>('thumbnails')
  const [outlineItems, setOutlineItems] = useState<PdfOutlineItem[]>([])
  const [outlineLoading, setOutlineLoading] = useState(false)
  const [outlineVersion, setOutlineVersion] = useState(0)
  const [annotationsOpen, setAnnotationsOpen] = useState(false)
  const [markupColor, setMarkupColor] = useState<string>(PDF_MARKUP_COLORS[0])
  const [selectedOrganizerPages, setSelectedOrganizerPages] = useState<number[]>([])
  const [thumbnailVersion, setThumbnailVersion] = useState(0)
  const [thumbnailPageVersions, setThumbnailPageVersions] = useState<ReadonlyMap<number, number>>(() => new Map())
  const invalidateThumbnailPages = useCallback((pageIndices?: readonly number[]) => {
    if (!pageIndices || pageIndices.length === 0) {
      setThumbnailVersion((value) => value + 1)
      return
    }
    setThumbnailPageVersions((prev) => {
      const next = new Map(prev)
      for (const pageIndex of pageIndices) {
        next.set(pageIndex, (prev.get(pageIndex) ?? 0) + 1)
      }
      return next
    })
  }, [])
  const [, setPageLinksVersion] = useState(0)
  const [hoveredPageLink, setHoveredPageLink] = useState<{ pageIndex: number; linkIndex: number } | null>(null)
  const linkPointerDownRef = useRef<{ pageIndex: number; x: number; y: number } | null>(null)
  const [printProgress, setPrintProgress] = useState<PdfPrintProgress | null>(null)

  const [findOpen, setFindOpen] = useState(false)
  const [findQuery, setFindQuery] = useState('')
  const [findSearching, setFindSearching] = useState(false)
  const [findMatches, setFindMatches] = useState<PdfSearchMatch[]>([])
  const [findActiveIndex, setFindActiveIndex] = useState(-1)
  const [findTruncated, setFindTruncated] = useState(false)
  const [findHasSelectableText, setFindHasSelectableText] = useState(true)
  const [searchRevision, setSearchRevision] = useState(0)
  const [locateHighlight, setLocateHighlight] = useState<{
    pageIndex: number
    rects: PdfNormalizedRect[]
  } | null>(null)

  const rootRef = useRef<HTMLDivElement>(null)
  const scrollRef = useRef<HTMLDivElement>(null)
  const fileInputRef = useRef<HTMLInputElement>(null)
  const replaceImageInputRef = useRef<HTMLInputElement>(null)
  const mergePdfInputRef = useRef<HTMLInputElement>(null)
  const pendingMergeInsertAtRef = useRef<number | undefined>(undefined)
  const pendingReplaceTargetRef = useRef<
    | { kind: 'page-image'; pageIndex: number; rect: PdfPageImage }
    | { kind: 'annotation'; annotation: PdfUiImageAnnotation }
    | null
  >(null)
  const structureEditedRef = useRef(false)
  const focusPageInputRef = useRef<(() => void) | null>(null)
  const previousFocusRef = useRef<HTMLElement | null>(null)
  const findInputRef = useRef<HTMLInputElement>(null)
  const findOpenRef = useRef(false)
  const findEpochRef = useRef(0)
  const lastSearchQueryKeyRef = useRef<string | null>(null)
  const pageBandsRef = useRef<PdfLayoutPageBand[]>([])
  const printControllerRef = useRef<PdfPrintController | null>(null)
  const clientRef = useRef<MuPdfWorkerClient | null>(null)
  const deferredUserEditTrackerRef = useRef<DeferredPdfUserEditTracker | null>(null)
  if (deferredUserEditTrackerRef.current === null) {
    deferredUserEditTrackerRef.current = createDeferredPdfUserEditTracker()
  }

  const renderEpochRef = useRef(0)
  // F8: live render targets (stale closure avoided), in-flight requests
  // (de-duped across effect re-runs) and per-page request sequences (stale
  // responses dropped).
  const renderTargetsRef = useRef<Set<number>>(new Set())
  const latestRenderTargetsRef = useRef<number[]>([])
  const inFlightRendersRef = useRef<
    Map<number, { width: number; rotation: PdfRotation; sequence: number; priority?: 'high' | 'low' }>
  >(new Map())
  const renderSequenceRef = useRef<Map<number, number>>(new Map())
  // Previous render inputs, used to tell a real config change (which must
  // invalidate in-flight renders via a new epoch) from a forced-page tick
  // (which must not kill unrelated in-flight renders) (F8).
  const prevRenderConfigRef = useRef<{
    client?: MuPdfWorkerClient | null
    devicePixelRatio?: number
    displayWidth: number
    rotation: PdfRotation
    pagesLength: number
    targetsKey: string
  }>({
    client: null,
    devicePixelRatio: 0,
    displayWidth: 0,
    rotation: 0 as PdfRotation,
    pagesLength: 0,
    targetsKey: '',
  })
  const renderedPagesRef = useRef(new Map<number, RenderedPage>())
  // 正文替换后这些页需要无视缓存强制重绘（redaction 已改变页面内容）
  const forcedRerenderRef = useRef(new Set<number>())
  const previewUrlsRef = useRef(new Map<string, string>())
  const previewRectDimsRef = useRef(new Map<string, string>())
  const inFlightStampPreviewsRef = useRef(new Map<string, StampPreviewInFlightToken>())
  const stampPreviewVersionRef = useRef(new Map<string, number>())
  const previewEpochRef = useRef(0)
  const mountedPagesRef = useRef<Set<number>>(new Set([0, 1, 2]))
  const pagesRef = useRef<PdfPageInfo[]>([])
  const annotationsRef = useRef<PdfUiAnnotation[]>([])
  const baselineRef = useRef<FileStatInfo | null>(null)
  const dirtyRef = useRef(false)
  const pendingConflictReloadRef = useRef<PendingConflictReload | null>(null)
  const queuedEditsRef = useRef(0)
  const editEpochRef = useRef(0)

  const [workerWarning, setWorkerWarning] = useState<PdfWorkerWarning>(null)
  const previousGeometryRef = useRef<{
    displayWidth: number
    layout: PdfPageLayout
    rotation: PdfRotation
    pages: PdfPageInfo[]
    pageBands: PdfLayoutPageBand[]
  } | null>(null)
  const lastScrollViewportRef = useRef({
    scrollTop: 0,
    scrollLeft: 0,
    clientHeight: 0,
    clientWidth: 0,
  })
  const pendingJumpAnchorRef = useRef<PdfScrollAnchor | null>(null)
  const anchoredPageRef = useRef<PdfAnchoredPageLock | null>(null)
  const justRestoredScrollRef = useRef(false)
  const scrollRestoredInCommitRef = useRef(false)
  const pendingReloadViewRef = useRef<{
    filePath: string
    snapshot: PdfViewStateSnapshot
  } | null>(null)
  const scrollPosRef = useRef({ top: 0, left: 0 })
  const pendingScrollRestoreRef = useRef<{
    filePath: string
    scrollTop: number
    scrollLeft: number
  } | null>(null)
  const currentPageRef = useRef(1)
  const rotationRef = useRef<PdfRotation>(0)
  const organizerOpenRef = useRef(organizerOpen)
  organizerOpenRef.current = organizerOpen
  const mutationQueueRef = useRef<Promise<void>>(Promise.resolve())
  const dragStateRef = useRef<DragState | null>(null)
  // Detach for any in-flight annotation drag so a mid-drag unmount (tab switch)
  // or a pointercancel does not leak document-level pointermove/up listeners.
  const dragDetachRef = useRef<(() => void) | null>(null)
  const editStyleRef = useRef({ bold: false, italic: false, underline: false })
  const editModeRef = useRef(editMode)
  const canUndoEditRef = useRef(canUndoEdit)
  const canRedoEditRef = useRef(canRedoEdit)
  const currentToolRef = useRef(currentTool)
  const selectedAnnotIdRef = useRef<string | null>(null)
  const selectedPageImageRef = useRef<{ pageIndex: number; index: number; rect: PdfPageImage } | null>(null)
  // 文本工具在页面上新建的文本框：等 worker 在页面对应位置生成注释、元素挂载后立即进入编辑
  const pendingTextEditRef = useRef<Set<string>>(new Set())
  const pendingBodyClickPosRef = useRef<Map<string, { x: number; y: number }>>(new Map())
  const pendingBodyFitRef = useRef<Map<string, { expectedLines: number; passes: number }>>(new Map())
  // 刚创建、用户尚未输入任何内容的文本框（blur/退出编辑时为空或仍是占位符则自动删除）
  const freshTextAnnotationsRef = useRef<Set<string>>(new Set())
  // 页面对应的 MuPDF 结构化文字层（懒加载，按可见页缓存）
  const textLayersRef = useRef(new Map<number, PdfTextLayer>())
  const textLayerRequestSeqRef = useRef(new Map<number, number>())
  const structureVersionRef = useRef(0)
  const pageLinksRef = useRef(new Map<number, PdfPageLink[]>())
  const outlineLoadedRef = useRef(false)
  const [textLayerVersion, setTextLayerVersion] = useState(0)
  const [structureVersion, setStructureVersion] = useState(0)
  // “点原文直接改”的本地草稿（未提交的 WAE FreeText 占位，失焦才落盘到 worker）
  const bodyDraftsRef = useRef(new Map<string, BodyDraft>())
  // 正文被涂改的页：撤销/重做后这些页的位图与文字层都要重新拉取
  const bodyEditedPagesRef = useRef(new Set<number>())
  // 正在排队的拖拽/缩放几何变更：防止先前的异步 worker 回包把后一次拖拽拉回旧尺寸
  const pendingGeometryRef = useRef(new Map<string, { token: number; rect: PdfNormalizedRect }>())
  const pendingGeometrySeqRef = useRef(0)
  const annotationSidebarRef = useRef<PdfAnnotationSidebarHandle | null>(null)

  const setSelectedAnnotationId = useCallback((annotationId: string | null) => {
    selectedAnnotIdRef.current = annotationId
    setSelectedAnnotId(annotationId)
    if (annotationId) {
      selectedPageImageRef.current = null
      setSelectedPageImage(null)
    }
  }, [])

  const selectPageImage = useCallback((target: { pageIndex: number; index: number; rect: PdfPageImage } | null) => {
    selectedPageImageRef.current = target
    setSelectedPageImage(target)
    if (target) {
      selectedAnnotIdRef.current = null
      setSelectedAnnotId(null)
    }
  }, [])

  const hasUncommittedText = useCallback(() => {
    for (const [draftId, draft] of bodyDraftsRef.current) {
      const current = annotationsRef.current.find(
        (item): item is PdfTextAnnotationRecord => item.id === draftId && item.type === 'text',
      ) ?? draft.annotation
      const el = rootRef.current?.querySelector<HTMLElement>(`[data-annot-id="${draftId}"] .pdf-annot-text`)
      if (el && el.isContentEditable) {
        const extracted = extractEditedLineSpans(el, current.color, current.font.weight >= 700, current.font.style !== 'normal')
        const raw = extracted.text.replace(/\n+$/, '')
        if (isBodyDraftModified(draft, current, raw, extracted.lineSpans)) return true
      } else if (isBodyDraftModified(draft, current, current.text, current.lineSpans)) {
        return true
      }
    }
    const element = rootRef.current?.querySelector<HTMLElement>('.pdf-annot-text[contenteditable="true"]')
    const id = element?.closest('[data-annot-id]')?.getAttribute('data-annot-id')
    if (!element || !id || bodyDraftsRef.current.has(id)) return false
    const original = annotationsRef.current.find((item) => item.id === id)
    return original?.type === 'text' && element.innerText.replace(/\r\n?/g, '\n').replace(/\n+$/, '') !== original.text
  }, [])
  const hasPendingCommentDraft = useCallback(
    () => annotationSidebarRef.current?.hasPendingCommentDraft() ?? false,
    [],
  )
  const flushCommentDraft = useCallback(() => {
    annotationSidebarRef.current?.flushCommentDraft()
  }, [])
  const hasLocalEdits = useCallback(() => dirtyRef.current || queuedEditsRef.current > 0
    || Boolean(clientRef.current?.hasUnsettledEdits) || hasUncommittedText()
    || hasPendingCommentDraft(), [hasPendingCommentDraft, hasUncommittedText])
  useEffect(() => registerDocumentDirtyProbe(filePath, hasLocalEdits), [filePath, hasLocalEdits])

  pagesRef.current = pages
  currentPageRef.current = currentPage
  rotationRef.current = rotation
  editModeRef.current = editMode
  canUndoEditRef.current = canUndoEdit
  canRedoEditRef.current = canRedoEdit
  currentToolRef.current = currentTool
  findOpenRef.current = findOpen

  const eligibleFontFaces = useMemo(
    () => [...PDF_BASE_FONTS, ...systemFontFaces.filter(isPdfEmbeddableFont)],
    [systemFontFaces],
  )
  const { selectFontFace, withWorkerTextFonts, withWorkerBatchTextFonts } = usePdfWorkerFonts(eligibleFontFaces)

  const syncTextEditState = useCallback((record: PdfTextAnnotationRecord) => {
    const bold = record.font.weight >= 700
    const italic = record.font.style !== 'normal'
    editStyleRef.current = { bold, italic, underline: record.underline }
    setEditFontFamily(record.font.familyName)
    setEditFontSize(record.fontSize)
    setEditFontBold(bold)
    setEditFontItalic(italic)
    setEditFontUnderline(record.underline)
    setEditFontColor(record.color)
  }, [])

  const clearRenderedPages = useCallback(() => {
    renderEpochRef.current += 1
    inFlightRendersRef.current.clear()
    prevRenderConfigRef.current = {
      client: null,
      devicePixelRatio: 0,
      displayWidth: 0,
      rotation: 0,
      pagesLength: 0,
      targetsKey: '',
    }
    for (const rendered of renderedPagesRef.current.values()) releaseRenderedPage(rendered)
    renderedPagesRef.current.clear()
    setRenderRevision((value) => value + 1)
  }, [])

  const clearPreviewUrls = useCallback(() => {
    previewEpochRef.current += 1
    inFlightStampPreviewsRef.current.clear()
    previewRectDimsRef.current.clear()
    stampPreviewVersionRef.current.clear()
    for (const url of previewUrlsRef.current.values()) scheduleBlobUrlRevoke(url)
    previewUrlsRef.current.clear()
  }, [])

  const installAnnotations = useCallback((records: PdfAnnotationRecord[]) => {
    const { nextUrls, nextDims } = reconcileInstalledStampPreviews({
      records,
      mountedPages: mountedPagesRef.current,
      previousUrls: previewUrlsRef.current,
      previousDims: previewRectDimsRef.current,
      versions: stampPreviewVersionRef.current,
      inFlight: inFlightStampPreviewsRef.current,
      maxEntries: MAX_STAMP_PREVIEW_URLS,
    })
    const nextRecords: PdfUiAnnotation[] = records.map((record) => {
      if (record.type !== 'image') return record
      return {
        id: record.id,
        type: record.type,
        pageIndex: record.pageIndex,
        rect: record.rect,
        mimeType: record.mimeType,
      }
    })
    previewUrlsRef.current = nextUrls
    previewRectDimsRef.current = nextDims
    // 未提交的“原文就地编辑”草稿仍在本地：mutation 回包里没有它，需保留以免闪烁丢失
    if (bodyDraftsRef.current.size > 0) {
      for (const draft of bodyDraftsRef.current.values()) {
        if (!nextRecords.some((record) => record.id === draft.annotation.id)) {
          nextRecords.push(draft.annotation)
        }
      }
    }
    const activeDrag = dragStateRef.current
    const patchedRecords = (activeDrag || pendingGeometryRef.current.size > 0)
      ? nextRecords.map((record) => {
        if (activeDrag && record.id === activeDrag.annotationId) {
          if (activeDrag.resizeCorner && activeDrag.latestCanonicalRect) {
            return { ...record, rect: activeDrag.latestCanonicalRect }
          }
          return { ...record, rect: activeDrag.originalCanonicalRect }
        }
        const pending = pendingGeometryRef.current.get(record.id)
        if (pending) return { ...record, rect: pending.rect }
        return record
      })
      : nextRecords
    annotationsRef.current = patchedRecords
    setAnnotations(patchedRecords)
    const selected = selectedAnnotIdRef.current
    if (selected && !patchedRecords.some((record) => record.id === selected)) {
      setSelectedAnnotationId(null)
    }
  }, [setSelectedAnnotationId])

  const setDirty = useCallback((dirty: boolean) => {
    if (dirtyRef.current === dirty) return
    dirtyRef.current = dirty
    if (onDirtyChange) onDirtyChange(dirty)
    else if (dirty) onDirty?.()
    else onSaveSuccess()
  }, [onDirty, onDirtyChange, onSaveSuccess])

  const applyMutationResult = useCallback((result: PdfMutationResult) => {
    if (result.pages) {
      pagesRef.current = result.pages
      setPages(result.pages)
      if (result.pages.length > 0 && currentPageRef.current > result.pages.length) {
        currentPageRef.current = result.pages.length
        setCurrentPage(result.pages.length)
      }
      setSelectedOrganizerPages((prev) => prev.filter((index) => index >= 0 && index < result.pages!.length))
    }
    installAnnotations(result.annotations)
    canUndoEditRef.current = result.canUndo
    canRedoEditRef.current = result.canRedo
    setCanUndoEdit(result.canUndo)
    setCanRedoEdit(result.canRedo)
    setDirty(result.dirty)
  }, [installAnnotations, setDirty])

  const showOperationError = useCallback((operation: string, cause: unknown) => {
    console.error(`[PdfViewer] ${operation}:`, cause)
    void alertDialog(errorMessage(cause))
  }, [])

  useEffect(() => {
    const cached = getCachedSystemFontFaces(language)
    if (cached) {
      setSystemFontFaces(cached)
      setSystemFontsLoaded(true)
      return
    }
    // Avoid blocking cold browse-only PDF opens with system font enumeration:
    // load immediately once edit mode is opened, or defer to idle post-load.
    if (!editMode && loading) return
    let cancelled = false
    let idleId: number | undefined
    let timerId: number | undefined
    const fetchFonts = () => {
      void loadSystemFontFaces(language)
        .then((faces) => {
          if (!cancelled) {
            setSystemFontFaces(faces)
            setSystemFontsLoaded(true)
          }
        })
        .catch(cause => {
          if (!cancelled) {
            console.warn('[PdfViewer] System font catalogue unavailable:', cause)
            setSystemFontsLoaded(true)
          }
        })
    }
    if (editMode) {
      fetchFonts()
    } else if (typeof window.requestIdleCallback === 'function') {
      idleId = window.requestIdleCallback(fetchFonts, { timeout: 1500 })
    } else {
      timerId = window.setTimeout(fetchFonts, 1200)
    }
    return () => {
      cancelled = true
      if (idleId !== undefined && typeof window.cancelIdleCallback === 'function') {
        window.cancelIdleCallback(idleId)
      }
      if (timerId !== undefined) window.clearTimeout(timerId)
    }
  }, [editMode, language, loading])

  useEffect(() => {
    if (!systemFontsLoaded) return
    const currentFamily = normalizeSystemFontFamilyName(editFontFamily)
    if (eligibleFontFaces.some((face) => normalizeSystemFontFamilyName(face.familyName) === currentFamily)) return
    const preferred = eligibleFontFaces.find(
      (face) => normalizeSystemFontFamilyName(face.familyName) === normalizeSystemFontFamilyName(DEFAULT_OFFICE_FONT_FAMILY),
    ) ?? eligibleFontFaces[0]
    setEditFontFamily(preferred.familyName)
  }, [editFontFamily, eligibleFontFaces, systemFontsLoaded])

  const upsertTextLayerWithLru = useCallback((pageIndex: number, layer: PdfTextLayer) => {
    const protectedPages = new Set(renderTargetsRef.current)
    const span = pinnedSelectionSpanRef.current
    if (span) {
      for (let i = span.minPage; i <= span.maxPage; i += 1) protectedPages.add(i)
    }
    upsertPdfTextLayerLru(textLayersRef.current, pageIndex, layer, protectedPages, MAX_TEXT_LAYERS)
  }, [])

  const invalidateAndRefreshTextLayer = useCallback((
    client: MuPdfWorkerClient,
    pageIndex: number,
    priority?: 'high' | 'low',
  ) => {
    void invalidateAndRefreshPdfTextLayer(
      {
        getActiveClient: () => clientRef.current,
        getPageCount: () => pagesRef.current.length,
        getRenderTargets: () => renderTargetsRef.current,
        textLayers: textLayersRef.current,
        requestSeqByPage: textLayerRequestSeqRef.current,
        getStructureVersion: () => structureVersionRef.current,
        bumpStructureVersion: () => {
          structureVersionRef.current += 1
          return structureVersionRef.current
        },
        upsertTextLayer: upsertTextLayerWithLru,
        onTextLayerUpdated: () => setTextLayerVersion((value) => value + 1),
        onError: (failedPageIndex, cause) => {
          console.error('[PdfViewer] text layer reload failed:', failedPageIndex + 1, cause)
        },
      },
      client,
      pageIndex,
      priority,
    )
  }, [upsertTextLayerWithLru])

  const invalidatePagesAfterStructureChange = useCallback((client: MuPdfWorkerClient) => {
    clearRenderedPages()
    clearPreviewUrls()
    selectPageImage(null)
    const nextStructureVersion = invalidateTextLayersForStructureChange(
      {
        textLayers: textLayersRef.current,
        requestSeqByPage: textLayerRequestSeqRef.current,
        bumpStructureVersion: () => {
          structureVersionRef.current += 1
          return structureVersionRef.current
        },
      },
      client,
    )
    pageLinksRef.current.clear()
    outlineLoadedRef.current = false
    setOutlineItems([])
    setOutlineVersion((value) => value + 1)
    setTextLayerVersion((value) => value + 1)
    setPageLinksVersion((value) => value + 1)
    setStructureVersion(nextStructureVersion)
    setThumbnailVersion((value) => value + 1)
    setPreviewRevision((value) => value + 1)
    setRenderDispatchTick((value) => value + 1)
    setSearchRevision((value) => value + 1)
  }, [clearPreviewUrls, clearRenderedPages, selectPageImage])

  /** 撤销/重做/延迟提交可能恢复或涂除正文、或改变页面结构/旋转/图片批注：失效相关页并按可见窗口重拉位图、文字层与 Stamp 预览。 */
  const refreshPagesAfterHistory = useCallback((client: MuPdfWorkerClient) => {
    clearPreviewUrls()
    setPreviewRevision((value) => value + 1)
    setThumbnailVersion((value) => value + 1)
    if (structureEditedRef.current) {
      invalidatePagesAfterStructureChange(client)
      return
    }
    setSearchRevision((value) => value + 1)
    if (bodyEditedPagesRef.current.size === 0) return
    for (const pageIndex of bodyEditedPagesRef.current) {
      forcedRerenderRef.current.add(pageIndex)
      invalidateAndRefreshTextLayer(client, pageIndex)
    }
    setRenderDispatchTick((value) => value + 1)
  }, [clearPreviewUrls, invalidateAndRefreshTextLayer, invalidatePagesAfterStructureChange])

  const handleGoToPage = useCallback(({
    pageNumber,
    previousPage,
    fitMode: activeFitMode,
    targetScrollTop,
    normalizedY,
  }: PdfGoToPageEvent) => {
    anchoredPageRef.current = { pageNumber, scrollTop: targetScrollTop }
    const scroller = scrollRef.current
    if (scroller) {
      lastScrollViewportRef.current = {
        scrollTop: targetScrollTop,
        scrollLeft: scroller.scrollLeft,
        clientHeight: scroller.clientHeight,
        clientWidth: scroller.clientWidth,
      }
    }
    if (activeFitMode === 'page' && pageNumber !== previousPage) {
      pendingJumpAnchorRef.current = {
        pageIndex: pageNumber - 1,
        offsetRatio: typeof normalizedY === 'number' && Number.isFinite(normalizedY) ? normalizedY : 0,
        align: 'top',
      }
    } else {
      pendingJumpAnchorRef.current = null
    }
  }, [])

  const {
    layout,
    setLayoutMode,
    fitMode,
    displayWidth,
    displayPercent,
    viewportHeight,
    toggleFit,
    zoomInPdf,
    zoomOutPdf,
    zoomResetPdf,
    goToPage,
    restoreViewport,
    getViewportSnapshot,
  } = usePdfViewport({
    scrollRef,
    pages,
    currentPage,
    currentPageRef,
    setCurrentPage,
    rotation,
    initialViewport: pdfViewStateCache.peek(filePath),
    onGoToPage: handleGoToPage,
  })

  useEffect(() => {
    const scroller = scrollRef.current
    if (!scroller) return
    const onScroll = () => {
      scrollPosRef.current = { top: scroller.scrollTop, left: scroller.scrollLeft }
      lastScrollViewportRef.current = {
        scrollTop: scroller.scrollTop,
        scrollLeft: scroller.scrollLeft,
        clientHeight: scroller.clientHeight,
        clientWidth: scroller.clientWidth,
      }
    }
    scroller.addEventListener('scroll', onScroll, { passive: true })
    return () => scroller.removeEventListener('scroll', onScroll)
  }, [])

  useLayoutEffect(() => () => {
    const scroller = scrollRef.current
    if (scroller) {
      scrollPosRef.current = { top: scroller.scrollTop, left: scroller.scrollLeft }
    }
  }, [])

  useLayoutEffect(() => {
    const pending = pendingScrollRestoreRef.current
    const scroller = scrollRef.current
    if (!pending || !scroller || loading || pages.length === 0) return
    if (!isSamePath(pending.filePath, filePath)) {
      pendingScrollRestoreRef.current = null
      return
    }
    pendingScrollRestoreRef.current = null
    justRestoredScrollRef.current = true
    pendingJumpAnchorRef.current = null
    anchoredPageRef.current = null
    scrollRestoredInCommitRef.current = true
    scroller.scrollTop = pending.scrollTop
    scroller.scrollLeft = pending.scrollLeft
    scrollPosRef.current = { top: pending.scrollTop, left: pending.scrollLeft }
    lastScrollViewportRef.current = {
      scrollTop: scroller.scrollTop,
      scrollLeft: scroller.scrollLeft,
      clientHeight: scroller.clientHeight,
      clientWidth: scroller.clientWidth,
    }
    if (scroller.scrollTop === pending.scrollTop && scroller.scrollLeft === pending.scrollLeft) return
    const frame = requestAnimationFrame(() => {
      if (scrollRef.current === scroller) {
        scroller.scrollTop = pending.scrollTop
        scroller.scrollLeft = pending.scrollLeft
        scrollPosRef.current = { top: scroller.scrollTop, left: scroller.scrollLeft }
      }
    })
    return () => cancelAnimationFrame(frame)
  }, [filePath, loading, pages.length])

  usePdfDocumentSession(filePath, reloadToken, clientRef, {
    language, hasEdits: hasLocalEdits, warning: setWorkerWarning,
    reconcile(result, type: PdfWorkerRequest['type']) {
      applyMutationResult(result)
      const client = clientRef.current
      if (!client) return
      if (
        type === 'rotatePages'
        || type === 'insertBlankPage'
        || type === 'deletePages'
        || type === 'reorderPages'
        || type === 'mergePdf'
      ) {
        invalidatePagesAfterStructureChange(client)
        return
      }
      if (
        type === 'replaceBodyText'
        || type === 'batchReplaceText'
        || type === 'deletePageImage'
        || type === 'replacePageImage'
        || type === 'undo'
        || type === 'redo'
      ) {
        refreshPagesAfterHistory(client)
      }
    },
    retry: () => setReloadToken(value => value + 1),
    failed: (message, code) => {
      rejectPendingConflictReload(
        pendingConflictReloadRef,
        filePath,
        new MuPdfClientError(code ?? 'reload-failed', message),
      )
      setLoading(false)
      setError(message)
      setErrorCode(code ?? null)
    },
    saveView(targetFilePath) {
      if (!targetFilePath || pagesRef.current.length === 0) return
      const scroller = scrollRef.current
      const { zoom, layout: currentLayout, fitMode: currentFitMode } = getViewportSnapshot()
      pdfViewStateCache.set(targetFilePath, {
        currentPage: currentPageRef.current,
        scrollTop: scroller ? scroller.scrollTop : scrollPosRef.current.top,
        scrollLeft: scroller ? scroller.scrollLeft : scrollPosRef.current.left,
        rotation: rotationRef.current,
        layout: currentLayout,
        fitMode: currentFitMode,
        zoom,
        organizerOpen: organizerOpenRef.current,
      })
    },
    reset(nextFilePath) {
      deferredUserEditTrackerRef.current?.reset()
      dragDetachRef.current?.()
      dragDetachRef.current = null
      pendingTextEditRef.current.clear()
      pendingBodyFitRef.current.clear()
      pendingBodyClickPosRef.current.clear()
      freshTextAnnotationsRef.current.clear()
      bodyDraftsRef.current.clear()
      pendingGeometryRef.current.clear()
      selectPageImage(null)
      pendingReplaceTargetRef.current = null
      pendingMergeInsertAtRef.current = undefined
      structureEditedRef.current = false
      setOrganizerOpen(false)
      organizerOpenRef.current = false
      setSidebarTab('thumbnails')
      setAnnotationsOpen(false)
      setSelectedOrganizerPages([])
      setThumbnailPageVersions(new Map())
      setThumbnailVersion((value) => value + 1)
      forcedRerenderRef.current.clear()
      bodyEditedPagesRef.current.clear()
      textLayersRef.current.clear()
      textLayerRequestSeqRef.current.clear()
      structureVersionRef.current += 1
      pageLinksRef.current.clear()
      outlineLoadedRef.current = false
      setOutlineItems([])
      setOutlineLoading(false)
      setOutlineVersion((value) => value + 1)
      setTextLayerVersion((value) => value + 1)
      setPageLinksVersion((value) => value + 1)
      mutationQueueRef.current = Promise.resolve()
      baselineRef.current = null
      if (pendingConflictReloadRef.current?.filePath !== filePath) {
        cancelPendingConflictReload(pendingConflictReloadRef, {
          preserveFilePath: filePath,
          reason: 'Conflict reload cancelled due to file switch',
        })
        dirtyRef.current = false
      }
      queuedEditsRef.current = 0
      editEpochRef.current++
      previousGeometryRef.current = null
      pendingJumpAnchorRef.current = null
      anchoredPageRef.current = null
      justRestoredScrollRef.current = false
      scrollRestoredInCommitRef.current = false
      pendingScrollRestoreRef.current = null
      scrollPosRef.current = { top: 0, left: 0 }
      lastScrollViewportRef.current = { scrollTop: 0, scrollLeft: 0, clientHeight: 0, clientWidth: 0 }
      setWorkerWarning(null)
      clearRenderedPages()
      clearPreviewUrls()
      pagesRef.current = []
      setPages([])
      setAnnotations([])
      annotationsRef.current = []
      setVisiblePages([])
      setRenderTargets([])
      setLoading(true)
      setError(null)
      setErrorCode(null)
      setCanAnnotate(false)
      canAnnotateRef.current = false
      setCanEdit(false)
      canEditRef.current = false
      setCanAssemble(false)
      setCanPrint(false)
      canPrintRef.current = false
      setCanCopy(false)
      canCopyRef.current = false
      setHasSignatures(false)
      canUndoEditRef.current = false
      canRedoEditRef.current = false
      setCanUndoEdit(false)
      setCanRedoEdit(false)
      setEditMode(false)
      setCurrentTool(null)
      setSelectedAnnotationId(null)
      setEditFontFamily(DEFAULT_OFFICE_FONT_FAMILY)
      setEditFontSize(14)
      setEditFontBold(false)
      setEditFontItalic(false)
      setEditFontUnderline(false)
      setEditFontColor('#000000')
      editStyleRef.current = { bold: false, italic: false, underline: false }
      const pendingReload = pendingReloadViewRef.current
      const cachedViewport = (pendingReload && isSamePath(pendingReload.filePath, nextFilePath))
        ? pendingReload.snapshot
        : pdfViewStateCache.get(nextFilePath)
      restoreViewport(cachedViewport)
      setRotation(0)
      rotationRef.current = 0
      setCurrentPage(1)
      currentPageRef.current = 1
      findEpochRef.current += 1
      lastSearchQueryKeyRef.current = null
      setFindOpen(false)
      findOpenRef.current = false
      setFindQuery('')
      setFindSearching(false)
      setFindMatches([])
      setFindActiveIndex(-1)
      setFindTruncated(false)
      setFindHasSelectableText(true)
    },
    release() {
      deferredUserEditTrackerRef.current?.reset()
      clearRenderedPages()
      clearPreviewUrls()
    },
    ready(result, stat) {
      pagesRef.current = result.pages
      setPages(result.pages)
      installAnnotations(result.annotations)
      setCanAnnotate(result.canAnnotate)
      canAnnotateRef.current = result.canAnnotate
      setCanEdit(result.canEdit)
      canEditRef.current = result.canEdit
      setCanAssemble(result.canAssemble)
      setCanPrint(result.canPrint)
      canPrintRef.current = result.canPrint
      setCanCopy(result.canCopy)
      canCopyRef.current = result.canCopy
      setHasSignatures(result.hasSignatures)
      canUndoEditRef.current = result.canUndo
      canRedoEditRef.current = result.canRedo
      setCanUndoEdit(result.canUndo)
      setCanRedoEdit(result.canRedo)
      const pendingReload = pendingReloadViewRef.current
      pendingReloadViewRef.current = null
      const savedView = (pendingReload && isSamePath(pendingReload.filePath, filePath))
        ? pendingReload.snapshot
        : pdfViewStateCache.get(filePath)
      if (savedView && result.pages.length > 0) {
        restoreViewport(savedView)
        const restored = computeRestoredPdfPageTargets(savedView.currentPage, result.pages.length)
        const restoredOrganizerOpen = Boolean(savedView.organizerOpen)
        setOrganizerOpen(restoredOrganizerOpen)
        organizerOpenRef.current = restoredOrganizerOpen
        setRotation(savedView.rotation)
        rotationRef.current = savedView.rotation
        setCurrentPage(restored.currentPage)
        currentPageRef.current = restored.currentPage
        setVisiblePages(restored.visiblePages)
        setRenderTargets(restored.renderTargets)
        scrollPosRef.current = { top: savedView.scrollTop, left: savedView.scrollLeft }
        pendingScrollRestoreRef.current = {
          filePath,
          scrollTop: savedView.scrollTop,
          scrollLeft: savedView.scrollLeft,
        }
      } else {
        setVisiblePages(result.pages.length > 0 ? [0] : [])
        setRenderTargets(result.pages.slice(0, 3).map((page) => page.index))
      }
      baselineRef.current = stat.exists ? stat : null
      setLoading(false)
      resolvePendingConflictReload(pendingConflictReloadRef, filePath, () => {
        dirtyRef.current = false
        onSaveSuccess()
      })
      onReady()
    },
  })

  // Cancel any in-flight annotation drag on unmount so document-level pointer
  // listeners are not left attached to a torn-down component.
  useEffect(() => () => {
    dragDetachRef.current?.()
    dragDetachRef.current = null
    cancelPendingConflictReload(pendingConflictReloadRef, {
      reason: 'Conflict reload cancelled because editor unmounted',
    })
  }, [])

  const pagesGeometryKey = useMemo(() => computePagesGeometryKey(pages), [pages])

  usePdfPageVisibility({
    scrollRef, pages, pagesGeometryKey, currentPageRef, setCurrentPage, setTextViewport, setVisiblePages, setRenderTargets, displayWidth,
    viewportHeight, layout, rotation, anchoredPageRef,
  })

  // F10: content-relative page bands (px) for text-layer line virtualization and
  // O(log N) zoom scroll anchoring (shared analytical geometry, no forced sync layout).
  const pageBands = useMemo(
    () => computePdfPageBands(pages, rotation, displayWidth, layout),
    [displayWidth, layout, pages, rotation],
  )
  pageBandsRef.current = pageBands

  // Extra px kept above/below the viewport when virtualizing text lines, so
  // fast scroll and drag-select do not empty the layer.
  const TEXT_LAYER_BUFFER = 800

  useEffect(() => {
    const media = window.matchMedia(`(resolution: ${devicePixelRatio}dppx)`)
    const handleChange = () => setDevicePixelRatio(window.devicePixelRatio || 1)
    media.addEventListener('change', handleChange)
    const unsubscribeScale = subscribeWindowScaleFactor((scaleFactor) => {
      setDevicePixelRatio(scaleFactor || window.devicePixelRatio || 1)
    })
    return () => {
      media.removeEventListener('change', handleChange)
      unsubscribeScale()
    }
  }, [devicePixelRatio])

  usePdfVisibleRenders({
    clientRef, pages, visiblePages, renderTargets, renderTargetsRef, prevRenderConfigRef, displayWidth, rotation,
    renderEpochRef, inFlightRendersRef, renderedPagesRef, setRenderRevision, devicePixelRatio,
    forcedRerenderRef, renderSequenceRef, renderDispatchTick
  })

  latestRenderTargetsRef.current = renderTargets

  useEffect(() => registerPdfViewerCacheEviction({
    filePath,
    clientRef,
    getVisiblePages: () => {
      if (visiblePagesRef.current.length > 0) return new Set(visiblePagesRef.current)
      if (pagesRef.current.length > 0) {
        const clamped = Math.min(Math.max(currentPageRef.current - 1, 0), pagesRef.current.length - 1)
        return new Set([clamped])
      }
      return new Set()
    },
    getIdleProtectedPages: () => {
      const protectedPages = new Set(renderTargetsRef.current)
      for (const pageIndex of visiblePagesRef.current) protectedPages.add(pageIndex)
      if (protectedPages.size === 0 && pagesRef.current.length > 0) {
        const clamped = Math.min(Math.max(currentPageRef.current - 1, 0), pagesRef.current.length - 1)
        protectedPages.add(clamped)
      }
      return protectedPages
    },
    getPinnedSelectionSpan: () => pinnedSelectionSpanRef.current,
    getAnnotations: () => annotationsRef.current,
    renderedPagesRef,
    inFlightRendersRef,
    textLayersRef,
    pageLinksRef,
    previewUrlsRef,
    previewRectDimsRef,
    onRenderedPagesChanged: () => setRenderRevision((value) => value + 1),
    onTextLayersChanged: () => setTextLayerVersion((value) => value + 1),
    onPageLinksChanged: () => setPageLinksVersion((value) => value + 1),
    onPreviewUrlsChanged: () => setPreviewRevision((value) => value + 1),
  }), [filePath])

  // Virtualize off-screen page canvas DOM nodes and bound Stamp preview Blob URLs
  // to a viewport-aware LRU cache; missing visible Stamp previews load lazily.
  const mountedPages = useMemo(() => {
    const mounted = computeMountedPdfPages(visiblePages, renderTargets, pages.length, 2, pinnedSelectionSpan)
    const activeDragPage = dragStateRef.current?.pageIndex
    if (activeDragPage !== undefined && activeDragPage >= 0 && activeDragPage < pages.length) {
      mounted.add(activeDragPage)
    }
    for (const draft of bodyDraftsRef.current.values()) {
      if (draft.annotation.pageIndex >= 0 && draft.annotation.pageIndex < pages.length) {
        mounted.add(draft.annotation.pageIndex)
      }
    }
    if (selectedAnnotId) {
      const selected = annotationsRef.current.find((record) => record.id === selectedAnnotId)
      if (selected && selected.pageIndex >= 0 && selected.pageIndex < pages.length) {
        mounted.add(selected.pageIndex)
      }
    }
    return mounted
  }, [pages.length, pinnedSelectionSpan, renderTargets, selectedAnnotId, visiblePages])
  mountedPagesRef.current = mountedPages

  useEffect(() => {
    const client = clientRef.current
    if (!client || pages.length === 0) return
    const cache = previewUrlsRef.current
    const protectedIds = new Set<string>()
    const missingVisibleStamps: Array<{
      stamp: PdfUiImageAnnotation
      requestVersion: number
      requestDimsKey: string
    }> = []
    for (const record of annotations) {
      if (record.type !== 'image' || !mountedPages.has(record.pageIndex)) continue
      protectedIds.add(record.id)
      if (cache.has(record.id)) {
        touchStampPreviewLru(cache, record.id)
      } else {
        const requestDimsKey = stampRectDimsKey(record.rect)
        const requestVersion = stampPreviewVersionRef.current.get(record.id) ?? 0
        const inFlightToken = inFlightStampPreviewsRef.current.get(record.id)
        if (
          !inFlightToken
          || inFlightToken.version !== requestVersion
          || inFlightToken.dimsKey !== requestDimsKey
        ) {
          missingVisibleStamps.push({ stamp: record, requestVersion, requestDimsKey })
        }
      }
    }
    evictStampPreviewLru(cache, protectedIds, MAX_STAMP_PREVIEW_URLS)
    for (const id of [...previewRectDimsRef.current.keys()]) {
      if (!cache.has(id)) previewRectDimsRef.current.delete(id)
    }
    for (const { stamp, requestVersion, requestDimsKey } of missingVisibleStamps) {
      const requestEpoch = previewEpochRef.current
      const requestToken: StampPreviewInFlightToken = {
        epoch: requestEpoch,
        version: requestVersion,
        dimsKey: requestDimsKey,
      }
      inFlightStampPreviewsRef.current.set(stamp.id, requestToken)
      let retryForUpdatedDims = false
      void client.renderStampPreview(stamp.id, stamp.pageIndex)
        .then((result) => {
          const liveStamp = annotationsRef.current.find(
            (item): item is PdfUiImageAnnotation => item.type === 'image' && item.id === stamp.id,
          )
          if (!canCommitStampPreview({
            activeClient: clientRef.current,
            requestClient: client,
            currentEpoch: previewEpochRef.current,
            requestEpoch,
            versions: stampPreviewVersionRef.current,
            stampId: stamp.id,
            requestVersion,
            requestDimsKey,
            liveStamp,
          })) {
            if (
              clientRef.current === client
              && previewEpochRef.current === requestEpoch
              && liveStamp
              && stampRectDimsKey(liveStamp.rect) !== requestDimsKey
              && !previewUrlsRef.current.has(stamp.id)
            ) {
              retryForUpdatedDims = true
            }
            return
          }
          const url = URL.createObjectURL(new Blob([result.previewPng], { type: 'image/png' }))
          const liveProtected = new Set<string>()
          const liveMounted = mountedPagesRef.current
          for (const item of annotationsRef.current) {
            if (item.type === 'image' && liveMounted.has(item.pageIndex)) {
              liveProtected.add(item.id)
            }
          }
          setStampPreviewLru(previewUrlsRef.current, stamp.id, url, liveProtected, MAX_STAMP_PREVIEW_URLS)
          previewRectDimsRef.current.set(stamp.id, requestDimsKey)
          for (const id of [...previewRectDimsRef.current.keys()]) {
            if (!previewUrlsRef.current.has(id)) previewRectDimsRef.current.delete(id)
          }
          setPreviewRevision((value) => value + 1)
        })
        .catch((cause) => {
          if (
            cause instanceof MuPdfClientError
            && (cause.code === 'stale-document'
              || cause.code === 'pdf-worker-closed'
              || cause.code === 'annotation-not-found')
          ) {
            return
          }
          if (clientRef.current === client) {
            console.error('[PdfViewer] stamp preview failed:', stamp.id, cause)
          }
        })
        .finally(() => {
          if (inFlightStampPreviewsRef.current.get(stamp.id) === requestToken) {
            inFlightStampPreviewsRef.current.delete(stamp.id)
            if (retryForUpdatedDims) {
              setPreviewRevision((value) => value + 1)
            }
          }
        })
    }
  }, [annotations, mountedPages, pages.length, previewRevision])

  // 可见页的结构化文字层懒加载（保留 20 页 LRU 缓存，优先加载可见页、延迟预取邻页）
  useEffect(() => {
    const client = clientRef.current
    if (!client || pages.length === 0) return
    let cancelled = false
    const targets = new Set(renderTargets)
    const visibleSet = new Set(visiblePages.length > 0 ? visiblePages : renderTargets.slice(0, 2))
    const cached = textLayersRef.current
    const requestedPages = new Set<number>()
    let changed = false
    // Touch active targets as MRU and evict only beyond the 20-page LRU budget.
    for (const pageIndex of renderTargets) {
      const hit = cached.get(pageIndex)
      if (hit) {
        cached.delete(pageIndex)
        cached.set(pageIndex, hit)
      }
    }
    if (cached.size > MAX_TEXT_LAYERS) {
      for (const pageIndex of [...cached.keys()]) {
        if (cached.size <= MAX_TEXT_LAYERS) break
        if (targets.has(pageIndex) || isPageInPinnedSpan(pageIndex, pinnedSelectionSpanRef.current)) continue
        cached.delete(pageIndex)
        changed = true
      }
    }
    const effectStructureVersion = structureVersionRef.current
    const requestLayer = (pageIndex: number, priority: 'high' | 'low') => {
      if (cached.has(pageIndex)) return
      requestedPages.add(pageIndex)
      const requestSeq = textLayerRequestSeqRef.current.get(pageIndex) ?? 0
      void client.loadTextLayer(pageIndex, priority)
        .then((layer) => {
          if (
            cancelled
            || !canCommitTextLayerResponse(
              {
                getActiveClient: () => clientRef.current,
                getPageCount: () => pagesRef.current.length,
                getRenderTargets: () => renderTargetsRef.current,
                requestSeqByPage: textLayerRequestSeqRef.current,
                getStructureVersion: () => structureVersionRef.current,
              },
              {
                client,
                pageIndex,
                requestSeq,
                requestStructureVersion: effectStructureVersion,
              },
            )
          ) {
            return
          }
          upsertTextLayerWithLru(pageIndex, layer)
          setTextLayerVersion((value) => value + 1)
        })
        .catch((cause) => {
          if (cause instanceof MuPdfClientError && cause.code === 'text-layer-cancelled') return
          if (!cancelled && clientRef.current === client) {
            console.error('[PdfViewer] text layer failed:', pageIndex + 1, cause)
          }
        })
    }
    const prefetchPages: number[] = []
    for (const pageIndex of renderTargets) {
      if (cached.has(pageIndex)) continue
      if (visibleSet.has(pageIndex)) requestLayer(pageIndex, 'high')
      else prefetchPages.push(pageIndex)
    }
    let prefetchTimer: number | undefined
    if (prefetchPages.length > 0) {
      prefetchTimer = window.setTimeout(() => {
        if (cancelled || clientRef.current !== client) return
        for (const pageIndex of prefetchPages) requestLayer(pageIndex, 'low')
      }, 80)
    }
    if (changed) setTextLayerVersion((value) => value + 1)
    return () => {
      cancelled = true
      if (prefetchTimer !== undefined) window.clearTimeout(prefetchTimer)
      if (requestedPages.size > 0 && clientRef.current === client) {
        const nextTargets = new Set(latestRenderTargetsRef.current)
        const stalePages = [...requestedPages].filter((pageIndex) => !nextTargets.has(pageIndex))
        if (stalePages.length > 0) {
          client.cancelTextLayers?.({ pages: stalePages })
        }
      }
    }
  }, [pages.length, renderTargets, structureVersion, upsertTextLayerWithLru, visiblePages])

  // 书签大纲按需加载：打开大纲标签页时向 MuPDF worker 请求文档大纲树
  useEffect(() => {
    if (!organizerOpen || sidebarTab !== 'outline' || loading || error || pages.length === 0) return
    if (outlineLoadedRef.current) return
    const client = clientRef.current
    if (!client) return
    let cancelled = false
    setOutlineLoading(true)
    void client.loadOutline()
      .then((items) => {
        if (cancelled || clientRef.current !== client) return
        outlineLoadedRef.current = true
        setOutlineItems(items)
      })
      .catch((cause) => {
        if (cancelled || clientRef.current !== client) return
        if (cause instanceof MuPdfClientError && ['pdf-worker-closed', 'stale-document'].includes(cause.code)) return
        console.error('[PdfViewer] outline load failed:', cause)
        setOutlineItems([])
      })
      .finally(() => {
        if (!cancelled && clientRef.current === client) {
          setOutlineLoading(false)
        }
      })
    return () => {
      cancelled = true
    }
  }, [error, loading, organizerOpen, outlineVersion, pages.length, sidebarTab])

  // 浏览模式下按挂载页懒加载页面链接热区（保留 24 页 LRU 缓存，优先加载可见页、延迟预取邻页）
  useEffect(() => {
    if (editMode || loading || error || pages.length === 0) return
    const client = clientRef.current
    if (!client) return
    let cancelled = false
    const MAX_LINK_PAGES = 24
    const cached = pageLinksRef.current
    const visibleSet = new Set(visiblePages.length > 0 ? visiblePages : [...mountedPages].slice(0, 2))
    const requestedPages = new Set<number>()
    let changed = false
    for (const pageIndex of mountedPages) {
      const hit = cached.get(pageIndex)
      if (hit) {
        cached.delete(pageIndex)
        cached.set(pageIndex, hit)
      }
    }
    if (cached.size > MAX_LINK_PAGES) {
      for (const pageIndex of [...cached.keys()]) {
        if (cached.size <= MAX_LINK_PAGES) break
        if (mountedPages.has(pageIndex)) continue
        cached.delete(pageIndex)
        changed = true
      }
    }
    const requestLinks = (pageIndex: number, priority: 'high' | 'low') => {
      if (cached.has(pageIndex)) return
      requestedPages.add(pageIndex)
      void client.loadPageLinks(pageIndex, priority)
        .then((links) => {
          if (cancelled || clientRef.current !== client) return
          cached.delete(pageIndex)
          cached.set(pageIndex, links)
          if (cached.size > MAX_LINK_PAGES) {
            for (const key of [...cached.keys()]) {
              if (cached.size <= MAX_LINK_PAGES) break
              if (!mountedPagesRef.current.has(key)) cached.delete(key)
            }
          }
          setPageLinksVersion((value) => value + 1)
        })
        .catch((cause) => {
          if (cause instanceof MuPdfClientError && ['page-links-cancelled', 'pdf-worker-closed', 'stale-document'].includes(cause.code)) return
          if (!cancelled && clientRef.current === client) {
            console.error('[PdfViewer] page links failed:', pageIndex + 1, cause)
          }
        })
    }
    const prefetchPages: number[] = []
    for (const pageIndex of mountedPages) {
      if (cached.has(pageIndex)) continue
      if (visibleSet.has(pageIndex)) requestLinks(pageIndex, 'high')
      else prefetchPages.push(pageIndex)
    }
    let prefetchTimer: number | undefined
    if (prefetchPages.length > 0) {
      prefetchTimer = window.setTimeout(() => {
        if (cancelled || clientRef.current !== client) return
        for (const pageIndex of prefetchPages) requestLinks(pageIndex, 'low')
      }, 80)
    }
    if (changed) setPageLinksVersion((value) => value + 1)
    return () => {
      cancelled = true
      if (prefetchTimer !== undefined) window.clearTimeout(prefetchTimer)
      if (requestedPages.size > 0 && clientRef.current === client) {
        const nextMounted = mountedPagesRef.current
        const stalePages = [...requestedPages].filter((pageIndex) => !nextMounted.has(pageIndex))
        if (stalePages.length > 0) {
          client.cancelPageLinks?.({ pages: stalePages })
        }
      }
    }
  }, [editMode, error, loading, mountedPages, pages.length, structureVersion, visiblePages])

  const handleOpenExternalLink = useCallback((url: string) => {
    void openSafePdfExternalUrl(url, (safeUrl) => desktopApi.app.openUrl(safeUrl))
  }, [])

  const queueMutation = useCallback((
    client: MuPdfWorkerClient,
    operation: () => Promise<PdfMutationResult>,
    description: string,
    synchronizeSelection = false,
    afterCommit?: (result: PdfMutationResult) => void,
  ) => {
    if (clientRef.current !== client) return
    queuedEditsRef.current++
    editEpochRef.current++
    deferredUserEditTrackerRef.current?.recordUserEdit()
    const run = async () => {
      if (clientRef.current !== client) return
      try {
        const result = await operation()
        if (clientRef.current === client) {
          applyMutationResult(result)
          deferredUserEditTrackerRef.current?.flush()
          afterCommit?.(result)
          if (synchronizeSelection && selectedAnnotIdRef.current) {
            const selected = result.annotations.find(
              (record) => record.id === selectedAnnotIdRef.current,
            )
            if (!selected) setSelectedAnnotationId(null)
            else if (selected.type === 'text' && queuedEditsRef.current <= 1) syncTextEditState(selected)
          }
        }
      } catch (cause) {
        if (clientRef.current === client) {
          if (cause instanceof MuPdfClientError && cause.code === 'nothing-to-undo') {
            canUndoEditRef.current = false
            setCanUndoEdit(false)
          } else {
            showOperationError(description, cause)
          }
        }
      } finally {
        if (clientRef.current === client) queuedEditsRef.current--
      }
    }
    const next = mutationQueueRef.current.then(run, run)
    mutationQueueRef.current = next.catch(cause => {
      if (clientRef.current === client) console.error('[PdfViewer] Mutation callback failed:', description, cause)
    })
  }, [applyMutationResult, setSelectedAnnotationId, showOperationError, syncTextEditState])

  const upsertText = useCallback(async (
    client: MuPdfWorkerClient,
    record: PdfTextAnnotationRecord,
  ): Promise<PdfMutationResult> => {
    return withWorkerTextFonts(client, record, (data, auxFonts) => client.upsertText(record, data, auxFonts))
  }, [withWorkerTextFonts])

  const commitText = useCallback((record: PdfTextAnnotationRecord) => {
    const client = clientRef.current
    if (!client) return
    const previous = annotationsRef.current.find((item) => item.id === record.id)
    if (previous) {
      const optimistic = annotationsRef.current.map((item) => (item.id === record.id ? record : item))
      annotationsRef.current = optimistic
      setAnnotations(optimistic)
    }
    queueMutation(client, async () => {
      try {
        return await upsertText(client, record)
      } catch (cause) {
        if (clientRef.current === client && previous) {
          const reverted = annotationsRef.current.map((item) => (item.id === record.id ? previous : item))
          annotationsRef.current = reverted
          setAnnotations(reverted)
        }
        throw cause
      }
    }, 'edit text', false, () => {
      invalidateThumbnailPages([record.pageIndex])
      setSearchRevision((value) => value + 1)
    })
  }, [invalidateThumbnailPages, queueMutation, upsertText])

  /** 就地编辑草稿失焦：有改动（文字、行内样式或字体/字号/颜色/下划线）则「涂白原文 + 原位写新字」；无改动/Esc 则丢弃草稿。 */
  const commitBodyDraft = useCallback((
    annotationId: string,
    raw: string,
    cancel: boolean,
    editedLineSpans?: PdfTextSpan[][],
  ) => {
    const draft = bodyDraftsRef.current.get(annotationId)
    if (!draft) return false
    const client = clientRef.current
    if (cancel || !client) {
      bodyDraftsRef.current.delete(annotationId)
      const next = annotationsRef.current.filter((record) => record.id !== annotationId)
      annotationsRef.current = next
      setAnnotations(next)
      if (selectedAnnotIdRef.current === annotationId) setSelectedAnnotationId(null)
      return true
    }
    const current = annotationsRef.current.find(
      (record): record is PdfTextAnnotationRecord => record.id === annotationId && record.type === 'text',
    )
    const resolved = current ?? draft.annotation
    if (!isBodyDraftModified(draft, resolved, raw, editedLineSpans)) {
      bodyDraftsRef.current.delete(annotationId)
      const next = annotationsRef.current.filter((record) => record.id !== annotationId)
      annotationsRef.current = next
      setAnnotations(next)
      if (selectedAnnotIdRef.current === annotationId) setSelectedAnnotationId(null)
      return true
    }
    bodyDraftsRef.current.delete(annotationId)
    const candidateSpans = editedLineSpans ?? resolved.lineSpans
    const record: PdfTextAnnotationRecord = {
      ...resolved,
      text: raw,
      lineSpans: hasHeterogeneousSpans({ ...resolved, text: raw, lineSpans: candidateSpans }) ? candidateSpans : undefined,
    }
    // Optimistically reflect the committed text/spans so blur never flashes stale DOM while worker/fonts settle.
    const optimistic = raw
      ? annotationsRef.current.map((item) => (item.id === record.id ? record : item))
      : annotationsRef.current.filter((item) => item.id !== record.id)
    annotationsRef.current = optimistic
    setAnnotations(optimistic)
    const pageIndex = record.pageIndex
    bodyEditedPagesRef.current.add(pageIndex)
    const refreshPage = () => {
      forcedRerenderRef.current.add(pageIndex)
      setThumbnailVersion((value) => value + 1)
      setRenderDispatchTick((value) => value + 1)
      setSearchRevision((value) => value + 1)
      // 原文已被涂除：丢弃本地与 client 的文字层缓存并按可见窗口按需重新提取
      invalidateAndRefreshTextLayer(client, pageIndex)
    }
    queueMutation(
      client,
      async () => {
        try {
          return await withWorkerTextFonts(client, record, (data, auxFonts) =>
            client.replaceBodyText(pageIndex, draft.redactionRect, record, data, draft.redactionRects, auxFonts))
        } catch (cause) {
          // A reopened document owns a different annotation set, even if its ids match.
          if (clientRef.current !== client) throw cause
          // 提交失败：移除仅存在于本地的草稿注释，避免页面残留无法提交的孤儿框
          const reverted = annotationsRef.current.filter((item) => item.id !== record.id)
          annotationsRef.current = reverted
          setAnnotations(reverted)
          if (selectedAnnotIdRef.current === record.id) setSelectedAnnotationId(null)
          throw cause
        }
      },
      'edit body text',
      false,
      refreshPage,
    )
    return true
  }, [invalidateAndRefreshTextLayer, withWorkerTextFonts, queueMutation, setSelectedAnnotationId])

  /** 将所有已修改但尚未失焦提交的正文草稿落盘到 worker，未改动的草稿直接清理。 */
  const flushBodyDrafts = useCallback(() => {
    if (bodyDraftsRef.current.size === 0) return
    for (const [draftId, draft] of [...bodyDraftsRef.current.entries()]) {
      const current = annotationsRef.current.find(
        (record): record is PdfTextAnnotationRecord => record.id === draftId && record.type === 'text',
      ) ?? draft.annotation
      const el = rootRef.current?.querySelector<HTMLElement>(`[data-annot-id="${draftId}"] .pdf-annot-text`)
      if (el) {
        if (el.isContentEditable) el.contentEditable = 'false'
        const extracted = extractEditedLineSpans(el, current.color, current.font.weight >= 700, current.font.style !== 'normal')
        commitBodyDraft(draftId, extracted.text.replace(/\n+$/, ''), false, extracted.lineSpans)
      } else {
        commitBodyDraft(draftId, current.text, false, current.lineSpans)
      }
    }
  }, [commitBodyDraft])

  /**
   * 清理所有「新建但从未输入」的文本框（点击别处/退出编辑/保存时调用）。
   * 只删除 worker 已确认存在的注释，避免创建失败后误报 not-found。
   */
  const discardFreshAnnotations = useCallback(() => {
    const client = clientRef.current
    const freshIds = [...freshTextAnnotationsRef.current]
    if (!client || freshIds.length === 0) return
    // 正在编辑的框交给即将发生的 blur 处理，避免重复删除
    const activeId = document.activeElement instanceof HTMLElement
      ? document.activeElement.closest('[data-annot-id]')?.getAttribute('data-annot-id')
      : null
    for (const id of freshIds) {
      if (id === activeId) continue
      freshTextAnnotationsRef.current.delete(id)
      const existing = annotationsRef.current.find((record) => record.id === id)
      if (existing) {
        queueMutation(client, () => client.deleteAnnotation(id), 'discard empty annotation', false, () => {
          invalidateThumbnailPages([existing.pageIndex])
        })
      }
    }
  }, [invalidateThumbnailPages, queueMutation])

  /**
   * 文本框结束编辑：有改动则提交；空内容、或新建后一字未输（仍是占位文字）则删除，
   * 避免页面上残留无人认领的「双击编辑文字」空框。失焦目标是工具栏时先保留
   * （用户可能还要调字体/颜色），由 discardFreshAnnotations 在决定性时机统一清理。
   */
  const finishTextAnnotationEdit = useCallback((
    annotation: PdfTextAnnotationRecord,
    element: HTMLElement,
    relatedTarget: EventTarget | null,
    cancel = false,
  ): boolean => {
    if (!element.isContentEditable) return false
    // 「点原文直接改」的本地草稿：提交 = 涂白原字+原位写新字；取消/未改 = 丢弃草稿
    const draft = bodyDraftsRef.current.get(annotation.id)
    if (draft) {
      const movingToToolbar = relatedTarget instanceof Node
        && (rootRef.current?.querySelector('[data-testid="pdf-toolbar"]')?.contains(relatedTarget)
          || (relatedTarget instanceof Element
            && !!relatedTarget.closest('[role="listbox"][data-testid$="-menu"]')))
      const extracted = extractEditedLineSpans(
        element,
        annotation.color,
        annotation.font.weight >= 700,
        annotation.font.style !== 'normal',
      )
      const raw = extracted.text.replace(/\n+$/, '')
      // 焦点只是移到工具栏（改字体/颜色）时，先保持草稿不丢（退出可编辑态，由后续提交或退出编辑时落盘）
      if (!cancel && movingToToolbar) {
        element.contentEditable = 'false'
        if (raw !== annotation.text || JSON.stringify(extracted.lineSpans) !== JSON.stringify(annotation.lineSpans)) {
          const updatedRecord: PdfTextAnnotationRecord = {
            ...annotation,
            text: raw,
            lineSpans: hasHeterogeneousSpans({ ...annotation, text: raw, lineSpans: extracted.lineSpans })
              ? extracted.lineSpans
              : undefined,
          }
          bodyDraftsRef.current.set(annotation.id, { ...draft, annotation: updatedRecord })
          const nextList = annotationsRef.current.map((item) => item.id === annotation.id ? updatedRecord : item)
          annotationsRef.current = nextList
          setAnnotations(nextList)
          deferredUserEditTrackerRef.current?.recordUserEdit()
        }
        return true
      }
      element.contentEditable = 'false'
      const selection = window.getSelection()
      if (selection && element.contains(selection.anchorNode)) selection.removeAllRanges()
      commitBodyDraft(annotation.id, raw, cancel, extracted.lineSpans)
      return !cancel
    }
    const toolbar = rootRef.current?.querySelector('[data-testid="pdf-toolbar"]')
    // 字体/字号/颜色菜单通过 portal 挂在 body 下，不属于工具栏 DOM，需单独识别
    const movingToFormatMenu = relatedTarget instanceof Element
      && !!relatedTarget.closest('[role="listbox"][data-testid$="-menu"]')
    const movingToToolbar = movingToFormatMenu
      || (relatedTarget instanceof Node && toolbar?.contains(relatedTarget))
    const extracted = extractEditedLineSpans(
      element,
      annotation.color,
      annotation.font.weight >= 700,
      annotation.font.style !== 'normal',
    )
    const raw = extracted.text.replace(/\n+$/, '')
    const isEmpty = !raw.trim()
    const unchangedPlaceholder = raw === annotation.text
      && freshTextAnnotationsRef.current.has(annotation.id)
    if (!cancel && (isEmpty || unchangedPlaceholder) && movingToToolbar) {
      // 暂存：退出可编辑态但保留空框，等新建/退出编辑/保存时再清理
      element.contentEditable = 'false'
      return true
    }
    element.contentEditable = 'false'
    freshTextAnnotationsRef.current.delete(annotation.id)
    const selection = window.getSelection()
    if (selection && element.contains(selection.anchorNode)) selection.removeAllRanges()
    const client = clientRef.current
    if (cancel && !unchangedPlaceholder && annotation.text.trim()) return false
    if (isEmpty || unchangedPlaceholder) {
      if (client) {
        queueMutation(client, () => client.deleteAnnotation(annotation.id), 'discard empty annotation', false, () => {
          invalidateThumbnailPages([annotation.pageIndex])
        })
      }
      return true
    }
    if (cancel) return false
    const nextCandidate: PdfTextAnnotationRecord = { ...annotation, text: raw, lineSpans: extracted.lineSpans }
    const nextLineSpans = hasHeterogeneousSpans(nextCandidate) ? extracted.lineSpans : undefined
    if (raw !== annotation.text || JSON.stringify(nextLineSpans) !== JSON.stringify(annotation.lineSpans)) {
      commitText({ ...annotation, text: raw, lineSpans: nextLineSpans })
      return true
    }
    return false
  }, [commitBodyDraft, commitText, invalidateThumbnailPages, queueMutation])

  const blurActiveTextEditor = useCallback(() => {
    const active = document.activeElement
    if (active instanceof HTMLElement && active.classList.contains('pdf-annot-text')) {
      active.blur()
    }
  }, [])

  const selectAnnotation = useCallback((record: PdfUiAnnotation) => {
    setSelectedAnnotationId(record.id)
    if (record.type !== 'text') return
    syncTextEditState(record)
  }, [setSelectedAnnotationId, syncTextEditState])

  const enterTextAnnotationEdit = useCallback((
    annotationId: string,
    selectAll: boolean,
    clickX?: number,
    clickY?: number,
  ) => {
    const element = rootRef.current?.querySelector<HTMLElement>(
      `[data-annot-id="${annotationId}"] .pdf-annot-text`,
    )
    if (!element || element.isContentEditable) return
    const shouldSelectAll = selectAll || freshTextAnnotationsRef.current.has(annotationId)
    element.contentEditable = 'true'
    element.focus()
    if (clickX != null && !shouldSelectAll) {
      placeCaretAtPoint(element, clickX, clickY)
      return
    }
    if (shouldSelectAll) {
      const range = document.createRange()
      range.selectNodeContents(element)
      const selection = window.getSelection()
      selection?.removeAllRanges()
      selection?.addRange(range)
    }
  }, [])

  /** 点击正文段落：多行共用一个草稿，保留原字号、行距和首行缩进。 */
  const startBodyParagraphEdit = useCallback((
    pageIndex: number,
    paragraph: PdfTextParagraph,
    clickX?: number,
    clickY?: number,
  ) => {
    const existing = annotationsRef.current
      .find((annotation): annotation is PdfTextAnnotationRecord => annotation.type === 'text'
        && annotation.pageIndex === pageIndex
        && Math.abs(annotation.rect.x - paragraph.x) < 0.002
        && Math.abs(annotation.rect.y - paragraph.y) < 0.002)
    if (existing) {
      setSelectedAnnotationId(existing.id)
      syncTextEditState(existing)
      enterTextAnnotationEdit(existing.id, false, clickX, clickY)
      return
    }
    // 进入前先提交正在编辑的其他框与已修改的草稿
    blurActiveTextEditor()
    flushBodyDrafts()
    discardFreshAnnotations()
    selectPageImage(null)
    const fontSize = paragraph.fontSize && Number.isFinite(paragraph.fontSize) ? paragraph.fontSize : 12
    const face = matchPdfBodyFont(eligibleFontFaces, paragraph)
    const canonicalRect: PdfNormalizedRect = {
      x: paragraph.x, y: paragraph.y, width: paragraph.width, height: paragraph.height,
    }
    const pageSurface = scrollRef.current?.querySelector<HTMLCanvasElement | HTMLImageElement>(
      `[data-page-num="${pageIndex + 1}"] > canvas, [data-page-num="${pageIndex + 1}"] > img`,
    )
    const backgroundColor = samplePageBackgroundColor(pageSurface, pdfCanonicalToViewRect(canonicalRect, rotationRef.current))
    const annotation: PdfTextAnnotationRecord = {
      id: crypto.randomUUID(),
      type: 'text',
      pageIndex,
      rect: canonicalRect,
      text: paragraph.text,
      font: fontDescriptor(face),
      fontSize,
      baseline: paragraph.baseline,
      lineHeight: paragraph.lineHeight,
      firstLineIndent: paragraph.firstLineIndent,
      paragraph: paragraph.lines.length > 1,
      align: paragraph.align ?? 'left',
      lineSpans: paragraph.lineSpans,
      fontMono: paragraph.fontMono,
      underline: false,
      color: paragraph.color ?? '#000000',
    }
    // Recover original PDF tracking (e.g. negative Tc in PowerPoint exports) and ensure
    // initial box width/height never clip trailing glyphs or wrap lines prematurely.
    const pageInfo = pagesRef.current[pageIndex]
    if (pageInfo) {
      const tracked = computeBodyLetterSpacingPt(annotation, paragraph.lines, pageInfo.width)
      if (tracked !== undefined) annotation.letterSpacingPt = tracked
      const { widthPt, heightPt } = measureBodyEditMinSizePt(
        annotation,
        paragraph.lines.map((line) => line.text),
      )
      const neededW = widthPt > 0 ? (widthPt + 4) / pageInfo.width : 0
      const neededH = heightPt > 0 ? heightPt / pageInfo.height : 0
      const maxH = Math.max(canonicalRect.height, 1 - canonicalRect.y - 0.004)
      if (neededW > canonicalRect.width) {
        if (annotation.align === 'right') {
          const right = canonicalRect.x + canonicalRect.width
          const nextX = Math.max(0.004, right - neededW)
          const nextW = Math.min(1 - nextX - 0.004, Math.max(canonicalRect.width, right - nextX, neededW))
          annotation.rect = { ...annotation.rect, x: nextX, width: nextW }
        } else if (annotation.align === 'center') {
          const center = canonicalRect.x + canonicalRect.width / 2
          const targetW = Math.min(1 - 0.008, neededW)
          const nextX = Math.min(Math.max(0.004, center - targetW / 2), 1 - targetW - 0.004)
          annotation.rect = { ...annotation.rect, x: nextX, width: targetW }
        } else {
          const maxW = Math.max(canonicalRect.width, 1 - canonicalRect.x - 0.004)
          annotation.rect = { ...annotation.rect, width: Math.min(maxW, neededW) }
        }
      }
      if (neededH > annotation.rect.height + 0.001) {
        annotation.rect = { ...annotation.rect, height: Math.min(maxH, neededH) }
      }
    }
    bodyDraftsRef.current.set(annotation.id, {
      annotation,
      redactionRect: canonicalRect,
      redactionRects: paragraph.lines.map(({ x, y, width, height }) => ({ x, y, width, height })),
      originalText: paragraph.text,
      originalLineSpans: paragraph.lineSpans,
      originalStyle: {
        font: annotation.font,
        fontSize: annotation.fontSize,
        underline: annotation.underline,
        color: annotation.color,
      },
      backgroundColor,
    })
    const next = [...annotationsRef.current, annotation]
    annotationsRef.current = next
    setAnnotations(next)
    deferredUserEditTrackerRef.current?.recordUserEdit()
    setSelectedAnnotationId(annotation.id)
    syncTextEditState(annotation)
    pendingTextEditRef.current.add(annotation.id)
    pendingBodyFitRef.current.set(annotation.id, { expectedLines: paragraph.lines.length, passes: 0 })
    if (clickX != null) pendingBodyClickPosRef.current.set(annotation.id, { x: clickX, y: clickY ?? 0 })
  }, [
    blurActiveTextEditor,
    discardFreshAnnotations,
    enterTextAnnotationEdit,
    eligibleFontFaces,
    flushBodyDrafts,
    selectPageImage,
    setSelectedAnnotationId,
    syncTextEditState,
  ])

  useLayoutEffect(() => {
    const pendingFit = pendingBodyFitRef.current
    if (pendingFit.size === 0) return
    let changed = false
    const swapped = rotationRef.current === 90 || rotationRef.current === 270
    const next = annotationsRef.current.map((record) => {
      if (record.type !== 'text') return record
      const meta = pendingFit.get(record.id)
      if (!meta) return record
      const box = rootRef.current?.querySelector<HTMLElement>(`[data-annot-id="${record.id}"]`)
      const vp = box?.querySelector<HTMLElement>('[data-pdf-text-viewport]')
      const txt = box?.querySelector<HTMLElement>('.pdf-annot-text')
      const pageEl = box?.closest<HTMLElement>('[data-page-num]')
      if (!box || !vp || !txt || !pageEl) return record
      const pageRect = pageEl.getBoundingClientRect()
      const canonicalPageW = swapped ? pageRect.height : pageRect.width
      const canonicalPageH = swapped ? pageRect.width : pageRect.height
      if (canonicalPageW <= 0 || canonicalPageH <= 0) return record
      const walker = document.createTreeWalker(txt, NodeFilter.SHOW_TEXT)
      const range = document.createRange()
      const lineCoords = new Set<number>()
      while (walker.nextNode()) {
        range.selectNodeContents(walker.currentNode)
        for (const r of range.getClientRects()) {
          if (r.width > 0 && r.height > 0) lineCoords.add(Math.round(swapped ? r.left : r.top))
        }
      }
      const wrappedExtra = meta.expectedLines > 1 && lineCoords.size > meta.expectedLines
      const overflowW = txt.scrollWidth - txt.clientWidth
      const overflowH = meta.expectedLines > 1 ? vp.scrollHeight - vp.clientHeight : 0
      const maxW = Math.max(record.rect.width, 1 - record.rect.x - 0.004)
      const maxH = Math.max(record.rect.height, 1 - record.rect.y - 0.004)
      let x = record.rect.x
      let width = record.rect.width
      let height = record.rect.height
      if (wrappedExtra || overflowW > 1) {
        const fsPx = Number.parseFloat(getComputedStyle(txt).fontSize) || 14
        const stepPx = Math.max(overflowW + 6, Math.ceil(fsPx * 1.35))
        const deltaW = stepPx / canonicalPageW
        if (record.align === 'right') {
          const right = record.rect.x + record.rect.width
          x = Math.max(0.004, right - (width + deltaW))
          width = Math.min(1 - x - 0.004, right - x)
        } else {
          width = Math.min(maxW, width + deltaW)
        }
      }
      if (!wrappedExtra && overflowH > 1) {
        height = Math.min(maxH, (vp.scrollHeight + 2) / canonicalPageH)
      }
      if (meta.passes >= 2 || (x === record.rect.x && width === record.rect.width && height === record.rect.height)) {
        pendingFit.delete(record.id)
        return record
      }
      meta.passes += 1
      changed = true
      const updated = { ...record, rect: { ...record.rect, x, width, height } }
      const draft = bodyDraftsRef.current.get(record.id)
      if (draft) bodyDraftsRef.current.set(record.id, { ...draft, annotation: updated })
      return updated
    })
    if (changed) {
      annotationsRef.current = next
      setAnnotations(next)
    }
  }, [annotations])

  useEffect(() => {
    const pending = pendingTextEditRef.current
    if (pending.size === 0) return
    for (const annotationId of pending) {
      if (annotations.some((record) => record.id === annotationId && record.type === 'text')) {
        pending.delete(annotationId)
        const clickPos = pendingBodyClickPosRef.current.get(annotationId)
        pendingBodyClickPosRef.current.delete(annotationId)
        enterTextAnnotationEdit(annotationId, clickPos == null, clickPos?.x, clickPos?.y)
      }
    }
  }, [annotations, enterTextAnnotationEdit])

  const updateSelectedText = useCallback((update: PdfTextUpdate) => {
    const client = clientRef.current
    const annotationId = selectedAnnotIdRef.current
    if (!annotationId) return
    // 正文就地编辑的草稿尚未写入 worker，字体/字号/颜色只做本地更新，随提交一起落盘
    if (bodyDraftsRef.current.has(annotationId)) {
      const record = annotationsRef.current.find(
        (annotation): annotation is PdfTextAnnotationRecord => (
          annotation.id === annotationId && annotation.type === 'text'
        ),
      )
      if (!record) return
      const el = rootRef.current?.querySelector<HTMLElement>(`[data-annot-id="${annotationId}"] .pdf-annot-text`)
      const baseRecord = el
        ? (() => {
            const extracted = extractEditedLineSpans(el, record.color, record.font.weight >= 700, record.font.style !== 'normal')
            return { ...record, text: extracted.text.replace(/\n+$/, ''), lineSpans: extracted.lineSpans }
          })()
        : record
      const rawNext = typeof update === 'function' ? update(baseRecord) : { ...baseRecord, ...update }
      const syncedSpans = rawNext.lineSpans && (rawNext.color !== baseRecord.color || rawNext.font.weight !== baseRecord.font.weight || rawNext.font.style !== baseRecord.font.style)
        ? rawNext.lineSpans.map((spans) => spans.map((span) => ({
            ...span,
            color: rawNext.color !== baseRecord.color ? rawNext.color : span.color,
            bold: rawNext.font.weight !== baseRecord.font.weight ? rawNext.font.weight >= 700 : span.bold,
            italic: rawNext.font.style !== baseRecord.font.style ? rawNext.font.style !== 'normal' : span.italic,
          })))
        : rawNext.lineSpans
      const next: PdfTextAnnotationRecord = {
        ...rawNext,
        lineSpans: hasHeterogeneousSpans({ ...rawNext, lineSpans: syncedSpans }) ? syncedSpans : undefined,
      }
      applyLiveDomStyleUpdate(el, baseRecord, next)
      bodyDraftsRef.current.set(annotationId, {
        ...bodyDraftsRef.current.get(annotationId)!,
        annotation: next,
      })
      const updated = annotationsRef.current.map((annotation) => (
        annotation.id === annotationId ? next : annotation
      ))
      annotationsRef.current = updated
      setAnnotations(updated)
      syncTextEditState(next)
      deferredUserEditTrackerRef.current?.recordUserEdit()
      return
    }
    if (!client) return
    const liveEl = rootRef.current?.querySelector<HTMLElement>(`[data-annot-id="${annotationId}"] .pdf-annot-text`)
    const liveExtracted = liveEl && liveEl.isContentEditable
      ? (() => {
          const cur = annotationsRef.current.find(
            (annotation): annotation is PdfTextAnnotationRecord => (
              annotation.id === annotationId && annotation.type === 'text'
            ),
          )
          if (!cur) return null
          return extractEditedLineSpans(liveEl, cur.color, cur.font.weight >= 700, cur.font.style !== 'normal')
        })()
      : null
    let affectedPageIndex: number | null = null
    queueMutation(client, () => {
      const record = annotationsRef.current.find(
        (annotation): annotation is PdfTextAnnotationRecord => (
          annotation.id === annotationId && annotation.type === 'text'
        ),
      )
      if (!record) {
        throw new MuPdfClientError('annotation-not-found', 'The selected PDF text no longer exists')
      }
      const baseRecord: PdfTextAnnotationRecord = liveExtracted
        ? { ...record, text: liveExtracted.text.replace(/\n+$/, ''), lineSpans: liveExtracted.lineSpans }
        : record
      const rawNext = typeof update === 'function' ? update(baseRecord) : { ...baseRecord, ...update }
      const syncedSpans = rawNext.lineSpans && (rawNext.color !== baseRecord.color || rawNext.font.weight !== baseRecord.font.weight || rawNext.font.style !== baseRecord.font.style)
        ? rawNext.lineSpans.map((spans) => spans.map((span) => ({
            ...span,
            color: rawNext.color !== baseRecord.color ? rawNext.color : span.color,
            bold: rawNext.font.weight !== baseRecord.font.weight ? rawNext.font.weight >= 700 : span.bold,
            italic: rawNext.font.style !== baseRecord.font.style ? rawNext.font.style !== 'normal' : span.italic,
          })))
        : rawNext.lineSpans
      const next: PdfTextAnnotationRecord = {
        ...rawNext,
        lineSpans: hasHeterogeneousSpans({ ...rawNext, lineSpans: syncedSpans }) ? syncedSpans : undefined,
      }
      affectedPageIndex = next.pageIndex
      applyLiveDomStyleUpdate(liveEl, baseRecord, next)
      return upsertText(client, next)
    }, 'edit text', true, () => {
      invalidateThumbnailPages(affectedPageIndex !== null ? [affectedPageIndex] : undefined)
    })
  }, [invalidateThumbnailPages, queueMutation, syncTextEditState, upsertText])

  const toggleBold = useCallback(() => {
    const bold = !editStyleRef.current.bold
    editStyleRef.current.bold = bold
    setEditFontBold(bold)
    updateSelectedText((record) => ({
      ...record,
      font: fontDescriptor(selectFontFace(
        record.font.familyName,
        bold,
        record.font.style !== 'normal',
      )),
    }))
  }, [selectFontFace, updateSelectedText])

  const toggleItalic = useCallback(() => {
    const italic = !editStyleRef.current.italic
    editStyleRef.current.italic = italic
    setEditFontItalic(italic)
    updateSelectedText((record) => ({
      ...record,
      font: fontDescriptor(selectFontFace(
        record.font.familyName,
        record.font.weight >= 700,
        italic,
      )),
    }))
  }, [selectFontFace, updateSelectedText])

  const toggleUnderline = useCallback(() => {
    const underline = !editStyleRef.current.underline
    editStyleRef.current.underline = underline
    setEditFontUnderline(underline)
    updateSelectedText({ underline })
  }, [updateSelectedText])

  const addTextAnnotation = useCallback((
    pageIndex: number,
    viewX: number,
    viewY: number,
    pageWidth: number,
    pageHeight: number,
  ) => {
    // 新建另一个文本框时，之前暂存的空框与已修改草稿统一收尾
    flushBodyDrafts()
    discardFreshAnnotations()
    const face = selectFontFace(editFontFamily, editFontBold, editFontItalic)
    const pageInfo = pagesRef.current[pageIndex]
    const swapped = rotationRef.current === 90 || rotationRef.current === 270
    const boxW = pageInfo
      ? Math.min(0.48, Math.max(140, editFontSize * 12) / Math.max(pageInfo.width, 1))
      : Math.min(0.42, 180 / Math.max(swapped ? pageHeight : pageWidth, 1))
    const boxH = pageInfo
      ? Math.min(0.25, Math.max(28, editFontSize * 2.4) / Math.max(pageInfo.height, 1))
      : Math.min(0.2, Math.max(28, editFontSize * 1.8) / Math.max(swapped ? pageWidth : pageHeight, 1))
    const viewRect = normalizePdfRect({
      x: viewX,
      y: viewY,
      width: swapped ? boxH : boxW,
      height: swapped ? boxW : boxH,
    })
    const record: PdfTextAnnotationRecord = {
      id: crypto.randomUUID(),
      type: 'text',
      pageIndex,
      rect: pdfViewToCanonicalRect(viewRect, rotationRef.current),
      text: t('pdfViewer.editTextPlaceholder'),
      font: fontDescriptor(face),
      fontSize: editFontSize,
      underline: editFontUnderline,
      color: editFontColor,
    }
    setSelectedAnnotationId(record.id)
    pendingTextEditRef.current.add(record.id)
    freshTextAnnotationsRef.current.add(record.id)
    commitText(record)
  }, [commitText, discardFreshAnnotations, editFontBold, editFontColor, editFontFamily, editFontItalic, editFontSize, editFontUnderline, flushBodyDrafts, selectFontFace, setSelectedAnnotationId, t])

  const createMarkupFromSelection = useCallback((pageIndex: number, pageElement: HTMLElement) => {
    const client = clientRef.current
    const tool = currentToolRef.current
    if (!client || !canAnnotate || !isMarkupTool(tool)) return
    const selection = window.getSelection()
    if (!selection || selection.isCollapsed || selection.rangeCount === 0) return
    const range = selection.getRangeAt(0)
    const pageRect = pageElement.getBoundingClientRect()
    if (pageRect.width <= 0 || pageRect.height <= 0) return
    const clientRects = [...range.getClientRects()]
    const textLines = textLayersRef.current.get(pageIndex)?.lines
    const quadPoints: PdfNormalizedQuad[] = []
    let minX = Number.POSITIVE_INFINITY
    let minY = Number.POSITIVE_INFINITY
    let maxX = Number.NEGATIVE_INFINITY
    let maxY = Number.NEGATIVE_INFINITY
    for (const r of clientRects) {
      if (r.width < 1 || r.height < 1) continue
      const left = Math.max(pageRect.left, Math.min(pageRect.right, r.left))
      const right = Math.max(pageRect.left, Math.min(pageRect.right, r.right))
      const top = Math.max(pageRect.top, Math.min(pageRect.bottom, r.top))
      const bottom = Math.max(pageRect.top, Math.min(pageRect.bottom, r.bottom))
      if (right - left < 1 || bottom - top < 1) continue
      const viewRect = normalizePdfRect({
        x: (left - pageRect.left) / pageRect.width,
        y: (top - pageRect.top) / pageRect.height,
        width: (right - left) / pageRect.width,
        height: (bottom - top) / pageRect.height,
      })
      const canonical = pdfViewToCanonicalRect(viewRect, rotationRef.current)
      const textAngle = resolvePdfTextAngleForRect(canonical, textLines)
      quadPoints.push(
        pdfSelectionViewRectToCanonicalQuad(viewRect, rotationRef.current, textAngle),
      )
      const x0 = canonical.x
      const y0 = canonical.y
      const x1 = Math.min(1, canonical.x + canonical.width)
      const y1 = Math.min(1, canonical.y + canonical.height)
      minX = Math.min(minX, x0)
      minY = Math.min(minY, y0)
      maxX = Math.max(maxX, x1)
      maxY = Math.max(maxY, y1)
    }
    selection.removeAllRanges()
    if (quadPoints.length === 0 || !Number.isFinite(minX)) return
    const bounds = normalizePdfRect({
      x: minX,
      y: minY,
      width: Math.max(0.002, maxX - minX),
      height: Math.max(0.002, maxY - minY),
    })
    const record: PdfMarkupAnnotationRecord = {
      id: crypto.randomUUID(),
      type: tool,
      pageIndex,
      rect: bounds,
      quadPoints,
      color: markupColor,
      opacity: tool === 'highlight' ? 0.4 : 1,
      contents: '',
      origin: 'wae',
    }
    setSelectedAnnotationId(record.id)
    setAnnotationsOpen(true)
    queueMutation(client, () => client.createMarkup(record), `create ${tool}`, false, () => {
      invalidateThumbnailPages([record.pageIndex])
    })
  }, [canAnnotate, invalidateThumbnailPages, markupColor, queueMutation, setSelectedAnnotationId])

  const addNoteAnnotation = useCallback((
    pageIndex: number,
    viewX: number,
    viewY: number,
    pageWidth: number,
    pageHeight: number,
  ) => {
    const client = clientRef.current
    if (!client || !canAnnotate) return
    flushBodyDrafts()
    discardFreshAnnotations()
    const sizeW = Math.min(0.08, 24 / Math.max(pageWidth, 1))
    const sizeH = Math.min(0.08, 24 / Math.max(pageHeight, 1))
    const viewRect = normalizePdfRect({
      x: Math.max(0, Math.min(1 - sizeW, viewX - sizeW / 2)),
      y: Math.max(0, Math.min(1 - sizeH, viewY - sizeH / 2)),
      width: sizeW,
      height: sizeH,
    })
    const record: PdfNoteAnnotationRecord = {
      id: crypto.randomUUID(),
      type: 'note',
      pageIndex,
      rect: pdfViewToCanonicalRect(viewRect, rotationRef.current),
      color: markupColor,
      opacity: 1,
      contents: '',
      icon: 'Note',
      origin: 'wae',
    }
    setSelectedAnnotationId(record.id)
    setAnnotationsOpen(true)
    queueMutation(client, () => client.createMarkup(record), 'create note', false, () => {
      invalidateThumbnailPages([record.pageIndex])
    })
  }, [canAnnotate, discardFreshAnnotations, flushBodyDrafts, invalidateThumbnailPages, markupColor, queueMutation, setSelectedAnnotationId])

  const handleUpdateReviewAnnotation = useCallback((
    annotationId: string,
    patch: PdfReviewAnnotationPatch,
    pageIndex: number,
  ) => {
    const client = clientRef.current
    if (!client || !canAnnotate) return
    queueMutation(client, () => client.updateMarkup(annotationId, patch, pageIndex), 'update annotation', false, () => {
      invalidateThumbnailPages([pageIndex])
    })
  }, [canAnnotate, invalidateThumbnailPages, queueMutation])

  const handleDeleteReviewAnnotation = useCallback((annotationId: string) => {
    const client = clientRef.current
    if (!client || !canAnnotate) return
    const targetPageIndex = annotationsRef.current.find((record) => record.id === annotationId)?.pageIndex
    if (selectedAnnotIdRef.current === annotationId) {
      setSelectedAnnotationId(null)
    }
    queueMutation(client, () => client.deleteAnnotation(annotationId), 'delete annotation', false, () => {
      invalidateThumbnailPages(targetPageIndex !== undefined ? [targetPageIndex] : undefined)
    })
  }, [canAnnotate, invalidateThumbnailPages, queueMutation, setSelectedAnnotationId])

  useEffect(() => {
    if (!editMode || !isMarkupTool(currentTool)) return
    const onPointerUp = () => {
      const scroller = scrollRef.current
      const selection = window.getSelection()
      if (!scroller || !selection || selection.isCollapsed || selection.rangeCount === 0) return
      const anchorPage = resolvePdfSelectionNodePageIndex(selection.anchorNode, scroller)
      if (anchorPage === null) return
      const pageElement = scroller.querySelector<HTMLElement>(`[data-edit-page="${anchorPage}"]`)
      if (!pageElement) return
      createMarkupFromSelection(anchorPage, pageElement)
    }
    window.addEventListener('pointerup', onPointerUp)
    return () => window.removeEventListener('pointerup', onPointerUp)
  }, [createMarkupFromSelection, currentTool, editMode])

  const handleImageFile = useCallback(async (file: File) => {
    const client = clientRef.current
    if (!client) return
    const pageIndex = Math.max(0, currentPageRef.current - 1)
    const current = () => clientRef.current === client
    try {
      const page = scrollRef.current?.querySelector<HTMLElement>(`[data-page-num="${pageIndex + 1}"]`)
      const rect = page?.getBoundingClientRect()
      if (!rect || rect.width <= 0 || rect.height <= 0) throw new Error('The active PDF page is not available')
      const target = { pageIndex, width: rect.width, height: rect.height, rotation: rotationRef.current }
      const image = await preparePdfImage(file, language, target, current)
      if (!image || !current()) return
      setSelectedAnnotationId(image.record.id)
      setCurrentTool(null)
      queueMutation(client, () => client.createImage(image.record, image.data), 'insert image', false, () => {
        invalidateThumbnailPages([image.record.pageIndex])
      })
    } catch (cause) {
      if (current()) showOperationError('insert image', cause)
    }
  }, [invalidateThumbnailPages, language, queueMutation, setSelectedAnnotationId, showOperationError])

  const removeSelectedAnnotation = useCallback(() => {
    const pageImgTarget = selectedPageImageRef.current
    if (pageImgTarget) {
      if (!canEditRef.current) {
        return
      }
      const client = clientRef.current
      const { pageIndex, index: deletedImgIndex, rect } = pageImgTarget
      const activeEl = typeof document !== 'undefined' ? document.activeElement : null
      const focusWasOnImage = activeEl instanceof HTMLElement && Boolean(
        activeEl.closest(`[data-pdf-page-image="${pageIndex}-${deletedImgIndex}"], [data-pdf-page-image-actions="${pageIndex}-${deletedImgIndex}"]`),
      )
      selectPageImage(null)
      if (focusWasOnImage) {
        const remainingImages = Array.from(
          rootRef.current?.querySelectorAll<HTMLElement>(`[data-testid="pdf-page-images-layer-${pageIndex}"] [data-pdf-page-image]`) ?? [],
        ).filter((el) => el.dataset.pdfPageImage !== `${pageIndex}-${deletedImgIndex}`)
        const nextFocusTarget = remainingImages[Math.min(deletedImgIndex, remainingImages.length - 1)] ?? rootRef.current
        nextFocusTarget?.focus({ preventScroll: true })
      }
      if (!client) return
      bodyEditedPagesRef.current.add(pageIndex)
      const refreshPage = () => {
        forcedRerenderRef.current.add(pageIndex)
        setSearchRevision((value) => value + 1)
        setThumbnailVersion((value) => value + 1)
        setRenderDispatchTick((value) => value + 1)
        invalidateAndRefreshTextLayer(client, pageIndex)
      }
      queueMutation(client, () => client.deletePageImage(pageIndex, rect), 'delete page image', false, refreshPage)
      return
    }
    const id = selectedAnnotIdRef.current
    if (!id) return
    if (bodyDraftsRef.current.has(id)) {
      bodyDraftsRef.current.delete(id)
      setSelectedAnnotationId(null)
      const next = annotationsRef.current.filter((record) => record.id !== id)
      annotationsRef.current = next
      setAnnotations(next)
      return
    }
    const client = clientRef.current
    if (!client || !canAnnotateRef.current) {
      return
    }
    const targetPageIndex = annotationsRef.current.find((record) => record.id === id)?.pageIndex
    setSelectedAnnotationId(null)
    queueMutation(client, () => client.deleteAnnotation(id), 'delete annotation', false, () => {
      invalidateThumbnailPages(targetPageIndex !== undefined ? [targetPageIndex] : undefined)
      setSearchRevision((value) => value + 1)
    })
  }, [invalidateAndRefreshTextLayer, invalidateThumbnailPages, queueMutation, selectPageImage, setSelectedAnnotationId])

  const undoEdit = useCallback(() => {
    discardFreshAnnotations()
    blurActiveTextEditor()
    flushBodyDrafts()
    const client = clientRef.current
    if (client) {
      queueMutation(client, () => client.undo(), 'undo', true, () => refreshPagesAfterHistory(client))
    }
  }, [blurActiveTextEditor, discardFreshAnnotations, flushBodyDrafts, queueMutation, refreshPagesAfterHistory])

  const redoEdit = useCallback(() => {
    if (!canRedoEditRef.current) return
    discardFreshAnnotations()
    blurActiveTextEditor()
    flushBodyDrafts()
    const client = clientRef.current
    if (client) {
      queueMutation(client, () => client.redo(), 'redo', true, () => refreshPagesAfterHistory(client))
    }
  }, [blurActiveTextEditor, discardFreshAnnotations, flushBodyDrafts, queueMutation, refreshPagesAfterHistory])

  useEffect(() => {
    if (!onRegisterUndo) return
    const handleUndo = () => {
      const active = document.activeElement
      if (
        (!editModeRef.current && !canUndoEditRef.current)
        || isEditableTarget(active)
        || isBlockedShortcutTarget(rootRef.current, active)
      ) {
        return false
      }
      undoEdit()
      return true
    }
    onRegisterUndo(handleUndo)
    return () => onRegisterUndo(null)
  }, [onRegisterUndo, undoEdit])

  useEffect(() => {
    if (!onRegisterRedo) return
    const handleRedo = () => {
      const active = document.activeElement
      if (
        (!editModeRef.current && !canRedoEditRef.current)
        || isEditableTarget(active)
        || isBlockedShortcutTarget(rootRef.current, active)
      ) {
        return false
      }
      redoEdit()
      return true
    }
    onRegisterRedo(handleRedo)
    return () => onRegisterRedo(null)
  }, [onRegisterRedo, redoEdit])

  useEffect(() => {
    setPinnedSelectionSpan(null)
    pinnedSelectionSpanRef.current = null
    setDocumentSelectAllActive(false)
    documentSelectAllActiveRef.current = false
  }, [filePath, reloadToken])

  useEffect(() => {
    if (!editMode) return
    if (documentSelectAllActiveRef.current) {
      documentSelectAllActiveRef.current = false
      setDocumentSelectAllActive(false)
    }
  }, [editMode])

  useEffect(() => {
    const onSelectionChange = () => {
      const scroller = scrollRef.current
      const selection = window.getSelection()
      const nextSpan = computePdfPinnedSelectionSpan(selection, scroller, pagesRef.current.length)
      setPinnedSelectionSpan((previous) => {
        if (previous?.minPage === nextSpan?.minPage && previous?.maxPage === nextSpan?.maxPage) {
          return previous
        }
        pinnedSelectionSpanRef.current = nextSpan
        return nextSpan
      })
      if (documentSelectAllActiveRef.current && selection) {
        const anchorOutsidePdf = selection.anchorNode !== null
          && (!scroller || !scroller.contains(selection.anchorNode))
        if (!selection.isCollapsed || anchorOutsidePdf) {
          documentSelectAllActiveRef.current = false
          setDocumentSelectAllActive(false)
        }
      }
    }
    document.addEventListener('selectionchange', onSelectionChange)
    return () => document.removeEventListener('selectionchange', onSelectionChange)
  }, [])

  useEffect(() => {
    if (!documentSelectAllActive) return
    const clearSelectAll = () => {
      documentSelectAllActiveRef.current = false
      setDocumentSelectAllActive(false)
    }
    const onPointerDown = (event: PointerEvent) => {
      if (isMenuChromeTarget(event.target)) return
      clearSelectAll()
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || isImeComposing(event)) return
      if (isEditableTarget(event.target) || isBlockedShortcutTarget(rootRef.current, event.target)) return
      clearSelectAll()
    }
    window.addEventListener('pointerdown', onPointerDown, true)
    window.addEventListener('keydown', onKeyDown, true)
    return () => {
      window.removeEventListener('pointerdown', onPointerDown, true)
      window.removeEventListener('keydown', onKeyDown, true)
    }
  }, [documentSelectAllActive])

  useEffect(() => {
    if (!onRegisterSelectAll) return
    const handleSelectAll = (): boolean => {
      const active = document.activeElement
      if (
        editModeRef.current
        || !canCopyRef.current
        || pagesRef.current.length === 0
        || isEditableTarget(active)
        || isBlockedShortcutTarget(rootRef.current, active)
      ) {
        return false
      }
      window.getSelection()?.removeAllRanges()
      pinnedSelectionSpanRef.current = null
      setPinnedSelectionSpan(null)
      documentSelectAllActiveRef.current = true
      setDocumentSelectAllActive(true)
      return true
    }
    onRegisterSelectAll(handleSelectAll)
    return () => onRegisterSelectAll(null)
  }, [onRegisterSelectAll])

  useEffect(() => {
    if (!onRegisterCopy) return
    const handleCopy = (): boolean => {
      const active = document.activeElement
      if (isEditableTarget(active) || isBlockedShortcutTarget(rootRef.current, active)) {
        return false
      }
      if (!canCopyRef.current) {
        return true
      }
      if (!documentSelectAllActiveRef.current) {
        return false
      }
      const client = clientRef.current
      if (!client) {
        return false
      }
      void client.extractText({ plain: true })
        .then(async (text) => {
          if (clientRef.current !== client) return
          if (navigator.clipboard?.writeText) {
            try {
              await navigator.clipboard.writeText(text)
              return
            } catch (clipboardError) {
              console.warn('[PdfViewer] navigator.clipboard.writeText failed, trying fallback:', clipboardError)
            }
          }
          const textarea = document.createElement('textarea')
          textarea.value = text
          textarea.style.position = 'fixed'
          textarea.style.opacity = '0'
          textarea.style.pointerEvents = 'none'
          document.body.appendChild(textarea)
          textarea.select()
          try {
            const copied = typeof document.execCommand === 'function' && document.execCommand('copy')
            if (!copied) throw new Error('Clipboard write failed')
          } finally {
            textarea.remove()
          }
        })
        .catch((cause: unknown) => {
          console.error('[PdfViewer] Failed to copy full PDF text:', cause)
        })
      return true
    }
    onRegisterCopy(handleCopy)
    return () => onRegisterCopy(null)
  }, [onRegisterCopy])

  const handleDragAnnotationCommitted = useCallback((pageIndex: number) => {
    invalidateThumbnailPages([pageIndex])
  }, [invalidateThumbnailPages])

  const startAnnotationDrag = usePdfAnnotationDrag({
    editMode, bodyDraftsRef, selectAnnotation, enterTextAnnotationEdit, scrollRef, dragStateRef,
    rotationRef, annotationsRef, setAnnotations, dragDetachRef, currentToolRef, clientRef,
    pendingGeometryRef, pendingGeometrySeqRef, queueMutation, upsertText,
    onAnnotationCommitted: handleDragAnnotationCommitted,
  })

  const findMatchesByPage = useMemo(
    () => groupPdfMatchesByPage(findMatches),
    [findMatches],
  )

  const annotationsByPage = useMemo(
    () => groupPdfAnnotationsByPage(annotations),
    [annotations],
  )

  const scrollToSearchMatch = useCallback((match: PdfSearchMatch | undefined) => {
    const scroller = scrollRef.current
    if (!match || !scroller) return
    const pageNumber = match.pageIndex + 1
    const pageEl = scroller.querySelector<HTMLElement>(`[data-page-num="${pageNumber}"]`)
    const band = pageBandsRef.current[match.pageIndex]
    const scrollerRect = scroller.getBoundingClientRect()
    const pageRect = pageEl?.getBoundingClientRect()
    const pageTop = pageRect
      ? pageRect.top - scrollerRect.top + scroller.scrollTop
      : (band?.top ?? 0)
    const pageHeight = pageRect?.height || band?.height || 0
    const pageLeft = pageRect
      ? pageRect.left - scrollerRect.left + scroller.scrollLeft
      : 0
    const pageWidth = pageRect?.width || previousGeometryRef.current?.displayWidth || 0
    const targetTop = computeMatchScrollTop(
      pageTop,
      pageHeight,
      match.rects[0],
      rotationRef.current,
      scroller.clientHeight,
    )
    const targetLeft = computeMatchScrollLeft(
      pageLeft,
      pageWidth,
      match.rects[0],
      rotationRef.current,
      scroller.clientWidth,
      scroller.scrollWidth,
    )
    scroller.scrollTo({ top: targetTop, left: targetLeft })
    currentPageRef.current = pageNumber
    setCurrentPage(pageNumber)
  }, [])

  const clearLocateHighlight = useCallback(() => {
    setLocateHighlight(null)
  }, [])

  const locateRegion = useCallback((target: {
    page: number
    bbox?: PdfNormalizedRect
    rects?: PdfNormalizedRect[]
  }) => {
    const totalPages = pagesRef.current.length
    if (!Number.isInteger(target.page) || target.page < 1 || (totalPages > 0 && target.page > totalPages)) {
      return
    }
    let resolvedRects: PdfNormalizedRect[] = []
    if (target.rects && target.rects.length > 0) {
      resolvedRects = target.rects
    } else if (target.bbox) {
      resolvedRects = [target.bbox]
    }
    if (resolvedRects.length > 0) {
      const pageIndex = target.page - 1
      setLocateHighlight({ pageIndex, rects: resolvedRects })
      scrollToSearchMatch({ pageIndex, rects: resolvedRects })
      return
    }
    setLocateHighlight(null)
    goToPage(target.page)
  }, [goToPage, scrollToSearchMatch])

  const capturePreviousFocus = useCallback((candidate?: HTMLElement | null) => {
    const active = candidate ?? (document.activeElement instanceof HTMLElement ? document.activeElement : null)
    if (
      active
      && (active.closest('[data-testid="pdf-find-bar"]') || active.matches('[data-testid="pdf-page-input"]'))
    ) {
      return
    }
    if (!active || active === document.body || active === document.documentElement) {
      previousFocusRef.current = null
      return
    }
    previousFocusRef.current = active
  }, [])

  const restorePreviousFocus = useCallback(() => {
    const target = previousFocusRef.current
    previousFocusRef.current = null
    if (target && target.isConnected && target !== document.body && target !== document.documentElement) {
      target.focus({ preventScroll: true })
      if (document.activeElement === target) return
    }
    scrollRef.current?.focus({ preventScroll: true })
  }, [])

  const openFind = useCallback(() => {
    capturePreviousFocus()
    setFindOpen(true)
    findOpenRef.current = true
    const input = findInputRef.current
    if (input) {
      input.focus()
      input.select()
    } else {
      requestAnimationFrame(() => {
        findInputRef.current?.focus()
        findInputRef.current?.select()
      })
    }
  }, [capturePreviousFocus])

  const closeFind = useCallback(() => {
    const wasOpen = findOpenRef.current
    findEpochRef.current += 1
    lastSearchQueryKeyRef.current = null
    clientRef.current?.cancelSearch?.()
    setFindOpen(false)
    findOpenRef.current = false
    setFindSearching(false)
    setFindMatches([])
    setFindActiveIndex(-1)
    setFindTruncated(false)
    setFindHasSelectableText(true)
    if (wasOpen) {
      restorePreviousFocus()
    }
  }, [restorePreviousFocus])

  const toggleFind = useCallback(() => {
    if (findOpenRef.current) closeFind()
    else openFind()
  }, [closeFind, openFind])

  const stepSearchMatch = useCallback((delta: 1 | -1) => {
    if (findMatches.length === 0) return
    const nextIndex = stepPdfSearchIndex(findActiveIndex, findMatches.length, delta)
    setFindActiveIndex(nextIndex)
    scrollToSearchMatch(findMatches[nextIndex])
  }, [findActiveIndex, findMatches, scrollToSearchMatch])

  useLayoutEffect(() => {
    if (!findOpen) return
    findInputRef.current?.focus()
    findInputRef.current?.select()
  }, [findOpen])

  useEffect(() => {
    const client = clientRef.current
    const trimmed = findQuery.trim()
    findEpochRef.current += 1
    const epoch = findEpochRef.current

    if (!findOpen || !trimmed || !client || pages.length === 0) {
      if (lastSearchQueryKeyRef.current !== null) {
        lastSearchQueryKeyRef.current = null
        client?.cancelSearch?.()
      }
      setFindSearching(false)
      setFindMatches((prev) => (prev.length === 0 ? prev : []))
      setFindActiveIndex(-1)
      setFindTruncated(false)
      setFindHasSelectableText(true)
      return
    }

    const queryKey = `${filePath}\0${trimmed}`
    const shouldScrollToMatch = lastSearchQueryKeyRef.current !== queryKey

    setFindSearching(true)
    const timer = window.setTimeout(() => {
      if (epoch !== findEpochRef.current || clientRef.current !== client) return
      client.cancelSearch?.({ minEpoch: epoch })
      void client.searchText(trimmed, { maxHits: DEFAULT_PDF_SEARCH_MAX_HITS, epoch })
        .then((result) => {
          if (epoch !== findEpochRef.current || clientRef.current !== client) return
          lastSearchQueryKeyRef.current = queryKey
          const initialIndex = findInitialMatchIndex(result.matches, Math.max(0, currentPageRef.current - 1))
          setFindMatches(result.matches)
          setFindActiveIndex(initialIndex)
          setFindTruncated(result.truncated)
          setFindHasSelectableText(result.hasSelectableText)
          setFindSearching(false)
          if (shouldScrollToMatch && initialIndex >= 0) {
            scrollToSearchMatch(result.matches[initialIndex])
          }
        })
        .catch((cause) => {
          if (cause instanceof MuPdfClientError && cause.code === 'search-cancelled') return
          if (epoch !== findEpochRef.current || clientRef.current !== client) return
          setFindSearching(false)
          console.error('[PdfViewer] searchText failed:', cause)
        })
    }, 100)

    return () => {
      window.clearTimeout(timer)
      if (clientRef.current === client) {
        client.cancelSearch?.({ minEpoch: epoch + 1 })
      }
    }
  }, [filePath, findOpen, findQuery, pages.length, pagesGeometryKey, scrollToSearchMatch, searchRevision])

  usePdfEditShortcuts({
    rootRef,
    enabled: () => editModeRef.current,
    historyEnabled: () => editModeRef.current || canUndoEditRef.current || canRedoEditRef.current,
    isFindOpen: () => findOpenRef.current,
    hasSelection: () => Boolean(selectedAnnotIdRef.current || selectedPageImageRef.current),
    clearSelection: () => { setSelectedAnnotationId(null); selectPageImage(null); setCurrentTool(null) },
    removeSelectedAnnotation, toggleBold, toggleItalic, toggleUnderline, redoEdit, undoEdit,
  })

  // 工具栏按钮会 preventDefault 掉 mousedown 以保焦点，因此退出编辑模式时
  // 必须主动让正在编辑的文本框失焦，并将已修改的正文草稿提交落盘
  useEffect(() => {
    if (editMode) return
    selectPageImage(null)
    // 工具栏铅笔按钮会阻止 mousedown 失焦：退出时主动收尾编辑框并清理空框
    discardFreshAnnotations()
    blurActiveTextEditor()
    flushBodyDrafts()
  }, [blurActiveTextEditor, discardFreshAnnotations, editMode, flushBodyDrafts, selectPageImage])

  const handleTriggerReplaceImage = useCallback(() => {
    const pageImageTarget = selectedPageImageRef.current
    if (pageImageTarget) {
      pendingReplaceTargetRef.current = {
        kind: 'page-image',
        pageIndex: pageImageTarget.pageIndex,
        rect: pageImageTarget.rect,
      }
      replaceImageInputRef.current?.click()
      return
    }
    const selectedId = selectedAnnotIdRef.current
    const imageAnnotation = selectedId
      ? annotationsRef.current.find(
          (record): record is PdfUiImageAnnotation => record.id === selectedId && record.type === 'image',
        )
      : undefined
    if (!imageAnnotation) return
    pendingReplaceTargetRef.current = { kind: 'annotation', annotation: imageAnnotation }
    replaceImageInputRef.current?.click()
  }, [])

  const handleReplaceImageFile = useCallback(async (file: File) => {
    const client = clientRef.current
    const fallbackTarget = selectedPageImageRef.current
      ? ({
          kind: 'page-image',
          pageIndex: selectedPageImageRef.current.pageIndex,
          rect: selectedPageImageRef.current.rect,
        } as const)
      : (() => {
          const selectedId = selectedAnnotIdRef.current
          const imageAnnotation = selectedId
            ? annotationsRef.current.find(
                (record): record is PdfUiImageAnnotation => record.id === selectedId && record.type === 'image',
              )
            : undefined
          return imageAnnotation ? ({ kind: 'annotation', annotation: imageAnnotation } as const) : null
        })()
    const target = pendingReplaceTargetRef.current ?? fallbackTarget
    pendingReplaceTargetRef.current = null
    if (!client || !target) return
    const current = () => clientRef.current === client
    try {
      const prepared = await preparePdfImageBytes(file, language, current)
      if (!prepared || !current()) return
      if (target.kind === 'annotation') {
        if (!canAnnotateRef.current) {
          return
        }
        const latestAnnotation = annotationsRef.current.find(
          (record): record is PdfUiImageAnnotation => (
            record.id === target.annotation.id && record.type === 'image'
          ),
        )
        const baseAnnotation = latestAnnotation ?? target.annotation
        const record: PdfImageAnnotationRecord = {
          id: baseAnnotation.id,
          type: 'image',
          pageIndex: baseAnnotation.pageIndex,
          rect: baseAnnotation.rect,
          mimeType: prepared.mimeType,
        }
        queueMutation(
          client,
          () => client.replaceImageAnnotation(record, prepared.data),
          'replace image annotation',
          false,
          () => setThumbnailVersion((value) => value + 1),
        )
        return
      }
      if (!canEditRef.current) {
        return
      }
      const record: PdfImageAnnotationRecord = {
        id: crypto.randomUUID(),
        type: 'image',
        pageIndex: target.pageIndex,
        rect: target.rect,
        mimeType: prepared.mimeType,
      }
      selectPageImage(null)
      setSelectedAnnotationId(record.id)
      const { pageIndex, rect } = target
      bodyEditedPagesRef.current.add(pageIndex)
      const refreshPage = () => {
        forcedRerenderRef.current.add(pageIndex)
        setSearchRevision((value) => value + 1)
        setThumbnailVersion((value) => value + 1)
        setRenderDispatchTick((value) => value + 1)
        invalidateAndRefreshTextLayer(client, pageIndex)
      }
      queueMutation(
        client,
        () => client.replacePageImage(pageIndex, rect, record, prepared.data),
        'replace page image',
        false,
        refreshPage,
      )
    } catch (cause) {
      if (current()) showOperationError('replace page image', cause)
    }
  }, [invalidateAndRefreshTextLayer, language, queueMutation, selectPageImage, setSelectedAnnotationId, showOperationError])

  const rotatePagesPersistent = useCallback((pageIndices: number[], delta: 90 | 270) => {
    const client = clientRef.current
    if (!canAssemble || !client || pageIndices.length === 0) {
      setRotation((value) => ((value + delta) % 360) as PdfRotation)
      return
    }
    discardFreshAnnotations()
    blurActiveTextEditor()
    flushBodyDrafts()
    structureEditedRef.current = true
    queueMutation(
      client,
      () => client.rotatePages(pageIndices, delta),
      'rotate pages',
      false,
      () => invalidatePagesAfterStructureChange(client),
    )
  }, [blurActiveTextEditor, canAssemble, discardFreshAnnotations, flushBodyDrafts, invalidatePagesAfterStructureChange, queueMutation])

  const handleInsertBlankPage = useCallback((index: number) => {
    const client = clientRef.current
    if (!canAssemble || !client) {
      return
    }
    discardFreshAnnotations()
    blurActiveTextEditor()
    flushBodyDrafts()
    structureEditedRef.current = true
    queueMutation(
      client,
      () => client.insertBlankPage(index),
      'insert blank page',
      false,
      () => invalidatePagesAfterStructureChange(client),
    )
  }, [blurActiveTextEditor, canAssemble, discardFreshAnnotations, flushBodyDrafts, invalidatePagesAfterStructureChange, queueMutation])

  const handleDeletePages = useCallback((pageIndices: number[]) => {
    const client = clientRef.current
    if (!canAssemble || !client) {
      return
    }
    const unique = [...new Set(pageIndices)].filter((index) => index >= 0 && index < pagesRef.current.length)
    if (unique.length === 0) return
    if (unique.length >= pagesRef.current.length) {
      void alertDialog(pdfMessage(language, 'cannotDeleteLastPage'))
      return
    }
    discardFreshAnnotations()
    blurActiveTextEditor()
    flushBodyDrafts()
    setSelectedAnnotationId(null)
    selectPageImage(null)
    structureEditedRef.current = true
    queueMutation(
      client,
      () => client.deletePages(unique),
      'delete pages',
      false,
      () => invalidatePagesAfterStructureChange(client),
    )
  }, [blurActiveTextEditor, canAssemble, discardFreshAnnotations, flushBodyDrafts, invalidatePagesAfterStructureChange, language, queueMutation, selectPageImage, setSelectedAnnotationId])

  const handleReorderPages = useCallback((order: number[]) => {
    const client = clientRef.current
    if (!canAssemble || !client) {
      return
    }
    discardFreshAnnotations()
    blurActiveTextEditor()
    flushBodyDrafts()
    structureEditedRef.current = true
    queueMutation(
      client,
      () => client.reorderPages(order),
      'reorder pages',
      false,
      () => invalidatePagesAfterStructureChange(client),
    )
  }, [blurActiveTextEditor, canAssemble, discardFreshAnnotations, flushBodyDrafts, invalidatePagesAfterStructureChange, queueMutation])

  const handleTriggerMergePdf = useCallback((insertAt: number) => {
    if (!canAssemble) {
      return
    }
    pendingMergeInsertAtRef.current = insertAt
    mergePdfInputRef.current?.click()
  }, [canAssemble])

  const handleMergePdfFile = useCallback(async (file: File) => {
    const client = clientRef.current
    const insertAt = pendingMergeInsertAtRef.current
    pendingMergeInsertAtRef.current = undefined
    if (!client || !canAssemble) {
      return
    }
    const current = () => clientRef.current === client
    try {
      const data = await file.arrayBuffer()
      if (!current()) return
      discardFreshAnnotations()
      blurActiveTextEditor()
      flushBodyDrafts()
      queueMutation(
        client,
        () => client.mergePdf(data, insertAt),
        'merge pdf',
        false,
        () => {
          structureEditedRef.current = true
          invalidatePagesAfterStructureChange(client)
        },
      )
    } catch (cause) {
      if (current()) showOperationError('merge pdf', cause)
    }
  }, [blurActiveTextEditor, canAssemble, discardFreshAnnotations, flushBodyDrafts, invalidatePagesAfterStructureChange, queueMutation, showOperationError])

  // Toolbar and shortcut rotation remain view-only; persistent page rotation is
  // triggered explicitly from the Page Organizer panel.
  const rotateBy = useCallback((degrees: 90 | 270) => {
    setRotation(value => ((value + degrees) % 360) as PdfRotation)
  }, [])
  const focusPageInput = useCallback(() => {
    capturePreviousFocus()
    focusPageInputRef.current?.()
  }, [capturePreviousFocus])
  const isFindOpen = useCallback(() => findOpenRef.current, [])
  usePdfViewShortcuts({
    rootRef,
    scrollRef,
    setLayoutMode,
    toggleFit,
    rotateBy,
    focusPageInput,
    openFind,
    isFindOpen,
    closeFind,
    zoomInPdf,
    zoomOutPdf,
    zoomResetPdf,
  })

  const preserveViewForReload = useCallback((targetPath: string = filePath) => {
    const scroller = scrollRef.current
    const { zoom, layout: currentLayout, fitMode: currentFitMode } = getViewportSnapshot()
    const snapshot: PdfViewStateSnapshot = {
      currentPage: currentPageRef.current,
      scrollTop: scroller ? scroller.scrollTop : scrollPosRef.current.top,
      scrollLeft: scroller ? scroller.scrollLeft : scrollPosRef.current.left,
      rotation: rotationRef.current,
      layout: currentLayout,
      fitMode: currentFitMode,
      zoom,
      organizerOpen: organizerOpenRef.current,
    }
    pendingReloadViewRef.current = { filePath: targetPath, snapshot }
    if (pagesRef.current.length > 0) {
      pdfViewStateCache.set(targetPath, snapshot)
    }
  }, [filePath, getViewportSnapshot])
  const requestReload = useCallback(() => setReloadToken(value => value + 1), [])
  const handleSaveJournalState = useCallback(({ canUndo, canRedo }: { canUndo: boolean; canRedo: boolean }) => {
    canUndoEditRef.current = canUndo
    canRedoEditRef.current = canRedo
    setCanUndoEdit(canUndo)
    setCanRedoEdit(canRedo)
  }, [])
  const getPageCount = useCallback(() => pagesRef.current.length, [])
  const { saving, saveInlineText, saveAsDocument, exportDocument } = usePdfSave({
    filePath, language, hasSignatures, canCopy, clientRef, dirtyRef, baselineRef, pendingConflictReloadRef,
    editEpochRef, queuedEditsRef, mutationQueueRef, hasUncommittedText, hasPendingCommentDraft,
    discardFreshAnnotations, blurActiveTextEditor, flushCommentDraft, flushBodyDrafts,
    preserveViewForReload, requestReload, getPageCount,
    onSaveSuccess, onJournalState: handleSaveJournalState, onRegisterSave,
  })

  const runSaveAs = useCallback(() => {
    void saveAsDocument().catch((cause: unknown) => {
      if (cause instanceof MuPdfClientError && ['save-cancelled', 'save-unavailable', 'stale-document'].includes(cause.code)) return
      console.warn('[PdfViewer] Save As did not complete:', cause)
    })
  }, [saveAsDocument])

  useEffect(() => registerActiveEditorCommands({
    ownsNonEditableDocument: true,
    saveAs: async () => {
      try {
        await saveAsDocument()
      } catch (cause: unknown) {
        if (cause instanceof MuPdfClientError && ['save-cancelled', 'save-unavailable', 'stale-document'].includes(cause.code)) return
        console.warn('[PdfViewer] Save As did not complete:', cause)
      }
    },
  }), [saveAsDocument])

  const runExport = useCallback((format: PdfExportFormat, pageIndices?: number[]) => {
    const targets = pageIndices && pageIndices.length > 0
      ? pageIndices
      : selectedOrganizerPages.length > 0
        ? selectedOrganizerPages
        : pagesRef.current.length > 0
          ? [Math.min(Math.max(currentPageRef.current - 1, 0), pagesRef.current.length - 1)]
          : []
    if (targets.length === 0) return
    void exportDocument({ format, pageIndices: targets }).catch((cause: unknown) => {
      if (cause instanceof MuPdfClientError && ['export-cancelled', 'save-cancelled', 'save-unavailable', 'stale-document'].includes(cause.code)) return
      console.warn('[PdfViewer] Export did not complete:', cause)
    })
  }, [exportDocument, selectedOrganizerPages])

  // Dedicated PDF print pipeline: flush active inline drafts, render all pages
  // sequentially at print DPI with active rotation and baked WAE annotations,
  // expose progress/cancel UI while preparing, and release all print blob URLs
  // + container on afterprint.
  useEffect(() => {
    const controller = createPdfPrintController({
      getClient: () => clientRef.current,
      getPages: () => pagesRef.current,
      getRotation: () => rotationRef.current,
      canPrint: () => canPrintRef.current,
      getScrollElement: () => scrollRef.current,
      flushBeforePrint: async () => {
        discardFreshAnnotations()
        blurActiveTextEditor()
        flushCommentDraft()
        flushBodyDrafts()
        await mutationQueueRef.current
      },
      onProgress: (progress) => setPrintProgress(progress),
      onError: (cause) => {
        if (cause instanceof MuPdfClientError && cause.code === 'print-not-permitted') {
          void alertDialog(pdfMessage(language, 'printNotPermitted'))
          return
        }
        console.error('[PdfViewer] Print failed:', cause)
        void alertDialog(pdfMessage(language, 'printFailed'))
      },
    })
    printControllerRef.current = controller
    onRegisterPrint?.(controller.triggerPrint)
    return () => {
      if (printControllerRef.current === controller) {
        printControllerRef.current = null
      }
      setPrintProgress(null)
      onRegisterPrint?.(null)
      controller.dispose()
    }
  }, [blurActiveTextEditor, discardFreshAnnotations, filePath, flushBodyDrafts, flushCommentDraft, language, onRegisterPrint, reloadToken])

  const cancelPrint = useCallback(() => {
    printControllerRef.current?.cancelPrint()
  }, [])

  const printDialogTitleId = useId()
  const printDialogRef = useModalDialog<HTMLDivElement>({
    open: Boolean(printProgress),
    onClose: cancelPrint,
    initialFocus: 'first',
  })

  usePdfBridgeAdapter({
    filePath, pages, canAnnotate, canEdit, canCopy, clientRef, pagesRef, currentPageRef, annotationsRef, bodyDraftsRef, editEpochRef,
    queuedEditsRef, mutationQueueRef, bodyEditedPagesRef, forcedRerenderRef, textLayersRef,
    renderTargetsRef, refreshTextLayer: invalidateAndRefreshTextLayer,
    setTextLayerVersion, setRenderDispatchTick, applyMutationResult, setDirty,
    onJournalState: handleSaveJournalState, eligibleFontFaces,
    selectFontFace, upsertText, withWorkerTextFonts, withWorkerBatchTextFonts, goToPage, locateRegion,
  })

  useEffect(() => {
    setLocateHighlight(null)
  }, [filePath, reloadToken])

  useEffect(() => {
    if (!locateHighlight) {
      return
    }
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        clearLocateHighlight()
      }
    }
    const scroller = scrollRef.current
    const handlePointerDown = () => {
      clearLocateHighlight()
    }
    window.addEventListener('keydown', handleKeyDown)
    if (scroller) {
      scroller.addEventListener('pointerdown', handlePointerDown)
    }
    return () => {
      window.removeEventListener('keydown', handleKeyDown)
      if (scroller) {
        scroller.removeEventListener('pointerdown', handlePointerDown)
      }
    }
  }, [clearLocateHighlight, locateHighlight])

  useEffect(() => {
    const unsubscribe = documentBridge.subscribeDocumentEvents((event) => {
      if (event.engine !== 'pdf' || event.type !== 'operation-applied') {
        return
      }
      const page = event.position?.page
      if (typeof page !== 'number' || !Number.isFinite(page)) {
        return
      }
      try {
        goToPage(page)
      } catch (cause) {
        console.warn('[PdfViewer] Best-effort PDF page navigation failed:', cause)
      }
    })
    return unsubscribe
  }, [goToPage])

  useEffect(() => {
    const unsubscribe = documentBridge.subscribeDocumentEvents((event) => {
      if (event.engine !== 'pdf' || event.type !== 'cursor-moved') {
        return
      }
      const expectedVersion = `${filePath}:${documentBridge.getDocumentGeneration()}:${editEpochRef.current}`
      if (event.docVersion !== undefined && event.docVersion !== expectedVersion) {
        return
      }
      const page = event.position?.page
      const totalPages = pagesRef.current.length
      if (typeof page !== 'number' || !Number.isInteger(page) || page < 1 || (totalPages > 0 && page > totalPages)) {
        return
      }
      if (event.bbox) {
        locateRegion({ page, bbox: event.bbox })
        return
      }
      if (event.text && event.text.trim().length > 0 && clientRef.current && typeof clientRef.current.searchText === 'function') {
        const activeClient = clientRef.current
        const matchIndex = event.matchIndex ?? 0
        void activeClient.searchText(event.text.trim(), { startPage: page, endPage: page })
          .then((result) => {
            if (clientRef.current !== activeClient) {
              return
            }
            const selected = result.matches[matchIndex]
            if (selected && selected.rects.length > 0) {
              locateRegion({ page, rects: selected.rects })
              return
            }
            locateRegion({ page })
          })
          .catch((cause: unknown) => {
            console.warn('[PdfViewer] Failed to resolve cursor-moved searchText:', cause)
          })
        return
      }
      locateRegion({ page })
    })
    return unsubscribe
  }, [filePath, locateRegion])

  useEffect(() => {
    const tracker = deferredUserEditTrackerRef.current
    if (!tracker) return
    tracker.reset()
    const detach = tracker.attach()
    return () => {
      detach()
      tracker.reset()
    }
  }, [filePath, reloadToken])

  // 用户在图片选择对话框点取消时，重置工具栏图片按钮选中态
  useEffect(() => {
    const input = fileInputRef.current
    if (!input) return
    const handleCancel = () => {
      setCurrentTool((tool) => (tool === 'image' ? null : tool))
    }
    input.addEventListener('cancel', handleCancel)
    return () => input.removeEventListener('cancel', handleCancel)
  }, [])

  // 透明文字层的字体与 PDF 内嵌字体不同：按行实测自然宽并 scaleX 拉齐 bbox，
  // 让划选高亮/光标尽量贴合底图文字（兼容比底图宽或窄的字体，以及虚拟化滚入的行）
  useLayoutEffect(() => {
    const root = rootRef.current
    if (!root) return
    alignPdfTextLines(root)
  }, [displayWidth, rotation, textLayerVersion, pages.length, textViewport])

  useLayoutEffect(() => {
    const element = scrollRef.current
    const justRestored = justRestoredScrollRef.current
    justRestoredScrollRef.current = false
    const skipRescale = Boolean(pendingScrollRestoreRef.current) || scrollRestoredInCommitRef.current || justRestored
    scrollRestoredInCommitRef.current = false
    const snapshot = lastScrollViewportRef.current
    const jumpAnchor = pendingJumpAnchorRef.current
    pendingJumpAnchorRef.current = null
    const previous = previousGeometryRef.current
    previousGeometryRef.current = pages.length > 0
      ? { displayWidth, layout, rotation, pages, pageBands }
      : null
    if (!element) return
    if (
      !skipRescale
      && previous
      && pages.length > 0
      && previous.displayWidth > 0
      && previous.displayWidth !== displayWidth
      && previous.rotation === rotation
      && previous.pages === pages
    ) {
      const scrollTopBefore = snapshot.clientHeight > 0 ? snapshot.scrollTop : element.scrollTop
      const scrollLeftBefore = snapshot.clientWidth > 0 ? snapshot.scrollLeft : element.scrollLeft
      const clientHeightBefore = snapshot.clientHeight > 0 ? snapshot.clientHeight : element.clientHeight
      const clientWidthBefore = snapshot.clientWidth > 0 ? snapshot.clientWidth : element.clientWidth
      const anchor = jumpAnchor ?? capturePdfScrollAnchor(
        previous.pageBands,
        scrollTopBefore,
        clientHeightBefore,
        currentPageRef.current - 1,
      )
      if (anchor) {
        element.scrollTop = resolvePdfScrollTop(
          pageBands,
          anchor,
          element.clientHeight,
          element.scrollHeight,
        )
        anchoredPageRef.current = {
          pageNumber: Math.min(Math.max(anchor.pageIndex + 1, 1), pages.length),
          scrollTop: element.scrollTop,
        }
      }
      element.scrollLeft = resolvePdfScrollLeft(
        scrollLeftBefore,
        clientWidthBefore,
        previous.displayWidth,
        displayWidth,
        previous.layout,
        layout,
      )
      scrollPosRef.current = { top: element.scrollTop, left: element.scrollLeft }
    }
    lastScrollViewportRef.current = {
      scrollTop: element.scrollTop,
      scrollLeft: element.scrollLeft,
      clientHeight: element.clientHeight,
      clientWidth: element.clientWidth,
    }
  }, [displayWidth, layout, pageBands, pages, rotation, loading])

  // Clear any unconsumed jump anchor when goToPage did not alter displayWidth
  // (e.g. same-orientation page jump in fit-page mode).
  useEffect(() => {
    pendingJumpAnchorRef.current = null
  }, [currentPage])

  const selectedText = selectedAnnotId
    ? annotations.find((record): record is PdfTextAnnotationRecord => (
        record.id === selectedAnnotId && record.type === 'text'
      ))
    : undefined
  const selectedImage = selectedAnnotId
    ? annotations.find((record): record is PdfUiImageAnnotation => (
        record.id === selectedAnnotId && record.type === 'image'
      ))
    : undefined
  const reviewAnnotations = useMemo(
    () => annotations.filter(isReviewAnnotation),
    [annotations],
  )
  const selectedReviewAnnotation = selectedAnnotId
    ? reviewAnnotations.find((record) => record.id === selectedAnnotId)
    : undefined
  const isReviewToolActive = editMode && (isMarkupTool(currentTool) || currentTool === 'note')

  return (
    <div
      ref={rootRef}
      tabIndex={-1}
      data-manages-document-zoom
      className="pdf-viewer-panel relative flex h-full min-h-0 flex-col focus:outline-none"
      onCopy={(event) => {
        if (!canCopy && !isEditableTarget(event.target)) {
          event.preventDefault()
          event.stopPropagation()
        }
      }}
    >
      <div data-pdf-print-hide className="shrink-0">
        <PdfToolbar
          currentPage={currentPage}
          totalPages={pages.length}
          percent={displayPercent}
          fitMode={fitMode}
          layout={layout}
          editMode={editMode}
          editEnabled={(canAnnotate || canEdit) && !loading && !saving}
          canAnnotate={canAnnotate}
          canEdit={canEdit}
          currentTool={currentTool}
          fontSize={editFontSize}
          fontWeight={editFontBold ? 700 : 400}
          fontItalic={editFontItalic}
          fontUnderline={editFontUnderline}
          fontColor={editFontColor}
          fontFamily={editFontFamily}
          fontFaces={eligibleFontFaces}
          canUndoEdit={canUndoEdit}
          canRedoEdit={canRedoEdit}
          canDeleteSelection={Boolean((selectedAnnotId && canAnnotate) || (selectedPageImage && canEdit))}
          canReplaceImage={Boolean((selectedPageImage && canEdit) || (selectedImage && canAnnotate))}
          organizerOpen={organizerOpen}
          sidebarTab={sidebarTab}
          annotationsOpen={annotationsOpen}
          annotationCount={reviewAnnotations.length}
          markupColor={selectedReviewAnnotation?.color ?? markupColor}
          canSaveAs={!loading && !saving && pages.length > 0}
          canExport={canCopy && !loading && !saving && pages.length > 0}
          onPrevPage={() => goToPage(stepPdfPage(currentPageRef.current, -1, layout))}
          onNextPage={() => goToPage(stepPdfPage(currentPageRef.current, 1, layout))}
          onGoToPage={goToPage}
          onZoomIn={zoomInPdf}
          onZoomOut={zoomOutPdf}
          onZoomReset={zoomResetPdf}
          onFitPage={() => toggleFit('page')}
          onFitWidth={() => toggleFit('width')}
          onRotateLeft={() => rotateBy(270)}
          onRotateRight={() => rotateBy(90)}
          onLayoutSingle={() => setLayoutMode('single')}
          onLayoutTwo={() => setLayoutMode('two')}
          onToggleOrganizer={() => {
            if (organizerOpen && sidebarTab === 'thumbnails') {
              setOrganizerOpen(false)
            } else {
              setSidebarTab('thumbnails')
              setOrganizerOpen(true)
            }
          }}
          onToggleOutline={() => {
            if (organizerOpen && sidebarTab === 'outline') {
              setOrganizerOpen(false)
            } else {
              setSidebarTab('outline')
              setOrganizerOpen(true)
            }
          }}
          onToggleAnnotations={() => setAnnotationsOpen((value) => !value)}
          onToggleEditMode={() => {
            if (!canAnnotate && !canEdit) {
              void alertDialog(pdfMessage(language, 'readOnly'))
              return
            }
            setEditMode((value) => !value)
            setCurrentTool(null)
            setSelectedAnnotationId(null)
          }}
          onSetTool={(tool) => {
            discardFreshAnnotations()
            blurActiveTextEditor()
            flushBodyDrafts()
            selectPageImage(null)
            setCurrentTool(tool)
          }}
          onSetMarkupColor={(color) => {
            setMarkupColor(color)
            if (selectedReviewAnnotation && canAnnotate) {
              handleUpdateReviewAnnotation(selectedReviewAnnotation.id, { color }, selectedReviewAnnotation.pageIndex)
            }
          }}
          onSetFontFamily={(family) => {
            setEditFontFamily(family)
            if (selectedText) {
              const face = selectFontFace(family, editStyleRef.current.bold, editStyleRef.current.italic)
              updateSelectedText({ font: fontDescriptor(face) })
            }
          }}
          onSetFontSize={(fontSize) => {
            setEditFontSize(fontSize)
            updateSelectedText({ fontSize })
          }}
          onToggleBold={toggleBold}
          onToggleItalic={toggleItalic}
          onToggleUnderline={toggleUnderline}
          onSetFontColor={(color) => {
            setEditFontColor(color)
            updateSelectedText((record) => ({
              ...record,
              color,
              lineSpans: record.lineSpans?.map((spans) => spans.map((span) => ({ ...span, color }))),
            }))
          }}
          onInsertImage={() => fileInputRef.current?.click()}
          onReplaceImage={handleTriggerReplaceImage}
          onDeleteSelection={removeSelectedAnnotation}
          onUndoEdit={undoEdit}
          onRedoEdit={redoEdit}
          findOpen={findOpen}
          onToggleFind={toggleFind}
          onSaveAs={runSaveAs}
          onExportPdf={() => runExport('pdf')}
          onExportPng={() => runExport('png')}
          onRegisterFocusPageInput={(focus) => { focusPageInputRef.current = focus }}
          onPageInputFocus={capturePreviousFocus}
          onCancelPageInput={restorePreviousFocus}
        />
      </div>

      <input
        ref={fileInputRef}
        type="file"
        accept="image/png,image/jpeg,image/webp"
        className="hidden"
        onChange={(event) => {
          const file = event.target.files?.[0]
          if (file) void handleImageFile(file)
          event.target.value = ''
        }}
      />
      <input
        ref={replaceImageInputRef}
        type="file"
        accept="image/png,image/jpeg,image/webp"
        className="hidden"
        data-testid="pdf-replace-image-input"
        onChange={(event) => {
          const file = event.target.files?.[0]
          if (file) void handleReplaceImageFile(file)
          else pendingReplaceTargetRef.current = null
          event.target.value = ''
        }}
      />
      <input
        ref={mergePdfInputRef}
        type="file"
        accept="application/pdf"
        className="hidden"
        data-testid="pdf-merge-input"
        onChange={(event) => {
          const file = event.target.files?.[0]
          if (file) void handleMergePdfFile(file)
          event.target.value = ''
        }}
      />

      {workerWarning && (
        <p role="status" data-pdf-print-hide className="shrink-0 border-b px-3 py-1.5 text-xs">
          {pdfMessage(language, workerWarning === 'fatal' ? 'workerDegraded' : 'workerEditsKept')}
        </p>
      )}
      {(hasSignatures || (!loading && pages.length > 0 && !canAnnotate && !canEdit)) && (
        <div data-pdf-print-hide className="shrink-0 border-b border-amber-300/70 bg-amber-50 px-3 py-1.5 text-xs text-amber-950 dark:border-amber-700/60 dark:bg-amber-950/35 dark:text-amber-100">
          {hasSignatures ? pdfMessage(language, 'signed') : pdfMessage(language, 'readOnly')}
        </div>
      )}

      <div className="flex min-h-0 flex-1 overflow-hidden">
        {organizerOpen && !loading && !error && pages.length > 0 && (
          <div
            data-testid="pdf-navigation-sidebar"
            data-pdf-print-hide="true"
            className="flex w-56 shrink-0 flex-col border-r border-black/10 bg-background dark:border-white/10"
          >
            <div
              role="tablist"
              aria-label={t('pdfViewer.toolbarOrganizer')}
              className="grid shrink-0 grid-cols-2 border-b border-black/10 p-1 dark:border-white/10"
            >
              <button
                type="button"
                role="tab"
                aria-selected={sidebarTab === 'thumbnails'}
                data-testid="pdf-sidebar-tab-thumbnails"
                className={cn(
                  'rounded-[4px] px-2 py-1 text-xs font-medium transition-colors',
                  sidebarTab === 'thumbnails'
                    ? 'bg-black/[0.08] text-foreground dark:bg-white/[0.12]'
                    : 'text-muted-foreground hover:bg-black/[0.04] hover:text-foreground dark:hover:bg-white/[0.06]',
                )}
                onClick={() => setSidebarTab('thumbnails')}
              >
                {t('pdfViewer.sidebarThumbnailsTab')}
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={sidebarTab === 'outline'}
                data-testid="pdf-sidebar-tab-outline"
                className={cn(
                  'rounded-[4px] px-2 py-1 text-xs font-medium transition-colors',
                  sidebarTab === 'outline'
                    ? 'bg-black/[0.08] text-foreground dark:bg-white/[0.12]'
                    : 'text-muted-foreground hover:bg-black/[0.04] hover:text-foreground dark:hover:bg-white/[0.06]',
                )}
                onClick={() => setSidebarTab('outline')}
              >
                {t('pdfViewer.sidebarOutlineTab')}
              </button>
            </div>
            {sidebarTab === 'thumbnails' ? (
              <PdfPageOrganizer
                embedded
                pages={pages}
                currentPage={currentPage}
                selectedPages={selectedOrganizerPages}
                canAssemble={canAssemble}
                canExport={canCopy}
                busy={saving}
                clientRef={clientRef}
                thumbnailVersion={thumbnailVersion}
                thumbnailPageVersions={thumbnailPageVersions}
                rotation={rotation}
                onSelectPages={setSelectedOrganizerPages}
                onGoToPage={goToPage}
                onInsertBlankPage={handleInsertBlankPage}
                onMergePdf={handleTriggerMergePdf}
                onRotatePages={rotatePagesPersistent}
                onDeletePages={handleDeletePages}
                onReorderPages={handleReorderPages}
                onExportPages={(format, indices) => runExport(format, indices)}
              />
            ) : (
              <PdfOutlinePanel
                items={outlineItems}
                loading={outlineLoading}
                currentPage={currentPage}
                onGoToPage={goToPage}
              />
            )}
          </div>
        )}
        <div className="relative flex min-h-0 flex-1 flex-col">
          {findOpen && (
            <div data-pdf-print-hide>
              <PdfFindBar
                query={findQuery}
                searching={findSearching}
                activeIndex={findActiveIndex}
                totalMatches={findMatches.length}
                truncated={findTruncated}
                hasSelectableText={findHasSelectableText}
                inputRef={findInputRef}
                onQueryChange={setFindQuery}
                onPrevMatch={() => stepSearchMatch(-1)}
                onNextMatch={() => stepSearchMatch(1)}
                onClose={closeFind}
              />
            </div>
          )}
          <div
            ref={scrollRef}
            tabIndex={0}
            className="relative min-h-0 flex-1 overflow-auto bg-muted/30 p-4 outline-none [scrollbar-gutter:stable]"
            data-pdf-scroll-container
          >
            {error ? (
              <LiveFeedback
                variant="error"
                className="flex h-full flex-col items-center justify-center gap-2 p-6 text-center text-sm text-destructive"
              >
                <p className="font-medium">{t('pdfViewer.cannotLoadPdf')}</p>
                <p className="max-w-xl text-xs opacity-80">{error}</p>
                {errorCode === 'password-cancelled' && (
                  <button
                    type="button"
                    data-testid="pdf-retry-unlock"
                    className="mt-2 rounded-md border border-border bg-background px-3 py-1.5 text-xs font-medium text-foreground shadow-xs hover:bg-muted"
                    onClick={requestReload}
                  >
                    {pdfMessage(language, 'retryUnlock')}
                  </button>
                )}
              </LiveFeedback>
            ) : loading ? (
              <div className="flex h-full items-center justify-center text-sm text-muted-foreground">
                <WaitingText text={t('pdfViewer.loadingPdf')} />
              </div>
            ) : (
              <div
                data-pdf-pages-list
                className={cn(
                  'mx-auto gap-4',
                  layout === 'two' ? 'grid grid-cols-2 items-start' : 'flex flex-col',
                )}
                style={{ width: layout === 'two' ? displayWidth * 2 + PAGE_GAP : displayWidth }}
              >
                {pages.map((page, pageIndex) => {
                  const view = pdfViewSize(page, rotation)
                  const pageHeight = Math.max(64, Math.round(displayWidth * view.height / view.width))
                  const canonicalWidth = rotation === 90 || rotation === 270 ? pageHeight : displayWidth
                  const canonicalHeight = rotation === 90 || rotation === 270 ? displayWidth : pageHeight
                  // 缓存按当前 rotation 命中；旋转瞬间若新位图未就绪，直接复用
                  // 已缓存的同页旧图（配合 CSS rotate 立即显示），避免卡顿。
                  // 离屏页（视口 + 1~2 页缓冲带之外）卸载画布，保留定高占位容器以维持精确滚动几何。
                  const isSelectionPinned = isPageInPinnedSpan(pageIndex, pinnedSelectionSpan)
                  const isPageMounted = mountedPages.has(pageIndex) || isSelectionPinned
                  const rendered = isPageMounted ? renderedPagesRef.current.get(pageIndex) : undefined
                  const textLayer = isPageMounted ? textLayersRef.current.get(pageIndex) : undefined
                  const pageLinks = isPageMounted ? pageLinksRef.current.get(pageIndex) : undefined
                  const pageMatches = isPageMounted ? findMatchesByPage.get(pageIndex) : undefined
                  const pageAnnotations = isPageMounted
                    ? (annotationsByPage.get(pageIndex) ?? EMPTY_PAGE_ANNOTATIONS)
                    : EMPTY_PAGE_ANNOTATIONS
                  const textEntryVisible = (entry: PdfNormalizedRect) =>
                    isSelectionPinned
                    || isPdfTextInVisibleBand(entry, rotation, pageBands[pageIndex], textViewport, TEXT_LAYER_BUFFER)
                  const hoveredLinkIndex = !editMode && hoveredPageLink?.pageIndex === pageIndex
                    ? hoveredPageLink.linkIndex
                    : null
                  const hitTestPageLink = (element: HTMLElement, clientX: number, clientY: number): number => {
                    if (editMode || !pageLinks || pageLinks.length === 0) return -1
                    const rect = element.getBoundingClientRect()
                    if (rect.width <= 0 || rect.height <= 0) return -1
                    const viewX = (clientX - rect.left) / rect.width
                    const viewY = (clientY - rect.top) / rect.height
                    if (viewX < 0 || viewX > 1 || viewY < 0 || viewY > 1) return -1
                    const canonicalPoint = pdfViewToCanonicalPoint({ x: viewX, y: viewY }, rotation)
                    return findPdfPageLinkIndexAtPoint(pageLinks, canonicalPoint)
                  }
                  return (
                    <div
                      key={`${filePath}-${pageIndex}`}
                      data-page-num={pageIndex + 1}
                      className="relative w-full overflow-hidden bg-white shadow-md"
                      style={{
                        height: pageHeight,
                        cursor: hoveredLinkIndex !== null ? 'pointer' : undefined,
                      }}
                      onPointerMove={(event) => {
                        if (editMode || !pageLinks || pageLinks.length === 0) return
                        if (event.buttons !== 0) {
                          if (hoveredPageLink?.pageIndex === pageIndex) {
                            setHoveredPageLink(null)
                          }
                          return
                        }
                        const target = event.target as HTMLElement | null
                        if (target?.closest('[data-annot-id], button, a, input, textarea, [contenteditable="true"]')) {
                          if (hoveredPageLink?.pageIndex === pageIndex) {
                            setHoveredPageLink(null)
                          }
                          return
                        }
                        const nextIndex = hitTestPageLink(event.currentTarget, event.clientX, event.clientY)
                        if (nextIndex >= 0) {
                          if (hoveredPageLink?.pageIndex !== pageIndex || hoveredPageLink.linkIndex !== nextIndex) {
                            setHoveredPageLink({ pageIndex, linkIndex: nextIndex })
                          }
                        } else if (hoveredPageLink?.pageIndex === pageIndex) {
                          setHoveredPageLink(null)
                        }
                      }}
                      onPointerLeave={() => {
                        if (hoveredPageLink?.pageIndex === pageIndex) {
                          setHoveredPageLink(null)
                        }
                      }}
                      onPointerDown={(event) => {
                        if (editMode || event.button !== 0 || !pageLinks || pageLinks.length === 0) return
                        linkPointerDownRef.current = { pageIndex, x: event.clientX, y: event.clientY }
                      }}
                      onClick={(event) => {
                        if (editMode || !pageLinks || pageLinks.length === 0) return
                        const start = linkPointerDownRef.current
                        linkPointerDownRef.current = null
                        if (event.detail > 1) return
                        const target = event.target as HTMLElement | null
                        if (target?.closest('[data-annot-id], button, a, input, textarea, [contenteditable="true"]')) return
                        if (start && (
                          start.pageIndex !== pageIndex
                          || Math.hypot(event.clientX - start.x, event.clientY - start.y) > PDF_LINK_CLICK_DRAG_THRESHOLD_PX
                        )) {
                          return
                        }
                        if (hasNonEmptyWindowSelection()) return
                        const hitIndex = hitTestPageLink(event.currentTarget, event.clientX, event.clientY)
                        if (hitIndex < 0) return
                        const link = pageLinks[hitIndex]
                        if (!link) return
                        event.preventDefault()
                        if (link.kind === 'internal') {
                          goToPage(
                            link.pageIndex + 1,
                            link.destY !== undefined ? { normalizedY: link.destY } : undefined,
                          )
                        } else {
                          handleOpenExternalLink(link.url)
                        }
                      }}
                    >
                      {!isPageMounted ? (
                        <div
                          data-pdf-page-placeholder={pageIndex + 1}
                          className="h-full w-full"
                          aria-hidden="true"
                        />
                      ) : rendered ? (
                        (() => {
                          const delta = (((rotation - rendered.rotation) % 360) + 360) % 360 as PdfRotation
                          return (
                            <PdfPageCanvas
                              rendered={rendered}
                              pageNumber={pageIndex + 1}
                              delta={delta}
                              displayWidth={displayWidth}
                              pageHeight={pageHeight}
                              ariaLabel={t('pdfViewer.pageNumber', { number: pageIndex + 1 })}
                            />
                          )
                        })()
                      ) : (
                        <div className="flex h-full w-full items-center justify-center text-xs text-muted-foreground">
                          <WaitingText text={t('pdfViewer.renderingPage', { number: pageIndex + 1 })} />
                        </div>
                      )}

                      {isPageMounted && pageMatches && pageMatches.length > 0 && (
                        <PdfMatchHighlightLayer
                          pageIndex={pageIndex}
                          matches={pageMatches}
                          activeMatchIndex={findActiveIndex}
                          rotation={rotation}
                        />
                      )}

                      {isPageMounted && locateHighlight && locateHighlight.pageIndex === pageIndex && (
                        <PdfLocateHighlightLayer
                          pageIndex={pageIndex}
                          rects={locateHighlight.rects}
                          rotation={rotation}
                        />
                      )}

                      {isPageMounted && (
                      <div
                        className="absolute inset-0"
                        data-edit-page={pageIndex}
                        style={{
                          cursor: editMode && (currentTool === 'text' || isMarkupTool(currentTool))
                            ? 'text'
                            : editMode && currentTool === 'note'
                              ? 'crosshair'
                              : 'default',
                          pointerEvents: editMode ? 'auto' : 'none',
                        }}
                        onPointerDown={(event) => {
                          if (!editMode) return
                          const target = event.target as HTMLElement
                          if (target.closest('[data-annot-id]')) return
                          if (currentTool !== 'text' && target.closest('[data-pdf-page-image], [data-pdf-page-image-actions]')) return
                          if (isMarkupTool(currentTool)) return
                          if (currentTool === 'note') {
                            blurActiveTextEditor()
                            event.preventDefault()
                            const rect = event.currentTarget.getBoundingClientRect()
                            addNoteAnnotation(
                              pageIndex,
                              (event.clientX - rect.left) / rect.width,
                              (event.clientY - rect.top) / rect.height,
                              rect.width,
                              rect.height,
                            )
                            return
                          }
                          if (currentTool !== 'text') {
                            discardFreshAnnotations()
                            flushBodyDrafts()
                            setSelectedAnnotationId(null)
                            selectPageImage(null)
                            return
                          }
                          blurActiveTextEditor()
                          event.preventDefault()
                          const rect = event.currentTarget.getBoundingClientRect()
                          addTextAnnotation(
                            pageIndex,
                            (event.clientX - rect.left) / rect.width,
                            (event.clientY - rect.top) / rect.height,
                            rect.width,
                            rect.height,
                          )
                        }}
                        onPointerUp={(event) => {
                          if (!editMode || !isMarkupTool(currentTool)) return
                          createMarkupFromSelection(pageIndex, event.currentTarget)
                        }}
                      >
                        <div
                          className="absolute left-0 top-0"
                          style={canonicalLayerStyle(rotation, displayWidth, pageHeight)}
                        >
                          {/* 浏览模式：PDF 内部跳转与安全外部 URL 链接视觉与键盘聚焦层（置于文字层下方且不拦截划选拖拽） */}
                          {!editMode && pageLinks && pageLinks.length > 0 && (
                            <PdfPageLinkLayer
                              pageIndex={pageIndex}
                              links={pageLinks}
                              editMode={editMode}
                              hoveredLinkIndex={hoveredLinkIndex}
                              onNavigateInternal={goToPage}
                              onOpenExternal={handleOpenExternalLink}
                              formatInternalTitle={(pageNumber) => t('pdfViewer.linkGoToPage', { number: pageNumber })}
                            />
                          )}
                          {/* 透明可选文字层：浏览模式或批注划选模式可鼠标划选 PDF 原文 */}
                          {textLayer && (
                            <PdfSelectableTextLayer
                              pageIndex={pageIndex}
                              lines={textLayer.lines}
                              editMode={editMode}
                              allowSelection={editMode && isMarkupTool(currentTool)}
                              canCopy={canCopy}
                              canonicalWidth={canonicalWidth}
                              canonicalHeight={canonicalHeight}
                              textEntryVisible={textEntryVisible}
                              documentSelected={documentSelectAllActive}
                              cursorOverride={hoveredLinkIndex !== null ? 'pointer' : undefined}
                            />
                          )}
                          {/* 编辑模式：可点击选中并删除或替换 PDF 原有内嵌图片（层级低于正文，不遮挡图上文字） */}
                          {editMode && canEdit && !isReviewToolActive && textLayer && textLayer.images?.length > 0 && (
                            <PdfPageImageLayer pageIndex={pageIndex} images={textLayer.images}
                              selectedIndex={selectedPageImage?.pageIndex === pageIndex ? selectedPageImage.index : null}
                              interactive={currentTool !== 'text'}
                              imageLabel={t('pdfViewer.toolbarImageTool')}
                              deleteLabel={t('notepad.delete')} replaceLabel={t('pdfViewer.toolbarReplaceImage')}
                              onDelete={removeSelectedAnnotation} onReplace={handleTriggerReplaceImage}
                              onSelect={(index, rect) => {
                                blurActiveTextEditor()
                                flushBodyDrafts()
                                discardFreshAnnotations()
                                selectPageImage({ pageIndex, index, rect })
                              }}
                            />
                          )}
                          {/* 编辑模式：每个正文段落只有一个编辑入口，可跨行修改。 */}
                          {editMode && canEdit && !isReviewToolActive && textLayer && (
                            <PdfBodyEditLayer pageIndex={pageIndex} paragraphs={textLayer.paragraphs}
                              textEntryVisible={textEntryVisible} interactive={currentTool !== 'text'}
                              hint={t('pdfViewer.bodyEditHint')} onStart={startBodyParagraphEdit}
                            />
                          )}
                          {pageAnnotations.map((annotation) => {
                            const selected = selectedAnnotId === annotation.id
                            if (isReviewAnnotation(annotation)) {
                              return (
                                <PdfReviewAnnotationOverlay
                                  key={annotation.id}
                                  annotation={annotation}
                                  selected={selected}
                                  pointerEnabled={!isMarkupTool(currentTool)}
                                  editMode={editMode}
                                  onSelect={(record) => {
                                    selectAnnotation(record)
                                    setAnnotationsOpen(true)
                                  }}
                                  onPointerDown={editMode ? startAnnotationDrag : undefined}
                                />
                              )
                            }
                            const previewUrl = annotation.type === 'image' && isPageMounted
                              ? previewUrlsRef.current.get(annotation.id)
                              : undefined
                            const fontScale = canonicalWidth / page.width
                            const bodyDraft = bodyDraftsRef.current.get(annotation.id)
                            const isBodyDraft = Boolean(bodyDraft)
                            return (
                              <div
                                key={annotation.id}
                                data-annot-id={annotation.id}
                                data-pdf-body-draft={isBodyDraft ? 'true' : undefined}
                                className={cn(
                                  'absolute',
                                  isBodyDraft
                                    ? 'z-10 cursor-text'
                                    : editMode
                                      ? 'cursor-move'
                                      : annotation.type === 'text'
                                        ? 'cursor-text'
                                        : undefined,
                                  selected && 'ring-2 ring-[#0f6cbd] ring-offset-1 dark:ring-[#60a5fa]',
                                )}
                                style={{
                                  left: `${annotation.rect.x * 100}%`,
                                  top: `${annotation.rect.y * 100}%`,
                                  width: `${annotation.rect.width * 100}%`,
                                  height: `${annotation.rect.height * 100}%`,
                                  pointerEvents: editMode || annotation.type === 'text' ? 'auto' : 'none',
                                  cursor: !editMode && annotation.type === 'text' ? 'text' : undefined,
                                }}
                                onPointerDown={(event) => {
                                  if (!editMode) return
                                  startAnnotationDrag(event, annotation)
                                }}
                                onDoubleClick={() => {
                                  if (!editMode || annotation.type !== 'text') return
                                  enterTextAnnotationEdit(annotation.id, true)
                                }}
                              >
                                {annotation.type === 'text' ? (
                                  <PdfAnnotationText annotation={annotation} fontScale={fontScale} editMode={editMode}
                                    pageRotation={page.rotation ?? 0}
                                    boxWidthPx={annotation.rect.width * canonicalWidth}
                                    boxHeightPx={annotation.rect.height * canonicalHeight}
                                    draftBackground={bodyDraft ? (bodyDraft.backgroundColor ?? '#ffffff') : undefined}
                                    boxPaddingPx={annotation.baseline === undefined
                                      ? Math.min(4, (annotation.rect.width * page.width) / 8, (annotation.rect.height * page.height) / 8) * fontScale
                                      : undefined}
                                    onInput={(id) => {
                                      freshTextAnnotationsRef.current.delete(id)
                                      deferredUserEditTrackerRef.current?.recordUserEdit()
                                    }}
                                    onSave={saveInlineText} onFinish={finishTextAnnotationEdit}
                                  />
                                ) : previewUrl ? (
                                  <img src={previewUrl} alt="" className="h-full w-full object-fill" draggable={false} />
                                ) : (
                                  <div className="h-full w-full bg-muted/40" />
                                )}

                                {selected && !isBodyDraft && (
                                  <>
                                    {annotation.type === 'image' && (
                                      <button
                                        type="button"
                                        data-testid="pdf-image-annot-replace-btn"
                                        title={t('pdfViewer.toolbarReplaceImage')}
                                        aria-label={t('pdfViewer.toolbarReplaceImage')}
                                        className="absolute -top-8 right-0 z-20 flex h-6 w-6 items-center justify-center rounded-full bg-[#0f6cbd] text-white shadow hover:bg-[#0f6cbd]/90"
                                        onPointerDown={(event) => {
                                          event.preventDefault()
                                          event.stopPropagation()
                                        }}
                                        onClick={(event) => {
                                          event.preventDefault()
                                          event.stopPropagation()
                                          handleTriggerReplaceImage()
                                        }}
                                      >
                                        <RefreshCw className="h-3.5 w-3.5" />
                                      </button>
                                    )}
                                    {(['nw', 'n', 'ne', 'e', 'se', 's', 'sw', 'w'] as const).map((corner) => (
                                      <div
                                        key={corner}
                                        data-pdf-resize-handle
                                        className="pdf-annot-resize-handle absolute z-10 h-2 w-2 rounded-sm border border-white bg-[#0f6cbd] shadow dark:bg-[#60a5fa]"
                                        data-corner={corner}
                                        style={RESIZE_HANDLE_STYLES[corner]}
                                      />
                                    ))}
                                  </>
                                )}
                              </div>
                            )
                          })}
                        </div>
                      </div>
                      )}
                    </div>
                  )
                })}
              </div>
            )}
          </div>
        </div>
        {annotationsOpen && !loading && !error && pages.length > 0 && (
          <PdfAnnotationSidebar
            ref={annotationSidebarRef}
            annotations={reviewAnnotations}
            selectedId={selectedAnnotId}
            canAnnotate={canAnnotate}
            onSelect={(record) => selectAnnotation(record)}
            onGoToPage={goToPage}
            onUpdate={handleUpdateReviewAnnotation}
            onDelete={handleDeleteReviewAnnotation}
            onClose={() => setAnnotationsOpen(false)}
          />
        )}
      </div>

      {printProgress && (() => {
        const printPercent = printProgress.total > 0
          ? Math.min(100, Math.max(0, Math.round((printProgress.completed / printProgress.total) * 100)))
          : 0
        return (
          <div
            ref={printDialogRef}
            role="dialog"
            aria-modal="true"
            aria-labelledby={printDialogTitleId}
            tabIndex={-1}
            data-testid="pdf-print-progress"
            data-pdf-print-hide
            className="absolute inset-0 z-40 flex items-center justify-center bg-black/25 p-4 backdrop-blur-[1px] focus:outline-none"
          >
            <div className="flex w-full max-w-xs flex-col gap-3 rounded-xl border border-border bg-background p-4 text-sm shadow-lg">
              <div className="flex items-center justify-between gap-2">
                <span id={printDialogTitleId} className="font-medium text-foreground">
                  {pdfMessage(language, 'preparingPrint')}
                </span>
                <span aria-live="polite" className="tabular-nums text-xs text-muted-foreground">
                  {printProgress.completed}/{printProgress.total}
                </span>
              </div>
              <div
                role="progressbar"
                aria-labelledby={printDialogTitleId}
                aria-valuemin={0}
                aria-valuemax={100}
                aria-valuenow={printPercent}
                aria-valuetext={`${printProgress.completed}/${printProgress.total}`}
                className="h-1.5 w-full overflow-hidden rounded-full bg-muted"
              >
                <div
                  className="h-full bg-primary transition-[width] duration-150"
                  style={{ width: `${printPercent}%` }}
                />
              </div>
              <div className="flex justify-end">
                <button
                  type="button"
                  data-testid="pdf-print-cancel"
                  className="rounded-md border border-border bg-background px-3 py-1 text-xs font-medium text-foreground hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-1"
                  onClick={cancelPrint}
                >
                  {pdfMessage(language, 'cancelPrint')}
                </button>
              </div>
            </div>
          </div>
        )
      })()}
    </div>
  )
}
