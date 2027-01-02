import DOMPurify from 'dompurify'
import TurndownService from 'turndown'
import { escapeHtmlText, serializeTableCellText } from '../notepad-tables'
import { escapeNotepadLinkAttribute, isSafeNotepadLink } from './escape'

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

const CELL_BLOCK_TAGS = new Set([
  'P', 'DIV', 'LI', 'TR', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'BLOCKQUOTE',
])

/**
 * Serialize a table cell's sanitized DOM subtree into clean inline HTML while
 * preserving safe inline marks (`strong`, `em`, `u`, `s`, `del`, safe `a`) and
 * flattening nested tables / block containers into `<br>`-separated runs.
 */
function serializeCellInlineHtml(node: Node): string {
  const serializeChildren = (parent: Node): string => {
    const parts: string[] = []
    const appendBreakIfNeeded = (): void => {
      if (parts.length === 0) return
      const joined = parts.join('')
      if (!joined.trim()) return
      if (!joined.endsWith('<br>')) parts.push('<br>')
    }
    const appendSpaceIfNeeded = (): void => {
      if (parts.length === 0) return
      const last = parts[parts.length - 1]
      if (!last || /(?:\s|<br>)$/.test(last)) return
      parts.push(' ')
    }

    for (const child of Array.from(parent.childNodes)) {
      if (child.nodeType === 3) {
        const normalized = normalizeNewlines(child.nodeValue ?? '')
        if (normalized) {
          parts.push(serializeTableCellText(normalized))
        }
        continue
      }
      if (child.nodeType !== 1) continue
      const el = child as Element
      const tag = el.tagName.toUpperCase()

      if (tag === 'BR') {
        parts.push('<br>')
        continue
      }

      if (tag === 'STRONG' || tag === 'B') {
        const inner = serializeChildren(el)
        if (inner.trim()) parts.push(`<strong>${inner}</strong>`)
        continue
      }

      if (tag === 'EM' || tag === 'I') {
        const inner = serializeChildren(el)
        if (inner.trim()) parts.push(`<em>${inner}</em>`)
        continue
      }

      if (tag === 'U') {
        const inner = serializeChildren(el)
        if (inner.trim()) parts.push(`<u>${inner}</u>`)
        continue
      }

      if (tag === 'DEL') {
        const inner = serializeChildren(el)
        if (inner.trim()) parts.push(`<del>${inner}</del>`)
        continue
      }

      if (tag === 'S' || tag === 'STRIKE') {
        const inner = serializeChildren(el)
        if (inner.trim()) parts.push(`<s>${inner}</s>`)
        continue
      }

      if (tag === 'A') {
        const inner = serializeChildren(el)
        const href = (el.getAttribute('href') ?? '').trim()
        if (href && isSafeNotepadLink(href)) {
          const label = inner.trim() ? inner : escapeHtmlText(href)
          parts.push(`<a href="${escapeNotepadLinkAttribute(href)}">${label}</a>`)
        } else if (inner) {
          parts.push(inner)
        }
        continue
      }

      if (tag === 'SPAN') {
        let inner = serializeChildren(el)
        if (!inner.trim()) continue
        const style = (el.getAttribute('style') ?? '').toLowerCase()
        if (style) {
          const isBold = /font-weight\s*:\s*(bold|bolder|[6-9]00)\b/.test(style)
          const isItalic = /font-style\s*:\s*italic\b/.test(style)
          const isUnderline = /text-decoration(?:-line)?\s*:[^;]*\bunderline\b/.test(style)
          const isStrike = /text-decoration(?:-line)?\s*:[^;]*\bline-through\b/.test(style)
          if (isUnderline) inner = `<u>${inner}</u>`
          if (isStrike) inner = `<s>${inner}</s>`
          if (isItalic) inner = `<em>${inner}</em>`
          if (isBold) inner = `<strong>${inner}</strong>`
        }
        parts.push(inner)
        continue
      }

      if (tag === 'TD' || tag === 'TH') {
        // Nested table cell: flatten into inline text separated by spaces.
        const inner = serializeChildren(el).trim()
        if (inner) {
          appendSpaceIfNeeded()
          parts.push(inner)
        }
        continue
      }

      if (CELL_BLOCK_TAGS.has(tag)) {
        const inner = serializeChildren(el)
        if (inner.trim()) {
          appendBreakIfNeeded()
          parts.push(inner)
          appendBreakIfNeeded()
        }
        continue
      }

      // Nested <table>/<thead>/<tbody>/<tfoot> or other containers: flatten children.
      const inner = serializeChildren(el)
      if (inner) parts.push(inner)
    }

    return parts.join('')
  }

  return serializeChildren(node)
    .replace(/[ \t]+<br>/g, '<br>')
    .replace(/<br>[ \t]+/g, '<br>')
    .replace(/(?:<br>){3,}/g, '<br><br>')
    .replace(/^(?:<br>|\s)+|(?:<br>|\s)+$/g, '')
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
    const content = serializeCellInlineHtml(el)
    cells.push(`<${lowerTag}${attrs}>${content}</${lowerTag}>`)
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
 * Extract plain text for contexts that only accept plain text (e.g. Notepad
 * table cells or plain-text mode). Uses `payload.plain` when present, and falls
 * back to sanitized text extracted from `payload.html` when `plain` is empty.
 */
export function extractPlainTextFromClipboardPayload(
  payload: ClipboardPastePayload,
  options?: ClipboardPasteOptions,
): string {
  const plain = normalizeNewlines(payload.plain ?? '')
  if (plain) return plain
  const html = payload.html ?? ''
  if (!html.trim()) return ''

  const sanitized = sanitizeClipboardHtml(html, options)
  if (!sanitized.trim()) return ''

  if (typeof document !== 'undefined' && typeof document.createElement === 'function') {
    const container = document.createElement('div')
    container.innerHTML = sanitized
    return extractCellText(container)
  }

  return normalizeNewlines(sanitized.replace(/<br\s*\/?>/gi, '\n').replace(/<[^>]+>/g, ''))
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n[ \t]+/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

const INLINE_ANCESTOR_TAGS = new Set([
  'STRONG', 'B', 'EM', 'I', 'U', 'S', 'DEL', 'STRIKE', 'CODE', 'A',
])

/**
 * Serialize a DOM selection range from the formatted Markdown preview into
 * sanitized HTML suitable for writing to `text/html` on the clipboard.
 */
export function serializeRangeToClipboardHtml(
  range: Range,
  root?: HTMLElement | null,
  options?: ClipboardPasteOptions,
): string {
  if (range.collapsed || typeof document === 'undefined') return ''
  const container = document.createElement('div')
  container.appendChild(range.cloneContents())

  // Preserve enclosing inline marks (e.g. selecting a substring inside <strong> or <a>)
  // when cloneContents() only captured bare text nodes.
  let html = container.innerHTML
  if (!container.firstElementChild) {
    let ancestor: Node | null = range.commonAncestorContainer
    if (ancestor.nodeType === 3) ancestor = ancestor.parentNode
    while (ancestor && ancestor instanceof Element && (!root || (ancestor !== root && root.contains(ancestor)))) {
      const tag = ancestor.tagName.toUpperCase()
      if (!INLINE_ANCESTOR_TAGS.has(tag)) break
      if (tag === 'A') {
        const href = (ancestor.getAttribute('href') ?? '').trim()
        if (href && isSafeNotepadLink(href)) {
          html = `<a href="${escapeNotepadLinkAttribute(href)}">${html}</a>`
        }
      } else {
        const lower = tag.toLowerCase()
        html = `<${lower}>${html}</${lower}>`
      }
      ancestor = ancestor.parentNode
    }
  }

  return sanitizeClipboardHtml(html, options).trim()
}

function getDefaultClipboard(): Pick<Clipboard, 'write' | 'writeText'> | undefined {
  if (typeof navigator === 'undefined') {
    return undefined
  }
  return navigator.clipboard
}

function getDefaultDocument(): Document | undefined {
  if (typeof document === 'undefined') {
    return undefined
  }
  return document
}

interface TextControlSelectionSnapshot {
  element: HTMLInputElement | HTMLTextAreaElement
  start: number | null
  end: number | null
  direction: 'forward' | 'backward' | 'none' | null
}

function captureTextControlSelection(activeElement: Element | null): TextControlSelectionSnapshot | null {
  if (
    !activeElement ||
    !('setSelectionRange' in activeElement) ||
    typeof activeElement.setSelectionRange !== 'function' ||
    !('selectionStart' in activeElement) ||
    !('selectionEnd' in activeElement)
  ) {
    return null
  }
  try {
    const inputLike = activeElement as HTMLInputElement | HTMLTextAreaElement
    return {
      element: inputLike,
      start: inputLike.selectionStart,
      end: inputLike.selectionEnd,
      direction: inputLike.selectionDirection ?? null,
    }
  } catch (error) {
    // Non-text input types (e.g. checkbox, number) throw InvalidStateError on selectionStart/End.
    void error
    return null
  }
}

function copyTextViaExecCommand(plainText: string, doc: Document | undefined, cause?: unknown): void {
  if (!doc || !doc.body || typeof doc.execCommand !== 'function') {
    if (cause instanceof Error) {
      throw cause
    }
    throw new Error('Clipboard write failed')
  }

  const activeElement = doc.activeElement
  const savedTextControl = captureTextControlSelection(activeElement)
  const view = doc.defaultView ?? (typeof window !== 'undefined' ? window : null)
  const domSelection = view && typeof view.getSelection === 'function' ? view.getSelection() : null
  const savedRanges: Range[] = []
  if (domSelection) {
    for (let i = 0; i < domSelection.rangeCount; i += 1) {
      try {
        savedRanges.push(domSelection.getRangeAt(i).cloneRange())
      } catch (error) {
        void error
      }
    }
  }

  const textarea = doc.createElement('textarea')
  textarea.value = plainText
  textarea.readOnly = true
  textarea.setAttribute('readonly', '')
  textarea.setAttribute('aria-hidden', 'true')
  textarea.tabIndex = -1
  textarea.style.position = 'fixed'
  textarea.style.top = '0'
  textarea.style.left = '-9999px'
  textarea.style.opacity = '0'
  textarea.style.pointerEvents = 'none'
  doc.body.appendChild(textarea)

  try {
    if (typeof textarea.focus === 'function') {
      try {
        textarea.focus({ preventScroll: true })
      } catch (focusError) {
        void focusError
        textarea.focus()
      }
    }
    textarea.select()
    if (typeof textarea.setSelectionRange === 'function') {
      textarea.setSelectionRange(0, plainText.length)
    }
    const copied = doc.execCommand('copy')
    if (!copied) {
      if (cause instanceof Error) {
        throw cause
      }
      throw new Error('Clipboard write failed')
    }
  } finally {
    textarea.remove()
    if (
      activeElement &&
      activeElement !== doc.body &&
      activeElement.isConnected &&
      'focus' in activeElement &&
      typeof activeElement.focus === 'function'
    ) {
      try {
        ;(activeElement as HTMLElement).focus({ preventScroll: true })
      } catch (focusError) {
        void focusError
        try {
          ;(activeElement as HTMLElement).focus()
        } catch (fallbackFocusError) {
          void fallbackFocusError
        }
      }
    }
    if (savedTextControl && activeElement && activeElement.isConnected) {
      try {
        savedTextControl.element.setSelectionRange(
          savedTextControl.start,
          savedTextControl.end,
          savedTextControl.direction ?? undefined,
        )
      } catch (selectionError) {
        void selectionError
      }
    }
    if (domSelection && savedRanges.length > 0) {
      try {
        const validRanges = savedRanges.filter(
          (range) => doc.contains(range.startContainer) && doc.contains(range.endContainer),
        )
        if (validRanges.length > 0) {
          domSelection.removeAllRanges()
          for (const range of validRanges) {
            domSelection.addRange(range)
          }
        }
      } catch (rangeError) {
        void rangeError
      }
    }
  }
}

/**
 * Write plain text to the clipboard using `navigator.clipboard.writeText` when available,
 * falling back to a hidden `<textarea>` + `document.execCommand('copy')` (with focus and
 * selection restoration) when the async Clipboard API is unavailable or rejected.
 */
export async function writeTextToClipboard(
  plainText: string,
  clipboard?: Pick<Clipboard, 'writeText'> | null,
  doc?: Document | null,
): Promise<void> {
  const resolvedClipboard = arguments.length >= 2 ? (clipboard ?? undefined) : getDefaultClipboard()
  const resolvedDoc = arguments.length >= 3 ? (doc ?? undefined) : getDefaultDocument()

  let asyncError: unknown
  if (resolvedClipboard && typeof resolvedClipboard.writeText === 'function') {
    try {
      await resolvedClipboard.writeText(plainText)
      return
    } catch (error) {
      asyncError = error
    }
  }
  copyTextViaExecCommand(plainText, resolvedDoc, asyncError)
}

/**
 * Write both `text/html` and `text/plain` using `ClipboardItem` when supported,
 * falling back to `writeTextToClipboard` (async `writeText` with synchronous
 * `document.execCommand('copy')` fallback) when `ClipboardItem` or
 * `navigator.clipboard.write` is absent, unavailable, or rejected in the host WebView.
 */
export async function writeFormattedClipboardPayload(
  plainText: string,
  html: string,
  clipboard?: Pick<Clipboard, 'write' | 'writeText'> | null,
  doc?: Document | null,
): Promise<void> {
  const resolvedClipboard = arguments.length >= 3 ? (clipboard ?? undefined) : getDefaultClipboard()
  const resolvedDoc = arguments.length >= 4 ? (doc ?? undefined) : getDefaultDocument()

  const hasClipboardItem = typeof ClipboardItem === 'function' && typeof Blob === 'function'
  let writeError: unknown
  if (resolvedClipboard && html && hasClipboardItem && typeof resolvedClipboard.write === 'function') {
    try {
      const item = new ClipboardItem({
        'text/html': new Blob([html], { type: 'text/html' }),
        'text/plain': new Blob([plainText], { type: 'text/plain' }),
      })
      await resolvedClipboard.write([item])
      return
    } catch (error) {
      writeError = error
    }
  }
  try {
    await writeTextToClipboard(plainText, resolvedClipboard, resolvedDoc)
  } catch (fallbackError) {
    if (fallbackError instanceof Error) {
      throw fallbackError
    }
    if (writeError instanceof Error) {
      throw writeError
    }
    throw new Error('Clipboard write failed')
  }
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
