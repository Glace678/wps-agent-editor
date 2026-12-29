import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import * as coreEsm from '@fortune-sheet/core'

const require = createRequire(import.meta.url)
const coreCjs = require('@fortune-sheet/core')
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

function makeGrid(rows, cols) {
  return Array.from({ length: rows }, () => Array.from({ length: cols }, () => null))
}

function makeContext(core, rows = 20, cols = 20, extraSheets = []) {
  const ctx = core.defaultContext()
  ctx.formulaCache = new core.FormulaCache()
  ctx.currentSheetId = 'sheet-1'
  ctx.allowEdit = true
  ctx.luckysheetCellUpdate = []
  ctx.groupValuesRefreshData = []
  ctx.config = {}
  ctx.luckysheetfile = [
    {
      id: 'sheet-1',
      name: 'Sheet1',
      order: 0,
      row: rows,
      column: cols,
      data: makeGrid(rows, cols),
      config: {},
      calcChain: [],
    },
    ...extraSheets,
  ]
  ctx.luckysheet_select_save = [{ row: [0, 0], column: [0, 0], row_focus: 0, column_focus: 0 }]
  return ctx
}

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

function runSuite(label, core) {
  test(`[${label}] Ctrl+D shifts row refs without corrupting strings, functions, sheet prefixes, or locks, and handles lowercase refs`, () => {
    const q1Sheet = {
      id: 'sheet-q1',
      name: 'Q1',
      order: 1,
      row: 10,
      column: 10,
      data: makeGrid(10, 10),
      config: {},
      calcChain: [],
    }
    const q1DataSheet = {
      id: 'sheet-q1-data',
      name: 'Q1 Data',
      order: 2,
      row: 10,
      column: 10,
      data: makeGrid(10, 10),
      config: {},
      calcChain: [],
    }
    q1Sheet.data[0][0] = { v: 10, m: '10' }
    q1Sheet.data[1][0] = { v: 20, m: '20' }
    q1Sheet.data[2][0] = { v: 30, m: '30' }
    q1DataSheet.data[0][0] = { v: 100, m: '100' }
    q1DataSheet.data[1][0] = { v: 200, m: '200' }
    q1DataSheet.data[2][0] = { v: 300, m: '300' }

    const ctx = makeContext(core, 12, 16, [q1Sheet, q1DataSheet])
    const data = ctx.luckysheetfile[0].data
    data[0][0] = { v: 10, m: '10' }
    data[1][0] = { v: 100, m: '100' }
    data[2][0] = { v: 1000, m: '1000' }
    data[0][1] = { v: 5, m: '5' }
    data[1][1] = { v: 6, m: '6' }
    data[2][1] = { v: 7, m: '7' }

    const cases = [
      { col: 2, src: '="A1"', expectedR1: '="A1"', expectedR2: '="A1"' },
      { col: 3, src: '="a""A1""b"&A1', expectedR1: '="a""A1""b"&A2', expectedR2: '="a""A1""b"&A3' },
      { col: 4, src: '=LOG10(A1)', expectedR1: '=LOG10(A2)', expectedR2: '=LOG10(A3)' },
      { col: 5, src: '=Q1!A1', expectedR1: '=Q1!A2', expectedR2: '=Q1!A3' },
      { col: 6, src: "='Q1 Data'!A1", expectedR1: "='Q1 Data'!A2", expectedR2: "='Q1 Data'!A3" },
      { col: 7, src: '=a1+b$1', expectedR1: '=a2+b$1', expectedR2: '=a3+b$1' },
      { col: 8, src: '=$A$1+A$1+$A1', expectedR1: '=$A$1+A$1+$A2', expectedR2: '=$A$1+A$1+$A3' },
    ]

    for (const item of cases) {
      core.updateCell(ctx, 0, item.col, null, item.src)
    }

    ctx.luckysheet_select_save = [{ row: [0, 2], column: [2, 8], row_focus: 0, column_focus: 2 }]
    core.handleWithCtrlOrMetaKey(
      ctx,
      {},
      { code: 'KeyD', shiftKey: false, preventDefault() {}, stopPropagation() {} },
      null,
      null,
      () => {},
      () => {},
    )

    for (const item of cases) {
      assert.equal(data[1][item.col].f, item.expectedR1, `row+1 failed for ${item.src}`)
      assert.equal(data[2][item.col].f, item.expectedR2, `row+2 failed for ${item.src}`)
    }
    assert.equal(data[1][4].v, 2)
    assert.ok(Math.abs(data[2][4].v - 3) < 1e-12)
    assert.equal(data[1][5].v, 20)
    assert.equal(data[2][5].v, 30)
    assert.equal(data[1][6].v, 200)
    assert.equal(data[2][6].v, 300)
  })

  test(`[${label}] updateCell and Ctrl+D/Ctrl+R preserve falsy 0 and false while keeping $input fallback when value is omitted`, () => {
    const ctx = makeContext(core, 10, 10)
    const data = ctx.luckysheetfile[0].data

    core.updateCell(ctx, 0, 0, null, 0)
    core.updateCell(ctx, 0, 1, null, false)
    assert.equal(data[0][0].v, 0)
    assert.equal(data[0][1].v, false)

    // Interactive DOM edit (value omitted) still reads $input.innerText
    core.updateCell(ctx, 0, 2, { innerText: 'from-dom', innerHTML: 'from-dom' })
    assert.equal(data[0][2].v, 'from-dom')

    // Ctrl+D copies 0 and false down
    ctx.luckysheet_select_save = [{ row: [0, 2], column: [0, 1], row_focus: 0, column_focus: 0 }]
    core.handleWithCtrlOrMetaKey(
      ctx,
      {},
      { code: 'KeyD', shiftKey: false, preventDefault() {}, stopPropagation() {} },
      null,
      null,
      () => {},
      () => {},
    )
    assert.equal(data[1][0].v, 0)
    assert.equal(data[2][0].v, 0)
    assert.equal(data[1][1].v, false)
    assert.equal(data[2][1].v, false)

    // Ctrl+R copies 0 and false right
    core.updateCell(ctx, 4, 0, null, 0)
    core.updateCell(ctx, 5, 0, null, false)
    ctx.luckysheet_select_save = [{ row: [4, 5], column: [0, 2], row_focus: 4, column_focus: 0 }]
    core.handleWithCtrlOrMetaKey(
      ctx,
      {},
      { code: 'KeyR', shiftKey: false, preventDefault() {}, stopPropagation() {} },
      null,
      null,
      () => {},
      () => {},
    )
    assert.equal(data[4][1].v, 0)
    assert.equal(data[4][2].v, 0)
    assert.equal(data[5][1].v, false)
    assert.equal(data[5][2].v, false)
  })

  test(`[${label}] updateDropCell computes true modular offsets for multi-row and multi-column drags in all 4 directions`, () => {
    const ctx = makeContext(core, 12, 12)
    const data = ctx.luckysheetfile[0].data

    // Populate column A with row-indexed numbers 10..60
    for (let r = 0; r < 6; r += 1) {
      data[r][0] = { v: (r + 1) * 10, m: String((r + 1) * 10), ct: { fa: 'General', t: 'n' } }
    }
    // 2-row source in B1:B2
    core.updateCell(ctx, 0, 1, null, '=A1*2')
    core.updateCell(ctx, 1, 1, null, '=A2*3')

    // Drag DOWN from B1:B2 to B3:B6
    core.dropCellCache.direction = 'down'
    core.dropCellCache.copyRange = { row: [0, 1], column: [1, 1] }
    core.dropCellCache.applyRange = { row: [2, 5], column: [1, 1] }
    core.dropCellCache.applyType = '0'
    core.updateDropCell(ctx)

    assert.equal(data[2][1].f, '=A3*2')
    assert.equal(data[2][1].v, 60)
    assert.equal(data[3][1].f, '=A4*3')
    assert.equal(data[3][1].v, 120)
    assert.equal(data[4][1].f, '=A5*2')
    assert.equal(data[4][1].v, 100)
    assert.equal(data[5][1].f, '=A6*3')
    assert.equal(data[5][1].v, 180)

    // Drag UP from C5:C6 to C1:C4
    core.updateCell(ctx, 4, 2, null, '=A5+1')
    core.updateCell(ctx, 5, 2, null, '=A6+2')
    core.dropCellCache.direction = 'up'
    core.dropCellCache.copyRange = { row: [4, 5], column: [2, 2] }
    core.dropCellCache.applyRange = { row: [0, 3], column: [2, 2] }
    core.dropCellCache.applyType = '0'
    core.updateDropCell(ctx)

    assert.equal(data[3][2].f, '=A4+2')
    assert.equal(data[3][2].v, 42)
    assert.equal(data[2][2].f, '=A3+1')
    assert.equal(data[2][2].v, 31)
    assert.equal(data[1][2].f, '=A2+2')
    assert.equal(data[1][2].v, 22)
    assert.equal(data[0][2].f, '=A1+1')
    assert.equal(data[0][2].v, 11)

    // Populate row 8 (index 7) with 1..6 across cols A..F
    for (let c = 0; c < 6; c += 1) {
      data[7][c] = { v: c + 1, m: String(c + 1), ct: { fa: 'General', t: 'n' } }
    }
    // Drag RIGHT from A9:B9 to C9:F9
    core.updateCell(ctx, 8, 0, null, '=A8*10')
    core.updateCell(ctx, 8, 1, null, '=B8*100')
    core.dropCellCache.direction = 'right'
    core.dropCellCache.copyRange = { row: [8, 8], column: [0, 1] }
    core.dropCellCache.applyRange = { row: [8, 8], column: [2, 5] }
    core.dropCellCache.applyType = '0'
    core.updateDropCell(ctx)

    assert.equal(data[8][2].f, '=C8*10')
    assert.equal(data[8][2].v, 30)
    assert.equal(data[8][3].f, '=D8*100')
    assert.equal(data[8][3].v, 400)
    assert.equal(data[8][4].f, '=E8*10')
    assert.equal(data[8][4].v, 50)
    assert.equal(data[8][5].f, '=F8*100')
    assert.equal(data[8][5].v, 600)

    // Drag LEFT from E10:F10 to A10:D10
    core.updateCell(ctx, 9, 4, null, '=E8+10')
    core.updateCell(ctx, 9, 5, null, '=F8+20')
    core.dropCellCache.direction = 'left'
    core.dropCellCache.copyRange = { row: [9, 9], column: [4, 5] }
    core.dropCellCache.applyRange = { row: [9, 9], column: [0, 3] }
    core.dropCellCache.applyType = '0'
    core.updateDropCell(ctx)

    assert.equal(data[9][3].f, '=D8+20')
    assert.equal(data[9][3].v, 24)
    assert.equal(data[9][2].f, '=C8+10')
    assert.equal(data[9][2].v, 13)
    assert.equal(data[9][1].f, '=B8+20')
    assert.equal(data[9][1].v, 22)
    assert.equal(data[9][0].f, '=A8+10')
    assert.equal(data[9][0].v, 11)
  })

  test(`[${label}] updateDropCell handles =10^21 and =-10^21 without TypeError and preserves 0.00% format in all directions`, () => {
    const ctx = makeContext(core, 10, 10)
    const data = ctx.luckysheetfile[0].data

    // Scientific notation without decimal point: =10^21 and =-10^21
    core.updateCell(ctx, 0, 0, null, '=10^21')
    core.updateCell(ctx, 0, 1, null, '=-10^21')
    core.dropCellCache.direction = 'down'
    core.dropCellCache.copyRange = { row: [0, 0], column: [0, 1] }
    core.dropCellCache.applyRange = { row: [1, 2], column: [0, 1] }
    core.dropCellCache.applyType = '0'
    core.updateDropCell(ctx)

    assert.equal(data[1][0].v, 1e21)
    assert.equal(data[1][0].m, '1e+21')
    assert.equal(data[1][1].v, -1e21)
    assert.equal(data[1][1].m, '-1e+21')

    // Custom number format 0.00% preserved across down, up, right, left
    data[0][4] = { v: 0.25, m: '25.00%', ct: { fa: '0.00%', t: 'n' } }
    data[1][4] = { v: 0.5, m: '50.00%', ct: { fa: '0.00%', t: 'n' } }
    data[2][4] = { v: 0.75, m: '75.00%', ct: { fa: '0.00%', t: 'n' } }
    data[1][5] = { f: '=E2', v: 0.5, m: '50.00%', ct: { fa: '0.00%', t: 'n' } }

    // Down
    core.dropCellCache.direction = 'down'
    core.dropCellCache.copyRange = { row: [1, 1], column: [5, 5] }
    core.dropCellCache.applyRange = { row: [2, 2], column: [5, 5] }
    core.dropCellCache.applyType = '0'
    core.updateDropCell(ctx)
    assert.equal(data[2][5].ct.fa, '0.00%')
    assert.equal(data[2][5].m, '75.00%')

    // Up
    core.dropCellCache.direction = 'up'
    core.dropCellCache.copyRange = { row: [1, 1], column: [5, 5] }
    core.dropCellCache.applyRange = { row: [0, 0], column: [5, 5] }
    core.dropCellCache.applyType = '0'
    core.updateDropCell(ctx)
    assert.equal(data[0][5].ct.fa, '0.00%')
    assert.equal(data[0][5].m, '25.00%')

    // Right
    data[4][3] = { v: 0.125, m: '12.50%', ct: { fa: '0.00%', t: 'n' } }
    data[4][4] = { v: 0.375, m: '37.50%', ct: { fa: '0.00%', t: 'n' } }
    data[4][5] = { v: 0.625, m: '62.50%', ct: { fa: '0.00%', t: 'n' } }
    data[5][4] = { f: '=E5', v: 0.375, m: '37.50%', ct: { fa: '0.00%', t: 'n' } }

    core.dropCellCache.direction = 'right'
    core.dropCellCache.copyRange = { row: [5, 5], column: [4, 4] }
    core.dropCellCache.applyRange = { row: [5, 5], column: [5, 5] }
    core.dropCellCache.applyType = '0'
    core.updateDropCell(ctx)
    assert.equal(data[5][5].ct.fa, '0.00%')
    assert.equal(data[5][5].m, '62.50%')

    // Left
    core.dropCellCache.direction = 'left'
    core.dropCellCache.copyRange = { row: [5, 5], column: [4, 4] }
    core.dropCellCache.applyRange = { row: [5, 5], column: [3, 3] }
    core.dropCellCache.applyType = '0'
    core.updateDropCell(ctx)
    assert.equal(data[5][3].ct.fa, '0.00%')
    assert.equal(data[5][3].m, '12.50%')
  })

  test(`[${label}] updateDropCell 4-direction interdependent & cross-sheet formulas match full recalc and undo/redo snapshots`, () => {
    const ctx = makeContext(core, 10, 10)
    const sheet1Data = ctx.luckysheetfile[0].data
    const sheet2Data = Array.from({ length: 10 }, (_, r) =>
      Array.from({ length: 10 }, (__, c) => ({ v: (r + 1) * 100 + c, m: String((r + 1) * 100 + c), ct: { fa: 'General', t: 'n' } })),
    )
    ctx.luckysheetfile.push({
      id: 'sheet-2',
      name: 'RefSheet',
      status: 0,
      order: 1,
      row: 10,
      column: 10,
      data: sheet2Data,
      calcChain: [],
      config: {},
    })

    const assertMatchesFullRecalc = (stepName) => {
      const actualValues = sheet1Data.map((row) => row.map((cell) => (cell ? cell.v : undefined)))
      const cloneCtx = makeContext(core, 10, 10)
      cloneCtx.luckysheetfile[0].data = structuredClone(sheet1Data)
      cloneCtx.luckysheetfile[0].calcChain = structuredClone(ctx.luckysheetfile[0].calcChain)
      cloneCtx.luckysheetfile.push({
        id: 'sheet-2',
        name: 'RefSheet',
        status: 0,
        order: 1,
        row: 10,
        column: 10,
        data: structuredClone(sheet2Data),
        calcChain: [],
        config: {},
      })
      core.execFunctionGroup(cloneCtx, undefined, undefined, undefined, undefined, cloneCtx.luckysheetfile[0].data, true)
      core.groupValuesRefresh(cloneCtx)
      const refValues = cloneCtx.luckysheetfile[0].data.map((row) => row.map((cell) => (cell ? cell.v : undefined)))
      assert.deepEqual(actualValues, refValues, `${label}: ${stepName} must match full recalc`)
    }

    // Seed inputs + interdependent formulas referencing RefSheet
    sheet1Data[0][0] = { v: 10, m: '10', ct: { fa: 'General', t: 'n' } }
    core.updateCell(ctx, 0, 1, null, '=A1+RefSheet!A1')
    core.updateCell(ctx, 1, 0, null, '=B1+5')

    const snapshotBeforeDown = {
      data: structuredClone(sheet1Data),
      calcChain: structuredClone(ctx.luckysheetfile[0].calcChain),
    }

    // 1. Drag DOWN interdependent chain across B2:B5
    for (let r = 1; r <= 4; r += 1) {
      sheet1Data[r][0] = { v: (r + 1) * 10, m: String((r + 1) * 10), ct: { fa: 'General', t: 'n' } }
    }
    core.updateCell(ctx, 0, 2, null, '=B1*2')
    core.dropCellCache.direction = 'down'
    core.dropCellCache.copyRange = { row: [0, 0], column: [1, 2] }
    core.dropCellCache.applyRange = { row: [1, 4], column: [1, 2] }
    core.dropCellCache.applyType = '0'
    core.updateDropCell(ctx)
    assertMatchesFullRecalc('drag-down interdependent + cross-sheet')

    const snapshotAfterDown = {
      data: structuredClone(sheet1Data),
      calcChain: structuredClone(ctx.luckysheetfile[0].calcChain),
    }

    // 2. Drag UP from row 4 (B5:C5) into rows 1..3 (B2:C4)
    core.dropCellCache.direction = 'up'
    core.dropCellCache.copyRange = { row: [4, 4], column: [1, 2] }
    core.dropCellCache.applyRange = { row: [1, 3], column: [1, 2] }
    core.dropCellCache.applyType = '0'
    core.updateDropCell(ctx)
    assertMatchesFullRecalc('drag-up interdependent + cross-sheet')

    // 3. Drag RIGHT across row 6 (D7:F7) from C7
    for (let c = 2; c <= 6; c += 1) {
      sheet1Data[5][c] = { v: c + 1, m: String(c + 1), ct: { fa: 'General', t: 'n' } }
    }
    core.updateCell(ctx, 6, 2, null, '=C6+RefSheet!C1')
    core.dropCellCache.direction = 'right'
    core.dropCellCache.copyRange = { row: [6, 6], column: [2, 2] }
    core.dropCellCache.applyRange = { row: [6, 6], column: [3, 6] }
    core.dropCellCache.applyType = '0'
    core.updateDropCell(ctx)
    assertMatchesFullRecalc('drag-right cross-sheet')

    // 4. Drag LEFT across row 7 (C8:E8) from F8
    core.updateCell(ctx, 7, 5, null, '=F7+RefSheet!F2')
    core.dropCellCache.direction = 'left'
    core.dropCellCache.copyRange = { row: [7, 7], column: [5, 5] }
    core.dropCellCache.applyRange = { row: [7, 7], column: [2, 4] }
    core.dropCellCache.applyType = '0'
    core.updateDropCell(ctx)
    assertMatchesFullRecalc('drag-left interdependent + cross-sheet')

    // 5. Undo/Redo snapshot roundtrip: restoring snapshotBeforeDown then snapshotAfterDown stays exact
    ctx.luckysheetfile[0].data = structuredClone(snapshotBeforeDown.data)
    ctx.luckysheetfile[0].calcChain = structuredClone(snapshotBeforeDown.calcChain)
    ctx.formulaCache.formulaCellInfoMap = {}
    core.execFunctionGroup(ctx, undefined, undefined, undefined, undefined, ctx.luckysheetfile[0].data, true)
    core.groupValuesRefresh(ctx)
    assert.equal(ctx.luckysheetfile[0].data[0][1].v, 110, `${label}: undo snapshot value`)

    ctx.luckysheetfile[0].data = structuredClone(snapshotAfterDown.data)
    ctx.luckysheetfile[0].calcChain = structuredClone(snapshotAfterDown.calcChain)
    ctx.formulaCache.formulaCellInfoMap = {}
    core.execFunctionGroup(ctx, undefined, undefined, undefined, undefined, ctx.luckysheetfile[0].data, true)
    core.groupValuesRefresh(ctx)
    assert.equal(ctx.luckysheetfile[0].data[4][2].v, (50 + 500) * 2, `${label}: redo snapshot value`)
  })
}

