import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import path from 'node:path'
import { performance } from 'node:perf_hooks'
import vm from 'node:vm'

const root = path.resolve(import.meta.dirname, '..')
const chunksDir = path.join(root, 'node_modules', 'superdoc', 'dist', 'chunks')

function resolveOne(pattern) {
  const matches = readdirSync(chunksDir).filter((name) => pattern.test(name)).sort()
  assert.equal(matches.length, 1, `Expected exactly one chunks/${pattern} chunk, found ${matches.length}`)
  return matches[0]
}

function extractHashRunsAndMeasureCache(source, maxCacheSize = 1e4) {
  const startMarker = 'var hashRuns = (block) => {'
  const endMarker = 'function forEachParagraphBlock('
  const start = source.indexOf(startMarker)
  const end = source.indexOf(endMarker, start)
  assert.ok(start !== -1, 'Could not find hashRuns in SuperDoc chunk')
  assert.ok(end !== -1 && end > start, 'Could not find end of MeasureCache in SuperDoc chunk')

  const snippet = source.slice(start, end)
  const sandbox = {
    MAX_CACHE_SIZE$1: maxCacheSize,
    BYTES_PER_ENTRY_ESTIMATE: 512,
    getTableCellBlocks: (cell) => cell.blocks ?? (cell.paragraph ? [cell.paragraph] : []),
    hashCellBorders: (b) => JSON.stringify(b),
    hashTableBorders: (b) => JSON.stringify(b),
    hashParagraphBorders: (b) => JSON.stringify(b),
    hashParagraphFrame: (f) => JSON.stringify(f),
    hashRunVisualMarks: () => '',
    hasComments$1: () => false,
    hasTrackedChange: () => false,
    getParagraphInlineDirection: () => '',
    require_SuperConverter: { getParagraphInlineDirection: () => '' },
    hashNonParagraphCellBlock: (b) => `${b.kind}:${b.id}`,
    resolveTrackedChangesEnabled: () => true,
    fieldAnnotationKey: () => '',
  }
  vm.runInNewContext(`${snippet}\nthis.__exports = { hashRuns, MeasureCache };`, sandbox)
  return sandbox.__exports
}

function makeTableBlock(overrides = {}) {
  return {
    id: 'tbl-1',
    kind: 'table',
    columnWidths: [120, 180],
    rows: [
      {
        attrs: { rowHeight: { value: 24, rule: 'atLeast' } },
        cells: [
          {
            colSpan: 1,
            rowSpan: 1,
            blocks: [{ kind: 'paragraph', id: 'p-1', runs: [{ text: 'Cell A' }] }],
          },
          {
            colSpan: 1,
            rowSpan: 1,
            blocks: [{ kind: 'paragraph', id: 'p-2', runs: [{ text: 'Cell B' }] }],
          },
        ],
      },
    ],
    ...overrides,
  }
}

const esmFile = resolveOne(/^src-.*\.es\.js$/)
const cjsFile = resolveOne(/^src-.*\.cjs$/)
const esmSource = readFileSync(path.join(chunksDir, esmFile), 'utf8')
const cjsSource = readFileSync(path.join(chunksDir, cjsFile), 'utf8')

