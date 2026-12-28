import { useLayoutEffect, useRef, useState, type CSSProperties } from 'react'
import { cn } from '@/lib/utils'
import { isImeComposing } from '@/lib/ime'
import { extractClipboardPlainText, renderLineSpansHtml } from '../pdf/pdf-inline-edit-dom'
import { hasHeterogeneousSpans, measureSpaceWidthPt, pdfTextBaselineShift, pdfTextFontFamily } from '../pdf/pdf-text-layout'
import { PDF_TEXT_WRAP_TOLERANCE } from '../pdf/pdf-text-paragraphs'
import type { PdfRotation, PdfTextAnnotationRecord } from '../pdf/mupdf-protocol'

interface AnnotationTextProps {
  annotation: PdfTextAnnotationRecord
  fontScale: number
  editMode: boolean
  pageRotation?: PdfRotation
  boxWidthPx?: number
  boxHeightPx?: number
  draftBackground?: string
  boxPaddingPx?: number
  onInput: (id: string) => void
  onSave: () => void
  onFinish: (record: PdfTextAnnotationRecord, node: HTMLElement, next: EventTarget | null, cancelled: boolean) => boolean | void
}

export function computeTextAnnotationRelativeRotation(
  pageRotation: PdfRotation,
  appearanceRotation: PdfRotation | undefined,
): PdfRotation {
  return (((pageRotation - (appearanceRotation ?? pageRotation)) % 360) + 360) % 360 as PdfRotation
}

export function buildRotatedTextViewportStyle(
  delta: PdfRotation,
  boxWidthPx: number,
  boxHeightPx: number,
): CSSProperties | undefined {
  if (delta === 0) return undefined
  const swapped = delta === 90 || delta === 270
  const width = swapped ? boxHeightPx : boxWidthPx
  const height = swapped ? boxWidthPx : boxHeightPx
  if (delta === 90) {
    return {
      width: `${width}px`,
      height: `${height}px`,
      transform: `translateX(${boxWidthPx}px) rotate(90deg)`,
      transformOrigin: 'top left',
    }
  }
  if (delta === 180) {
    return {
      width: `${width}px`,
      height: `${height}px`,
      transform: `translate(${boxWidthPx}px, ${boxHeightPx}px) rotate(180deg)`,
      transformOrigin: 'top left',
    }
  }
  return {
    width: `${width}px`,
    height: `${height}px`,
    transform: `translateY(${boxHeightPx}px) rotate(270deg)`,
    transformOrigin: 'top left',
  }
}

function insertPlainTextAtSelection(target: HTMLElement, text: string): void {
  if (!text) return
  try {
    if (typeof document.execCommand === 'function' && document.execCommand('insertText', false, text)) {
      return
    }
  } catch {
    // Fall back to Selection/Range insertion when execCommand is unavailable.
  }
  const selection = window.getSelection()
  if (selection && selection.rangeCount > 0) {
    const range = selection.getRangeAt(0)
    if (target.contains(range.commonAncestorContainer)) {
      range.deleteContents()
      const textNode = document.createTextNode(text)
      range.insertNode(textNode)
      range.setStartAfter(textNode)
      range.collapse(true)
      selection.removeAllRanges()
      selection.addRange(range)
      return
    }
  }
  target.appendChild(document.createTextNode(text))
}

