import assert from 'node:assert/strict'
import { performance } from 'node:perf_hooks'
import test from 'node:test'
import type { Cell, Sheet } from '@fortune-sheet/core'
import { XLSX_WORKBOOK_CACHE_BUDGETS } from '@/lib/memory-tier'
import {
  clearWorkbookSheetsCache,
  estimateWorkbookSheetsBytes,
  getCachedWorkbookEntry,
  getWorkbookSheetsCacheStats,
  setCachedWorkbookSheets,
} from '@/lightweight-office/utils/xlsx-workbook-cache'

function withDeviceMemory<T>(value: number | undefined, fn: () => T): T {
  const nav = globalThis.navigator as Navigator & { deviceMemory?: number }
  const prevDesc = Object.getOwnPropertyDescriptor(nav, 'deviceMemory')
  Object.defineProperty(nav, 'deviceMemory', {
    configurable: true,
    writable: true,
    value,
  })
  try {
    return fn()
  } finally {
    if (prevDesc) {
      Object.defineProperty(nav, 'deviceMemory', prevDesc)
    } else {
      delete nav.deviceMemory
    }
  }
}

function percentile(values: readonly number[], p: number): number {
  const sorted = [...values].sort((a, b) => a - b)
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))
  return sorted[idx]
}

function buildMetadataHeavySheet(totalEntries: number): Sheet {
  const rowhiddenCount = Math.floor(totalEntries * 0.4)
  const rowlenCount = Math.floor(totalEntries * 0.3)
  const filterHiddenCount = totalEntries - rowhiddenCount - rowlenCount

  const rowhidden: Record<string, number> = {}
  const rowlen: Record<string, number> = {}
  const filterRowhidden: Record<string, number> = {}

  for (let i = 0; i < rowhiddenCount; i += 1) {
    rowhidden[String(i)] = 0
  }
  for (let i = 0; i < rowlenCount; i += 1) {
    rowlen[String(i)] = 24
  }
  for (let i = 0; i < filterHiddenCount; i += 1) {
    filterRowhidden[String(i)] = 0
  }

  return {
    name: 'MetadataHeavy',
    config: {
      rowhidden,
      rowlen,
      columnlen: { '0': 120, '1': 160 },
      colhidden: { '2': 0 },
    },
    filter: {
      '0': {
        rowhidden: filterRowhidden,
        caljs: {},
      },
    },
    celldata: [{ r: 0, c: 0, v: { v: 'header', m: 'header' } }],
  }
}

function buildLargeWorkbook(rows: number, cols: number): Sheet[] {
  const data: (Cell | null)[][] = new Array(rows)
  for (let r = 0; r < rows; r += 1) {
    const row = new Array<Cell | null>(cols)
    for (let c = 0; c < cols; c += 1) {
      if ((r + c) % 10 === 0) {
        row[c] = {
          v: `cell-${r}-${c}`,
          m: `cell-${r}-${c}`,
          ct: { fa: '@', t: 'inlineStr', s: [{ v: `rich-${r}`, bl: 1, fc: '#111111' }] },
          ps: { left: 0, top: 0, width: 100, height: 40, value: `note-${r}`, isShow: false },
        }
      } else {
        row[c] = {
          v: r * cols + c,
          m: String(r * cols + c),
          ct: { fa: 'General', t: 'n' },
          bl: c === 0 ? 1 : 0,
        }
      }
    }
    data[r] = row
  }

  return [
    {
      name: 'Bench50k',
      data,
      config: {
        rowlen: { '0': 28, '1': 22 },
        columnlen: { '0': 120, '1': 90 },
        rowhidden: { '5': 0 },
        colhidden: {},
      },
      filter: {
        '0': { rowhidden: { '5': 0 } },
      },
    },
  ]
}

