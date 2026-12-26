import { useEffect, useRef, type RefObject } from 'react'
import { consumeWheelZoomSteps, normalizeWheelZoomDelta } from '@/components/layout/modules/document-zoom-wheel'
import { isDigitKey, isEditableTarget, isZoomInKey, isZoomOutKey, isZoomResetKey } from '../pdf/pdf-viewer-utils'

const WHEEL_GESTURE_IDLE_MS = 160
const WHEEL_ZOOM_MIN_INTERVAL_MS = 32

/** True when keyboard focus is inside a modal dialog, terminal, Monaco editor, or external form control. */
function isBlockedShortcutTarget(root: HTMLElement | null, target: EventTarget | null): boolean {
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
      const actions = latest.current
      if (!actions.enabled()) return
      const root = actions.rootRef.current
      if (isBlockedShortcutTarget(root, event.target)) return
      const key = event.key.toLowerCase()
      const command = (event.ctrlKey || event.metaKey) && !event.altKey
      const format = command && !event.shiftKey && ['b', 'i', 'u'].includes(key)
      const history = command && (key === 'z' || key === 'y')
      const editable = isEditableTarget(event.target)
      // Inside a live text input / contentEditable, let native text undo/redo handle Ctrl+Z/Y,
      // and only intercept Ctrl+B/I/U when typing inside a PDF annotation box (never page input).
      if (editable) {
        if (!format || !isPdfAnnotationEditor(root, event.target)) return
      }
      if (!command && isForeignInteractivePanel(root, event.target)) return
      if (event.key === 'Escape') { actions.clearSelection(); return }
      if ((event.key === 'Delete' || event.key === 'Backspace') && actions.hasSelection()) {
        event.preventDefault()
        actions.removeSelectedAnnotation()
        return
      }
      if (!format && !history) return
      event.preventDefault()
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
  scrollRef: RefObject<HTMLDivElement>
  setLayoutMode: (layout: 'single' | 'two') => void
  toggleFit: (fit: 'page' | 'width') => void
  rotateBy: (angle: 90 | 270) => void
  focusPageInput: () => void
  zoomInPdf: () => void
  zoomOutPdf: () => void
  zoomResetPdf: () => void
}

export function usePdfViewShortcuts({ rootRef, scrollRef, setLayoutMode, toggleFit, rotateBy, focusPageInput, zoomInPdf, zoomOutPdf, zoomResetPdf }: ViewKeys) {
  const zoomActionsRef = useRef({ zoomInPdf, zoomOutPdf })
  zoomActionsRef.current = { zoomInPdf, zoomOutPdf }
  const wheelGestureRef = useRef<{
    accumulatedDelta: number
    direction: -1 | 0 | 1
    frame: number | null
    flushTimer: ReturnType<typeof setTimeout> | null
    idleTimer: ReturnType<typeof setTimeout> | null
    lastFlushAt: number
  }>({
    accumulatedDelta: 0,
    direction: 0,
    frame: null,
    flushTimer: null,
    idleTimer: null,
    lastFlushAt: Number.NEGATIVE_INFINITY,
  })

  useEffect(() => {
    const element = rootRef.current
    if (!element) return

    const flushWheelZoom = () => {
      const gesture = wheelGestureRef.current
      gesture.frame = null
      gesture.lastFlushAt = performance.now()
      const { steps, remainder } = consumeWheelZoomSteps(gesture.accumulatedDelta)
      gesture.accumulatedDelta = remainder
      if (steps < 0) {
        for (let i = 0; i < -steps; i += 1) zoomActionsRef.current.zoomInPdf()
      } else if (steps > 0) {
        for (let i = 0; i < steps; i += 1) zoomActionsRef.current.zoomOutPdf()
      }
    }

    const scheduleWheelZoom = () => {
      const gesture = wheelGestureRef.current
      if (gesture.frame !== null || gesture.flushTimer !== null) return
      const wait = WHEEL_ZOOM_MIN_INTERVAL_MS - (performance.now() - gesture.lastFlushAt)
      const queueFrame = () => {
        gesture.flushTimer = null
        gesture.frame = requestAnimationFrame(flushWheelZoom)
      }
      if (wait > 0) gesture.flushTimer = setTimeout(queueFrame, wait)
      else queueFrame()
    }

    const onWheel = (event: WheelEvent) => {
      if (!(event.ctrlKey || event.metaKey) || event.deltaY === 0) return
      event.preventDefault()
      event.stopPropagation()
      const delta = normalizeWheelZoomDelta(event.deltaY, event.deltaMode)
      if (delta === 0) return

      const gesture = wheelGestureRef.current
      const direction = Math.sign(delta) as -1 | 1
      if (gesture.direction !== 0 && gesture.direction !== direction) {
        gesture.accumulatedDelta = 0
      }
      gesture.direction = direction
      gesture.accumulatedDelta += delta

      if (gesture.idleTimer) clearTimeout(gesture.idleTimer)
      gesture.idleTimer = setTimeout(() => {
        gesture.accumulatedDelta = 0
        gesture.direction = 0
        gesture.idleTimer = null
      }, WHEEL_GESTURE_IDLE_MS)

      scheduleWheelZoom()
    }

    element.addEventListener('wheel', onWheel, { passive: false })
    return () => {
      element.removeEventListener('wheel', onWheel)
      const gesture = wheelGestureRef.current
      if (gesture.frame !== null) cancelAnimationFrame(gesture.frame)
      if (gesture.flushTimer !== null) clearTimeout(gesture.flushTimer)
      if (gesture.idleTimer !== null) clearTimeout(gesture.idleTimer)
      gesture.accumulatedDelta = 0
      gesture.direction = 0
      gesture.frame = null
      gesture.flushTimer = null
      gesture.idleTimer = null
      gesture.lastFlushAt = Number.NEGATIVE_INFINITY
    }
  }, [rootRef])

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (isBlockedShortcutTarget(rootRef.current, event.target)) return
      const editable = isEditableTarget(event.target)

      if (!event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey) {
        if (editable || isForeignInteractivePanel(rootRef.current, event.target)) return
        if (event.target instanceof Element && event.target.closest('[role="listbox"]')) return
        const scroller = scrollRef.current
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

      if (!(event.ctrlKey || event.metaKey) || event.altKey) return
      if (event.shiftKey) {
        if (isDigitKey(event, 1) && !editable) {
          event.preventDefault()
          setLayoutMode('single')
        } else if (isDigitKey(event, 2) && !editable) {
          event.preventDefault()
          setLayoutMode('two')
        } else if (isZoomInKey(event)) {
          event.preventDefault()
          rotateBy(90)
        } else if (isZoomOutKey(event)) {
          event.preventDefault()
          rotateBy(270)
        }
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
      } else if (isZoomInKey(event)) {
        event.preventDefault()
        zoomInPdf()
      } else if (isZoomOutKey(event)) {
        event.preventDefault()
        zoomOutPdf()
      } else if (isZoomResetKey(event)) {
        event.preventDefault()
        zoomResetPdf()
      }
    }
    window.addEventListener('keydown', onKeyDown, true)
    return () => window.removeEventListener('keydown', onKeyDown, true)
  }, [focusPageInput, rootRef, rotateBy, scrollRef, setLayoutMode, toggleFit, zoomInPdf, zoomOutPdf, zoomResetPdf])
}
