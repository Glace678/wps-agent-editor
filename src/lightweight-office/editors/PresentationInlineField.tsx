import { useCallback, useEffect, useMemo, useRef, useState, type MouseEvent as ReactMouseEvent, type RefObject } from 'react'
import type { PptxViewer, TextIndexEntry } from '@aiden0z/pptx-renderer'
import { useTranslation } from '@/lib/i18n/runtime'
import type { PresentationEditOperation } from '@/types/presentation'
import type { PresentationFileSession } from '../utils/presentation-file-session'
import { editableTextOnSlide } from '../utils/presentation-editable-index'
import { mainSlideElement } from '../utils/presentation-outline'

interface InlineSelection { slideIndex: number; entry: TextIndexEntry }
interface InlineOptions {
  viewer: PptxViewer | null
  viewerRef: RefObject<PptxViewer>
  slideHostRef: RefObject<HTMLDivElement>
  file: PresentationFileSession
  currentSlide: number
  loading: boolean
  editBusy: boolean
  isPresenting: boolean
  executeEditOperation: (op: PresentationEditOperation) => Promise<unknown>
}

export function usePresentationInlineField({ viewer, viewerRef, slideHostRef, file, currentSlide, loading, editBusy, isPresenting, executeEditOperation }: InlineOptions) {
  const [edit, setEdit] = useState<InlineSelection | null>(null)
  const [text, setText] = useState('')
  const selection = useRef<InlineSelection | null>(null)
  const draft = useRef('')
  const inFlightCommitRef = useRef<{ file: PresentationFileSession; promise: Promise<boolean> } | null>(null)
  const suppressStageClickFocusRef = useRef(false)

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

  const close = useCallback(() => {
    selection.current = null
    draft.current = ''
    setEdit(null)
    setText('')
  }, [])
  useEffect(close, [close, currentSlide, file])

  const hasDraft = useCallback(
    () => Boolean(
      inFlightCommitRef.current?.file === file
      || (selection.current && draft.current !== selection.current.entry.text),
    ),
    [file],
  )

  const change = (next: string) => { draft.current = next; setText(next) }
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
    if (editBusy || loading) return false
    close()
    let entry: { file: PresentationFileSession; promise: Promise<boolean> }
    const promise = executeEditOperation({
      type: 'updateNodeText',
      slideIndex: item.slideIndex,
      nodeId: item.entry.nodeId,
      text: next,
    }).then((result) => Boolean(result))
      .finally(() => {
        if (inFlightCommitRef.current === entry) {
          inFlightCommitRef.current = null
        }
      })
    entry = { file, promise }
    inFlightCommitRef.current = entry
    return promise
  }, [close, editBusy, executeEditOperation, file, loading])

  const onSlideHostMouseDown = useCallback((event: ReactMouseEvent<HTMLDivElement>) => {
    if (isPresenting || loading || editBusy) return
    if (event.target instanceof HTMLElement && event.target.closest('[data-presentation-inline-edit]')) return
    const slide = mainSlideElement(slideHostRef.current), current = viewerRef.current
    if (!slide || !current) return
    const rect = slide.getBoundingClientRect()
    if (rect.width <= 0 || rect.height <= 0) return
    const x = (event.clientX - rect.left) * current.slideWidth / rect.width
    const y = (event.clientY - rect.top) * current.slideHeight / rect.height
    const hit = editable().find(({bounds: b}) => x >= b.x && x <= b.x+b.w && y >= b.y && y <= b.y+b.h)
    if (!hit) { void commit(); return }
    if (selection.current && selection.current.entry.nodeId !== hit.nodeId) {
      if (draft.current !== selection.current.entry.text) {
        // Commit the modified shape first instead of opening a second box on top
        // of an in-flight reload that would silently drop the second edit.
        event.preventDefault()
        void commit()
        return
      }
      close()
    }
    event.preventDefault()
    suppressStageClickFocusRef.current = true
    const item = {slideIndex: currentSlide, entry: hit}
    selection.current = item
    setEdit(item)
    change(hit.text)
  }, [close, commit, currentSlide, editBusy, editable, isPresenting, loading, slideHostRef, viewerRef])

  let metrics = null
  if (edit && edit.slideIndex === currentSlide && !isPresenting) {
    const data = viewer?.presentationData, rect = mainSlideElement(slideHostRef.current)?.getBoundingClientRect()
    if (rect && data && data.width > 0 && data.height > 0 && rect.width > 0 && rect.height > 0) {
      const {x, y, w, h} = edit.entry.bounds, sx = rect.width/data.width, sy = rect.height/data.height
      metrics = { left:x*sx, top:y*sy, width:Math.max(1,w*sx), height:Math.max(1,h*sy) }
    }
  }
  return { text, metrics, change, close, commit, hasDraft, onSlideHostMouseDown, suppressStageClickFocusRef }
}

export function PresentationInlineField({ field }: { field: ReturnType<typeof usePresentationInlineField> }) {
  const { t } = useTranslation()
  if (!field.metrics) return null
  return (
    <div className="presentation-inline-edit" data-testid="presentation-inline-edit" data-presentation-inline-edit style={field.metrics}>
      <textarea autoFocus aria-label={t('presentationViewer.editSlideText')} value={field.text} spellCheck={false}
        onChange={event => field.change(event.target.value)} onBlur={() => void field.commit()}
        onKeyDown={event => {
          if (event.key === 'Escape') { event.preventDefault(); field.close(); return }
          if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) { event.preventDefault(); void field.commit(); return }
          event.stopPropagation()
        }}
      />
    </div>
  )
}