test('estimateWorkbookSheetsBytes accounts for row/col config and nested filter rowhidden maps and enforces cache budgets', () => {
  clearWorkbookSheetsCache()
  const sheets = [buildMetadataHeavySheet(100_000)]
  const actualJsonBytes = Buffer.byteLength(JSON.stringify(sheets), 'utf8')
  const estimatedBytes = estimateWorkbookSheetsBytes(sheets)

  assert.ok(
    estimatedBytes >= actualJsonBytes,
    `expected estimatedBytes (${estimatedBytes}) >= actual JSON UTF-8 bytes (${actualJsonBytes})`,
  )
  assert.ok(
    estimatedBytes <= actualJsonBytes * 4,
    `expected estimatedBytes (${estimatedBytes}) to remain realistic relative to JSON UTF-8 bytes (${actualJsonBytes})`,
  )

  const stat = { size: 1024, modifiedAt: 1700000000000 }

  // Low-RAM tier: maxEntryBytes is 4 MiB, maxBytes is 8 MiB.
  withDeviceMemory(2, () => {
    const lowMaxEntryBytes = XLSX_WORKBOOK_CACHE_BUDGETS.low.maxEntryBytes ?? XLSX_WORKBOOK_CACHE_BUDGETS.low.maxBytes

    // A workbook with 100k entries in each of rowhidden, rowlen, and filter['0'].rowhidden (300k total,
    // ~3.07 MB JSON UTF-8 like CASE_10) must be rejected by maxSingleWorkbookBytes.
    const oversizedSheets = [buildMetadataHeavySheet(300_000)]
    const oversizedEstimatedBytes = estimateWorkbookSheetsBytes(oversizedSheets)
    assert.ok(
      oversizedEstimatedBytes > lowMaxEntryBytes,
      `300k metadata workbook (${oversizedEstimatedBytes}) should exceed low-tier maxSingleWorkbookBytes (${lowMaxEntryBytes})`,
    )
    setCachedWorkbookSheets('/tmp/oversized-meta.xlsx', stat, oversizedSheets)
    assert.equal(getWorkbookSheetsCacheStats().entries, 0, 'oversized workbook must not be cached')
    assert.equal(getCachedWorkbookEntry('/tmp/oversized-meta.xlsx', stat), null)

    // 100k-entry metadata workbooks (~3.2 MiB each) fit under low.maxEntryBytes (4 MiB),
    // but 3 of them (~9.6 MiB) exceed low.maxBytes (8 MiB), so LRU eviction must enforce maxCacheBytes.
    assert.ok(estimatedBytes <= lowMaxEntryBytes)
    assert.ok(estimatedBytes * 3 > XLSX_WORKBOOK_CACHE_BUDGETS.low.maxBytes)

    setCachedWorkbookSheets('/tmp/meta-1.xlsx', stat, sheets)
    setCachedWorkbookSheets('/tmp/meta-2.xlsx', stat, sheets)
    setCachedWorkbookSheets('/tmp/meta-3.xlsx', stat, sheets)

    const stats = getWorkbookSheetsCacheStats()
    assert.ok(
      stats.estimatedBytes <= XLSX_WORKBOOK_CACHE_BUDGETS.low.maxBytes,
      `expected cached bytes (${stats.estimatedBytes}) <= low.maxBytes (${XLSX_WORKBOOK_CACHE_BUDGETS.low.maxBytes})`,
    )
    assert.equal(getCachedWorkbookEntry('/tmp/meta-1.xlsx', stat), null, 'oldest workbook should be evicted')
    assert.notEqual(getCachedWorkbookEntry('/tmp/meta-3.xlsx', stat), null, 'newest workbook should remain cached')
  })

  clearWorkbookSheetsCache()
})

