import {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
} from 'react'
import {
  Highlighter,
  MessageSquareText,
  StickyNote,
  Strikethrough,
  Trash2,
  Type,
  Underline,
  X,
} from 'lucide-react'
import { useTranslation } from '@/lib/i18n/runtime'
import { isImeComposing } from '@/lib/ime'
import { cn } from '@/lib/utils'
import { PDF_MARKUP_COLORS } from '../components/PdfToolbar'
import type {
  PdfAnnotationRecord,
  PdfExternalAnnotationSubtype,
  PdfNormalizedQuad,
  PdfReviewAnnotationPatch,
  PdfReviewAnnotationRecord,
} from '../pdf/mupdf-protocol'
import {
  pdfQuadPolygonPoints,
  pdfQuadStrikeoutSegment,
  pdfQuadToRect,
  pdfQuadUnderlineSegment,
  pdfRectToOrientedQuad,
} from '../pdf/pdf-coordinates'

type ReviewVisualKind = 'highlight' | 'underline' | 'strikeout' | 'note' | 'freetext'

export function isReviewAnnotation(
  record: { type: PdfAnnotationRecord['type'] },
): record is PdfReviewAnnotationRecord {
  return record.type === 'highlight'
    || record.type === 'underline'
    || record.type === 'strikeout'
    || record.type === 'note'
    || record.type === 'external'
}

function externalSubtypeToKind(subtype: PdfExternalAnnotationSubtype): ReviewVisualKind {
  switch (subtype) {
    case 'Highlight':
      return 'highlight'
    case 'Underline':
      return 'underline'
    case 'StrikeOut':
      return 'strikeout'
    case 'Text':
      return 'note'
    case 'FreeText':
      return 'freetext'
  }
}

export function reviewVisualKind(record: PdfReviewAnnotationRecord): ReviewVisualKind {
  return record.type === 'external' ? externalSubtypeToKind(record.subtype) : record.type
}

function ReviewKindIcon({ kind, className }: { kind: ReviewVisualKind; className?: string }) {
  switch (kind) {
    case 'highlight':
      return <Highlighter className={className} />
    case 'underline':
      return <Underline className={className} />
    case 'strikeout':
      return <Strikethrough className={className} />
    case 'note':
      return <StickyNote className={className} />
    case 'freetext':
      return <Type className={className} />
  }
}

type Translator = ReturnType<typeof useTranslation>['t']

function annotationKindLabel(kind: ReviewVisualKind, t: Translator): string {
  switch (kind) {
    case 'highlight':
      return t('pdfViewer.annotationTypeHighlight')
    case 'underline':
      return t('pdfViewer.annotationTypeUnderline')
    case 'strikeout':
      return t('pdfViewer.annotationTypeStrikeout')
    case 'note':
      return t('pdfViewer.annotationTypeNote')
    case 'freetext':
      return t('pdfViewer.annotationTypeFreeText')
  }
}

function annotationColorLabel(swatch: string, t: Translator): string {
  switch (swatch.toLowerCase()) {
    case '#ffe066':
      return t('pdfViewer.annotationColorYellow')
    case '#8ce99a':
      return t('pdfViewer.annotationColorGreen')
    case '#74c0fc':
      return t('pdfViewer.annotationColorBlue')
    case '#ffa8a8':
      return t('pdfViewer.annotationColorRed')
    case '#e599f7':
      return t('pdfViewer.annotationColorPurple')
    case '#ffc078':
      return t('pdfViewer.annotationColorOrange')
    default:
      return swatch
  }
}

function buildAnnotationAccessibleLabel(record: PdfReviewAnnotationRecord, t: Translator): string {
  const kindText = annotationKindLabel(reviewVisualKind(record), t)
  const pageText = `P.${record.pageIndex + 1}`
  const summary = record.contents.trim().replace(/\s+/g, ' ').slice(0, 80)
  return summary ? `${kindText} ${pageText}: ${summary}` : `${kindText} ${pageText}`
}

