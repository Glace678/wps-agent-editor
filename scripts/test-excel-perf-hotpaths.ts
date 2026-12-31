import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import { performance } from 'node:perf_hooks'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'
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
  assert.match(src, /const shouldWatchInitialOperations = useCallback\(\s*\(\) => watchInitialEditsRef\.current && suppressDirtyRef\.current,\s*\[\],?\s*\)/)
  assert.match(src, /shouldEmitOp=\{shouldWatchInitialOperations\}/)
})

test('@fortune-sheet/react ESM and CJS gate patchToOp via shouldEmitOp, bound undoList FIFO, and rAF-coalesce mousemove', () => {
  for (const rel of [
    'node_modules/@fortune-sheet/react/dist/index.esm.js',
    'node_modules/@fortune-sheet/react/dist/index.js',
  ]) {
    const src = read(rel)
    assert.match(src, /var _excluded = \["onChange", "onOp", "shouldEmitOp", "data"\];/)
    assert.match(src, /if \(onOp && \(!shouldEmitOp \|\| shouldEmitOp\(\)\)\)/)
    assert.match(src, /shouldProcessMouseMoveInContext/)
    assert.match(src, /pendingMouseMoveRef\.current = \{/)
    assert.match(src, /cancelAnimationFrame\(mouseMoveRafRef\.current\)/)
    assert.match(src, /trimBoundedUndoList\(globalCache\.current\.undoList\)/)

    // Extract and run the real trimBoundedUndoList implementation from the bundle
    const trimBlockMatch = src.match(
      /var MAX_UNDO_STEPS = \d+;[\s\S]*?function trimBoundedUndoList\(undoList\) \{[\s\S]*?\n\}/,
    )
    assert.ok(trimBlockMatch, `${rel}: trimBoundedUndoList block not found`)
    const sandbox: Record<string, unknown> = {}
    vm.runInNewContext(
      `${trimBlockMatch[0]}\nthis.trimBoundedUndoList = trimBoundedUndoList;\nthis.MAX_UNDO_STEPS = MAX_UNDO_STEPS;\nthis.MAX_UNDO_PATCHES = MAX_UNDO_PATCHES;`,
      sandbox,
    )
    const trimBoundedUndoList = sandbox.trimBoundedUndoList as (
      list: Array<{ id: number; patches: unknown[]; inversePatches: unknown[] }>,
    ) => void
    const maxSteps = sandbox.MAX_UNDO_STEPS as number
    const maxPatches = sandbox.MAX_UNDO_PATCHES as number
    assert.equal(maxSteps, 100)
    assert.equal(maxPatches, 200000)

    // 1. Step count cap: 150 steps -> FIFO trim to 100, keeping steps 50..149
    const stepList: Array<{ id: number; patches: unknown[]; inversePatches: unknown[] }> = []
    for (let i = 0; i < 150; i += 1) {
      stepList.push({ id: i, patches: [i], inversePatches: [i] })
      trimBoundedUndoList(stepList)
    }
    assert.equal(stepList.length, 100, `${rel}: undoList must cap at MAX_UNDO_STEPS`)
    assert.equal(stepList[0].id, 50, `${rel}: oldest steps must be evicted FIFO`)
    assert.equal(stepList[stepList.length - 1].id, 149, `${rel}: newest step must be retained`)

    // 2. Patch count cap: 25 steps of 20,000 patches each -> capped at <= 200,000 patches (10 steps)
    const patchList: Array<{ id: number; patches: unknown[]; inversePatches: unknown[] }> = []
    const bigPatches = new Array(10000)
    for (let i = 0; i < 25; i += 1) {
      patchList.push({ id: i, patches: bigPatches, inversePatches: bigPatches })
      trimBoundedUndoList(patchList)
    }
    assert.equal(patchList.length, 10, `${rel}: undoList must cap total patches at MAX_UNDO_PATCHES`)
    assert.equal(patchList[0].id, 15)
    assert.equal(patchList[patchList.length - 1].id, 24)

    // 3. Single oversized paste (> MAX_UNDO_PATCHES) still retains latest 1 step
    const hugeList: Array<{ id: number; patches: unknown[]; inversePatches: unknown[] }> = [
      { id: 1, patches: [1], inversePatches: [1] },
      { id: 2, patches: new Array(150000), inversePatches: new Array(150000) },
    ]
    trimBoundedUndoList(hugeList)
    assert.equal(hugeList.length, 1, `${rel}: must always keep at least the latest 1 undo step`)
    assert.equal(hugeList[0].id, 2)

    // 4. Runtime check of emitOp gating extracted from the bundle
    const emitBlockMatch = src.match(
      /var emitOp = (?:React\.)?useCallback\((function \(ctx, patches, options\) \{[\s\S]*?\}), \[onOp, shouldEmitOp\]\);/,
    )
    assert.ok(emitBlockMatch, `${rel}: emitOp block not found`)
    let patchToOpCalls = 0
    let onOpCalls = 0
    let gateEnabled = false
    const emitSandbox: Record<string, unknown> = {
      onOp: () => {
        onOpCalls += 1
      },
      shouldEmitOp: () => gateEnabled,
      patchToOp: () => {
        patchToOpCalls += 1
        return [{ op: 'replace', id: 's1', path: ['data', 0, 0], value: 1 }]
      },
      core: {
        patchToOp: () => {
          patchToOpCalls += 1
          return [{ op: 'replace', id: 's1', path: ['data', 0, 0], value: 1 }]
        },
      },
    }
    const emitFn = vm.runInNewContext(`(${emitBlockMatch[1]})`, emitSandbox) as (
      ctx: unknown,
      patches: unknown[],
      options: unknown,
    ) => void

    emitFn({}, [{ op: 'replace' }], {})
    assert.equal(patchToOpCalls, 0, `${rel}: shouldEmitOp() === false must skip patchToOp completely`)
    assert.equal(onOpCalls, 0, `${rel}: shouldEmitOp() === false must skip onOp completely`)

    gateEnabled = true
    emitFn({}, [{ op: 'replace' }], {})
    assert.equal(patchToOpCalls, 1, `${rel}: shouldEmitOp() === true must invoke patchToOp`)
    assert.equal(onOpCalls, 1, `${rel}: shouldEmitOp() === true must invoke onOp`)

    emitSandbox.shouldEmitOp = undefined
    emitFn({}, [{ op: 'replace' }], {})
    assert.equal(patchToOpCalls, 2, `${rel}: omitted shouldEmitOp must preserve backward compatibility`)
    assert.equal(onOpCalls, 2)
  }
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

    const defaultFactor = Number(process.env.WAE_STRUCTURAL_CONCURRENCY || '1') > 1 ? 2.5 : 1
    const perfFactor = Math.max(1, Number(process.env.WAE_PERF_BUDGET_FACTOR || String(defaultFactor)))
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

  test(`@fortune-sheet/core (${label}) getComputeMap caches by (data, ruleArr), invalidates on edits, and computes top10/last10/highlight accurately`, () => {
    const rowCount = 10000
    const data = Array.from({ length: rowCount }, (_, r) => [
      { v: r + 1, m: String(r + 1), ct: { fa: 'General', t: 'n' } },
      { v: rowCount - r, m: String(rowCount - r), ct: { fa: 'General', t: 'n' } },
    ])
    const rules = [
      {
        type: 'default',
        conditionName: 'top10',
        conditionValue: [5],
        cellrange: [{ row: [0, rowCount - 1], column: [0, 0] }],
        format: { textColor: '#9c0006', cellColor: '#ffc7ce' },
      },
      {
        type: 'default',
        conditionName: 'last10',
        conditionValue: [3],
        cellrange: [{ row: [0, rowCount - 1], column: [1, 1] }],
        format: { textColor: '#006100', cellColor: '#c6efce' },
      },
      {
        type: 'default',
        conditionName: 'greaterThan',
        conditionValue: [9998],
        cellrange: [{ row: [0, rowCount - 1], column: [0, 0] }],
        format: { textColor: '#111111', cellColor: '#ffeb9c' },
      },
    ]
    const ctx = core.defaultContext()
    ctx.currentSheetId = 'cf-sheet'
    ctx.luckysheetfile = [
      {
        id: 'cf-sheet',
        name: 'CF',
        status: 1,
        order: 0,
        data,
        luckysheet_conditionformat_save: rules,
        config: {},
      },
    ]

    const t0 = performance.now()
    const firstMap = core.getComputeMap(ctx)
    const firstMs = performance.now() - t0
    assert.ok(firstMap !== null, `${label}: computeMap must not be null`)
    assert.ok(firstMs < 1500, `${label}: 10k-row top10/last10 must finish quickly (took ${firstMs.toFixed(1)}ms)`)

    // Top 5 in col 0 are rows 9995..9999; rows 9998..9999 are then overwritten by greaterThan > 9998.
    assert.equal(firstMap['9994_0'], undefined)
    assert.equal(firstMap['9995_0']?.cellColor, '#ffc7ce')
    assert.equal(firstMap['9997_0']?.cellColor, '#ffc7ce')
    assert.equal(firstMap['9998_0']?.cellColor, '#ffeb9c')
    assert.equal(firstMap['9999_0']?.cellColor, '#ffeb9c')

    // Last 3 in col 1 (values 1, 2, 3) are rows 9997..9999.
    assert.equal(firstMap['9996_1'], undefined)
    assert.equal(firstMap['9997_1']?.cellColor, '#c6efce')
    assert.equal(firstMap['9999_1']?.cellColor, '#c6efce')

    // Cache hit on unchanged refs returns the exact same object in O(1).
    const secondMap = core.getComputeMap(ctx)
    assert.strictEqual(secondMap, firstMap, `${label}: unchanged (data, ruleArr) must return cached computeMap`)

    // Replacing data reference (Immer path) invalidates cache immediately.
    const updatedData = data.slice()
    updatedData[0] = [
      { v: 20000, m: '20000', ct: { fa: 'General', t: 'n' } },
      data[0][1],
    ]
    ctx.luckysheetfile[0].data = updatedData
    const afterDataChange = core.getComputeMap(ctx)
    assert.notStrictEqual(afterDataChange, firstMap, `${label}: new data ref must invalidate CF cache`)
    assert.equal(afterDataChange['0_0']?.cellColor, '#ffeb9c')
    assert.equal(afterDataChange['9995_0'], undefined, `${label}: old 5th highest must drop out of top5`)

    // In-place mutation + jfrefreshgrid invalidates cache immediately.
    updatedData[1][0] = { v: 30000, m: '30000', ct: { fa: 'General', t: 'n' } }
    ctx.formulaCache = new core.FormulaCache()
    core.jfrefreshgrid(ctx, updatedData, [{ row: [1, 1], column: [0, 0] }])
    const afterRefresh = core.getComputeMap(ctx)
    assert.notStrictEqual(afterRefresh, afterDataChange, `${label}: jfrefreshgrid must invalidate CF cache`)
    assert.equal(afterRefresh['1_0']?.cellColor, '#ffeb9c')
  })

  test(`@fortune-sheet/core (${label}) Canvas batches gridlines, skips default-bg fillRect, persists overflow cache, and cellOverflow_colIn does O(1) row lookup`, () => {
    const strokeCalls: Array<{ lineWidth: number; strokeStyle: string }> = []
    const fillRectCalls: Array<{ x: number; y: number; w: number; h: number; fillStyle: string }> = []
    const lineSegments: Array<{ x1: number; y1: number; x2: number; y2: number }> = []
    let curX = 0
    let curY = 0
    const mockRenderCtx = {
      fillStyle: '#000000',
      strokeStyle: '#000000',
      lineWidth: 1,
      font: '',
      textBaseline: 'middle',
      save() {},
      restore() {},
      scale() {},
      clearRect() {},
      beginPath() {},
      closePath() {},
      rect() {},
      clip() {},
      moveTo(x: number, y: number) {
        curX = x
        curY = y
      },
      lineTo(x: number, y: number) {
        lineSegments.push({ x1: curX, y1: curY, x2: x, y2: y })
        curX = x
        curY = y
      },
      stroke() {
        strokeCalls.push({ lineWidth: mockRenderCtx.lineWidth, strokeStyle: mockRenderCtx.strokeStyle })
      },
      fill() {},
      fillRect(x: number, y: number, w: number, h: number) {
        fillRectCalls.push({ x, y, w, h, fillStyle: mockRenderCtx.fillStyle })
      },
      fillText() {},
      measureText(text: string) {
        return {
          width: text.length * 10,
          actualBoundingBoxAscent: 8,
          actualBoundingBoxDescent: 2,
        }
      },
    }
    const mockCanvasEl = {
      getContext(kind: string) {
        if (kind === '2d') {
          return mockRenderCtx
        }
        return null
      },
    }

    const rows = 20
    const cols = 10
    const data: Array<Array<Record<string, unknown> | null>> = Array.from({ length: rows }, () =>
      Array.from({ length: cols }, () => null),
    )
    // Colored cell at (0, 0)
    data[0][0] = { v: 'Colored', m: 'Colored', bg: '#ffeb3b' }
    // Overflowing text at (1, 0) (width 15 chars * 10 = 150px > 80px col width, overflows into col 1)
    data[1][0] = { v: 'VeryLongText123', m: 'VeryLongText123', tb: '1', ht: '1' }
    // Merged cell at (2, 2) spanning 2x2
    data[2][2] = { v: 'Merged', m: 'Merged', mc: { r: 2, c: 2, rs: 2, cs: 2 } }
    data[2][3] = { mc: { r: 2, c: 2 } }
    data[3][2] = { mc: { r: 2, c: 2 } }
    data[3][3] = { mc: { r: 2, c: 2 } }

    const ctx = core.defaultContext()
    ctx.currentSheetId = 'grid-sheet'
    ctx.devicePixelRatio = 1
    ctx.zoomRatio = 1
    ctx.showGridLines = true
    ctx.luckysheetcurrentisPivotTable = false
    ctx.rowHeaderWidth = 46
    ctx.columnHeaderHeight = 20
    ctx.luckysheetTableContentHW = [800, 400]
    ctx.visibledatarow = Array.from({ length: rows }, (_, r) => (r + 1) * 20)
    ctx.visibledatacolumn = Array.from({ length: cols }, (_, c) => (c + 1) * 80)
    ctx.config = {
      merge: {
        '2_2': { r: 2, c: 2, rs: 2, cs: 2 },
      },
    }
    ctx.luckysheetfile = [
      {
        id: 'grid-sheet',
        name: 'Grid',
        status: 1,
        order: 0,
        data,
        config: ctx.config,
      },
    ]

    const canvas = new core.Canvas(mockCanvasEl, ctx)

    // Verify O(1) cellOverflow_colIn hits exact row and skips unrelated rows.
    const overflowMap = {
      1: { 0: { r: 1, stc: 0, edc: 1 } },
      5: { 2: { r: 5, stc: 2, edc: 4 } },
    }
    const missRow = canvas.cellOverflow_colIn(overflowMap, 0, 0, 0, 9)
    assert.equal(missRow.colIn, false)
    assert.equal(missRow.colLast, false)
    const hitMid = canvas.cellOverflow_colIn(overflowMap, 1, 0, 0, 9)
    assert.equal(hitMid.colIn, true)
    assert.equal(hitMid.colLast, false)
    const hitEnd = canvas.cellOverflow_colIn(overflowMap, 1, 1, 0, 9)
    assert.equal(hitEnd.colIn, true)
    assert.equal(hitEnd.colLast, true)
    assert.equal(hitEnd.rowIndex, 1)
    assert.equal(hitEnd.colIndex, 0)

    canvas.drawMain({ scrollWidth: 0, scrollHeight: 0, clear: true })

    // Gridline strokes must be batched: 1 for normal cells + 1 for merged cell = 2 (<= 4).
    assert.ok(
      strokeCalls.length <= 2,
      `${label}: batched gridlines must emit <= 2 stroke() calls, got ${strokeCalls.length}`,
    )

    // fillRect calls: 1 page base + 1 colored cell (0,0) + 1 merged cell (2,2) = 3 (not 200!).
    assert.equal(
      fillRectCalls.length,
      3,
      `${label}: default-bg fillRect must be skipped (expected 3 fillRects, got ${fillRectCalls.length})`,
    )

    // Overflow interior right border between (1,0) and (1,1) at x = 80 + 46 - 2 + 0.5 = 124.5, y = 19+20..40+20 (39..60) must be skipped.
    const overflowCrossLine = lineSegments.find(
      (seg) => Math.abs(seg.x1 - 124.5) < 0.01 && Math.abs(seg.x2 - 124.5) < 0.01 && seg.y1 >= 38 && seg.y2 <= 61,
    )
    assert.equal(overflowCrossLine, undefined, `${label}: batched gridlines must not cross overflowing text`)

    // Cache persistence: second drawMain with unchanged refs reuses cellOverflowMapCache.
    const cachedRow1 = canvas.cellOverflowMapCache[1]
    assert.ok(cachedRow1 != null, `${label}: row 1 overflow must be cached`)
    assert.equal(canvas.cellOverflowMapCache[0], null, `${label}: non-overflow row 0 must be cached as null`)

    canvas.drawMain({ scrollWidth: 0, scrollHeight: 0, clear: false })
    assert.strictEqual(canvas.cellOverflowMapCache[1], cachedRow1, `${label}: overflow cache must persist across frames`)

    // Changing zoomRatio invalidates overflow cache.
    ctx.zoomRatio = 1.25
    canvas.drawMain({ scrollWidth: 0, scrollHeight: 0, clear: false })
    assert.notStrictEqual(canvas.cellOverflowMapCache[1], cachedRow1, `${label}: zoomRatio change must invalidate overflow cache`)
    clearTimeout(canvas.measureTextCacheTimeOut)
  })

  test(`@fortune-sheet/core (${label}) single-cell recalc keeps exact incremental node count and low P50/P95`, () => {
    const rows = 200
    const cols = 10
    const data = Array.from({ length: rows }, (_, r) =>
      Array.from({ length: cols }, (_, c) => {
        if (c === 0) {
          return { v: r + 1, m: String(r + 1), ct: { fa: 'General', t: 'n' } }
        }
        if (c === 1) {
          return { v: (r + 1) * 2, m: String((r + 1) * 2), f: `=A${r + 1}*2`, ct: { fa: 'General', t: 'n' } }
        }
        if (c === 2) {
          return { v: (r + 1) * 2 + 1, m: String((r + 1) * 2 + 1), f: `=B${r + 1}+1`, ct: { fa: 'General', t: 'n' } }
        }
        return null
      }),
    )
    const calcChain: Array<{ r: number; c: number; id: string; func: [boolean, number, string] }> = []
    for (let r = 0; r < rows; r += 1) {
      calcChain.push({ r, c: 1, id: 's1', func: [true, (r + 1) * 2, `=A${r + 1}*2`] })
      calcChain.push({ r, c: 2, id: 's1', func: [true, (r + 1) * 2 + 1, `=B${r + 1}+1`] })
    }
    const ctx = core.defaultContext()
    ctx.formulaCache = new core.FormulaCache()
    ctx.luckysheetfile = [
      { id: 's1', name: 'Sheet1', order: 0, status: 1, row: rows, column: cols, data, calcChain },
    ]
    ctx.currentSheetId = 's1'
    ctx.allowEdit = true
    core.setFormulaCellInfoMap(ctx, calcChain, data)

    const samples: number[] = []
    let totalNodes = 0
    const iterations = 100
    for (let i = 0; i < iterations; i += 1) {
      const r = i % rows
      const t0 = performance.now()
      core.setCellValue(ctx, r, 0, data, i + 10)
      core.execFunctionGroup(ctx, r, 0, i + 10, 's1', data)
      totalNodes += ctx.groupValuesRefreshData.length
      core.groupValuesRefresh(ctx)
      samples.push(performance.now() - t0)
    }
    samples.sort((a, b) => a - b)
    const p50 = samples[Math.floor(iterations * 0.5)]
    const p95 = samples[Math.floor(iterations * 0.95)]
    const avgNodes = totalNodes / iterations
    assert.equal(avgNodes, 2, `${label}: single-cell edit must recalculate exactly 2 dependent nodes`)
    assert.ok(p50 < 25, `${label}: single-cell recalc P50 (${p50.toFixed(3)}ms) must stay well under budget`)
    assert.ok(p95 < 50, `${label}: single-cell recalc P95 (${p95.toFixed(3)}ms) must stay well under budget`)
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
    const batchPerfFactor = Math.max(
      1,
      Number(process.env.WAE_PERF_BUDGET_FACTOR || (Number(process.env.WAE_STRUCTURAL_CONCURRENCY || '1') > 1 ? '2.5' : '1')),
    )
    assert.equal(verifiedParseCount, 200, `${label}: batched write must evaluate 200 formulas once instead of O(K*F)`)
    assert.ok(p50 <= 35 * batchPerfFactor, `${label}: setCellValuesByRange P50 ${p50.toFixed(2)}ms exceeded ${(35 * batchPerfFactor).toFixed(1)}ms`)
    assert.ok(p95 <= 55 * batchPerfFactor, `${label}: setCellValuesByRange P95 ${p95.toFixed(2)}ms exceeded ${(55 * batchPerfFactor).toFixed(1)}ms`)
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
    const dropPerfFactor = Math.max(
      1,
      Number(process.env.WAE_PERF_BUDGET_FACTOR || (Number(process.env.WAE_STRUCTURAL_CONCURRENCY || '1') > 1 ? '2.5' : '1')),
    )
    assert.equal(verifiedParseCount, 100, `${label}: updateDropCell must evaluate 100 dragged formulas once`)
    assert.ok(p50 <= 25 * dropPerfFactor, `${label}: updateDropCell P50 ${p50.toFixed(2)}ms exceeded ${(25 * dropPerfFactor).toFixed(1)}ms`)
    assert.ok(p95 <= 40 * dropPerfFactor, `${label}: updateDropCell P95 ${p95.toFixed(2)}ms exceeded ${(40 * dropPerfFactor).toFixed(1)}ms`)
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
    const sortPerfFactor = Math.max(
      1,
      Number(process.env.WAE_PERF_BUDGET_FACTOR || (Number(process.env.WAE_STRUCTURAL_CONCURRENCY || '1') > 1 ? '2.5' : '1')),
    )
    assert.ok(verifiedSliceCount <= 2, `${label}: calcChain.slice() count ${verifiedSliceCount} exceeded 2`)
    assert.equal(verifiedParseCount, 1000, `${label}: each sorted formula must be evaluated exactly once`)
    assert.ok(p50 <= 35 * sortPerfFactor, `${label}: sortDataRange P50 ${p50.toFixed(2)}ms exceeded ${(35 * sortPerfFactor).toFixed(1)}ms`)
    assert.ok(p95 <= 55 * sortPerfFactor, `${label}: sortDataRange P95 ${p95.toFixed(2)}ms exceeded ${(55 * sortPerfFactor).toFixed(1)}ms`)
  })

  test(`@fortune-sheet/core (${label}) getMeasureText caches by zoomRatio+baseline+font and caches alphabetic reference strings`, () => {
    core.clearMeasureTextCache()
    const measured: string[] = []
    const renderCtx = {
      font: 'normal normal normal 11pt Arial',
      textBaseline: 'alphabetic',
      textAlign: 'start',
      measureText(text: string) {
        measured.push(`${text}|${this.textBaseline}|${this.font}`)
        return {
          width: text.length * 7,
          actualBoundingBoxAscent: 10,
          actualBoundingBoxDescent: text === 'gjpqy' ? 4 : 1,
        }
      },
    }
    const sheetCtx1 = { zoomRatio: 1, defaultFontSize: 11 }
    const sheetCtx15 = { zoomRatio: 1.5, defaultFontSize: 11 }

    const first = core.getMeasureText('Hello', renderCtx, sheetCtx1)
    assert.equal(measured.length, 3, `${label}: cold alphabetic measure should measure value + gjpqy + abcdABCD`)
    assert.equal(first.width, 35)
    assert.equal(first.actualBoundingBoxDescent, 4)

    // Repeat identical key -> 100% cache hit (0 native measureText calls)
    const second = core.getMeasureText('Hello', renderCtx, sheetCtx1)
    assert.equal(measured.length, 3, `${label}: repeated getMeasureText must hit cache`)
    assert.strictEqual(second, first)

    // Different value with same font+baseline -> only 1 native measureText (gjpqy & abcdABCD hit raw cache)
    const other = core.getMeasureText('World', renderCtx, sheetCtx1)
    assert.equal(measured.length, 4, `${label}: second value must reuse cached gjpqy/abcdABCD`)
    assert.equal(other.actualBoundingBoxDescent, 4)

    // Different zoomRatio must NOT collide with zoomRatio=1 cache
    const zoomed = core.getMeasureText('Hello', renderCtx, sheetCtx15)
    assert.equal(measured.length, 5, `${label}: different zoomRatio must re-measure value while reusing raw refs`)
    assert.equal(zoomed.width, 35 * 1.5)
    assert.equal(zoomed.actualBoundingBoxDescent, 4 * 1.5)

    // Repeat zoomed -> 100% cache hit
    const zoomedHit = core.getMeasureText('Hello', renderCtx, sheetCtx15)
    assert.equal(measured.length, 5, `${label}: repeated zoomed getMeasureText must hit cache`)
    assert.strictEqual(zoomedHit, zoomed)

    // Different textBaseline must NOT collide
    renderCtx.textBaseline = 'top'
    const topMeasured = core.getMeasureText('Hello', renderCtx, sheetCtx1)
    assert.equal(measured.length, 6, `${label}: different textBaseline must not reuse alphabetic entry`)
    assert.equal(topMeasured.actualBoundingBoxDescent, 1)
  })

  test(`@fortune-sheet/core (${label}) isSupportBoundingBox caches per context instance and getCellTextInfo caches safely`, () => {
    core.clearMeasureTextCache()
    let probeCalls = 0
    let totalMeasureCalls = 0
    const renderCtx = {
      font: 'normal normal normal 11pt Arial',
      textBaseline: 'alphabetic',
      textAlign: 'start',
      measureText(text: string) {
        totalMeasureCalls += 1
        if (text === '田') {
          probeCalls += 1
        }
        return {
          width: text.length * 8,
          actualBoundingBoxAscent: 11,
          actualBoundingBoxDescent: text === 'gjpqy' ? 3 : 1,
        }
      },
    }
    assert.equal(core.isSupportBoundingBox(renderCtx), true)
    assert.equal(core.isSupportBoundingBox(renderCtx), true)
    assert.equal(core.isSupportBoundingBox(renderCtx), true)
    assert.equal(probeCalls, 1, `${label}: isSupportBoundingBox must probe "田" only once per context`)

    const sheetCtx = { zoomRatio: 1, defaultFontSize: 11 }
    const cellA = { v: 'Alpha', m: 'Alpha' }
    const opt1 = { r: 0, c: 0, cellWidth: 100, cellHeight: 20 }
    const info1 = core.getCellTextInfo(cellA, renderCtx, sheetCtx, opt1)
    assert.ok(info1 && info1.type === 'plain')
    const callsAfterFirst = totalMeasureCalls

    // Simulate header/other draw mutating textBaseline before cache hit
    renderCtx.textBaseline = 'middle'
    const info1Hit = core.getCellTextInfo(cellA, renderCtx, sheetCtx, opt1)
    assert.strictEqual(info1Hit, info1, `${label}: identical cell/layout/zoom must hit measureTextCellInfoCache`)
    assert.equal(totalMeasureCalls, callsAfterFirst, `${label}: cache hit must invoke 0 measureText calls`)
    assert.equal(renderCtx.textBaseline, 'alphabetic', `${label}: cache hit must restore textBaseline`)

    // Changing cell value must invalidate
    const cellB = { v: 'BetaLonger', m: 'BetaLonger' }
    const infoB = core.getCellTextInfo(cellB, renderCtx, sheetCtx, opt1)
    assert.notStrictEqual(infoB, info1)
    assert.equal(infoB.values[0].content, 'BetaLonger')

    // Changing cellWidth must invalidate
    const infoWide = core.getCellTextInfo(cellA, renderCtx, sheetCtx, { r: 0, c: 0, cellWidth: 200, cellHeight: 20 })
    assert.notStrictEqual(infoWide, info1)

    // Changing zoomRatio must invalidate
    const infoZoom = core.getCellTextInfo(cellA, renderCtx, { zoomRatio: 1.5, defaultFontSize: 11 }, opt1)
    assert.notStrictEqual(infoZoom, info1)
    assert.equal(infoZoom.textWidthAll, info1.textWidthAll * 1.5)
  })
}

test('@fortune-sheet/core ESM and CJS contain zero new Function / eval occurrences and export helper markers', () => {
  for (const rel of [
    'node_modules/@fortune-sheet/core/dist/index.esm.js',
    'node_modules/@fortune-sheet/core/dist/index.js',
  ]) {
    const src = read(rel)
    assert.equal(src.includes('new Function('), false, `${rel} must not contain new Function(`)
    assert.equal(/\beval\s*\(/.test(src), false, `${rel} must not contain eval(`)
    assert.equal(src.includes('function cloneTemplateRow(templateRow)'), true, `${rel} missing cloneTemplateRow`)
    assert.equal(src.includes('function cloneCellForPaste(cell)'), true, `${rel} missing cloneCellForPaste`)
  }
})

for (const [label, core] of [['ESM', coreEsm], ['CJS', coreCjs]] as const) {
  test(`@fortune-sheet/core (${label}) insertRowCol inserts 3,000 and 20,000 rows without calling Function constructor or overflowing call stack`, () => {
    const origFunction = globalThis.Function
    let functionCalls = 0
    const GuardedFunction = new Proxy(origFunction, {
      construct(target, args, newTarget) {
        functionCalls += 1
        return Reflect.construct(target, args, newTarget)
      },
      apply(target, thisArg, args) {
        functionCalls += 1
        return Reflect.apply(target, thisArg, args)
      },
    })
    globalThis.Function = GuardedFunction as FunctionConstructor
    try {
      // 3,000-row insert on 5000x50 sheet
      const sheet5k = {
        id: 'sheet-5k',
        name: 'Sheet1',
        status: 1,
        order: 0,
        row: 5000,
        column: 50,
        data: Array.from({ length: 5000 }, () => Array.from({ length: 50 }, () => null)),
        calcChain: [],
        config: {},
      }
      const ctx5k = core.defaultContext()
      ctx5k.formulaCache = new core.FormulaCache()
      ctx5k.currentSheetId = 'sheet-5k'
      ctx5k.allowEdit = true
      ctx5k.luckysheetfile = [sheet5k]
      ctx5k.config = sheet5k.config
      ctx5k.luckysheet_select_save = [{ row: [4999, 4999], column: [0, 0] }]

      const t0 = performance.now()
      core.insertRowCol(ctx5k, {
        type: 'row',
        index: 4999,
        count: 3000,
        direction: 'rightbottom',
        id: 'sheet-5k',
      })
      const dt3k = performance.now() - t0
      assert.equal(sheet5k.data.length, 8000, `${label}: 5000 + 3000 = 8000 rows`)
      assert.equal(sheet5k.data[7999].length, 50)
      assert.notEqual(sheet5k.data[5000], sheet5k.data[5001], `${label}: inserted rows must be distinct arrays`)

      // 20,000-row insert at top (lefttop index=0) without call stack overflow
      const sheet20k = {
        id: 'sheet-20k',
        name: 'Sheet20k',
        status: 1,
        order: 0,
        row: 100,
        column: 10,
        data: Array.from({ length: 100 }, (_, r) =>
          Array.from({ length: 10 }, (__, c) => (r === 0 && c === 0 ? { v: 'first', m: 'first' } : null)),
        ),
        calcChain: [],
        config: {},
      }
      const ctx20k = core.defaultContext()
      ctx20k.formulaCache = new core.FormulaCache()
      ctx20k.currentSheetId = 'sheet-20k'
      ctx20k.allowEdit = true
      ctx20k.luckysheetfile = [sheet20k]
      ctx20k.config = sheet20k.config
      ctx20k.luckysheet_select_save = [{ row: [0, 0], column: [0, 0] }]

      core.insertRowCol(ctx20k, {
        type: 'row',
        index: 0,
        count: 20000,
        direction: 'lefttop',
        id: 'sheet-20k',
      })
      assert.equal(sheet20k.data.length, 20100, `${label}: 100 + 20000 = 20100 rows`)
      assert.equal(sheet20k.data[20000][0]?.v, 'first', `${label}: original row 0 shifted to 20000`)
      assert.equal(sheet20k.data[0][0], null)
      assert.equal(functionCalls, 0, `${label}: insertRowCol must never invoke Function constructor`)
      assert.ok(dt3k < 500, `${label}: 5000x50 + 3000 rows took ${dt3k.toFixed(2)}ms`)
    } finally {
      globalThis.Function = origFunction
    }
  })

  test(`@fortune-sheet/core (${label}) cross-sheet cut-paste scans only formula nodes O(F) instead of all workbook cells`, () => {
    const rows = 10000
    const cols = 10
    const sheets = Array.from({ length: 5 }, (_, sIdx) => {
      const id = `sheet-${sIdx + 1}`
      const data: any[][] = Array.from({ length: rows }, () => Array.from({ length: cols }, () => null))
      return {
        id,
        name: `Sheet${sIdx + 1}`,
        status: sIdx === 0 ? 1 : 0,
        order: sIdx,
        row: rows,
        column: cols,
        data,
        calcChain: [] as any[],
        config: {},
      }
    })
    sheets[0].data[0][0] = { v: 42, m: '42', ct: { fa: 'General', t: 'n' } }
    // Seed 200 formulas (40 per sheet) referencing Sheet1!A1
    for (let sIdx = 0; sIdx < 5; sIdx += 1) {
      for (let f = 0; f < 40; f += 1) {
        const r = f + 2
        const c = 1
        const formula = sIdx === 0 ? '=A1+1' : '=Sheet1!A1+1'
        sheets[sIdx].data[r][c] = { v: 43, m: '43', f: formula, ct: { fa: 'General', t: 'n' } }
        sheets[sIdx].calcChain.push({ r, c, id: sheets[sIdx].id, func: [true, 43, formula] })
      }
    }

    // Wrap sheets[2..4].data in row-read counting Proxies to verify untouched rows are never scanned
    let untouchedSheetRowReads = 0
    for (let sIdx = 2; sIdx < 5; sIdx += 1) {
      const raw = sheets[sIdx].data
      sheets[sIdx].data = new Proxy(raw, {
        get(target, prop, receiver) {
          if (typeof prop === 'string' && /^\d+$/.test(prop)) {
            untouchedSheetRowReads += 1
          }
          return Reflect.get(target, prop, receiver)
        },
      })
    }

    const ctx = core.defaultContext()
    ctx.formulaCache = new core.FormulaCache()
    ctx.currentSheetId = 'sheet-2'
    ctx.allowEdit = true
    ctx.luckysheetfile = sheets
    ctx.config = sheets[1].config
    ctx.groupValuesRefreshData = []
    for (const s of sheets) {
      core.setFormulaCellInfoMap(ctx, s.calcChain, s.data)
    }
    ctx.luckysheet_copy_save = {
      dataSheetId: 'sheet-1',
      copyRange: [{ row: [0, 0], column: [0, 0] }],
      RowlChange: false,
      HasMC: false,
    }
    ctx.luckysheet_paste_iscut = true
    ctx.luckysheet_select_save = [{ row: [0, 0], column: [3, 3], row_focus: 0, column_focus: 3 }]
    core.selectionCache.isPasteAction = true

    const t0 = performance.now()
    core.handlePaste(ctx, {
      clipboardData: {
        files: [],
        getData(type: string) {
          if (type === 'text/html') {
            return '<table data-type="fortune-copy-action-table"><tr><td>42</td></tr></table>'
          }
          return type === 'text/plain' ? '42' : ''
        },
      },
      preventDefault() {},
      stopPropagation() {},
    })
    const dt = performance.now() - t0

    assert.equal(sheets[0].data[0][0], null, `${label}: source A1 cleared`)
    assert.equal(sheets[1].data[0][3].v, 42, `${label}: target Sheet2!D1 received 42`)
    assert.equal(sheets[0].data[2][1].f, '=Sheet2!D1+1', `${label}: Sheet1 dependent rewritten`)
    assert.equal(sheets[2].data[2][1].f, '=Sheet2!D1+1', `${label}: Sheet3 dependent rewritten`)
    assert.equal(sheets[4].data[41][1].f, '=Sheet2!D1+1', `${label}: Sheet5 last dependent rewritten`)
    // 3 sheets * 40 formulas = 120 formula cells; full scan would read 30,000 rows!
    assert.ok(
      untouchedSheetRowReads < 2000,
      `${label}: expected O(F) row reads (<2000), got ${untouchedSheetRowReads} (took ${dt.toFixed(2)}ms)`,
    )
  })

  test(`@fortune-sheet/core (${label}) 10,000-cell copy-paste with formulas and inlineStr isolates clones cleanly`, () => {
    const srcRows = 100
    const srcCols = 100
    const totalRows = 220
    const data: any[][] = Array.from({ length: totalRows }, (_, r) =>
      Array.from({ length: srcCols }, (__, c) => {
        if (r >= srcRows) {
          return null
        }
        if (c === 0) {
          return {
            ct: {
              fa: 'General',
              t: 'inlineStr',
              s: [{ v: `rich-${r}`, bl: 1 }, { v: '-tail', fc: '#333333' }],
            },
          }
        }
        return { v: r * srcCols + c, m: String(r * srcCols + c), ct: { fa: 'General', t: 'n' } }
      }),
    )
    const sheet = {
      id: 'sheet-copy-10k',
      name: 'Sheet1',
      status: 1,
      order: 0,
      row: totalRows,
      column: srcCols,
      data,
      calcChain: [],
      config: {},
    }
    const ctx = core.defaultContext()
    ctx.formulaCache = new core.FormulaCache()
    ctx.currentSheetId = sheet.id
    ctx.allowEdit = true
    ctx.luckysheetfile = [sheet]
    ctx.config = sheet.config
    ctx.groupValuesRefreshData = []
    const copyRange = [{ row: [0, srcRows - 1], column: [0, srcCols - 1] }]
    const html = core.rangeValueToHtml(ctx, sheet.id, copyRange)
    ctx.luckysheet_copy_save = {
      dataSheetId: sheet.id,
      copyRange,
      RowlChange: false,
      HasMC: false,
    }
    ctx.luckysheet_paste_iscut = false
    ctx.luckysheet_select_save = [{ row: [110, 110], column: [0, 0], row_focus: 110, column_focus: 0 }]
    core.selectionCache.isPasteAction = true

    const t0 = performance.now()
    core.handlePaste(ctx, {
      clipboardData: {
        files: [],
        getData(type: string) {
          return type === 'text/html' ? html : ''
        },
      },
      preventDefault() {},
      stopPropagation() {},
    })
    const dt = performance.now() - t0

    assert.equal(data[110][1].v, 1, `${label}: copied value matches`)
    assert.equal(data[209][99].v, 9999, `${label}: last copied cell matches`)
    assert.equal(data[110][0].ct.s[0].v, 'rich-0', `${label}: inlineStr copied`)
    // Mutating pasted inlineStr run must not affect source cell
    data[110][0].ct.s[0].v = 'mutated'
    assert.equal(data[0][0].ct.s[0].v, 'rich-0', `${label}: source inlineStr isolated from pasted clone`)
    assert.ok(dt < 1000, `${label}: 10,000-cell copy-paste took ${dt.toFixed(2)}ms`)
  })
}

test('@fortune-sheet/react Sheet reuses Canvas instance via tableCanvasRef across renders', () => {
  for (const rel of [
    'node_modules/@fortune-sheet/react/dist/index.esm.js',
    'node_modules/@fortune-sheet/react/dist/index.js',
  ]) {
    const src = read(rel)
    assert.match(src, /tableCanvasRef\.current = tableCanvas;/)
    assert.match(src, /tableCanvas\.sheetCtx = context;/)
  }
})

interface ExtractedReactUndoHelpers {
  estimateHistoryEntryBytes: (entry: Record<string, unknown>) => number
  pushUndoHistoryEntry: (undoList: Array<Record<string, unknown>>, entry: Record<string, unknown>) => void
  trimBoundedUndoList: (undoList: Array<Record<string, unknown>>) => void
  cloneSheetSnapshotForUndo: (
    sheet: Record<string, unknown>,
    statusOverride: number | undefined,
    dataToCelldataFn: (data: Array<Array<unknown>>) => Array<{ r: number; c: number; v: unknown }>,
  ) => Record<string, unknown>
  captureRowColStateSnapshot: (ctx: unknown, sheetId: string) => Record<string, unknown>
  extractSparseRowColSlice: (
    data: Array<Array<unknown>>,
    type: string,
    start: number,
    count: number,
  ) => Record<string, unknown>
  prepareMutableContextForRowCol: (ctx: unknown, sheetId: string, type: string) => Record<string, unknown>
  applySemanticRowColTransition: (
    ctx: unknown,
    sem: Record<string, unknown>,
    mode: 'undo' | 'redo',
  ) => Record<string, unknown>
}

function loadReactUndoHelpers(
  rel: string,
  lodashImpl: Record<string, unknown>,
): ExtractedReactUndoHelpers {
  const src = read(rel)
  const startIdx = src.indexOf('var MAX_UNDO_STEPS = 100;')
  const endIdx = src.indexOf('var Workbook = ')
  assert.ok(startIdx >= 0 && endIdx > startIdx, `${rel}: undo helper block not found`)
  const block = src.slice(startIdx, endIdx)
  const sandbox: Record<string, unknown> = {
    _: lodashImpl,
    ___default: { default: lodashImpl },
    getSheetIndex: coreEsm.getSheetIndex,
    groupValuesRefresh: coreEsm.groupValuesRefresh,
    core: coreEsm,
    enablePatches: () => {},
    produce: { enablePatches: () => {} },
    Set,
    Map,
    WeakSet,
    Array,
    Object,
    Number,
    Math,
    navigator: undefined,
  }
  vm.runInNewContext(
    `${block}\nthis.exported = { estimateHistoryEntryBytes, pushUndoHistoryEntry, trimBoundedUndoList, cloneSheetSnapshotForUndo, captureRowColStateSnapshot, extractSparseRowColSlice, prepareMutableContextForRowCol, applySemanticRowColTransition };`,
    sandbox,
  )
  return sandbox.exported as ExtractedReactUndoHelpers
}

function localDataToCelldata(data: Array<Array<unknown>>): Array<{ r: number; c: number; v: unknown }> {
  const out: Array<{ r: number; c: number; v: unknown }> = []
  for (let r = 0; r < data.length; r += 1) {
    const row = data[r]
    if (!Array.isArray(row)) {
      continue
    }
    for (let c = 0; c < row.length; c += 1) {
      if (row[c] !== null && row[c] !== undefined) {
        out.push({ r, c, v: row[c] })
      }
    }
  }
  return out
}

test('@fortune-sheet/react ESM and CJS estimateHistoryEntryBytes deduplicates shared object references via WeakSet', () => {
  const lodash = require('lodash') as Record<string, unknown>
  for (const rel of [
    'node_modules/@fortune-sheet/react/dist/index.esm.js',
    'node_modules/@fortune-sheet/react/dist/index.js',
  ]) {
    const src = read(rel)
    assert.match(src, /var seen = typeof WeakSet === "function" \? new WeakSet\(\) : null;/)
    const helpers = loadReactUndoHelpers(rel, lodash)

    const sharedRows = Array.from({ length: 400 }, (_, r) =>
      Array.from({ length: 12 }, (_, c) => ({
        v: r * 12 + c,
        m: String(r * 12 + c),
        ct: { fa: 'General', t: 'n' },
      })),
    )
    const forwardPatches = sharedRows.map((row, idx) => ({
      op: 'replace',
      path: ['luckysheetfile', 0, 'data', idx],
      value: row,
    }))
    const inversePatches = sharedRows.map((row, idx) => ({
      op: 'replace',
      path: ['luckysheetfile', 0, 'data', idx],
      value: row,
    }))

    const forwardOnlyBytes = helpers.estimateHistoryEntryBytes({
      patches: forwardPatches,
      inversePatches: [],
    })
    const combinedBytes = helpers.estimateHistoryEntryBytes({
      patches: forwardPatches,
      inversePatches,
    })
    // Inverse patches reference the exact same 400 row arrays, so dedup must avoid doubling the estimate.
    assert.ok(
      combinedBytes < forwardOnlyBytes * 1.15,
      `${rel}: shared refs across patches/inversePatches must not double-count (forward=${forwardOnlyBytes}, combined=${combinedBytes})`,
    )
    assert.ok(
      combinedBytes < 8 * 1024 * 1024,
      `${rel}: deduplicated estimate (${combinedBytes}) must stay well below 8 MiB low-memory budget`,
    )
  }
})

test('@fortune-sheet/react ESM and CJS semantic row/col undo/redo preserves undo stack and restores cells, merges, borders, and formulas on 10,000x12 sheet', () => {
  const lodash = require('lodash') as Record<string, unknown>
  const defaultFactor = Number(process.env.WAE_STRUCTURAL_CONCURRENCY || '1') > 1 ? 2.5 : 1
  const perfFactor = Math.max(1, Number(process.env.WAE_PERF_BUDGET_FACTOR || String(defaultFactor)))

  for (const rel of [
    'node_modules/@fortune-sheet/react/dist/index.esm.js',
    'node_modules/@fortune-sheet/react/dist/index.js',
  ]) {
    const helpers = loadReactUndoHelpers(rel, lodash)

    const rows = 10000
    const cols = 12
    const s1Data: Array<Array<Record<string, unknown> | null>> = Array.from({ length: rows }, (_, r) =>
      Array.from({ length: cols }, (_, c) => ({
        v: r * cols + c,
        m: String(r * cols + c),
        ct: { fa: 'General', t: 'n' },
      })),
    )
    s1Data[0][0] = { v: 10, m: '10', ct: { fa: 'General', t: 'n' } }
    s1Data[1][0] = { v: 20, m: '20', ct: { fa: 'General', t: 'n' } }
    s1Data[2][0] = { v: 30, m: '30', f: '=SUM(A1:A2)', ct: { fa: 'General', t: 'n' } }
    // Merged region at (4, 0) spanning 2x2
    s1Data[4][0] = { v: 'MergeHead', m: 'MergeHead', mc: { r: 4, c: 0, rs: 2, cs: 2 } }
    s1Data[4][1] = { mc: { r: 4, c: 0 } }
    s1Data[5][0] = { mc: { r: 4, c: 0 } }
    s1Data[5][1] = { mc: { r: 4, c: 0 } }

    const s2Data: Array<Array<Record<string, unknown> | null>> = [
      [{ v: 20, m: '20', f: '=Sheet1!A1*2', ct: { fa: 'General', t: 'n' } }, null],
    ]

    const ctx = coreEsm.defaultContext({} as Parameters<typeof coreEsm.defaultContext>[0]) as unknown as Record<string, unknown>
    ctx.currentSheetId = 's1'
    ctx.allowEdit = true
    ctx.formulaCache = new coreEsm.FormulaCache()
    ctx.groupValuesRefreshData = []
    const s1Config = {
      merge: { '4_0': { r: 4, c: 0, rs: 2, cs: 2 } },
      borderInfo: [
        { rangeType: 'cell', value: { row_index: 4, col_index: 0, t: { style: 1, color: '#000000' } } },
      ],
      rowlen: { 0: 28, 4: 44 },
    }
    ctx.config = s1Config
    ctx.luckysheetfile = [
      {
        id: 's1',
        name: 'Sheet1',
        status: 1,
        order: 0,
        row: rows,
        column: cols,
        data: s1Data,
        config: s1Config,
        calcChain: [{ r: 2, c: 0, id: 's1', func: [true, 30, '=SUM(A1:A2)'] }],
      },
      {
        id: 's2',
        name: 'Sheet2',
        status: 0,
        order: 1,
        row: 1,
        column: 2,
        data: s2Data,
        config: {},
        calcChain: [{ r: 0, c: 0, id: 's2', func: [true, 20, '=Sheet1!A1*2'] }],
      },
    ]
    coreEsm.setFormulaCellInfoMap(ctx as never, (ctx.luckysheetfile as Array<{ calcChain: unknown }>[0]).calcChain as never, s1Data as never)
    coreEsm.setFormulaCellInfoMap(ctx as never, (ctx.luckysheetfile as Array<{ calcChain: unknown }>[1]).calcChain as never, s2Data as never)

    const undoList: Array<Record<string, unknown>> = []
    for (let i = 0; i < 5; i += 1) {
      helpers.pushUndoHistoryEntry(undoList, {
        patches: [{ op: 'replace', path: ['luckysheetfile', 0, 'data', 10 + i, 0], value: { v: i } }],
        inversePatches: [{ op: 'replace', path: ['luckysheetfile', 0, 'data', 10 + i, 0], value: { v: i - 1 } }],
        options: { id: 's1' },
      })
    }
    assert.equal(undoList.length, 5)

    // 1. Insert 1 row at row 0 (lefttop)
    const insertOp = { type: 'row', index: 0, count: 1, direction: 'lefttop', id: 's1' }
    const tInsert0 = performance.now()
    const beforeInsert = helpers.captureRowColStateSnapshot(ctx, 's1')
    const afterInsertCtx = helpers.prepareMutableContextForRowCol(ctx, 's1', 'row')
    coreEsm.insertRowCol(afterInsertCtx as never, insertOp as never)
    const filesAfterInsert = afterInsertCtx.luckysheetfile as Array<{
      data: Array<Array<Record<string, unknown> | null>>
      config: { merge: Record<string, { r: number; c: number; rs: number; cs: number }>; borderInfo: Array<{ value: { row_index: number } }>; rowlen: Record<string, number> }
      calcChain: Array<{ r: number; c: number; func?: unknown[] }>
    }>
    const insertedSlice = helpers.extractSparseRowColSlice(filesAfterInsert[0].data, 'row', 0, 1)
    const afterInsert = helpers.captureRowColStateSnapshot(afterInsertCtx, 's1')
    const insertSem: Record<string, unknown> = {
      kind: 'insert',
      sheetId: 's1',
      op: insertOp,
      start: 0,
      count: 1,
      insertedData: insertedSlice,
      deletedData: null,
      before: beforeInsert,
      after: afterInsert,
    }
    const insertEntry: Record<string, unknown> = {
      patches: [],
      inversePatches: [],
      options: { insertRowColOp: insertOp, id: 's1' },
      semanticRowCol: insertSem,
    }
    helpers.pushUndoHistoryEntry(undoList, insertEntry)
    helpers.trimBoundedUndoList(undoList)
    const insertMs = performance.now() - tInsert0

    assert.equal(undoList.length, 6, `${rel}: inserting row 0 must preserve all 5 prior undo entries`)
    assert.ok(
      (insertEntry._estimatedBytes as number) < 256 * 1024,
      `${rel}: semantic insert entry must be compact (got ${String(insertEntry._estimatedBytes)} bytes)`,
    )
    assert.ok(
      insertMs < 25 * perfFactor,
      `${rel}: semantic insert row 0 on 10,000x12 took ${insertMs.toFixed(2)}ms (budget ${(25 * perfFactor).toFixed(1)}ms)`,
    )
    assert.equal(filesAfterInsert[0].data.length, 10001)
    assert.equal(filesAfterInsert[0].data[3][0]?.f, '=SUM(A2:A3)')
    assert.equal(filesAfterInsert[1].data[0][0]?.f, '=Sheet1!A2*2')
    assert.equal(filesAfterInsert[0].config.merge['5_0']?.r, 5)
    assert.equal(filesAfterInsert[0].config.borderInfo[0].value.row_index, 5)

    // 2. Delete row 1 (holding value 10, referenced by Sheet2!A1 =Sheet1!A2*2)
    const deleteOp = { type: 'row', start: 1, end: 1, id: 's1' }
    const beforeDelete = helpers.captureRowColStateSnapshot(afterInsertCtx, 's1')
    const deletedSlice = helpers.extractSparseRowColSlice(filesAfterInsert[0].data, 'row', 1, 1)
    const afterDeleteCtx = helpers.prepareMutableContextForRowCol(afterInsertCtx, 's1', 'row')
    coreEsm.deleteRowCol(afterDeleteCtx as never, deleteOp as never)
    const filesAfterDelete = afterDeleteCtx.luckysheetfile as typeof filesAfterInsert
    const afterDelete = helpers.captureRowColStateSnapshot(afterDeleteCtx, 's1')
    const deleteSem: Record<string, unknown> = {
      kind: 'delete',
      sheetId: 's1',
      op: deleteOp,
      start: 1,
      count: 1,
      insertedData: null,
      deletedData: deletedSlice,
      before: beforeDelete,
      after: afterDelete,
    }
    helpers.pushUndoHistoryEntry(undoList, {
      patches: [],
      inversePatches: [],
      options: { deleteRowColOp: deleteOp, id: 's1' },
      semanticRowCol: deleteSem,
    })
    assert.equal(undoList.length, 7, `${rel}: deleting row must preserve all prior undo entries`)
    assert.equal(filesAfterDelete[0].data.length, 10000)
    assert.equal(filesAfterDelete[1].data[0][0]?.f, '=#REF!*2')
    assert.equal(filesAfterDelete[1].data[0][0]?.v, '#REF!')

    // 3. Consecutive Undo (delete -> insert) restores original state completely
    const undoneDeleteCtx = helpers.applySemanticRowColTransition(afterDeleteCtx, deleteSem, 'undo')
    const filesAfterUndoDelete = undoneDeleteCtx.luckysheetfile as typeof filesAfterInsert
    assert.equal(filesAfterUndoDelete[0].data.length, 10001)
    assert.equal(filesAfterUndoDelete[0].data[1][0]?.v, 10)
    assert.equal(filesAfterUndoDelete[0].data[3][0]?.f, '=SUM(A2:A3)')
    assert.equal(filesAfterUndoDelete[1].data[0][0]?.f, '=Sheet1!A2*2')
    assert.equal(filesAfterUndoDelete[1].data[0][0]?.v, 20)

    const undoneInsertCtx = helpers.applySemanticRowColTransition(undoneDeleteCtx, insertSem, 'undo')
    const filesAfterUndoInsert = undoneInsertCtx.luckysheetfile as typeof filesAfterInsert
    assert.equal(filesAfterUndoInsert[0].data.length, 10000)
    assert.equal(filesAfterUndoInsert[0].data[0][0]?.v, 10)
    assert.equal(filesAfterUndoInsert[0].data[1][0]?.v, 20)
    assert.equal(filesAfterUndoInsert[0].data[2][0]?.f, '=SUM(A1:A2)')
    assert.equal(filesAfterUndoInsert[0].data[2][0]?.v, 30)
    assert.equal(filesAfterUndoInsert[1].data[0][0]?.f, '=Sheet1!A1*2')
    assert.equal(filesAfterUndoInsert[1].data[0][0]?.v, 20)
    assert.equal(filesAfterUndoInsert[0].config.merge['4_0']?.r, 4)
    assert.equal(filesAfterUndoInsert[0].config.merge['4_0']?.c, 0)
    assert.equal(filesAfterUndoInsert[0].config.merge['4_0']?.rs, 2)
    assert.equal(filesAfterUndoInsert[0].config.merge['4_0']?.cs, 2)
    const headMc = filesAfterUndoInsert[0].data[4][0]?.mc as { r: number; c: number; rs: number; cs: number } | undefined
    const tailMc = filesAfterUndoInsert[0].data[5][1]?.mc as { r: number; c: number } | undefined
    assert.equal(headMc?.r, 4)
    assert.equal(headMc?.c, 0)
    assert.equal(headMc?.rs, 2)
    assert.equal(headMc?.cs, 2)
    assert.equal(tailMc?.r, 4)
    assert.equal(tailMc?.c, 0)
    assert.equal(filesAfterUndoInsert[0].config.borderInfo[0].value.row_index, 4)
    assert.equal(filesAfterUndoInsert[0].config.rowlen['0'], 28)
    assert.equal(filesAfterUndoInsert[0].config.rowlen['4'], 44)

    // 4. Consecutive Redo (insert -> delete) restores post-delete state accurately
    const redoneInsertCtx = helpers.applySemanticRowColTransition(undoneInsertCtx, insertSem, 'redo')
    const redoneDeleteCtx = helpers.applySemanticRowColTransition(redoneInsertCtx, deleteSem, 'redo')
    const filesAfterRedoDelete = redoneDeleteCtx.luckysheetfile as typeof filesAfterInsert
    assert.equal(filesAfterRedoDelete[0].data.length, 10000)
    assert.equal(filesAfterRedoDelete[1].data[0][0]?.f, '=#REF!*2')
    assert.equal(filesAfterRedoDelete[1].data[0][0]?.v, '#REF!')
    assert.equal(filesAfterRedoDelete[0].config.merge['4_0']?.r, 4)
  }
})

test('@fortune-sheet/react ESM and CJS deleteSheetOp and addSheetOp avoid _.cloneDeep on sheet.data and snapshot 10,000x12 fast', () => {
  const realLodash = require('lodash') as { cloneDeep: <T>(value: T) => T }
  const defaultFactor = Number(process.env.WAE_STRUCTURAL_CONCURRENCY || '1') > 1 ? 2.5 : 1
  const perfFactor = Math.max(1, Number(process.env.WAE_PERF_BUDGET_FACTOR || String(defaultFactor)))

  for (const rel of [
    'node_modules/@fortune-sheet/react/dist/index.esm.js',
    'node_modules/@fortune-sheet/react/dist/index.js',
  ]) {
    const src = read(rel)
    assert.doesNotMatch(src, /cloneDeep\(ctx_\.luckysheetfile\[index\]\)/)
    assert.match(src, /cloneSheetSnapshotForUndo\(ctx_\.luckysheetfile\[index\], 0, dataToCelldata\)/)
    assert.match(src, /cloneSheetSnapshotForUndo\(ctx_\.luckysheetfile\[index\], undefined, dataToCelldata\)/)

    const rows = 10000
    const cols = 12
    const data = Array.from({ length: rows }, (_, r) =>
      Array.from({ length: cols }, (_, c) => ({
        v: r * cols + c,
        m: String(r * cols + c),
        ct: { fa: 'General', t: 'n' },
      })),
    )
    let clonedDataArray = false
    const spyLodash = {
      ...realLodash,
      cloneDeep<T>(value: T): T {
        if ((value as unknown) === data) {
          clonedDataArray = true
        }
        return realLodash.cloneDeep(value)
      },
    }
    const helpers = loadReactUndoHelpers(rel, spyLodash)
    const sheet: Record<string, unknown> = {
      id: 's-big',
      name: 'BigSheet',
      status: 1,
      order: 0,
      row: rows,
      column: cols,
      data,
      config: {
        merge: { '0_0': { r: 0, c: 0, rs: 1, cs: 2 } },
        rowlen: { 0: 30 },
      },
      calcChain: [{ r: 0, c: 0, id: 's-big' }],
    }

    // Warmup once
    helpers.cloneSheetSnapshotForUndo(sheet, 0, localDataToCelldata)
    clonedDataArray = false

    const samples: number[] = []
    let snapshot: Record<string, unknown> = {}
    for (let run = 0; run < 5; run += 1) {
      const t0 = performance.now()
      snapshot = helpers.cloneSheetSnapshotForUndo(sheet, 0, localDataToCelldata)
      samples.push(performance.now() - t0)
    }
    samples.sort((a, b) => a - b)
    const p50Ms = samples[2]

    assert.equal(clonedDataArray, false, `${rel}: cloneSheetSnapshotForUndo must never call _.cloneDeep on sheet.data`)
    assert.equal('data' in snapshot, false, `${rel}: snapshot must omit data matrix`)
    assert.equal(snapshot.status, 0)
    const celldata = snapshot.celldata as Array<{ r: number; c: number; v: { v: number } }>
    assert.equal(celldata.length, rows * cols)
    assert.equal(celldata[0].v.v, 0)
    assert.equal(celldata[celldata.length - 1].v.v, rows * cols - 1)
    assert.ok(
      p50Ms < 20 * perfFactor,
      `${rel}: 10,000x12 deleteSheet snapshot P50 took ${p50Ms.toFixed(2)}ms (budget ${(20 * perfFactor).toFixed(1)}ms)`,
    )

    // Mutating original sheet metadata or replacing data cells must not pollute saved snapshot
    ;(sheet.config as { rowlen: Record<string, number> }).rowlen['0'] = 999
    data[0][0] = { v: -1, m: '-1', ct: { fa: 'General', t: 'n' } }
    assert.equal((snapshot.config as { rowlen: Record<string, number> }).rowlen['0'], 30)
    assert.equal(celldata[0].v.v, 0)
  }
})

if (process.exitCode) {
  console.error(`\n${passed} passed before failure`)
  process.exit(1)
}
console.log(`\n${passed} passed`)
process.exit(0)
