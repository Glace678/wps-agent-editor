import { useEffect, useRef, type RefObject } from 'react'
import {
  WHEEL_ZOOM_GESTURE_IDLE_MS,
  accumulateWheelZoomDelta,
  consumeWheelZoomSteps,
  createWheelZoomGestureState,
  normalizeWheelZoomDelta,
  type WheelZoomGestureState,
} from '@/components/layout/modules/document-zoom-wheel'
import { isImeComposing } from '@/lib/ime'
import { hasOpenModalDialog } from '@/lib/use-modal-dialog'
import { isDigitKey, isEditableTarget } from '../pdf/pdf-viewer-utils'

const WHEEL_ZOOM_MIN_INTERVAL_MS = 32

/** True when any modal dialog is open, or keyboard focus is inside a terminal, Monaco editor, or external form control. */
export function isBlockedShortcutTarget(root: HTMLElement | null, target: EventTarget | null): boolean {
  if (hasOpenModalDialog()) return true
  if (!(target instanceof Element)) return false
  if (target.closest('[role="dialog"][aria-modal="true"], [data-testid="terminal-view"], .xterm, .monaco-editor')) {
    return true
  }
  if (root && root.contains(target)) return false
  if (target.closest('[role="listbox"][data-testid^="pdf-"]')) return false
  return isEditableTarget(target)
}

/** True when an unmodified key (Delete/Backspace/Escape) targets a foreign panel like File Manager or Agent sidebar. */
function isForeignInteractivePanel(root: HTMLElement | null, target: EventTarget | null): boolean {
  if (!root || !(target instanceof Element)) return false
  if (root.contains(target)) return false
  if (target === document.body || target === document.documentElement) return false
  return Boolean(target.closest('aside, [role="complementary"], [role="dialog"], [role="menu"], [role="menubar"]'))
}

/** True when focus is inside a PDF-internal sidebar or composite widget that handles its own Home/End/PageUp/PageDown keys. */
function isPdfLocalNavigationWidget(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) {
    return false
  }
  return Boolean(
    target.closest(
      '[role="listbox"], [role="tree"], [role="tablist"], [data-testid="pdf-navigation-sidebar"], [data-testid="pdf-annotation-sidebar"]',
    ),
  )
}

function hasOpenPdfToolbarPopup(): boolean {
  return typeof document !== 'undefined' && Boolean(document.querySelector('[data-pdf-toolbar-popup="true"]'))
}

function isPdfPageInput(target: EventTarget | null): boolean {
  return Boolean(target instanceof Element && target.closest('[data-testid="pdf-page-input"]'))
}

function isPdfAnnotationEditor(root: HTMLElement | null, target: EventTarget | null): boolean {
  return Boolean(
    root
    && target instanceof Element
    && root.contains(target)
    && target.closest('.pdf-annot-text[contenteditable="true"]'),
  )
}

interface EditKeys {
  rootRef: RefObject<HTMLDivElement>
  enabled: () => boolean
  historyEnabled?: () => boolean
  isFindOpen?: () => boolean
  hasSelection: () => boolean
  clearSelection: () => void
  removeSelectedAnnotation: () => void
  toggleBold: () => void
  toggleItalic: () => void
  toggleUnderline: () => void
  undoEdit: () => void
  redoEdit: () => void
}

export function usePdfEditShortcuts(actions: EditKeys) {
  const latest = useRef(actions)
  latest.current = actions
  useEffect(() => {
    function onKeyDown(event: KeyboardEvent) {
      if (event.defaultPrevented) return
      if (isImeComposing(event)) return
      const actions = latest.current
      const editEnabled = actions.enabled()
      const historyEnabled = actions.historyEnabled ? actions.historyEnabled() : editEnabled
      if (!editEnabled && !historyEnabled) return
      const root = actions.rootRef.current
      if (isBlockedShortcutTarget(root, event.target)) return
      const key = event.key.toLowerCase()
      const command = (event.ctrlKey || event.metaKey) && !event.altKey
      const format = editEnabled && command && !event.shiftKey && ['b', 'i', 'u'].includes(key)
      const history = historyEnabled && command && (key === 'z' || key === 'y')
      const editable = isEditableTarget(event.target)
      // Inside a live text input / contentEditable, let native text undo/redo handle Ctrl+Z/Y,
      // and only intercept Ctrl+B/I/U when typing inside a PDF annotation box (never page input).
      if (editable) {
        if (!format || !isPdfAnnotationEditor(root, event.target)) return
      }
      if (!command && isForeignInteractivePanel(root, event.target)) return
      if (editEnabled) {
        if (event.key === 'Escape' && !event.ctrlKey && !event.metaKey && !event.altKey) {
          if (hasOpenPdfToolbarPopup() || actions.isFindOpen?.()) return
          actions.clearSelection()
          return
        }
        if ((event.key === 'Delete' || event.key === 'Backspace') && actions.hasSelection()) {
          event.preventDefault()
          event.stopImmediatePropagation()
          actions.removeSelectedAnnotation()
          return
        }
      }
      if (!format && !history) return
      event.preventDefault()
      event.stopImmediatePropagation()
      switch (key) {
        case 'b': actions.toggleBold(); break
        case 'i': actions.toggleItalic(); break
        case 'u': actions.toggleUnderline(); break
        case 'y': actions.redoEdit(); break
        case 'z': if (event.shiftKey) actions.redoEdit(); else actions.undoEdit(); break
      }
    }
    window.addEventListener('keydown', onKeyDown, true)
    return () => window.removeEventListener('keydown', onKeyDown, true)
  }, [])
}

