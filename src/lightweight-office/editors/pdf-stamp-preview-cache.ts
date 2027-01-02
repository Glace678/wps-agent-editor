import type { PdfAnnotationRecord, PdfNormalizedRect } from '../pdf/mupdf-protocol'
import { scheduleBlobUrlRevoke } from '../pdf/pdf-viewer-utils'

export const MAX_STAMP_PREVIEW_URLS = 24

export interface StampPreviewInFlightToken {
  readonly epoch: number
  readonly version: number
  readonly dimsKey: string
}

export function stampRectDimsKey(rect: PdfNormalizedRect): string {
  return `${Math.round(rect.width * 10000)}x${Math.round(rect.height * 10000)}`
}

export function bumpStampPreviewVersion(
  versions: Map<string, number>,
  annotationId: string,
): number {
  const next = (versions.get(annotationId) ?? 0) + 1
  versions.set(annotationId, next)
  return next
}

export function canCommitStampPreview<
  TClient,
  TStamp extends { rect: PdfNormalizedRect; pageIndex?: number },
>(params: {
  activeClient: TClient | null
  requestClient: TClient
  currentEpoch: number
  requestEpoch: number
  versions: ReadonlyMap<string, number>
  stampId: string
  requestVersion: number
  requestDimsKey: string
  liveStamp: TStamp | undefined
  mountedPages?: ReadonlySet<number>
}): boolean {
  if (params.activeClient !== params.requestClient) {
    return false
  }
  if (params.currentEpoch !== params.requestEpoch) {
    return false
  }
  if ((params.versions.get(params.stampId) ?? 0) !== params.requestVersion) {
    return false
  }
  if (!params.liveStamp) {
    return false
  }
  if (
    params.mountedPages !== undefined
    && (params.liveStamp.pageIndex === undefined || !params.mountedPages.has(params.liveStamp.pageIndex))
  ) {
    return false
  }
  if (stampRectDimsKey(params.liveStamp.rect) !== params.requestDimsKey) {
    return false
  }
  return true
}

export function reconcileInstalledStampPreviews(params: {
  records: readonly PdfAnnotationRecord[]
  mountedPages: ReadonlySet<number>
  previousUrls: ReadonlyMap<string, string>
  previousDims: ReadonlyMap<string, string>
  versions: Map<string, number>
  inFlight: Map<string, StampPreviewInFlightToken>
  maxEntries?: number
  createObjectUrl?: (png: ArrayBuffer) => string
  revokeBlobUrl?: (url: string) => void
}): {
  nextUrls: Map<string, string>
  nextDims: Map<string, string>
} {
  const {
    records,
    mountedPages,
    previousUrls,
    previousDims,
    versions,
    inFlight,
    maxEntries = MAX_STAMP_PREVIEW_URLS,
    createObjectUrl = (png: ArrayBuffer) => URL.createObjectURL(new Blob([png], { type: 'image/png' })),
    revokeBlobUrl = scheduleBlobUrlRevoke,
  } = params
  const nextUrls = new Map<string, string>()
  const nextDims = new Map<string, string>()
  const protectedIds = new Set<string>()
  const activeImageIds = new Set<string>()

  for (const record of records) {
    if (record.type !== 'image') continue
    activeImageIds.add(record.id)
    if (mountedPages.size === 0 ? record.pageIndex < 3 : mountedPages.has(record.pageIndex)) {
      protectedIds.add(record.id)
    }
    const dimsKey = stampRectDimsKey(record.rect)
    let previewUrl: string | undefined
    if (record.previewPng) {
      previewUrl = createObjectUrl(record.previewPng)
      bumpStampPreviewVersion(versions, record.id)
      inFlight.delete(record.id)
    } else {
      const cachedUrl = previousUrls.get(record.id)
      const cachedDims = previousDims.get(record.id)
      if (cachedUrl && (!cachedDims || cachedDims === dimsKey)) {
        previewUrl = cachedUrl
      } else if (cachedUrl) {
        bumpStampPreviewVersion(versions, record.id)
        inFlight.delete(record.id)
      } else {
        const pending = inFlight.get(record.id)
        if (pending && pending.dimsKey !== dimsKey) {
          bumpStampPreviewVersion(versions, record.id)
          inFlight.delete(record.id)
        }
      }
    }
    if (previewUrl) {
      nextUrls.set(record.id, previewUrl)
      nextDims.set(record.id, dimsKey)
    }
  }

  for (const [id, url] of previousUrls) {
    if (!activeImageIds.has(id)) {
      bumpStampPreviewVersion(versions, id)
      inFlight.delete(id)
    }
    if (nextUrls.get(id) !== url) revokeBlobUrl(url)
  }
  for (const id of [...inFlight.keys()]) {
    if (!activeImageIds.has(id)) {
      bumpStampPreviewVersion(versions, id)
      inFlight.delete(id)
    }
  }
  evictStampPreviewLru(nextUrls, protectedIds, maxEntries, revokeBlobUrl)
  for (const id of [...nextDims.keys()]) {
    if (!nextUrls.has(id)) nextDims.delete(id)
  }
  return { nextUrls, nextDims }
}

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
