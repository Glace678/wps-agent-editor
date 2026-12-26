import DOMPurify, { type Config as DOMPurifyConfig } from 'dompurify'
import { marked } from 'marked'
import TurndownService from 'turndown'
import { findTableRegions, preserveBodyNewlinesInHtml } from '../notepad-tables'

export const NOTEPAD_PREVIEW_PURIFY_CONFIG: DOMPurifyConfig = {
  USE_PROFILES: { html: true },
  ALLOW_DATA_ATTR: false,
  FORBID_TAGS: [
    'style',
    'form',
    'input',
    'button',
    'textarea',
    'select',
    'option',
    'fieldset',
    'legend',
    'iframe',
    'object',
    'embed',
    'base',
    'link',
    'meta',
  ],
  FORBID_ATTR: [
    'style',
    'srcdoc',
    'formaction',
    'onerror',
    'onload',
    'onclick',
    'onmouseover',
    'onmouseenter',
    'onmouseleave',
    'onfocus',
    'onblur',
    'onsubmit',
    'oninput',
    'onchange',
    'onkeydown',
    'onkeyup',
  ],
}

export function sanitizeNotepadPreviewHtml(html: string): string {
  return DOMPurify.sanitize(html, NOTEPAD_PREVIEW_PURIFY_CONFIG)
}

// GFM tables + soft line breaks so body text stays line-oriented like 记事本.
marked.setOptions({ gfm: true, breaks: true })

const markdownBodySerializer = new TurndownService({
  headingStyle: 'atx',
  bulletListMarker: '-',
  codeBlockStyle: 'fenced',
  emDelimiter: '*',
  strongDelimiter: '**',
  // Turndown appends its own newline around <br>; an empty marker preserves one line break.
  br: '',
})

markdownBodySerializer.addRule('strikethrough', {
  filter: (node) => ['DEL', 'S', 'STRIKE'].includes(node.tagName),
  replacement: (content) => `~~${content}~~`,
})
markdownBodySerializer.addRule('underline', {
  filter: 'u',
  replacement: (content) => `<u>${content}</u>`,
})

function renderMarkdownBodyRegion(source: string, index: number): string {
  const raw = marked.parse(source, { async: false }) as string
  const body = sanitizeNotepadPreviewHtml(preserveBodyNewlinesInHtml(raw)).trim() || '<p><br></p>'
  return `<div data-notepad-markdown-region="${index}">${body}</div>`
}

function renderMarkdownTableRegion(tableSource: string): string {
  const rawTable = /^\s*<table\b/i.test(tableSource)
    ? tableSource
    : marked.parse(tableSource, { async: false }) as string
  return sanitizeNotepadPreviewHtml(rawTable).replace(
    /<table(?![^>]*\bclass=)/gi,
    '<table class="notepad-md-table"',
  )
}

export function renderNotepadMarkdown(source: string): string {
  const tables = findTableRegions(source)
  const parts: string[] = []
  let cursor = 0

  for (let index = 0; index < tables.length; index += 1) {
    const table = tables[index]
    parts.push(renderMarkdownBodyRegion(source.slice(cursor, table.start), index))
    parts.push(renderMarkdownTableRegion(source.slice(table.start, table.end)))
    cursor = table.end
  }
  parts.push(renderMarkdownBodyRegion(source.slice(cursor), tables.length))

  return parts.join('')
}

export function serializeMarkdownBodyRegion(region: HTMLElement): string {
  return markdownBodySerializer.turndown(region)
    .replace(/\u00a0/g, ' ')
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
}

export function serializePlainTextBodyRegion(region: HTMLElement): string {
  return (region.innerText ?? region.textContent ?? '')
    .replace(/\u00a0/g, ' ')
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
}

export function serializeBodyRegionAtCaret(
  region: HTMLElement,
  range: Range,
  documentType: 'plain' | 'markdown',
): { source: string; offset: number } | null {
  if (!region.contains(range.startContainer)) return null

  let markerText = 'NOTEPADTABLEINSERTIONCARET'
  while (region.textContent?.includes(markerText)) markerText += 'X'
  const marker = document.createElement('span')
  marker.setAttribute('data-notepad-table-insertion-caret', 'true')
  marker.textContent = markerText

  const caret = range.cloneRange()
  caret.collapse(true)
  caret.insertNode(marker)

  let serialized: string
  try {
    // Do NOT trim here: trimming trailing newlines/whitespace would drop content
    // after the caret and shift the computed insertion offset.
    serialized = documentType === 'markdown'
      ? serializeMarkdownBodyRegion(region)
      : serializePlainTextBodyRegion(region)
  } finally {
    // Always remove the marker, even if serialization throws, so it never leaks
    // into (and gets saved into) the document.
    marker.remove()
  }

  const offset = serialized.indexOf(markerText)
  if (offset < 0) return null
  return {
    source: serialized.slice(0, offset) + serialized.slice(offset + markerText.length),
    offset,
  }
}
