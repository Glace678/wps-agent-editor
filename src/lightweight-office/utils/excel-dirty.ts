import type { Cell, CellMatrix, Sheet } from '@fortune-sheet/core'

/**
 * Pure dirty-detection helpers for Excel (Fortune Sheet).
 *
 * Fortune fires `onChange` for selection/focus/layout churn after load and on
 * plain cell clicks. We fingerprint document *content* only so the tab dirty
 * dot appears solely for real edits.
 */

/** UI / layout fields that must not mark the workbook dirty. */
const VOLATILE_SHEET_KEYS = new Set([
  'luckysheet_select_save',
  'luckysheet_selection_range',
  'jfgird_select_save',
  'scrollLeft',
  'scrollTop',
  'visibledatarow',
  'visibledatacolumn',
  'ch_width',
  'rh_height',
  'zoomRatio',
  // Active sheet highlight — switching sheets is not an edit.
  'status',
  'luckysheet_alternateformat_save',
  'luckysheet_chart_active',
  'freezen',
])

const CONTENT_REFERENCE_KEYS = [
  'data',
  'celldata',
  'config',
  'calcChain',
  'images',
  'chart',
  'hyperlink',
  'filter',
  'filter_select',
  'dataVerification',
  'frozen',
  'luckysheet_conditionformat_save',
  'pivotTable',
  'pageSetup',
  'headerFooter',
] as const

const CONTENT_SCALAR_KEYS = [
  'name',
  'id',
  'order',
  'row',
  'column',
  'hide',
  'isPivotTable',
  'color',
  'showGridLines',
] as const

/** Extra sheet properties hashed in sorted key order for deterministic output. */
const EXTRA_CONTENT_KEYS = [
  'calcChain',
  'chart',
  'color',
  'config',
  'dataVerification',
  'filter',
  'filter_select',
  'frozen',
  'headerFooter',
  'hyperlink',
  'images',
  'isPivotTable',
  'luckysheet_conditionformat_save',
  'pageSetup',
  'pivotTable',
  'showGridLines',
] as const

const EXTENDED_STYLE_CELL_KEYS = [
  'xlsxHorizontalAlign',
  'xlsxIndent',
  'xlsxShrinkToFit',
  'xlsxUnderline',
  'xlsxVertAlign',
  'xlsxVerticalAlign',
] as const

const STYLE_CELL_KEYS = [
  'bg', 'ff', 'fc', 'bl', 'it', 'fs', 'cl', 'un', 'vt', 'ht',
  'tb', 'tr', 'rt', 'mc', 'qp', 'ct', 'ps', 'bd',
  ...EXTENDED_STYLE_CELL_KEYS,
] as const

/**
 * Fast path for Fortune UI-only updates. Immer preserves nested content
 * references when selection or viewport state changes, so scrolling can skip
 * the much more expensive full workbook fingerprint.
 */
export function excelSheetsShareContentReferences(
  previous: readonly Sheet[] | null | undefined,
  next: readonly Sheet[] | null | undefined,
): boolean {
  if (previous === next) return true
  if (!previous || !next || previous.length !== next.length) return false

  for (let index = 0; index < previous.length; index += 1) {
    const left = previous[index] as Sheet & Record<string, unknown>
    const right = next[index] as Sheet & Record<string, unknown>
    for (const key of CONTENT_REFERENCE_KEYS) {
      if (left[key] !== right[key]) return false
    }
    for (const key of CONTENT_SCALAR_KEYS) {
      if (left[key] !== right[key]) return false
    }
  }
  return true
}

function isAuthoredCell(cell: Cell): boolean {
  const c = cell as Cell & Record<string, unknown>
  if (c.v != null || c.m != null || c.f) return true
  for (let i = 0; i < STYLE_CELL_KEYS.length; i += 1) {
    if (c[STYLE_CELL_KEYS[i]] != null) return true
  }
  return false
}

/**
 * Dual-lane 64-bit streaming hash (two independent FNV-1a + Murmur-mix lanes)
 * so fingerprinting produces zero multi-MB JSON strings and zero per-cell
 * intermediate objects.
 */
interface HashState {
  h1: number
  h2: number
}