runSuite('ESM', coreEsm)
runSuite('CJS', coreCjs)

test('shiftFormulaRows in both ESM and CJS returns #REF! when shifted row drops below 1 and skips identifiers', () => {
  for (const file of ['index.esm.js', 'index.js']) {
    const src = readFileSync(
      path.join(root, 'node_modules', '@fortune-sheet', 'core', 'dist', file),
      'utf8',
    )
    const match = src.match(/function shiftFormulaRows\(formula, rowOffset\) \{[\s\S]*?\n\}/)
    assert.ok(match, `shiftFormulaRows not found in ${file}`)
    const fn = new Function(`${match[0]}; return shiftFormulaRows;`)()
    assert.equal(fn('=A1', -1), '=#REF!')
    assert.equal(fn('=A2+B$1+$C1', -1), '=A1+B$1+#REF!')
    assert.equal(fn('=TAX_RATE1+A1_total+CHI2.TEST(a1)', 2), '=TAX_RATE1+A1_total+CHI2.TEST(a3)')
    assert.equal(fn('="a""A1""b"+\'Q1 Data\'!A1+Q1!A1+LOG10(A1)', 3), '="a""A1""b"+\'Q1 Data\'!A4+Q1!A4+LOG10(A4)')
  }
})

if (process.exitCode) {
  console.error(`\n${passed} passed before failure`)
  process.exit(1)
}
console.log(`\n${passed} passed`)
