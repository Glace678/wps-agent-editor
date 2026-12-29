import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
} from 'react'
import { ensureImeCompositionTracking, isImeComposing } from '@/lib/ime'

export interface PopoverRect {
  left: number
  top: number
  right: number
  bottom: number
  width: number
  height: number
}

export interface PopoverPosition {
  left: number
  top: number
  width: number
  maxHeight?: number
}

export interface ComputePopoverPositionOptions {
  triggerRect: PopoverRect
  popoverHeight: number
  viewportWidth: number
  viewportHeight: number
  minWidth: number
  matchTriggerWidth?: boolean
  gap?: number
  padding?: number
}

interface UsePopoverOptions {
  /** Minimum popover width; it still grows to match the trigger when wider. */
  minWidth: number
  /**
   * When provided, opening is blocked whenever it returns true. Use this for
   * disabled triggers or empty option sets. Defaults to always allowed.
   */
  blocked?: () => boolean
  /**
   * Optional value that changes when the option set changes. Supplying it keeps
   * the open popover aligned as the content grows or shrinks.
   */
  contentKey?: number | string
  /** Called with the popover content on open; typically focuses a search box. */
  onContentReady?: () => void
}

interface PopoverKeyboardResult {
  /** Place on a focusable container that wraps the `[role="option"]` elements. */
  onKeyDown: (event: ReactKeyboardEvent<HTMLElement>) => void
  /** Place on a search input inside the popover to focus option 0 on ArrowDown (IME-guarded). */
  onSearchKeyDown: (event: ReactKeyboardEvent<HTMLElement>) => void
  /** Move keyboard focus to the option at the given index, wrapping around. */
  focusOption: (index: number) => void
}

const POPUP_GAP = 4
const VIEWPORT_PADDING = 12

interface ActivePopoverEntry {
  popoverRef: { current: HTMLElement | null }
  triggerRef: { current: HTMLElement | null }
}

const activePopoverRegistry = new Set<ActivePopoverEntry>()

/**
 * Returns true if `node` resides inside an open portalled popover whose trigger
 * element belongs to `container` (used by `useModalDialog` to let Tab traversal
 * inside an owned portalled popover proceed cleanly).
 */
export function isNodeInsideOwnedPopover(container: HTMLElement, node: Node | null): boolean {
  if (!node) return false
  for (const entry of activePopoverRegistry) {
    const popover = entry.popoverRef.current
    const trigger = entry.triggerRef.current
    if (!popover || !trigger) continue
    if (!popover.isConnected || !trigger.isConnected) continue
    if (popover.contains(node) && container.contains(trigger)) {
      return true
    }
  }
  return false
}

/**
 * Returns false when the trigger has collapsed to zero size or scrolled
 * completely outside the viewport so an open popover can dismiss cleanly.
 */
export function isTriggerVisibleInViewport(
  triggerRect: PopoverRect,
  viewportWidth: number,
  viewportHeight: number,
): boolean {
  if (triggerRect.width <= 0 || triggerRect.height <= 0) return false
  if (triggerRect.bottom <= 0 || triggerRect.top >= viewportHeight) return false
  if (triggerRect.right <= 0 || triggerRect.left >= viewportWidth) return false
  return true
}

/**
 * Pure viewport-clamping calculation for a portalled popover. Picks below or
 * above the trigger without overlapping it, and sets `maxHeight` only when
 * neither side can fit `popoverHeight` inside the viewport padding.
 */
export function computePopoverPosition({
  triggerRect,
  popoverHeight,
  viewportWidth,
  viewportHeight,
  minWidth,
  matchTriggerWidth = true,
  gap = POPUP_GAP,
  padding = VIEWPORT_PADDING,
}: ComputePopoverPositionOptions): PopoverPosition {
  const maxViewportWidth = Math.max(0, viewportWidth - padding * 2)
  const desiredWidth = matchTriggerWidth ? Math.max(triggerRect.width, minWidth) : minWidth
  const width = Math.min(desiredWidth, maxViewportWidth)
  const maxLeft = Math.max(padding, viewportWidth - width - padding)
  const left = Math.min(Math.max(padding, triggerRect.left), maxLeft)

  const belowTop = triggerRect.bottom + gap
  const availableBelow = Math.max(0, Math.floor(viewportHeight - padding - belowTop))
  const availableAbove = Math.max(0, Math.floor(triggerRect.top - gap - padding))

  if (popoverHeight <= availableBelow) {
    return { left, top: belowTop, width }
  }
  if (popoverHeight <= availableAbove) {
    return { left, top: triggerRect.top - gap - popoverHeight, width }
  }

  if (availableBelow >= availableAbove) {
    return { left, top: belowTop, width, maxHeight: availableBelow }
  }
  return {
    left,
    top: Math.max(padding, triggerRect.top - gap - availableAbove),
    width,
    maxHeight: availableAbove,
  }
}

