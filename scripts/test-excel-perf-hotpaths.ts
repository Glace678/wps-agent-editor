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

if (process.exitCode) {
  console.error(`\n${passed} passed before failure`)
  process.exit(1)
}
console.log(`\n${passed} passed`)
process.exit(0)
