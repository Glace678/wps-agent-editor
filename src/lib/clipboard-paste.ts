// Menu-driven paste fallback (wps_05 #8, #234, #297).
//
// Binary editors (Word/Excel) return false from their paste handlers and defer
// to the WebView, but Chromium rejects document.execCommand('paste'), so the
// old menu fallback was a silent no-op. We read the clipboard ourselves (rich
// HTML, plain text, and images) and dispatch a synthetic paste event or insert
// sanitized content into the focused editable surface; when that is impossible
// (canvas editors such as Excel, or clipboard permission denied), a transient
// hint tells the user to press Ctrl+V — the one path that always works.

type DomPurifyModule = typeof import('dompurify')
type DomPurifyInstance = DomPurifyModule['default']

let domPurifyPromise: Promise<DomPurifyInstance> | null = null
let domPurifyLoader: () => Promise<DomPurifyModule> = () => import('dompurify')

async function loadDomPurify(): Promise<DomPurifyInstance> {
  if (!domPurifyPromise) {
    domPurifyPromise = domPurifyLoader()
      .then((mod) => {
        const instance = mod.default
        if (!instance || typeof instance.sanitize !== 'function') {
          throw new Error('DOMPurify sanitize function is unavailable')
        }
        return instance
      })
      .catch((error: unknown) => {
        domPurifyPromise = null
        throw error
      })
  }
  return domPurifyPromise
}

export function __setDomPurifyLoaderForTests(
  loader: (() => Promise<DomPurifyModule>) | null,
): void {
  domPurifyLoader = loader ?? (() => import('dompurify'))
  domPurifyPromise = null
}

const HINT_ID = 'officeagentic-paste-hint'
const HINT_VISIBLE_MS = 2500

const CLIPBOARD_INSERT_HTML_PURIFY_CONFIG = {
  USE_PROFILES: { html: true },
  FORBID_TAGS: [
    'script', 'style', 'iframe', 'object', 'embed', 'form', 'input',
    'button', 'select', 'textarea', 'base', 'link', 'meta',
  ],
  FORBID_ATTR: ['formaction', 'srcdoc', 'autofocus'],
  ALLOW_DATA_ATTR: false,
}

let hintTimer: ReturnType<typeof setTimeout> | null = null

export function showPasteHint(message: string): void {
  let host = document.getElementById(HINT_ID)
  if (!host) {
    host = document.createElement('div')
    host.id = HINT_ID
    host.className =
      'pointer-events-none fixed bottom-12 left-1/2 z-[12000] -translate-x-1/2 rounded-md bg-foreground/85 px-3 py-1.5 text-xs font-medium text-background shadow-lg'
    host.setAttribute('role', 'status')
    host.setAttribute('aria-live', 'polite')
    document.body.appendChild(host)
  }
  host.textContent = message

  if (hintTimer) clearTimeout(hintTimer)
  hintTimer = setTimeout(() => {
    hintTimer = null
    document.getElementById(HINT_ID)?.remove()
  }, HINT_VISIBLE_MS)
}

export function isEditable(target: Element): boolean {
  if (target instanceof HTMLTextAreaElement) return true
  if (target instanceof HTMLInputElement) {
    const type = target.type.toLowerCase()
    return type !== 'checkbox' && type !== 'radio' && type !== 'button' && type !== 'submit'
  }
  return target instanceof HTMLElement && target.isContentEditable
}

export type ClipboardTextReadResult =
  | { ok: true; text: string }
  | { ok: false }

export async function readClipboardText(): Promise<ClipboardTextReadResult> {
  try {
    const text = await navigator.clipboard.readText()
    return { ok: true, text }
  } catch {
    // Permission denied / unavailable (non-secure context): the native
    // shortcut is the remaining option.
    return { ok: false }
  }
}

export interface ClipboardItemLike {
  readonly types: readonly string[]
  getType(type: string): Promise<Blob>
}

export interface ReadClipboardItemsOptions {
  includeHtml?: boolean
  includeText?: boolean
  includeImages?: boolean
  detectImage?: boolean
  readItems?: () => Promise<Iterable<ClipboardItemLike>>
  onItemMimeError?: (type: string, error: unknown) => void
}

export interface ClipboardItemsPayload {
  html: string | null
  text: string | null
  images: File[]
  hasImage: boolean
  hasAnyContent: boolean
}

export type ClipboardItemsReadResult =
  | ({ ok: true } & ClipboardItemsPayload)
  | { ok: false; reason: 'unavailable' | 'error'; error?: unknown }

interface ClipboardPayload {
  html: string | null
  text: string | null
  images: File[]
  hasAnyContent: boolean
}

function imageExtensionForMime(mimeType: string): string {
  const subtype = mimeType.slice('image/'.length).split(';')[0] ?? ''
  const cleaned = subtype.replace(/[^a-z0-9+.-]/gi, '').toLowerCase()
  return cleaned || 'png'
}

