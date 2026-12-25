import { AppError } from './app-error'
import { desktopTransport } from './transport'

export type DesktopEventErrorPhase = 'listen' | 'callback'

export interface SubscribeDesktopEventOptions {
  onError?: (
    error: AppError,
    context: { channel: string; phase: DesktopEventErrorPhase },
  ) => void
}

/**
 * Adapt Tauri's asynchronous listener registration to a synchronous cleanup
 * contract (used by React effects). Cleanup is safe even when the component
 * unmounts before Tauri finishes registering the listener: the `disposed` flag
 * swallows the then-arriving unlisten, and registration/callback failures are
 * isolated, logged, and optionally forwarded to `options.onError`.
 *
 * Single source of truth for the shell (review R1): previously this race-adaptive
 * logic existed twice — here inlined in desktop.ts and re-implemented in
 * lib/desktop-events.ts. lib/desktop-events.ts is now a thin re-export shim;
 * platform must never import from lib.
 */
export function subscribeDesktopEvent<T>(
  channel: string,
  callback: (payload: T) => void,
  options?: SubscribeDesktopEventOptions,
): () => void {
  // The web preview has no native events. A real desktop registration failure
  // still goes through the logged rejection path below.
  if (desktopTransport.runtime === 'web') return () => undefined
  let disposed = false
  let unlisten: (() => void) | undefined

  const reportError = (phase: DesktopEventErrorPhase, error: unknown): void => {
    const appError = AppError.from(error)
    const message = phase === 'listen'
      ? `[desktop-event] Failed to listen to ${channel}`
      : `[desktop-event] Handler failed for ${channel}`
    console.error(message, appError)
    if (!options?.onError) return
    try {
      options.onError(appError, { channel, phase })
    } catch (hookError: unknown) {
      console.error(`[desktop-event] onError hook failed for ${channel}`, AppError.from(hookError))
    }
  }

  void desktopTransport.listen<T>(channel, (payload) => {
    if (disposed) return
    try {
      const result = callback(payload)
      if (result !== undefined && result !== null && typeof (result as PromiseLike<unknown>).then === 'function') {
        void Promise.resolve(result).catch((error: unknown) => {
          reportError('callback', error)
        })
      }
    } catch (error: unknown) {
      reportError('callback', error)
    }
  }).then((dispose) => {
    if (disposed) {
      dispose()
    } else {
      unlisten = dispose
    }
  }).catch((error: unknown) => {
    reportError('listen', error)
  })

  return () => {
    if (disposed) return
    disposed = true
    const dispose = unlisten
    unlisten = undefined
    dispose?.()
  }
}
