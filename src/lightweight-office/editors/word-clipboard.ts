// Word editor clipboard safety helpers:
// - Await clipboard write before deleting selection on menu Cut
// - Build a single atomic ProseMirror transaction for multi-line plain-text paste
// - Handle image-only and async synthetic paste events without silent drops

import { showPasteHint } from '@/lib/clipboard-paste'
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
  const hasRichSlicePath =
    typeof (state.tr as { replaceSelection?: unknown }).replaceSelection === 'function'
    || typeof activeEditor.commands?.insertContent === 'function'
  // Prefer #385's single open paragraph Slice(Fragment, 1, 1) transaction; fall
  // back to the legacy split() transaction builder for minimal mock editors.
  if (
    (hasRichSlicePath || typeof state.tr.split !== 'function' || !/\r|\n/.test(rawText))
    && insertWordPlainText(activeEditor as WordPlainTextPasteEditor, rawText)
  ) {
    return true
  }
  const tr = buildAtomicPlainTextTransaction(state, rawText)
  if (!tr) return false
  view.dispatch(tr)
  return true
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
