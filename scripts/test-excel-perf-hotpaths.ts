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

if (process.exitCode) {
  console.error(`\n${passed} passed before failure`)
  process.exit(1)
}
console.log(`\n${passed} passed`)
process.exit(0)
