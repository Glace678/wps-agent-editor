import { useEffect } from 'react'
import { isImeComposing } from '../ime'
import { resolveActionFromEvent } from './match'
import {
  dispatchOfficeShortcut,
  getActiveShortcutContext,
  getChordOverrides,
  initChordOverridesFromStorage,
  invokeOfficeAction,
} from './registry'
import type { OfficeActionId } from './types'

const ACTIVE_MODAL_DIALOG_SELECTOR =
  '[role="dialog"][aria-modal="true"]:not([hidden]):not([inert])'

/**
 * Returns true when an active, non-hidden, non-inert modal dialog is mounted
 * in the document. Modeless dialogs (`aria-modal="false"` or omitted) and
 * dialogs hidden via `[hidden]` / `[inert]` (directly or on an ancestor) are
 * ignored.
 */
export function hasActiveModalDialog(): boolean {
  if (typeof document === 'undefined') return false
  const match = document.querySelector(ACTIVE_MODAL_DIALOG_SELECTOR)
  if (!match) return false
  if (!match.closest('[hidden], [inert]')) return true
  const dialogs = document.querySelectorAll(ACTIVE_MODAL_DIALOG_SELECTOR)
  for (const dialog of dialogs) {
    if (!dialog.closest('[hidden], [inert]')) {
      return true
    }
  }
  return false
}

let storageInitialized = false
let globalBypassDepth = 0

/**
 * Temporarily bypass the window-level Office shortcut listener while an editor
 * dispatches an internal synthetic key event to its own engine (e.g. SuperDoc's
 * Find & Replace container shortcut).
 */
export function runWithoutGlobalOfficeShortcuts<T>(fn: () => T): T {
  globalBypassDepth += 1
  try {
    return fn()
  } finally {
    globalBypassDepth -= 1
  }
}

/**
 * Editing/formatting actions that must belong to the focused native input,
 * textarea, or contentEditable outside the document editor surface (e.g.
 * Agent Chat, FindBar, File Search, Debug Console, modal dialogs).
 */
const NATIVE_INPUT_ACTIONS = new Set<OfficeActionId>([
  'undo',
  'redo',
  'cut',
  'copy',
  'paste',
  'pasteTextOnly',
  'delete',
  'selectAll',
  'bold',
  'italic',
  'underline',
  'strikethrough',
  'hyperlink',
  'clearFormat',
  'alignLeft',
  'alignCenter',
  'alignRight',
  'alignJustify',
  'increaseFont',
  'decreaseFont',
  'timeDate',
])

function isEditableElement(target: EventTarget | null): target is HTMLElement {
  if (!(target instanceof HTMLElement)) return false
  if (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement || target instanceof HTMLSelectElement) {
    return true
  }
  return target.isContentEditable
}

function isWordEditorContentTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false
  if (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement || target instanceof HTMLSelectElement) {
    return false
  }
  return Boolean(target.closest('.ProseMirror'))
}

/**
 * Window-level listener that routes key events through the shared Office
 * catalog + active handler registry (Word / Excel / text).
 */
export function useGlobalOfficeShortcutListener(enabled = true): void {
  useEffect(() => {
    if (!storageInitialized) {
      initChordOverridesFromStorage()
      storageInitialized = true
    }
  }, [])

  useEffect(() => {
    if (!enabled) return

    const onKeyDown = (event: KeyboardEvent) => {
      if (globalBypassDepth > 0) {
        return
      }

      // Never touch keys while an IME composition is active (or inside the
      // Safari/WKWebView post-compositionend grace window): otherwise chord
      // matching would hijack IME interactions such as Ctrl+Space or Enter.
      if (isImeComposing(event)) {
        return
      }

      // Ignore pure modifier presses
      if (event.key === 'Control' || event.key === 'Shift' || event.key === 'Alt' || event.key === 'Meta') {
        return
      }

      // Never route global Office shortcuts into the background document while
      // an active modal dialog is open.
      if (hasActiveModalDialog()) {
        return
      }

      const target = event.target
      if (target instanceof Element && target.closest('[data-shortcut-recorder]')) {
        return
      }
      if (target instanceof Element && target.closest('[data-code-editor-root]')) {
        return
      }
      if (target instanceof Element && target.closest('[data-testid="terminal-view"], .xterm')) {
        return
      }

      const isPrimaryEditorSurface =
        Boolean(target instanceof Element && target.closest('[data-notepad-surface]'))
        || (getActiveShortcutContext() === 'word' && isWordEditorContentTarget(target))

      // Do not hijack native editing/formatting chords from non-editor inputs
      // (Agent Chat, FindBar, Search, Debug Console, dialogs, etc.).
      if (isEditableElement(target) && !isPrimaryEditorSurface) {
        const resolved = resolveActionFromEvent(event, {
          context: getActiveShortcutContext(),
          chordOverrides: getChordOverrides(),
          filterByContext: true,
        })
        if (!resolved || NATIVE_INPUT_ACTIONS.has(resolved.actionId)) {
          return
        }
        if (invokeOfficeAction(resolved.actionId, { source: 'keyboard' })) {
          event.preventDefault()
          event.stopPropagation()
        }
        return
      }

      const result = dispatchOfficeShortcut(event)
      if (result.handled) {
        event.preventDefault()
        event.stopPropagation()
      }
    }

    window.addEventListener('keydown', onKeyDown, true)
    return () => window.removeEventListener('keydown', onKeyDown, true)
  }, [enabled])
}
