type SuperDocModule = typeof import('superdoc')

let cachedSuperdocPromise: Promise<SuperDocModule> | null = null

/**
 * Starts loading and compiling the `superdoc` chunk immediately and caches the
 * in-flight or resolved Promise so concurrent callers share a single load.
 * Rejections clear the cache so subsequent attempts can retry cleanly.
 */
export function preloadSuperdocModule(): Promise<SuperDocModule> {
  if (cachedSuperdocPromise === null) {
    cachedSuperdocPromise = import('superdoc').catch((error: unknown) => {
      cachedSuperdocPromise = null
      throw error
    })
  }
  return cachedSuperdocPromise
}

/**
 * Fire-and-forget warmup helper for entry points that open a Word document
 * before `WordSuperDocHost` mounts. Errors are logged at debug level and will
 * still surface when `WordSuperDocHost` awaits `preloadSuperdocModule()`.
 */
export function warmSuperdocModule(): void {
  void preloadSuperdocModule().catch((error: unknown) => {
    console.debug('[WordEditor] SuperDoc preload deferred:', error)
  })
}
