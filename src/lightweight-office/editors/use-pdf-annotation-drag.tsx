import { useCallback } from 'react'
import { type PdfEditTool } from '../components/PdfToolbar'
import { MuPdfWorkerClient } from '../pdf/mupdf-client'
import { normalizePdfRect, pdfCanonicalToViewRect, pdfViewToCanonicalRect, rotateResizeCorner } from '../pdf/pdf-coordinates'
import type { PdfMutationResult, PdfNormalizedRect, PdfRotation, PdfTextAnnotationRecord } from '../pdf/mupdf-protocol'
import type { DragState, PdfUiAnnotation } from './PdfViewer'
import { buildRotatedTextViewportStyle } from './PdfAnnotationText'

interface PdfAnnotationDragOptions {
  editMode: boolean
  bodyDraftsRef: React.MutableRefObject<Map<string, unknown>>
  selectAnnotation: (record: PdfUiAnnotation) => void
  enterTextAnnotationEdit: (annotationId: string,selectAll: boolean,clickX?: number,clickY?: number) => void
  scrollRef: React.RefObject<HTMLDivElement>
  dragStateRef: React.MutableRefObject<DragState | null>
  rotationRef: React.MutableRefObject<PdfRotation>
  annotationsRef: React.MutableRefObject<PdfUiAnnotation[]>
  setAnnotations: React.Dispatch<React.SetStateAction<PdfUiAnnotation[]>>
  dragDetachRef: React.MutableRefObject<(() => void) | null>
  currentToolRef: React.MutableRefObject<PdfEditTool>
  clientRef: React.MutableRefObject<MuPdfWorkerClient | null>
  pendingGeometryRef: React.MutableRefObject<Map<string, { token: number; rect: PdfNormalizedRect }>>
  pendingGeometrySeqRef: React.MutableRefObject<number>
  queueMutation: (client: MuPdfWorkerClient,operation: () => Promise<PdfMutationResult>,description: string,synchronizeSelection?: boolean,afterCommit?: (result: PdfMutationResult) => void) => void
  upsertText: (client: MuPdfWorkerClient,record: PdfTextAnnotationRecord) => Promise<PdfMutationResult>
  onAnnotationCommitted?: (pageIndex: number) => void
}

export function computeDragCanonicalRect(
  state: Pick<DragState, 'startX' | 'startY' | 'originalViewRect' | 'pageWidth' | 'pageHeight' | 'resizeCorner'>,
  clientX: number,
  clientY: number,
  rotation: PdfRotation,
): { canonical: PdfNormalizedRect; moved: boolean } {
  const dx = (clientX - state.startX) / state.pageWidth
  const dy = (clientY - state.startY) / state.pageHeight
  const moved = Math.abs(dx) + Math.abs(dy) > 0.001
  const original = state.originalViewRect
  let next = { ...original }
  const minWidth = Math.min(1, 20 / state.pageWidth)
  const minHeight = Math.min(1, 20 / state.pageHeight)
  if (state.resizeCorner) {
    const origRight = original.x + original.width
    const origBottom = original.y + original.height
    if (state.resizeCorner.includes('e')) {
      next.width = Math.min(1 - original.x, Math.max(Math.min(minWidth, 1 - original.x), original.width + dx))
    }
    if (state.resizeCorner.includes('w')) {
      const effectiveMinWidth = Math.min(minWidth, origRight)
      const clampedX = Math.max(0, Math.min(origRight - effectiveMinWidth, original.x + dx))
      next.x = clampedX
      next.width = origRight - clampedX
    }
    if (state.resizeCorner.includes('s')) {
      next.height = Math.min(1 - original.y, Math.max(Math.min(minHeight, 1 - original.y), original.height + dy))
    }
    if (state.resizeCorner.includes('n')) {
      const effectiveMinHeight = Math.min(minHeight, origBottom)
      const clampedY = Math.max(0, Math.min(origBottom - effectiveMinHeight, original.y + dy))
      next.y = clampedY
      next.height = origBottom - clampedY
    }
  } else {
    next.x = original.x + dx
    next.y = original.y + dy
  }
  next = normalizePdfRect(next)
  return {
    canonical: pdfViewToCanonicalRect(next, rotation),
    moved,
  }
}

