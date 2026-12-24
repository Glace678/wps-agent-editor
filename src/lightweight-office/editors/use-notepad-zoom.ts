import { useCallback, useEffect, useRef, useState, type MutableRefObject, type RefObject } from 'react'
import { registerDocumentZoomOverride } from '@/components/layout/modules/DocumentZoom'
import { readNumberSetting } from './text-editor/settings'
import { applyNotepadTextZoom, clampNotepadZoom, NOTEPAD_WHEEL_ZOOM_IDLE_MS, NOTEPAD_ZOOM_STEP, restoreNotepadZoomAnchor, type NotepadZoomAnchor } from './text-editor/zoom'

type ZoomTargets = {
  textareaRef: RefObject<HTMLTextAreaElement | null>
  previewRef: RefObject<HTMLElement | null>
  editorRootRef: RefObject<HTMLDivElement | null>
  zoomStatusRef: RefObject<HTMLSpanElement | null>
  notepadFontSizeRef: MutableRefObject<number>
  wordWrapRef: MutableRefObject<boolean>
}

export function useNotepadZoom({ textareaRef, previewRef, editorRootRef, zoomStatusRef, notepadFontSizeRef, wordWrapRef }: ZoomTargets) {
  const [zoomPercent, setZoomPercent] = useState(() =>
    clampNotepadZoom(readNumberSetting('notepad-zoom', 100)),
  )
  const zoom = zoomPercent / 100
  const liveZoomPercentRef = useRef(zoomPercent)
  const appliedZoomPercentRef = useRef(zoomPercent)
  const wheelZoomGestureRef = useRef<{
    accumulatedDelta: number
    direction: -1 | 0 | 1
    frame: number | null
    idleTimer: ReturnType<typeof setTimeout> | null
    anchor: NotepadZoomAnchor | null
    clientX: number | null
    clientY: number | null
  }>({
    accumulatedDelta: 0,
    direction: 0,
    frame: null,
    idleTimer: null,
    anchor: null,
    clientX: null,
    clientY: null,
  })

  const getZoomSurface = useCallback(
    (): HTMLElement | null => textareaRef.current ?? previewRef.current,
    [],
  )

  const updateZoomIndicator = useCallback((percent: number) => {
    if (editorRootRef.current) {
      editorRootRef.current.dataset.zoom = String(percent / 100)
    }
    if (zoomStatusRef.current) {
      zoomStatusRef.current.textContent = `${percent}%`
    }
  }, [])

  const captureZoomAnchor = useCallback(
    (clientX?: number | null, clientY?: number | null): NotepadZoomAnchor | null => {
      const surface = getZoomSurface()
      if (!surface) return null
      const rect = surface.getBoundingClientRect()
      const viewportX = clientX == null
        ? surface.clientWidth / 2
        : Math.min(surface.clientWidth, Math.max(0, clientX - rect.left))
      const viewportY = clientY == null
        ? surface.clientHeight / 2
        : Math.min(surface.clientHeight, Math.max(0, clientY - rect.top))
      return {
        surface,
        viewportX,
        viewportY,
        scrollLeft: surface.scrollLeft,
        scrollTop: surface.scrollTop,
        scrollWidth: surface.scrollWidth,
        scrollHeight: surface.scrollHeight,
      }
    },
    [getZoomSurface],
  )

  const applyLiveZoom = useCallback(
    (nextPercent: number, clientX?: number | null, clientY?: number | null) => {
      const next = clampNotepadZoom(nextPercent)
      const gesture = wheelZoomGestureRef.current
      const surface = getZoomSurface()
      if (!surface) return
      if (!gesture.anchor || gesture.anchor.surface !== surface) {
        gesture.anchor = captureZoomAnchor(clientX, clientY)
      }

      applyNotepadTextZoom(editorRootRef.current, notepadFontSizeRef.current, next)
      liveZoomPercentRef.current = next
      updateZoomIndicator(next)
      restoreNotepadZoomAnchor(gesture.anchor, wordWrapRef.current)
    },
    [captureZoomAnchor, getZoomSurface, updateZoomIndicator],
  )

  const takeWheelZoomAnchor = useCallback((): NotepadZoomAnchor | null => {
    const gesture = wheelZoomGestureRef.current
    if (gesture.frame !== null) cancelAnimationFrame(gesture.frame)
    if (gesture.idleTimer !== null) clearTimeout(gesture.idleTimer)
    const anchor = gesture.anchor
    gesture.accumulatedDelta = 0
    gesture.direction = 0
    gesture.frame = null
    gesture.idleTimer = null
    gesture.anchor = null
    gesture.clientX = null
    gesture.clientY = null
    return anchor
  }, [])

  const commitZoom = useCallback(
    (nextPercent: number) => {
      const next = clampNotepadZoom(nextPercent)
      liveZoomPercentRef.current = next
      updateZoomIndicator(next)

      if (next === appliedZoomPercentRef.current) {
        return
      }

      setZoomPercent(next)
    },
    [updateZoomIndicator],
  )

  const commitWheelZoom = useCallback(() => {
    const next = liveZoomPercentRef.current
    takeWheelZoomAnchor()
    commitZoom(next)
  }, [commitZoom, takeWheelZoomAnchor])

  const cancelZoomGesture = useCallback(() => {
    takeWheelZoomAnchor()
    applyNotepadTextZoom(
      editorRootRef.current,
      notepadFontSizeRef.current,
      appliedZoomPercentRef.current,
    )
    liveZoomPercentRef.current = appliedZoomPercentRef.current
    updateZoomIndicator(appliedZoomPercentRef.current)
  }, [takeWheelZoomAnchor, updateZoomIndicator])

  const applyDiscreteZoom = useCallback(
    (nextPercent: number) => {
      takeWheelZoomAnchor()
      applyLiveZoom(nextPercent)
      const gesture = wheelZoomGestureRef.current
      if (gesture.idleTimer !== null) clearTimeout(gesture.idleTimer)
      gesture.idleTimer = setTimeout(commitWheelZoom, NOTEPAD_WHEEL_ZOOM_IDLE_MS)
    },
    [applyLiveZoom, commitWheelZoom, takeWheelZoomAnchor],
  )
  const zoomIn = useCallback(
    () => applyDiscreteZoom(liveZoomPercentRef.current + NOTEPAD_ZOOM_STEP),
    [applyDiscreteZoom],
  )
  const zoomOut = useCallback(
    () => applyDiscreteZoom(liveZoomPercentRef.current - NOTEPAD_ZOOM_STEP),
    [applyDiscreteZoom],
  )
  const zoomReset = useCallback(() => applyDiscreteZoom(100), [applyDiscreteZoom])

  // 菜单缩放桥：记事本自管缩放（data-manages-document-zoom），顶层菜单经此显式调用。
  useEffect(
    () => registerDocumentZoomOverride({ zoomIn, zoomOut, zoomReset }),
    [zoomIn, zoomOut, zoomReset],
  )

  return {
    zoom,
    zoomPercent,
    liveZoomPercentRef,
    appliedZoomPercentRef,
    wheelZoomGestureRef,
    updateZoomIndicator,
    applyLiveZoom,
    commitWheelZoom,
    cancelZoomGesture,
    zoomIn,
    zoomOut,
    zoomReset,
  }
}
