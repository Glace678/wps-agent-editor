import { isImeComposing } from '@/lib/ime'
import { isMacPlatform, primaryModifierMatches } from '@/lib/office-shortcuts/match'
import { getActiveExcelCellEditor } from './excel-cell-editor'

/**
 * Toolbar commands corresponding to the 10 shortcuts advertised in
 * `excel-toolbar-shortcuts.ts` that Fortune Sheet core does not bind natively.
 */
export type ExcelShortcutCommand =
  | 'italic'
  | 'underline'
  | 'strike-through'
  | 'currency-format'
  | 'percentage-format'
  | 'border-all'
  | 'link'
  | 'comment'
  | 'filter'
  | 'formula-sum'

export interface ExcelShortcutKeyEventLike {
  key: string
  code?: string
  ctrlKey: boolean
  metaKey: boolean
  shiftKey: boolean
  altKey: boolean
  isComposing?: boolean
  keyCode?: number
  defaultPrevented?: boolean
  target?: EventTarget | null
}

const EXCLUDED_TARGET_SELECTOR = [
  'input',
  'textarea',
  'select',
  '.fortune-modal-container',
  '#fortune-search-replace',
  '.fortune-link-modify-modal',
  '.fortune-comment-box',
  '[id^="comment-editor-"]',
  '.fortune-filter-context-menu',
  '.fortune-fx-input',
].join(', ')

/**
 * Resolve one of the 10 advertised Excel toolbar shortcuts from a keydown event.
 * Returns `null` when the chord is not one of the advertised Excel toolbar commands.
 */
export function resolveExcelShortcutCommand(
  event: ExcelShortcutKeyEventLike,
  isMac: boolean = isMacPlatform(),
): ExcelShortcutCommand | null {
  const noPrimaryOrForeign = primaryModifierMatches(event, false, isMac)
  const primary = primaryModifierMatches(event, true, isMac)
  const shift = Boolean(event.shiftKey)
  const alt = Boolean(event.altKey)
  const key = event.key || ''
  const keyLower = key.toLowerCase()
  const code = event.code || ''

  // Shift+F2 -> Insert / edit comment
  if (noPrimaryOrForeign && !alt && shift && (key === 'F2' || code === 'F2')) {
    return 'comment'
  }

  // Alt+= -> AutoSum
  if (noPrimaryOrForeign && alt && !shift && (code === 'Equal' || key === '=')) {
    return 'formula-sum'
  }

  if (!primary || alt) return null

  if (shift) {
    // Ctrl+Shift+$ (Shift+4) -> Currency format
    if (key === '$' || code === 'Digit4') return 'currency-format'
    // Ctrl+Shift+% (Shift+5) -> Percentage format
    if (key === '%' || code === 'Digit5') return 'percentage-format'
    // Ctrl+Shift+& (Shift+7) -> All borders
    if (key === '&' || code === 'Digit7') return 'border-all'
    // Ctrl+Shift+L -> Toggle filter
    if (keyLower === 'l' || code === 'KeyL') return 'filter'
    return null
  }

  // Ctrl+I -> Italic
  if (keyLower === 'i' || code === 'KeyI') return 'italic'
  // Ctrl+U -> Underline
  if (keyLower === 'u' || code === 'KeyU') return 'underline'
  // Ctrl+5 -> Strikethrough
  if (key === '5' || code === 'Digit5') return 'strike-through'
  // Ctrl+K -> Insert link
  if (keyLower === 'k' || code === 'KeyK') return 'link'

  return null
}

/**
 * Guard against firing Excel toolbar shortcuts outside the editor shell,
 * during IME composition, inside dialogs/inputs, or while editing a cell/formula.
 */
export function shouldIgnoreExcelShortcutEvent(
  shell: HTMLElement,
  event: ExcelShortcutKeyEventLike,
  isEditingCell?: boolean,
): boolean {
  if (event.defaultPrevented) return true
  if (isImeComposing(event)) return true

  const target = event.target
  if (!(target instanceof Node) || !shell.contains(target)) return true

  const element = target instanceof Element ? target : target.parentElement
  if (element?.closest(EXCLUDED_TARGET_SELECTOR)) return true

  if (isEditingCell) return true
  if (getActiveExcelCellEditor(shell) !== null) return true

  return false
}
