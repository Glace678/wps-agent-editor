import { useCallback } from 'react'
import { type PdfEditTool } from '../components/PdfToolbar'
import { MuPdfWorkerClient } from '../pdf/mupdf-client'
import { normalizePdfRect, pdfCanonicalToViewRect, pdfViewToCanonicalRect, rotateResizeCorner } from '../pdf/pdf-coordinates'
import type { PdfMutationResult, PdfNormalizedRect, PdfRotation, PdfTextAnnotationRecord } from '../pdf/mupdf-protocol'
import type { DragState, PdfUiAnnotation } from './PdfViewer'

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
}

export function usePdfAnnotationDrag({
    editMode, bodyDraftsRef, selectAnnotation, enterTextAnnotationEdit, scrollRef, dragStateRef,
    rotationRef, annotationsRef, setAnnotations, dragDetachRef, currentToolRef, clientRef,
    pendingGeometryRef, pendingGeometrySeqRef, queueMutation, upsertText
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
    selectAnnotation(annotation)
    const pageElement = scrollRef.current?.querySelector<HTMLElement>(
      `[data-page-num="${annotation.pageIndex + 1}"]`,
    )
    const pageRect = pageElement?.getBoundingClientRect()
    if (!pageRect) return
    const target = event.target as HTMLElement
    const rawCorner = target.classList.contains('pdf-annot-resize-handle')
      ? target.dataset.corner ?? null
      : null
    const originalCanonicalRect: PdfNormalizedRect = { ...annotation.rect }
    dragStateRef.current = {
      annotationId: annotation.id,
      startX: event.clientX,
      startY: event.clientY,
      originalViewRect: pdfCanonicalToViewRect(annotation.rect, rotationRef.current),
      pageWidth: pageRect.width,
      pageHeight: pageRect.height,
      resizeCorner: rawCorner ? rotateResizeCorner(rawCorner, rotationRef.current) : null,
      moved: false,
    }

    const onMove = (moveEvent: PointerEvent) => {
      const state = dragStateRef.current
      if (!state || state.annotationId !== annotation.id) return
      const dx = (moveEvent.clientX - state.startX) / state.pageWidth
      const dy = (moveEvent.clientY - state.startY) / state.pageHeight
      if (Math.abs(dx) + Math.abs(dy) > 0.001) state.moved = true
      const original = state.originalViewRect
      let next = { ...original }
      const minWidth = Math.min(1, 20 / state.pageWidth)
      const minHeight = Math.min(1, 20 / state.pageHeight)
      if (state.resizeCorner) {
        const origRight = original.x + original.width
        const origBottom = original.y + original.height
        if (state.resizeCorner.includes('e')) {
          next.width = Math.min(1 - original.x, Math.max(minWidth, original.width + dx))
        }
        if (state.resizeCorner.includes('w')) {
          const clampedX = Math.min(origRight - minWidth, Math.max(0, original.x + dx))
          next.x = clampedX
          next.width = origRight - clampedX
        }
        if (state.resizeCorner.includes('s')) {
          next.height = Math.min(1 - original.y, Math.max(minHeight, original.height + dy))
        }
        if (state.resizeCorner.includes('n')) {
          const clampedY = Math.min(origBottom - minHeight, Math.max(0, original.y + dy))
          next.y = clampedY
          next.height = origBottom - clampedY
        }
      } else {
        next.x = original.x + dx
        next.y = original.y + dy
      }
      next = normalizePdfRect(next)
      const canonical = pdfViewToCanonicalRect(next, rotationRef.current)
      state.latestCanonicalRect = canonical
      const updated = annotationsRef.current.map((record) => (
        record.id === annotation.id ? { ...record, rect: canonical } : record
      ))
      annotationsRef.current = updated
      setAnnotations(updated)
    }

    const onUp = () => {
      document.removeEventListener('pointermove', onMove)
      document.removeEventListener('pointerup', onUp)
      document.removeEventListener('pointercancel', onUp)
      dragDetachRef.current = null
      const state = dragStateRef.current
      dragStateRef.current = null
      if (!state?.moved) {
        // 已保存的正文行：点击后光标直接落在点击位置（含 Y 坐标），不再全选。
        if (
          state && !state.resizeCorner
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
        }, 'move or resize annotation')
      } else if (currentAnnotation) {
        const reverted = annotationsRef.current.map((record) => (
          record.id === annotation.id ? { ...record, rect: originalCanonicalRect } : record
        ))
        annotationsRef.current = reverted
        setAnnotations(reverted)
      }
    }

    document.addEventListener('pointermove', onMove)
    document.addEventListener('pointerup', onUp)
    document.addEventListener('pointercancel', onUp)
    dragDetachRef.current = () => {
      document.removeEventListener('pointermove', onMove)
      document.removeEventListener('pointerup', onUp)
      document.removeEventListener('pointercancel', onUp)
      dragStateRef.current = null
    }
  }, [editMode, enterTextAnnotationEdit, queueMutation, selectAnnotation, upsertText])
  return startAnnotationDrag
}
