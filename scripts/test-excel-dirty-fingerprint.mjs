import { readFeatureSource } from './lib/feature-contract-source.mjs'
/**
 * Unit tests for Excel dirty fingerprint (tab dirty-dot logic).
 * Run: npx tsx scripts/test-excel-dirty-fingerprint.mjs
 */
import assert from 'node:assert/strict'
import path from 'node:path'
import { performance } from 'node:perf_hooks'
import { fileURLToPath } from 'node:url'
import {
  excelSheetsContentEqual,
  excelSheetsShareContentReferences,
  fingerprintExcelSheets,
} from '../src/lightweight-office/utils/excel-dirty.ts'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const excelSrc = readFeatureSource(
  path.join(root, 'src/lightweight-office/editors/ExcelEditor.tsx'),
  'utf8',
)

let passed = 0
function test(name, fn) {
  try {
    fn()
    console.log(`PASS  ${name}`)
    passed += 1
  } catch (err) {
    console.error(`FAIL  ${name}`)
    console.error(err)
    process.exitCode = 1
  }
}

const baseSheet = {
  name: 'Sheet1',
  id: 's1',
  order: 0,
  status: 1,
  celldata: [{ r: 0, c: 0, v: { v: 'A', m: 'A' } }],
  luckysheet_select_save: [{ row: [0, 0], column: [0, 0] }],
  scrollLeft: 0,
  scrollTop: 0,
}

test('selection / scroll / active status do not change fingerprint', () => {
  const a = [baseSheet]
  const b = [{
    ...baseSheet,
    status: 0,
    luckysheet_select_save: [{ row: [2, 2], column: [3, 3] }],
    scrollLeft: 120,
    scrollTop: 40,
    jfgird_select_save: [{ row: [1, 1], column: [1, 1] }],
  }]
  assert.equal(fingerprintExcelSheets(a), fingerprintExcelSheets(b))
  assert.equal(excelSheetsContentEqual(a, b), true)
})

test('cell value edits change fingerprint', () => {
  const clean = [baseSheet]
  const edited = [{
    ...baseSheet,
    celldata: [{ r: 0, c: 0, v: { v: 'B', m: 'B' } }],
  }]
  assert.notEqual(fingerprintExcelSheets(clean), fingerprintExcelSheets(edited))
  assert.equal(excelSheetsContentEqual(clean, edited), false)
})

test('celldata and equivalent data matrix fingerprint the same', () => {
  const viaCelldata = [{
    name: 'S',
    id: '1',
    order: 0,
    celldata: [{ r: 1, c: 1, v: { v: 42, m: '42' } }],
  }]
  const data = []
  data[1] = []
  data[1][1] = { v: 42, m: '42' }
  const viaMatrix = [{
    name: 'S',
    id: '1',
    order: 0,
    data,
  }]
  assert.equal(fingerprintExcelSheets(viaCelldata), fingerprintExcelSheets(viaMatrix))
})

test('UI-only sheet updates share content references and take the fast path', () => {
  const data = [[{ v: 'A', m: 'A' }]]
  const config = { columnlen: { 0: 120 } }
  const before = [{ ...baseSheet, data, config }]
  const afterScroll = [{
    ...before[0],
    scrollLeft: 800,
    scrollTop: 120,
    luckysheet_select_save: [{ row: [4, 4], column: [7, 7] }],
  }]
  assert.equal(excelSheetsShareContentReferences(before, afterScroll), true)
})

test('cell and track-size changes leave the reference fast path', () => {
  const data = [[{ v: 'A', m: 'A' }]]
  const config = { columnlen: { 0: 120 } }
  const before = [{ ...baseSheet, data, config }]
  assert.equal(
    excelSheetsShareContentReferences(before, [{ ...before[0], data: [[{ v: 'B', m: 'B' }]] }]),
    false,
  )
  assert.equal(
    excelSheetsShareContentReferences(before, [{ ...before[0], config: { columnlen: { 0: 180 } } }]),
    false,
  )
})

test('freeze, sheet visibility, conditional formats and note text are document changes', () => {
  for (const change of [
    { frozen: { type: 'row', range: { row_focus: 0, column_focus: 0 } } },
    { hide: 1 },
    { luckysheet_conditionformat_save: [{ type: 'default' }] },
    { filter_select: { row: [0, 3], column: [0, 2] } },
  ]) {
    const before = [baseSheet]
    const after = [{ ...baseSheet, ...change }]
    assert.equal(excelSheetsShareContentReferences(before, after), false)
    assert.equal(excelSheetsContentEqual(before, after), false)
  }
  const note = { value: 'Original', left: 1, top: 1, width: 100, height: 70, isShow: false }
  const sheetWithNote = (ps) => [{ ...baseSheet, data: undefined, celldata: [{ r: 0, c: 0, v: { ps } }] }]
  assert.equal(excelSheetsContentEqual(sheetWithNote(note), sheetWithNote({ ...note, isShow: true })), true)
  assert.equal(excelSheetsContentEqual(sheetWithNote(note), sheetWithNote({ ...note, value: 'Changed' })), false)
})

