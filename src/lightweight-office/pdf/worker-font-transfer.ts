import { standaloneBuffer } from './pdf-viewer-utils'

type ReadFont = (fontId: string) => Promise<Uint8Array>
type FontState = { installed: Set<string>; reading: Map<string, Promise<Uint8Array>> }

export interface FontByteCacheOptions {
  maxEntries?: number
  maxBytes?: number
}

export interface CachedFontReader {
  (fontId: string): Promise<Uint8Array>
  clear: () => void
  readonly size: number
  readonly totalBytes: number
}

/**
 * Bounded LRU cache for raw system font bytes shared across PDF tabs/reloads.
 * Deduplicates concurrent reads and never caches rejected reads.
 */
export function createCachedFontReader(
  readFont: ReadFont,
  options?: FontByteCacheOptions,
): CachedFontReader {
  const maxEntries = Math.max(1, options?.maxEntries ?? 4)
  const maxBytes = Math.max(1024, options?.maxBytes ?? 64 * 1024 * 1024)
  const cache = new Map<string, Uint8Array>()
  const inFlight = new Map<string, Promise<Uint8Array>>()
  let currentBytes = 0

  const evictIfNeeded = () => {
    while (cache.size > maxEntries || (currentBytes > maxBytes && cache.size > 1)) {
      const oldest = cache.entries().next()
      if (oldest.done) break
      cache.delete(oldest.value[0])
      currentBytes -= oldest.value[1].byteLength
    }
  }

  const reader = async function readCachedFont(fontId: string): Promise<Uint8Array> {
    const cached = cache.get(fontId)
    if (cached) {
      cache.delete(fontId)
      cache.set(fontId, cached)
      return cached
    }
    let pending = inFlight.get(fontId)
    if (!pending) {
      pending = readFont(fontId).then((bytes) => {
        if (bytes.byteLength > 0 && bytes.byteLength <= maxBytes) {
          const prev = cache.get(fontId)
          if (prev) {
            cache.delete(fontId)
            currentBytes -= prev.byteLength
          }
          cache.set(fontId, bytes)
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
  Object.defineProperty(reader, 'size', { get: () => cache.size })
  Object.defineProperty(reader, 'totalBytes', { get: () => currentBytes })
  return reader
}

// Worker installation belongs to a document's actual worker, not to its pane.
// Keep source bytes only until the in-flight operations using them have settled.
export function createWorkerFontTransfer(readFont: ReadFont) {
  const workers = new WeakMap<object, FontState>()
  return async function withWorkerFont<T>(
    owner: object,
    fontId: string,
    apply: (bytes?: ArrayBuffer) => Promise<T>,
  ): Promise<T> {
    if (fontId.startsWith('builtin:')) return apply()
    let state = workers.get(owner)
    if (!state) {
      state = { installed: new Set(), reading: new Map() }
      workers.set(owner, state)
    }
    if (state.installed.has(fontId)) return apply()
    let request = state.reading.get(fontId)
    if (!request) {
      request = readFont(fontId)
      state.reading.set(fontId, request)
    }
    try {
      // Each postMessage owns a separate transferable. Never detach the shared read.
      const result = await apply(standaloneBuffer(await request))
      state.installed.add(fontId)
      return result
    } finally {
      if (state.reading.get(fontId) === request) state.reading.delete(fontId)
    }
  }
}
