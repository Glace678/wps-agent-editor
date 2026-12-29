import { onFileMutation, registerCacheEvictionParticipant } from '@/lib/cache-lifecycle'
import { pathKey } from '@/lib/path'
import type { PdfRotation } from '../pdf/mupdf-protocol'
import { clampZoom } from '../pdf/pdf-viewer-utils'

export type PdfViewLayout = 'single' | 'two'
export type PdfViewFitMode = 'custom' | 'page' | 'width'

export const DEFAULT_PDF_VIEW_STATE_CAPACITY = 64
export const DEFAULT_PDF_ZOOM = 1
export const DEFAULT_PDF_LAYOUT: PdfViewLayout = 'single'
export const DEFAULT_PDF_FIT_MODE: PdfViewFitMode = 'custom'

export interface PdfViewStateSnapshot {
  currentPage: number
  scrollTop: number
  scrollLeft: number
  rotation: PdfRotation
  layout: PdfViewLayout
  fitMode: PdfViewFitMode
  zoom: number
  organizerOpen?: boolean
}

export function createDefaultPdfViewState(): PdfViewStateSnapshot {
  return {
    currentPage: 1,
    scrollTop: 0,
    scrollLeft: 0,
    rotation: 0,
    layout: DEFAULT_PDF_LAYOUT,
    fitMode: DEFAULT_PDF_FIT_MODE,
    zoom: DEFAULT_PDF_ZOOM,
    organizerOpen: false,
  }
}

function normalizeRotation(rotation: PdfRotation): PdfRotation {
  const normalized = (((Math.round(rotation) % 360) + 360) % 360)
  if (normalized === 90 || normalized === 180 || normalized === 270) return normalized
  return 0
}

function sanitizeSnapshot(snapshot: PdfViewStateSnapshot): PdfViewStateSnapshot {
  const currentPage = Number.isFinite(snapshot.currentPage)
    ? Math.max(1, Math.round(snapshot.currentPage))
    : 1
  const scrollTop = Number.isFinite(snapshot.scrollTop) ? Math.max(0, snapshot.scrollTop) : 0
  const scrollLeft = Number.isFinite(snapshot.scrollLeft) ? Math.max(0, snapshot.scrollLeft) : 0
  const zoom = clampZoom(
    Number.isFinite(snapshot.zoom) ? Math.round(snapshot.zoom * 100) / 100 : DEFAULT_PDF_ZOOM,
  )
  return {
    currentPage,
    scrollTop,
    scrollLeft,
    rotation: normalizeRotation(snapshot.rotation),
    layout: snapshot.layout === 'two' ? 'two' : 'single',
    fitMode: snapshot.fitMode === 'page' || snapshot.fitMode === 'width' ? snapshot.fitMode : 'custom',
    zoom,
    organizerOpen: Boolean(snapshot.organizerOpen),
  }
}

export function clampPdfPage(page: number, totalPages: number): number {
  if (totalPages <= 0) return 1
  const rounded = Number.isFinite(page) ? Math.round(page) : 1
  return Math.min(Math.max(rounded, 1), totalPages)
}

export function computeRestoredPdfPageTargets(
  savedPage: number,
  totalPages: number,
): { currentPage: number; visiblePages: number[]; renderTargets: number[] } {
  if (totalPages <= 0) {
    return { currentPage: 1, visiblePages: [], renderTargets: [] }
  }
  const currentPage = clampPdfPage(savedPage, totalPages)
  const activeIdx = currentPage - 1
  const renderTargets: number[] = [activeIdx]
  for (let delta = 1; delta <= 2; delta += 1) {
    if (activeIdx + delta < totalPages) renderTargets.push(activeIdx + delta)
    if (activeIdx - delta >= 0) renderTargets.push(activeIdx - delta)
  }
  return {
    currentPage,
    visiblePages: [activeIdx],
    renderTargets,
  }
}

interface PdfViewStateEntry {
  snapshot: PdfViewStateSnapshot
  lastAccessedAt: number
}

/**
 * Bounded LRU cache of per-file PDF reading/view state keyed by normalized path.
 * Preserves per-tab reading position, rotation, layout, fit mode, and zoom across
 * PDF-to-PDF tab switches and unmount/remount cycles without retaining MuPDF workers.
 */
export class PdfViewStateCache {
  readonly maxEntries: number
  private readonly entries = new Map<string, PdfViewStateEntry>()

  constructor(maxEntries = DEFAULT_PDF_VIEW_STATE_CAPACITY) {
    this.maxEntries = Math.max(1, Math.floor(maxEntries))
  }

  get size(): number {
    return this.entries.size
  }

  keys(): string[] {
    return [...this.entries.keys()]
  }

  get(filePath: string, now = Date.now()): PdfViewStateSnapshot | undefined {
    if (!filePath) return undefined
    const key = pathKey(filePath)
    const hit = this.entries.get(key)
    if (!hit) return undefined
    // Promote to most recently used.
    this.entries.delete(key)
    hit.lastAccessedAt = now
    this.entries.set(key, hit)
    return { ...hit.snapshot }
  }

  peek(filePath: string): PdfViewStateSnapshot | undefined {
    if (!filePath) return undefined
    const hit = this.entries.get(pathKey(filePath))
    return hit ? { ...hit.snapshot } : undefined
  }

  set(filePath: string, snapshot: PdfViewStateSnapshot, now = Date.now()): void {
    if (!filePath) return
    const key = pathKey(filePath)
    const sanitized = sanitizeSnapshot(snapshot)
    if (this.entries.has(key)) {
      this.entries.delete(key)
    }
    this.entries.set(key, { snapshot: sanitized, lastAccessedAt: now })
    while (this.entries.size > this.maxEntries) {
      const oldestKey = this.entries.keys().next().value
      if (oldestKey === undefined) break
      this.entries.delete(oldestKey)
    }
  }

  delete(filePath: string): boolean {
    if (!filePath) return false
    return this.entries.delete(pathKey(filePath))
  }

  evictIdle(maxAgeMs: number, now = Date.now()): number {
    if (!Number.isFinite(maxAgeMs) || maxAgeMs < 0) return 0
    let evicted = 0
    for (const [key, entry] of [...this.entries.entries()]) {
      if (now - entry.lastAccessedAt >= maxAgeMs) {
        this.entries.delete(key)
        evicted += 1
      }
    }
    while (this.entries.size > this.maxEntries) {
      const oldestKey = this.entries.keys().next().value
      if (oldestKey === undefined) break
      this.entries.delete(oldestKey)
      evicted += 1
    }
    return evicted
  }

  clear(): void {
    this.entries.clear()
  }
}

export const pdfViewStateCache = new PdfViewStateCache(DEFAULT_PDF_VIEW_STATE_CAPACITY)

onFileMutation((filePath) => {
  pdfViewStateCache.delete(filePath)
})

registerCacheEvictionParticipant({
  id: 'pdfViewStateCache',
  evictIdle: (maxAgeMs, now) => pdfViewStateCache.evictIdle(maxAgeMs, now),
  clear: () => {
    pdfViewStateCache.clear()
  },
})