test('frozen Immer-style rows hit WeakMap cache while unfrozen in-place edits never go stale', () => {
  const frozenRows = Array.from({ length: 200 }, (_, r) =>
    Object.freeze([
      Object.freeze({ v: `R${r}`, m: `R${r}`, ct: Object.freeze({ fa: 'General', t: 'g' }) }),
      Object.freeze({ v: r * 10, m: String(r * 10), ct: Object.freeze({ fa: '0', t: 'n' }) }),
    ]),
  )
  const celldata = []
  // Push in reverse order (unfrozen!) to verify sorting + frozen/unfrozen equivalence.
  for (let r = 199; r >= 0; r -= 1) {
    celldata.push({ r, c: 1, v: { v: r * 10, m: String(r * 10), ct: { fa: '0', t: 'n' } } })
    celldata.push({ r, c: 0, v: { v: `R${r}`, m: `R${r}`, ct: { fa: 'General', t: 'g' } } })
  }
  const frozenConfig = Object.freeze({ columnlen: Object.freeze({ 0: 120 }) })
  const unfrozenConfig = { columnlen: { 0: 120 } }
  const sheetFromData = [{ name: 'Big', id: 'b1', order: 0, data: frozenRows, config: frozenConfig }]
  const sheetFromCelldata = [{ name: 'Big', id: 'b1', order: 0, celldata, config: unfrozenConfig }]
  assert.equal(fingerprintExcelSheets(sheetFromData), fingerprintExcelSheets(sheetFromCelldata))

  // Replacing 1 frozen row changes the fingerprint while reusing 199 cached row hashes.
  const modifiedRows = frozenRows.slice()
  modifiedRows[123] = Object.freeze([
    Object.freeze({ v: 'EDITED', m: 'EDITED' }),
    Object.freeze({ v: 1230, m: '1230' }),
  ])
  assert.notEqual(
    fingerprintExcelSheets(sheetFromData),
    fingerprintExcelSheets([{ name: 'Big', id: 'b1', order: 0, data: modifiedRows }]),
  )

  // Mutable (unfrozen) rows mutated in-place must still recompute cleanly.
  const mutableData = [[{ v: 'v1', m: 'v1' }]]
  const mutableSheet = [{ name: 'Mut', id: 'm1', order: 0, data: mutableData }]
  const beforeMut = fingerprintExcelSheets(mutableSheet)
  mutableData[0][0].v = 'v2'
  mutableData[0][0].m = 'v2'
  const afterMut = fingerprintExcelSheets(mutableSheet)
  assert.notEqual(beforeMut, afterMut)
})

test('type discrimination and undefined key skipping match canonical JSON semantics', () => {
  const numCell = [{ ...baseSheet, celldata: [{ r: 0, c: 0, v: { v: 1, m: '1' } }] }]
  const strCell = [{ ...baseSheet, celldata: [{ r: 0, c: 0, v: { v: '1', m: '1' } }] }]
  assert.notEqual(fingerprintExcelSheets(numCell), fingerprintExcelSheets(strCell))

  const withUndefined = [{ ...baseSheet, config: { columnlen: { 0: 100 }, rowlen: undefined } }]
  const withoutUndefined = [{ ...baseSheet, config: { columnlen: { 0: 100 } } }]
  assert.equal(fingerprintExcelSheets(withUndefined), fingerprintExcelSheets(withoutUndefined))
})

