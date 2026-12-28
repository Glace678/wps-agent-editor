import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import { performance } from 'node:perf_hooks'
import { fileURLToPath } from 'node:url'
import {
  applyExcelFontColorToSelection,
  excelSelectionUsesFontColor,
  getExcelSheet,
} from '../src/lightweight-office/utils/excel-color'
import * as coreEsm from '@fortune-sheet/core'

const { handleGlobalWheel } = coreEsm
const require = createRequire(import.meta.url)
const coreCjs = require('@fortune-sheet/core')

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

function read(relPath: string) {
  return readFileSync(path.join(root, relPath), 'utf8')
}

let passed = 0
function test(name: string, fn: () => void) {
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

test('ExcelEditor keeps onOp stable via watchInitialEditsRef instead of state toggling', () => {
  const src = read('src/lightweight-office/editors/ExcelEditor.tsx')
  assert.match(src, /const watchInitialEditsRef = useRef\(true\)/)
  assert.doesNotMatch(src, /setWatchInitialEdits/)
  assert.match(src, /watchInitialEditsRef\.current = false/)
  assert.match(src, /if \(!watchInitialEditsRef\.current \|\| !suppressDirtyRef\.current\) return/)
  assert.match(src, /onOp=\{handleInitialOperations\}/)
})

test('excel-color hoists api.getSheet() to 1 call across check + apply and preserves inlineStr runs', () => {
  const rows = 500
  const cols = 10
  const data = Array.from({ length: rows }, (_, r) =>
    Array.from({ length: cols }, (_, c) => (
      r === 3 && c === 2
        ? {
            v: 'rich',
            m: 'rich',
            fc: '#111111',
            ct: {
              fa: 'General',
              t: 'inlineStr',
              s: [{ v: 'hello', fc: '#111111' }, { v: 'world', fc: '#222222' }],
            },
          }
        : { v: `${r}:${c}`, m: `${r}:${c}`, fc: '#111111' }
    )),
  )
  const sheet = { id: 's1', name: 'Sheet1', data }
  let getSheetCalls = 0
  const recordedBatch: Array<{ name: string; args: unknown[] }> = []
  const api = {
    getSheet(opts?: { id?: string }) {
      getSheetCalls += 1
      assert.equal(opts?.id, 's1')
      return sheet
    },
    batchCallApis(calls: Array<{ name: string; args: unknown[] }>) {
      recordedBatch.push(...calls)
    },
  } as any

  const target = {
    sheetId: 's1',
    selection: [{ row: [0, rows - 1], column: [0, cols - 1] }],
  }

  const preloaded = getExcelSheet(api, target.sheetId)
  assert.equal(excelSelectionUsesFontColor(api, target, '#ff0000', preloaded), false)
  applyExcelFontColorToSelection(api, target, '#ff0000', preloaded)
  assert.equal(getSheetCalls, 1, 'check + apply with shared sheet must call api.getSheet() exactly once')

  assert.equal(recordedBatch.length, 2, '1 setCellFormatByRange + 1 inlineStr setCellFormat')
  assert.equal(recordedBatch[0].name, 'setCellFormatByRange')
  assert.equal(recordedBatch[1].name, 'setCellFormat')
  const updatedCt = recordedBatch[1].args[3] as { s: Array<{ fc?: string }> }
  assert.deepEqual(updatedCt.s.map((run) => run.fc), ['#ff0000', '#ff0000'])

  // Standalone calls also call api.getSheet() once each
  getSheetCalls = 0
  assert.equal(excelSelectionUsesFontColor(api, target, '#111111'), false)
  assert.equal(getSheetCalls, 1)
  getSheetCalls = 0
  applyExcelFontColorToSelection(api, target, '#00ff00')
  assert.equal(getSheetCalls, 1)
})

test('use-excel-font-pickers hoists getExcelSheet out of the selection loop', () => {
  const src = read('src/lightweight-office/editors/use-excel-font-pickers.tsx')
  assert.match(src, /const sheetData = getExcelSheet\(api\)\?\.data/)
  assert.doesNotMatch(src, /getExcelCellFromSheet\(api, row, column\)/)
})

test('@fortune-sheet/core handleGlobalWheel scales multi-row steps (>=3 rows) and skips hidden rows without _.uniq', () => {
  const visibledatarow = Array.from({ length: 100 }, (_, r) => (r + 1) * 20)
  const ctx: any = {
    visibledatarow,
    visibledatacolumn: [80, 160],
    zoomRatio: 1,
    showSearch: false,
    showReplace: false,
    filterContextMenu: null,
  }
  const cache: any = {}
  const scrollbarX = { scrollLeft: 0 }
  const scrollbarY = { scrollTop: 0 }
  let prevented = 0
  const wheelEvent = (deltaY: number, deltaMode = 0) => ({
    deltaY,
    deltaX: 0,
    deltaMode,
    preventDefault() {
      prevented += 1
    },
  })

  // 1 standard notch (deltaY=100) advances 3 rows (60px)
  handleGlobalWheel(ctx, wheelEvent(100) as any, cache, scrollbarX as any, scrollbarY as any)
  assert.equal(scrollbarY.scrollTop, 60)
  assert.equal(cache.visibleRowsUnique, undefined)
  assert.equal(cache.visibleColumnsUnique, undefined)

  // Faster scroll (deltaY=200) advances proportionally (6 rows = 120px)
  handleGlobalWheel(ctx, wheelEvent(200) as any, cache, scrollbarX as any, scrollbarY as any)
  assert.equal(scrollbarY.scrollTop, 180)

  // Scroll up 1 notch (-100) goes back 3 rows (120px)
  handleGlobalWheel(ctx, wheelEvent(-100) as any, cache, scrollbarX as any, scrollbarY as any)
  assert.equal(scrollbarY.scrollTop, 120)

  // Scroll up past top clamps cleanly to 0
  handleGlobalWheel(ctx, wheelEvent(-300) as any, cache, scrollbarX as any, scrollbarY as any)
  assert.equal(scrollbarY.scrollTop, 0)
  assert.equal(prevented, 4)

  // Hidden rows (duplicate cumulative offsets) are skipped without sticking
  const hiddenCtx: any = {
    ...ctx,
    visibledatarow: [20, 20, 20, 20, 40, 60, 80, 100, 120],
  }
  const hiddenY = { scrollTop: 20 }
  handleGlobalWheel(hiddenCtx, wheelEvent(100) as any, {} as any, scrollbarX as any, hiddenY as any)
  assert.equal(hiddenY.scrollTop, 80, 'should advance 3 visible rows past hidden duplicates')
  handleGlobalWheel(hiddenCtx, wheelEvent(-100) as any, {} as any, scrollbarX as any, hiddenY as any)
  assert.equal(hiddenY.scrollTop, 20, 'should scroll back 3 visible rows past hidden duplicates')
})

test('@fortune-sheet/react Sheet effect tracks dimensions and sheet.id rather than raw data reference', () => {
  for (const rel of [
    'node_modules/@fortune-sheet/react/dist/index.esm.js',
    'node_modules/@fortune-sheet/react/dist/index.js',
  ]) {
    const src = read(rel)
    assert.match(src, /var dataRowCount = data \? data\.length : 0;/)
    assert.match(src, /hasSheetData, dataRowCount, dataColCount, sheet\.id, context\.zoomRatio, setContext/)
  }
})

for (const [label, core] of [['ESM', coreEsm], ['CJS', coreCjs]] as const) {
  test(`@fortune-sheet/core (${label}) jfrefreshgrid short-circuits formula-free workbooks without scanning cells`, () => {
    const ctx = core.defaultContext()
    ctx.formulaCache = new core.FormulaCache()
    ctx.currentSheetId = 'sheet-1'
    ctx.allowEdit = true
    let cellReads = 0
    const rawData = Array.from({ length: 10 }, (_, r) =>
      Array.from({ length: 5 }, (_, c) => ({ v: r * 5 + c, m: String(r * 5 + c) })),
    )
    const guardedData = new Proxy(rawData, {
      get(target, prop, receiver) {
        if (typeof prop === 'string' && /^\d+$/.test(prop)) {
          cellReads += 1
        }
        return Reflect.get(target, prop, receiver)
      },
    })
    ctx.luckysheetfile = [
      {
        id: 'sheet-1',
        name: 'Sheet1',
        status: 1,
        order: 0,
        data: guardedData,
        calcChain: [],
        config: {},
      },
    ]
    ctx.formulaCache.execFunctionExist = [{ r: 0, c: 0, i: 'sheet-1' }]
    ctx.formulaCache.execFunctionGlobalData = { stale: true }

    core.jfrefreshgrid(ctx, guardedData, [{ row: [0, 9], column: [0, 4] }])

    assert.equal(cellReads, 0, `${label}: formula-free jfrefreshgrid must not scan cells`)
    assert.equal(ctx.formulaCache.execFunctionExist, undefined)
    assert.equal(ctx.formulaCache.execFunctionGlobalData, null)
  })

  test(`@fortune-sheet/core (${label}) jfrefreshgrid cleans up stale formulaCellInfoMap entries and still recalculates active formulas`, () => {
    // 1. Stale formulaCellInfoMap entry after last formula is deleted falls through and gets removed
    const staleCtx = core.defaultContext()
    staleCtx.formulaCache = new core.FormulaCache()
    staleCtx.currentSheetId = 'sheet-1'
    staleCtx.allowEdit = true
    const staleData = [[{ v: 42, m: '42' }]]
    staleCtx.luckysheetfile = [
      {
        id: 'sheet-1',
        name: 'Sheet1',
        status: 1,
        order: 0,
        data: staleData,
        calcChain: [],
        config: {},
      },
    ]
    staleCtx.formulaCache.formulaCellInfoMap = {
      'r0c0isheet-1': {
        r: 0,
        c: 0,
        id: 'sheet-1',
        func: '=1+1',
        formulaDependency: [],
        parents: {},
        chidren: {},
      },
    }
    core.jfrefreshgrid(staleCtx, staleData, [{ row: [0, 0], column: [0, 0] }])
    assert.equal(
      'r0c0isheet-1' in staleCtx.formulaCache.formulaCellInfoMap,
      false,
      `${label}: stale formulaCellInfoMap entry must be cleaned up`,
    )

    // 2. Sheet with active calcChain recalculates dependent formulas on jfrefreshgrid
    const formulaCtx = core.defaultContext()
    formulaCtx.formulaCache = new core.FormulaCache()
    formulaCtx.currentSheetId = 'sheet-1'
    formulaCtx.allowEdit = true
    const formulaData: any[][] = [
      [{ v: 25, m: '25' }, { v: 10, m: '10', f: '=A1*2' }],
    ]
    formulaCtx.luckysheetfile = [
      {
        id: 'sheet-1',
        name: 'Sheet1',
        status: 1,
        order: 0,
        data: formulaData,
        calcChain: [{ r: 0, c: 1, id: 'sheet-1' }],
        config: {},
      },
    ]
    core.setFormulaCellInfoMap(formulaCtx, formulaCtx.luckysheetfile[0].calcChain, formulaData)
    core.jfrefreshgrid(formulaCtx, formulaData, [{ row: [0, 0], column: [0, 0] }])
    assert.equal(
      formulaCtx.groupValuesRefreshData.length,
      1,
      `${label}: jfrefreshgrid must queue dependent formula recalculation`,
    )
    core.groupValuesRefresh(formulaCtx)
    assert.equal(formulaData[0][1].v, 50, `${label}: formula-bearing sheet must recalculate on jfrefreshgrid`)
  })

  test(`@fortune-sheet/core (${label}) setCellValuesByRange batches 200 formulas on 1000-formula sheet (P50 <= 35ms, P95 <= 55ms)`, () => {
    const percentile = (sorted: number[], p: number): number => {
      const idx = Math.min(sorted.length - 1, Math.floor(sorted.length * p))
      return sorted[idx]
    }
    const buildCtx = () => {
      const data: Array<Array<{ v?: number; m?: string; f?: string; ct?: { fa: string; t: string } } | null>> = []
      const calcChain: Array<{ r: number; c: number; id: string; func: [boolean, number, string]; color: string; times: number }> = []
      for (let r = 0; r < 1000; r += 1) {
        const formula = `=A${r + 1}*2`
        data.push([
          { v: r + 1, m: String(r + 1), ct: { fa: 'General', t: 'n' } },
          { f: formula, v: (r + 1) * 2, m: String((r + 1) * 2), ct: { fa: 'General', t: 'n' } },
        ])
        calcChain.push({
          r,
          c: 1,
          id: 'sheet-1',
          func: [true, (r + 1) * 2, formula],
          color: 'w',
          times: 0,
        })
      }
      const ctx = core.defaultContext()
      ctx.formulaCache = new core.FormulaCache()
      ctx.currentSheetId = 'sheet-1'
      ctx.allowEdit = true
      ctx.luckysheetfile = [
        {
          id: 'sheet-1',
          name: 'Sheet1',
          status: 1,
          order: 0,
          data,
          calcChain,
          config: {},
        },
      ]
      core.execFunctionGroup(ctx, undefined, undefined, undefined, undefined, data, true)
      core.groupValuesRefresh(ctx)
      return ctx
    }

    const batchValues: string[][] = Array.from({ length: 200 }, (_, i) => [`=A${i + 1}*3`])
    for (let w = 0; w < 3; w += 1) {
      const warmCtx = buildCtx()
      core.api.setCellValuesByRange(warmCtx, batchValues, { row: [0, 199], column: [1, 1] })
    }

    // Separate instrumentation run to verify single-batch parse count without perturbing timing
    let verifiedParseCount = 0
    {
      const countCtx = buildCtx()
      const parser = countCtx.formulaCache.parser
      const origParse = parser.parse.bind(parser)
      parser.parse = (...args: unknown[]) => {
        verifiedParseCount += 1
        return origParse(...args)
      }
      core.api.setCellValuesByRange(countCtx, batchValues, { row: [0, 199], column: [1, 1] })
    }

    const durations: number[] = []
    for (let i = 0; i < 7; i += 1) {
      const ctx = buildCtx()
      const t0 = performance.now()
      core.api.setCellValuesByRange(ctx, batchValues, { row: [0, 199], column: [1, 1] })
      durations.push(performance.now() - t0)
      const data = ctx.luckysheetfile[0].data
      assert.equal(data[0][1].v, 3, `${label}: row 0 batch formula value`)
      assert.equal(data[199][1].v, 600, `${label}: row 199 batch formula value`)
      assert.equal(data[500][1].v, 1002, `${label}: untouched row 500 formula preserved`)
    }
    durations.sort((a, b) => a - b)
    const p50 = percentile(durations, 0.5)
    const p95 = percentile(durations, 0.95)
    console.log(`  [perf] (${label}) setCellValuesByRange(200 on 1000): P50=${p50.toFixed(2)}ms P95=${p95.toFixed(2)}ms parses=${verifiedParseCount}`)
    assert.equal(verifiedParseCount, 200, `${label}: batched write must evaluate 200 formulas once instead of O(K*F)`)
    assert.ok(p50 <= 35, `${label}: setCellValuesByRange P50 ${p50.toFixed(2)}ms exceeded 35ms`)
    assert.ok(p95 <= 55, `${label}: setCellValuesByRange P95 ${p95.toFixed(2)}ms exceeded 55ms`)
  })

  test(`@fortune-sheet/core (${label}) updateDropCell batches 100 formulas down on 1001-formula sheet (P50 <= 25ms, P95 <= 40ms)`, () => {
    const percentile = (sorted: number[], p: number): number => {
      const idx = Math.min(sorted.length - 1, Math.floor(sorted.length * p))
      return sorted[idx]
    }
    const buildCtx = () => {
      const data: Array<Array<{ v?: number; m?: string; f?: string; ct?: { fa: string; t: string } } | null>> = []
      const calcChain: Array<{ r: number; c: number; id: string; func: [boolean, number, string]; color: string; times: number }> = []
      for (let r = 0; r < 1001; r += 1) {
        const formula = `=A${r + 1}*2`
        data.push([
          { v: r + 1, m: String(r + 1), ct: { fa: 'General', t: 'n' } },
          { f: formula, v: (r + 1) * 2, m: String((r + 1) * 2), ct: { fa: 'General', t: 'n' } },
          r === 0 ? { f: '=A1+10', v: 11, m: '11', ct: { fa: 'General', t: 'n' } } : null,
        ])
        calcChain.push({
          r,
          c: 1,
          id: 'sheet-1',
          func: [true, (r + 1) * 2, formula],
          color: 'w',
          times: 0,
        })
      }
      calcChain.push({
        r: 0,
        c: 2,
        id: 'sheet-1',
        func: [true, 11, '=A1+10'],
        color: 'w',
        times: 0,
      })
      const ctx = core.defaultContext()
      ctx.formulaCache = new core.FormulaCache()
      ctx.currentSheetId = 'sheet-1'
      ctx.allowEdit = true
      ctx.luckysheetfile = [
        {
          id: 'sheet-1',
          name: 'Sheet1',
          status: 1,
          order: 0,
          data,
          calcChain,
          config: {},
        },
      ]
      core.execFunctionGroup(ctx, undefined, undefined, undefined, undefined, data, true)
      core.groupValuesRefresh(ctx)
      return ctx
    }

    const runDrop = (ctx: ReturnType<typeof buildCtx>) => {
      core.dropCellCache.direction = 'down'
      core.dropCellCache.copyRange = { row: [0, 0], column: [2, 2] }
      core.dropCellCache.applyRange = { row: [1, 100], column: [2, 2] }
      core.dropCellCache.applyType = '0'
      core.updateDropCell(ctx)
    }

    for (let w = 0; w < 3; w += 1) {
      runDrop(buildCtx())
    }

    let verifiedParseCount = 0
    {
      const countCtx = buildCtx()
      const parser = countCtx.formulaCache.parser
      const origParse = parser.parse.bind(parser)
      parser.parse = (...args: unknown[]) => {
        verifiedParseCount += 1
        return origParse(...args)
      }
      runDrop(countCtx)
    }

    const durations: number[] = []
    for (let i = 0; i < 7; i += 1) {
      const ctx = buildCtx()
      const t0 = performance.now()
      runDrop(ctx)
      durations.push(performance.now() - t0)
      const data = ctx.luckysheetfile[0].data
      assert.equal(data[1][2].f, '=A2+10', `${label}: row 1 dragged formula`)
      assert.equal(data[1][2].v, 12, `${label}: row 1 dragged value`)
      assert.equal(data[100][2].f, '=A101+10', `${label}: row 100 dragged formula`)
      assert.equal(data[100][2].v, 111, `${label}: row 100 dragged value`)
    }
    durations.sort((a, b) => a - b)
    const p50 = percentile(durations, 0.5)
    const p95 = percentile(durations, 0.95)
    console.log(`  [perf] (${label}) updateDropCell(100 on 1001): P50=${p50.toFixed(2)}ms P95=${p95.toFixed(2)}ms parses=${verifiedParseCount}`)
    assert.equal(verifiedParseCount, 100, `${label}: updateDropCell must evaluate 100 dragged formulas once`)
    assert.ok(p50 <= 25, `${label}: updateDropCell P50 ${p50.toFixed(2)}ms exceeded 25ms`)
    assert.ok(p95 <= 40, `${label}: updateDropCell P95 ${p95.toFixed(2)}ms exceeded 40ms`)
  })

  test(`@fortune-sheet/core (${label}) sortDataRange on 2000x5 with 1000 formulas (P50 <= 35ms, P95 <= 55ms, calcChain.slice <= 2)`, () => {
    const percentile = (sorted: number[], p: number): number => {
      const idx = Math.max(0, Math.min(sorted.length - 1, Math.ceil(sorted.length * p) - 1))
      return sorted[idx]
    }
    const buildCtx = () => {
      const data: Array<Array<{ v?: number; m?: string; f?: string; ct?: { fa: string; t: string } }>> = []
      const calcChain: Array<{ r: number; c: number; id: string; func: [boolean, number, string]; color: string; times: number }> = []
      for (let r = 0; r < 2000; r += 1) {
        const keyVal = 2000 - r
        const col4 = r < 1000
          ? { f: `=A${r + 1}*2`, v: keyVal * 2, m: String(keyVal * 2), ct: { fa: 'General', t: 'n' } }
          : { v: r, m: String(r), ct: { fa: 'General', t: 'n' } }
        data.push([
          { v: keyVal, m: String(keyVal), ct: { fa: 'General', t: 'n' } },
          { v: r * 3, m: String(r * 3), ct: { fa: 'General', t: 'n' } },
          { v: r + 1, m: String(r + 1), ct: { fa: 'General', t: 'n' } },
          { v: r % 7, m: String(r % 7), ct: { fa: 'General', t: 'n' } },
          col4,
        ])
        if (r < 1000) {
          calcChain.push({
            r,
            c: 4,
            id: 'sheet-1',
            func: [true, keyVal * 2, `=A${r + 1}*2`],
            color: 'w',
            times: 0,
          })
        }
      }
      const ctx = core.defaultContext()
      ctx.formulaCache = new core.FormulaCache()
      ctx.currentSheetId = 'sheet-1'
      ctx.allowEdit = true
      ctx.luckysheetfile = [
        {
          id: 'sheet-1',
          name: 'Sheet1',
          status: 1,
          order: 0,
          data,
          calcChain,
          config: {},
        },
      ]
      core.execFunctionGroup(ctx, undefined, undefined, undefined, undefined, data, true)
      core.groupValuesRefresh(ctx)
      return ctx
    }

    for (let w = 0; w < 3; w += 1) {
      const warmCtx = buildCtx()
      const d = warmCtx.luckysheetfile[0].data
      core.sortDataRange(warmCtx, d, d, 0, true, 0, 1999, 0, 4)
    }

    let verifiedSliceCount = 0
    let verifiedParseCount = 0
    {
      const countCtx = buildCtx()
      const chain = countCtx.luckysheetfile[0].calcChain
      const origSlice = chain.slice.bind(chain)
      chain.slice = (...args: [number?, number?]) => {
        verifiedSliceCount += 1
        return origSlice(...args)
      }
      const parser = countCtx.formulaCache.parser
      const origParse = parser.parse.bind(parser)
      parser.parse = (...args: unknown[]) => {
        verifiedParseCount += 1
        return origParse(...args)
      }
      const d = countCtx.luckysheetfile[0].data
      core.sortDataRange(countCtx, d, d, 0, true, 0, 1999, 0, 4)
    }

    const durations: number[] = []
    for (let i = 0; i < 20; i += 1) {
      const ctx = buildCtx()
      const d = ctx.luckysheetfile[0].data
      const t0 = performance.now()
      core.sortDataRange(ctx, d, d, 0, true, 0, 1999, 0, 4)
      durations.push(performance.now() - t0)
      assert.equal(d[0][0].v, 1, `${label}: sorted first row key`)
      assert.equal(d[1999][0].v, 2000, `${label}: sorted last row key`)
      assert.equal(d[1999][4].f, '=A2000*2', `${label}: shifted formula at row 1999`)
      assert.equal(d[1999][4].v, 4000, `${label}: evaluated formula at row 1999`)
    }
    durations.sort((a, b) => a - b)
    const p50 = percentile(durations, 0.5)
    const p95 = percentile(durations, 0.95)
    console.log(`  [perf] (${label}) sortDataRange(2000x5, 1000 formulas): P50=${p50.toFixed(2)}ms P95=${p95.toFixed(2)}ms slices=${verifiedSliceCount} parses=${verifiedParseCount}`)
    assert.ok(verifiedSliceCount <= 2, `${label}: calcChain.slice() count ${verifiedSliceCount} exceeded 2`)
    assert.equal(verifiedParseCount, 1000, `${label}: each sorted formula must be evaluated exactly once`)
    assert.ok(p50 <= 35, `${label}: sortDataRange P50 ${p50.toFixed(2)}ms exceeded 35ms`)
    assert.ok(p95 <= 55, `${label}: sortDataRange P95 ${p95.toFixed(2)}ms exceeded 55ms`)
  })
}

if (process.exitCode) {
  console.error(`\n${passed} passed before failure`)
  process.exit(1)
}
console.log(`\n${passed} passed`)
process.exit(0)