interface ViewKeys {
  rootRef: RefObject<HTMLDivElement>
  scrollRef?: RefObject<HTMLDivElement>
  setLayoutMode: (layout: 'single' | 'two') => void
  toggleFit: (fit: 'page' | 'width') => void
  rotateBy: (angle: 90 | 270) => void
  focusPageInput: () => void
  openFind?: () => void
  isFindOpen?: () => boolean
  closeFind?: () => void
  zoomInPdf: () => void
  zoomOutPdf: () => void
  zoomResetPdf?: () => void
}

export function usePdfViewShortcuts({
  rootRef,
  scrollRef,
  setLayoutMode,
  toggleFit,
  rotateBy,
  focusPageInput,
  openFind,
  isFindOpen,
  closeFind,
  zoomInPdf,
  zoomOutPdf,
}: ViewKeys) {
  const zoomActionsRef = useRef({ zoomInPdf, zoomOutPdf })
  zoomActionsRef.current = { zoomInPdf, zoomOutPdf }
  const wheelGestureRef = useRef<{
    state: WheelZoomGestureState
    pendingSteps: number
    lastCommittedSign: -1 | 0 | 1
    frame: number | null
    idleTimer: ReturnType<typeof setTimeout> | null
    lastFlushAt: number
  }>({
    state: createWheelZoomGestureState(),
    pendingSteps: 0,
    lastCommittedSign: 0,
    frame: null,
    idleTimer: null,
    lastFlushAt: Number.NEGATIVE_INFINITY,
  })

  useEffect(() => {
    const element = rootRef.current
    if (!element) return

    const flushWheelZoom = () => {
      const gesture = wheelGestureRef.current
      gesture.frame = null
      const steps = gesture.pendingSteps
      gesture.pendingSteps = 0
      if (steps !== 0) {
        gesture.lastCommittedSign = (steps < 0 ? -1 : 1) as -1 | 1
        gesture.lastFlushAt = performance.now()
        if (steps < 0) zoomActionsRef.current.zoomInPdf()
        else zoomActionsRef.current.zoomOutPdf()
      }
    }

    const scheduleWheelZoom = () => {
      const gesture = wheelGestureRef.current
      if (gesture.frame !== null) return
      gesture.frame = requestAnimationFrame(flushWheelZoom)
    }

    const onWheel = (event: WheelEvent) => {
      if (!(event.ctrlKey || event.metaKey) || event.deltaY === 0) return
      event.preventDefault()
      event.stopPropagation()

      const delta = normalizeWheelZoomDelta(event.deltaY, event.deltaMode)
      if (delta === 0) return

      const gesture = wheelGestureRef.current
      const prevDirection = gesture.state.direction
      gesture.state = accumulateWheelZoomDelta(gesture.state, delta)
      if (prevDirection !== 0 && gesture.state.direction !== prevDirection) {
        gesture.pendingSteps = 0
      }

      if (gesture.idleTimer !== null) clearTimeout(gesture.idleTimer)
      gesture.idleTimer = setTimeout(() => {
        gesture.state = createWheelZoomGestureState()
        gesture.pendingSteps = 0
        gesture.lastCommittedSign = 0
        gesture.idleTimer = null
      }, WHEEL_ZOOM_GESTURE_IDLE_MS)

      const { steps, remainder } = consumeWheelZoomSteps(gesture.state.accumulatedDelta)
      gesture.state = {
        accumulatedDelta: remainder,
        direction: remainder === 0 ? 0 : gesture.state.direction,
      }
      if (steps === 0) return

      const sign = (steps < 0 ? -1 : 1) as -1 | 1
      const now = performance.now()
      const withinCooldown = (now - gesture.lastFlushAt) < WHEEL_ZOOM_MIN_INTERVAL_MS
      const canFireLeading = gesture.frame === null && (
        !withinCooldown || (gesture.lastCommittedSign !== 0 && gesture.lastCommittedSign !== sign)
      )
      if (canFireLeading) {
        gesture.pendingSteps = 0
        gesture.lastCommittedSign = sign
        gesture.lastFlushAt = now
        if (steps < 0) zoomActionsRef.current.zoomInPdf()
        else zoomActionsRef.current.zoomOutPdf()
        return
      }

      gesture.pendingSteps += steps
      scheduleWheelZoom()
    }

    element.addEventListener('wheel', onWheel, { passive: false })
    return () => {
      element.removeEventListener('wheel', onWheel)
      const gesture = wheelGestureRef.current
      if (gesture.frame !== null) cancelAnimationFrame(gesture.frame)
      if (gesture.idleTimer !== null) clearTimeout(gesture.idleTimer)
      gesture.state = createWheelZoomGestureState()
      gesture.pendingSteps = 0
      gesture.lastCommittedSign = 0
      gesture.frame = null
      gesture.idleTimer = null
      gesture.lastFlushAt = Number.NEGATIVE_INFINITY
    }
  }, [rootRef])

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (isImeComposing(event)) return
      if (isBlockedShortcutTarget(rootRef.current, event.target)) return
      if (
        event.key === 'Escape'
        && !event.ctrlKey
        && !event.metaKey
        && !event.altKey
        && !hasOpenPdfToolbarPopup()
        && isFindOpen?.()
        && !isPdfPageInput(event.target)
        && !isPdfAnnotationEditor(rootRef.current, event.target)
        && !isForeignInteractivePanel(rootRef.current, event.target)
      ) {
        event.preventDefault()
        event.stopPropagation()
        event.stopImmediatePropagation()
        closeFind?.()
        return
      }

      const editable = isEditableTarget(event.target)

      if (!event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey) {
        if (editable || isForeignInteractivePanel(rootRef.current, event.target)) return
        if (isPdfLocalNavigationWidget(event.target)) {
          return
        }
        const scroller = scrollRef?.current
        if (!scroller) return
        if (event.key === 'PageDown' || event.key === 'PageUp') {
          event.preventDefault()
          const step = Math.round(scroller.clientHeight * 0.9)
          if (event.key === 'PageDown') {
            const maxScrollTop = Math.max(0, scroller.scrollHeight - scroller.clientHeight)
            scroller.scrollTop = scroller.scrollHeight > 0
              ? Math.min(maxScrollTop, scroller.scrollTop + step)
              : scroller.scrollTop + step
          } else {
            scroller.scrollTop = Math.max(0, scroller.scrollTop - step)
          }
        } else if (event.key === 'Home') {
          event.preventDefault()
          scroller.scrollTop = 0
        } else if (event.key === 'End') {
          event.preventDefault()
          scroller.scrollTop = scroller.scrollHeight
        }
        return
      }

      if (!(event.ctrlKey || event.metaKey)) return
      const isRotateKey = event.key.toLowerCase() === 'r' || event.code === 'KeyR'
      if (event.shiftKey && isRotateKey && !editable) {
        event.preventDefault()
        rotateBy(event.altKey ? 270 : 90)
        return
      }
      if (event.altKey) return
      if (event.shiftKey) {
        if (isDigitKey(event, 1) && !editable) {
          event.preventDefault()
          setLayoutMode('single')
        } else if (isDigitKey(event, 2) && !editable) {
          event.preventDefault()
          setLayoutMode('two')
        }
        return
      }
      if ((event.key.toLowerCase() === 'f' || event.code === 'KeyF') && openFind) {
        event.preventDefault()
        event.stopPropagation()
        openFind()
        return
      }
      if (isDigitKey(event, 1) && !editable) {
        event.preventDefault()
        toggleFit('page')
      } else if (isDigitKey(event, 2) && !editable) {
        event.preventDefault()
        toggleFit('width')
      } else if ((event.key.toLowerCase() === 'g' || event.code === 'KeyG') && !editable) {
        event.preventDefault()
        focusPageInput()
      }
    }
    window.addEventListener('keydown', onKeyDown, true)
    return () => window.removeEventListener('keydown', onKeyDown, true)
  }, [closeFind, focusPageInput, isFindOpen, openFind, rootRef, rotateBy, scrollRef, setLayoutMode, toggleFit])
}
