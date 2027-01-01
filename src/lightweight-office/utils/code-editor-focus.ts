import { isEditable } from '@/lib/clipboard-paste'

const CODE_EDITOR_AUXILIARY_INPUT_SELECTOR =
  '[data-testid="code-inline-chat"], .find-widget, .rename-box, .zone-widget, .monaco-inputbox'

function isMonacoCodeBodyInput(element: Element): boolean {
  return (
    element.matches('textarea.inputarea')
    && Boolean(element.closest('.monaco-editor'))
    && !element.closest(CODE_EDITOR_AUXILIARY_INPUT_SELECTOR)
  )
}

export function isExternalCodeEditableFocused(
  doc: Document | null = typeof document !== 'undefined' ? document : null,
): boolean {
  const active = doc?.activeElement
  if (!active || typeof Element === 'undefined' || !(active instanceof Element) || !isEditable(active)) {
    return false
  }
  return !isMonacoCodeBodyInput(active)
}
