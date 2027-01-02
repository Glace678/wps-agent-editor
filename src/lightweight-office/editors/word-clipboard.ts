// Word editor clipboard safety helpers:
// - Await clipboard write before deleting selection on menu Cut
// - Build a single atomic ProseMirror transaction for multi-line plain-text paste
// - Handle image-only and async synthetic paste events without silent drops

import {
  readClipboardText,
  readNativeClipboardPayload,
  showPasteHint,
  type ClipboardTextReadResult,
} from '@/lib/clipboard-paste'
import { insertWordPlainText, type WordPlainTextPasteEditor } from './word-plain-text-paste'

export interface WordClipboardTransaction {
  insertText: (text: string, from?: number, to?: number) => WordClipboardTransaction
  delete?: (from: number, to: number) => WordClipboardTransaction
  deleteSelection?: () => WordClipboardTransaction
  split?: (pos: number) => WordClipboardTransaction
  scrollIntoView: () => WordClipboardTransaction
}

export interface WordClipboardEditorLike {
  commands?: {
    deleteSelection?: () => unknown
    insertContent?: (content: unknown, options?: unknown) => unknown
  }
  state?: {
    doc?: unknown
    selection?: { from: number; to: number }
    tr?: WordClipboardTransaction
  }
  view?: {
    dom?: HTMLElement | null
    state?: {
      doc?: unknown
      selection?: { from: number; to: number }
      tr?: WordClipboardTransaction
    }
    dispatch?: (tr: unknown) => void
    focus?: () => void
  }
}

function deleteWordSelection(editor: WordClipboardEditorLike): boolean {
  const cmds = editor.commands
  if (typeof cmds?.deleteSelection === 'function') {
    try {
      cmds.deleteSelection()
      return true
    } catch {
      // Fall through to direct transaction deletion.
    }
  }
  const state = editor.state ?? editor.view?.state
  if (state?.tr?.deleteSelection && editor.view?.dispatch) {
    editor.view.dispatch(state.tr.deleteSelection().scrollIntoView())
    return true
  }
  return false
}

export interface WordMenuCutFallbackOptions {
  selectedText: string
  writeText?: (text: string) => Promise<void>
  isCurrent: () => boolean
  getEditor: () => WordClipboardEditorLike | null
  armDirtyTracking: () => void
  focusEditor: (editor: WordClipboardEditorLike) => void
  onError: (message: string) => void
  errorMessage: string
}

/**
 * Fallback for Word menu Cut when `document.execCommand('cut')` does not modify
 * the document. Awaits `clipboard.writeText` before deleting the selection so
 * clipboard failures never cause data loss.
 */
export async function executeWordMenuCutFallback(
  options: WordMenuCutFallbackOptions,
): Promise<boolean> {
  const writeText = options.writeText
    ?? (typeof navigator !== 'undefined' && typeof navigator.clipboard?.writeText === 'function'
      ? (text: string) => navigator.clipboard.writeText(text)
      : undefined)

  if (!options.selectedText || !writeText) {
    options.onError(options.errorMessage)
    return false
  }

  try {
    await writeText(options.selectedText)
  } catch {
    options.onError(options.errorMessage)
    return false
  }

  if (!options.isCurrent()) return false
  const currentEditor = options.getEditor()
  if (!currentEditor) return false

  options.armDirtyTracking()
  const deleted = deleteWordSelection(currentEditor)
  options.focusEditor(currentEditor)
  return deleted
}

/**
 * Build one atomic ProseMirror transaction for plain-text insertion (including
 * multi-line text), so a single Ctrl+Z reverts the entire paste.
 */
export function buildAtomicPlainTextTransaction(
  state: {
    selection?: { from: number; to: number }
    tr?: WordClipboardTransaction
  },
  rawText: string,
): WordClipboardTransaction | null {
  if (!state.tr) return null
  const normalized = rawText.replace(/\r\n?/g, '\n')
  const lines = normalized.split('\n')
  const sel = state.selection

  if (lines.length <= 1 || !sel || typeof state.tr.split !== 'function') {
    const tr = sel
      ? state.tr.insertText(normalized, sel.from, sel.to)
      : state.tr.insertText(normalized)
    return tr.scrollIntoView()
  }

  try {
    let tr = state.tr
    if (sel.from !== sel.to) {
      if (typeof tr.delete === 'function') {
        tr = tr.delete(sel.from, sel.to)
      } else {
        tr = tr.insertText('', sel.from, sel.to)
      }
    }
    let cursor = sel.from
    for (let i = 0; i < lines.length; i += 1) {
      if (i > 0) {
        tr = tr.split!(cursor)
        cursor += 2
      }
      const line = lines[i]
      if (line.length > 0) {
        tr = tr.insertText(line, cursor)
        cursor += line.length
      }
    }
    return tr.scrollIntoView()
  } catch {
    const tr = state.tr.insertText(normalized, sel.from, sel.to)
    return tr.scrollIntoView()
  }
}

