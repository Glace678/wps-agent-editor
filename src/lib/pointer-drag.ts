import type { AgentAttachment } from '@/types/agent'
import { sanitizeAgentAttachmentPayload } from '@/lib/agent-attachments'

export const POINTER_DRAG_THRESHOLD_PX = 6

export interface PointerDragPreview {
  label: string
  count?: number
}

export interface PointerDragState {
  pointerId: number
  startX: number
  startY: number
  clientX: number
  clientY: number
}

export interface PointerDragOptions {
  thresholdPx?: number
  preview?: PointerDragPreview | (() => PointerDragPreview | null)
  onStart?: (state: PointerDragState) => boolean | void
  onMove?: (state: PointerDragState) => void
  onDrop?: (state: PointerDragState) => void
  onCancel?: (state: PointerDragState) => void
}

export interface PointerDragHandle {
  cancel: () => void
}

export interface PointerDownLike {
  button: number
  pointerId: number
  clientX: number
  clientY: number
}

export interface AgentAttachmentDropZone {
  getElement: () => HTMLElement | null
  onHoverChange: (active: boolean) => void
  onDrop: (attachments: AgentAttachment[]) => void
}

export interface AgentAttachmentPointerDragOptions {
  getAttachments: () => AgentAttachment[]
  thresholdPx?: number
  onStart?: () => void
  onEnd?: () => void
}

let activeCancelFn: (() => void) | null = null
let previewElement: HTMLDivElement | null = null
let previewLabelSpan: HTMLSpanElement | null = null
let previewBadgeSpan: HTMLSpanElement | null = null
let clickSuppressCleanup: (() => void) | null = null

const attachmentDropZones = new Set<AgentAttachmentDropZone>()
let hoveredAttachmentDropZone: AgentAttachmentDropZone | null = null

function clearClickSuppression(): void {
  if (clickSuppressCleanup) {
    clickSuppressCleanup()
    clickSuppressCleanup = null
  }
}

function suppressNextClick(): void {
  clearClickSuppression()
  if (typeof window === 'undefined') {
    return
  }
  const onClick = (event: MouseEvent) => {
    event.preventDefault()
    event.stopPropagation()
    clearClickSuppression()
  }
  const timer = window.setTimeout(() => {
    clearClickSuppression()
  }, 0)
  window.addEventListener('click', onClick, true)
  clickSuppressCleanup = () => {
    window.removeEventListener('click', onClick, true)
    window.clearTimeout(timer)
  }
}

function removePreviewElement(): void {
  if (previewElement && previewElement.parentNode) {
    previewElement.parentNode.removeChild(previewElement)
  }
  previewElement = null
  previewLabelSpan = null
  previewBadgeSpan = null
}

function ensurePreviewElement(preview: PointerDragPreview): HTMLDivElement | null {
  if (typeof document === 'undefined' || !document.body) {
    return null
  }
  if (!previewElement) {
    const el = document.createElement('div')
    el.setAttribute('data-testid', 'pointer-drag-preview')
    el.setAttribute('aria-hidden', 'true')
    el.style.position = 'fixed'
    el.style.top = '0'
    el.style.left = '0'
    el.style.zIndex = '99999'
    el.style.pointerEvents = 'none'
    el.style.willChange = 'transform'
    el.style.display = 'inline-flex'
    el.style.alignItems = 'center'
    el.style.gap = '6px'
    el.style.maxWidth = '240px'
    el.style.padding = '5px 10px'
    el.style.borderRadius = '8px'
    el.style.fontSize = '12px'
    el.style.fontWeight = '500'
    el.style.lineHeight = '1.2'
    el.style.background = 'hsl(var(--popover, 0 0% 100%))'
    el.style.color = 'hsl(var(--popover-foreground, 222.2 84% 4.9%))'
    el.style.border = '1px solid hsl(var(--border, 214.3 31.8% 91.4%))'
    el.style.boxShadow = '0 6px 20px rgba(0, 0, 0, 0.16)'
    el.style.opacity = '0.96'

    const labelSpan = document.createElement('span')
    labelSpan.style.overflow = 'hidden'
    labelSpan.style.textOverflow = 'ellipsis'
    labelSpan.style.whiteSpace = 'nowrap'
    el.appendChild(labelSpan)

    const badgeSpan = document.createElement('span')
    badgeSpan.style.flexShrink = '0'
    badgeSpan.style.padding = '1px 5px'
    badgeSpan.style.borderRadius = '9999px'
    badgeSpan.style.fontSize = '10px'
    badgeSpan.style.fontWeight = '600'
    badgeSpan.style.background = 'hsl(var(--primary, 221.2 83.2% 53.3%))'
    badgeSpan.style.color = 'hsl(var(--primary-foreground, 210 40% 98%))'
    badgeSpan.style.display = 'none'
    el.appendChild(badgeSpan)

    document.body.appendChild(el)
    previewElement = el
    previewLabelSpan = labelSpan
    previewBadgeSpan = badgeSpan
  }

  if (previewLabelSpan) {
    previewLabelSpan.textContent = preview.label
  }
  if (previewBadgeSpan) {
    if (preview.count && preview.count > 1) {
      previewBadgeSpan.textContent = `${preview.count}`
      previewBadgeSpan.style.display = 'inline-block'
    } else {
      previewBadgeSpan.textContent = ''
      previewBadgeSpan.style.display = 'none'
    }
  }
  return previewElement
}

