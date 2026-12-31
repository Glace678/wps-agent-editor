import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import path from 'node:path'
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
  assert.notEqual(hashRuns(resizedColumnWidths), baseHash, `[${label}] changing columnWidths must produce a distinct hashRuns digest`)

  const colWidthsA = makeTableBlock({ columnWidths: undefined, colWidths: [100, 200] })
  const colWidthsB = makeTableBlock({ columnWidths: undefined, colWidths: [150, 150] })
  assert.notEqual(hashRuns(colWidthsA), hashRuns(colWidthsB), `[${label}] changing colWidths must produce a distinct hashRuns digest`)

  const attrsColWidthsA = makeTableBlock({ columnWidths: undefined, attrs: { colWidths: [100, 200] } })
  const attrsColWidthsB = makeTableBlock({ columnWidths: undefined, attrs: { colWidths: [140, 160] } })
  assert.notEqual(hashRuns(attrsColWidthsA), hashRuns(attrsColWidthsB), `[${label}] changing attrs.colWidths must produce a distinct hashRuns digest`)

  const mergedColSpan = makeTableBlock()
  mergedColSpan.rows[0].cells[0].colSpan = 2
  assert.notEqual(hashRuns(mergedColSpan), baseHash, `[${label}] changing colSpan must produce a distinct hashRuns digest`)

  const mergedRowSpan = makeTableBlock()
  mergedRowSpan.rows[0].cells[0].rowSpan = 2
  assert.notEqual(hashRuns(mergedRowSpan), baseHash, `[${label}] changing rowSpan must produce a distinct hashRuns digest`)

  const tallerRow = makeTableBlock()
  tallerRow.rows[0].attrs = { rowHeight: { value: 48, rule: 'atLeast' } }
  assert.notEqual(hashRuns(tallerRow), baseHash, `[${label}] changing rowHeight value must produce a distinct hashRuns digest`)

  const exactRow = makeTableBlock()
  exactRow.rows[0].attrs = { rowHeight: { value: 24, rule: 'exact' } }
  assert.notEqual(hashRuns(exactRow), baseHash, `[${label}] changing rowHeight rule must produce a distinct hashRuns digest`)

  const numericRowA = makeTableBlock()
  numericRowA.rows[0] = { rowHeight: 24, cells: baseTable.rows[0].cells }
  const numericRowB = makeTableBlock()
  numericRowB.rows[0] = { rowHeight: 36, cells: baseTable.rows[0].cells }
  assert.notEqual(hashRuns(numericRowA), hashRuns(numericRowB), `[${label}] changing numeric row.rowHeight must produce a distinct hashRuns digest`)

  // Empty cells with span moved between columns must still produce distinct digests.
  const emptySpanLeft = { id: 'tbl-empty', kind: 'table', rows: [{ cells: [{ colSpan: 2, blocks: [] }, { blocks: [] }] }] }
  const emptySpanRight = { id: 'tbl-empty', kind: 'table', rows: [{ cells: [{ blocks: [] }, { colSpan: 2, blocks: [] }] }] }
  assert.notEqual(hashRuns(emptySpanLeft), hashRuns(emptySpanRight), `[${label}] moving colSpan across empty cells must produce a distinct hashRuns digest`)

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

  assert.deepEqual(cache.get(p1, 400, 800, 'sigA'), { h: 20 })
  assert.equal(cache.keysByNodeId.get('p-1').size, 2)

  const p2Key = cache.composeKey(p2, 400, 800, 'sigA')
  assert.equal(cache.delete(p2Key), true)
  assert.equal(cache.delete(p2Key), false)
  assert.equal(cache.getSize(), 2)
  assert.equal(cache.keysByNodeId.has('p-2'), false)
  assert.equal(cache.keysByNodeId.size, 1)

  cache.set(p2, 400, 800, { h: 22 }, 'sigA')
  cache.invalidate(['p-1', 'p-1', 'nonexistent'])
  assert.equal(cache.getSize(), 1)
  assert.equal(cache.keysByNodeId.has('p-1'), false)
  assert.equal(cache.keysByNodeId.size, 1)
  assert.equal(cache.getStats().invalidations, 2)
  assert.deepEqual(cache.get(p2, 400, 800, 'sigA'), { h: 22 })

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
  assert.equal(small.keysByNodeId.size, 5, `[${label}] keysByNodeId must not retain evicted nodeIds`)
  let totalIndexed = 0
  for (const keySet of small.keysByNodeId.values()) totalIndexed += keySet.size
  assert.equal(totalIndexed, small.getSize(), `[${label}] indexed key count must equal cache size`)

  // 4. Bulk invalidation scales via keysByNodeId without scanning the primary cache map.
  const bulk = new MeasureCache()
  for (let i = 0; i < 2_000; i += 1) {
    bulk.set({ id: `node-${i}`, kind: 'paragraph', runs: [{ text: `p-${i}` }] }, 600, 800, { h: 16 })
  }
  const dirtyIds = Array.from({ length: 200 }, (_, i) => `node-${i * 10}`)
  const origKeys = bulk.cache.keys.bind(bulk.cache)
  let primaryKeyScans = 0
  bulk.cache.keys = () => {
    primaryKeyScans += 1
    return origKeys()
  }
  bulk.invalidate(dirtyIds)
  assert.equal(primaryKeyScans, 0, `[${label}] invalidate() must use keysByNodeId without scanning cache.keys()`)
  assert.equal(bulk.getSize(), 1_800)
  assert.equal(bulk.keysByNodeId.size, 1_800)
  assert.equal(bulk.getStats().invalidations, 200)

  // 5. hashRuns WeakMap cache reuses digest across shifted clones tagged with flowBlockBase.
  const baseFlowSym = Symbol.for('superdoc.flowBlockBase')
  const cachedTableBase = makeTableBlock({ id: 'tbl-cached' })
  const baseDigest = hashRuns(cachedTableBase)
  const shiftedClone = {
    ...cachedTableBase,
    pmStart: 120,
    pmEnd: 240,
    [baseFlowSym]: cachedTableBase,
  }
  assert.equal(
    hashRuns(shiftedClone),
    baseDigest,
    `[${label}] shifted clone with same base and id must reuse cached hashRuns digest`,
  )
  const renamedClone = {
    ...cachedTableBase,
    id: 'tbl-cached-other',
    [baseFlowSym]: cachedTableBase,
  }
  assert.equal(
    hashRuns(renamedClone),
    hashRuns(makeTableBlock({ id: 'tbl-cached-other' })),
    `[${label}] clone with different id must not hit stale base cache`,
  )
}