interface RowHashEntry {
  hasAuthored: boolean
  h1: number
  h2: number
}

const FNV_OFFSET_1 = 0x811c9dc5
const FNV_OFFSET_2 = 0x9e3779b9
const FNV_PRIME_1 = 0x01000193
const FNV_PRIME_2 = 0x85ebca6b

// Reusable 8-byte float64 -> uint32[2] buffer for exact IEEE-754 number hashing.
const FLOAT_BUF = new ArrayBuffer(8)
const FLOAT_F64 = new Float64Array(FLOAT_BUF)
const FLOAT_U32 = new Uint32Array(FLOAT_BUF)

// Immer auto-freezes all produced rows and sub-objects in Fortune Sheet, so
// untouched rows after a single-cell edit hit this WeakMap in O(1) without any
// risk of stale hashes on unfrozen mutable arrays.
const frozenRowHashCache = new WeakMap<object, RowHashEntry>()
const frozenObjectHashCache = new WeakMap<object, HashState>()

function createHashState(): HashState {
  return { h1: FNV_OFFSET_1, h2: FNV_OFFSET_2 }
}

function mixU32(state: HashState, value: number): void {
  const v = value >>> 0
  state.h1 = Math.imul(state.h1 ^ v, FNV_PRIME_1) >>> 0
  state.h2 = Math.imul((state.h2 ^ ((v << 13) | (v >>> 19))) >>> 0, FNV_PRIME_2) >>> 0
}

function mixString(state: HashState, text: string): void {
  const len = text.length
  let h1 = Math.imul(state.h1 ^ len, FNV_PRIME_1)
  let h2 = Math.imul(state.h2 ^ ((len << 13) | (len >>> 19)), FNV_PRIME_2)
  for (let i = 0; i < len; i += 1) {
    const code = text.charCodeAt(i)
    h1 = Math.imul(h1 ^ code, FNV_PRIME_1)
    h2 = Math.imul(h2 ^ (code + i), FNV_PRIME_2)
  }
  state.h1 = h1 >>> 0
  state.h2 = h2 >>> 0
}

function mixNumber(state: HashState, value: number): void {
  if (!Number.isFinite(value)) {
    // Match JSON.stringify: NaN / Infinity serialize as null.
    mixU32(state, 0x10)
    return
  }
  // Normalize -0 to +0 to match JSON.stringify.
  FLOAT_F64[0] = value === 0 ? 0 : value
  mixU32(state, 0x30)
  mixU32(state, FLOAT_U32[0])
  mixU32(state, FLOAT_U32[1])
}

/** Stream any JSON-like value deterministically (undefined object keys skipped). */
function hashJsonValue(state: HashState, value: unknown): void {
  if (value === null || value === undefined) {
    mixU32(state, 0x10)
    return
  }
  const kind = typeof value
  if (kind === 'boolean') {
    mixU32(state, value ? 0x21 : 0x20)
    return
  }
  if (kind === 'number') {
    mixNumber(state, value as number)
    return
  }
  if (kind === 'string') {
    mixU32(state, 0x40)
    mixString(state, value as string)
    return
  }
  if (kind !== 'object') {
    mixU32(state, 0x10)
    return
  }

  const obj = value as object
  if (Array.isArray(obj)) {
    mixU32(state, 0x50)
    mixU32(state, obj.length)
    for (let i = 0; i < obj.length; i += 1) {
      hashJsonValue(state, obj[i])
    }
    mixU32(state, 0x51)
  } else {
    const record = obj as Record<string, unknown>
    const keys = Object.keys(record)
    if (keys.length > 1) keys.sort()
    mixU32(state, 0x60)
    for (let i = 0; i < keys.length; i += 1) {
      const key = keys[i]
      const entry = record[key]
      if (entry === undefined) continue
      mixU32(state, 0x62)
      mixString(state, key)
      hashJsonValue(state, entry)
    }
    mixU32(state, 0x61)
  }
}

/**
 * Hash a top-level sheet extra object (e.g. `config`, `hyperlink`, `images`)
 * with O(1) WeakMap memoization when Immer-frozen so single-cell edits never
 * re-hash thousands of unchanged borderInfo / validation entries.
 */