function positionPreviewElement(clientX: number, clientY: number): void {
  if (!previewElement) {
    return
  }
  previewElement.style.transform = `translate3d(${Math.round(clientX + 14)}px, ${Math.round(clientY + 14)}px, 0)`
}

export function setPointerDragPreview(preview: PointerDragPreview | null, clientX?: number, clientY?: number): void {
  if (!preview) {
    removePreviewElement()
    return
  }
  ensurePreviewElement(preview)
  if (typeof clientX === 'number' && typeof clientY === 'number') {
    positionPreviewElement(clientX, clientY)
  }
}

export function isPointInsideRect(clientX: number, clientY: number, rect: DOMRect): boolean {
  if (rect.width <= 0 || rect.height <= 0) {
    return false
  }
  return (
    clientX >= rect.left
    && clientX <= rect.right
    && clientY >= rect.top
    && clientY <= rect.bottom
  )
}

export function registerAgentAttachmentDropZone(zone: AgentAttachmentDropZone): () => void {
  attachmentDropZones.add(zone)
  return () => {
    if (hoveredAttachmentDropZone === zone) {
      hoveredAttachmentDropZone = null
      zone.onHoverChange(false)
    }
    attachmentDropZones.delete(zone)
  }
}

function findAttachmentDropZoneAt(clientX: number, clientY: number): AgentAttachmentDropZone | null {
  for (const zone of attachmentDropZones) {
    const el = zone.getElement()
    if (!el) {
      continue
    }
    const rect = el.getBoundingClientRect()
    if (isPointInsideRect(clientX, clientY, rect)) {
      return zone
    }
  }
  return null
}

export function clearAgentAttachmentDropHover(): void {
  if (hoveredAttachmentDropZone) {
    const prev = hoveredAttachmentDropZone
    hoveredAttachmentDropZone = null
    prev.onHoverChange(false)
  }
}

export function updateAgentAttachmentDropHover(
  clientX: number,
  clientY: number,
  hasAttachments: boolean,
): boolean {
  if (!hasAttachments) {
    clearAgentAttachmentDropHover()
    return false
  }
  const hit = findAttachmentDropZoneAt(clientX, clientY)
  if (hit !== hoveredAttachmentDropZone) {
    if (hoveredAttachmentDropZone) {
      hoveredAttachmentDropZone.onHoverChange(false)
    }
    hoveredAttachmentDropZone = hit
    if (hit) {
      hit.onHoverChange(true)
    }
  }
  return hit !== null
}

export function commitAgentAttachmentDrop(
  clientX: number,
  clientY: number,
  attachments: readonly AgentAttachment[],
): boolean {
  const sanitized = sanitizeAgentAttachmentPayload(attachments)
  const hit = findAttachmentDropZoneAt(clientX, clientY) ?? hoveredAttachmentDropZone
  clearAgentAttachmentDropHover()
  if (!hit || sanitized.length === 0) {
    return false
  }
  hit.onDrop(sanitized)
  return true
}

