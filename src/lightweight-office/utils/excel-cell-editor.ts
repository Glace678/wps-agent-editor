import type { WorkbookInstance } from '@fortune-sheet/react'
import type { Cell } from '@fortune-sheet/core'
import {
  excelSelectionsEqual,
  getExcelCellFromSheet,
  resolveExcelCellEditorColors,
  type ExcelFontColorTarget,
} from './excel-color'
import {
  getFortuneLiveContext,
  resolveFortuneCellFontStack,
} from './fortune-rendering'

export type ExcelCellEditorTextSelection = {
  range: Range
  start: number
  end: number
}

export function isExcelCellEditorBoxActive(box: HTMLElement | null | undefined): boolean {
  if (!box) return false
  const style = getComputedStyle(box)
  if (style.display === 'none' || style.visibility === 'hidden' || box.getClientRects().length === 0) {
    return false
  }
  const editorZIndex = Number.parseInt(style.zIndex, 10)
  return Number.isFinite(editorZIndex) && editorZIndex >= 0
}

export function getActiveExcelCellEditor(shell: HTMLElement) {
  const editor = shell.querySelector<HTMLElement>(
    '.luckysheet-input-box .luckysheet-cell-input',
  )
  const box = editor?.closest<HTMLElement>('.luckysheet-input-box')
  if (!editor || !isExcelCellEditorBoxActive(box)) return null
  return editor
}

export function captureExcelCellEditorTextRange(
  shell: HTMLElement,
): ExcelCellEditorTextSelection | null {
  const editor = getActiveExcelCellEditor(shell)
  const selection = window.getSelection()
  if (!editor || !selection || selection.isCollapsed || selection.rangeCount === 0) return null

  const range = selection.getRangeAt(0)
  if (!editor.contains(range.startContainer) || !editor.contains(range.endContainer)) return null

  const prefix = document.createRange()
  prefix.selectNodeContents(editor)
  prefix.setEnd(range.startContainer, range.startOffset)
  const start = prefix.toString().length
  prefix.setEnd(range.endContainer, range.endOffset)
  const end = prefix.toString().length
  if (start === end) return null
  return { range: range.cloneRange(), start, end }
}

export function restoreExcelCellEditorTextRange(
  shell: HTMLElement,
  snapshot: ExcelCellEditorTextSelection,
): boolean {
  const editor = getActiveExcelCellEditor(shell)
  const selection = window.getSelection()
  const { range } = snapshot
  if (!editor || !selection
    || !range.startContainer.isConnected
    || !range.endContainer.isConnected
    || !editor.contains(range.startContainer)
    || !editor.contains(range.endContainer)) return false

  try {
    selection.removeAllRanges()
    selection.addRange(range.cloneRange())
    return true
  } catch {
    return false
  }
}

function findExcelEditorTextPoint(editor: HTMLElement, offset: number) {
  const walker = document.createTreeWalker(editor, NodeFilter.SHOW_TEXT)
  let consumed = 0
  let lastNode: Text | null = null
  let node: Node | null
  while ((node = walker.nextNode())) {
    const textNode = node as Text
    const next = consumed + textNode.data.length
    if (offset <= next) return { node: textNode, offset: offset - consumed }
    consumed = next
    lastNode = textNode
  }
  return lastNode && offset === consumed
    ? { node: lastNode, offset: lastNode.data.length }
    : null
}

type TextNodeRange = {
  node: Text
  start: number
  end: number
}

type InlineColorStyle = {
  value: string
  priority: string
}

function createColoredTextSpan(text: string, color: string, priority = '') {
  const span = document.createElement('span')
  span.dir = 'auto'
  span.style.setProperty('color', color, priority)
  span.textContent = text
  return span
}

function findClosestColoredSpan(node: Node, editor: HTMLElement): HTMLElement | null {
  let element = node.parentElement
  while (element && element !== editor) {
    if (element.tagName === 'SPAN' && element.style.getPropertyValue('color')) {
      return element
    }
    element = element.parentElement
  }
  return null
}

function collectColoredAncestorSpans(
  node: Node,
  editor: HTMLElement,
  target: Set<HTMLElement>,
) {
  let element = node.parentElement
  while (element && element !== editor) {
    if (element.tagName === 'SPAN' && element.style.getPropertyValue('color')) {
      target.add(element)
    }
    element = element.parentElement
  }
}

