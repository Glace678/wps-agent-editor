import { useEffect, useRef, type RefObject } from 'react'
import { isDigitKey, isEditableTarget, isZoomInKey, isZoomOutKey, isZoomResetKey } from '../pdf/pdf-viewer-utils'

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
  setLayoutMode: (layout: 'single' | 'two') => void
  toggleFit: (fit: 'page' | 'width') => void
  rotateBy: (angle: 90 | 270) => void
  focusPageInput: () => void
  openFind?: () => void
  isFindOpen?: () => boolean
  closeFind?: () => void
  zoomInPdf: () => void
  zoomOutPdf: () => void
  zoomResetPdf: () => void
}

export function usePdfViewShortcuts({
  rootRef,
  setLayoutMode,
  toggleFit,
  rotateBy,
  focusPageInput,
  openFind,
  isFindOpen,
  closeFind,
  zoomInPdf,
  zoomOutPdf,
  zoomResetPdf,
}: ViewKeys) {
  useEffect(() => {
    const element = rootRef.current
    if (!element) return
    const onWheel = (event: WheelEvent) => {
      if (!(event.ctrlKey || event.metaKey) || event.deltaY === 0) return
      event.preventDefault()
      event.stopPropagation()
      if (event.deltaY < 0) zoomInPdf()
      else zoomOutPdf()
    }
    element.addEventListener('wheel', onWheel, { passive: false })
    return () => element.removeEventListener('wheel', onWheel)
  }, [rootRef, zoomInPdf, zoomOutPdf])

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (isBlockedShortcutTarget(rootRef.current, event.target)) return
      if (
        event.key === 'Escape'
        && !event.ctrlKey
        && !event.metaKey
        && !event.altKey
        && isFindOpen?.()
        && !isPdfAnnotationEditor(rootRef.current, event.target)
        && !isForeignInteractivePanel(rootRef.current, event.target)
      ) {
        event.preventDefault()
        event.stopPropagation()
        event.stopImmediatePropagation()
        closeFind?.()
        return
      }
      if (!(event.ctrlKey || event.metaKey) || event.altKey) return
      const editable = isEditableTarget(event.target)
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
  }, [closeFind, focusPageInput, isFindOpen, openFind, rootRef, rotateBy, setLayoutMode, toggleFit, zoomInPdf, zoomOutPdf, zoomResetPdf])
}
