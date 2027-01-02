// Menu-driven paste fallback (wps_05 #8, #234, #297).
//
// Binary editors (Word/Excel) return false from their paste handlers and defer
// to the WebView, but Chromium rejects document.execCommand('paste'), so the
// old menu fallback was a silent no-op. We read the clipboard ourselves (rich
// HTML, plain text, and images) and dispatch a synthetic paste event or insert
// sanitized content into the focused editable surface; when that is impossible
// (canvas editors such as Excel, or clipboard permission denied), a transient
// hint tells the user to press Ctrl+V — the one path that always works.

import {
  base64ToBytes,
  desktopApi,
  isTauriAvailable,
  type DesktopPlatform,
  type NativeClipboardPayload,
} from '@/platform'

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

export function formatPlatformPasteHint(
  message: string,
  platform: DesktopPlatform = desktopApi.app.platform,
): string {
  if (platform !== 'darwin') return message
  return message.replace(/\b(?:Ctrl|Strg)\+V\b/gi, 'Cmd+V')
}

export function showPasteHint(message: string): void {
  const formattedMessage = formatPlatformPasteHint(message)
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
  host.textContent = formattedMessage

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

export interface ClipboardPayload {
  html: string | null
  text: string | null
  images: File[]
  hasAnyContent: boolean
}

type NativeClipboardReader = () => Promise<NativeClipboardPayload | null>

let nativeClipboardReaderOverride: NativeClipboardReader | null = null

export function __setNativeClipboardReaderForTests(
  reader: NativeClipboardReader | null,
): void {
  nativeClipboardReaderOverride = reader
}

export async function readNativeClipboardPayload(): Promise<ClipboardPayload | null> {
  const reader: NativeClipboardReader | null = nativeClipboardReaderOverride
    ?? (isTauriAvailable() ? () => desktopApi.app.readClipboard() : null)
  if (!reader) return null

  try {
    const raw = await reader()
    if (!raw) return null
    const html = typeof raw.html === 'string' && raw.html.length > 0 ? raw.html : null
    const text = typeof raw.text === 'string' && raw.text.length > 0 ? raw.text : null
    const images: File[] = []
    if (typeof raw.imagePngBase64 === 'string' && raw.imagePngBase64.length > 0 && typeof File !== 'undefined') {
      try {
        const bytes = base64ToBytes(raw.imagePngBase64)
        if (bytes.byteLength > 0) {
          const copy = new Uint8Array(bytes.byteLength)
          copy.set(bytes)
          images.push(new File([copy], 'pasted-image-1.png', { type: 'image/png' }))
        }
      } catch {
        // Ignore malformed image base64 while preserving any text/HTML fields.
      }
    }
    return {
      html,
      text,
      images,
      hasAnyContent: Boolean(html || text || images.length > 0),
    }
  } catch {
    return null
  }
}

export async function readClipboardText(): Promise<ClipboardTextReadResult> {
  const clipboard = typeof navigator !== 'undefined' ? navigator.clipboard : undefined
  if (clipboard && typeof clipboard.readText === 'function') {
    try {
      const text = await clipboard.readText()
      return { ok: true, text }
    } catch {
      // Fall through to native desktop clipboard fallback when WebView rejects
      // navigator.clipboard (e.g. macOS WKWebView via native menu accelerator).
    }
  }

  const native = await readNativeClipboardPayload()
  if (native) {
    return { ok: true, text: native.text ?? '' }
  }

  return { ok: false }
}

function imageExtensionForMime(mimeType: string): string {
  const subtype = mimeType.slice('image/'.length).split(';')[0] ?? ''
  const cleaned = subtype.replace(/[^a-z0-9+.-]/gi, '').toLowerCase()
  return cleaned || 'png'
}

async function readClipboardPayload(): Promise<ClipboardPayload | null> {
  const clipboard = typeof navigator !== 'undefined' ? navigator.clipboard : undefined
  if (clipboard && typeof clipboard.read === 'function') {
    try {
      const items = await clipboard.read()
      const payload: ClipboardPayload = {
        html: null,
        text: null,
        images: [],
        hasAnyContent: false,
      }
      for (const item of items) {
        for (const type of item.types) {
          try {
            if (type === 'text/html') {
              const value = await (await item.getType(type)).text()
              if (value.length > 0) {
                payload.html = payload.html ? `${payload.html}${value}` : value
                payload.hasAnyContent = true
              }
            } else if (type === 'text/plain') {
              const value = await (await item.getType(type)).text()
              if (value.length > 0) {
                payload.text = payload.text ? `${payload.text}${value}` : value
                payload.hasAnyContent = true
              }
            } else if (type.startsWith('image/')) {
              const blob = await item.getType(type)
              const ext = imageExtensionForMime(type)
              const file = new File(
                [blob],
                `pasted-image-${payload.images.length + 1}.${ext}`,
                { type },
              )
              payload.images.push(file)
              payload.hasAnyContent = true
            } else {
              // Unsupported MIME type still represents non-empty clipboard content.
              payload.hasAnyContent = true
            }
          } catch {
            // An unreadable MIME entry still means the clipboard is non-empty.
            payload.hasAnyContent = true
          }
        }
      }
      return payload
    } catch {
      // Fall back to readText() when read() is unavailable or rejected.
    }
  }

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
      // Fall through to native desktop clipboard fallback.
    }
  }

  return readNativeClipboardPayload()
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

function insertTextIntoPlainInput(
  target: HTMLInputElement | HTMLTextAreaElement,
  text: string,
): boolean {
  if (target.disabled || target.readOnly) return false
  try {
    const current = target.value
    const start = target.selectionStart ?? current.length
    const end = target.selectionEnd ?? start
    const nextValue = `${current.slice(0, start)}${text}${current.slice(end)}`
    const proto = target instanceof HTMLTextAreaElement
      ? HTMLTextAreaElement.prototype
      : HTMLInputElement.prototype
    const nativeSetter = Object.getOwnPropertyDescriptor(proto, 'value')?.set
    if (nativeSetter) {
      nativeSetter.call(target, nextValue)
    } else {
      target.value = nextValue
    }
    const caret = start + text.length
    if (typeof target.setSelectionRange === 'function') {
      try {
        target.setSelectionRange(caret, caret)
      } catch {
        // Input types like email/number do not support setSelectionRange.
      }
    }
    target.dispatchEvent(new Event('input', { bubbles: true }))
    return true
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
        if (isPlainTextInput && insertTextIntoPlainInput(target, payload.text)) {
          return
        }
      }
    } catch {
      // Fall through to the hint.
    }
  }

  showPasteHint(hintMessage)
}
