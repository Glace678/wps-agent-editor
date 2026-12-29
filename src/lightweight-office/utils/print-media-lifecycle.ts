export interface PrintMediaLifecycleHandlers {
  onEnterPrint?: () => void
  onExitPrint: () => void
}

export interface AsyncPrintRestoreOptions {
  onRestore: () => void
  isPrintMediaActive?: () => boolean
  fallbackMs?: number
  focusGraceMs?: number
}

export const DEFAULT_ASYNC_PRINT_FALLBACK_MS = 60_000
export const DEFAULT_ASYNC_PRINT_FOCUS_GRACE_MS = 1_500

export function isPrintMediaActive(): boolean {
  try {
    return typeof window !== 'undefined'
      && typeof window.matchMedia === 'function'
      && window.matchMedia('print').matches
  } catch {
    return false
  }
}

function normalizeNonNegativeMs(value: number | undefined, fallback: number): number {
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
    return value
  }
  return fallback
}

/**
 * Schedules guarded post-print cleanup for async WebView print dialogs
 * (WebView2 / WKWebView) where `window.print()` returns before the native
 * print preview closes.
 *
 * Immediate cleanup remains driven by `afterprint` and `matchMedia('print')`
 * transitions via `bindPrintMediaLifecycle`. This guard attaches `window.focus`
 * and `document.visibilitychange` recovery only after `focusGraceMs` so bogus
 * focus jitter when opening the native dialog cannot prematurely tear down the
 * print DOM, and keeps a long `fallbackMs` safety timeout as a last resort.
 */
export function scheduleAsyncPrintRestore(options: AsyncPrintRestoreOptions): () => void {
  if (typeof window === 'undefined') {
    return () => {}
  }

  const checkPrintMediaActive = options.isPrintMediaActive ?? isPrintMediaActive
  const fallbackMs = normalizeNonNegativeMs(options.fallbackMs, DEFAULT_ASYNC_PRINT_FALLBACK_MS)
  const focusGraceMs = normalizeNonNegativeMs(options.focusGraceMs, DEFAULT_ASYNC_PRINT_FOCUS_GRACE_MS)

  let cancelled = false
  let fallbackTimer: number | null = null
  let focusGraceTimer: number | null = null
  let focusListenersAttached = false

  const clearTimers = () => {
    if (fallbackTimer !== null) {
      window.clearTimeout(fallbackTimer)
      fallbackTimer = null
    }
    if (focusGraceTimer !== null) {
      window.clearTimeout(focusGraceTimer)
      focusGraceTimer = null
    }
  }

  const detachFocusListeners = () => {
    if (!focusListenersAttached) {
      return
    }
    focusListenersAttached = false
    window.removeEventListener('focus', onWindowFocus)
    if (typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', onVisibilityChange)
    }
  }

  const cancel = () => {
    if (cancelled) {
      return
    }
    cancelled = true
    clearTimers()
    detachFocusListeners()
  }

  const tryRestore = () => {
    if (cancelled || checkPrintMediaActive()) {
      return
    }
    cancel()
    options.onRestore()
  }

  const onWindowFocus = () => {
    tryRestore()
  }

  const onVisibilityChange = () => {
    if (typeof document !== 'undefined' && document.visibilityState !== 'visible') {
      return
    }
    tryRestore()
  }

  const attachFocusListeners = () => {
    if (cancelled || focusListenersAttached) {
      return
    }
    focusListenersAttached = true
    window.addEventListener('focus', onWindowFocus)
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', onVisibilityChange)
    }
  }

  if (focusGraceMs === 0) {
    attachFocusListeners()
  } else {
    focusGraceTimer = window.setTimeout(() => {
      focusGraceTimer = null
      attachFocusListeners()
    }, focusGraceMs)
  }

  fallbackTimer = window.setTimeout(() => {
    fallbackTimer = null
    tryRestore()
  }, fallbackMs)

  return cancel
}

export function bindPrintMediaLifecycle(handlers: PrintMediaLifecycleHandlers): () => void {
  const { onEnterPrint, onExitPrint } = handlers
  const onBeforePrint = onEnterPrint ? () => onEnterPrint() : null
  const onAfterPrint = () => onExitPrint()

  const printMediaQuery = typeof window !== 'undefined' && typeof window.matchMedia === 'function'
    ? window.matchMedia('print')
    : null

  const onPrintMediaChange = (event: MediaQueryListEvent) => {
    if (event.matches) {
      onEnterPrint?.()
    } else {
      onExitPrint()
    }
  }

  if (onBeforePrint) {
    window.addEventListener('beforeprint', onBeforePrint)
  }
  window.addEventListener('afterprint', onAfterPrint)
  printMediaQuery?.addEventListener?.('change', onPrintMediaChange)

  if (onEnterPrint && printMediaQuery?.matches) {
    onEnterPrint()
  }

  let unbound = false
  return () => {
    if (unbound) return
    unbound = true
    if (onBeforePrint) {
      window.removeEventListener('beforeprint', onBeforePrint)
    }
    window.removeEventListener('afterprint', onAfterPrint)
    printMediaQuery?.removeEventListener?.('change', onPrintMediaChange)
  }
}