export function startPointerDrag(
  event: PointerDownLike,
  options: PointerDragOptions,
): PointerDragHandle | null {
  if (event.button !== 0 || typeof window === 'undefined') {
    return null
  }

  if (activeCancelFn) {
    activeCancelFn()
  }

  const threshold = options.thresholdPx ?? POINTER_DRAG_THRESHOLD_PX
  const pointerId = event.pointerId
  const startX = event.clientX
  const startY = event.clientY
  let active = false
  let finished = false
  let savedUserSelect: string | null = null
  let lastState: PointerDragState = {
    pointerId,
    startX,
    startY,
    clientX: startX,
    clientY: startY,
  }

  const restoreBodySelection = () => {
    if (savedUserSelect !== null && typeof document !== 'undefined' && document.body) {
      document.body.style.userSelect = savedUserSelect
      savedUserSelect = null
    }
  }

  const cleanup = () => {
    if (finished) {
      return
    }
    finished = true
    window.removeEventListener('pointermove', onPointerMove, true)
    window.removeEventListener('pointerup', onPointerUp, true)
    window.removeEventListener('pointercancel', onPointerCancel, true)
    window.removeEventListener('keydown', onKeyDown, true)
    window.removeEventListener('blur', onBlur)
    restoreBodySelection()
    removePreviewElement()
    if (activeCancelFn === cancel) {
      activeCancelFn = null
    }
  }

  const cancel = () => {
    if (finished) {
      return
    }
    const wasActive = active
    cleanup()
    if (wasActive) {
      suppressNextClick()
      options.onCancel?.(lastState)
    }
  }

  const onPointerMove = (moveEvent: PointerEvent) => {
    if (finished) {
      return
    }
    if (moveEvent.pointerId !== pointerId) {
      return
    }
    lastState = {
      pointerId,
      startX,
      startY,
      clientX: moveEvent.clientX,
      clientY: moveEvent.clientY,
    }
    if (!active) {
      const distance = Math.hypot(moveEvent.clientX - startX, moveEvent.clientY - startY)
      if (distance < threshold) {
        return
      }
      const startResult = options.onStart?.(lastState)
      if (startResult === false) {
        cleanup()
        return
      }
      active = true
      if (typeof document !== 'undefined' && document.body) {
        savedUserSelect = document.body.style.userSelect
        document.body.style.userSelect = 'none'
      }
      const resolvedPreview = typeof options.preview === 'function'
        ? options.preview()
        : options.preview
      if (resolvedPreview) {
        ensurePreviewElement(resolvedPreview)
        positionPreviewElement(moveEvent.clientX, moveEvent.clientY)
      }
    } else {
      positionPreviewElement(moveEvent.clientX, moveEvent.clientY)
    }
    moveEvent.preventDefault()
    options.onMove?.(lastState)
  }

  const onPointerUp = (upEvent: PointerEvent) => {
    if (finished) {
      return
    }
    if (upEvent.pointerId !== pointerId) {
      return
    }
    lastState = {
      pointerId,
      startX,
      startY,
      clientX: upEvent.clientX,
      clientY: upEvent.clientY,
    }
    const wasActive = active
    cleanup()
    if (wasActive) {
      suppressNextClick()
      options.onDrop?.(lastState)
    }
  }

  const onPointerCancel = (cancelEvent: PointerEvent) => {
    if (cancelEvent.pointerId !== pointerId) {
      return
    }
    cancel()
  }

  const onKeyDown = (keyEvent: KeyboardEvent) => {
    if (keyEvent.key !== 'Escape') {
      return
    }
    if (active) {
      keyEvent.preventDefault()
    }
    cancel()
  }

  const onBlur = () => {
    cancel()
  }

  activeCancelFn = cancel
  window.addEventListener('pointermove', onPointerMove, true)
  window.addEventListener('pointerup', onPointerUp, true)
  window.addEventListener('pointercancel', onPointerCancel, true)
  window.addEventListener('keydown', onKeyDown, true)
  window.addEventListener('blur', onBlur)

  return { cancel }
}

export function startAgentAttachmentPointerDrag(
  event: PointerDownLike,
  options: AgentAttachmentPointerDragOptions,
): PointerDragHandle | null {
  let payload: AgentAttachment[] = []
  return startPointerDrag(event, {
    thresholdPx: options.thresholdPx,
    preview: () => {
      if (payload.length === 0) {
        return null
      }
      return {
        label: payload[0].name,
        count: payload.length,
      }
    },
    onStart: () => {
      payload = sanitizeAgentAttachmentPayload(options.getAttachments())
      if (payload.length === 0) {
        return false
      }
      options.onStart?.()
      return true
    },
    onMove: (state) => {
      updateAgentAttachmentDropHover(state.clientX, state.clientY, payload.length > 0)
    },
    onDrop: (state) => {
      commitAgentAttachmentDrop(state.clientX, state.clientY, payload)
      payload = []
      options.onEnd?.()
    },
    onCancel: () => {
      clearAgentAttachmentDropHover()
      payload = []
      options.onEnd?.()
    },
  })
}
