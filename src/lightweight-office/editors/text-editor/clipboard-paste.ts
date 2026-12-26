import DOMPurify from 'dompurify'
import TurndownService from 'turndown'
import { escapeHtmlText, serializeTableCellText } from '../notepad-tables'
import { isSafeNotepadLink } from './escape'

export interface ClipboardPastePayload {
  html?: string
  plain?: string
}

export interface ClipboardPasteOptions {
  /** Optional override for headless Node unit tests where window/DOMPurify is unavailable. */
  sanitizeHtml?: (html: string) => string
}

export interface MarkdownPasteSpliceResult {
  source: string
  caret: number
  containsTable: boolean
}

function normalizeNewlines(value: string): string {
  return value.replace(/\u00a0/g, ' ').replace(/\r\n/g, '\n').replace(/\r/g, '\n')
}

/**
 * Fallback sanitizer used only when DOMPurify has no browser Window (e.g. Node unit tests).
 * In the browser, DOMPurify.isSupported is true and DOMPurify.sanitize always runs.
 */
function stripUnsafeHtmlFallback(html: string): string {
  return html
    .replace(/<(script|style|iframe|object|embed|noscript|template|svg|math|head|meta|link|title)\b[^>]*>[\s\S]*?<\/\1>/gi, '')
    .replace(/<(meta|link|base|embed|iframe|object|script|style)\b[^>]*\/?>/gi, '')
    .replace(/\son[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, '')
}

export function sanitizeClipboardHtml(
  html: string,
  options?: ClipboardPasteOptions,
): string {
  if (options?.sanitizeHtml) return options.sanitizeHtml(html)
  if (DOMPurify.isSupported) {
    // Parity with NOTEPAD_PREVIEW_PURIFY_CONFIG (#167), while temporarily keeping
    // inline `style` attributes so Turndown's styledSpan rule can extract bold /
    // italic / underline / strikethrough before stripping all raw HTML attributes.
    return DOMPurify.sanitize(html, {
      USE_PROFILES: { html: true },
      ALLOW_DATA_ATTR: false,
      FORBID_TAGS: [
        'script',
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
    })
  }
  return stripUnsafeHtmlFallback(html)
}

function extractCellText(node: Node): string {
  const parts: string[] = []
  const walk = (current: Node): void => {
    if (current.nodeType === 3) {
      parts.push(current.nodeValue ?? '')
      return
    }
    if (current.nodeType !== 1) return
    const el = current as Element
    const tag = el.tagName.toUpperCase()
    if (tag === 'BR') {
      parts.push('\n')
      return
    }
    const isBlock = tag === 'P' || tag === 'DIV' || tag === 'LI' || tag === 'TR'
    if (isBlock && parts.length > 0 && !parts[parts.length - 1].endsWith('\n')) {
      parts.push('\n')
    }
    for (const child of Array.from(el.childNodes)) {
      walk(child)
    }
    if (isBlock && parts.length > 0 && !parts[parts.length - 1].endsWith('\n')) {
      parts.push('\n')
    }
  }
  for (const child of Array.from(node.childNodes)) {
    walk(child)
  }
  return normalizeNewlines(parts.join(''))
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n[ \t]+/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

function serializeSpanAttr(cell: Element, attrName: 'colspan' | 'rowspan'): string {
  const raw = cell.getAttribute(attrName)
  if (!raw) return ''
  const parsed = Number.parseInt(raw, 10)
  if (!Number.isFinite(parsed) || parsed <= 1) return ''
  return ` ${attrName}="${parsed}"`
}

function serializeTableRow(row: Element): string {
  const cells: string[] = []
  for (const child of Array.from(row.childNodes)) {
    if (child.nodeType !== 1) continue
    const el = child as Element
    const tag = el.tagName.toUpperCase()
    if (tag !== 'TH' && tag !== 'TD') continue
    const lowerTag = tag === 'TH' ? 'th' : 'td'
    const attrs = serializeSpanAttr(el, 'colspan') + serializeSpanAttr(el, 'rowspan')
    const text = extractCellText(el)
    cells.push(`<${lowerTag}${attrs}>${serializeTableCellText(text)}</${lowerTag}>`)
  }
  if (cells.length === 0) return ''
  return `<tr>${cells.join('')}</tr>`
}

/**
 * Serialize a sanitized DOM table into Notepad's clean HTML table block format.
 * Flattens nested tables into cell text so cells never contain nested tables.
 */
function serializeCleanHtmlTable(table: Element): string {
  const sections: string[] = []
  const looseRows: string[] = []
  let captionHtml = ''

  for (const child of Array.from(table.childNodes)) {
    if (child.nodeType !== 1) continue
    const el = child as Element
    const tag = el.tagName.toUpperCase()
    if (tag === 'CAPTION' && !captionHtml) {
      const captionText = extractCellText(el)
      if (captionText) captionHtml = `<caption>${serializeTableCellText(captionText)}</caption>`
    } else if (tag === 'THEAD' || tag === 'TBODY' || tag === 'TFOOT') {
      const rows: string[] = []
      for (const rowNode of Array.from(el.childNodes)) {
        if (rowNode.nodeType === 1 && (rowNode as Element).tagName.toUpperCase() === 'TR') {
          const serialized = serializeTableRow(rowNode as Element)
          if (serialized) rows.push(serialized)
        }
      }
      if (rows.length > 0) {
        sections.push(`<${tag.toLowerCase()}>${rows.join('')}</${tag.toLowerCase()}>`)
      }
    } else if (tag === 'TR') {
      const serialized = serializeTableRow(el)
      if (serialized) looseRows.push(serialized)
    }
  }

  if (looseRows.length > 0) {
    sections.push(`<tbody>${looseRows.join('')}</tbody>`)
  }
  if (sections.length === 0) return ''

  return `<table class="notepad-md-table">${captionHtml}${sections.join('')}</table>`
}

function escapeMarkdownLinkUrl(url: string): string {
  return url
    .replaceAll('(', '%28')
    .replaceAll(')', '%29')
    .replaceAll(' ', '%20')
}

function escapeMarkdownLinkLabel(label: string): string {
  return label.replaceAll('[', '\\[').replaceAll(']', '\\]')
}

function createClipboardMarkdownConverter(): TurndownService {
  const service = new TurndownService({
    headingStyle: 'atx',
    bulletListMarker: '-',
    codeBlockStyle: 'fenced',
    emDelimiter: '*',
    strongDelimiter: '**',
    br: '',
  })

  service.addRule('strikethrough', {
    filter: (node) => ['DEL', 'S', 'STRIKE'].includes(node.tagName),
    replacement: (content) => (content.trim() ? `~~${content}~~` : ''),
  })

  service.addRule('underline', {
    filter: 'u',
    replacement: (content) => (content.trim() ? `<u>${content}</u>` : ''),
  })

  service.addRule('styledSpan', {
    filter: (node) => node.nodeName === 'SPAN' && Boolean(node.getAttribute('style')),
    replacement: (content, node) => {
      if (!content) return ''
      const style = ((node as Element).getAttribute('style') ?? '').toLowerCase()
      let result = content
      const isBold = /font-weight\s*:\s*(bold|bolder|[6-9]00)\b/.test(style)
      const isItalic = /font-style\s*:\s*italic\b/.test(style)
      const isUnderline = /text-decoration(?:-line)?\s*:[^;]*\bunderline\b/.test(style)
      const isStrike = /text-decoration(?:-line)?\s*:[^;]*\bline-through\b/.test(style)
      if (isUnderline) result = `<u>${result}</u>`
      if (isStrike) result = `~~${result}~~`
      if (isItalic) result = `*${result}*`
      if (isBold) result = `**${result}**`
      return result
    },
  })

  service.addRule('safeLink', {
    filter: 'a',
    replacement: (content, node) => {
      const href = ((node as Element).getAttribute('href') ?? '').trim()
      const trimmedContent = content.trim()
      if (!href || !isSafeNotepadLink(href)) {
        return content
      }
      const label = trimmedContent ? escapeMarkdownLinkLabel(content) : escapeHtmlText(href)
      return `[${label}](${escapeMarkdownLinkUrl(href)})`
    },
  })

  // Guardrail: pasting embedded binary images (image/* or data: URLs) is out of scope.
  service.addRule('stripUnsupportedImages', {
    filter: 'img',
    replacement: (_content, node) => {
      const src = ((node as Element).getAttribute('src') ?? '').trim()
      if (!src || /^data:/i.test(src) || !isSafeNotepadLink(src)) {
        return ''
      }
      const alt = ((node as Element).getAttribute('alt') ?? '').trim()
      return alt ? `![${escapeMarkdownLinkLabel(alt)}](${escapeMarkdownLinkUrl(src)})` : ''
    },
  })

  service.addRule('cleanTable', {
    filter: 'table',
    replacement: (_content, node) => {
      const serialized = serializeCleanHtmlTable(node as Element)
      return serialized ? `\n\n${serialized}\n\n` : ''
    },
  })

  return service
}

const clipboardMarkdownConverter = createClipboardMarkdownConverter()

/**
 * Sanitize clipboard `text/html` and convert tables, headings, lists, links,
 * and inline marks into Notepad Markdown. Falls back to normalized `text/plain`.
 */
export function convertClipboardHtmlToMarkdown(
  html: string,
  plainFallback = '',
  options?: ClipboardPasteOptions,
): string {
  const normalizedPlain = normalizeNewlines(plainFallback)
  if (!html || !html.trim()) return normalizedPlain

  const sanitized = sanitizeClipboardHtml(html, options)
  if (!sanitized.trim()) return normalizedPlain

  const converted = normalizeNewlines(clipboardMarkdownConverter.turndown(sanitized))
    .replace(/\n{3,}/g, '\n\n')
    .replace(/^\n+|\n+$/g, '')

  return converted.length > 0 ? converted : normalizedPlain
}

export function convertClipboardPayloadToMarkdown(
  payload: ClipboardPastePayload,
  options?: ClipboardPasteOptions,
): string {
  return convertClipboardHtmlToMarkdown(payload.html ?? '', payload.plain ?? '', options)
}

/**
 * Splice converted Markdown into source at `[range.start, range.end]`.
 * When the pasted content includes an HTML table block, ensures clean blank-line
 * separation around the inserted block so surrounding text and other tables remain intact.
 */
export function spliceMarkdownPaste(
  source: string,
  range: { start: number; end: number },
  inserted: string,
): MarkdownPasteSpliceResult {
  const start = Math.max(0, Math.min(source.length, Math.min(range.start, range.end)))
  const end = Math.max(start, Math.min(source.length, Math.max(range.start, range.end)))
  const before = source.slice(0, start)
  const after = source.slice(end)
  const containsTable = /<table\b/i.test(inserted)

  if (!containsTable) {
    const next = before + inserted + after
    return {
      source: next,
      caret: before.length + inserted.length,
      containsTable: false,
    }
  }

  const trimmed = inserted.replace(/^\n+|\n+$/g, '')
  const beforeSeparator = before.length === 0 || before.endsWith('\n\n')
    ? ''
    : before.endsWith('\n') ? '\n' : '\n\n'
  const afterSeparator = after.length === 0 || after.startsWith('\n\n')
    ? ''
    : after.startsWith('\n') ? '\n' : '\n\n'
  const block = `${beforeSeparator}${trimmed}${afterSeparator}`

  return {
    source: before + block + after,
    caret: before.length + block.length,
    containsTable: true,
  }
}
