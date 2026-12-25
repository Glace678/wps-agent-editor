import type { Sheet } from '@fortune-sheet/core'
import {
  resolveCacheBudget,
  XLSX_WORKBOOK_CACHE_BUDGETS,
} from '@/lib/memory-tier'
import { registerCacheEvictionParticipant } from '@/lib/cache-lifecycle'
import type { FileBaselineStat } from './save-conflict'

const ESTIMATED_BYTES_PER_CELL = 256
const ESTIMATED_SHEET_BASE_BYTES = 4096

function currentWorkbookCacheBudget() {
  const budget = resolveCacheBudget(XLSX_WORKBOOK_CACHE_BUDGETS)
  return {
    maxWorkbooks: budget.maxEntries,
    maxCacheBytes: budget.maxBytes,
    maxSingleWorkbookBytes: budget.maxEntryBytes ?? budget.maxBytes,
  }
}

interface CachedWorkbookEntry {
  size: number
  modifiedAt: number | null
  sheets: Sheet[]
  fingerprint?: string
  estimatedBytes: number
  lastAccessedAt: number
}

export interface CachedWorkbookHit {
  sheets: Sheet[]
  fingerprint?: string
}

const workbookCache = new Map<string, CachedWorkbookEntry>()
let totalCachedBytes = 0

function isWindowsPlatform(): boolean {
  if (typeof navigator !== 'undefined' && typeof navigator.platform === 'string') {
    return /win/i.test(navigator.platform)
  }
  return typeof process !== 'undefined' && process.platform === 'win32'
}

export function normalizeWorkbookCacheKey(filePath: string): string {
  const normalized = filePath.replaceAll('\\', '/')
  return isWindowsPlatform() ? normalized.toLowerCase() : normalized
}

export function estimateWorkbookSheetsBytes(sheets: readonly Sheet[]): number {
  let bytes = 0
  for (const sheet of sheets) {
    bytes += ESTIMATED_SHEET_BASE_BYTES
    bytes += (sheet.celldata?.length ?? 0) * ESTIMATED_BYTES_PER_CELL
    if (Array.isArray(sheet.config?.borderInfo)) {
      bytes += sheet.config.borderInfo.length * 160
    }
    if (Array.isArray(sheet.images)) {
      for (const image of sheet.images) {
        const src = (image as { src?: unknown })?.src
        if (typeof src === 'string') bytes += src.length * 2
      }
    }
  }
  return bytes
}

function cloneSheetsSnapshot(sheets: readonly Sheet[]): Sheet[] {
  if (typeof structuredClone === 'function') {
    return structuredClone(sheets) as Sheet[]
  }
  return JSON.parse(JSON.stringify(sheets)) as Sheet[]
}

function evictOldestIfNeeded(incomingBytes: number): void {
  const { maxWorkbooks, maxCacheBytes } = currentWorkbookCacheBudget()
  while (
    workbookCache.size > 0
    && (workbookCache.size >= maxWorkbooks
      || totalCachedBytes + incomingBytes > maxCacheBytes)
  ) {
    const oldestKey = workbookCache.keys().next().value
    if (oldestKey === undefined) break
    const oldest = workbookCache.get(oldestKey)
    workbookCache.delete(oldestKey)
    if (oldest) totalCachedBytes = Math.max(0, totalCachedBytes - oldest.estimatedBytes)
  }
}

/** Fast synchronous check so cold opens can parallelize `stat` and buffer read. */
export function hasCachedWorkbookSheets(filePath: string): boolean {
  return workbookCache.has(normalizeWorkbookCacheKey(filePath))
}

/**
 * Look up a stat-validated parsed workbook snapshot (and optional cached
 * content fingerprint). Returns a fresh clone so Fortune Sheet's in-place
 * mutations never corrupt the cached clean snapshot.
 */
export function getCachedWorkbookEntry(
  filePath: string,
  stat: FileBaselineStat | null | undefined,
): CachedWorkbookHit | null {
  if (!stat || stat.modifiedAt == null) return null
  const key = normalizeWorkbookCacheKey(filePath)
  const entry = workbookCache.get(key)
  if (!entry) return null
  if (entry.size !== stat.size || entry.modifiedAt !== stat.modifiedAt) {
    workbookCache.delete(key)
    totalCachedBytes = Math.max(0, totalCachedBytes - entry.estimatedBytes)
    return null
  }
  // Refresh LRU recency and idle timestamp.
  entry.lastAccessedAt = Date.now()
  workbookCache.delete(key)
  workbookCache.set(key, entry)
  return {
    sheets: cloneSheetsSnapshot(entry.sheets),
    fingerprint: entry.fingerprint,
  }
}

export function getCachedWorkbookSheets(
  filePath: string,
  stat: FileBaselineStat | null | undefined,
): Sheet[] | null {
  return getCachedWorkbookEntry(filePath, stat)?.sheets ?? null
}

/**
 * Store a clean parsed workbook snapshot (before Fortune Sheet mutates it)
 * under the file's `(normalizedPath, size, modifiedAt)` stat signature.
 */
export function setCachedWorkbookSheets(
  filePath: string,
  stat: FileBaselineStat | null | undefined,
  sheets: readonly Sheet[],
  fingerprint?: string,
): void {
  if (!stat || stat.modifiedAt == null || sheets.length === 0) return
  const estimatedBytes = estimateWorkbookSheetsBytes(sheets)
  const { maxSingleWorkbookBytes, maxCacheBytes } = currentWorkbookCacheBudget()
  if (estimatedBytes > maxSingleWorkbookBytes || estimatedBytes > maxCacheBytes) return

  const key = normalizeWorkbookCacheKey(filePath)
  const previous = workbookCache.get(key)
  if (previous) {
    workbookCache.delete(key)
    totalCachedBytes = Math.max(0, totalCachedBytes - previous.estimatedBytes)
  }

  evictOldestIfNeeded(estimatedBytes)
  workbookCache.set(key, {
    size: stat.size,
    modifiedAt: stat.modifiedAt,
    sheets: cloneSheetsSnapshot(sheets),
    fingerprint,
    estimatedBytes,
    lastAccessedAt: Date.now(),
  })
  totalCachedBytes += estimatedBytes
}

export function invalidateCachedWorkbookSheets(filePath: string): void {
  const key = normalizeWorkbookCacheKey(filePath)
  const existing = workbookCache.get(key)
  if (!existing) return
  workbookCache.delete(key)
  totalCachedBytes = Math.max(0, totalCachedBytes - existing.estimatedBytes)
}

export function evictIdleWorkbookSheetsCache(maxAgeMs: number, now: number = Date.now()): number {
  let evicted = 0
  for (const [key, entry] of [...workbookCache.entries()]) {
    if (now - entry.lastAccessedAt >= maxAgeMs) {
      workbookCache.delete(key)
      totalCachedBytes = Math.max(0, totalCachedBytes - entry.estimatedBytes)
      evicted += 1
    }
  }
  return evicted
}

export function clearWorkbookSheetsCache(): void {
  workbookCache.clear()
  totalCachedBytes = 0
}

registerCacheEvictionParticipant({
  id: 'xlsxWorkbookCache',
  evictIdle: evictIdleWorkbookSheetsCache,
  clear: clearWorkbookSheetsCache,
})

export function getWorkbookSheetsCacheStats(): { entries: number; estimatedBytes: number } {
  return { entries: workbookCache.size, estimatedBytes: totalCachedBytes }
}
