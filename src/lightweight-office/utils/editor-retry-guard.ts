export interface MutableRefLike<T> {
  current: T
}

export interface GuardedEditorRetryOptions<TKey> {
  capturedKey: TKey
  retryingKeyRef: MutableRefLike<TKey | null>
  onBeforeProbe?: () => void
  probeDependencies: () => Promise<void>
  onProbeError: (error: unknown) => void
  isMounted: () => boolean
  isIdentityCurrent: () => boolean
  onCommitReload: () => void
}

/**
 * Runs a load-failure retry that awaits `probeDependencies()` before bumping a
 * reload/retry token, preventing:
 * 1. Re-entrant clicks for the same failed load attempt (`retryingKeyRef`),
 *    without blocking retries on a different tab if the user switches tabs.
 * 2. Stale probe completions from reloading a newly switched tab or updating
 *    state after unmount (`isMounted() && isIdentityCurrent()`).
 */
export async function runGuardedEditorRetry<TKey>(
  options: GuardedEditorRetryOptions<TKey>,
): Promise<boolean> {
  const {
    capturedKey,
    retryingKeyRef,
    onBeforeProbe,
    probeDependencies,
    onProbeError,
    isMounted,
    isIdentityCurrent,
    onCommitReload,
  } = options

  if (retryingKeyRef.current === capturedKey) {
    return false
  }
  retryingKeyRef.current = capturedKey

  try {
    if (onBeforeProbe) {
      onBeforeProbe()
    }
    try {
      await probeDependencies()
    } catch (probeError) {
      onProbeError(probeError)
    }
    if (!isMounted() || !isIdentityCurrent()) {
      return false
    }
    onCommitReload()
    return true
  } finally {
    if (retryingKeyRef.current === capturedKey) {
      retryingKeyRef.current = null
    }
  }
}

/**
 * Consumes a one-shot path-scoped cache-bypass marker for `ExcelEditor`.
 * Returns `true` only when the marker matches `filePath`, and always clears
 * the ref so an abandoned reload never disables cache for subsequent tabs.
 */
export function consumeExcelCacheBypass(
  bypassCachePathRef: MutableRefLike<string | null>,
  filePath: string,
): boolean {
  const shouldBypass = bypassCachePathRef.current === filePath
  bypassCachePathRef.current = null
  return shouldBypass
}
