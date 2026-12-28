import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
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
}

if (process.exitCode) {
  console.error(`\n${passed} passed before failure`)
  process.exit(1)
}
console.log(`\n${passed} passed`)
process.exit(0)
