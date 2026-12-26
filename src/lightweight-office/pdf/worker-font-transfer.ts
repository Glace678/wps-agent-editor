import { standaloneBuffer } from './pdf-viewer-utils'

type ReadFont = (fontId: string) => Promise<Uint8Array>
type FontState = { installed: Set<string>; reading: Map<string, Promise<Uint8Array>> }

export interface FontByteCacheOptions {
  maxEntries?: number
  maxBytes?: number
  getBudget?: () => { maxEntries: number; maxBytes: number }
}

export interface CachedFontReader {
  (fontId: string): Promise<Uint8Array>
  clear: () => void
  evictIdle: (maxAgeMs: number, now?: number) => number
  readonly size: number
  readonly totalBytes: number
}

interface CachedFontEntry {
  bytes: Uint8Array
  lastAccessedAt: number
}

/**
 * Bounded LRU cache for raw system font bytes shared across PDF tabs/reloads.
 * Deduplicates concurrent reads and never caches rejected reads.
 */
export function createCachedFontReader(
  readFont: ReadFont,
  options?: FontByteCacheOptions,
): CachedFontReader {
  const fallbackMaxEntries = Math.max(1, options?.maxEntries ?? 4)
  const fallbackMaxBytes = Math.max(1024, options?.maxBytes ?? 64 * 1024 * 1024)
  const resolveBudget = () => {
    const resolved = options?.getBudget?.()
    return {
      maxEntries: Math.max(1, resolved?.maxEntries ?? fallbackMaxEntries),
      maxBytes: Math.max(1024, resolved?.maxBytes ?? fallbackMaxBytes),
    }
  }
  const cache = new Map<string, CachedFontEntry>()
  const inFlight = new Map<string, Promise<Uint8Array>>()
  let currentBytes = 0

  const evictIfNeeded = () => {
    const { maxEntries, maxBytes } = resolveBudget()
    while (cache.size > maxEntries || (currentBytes > maxBytes && cache.size > 1)) {
      const oldest = cache.entries().next()
      if (oldest.done) break
      cache.delete(oldest.value[0])
      currentBytes = Math.max(0, currentBytes - oldest.value[1].bytes.byteLength)
    }
  }

  const reader = async function readCachedFont(fontId: string): Promise<Uint8Array> {
    const cached = cache.get(fontId)
    if (cached) {
      cached.lastAccessedAt = Date.now()
      cache.delete(fontId)
      cache.set(fontId, cached)
      return cached.bytes
    }
    let pending = inFlight.get(fontId)
    if (!pending) {
      pending = readFont(fontId).then((bytes) => {
        const { maxBytes } = resolveBudget()
        if (bytes.byteLength > 0 && bytes.byteLength <= maxBytes) {
          const prev = cache.get(fontId)
          if (prev) {
            cache.delete(fontId)
            currentBytes = Math.max(0, currentBytes - prev.bytes.byteLength)
          }
          cache.set(fontId, { bytes, lastAccessedAt: Date.now() })
          currentBytes += bytes.byteLength
          evictIfNeeded()
        }
        return bytes
      }).finally(() => {
        if (inFlight.get(fontId) === pending) inFlight.delete(fontId)
      })
      inFlight.set(fontId, pending)
    }
    return pending
  } as CachedFontReader

  reader.clear = () => {
    cache.clear()
    currentBytes = 0
  }
  reader.evictIdle = (maxAgeMs: number, now: number = Date.now()) => {
    let evicted = 0
    for (const [fontId, entry] of [...cache.entries()]) {
      if (now - entry.lastAccessedAt >= maxAgeMs) {
        cache.delete(fontId)
        currentBytes = Math.max(0, currentBytes - entry.bytes.byteLength)
        evicted += 1
      }
    }
    return evicted
  }
  Object.defineProperty(reader, 'size', { get: () => cache.size })
  Object.defineProperty(reader, 'totalBytes', { get: () => currentBytes })
  return reader
}