export function PdfReviewAnnotationOverlay({
  annotation,
  selected,
  pointerEnabled,
  editMode = false,
  onSelect,
  onPointerDown,
}: {
  annotation: PdfReviewAnnotationRecord
  selected: boolean
  pointerEnabled: boolean
  editMode?: boolean
  onSelect: (annotation: PdfReviewAnnotationRecord) => void
  onPointerDown?: (event: ReactPointerEvent<HTMLDivElement>, annotation: PdfReviewAnnotationRecord) => void
}) {
  const { t } = useTranslation()
  const kind = reviewVisualKind(annotation)
  const color = annotation.color || '#ffe066'
  const overlayLabel = buildAnnotationAccessibleLabel(annotation, t)
  const pointerDownPosRef = useRef<{ x: number; y: number } | null>(null)

  const wasClick = (clientX: number, clientY: number): boolean => {
    const start = pointerDownPosRef.current
    pointerDownPosRef.current = null
    if (!start) return true
    return Math.hypot(clientX - start.x, clientY - start.y) <= 4
  }

  const handleOverlayKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (!pointerEnabled) return
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault()
      event.stopPropagation()
      onSelect(annotation)
    }
  }

  if (kind === 'highlight' || kind === 'underline' || kind === 'strikeout') {
    const quads: PdfNormalizedQuad[] = annotation.quadPoints && annotation.quadPoints.length > 0
      ? annotation.quadPoints
      : [pdfRectToOrientedQuad(annotation.rect, 0)]
    const rects = quads.map(pdfQuadToRect)
    const highlightOpacity = Math.max(0.22, Math.min(0.55, annotation.opacity || 0.4))
    const visualOpacity = kind === 'highlight' ? highlightOpacity : (annotation.opacity || 1)
    // In browse mode, keep markup quads pointer-events: none so native drag-selection
    // across highlighted text is never blocked (PdfViewer handles collapsed-click selection).
    const interactiveQuads = pointerEnabled && editMode
    return (
      <div
        data-annot-id={annotation.id}
        data-review-annot-type={annotation.type}
        className="pointer-events-none absolute inset-0"
      >
        <svg
          aria-hidden="true"
          data-review-markup-visual={kind}
          className="pointer-events-none absolute inset-0 h-full w-full overflow-visible"
          viewBox="0 0 100 100"
          preserveAspectRatio="none"
          style={{
            opacity: visualOpacity,
            mixBlendMode: kind === 'highlight' ? 'multiply' : undefined,
          }}
        >
          {quads.map((quad, index) => {
            if (kind === 'highlight') {
              const points = pdfQuadPolygonPoints(quad)
                .map((point) => `${point.x * 100},${point.y * 100}`)
                .join(' ')
              return <polygon key={index} points={points} fill={color} />
            }
            const segment = kind === 'underline'
              ? pdfQuadUnderlineSegment(quad)
              : pdfQuadStrikeoutSegment(quad)
            return (
              <line
                key={index}
                x1={segment.x1 * 100}
                y1={segment.y1 * 100}
                x2={segment.x2 * 100}
                y2={segment.y2 * 100}
                stroke={color}
                strokeWidth={2}
                strokeLinecap="butt"
                vectorEffect="non-scaling-stroke"
              />
            )
          })}
        </svg>
        {rects.map((rect, index) => {
          const isFocusStop = index === 0
          return (
            <div
              key={index}
              role={isFocusStop ? 'button' : undefined}
              tabIndex={isFocusStop ? (pointerEnabled ? 0 : -1) : undefined}
              aria-label={isFocusStop ? overlayLabel : undefined}
              aria-pressed={isFocusStop ? selected : undefined}
              title={annotation.contents || undefined}
              className={cn(
                'absolute rounded-[2px]',
                isFocusStop && 'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#0f6cbd] focus-visible:ring-offset-1 dark:focus-visible:ring-[#60a5fa]',
                interactiveQuads && 'cursor-pointer',
                selected && 'ring-2 ring-[#0f6cbd] ring-offset-1 dark:ring-[#60a5fa]',
              )}
              style={{
                left: `${rect.x * 100}%`,
                top: `${rect.y * 100}%`,
                width: `${rect.width * 100}%`,
                height: `${rect.height * 100}%`,
                pointerEvents: interactiveQuads ? 'auto' : 'none',
              }}
              onPointerDown={(event) => {
                if (!interactiveQuads) return
                event.stopPropagation()
                onSelect(annotation)
              }}
              onKeyDown={isFocusStop ? handleOverlayKeyDown : undefined}
            />
          )
        })}
      </div>
    )
  }

  if (kind === 'note') {
    return (
      <div
        data-annot-id={annotation.id}
        data-review-annot-type={annotation.type}
        role="button"
        tabIndex={pointerEnabled ? 0 : -1}
        aria-label={overlayLabel}
        aria-pressed={selected}
        title={annotation.contents || undefined}
        className={cn(
          'absolute flex items-center justify-center rounded-md border border-black/20 shadow-sm transition-transform hover:scale-105 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#0f6cbd] focus-visible:ring-offset-1 dark:focus-visible:ring-[#60a5fa]',
          pointerEnabled && 'cursor-pointer',
          selected && 'ring-2 ring-[#0f6cbd] ring-offset-1 dark:ring-[#60a5fa]',
        )}
        style={{
          left: `${annotation.rect.x * 100}%`,
          top: `${annotation.rect.y * 100}%`,
          width: `${annotation.rect.width * 100}%`,
          height: `${annotation.rect.height * 100}%`,
          minWidth: 22,
          minHeight: 22,
          backgroundColor: color,
          opacity: Math.max(0.4, Math.min(1, annotation.opacity || 1)),
          pointerEvents: pointerEnabled ? 'auto' : 'none',
        }}
        onPointerDown={(event) => {
          pointerDownPosRef.current = { x: event.clientX, y: event.clientY }
          if (onPointerDown) {
            onPointerDown(event, annotation)
          } else {
            event.stopPropagation()
            onSelect(annotation)
          }
        }}
        onClick={(event) => {
          if (!onPointerDown) return
          if (wasClick(event.clientX, event.clientY)) {
            onSelect(annotation)
          }
        }}
        onKeyDown={handleOverlayKeyDown}
      >
        <StickyNote className="h-3.5 w-3.5 text-black/75" />
      </div>
    )
  }

  // External FreeText annotation: MuPDF keeps original appearance rasterized on the canvas,
  // so render only a transparent hit/selection outline in the DOM.
  return (
    <div
      data-annot-id={annotation.id}
      data-review-annot-type={annotation.type}
      role="button"
      tabIndex={pointerEnabled ? 0 : -1}
      aria-label={overlayLabel}
      aria-pressed={selected}
      title={annotation.contents || undefined}
      className={cn(
        'absolute rounded-[2px] border border-transparent bg-transparent transition-colors hover:border-black/25 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#0f6cbd] focus-visible:ring-offset-1 dark:focus-visible:ring-[#60a5fa]',
        pointerEnabled && 'cursor-pointer',
        selected && 'border-[#0f6cbd] ring-2 ring-[#0f6cbd] ring-offset-1 dark:border-[#60a5fa] dark:ring-[#60a5fa]',
      )}
      style={{
        left: `${annotation.rect.x * 100}%`,
        top: `${annotation.rect.y * 100}%`,
        width: `${annotation.rect.width * 100}%`,
        height: `${annotation.rect.height * 100}%`,
        pointerEvents: pointerEnabled ? 'auto' : 'none',
      }}
      onPointerDown={(event) => {
        pointerDownPosRef.current = { x: event.clientX, y: event.clientY }
        if (onPointerDown) {
          onPointerDown(event, annotation)
        } else {
          event.stopPropagation()
          onSelect(annotation)
        }
      }}
      onClick={(event) => {
        if (!onPointerDown) return
        if (wasClick(event.clientX, event.clientY)) {
          onSelect(annotation)
        }
      }}
      onKeyDown={handleOverlayKeyDown}
    />
  )
}

