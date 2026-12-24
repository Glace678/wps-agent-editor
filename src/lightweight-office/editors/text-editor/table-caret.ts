import { findMarkdownBodyRegions, findPlainTextBodyRegions, findTableRegions } from '../notepad-tables'
import type { TextMatch } from '../text-editor-utils'
import { serializeBodyRegionAtCaret } from './markdown'
import { elementForNode, rangeInsideRoot } from './preview-dom'

type DocumentType = 'plain' | 'markdown'
interface SourceCaret { source: string; range: TextMatch }

function serializedBody(source: string, body: string, offset: number, index: number, type: DocumentType) {
  if (type !== 'markdown') return { body, offset }
  if (/\S/.test(source)) {
    const leading = source.match(/^\s*/)?.[0] ?? ''
    const trailing = source.match(/\s*$/)?.[0] ?? ''
    return { body: leading + body + trailing, offset: leading.length + offset }
  }
  if (body.length > 0) return { body, offset }
  return { body: source, offset: index === 0 ? source.length : 0 }
}

/** Project a formatted DOM caret into the file before inserting a table; never rewrite other regions. */
export function resolveNotepadTableCaret(
  source: string, fallback: TextMatch, root: HTMLElement | null,
  remembered: Range | null, type: DocumentType,
): SourceCaret {
  const original = { source, range: fallback }
  if (!root) return original
  const selection = window.getSelection()
  const live = selection?.rangeCount ? selection.getRangeAt(0) : null
  const caret = live && rangeInsideRoot(root, live) ? live.cloneRange() : remembered?.cloneRange()
  if (!caret || !rangeInsideRoot(root, caret)) return original

  const anchor = elementForNode(caret.startContainer)
  const table = anchor?.closest('table')
  if (table && root.contains(table)) {
    const indexAttribute = table.getAttribute('data-notepad-table-index')
    const index = indexAttribute === null
      ? Array.from(root.querySelectorAll('table')).indexOf(table)
      : Number.parseInt(indexAttribute, 10)
    const region = findTableRegions(source)[index]
    return region ? { source, range: { start: region.end, end: region.end } } : original
  }

  const body = anchor?.closest<HTMLElement>('[data-notepad-text-region], [data-notepad-markdown-region]')
  if (!body || !root.contains(body)) return original
  const markdown = type === 'markdown'
  const attribute = markdown ? 'data-notepad-markdown-region' : 'data-notepad-text-region'
  const index = Number.parseInt(body.getAttribute(attribute) ?? '', 10)
  const regions = markdown ? findMarkdownBodyRegions(source) : findPlainTextBodyRegions(source)
  const region = regions[index]
  if (!region) return original
  const serialized = serializeBodyRegionAtCaret(body, caret, type)
  if (!serialized) return original
  const replacement = serializedBody(source.slice(region.start, region.end), serialized.source, serialized.offset, index, type)
  const next = source.slice(0, region.start) + replacement.body + source.slice(region.end)
  const offset = region.start + replacement.offset
  return { source: next, range: { start: offset, end: offset } }
}
