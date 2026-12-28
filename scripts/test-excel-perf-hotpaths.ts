import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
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

  test(`@fortune-sheet/core (${label}) 4001-formula 3-sheet incremental recalc meets latency & exact node budgets`, () => {
    const dataRows = 10_000
    const dataCols = 6
    const calcRows = 4000
    const windowSize = 19

    const dataMatrix = Array.from({ length: dataRows }, (_, r) => {
      const row: Array<{ v: number | string; m: string; ct: { fa: string; t: string } } | null> = new Array(dataCols).fill(null)
      row[0] = { v: (r % 10) + 1, m: String((r % 10) + 1), ct: { fa: 'General', t: 'n' } }
      if (r === 9500) {
        row[4] = { v: 100, m: '100', ct: { fa: 'General', t: 'n' } }
      }
      return row
    })

    const calcCalcChain: Array<{ r: number; c: number; id: string; func: [boolean, number, string] }> = []
    const calcMatrix = Array.from({ length: calcRows }, (_, r) => {
      const formula = `=SUM(Data!A${r + 1}:A${r + windowSize})`
      calcCalcChain.push({ r, c: 0, id: 'sheet-calc', func: [true, 0, formula] })
      return [{ v: 0, m: '0', f: formula, ct: { fa: 'General', t: 'n' } }]
    })

    const summaryFormula = '=SUM(Data!A1:A10000)'
    const summaryMatrix = [[{ v: 0, m: '0', f: summaryFormula, ct: { fa: 'General', t: 'n' } }]]
    const summaryCalcChain = [{ r: 0, c: 0, id: 'sheet-summary', func: [true, 0, summaryFormula] }]

    const ctx = core.defaultContext()
    ctx.formulaCache = new core.FormulaCache()
    ctx.currentSheetId = 'sheet-data'
    ctx.allowEdit = true
    ctx.groupValuesRefreshData = []
    ctx.luckysheetfile = [
      { id: 'sheet-data', name: 'Data', status: 1, order: 0, row: dataRows, column: dataCols, data: dataMatrix, calcChain: [], config: {} },
      { id: 'sheet-calc', name: 'Calc', status: 0, order: 1, row: calcRows, column: 2, data: calcMatrix, calcChain: calcCalcChain, config: {} },
      { id: 'sheet-summary', name: 'Summary', status: 0, order: 2, row: 10, column: 2, data: summaryMatrix, calcChain: summaryCalcChain, config: {} },
    ]

    core.setFormulaCellInfoMap(ctx, calcCalcChain, calcMatrix)
    core.setFormulaCellInfoMap(ctx, summaryCalcChain, summaryMatrix)

    // Warm up persistent reverseDepIndex and JIT hot paths before timing
    for (let w = 0; w < 10; w += 1) {
      core.setCellValue(ctx, 9500, 4, dataMatrix, 100 + w)
      core.execFunctionGroup(ctx, 9500, 4, 100 + w, 'sheet-data', dataMatrix)
      core.groupValuesRefresh(ctx)
      ctx.formulaCache.execFunctionGlobalData = null
      core.setCellValue(ctx, 2500, 0, dataMatrix, 50 + w)
      core.execFunctionGroup(ctx, 2500, 0, 50 + w, 'sheet-data', dataMatrix)
      core.groupValuesRefresh(ctx)
      ctx.formulaCache.execFunctionGlobalData = null
    }

    const perfFactor = Math.max(1, Number(process.env.WAE_PERF_BUDGET_FACTOR || '1'))
    const percentile = (values: number[], p: number): number => {
      const sorted = values.slice().sort((a, b) => a - b)
      const idx = Math.min(sorted.length - 1, Math.floor(sorted.length * p))
      return sorted[idx]
    }

    let parserCalls = 0
    const origParse = ctx.formulaCache.parser.parse.bind(ctx.formulaCache.parser)
    ctx.formulaCache.parser.parse = (expression: string, options?: Record<string, unknown>) => {
      parserCalls += 1
      return origParse(expression, options)
    }

    // 1. Zero-dependency edit on Data!E9501 (r=9500, c=4)
    const zeroDepTimes: number[] = []
    for (let iter = 0; iter < 50; iter += 1) {
      const nextVal = 1000 + iter
      parserCalls = 0
      const t0 = performance.now()
      core.setCellValue(ctx, 9500, 4, dataMatrix, nextVal)
      core.execFunctionGroup(ctx, 9500, 4, nextVal, 'sheet-data', dataMatrix)
      const refreshedCount = ctx.groupValuesRefreshData.length
      core.groupValuesRefresh(ctx)
      ctx.formulaCache.execFunctionGlobalData = null
      const dt = performance.now() - t0
      assert.equal(refreshedCount, 0, `${label}: zero-dep edit must recalculate 0 nodes`)
      assert.equal(parserCalls, 0, `${label}: zero-dep edit must make 0 parser calls`)
      zeroDepTimes.push(dt)
    }
    const zeroP50 = percentile(zeroDepTimes, 0.5)
    const zeroP95 = percentile(zeroDepTimes, 0.95)
    assert.ok(zeroP50 <= 1.0 * perfFactor, `${label}: zero-dep P50=${zeroP50.toFixed(3)}ms exceeded ${(1.0 * perfFactor).toFixed(1)}ms`)
    assert.ok(zeroP95 <= 2.0 * perfFactor, `${label}: zero-dep P95=${zeroP95.toFixed(3)}ms exceeded ${(2.0 * perfFactor).toFixed(1)}ms`)

    // 2. 20-dependent edit on Data!A2501 (r=2500, c=0): 19 Calc sliding windows + 1 Summary
    const dep20Times: number[] = []
    for (let iter = 0; iter < 50; iter += 1) {
      const nextVal = 100 + iter
      parserCalls = 0
      const t0 = performance.now()
      core.setCellValue(ctx, 2500, 0, dataMatrix, nextVal)
      core.execFunctionGroup(ctx, 2500, 0, nextVal, 'sheet-data', dataMatrix)
      const refreshedCount = ctx.groupValuesRefreshData.length
      core.groupValuesRefresh(ctx)
      ctx.formulaCache.execFunctionGlobalData = null
      const dt = performance.now() - t0
      assert.equal(refreshedCount, 20, `${label}: Data!A2501 edit must recalculate exactly 20 nodes`)
      assert.equal(parserCalls, 20, `${label}: Data!A2501 edit must make exactly 20 parser calls`)
      dep20Times.push(dt)
    }
    const dep20P50 = percentile(dep20Times, 0.5)
    const dep20P95 = percentile(dep20Times, 0.95)
    assert.ok(dep20P50 <= 3.0 * perfFactor, `${label}: 20-dep P50=${dep20P50.toFixed(3)}ms exceeded ${(3.0 * perfFactor).toFixed(1)}ms`)
    assert.ok(dep20P95 <= 5.0 * perfFactor, `${label}: 20-dep P95=${dep20P95.toFixed(3)}ms exceeded ${(5.0 * perfFactor).toFixed(1)}ms`)

    console.log(
      `  [${label} 4001-formula bench] zero-dep P50=${zeroP50.toFixed(3)}ms P95=${zeroP95.toFixed(3)}ms | 20-dep P50=${dep20P50.toFixed(3)}ms P95=${dep20P95.toFixed(3)}ms`,
    )
  })

  test(`@fortune-sheet/core (${label}) zero-dep edit stays near-O(1) across 1000/3000/6000 formulas`, () => {
    const measureZeroDepP50 = (formulaCount: number): number => {
      const dataRows = formulaCount + 50
      const dataMatrix = Array.from({ length: dataRows }, (_, r) => [
        { v: (r % 5) + 1, m: String((r % 5) + 1), ct: { fa: 'General', t: 'n' } },
        null,
        null,
        null,
        r === dataRows - 1 ? { v: 1, m: '1', ct: { fa: 'General', t: 'n' } } : null,
      ])
      const calcChain: Array<{ r: number; c: number; id: string; func: [boolean, number, string] }> = []
      const calcMatrix = Array.from({ length: formulaCount }, (_, r) => {
        const formula = `=SUM(Data!A${r + 1}:A${r + 20})`
        calcChain.push({ r, c: 0, id: 's-calc', func: [true, 0, formula] })
        return [{ v: 0, m: '0', f: formula, ct: { fa: 'General', t: 'n' } }]
      })
      const ctx = core.defaultContext()
      ctx.formulaCache = new core.FormulaCache()
      ctx.currentSheetId = 's-data'
      ctx.allowEdit = true
      ctx.groupValuesRefreshData = []
      ctx.luckysheetfile = [
        { id: 's-data', name: 'Data', status: 1, order: 0, row: dataRows, column: 5, data: dataMatrix, calcChain: [], config: {} },
        { id: 's-calc', name: 'Calc', status: 0, order: 1, row: formulaCount, column: 2, data: calcMatrix, calcChain, config: {} },
      ]
      core.setFormulaCellInfoMap(ctx, calcChain, calcMatrix)
      const targetRow = dataRows - 1
      core.execFunctionGroup(ctx, targetRow, 4, 1, 's-data', dataMatrix)
      core.groupValuesRefresh(ctx)

      const samples: number[] = []
      for (let i = 0; i < 30; i += 1) {
        const t0 = performance.now()
        core.setCellValue(ctx, targetRow, 4, dataMatrix, 10 + i)
        core.execFunctionGroup(ctx, targetRow, 4, 10 + i, 's-data', dataMatrix)
        core.groupValuesRefresh(ctx)
        samples.push(performance.now() - t0)
      }
      samples.sort((a, b) => a - b)
      return samples[Math.floor(samples.length * 0.5)]
    }

    const p50_1000 = measureZeroDepP50(1000)
    const p50_3000 = measureZeroDepP50(3000)
    const p50_6000 = measureZeroDepP50(6000)
    assert.ok(p50_1000 <= 1.5, `${label}: 1000-formula zero-dep P50=${p50_1000.toFixed(3)}ms exceeded 1.5ms`)
    assert.ok(p50_3000 <= 1.5, `${label}: 3000-formula zero-dep P50=${p50_3000.toFixed(3)}ms exceeded 1.5ms`)
    assert.ok(p50_6000 <= 1.5, `${label}: 6000-formula zero-dep P50=${p50_6000.toFixed(3)}ms exceeded 1.5ms`)
    const baselineFloor = Math.max(p50_1000, 0.1)
    assert.ok(
      p50_6000 <= baselineFloor * 2,
      `${label}: 6000-formula P50 (${p50_6000.toFixed(3)}ms) grew >2x over 1000-formula P50 (${p50_1000.toFixed(3)}ms)`,
    )
    console.log(
      `  [${label} scaling bench] 1000=${p50_1000.toFixed(3)}ms | 3000=${p50_3000.toFixed(3)}ms | 6000=${p50_6000.toFixed(3)}ms`,
    )
  })
}

if (process.exitCode) {
  console.error(`\n${passed} passed before failure`)
  process.exit(1)
}
console.log(`\n${passed} passed`)
process.exit(0)
