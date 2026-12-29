export const MAX_ORGANIZER_THUMBNAILS = 40

export interface RenderedOrganizerThumbnail {
  bitmap?: ImageBitmap
  rgba?: ArrayBuffer
  width: number
  height: number
  /** Monotonic per-render identifier so canvas blits detect replacements. */
  renderId: number
}

export function releaseOrganizerThumbnail(
  rendered: RenderedOrganizerThumbnail | null | undefined,
): void {
  if (!rendered) return
  if (rendered.bitmap && typeof rendered.bitmap.close === 'function') {
    try {
      rendered.bitmap.close()
    } catch {
      // Ignore already-closed ImageBitmap instances.
    }
  }
  rendered.bitmap = undefined
  rendered.rgba = undefined
}

export function touchOrganizerThumbnailLru(
  cache: Map<number, RenderedOrganizerThumbnail>,
  pageIndex: number,
): RenderedOrganizerThumbnail | undefined {
  const hit = cache.get(pageIndex)
  if (!hit) return undefined
  cache.delete(pageIndex)
  cache.set(pageIndex, hit)
  return hit
}

export function evictOrganizerThumbnailLru(
  cache: Map<number, RenderedOrganizerThumbnail>,
  protectedIndices: ReadonlySet<number>,
  maxEntries = MAX_ORGANIZER_THUMBNAILS,
): boolean {
  const cap = Math.max(1, maxEntries)
  if (cache.size <= cap) return false
  let changed = false
  for (const [index, entry] of cache) {
    if (cache.size <= cap) break
    if (protectedIndices.has(index)) continue
    releaseOrganizerThumbnail(entry)
    cache.delete(index)
    changed = true
  }
  return changed
}

export function setOrganizerThumbnailLru(
  cache: Map<number, RenderedOrganizerThumbnail>,
  pageIndex: number,
  entry: RenderedOrganizerThumbnail,
  protectedIndices: ReadonlySet<number>,
  maxEntries = MAX_ORGANIZER_THUMBNAILS,
): void {
  const prev = cache.get(pageIndex)
  if (prev && prev !== entry) {
    releaseOrganizerThumbnail(prev)
  }
  cache.delete(pageIndex)
  cache.set(pageIndex, entry)
  evictOrganizerThumbnailLru(cache, protectedIndices, maxEntries)
}

export function deleteOrganizerThumbnailLru(
  cache: Map<number, RenderedOrganizerThumbnail>,
  pageIndex: number,
): boolean {
  const existing = cache.get(pageIndex)
  if (!existing) return false
  releaseOrganizerThumbnail(existing)
  cache.delete(pageIndex)
  return true
}

export function clearOrganizerThumbnailLru(
  cache: Map<number, RenderedOrganizerThumbnail>,
): boolean {
  if (cache.size === 0) return false
  for (const entry of cache.values()) {
    releaseOrganizerThumbnail(entry)
  }
  cache.clear()
  return true
}
