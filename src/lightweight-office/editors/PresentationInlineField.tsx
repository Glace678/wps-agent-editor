import { useCallback, useEffect, useMemo, useRef, useState, type MouseEvent as ReactMouseEvent, type RefObject } from 'react'
import type { PptxViewer, TextIndexEntry } from '@aiden0z/pptx-renderer'
import { useTranslation } from '@/lib/i18n/runtime'
import { isImeComposing } from '@/lib/ime'
import { hasOpenModalDialog } from '@/lib/use-modal-dialog'
import type { PresentationEditOperation } from '@/types/presentation'
import type { PresentationFileSession } from '../utils/presentation-file-session'
import { editableTextOnSlide } from '../utils/presentation-editable-index'
import { mainSlideElement } from '../utils/presentation-outline'

interface InlineSelection { slideIndex: number; entry: TextIndexEntry }
interface SlideRect { width: number; height: number }
interface InlineOptions {
  viewer: PptxViewer | null
  viewerRef: RefObject<PptxViewer>
  slideHostRef: RefObject<HTMLDivElement>
  stageFocusRef?: RefObject<HTMLElement>
  file: PresentationFileSession
  currentSlide: number
  loading: boolean
  editBusy: boolean
  isPresenting: boolean
  executeEditOperation: (op: PresentationEditOperation) => Promise<unknown>
}

export function findTopmostEditableShape(
  entries: readonly TextIndexEntry[],
  x: number,
  y: number,
): TextIndexEntry | undefined {
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const entry = entries[i]
    const b = entry.bounds
    if (x >= b.x && x <= b.x + b.w && y >= b.y && y <= b.y + b.h) {
      return entry
    }
  }
  return undefined
}