function hashSheetExtraValue(state: HashState, value: unknown): void {
  if (value !== null && typeof value === 'object' && Object.isFrozen(value)) {
    const cached = frozenObjectHashCache.get(value)
    if (cached) {
      mixU32(state, 0x70)
      mixU32(state, cached.h1)
      mixU32(state, cached.h2)
      return
    }
    const sub = createHashState()
    hashJsonValue(sub, value)
    frozenObjectHashCache.set(value, sub)
    mixU32(state, 0x70)
    mixU32(state, sub.h1)
    mixU32(state, sub.h2)
    return
  }
  const sub = createHashState()
  hashJsonValue(sub, value)
  mixU32(state, 0x70)
  mixU32(state, sub.h1)
  mixU32(state, sub.h2)
}

/**
 * Fast path for standard `{ fa, t }` cell type descriptors.
 * Streams the exact same sequence as `hashJsonValue` in sorted key order
 * (`fa` < `t`) without allocating or sorting an `Object.keys` array.
 */
function hashCellType(state: HashState, ct: unknown): void {
  if (ct === null || ct === undefined) {
    mixU32(state, 0x10)
    return
  }
  if (typeof ct !== 'object' || Array.isArray(ct)) {
    hashJsonValue(state, ct)
    return
  }
  const record = ct as Record<string, unknown>
  let hasFa = false
  let hasT = false
  for (const key in record) {
    if (!Object.prototype.hasOwnProperty.call(record, key)) continue
    if (key === 'fa') {
      hasFa = true
    } else if (key === 't') {
      hasT = true
    } else {
      hashJsonValue(state, ct)
      return
    }
  }
  let h1 = Math.imul(state.h1 ^ 0x60, FNV_PRIME_1)
  let h2 = Math.imul(state.h2 ^ (0x60 << 13), FNV_PRIME_2)
  if (hasFa) {
    const fa = record.fa
    if (fa !== undefined) {
      // Exact hashJsonValue wire sequence for key 'fa': 0x62, len=2, 'f'(102), 'a'(97)
      h1 = Math.imul(h1 ^ 0x62, FNV_PRIME_1)
      h2 = Math.imul(h2 ^ (0x62 << 13), FNV_PRIME_2)
      h1 = Math.imul(h1 ^ 2, FNV_PRIME_1)
      h2 = Math.imul(h2 ^ (2 << 13), FNV_PRIME_2)
      h1 = Math.imul(h1 ^ 102, FNV_PRIME_1)
      h2 = Math.imul(h2 ^ 102, FNV_PRIME_2)
      h1 = Math.imul(h1 ^ 97, FNV_PRIME_1)
      h2 = Math.imul(h2 ^ 98, FNV_PRIME_2)
      if (typeof fa === 'string') {
        const len = fa.length
        h1 = Math.imul(h1 ^ 0x40, FNV_PRIME_1)
        h2 = Math.imul(h2 ^ (0x40 << 13), FNV_PRIME_2)
        h1 = Math.imul(h1 ^ len, FNV_PRIME_1)
        h2 = Math.imul(h2 ^ ((len << 13) | (len >>> 19)), FNV_PRIME_2)
        for (let i = 0; i < len; i += 1) {
          const code = fa.charCodeAt(i)
          h1 = Math.imul(h1 ^ code, FNV_PRIME_1)
          h2 = Math.imul(h2 ^ (code + i), FNV_PRIME_2)
        }
      } else {
        state.h1 = h1 >>> 0
        state.h2 = h2 >>> 0
        hashJsonValue(state, fa)
        h1 = state.h1
        h2 = state.h2
      }
    }
  }
  if (hasT) {
    const t = record.t
    if (t !== undefined) {
      // Exact hashJsonValue wire sequence for key 't': 0x62, len=1, 't'(116)
      h1 = Math.imul(h1 ^ 0x62, FNV_PRIME_1)
      h2 = Math.imul(h2 ^ (0x62 << 13), FNV_PRIME_2)
      h1 = Math.imul(h1 ^ 1, FNV_PRIME_1)
      h2 = Math.imul(h2 ^ (1 << 13), FNV_PRIME_2)
      h1 = Math.imul(h1 ^ 116, FNV_PRIME_1)
      h2 = Math.imul(h2 ^ 116, FNV_PRIME_2)
      if (typeof t === 'string') {
        const len = t.length
        h1 = Math.imul(h1 ^ 0x40, FNV_PRIME_1)
        h2 = Math.imul(h2 ^ (0x40 << 13), FNV_PRIME_2)
        h1 = Math.imul(h1 ^ len, FNV_PRIME_1)
        h2 = Math.imul(h2 ^ ((len << 13) | (len >>> 19)), FNV_PRIME_2)
        for (let i = 0; i < len; i += 1) {
          const code = t.charCodeAt(i)
          h1 = Math.imul(h1 ^ code, FNV_PRIME_1)
          h2 = Math.imul(h2 ^ (code + i), FNV_PRIME_2)
        }
      } else {
        state.h1 = h1 >>> 0
        state.h2 = h2 >>> 0
        hashJsonValue(state, t)
        h1 = state.h1
        h2 = state.h2
      }
    }
  }
  state.h1 = Math.imul(h1 ^ 0x61, FNV_PRIME_1) >>> 0
  state.h2 = Math.imul(h2 ^ (0x61 << 13), FNV_PRIME_2) >>> 0
}

