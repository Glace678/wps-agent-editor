import { findMarkdownBodyRegions, findPlainTextBodyRegions, findTableRegions } from '../notepad-tables'
import type { TextMatch } from '../text-editor-utils'
import { serializeBodyRegionAtCaret } from './markdown'
import { elementForNode, rangeInsideRoot } from './preview-dom'

type DocumentType = 'plain' | 'markdown'
export interface SourceCaret { source: string; range: TextMatch }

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

function resolveTableIndex(root: HTMLElement, table: HTMLTableElement): number {
  const indexAttribute = table.getAttribute('data-notepad-table-index')
  return indexAttribute === null
    ? Array.from(root.querySelectorAll('table')).indexOf(table)
    : Number.parseInt(indexAttribute, 10)
}

function resolveBodyRegionElement(
  root: HTMLElement,
  node: Node,
  type: DocumentType,
): { body: HTMLElement; index: number } | null {
  const anchor = elementForNode(node)
  const body = anchor?.closest<HTMLElement>('[data-notepad-text-region], [data-notepad-markdown-region]')
  if (!body || !root.contains(body)) return null
  const attribute = type === 'markdown' ? 'data-notepad-markdown-region' : 'data-notepad-text-region'
  const index = Number.parseInt(body.getAttribute(attribute) ?? '', 10)
  if (!Number.isInteger(index) || index < 0) return null
  return { body, index }
}

function resolveRootChildBoundary(
  source: string,
  root: HTMLElement,
  offset: number,
  edge: 'start' | 'end',
  type: DocumentType,
): number | null {
  const children = Array.from(root.childNodes).filter(
    (node) => node.nodeType === 1 || (node.nodeType === 3 && Boolean(node.textContent)),
  )
  if (children.length === 0) return null

  if (edge === 'start') {
    if (offset >= root.childNodes.length) return source.length
    const target = root.childNodes[offset]
    const anchor = target ? elementForNode(target) : null
    const table = anchor?.closest?.('table') as HTMLTableElement | null
    if (table && root.contains(table)) {
      const region = findTableRegions(source)[resolveTableIndex(root, table)]
      return region ? region.start : null
    }
    const bodyInfo = target ? resolveBodyRegionElement(root, target, type) : null
    if (bodyInfo) {
      const regions = type === 'markdown' ? findMarkdownBodyRegions(source) : findPlainTextBodyRegions(source)
      const region = regions[bodyInfo.index]
      return region ? region.start : null
    }
    return null
  }

  if (offset <= 0) return 0
  const target = root.childNodes[Math.min(offset - 1, root.childNodes.length - 1)]
  const anchor = target ? elementForNode(target) : null
  const table = anchor?.closest?.('table') as HTMLTableElement | null
  if (table && root.contains(table)) {
    const region = findTableRegions(source)[resolveTableIndex(root, table)]
    return region ? region.end : null
  }
  const bodyInfo = target ? resolveBodyRegionElement(root, target, type) : null
  if (bodyInfo) {
    const regions = type === 'markdown' ? findMarkdownBodyRegions(source) : findPlainTextBodyRegions(source)
    const region = regions[bodyInfo.index]
    return region ? region.end : null
  }
  return null
}

function makeCollapsedRange(container: Node, offset: number): Range {
  const point = document.createRange()
  point.setStart(container, offset)
  point.collapse(true)
  return point
}

/**
 * Project a formatted DOM selection range `[start, end]` into source offsets
 * without destructively mutating the preview DOM (never calls `deleteContents`).
 * Returns `null` when either endpoint cannot be mapped to a valid preview region.
 */
