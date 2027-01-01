export type MemoryTier = 'low' | 'medium' | 'high'

export interface CacheBudget {
  readonly maxEntries: number
  readonly maxBytes: number
  readonly maxEntryBytes?: number
}

export interface CacheBudgetTable {
  readonly low: CacheBudget
  readonly medium: CacheBudget
  readonly high: CacheBudget
}

const MIB = 1024 * 1024

/**
 * Classifies the host device into low / medium / high memory tiers using
 * `navigator.deviceMemory` (W3C Device Memory API, values in GiB capped at 8).
 *
 * Thresholds mirror Rust `classify_memory_tier` (`<= 4 GiB -> low`,
 * `<= 8 GiB -> medium`, `> 8 GiB -> high`, and unknown/missing -> `medium`)
 * so frontend and backend cache budgets stay aligned on 4 GiB, 8 GiB, and
 * macOS WKWebView hosts.
 */
export function detectMemoryTier(deviceMemoryGb?: number | null): MemoryTier {
  const reported = deviceMemoryGb !== undefined
    ? deviceMemoryGb
    : (typeof navigator !== 'undefined'
        ? (navigator as Navigator & { deviceMemory?: number }).deviceMemory
        : undefined)

  if (typeof reported !== 'number' || !Number.isFinite(reported) || reported <= 0) {
    return 'medium'
  }
  if (reported <= 4) return 'low'
  if (reported <= 8) return 'medium'
  return 'high'
}

export function resolveCacheBudget(
  table: CacheBudgetTable,
  deviceMemoryGb?: number | null,
): CacheBudget {
  return table[detectMemoryTier(deviceMemoryGb)]
}

/**
 * Frontend static cache ceilings scaled by memory tier:
 * - high   (> 8 GiB):               48 + 64 + 30 + 8 = 150 MiB (+ 80 MiB Rust = 230 MiB)
 * - medium (> 4–8 GiB or unknown):  24 + 32 + 15 + 4 =  75 MiB (+ 40 MiB Rust = 115 MiB)
 * - low    (<= 4 GiB):              12 + 16 +  8 + 2 =  38 MiB (+ 20 MiB Rust =  58 MiB)
 */
export const PREPARED_FILE_CACHE_BUDGETS: CacheBudgetTable = Object.freeze({
  low: Object.freeze({ maxEntries: 2, maxBytes: 12 * MIB, maxEntryBytes: 6 * MIB }),
  medium: Object.freeze({ maxEntries: 4, maxBytes: 24 * MIB, maxEntryBytes: 12 * MIB }),
  high: Object.freeze({ maxEntries: 6, maxBytes: 48 * MIB, maxEntryBytes: 24 * MIB }),
})

export const PDF_FONT_CACHE_BUDGETS: CacheBudgetTable = Object.freeze({
  low: Object.freeze({ maxEntries: 1, maxBytes: 16 * MIB }),
  medium: Object.freeze({ maxEntries: 2, maxBytes: 32 * MIB }),
  high: Object.freeze({ maxEntries: 4, maxBytes: 64 * MIB }),
})

export const XLSX_WORKBOOK_CACHE_BUDGETS: CacheBudgetTable = Object.freeze({
  low: Object.freeze({ maxEntries: 2, maxBytes: 8 * MIB, maxEntryBytes: 4 * MIB }),
  medium: Object.freeze({ maxEntries: 4, maxBytes: 15 * MIB, maxEntryBytes: 8 * MIB }),
  high: Object.freeze({ maxEntries: 8, maxBytes: 30 * MIB, maxEntryBytes: 15 * MIB }),
})

export const MONACO_MODEL_CACHE_BUDGETS: CacheBudgetTable = Object.freeze({
  low: Object.freeze({ maxEntries: 2, maxBytes: 2 * MIB }),
  medium: Object.freeze({ maxEntries: 4, maxBytes: 4 * MIB }),
  high: Object.freeze({ maxEntries: 8, maxBytes: 8 * MIB }),
})

export const AGENT_BRIDGE_SETTLED_CACHE_BUDGETS: CacheBudgetTable = Object.freeze({
  low: Object.freeze({ maxEntries: 32, maxBytes: 1 * MIB, maxEntryBytes: 256 * 1024 }),
  medium: Object.freeze({ maxEntries: 64, maxBytes: 2 * MIB, maxEntryBytes: 512 * 1024 }),
  high: Object.freeze({ maxEntries: 128, maxBytes: 4 * MIB, maxEntryBytes: 1 * MIB }),
})

