import type { Cell, Sheet } from '@fortune-sheet/core'
import {
  resolveCacheBudget,
  XLSX_WORKBOOK_CACHE_BUDGETS,
} from '@/lib/memory-tier'
import { registerCacheEvictionParticipant } from '@/lib/cache-lifecycle'
import { onPreparedFileCacheInvalidate } from './file-io'
import type { FileBaselineStat } from './save-conflict'

const ESTIMATED_BYTES_PER_CELL = 256
const ESTIMATED_SHEET_BASE_BYTES = 4096
const ESTIMATED_ROW_BASE_BYTES = 64
const ESTIMATED_POINTER_BYTES = 8
const ESTIMATED_RICH_TEXT_RUN_BASE_BYTES = 64
const ESTIMATED_COMMENT_BASE_BYTES = 64
const ESTIMATED_BYTES_PER_BORDER = 160
const ESTIMATED_BYTES_PER_DATA_VERIFICATION = 384
const ESTIMATED_BYTES_PER_MERGE = 128
const ESTIMATED_BYTES_PER_CONDITION_FORMAT = 384
const ESTIMATED_BYTES_PER_FILTER = 256
const ESTIMATED_BYTES_PER_CONFIG_ENTRY = 32
const ESTIMATED_BYTES_PER_CALC_CHAIN = 128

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
  hasUnsupportedCharts?: boolean
  unsupportedChartCount?: number
  estimatedBytes: number
  lastAccessedAt: number
}

export interface CachedWorkbookMetadata {
  hasUnsupportedCharts?: boolean
  unsupportedChartCount?: number
}

