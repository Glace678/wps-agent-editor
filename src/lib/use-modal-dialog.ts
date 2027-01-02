import { useEffect, useRef, type RefObject } from 'react'
import { isNodeInsideOwnedPopover } from '../hooks/use-popover'
import { isImeComposing } from './ime'

// Reusable modal-dialog behavior (wps_05 #10): initial focus, Escape to close
// and simple Tab focus cycling, plus focus restoration on unmount. Pair with
// role="dialog" aria-modal="true" on the container.

export const OPEN_MODAL_DIALOG_SELECTOR = '[role="dialog"][aria-modal="true"]'
const RADIX_POPPER_SELECTOR = '[data-radix-popper-content-wrapper]'

function isNodeInsideOpenRadixPopper(node: EventTarget | Node | null): boolean {
  const element = node instanceof Element
    ? node
    : node instanceof Node
      ? node.parentElement
      : null
  if (!element) return false
  const wrapper = element.closest(RADIX_POPPER_SELECTOR)
  if (!wrapper || !wrapper.isConnected || wrapper.closest('[hidden], [inert]')) return false
  const statefulContent = Array.from(wrapper.children).find((child) => child.hasAttribute('data-state'))
  if (statefulContent?.getAttribute('data-state') === 'closed') {
    return false
  }
  return true
}

/** True when any modal dialog (`role="dialog" aria-modal="true"`) is mounted in the document. */
export function hasOpenModalDialog(): boolean {
  return Boolean(globalThis.document?.querySelector(OPEN_MODAL_DIALOG_SELECTOR))
}

const FOCUSABLE_SELECTOR = [
  'a[href]',
  'button:not([disabled])',
  'input:not([disabled]):not([type="hidden"])',
  'select:not([disabled])',
  'textarea:not([disabled])',
  '[tabindex]:not([tabindex="-1"])',
].join(',')

function isElementVisible(element: HTMLElement, container: HTMLElement): boolean {
  if (element === document.activeElement) return true
  const hiddenOrInert = element.closest('[hidden], [inert]')
  if (hiddenOrInert && container.contains(hiddenOrInert)) {
    return false
  }
  if (typeof element.checkVisibility === 'function') {
    return element.checkVisibility({ checkVisibilityCSS: true })
  }
  const getComputedStyleFn = typeof window !== 'undefined' ? window.getComputedStyle : undefined
  let node: HTMLElement | null = element
  while (node) {
    if (getComputedStyleFn) {
      const style = getComputedStyleFn(node)
      if (style.display === 'none' || style.visibility === 'hidden') {
        return false
      }
    }
    if (node === container) break
    node = node.parentElement
  }
  return true
}

function getFocusableElements(container: HTMLElement): HTMLElement[] {
  return Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).filter(
    (element) => isElementVisible(element, container),
  )
}

export interface ModalDialogOptions {
  /** Whether the modal is currently open. Defaults to true for conditionally-mounted dialogs. */
  open?: boolean
  onClose?: () => void
  closeOnEsc?: boolean
  /** 'first': focus the first control; 'container': focus the container itself */
  initialFocus?: 'first' | 'container'
  /** Optional predicate checked on close/unmount to decide whether to restore focus to the previously focused element. Defaults to true. */
  shouldRestoreFocus?: () => boolean
}

// Tracks currently open modal containers from bottom to top so nested modals
// only delegate Escape and Tab focus trapping to the top-most dialog.
const activeDialogStack: HTMLElement[] = []

function isTopMostDialog(container: HTMLElement): boolean {
  while (activeDialogStack.length > 0 && !activeDialogStack[activeDialogStack.length - 1]!.isConnected) {
    activeDialogStack.pop()
  }
  return activeDialogStack[activeDialogStack.length - 1] === container
}