test('cell type fast path matches canonical hashJsonValue across all ct shapes', () => {
  const sheetWithCt = (ct) => [{
    name: 'Sheet1',
    id: 's1',
    order: 0,
    celldata: [{ r: 0, c: 0, v: { v: 'X', m: 'X', ct } }],
  }]

  // Exact golden hashes produced by canonical hashJsonValue before the fast path
  const fpStandard = fingerprintExcelSheets(sheetWithCt({ fa: 'General', t: 'g' }))
  const fpReversed = fingerprintExcelSheets(sheetWithCt({ t: 'g', fa: 'General' }))
  assert.equal(fpStandard, 'h64:94d54b53:9b6af27b')
  assert.equal(fpReversed, fpStandard)

  // Single-key objects and undefined value skipping
  const fpOnlyFa = fingerprintExcelSheets(sheetWithCt({ fa: 'General' }))
  const fpFaUndefT = fingerprintExcelSheets(sheetWithCt({ fa: 'General', t: undefined }))
  assert.equal(fpOnlyFa, 'h64:68bbc055:90dc51a7')
  assert.equal(fpFaUndefT, fpOnlyFa)

  const fpOnlyT = fingerprintExcelSheets(sheetWithCt({ t: 'g' }))
  const fpUndefFaT = fingerprintExcelSheets(sheetWithCt({ fa: undefined, t: 'g' }))
  assert.equal(fpOnlyT, 'h64:af04dc2c:a58a3d3c')
  assert.equal(fpUndefFaT, fpOnlyT)

  const fpEmpty = fingerprintExcelSheets(sheetWithCt({}))
  const fpBothUndef = fingerprintExcelSheets(sheetWithCt({ fa: undefined, t: undefined }))
  assert.equal(fpEmpty, 'h64:f73d47a6:cb78a465')
  assert.equal(fpBothUndef, fpEmpty)

  // inlineStr rich-text runs and extra keys fall back to hashJsonValue
  assert.equal(
    fingerprintExcelSheets(sheetWithCt({ fa: 'General', t: 'inlineStr', s: [{ v: 'hello', bl: 1 }] })),
    'h64:e90468e8:970d5105',
  )
  const fpExtra = fingerprintExcelSheets(sheetWithCt({ fa: 'General', t: 'g', custom: 42 }))
  const fpExtraRev = fingerprintExcelSheets(sheetWithCt({ custom: 42, t: 'g', fa: 'General' }))
  assert.equal(fpExtra, 'h64:9745a520:be8a7deb')
  assert.equal(fpExtraRev, fpExtra)

  // Null, undefined, array, and primitive ct values
  assert.equal(fingerprintExcelSheets(sheetWithCt(null)), 'h64:aa54f66f:eb1ad746')
  assert.equal(fingerprintExcelSheets(sheetWithCt(undefined)), 'h64:aa54f66f:eb1ad746')
  assert.equal(fingerprintExcelSheets(sheetWithCt(['General', 'g'])), 'h64:1f603a5f:88cd0933')
  assert.equal(fingerprintExcelSheets(sheetWithCt('General')), 'h64:e60e8bb3:4d767704')
  assert.equal(fingerprintExcelSheets(sheetWithCt(123)), 'h64:2dee534a:3f9750cc')
  assert.equal(fingerprintExcelSheets(sheetWithCt(true)), 'h64:87d13b7a:99536fc6')

  // Inherited keys must not skew key checks; null-prototype and non-enumerable own keys match Object.keys
  const withProto = Object.create({ inherited: 'skip', fa: 'inheritedFa' })
  withProto.t = 'n'
  assert.equal(fingerprintExcelSheets(sheetWithCt(withProto)), fingerprintExcelSheets(sheetWithCt({ t: 'n' })))
  assert.equal(fingerprintExcelSheets(sheetWithCt(withProto)), 'h64:c840014e:89802d22')

  const nullProto = Object.create(null)
  nullProto.t = 'g'
  nullProto.fa = 'General'
  assert.equal(fingerprintExcelSheets(sheetWithCt(nullProto)), fpStandard)

  const nonEnum = {}
  Object.defineProperty(nonEnum, 'fa', { value: 'General', enumerable: false })
  nonEnum.t = 'g'
  assert.equal(fingerprintExcelSheets(sheetWithCt(nonEnum)), fpOnlyT)

  // Non-string fa / t values inside standard ct shape
  assert.equal(
    fingerprintExcelSheets(sheetWithCt({ fa: null, t: 0 })),
    fingerprintExcelSheets(sheetWithCt({ t: 0, fa: null })),
  )
})

test('5-run benchmark on 50,000 populated unfrozen cells (5000x60 matrix)', () => {
  const ROWS = 5000
  const COLS = 60
  const POPULATED_COLS = 10
  const data = new Array(ROWS)
  for (let r = 0; r < ROWS; r += 1) {
    const row = new Array(COLS).fill(null)
    for (let c = 0; c < POPULATED_COLS; c += 1) {
      row[c] = c % 2 === 0
        ? { v: `R${r}C${c}`, m: `R${r}C${c}`, ct: { fa: 'General', t: 'g' } }
        : { v: r * 100 + c, m: String(r * 100 + c), ct: { fa: '0.00', t: 'n' } }
    }
    data[r] = row
  }
  const sheets = [{ name: 'Bench50k', id: 'bench', order: 0, row: ROWS, column: COLS, data }]

  // Warmup
  const expected = fingerprintExcelSheets(sheets)
  assert.match(expected, /^h64:[0-9a-f]{8}:[0-9a-f]{8}$/)
  fingerprintExcelSheets(sheets)
  fingerprintExcelSheets(sheets)

  const RUNS = 5
  const times = []
  for (let i = 0; i < RUNS; i += 1) {
    const t0 = performance.now()
    const fp = fingerprintExcelSheets(sheets)
    times.push(performance.now() - t0)
    assert.equal(fp, expected)
  }
  const sorted = times.slice().sort((a, b) => a - b)
  const median = sorted[Math.floor(sorted.length / 2)]
  console.log(`  50k unfrozen cells (${RUNS} runs): median ${median.toFixed(2)} ms`)
})

test('ExcelEditor wires content fingerprint for dirty (not bare onDirty)', () => {
  assert.match(excelSrc, /fingerprintExcelSheets/)
  assert.match(excelSrc, /baselineFingerprintRef/)
  assert.match(excelSrc, /nextFingerprint === baselineFingerprintRef\.current/)
  // Still keeps a settle window after mount
  assert.match(excelSrc, /suppressDirtyRef/)
  assert.match(excelSrc, /setTimeout/)
  assert.match(excelSrc, /excelSheetsShareContentReferences/)
  assert.match(excelSrc, /scheduleDirtyCheck/)
})

if (process.exitCode) {
  console.error(`\n${passed} passed before failure`)
  process.exit(1)
}
console.log(`\n${passed} passed`)
