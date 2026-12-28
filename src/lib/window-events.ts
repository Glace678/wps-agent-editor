import { isTauriAvailable } from '@/platform/transport'
import { subscribeDesktopEvent } from './desktop-events'

// Native shell event names; must match the constants in
// src-tauri/src/commands/app.rs.
export const WINDOW_SCALE_FACTOR_CHANGED_EVENT = 'app:window-scale-factor-changed'
export const WINDOW_OCCLUDED_EVENT = 'app:window-occluded'

export interface WindowScaleFactorChangedPayload {
  scaleFactor: number
}

export interface WindowOccludedPayload {
  occluded: boolean
}

type ScaleFactorListener = (scaleFactor: number) => void
type OccludedListener = (occluded: boolean) => void

const scaleFactorListeners = new Set<ScaleFactorListener>()
const occludedListeners = new Set<OccludedListener>()

let currentOccluded = false
let lastScaleFactor: number | null = null

export function isWindowOccluded(): boolean {
  return currentOccluded
}

export function getLastWindowScaleFactor(): number | null {
  return lastScaleFactor
}

function isDocumentHidden(): boolean {
  if (typeof document === 'undefined') return false
  if (typeof document.visibilityState === 'string') {
    return document.visibilityState === 'hidden'
  }
  return document.hidden === true
}

export function isWindowEffectivelyHidden(): boolean {
  if (currentOccluded) return true
  return isDocumentHidden()
}

export function syncWindowHiddenAttribute(): boolean {
  if (typeof document === 'undefined' || !document.documentElement) return false
  const hidden = isDocumentHidden()
  document.documentElement.dataset.windowHidden = hidden ? 'true' : 'false'
  return hidden
}

export function subscribeWindowScaleFactor(listener: ScaleFactorListener): () => void {
  scaleFactorListeners.add(listener)
  return () => {
    scaleFactorListeners.delete(listener)
  }
}

export function subscribeWindowOccluded(listener: OccludedListener): () => void {
  occludedListeners.add(listener)
  return () => {
    occludedListeners.delete(listener)
  }
}

function parseScaleFactorPayload(payload: unknown): number | null {
  if (typeof payload !== 'object' || payload === null) return null
  const value = (payload as Partial<WindowScaleFactorChangedPayload>).scaleFactor
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return null
  return value
}

function parseOccludedPayload(payload: unknown): boolean | null {
  if (typeof payload !== 'object' || payload === null) return null
  const value = (payload as Partial<WindowOccludedPayload>).occluded
  return typeof value === 'boolean' ? value : null
}

export function handleWindowScaleFactorEvent(payload: unknown): boolean {
  const scaleFactor = parseScaleFactorPayload(payload)
  if (scaleFactor === null) return false
  lastScaleFactor = scaleFactor

  for (const listener of [...scaleFactorListeners]) {
    try {
      listener(scaleFactor)
    } catch (error) {
      console.error('[window-events] ScaleFactorChanged listener failed', error)
    }
  }

  // Notify viewport/canvas resize observers and layout listeners that rely on
  // window resize events to re-measure backing stores after a DPI transition.
  if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function' && typeof Event === 'function') {
    window.dispatchEvent(new Event('resize'))
  }
  return true
}

export function handleWindowOccludedEvent(payload: unknown): boolean {
  const occluded = parseOccludedPayload(payload)
  if (occluded === null) return false
  const changed = currentOccluded !== occluded
  currentOccluded = occluded

  if (typeof document !== 'undefined' && document.documentElement) {
    document.documentElement.dataset.windowOccluded = occluded ? 'true' : 'false'
  }

  if (changed) {
    for (const listener of [...occludedListeners]) {
      try {
        listener(occluded)
      } catch (error) {
        console.error('[window-events] Occluded listener failed', error)
      }
    }
  }
  return true
}

/**
 * Subscribes to native Tauri `ScaleFactorChanged` and `Occluded` events for
 * the current window label. Safe to mount once at the application root.
 */
export function installNativeWindowEvents(): () => void {
  const onVisibilityChange = () => {
    syncWindowHiddenAttribute()
  }

  syncWindowHiddenAttribute()
  const hasDocumentListeners =
    typeof document !== 'undefined' && typeof document.addEventListener === 'function'
  if (hasDocumentListeners) {
    document.addEventListener('visibilitychange', onVisibilityChange)
  }

  if (!isTauriAvailable()) {
    return () => {
      if (hasDocumentListeners && typeof document.removeEventListener === 'function') {
        document.removeEventListener('visibilitychange', onVisibilityChange)
      }
    }
  }

  const disposeScale = subscribeDesktopEvent<WindowScaleFactorChangedPayload>(
    WINDOW_SCALE_FACTOR_CHANGED_EVENT,
    (payload) => {
      handleWindowScaleFactorEvent(payload)
    },
  )
  const disposeOccluded = subscribeDesktopEvent<WindowOccludedPayload>(
    WINDOW_OCCLUDED_EVENT,
    (payload) => {
      handleWindowOccludedEvent(payload)
    },
  )

  return () => {
    if (hasDocumentListeners && typeof document.removeEventListener === 'function') {
      document.removeEventListener('visibilitychange', onVisibilityChange)
    }
    disposeScale()
    disposeOccluded()
  }
}

export function resetWindowEventStateForTest(): void {
  currentOccluded = false
  lastScaleFactor = null
  scaleFactorListeners.clear()
  occludedListeners.clear()
  if (typeof document !== 'undefined' && document.documentElement) {
    delete document.documentElement.dataset.windowOccluded
    delete document.documentElement.dataset.windowHidden
  }
}