export function useModalDialog<T extends HTMLElement>(
  options: ModalDialogOptions = {},
): RefObject<T> {
  const open = options.open ?? true
  const containerRef = useRef<T>(null)
  const onCloseRef = useRef(options.onClose)
  onCloseRef.current = options.onClose
  const closeOnEscRef = useRef(options.closeOnEsc !== false)
  closeOnEscRef.current = options.closeOnEsc !== false
  const initialFocusRef = useRef(options.initialFocus)
  initialFocusRef.current = options.initialFocus
  const shouldRestoreFocusRef = useRef(options.shouldRestoreFocus)
  shouldRestoreFocusRef.current = options.shouldRestoreFocus
  const previouslyFocusedRef = useRef<HTMLElement | null>(null)
  const wasOpenRef = useRef(false)

  // Capture the previously focused trigger during render (before commit) so
  // dialogs with `autoFocus` children do not overwrite `document.activeElement`
  // before `useEffect` runs.
  if (open && !wasOpenRef.current) {
    wasOpenRef.current = true
    previouslyFocusedRef.current = typeof document !== 'undefined'
      && document.activeElement instanceof HTMLElement
      ? document.activeElement
      : null
  } else if (!open && wasOpenRef.current) {
    wasOpenRef.current = false
    previouslyFocusedRef.current = null
  }

  useEffect(() => {
    if (!open) return
    const container = containerRef.current
    if (!container) return
    const previouslyFocused = previouslyFocusedRef.current
      ?? (typeof document !== 'undefined'
        && document.activeElement instanceof HTMLElement
        && !container.contains(document.activeElement)
        ? document.activeElement
        : null)

    const existingIndex = activeDialogStack.indexOf(container)
    if (existingIndex !== -1) {
      activeDialogStack.splice(existingIndex, 1)
    }
    activeDialogStack.push(container)

    if (!container.contains(document.activeElement)) {
      if (initialFocusRef.current === 'first') {
        const focusables = getFocusableElements(container)
        ;(focusables[0] ?? container).focus({ preventScroll: true })
      } else {
        container.focus({ preventScroll: true })
      }
    }

    const onKeyDown = (event: KeyboardEvent) => {
      if (!isTopMostDialog(container)) return
      if (event.defaultPrevented || isImeComposing(event)) return

      if (event.key === 'Escape') {
        // Let the shortcut recorder's own Escape handler cancel recording.
        if (event.target instanceof Element && event.target.closest('[data-shortcut-recorder]')) {
          return
        }
        // Let open Radix poppers (e.g. DropdownMenu.Portal) handle Escape first
        // instead of closing the underlying modal dialog.
        if (
          isNodeInsideOpenRadixPopper(event.target)
          || isNodeInsideOpenRadixPopper(document.activeElement)
        ) {
          return
        }
        if (!closeOnEscRef.current) return
        event.preventDefault()
        event.stopPropagation()
        onCloseRef.current?.()
        return
      }

      if (event.key !== 'Tab') return
      if (
        isNodeInsideOwnedPopover(container, document.activeElement)
        || isNodeInsideOpenRadixPopper(document.activeElement)
        || isNodeInsideOpenRadixPopper(event.target)
      ) {
        return
      }
      const focusables = getFocusableElements(container)
      if (focusables.length === 0) {
        event.preventDefault()
        container.focus({ preventScroll: true })
        return
      }
      const first = focusables[0]!
      const last = focusables[focusables.length - 1]!
      const inside = container.contains(document.activeElement)
      if (event.shiftKey) {
        if (!inside || document.activeElement === first) {
          event.preventDefault()
          last.focus()
        }
      } else if (!inside || document.activeElement === last) {
        event.preventDefault()
        first.focus()
      }
    }

    document.addEventListener('keydown', onKeyDown)
    return () => {
      document.removeEventListener('keydown', onKeyDown)
      const stackIndex = activeDialogStack.lastIndexOf(container)
      if (stackIndex !== -1) {
        activeDialogStack.splice(stackIndex, 1)
      }
      const restore = shouldRestoreFocusRef.current ? shouldRestoreFocusRef.current() : true
      if (restore && previouslyFocused?.isConnected) {
        previouslyFocused.focus({ preventScroll: true })
      }
      if (previouslyFocusedRef.current === previouslyFocused) {
        previouslyFocusedRef.current = null
      }
    }
  }, [open])

  return containerRef
}
