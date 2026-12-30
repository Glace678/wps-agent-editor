import { usePresentationThumbnailResize } from './use-presentation-thumbnail-resize'
import { PresentationInlineField, usePresentationInlineField } from './PresentationInlineField'
import { PresentationNotesPane, usePresentationNotes } from './PresentationNotesPane'
import { desktopApi } from '@/platform'
import { PptxViewer } from '@aiden0z/pptx-renderer'
import { ArrowDown, ArrowUp, ChevronDown, ChevronLeft, ChevronRight, Copy, FileText, LoaderCircle, MoveHorizontal, PanelLeftClose, PanelLeftOpen, Pencil, Plus, Presentation, Printer, RefreshCw, StickyNote, Trash2 } from 'lucide-react'
import * as DropdownMenu from '@radix-ui/react-dropdown-menu'
import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type MouseEvent as ReactMouseEvent } from 'react'
import { TooltipProvider } from '@/components/ui/tooltip'
import { useTranslation } from '@/lib/i18n/runtime'
import { isImeComposing } from '@/lib/ime'
import { hasOpenModalDialog } from '@/lib/use-modal-dialog'
import { isWindowEffectivelyHidden, subscribeWindowOccluded } from '@/lib/window-events'
import { WaitingText } from '@/components/ui/animated-ellipsis'
import { cn } from '@/lib/utils'
import { PresentationFileSession } from '../utils/presentation-file-session'
import { getExtension, invalidatePreparedFileCache } from '../utils/file-io'
import { editableTextOnSlide } from '../utils/presentation-editable-index'
import { documentBridge } from '../agent/document-bridge'
import type { PresentationDocumentBridgeAdapter, PresentationSlideSnapshot } from '@/types/document'
import { createPresentationPrintController } from '../presentation-print'
import { usePresentationFileActions } from './use-presentation-file-actions'
import { PresentationEditDialog, type PresentationEditDialogMode } from './PresentationEditDialog'
import './presentation-viewer.css'
import { DEFAULT_THUMBNAIL_PANE_WIDTH, MAX_THUMBNAIL_PANE_WIDTH, MAX_ZOOM, MIN_PRESENTATION_STAGE_WIDTH, MIN_THUMBNAIL_PANE_WIDTH, MIN_ZOOM, PRESENTATION_CONTROLS_HIDE_MS, THUMBNAIL_PANE_STORAGE_KEY, THUMBNAIL_RESIZER_WIDTH, WHEEL_NAVIGATION_IDLE_MS, WHEEL_NAVIGATION_THRESHOLD, ZOOM_STEP, clamp, isEditableTarget, presentationMenuContentClass, presentationMenuItemClass, readStoredThumbnailPaneWidth } from '../utils/presentation-viewer-constants'
import { buildPresentationOutline, parseOutlineSlides } from '../utils/presentation-outline'
import { registerDocumentZoomOverride } from '@/components/layout/modules/DocumentZoom'
import {
  WHEEL_ZOOM_GESTURE_IDLE_MS,
  accumulateWheelZoomDelta,
  consumeWheelZoomSteps,
  createWheelZoomGestureState,
  normalizeWheelZoomDelta,
} from '@/components/layout/modules/document-zoom-wheel'
import { registerDocumentDirtyProbe } from '@/stores/editor.store'
import { PresentationToolbarTooltip } from './presentation-controls'
import { usePresentationSlides } from './use-presentation-slides'
import { usePresentationStageLayout } from './use-presentation-stage-layout'
import { PresentationSlideNavigator, type SidebarView } from './PresentationSlideNavigator'
import { PresentationSlideshowControls, PresentationZoomControls } from './PresentationToolbarPlayback'

interface PresentationViewerProps {
  filePath: string
  onReady?: () => void
  onDirty?: () => void
  onDirtyChange?: (dirty: boolean) => void
  onSaveSuccess?: (savedPath?: string) => void
  onRegisterSave?: (fn: (() => Promise<void>) | null) => void
  onRegisterSaveAs?: (fn: (() => Promise<void>) | null) => void
  onRegisterPrint?: (fn: (() => void) | null) => void
  onRegisterUndo?: (fn: (() => boolean) | null) => void
  onRegisterRedo?: (fn: (() => boolean) | null) => void
}

interface PresentationOutlineSlide {
  title: string
  body: string
}

interface WheelNavigationGesture {
  accumulatedDelta: number
  direction: -1 | 0 | 1
  armed: boolean
  idleTimer: number | null
}

import {
  buildThumbnailPaneStyle,
  isInlineEditWheelTarget,
  measureThumbnailPaneScale,
  shouldDeferPresentationKeyToControl,
} from '../utils/presentation-interactions'
export {
  buildThumbnailPaneStyle,
  isInlineEditWheelTarget,
  measureThumbnailPaneScale,
  shouldDeferPresentationKeyToControl,
}

