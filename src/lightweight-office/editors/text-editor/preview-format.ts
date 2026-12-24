import { isSafeNotepadLink } from './escape'
import { elementForNode, rangeInsideRoot } from './preview-dom'

type Link = { url: string; text: string }
const direct = new Map([
  ['bold', 'bold'], ['italic', 'italic'], ['underline', 'underline'],
  ['strikethrough', 'strikeThrough'], ['bullet-list', 'insertUnorderedList'],
  ['number-list', 'insertOrderedList'], ['increase-indent', 'indent'],
  ['decrease-indent', 'outdent'], ['clear-format', 'removeFormat'],
])
const headings = ['title', 'subtitle', 'heading', 'subheading', 'section', 'subsection']

export function headingLevel(command: string): number {
  const match = /^heading-([1-6])$/.exec(command)
  return match ? Number(match[1]) : headings.indexOf(command) + 1
}

// A task marker must precede the generic bullet alternative: otherwise
// converting "- [ ] Todo" to a heading leaves "[ ]" inside the heading.
export function stripMarkdownLinePrefix(line: string): string {
  return line.replace(/^(?:#{1,6}\s+|- \[[ xX]\]\s+|[-*+]\s+|\d+\.\s+)/gm, '')
}

export function formatMarkdownLine(command: string, line: string, index: number): string {
  if (command === 'increase-indent') return '  ' + line
  if (command === 'decrease-indent') return line.replace(/^(?: {1,2}|\t)/, '')
  const plain = stripMarkdownLinePrefix(line)
  const level = headingLevel(command)
  if (level) return '#'.repeat(level) + ' ' + plain
  if (command === 'bullet-list') return '- ' + plain
  if (command === 'number-list') return String(index + 1) + '. ' + plain
  if (command === 'check-list') return '- [ ] ' + plain
  return plain
}

function selectOwnedRange(root: HTMLElement, saved: Range | null, selection: Selection): Range | null {
  const live = selection.rangeCount ? selection.getRangeAt(0) : null
  if (live && rangeInsideRoot(root, live)) return live
  let range: Range
  if (saved && rangeInsideRoot(root, saved)) {
    range = saved.cloneRange()
  } else {
    const first = root.querySelector<HTMLElement>('[data-notepad-markdown-region], [data-notepad-text-region]')
    if (!first) return null
    first.focus({ preventScroll: true })
    range = root.ownerDocument.createRange()
    range.selectNodeContents(first)
  }
  selection.removeAllRanges()
  selection.addRange(range)
  return range
}

function insertLink(doc: Document, selection: Selection, range: Range, link?: Link): boolean {
  const url = link?.url.trim()
  if (!url || !isSafeNotepadLink(url)) return false
  const host = elementForNode(range.startContainer)?.closest<HTMLElement>('[contenteditable="true"]')
  host?.focus({ preventScroll: true })
  selection.removeAllRanges()
  selection.addRange(range)
  const label = link?.text.trim() ?? ''
  const selected = range.toString()
  if (selected && (!label || label === selected)) {
    doc.execCommand('createLink', false, url)
  } else {
    const anchor = doc.createElement('a')
    anchor.setAttribute('href', url)
    anchor.textContent = label || selected || url
    doc.execCommand('insertHTML', false, anchor.outerHTML)
  }
  return true
}

/** Apply only inside this preview, then restore its owned selection and scroll. */
export function formatPreview(
  root: HTMLElement, saved: Range | null, command: string, link: Link | undefined,
  onApplied: () => void,
): Range | null {
  const doc = root.ownerDocument
  const selection = doc.getSelection()
  if (!selection) return null
  const range = selectOwnedRange(root, saved, selection)
  if (!range) return null
  const previous = range.cloneRange()
  const top = root.scrollTop, left = root.scrollLeft
  try {
    const native = direct.get(command)
    const level = headingLevel(command)
    if (native) doc.execCommand(native)
    else if (level) doc.execCommand('formatBlock', false, '<h' + level + '>')
    else if (command === 'paragraph') doc.execCommand('formatBlock', false, '<p>')
    else if (command !== 'link' || !insertLink(doc, selection, range, link)) return previous
    onApplied()
  } finally {
    if (rangeInsideRoot(root, previous)) {
      selection.removeAllRanges()
      selection.addRange(previous)
    }
    root.scrollTop = top
    root.scrollLeft = left
  }
  return rangeInsideRoot(root, previous) ? previous : null
}