function extractFlowBlockCache(source) {
  const startMarker = 'var cachedDocJsonByPmDoc = /* @__PURE__ */ new WeakMap();'
  const endMarker = 'var clampPixelBorderWidth ='
  const start = source.indexOf(startMarker)
  const end = source.indexOf(endMarker, start)
  assert.ok(start !== -1, 'Could not find cachedDocJsonByPmDoc in SuperConverter chunk')
  assert.ok(end !== -1 && end > start, 'Could not find end of FlowBlockCache helpers in SuperConverter chunk')

  const snippet = source.slice(start, end)
  const sandbox = {
    getBlockPmRange: (block) => (typeof block.pmStart === 'number' && typeof block.pmEnd === 'number'
      ? { pmStart: block.pmStart, pmEnd: block.pmEnd }
      : null),
  }
  vm.runInNewContext(
    `${snippet}\nthis.__exports = { FlowBlockCache, shiftTableBlockPositions, FLOW_BLOCK_BASE_SYM };`,
    sandbox,
  )
  return sandbox.__exports
}

function extractCommandService(source) {
  const startMarker = 'var CommandService = class CommandService {'
  const endMarker = 'function getHTMLFromFragment('
  const start = source.indexOf(startMarker)
  const end = source.indexOf(endMarker, start)
  assert.ok(start !== -1, 'Could not find CommandService in SuperConverter chunk')
  assert.ok(end !== -1 && end > start, 'Could not find end of CommandService in SuperConverter chunk')

  const snippet = source.slice(start, end)
  const sandbox = {
    chainableEditorState: (_tr, state) => state,
  }
  vm.runInNewContext(`${snippet}\nthis.__exports = { CommandService };`, sandbox)
  return sandbox.__exports
}

const scEsmFile = resolveOne(/^SuperConverter-.*\.es\.js$/)
const scCjsFile = resolveOne(/^SuperConverter-.*\.cjs$/)
const scEsmSource = readFileSync(path.join(chunksDir, scEsmFile), 'utf8')
const scCjsSource = readFileSync(path.join(chunksDir, scCjsFile), 'utf8')