export function PresentationViewer({
  filePath,
  onReady,
  onDirty,
  onSaveSuccess,
  onRegisterSave,
  onRegisterSaveAs,
  onRegisterPrint,
  onRegisterUndo,
  onRegisterRedo,
}: PresentationViewerProps) {
  const { t } = useTranslation()
  const file = useMemo(() => new PresentationFileSession(filePath), [filePath])
  const rootRef = useRef<HTMLDivElement>(null)
  const thumbnailPaneRef = useRef<HTMLElement>(null)
  const stageRef = useRef<HTMLElement>(null)
  const controlsTimerRef = useRef<number | null>(null)
  const isPresentingRef = useRef(false)
  const thumbnailResizeCleanupRef = useRef<(() => void) | null>(null)
  const wheelNavigationRef = useRef<WheelNavigationGesture>({
    accumulatedDelta: 0,
    direction: 0,
    armed: true,
    idleTimer: null,
  })
  const zoomRafRef = useRef<number | null>(null)
  const pendingZoomDeltaRef = useRef(0)

  const [retryToken, setRetryToken] = useState(0)
  const [contentRevision, setContentRevision] = useState(0)
  const contentRevisionRef = useRef(0)

  const [zoom, setZoom] = useState(100)
  const [pageInput, setPageInput] = useState('1')
  const [showThumbnails, setShowThumbnails] = useState(true)
  const [sidebarView, setSidebarView] = useState<SidebarView>('slides')
  const [outlineCache, setOutlineCache] = useState<{
    viewer: PptxViewer
    slides: PresentationOutlineSlide[]
  } | null>(null)
  const outlineCacheRef = useRef(outlineCache)
  outlineCacheRef.current = outlineCache
  const outlineEvictedRef = useRef(false)
  const [visibilityRestoreTick, setVisibilityRestoreTick] = useState(0)
  const thumbnailEvictorRef = useRef<(() => number) | null>(null)
  const clearNotesCacheRef = useRef<(() => number) | null>(null)
  const registerThumbnailEvictor = useCallback((evictor: (() => number) | null) => {
    thumbnailEvictorRef.current = evictor
  }, [])
  const onEvictDerivedCaches = useCallback((): number => {
    let evicted = 0
    if (thumbnailEvictorRef.current) {
      evicted += thumbnailEvictorRef.current()
    }
    if (outlineCacheRef.current !== null) {
      outlineEvictedRef.current = true
      setOutlineCache(null)
      evicted += 1
    }
    if (clearNotesCacheRef.current) {
      evicted += clearNotesCacheRef.current()
    }
    return evicted
  }, [])
  const [thumbnailPaneWidth, setThumbnailPaneWidth] = useState(readStoredThumbnailPaneWidth)
  const [isPresenting, setIsPresenting] = useState(false)
  const [controlsVisible, setControlsVisible] = useState(true)
  const [editDialogMode, setEditDialogMode] = useState<PresentationEditDialogMode | null>(null)
  const [editSlideIndex, setEditSlideIndex] = useState<number | null>(null)
  const [editTitle, setEditTitle] = useState('')
  const [editBody, setEditBody] = useState('')
  const [printWithNotes, setPrintWithNotes] = useState(false)
  const printWithNotesRef = useRef(printWithNotes)
  printWithNotesRef.current = printWithNotes
  const notesHeadingRef = useRef('')
  notesHeadingRef.current = t('presentationViewer.speakerNotes')
  const thumbnailPaneWidthRef = useRef(thumbnailPaneWidth)
  const preferredThumbnailPaneWidthRef = useRef(thumbnailPaneWidth)

  useEffect(() => {
    file.open()
    setEditDialogMode(null)
    setEditSlideIndex(null)
    return () => file.close()
  }, [file])

  const {
    slideHostRef, viewerRef, viewer, loadedRevision, loading, loadError, slideCount, currentSlide, aspectRatio,
    goToSlide, prepareSlideRuntime, adoptEditedSlide, advancePresentation, beginPrintMediaScope,
  } = usePresentationSlides({
    file, contentRevision, retryToken, onReady, isPresentingRef, onEvictDerivedCaches,
  })

  const contentChanged = useCallback(() => {
    const nextRevision = contentRevisionRef.current + 1
    contentRevisionRef.current = nextRevision
    setContentRevision(nextRevision)
  }, [])
  const beforeSaveRef = useRef<(() => Promise<void>) | null>(null)
  const inlineCommitRef = useRef<(() => Promise<boolean>) | null>(null)
  const readyViewerRef = useRef<PptxViewer | null>(null)
  const loadedRevisionRef = useRef(-1)
  const loadErrorRef = useRef(loadError)
  const activeFileRef = useRef(file)
  const reloadWaitersRef = useRef<Array<{
    file: PresentationFileSession
    targetRevision: number
    resolve: () => void
    reject: (reason?: unknown) => void
  }>>([])
  const { editBusy, editError, setEditError, executeEditOperation, inspectSlide, undo, redo } = usePresentationFileActions({
    file,
    adoptEditedSlide,
    contentChanged,
    beforeSaveRef,
    onDirty,
    onSaveSuccess,
    onRegisterSave,
    onRegisterSaveAs,
  })

  activeFileRef.current = file
  readyViewerRef.current = viewer
  loadedRevisionRef.current = loadedRevision
  loadErrorRef.current = loadError
  const currentSlideRef = useRef(currentSlide)
  currentSlideRef.current = currentSlide
  const slideCountRef = useRef(slideCount)
  slideCountRef.current = slideCount

  useEffect(() => {
    const isPptx = getExtension(filePath) === 'pptx'
    const adapter: PresentationDocumentBridgeAdapter = {
      isEditable: () => (
        isPptx
        && activeFileRef.current === file
        && Boolean(readyViewerRef.current)
        && !loadErrorRef.current
      ),
      getSlideCount: () => readyViewerRef.current?.slideCount ?? slideCountRef.current,
      getCurrentSlideIndex: () => readyViewerRef.current?.currentSlideIndex ?? currentSlideRef.current,
      inspectSlide: async (slideIndex: number): Promise<PresentationSlideSnapshot | null> => {
        const count = readyViewerRef.current?.slideCount ?? slideCountRef.current
        if (!Number.isInteger(slideIndex) || slideIndex < 0 || slideIndex >= count) {
          return null
        }
        const inspected = await inspectSlide(slideIndex)
        const data = readyViewerRef.current?.presentationData ?? null
        const nodes = data
          ? editableTextOnSlide(data, slideIndex).map((entry) => ({
              nodeId: entry.nodeId,
              text: entry.text,
            }))
          : []
        if (!inspected && nodes.length === 0) {
          return null
        }
        return {
          slideIndex,
          title: inspected?.title ?? '',
          body: inspected?.body ?? '',
          notes: inspected?.notes ?? '',
          nodes,
        }
      },
      applyEdit: (operation) => executeEditOperation(operation, { source: 'agent' }),
      undoSteps: async (count: number): Promise<boolean> => {
        if (!Number.isInteger(count) || count <= 0) {
          return true
        }
        for (let step = 0; step < count; step += 1) {
          const undone = await undo({ source: 'agent' })
          if (!undone) {
            return false
          }
        }
        return true
      },
      goToSlide: (slideIndex: number) => goToSlide(slideIndex),
      getSlideOutline: () => {
        const data = readyViewerRef.current?.presentationData ?? null
        if (!data) {
          return []
        }
        const outline = buildPresentationOutline(data)
        return outline.map((slide, slideIndex) => ({
          slideIndex,
          title: slide.title,
          body: slide.body,
          nodes: editableTextOnSlide(data, slideIndex).map((entry) => ({
            nodeId: entry.nodeId,
            text: entry.text,
          })),
        }))
      },
    }
    documentBridge.setPresentationAdapter(adapter, filePath)
    return () => {
      documentBridge.setPresentationAdapter(null, filePath)
    }
  }, [executeEditOperation, file, filePath, goToSlide, inspectSlide, undo])

  const notes = usePresentationNotes({
    file,
    viewerReady: Boolean(viewer),
    contentRevision,
    currentSlide,
    slideCount,
    loading,
    isPresenting,
    inspectSlide,
    executeEditOperation,
  })

  const getNotesForPrintRef = useRef(notes.getNotesForPrint)
  getNotesForPrintRef.current = notes.getNotesForPrint
  const getNotesSyncRef = useRef(notes.getNotesSync)
  getNotesSyncRef.current = notes.getNotesSync
  const preloadAllNotesRef = useRef(notes.preloadAllNotes)
  preloadAllNotesRef.current = notes.preloadAllNotes
  clearNotesCacheRef.current = notes.clearCachedNotes

  useEffect(() => {
    const waiters = reloadWaitersRef.current
    if (waiters.length === 0) return
    const remaining: typeof waiters = []
    for (const waiter of waiters) {
      if (waiter.file !== file) {
        waiter.reject(new Error('Presentation changed while waiting to print'))
      } else if (loadError) {
        waiter.reject(new Error(`Failed to reload presentation before printing: ${loadError}`))
      } else if (viewer && loadedRevision >= waiter.targetRevision) {
        waiter.resolve()
      } else {
        remaining.push(waiter)
      }
    }
    reloadWaitersRef.current = remaining
  }, [file, loadError, loadedRevision, viewer])

  useEffect(() => () => {
    const waiters = reloadWaitersRef.current
    reloadWaitersRef.current = []
    for (const waiter of waiters) {
      waiter.reject(new Error('PresentationViewer unmounted before print reload completed'))
    }
  }, [])

  useEffect(() => {
    if (!onRegisterUndo) return
    const handleUndo = () => {
      const active = document.activeElement
      if (
        !file.canUndo || editDialogMode !== null || isPresentingRef.current || isEditableTarget(active)
        || (active instanceof Element
          && Boolean(active.closest('[role="dialog"][aria-modal="true"], [data-testid="terminal-view"], .xterm, .monaco-editor')))
      ) {
        return false
      }
      void undo()
      return true
    }
    onRegisterUndo(handleUndo)
    return () => onRegisterUndo(null)
  }, [editDialogMode, file, onRegisterUndo, undo])

  useEffect(() => {
    if (!onRegisterRedo) return
    const handleRedo = () => {
      const active = document.activeElement
      if (
        !file.canRedo || editDialogMode !== null || isPresentingRef.current || isEditableTarget(active)
        || (active instanceof Element
          && Boolean(active.closest('[role="dialog"][aria-modal="true"], [data-testid="terminal-view"], .xterm, .monaco-editor')))
      ) {
        return false
      }
      void redo()
      return true
    }
    onRegisterRedo(handleRedo)
    return () => onRegisterRedo(null)
  }, [editDialogMode, file, onRegisterRedo, redo])

  const flushBeforePrint = useCallback(async () => {
    const commitInline = inlineCommitRef.current
    if (commitInline) {
      const committed = await commitInline()
      if (!committed) throw new Error('Failed to apply inline slide edit before printing')
    }
    if (activeFileRef.current !== file) throw new Error('Presentation changed while waiting to print')
    const targetRevision = contentRevisionRef.current
    if (activeFileRef.current === file && readyViewerRef.current && loadedRevisionRef.current >= targetRevision && !loadErrorRef.current) {
      return
    }
    if (loadErrorRef.current) throw new Error(`Presentation failed to load before printing: ${loadErrorRef.current}`)
    await new Promise<void>((resolve, reject) => {
      reloadWaitersRef.current.push({ file, targetRevision, resolve, reject })
    })
  }, [file])

  const flushBeforePrintRef = useRef(flushBeforePrint)
  flushBeforePrintRef.current = flushBeforePrint

  useEffect(() => {
    const controller = createPresentationPrintController({
      getViewer: () => readyViewerRef.current,
      flushBeforePrint: () => flushBeforePrintRef.current(),
      onBeforePrintPrepare: (activeViewer) => beginPrintMediaScope(activeViewer as PptxViewer),
      getIncludeNotes: () => printWithNotesRef.current,
      preloadAllNotes: () => preloadAllNotesRef.current(),
      getSlideNotes: (slideIndex) => getNotesForPrintRef.current(slideIndex),
      getSlideNotesSync: (slideIndex) => getNotesSyncRef.current(slideIndex),
      getNotesHeading: () => notesHeadingRef.current,
    })
    onRegisterPrint?.(controller.triggerPrint)
    return () => {
      onRegisterPrint?.(null)
      controller.dispose()
    }
  }, [beginPrintMediaScope, file, onRegisterPrint])

  useEffect(() => {
    if (loading || loadError || !viewer || editDialogMode !== null) return
    const root = rootRef.current
    if (!root) return
    const active = document.activeElement
    const canAcquireFocus = !active
      || active === document.body
      || active === document.documentElement
      || (active instanceof Element
        && !isEditableTarget(active)
        && Boolean(active.closest('[data-testid="file-manager"], [role="tree"], [data-testid="recent-files"]')))
    if (!canAcquireFocus) return
    root.focus({ preventScroll: true })
  }, [editDialogMode, loadError, loading, viewer])

  const getThumbnailPaneMaxWidth = useCallback(() => {
    const rootWidth = rootRef.current?.clientWidth ?? 0
    if (rootWidth <= 0) return MAX_THUMBNAIL_PANE_WIDTH
    return Math.max(
      MIN_THUMBNAIL_PANE_WIDTH,
      Math.min(
        MAX_THUMBNAIL_PANE_WIDTH,
        rootWidth - MIN_PRESENTATION_STAGE_WIDTH - THUMBNAIL_RESIZER_WIDTH,
      ),
    )
  }, [])

  const commitThumbnailPaneWidth = useCallback((requestedWidth: number) => {
    const nextWidth = clamp(
      requestedWidth,
      MIN_THUMBNAIL_PANE_WIDTH,
      getThumbnailPaneMaxWidth(),
    )
    thumbnailPaneWidthRef.current = nextWidth
    preferredThumbnailPaneWidthRef.current = nextWidth
    setThumbnailPaneWidth(nextWidth)
    try {
      window.localStorage.setItem(THUMBNAIL_PANE_STORAGE_KEY, String(Math.round(nextWidth)))
    } catch {
      /* ignore storage quota / access errors */
    }
  }, [getThumbnailPaneMaxWidth])

  useEffect(() => {
    const root = rootRef.current
    if (!root) return

    const update = () => {
      if (thumbnailResizeCleanupRef.current) return
      const nextWidth = clamp(
        preferredThumbnailPaneWidthRef.current,
        MIN_THUMBNAIL_PANE_WIDTH,
        getThumbnailPaneMaxWidth(),
      )
      thumbnailPaneWidthRef.current = nextWidth
      setThumbnailPaneWidth((current) => current === nextWidth ? current : nextWidth)
    }
    update()
    const observer = new ResizeObserver(update)
    observer.observe(root)
    return () => observer.disconnect()
  }, [getThumbnailPaneMaxWidth])

  useEffect(() => {
    if (!showThumbnails || isPresenting || sidebarView !== 'slides') return
    const pane = thumbnailPaneRef.current
    if (!pane) return

    const updateScale = () => {
      pane.style.setProperty(
        '--presentation-thumbnail-scale',
        String(measureThumbnailPaneScale(pane, thumbnailPaneWidth)),
      )
    }
    updateScale()
    const observer = new ResizeObserver(updateScale)
    observer.observe(pane)
    return () => observer.disconnect()
  }, [aspectRatio, isPresenting, showThumbnails, sidebarView, thumbnailPaneWidth, viewer])

  useEffect(() => {
    const onVisibleRestore = () => {
      if (isWindowEffectivelyHidden() || !outlineEvictedRef.current) {
        return
      }
      outlineEvictedRef.current = false
      setVisibilityRestoreTick((tick) => tick + 1)
    }
    if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
      document.addEventListener('visibilitychange', onVisibleRestore)
    }
    const unsubscribeOccluded = subscribeWindowOccluded(() => {
      onVisibleRestore()
    })
    return () => {
      unsubscribeOccluded()
      if (typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
        document.removeEventListener('visibilitychange', onVisibleRestore)
      }
    }
  }, [])

  useEffect(() => {
    if (!viewer) {
      if (outlineCache) {
        setOutlineCache(null)
      }
      return
    }
    if (sidebarView !== 'outline' || outlineCache?.viewer === viewer || isWindowEffectivelyHidden()) {
      return
    }
    outlineEvictedRef.current = false
    setOutlineCache({
      viewer,
      slides: buildPresentationOutline(viewer.presentationData),
    })
  }, [outlineCache, sidebarView, viewer, visibilityRestoreTick])

  const presentationOutline = outlineCache?.viewer === viewer ? outlineCache.slides : []

  const { slideSize, surfaceWidth, surfaceHeight } = usePresentationStageLayout({
    stageRef, aspectRatio, isPresenting, zoom,
  })

  useEffect(() => {
    setPageInput(String(currentSlide + 1))
  }, [currentSlide])

  useEffect(() => {
    const onFullscreenChange = () => {
      const active = document.fullscreenElement === rootRef.current
      isPresentingRef.current = active
      setIsPresenting(active)
      setControlsVisible(true)
      const activeViewer = viewerRef.current
      if (activeViewer) prepareSlideRuntime(activeViewer, activeViewer.currentSlideIndex, active)
    }
    document.addEventListener('fullscreenchange', onFullscreenChange)
    return () => document.removeEventListener('fullscreenchange', onFullscreenChange)
  }, [prepareSlideRuntime])

  const clearControlsTimer = useCallback(() => {
    if (controlsTimerRef.current !== null) {
      window.clearTimeout(controlsTimerRef.current)
      controlsTimerRef.current = null
    }
  }, [])

  const revealPresentationControls = useCallback(() => {
    if (!isPresenting) return
    clearControlsTimer()
    setControlsVisible(true)
    controlsTimerRef.current = window.setTimeout(() => {
      setControlsVisible(false)
      controlsTimerRef.current = null
    }, PRESENTATION_CONTROLS_HIDE_MS)
  }, [clearControlsTimer, isPresenting])

  useEffect(() => clearControlsTimer, [clearControlsTimer])

  const startPresentation = useCallback(async (fromBeginning: boolean) => {
    isPresentingRef.current = true
    if (fromBeginning) await goToSlide(0)
    const activeViewer = viewerRef.current
    if (activeViewer) prepareSlideRuntime(activeViewer, activeViewer.currentSlideIndex, true)
    setIsPresenting(true)
    setControlsVisible(true)
    const root = rootRef.current
    if (root?.requestFullscreen && document.fullscreenElement !== root) {
      try {
        await root.requestFullscreen()
      } catch (error) {
        console.warn('[PresentationViewer] Fullscreen request failed:', error)
      }
    }
  }, [goToSlide, prepareSlideRuntime])

  const stopPresentation = useCallback(async () => {
    clearControlsTimer()
    isPresentingRef.current = false
    const activeViewer = viewerRef.current
    if (activeViewer) prepareSlideRuntime(activeViewer, activeViewer.currentSlideIndex, false)
    setIsPresenting(false)
    setControlsVisible(true)
    if (document.fullscreenElement === rootRef.current) {
      try {
        await document.exitFullscreen()
      } catch (error) {
        console.warn('[PresentationViewer] Unable to exit fullscreen:', error)
      }
    }
  }, [clearControlsTimer, prepareSlideRuntime])

  const setClampedZoom = useCallback((next: number) => {
    setZoom(clamp(next, MIN_ZOOM, MAX_ZOOM))
  }, [])

  const adjustZoom = useCallback((delta: number) => {
    setZoom((current) => clamp(current + delta, MIN_ZOOM, MAX_ZOOM))
  }, [])

  // 菜单缩放桥：演示文稿自管缩放状态。
  useEffect(
    () => registerDocumentZoomOverride({
      zoomIn: () => { if (!isPresentingRef.current) adjustZoom(ZOOM_STEP) },
      zoomOut: () => { if (!isPresentingRef.current) adjustZoom(-ZOOM_STEP) },
      zoomReset: () => { if (!isPresentingRef.current) setZoom(100) },
    }),
    [adjustZoom],
  )

  const inline = usePresentationInlineField({
    viewer, viewerRef, slideHostRef, stageFocusRef: rootRef, file, currentSlide, loading, editBusy, isPresenting, executeEditOperation,
  })

  useEffect(() => {
    inlineCommitRef.current = inline.commit
    beforeSaveRef.current = async () => {
      const [inlineCommitted, notesCommitted] = await Promise.all([
        inline.commit(),
        notes.commit(),
      ])
      if (!inlineCommitted) throw new Error('Failed to apply inline slide edit before saving')
      if (!notesCommitted) throw new Error('Failed to apply speaker notes edit before saving')
    }
    return () => {
      inlineCommitRef.current = null
      beforeSaveRef.current = null
    }
  }, [inline.commit, notes.commit])

  useEffect(
    () => registerDocumentDirtyProbe(filePath, () => inline.hasDraft() || notes.hasDraft()),
    [filePath, inline.hasDraft, notes.hasDraft],
  )

  const canReorderSlides = !isPresenting && editDialogMode === null && !loading && !editBusy && slideCount > 1

  const moveSlide = useCallback(async (fromIndex: number, toIndex: number) => {
    if (isPresenting || editDialogMode !== null || loading || slideCount <= 1) return
    if (fromIndex < 0 || fromIndex >= slideCount || toIndex < 0 || toIndex >= slideCount) return
    if (fromIndex === toIndex) return
    if (inline.hasDraft()) {
      const committed = await inline.commit()
      if (!committed) return
    } else if (editBusy) {
      return
    }
    await executeEditOperation({ type: 'moveSlide', fromIndex, toIndex })
  }, [editBusy, editDialogMode, executeEditOperation, inline, isPresenting, loading, slideCount])

  const addSlide = useCallback(() => {
    const targetSlideIndex = currentSlide
    void (async () => {
      if (!(await inline.commit())) return
      await executeEditOperation({ type: 'add', afterSlideIndex: targetSlideIndex })
    })()
  }, [currentSlide, executeEditOperation, inline.commit])

  const openSlideTextEditor = useCallback(() => {
    const targetSlideIndex = currentSlide
    void (async () => {
      if (!(await inline.commit())) return
      const result = await executeEditOperation({ type: 'inspect', slideIndex: targetSlideIndex })
      if (!result?.slide) return
      setEditSlideIndex(targetSlideIndex)
      setEditTitle(result.slide.title)
      setEditBody(result.slide.body)
      setEditDialogMode('text')
    })()
  }, [currentSlide, executeEditOperation, inline.commit])

  const openOutlineImporter = useCallback(() => {
    const targetSlideIndex = currentSlide
    void (async () => {
      if (!(await inline.commit())) return
      setEditSlideIndex(targetSlideIndex)
      setEditTitle('')
      setEditBody('')
      setEditError('')
      setEditDialogMode('outline')
    })()
  }, [currentSlide, inline.commit, setEditError])

  const reuseSlides = useCallback(() => {
    const targetSlideIndex = currentSlide
    void (async () => {
      if (!(await inline.commit())) return
      const selectedSource = await desktopApi.files.selectFile('presentation')
      if (!selectedSource) return
      const sourcePath = selectedSource.path
      await executeEditOperation({ type: 'reuseSlides', afterSlideIndex: targetSlideIndex, sourcePath })
    })()
  }, [currentSlide, executeEditOperation, inline.commit])

  const duplicateSlide = useCallback(() => {
    const targetSlideIndex = currentSlide
    void (async () => {
      if (!(await inline.commit())) return
      await executeEditOperation({ type: 'duplicate', slideIndex: targetSlideIndex })
    })()
  }, [currentSlide, executeEditOperation, inline.commit])

  const deleteSlide = useCallback(() => {
    const targetSlideIndex = currentSlide
    void (async () => {
      if (!(await inline.commit())) return
      await executeEditOperation({ type: 'delete', slideIndex: targetSlideIndex })
    })()
  }, [currentSlide, executeEditOperation, inline.commit])

  const submitEditDialog = useCallback(() => {
    void (async () => {
      const targetSlideIndex = editSlideIndex ?? currentSlide
      if (editDialogMode === 'text') {
        const result = await executeEditOperation({
          type: 'updateText',
          slideIndex: targetSlideIndex,
          title: editTitle,
          body: editBody,
        })
        if (result) {
          setEditDialogMode(null)
          setEditSlideIndex(null)
        }
        return
      }
      if (editDialogMode === 'outline') {
        const slides = parseOutlineSlides(editBody)
        if (slides.length === 0) return
        const result = await executeEditOperation({
          type: 'importOutline',
          afterSlideIndex: targetSlideIndex,
          slides,
        })
        if (result) {
          setEditDialogMode(null)
          setEditSlideIndex(null)
        }
      }
    })()
  }, [currentSlide, editBody, editDialogMode, editSlideIndex, editTitle, executeEditOperation])

  useEffect(() => {
    const stage = stageRef.current
    if (!stage || editDialogMode !== null || isPresenting) return

    let wheelZoomGesture = createWheelZoomGestureState()
    let wheelZoomIdleTimer: number | null = null

    const onStageZoomWheel = (event: WheelEvent) => {
      if (!(event.ctrlKey || event.metaKey)) return
      event.preventDefault()
      event.stopPropagation()
      const delta = normalizeWheelZoomDelta(event.deltaY, event.deltaMode)
      if (delta === 0) return

      wheelZoomGesture = accumulateWheelZoomDelta(wheelZoomGesture, delta)
      if (wheelZoomIdleTimer !== null) window.clearTimeout(wheelZoomIdleTimer)
      wheelZoomIdleTimer = window.setTimeout(() => {
        wheelZoomGesture = createWheelZoomGestureState()
        wheelZoomIdleTimer = null
      }, WHEEL_ZOOM_GESTURE_IDLE_MS)

      const { steps, remainder } = consumeWheelZoomSteps(wheelZoomGesture.accumulatedDelta)
      wheelZoomGesture = {
        accumulatedDelta: remainder,
        direction: remainder === 0 ? 0 : wheelZoomGesture.direction,
      }
      if (steps === 0) return

      pendingZoomDeltaRef.current += -steps * ZOOM_STEP
      if (zoomRafRef.current !== null) return
      zoomRafRef.current = requestAnimationFrame(() => {
        zoomRafRef.current = null
        const nextDelta = pendingZoomDeltaRef.current
        pendingZoomDeltaRef.current = 0
        if (nextDelta !== 0) adjustZoom(nextDelta)
      })
    }

    // 非 passive：仅拦截 Ctrl/Meta 缩放手势以阻止浏览器整页缩放，其余滚轮立即返回。
    stage.addEventListener('wheel', onStageZoomWheel, { passive: false })
    return () => {
      stage.removeEventListener('wheel', onStageZoomWheel)
      if (wheelZoomIdleTimer !== null) window.clearTimeout(wheelZoomIdleTimer)
      if (zoomRafRef.current !== null) {
        cancelAnimationFrame(zoomRafRef.current)
        zoomRafRef.current = null
      }
      pendingZoomDeltaRef.current = 0
    }
  }, [adjustZoom, editDialogMode, isPresenting])

  useEffect(() => {
    const stage = stageRef.current
    if (!stage || editDialogMode !== null) return

    const onStageNavigateWheel = (event: WheelEvent) => {
      if (isInlineEditWheelTarget(event.target)) return
      if (event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return
      if (Math.abs(event.deltaY) <= Math.abs(event.deltaX) || Math.abs(event.deltaY) < 0.01) return

      const direction: -1 | 1 = event.deltaY < 0 ? -1 : 1
      const maxScrollTop = Math.max(0, stage.scrollHeight - stage.clientHeight)
      const canScrollCurrentSlide = direction < 0
        ? stage.scrollTop > 1
        : stage.scrollTop < maxScrollTop - 1
      if (canScrollCurrentSlide) return

      const activeViewer = viewerRef.current
      if (!activeViewer || activeViewer.slideCount < 2) return

      let delta = event.deltaY
      if (event.deltaMode === 1) delta *= 16
      else if (event.deltaMode === 2) delta *= Math.max(stage.clientHeight, 1)

      const gesture = wheelNavigationRef.current
      if (gesture.idleTimer !== null) window.clearTimeout(gesture.idleTimer)
      gesture.idleTimer = window.setTimeout(() => {
        gesture.accumulatedDelta = 0
        gesture.direction = 0
        gesture.armed = true
        gesture.idleTimer = null
      }, WHEEL_NAVIGATION_IDLE_MS)

      if (gesture.direction !== direction) {
        gesture.accumulatedDelta = 0
        gesture.direction = direction
      }
      if (!gesture.armed) return

      gesture.accumulatedDelta += delta
      if (Math.abs(gesture.accumulatedDelta) < WHEEL_NAVIGATION_THRESHOLD) return

      gesture.accumulatedDelta = 0
      gesture.armed = false
      void goToSlide(activeViewer.currentSlideIndex + direction)
    }

    stage.addEventListener('wheel', onStageNavigateWheel, { passive: true })
    return () => {
      stage.removeEventListener('wheel', onStageNavigateWheel)
      const gesture = wheelNavigationRef.current
      if (gesture.idleTimer !== null) {
        window.clearTimeout(gesture.idleTimer)
        gesture.idleTimer = null
      }
    }
  }, [editDialogMode, goToSlide])

  const { startThumbnailResize, onThumbnailResizeKeyDown } = usePresentationThumbnailResize({
    thumbnailPaneRef,
    rootRef,
    thumbnailResizeCleanupRef,
    thumbnailPaneWidthRef,
    preferredThumbnailPaneWidthRef,
    getThumbnailPaneMaxWidth,
    commitThumbnailPaneWidth,
    setThumbnailPaneWidth,
  })

  useEffect(() => () => {
    thumbnailResizeCleanupRef.current?.()
  }, [])

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (editDialogMode !== null) return
      if (isImeComposing(event)) return
      const root = rootRef.current
      if (!root) return
      const target = event.target
      const isInside = target instanceof Node && root.contains(target)
      const isBodyOrDocument = (
        target === document.body
        || target === document.documentElement
        || target === document
        || target === window
      )
      if (!isPresenting && !isInside && !isBodyOrDocument) return
      if (
        !isInside
        && isBodyOrDocument
        && document.querySelector('[role="dialog"][aria-modal="true"]')
      ) return
      if (
        target instanceof HTMLElement
        && target.closest('[data-presentation-thumbnail-resizer]')
      ) return

      if (event.key === 'Escape' && isPresenting) {
        event.preventDefault()
        void stopPresentation()
        return
      }
      if (isEditableTarget(event.target)) return
      if (event.key === 'F5') {
        event.preventDefault()
        const fromBeginning = !event.shiftKey
        void (async () => {
          const committed = await inline.commit()
          if (!committed) return
          await startPresentation(fromBeginning)
        })()
        return
      }
      if (isEditableTarget(event.target)) return
      if ((event.ctrlKey || event.metaKey) && !event.altKey && !isPresenting) {
        if (event.shiftKey && (event.key === 'ArrowUp' || event.key === 'ArrowDown')) {
          if (canReorderSlides) {
            event.preventDefault()
            const targetIndex = event.key === 'ArrowUp' ? currentSlide - 1 : currentSlide + 1
            if (targetIndex >= 0 && targetIndex < slideCount) {
              void moveSlide(currentSlide, targetIndex)
            }
          }
          return
        }
      }
      if (event.altKey || event.ctrlKey || event.metaKey) return

      if (shouldDeferPresentationKeyToControl(target, event.key)) return

      if (['ArrowRight', 'ArrowDown', 'PageDown'].includes(event.key) || (isPresenting && (event.key === ' ' || event.key === 'Enter'))) {
        event.preventDefault()
        if (isPresenting) advancePresentation()
        else void goToSlide(currentSlide + 1)
      } else if (['ArrowLeft', 'ArrowUp', 'PageUp'].includes(event.key)) {
        event.preventDefault()
        void goToSlide(currentSlide - 1)
      } else if (event.key === 'Home') {
        event.preventDefault()
        void goToSlide(0)
      } else if (event.key === 'End') {
        event.preventDefault()
        void goToSlide(slideCount - 1)
      }
    }

    window.addEventListener('keydown', onKeyDown, true)
    return () => window.removeEventListener('keydown', onKeyDown, true)
  }, [advancePresentation, canReorderSlides, currentSlide, editDialogMode, goToSlide, isPresenting, moveSlide, slideCount, startPresentation, stopPresentation])

  useEffect(() => {
    return () => {
      if (wheelNavigationRef.current.idleTimer !== null) {
        window.clearTimeout(wheelNavigationRef.current.idleTimer)
      }
    }
  }, [])

  const skipPageInputCommitOnBlurRef = useRef(false)

  const commitPageInput = () => {
    const requested = Number.parseInt(pageInput, 10)
    if (!Number.isFinite(requested)) {
      setPageInput(String(currentSlide + 1))
      return
    }
    void goToSlide(requested - 1)
  }

  const onPageInputKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>) => {
    if (isImeComposing(event)) return
    if (event.key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      skipPageInputCommitOnBlurRef.current = true
      setPageInput(String(currentSlide + 1))
      event.currentTarget.blur()
      requestAnimationFrame(() => {
        if (hasOpenModalDialog()) return
        if (rootRef.current?.isConnected) {
          rootRef.current.focus({ preventScroll: true })
        }
      })
      return
    }
    if (event.key === 'Enter') {
      event.preventDefault()
      commitPageInput()
      event.currentTarget.select()
    }
  }

  const onStageClick = (event: ReactMouseEvent<HTMLElement>) => {
    // The click that opened the inline edit box targets the slide content
    // (rendered before the box exists), so its focus-stealing behaviour must
    // not blur the just-mounted textarea and close the box immediately.
    if (inline.suppressStageClickFocusRef.current) {
      inline.suppressStageClickFocusRef.current = false
      return
    }
    const target = event.target instanceof HTMLElement ? event.target : null
    if (target?.closest('[data-presentation-inline-edit]')) return
    rootRef.current?.focus({ preventScroll: true })
    if (!isPresenting || event.button !== 0) return
    if (target?.closest('a, button, input, video, audio, [role="link"]')) return
    advancePresentation()
  }

  const thumbnailPaneMaxWidth = getThumbnailPaneMaxWidth()
  const thumbnailPaneStyle = buildThumbnailPaneStyle(thumbnailPaneWidth)

  return (
    <TooltipProvider delayDuration={450}>
      <div
      ref={rootRef}
      className={cn(
        'presentation-viewer relative flex h-full min-h-0 w-full flex-1 flex-col overflow-hidden bg-[#ececec] text-foreground outline-none dark:bg-[#111315]',
        isPresenting && 'presentation-viewer--presenting fixed inset-0 z-[250] bg-black',
        isPresenting && !controlsVisible && 'presentation-viewer--controls-hidden',
      )}
      tabIndex={-1}
      data-manages-document-zoom="true"
      data-testid="presentation-viewer"
      data-presentation-state={loading ? 'loading' : loadError ? 'error' : 'ready'}
      onMouseMove={revealPresentationControls}
    >
      <div
        className="presentation-toolbar flex h-[38px] shrink-0 items-center gap-0.5 overflow-hidden border-b border-black/10 bg-[#f8f8f8] px-1.5 dark:border-white/10 dark:bg-[#202224]"
        role="toolbar"
        aria-label={t('presentationViewer.toolbar')}
      >
        {!isPresenting ? (
          <>
            <PresentationToolbarTooltip
              label={showThumbnails ? t('presentationViewer.hideThumbnails') : t('presentationViewer.showThumbnails')}
            >
              <button
                type="button"
                className="presentation-icon-button"
                aria-label={showThumbnails ? t('presentationViewer.hideThumbnails') : t('presentationViewer.showThumbnails')}
                data-testid="presentation-thumbnail-toggle"
                onClick={() => setShowThumbnails((visible) => !visible)}
              >
                {showThumbnails ? <PanelLeftClose /> : <PanelLeftOpen />}
              </button>
            </PresentationToolbarTooltip>

            <div className="presentation-toolbar-separator" />
            <div className="presentation-split-command presentation-new-slide-command">
              <button
                type="button"
                className="presentation-command-button presentation-split-command-main"
                disabled={loading || editBusy || slideCount === 0}
                aria-label={t('presentationViewer.newSlide')}
                data-testid="presentation-new-slide"
                onMouseDown={(event) => event.preventDefault()}
                onClick={addSlide}
              >
                {editBusy ? <LoaderCircle className="animate-spin" /> : <Plus />}
                <span>{t('presentationViewer.newSlide')}</span>
              </button>
              <DropdownMenu.Root modal={false}>
                <DropdownMenu.Trigger asChild>
                  <button
                    type="button"
                    className="presentation-split-command-arrow"
                    disabled={loading || editBusy || slideCount === 0}
                    aria-label={t('presentationViewer.newSlideOptions')}
                    data-testid="presentation-new-slide-menu"
                  >
                    <ChevronDown />
                  </button>
                </DropdownMenu.Trigger>
                <DropdownMenu.Portal>
                  <DropdownMenu.Content sideOffset={4} align="start" className={presentationMenuContentClass}>
                    <DropdownMenu.Item className={presentationMenuItemClass} onSelect={addSlide}>
                      <Plus className="h-4 w-4" />
                      <span>{t('presentationViewer.newSlide')}</span>
                    </DropdownMenu.Item>
                    <DropdownMenu.Item
                      className={presentationMenuItemClass}
                      data-testid="presentation-import-outline"
                      onSelect={openOutlineImporter}
                    >
                      <FileText className="h-4 w-4" />
                      <span>{t('presentationViewer.importOutline')}</span>
                    </DropdownMenu.Item>
                    <DropdownMenu.Item
                      className={presentationMenuItemClass}
                      data-testid="presentation-reuse-slides"
                      onSelect={reuseSlides}
                    >
                      <Copy className="h-4 w-4" />
                      <span>{t('presentationViewer.reuseSlides')}</span>
                    </DropdownMenu.Item>
                  </DropdownMenu.Content>
                </DropdownMenu.Portal>
              </DropdownMenu.Root>
            </div>

            <PresentationToolbarTooltip label={t('presentationViewer.editSlideText')}>
              <button
                type="button"
                className="presentation-icon-button"
                disabled={loading || editBusy || slideCount === 0}
                aria-label={t('presentationViewer.editSlideText')}
                data-testid="presentation-edit-slide"
                onMouseDown={(event) => event.preventDefault()}
                onClick={openSlideTextEditor}
              >
                <Pencil />
              </button>
            </PresentationToolbarTooltip>
            <PresentationToolbarTooltip label={t('presentationViewer.duplicateSlide')}>
              <button
                type="button"
                className="presentation-icon-button"
                disabled={loading || editBusy || slideCount === 0}
                aria-label={t('presentationViewer.duplicateSlide')}
                data-testid="presentation-duplicate-slide"
                onMouseDown={(event) => event.preventDefault()}
                onClick={duplicateSlide}
              >
                <Copy />
              </button>
            </PresentationToolbarTooltip>
            <PresentationToolbarTooltip label={t('presentationViewer.deleteSlide')}>
              <button
                type="button"
                className="presentation-icon-button"
                disabled={loading || editBusy || slideCount <= 1}
                aria-label={t('presentationViewer.deleteSlide')}
                data-testid="presentation-delete-slide"
                onMouseDown={(event) => event.preventDefault()}
                onClick={deleteSlide}
              >
                <Trash2 />
              </button>
            </PresentationToolbarTooltip>
            <PresentationToolbarTooltip label={t('presentationViewer.moveSlideUp')}>
              <button
                type="button"
                className="presentation-icon-button"
                disabled={!canReorderSlides || currentSlide <= 0}
                aria-label={t('presentationViewer.moveSlideUp')}
                data-testid="presentation-move-slide-up"
                onMouseDown={(event) => {
                  if (inline.hasDraft()) event.preventDefault()
                }}
                onClick={() => void moveSlide(currentSlide, currentSlide - 1)}
              >
                <ArrowUp />
              </button>
            </PresentationToolbarTooltip>
            <PresentationToolbarTooltip label={t('presentationViewer.moveSlideDown')}>
              <button
                type="button"
                className="presentation-icon-button"
                disabled={!canReorderSlides || currentSlide >= slideCount - 1}
                aria-label={t('presentationViewer.moveSlideDown')}
                data-testid="presentation-move-slide-down"
                onMouseDown={(event) => {
                  if (inline.hasDraft()) event.preventDefault()
                }}
                onClick={() => void moveSlide(currentSlide, currentSlide + 1)}
              >
                <ArrowDown />
              </button>
            </PresentationToolbarTooltip>
          </>
        ) : null}

        <div className="presentation-toolbar-separator" />
        <PresentationToolbarTooltip label={t('presentationViewer.previousSlide')}>
          <button
            type="button"
            className="presentation-icon-button"
            disabled={loading || currentSlide <= 0}
            aria-label={t('presentationViewer.previousSlide')}
            data-testid="presentation-previous-slide"
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => void goToSlide(currentSlide - 1)}
          >
            <ChevronLeft />
          </button>
        </PresentationToolbarTooltip>
        <div className="flex h-7 items-center gap-1 px-0.5 text-[11px] tabular-nums">
          <input
            className="h-6 w-10 rounded-[4px] border border-black/15 bg-background px-1 text-center text-[11px] text-foreground outline-none focus:border-[#d24726] focus-visible:ring-2 focus-visible:ring-ring dark:border-white/15 dark:bg-secondary dark:text-foreground"
            type="text"
            inputMode="numeric"
            aria-label={t('presentationViewer.slideNumber')}
            value={pageInput}
            disabled={loading || slideCount === 0}
            data-testid="presentation-page-input"
            onChange={(event) => setPageInput(event.target.value.replace(/\D/g, '').slice(0, 5))}
            onBlur={() => {
              if (skipPageInputCommitOnBlurRef.current) {
                skipPageInputCommitOnBlurRef.current = false
                return
              }
              commitPageInput()
            }}
            onKeyDown={onPageInputKeyDown}
          />
          <span className="min-w-[34px] text-muted-foreground">/ {slideCount || 0}</span>
        </div>
        <PresentationToolbarTooltip label={t('presentationViewer.nextSlide')}>
          <button
            type="button"
            className="presentation-icon-button"
            disabled={loading || currentSlide >= slideCount - 1}
            aria-label={t('presentationViewer.nextSlide')}
            data-testid="presentation-next-slide"
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => void goToSlide(currentSlide + 1)}
          >
            <ChevronRight />
          </button>
        </PresentationToolbarTooltip>

        {!isPresenting ? (
          <>
            <PresentationZoomControls zoom={zoom} onZoom={setClampedZoom} onFit={() => setZoom(100)} />
            <div className="presentation-toolbar-separator" />
            <PresentationToolbarTooltip
              label={notes.showNotes ? t('presentationViewer.hideNotes') : t('presentationViewer.showNotes')}
            >
              <button
                type="button"
                className={cn(
                  'presentation-icon-button',
                  notes.showNotes && 'presentation-icon-button--active',
                )}
                disabled={loading || slideCount === 0}
                aria-label={notes.showNotes ? t('presentationViewer.hideNotes') : t('presentationViewer.showNotes')}
                aria-pressed={notes.showNotes}
                data-testid="presentation-notes-toggle"
                onClick={() => notes.setShowNotes((visible) => !visible)}
              >
                <StickyNote />
              </button>
            </PresentationToolbarTooltip>
            <PresentationToolbarTooltip
              label={printWithNotes ? t('presentationViewer.printWithNotesEnabled') : t('presentationViewer.printWithNotes')}
            >
              <button
                type="button"
                className={cn(
                  'presentation-icon-button',
                  printWithNotes && 'presentation-icon-button--active',
                )}
                disabled={loading || slideCount === 0}
                aria-label={t('presentationViewer.printWithNotes')}
                aria-pressed={printWithNotes}
                data-testid="presentation-print-notes-toggle"
                onClick={() => setPrintWithNotes((enabled) => !enabled)}
              >
                <Printer />
              </button>
            </PresentationToolbarTooltip>
          </>
        ) : null}

        <div className="flex-1" />
        <PresentationSlideshowControls
          isPresenting={isPresenting} disabled={loading || slideCount === 0}
          onStart={startPresentation} onStop={stopPresentation}
        />
      </div>

      {editError && !editDialogMode ? (
        <div className="presentation-operation-error" role="alert" data-testid="presentation-edit-error">
          {editError}
        </div>
      ) : null}

      <div className="flex min-h-0 flex-1 overflow-hidden">
        {!isPresenting && showThumbnails ? (
          <>
            <PresentationSlideNavigator
              thumbnailPaneRef={thumbnailPaneRef} thumbnailPaneStyle={thumbnailPaneStyle}
              sidebarView={sidebarView} setSidebarView={setSidebarView} presentationOutline={presentationOutline}
              viewer={viewer} slideCount={slideCount} currentSlide={currentSlide} aspectRatio={aspectRatio} goToSlide={goToSlide}
              canReorderSlides={canReorderSlides} onMoveSlide={moveSlide}
              registerThumbnailEvictor={registerThumbnailEvictor}
            />
            <div
              role="separator"
              aria-orientation="vertical"
              aria-label={t('presentationViewer.resizeThumbnails')}
              aria-valuemin={MIN_THUMBNAIL_PANE_WIDTH}
              aria-valuemax={Math.round(thumbnailPaneMaxWidth)}
              aria-valuenow={Math.round(thumbnailPaneWidth)}
              tabIndex={0}
              className="presentation-thumbnail-resizer"
              title={t('presentationViewer.resizeThumbnails')}
              data-testid="presentation-thumbnail-resizer"
              data-presentation-thumbnail-resizer
              onPointerDown={startThumbnailResize}
              onKeyDown={onThumbnailResizeKeyDown}
              onDoubleClick={() => commitThumbnailPaneWidth(DEFAULT_THUMBNAIL_PANE_WIDTH)}
            >
              <span className="presentation-thumbnail-resizer-indicator" aria-hidden="true">
                <MoveHorizontal />
              </span>
            </div>
          </>
        ) : null}

        <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
        <main
          ref={stageRef}
          className="presentation-stage relative min-h-0 min-w-0 flex-1 overflow-auto bg-[#d8dadd] dark:bg-[#0c0d0e]"
          data-testid="presentation-stage"
          onClick={onStageClick}
        >
          <div
            className="presentation-zoom-surface flex items-center justify-center"
            style={{ width: surfaceWidth, height: surfaceHeight }}
          >
            <div
              className="relative shrink-0"
              style={{ width: slideSize.width, height: slideSize.height }}
            >
              <div
                ref={slideHostRef}
                className="presentation-slide-host relative h-full w-full overflow-hidden bg-white shadow-[0_4px_22px_rgba(0,0,0,0.24)]"
                data-testid="presentation-slide-host"
                onMouseDown={inline.onSlideHostMouseDown}
              />
              <PresentationInlineField field={inline} />
            </div>
          </div>

          {loading ? (
            <div className="absolute inset-0 flex items-center justify-center bg-[#e7e8ea]/95 dark:bg-[#101214]/95">
              <div className="flex flex-col items-center gap-3 text-sm text-muted-foreground" role="status">
                <LoaderCircle className="h-7 w-7 animate-spin text-[#d24726]" />
                <span><WaitingText text={t('presentationViewer.loading')} /></span>
              </div>
            </div>
          ) : null}

          {loadError ? (
            <div className="absolute inset-0 flex items-center justify-center bg-[#e7e8ea] p-6 dark:bg-[#101214]">
              <div className="flex max-w-[520px] flex-col items-center gap-3 text-center">
                <Presentation className="h-11 w-11 text-[#d24726]" />
                <h2 className="text-[16px] font-semibold">{t('presentationViewer.openFailed')}</h2>
                <p className="text-sm leading-6 text-muted-foreground">
                  {loadError === 'dependency-missing'
                    ? t('presentationViewer.legacyUnavailable')
                    : loadError === 'timeout'
                      ? t('errors.timeout')
                      : loadError === 'file-too-large'
                        ? t('errors.file-too-large')
                        : loadError === 'conversion-failed'
                          ? t('errors.conversion-failed')
                          : t('presentationViewer.invalidPresentation')}
                </p>
                <button
                  type="button"
                  className="presentation-command-button mt-1"
                  onClick={() => {
                    void (async () => {
                      file.bytes = null
                      invalidatePreparedFileCache(filePath)
                      try {
                        await desktopApi.process.probeDependencies()
                      } catch (error) {
                        console.warn('[PresentationViewer] Failed to refresh converter dependencies:', error)
                      }
                      setRetryToken((value) => value + 1)
                    })()
                  }}
                >
                  <RefreshCw className="h-4 w-4" />
                  <span>{t('presentationViewer.retry')}</span>
                </button>
              </div>
            </div>
          ) : null}
        </main>
        <PresentationNotesPane notes={notes} isPresenting={isPresenting} />
        </div>
      </div>
      {editDialogMode ? (
        <PresentationEditDialog
          mode={editDialogMode}
          title={editTitle}
          body={editBody}
          busy={editBusy}
          error={editError}
          onTitleChange={setEditTitle}
          onBodyChange={setEditBody}
          onClose={() => {
            if (!editBusy) {
              setEditDialogMode(null)
              setEditSlideIndex(null)
            }
          }}
          onSubmit={submitEditDialog}
        />
      ) : null}
      </div>
    </TooltipProvider>
  )
}