export const PDF_PAGE_TEXT_CACHE_BUDGETS: CacheBudgetTable = Object.freeze({
  low: Object.freeze({ maxEntries: 64, maxBytes: 1 * MIB, maxEntryBytes: 256 * 1024 }),
  medium: Object.freeze({ maxEntries: 128, maxBytes: 2 * MIB, maxEntryBytes: 512 * 1024 }),
  high: Object.freeze({ maxEntries: 256, maxBytes: 4 * MIB, maxEntryBytes: 1 * MIB }),
})

export const PPT_MEDIA_CACHE_BUDGETS: CacheBudgetTable = Object.freeze({
  low: Object.freeze({ maxEntries: 16, maxBytes: 16 * MIB }),
  medium: Object.freeze({ maxEntries: 32, maxBytes: 32 * MIB }),
  high: Object.freeze({ maxEntries: 64, maxBytes: 64 * MIB }),
})

export const PPT_THUMBNAIL_LRU_CAPACITY: Readonly<Record<MemoryTier, number>> = Object.freeze({
  low: 12,
  medium: 20,
  high: 28,
})

export function getPptThumbnailLruCapacity(deviceMemoryGb?: number | null): number {
  return PPT_THUMBNAIL_LRU_CAPACITY[detectMemoryTier(deviceMemoryGb)]
}

export const PPT_HISTORY_BUDGETS: CacheBudgetTable = Object.freeze({
  low: Object.freeze({ maxEntries: 8, maxBytes: 16 * MIB }),
  medium: Object.freeze({ maxEntries: 14, maxBytes: 32 * MIB }),
  high: Object.freeze({ maxEntries: 20, maxBytes: 64 * MIB }),
})

export const PDF_RENDERED_BITMAP_BUDGETS: CacheBudgetTable = Object.freeze({
  low: Object.freeze({ maxEntries: 10, maxBytes: 32 * MIB }),
  medium: Object.freeze({ maxEntries: 16, maxBytes: 64 * MIB }),
  high: Object.freeze({ maxEntries: 20, maxBytes: 96 * MIB }),
})

export const PDF_WARM_WORKER_BUDGETS: CacheBudgetTable = Object.freeze({
  low: Object.freeze({ maxEntries: 4, maxBytes: 64 * MIB }),
  medium: Object.freeze({ maxEntries: 6, maxBytes: 96 * MIB }),
  high: Object.freeze({ maxEntries: 8, maxBytes: 128 * MIB }),
})

export const WORD_DETACHED_PAGE_CACHE_CAPACITY: Readonly<Record<MemoryTier, number>> = Object.freeze({
  low: 4,
  medium: 8,
  high: 16,
})

export function getWordDetachedPageCacheCapacity(deviceMemoryGb?: number | null): number {
  return WORD_DETACHED_PAGE_CACHE_CAPACITY[detectMemoryTier(deviceMemoryGb)]
}

export const WORD_STRUCTURE_INDEX_CACHE_CAPACITY: Readonly<Record<MemoryTier, number>> = Object.freeze({
  low: 4,
  medium: 8,
  high: 16,
})

export function getWordStructureIndexCacheCapacity(deviceMemoryGb?: number | null): number {
  return WORD_STRUCTURE_INDEX_CACHE_CAPACITY[detectMemoryTier(deviceMemoryGb)]
}

export const EXCEL_WORKBOOK_INDEX_CACHE_CAPACITY: Readonly<Record<MemoryTier, number>> = Object.freeze({
  low: 2,
  medium: 4,
  high: 8,
})

export function getExcelWorkbookIndexCacheCapacity(deviceMemoryGb?: number | null): number {
  return EXCEL_WORKBOOK_INDEX_CACHE_CAPACITY[detectMemoryTier(deviceMemoryGb)]
}

export const CACHE_IDLE_TTL_MS: Readonly<Record<MemoryTier, number>> = Object.freeze({
  low: 2 * 60 * 1000,
  medium: 5 * 60 * 1000,
  high: 10 * 60 * 1000,
})

export function getCacheIdleTtlMs(deviceMemoryGb?: number | null): number {
  return CACHE_IDLE_TTL_MS[detectMemoryTier(deviceMemoryGb)]
}
