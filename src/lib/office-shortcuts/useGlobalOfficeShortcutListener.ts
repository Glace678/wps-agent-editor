import { useEffect } from 'react'
import { invokeDocumentZoomCommand, type DocumentZoomCommand } from '../../components/layout/modules/document-zoom-bridge'
import { isImeComposing } from '../ime'
import { resolveActionFromEvent } from './match'
import {
  getActiveShortcutContext,
  getChordOverrides,
  hasOfficeActionHandler,
  initChordOverridesFromStorage,
  invokeOfficeAction,
} from './registry'
import type { OfficeActionId } from './types'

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

const ZOOM_ACTIONS = new Set<OfficeActionId>(['zoomIn', 'zoomOut', 'zoomReset'])

function isZoomAction(actionId: OfficeActionId): actionId is DocumentZoomCommand {
  return ZOOM_ACTIONS.has(actionId)
}

function hasOpenModalDialog(target: EventTarget | null): boolean {
  if (target instanceof Element && target.closest('[role="dialog"][aria-modal="true"]')) {
    return true
  }
  return typeof document !== 'undefined' && Boolean(document.querySelector('[role="dialog"][aria-modal="true"]'))
}

function dispatchZoomAction(actionId: DocumentZoomCommand): boolean {
  if (hasOfficeActionHandler(actionId)) {
    return invokeOfficeAction(actionId, { source: 'keyboard' })
  }
  return invokeDocumentZoomCommand(actionId)
}

function isFormControlTag(target: HTMLElement): boolean {
  const tag = target.tagName
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT'
}

function isEditableElement(target: EventTarget | null): target is HTMLElement {
  if (!(target instanceof HTMLElement)) return false
  if (isFormControlTag(target)) {
    return true
  }
  return target.isContentEditable
}

function isWordEditorContentTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false
  if (isFormControlTag(target)) {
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

      const target = event.target
      if (target instanceof Element && target.closest('[data-shortcut-recorder]')) {
        return
      }
      if (target instanceof Element && target.closest('[data-testid="terminal-view"], .xterm')) {
        return
      }

      if (target instanceof Element && target.closest('[data-code-editor-root]')) {
        const resolved = resolveActionFromEvent(event, {
          context: getActiveShortcutContext(),
          chordOverrides: getChordOverrides(),
          filterByContext: true,
        })
        if (!resolved || !isZoomAction(resolved.actionId) || hasOpenModalDialog(target)) {
          return
        }
        if (dispatchZoomAction(resolved.actionId)) {
          event.preventDefault()
          event.stopPropagation()
        }
        return
      }

      const isPrimaryEditorSurface =
        Boolean(target instanceof Element && target.closest('[data-notepad-surface]'))
        || (getActiveShortcutContext() === 'word' && isWordEditorContentTarget(target))

      const resolved = resolveActionFromEvent(event, {
        context: getActiveShortcutContext(),
        chordOverrides: getChordOverrides(),
        filterByContext: true,
      })
      if (!resolved) {
        return
      }

      // Do not hijack native editing/formatting chords from non-editor inputs
      // (Agent Chat, FindBar, Search, Debug Console, dialogs, etc.).
      if (isEditableElement(target) && !isPrimaryEditorSurface && NATIVE_INPUT_ACTIONS.has(resolved.actionId)) {
        return
      }

      if (isZoomAction(resolved.actionId)) {
        if (hasOpenModalDialog(target)) {
          return
        }
        if (dispatchZoomAction(resolved.actionId)) {
          event.preventDefault()
          event.stopPropagation()
        }
        return
      }

      if (invokeOfficeAction(resolved.actionId, { source: 'keyboard' })) {
        event.preventDefault()
        event.stopPropagation()
      }
    }

    window.addEventListener('keydown', onKeyDown, true)
    return () => window.removeEventListener('keydown', onKeyDown, true)
  }, [enabled])
}