for (const [label, source] of [['ESM', scEsmSource], ['CJS', scCjsSource]]) {
  const { FlowBlockCache, shiftTableBlockPositions, FLOW_BLOCK_BASE_SYM } = extractFlowBlockCache(source)

  // 6. FlowBlockCache table WeakMap cache hit/invalidation & pmStart/pmEnd shifting.
  const flowCache = new FlowBlockCache()
  const pmTableA = { type: { name: 'table' }, attrs: { id: 't1' } }
  const pmTableB = { type: { name: 'table' }, attrs: { id: 't1' } }
  const baseTableFlow = {
    id: 'tbl-1',
    kind: 'table',
    pmStart: 10,
    pmEnd: 50,
    rows: [
      {
        cells: [
          {
            blocks: [
              {
                id: 'p-cell-1',
                kind: 'paragraph',
                pmStart: 12,
                pmEnd: 20,
                runs: [{ text: 'abc', pmStart: 12, pmEnd: 15 }],
              },
            ],
          },
        ],
      },
    ],
  }
  flowCache.setTable(pmTableA, 'ctx:v1', baseTableFlow, 10, 5)
  const hit = flowCache.getTable(pmTableA, 'ctx:v1')
  assert.ok(hit, `[${label}] unchanged PMNode + contextKey must hit table cache`)
  assert.equal(hit.block, baseTableFlow)
  assert.equal(hit.pmStart, 10)
  assert.equal(hit.idCount, 5)
  assert.equal(flowCache.getTable(pmTableA, 'ctx:v2'), null, `[${label}] changed contextKey must miss table cache`)
  assert.equal(flowCache.getTable(pmTableB, 'ctx:v1'), null, `[${label}] distinct PMNode reference must miss table cache`)

  const shifted = shiftTableBlockPositions(baseTableFlow, 14)
  assert.equal(shifted.pmStart, 24, `[${label}] shifted table pmStart must include delta`)
  assert.equal(shifted.pmEnd, 64, `[${label}] shifted table pmEnd must include delta`)
  assert.equal(shifted.rows[0].cells[0].blocks[0].pmStart, 26)
  assert.equal(shifted.rows[0].cells[0].blocks[0].runs[0].pmStart, 26)
  assert.equal(shifted[FLOW_BLOCK_BASE_SYM], baseTableFlow, `[${label}] shifted table must preserve flowBlockBase symbol`)

  // 7. FlowBlockCache.getCachedDocJson reuses unchanged child toJSON() and updates modified children.
  let p1ToJsonCalls = 0
  let p2ToJsonCalls = 0
  let p2EditedToJsonCalls = 0
  const childP1 = {
    toJSON: () => {
      p1ToJsonCalls += 1
      return { type: 'paragraph', text: 'unchanged' }
    },
  }
  const childP2 = {
    toJSON: () => {
      p2ToJsonCalls += 1
      return { type: 'paragraph', text: 'before' }
    },
  }
  const childP2Edited = {
    toJSON: () => {
      p2EditedToJsonCalls += 1
      return { type: 'paragraph', text: 'after' }
    },
  }
  const makePmDoc = (children) => ({
    type: { name: 'doc' },
    attrs: {},
    content: { content: children },
    childCount: children.length,
    child: (index) => children[index],
    toJSON: () => ({ type: 'doc', content: children.map((c) => c.toJSON()) }),
  })
  const pmDoc1 = makePmDoc([childP1, childP2])
  const json1 = FlowBlockCache.getCachedDocJson(pmDoc1)
  const json1Again = FlowBlockCache.getCachedDocJson(pmDoc1)
  assert.equal(json1Again, json1, `[${label}] repeated getCachedDocJson for same pmDoc must return cached object`)
  assert.equal(p1ToJsonCalls, 1)
  assert.equal(p2ToJsonCalls, 1)

  const pmDoc2 = makePmDoc([childP1, childP2Edited])
  const json2 = FlowBlockCache.getCachedDocJson(pmDoc2)
  assert.equal(p1ToJsonCalls, 1, `[${label}] unchanged child must not re-run toJSON() on new pmDoc`)
  assert.equal(p2EditedToJsonCalls, 1, `[${label}] modified child must run toJSON() once`)
  assert.equal(json2.content[1].text, 'after')

  // 8. CommandService.get commands caches map and acquires fresh state.tr per invocation.
  const { CommandService } = extractCommandService(source)
  let trSeq = 0
  const seenTrIds = []
  const rawCommands = {
    ping: () => ({ tr }) => {
      seenTrIds.push(tr.id)
      return true
    },
  }
  let extensionCommandsReads = 0
  const mockEditor = {
    extensionService: {
      get commands() {
        extensionCommandsReads += 1
        return rawCommands
      },
    },
    get state() {
      return {
        get tr() {
          trSeq += 1
          return { id: trSeq, getMeta: () => false }
        },
      }
    },
    view: {
      dispatch: () => {},
    },
  }
  const cmdService = new CommandService({ editor: mockEditor })
  const firstCommands = cmdService.commands
  const secondCommands = cmdService.commands
  assert.equal(firstCommands, secondCommands, `[${label}] CommandService.commands must return cached map when rawCommands is unchanged`)
  assert.equal(extensionCommandsReads, 1, `[${label}] CommandService.commands must not re-invoke extensionService.commands getter`)
  assert.equal(firstCommands.ping(), true)
  assert.equal(secondCommands.ping(), true)
  assert.deepEqual(seenTrIds, [1, 2], `[${label}] cached command wrapper must acquire a fresh state.tr per call`)

  cmdService.invalidateCommandsCache()
  const afterInvalidate = cmdService.commands
  assert.notEqual(afterInvalidate, firstCommands, `[${label}] invalidateCommandsCache() must rebuild commands map`)
}

console.log('SuperDoc hashRuns + MeasureCache + Hotpath Cache checks passed')