function applyRectPercentages(element: HTMLElement, rect: PdfNormalizedRect): void {
  element.style.left = `${rect.x * 100}%`
  element.style.top = `${rect.y * 100}%`
  element.style.width = `${rect.width * 100}%`
  element.style.height = `${rect.height * 100}%`
}

function parseRelativeRotation(value: string | null | undefined): PdfRotation {
  if (value === '90') return 90
  if (value === '180') return 180
  if (value === '270') return 270
  return 0
}

function getCanonicalPageSize(
  state: Pick<DragState, 'pageWidth' | 'pageHeight'>,
  rotation: PdfRotation,
): { canonicalWidth: number; canonicalHeight: number } {
  const swapped = rotation === 90 || rotation === 270
  return {
    canonicalWidth: swapped ? state.pageHeight : state.pageWidth,
    canonicalHeight: swapped ? state.pageWidth : state.pageHeight,
  }
}

function syncRotatedTextPreviewStyle(
  element: HTMLElement,
  rect: PdfNormalizedRect,
  canonicalWidth: number,
  canonicalHeight: number,
): void {
  const container = element.querySelector<HTMLElement>('[data-pdf-text-rotated-container]')
  if (!container) return
  const viewport = container.closest<HTMLElement>('[data-pdf-text-viewport]')
  const delta = parseRelativeRotation(viewport?.getAttribute('data-relative-rotation'))
  if (delta === 0) return
  const style = buildRotatedTextViewportStyle(
    delta,
    rect.width * canonicalWidth,
    rect.height * canonicalHeight,
  )
  if (!style) return
  container.style.width = typeof style.width === 'string' ? style.width : ''
  container.style.height = typeof style.height === 'string' ? style.height : ''
  container.style.transform = typeof style.transform === 'string' ? style.transform : ''
}

export function applyDragPreviewStyle(
  element: HTMLElement,
  state: Pick<DragState, 'originalCanonicalRect' | 'pageWidth' | 'pageHeight' | 'resizeCorner'>,
  canonical: PdfNormalizedRect,
  rotation: PdfRotation,
): void {
  const { canonicalWidth, canonicalHeight } = getCanonicalPageSize(state, rotation)
  if (state.resizeCorner) {
    applyRectPercentages(element, canonical)
    syncRotatedTextPreviewStyle(element, canonical, canonicalWidth, canonicalHeight)
    return
  }
  const tx = (canonical.x - state.originalCanonicalRect.x) * canonicalWidth
  const ty = (canonical.y - state.originalCanonicalRect.y) * canonicalHeight
  element.style.willChange = 'transform'
  element.style.transform = `translate3d(${tx}px, ${ty}px, 0)`
}

export function clearDragPreviewStyle(
  element: HTMLElement | null | undefined,
  state: Pick<DragState, 'originalCanonicalRect' | 'pageWidth' | 'pageHeight' | 'resizeCorner'> | null,
  committedRect?: PdfNormalizedRect,
  rotation: PdfRotation = 0,
): void {
  if (!element) return
  element.style.transform = ''
  element.style.willChange = ''
  const targetRect = committedRect ?? (state?.resizeCorner ? state.originalCanonicalRect : undefined)
  if (!targetRect) return
  applyRectPercentages(element, targetRect)
  if (state) {
    const { canonicalWidth, canonicalHeight } = getCanonicalPageSize(state, rotation)
    syncRotatedTextPreviewStyle(element, targetRect, canonicalWidth, canonicalHeight)
  }
}