export function usePresentationInlineField({ viewer, viewerRef, slideHostRef, stageFocusRef, file, currentSlide, loading, editBusy, isPresenting, executeEditOperation }: InlineOptions) {
  const [edit, setEdit] = useState<InlineSelection | null>(null)
  const [text, setText] = useState('')
  const [slideRect, setSlideRect] = useState<SlideRect | null>(null)
  const [saving, setSaving] = useState(false)
  const selection = useRef<InlineSelection | null>(null)
  const draft = useRef('')
  const activeFileRef = useRef(file)
  activeFileRef.current = file
  const currentSlideRef = useRef(currentSlide)
  currentSlideRef.current = currentSlide
  const isPresentingRef = useRef(isPresenting)
  isPresentingRef.current = isPresenting
  const inFlightCommitRef = useRef<{ file: PresentationFileSession; promise: Promise<boolean> } | null>(null)
  const suppressStageClickFocusRef = useRef(false)
  const focusRestoreRafRef = useRef<number | null>(null)

  const cancelPendingFocusRestore = useCallback(() => {
    if (focusRestoreRafRef.current !== null) {
      if (typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(focusRestoreRafRef.current)
      }
      focusRestoreRafRef.current = null
    }
  }, [])

  useEffect(() => cancelPendingFocusRestore, [cancelPendingFocusRestore])

  const editable = useMemo(() => {
    let cache: TextIndexEntry[] | undefined
    return () => {
      if (cache) return cache
      try {
        cache = viewer?.presentationData ? editableTextOnSlide(viewer.presentationData, currentSlide) : []
      } catch (cause) {
        console.warn('[PresentationViewer] Unable to build editable text index:', cause)
        cache = []
      }
      return cache
    }
  }, [currentSlide, viewer])

  const close = useCallback((restoreFocus = true) => {
    const hadSelection = selection.current !== null
    selection.current = null
    draft.current = ''
    setEdit(null)
    setText('')
    setSlideRect(null)
    cancelPendingFocusRestore()
    if (!hadSelection || !restoreFocus || isPresentingRef.current) return
    const restoreStageFocus = () => {
      focusRestoreRafRef.current = null
      if (isPresentingRef.current || hasOpenModalDialog()) return
      const active = typeof document !== 'undefined' ? document.activeElement : null
      if (active && active !== document.body && active !== document.documentElement) return
      const target = stageFocusRef?.current
        ?? slideHostRef.current?.closest<HTMLElement>('[data-testid="presentation-viewer"]')
      if (target?.isConnected) {
        target.focus({ preventScroll: true })
      }
    }
    if (typeof requestAnimationFrame === 'function') {
      focusRestoreRafRef.current = requestAnimationFrame(restoreStageFocus)
    } else {
      queueMicrotask(restoreStageFocus)
    }
  }, [cancelPendingFocusRestore, slideHostRef, stageFocusRef])

  const hasDraft = useCallback(
    () => Boolean(
      inFlightCommitRef.current?.file === file
      || (selection.current && draft.current !== selection.current.entry.text),
    ),
    [file],
  )

  const change = useCallback((next: string) => {
    draft.current = next
    setText(next)
  }, [])

  const commit = useCallback(async (): Promise<boolean> => {
    const inFlight = inFlightCommitRef.current
    if (inFlight && inFlight.file === file) {
      return inFlight.promise
    }
    const item = selection.current
    const next = draft.current
    if (!item || next === item.entry.text) {
      close()
      return true
    }
    if (loading) return false

    let resolveCommit!: (value: boolean) => void
    const promise = new Promise<boolean>((resolve) => { resolveCommit = resolve })
    const entry = { file, promise }
    inFlightCommitRef.current = entry
    setSaving(true)

    void (async () => {
      try {
        const result = await executeEditOperation({
          type: 'updateNodeText',
          slideIndex: item.slideIndex,
          nodeId: item.entry.nodeId,
          text: next,
        })
        const ok = Boolean(result)
        if (ok && activeFileRef.current === file && selection.current === item) {
          close()
        }
        resolveCommit(ok)
      } catch (error) {
        console.error('[PresentationViewer] Inline slide edit commit failed:', error)
        resolveCommit(false)
      } finally {
        if (inFlightCommitRef.current === entry) {
          inFlightCommitRef.current = null
        }
        if (activeFileRef.current === file) {
          setSaving(false)
        }
      }
    })()

    return promise
  }, [close, executeEditOperation, file, loading])

  const commitRef = useRef(commit)
  commitRef.current = commit
  const commitAndClearIfHidden = useCallback((item: InlineSelection | null) => {
    void commitRef.current().then((ok) => {
      if (
        !ok
        && item
        && activeFileRef.current === file
        && selection.current === item
        && (currentSlideRef.current !== item.slideIndex || isPresentingRef.current)
      ) {
        close()
      }
    })
  }, [close, file])
  const prevFileRef = useRef(file)
  const prevSlideRef = useRef(currentSlide)
  const prevPresentingRef = useRef(isPresenting)
  const prevLoadingRef = useRef(loading)
  const prevViewerRef = useRef(viewer)

  useEffect(() => {
    const fileChanged = prevFileRef.current !== file
    const slideChanged = prevSlideRef.current !== currentSlide
    const startedPresenting = !prevPresentingRef.current && isPresenting
    const reloadStarted = (!prevLoadingRef.current && loading)
      || (prevViewerRef.current !== null && viewer !== prevViewerRef.current)

    prevFileRef.current = file
    prevSlideRef.current = currentSlide
    prevPresentingRef.current = isPresenting
    prevLoadingRef.current = loading
    prevViewerRef.current = viewer

    if (fileChanged) {
      setSaving(false)
      close(false)
      return
    }
    if (reloadStarted && inFlightCommitRef.current?.file !== file) {
      if (selection.current) {
        close(false)
      }
      return
    }
    if (slideChanged || startedPresenting) {
      const item = selection.current
      if (item && draft.current !== item.entry.text) {
        commitAndClearIfHidden(item)
      } else if (item) {
        close(!startedPresenting)
      }
    }
  }, [close, commitAndClearIfHidden, currentSlide, file, isPresenting, loading, viewer])

  const isOverlayActive = Boolean(edit && edit.slideIndex === currentSlide && !isPresenting)

  useEffect(() => {
    if (!isOverlayActive) {
      setSlideRect(null)
      return
    }
    const host = slideHostRef.current
    if (!host) return

    let observedSlide: HTMLElement | null = null
    let rafId: number | null = null
    let disposed = false

    const measure = () => {
      if (disposed) return
      const slide = mainSlideElement(host)
      const rect = slide?.getBoundingClientRect()
      if (!rect || rect.width <= 0 || rect.height <= 0) return
      setSlideRect((prev) => (
        prev && prev.width === rect.width && prev.height === rect.height
          ? prev
          : { width: rect.width, height: rect.height }
      ))
    }

    const scheduleMeasure = () => {
      if (disposed) return
      if (typeof requestAnimationFrame !== 'function') {
        measure()
        return
      }
      if (rafId !== null) return
      rafId = requestAnimationFrame(() => {
        rafId = null
        measure()
      })
    }

    const resizeObserver = typeof ResizeObserver !== 'undefined'
      ? new ResizeObserver(() => scheduleMeasure())
      : null

    const syncObservedSlide = (immediate = false) => {
      const nextSlide = mainSlideElement(host)
      if (resizeObserver && nextSlide !== observedSlide) {
        if (observedSlide) resizeObserver.unobserve(observedSlide)
        if (nextSlide) resizeObserver.observe(nextSlide)
        observedSlide = nextSlide
      }
      if (immediate) {
        measure()
      } else {
        scheduleMeasure()
      }
    }

    resizeObserver?.observe(host)
    syncObservedSlide(true)

    const mutationObserver = typeof MutationObserver !== 'undefined'
      ? new MutationObserver(() => syncObservedSlide())
      : null
    mutationObserver?.observe(host, { childList: true, subtree: true })

    if (typeof window !== 'undefined') {
      window.addEventListener('resize', scheduleMeasure)
    }

    return () => {
      disposed = true
      if (rafId !== null) {
        if (typeof cancelAnimationFrame === 'function') {
          cancelAnimationFrame(rafId)
        }
        rafId = null
      }
      resizeObserver?.disconnect()
      mutationObserver?.disconnect()
      if (typeof window !== 'undefined') {
        window.removeEventListener('resize', scheduleMeasure)
      }
    }
  }, [isOverlayActive, slideHostRef, viewer])

  const onSlideHostMouseDown = useCallback((event: ReactMouseEvent<HTMLDivElement>) => {
    if (isPresenting || loading || editBusy || inFlightCommitRef.current?.file === file) return
    if (event.target instanceof HTMLElement && event.target.closest('[data-presentation-inline-edit]')) return
    const slide = mainSlideElement(slideHostRef.current), current = viewerRef.current
    if (!slide || !current) return
    const rect = slide.getBoundingClientRect()
    if (rect.width <= 0 || rect.height <= 0) return
    const x = (event.clientX - rect.left) * current.slideWidth / rect.width
    const y = (event.clientY - rect.top) * current.slideHeight / rect.height
    const hit = findTopmostEditableShape(editable(), x, y)
    if (!hit) { commitAndClearIfHidden(selection.current); return }
    if (
      selection.current
      && (selection.current.slideIndex !== currentSlide || selection.current.entry.nodeId !== hit.nodeId)
    ) {
      if (draft.current !== selection.current.entry.text) {
        // Commit the modified shape first instead of opening a second box on top
        // of an in-flight reload that would silently drop the second edit.
        event.preventDefault()
        commitAndClearIfHidden(selection.current)
        return
      }
      close()
    }
    event.preventDefault()
    suppressStageClickFocusRef.current = true
    const item = { slideIndex: currentSlide, entry: hit }
    selection.current = item
    setSlideRect({ width: rect.width, height: rect.height })
    setEdit(item)
    change(hit.text)
  }, [change, close, commitAndClearIfHidden, currentSlide, editBusy, editable, file, isPresenting, loading, slideHostRef, viewerRef])

  const editKey = edit ? `${edit.slideIndex}:${edit.entry.nodeId}` : null
  let metrics = null
  if (edit && edit.slideIndex === currentSlide && !isPresenting) {
    const data = viewer?.presentationData
    if (slideRect && data && data.width > 0 && data.height > 0 && slideRect.width > 0 && slideRect.height > 0) {
      const { x, y, w, h } = edit.entry.bounds
      const sx = slideRect.width / data.width
      const sy = slideRect.height / data.height
      metrics = { left: x * sx, top: y * sy, width: Math.max(1, w * sx), height: Math.max(1, h * sy) }
    }
  }
  return { editKey, text, metrics, saving, change, close, commit, hasDraft, onSlideHostMouseDown, suppressStageClickFocusRef }
}