/**
 * Shared mechanics for a button-triggered, portalled popover: viewport-clamped
 * positioning (flipping above the trigger when space is tight), outside-click,
 * Escape and focus-leak dismissal, scroll/resize repositioning, and roving
 * keyboard focus across `[role="option"]` children.
 *
 * The hook owns only the interaction mechanics. Each consumer keeps its own
 * trigger styling, search filtering, rendered content and accessibility text.
 */
export function usePopover({
  minWidth,
  blocked,
  contentKey,
  onContentReady,
}: UsePopoverOptions) {
  const triggerRef = useRef<HTMLElement | null>(null)
  const popoverRef = useRef<HTMLElement | null>(null)
  const initialFocusRef = useRef<HTMLElement | null>(null)
  const optionsRef = useRef<HTMLElement | null>(null)
  const repositionFrameRef = useRef<number | null>(null)
  const restoreFocusFrameRef = useRef<number | null>(null)
  const wasClampedRef = useRef(false)
  const onContentReadyRef = useRef(onContentReady)
  onContentReadyRef.current = onContentReady
  const [open, setOpen] = useState(false)
  const [position, setPosition] = useState<PopoverPosition | null>(null)

  const cancelPendingReposition = useCallback(() => {
    if (repositionFrameRef.current !== null) {
      cancelAnimationFrame(repositionFrameRef.current)
      repositionFrameRef.current = null
    }
  }, [])

  const cancelPendingFocusRestore = useCallback(() => {
    if (restoreFocusFrameRef.current !== null) {
      cancelAnimationFrame(restoreFocusFrameRef.current)
      restoreFocusFrameRef.current = null
    }
  }, [])

  const close = useCallback((restoreFocus = false) => {
    cancelPendingReposition()
    cancelPendingFocusRestore()
    wasClampedRef.current = false
    setOpen(false)
    setPosition(null)
    if (restoreFocus) {
      restoreFocusFrameRef.current = requestAnimationFrame(() => {
        restoreFocusFrameRef.current = null
        const active = document.activeElement
        if (
          active
          && active !== document.body
          && active !== document.documentElement
          && !popoverRef.current?.contains(active)
          && !triggerRef.current?.contains(active)
        ) {
          return
        }
        triggerRef.current?.focus({ preventScroll: true })
      })
    }
  }, [cancelPendingFocusRestore, cancelPendingReposition])

  const repositionRef = useRef<() => void>(() => undefined)

  const reposition = useCallback(() => {
    const trigger = triggerRef.current
    const popover = popoverRef.current
    if (!trigger || !popover) return
    const triggerRect = trigger.getBoundingClientRect()
    if (!isTriggerVisibleInViewport(triggerRect, window.innerWidth, window.innerHeight)) {
      close()
      return
    }
    const rectHeight = popover.getBoundingClientRect().height
    const innerOverflow = optionsRef.current
      ? Math.max(0, optionsRef.current.scrollHeight - optionsRef.current.clientHeight)
      : 0
    const popoverHeight = Math.max(rectHeight, popover.scrollHeight, rectHeight + innerOverflow)
    const next = computePopoverPosition({
      triggerRect,
      popoverHeight,
      viewportWidth: window.innerWidth,
      viewportHeight: window.innerHeight,
      minWidth,
    })
    const wasClamped = wasClampedRef.current
    const isClamped = next.maxHeight !== undefined
    wasClampedRef.current = isClamped
    setPosition((prev) => {
      if (
        prev
        && prev.left === next.left
        && prev.top === next.top
        && prev.width === next.width
        && prev.maxHeight === next.maxHeight
      ) {
        return prev
      }
      return next
    })
    if (wasClamped && !isClamped && repositionFrameRef.current === null) {
      repositionFrameRef.current = requestAnimationFrame(() => {
        repositionFrameRef.current = null
        repositionRef.current()
      })
    }
  }, [close, minWidth])

  repositionRef.current = reposition

  const scheduleReposition = useCallback(() => {
    if (repositionFrameRef.current !== null) return
    repositionFrameRef.current = requestAnimationFrame(() => {
      repositionFrameRef.current = null
      reposition()
    })
  }, [reposition])

  const show = useCallback(() => {
    if (blocked?.()) return
    cancelPendingFocusRestore()
    wasClampedRef.current = false
    setPosition(null)
    setOpen(true)
  }, [blocked, cancelPendingFocusRestore])

  useEffect(() => () => {
    cancelPendingReposition()
    cancelPendingFocusRestore()
  }, [cancelPendingFocusRestore, cancelPendingReposition])

  const focusOption = useCallback((index: number) => {
    const options = [
      ...(optionsRef.current?.querySelectorAll<HTMLElement>('[role="option"]') ?? []),
    ]
    if (options.length === 0) return
    options[(index + options.length) % options.length].focus()
  }, [])

  useLayoutEffect(() => {
    if (!open) return
    const entry: ActivePopoverEntry = { popoverRef, triggerRef }
    activePopoverRegistry.add(entry)
    return () => {
      activePopoverRegistry.delete(entry)
    }
  }, [open])

  useLayoutEffect(() => {
    if (!open) return
    reposition()
    const frame = requestAnimationFrame(() => {
      reposition()
    })
    return () => cancelAnimationFrame(frame)
    // contentKey intentionally re-runs repositioning so the open popover tracks
    // changes to its option set without stealing keyboard focus.
  }, [open, reposition, contentKey])

  useLayoutEffect(() => {
    if (!open) return
    const frame = requestAnimationFrame(() => {
      if (onContentReadyRef.current) onContentReadyRef.current()
      else initialFocusRef.current?.focus()
    })
    return () => cancelAnimationFrame(frame)
  }, [open])

  useEffect(() => {
    if (!open) return
    ensureImeCompositionTracking(document)
    const isInside = (target: EventTarget | null) => target instanceof Node
      && (popoverRef.current?.contains(target) || triggerRef.current?.contains(target))

    const handlePointerDown = (event: PointerEvent) => {
      if (!isInside(event.target)) close()
    }
    const handleKeyDown = (event: KeyboardEvent) => {
      if (isImeComposing(event)) return
      if (event.key === 'Escape') {
        event.preventDefault()
        close(true)
      }
    }
    const handleFocusIn = (event: FocusEvent) => {
      if (!isInside(event.target)) close()
    }
    const handleScroll = (event: Event) => {
      if (event.target instanceof Node && popoverRef.current?.contains(event.target)) return
      scheduleReposition()
    }

    document.addEventListener('pointerdown', handlePointerDown, true)
    document.addEventListener('keydown', handleKeyDown, true)
    document.addEventListener('focusin', handleFocusIn, true)
    window.addEventListener('resize', scheduleReposition)
    window.addEventListener('scroll', handleScroll, true)
    return () => {
      cancelPendingReposition()
      document.removeEventListener('pointerdown', handlePointerDown, true)
      document.removeEventListener('keydown', handleKeyDown, true)
      document.removeEventListener('focusin', handleFocusIn, true)
      window.removeEventListener('resize', scheduleReposition)
      window.removeEventListener('scroll', handleScroll, true)
    }
  }, [cancelPendingReposition, close, open, scheduleReposition])

  const onKeyDown = useCallback((event: ReactKeyboardEvent<HTMLElement>) => {
    if (isImeComposing(event)) return
    const options = [
      ...(optionsRef.current?.querySelectorAll<HTMLElement>('[role="option"]') ?? []),
    ]
    const currentIndex = options.indexOf(document.activeElement as HTMLElement)
    if (event.key === 'ArrowDown') {
      event.preventDefault()
      focusOption(currentIndex + 1)
    } else if (event.key === 'ArrowUp') {
      event.preventDefault()
      if (currentIndex <= 0) initialFocusRef.current?.focus()
      else focusOption(currentIndex - 1)
    } else if (event.key === 'Home') {
      event.preventDefault()
      focusOption(0)
    } else if (event.key === 'End') {
      event.preventDefault()
      focusOption(options.length - 1)
    }
  }, [focusOption])

  const onSearchKeyDown = useCallback((event: ReactKeyboardEvent<HTMLElement>) => {
    if (isImeComposing(event)) return
    if (event.key === 'ArrowDown') {
      event.preventDefault()
      focusOption(0)
    }
  }, [focusOption])

  const keyboard: PopoverKeyboardResult = { onKeyDown, onSearchKeyDown, focusOption }

  return {
    open,
    position,
    triggerRef,
    popoverRef,
    initialFocusRef,
    optionsRef,
    keyboard,
    show,
    close,
  }
}