/** Hash the 21 document-content fields of one cell without allocating objects. */
function hashCellContent(state: HashState, cell: Cell | null | undefined): void {
  if (cell == null) {
    mixU32(state, 0x10)
    return
  }
  const c = cell as Cell & Record<string, unknown>
  mixU32(state, 0x80)
  hashJsonValue(state, c.bd ?? null)
  hashJsonValue(state, c.bg ?? null)
  hashJsonValue(state, c.bl ?? null)
  hashJsonValue(state, c.cl ?? null)
  hashCellType(state, c.ct)
  hashJsonValue(state, c.f ?? null)
  hashJsonValue(state, c.fc ?? null)
  hashJsonValue(state, c.ff ?? null)
  hashJsonValue(state, c.fs ?? null)
  hashJsonValue(state, c.ht ?? null)
  hashJsonValue(state, c.it ?? null)
  hashJsonValue(state, c.m ?? null)
  hashJsonValue(state, c.mc ?? null)
  // The exporter persists note text and pinned visibility (`isShow`), not popover position.
  const ps = c.ps as Cell['ps']
  hashJsonValue(state, ps?.value ?? null)
  if (Boolean(ps?.isShow)) mixU32(state, 0x82)
  hashJsonValue(state, c.qp ?? null)
  hashJsonValue(state, c.rt ?? null)
  hashJsonValue(state, c.tb ?? null)
  hashJsonValue(state, c.tr ?? null)
  hashJsonValue(state, c.un ?? null)
  hashJsonValue(state, c.v ?? null)
  hashJsonValue(state, c.vt ?? null)
  for (let i = 0; i < EXTENDED_STYLE_CELL_KEYS.length; i += 1) {
    const key = EXTENDED_STYLE_CELL_KEYS[i]
    const value = c[key]
    if (value !== undefined) {
      mixU32(state, 0x83)
      mixString(state, key)
      hashJsonValue(state, value)
    }
  }
  mixU32(state, 0x81)
}

function hashRowEntry(state: HashState, col: number, cell: Cell): void {
  mixU32(state, 0x92)
  mixU32(state, col)
  hashCellContent(state, cell)
}

function hashDenseRow(row: readonly (Cell | null | undefined)[]): RowHashEntry {
  const frozen = Object.isFrozen(row)
  if (frozen) {
    const cached = frozenRowHashCache.get(row)
    if (cached) return cached
  }

  const rowState = createHashState()
  let hasAuthored = false
  for (let c = 0; c < row.length; c += 1) {
    const cell = row[c]
    if (cell != null && isAuthoredCell(cell)) {
      hasAuthored = true
      hashRowEntry(rowState, c, cell)
    }
  }
  const entry: RowHashEntry = {
    hasAuthored,
    h1: rowState.h1,
    h2: rowState.h2,
  }
  if (frozen) frozenRowHashCache.set(row, entry)
  return entry
}