export interface PresentationHistoryActionContext {
  file: PresentationFileSession
  getActiveFile: () => PresentationFileSession
  hasInlineDraft: () => boolean
  commitInline: (() => Promise<boolean>) | null
  undo: () => Promise<boolean>
  redo: () => Promise<boolean>
  onError: (action: 'undo' | 'redo', error: unknown) => void
}

export interface PendingPresentationHistoryAction {
  file: PresentationFileSession
  promise: Promise<void>
}

export function dispatchPresentationHistoryAction(
  action: 'undo' | 'redo',
  pendingRef: { current: PendingPresentationHistoryAction | null },
  context: PresentationHistoryActionContext,
): boolean {
  if (pendingRef.current?.file === context.file) {
    return true
  }
  const targetFile = context.file
  const hasDraft = context.hasInlineDraft()
  const commitInline = context.commitInline
  const task = (async () => {
    if (hasDraft && commitInline) {
      const committed = await commitInline()
      if (!committed || context.getActiveFile() !== targetFile) {
        return
      }
    }
    if (context.getActiveFile() !== targetFile) {
      return
    }
    if (action === 'undo') {
      if (targetFile.canUndo) {
        await context.undo()
      }
    } else if (targetFile.canRedo) {
      await context.redo()
    }
  })()
  const entry: PendingPresentationHistoryAction = { file: targetFile, promise: task }
  pendingRef.current = entry
  void task.catch((error) => {
    context.onError(action, error)
  }).finally(() => {
    if (pendingRef.current === entry) {
      pendingRef.current = null
    }
  })
  return true
}

export function isMenuFocusTransition(relatedTarget: EventTarget | null): boolean {
  return relatedTarget instanceof Element
    && Boolean(relatedTarget.closest('[data-preserve-inline-focus="true"]'))
}

export function PresentationInlineField({ field }: { field: ReturnType<typeof usePresentationInlineField> }) {
  const { t } = useTranslation()
  if (!field.metrics) return null
  return (
    <div className="presentation-inline-edit" data-testid="presentation-inline-edit" data-presentation-inline-edit style={field.metrics}>
      <textarea key={field.editKey} autoFocus aria-label={t('presentationViewer.editSlideText')} value={field.text} spellCheck={false}
        readOnly={field.saving}
        aria-busy={field.saving || undefined}
        onChange={event => { if (!field.saving) field.change(event.target.value) }}
        onBlur={event => {
          if (isMenuFocusTransition(event.relatedTarget)) return
          void field.commit()
        }}
        onKeyDown={event => {
          event.stopPropagation()
          if (isImeComposing(event)) return
          if (event.key === 'Escape') { event.preventDefault(); if (!field.saving) field.close(); return }
          if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) { event.preventDefault(); void field.commit(); return }
        }}
      />
    </div>
  )
}
