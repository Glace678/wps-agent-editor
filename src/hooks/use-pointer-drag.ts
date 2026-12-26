import { useCallback, useEffect, useRef } from 'react'

export interface UseDocumentDragOptions {
  cursor?: string
  onEnd?: () => void
  onCancel?: () => void
}

function scheduleAnimationFrame(callback: FrameRequestCallback): number | null {
  if (typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function') {
    return window.requestAnimationFrame(callback)
  }
  if (typeof globalThis.requestAnimationFrame === 'function') {
    return globalThis.requestAnimationFrame(callback)
  }
  return null
}

function cancelScheduledAnimationFrame(id: number): void {
  if (typeof window !== 'undefined' && typeof window.cancelAnimationFrame === 'function') {
    window.cancelAnimationFrame(id)
    return
  }
  if (typeof globalThis.cancelAnimationFrame === 'function') {
    globalThis.cancelAnimationFrame(id)
  }
}

function mountDragShield(cursor: string): () => void {
  const shield = document.createElement('div')
  shield.setAttribute('data-panel-resize-shield', 'true')
  shield.setAttribute('aria-hidden', 'true')
  Object.assign(shield.style, {
    position: 'fixed',
    inset: '0',
    zIndex: '2147483647',
    cursor,
    userSelect: 'none',
    touchAction: 'none',
  })
  document.body.appendChild(shield)
  return () => shield.remove()
}

/**
 * Start a document-level drag (panel resize handles and similar).
 *
 * While dragging, capture-phase mouse/key listeners live on `document` and a
 * full-viewport shield intercepts embedded editors so the drag keeps tracking
 * smoothly. Move callbacks are coalesced to at most one invocation per
 * animation frame, and `data-panel-resizing="true"` is signaled on the layout
 * host so Word/Excel/Terminal views defer expensive relayouts until the drag
 * ends. Cleanup is idempotent (safe against double start) and also runs on
 * unmount.
 *
 * Review §1.4: extracted from BottomPanel's inline resize handler.
 * ResizableThreeColumnLayout's richer split drag is intentionally NOT migrated
 * (tracked as a second-batch item).
 */
export function useDocumentDrag(
  onMove: (event: MouseEvent) => void,
  options: UseDocumentDragOptions = {},
): { start: () => void } {
  const moveRef = useRef(onMove)
  moveRef.current = onMove
  const endRef = useRef(options.onEnd)
  endRef.current = options.onEnd
  const cancelRef = useRef(options.onCancel)
  cancelRef.current = options.onCancel
  const cleanupRef = useRef<(() => void) | null>(null)
  const cursor = options.cursor ?? 'ns-resize'

  const start = useCallback(() => {
    if (cleanupRef.current) return

    const resizeHost =
      document.querySelector('[data-panel="document-editor"]')?.parentElement
      ?? document.documentElement
    const ownsResizeMarker =
      resizeHost != null && resizeHost.getAttribute('data-panel-resizing') !== 'true'
    if (ownsResizeMarker) {
      resizeHost.setAttribute('data-panel-resizing', 'true')
    }

    const previousCursor = document.body.style.cursor
    const previousUserSelect = document.body.style.userSelect
    document.body.style.cursor = cursor
    document.body.style.userSelect = 'none'
    const removeDragShield = mountDragShield(cursor)

    let pendingEvent: MouseEvent | null = null
    let rafId: number | null = null
    let stopped = false

    const flush = () => {
      rafId = null
      const event = pendingEvent
      pendingEvent = null
      if (event) moveRef.current(event)
    }

    const move = (event: MouseEvent) => {
      pendingEvent = event
      if (rafId !== null) return
      const id = scheduleAnimationFrame(flush)
      if (id === null) {
        flush()
      } else {
        rafId = id
      }
    }

    const stop = (flushPending: boolean, outcome: 'end' | 'cancel' | 'unmount') => {
      if (stopped) return
      stopped = true

      document.removeEventListener('mousemove', move, true)
      document.removeEventListener('mouseup', onUp, true)
      document.removeEventListener('keydown', onKeyDown, true)
      window.removeEventListener('blur', onBlur)

      if (rafId !== null) {
        cancelScheduledAnimationFrame(rafId)
        rafId = null
      }

      const finalEvent = flushPending ? pendingEvent : null
      pendingEvent = null
      cleanupRef.current = null

      try {
        if (finalEvent) moveRef.current(finalEvent)
      } finally {
        removeDragShield()
        if (ownsResizeMarker) {
          resizeHost.removeAttribute('data-panel-resizing')
        }
        document.body.style.cursor = previousCursor
        document.body.style.userSelect = previousUserSelect
      }

      if (outcome === 'cancel') {
        cancelRef.current?.()
      } else if (outcome === 'end') {
        endRef.current?.()
      }
    }

    const onUp = () => stop(true, 'end')
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') stop(false, 'cancel')
    }
    const onBlur = () => stop(false, 'end')

    document.addEventListener('mousemove', move, true)
    document.addEventListener('mouseup', onUp, true)
    document.addEventListener('keydown', onKeyDown, true)
    window.addEventListener('blur', onBlur)
    cleanupRef.current = () => stop(false, 'unmount')
  }, [cursor])

  useEffect(() => () => {
    cleanupRef.current?.()
  }, [])

  return { start }
}