export interface WordPastePlainTextOptions {
  hint: string
  readText?: () => Promise<string>
  isCurrent: () => boolean
  getEditor: () => WordClipboardEditorLike | null
  armDirtyTracking: () => void
  onHint?: (message: string) => void
}

function insertPlainTextWithAtomicFallback(
  editor: WordClipboardEditorLike,
  rawText: string,
): boolean {
  const view = editor.view
  const state = view?.state ?? editor.state
  const hasRichSlicePath =
    typeof (state?.tr as { replaceSelection?: unknown } | undefined)?.replaceSelection === 'function'
    || typeof editor.commands?.insertContent === 'function'
  // Prefer #385's single open paragraph Slice(Fragment, 1, 1) transaction; fall
  // back to the legacy split() transaction builder for minimal mock editors.
  if (
    (hasRichSlicePath || typeof state?.tr?.split !== 'function' || !/\r|\n/.test(rawText))
    && insertWordPlainText(editor as WordPlainTextPasteEditor, rawText)
  ) {
    return true
  }
  if (!state || !view?.dispatch) return false
  const tr = buildAtomicPlainTextTransaction(state, rawText)
  if (!tr) return false
  view.dispatch(tr)
  return true
}

export async function pastePlainTextIntoWordEditor(
  options: WordPastePlainTextOptions,
): Promise<boolean> {
  const notifyHint = options.onHint ?? showPasteHint
  const readText = options.readText
    ?? (typeof navigator !== 'undefined' && typeof navigator.clipboard?.readText === 'function'
      ? () => navigator.clipboard.readText()
      : undefined)

  if (!readText) {
    notifyHint(options.hint)
    return false
  }

  let rawText = ''
  try {
    rawText = await readText()
  } catch {
    notifyHint(options.hint)
    return false
  }

  if (!options.isCurrent()) return false
  if (!rawText) return false

  const activeEditor = options.getEditor()
  const view = activeEditor?.view
  const state = view?.state ?? activeEditor?.state
  if (!activeEditor || !view?.dispatch || !state?.tr) return false

  options.armDirtyTracking()
  view.focus?.()
  return insertPlainTextWithAtomicFallback(activeEditor, rawText)
}

export const MAX_WORD_CLIPBOARD_IMAGE_BYTES = 25 * 1024 * 1024
export const WORD_CLIPBOARD_IMAGE_REJECTED_EVENT = 'superdoc-clipboard-image-rejected'
export const ALLOWED_WORD_CLIPBOARD_IMAGE_MIMES = new Set<string>([
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
])

export type WordClipboardImageRejectionReason = 'unsupported-type' | 'too-large'

export interface WordClipboardImageRejectedDetail {
  reason: WordClipboardImageRejectionReason
  mimeType?: string
  size?: number
  maxBytes?: number
}

export const WORD_CLIPBOARD_UNSUPPORTED_IMAGE_HINT =
  '不支持粘贴该格式的图片（如 SVG），仅支持 PNG、JPEG、WebP 和 GIF 图片。'
export const WORD_CLIPBOARD_IMAGE_TOO_LARGE_HINT =
  '粘贴的图片超过 25 MiB 大小限制，已跳过插入。'
export const WORD_CLIPBOARD_FILE_URI_BLOCKED_HINT =
  '检测到外部 HTML 中包含本地 file:/// 图片，受内容安全策略（CSP）限制无法直接加载，请单独复制图片或使用“插入图片”。'

export function normalizeWordClipboardImageMime(rawType: string | undefined | null): string {
  if (typeof rawType !== 'string') {
    return ''
  }
  return rawType.split(';')[0].trim().toLowerCase()
}