export async function readClipboardItemsPayload(
  options?: ReadClipboardItemsOptions,
): Promise<ClipboardItemsReadResult> {
  const includeHtml = options?.includeHtml ?? true
  const includeText = options?.includeText ?? true
  const includeImages = options?.includeImages ?? false
  const detectImage = options?.detectImage ?? includeImages
  const clipboard = typeof navigator !== 'undefined' ? navigator.clipboard : undefined
  const readItems = options?.readItems
    ?? (clipboard && typeof clipboard.read === 'function'
      ? () => clipboard.read()
      : undefined)

  if (!readItems) {
    return { ok: false, reason: 'unavailable' }
  }

  let items: Iterable<ClipboardItemLike>
  try {
    items = await readItems()
  } catch (error) {
    return { ok: false, reason: 'error', error }
  }

  const payload: ClipboardItemsPayload = {
    html: null,
    text: null,
    images: [],
    hasImage: false,
    hasAnyContent: false,
  }

  for (const item of items) {
    for (const type of item.types) {
      try {
        if (type === 'text/html') {
          if (includeHtml) {
            const value = await (await item.getType(type)).text()
            if (value.length > 0) {
              payload.html = payload.html ? `${payload.html}${value}` : value
              payload.hasAnyContent = true
            }
          } else {
            payload.hasAnyContent = true
          }
        } else if (type === 'text/plain') {
          if (includeText) {
            const value = await (await item.getType(type)).text()
            if (value.length > 0) {
              payload.text = payload.text ? `${payload.text}${value}` : value
              payload.hasAnyContent = true
            }
          } else {
            payload.hasAnyContent = true
          }
        } else if (type.startsWith('image/')) {
          if (detectImage) {
            payload.hasImage = true
          }
          payload.hasAnyContent = true
          if (includeImages) {
            const blob = await item.getType(type)
            const ext = imageExtensionForMime(type)
            const file = new File(
              [blob],
              `pasted-image-${payload.images.length + 1}.${ext}`,
              { type },
            )
            payload.images.push(file)
          }
        } else {
          // Unsupported MIME type still represents non-empty clipboard content.
          payload.hasAnyContent = true
        }
      } catch (error) {
        // An unreadable MIME entry still means the clipboard is non-empty.
        payload.hasAnyContent = true
        options?.onItemMimeError?.(type, error)
      }
    }
  }

  return { ok: true, ...payload }
}

async function readClipboardPayload(): Promise<ClipboardPayload | null> {
  const itemsRead = await readClipboardItemsPayload({
    includeHtml: true,
    includeText: true,
    includeImages: true,
  })
  if (itemsRead.ok) {
    return itemsRead
  }

  const clipboard = typeof navigator !== 'undefined' ? navigator.clipboard : undefined
  if (clipboard && typeof clipboard.readText === 'function') {
    try {
      const text = await clipboard.readText()
      return {
        html: null,
        text: text || null,
        images: [],
        hasAnyContent: text.length > 0,
      }
    } catch {
      return null
    }
  }

  return null
}

function resolveEditableTarget(targetOverride?: Element | null): Element | null {
  const active = document.activeElement instanceof Element ? document.activeElement : null
  if (active && isEditable(active)) return active
  if (targetOverride && targetOverride.isConnected && isEditable(targetOverride)) {
    if (targetOverride instanceof HTMLElement) {
      try {
        targetOverride.focus({ preventScroll: true })
      } catch {
        targetOverride.focus()
      }
    }
    return targetOverride
  }
  return null
}

function dispatchSyntheticPaste(target: Element, payload: ClipboardPayload): boolean {
  if (typeof DataTransfer === 'undefined' || typeof ClipboardEvent === 'undefined') {
    return false
  }
  try {
    const dataTransfer = new DataTransfer()
    if (payload.html) dataTransfer.setData('text/html', payload.html)
    if (payload.text) dataTransfer.setData('text/plain', payload.text)
    for (const image of payload.images) {
      dataTransfer.items.add(image)
    }
    const event = new ClipboardEvent('paste', {
      bubbles: true,
      cancelable: true,
      clipboardData: dataTransfer,
    })
    const notCanceled = target.dispatchEvent(event)
    return !notCanceled || event.defaultPrevented
  } catch {
    return false
  }
}

export async function performClipboardPaste(
  hintMessage: string,
  targetOverride?: Element | null,
): Promise<void> {
  const payload = await readClipboardPayload()
  if (!payload) {
    // Permission denied / unavailable (non-secure context): the native
    // shortcut is the remaining option.
    showPasteHint(hintMessage)
    return
  }

  if (!payload.hasAnyContent) {
    // Truly empty clipboard (zero items and empty text): stay silent.
    return
  }

  const target = resolveEditableTarget(targetOverride)
  if (target) {
    if (dispatchSyntheticPaste(target, payload)) {
      return
    }

    const isPlainTextInput = target instanceof HTMLTextAreaElement || target instanceof HTMLInputElement
    const isPlainPdfAnnotation = Boolean(target.closest('.pdf-annot-text'))
    try {
      if (!isPlainTextInput && !isPlainPdfAnnotation && target instanceof HTMLElement && target.isContentEditable) {
        if (payload.html) {
          let domPurify: DomPurifyInstance | null = null
          try {
            domPurify = await loadDomPurify()
          } catch (error) {
            console.error('[clipboard-paste] Failed to load DOMPurify; skipping HTML paste:', error)
          }
          if (domPurify) {
            const safeHtml = domPurify.sanitize(payload.html, CLIPBOARD_INSERT_HTML_PURIFY_CONFIG)
            if (safeHtml && document.execCommand('insertHTML', false, safeHtml)) {
              return
            }
          }
        }
        if (payload.text && payload.images.length === 0 && document.execCommand('insertText', false, payload.text)) {
          return
        }
      } else if ((isPlainTextInput || isPlainPdfAnnotation) && payload.text) {
        if (document.execCommand('insertText', false, payload.text)) {
          return
        }
      }
    } catch {
      // Fall through to the hint.
    }
  }

  showPasteHint(hintMessage)
}
