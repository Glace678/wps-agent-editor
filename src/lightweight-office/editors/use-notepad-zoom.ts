import { useCallback, useEffect, useLayoutEffect, useRef, useState, type MutableRefObject, type RefObject } from 'react'
import { consumeWheelZoomSteps, normalizeWheelZoomDelta } from '@/components/layout/modules/document-zoom-wheel'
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
  editorViewportRef: RefObject<HTMLDivElement | null>
  activeTabId: string
  loading: boolean
  markdownView: 'formatted' | 'syntax'
  settingsOpen: boolean
  settingsOpenRef: MutableRefObject<boolean>
  wordWrap: boolean
  fontSize: number
}

export function useNotepadZoom({
  textareaRef, previewRef, editorRootRef, zoomStatusRef, notepadFontSizeRef, wordWrapRef,
  editorViewportRef, activeTabId, loading, markdownView, settingsOpen, settingsOpenRef, wordWrap, fontSize,
}: ZoomTargets) {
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

  useEffect(() => {
    try {
      localStorage.setItem('notepad-zoom', String(zoomPercent))
    } catch {
      /* ignore storage quota / access errors */
    }
  }, [zoomPercent])

  useLayoutEffect(() => {
    applyNotepadTextZoom(editorRootRef.current, fontSize, zoomPercent)
    appliedZoomPercentRef.current = zoomPercent
    liveZoomPercentRef.current = zoomPercent
    updateZoomIndicator(zoomPercent)
  }, [fontSize, updateZoomIndicator, zoomPercent])

  useLayoutEffect(() => {
    const viewport = editorViewportRef.current
    if (!viewport) return

    let frameId: number | null = null
    let disposed = false

    const syncViewportWidth = () => {
      if (disposed) return
      const width = viewport.getBoundingClientRect().width
      if (width > 0) {
        const nextWidth = `${Math.round(width * 100) / 100}px`
        if (viewport.style.getPropertyValue('--notepad-content-width') !== nextWidth) {
          viewport.style.setProperty('--notepad-content-width', nextWidth)
        }
      }

      // Wrapped text must always start at the viewport's inline origin. A
      // stale scrollLeft after a resize/zoom is what produces a blank column.
      if (wordWrap) {
        if (textareaRef.current) textareaRef.current.scrollLeft = 0
        if (previewRef.current) previewRef.current.scrollLeft = 0
      }
    }

    const scheduleSyncViewportWidth = () => {
      if (disposed) return
      if (typeof requestAnimationFrame !== 'function') {
        syncViewportWidth()
        return
      }
      if (frameId !== null) return
      frameId = requestAnimationFrame(() => {
        frameId = null
        syncViewportWidth()
      })
    }

    syncViewportWidth()
    if (typeof ResizeObserver === 'undefined') return
    const resizeObserver = new ResizeObserver(scheduleSyncViewportWidth)
    resizeObserver.observe(viewport)
    return () => {
      disposed = true
      if (frameId !== null) {
        if (typeof cancelAnimationFrame === 'function') {
          cancelAnimationFrame(frameId)
        }
        frameId = null
      }
      resizeObserver.disconnect()
    }
  }, [loading, markdownView, wordWrap])

  useEffect(() => {
    const root = editorRootRef.current
    if (!root) return

    const flushWheelZoom = () => {
      const gesture = wheelZoomGestureRef.current
      gesture.frame = null
      const { steps, remainder } = consumeWheelZoomSteps(gesture.accumulatedDelta)
      gesture.accumulatedDelta = remainder
      if (steps === 0) return
      applyLiveZoom(
        liveZoomPercentRef.current - steps * NOTEPAD_ZOOM_STEP,
        gesture.clientX,
        gesture.clientY,
      )
    }

    const handleWheel = (event: WheelEvent) => {
      if (!(event.ctrlKey || event.metaKey)) return
      const delta = normalizeWheelZoomDelta(event.deltaY, event.deltaMode)
      if (delta === 0) return
      event.preventDefault()
      if (settingsOpenRef.current) return
      event.stopPropagation()

      const gesture = wheelZoomGestureRef.current
      const direction = Math.sign(delta) as -1 | 1
      if (gesture.direction !== 0 && gesture.direction !== direction) {
        gesture.accumulatedDelta = 0
      }
      gesture.direction = direction
      gesture.accumulatedDelta += delta
      gesture.clientX = event.clientX
      gesture.clientY = event.clientY

      if (gesture.frame === null) {
        gesture.frame = requestAnimationFrame(flushWheelZoom)
      }
      if (gesture.idleTimer !== null) clearTimeout(gesture.idleTimer)
      gesture.idleTimer = setTimeout(commitWheelZoom, NOTEPAD_WHEEL_ZOOM_IDLE_MS)
    }
    root.addEventListener('wheel', handleWheel, { passive: false })
    return () => {
      root.removeEventListener('wheel', handleWheel)
      cancelZoomGesture()
    }
  }, [applyLiveZoom, cancelZoomGesture, commitWheelZoom, loading])

  useLayoutEffect(() => {
    commitWheelZoom()
  }, [activeTabId, commitWheelZoom, markdownView, settingsOpen])

  return { zoom, zoomPercent, zoomIn, zoomOut, zoomReset }
}
