import { hasActiveNativeFileDialog } from '../platform/desktop'
import { isDocumentImeComposing } from './ime'
import { hasActiveModalDialog } from './office-shortcuts/useGlobalOfficeShortcutListener'

export const APP_MENU_NEW_AGENT_EVENT = 'app-menu:new-agent'
export const APP_MENU_RUN_MULTI_AGENT_EVENT = 'app-menu:run-multi-agent'

/**
 * Returns `true` when focus currently resides inside a shortcut recorder input
 * (`[data-shortcut-recorder]`).
 */
export function isShortcutRecorderFocused(
  doc: Document | null | undefined = typeof document !== 'undefined' ? document : null,
): boolean {
  const active = doc?.activeElement
  if (!active || typeof (active as Element).closest !== 'function') {
    return false
  }
  return Boolean((active as Element).closest('[data-shortcut-recorder]'))
}

/**
 * Unified frontend guard for non-lifecycle native `menu:*` actions (document,
 * edit, view, and agent menu commands). Lifecycle close/quit events use their
 * own dedicated `useNativeCloseGuard` path and are unaffected.
 */
export function shouldIgnoreNativeMenuAction(): boolean {
  if (hasActiveModalDialog()) {
    return true
  }
  if (hasActiveNativeFileDialog()) {
    return true
  }
  if (isShortcutRecorderFocused()) {
    return true
  }
  if (isDocumentImeComposing()) {
    return true
  }
  return false
}