export function applyExcelFontColorToEditorTextSelection(
  shell: HTMLElement,
  snapshot: ExcelCellEditorTextSelection,
  color: string | undefined,
) {
  const editor = getActiveExcelCellEditor(shell)
  if (!editor || snapshot.start < 0 || snapshot.start >= snapshot.end) return false

  const walker = document.createTreeWalker(editor, NodeFilter.SHOW_TEXT)
  const textRanges: TextNodeRange[] = []
  let consumed = 0
  let node: Node | null
  while ((node = walker.nextNode())) {
    const textNode = node as Text
    const start = consumed
    const end = start + textNode.data.length
    consumed = end
    if (textNode.data.length > 0) {
      textRanges.push({ node: textNode, start, end })
    }
  }
  if (consumed === 0 || snapshot.end > consumed) return false

  if (color) {
    for (const { node: textNode, start, end } of textRanges) {
      if (end <= snapshot.start || start >= snapshot.end) continue
      const text = textNode.data
      const selStart = Math.max(0, snapshot.start - start)
      const selEnd = Math.min(text.length, snapshot.end - start)
      if (selStart >= selEnd) continue

      const parent = textNode.parentElement
      if (
        selStart === 0
        && selEnd === text.length
        && parent
        && parent !== editor
        && parent.tagName === 'SPAN'
        && parent.childNodes.length === 1
      ) {
        parent.style.setProperty('color', color)
        continue
      }

      const fragment = document.createDocumentFragment()
      if (selStart > 0) fragment.appendChild(document.createTextNode(text.slice(0, selStart)))
      fragment.appendChild(createColoredTextSpan(text.slice(selStart, selEnd), color))
      if (selEnd < text.length) fragment.appendChild(document.createTextNode(text.slice(selEnd)))
      textNode.parentNode?.replaceChild(fragment, textNode)
    }
  } else {
    const clearedSpans = new Set<HTMLElement>()
    for (const { node: textNode, start, end } of textRanges) {
      if (end <= snapshot.start || start >= snapshot.end) continue
      collectColoredAncestorSpans(textNode, editor, clearedSpans)
    }

    if (clearedSpans.size > 0) {
      const preservedColors = new Map<Text, InlineColorStyle>()
      for (const { node: textNode } of textRanges) {
        const closestSpan = findClosestColoredSpan(textNode, editor)
        if (closestSpan && clearedSpans.has(closestSpan)) {
          preservedColors.set(textNode, {
            value: closestSpan.style.getPropertyValue('color'),
            priority: closestSpan.style.getPropertyPriority('color'),
          })
        }
      }

      for (const span of clearedSpans) {
        span.style.removeProperty('color')
      }

      for (const { node: textNode, start, end } of textRanges) {
        const preserved = preservedColors.get(textNode)
        if (!preserved) continue

        if (end <= snapshot.start || start >= snapshot.end) {
          textNode.parentNode?.replaceChild(
            createColoredTextSpan(textNode.data, preserved.value, preserved.priority),
            textNode,
          )
          continue
        }

        const text = textNode.data
        const selStart = Math.max(0, snapshot.start - start)
        const selEnd = Math.min(text.length, snapshot.end - start)
        if (selStart === 0 && selEnd === text.length) continue

        const fragment = document.createDocumentFragment()
        if (selStart > 0) {
          fragment.appendChild(
            createColoredTextSpan(text.slice(0, selStart), preserved.value, preserved.priority),
          )
        }
        fragment.appendChild(document.createTextNode(text.slice(selStart, selEnd)))
        if (selEnd < text.length) {
          fragment.appendChild(
            createColoredTextSpan(text.slice(selEnd), preserved.value, preserved.priority),
          )
        }
        textNode.parentNode?.replaceChild(fragment, textNode)
      }
    }
  }

  const start = findExcelEditorTextPoint(editor, snapshot.start)
  const end = findExcelEditorTextPoint(editor, snapshot.end)
  const selection = window.getSelection()
  if (start && end && selection) {
    const range = document.createRange()
    range.setStart(start.node, start.offset)
    range.setEnd(end.node, end.offset)
    selection.removeAllRanges()
    selection.addRange(range)
  }
  return true
}