export function formatWordClipboardImageRejectionHint(
  reason: WordClipboardImageRejectionReason,
): string {
  if (reason === 'too-large') {
    return WORD_CLIPBOARD_IMAGE_TOO_LARGE_HINT
  }
  return WORD_CLIPBOARD_UNSUPPORTED_IMAGE_HINT
}

export function validateWordClipboardImages(images: readonly File[]): {
  valid: File[]
  rejectedReason: WordClipboardImageRejectionReason | null
} {
  const valid: File[] = []
  let rejectedReason: WordClipboardImageRejectionReason | null = null
  for (const image of images) {
    const mimeType = normalizeWordClipboardImageMime(image.type)
    if (!ALLOWED_WORD_CLIPBOARD_IMAGE_MIMES.has(mimeType)) {
      if (rejectedReason === null) {
        rejectedReason = 'unsupported-type'
      }
      continue
    }
    if (typeof image.size !== 'number' || image.size <= 0 || image.size > MAX_WORD_CLIPBOARD_IMAGE_BYTES) {
      if (rejectedReason === null) {
        rejectedReason = 'too-large'
      }
      continue
    }
    valid.push(image)
  }
  return { valid, rejectedReason }
}

const FILE_URI_IMG_SRC_RE = /<img\b[^>]*\bsrc\s*=\s*(?:["']\s*file:\/\/|file:\/\/)/i

export function hasBlockedFileProtocolImageInHtml(html: string | null | undefined): boolean {
  if (typeof html !== 'string' || html.length === 0) {
    return false
  }
  return FILE_URI_IMG_SRC_RE.test(html)
}

export function getNativeClipboardBlockedHtmlImageHint(
  clipboardData: DataTransfer | null | undefined,
): string | null {
  if (!clipboardData) {
    return null
  }
  const html = clipboardData.getData('text/html')
  if (!hasBlockedFileProtocolImageInHtml(html)) {
    return null
  }
  const files = clipboardData.files
  if (files && files.length > 0) {
    for (let i = 0; i < files.length; i += 1) {
      const file = files[i]
      const mimeType = normalizeWordClipboardImageMime(file?.type)
      if (
        file
        && ALLOWED_WORD_CLIPBOARD_IMAGE_MIMES.has(mimeType)
        && file.size > 0
        && file.size <= MAX_WORD_CLIPBOARD_IMAGE_BYTES
      ) {
        return null
      }
    }
  }
  return WORD_CLIPBOARD_FILE_URI_BLOCKED_HINT
}

export type WordRichPasteOutcome = 'inserted' | 'async-unconfirmed' | 'unhandled' | 'stale'

export interface WordRichPasteEventOptions {
  editor: WordClipboardEditorLike
  dom: EventTarget
  html: string | null
  text: string | null
  images: File[]
  isCurrent: () => boolean
  /** Max time to wait for an async paste handler (e.g. image decode) to mutate doc. */
  asyncSettleMs?: number
  asyncPollMs?: number
}

/**
 * Dispatches a synthetic `ClipboardEvent('paste')` into the Word editor surface.
 * When a paste handler prevents default without synchronously mutating the doc
 * (common for image-only paste), waits briefly for the async insertion to settle
 * before reporting `'async-unconfirmed'` so callers can show a paste hint rather
 * than silently falling through to an empty `readClipboardText()`.
 */
export async function dispatchWordRichPasteEvent(
  options: WordRichPasteEventOptions,
): Promise<WordRichPasteOutcome> {
  if (typeof DataTransfer === 'undefined' || typeof ClipboardEvent === 'undefined') {
    return 'unhandled'
  }

  const getDoc = () => options.editor.state?.doc ?? options.editor.view?.state?.doc
  const docBeforeRich = getDoc()

  const dataTransfer = new DataTransfer()
  if (options.html) dataTransfer.setData('text/html', options.html)
  if (options.text) dataTransfer.setData('text/plain', options.text)
  for (const image of options.images) {
    dataTransfer.items.add(image)
  }

  const pasteEvent = new ClipboardEvent('paste', {
    bubbles: true,
    cancelable: true,
    clipboardData: dataTransfer,
  })
  const notCanceled = options.dom.dispatchEvent(pasteEvent)
  const handled = !notCanceled || pasteEvent.defaultPrevented

  if (!handled) {
    return 'unhandled'
  }

  if (getDoc() !== docBeforeRich) {
    return 'inserted'
  }

  const maxWaitMs = options.asyncSettleMs ?? 250
  const pollMs = Math.max(1, options.asyncPollMs ?? 25)
  let elapsed = 0
  while (elapsed < maxWaitMs) {
    await new Promise<void>((resolve) => setTimeout(resolve, pollMs))
    elapsed += pollMs
    if (!options.isCurrent()) return 'stale'
    if (getDoc() !== docBeforeRich) return 'inserted'
  }

  return 'async-unconfirmed'
}

export interface WordClipboardItemLike {
  readonly types: readonly string[]
  getType(type: string): Promise<Blob>
}

export interface WordMenuPasteFallbackOptions {
  hint: string
  isCurrent: () => boolean
  getEditor: () => WordClipboardEditorLike | null
  armDirtyTracking: () => void
  focusEditor: (editor: WordClipboardEditorLike) => void
  onHint?: (message: string) => void
  readClipboardItems?: () => Promise<Iterable<WordClipboardItemLike>>
  readPlainText?: () => Promise<ClipboardTextReadResult>
  asyncSettleMs?: number
  asyncPollMs?: number
}

/**
 * Fallback for Word menu Paste when `document.execCommand('paste')` does not
 * modify the document. Prefers rich HTML/image paste via synthetic
 * `ClipboardEvent('paste')`, blocks plain-text double-write when a rich paste
 * listener claims the event (`'async-unconfirmed'`), and shares the atomic
 * `insertWordPlainText` path for plain-text fallback.
 */
export async function executeWordMenuPasteFallback(
  options: WordMenuPasteFallbackOptions,
): Promise<boolean> {
  const notifyHint = options.onHint ?? showPasteHint
  const readClipboardItems = options.readClipboardItems
    ?? (typeof navigator !== 'undefined' && typeof navigator.clipboard?.read === 'function'
      ? () => navigator.clipboard.read()
      : undefined)
  const readPlainText = options.readPlainText ?? readClipboardText

  let clipboardHadNonTextContent = false
  // Prefer rich HTML/image clipboard via synthetic ClipboardEvent('paste')
  // so ProseMirror/SuperDoc preserves formatting and inline images (#297).
  if (
    readClipboardItems
    && typeof DataTransfer !== 'undefined'
    && typeof ClipboardEvent !== 'undefined'
  ) {
    try {
      const items = await readClipboardItems()
      if (!options.isCurrent()) return false
      let html: string | null = null
      let text: string | null = null
      const images: File[] = []
      for (const item of items) {
        for (const type of item.types) {
          try {
            if (type === 'text/html') {
              const val = await (await item.getType(type)).text()
              if (val) html = html ? `${html}${val}` : val
            } else if (type === 'text/plain') {
              const val = await (await item.getType(type)).text()
              if (val) text = text ? `${text}${val}` : val
            } else if (type.startsWith('image/')) {
              const blob = await item.getType(type)
              const ext = type.slice('image/'.length).split(';')[0]?.replace(/[^a-z0-9+.-]/gi, '').toLowerCase() || 'png'
              images.push(new File([blob], `pasted-image-${images.length + 1}.${ext}`, { type }))
            }
          } catch {
            /* ignore individual unreadable MIME entries */
          }
        }
      }
      if (!options.isCurrent()) return false
      const { valid: validImages, rejectedReason } = validateWordClipboardImages(images)
      const hasBlockedFileUriImage = validImages.length === 0 && hasBlockedFileProtocolImageInHtml(html)
      if (rejectedReason !== null && validImages.length === 0 && !html && !text) {
        notifyHint(formatWordClipboardImageRejectionHint(rejectedReason))
        return false
      }
      clipboardHadNonTextContent = Boolean(html || validImages.length > 0)
      if (clipboardHadNonTextContent) {
        const currentEditor = options.getEditor()
        const dom = currentEditor?.view?.dom
        if (currentEditor && dom) {
          options.focusEditor(currentEditor)
          options.armDirtyTracking()
          const outcome = await dispatchWordRichPasteEvent({
            editor: currentEditor,
            dom,
            html,
            text,
            images: validImages,
            isCurrent: options.isCurrent,
            asyncSettleMs: options.asyncSettleMs,
            asyncPollMs: options.asyncPollMs,
          })
          if (outcome === 'stale' || !options.isCurrent()) {
            return false
          }
          if (outcome === 'inserted') {
            options.focusEditor(currentEditor)
            if (rejectedReason !== null) {
              notifyHint(formatWordClipboardImageRejectionHint(rejectedReason))
            } else if (hasBlockedFileUriImage) {
              notifyHint(WORD_CLIPBOARD_FILE_URI_BLOCKED_HINT)
            }
            return true
          }
          // When a rich paste listener called preventDefault() ('async-unconfirmed'),
          // never fall through to plain-text insertion even if text/plain is non-empty,
          // otherwise the late async rich insert will cause a double-write.
          if (outcome === 'async-unconfirmed' || !text) {
            if (rejectedReason !== null) {
              notifyHint(formatWordClipboardImageRejectionHint(rejectedReason))
            } else if (hasBlockedFileUriImage) {
              notifyHint(WORD_CLIPBOARD_FILE_URI_BLOCKED_HINT)
            } else {
              notifyHint(options.hint)
            }
            return false
          }
        }
      }
    } catch {
      /* Fall back to native desktop clipboard or plain-text read below. */
    }
  }

  // When navigator.clipboard.read() is unavailable or rejected (e.g. macOS
  // WKWebView native menu paste), try the controlled native desktop clipboard
  // reader so rich HTML and image paste still work.
  if (
    !options.readClipboardItems
    && !clipboardHadNonTextContent
    && typeof DataTransfer !== 'undefined'
    && typeof ClipboardEvent !== 'undefined'
  ) {
    const native = await readNativeClipboardPayload()
    if (!options.isCurrent()) return false
    if (native) {
      if (!native.hasAnyContent) {
        return false
      }
      const { valid: validImages, rejectedReason } = validateWordClipboardImages(native.images)
      const hasBlockedFileUriImage = validImages.length === 0 && hasBlockedFileProtocolImageInHtml(native.html)
      if (rejectedReason !== null && validImages.length === 0 && !native.html && !native.text) {
        notifyHint(formatWordClipboardImageRejectionHint(rejectedReason))
        return false
      }
      if (native.html || validImages.length > 0) {
        clipboardHadNonTextContent = true
        const currentEditor = options.getEditor()
        const dom = currentEditor?.view?.dom
        if (currentEditor && dom) {
          options.focusEditor(currentEditor)
          options.armDirtyTracking()
          const outcome = await dispatchWordRichPasteEvent({
            editor: currentEditor,
            dom,
            html: native.html,
            text: native.text,
            images: validImages,
            isCurrent: options.isCurrent,
            asyncSettleMs: options.asyncSettleMs,
            asyncPollMs: options.asyncPollMs,
          })
          if (outcome === 'stale' || !options.isCurrent()) {
            return false
          }
          if (outcome === 'inserted') {
            options.focusEditor(currentEditor)
            if (rejectedReason !== null) {
              notifyHint(formatWordClipboardImageRejectionHint(rejectedReason))
            } else if (hasBlockedFileUriImage) {
              notifyHint(WORD_CLIPBOARD_FILE_URI_BLOCKED_HINT)
            }
            return true
          }
          if (outcome === 'async-unconfirmed' || !native.text) {
            if (rejectedReason !== null) {
              notifyHint(formatWordClipboardImageRejectionHint(rejectedReason))
            } else if (hasBlockedFileUriImage) {
              notifyHint(WORD_CLIPBOARD_FILE_URI_BLOCKED_HINT)
            } else {
              notifyHint(options.hint)
            }
            return false
          }
        }
      }
      if (native.text) {
        const currentEditor = options.getEditor()
        if (!currentEditor) return false
        options.focusEditor(currentEditor)
        options.armDirtyTracking()
        const inserted = insertPlainTextWithAtomicFallback(currentEditor, native.text)
        options.focusEditor(currentEditor)
        return inserted
      }
    }
  }

  const read = await readPlainText()
  if (!options.isCurrent()) return false
  if (!read.ok) {
    notifyHint(options.hint)
    return false
  }
  if (!read.text) {
    if (clipboardHadNonTextContent) {
      notifyHint(options.hint)
    }
    return false
  }

  const currentEditor = options.getEditor()
  if (!currentEditor) return false
  options.focusEditor(currentEditor)
  options.armDirtyTracking()
  const inserted = insertPlainTextWithAtomicFallback(currentEditor, read.text)
  options.focusEditor(currentEditor)
  return inserted
}
