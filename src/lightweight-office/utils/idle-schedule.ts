export interface IdleScheduleOptions {
  timeoutMs?: number
  fallbackDelayMs?: number
  onCancel?: () => void
}

interface IdleCallbackWindow {
  requestIdleCallback?: (callback: () => void, options?: { timeout: number }) => number
  cancelIdleCallback?: (id: number) => void
  setTimeout: typeof window.setTimeout
  clearTimeout: typeof window.clearTimeout
}

export const DEFAULT_IDLE_SCHEDULE_TIMEOUT_MS = 1500
export const DEFAULT_IDLE_FALLBACK_DELAY_MS = 50

export function scheduleIdleTask(
  task: () => void,
  options?: IdleScheduleOptions,
): () => void {
  const timeoutMs = options?.timeoutMs ?? DEFAULT_IDLE_SCHEDULE_TIMEOUT_MS
  const fallbackDelayMs = options?.fallbackDelayMs ?? DEFAULT_IDLE_FALLBACK_DELAY_MS
  const onCancel = options?.onCancel
  const idleHost = (typeof window !== 'undefined' ? window : globalThis) as IdleCallbackWindow
  let active = true

  if (typeof idleHost.requestIdleCallback === 'function') {
    const idleId = idleHost.requestIdleCallback(() => {
      if (active) {
        active = false
        task()
      }
    }, { timeout: timeoutMs })
    return () => {
      if (active) {
        active = false
        idleHost.cancelIdleCallback?.(idleId)
        onCancel?.()
      }
    }
  }

  const timerId = idleHost.setTimeout(() => {
    if (active) {
      active = false
      task()
    }
  }, fallbackDelayMs)
  return () => {
    if (active) {
      active = false
      idleHost.clearTimeout(timerId)
      onCancel?.()
    }
  }
}