test('cloneSheetsSnapshot preserves snapshot isolation across writes and reads', () => {
  clearWorkbookSheetsCache()
  const stat = { size: 2048, modifiedAt: 1700000001234 }
  const originalSheets: Sheet[] = [
    {
      name: 'Isolation',
      data: [
        [
          {
            v: 'initial',
            m: 'initial',
            ct: { fa: '@', t: 'inlineStr', s: [{ v: 'run-0', bl: 1 }] },
            ps: { left: 10, top: 20, width: 80, height: 30, value: 'comment-0', isShow: false },
          },
          null,
        ],
      ],
      celldata: [
        {
          r: 0,
          c: 0,
          v: {
            v: 'celldata-initial',
            ct: { fa: '@', s: [{ v: 'cd-run-0' }] },
          },
        },
      ],
      config: {
        rowlen: { '0': 25 },
        rowhidden: { '1': 0 },
        merge: { '0_0': { r: 0, c: 0, rs: 1, cs: 2 } },
      },
      filter: {
        '0': { rowhidden: { '1': 0 } },
      },
    },
  ]

  setCachedWorkbookSheets('/tmp/isolation.xlsx', stat, originalSheets)

  // Mutate the caller's original input after caching.
  originalSheets[0].data![0][0]!.v = 'caller-mutated'
  originalSheets[0].data![0][0]!.ct!.s[0].v = 'caller-run-mutated'
  originalSheets[0].data![0][0]!.ps!.value = 'caller-comment-mutated'
  originalSheets[0].config!.rowlen!['0'] = 999
  originalSheets[0].filter!['0'].rowhidden['1'] = 999

  // First read should still see clean snapshot.
  const firstRead = getCachedWorkbookEntry('/tmp/isolation.xlsx', stat)
  assert.ok(firstRead)
  assert.equal(firstRead.sheets[0].data![0][0]!.v, 'initial')
  assert.equal(firstRead.sheets[0].data![0][0]!.ct!.s[0].v, 'run-0')
  assert.equal(firstRead.sheets[0].data![0][0]!.ps!.value, 'comment-0')
  assert.equal(firstRead.sheets[0].celldata![0].v!.v, 'celldata-initial')
  assert.equal(firstRead.sheets[0].config!.rowlen!['0'], 25)
  assert.equal(firstRead.sheets[0].filter!['0'].rowhidden['1'], 0)

  // Mutate the returned snapshot in place (simulating Fortune Sheet mutations).
  firstRead.sheets[0].data![0][0]!.v = 'read1-mutated'
  firstRead.sheets[0].data![0][0]!.ct!.s[0].v = 'read1-run-mutated'
  firstRead.sheets[0].data![0][0]!.ps!.value = 'read1-comment-mutated'
  firstRead.sheets[0].celldata![0].v!.v = 'read1-celldata-mutated'
  firstRead.sheets[0].config!.rowlen!['0'] = 555
  firstRead.sheets[0].config!.merge!['0_0'].rs = 99
  firstRead.sheets[0].filter!['0'].rowhidden['1'] = 555

  // Second read must remain completely clean.
  const secondRead = getCachedWorkbookEntry('/tmp/isolation.xlsx', stat)
  assert.ok(secondRead)
  assert.equal(secondRead.sheets[0].data![0][0]!.v, 'initial')
  assert.equal(secondRead.sheets[0].data![0][0]!.ct!.s[0].v, 'run-0')
  assert.equal(secondRead.sheets[0].data![0][0]!.ps!.value, 'comment-0')
  assert.equal(secondRead.sheets[0].celldata![0].v!.v, 'celldata-initial')
  assert.equal(secondRead.sheets[0].config!.rowlen!['0'], 25)
  assert.equal(secondRead.sheets[0].config!.merge!['0_0'].rs, 1)
  assert.equal(secondRead.sheets[0].filter!['0'].rowhidden['1'], 0)

  clearWorkbookSheetsCache()
})