export function resolveNotepadFormattedRange(
  source: string,
  root: HTMLElement | null,
  range: Range | null,
  type: DocumentType,
): SourceCaret | null {
  if (!root || !range || !rangeInsideRoot(root, range)) return null

  const startBody = resolveBodyRegionElement(root, range.startContainer, type)
  const endBody = resolveBodyRegionElement(root, range.endContainer, type)

  // Fast path: both endpoints lie inside the same editable body region.
  if (startBody && endBody && startBody.body === endBody.body) {
    const regions = type === 'markdown' ? findMarkdownBodyRegions(source) : findPlainTextBodyRegions(source)
    const region = regions[startBody.index]
    if (!region) return null
    const regionSource = source.slice(region.start, region.end)
    const serializedStart = serializeBodyRegionAtCaret(
      startBody.body,
      makeCollapsedRange(range.startContainer, range.startOffset),
      type,
    )
    if (!serializedStart) return null
    const repStart = serializedBody(
      regionSource,
      serializedStart.source,
      serializedStart.offset,
      startBody.index,
      type,
    )
    let endLocalOffset = repStart.offset
    if (!range.collapsed) {
      const serializedEnd = serializeBodyRegionAtCaret(
        endBody.body,
        makeCollapsedRange(range.endContainer, range.endOffset),
        type,
      )
      if (!serializedEnd) return null
      const repEnd = serializedBody(
        regionSource,
        serializedEnd.source,
        serializedEnd.offset,
        endBody.index,
        type,
      )
      endLocalOffset = repEnd.offset
    }
    const next = source.slice(0, region.start) + repStart.body + source.slice(region.end)
    const startOffset = region.start + repStart.offset
    const endOffset = region.start + endLocalOffset
    return {
      source: next,
      range: { start: Math.min(startOffset, endOffset), end: Math.max(startOffset, endOffset) },
    }
  }

  let workingSource = source

  const resolveEndpoint = (
    container: Node,
    offset: number,
    edge: 'start' | 'end',
  ): { offset: number; delta: number } | null => {
    if (container === root) {
      const boundary = resolveRootChildBoundary(workingSource, root, offset, edge, type)
      return boundary === null ? null : { offset: boundary, delta: 0 }
    }

    const anchor = elementForNode(container)
    const table = anchor?.closest?.('table') as HTMLTableElement | null
    if (table && root.contains(table)) {
      const region = findTableRegions(workingSource)[resolveTableIndex(root, table)]
      if (!region) return null
      const targetOffset = range.collapsed
        ? region.end
        : edge === 'start' ? region.start : region.end
      return { offset: targetOffset, delta: 0 }
    }

    const bodyInfo = resolveBodyRegionElement(root, container, type)
    if (!bodyInfo) return null
    const regions = type === 'markdown'
      ? findMarkdownBodyRegions(workingSource)
      : findPlainTextBodyRegions(workingSource)
    const region = regions[bodyInfo.index]
    if (!region) return null
    const serialized = serializeBodyRegionAtCaret(
      bodyInfo.body,
      makeCollapsedRange(container, offset),
      type,
    )
    if (!serialized) return null
    const originalSlice = workingSource.slice(region.start, region.end)
    const replacement = serializedBody(
      originalSlice,
      serialized.source,
      serialized.offset,
      bodyInfo.index,
      type,
    )
    workingSource = workingSource.slice(0, region.start)
      + replacement.body
      + workingSource.slice(region.end)
    return {
      offset: region.start + replacement.offset,
      delta: replacement.body.length - originalSlice.length,
    }
  }

  // Resolve the right-most (end) endpoint first so earlier region indices/offsets
  // remain stable while resolving the start endpoint.
  const endResolved = resolveEndpoint(range.endContainer, range.endOffset, 'end')
  if (!endResolved) return null

  if (range.collapsed) {
    return {
      source: workingSource,
      range: { start: endResolved.offset, end: endResolved.offset },
    }
  }

  const startResolved = resolveEndpoint(range.startContainer, range.startOffset, 'start')
  if (!startResolved) return null

  const startOffset = startResolved.offset
  const endOffset = endResolved.offset + startResolved.delta
  return {
    source: workingSource,
    range: { start: Math.min(startOffset, endOffset), end: Math.max(startOffset, endOffset) },
  }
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
    const index = resolveTableIndex(root, table)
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
