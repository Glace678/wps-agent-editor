import { useCallback, useEffect, useRef } from 'react'

/**
 * Start a document-level drag (panel resize handles and similar).
 *
 * While dragging, mouse listeners live on `document` so the drag keeps tracking
 * even when the cursor leaves the handle; the body cursor and text selection
 * are managed for the duration. Cleanup is idempotent (safe against double
 * start) and also runs on unmount.
 *
 * Review §1.4: extracted from BottomPanel's inline resize handler.
 * ResizableThreeColumnLayout's richer split drag is intentionally NOT migrated
 * (tracked as a second-batch item).
 */
export function useDocumentDrag(
  onMove: (event: MouseEvent) => void,
  options: { cursor?: string; onEnd?: () => void } = {},
): { start: () => void } {
  const moveRef = useRef(onMove)
  moveRef.current = onMove
  const endRef = useRef(options.onEnd)
  endRef.current = options.onEnd
  const cleanupRef = useRef<(() => void) | null>(null)
  const cursor = options.cursor ?? 'ns-resize'

  const start = useCallback(() => {
    if (cleanupRef.current) return
    let active = true
    let rafId: number | null = null
    let latestEvent: MouseEvent | null = null

    const flush = () => {
      rafId = null
      const event = latestEvent
      latestEvent = null
      if (event) moveRef.current(event)
    }

    const move = (event: MouseEvent) => {
      latestEvent = event
      if (rafId === null) {
        rafId = requestAnimationFrame(flush)
      }
    }

    const teardown = (flushPending: boolean, invokeEnd: boolean) => {
      if (!active) return
      active = false
      if (rafId !== null) {
        cancelAnimationFrame(rafId)
        rafId = null
      }
      const pending = latestEvent
      latestEvent = null
      document.removeEventListener('mousemove', move)
      document.removeEventListener('mouseup', onMouseUp)
      window.removeEventListener('blur', onBlur)
      document.body.style.cursor = ''
      document.body.style.userSelect = ''
      cleanupRef.current = null
      if (flushPending && pending) moveRef.current(pending)
      if (invokeEnd) endRef.current?.()
    }

    const onMouseUp = () => teardown(true, true)
    const onBlur = () => teardown(false, true)
    const onUnmount = () => teardown(false, false)

    document.body.style.cursor = cursor
    document.body.style.userSelect = 'none'
    document.addEventListener('mousemove', move)
    document.addEventListener('mouseup', onMouseUp)
    window.addEventListener('blur', onBlur)
    cleanupRef.current = onUnmount
  }, [cursor])

  useEffect(() => () => {
    cleanupRef.current?.()
  }, [])

  return { start }
}