for (const [label, source] of [['ESM', esmSource], ['CJS', cjsSource]]) {
  const { hashRuns, MeasureCache } = extractHashRunsAndMeasureCache(source)

  // 1. hashRuns must produce distinct digests when table geometry changes.
  const baseTable = makeTableBlock()
  const baseHash = hashRuns(baseTable)
  assert.equal(hashRuns(makeTableBlock()), baseHash, `[${label}] identical tables must hash identically`)

  const resizedColumnWidths = makeTableBlock({ columnWidths: [200, 100] })
  assert.notEqual(
    hashRuns(resizedColumnWidths),
    baseHash,
    `[${label}] changing columnWidths must produce a distinct hashRuns digest`,
  )

  const colWidthsA = makeTableBlock({ columnWidths: undefined, colWidths: [100, 200] })
  const colWidthsB = makeTableBlock({ columnWidths: undefined, colWidths: [150, 150] })
  assert.notEqual(
    hashRuns(colWidthsA),
    hashRuns(colWidthsB),
    `[${label}] changing colWidths must produce a distinct hashRuns digest`,
  )

  const attrsColWidthsA = makeTableBlock({ columnWidths: undefined, attrs: { colWidths: [100, 200] } })
  const attrsColWidthsB = makeTableBlock({ columnWidths: undefined, attrs: { colWidths: [140, 160] } })
  assert.notEqual(
    hashRuns(attrsColWidthsA),
    hashRuns(attrsColWidthsB),
    `[${label}] changing attrs.colWidths must produce a distinct hashRuns digest`,
  )

  const mergedColSpan = makeTableBlock()
  mergedColSpan.rows[0].cells[0].colSpan = 2
  assert.notEqual(
    hashRuns(mergedColSpan),
    baseHash,
    `[${label}] changing colSpan must produce a distinct hashRuns digest`,
  )

  const mergedRowSpan = makeTableBlock()
  mergedRowSpan.rows[0].cells[0].rowSpan = 2
  assert.notEqual(
    hashRuns(mergedRowSpan),
    baseHash,
    `[${label}] changing rowSpan must produce a distinct hashRuns digest`,
  )

  const tallerRow = makeTableBlock()
  tallerRow.rows[0].attrs = { rowHeight: { value: 48, rule: 'atLeast' } }
  assert.notEqual(
    hashRuns(tallerRow),
    baseHash,
    `[${label}] changing rowHeight value must produce a distinct hashRuns digest`,
  )

  const exactRow = makeTableBlock()
  exactRow.rows[0].attrs = { rowHeight: { value: 24, rule: 'exact' } }
  assert.notEqual(
    hashRuns(exactRow),
    baseHash,
    `[${label}] changing rowHeight rule must produce a distinct hashRuns digest`,
  )

  const numericRowA = makeTableBlock()
  numericRowA.rows[0] = { rowHeight: 24, cells: baseTable.rows[0].cells }
  const numericRowB = makeTableBlock()
  numericRowB.rows[0] = { rowHeight: 36, cells: baseTable.rows[0].cells }
  assert.notEqual(
    hashRuns(numericRowA),
    hashRuns(numericRowB),
    `[${label}] changing numeric row.rowHeight must produce a distinct hashRuns digest`,
  )

  // Empty cells with span moved between columns must still produce distinct digests.
  const emptySpanLeft = {
    id: 'tbl-empty',
    kind: 'table',
    rows: [{ cells: [{ colSpan: 2, blocks: [] }, { blocks: [] }] }],
  }
  const emptySpanRight = {
    id: 'tbl-empty',
    kind: 'table',
    rows: [{ cells: [{ blocks: [] }, { colSpan: 2, blocks: [] }] }],
  }
  assert.notEqual(
    hashRuns(emptySpanLeft),
    hashRuns(emptySpanRight),
    `[${label}] moving colSpan across empty cells must produce a distinct hashRuns digest`,
  )

  // MeasureCache must not serve stale table measurements after geometry changes.
  const tableCache = new MeasureCache()
  tableCache.set(baseTable, 500, 800, { height: 24 })
  assert.deepEqual(tableCache.get(baseTable, 500, 800), { height: 24 })
  assert.equal(tableCache.get(resizedColumnWidths, 500, 800), undefined)
  assert.equal(tableCache.get(mergedColSpan, 500, 800), undefined)
  assert.equal(tableCache.get(mergedRowSpan, 500, 800), undefined)
  assert.equal(tableCache.get(tallerRow, 500, 800), undefined)

  // 2. MeasureCache reverse index consistency across set, get, delete, invalidate, clear.
  const cache = new MeasureCache()
  const p1 = { id: 'p-1', kind: 'paragraph', runs: [{ text: 'hello' }] }
  const p2 = { id: 'p-2', kind: 'paragraph', runs: [{ text: 'world' }] }
  cache.set(p1, 400, 800, { h: 20 }, 'sigA')
  cache.set(p1, 500, 800, { h: 18 }, 'sigB')
  cache.set(p2, 400, 800, { h: 22 }, 'sigA')

  assert.equal(cache.getSize(), 3)
  assert.equal(cache.keysByNodeId.size, 2)
  assert.equal(cache.keysByNodeId.get('p-1').size, 2)
  assert.equal(cache.keysByNodeId.get('p-2').size, 1)

  // get() preserves index membership.
  assert.deepEqual(cache.get(p1, 400, 800, 'sigA'), { h: 20 })
  assert.equal(cache.keysByNodeId.get('p-1').size, 2)

  // delete(key) removes from primary cache and cleans up empty sets in keysByNodeId.
  const p2Key = cache.composeKey(p2, 400, 800, 'sigA')
  assert.equal(cache.delete(p2Key), true)
  assert.equal(cache.delete(p2Key), false)
  assert.equal(cache.getSize(), 2)
  assert.equal(cache.keysByNodeId.has('p-2'), false)
  assert.equal(cache.keysByNodeId.size, 1)

  // invalidate() removes all keys for dirty nodeIds (including duplicate IDs) without touching others.
  cache.set(p2, 400, 800, { h: 22 }, 'sigA')
  cache.invalidate(['p-1', 'p-1', 'nonexistent'])
  assert.equal(cache.getSize(), 1)
  assert.equal(cache.keysByNodeId.has('p-1'), false)
  assert.equal(cache.keysByNodeId.size, 1)
  assert.equal(cache.getStats().invalidations, 2)
  assert.deepEqual(cache.get(p2, 400, 800, 'sigA'), { h: 22 })

  // clear() empties both primary cache and keysByNodeId.
  cache.clear()
  assert.equal(cache.getSize(), 0)
  assert.equal(cache.keysByNodeId.size, 0)

  // 3. Zero memory leak in keysByNodeId under heavy LRU eviction.
  const { MeasureCache: SmallCache } = extractHashRunsAndMeasureCache(source, 5)
  const small = new SmallCache()
  for (let i = 0; i < 50; i += 1) {
    small.set({ id: `n-${i}`, kind: 'paragraph', runs: [{ text: `t-${i}` }] }, 400, 800, { i })
  }
  assert.equal(small.getSize(), 5)
  assert.equal(small.getStats().evictions, 45)
  assert.equal(
    small.keysByNodeId.size,
    5,
    `[${label}] keysByNodeId must not retain evicted nodeIds`,
  )
  let totalIndexed = 0
  for (const keySet of small.keysByNodeId.values()) totalIndexed += keySet.size
  assert.equal(totalIndexed, small.getSize(), `[${label}] indexed key count must equal cache size`)
}