test('handles sparse data rows, null cells, missing config, malformed filter, circular refs, and non-plain metadata safely', () => {
  clearWorkbookSheetsCache()
  const stat = { size: 512, modifiedAt: 1700000005678 }

  const sparseRow: (Cell | null)[] = new Array(4)
  sparseRow[1] = null
  sparseRow[3] = { v: 'ok' }

  const sparseData: (Cell | null)[][] = new Array(3)
  sparseData[2] = sparseRow

  const circularMeta: Record<string, unknown> = { label: 'meta' }
  circularMeta.self = circularMeta

  const nonPlainDate = new Date('2026-01-01T00:00:00.000Z')
  const nonPlainFn = () => 'noop'

  const weirdSheet = {
    name: 'EdgeCases',
    data: sparseData,
    // config intentionally omitted
    filter: {
      '0': null,
      '1': 'malformed-string',
      '2': { rowhidden: ['not-a-record'] },
      '3': { rowhidden: { '10': 0 } },
    },
    extraCircular: circularMeta,
    extraDate: nonPlainDate,
    extraFn: nonPlainFn,
  } as unknown as Sheet

  const bytes = estimateWorkbookSheetsBytes([weirdSheet])
  assert.ok(bytes > 0)

  // Should not throw on circular refs or functions (unlike structuredClone).
  setCachedWorkbookSheets('/tmp/edge-cases.xlsx', stat, [weirdSheet])
  const hit = getCachedWorkbookEntry('/tmp/edge-cases.xlsx', stat)
  assert.ok(hit)

  const cloned = hit.sheets[0] as unknown as Record<string, unknown>
  const clonedData = cloned.data as (Cell | null)[][]
  assert.equal(0 in clonedData, false, 'sparse row hole should be preserved')
  assert.equal(0 in clonedData[2], false, 'sparse cell hole should be preserved')
  assert.equal(clonedData[2][1], null)
  assert.equal(clonedData[2][3]?.v, 'ok')
  assert.equal((cloned.extraCircular as Record<string, unknown>).self, cloned.extraCircular)
  assert.equal(cloned.extraDate, nonPlainDate)
  assert.equal(cloned.extraFn, nonPlainFn)

  clearWorkbookSheetsCache()
})

test('A/B benchmark: 50,000-cell workbook cache set + get is sharply faster than structuredClone baseline', () => {
  withDeviceMemory(16, () => {
    clearWorkbookSheetsCache()
    const sheets = buildLargeWorkbook(1000, 50) // 50,000 cells
    const stat = { size: 512_000, modifiedAt: 1700000099999 }
    const iterations = 7

    // Warmup once for both paths so JIT compilation does not skew iteration 0.
    structuredClone(sheets)
    setCachedWorkbookSheets('/tmp/bench-warmup.xlsx', stat, sheets)
    getCachedWorkbookEntry('/tmp/bench-warmup.xlsx', stat)
    clearWorkbookSheetsCache()

    const baselineLatenciesMs: number[] = []
    const newLatenciesMs: number[] = []

    for (let i = 0; i < iterations; i += 1) {
      const t0 = performance.now()
      const written = structuredClone(sheets)
      const read = structuredClone(written)
      const t1 = performance.now()
      assert.equal(read.length, 1)
      baselineLatenciesMs.push(t1 - t0)

      clearWorkbookSheetsCache()
      const filePath = `/tmp/bench-${i}.xlsx`
      const t2 = performance.now()
      setCachedWorkbookSheets(filePath, stat, sheets)
      const hit = getCachedWorkbookEntry(filePath, stat)
      const t3 = performance.now()
      assert.ok(hit && hit.sheets.length === 1)
      newLatenciesMs.push(t3 - t2)
    }

    const baselineMedian = percentile(baselineLatenciesMs, 50)
    const baselineP95 = percentile(baselineLatenciesMs, 95)
    const newMedian = percentile(newLatenciesMs, 50)
    const newP95 = percentile(newLatenciesMs, 95)

    console.log(
      `[xlsx-workbook-cache A/B 50k cells, n=${iterations}] `
        + `structuredClone median=${baselineMedian.toFixed(2)}ms p95=${baselineP95.toFixed(2)}ms | `
        + `structuralCloner median=${newMedian.toFixed(2)}ms p95=${newP95.toFixed(2)}ms `
        + `(${(baselineMedian / Math.max(0.01, newMedian)).toFixed(2)}x median speedup)`,
    )

    assert.ok(
      newMedian < baselineMedian * 0.5,
      `expected structural cloner median (${newMedian.toFixed(2)}ms) < 50% of structuredClone median (${baselineMedian.toFixed(2)}ms)`,
    )
    assert.ok(
      newP95 < baselineP95 * 0.5,
      `expected structural cloner p95 (${newP95.toFixed(2)}ms) < 50% of structuredClone p95 (${baselineP95.toFixed(2)}ms)`,
    )

    clearWorkbookSheetsCache()
  })
})