export function usePdfAnnotationDrag({
    editMode, bodyDraftsRef, selectAnnotation, enterTextAnnotationEdit, scrollRef, dragStateRef,
    rotationRef, annotationsRef, setAnnotations, dragDetachRef, currentToolRef, clientRef,
    pendingGeometryRef, pendingGeometrySeqRef, queueMutation, upsertText, onAnnotationCommitted
}: PdfAnnotationDragOptions) {
  const startAnnotationDrag = useCallback((
    event: React.PointerEvent<HTMLDivElement>,
    annotation: PdfUiAnnotation,
  ) => {
    if (!editMode || event.button !== 0) return
    // 首次进入编辑时全选；后续点击/拖选交给浏览器定位光标，不能阻止默认行为。
    if ((event.target as HTMLElement).isContentEditable) {
      event.stopPropagation()
      return
    }
    // 正文就地编辑的草稿尚未写入 worker，不允许拖拽/缩放；单击直接回到编辑态
    if (bodyDraftsRef.current.has(annotation.id)) {
      event.preventDefault()
      event.stopPropagation()
      selectAnnotation(annotation)
      enterTextAnnotationEdit(annotation.id, false, event.clientX, event.clientY)
      return
    }
    // preventDefault 会阻止原生失焦：切到别的注释前先让当前编辑框提交内容
    const activeElement = document.activeElement
    if (
      activeElement instanceof HTMLElement
      && activeElement.classList.contains('pdf-annot-text')
      && !event.currentTarget.contains(activeElement)
    ) {
      activeElement.blur()
    }
    event.preventDefault()
    event.stopPropagation()
    dragDetachRef.current?.()
    selectAnnotation(annotation)
    const isDraggable = annotation.type === 'text'
      || annotation.type === 'image'
      || annotation.type === 'note'
      || (annotation.type === 'external' && (annotation.subtype === 'Text' || annotation.subtype === 'FreeText'))
    if (!isDraggable) return
    const pageElement = scrollRef.current?.querySelector<HTMLElement>(
      `[data-page-num="${annotation.pageIndex + 1}"]`,
    )
    const pageRect = pageElement?.getBoundingClientRect()
    if (!pageRect) return
    const currentTarget = event.currentTarget as HTMLElement | null
    const annotElement = currentTarget?.closest?.<HTMLElement>('[data-annot-id]') ?? currentTarget
    const target = event.target as HTMLElement
    const rawCorner = target.classList.contains('pdf-annot-resize-handle')
      ? target.dataset.corner ?? null
      : null
    const originalCanonicalRect = { ...annotation.rect }
    dragStateRef.current = {
      annotationId: annotation.id,
      pageIndex: annotation.pageIndex,
      startX: event.clientX,
      startY: event.clientY,
      originalCanonicalRect,
      originalViewRect: pdfCanonicalToViewRect(annotation.rect, rotationRef.current),
      element: annotElement,
      rafId: null,
      pageWidth: pageRect.width,
      pageHeight: pageRect.height,
      resizeCorner: rawCorner ? rotateResizeCorner(rawCorner, rotationRef.current) : null,
      moved: false,
    }

    const cancelPendingFrame = (state: DragState | null) => {
      if (state && state.rafId != null) {
        cancelAnimationFrame(state.rafId)
        state.rafId = null
      }
    }

    const detachListeners = () => {
      document.removeEventListener('pointermove', onMove)
      document.removeEventListener('pointerup', onUp)
      document.removeEventListener('pointercancel', onCancel)
      dragDetachRef.current = null
    }

    const onMove = (moveEvent: PointerEvent) => {
      const state = dragStateRef.current
      if (!state || state.annotationId !== annotation.id) return
      state.latestClientX = moveEvent.clientX
      state.latestClientY = moveEvent.clientY
      const dx = (moveEvent.clientX - state.startX) / state.pageWidth
      const dy = (moveEvent.clientY - state.startY) / state.pageHeight
      if (Math.abs(dx) + Math.abs(dy) > 0.001) state.moved = true
      if (state.rafId != null) return
      state.rafId = requestAnimationFrame(() => {
        const current = dragStateRef.current
        if (!current || current.annotationId !== annotation.id) return
        current.rafId = null
        if (current.latestClientX === undefined || current.latestClientY === undefined) return
        const { canonical, moved } = computeDragCanonicalRect(
          current,
          current.latestClientX,
          current.latestClientY,
          rotationRef.current,
        )
        if (moved) current.moved = true
        if (!current.moved) return
        current.latestCanonicalRect = canonical
        const el = current.element
        if (el && el.isConnected !== false) {
          applyDragPreviewStyle(el, current, canonical, rotationRef.current)
        }
      })
    }

    const onCancel = () => {
      detachListeners()
      const state = dragStateRef.current
      dragStateRef.current = null
      cancelPendingFrame(state)
      clearDragPreviewStyle(state?.element, state, undefined, rotationRef.current)
    }

    const onUp = () => {
      detachListeners()
      const state = dragStateRef.current
      dragStateRef.current = null
      cancelPendingFrame(state)
      if (!state) return
      if (state.latestClientX !== undefined && state.latestClientY !== undefined) {
        const { canonical, moved } = computeDragCanonicalRect(
          state,
          state.latestClientX,
          state.latestClientY,
          rotationRef.current,
        )
        if (moved) state.moved = true
        if (state.moved) state.latestCanonicalRect = canonical
      }
      if (!state.moved) {
        clearDragPreviewStyle(state.element, state, undefined, rotationRef.current)
        // 已保存的正文行：点击后光标直接落在点击位置（含 Y 坐标），不再全选。
        if (
          !state.resizeCorner
          && annotation.type === 'text'
          && (annotation.baseline !== undefined || currentToolRef.current === 'text')
        ) {
          enterTextAnnotationEdit(annotation.id, false, state.startX, state.startY)
        }
        return
      }
      const currentAnnotation = annotationsRef.current.find((record) => record.id === annotation.id)
      const client = clientRef.current
      if (currentAnnotation && client) {
        const committed = state.latestCanonicalRect
          ? { ...currentAnnotation, rect: state.latestCanonicalRect }
          : currentAnnotation
        clearDragPreviewStyle(state.element, state, committed.rect, rotationRef.current)
        const token = ++pendingGeometrySeqRef.current
        pendingGeometryRef.current.set(annotation.id, { token, rect: committed.rect })
        const optimistic = annotationsRef.current.map((record) => (
          record.id === annotation.id ? committed : record
        ))
        annotationsRef.current = optimistic
        setAnnotations(optimistic)
        queueMutation(client, async () => {
          try {
            return committed.type === 'text'
              ? await upsertText(client, committed)
              : await client.updateGeometry(committed)
          } catch (error) {
            if (
              clientRef.current === client
              && pendingGeometryRef.current.get(annotation.id)?.token === token
            ) {
              const reverted = annotationsRef.current.map((record) => (
                record.id === annotation.id ? { ...record, rect: originalCanonicalRect } : record
              ))
              annotationsRef.current = reverted
              setAnnotations(reverted)
            }
            throw error
          } finally {
            if (pendingGeometryRef.current.get(annotation.id)?.token === token) {
              pendingGeometryRef.current.delete(annotation.id)
            }
          }
        }, 'move or resize annotation', false, () => {
          onAnnotationCommitted?.(committed.pageIndex)
        })
      } else {
        clearDragPreviewStyle(state.element, state, undefined, rotationRef.current)
        if (currentAnnotation) {
          const reverted = annotationsRef.current.map((record) => (
            record.id === annotation.id ? { ...record, rect: originalCanonicalRect } : record
          ))
          annotationsRef.current = reverted
          setAnnotations(reverted)
        }
      }
    }

    document.addEventListener('pointermove', onMove)
    document.addEventListener('pointerup', onUp)
    document.addEventListener('pointercancel', onCancel)
    dragDetachRef.current = () => {
      detachListeners()
      const state = dragStateRef.current
      dragStateRef.current = null
      cancelPendingFrame(state)
      clearDragPreviewStyle(state?.element, state, undefined, rotationRef.current)
    }
  }, [editMode, enterTextAnnotationEdit, onAnnotationCommitted, queueMutation, selectAnnotation, upsertText])
  return startAnnotationDrag
}