export interface CachedWorkbookHit {
  sheets: Sheet[]
  fingerprint?: string
  hasUnsupportedCharts?: boolean
  unsupportedChartCount?: number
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

function utf16StringBytes(value: unknown): number {
  return typeof value === 'string' ? value.length * 2 : 0
}

function countRecordEntries(value: unknown): number {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return 0
  return Object.keys(value).length
}

function estimateCellBytes(cell: Cell | null | undefined): number {
  if (!cell) return 0
  let bytes = ESTIMATED_BYTES_PER_CELL
  bytes += utf16StringBytes(cell.v)
  bytes += utf16StringBytes(cell.m)
  bytes += utf16StringBytes(cell.f)

  const ct = cell.ct as { fa?: unknown; s?: unknown } | undefined
  if (ct) {
    bytes += utf16StringBytes(ct.fa)
    if (Array.isArray(ct.s)) {
      for (const run of ct.s) {
        if (!run || typeof run !== 'object') continue
        const r = run as { v?: unknown; ff?: unknown; fc?: unknown }
        bytes += ESTIMATED_RICH_TEXT_RUN_BASE_BYTES
        bytes += utf16StringBytes(r.v)
        bytes += utf16StringBytes(r.ff)
        bytes += utf16StringBytes(r.fc)
      }
    }
  }

  const ps = cell.ps as { value?: unknown } | undefined
  if (ps) {
    bytes += ESTIMATED_COMMENT_BASE_BYTES + utf16StringBytes(ps.value)
  }

  return bytes
}

export function estimateWorkbookSheetsBytes(sheets: readonly Sheet[]): number {
  let bytes = 0
  for (const sheet of sheets) {
    bytes += ESTIMATED_SHEET_BASE_BYTES
    bytes += utf16StringBytes(sheet.name)

    let countedDenseCells = 0
    if (Array.isArray(sheet.data) && sheet.data.length > 0) {
      for (const row of sheet.data) {
        if (!Array.isArray(row)) continue
        bytes += ESTIMATED_ROW_BASE_BYTES + row.length * ESTIMATED_POINTER_BYTES
        for (let c = 0; c < row.length; c += 1) {
          const cell = row[c]
          if (cell != null) {
            countedDenseCells += 1
            bytes += estimateCellBytes(cell)
          }
        }
      }
    }

    if (countedDenseCells === 0 && Array.isArray(sheet.celldata)) {
      for (const entry of sheet.celldata) {
        bytes += entry?.v ? estimateCellBytes(entry.v) : ESTIMATED_BYTES_PER_CELL
      }
    }

    if (Array.isArray(sheet.config?.borderInfo)) {
      bytes += sheet.config.borderInfo.length * ESTIMATED_BYTES_PER_BORDER
    }
    bytes += countRecordEntries(sheet.config?.merge) * ESTIMATED_BYTES_PER_MERGE
    bytes += countRecordEntries(sheet.config?.rowlen) * ESTIMATED_BYTES_PER_CONFIG_ENTRY
    bytes += countRecordEntries(sheet.config?.columnlen) * ESTIMATED_BYTES_PER_CONFIG_ENTRY
    bytes += countRecordEntries(sheet.config?.rowhidden) * ESTIMATED_BYTES_PER_CONFIG_ENTRY
    bytes += countRecordEntries(sheet.config?.colhidden) * ESTIMATED_BYTES_PER_CONFIG_ENTRY
    bytes += countRecordEntries(sheet.dataVerification) * ESTIMATED_BYTES_PER_DATA_VERIFICATION
    if (sheet.hyperlink && typeof sheet.hyperlink === 'object') {
      for (const [key, link] of Object.entries(sheet.hyperlink)) {
        bytes += key.length * 2 + 64
        if (link && typeof link === 'object') {
          const l = link as { linkAddress?: unknown; linkTooltip?: unknown }
          bytes += utf16StringBytes(l.linkAddress) + utf16StringBytes(l.linkTooltip)
        }
      }
    }
    if (Array.isArray(sheet.luckysheet_conditionformat_save)) {
      bytes += sheet.luckysheet_conditionformat_save.length * ESTIMATED_BYTES_PER_CONDITION_FORMAT
    }
    if (sheet.filter && typeof sheet.filter === 'object' && !Array.isArray(sheet.filter)) {
      for (const filterEntry of Object.values(sheet.filter)) {
        bytes += ESTIMATED_BYTES_PER_FILTER
        if (filterEntry && typeof filterEntry === 'object' && !Array.isArray(filterEntry)) {
          bytes += countRecordEntries((filterEntry as { rowhidden?: unknown }).rowhidden)
            * ESTIMATED_BYTES_PER_CONFIG_ENTRY
        }
      }
    }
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

const FLAT_CONFIG_RECORD_KEYS = new Set([
  'rowlen',
  'columnlen',
  'rowhidden',
  'colhidden',
  'customHeight',
  'customWidth',
  'rowReadOnly',
  'colReadOnly',
])

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object') return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

function clonePlainValue<T>(value: T, seen: WeakMap<object, unknown>): T {
  if (value === null || typeof value !== 'object') return value
  const cached = seen.get(value as object)
  if (cached !== undefined) return cached as T

  if (Array.isArray(value)) {
    const len = value.length
    const out = new Array(len)
    seen.set(value, out)
    for (let i = 0; i < len; i += 1) {
      if (i in value) {
        const item = value[i]
        out[i] = item !== null && typeof item === 'object'
          ? clonePlainValue(item, seen)
          : item
      }
    }
    return out as unknown as T
  }

  if (!isPlainObject(value)) {
    return value
  }

  const proto = Object.getPrototypeOf(value)
  const out: Record<string, unknown> = proto === null ? Object.create(null) : {}
  seen.set(value, out)
  const keys = Object.keys(value)
  for (let i = 0; i < keys.length; i += 1) {
    const key = keys[i]
    const prop = value[key]
    out[key] = prop !== null && typeof prop === 'object'
      ? clonePlainValue(prop, seen)
      : prop
  }
  return out as T
}

function cloneCell(cell: Cell, seen: WeakMap<object, unknown>): Cell {
  const copy: Cell = { ...cell }
  const ct = cell.ct
  if (ct && isPlainObject(ct)) {
    const ctCopy = { ...ct }
    if (Array.isArray(ct.s)) {
      const srcRuns = ct.s
      const clonedRuns = new Array(srcRuns.length)
      for (let i = 0; i < srcRuns.length; i += 1) {
        const run = srcRuns[i]
        clonedRuns[i] = isPlainObject(run) ? { ...run } : clonePlainValue(run, seen)
      }
      ctCopy.s = clonedRuns
    }
    copy.ct = ctCopy
  }
  const ps = cell.ps
  if (ps && isPlainObject(ps)) {
    copy.ps = { ...ps }
  }
  const mc = cell.mc
  if (mc && isPlainObject(mc)) {
    copy.mc = { ...mc }
  }
  const hl = cell.hl
  if (hl && isPlainObject(hl)) {
    copy.hl = { ...hl }
  }
  if (cell.spl !== undefined && cell.spl !== null && typeof cell.spl === 'object') {
    copy.spl = clonePlainValue(cell.spl, seen)
  }
  return copy
}

function cloneCellMatrix(data: (Cell | null)[][], seen: WeakMap<object, unknown>): (Cell | null)[][] {
  const rowCount = data.length
  const clonedData = new Array<(Cell | null)[]>(rowCount)
  seen.set(data, clonedData)
  for (let r = 0; r < rowCount; r += 1) {
    if (!(r in data)) continue
    const row = data[r]
    if (!Array.isArray(row)) {
      clonedData[r] = row
      continue
    }
    const colCount = row.length
    const clonedRow = new Array<Cell | null>(colCount)
    for (let c = 0; c < colCount; c += 1) {
      const cell = row[c]
      if (cell === null) {
        clonedRow[c] = null
      } else if (cell !== undefined) {
        clonedRow[c] = isPlainObject(cell) ? cloneCell(cell, seen) : cell
      } else if (c in row) {
        clonedRow[c] = undefined as unknown as null
      }
    }
    clonedData[r] = clonedRow
  }
  return clonedData
}

function cloneCellData(
  celldata: NonNullable<Sheet['celldata']>,
  seen: WeakMap<object, unknown>,
): NonNullable<Sheet['celldata']> {
  const len = celldata.length
  const cloned = new Array(len)
  seen.set(celldata, cloned)
  for (let i = 0; i < len; i += 1) {
    if (!(i in celldata)) continue
    const entry = celldata[i]
    if (!isPlainObject(entry)) {
      cloned[i] = entry
      continue
    }
    const val = entry.v
    cloned[i] = {
      ...entry,
      v: val != null && isPlainObject(val) ? cloneCell(val, seen) : val,
    }
  }
  return cloned
}

function cloneSheetConfig(
  config: Record<string, unknown>,
  seen: WeakMap<object, unknown>,
): Record<string, unknown> {
  const copy: Record<string, unknown> = {}
  seen.set(config, copy)
  const keys = Object.keys(config)
  for (let i = 0; i < keys.length; i += 1) {
    const key = keys[i]
    const val = config[key]
    if (val === null || typeof val !== 'object') {
      copy[key] = val
    } else if (FLAT_CONFIG_RECORD_KEYS.has(key) && isPlainObject(val)) {
      copy[key] = { ...val }
    } else if (key === 'merge' && isPlainObject(val)) {
      const mergeCopy: Record<string, unknown> = {}
      const mergeKeys = Object.keys(val)
      for (let j = 0; j < mergeKeys.length; j += 1) {
        const mk = mergeKeys[j]
        const mv = val[mk]
        mergeCopy[mk] = isPlainObject(mv) ? { ...mv } : clonePlainValue(mv, seen)
      }
      copy[key] = mergeCopy
    } else {
      copy[key] = clonePlainValue(val, seen)
    }
  }
  return copy
}

function cloneSheet(sheet: Sheet): Sheet {
  if (!isPlainObject(sheet)) return sheet
  const seen = new WeakMap<object, unknown>()
  const copy: Record<string, unknown> = {}
  seen.set(sheet, copy)
  const keys = Object.keys(sheet)
  for (let i = 0; i < keys.length; i += 1) {
    const key = keys[i]
    const val = (sheet as Record<string, unknown>)[key]
    if (val === null || typeof val !== 'object') {
      copy[key] = val
    } else if (key === 'data' && Array.isArray(val)) {
      copy[key] = cloneCellMatrix(val as (Cell | null)[][], seen)
    } else if (key === 'celldata' && Array.isArray(val)) {
      copy[key] = cloneCellData(val as NonNullable<Sheet['celldata']>, seen)
    } else if (key === 'config' && isPlainObject(val)) {
      copy[key] = cloneSheetConfig(val, seen)
    } else {
      copy[key] = clonePlainValue(val, seen)
    }
  }
  return copy as Sheet
}

function cloneSheetsSnapshot(sheets: readonly Sheet[]): Sheet[] {
  const len = sheets.length
  const cloned = new Array<Sheet>(len)
  for (let i = 0; i < len; i += 1) {
    cloned[i] = cloneSheet(sheets[i])
  }
  return cloned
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
    hasUnsupportedCharts: entry.hasUnsupportedCharts,
    unsupportedChartCount: entry.unsupportedChartCount,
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
  metadata?: CachedWorkbookMetadata,
): void {
  if (!stat || stat.modifiedAt == null || sheets.length === 0) return
  const estimatedBytes = estimateWorkbookSheetsBytes(sheets)
  const { maxSingleWorkbookBytes, maxCacheBytes } = currentWorkbookCacheBudget()
  if (estimatedBytes > maxSingleWorkbookBytes || estimatedBytes > maxCacheBytes) {
    invalidateCachedWorkbookSheets(filePath)
    return
  }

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
    hasUnsupportedCharts: metadata?.hasUnsupportedCharts,
    unsupportedChartCount: metadata?.unsupportedChartCount,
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

onPreparedFileCacheInvalidate((filePath) => {
  if (filePath) {
    invalidateCachedWorkbookSheets(filePath)
    return
  }
  clearWorkbookSheetsCache()
})

registerCacheEvictionParticipant({
  id: 'xlsxWorkbookCache',
  evictIdle: evictIdleWorkbookSheetsCache,
  clear: clearWorkbookSheetsCache,
})

export function getWorkbookSheetsCacheStats(): { entries: number; estimatedBytes: number } {
  return { entries: workbookCache.size, estimatedBytes: totalCachedBytes }
}
