import type { Sheet } from '@fortune-sheet/core'
import type { FileBaselineStat } from './save-conflict'

const MAX_CACHED_WORKBOOKS = 8
const MAX_CACHE_BYTES = 30 * 1024 * 1024
const MAX_SINGLE_WORKBOOK_BYTES = 15 * 1024 * 1024
const ESTIMATED_BYTES_PER_CELL = 256
const ESTIMATED_SHEET_BASE_BYTES = 4096
const ESTIMATED_BYTES_PER_BORDER = 160
const ESTIMATED_BYTES_PER_DATA_VERIFICATION = 384
const ESTIMATED_BYTES_PER_HYPERLINK = 256
const ESTIMATED_BYTES_PER_MERGE = 128
const ESTIMATED_BYTES_PER_CONDITION_FORMAT = 384
const ESTIMATED_BYTES_PER_FILTER = 256
const ESTIMATED_BYTES_PER_CALC_CHAIN = 128

interface PendingCloneTask {
  cancelled: boolean
  entry: CachedWorkbookEntry | null
}

interface CachedWorkbookEntry {
  size: number
  modifiedAt: number | null
  sheets: Sheet[]
  fingerprint?: string
  estimatedBytes: number
  pendingClone: PendingCloneTask | null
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

function countRecordEntries(value: unknown): number {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return 0
  return Object.keys(value).length
}

export function estimateWorkbookSheetsBytes(sheets: readonly Sheet[]): number {
  let bytes = 0
  for (const sheet of sheets) {
    bytes += ESTIMATED_SHEET_BASE_BYTES
    bytes += (sheet.celldata?.length ?? 0) * ESTIMATED_BYTES_PER_CELL
    if (Array.isArray(sheet.config?.borderInfo)) {
      bytes += sheet.config.borderInfo.length * ESTIMATED_BYTES_PER_BORDER
    }
    bytes += countRecordEntries(sheet.config?.merge) * ESTIMATED_BYTES_PER_MERGE
    bytes += countRecordEntries(sheet.dataVerification) * ESTIMATED_BYTES_PER_DATA_VERIFICATION
    bytes += countRecordEntries(sheet.hyperlink) * ESTIMATED_BYTES_PER_HYPERLINK
    if (Array.isArray(sheet.luckysheet_conditionformat_save)) {
      bytes += sheet.luckysheet_conditionformat_save.length * ESTIMATED_BYTES_PER_CONDITION_FORMAT
    }
    bytes += countRecordEntries(sheet.filter) * ESTIMATED_BYTES_PER_FILTER
    if (Array.isArray(sheet.calcChain)) {
      bytes += sheet.calcChain.length * ESTIMATED_BYTES_PER_CALC_CHAIN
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

function cancelPendingClone(entry: CachedWorkbookEntry | undefined): void {
  if (!entry?.pendingClone) return
  entry.pendingClone.cancelled = true
  entry.pendingClone.entry = null
  entry.pendingClone = null
}

function materializePendingClone(entry: CachedWorkbookEntry): void {
  if (!entry.pendingClone) return
  cancelPendingClone(entry)
  entry.sheets = cloneSheetsSnapshot(entry.sheets)
}

function scheduleDeferredClone(key: string, entry: CachedWorkbookEntry): void {
  const task: PendingCloneTask = { cancelled: false, entry }
  entry.pendingClone = task
  const run = () => {
    if (task.cancelled) return
    const target = task.entry
    task.entry = null
    if (!target || target.pendingClone !== task || workbookCache.get(key) !== target) {
      return
    }
    target.pendingClone = null
    target.sheets = cloneSheetsSnapshot(target.sheets)
  }
  if (typeof queueMicrotask === 'function') {
    queueMicrotask(run)
  } else {
    Promise.resolve().then(run)
  }
}

function evictOldestIfNeeded(incomingBytes: number): void {
  while (
    workbookCache.size > 0
    && (workbookCache.size >= MAX_CACHED_WORKBOOKS
      || totalCachedBytes + incomingBytes > MAX_CACHE_BYTES)
  ) {
    const oldestKey = workbookCache.keys().next().value
    if (oldestKey === undefined) break
    const oldest = workbookCache.get(oldestKey)
    cancelPendingClone(oldest)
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
    cancelPendingClone(entry)
    workbookCache.delete(key)
    totalCachedBytes = Math.max(0, totalCachedBytes - entry.estimatedBytes)
    return null
  }
  materializePendingClone(entry)
  // Refresh LRU recency.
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
 * Snapshot cloning is deferred to a microtask so cold workbook opens avoid
 * synchronous main-thread `structuredClone` latency while still isolating
 * the snapshot before React commits and Fortune Sheet mutates `sheets`.
 */
export function setCachedWorkbookSheets(
  filePath: string,
  stat: FileBaselineStat | null | undefined,
  sheets: readonly Sheet[],
  fingerprint?: string,
): void {
  if (!stat || stat.modifiedAt == null || sheets.length === 0) return
  const estimatedBytes = estimateWorkbookSheetsBytes(sheets)
  if (estimatedBytes > MAX_SINGLE_WORKBOOK_BYTES) return

  const key = normalizeWorkbookCacheKey(filePath)
  const previous = workbookCache.get(key)
  if (previous) {
    cancelPendingClone(previous)
    workbookCache.delete(key)
    totalCachedBytes = Math.max(0, totalCachedBytes - previous.estimatedBytes)
  }

  evictOldestIfNeeded(estimatedBytes)
  const entry: CachedWorkbookEntry = {
    size: stat.size,
    modifiedAt: stat.modifiedAt,
    sheets: sheets as Sheet[],
    fingerprint,
    estimatedBytes,
    pendingClone: null,
  }
  workbookCache.set(key, entry)
  totalCachedBytes += estimatedBytes
  scheduleDeferredClone(key, entry)
}

export function invalidateCachedWorkbookSheets(filePath: string): void {
  const key = normalizeWorkbookCacheKey(filePath)
  const existing = workbookCache.get(key)
  if (!existing) return
  cancelPendingClone(existing)
  workbookCache.delete(key)
  totalCachedBytes = Math.max(0, totalCachedBytes - existing.estimatedBytes)
}

export function clearWorkbookSheetsCache(): void {
  for (const entry of workbookCache.values()) {
    cancelPendingClone(entry)
  }
  workbookCache.clear()
  totalCachedBytes = 0
}

export function getWorkbookSheetsCacheStats(): { entries: number; estimatedBytes: number } {
  return { entries: workbookCache.size, estimatedBytes: totalCachedBytes }
}
