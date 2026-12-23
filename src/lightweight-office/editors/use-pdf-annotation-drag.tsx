import { useCallback } from 'react'
import { type PdfEditTool } from '../components/PdfToolbar'
import { MuPdfWorkerClient } from '../pdf/mupdf-client'
import { normalizePdfRect, pdfCanonicalToViewRect, pdfViewToCanonicalRect } from '../pdf/pdf-coordinates'
import type { PdfMutationResult, PdfNormalizedRect, PdfRotation, PdfTextAnnotationRecord, PdfTextSpan } from '../pdf/mupdf-protocol'
import type { DragState, PdfUiAnnotation } from './PdfViewer'

interface PdfAnnotationDragOptions {
  editMode: boolean
  bodyDraftsRef: React.MutableRefObject<Map<string, { annotation: PdfTextAnnotationRecord; redactionRect: PdfNormalizedRect; redactionRects: PdfNormalizedRect[]; originalText: string; originalLineSpans?: PdfTextSpan[][]; backgroundColor: string; }>>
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
  queueMutation: (client: MuPdfWorkerClient,operation: () => Promise<PdfMutationResult>,description: string,synchronizeSelection?: boolean,afterCommit?: (result: PdfMutationResult) => void) => void
  upsertText: (client: MuPdfWorkerClient,record: PdfTextAnnotationRecord) => Promise<PdfMutationResult>
}

export function usePdfAnnotationDrag({
    editMode, bodyDraftsRef, selectAnnotation, enterTextAnnotationEdit, scrollRef, dragStateRef,
    rotationRef, annotationsRef, setAnnotations, dragDetachRef, currentToolRef, clientRef,
    queueMutation, upsertText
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
    dragStateRef.current = {
      annotationId: annotation.id,
      startX: event.clientX,
      startY: event.clientY,
      originalViewRect: pdfCanonicalToViewRect(annotation.rect, rotationRef.current),
      pageWidth: pageRect.width,
      pageHeight: pageRect.height,
      resizeCorner: target.classList.contains('pdf-annot-resize-handle')
        ? target.dataset.corner ?? null
        : null,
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
      const minWidth = 20 / state.pageWidth
      const minHeight = 20 / state.pageHeight
      if (state.resizeCorner) {
        if (state.resizeCorner.includes('e')) next.width = original.width + dx
        if (state.resizeCorner.includes('w')) {
          next.width = original.width - dx
          next.x = original.x + dx
        }
        if (state.resizeCorner.includes('s')) next.height = original.height + dy
        if (state.resizeCorner.includes('n')) {
          next.height = original.height - dy
          next.y = original.y + dy
        }
        next.width = Math.max(next.width, minWidth)
        next.height = Math.max(next.height, minHeight)
      } else {
        next.x = original.x + dx
        next.y = original.y + dy
      }
      next = normalizePdfRect(next)
      const canonical = pdfViewToCanonicalRect(next, rotationRef.current)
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
        // 已保存的正文行：点击后光标直接落在点击位置，不再全选。
        if (
          state && !state.resizeCorner
          && annotation.type === 'text'
          && (annotation.baseline !== undefined || currentToolRef.current === 'text')
        ) {
          enterTextAnnotationEdit(annotation.id, false, state.startX)
        }
        return
      }
      const currentAnnotation = annotationsRef.current.find((record) => record.id === annotation.id)
      const client = clientRef.current
      if (currentAnnotation && client) {
        queueMutation(client, () => currentAnnotation.type === 'text'
          ? upsertText(client, currentAnnotation)
          : client.updateGeometry(currentAnnotation), 'move or resize annotation')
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
