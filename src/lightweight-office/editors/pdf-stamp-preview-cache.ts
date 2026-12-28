import { scheduleBlobUrlRevoke } from '../pdf/pdf-viewer-utils'

export const MAX_STAMP_PREVIEW_URLS = 24

/**
 * Touch an existing Stamp preview URL as most-recently-used.
 */
export function touchStampPreviewLru(
  cache: Map<string, string>,
  annotationId: string,
): string | undefined {
  const url = cache.get(annotationId)
  if (url === undefined) return undefined
  cache.delete(annotationId)
  cache.set(annotationId, url)
  return url
}

/**
 * Evict least-recently-used off-screen Stamp preview URLs until the cache size
 * is within `maxEntries`, while always preserving currently visible/mounted
 * Stamp IDs in `protectedIds`.
 */
export function evictStampPreviewLru(
  cache: Map<string, string>,
  protectedIds: ReadonlySet<string>,
  maxEntries = MAX_STAMP_PREVIEW_URLS,
  revokeBlobUrl: (url: string) => void = scheduleBlobUrlRevoke,
): boolean {
  const cap = Math.max(1, maxEntries)
  if (cache.size <= cap) return false
  let changed = false
  for (const [id, url] of cache) {
    if (cache.size <= cap) break
    if (protectedIds.has(id)) continue
    cache.delete(id)
    revokeBlobUrl(url)
    changed = true
  }
  return changed
}

/**
 * Insert or replace a Stamp preview URL as MRU, revoke any superseded URL for
 * the same annotation, and enforce the viewport-aware LRU cap.
 */
export function setStampPreviewLru(
  cache: Map<string, string>,
  annotationId: string,
  url: string,
  protectedIds: ReadonlySet<string>,
  maxEntries = MAX_STAMP_PREVIEW_URLS,
  revokeBlobUrl: (url: string) => void = scheduleBlobUrlRevoke,
): void {
  const existing = cache.get(annotationId)
  if (existing && existing !== url) {
    revokeBlobUrl(existing)
  }
  cache.delete(annotationId)
  cache.set(annotationId, url)
  evictStampPreviewLru(cache, protectedIds, maxEntries, revokeBlobUrl)
}

/**
 * Evict and revoke every Stamp preview Blob URL whose annotation ID is not in
 * `protectedIds`. Returns the number of revoked entries.
 */
export function evictOffscreenStampPreviews(
  cache: Map<string, string>,
  protectedIds: ReadonlySet<string>,
  revokeBlobUrl: (url: string) => void = scheduleBlobUrlRevoke,
): number {
  let evicted = 0
  for (const [id, url] of [...cache.entries()]) {
    if (protectedIds.has(id)) continue
    cache.delete(id)
    revokeBlobUrl(url)
    evicted += 1
  }
  return evicted
}