// 4. 7-trial A/B benchmark on 1k dirty IDs across 10k cache entries.
const { MeasureCache } = extractHashRunsAndMeasureCache(esmSource, 1e4)
const TOTAL_ENTRIES = 10_000
const DIRTY_COUNT = 1_000
const TRIALS = 7

const blocks = Array.from({ length: TOTAL_ENTRIES }, (_, i) => ({
  id: `node-${i}`,
  kind: 'paragraph',
  runs: [{ text: `p-${i}` }],
}))
const dirtyIds = Array.from({ length: DIRTY_COUNT }, (_, i) => `node-${i * 10}`)

function populateCache() {
  const c = new MeasureCache()
  for (let i = 0; i < TOTAL_ENTRIES; i += 1) {
    c.set(blocks[i], 600, 800, { h: 16 })
  }
  return c
}

function legacyInvalidate(cacheMap, ids) {
  let removed = 0
  ids.forEach((id) => {
    for (const key of cacheMap.keys()) {
      if (key.startsWith(`${id}@`)) {
        cacheMap.delete(key)
        removed += 1
      }
    }
  })
  return removed
}

function percentile(sorted, p) {
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(p * sorted.length) - 1))
  return sorted[idx]
}

const legacyTimes = []
const indexedTimes = []

// Warm up V8 JIT before collecting the 7 timed A/B trials.
{
  const warmLegacy = populateCache()
  legacyInvalidate(warmLegacy.cache, dirtyIds)
  const warmIndexed = populateCache()
  warmIndexed.invalidate(dirtyIds)
}

for (let t = 0; t < TRIALS; t += 1) {
  const cLegacy = populateCache()
  const t0 = performance.now()
  const legacyRemoved = legacyInvalidate(cLegacy.cache, dirtyIds)
  legacyTimes.push(performance.now() - t0)
  assert.equal(legacyRemoved, DIRTY_COUNT)

  const cIndexed = populateCache()
  const t1 = performance.now()
  cIndexed.invalidate(dirtyIds)
  indexedTimes.push(performance.now() - t1)
  assert.equal(cIndexed.getSize(), TOTAL_ENTRIES - DIRTY_COUNT)
  assert.equal(cIndexed.keysByNodeId.size, TOTAL_ENTRIES - DIRTY_COUNT)
  assert.equal(cIndexed.getStats().invalidations, DIRTY_COUNT)
}

legacyTimes.sort((a, b) => a - b)
indexedTimes.sort((a, b) => a - b)

const legacyMedian = percentile(legacyTimes, 0.5)
const legacyP95 = percentile(legacyTimes, 0.95)
const indexedMedian = percentile(indexedTimes, 0.5)
const indexedP95 = percentile(indexedTimes, 0.95)
const perfBudgetFactor = Math.max(1, Number(process.env.WAE_PERF_BUDGET_FACTOR || 1) || 1)
const maxIndexedP95Ms = 2 * perfBudgetFactor

assert.ok(
  indexedP95 < maxIndexedP95Ms,
  `Expected indexed MeasureCache.invalidate p95 < ${maxIndexedP95Ms}ms, got ${indexedP95.toFixed(3)}ms`,
)
assert.ok(
  indexedMedian < legacyMedian * 0.05,
  `Expected >95% speedup (legacy median ${legacyMedian.toFixed(2)}ms vs indexed ${indexedMedian.toFixed(3)}ms)`,
)

console.log(
  `SuperDoc hashRuns + MeasureCache checks passed | 7-trial A/B (1k dirty / 10k entries): `
    + `legacy median=${legacyMedian.toFixed(2)}ms p95=${legacyP95.toFixed(2)}ms -> `
    + `indexed median=${indexedMedian.toFixed(3)}ms p95=${indexedP95.toFixed(3)}ms`,
)