export function syncExcelCellEditorFontColor(
  shell: HTMLElement,
  api: WorkbookInstance,
  target: ExcelFontColorTarget,
  color: string | undefined,
) {
  const editor = getActiveExcelCellEditor(shell)
  if (!excelSelectionsEqual(api.getSelection(), target.selection)) return false
  const firstRange = target.selection[0]
  if (!editor || !firstRange) return false

  const cell = getExcelCellFromSheet(
    api,
    firstRange.row[0],
    firstRange.column[0],
    target.sheetId,
  )
  const foreground = color ?? resolveExcelCellEditorColors(
    cell ? { bg: cell.bg, fc: undefined } : null,
    document.documentElement.classList.contains('dark'),
  ).foreground
  editor.style.color = foreground
  editor.dataset.excelCellForeground = foreground
  editor.querySelectorAll<HTMLElement>('span').forEach((span) => {
    span.style.color = foreground
  })
  return true
}

const EDITOR_LINE_HEIGHT_RATIO = 1.05

function setStyleIfChanged(
  element: HTMLElement,
  property: keyof CSSStyleDeclaration,
  value: string,
) {
  if (element.style[property] !== value) {
    ;(element.style as unknown as Record<string, string>)[property as string] = value
  }
}

export interface ExcelCellEditorElements {
  inner?: HTMLElement | null
  input?: HTMLElement | null
}

export function syncExcelCellEditorLayout(
  shell: HTMLElement,
  cell: Cell | null | undefined,
  defaultFontSize: number,
  elements?: ExcelCellEditorElements,
) {
  const inner = elements && 'inner' in elements
    ? elements.inner
    : shell.querySelector<HTMLElement>('.luckysheet-input-box-inner')
  const input = elements && 'input' in elements
    ? elements.input
    : inner?.querySelector<HTMLElement>('.luckysheet-cell-input')
  if (!inner || !input) return

  const liveCtx = getFortuneLiveContext(shell)
  const zoomRatio = Number(liveCtx?.zoomRatio) > 0 ? Number(liveCtx?.zoomRatio) : 1
  const vtRaw = cell?.vt
  const vt: 0 | 1 | 2 = (vtRaw === 1 || String(vtRaw) === '1')
    ? 1
    : (vtRaw === 2 || String(vtRaw) === '2')
      ? 2
      : 0
  const htRaw = cell?.ht
  const ht: 0 | 1 | 2 = (htRaw === 0 || String(htRaw) === '0')
    ? 0
    : (htRaw === 2 || String(htRaw) === '2')
      ? 2
      : 1

  const fsNum = Number(cell?.fs)
  const fontSizePt = Number.isFinite(fsNum) && fsNum > 0
    ? Math.ceil(fsNum)
    : (liveCtx?.defaultFontSize || defaultFontSize)
  const fontWeight = (cell?.bl === 1 || String(cell?.bl) === '1') ? 'bold' : 'normal'
  const fontStyle = (cell?.it === 1 || String(cell?.it) === '1') ? 'italic' : 'normal'
  const fontFamily = resolveFortuneCellFontStack(cell?.ff, liveCtx?.lang)

  setStyleIfChanged(inner, 'display', 'flex')
  setStyleIfChanged(inner, 'alignItems', vt === 1 ? 'flex-start' : vt === 2 ? 'flex-end' : 'center')
  setStyleIfChanged(inner, 'textAlign', ht === 0 ? 'center' : ht === 2 ? 'right' : 'left')
  setStyleIfChanged(inner, 'fontFamily', fontFamily)
  setStyleIfChanged(inner, 'fontSize', `${fontSizePt}pt`)
  setStyleIfChanged(inner, 'fontWeight', fontWeight)
  setStyleIfChanged(inner, 'fontStyle', fontStyle)
  setStyleIfChanged(inner, 'lineHeight', String(EDITOR_LINE_HEIGHT_RATIO))
  setStyleIfChanged(inner, 'paddingTop', '0px')
  setStyleIfChanged(inner, 'paddingBottom', '0px')
  setStyleIfChanged(inner, 'paddingLeft', '2px')
  setStyleIfChanged(inner, 'paddingRight', ht === 2 ? '1px' : '2px')

  const verticalOrigin = vt === 1 ? 'top' : vt === 2 ? 'bottom' : 'center'
  const isUnitZoom = Math.abs(zoomRatio - 1) < 0.001
  setStyleIfChanged(input, 'transformOrigin', `left ${verticalOrigin}`)
  input.dataset.excelZoomOne = isUnitZoom ? 'true' : 'false'
  if (isUnitZoom) {
    if (input.style.transform !== 'none') input.style.setProperty('transform', 'none', 'important')
  } else {
    setStyleIfChanged(input, 'transform', `scale(${zoomRatio})`)
  }
}
