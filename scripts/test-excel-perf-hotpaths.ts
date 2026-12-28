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

if (process.exitCode) {
  console.error(`\n${passed} passed before failure`)
  process.exit(1)
}
console.log(`\n${passed} passed`)
process.exit(0)
