/**
 * SuperDoc's font-size field only applies a typed value on Enter/Tab. Clicking
 * straight back into the document (the common "type 100 and click away" flow)
 * silently drops the edit: the field snaps back to the applied size on the
 * next selection update. Re-run SuperDoc's own submit path when the field
 * loses focus with a changed, valid size so click-away applies too.
 */
import { ensureImeCompositionTracking, isImeComposing } from '@/lib/ime'
import { parseChineseOrNumericFontSize, resolveChineseFontSizePt } from './utils/chinese-font-sizes'

const SIZE_INPUT_CLASS = 'button-text-input--font-size'
const MIN_SIZE = 1
const MAX_SIZE = 1638

function isFontSizeInput(target: EventTarget | null): target is HTMLInputElement {
  return target instanceof HTMLInputElement && target.classList.contains(SIZE_INPUT_CLASS)
}

function setInputValue(input: HTMLInputElement, next: string): void {
  if (input.value === next) return
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set
  setter?.call(input, next)
  input.dispatchEvent(new Event('input', { bubbles: true }))
}

function setInputNumericValue(input: HTMLInputElement, pt: number): void {
  setInputValue(input, String(pt))
}

let installed = false

export function installWordFontSizeApplyOnBlur(): () => void {
  if (typeof document === 'undefined') return () => {}
  // Idempotent: repeated install calls must not stack duplicate listeners.
  if (installed) return () => {}
  installed = true
  ensureImeCompositionTracking(document)

  let valueAtFocus: string | null = null
  // When SuperDoc itself handles Enter/Tab, focus still moves and our blur
  // fallback would fire a *second* submit. Remember a keyboard submit happened.
  let keyboardSubmitted = false
  // Re-entrancy guard so our own synthetic Enter dispatched during blur is not
  // intercepted by capture-phase onKeyDown and mistaken for a user Enter.
  let dispatchingSyntheticEnter = false

  const onFocusIn = (event: FocusEvent) => {
    if (!isFontSizeInput(event.target)) return
    valueAtFocus = event.target.value
    keyboardSubmitted = false
  }

  const onKeyDown = (event: KeyboardEvent) => {
    if (dispatchingSyntheticEnter) return
    if (!isFontSizeInput(event.target)) return
    if (isImeComposing(event)) return
    if (event.key === 'Escape') {
      if (valueAtFocus !== null) setInputValue(event.target, valueAtFocus)
      return
    }
    if (event.key === 'Enter' || event.key === 'Tab') {
      const chinesePt = resolveChineseFontSizePt(event.target.value)
      if (chinesePt !== null) setInputNumericValue(event.target, chinesePt)
      keyboardSubmitted = true
    }
  }

  const onFocusOut = (event: FocusEvent) => {
    const input = event.target
    if (!isFontSizeInput(input)) return
    const startValue = valueAtFocus
    valueAtFocus = null
    if (keyboardSubmitted) {
      keyboardSubmitted = false
      return
    }
    if (startValue === null) return

    const raw = input.value.trim()
    if (raw === startValue.trim()) return
    const size = parseChineseOrNumericFontSize(raw, MIN_SIZE, MAX_SIZE)
    if (size === null) return
    setInputNumericValue(input, size)

    dispatchingSyntheticEnter = true
    try {
      input.dispatchEvent(new KeyboardEvent('keydown', {
        key: 'Enter',
        code: 'Enter',
        bubbles: true,
        cancelable: true,
        view: window,
      }))
    } finally {
      dispatchingSyntheticEnter = false
      keyboardSubmitted = false
    }
  }

  document.addEventListener('focusin', onFocusIn, true)
  document.addEventListener('focusout', onFocusOut, true)
  document.addEventListener('keydown', onKeyDown, true)
  return () => {
    installed = false
    valueAtFocus = null
    keyboardSubmitted = false
    dispatchingSyntheticEnter = false
    document.removeEventListener('focusin', onFocusIn, true)
    document.removeEventListener('focusout', onFocusOut, true)
    document.removeEventListener('keydown', onKeyDown, true)
  }
}