function mixRowIntoSheet(state: HashState, rowIndex: number, rowHash: RowHashEntry): void {
  mixU32(state, 0x90)
  mixU32(state, rowIndex)
  mixU32(state, rowHash.h1)
  mixU32(state, rowHash.h2)
  mixU32(state, 0x91)
}

function hashSheetCells(state: HashState, sheet: Sheet): void {
  mixU32(state, 0xa0)
  if (Array.isArray(sheet.data)) {
    const data: CellMatrix = sheet.data
    for (let r = 0; r < data.length; r += 1) {
      const row = data[r]
      if (!row || row.length === 0) continue
      const rowHash = hashDenseRow(row)
      if (rowHash.hasAuthored) {
        mixRowIntoSheet(state, r, rowHash)
      }
    }
    mixU32(state, 0xa1)
    return
  }

  const rawCelldata = sheet.celldata
  if (!rawCelldata || rawCelldata.length === 0) {
    mixU32(state, 0xa1)
    return
  }

  // Filter authored entries and check if already sorted in a single scan.
  const authored: Array<{ r: number; c: number; v: Cell }> = []
  let sorted = true
  let prevR = -1
  let prevC = -1
  for (let i = 0; i < rawCelldata.length; i += 1) {
    const entry = rawCelldata[i]
    if (!entry?.v || !isAuthoredCell(entry.v)) continue
    if (entry.r < prevR || (entry.r === prevR && entry.c < prevC)) {
      sorted = false
    }
    prevR = entry.r
    prevC = entry.c
    authored.push({ r: entry.r, c: entry.c, v: entry.v })
  }
  if (!sorted) {
    authored.sort((a, b) => (a.r - b.r) || (a.c - b.c))
  }

  // Group by row index so `celldata` and dense `data` produce identical hashes.
  let i = 0
  while (i < authored.length) {
    const r = authored[i].r
    const rowState = createHashState()
    while (i < authored.length && authored[i].r === r) {
      hashRowEntry(rowState, authored[i].c, authored[i].v)
      i += 1
    }
    mixRowIntoSheet(state, r, { hasAuthored: true, h1: rowState.h1, h2: rowState.h2 })
  }
  mixU32(state, 0xa1)
}

function hashSheetHeader(state: HashState, sheet: Sheet, order: number): void {
  mixU32(state, 0xc0)
  mixString(state, sheet.name ?? `Sheet${order + 1}`)
  mixString(state, sheet.id ?? `order_${order}`)
  hashJsonValue(state, sheet.order ?? order)
  hashJsonValue(state, sheet.row ?? null)
  hashJsonValue(state, sheet.column ?? null)
  hashJsonValue(state, sheet.hide ?? 0)
}

function hashSheetExtras(state: HashState, sheet: Sheet): void {
  const record = sheet as Sheet & Record<string, unknown>
  for (let k = 0; k < EXTRA_CONTENT_KEYS.length; k += 1) {
    const key = EXTRA_CONTENT_KEYS[k]
    if (VOLATILE_SHEET_KEYS.has(key)) {
      continue
    }
    let extra = record[key]
    if (key === 'color') {
      if (typeof extra !== 'string' || extra.trim() === '') {
        continue
      }
    } else if (key === 'showGridLines') {
      if (extra === 0 || extra === false) {
        extra = 0
      } else {
        continue
      }
    }
    if (extra === undefined) {
      continue
    }
    mixU32(state, 0xc2)
    mixString(state, key)
    hashSheetExtraValue(state, extra)
  }
  mixU32(state, 0xc1)
}

function formatHashState(state: HashState): string {
  return `h64:${state.h1.toString(16).padStart(8, '0')}:${state.h2.toString(16).padStart(8, '0')}`
}

const DEFAULT_ASYNC_ROWS_PER_SLICE = 500
const DEFAULT_ASYNC_SLICE_BUDGET_MS = 10

function defaultYieldToMain(): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, 0)
  })
}

function getNowMs(): number {
  if (typeof performance !== 'undefined' && typeof performance.now === 'function') {
    return performance.now()
  }
  return Date.now()
}