export function isFontDataRequiredError(error: unknown): boolean {
  return error !== null
    && typeof error === 'object'
    && 'code' in error
    && (error as { code?: unknown }).code === 'font-data-required'
}

export interface WorkerFontTransfer {
  <T>(
    owner: object,
    fontId: string,
    apply: (bytes?: ArrayBuffer) => Promise<T>,
  ): Promise<T>
  withFonts: <T>(
    owner: object,
    fontIds: readonly string[],
    apply: (bytesByFontId: Map<string, ArrayBuffer>) => Promise<T>,
  ) => Promise<T>
  invalidate: (owner: object, fontId?: string) => void
}

// Worker installation belongs to a document's actual worker, not to its pane.
// Keep source bytes only until the in-flight operations using them have settled.
// When the worker evicts a font from its LRU cache and responds with
// `font-data-required`, drop the stale installation marker and retry once with
// freshly cloned transferable font bytes.
export function createWorkerFontTransfer(readFont: ReadFont): WorkerFontTransfer {
  const workers = new WeakMap<object, FontState>()

  const getOrCreateState = (owner: object): FontState => {
    let state = workers.get(owner)
    if (!state) {
      state = { installed: new Set(), reading: new Map() }
      workers.set(owner, state)
    }
    return state
  }

  const readTransferable = async (state: FontState, fontId: string): Promise<ArrayBuffer> => {
    let request = state.reading.get(fontId)
    if (!request) {
      request = readFont(fontId)
      state.reading.set(fontId, request)
    }
    try {
      // Each postMessage owns a separate transferable. Never detach the shared read.
      return standaloneBuffer(await request)
    } finally {
      if (state.reading.get(fontId) === request) state.reading.delete(fontId)
    }
  }

  const withFonts = async <T>(
    owner: object,
    fontIds: readonly string[],
    apply: (bytesByFontId: Map<string, ArrayBuffer>) => Promise<T>,
  ): Promise<T> => {
    const customIds = [...new Set(fontIds.filter((id) => !id.startsWith('builtin:')))]
    if (customIds.length === 0) return apply(new Map())
    const state = getOrCreateState(owner)
    const assumedInstalled = customIds.filter((id) => state.installed.has(id))
    const missing = customIds.filter((id) => !state.installed.has(id))

    const initialBytes = new Map<string, ArrayBuffer>()
    if (missing.length > 0) {
      const loaded = await Promise.all(missing.map(async (id) => [id, await readTransferable(state, id)] as const))
      for (const [id, buf] of loaded) initialBytes.set(id, buf)
    }

    try {
      const result = await apply(initialBytes)
      for (const id of customIds) state.installed.add(id)
      return result
    } catch (error) {
      if (!isFontDataRequiredError(error) || assumedInstalled.length === 0) {
        throw error
      }
      // At least one font we assumed was cached on the worker was evicted by
      // its LRU cap. Clear our markers and retry once with fresh buffers for
      // all custom fonts in this request (prior buffers may have been detached).
      for (const id of customIds) state.installed.delete(id)
      const retryBytes = new Map<string, ArrayBuffer>()
      const reloaded = await Promise.all(customIds.map(async (id) => [id, await readTransferable(state, id)] as const))
      for (const [id, buf] of reloaded) retryBytes.set(id, buf)
      const result = await apply(retryBytes)
      for (const id of customIds) state.installed.add(id)
      return result
    }
  }

  const withWorkerFont = async function withWorkerFont<T>(
    owner: object,
    fontId: string,
    apply: (bytes?: ArrayBuffer) => Promise<T>,
  ): Promise<T> {
    if (fontId.startsWith('builtin:')) return apply()
    return withFonts(owner, [fontId], (bytesByFontId) => apply(bytesByFontId.get(fontId)))
  } as WorkerFontTransfer

  withWorkerFont.withFonts = withFonts
  withWorkerFont.invalidate = (owner: object, fontId?: string) => {
    const state = workers.get(owner)
    if (!state) return
    if (fontId === undefined) state.installed.clear()
    else state.installed.delete(fontId)
  }

  return withWorkerFont
}