export interface PdfAnnotationSidebarHandle {
  flushCommentDraft: () => void
  hasPendingCommentDraft: () => boolean
}

interface PdfAnnotationSidebarProps {
  annotations: PdfReviewAnnotationRecord[]
  selectedId: string | null
  canAnnotate: boolean
  onSelect: (annotation: PdfReviewAnnotationRecord) => void
  onGoToPage: (pageNumber: number) => void
  onUpdate: (annotationId: string, patch: PdfReviewAnnotationPatch, pageIndex: number) => void
  onDelete: (annotationId: string) => void
  onClose: () => void
}

export const PdfAnnotationSidebar = forwardRef<PdfAnnotationSidebarHandle, PdfAnnotationSidebarProps>(function PdfAnnotationSidebar({
  annotations,
  selectedId,
  canAnnotate,
  onSelect,
  onGoToPage,
  onUpdate,
  onDelete,
  onClose,
}, ref) {
  const { t } = useTranslation()

  const sorted = useMemo(
    () => [...annotations].sort((a, b) => (
      a.pageIndex - b.pageIndex
      || a.rect.y - b.rect.y
      || a.rect.x - b.rect.x
      || a.id.localeCompare(b.id)
    )),
    [annotations],
  )

  const selectedRecord = useMemo(
    () => sorted.find((record) => record.id === selectedId) ?? null,
    [selectedId, sorted],
  )

  const [commentDraft, setCommentDraft] = useState(() => selectedRecord?.contents ?? '')
  const annotationsRef = useRef(annotations)
  annotationsRef.current = annotations
  const canAnnotateRef = useRef(canAnnotate)
  canAnnotateRef.current = canAnnotate
  const onUpdateRef = useRef(onUpdate)
  onUpdateRef.current = onUpdate
  const draftStateRef = useRef<{ record: PdfReviewAnnotationRecord | null; draft: string }>({
    record: selectedRecord,
    draft: selectedRecord?.contents ?? '',
  })
  const lastCommittedRef = useRef<{ id: string; contents: string } | null>(null)
  const skipNextBlurCommitRef = useRef(false)
  const deleteButtonRef = useRef<HTMLButtonElement | null>(null)

  // Keep the active record metadata fresh while preserving any uncommitted draft for the same ID.
  if (selectedRecord && draftStateRef.current.record?.id === selectedRecord.id) {
    draftStateRef.current.record = selectedRecord
  }

  const commitDraft = useCallback((record: PdfReviewAnnotationRecord | null, draft: string) => {
    if (!canAnnotateRef.current || !record) return
    if (draft === record.contents) return
    if (!annotationsRef.current.some((item) => item.id === record.id)) return
    if (
      lastCommittedRef.current?.id === record.id
      && lastCommittedRef.current.contents === draft
    ) {
      return
    }
    lastCommittedRef.current = { id: record.id, contents: draft }
    onUpdateRef.current(record.id, { contents: draft }, record.pageIndex)
  }, [])

  useEffect(() => {
    const previous = draftStateRef.current
    const nextId = selectedRecord?.id ?? null
    const nextContents = selectedRecord?.contents ?? ''
    if (previous.record && previous.record.id !== nextId) {
      commitDraft(previous.record, previous.draft)
      lastCommittedRef.current = null
    } else if (
      lastCommittedRef.current?.id === nextId
      && lastCommittedRef.current.contents === nextContents
    ) {
      lastCommittedRef.current = null
    }
    draftStateRef.current = { record: selectedRecord, draft: nextContents }
    setCommentDraft(nextContents)
  }, [commitDraft, selectedRecord?.id, selectedRecord?.contents])

  useEffect(() => () => {
    const { record, draft } = draftStateRef.current
    commitDraft(record, draft)
  }, [commitDraft])

  useImperativeHandle(ref, () => ({
    flushCommentDraft: () => {
      const { record, draft } = draftStateRef.current
      commitDraft(record, draft)
    },
    hasPendingCommentDraft: () => {
      if (!canAnnotateRef.current) return false
      const { record, draft } = draftStateRef.current
      if (!record) return false
      if (draft === record.contents) return false
      if (!annotationsRef.current.some((item) => item.id === record.id)) return false
      if (
        lastCommittedRef.current?.id === record.id
        && lastCommittedRef.current.contents === draft
      ) {
        return false
      }
      return true
    },
  }), [commitDraft])

  const commitComment = (record: PdfReviewAnnotationRecord) => {
    const draft = draftStateRef.current.record?.id === record.id
      ? draftStateRef.current.draft
      : commentDraft
    commitDraft(record, draft)
  }

  const handleCommentDraftChange = (record: PdfReviewAnnotationRecord, nextDraft: string) => {
    skipNextBlurCommitRef.current = false
    setCommentDraft(nextDraft)
    draftStateRef.current = { record, draft: nextDraft }
  }

  return (
    <aside
      data-testid="pdf-annotation-sidebar"
      data-pdf-print-hide="true"
      aria-label={t('pdfViewer.annotationsTitle')}
      className="flex h-full w-72 shrink-0 flex-col border-l border-black/10 bg-background dark:border-white/10"
    >
      <div className="flex h-9 shrink-0 items-center justify-between border-b border-black/10 px-3 dark:border-white/10">
        <div className="flex items-center gap-1.5 text-xs font-semibold text-foreground">
          <MessageSquareText className="h-3.5 w-3.5 text-muted-foreground" />
          <span>{t('pdfViewer.annotationsTitle')}</span>
          <span className="rounded-full bg-black/10 px-1.5 py-0.5 text-[10px] font-medium tabular-nums leading-none text-muted-foreground dark:bg-white/15">
            {sorted.length}
          </span>
        </div>
        <button
          type="button"
          data-testid="pdf-annotation-sidebar-close"
          aria-label={t('appShell.close')}
          className="flex h-6 w-6 items-center justify-center rounded-[4px] text-muted-foreground hover:bg-black/[0.07] hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#0f6cbd] dark:hover:bg-white/[0.08]"
          onClick={onClose}
        >
          <X className="h-3.5 w-3.5" />
        </button>
      </div>

      {!canAnnotate && (
        <div
          data-testid="pdf-annotation-readonly-hint"
          className="shrink-0 border-b border-amber-300/60 bg-amber-50/90 px-3 py-1.5 text-[11px] text-amber-950 dark:border-amber-700/50 dark:bg-amber-950/35 dark:text-amber-100"
        >
          {t('pdfViewer.annotationsReadOnlyHint')}
        </div>
      )}

      <div className="min-h-0 flex-1 overflow-y-auto p-2">
        {sorted.length === 0 ? (
          <div
            data-testid="pdf-annotations-empty"
            className="flex h-full items-center justify-center px-4 text-center text-xs text-muted-foreground"
          >
            {t('pdfViewer.annotationsEmpty')}
          </div>
        ) : (
          <div className="flex flex-col gap-2">
            {sorted.map((record) => {
              const kind = reviewVisualKind(record)
              const isSelected = record.id === selectedId
              const commentChanged = isSelected && commentDraft !== record.contents
              const cardLabel = buildAnnotationAccessibleLabel(record, t)
              return (
                <div
                  key={record.id}
                  role="group"
                  data-testid={`pdf-annotation-item-${record.id}`}
                  data-selected={isSelected ? 'true' : undefined}
                  aria-label={cardLabel}
                  className={cn(
                    'rounded-md border text-xs transition-colors',
                    isSelected
                      ? 'border-[#0f6cbd] bg-[#0f6cbd]/[0.05] dark:border-[#60a5fa] dark:bg-[#60a5fa]/[0.08]'
                      : 'border-black/10 bg-background hover:bg-black/[0.03] dark:border-white/10 dark:hover:bg-white/[0.04]',
                  )}
                >
                  <button
                    type="button"
                    aria-expanded={isSelected}
                    className="block w-full rounded-md p-2.5 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#0f6cbd]"
                    onClick={() => {
                      onSelect(record)
                      onGoToPage(record.pageIndex + 1)
                    }}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex min-w-0 items-center gap-1.5">
                        <span
                          className="h-2.5 w-2.5 shrink-0 rounded-full border border-black/20 dark:border-white/25"
                          style={{ backgroundColor: record.color || '#ffe066' }}
                          aria-hidden="true"
                        />
                        <ReviewKindIcon kind={kind} className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                        <span className="truncate font-medium text-foreground">
                          {annotationKindLabel(kind, t)}
                        </span>
                        {record.origin === 'external' && (
                          <span className="shrink-0 rounded bg-black/[0.07] px-1 py-0.5 text-[10px] font-medium text-muted-foreground dark:bg-white/10">
                            {t('pdfViewer.annotationOriginExternal')}
                          </span>
                        )}
                      </div>
                      <span className="shrink-0 text-[11px] tabular-nums text-muted-foreground">
                        P.{record.pageIndex + 1}
                      </span>
                    </div>

                    {record.author && (
                      <p className="mt-1 truncate text-[11px] text-muted-foreground">
                        {record.author}
                      </p>
                    )}

                    {!isSelected && record.contents && (
                      <p className="mt-1.5 line-clamp-2 whitespace-pre-wrap break-words text-[11px] text-foreground/80">
                        {record.contents}
                      </p>
                    )}
                  </button>

                  {isSelected && (
                    <div className="flex flex-col gap-2 px-2.5 pb-2.5">
                      <textarea
                        data-testid="pdf-annotation-comment-input"
                        aria-label={t('pdfViewer.annotationCommentLabel')}
                        value={commentDraft}
                        readOnly={!canAnnotate}
                        rows={3}
                        placeholder={t('pdfViewer.annotationCommentPlaceholder')}
                        className={cn(
                          'w-full resize-none rounded border border-black/15 bg-background p-1.5 text-xs text-foreground outline-none focus:border-[#0f6cbd] focus:ring-1 focus:ring-[#0f6cbd] dark:border-white/20',
                          !canAnnotate && 'cursor-default opacity-75',
                        )}
                        onFocus={() => {
                          skipNextBlurCommitRef.current = false
                        }}
                        onChange={(event) => handleCommentDraftChange(record, event.target.value)}
                        onBlur={(event) => {
                          if (skipNextBlurCommitRef.current) {
                            skipNextBlurCommitRef.current = false
                            return
                          }
                          const relatedTarget = event.relatedTarget
                          if (
                            relatedTarget instanceof Node
                            && deleteButtonRef.current?.contains(relatedTarget)
                          ) {
                            return
                          }
                          commitComment(record)
                        }}
                        onKeyDown={(event) => {
                          if (isImeComposing(event)) return
                          if ((event.ctrlKey || event.metaKey) && event.key === 'Enter') {
                            event.preventDefault()
                            commitComment(record)
                          }
                        }}
                      />

                      {canAnnotate && (
                        <div className="flex items-center justify-between gap-2">
                          <div className="flex items-center gap-1" role="group" aria-label={t('pdfViewer.toolbarMarkupColor')}>
                            {PDF_MARKUP_COLORS.map((swatch) => {
                              const isCurrentColor = record.color.toLowerCase() === swatch.toLowerCase()
                              return (
                                <button
                                  key={swatch}
                                  type="button"
                                  aria-label={annotationColorLabel(swatch, t)}
                                  aria-pressed={isCurrentColor}
                                  data-testid={`pdf-annotation-swatch-${swatch.slice(1)}`}
                                  className={cn(
                                    'h-4 w-4 rounded-full border border-black/20 transition-transform hover:scale-110 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#0f6cbd] focus-visible:ring-offset-1 dark:border-white/25',
                                    isCurrentColor
                                      && 'ring-2 ring-[#0f6cbd] ring-offset-1 dark:ring-[#60a5fa]',
                                  )}
                                  style={{ backgroundColor: swatch }}
                                  onClick={() => onUpdate(record.id, { color: swatch }, record.pageIndex)}
                                />
                              )
                            })}
                          </div>

                          <div className="flex items-center gap-1">
                            <button
                              type="button"
                              data-testid="pdf-annotation-save-comment"
                              disabled={!commentChanged}
                              className={cn(
                                'rounded bg-[#0f6cbd] px-2 py-1 text-[11px] font-medium text-white hover:bg-[#0f6cbd]/90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#0f6cbd]',
                                !commentChanged && 'cursor-default opacity-40 hover:bg-[#0f6cbd]',
                              )}
                              onClick={() => commitComment(record)}
                            >
                              {t('pdfViewer.annotationSaveComment')}
                            </button>
                            <button
                              ref={deleteButtonRef}
                              type="button"
                              data-testid="pdf-annotation-delete"
                              title={t('pdfViewer.annotationDelete')}
                              aria-label={t('pdfViewer.annotationDelete')}
                              className="flex h-6 w-6 items-center justify-center rounded border border-black/15 text-destructive hover:bg-destructive/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#0f6cbd] dark:border-white/20"
                              onPointerDown={() => {
                                skipNextBlurCommitRef.current = true
                              }}
                              onClick={() => {
                                skipNextBlurCommitRef.current = false
                                draftStateRef.current = { record: null, draft: '' }
                                lastCommittedRef.current = null
                                onDelete(record.id)
                              }}
                            >
                              <Trash2 className="h-3.5 w-3.5" />
                            </button>
                          </div>
                        </div>
                      )}
                    </div>
                  )}
                </div>
              )
            })}
          </div>
        )}
      </div>
    </aside>
  )
})