export interface FingerprintExcelSheetsAsyncOptions {
  signal?: AbortSignal
  rowsPerSlice?: number
  sliceBudgetMs?: number
  yieldToMain?: () => Promise<void>
}

/**
 * Content fingerprint for a Fortune workbook snapshot.
 * Selection / scroll / active-sheet UI state is excluded.
 */
export function fingerprintExcelSheets(sheets: readonly Sheet[] | null | undefined): string {
  if (!sheets?.length) return '[]'

  const state = createHashState()
  mixU32(state, 0xb0)
  mixU32(state, sheets.length)

  for (let order = 0; order < sheets.length; order += 1) {
    const sheet = sheets[order]
    hashSheetHeader(state, sheet, order)
    hashSheetCells(state, sheet)
    hashSheetExtras(state, sheet)
  }

  mixU32(state, 0xb1)
  return formatHashState(state)
}

/**
 * Cancelable, time-sliced async content fingerprint for a Fortune workbook
 * snapshot. Yields to the main thread across dense row slices while warming
 * `frozenRowHashCache`, and produces a bit-for-bit identical `h64:...`
 * fingerprint to `fingerprintExcelSheets`. Returns `null` when aborted.
 */
export async function fingerprintExcelSheetsAsync(
  sheets: readonly Sheet[] | null | undefined,
  options?: FingerprintExcelSheetsAsyncOptions,
): Promise<string | null> {
  const signal = options?.signal
  if (signal?.aborted) {
    return null
  }
  if (!sheets?.length) {
    return '[]'
  }

  const rawRowsPerSlice = options?.rowsPerSlice ?? DEFAULT_ASYNC_ROWS_PER_SLICE
  let rowsPerSlice = DEFAULT_ASYNC_ROWS_PER_SLICE
  if (Number.isFinite(rawRowsPerSlice) && rawRowsPerSlice >= 1) {
    rowsPerSlice = Math.floor(rawRowsPerSlice)
  }

  const rawSliceBudgetMs = options?.sliceBudgetMs ?? DEFAULT_ASYNC_SLICE_BUDGET_MS
  let sliceBudgetMs = DEFAULT_ASYNC_SLICE_BUDGET_MS
  if (Number.isFinite(rawSliceBudgetMs) && rawSliceBudgetMs > 0) {
    sliceBudgetMs = rawSliceBudgetMs
  }

  const yieldToMain = options?.yieldToMain ?? defaultYieldToMain

  const state = createHashState()
  mixU32(state, 0xb0)
  mixU32(state, sheets.length)

  for (let order = 0; order < sheets.length; order += 1) {
    if (signal?.aborted) {
      return null
    }
    const sheet = sheets[order]
    hashSheetHeader(state, sheet, order)

    if (Array.isArray(sheet.data)) {
      mixU32(state, 0xa0)
      const data: CellMatrix = sheet.data
      let rowsInSlice = 0
      let sliceStartMs = getNowMs()

      for (let r = 0; r < data.length; r += 1) {
        const row = data[r]
        if (row && row.length > 0) {
          const rowHash = hashDenseRow(row)
          if (rowHash.hasAuthored) {
            mixRowIntoSheet(state, r, rowHash)
          }
        }
        rowsInSlice += 1

        if (r + 1 < data.length) {
          const budgetExceeded = rowsInSlice >= rowsPerSlice
            || (getNowMs() - sliceStartMs) >= sliceBudgetMs
          if (budgetExceeded) {
            if (signal?.aborted) {
              return null
            }
            await yieldToMain()
            if (signal?.aborted) {
              return null
            }
            rowsInSlice = 0
            sliceStartMs = getNowMs()
          }
        }
      }
      mixU32(state, 0xa1)
    } else {
      hashSheetCells(state, sheet)
    }

    if (signal?.aborted) {
      return null
    }
    hashSheetExtras(state, sheet)
  }

  if (signal?.aborted) {
    return null
  }
  mixU32(state, 0xb1)
  return formatHashState(state)
}

export function excelSheetsContentEqual(
  a: readonly Sheet[] | null | undefined,
  b: readonly Sheet[] | null | undefined,
): boolean {
  return fingerprintExcelSheets(a) === fingerprintExcelSheets(b)
}