/** Own the editable DOM node: keep it stable across selection, style changes and save shortcuts. */
export function PdfAnnotationText({
  annotation,
  fontScale,
  pageRotation,
  boxWidthPx,
  boxHeightPx,
  draftBackground,
  boxPaddingPx,
  onInput,
  onSave,
  onFinish,
}: AnnotationTextProps) {
  const textRef = useRef<HTMLDivElement>(null)
  const [syncTick, setSyncTick] = useState(0)
  const [isEditing, setIsEditing] = useState(false)
  const richSpans = hasHeterogeneousSpans(annotation)
  const relativeRotation = pageRotation !== undefined
    ? computeTextAnnotationRelativeRotation(pageRotation, annotation.appearanceRotation)
    : 0
  const rotatedViewportStyle = (
    relativeRotation !== 0
    && boxWidthPx !== undefined
    && boxHeightPx !== undefined
  )
    ? buildRotatedTextViewportStyle(relativeRotation, boxWidthPx, boxHeightPx)
    : undefined

  useLayoutEffect(() => {
    const node = textRef.current
    if (!node || node.isContentEditable) return
    if (richSpans) {
      node.innerHTML = renderLineSpansHtml(
        annotation,
        fontScale,
        measureSpaceWidthPt(annotation),
      )
    } else {
      node.textContent = annotation.text
    }
  }, [annotation, fontScale, richSpans, syncTick])

  const editableContent = (
    <div
      ref={textRef}
      className={cn(
        'pdf-annot-text h-full w-full outline-none',
        '[&_div]:indent-0 [&_p]:indent-0',
        annotation.baseline === undefined || annotation.paragraph
          ? 'whitespace-pre-wrap break-words' : 'whitespace-pre',
      )}
      dir="auto"
      suppressContentEditableWarning
      style={{
        width: annotation.paragraph
          ? `calc(100% + ${PDF_TEXT_WRAP_TOLERANCE * fontScale}px)`
          : undefined,
        color: annotation.color,
        textAlign: annotation.align ?? 'left',
        fontFamily: pdfTextFontFamily(annotation),
        fontSize: `${annotation.fontSize * fontScale}px`,
        fontStyle: annotation.font.style === 'normal' ? 'normal' : 'italic',
        fontWeight: annotation.font.weight,
        letterSpacing: annotation.letterSpacingPt
          ? `${annotation.letterSpacingPt * fontScale}px`
          : undefined,
        lineHeight: annotation.lineHeight ? `${annotation.lineHeight * fontScale}px` : 1.2,
        textIndent: `${(annotation.firstLineIndent ?? 0) * fontScale}px`,
        transform: `translateY(${pdfTextBaselineShift(annotation, fontScale)}px)`,
        textDecoration: annotation.underline ? 'underline' : 'none',
        userSelect: 'text',
      }}
      onFocus={(event) => {
        if (event.currentTarget.isContentEditable) setIsEditing(true)
      }}
      onInput={(event) => {
        // 用户一旦改过内容就不再算“新建未输入”，失焦时按实际内容提交/删除
        if (event.currentTarget.innerText !== annotation.text) {
          onInput(annotation.id)
        }
      }}
      onPaste={(event) => {
        event.preventDefault()
        const plainText = extractClipboardPlainText(
          event.clipboardData,
          annotation.color,
          annotation.font.weight >= 700,
          annotation.font.style !== 'normal',
        )
        if (!plainText) return
        insertPlainTextAtSelection(event.currentTarget, plainText)
        if (event.currentTarget.innerText !== annotation.text) {
          onInput(annotation.id)
        }
      }}
      onKeyDown={(event) => {
        if (isImeComposing(event)) return
        if ((event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey
          && event.key.toLowerCase() === 's') {
          event.preventDefault()
          event.stopPropagation()
          // 全局快捷键会忽略可编辑元素；在这里提交正在编辑的整段并保存。
          onSave()
          return
        }
        if (event.key === 'Enter' && !event.shiftKey) {
          // 回车 = 在光标处新建一行，不提交、不清空已有内容。
          event.preventDefault()
          document.execCommand('insertLineBreak')
          return
        }
        if (event.key === 'Escape') {
          event.preventDefault()
          // Esc = 明确取消：草稿丢弃，空框立即删除，不等失焦目标判断
          event.currentTarget.dataset.cancelEdit = '1'
          event.currentTarget.blur()
        }
      }}
      onBlur={(event) => {
        setIsEditing(false)
        const cancel = event.currentTarget.dataset.cancelEdit === '1'
        delete event.currentTarget.dataset.cancelEdit
        const committed = onFinish(
          annotation,
          event.currentTarget,
          event.relatedTarget,
          cancel,
        )
        if (cancel || !committed) setSyncTick((value) => value + 1)
      }}
    />
  )

  if (rotatedViewportStyle) {
    return (
      <div
        className={cn('relative h-full w-full', isEditing ? 'overflow-visible' : 'overflow-hidden')}
        data-pdf-text-viewport
        data-relative-rotation={relativeRotation}
      >
        <div
          className="absolute left-0 top-0"
          data-pdf-text-rotated-container
          style={{
            ...rotatedViewportStyle,
            backgroundColor: draftBackground,
            padding: boxPaddingPx ? `${boxPaddingPx}px` : undefined,
          }}
        >
          {editableContent}
        </div>
      </div>
    )
  }

  return (
    <div
      className="h-full w-full overflow-hidden"
      style={{
        backgroundColor: draftBackground,
        padding: boxPaddingPx ? `${boxPaddingPx}px` : undefined,
      }}
      data-pdf-text-viewport
    >
      {editableContent}
    </div>
  )
}
