// Regression test for the @fortune-sheet/core arrayMatch O(1) bounding-box patch.
// Verifies end-to-end execFunctionGroup recalculation across large ranges,
// transitive dependencies, cross-sheet isolation, multi-range unions, single-cell
// ranges, reversed range endpoints, empty/missing sheetId edge cases, and both
// ESM and CJS dist bundles.
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import * as coreEsm from '@fortune-sheet/core'

const require = createRequire(import.meta.url)
const coreCjs = require('@fortune-sheet/core')

function makeNumCell(v) {
  return { v, m: String(v), ct: { fa: 'General', t: 'n' } }
}

function makeFormulaCell(f, v = 0) {
  return { v, m: String(v), f, ct: { fa: 'General', t: 'n' } }
}

function makeSheet(id, name, rows, cols) {
  const data = Array.from({ length: rows }, () => new Array(cols).fill(null))
  return {
    id,
    name,
    status: 1,
    order: 0,
    row: rows,
    column: cols,
    data,
    calcChain: [],
    config: {},
  }
}

function runSuite(core, label) {
  const { defaultContext, execFunctionGroup, groupValuesRefresh } = core

  // 1. Large-range (20,000 rows) + transitive chain + single-cell + multi-range union
  {
    const sheetId = 'sheet_main'
    const rows = 20_000
    const sheet = makeSheet(sheetId, 'Sheet1', rows, 6)
    for (let r = 0; r < rows; r += 1) {
      sheet.data[r][0] = makeNumCell(1)
    }
    // B1 = SUM(A1:A20000) -> 20000
    sheet.data[0][1] = makeFormulaCell('=SUM(A1:A20000)', 20000)
    sheet.calcChain.push({ r: 0, c: 1, id: sheetId, func: [true, 20000, '=SUM(A1:A20000)'] })
    // C1 = B1*2 (transitive formula dependency on B1) -> 40000
    sheet.data[0][2] = makeFormulaCell('=B1*2', 40000)
    sheet.calcChain.push({ r: 0, c: 2, id: sheetId, func: [true, 40000, '=B1*2'] })
    // D1 = A1+10 (single-cell range dependency) -> 11
    sheet.data[0][3] = makeFormulaCell('=A1+10', 11)
    sheet.calcChain.push({ r: 0, c: 3, id: sheetId, func: [true, 11, '=A1+10'] })
    // E1 = SUM(A1:A10, A19991:A20000) (multi-range union dependency) -> 20
    sheet.data[0][4] = makeFormulaCell('=SUM(A1:A10,A19991:A20000)', 20)
    sheet.calcChain.push({ r: 0, c: 4, id: sheetId, func: [true, 20, '=SUM(A1:A10,A19991:A20000)'] })

    const ctx = defaultContext()
    ctx.currentSheetId = sheetId
    ctx.luckysheetfile = [sheet]
    ctx.groupValuesRefreshData = []

    // Edit A1 from 1 -> 6 (+5): affects B1, C1, D1, E1
    sheet.data[0][0] = makeNumCell(6)
    execFunctionGroup(ctx, 0, 0, 6, sheetId, sheet.data)
    groupValuesRefresh(ctx)

    assert.equal(sheet.data[0][1].v, 20005, `[${label}] B1 should recalculate to 20005`)
    assert.equal(sheet.data[0][2].v, 40010, `[${label}] C1 transitive formula should recalculate to 40010`)
    assert.equal(sheet.data[0][3].v, 16, `[${label}] D1 single-cell formula should recalculate to 16`)
    assert.equal(sheet.data[0][4].v, 25, `[${label}] E1 multi-range union should recalculate to 25`)

    // Edit A20000 from 1 -> 11 (+10): affects B1, C1, E1, NOT D1
    sheet.data[19999][0] = makeNumCell(11)
    execFunctionGroup(ctx, 19999, 0, 11, sheetId, sheet.data)
    groupValuesRefresh(ctx)

    assert.equal(sheet.data[0][1].v, 20015, `[${label}] B1 should recalculate to 20015`)
    assert.equal(sheet.data[0][2].v, 40030, `[${label}] C1 should recalculate to 40030`)
    assert.equal(sheet.data[0][3].v, 16, `[${label}] D1 should remain 16`)
    assert.equal(sheet.data[0][4].v, 35, `[${label}] E1 second union range should recalculate to 35`)

    // Edit unrelated cell F10: should not corrupt any formula
    sheet.data[9][5] = makeNumCell(999)
    execFunctionGroup(ctx, 9, 5, 999, sheetId, sheet.data)
    groupValuesRefresh(ctx)
    assert.equal(sheet.data[0][1].v, 20015, `[${label}] unrelated edit should leave B1 unchanged`)
  }

  // 2. Cross-sheet dependency isolation
  {
    const s1 = makeSheet('s_alpha', 'Alpha', 20, 4)
    const s2 = makeSheet('s_beta', 'Beta', 20, 4)
    s2.status = 0
    s2.order = 1
    for (let r = 0; r < 10; r += 1) {
      s1.data[r][0] = makeNumCell(2)
      s2.data[r][0] = makeNumCell(100)
    }
    // Beta!B1 = SUM(Alpha!A1:A10) -> 20
    s2.data[0][1] = makeFormulaCell('=SUM(Alpha!A1:A10)', 20)
    s2.calcChain.push({ r: 0, c: 1, id: 's_beta', func: [true, 20, '=SUM(Alpha!A1:A10)'] })

    const ctx = defaultContext()
    ctx.currentSheetId = 's_alpha'
    ctx.luckysheetfile = [s1, s2]
    ctx.groupValuesRefreshData = []

    // Editing Beta!A1 should NOT trigger Beta!B1 (which depends on Alpha!A1:A10)
    s2.data[0][0] = makeNumCell(500)
    execFunctionGroup(ctx, 0, 0, 500, 's_beta', s2.data)
    groupValuesRefresh(ctx)
    assert.equal(s2.data[0][1].v, 20, `[${label}] editing same coords on different sheet must not change cross-sheet sum`)

    // Editing Alpha!A1 from 2 -> 12 (+10) MUST trigger Beta!B1 -> 30
    s1.data[0][0] = makeNumCell(12)
    execFunctionGroup(ctx, 0, 0, 12, 's_alpha', s1.data)
    groupValuesRefresh(ctx)
    assert.equal(s2.data[0][1].v, 30, `[${label}] editing Alpha!A1 must recalculate Beta!B1 to 30`)
  }

  // 3. Reversed range endpoints, empty formulaDependency, and missing sheetId
  {
    const sheetId = 's_edge'
    const sheet = makeSheet(sheetId, 'Edge', 10, 4)
    sheet.data[0][0] = makeNumCell(5)
    sheet.data[1][0] = makeNumCell(7)
    sheet.data[2][0] = makeNumCell(9)
    sheet.data[0][1] = makeFormulaCell('=SUM(A1:A3)', 21)
    sheet.calcChain.push({ r: 0, c: 1, id: sheetId, func: [true, 21, '=SUM(A1:A3)'] })

    const ctx = defaultContext()
    ctx.currentSheetId = sheetId
    ctx.luckysheetfile = [sheet]
    ctx.groupValuesRefreshData = []

    // Seed formulaCellInfoMap via an initial edit
    execFunctionGroup(ctx, 5, 3, 1, sheetId, sheet.data)
    groupValuesRefresh(ctx)

    // Inject reversed range bounds [2, 0] and [0, 0] + an extra malformed/missing-sheetId range
    const info = ctx.formulaCache.formulaCellInfoMap[`r0c1i${sheetId}`]
    assert.ok(info, `[${label}] formulaCellInfoMap entry should exist`)
    info.formulaDependency = [
      { row: [2, 0], column: [0, 0], sheetId },
      { row: [0, 2], column: [0, 0], sheetId: undefined },
      null,
    ]

    // Add a synthetic entry with empty formulaDependency to ensure no crash
    ctx.formulaCache.formulaCellInfoMap[`r9c3i${sheetId}`] = {
      formulaDependency: [],
      calc_funcStr: '=1',
      key: `r9c3i${sheetId}`,
      r: 9,
      c: 3,
      id: sheetId,
      parents: {},
      chidren: {},
      color: 'w',
    }

    sheet.data[1][0] = makeNumCell(17) // +10
    execFunctionGroup(ctx, 1, 0, 17, sheetId, sheet.data)
    groupValuesRefresh(ctx)
    assert.equal(sheet.data[0][1].v, 31, `[${label}] reversed range endpoints [2,0] must still match r=1 and recalc to 31`)
  }
}

runSuite(coreEsm, 'ESM')
runSuite(coreCjs, 'CJS')
console.log('test-excel-array-match passed (ESM + CJS)')
