import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import * as coreEsm from '@fortune-sheet/core'

const require = createRequire(import.meta.url)
const coreCjs = require('@fortune-sheet/core')

function makeSheetCtx(core, sheets) {
  const ctx = core.defaultContext()
  ctx.allowEdit = true
  ctx.currentSheetId = sheets[0].id
  ctx.luckysheetfile = sheets
  ctx.config = sheets[0].config ?? {}
  ctx.filter = sheets[0].filter ?? {}
  ctx.luckysheet_select_save = [{ row: [0, 0], column: [0, 0] }]
  return ctx
}

function makeEmptyMatrix(rows, cols) {
  return Array.from({ length: rows }, () => Array.from({ length: cols }, () => null))
}

function setFormulaCell(core, ctx, sheetId, r, c, formula) {
  const idx = core.getSheetIndex(ctx, sheetId)
  const sheet = ctx.luckysheetfile[idx]
  const res = core.execfunction(ctx, formula, r, c, sheetId)
  sheet.data[r][c] = { v: res[1], m: String(res[1]), f: formula }
  if (!sheet.calcChain) sheet.calcChain = []
  if (!sheet.calcChain.some((cc) => cc.r === r && cc.c === c && cc.id === sheetId)) {
    sheet.calcChain.push({ r, c, id: sheetId })
  }
  return res[1]
}

function runSuite(label, core) {
  // 1. Acceptance criterion 1:
  //    C2:C7 = [10, 20, 30, 40, 50, 60] (sum = 210).
  //    Manually hiding row 3 (index 2, value 20) makes:
  //      SUBTOTAL(9, C2:C7) === 210
  //      SUBTOTAL(109, C2:C7) === 190
  //      SUBTOTAL(101, C2:C7) === 38
  //      SUBTOTAL(102, C2:C7) === 5
  //      SUBTOTAL(103, C2:C7) === 5
  //      SUM(C2:C7) === 210 (regular aggregation still includes hidden rows)
  {
    const data = makeEmptyMatrix(15, 6)
    const vals = [10, 20, 30, 40, 50, 60]
    for (let i = 0; i < vals.length; i += 1) {
      data[i + 1][2] = { v: vals[i], m: String(vals[i]), ct: { fa: 'General', t: 'n' } }
    }
    const ctx = makeSheetCtx(core, [
      { id: 's1', name: 'Sheet1', status: 1, order: 0, data, calcChain: [], config: {} },
    ])

    // Initial evaluation with all rows visible
    assert.equal(setFormulaCell(core, ctx, 's1', 8, 2, '=SUBTOTAL(9, C2:C7)'), 210, `${label}: initial SUBTOTAL(9)`)
    assert.equal(setFormulaCell(core, ctx, 's1', 9, 2, '=SUBTOTAL(109, C2:C7)'), 210, `${label}: initial SUBTOTAL(109)`)
    assert.equal(setFormulaCell(core, ctx, 's1', 10, 2, '=SUBTOTAL(101, C2:C7)'), 35, `${label}: initial SUBTOTAL(101)`)
    assert.equal(setFormulaCell(core, ctx, 's1', 11, 2, '=SUBTOTAL(102, C2:C7)'), 6, `${label}: initial SUBTOTAL(102)`)
    assert.equal(setFormulaCell(core, ctx, 's1', 12, 2, '=SUBTOTAL(103, C2:C7)'), 6, `${label}: initial SUBTOTAL(103)`)
    assert.equal(setFormulaCell(core, ctx, 's1', 13, 2, '=SUM(C2:C7)'), 210, `${label}: initial SUM`)
    // Downstream dependent on SUBTOTAL(109)
    assert.equal(setFormulaCell(core, ctx, 's1', 9, 3, '=C10*2'), 420, `${label}: initial downstream dependent`)
    core.setFormulaCellInfoMap(ctx, ctx.luckysheetfile[0].calcChain, data)

    // Manually hide row 3 (0-based index 2, value 20) via hideSelected
    ctx.luckysheet_select_save = [{ row: [2, 2], column: [0, 5], row_select: true }]
    core.hideSelected(ctx, 'row')

    assert.equal(data[8][2].v, 210, `${label}: SUBTOTAL(9) includes manually hidden row`)
    assert.equal(data[9][2].v, 190, `${label}: SUBTOTAL(109) excludes manually hidden row`)
    assert.equal(data[10][2].v, 38, `${label}: SUBTOTAL(101) excludes manually hidden row`)
    assert.equal(data[11][2].v, 5, `${label}: SUBTOTAL(102) excludes manually hidden row`)
    assert.equal(data[12][2].v, 5, `${label}: SUBTOTAL(103) excludes manually hidden row`)
    assert.equal(data[13][2].v, 210, `${label}: SUM still includes manually hidden row`)
    assert.equal(data[9][3].v, 380, `${label}: downstream dependent recalculates on hideSelected`)

    // Unhide row 3 via showSelected -> recalculates back to 210 / 420
    ctx.luckysheet_select_save = [{ row: [1, 3], column: [0, 5], row_select: true }]
    core.showSelected(ctx, 'row')
    assert.equal(data[9][2].v, 210, `${label}: SUBTOTAL(109) recalculates on showSelected`)
    assert.equal(data[9][3].v, 420, `${label}: downstream dependent recalculates on showSelected`)

    // Hide & show via api.hideRowOrColumn / api.showRowOrColumn
    core.api.hideRowOrColumn(ctx, ['2'], 'row')
    assert.equal(data[9][2].v, 190, `${label}: SUBTOTAL(109) recalculates on api.hideRowOrColumn`)
    assert.equal(data[9][3].v, 380, `${label}: downstream dependent recalculates on api.hideRowOrColumn`)
    core.api.showRowOrColumn(ctx, ['2'], 'row')
    assert.equal(data[9][2].v, 210, `${label}: SUBTOTAL(109) recalculates on api.showRowOrColumn`)
    assert.equal(data[9][3].v, 420, `${label}: downstream dependent recalculates on api.showRowOrColumn`)
  }

  // 2. Acceptance criteria 2 & 3:
  //    Manual hidden row 7 + saveFilter hiding row 2 (value 20) in A1:B4 (B2:B4 = [10, 20, 30]):
  //    - ctx.config.rowhidden retains BOTH row 7 and row 2
  //    - SUBTOTAL(9, B2:B4) and SUBTOTAL(109, B2:B4) automatically recalculate to 40
  //    - Downstream dependent recalculates to 80
  //    - Updating filter preserves row 7 and unhides previously filtered row
  //    - clearFilter unhides filter-hidden row 2 while keeping row 7 intact, recalculating SUBTOTAL back to 60
  {
    const data = makeEmptyMatrix(12, 4)
    data[0][0] = { v: 'Item', m: 'Item' }
    data[0][1] = { v: 'Amount', m: 'Amount' }
    data[1][0] = { v: 'A', m: 'A' }
    data[1][1] = { v: 10, m: '10', ct: { fa: 'General', t: 'n' } }
    data[2][0] = { v: 'B', m: 'B' }
    data[2][1] = { v: 20, m: '20', ct: { fa: 'General', t: 'n' } }
    data[3][0] = { v: 'C', m: 'C' }
    data[3][1] = { v: 30, m: '30', ct: { fa: 'General', t: 'n' } }
    data[7][0] = { v: 'ManualHiddenNote', m: 'ManualHiddenNote' }
    data[7][1] = { v: 100, m: '100', ct: { fa: 'General', t: 'n' } }

    const ctx = makeSheetCtx(core, [
      { id: 's1', name: 'Sheet1', status: 1, order: 0, data, calcChain: [], config: { rowhidden: { 7: 0 } } },
    ])

    // B5 = SUBTOTAL(9, B2:B4), B6 = SUBTOTAL(109, B2:B4), C5 = B5*2, B9 = SUBTOTAL(9, B2:B8), B10 = SUBTOTAL(109, B2:B8)
    assert.equal(setFormulaCell(core, ctx, 's1', 4, 1, '=SUBTOTAL(9, B2:B4)'), 60, `${label}: initial B5 SUBTOTAL(9)`)
    assert.equal(setFormulaCell(core, ctx, 's1', 5, 1, '=SUBTOTAL(109, B2:B4)'), 60, `${label}: initial B6 SUBTOTAL(109)`)
    assert.equal(setFormulaCell(core, ctx, 's1', 4, 2, '=B5*2'), 120, `${label}: initial C5 dependent`)
    // Spanning both filter range and manually hidden row 7 (B8 = 100, B5/B6 are nested SUBTOTALs and must be skipped!)
    assert.equal(setFormulaCell(core, ctx, 's1', 8, 1, '=SUBTOTAL(9, B2:B8)'), 160, `${label}: SUBTOTAL(9, B2:B8) skips nested SUBTOTALs and includes manual row 7`)
    assert.equal(setFormulaCell(core, ctx, 's1', 9, 1, '=SUBTOTAL(109, B2:B8)'), 60, `${label}: SUBTOTAL(109, B2:B8) skips nested SUBTOTALs and excludes manual row 7`)
    assert.equal(setFormulaCell(core, ctx, 's1', 10, 1, '=SUM(B2:B4)'), 60, `${label}: SUM(B2:B4) baseline`)
    core.setFormulaCellInfoMap(ctx, ctx.luckysheetfile[0].calcChain, data)

    // Apply AutoFilter hiding row 2 (index 2, value 20)
    core.saveFilter(ctx, true, { 2: 0 }, {}, 0, 3, 0, 0, 1)

    assert.equal(ctx.config.rowhidden[7], 0, `${label}: saveFilter preserves manually hidden row 7`)
    assert.equal(ctx.config.rowhidden[2], 0, `${label}: saveFilter hides filtered row 2`)
    assert.equal(ctx.luckysheetfile[0].config.rowhidden[7], 0, `${label}: sheet.config.rowhidden preserves row 7`)
    assert.equal(ctx.luckysheetfile[0].config.rowhidden[2], 0, `${label}: sheet.config.rowhidden records row 2`)
    assert.equal(data[4][1].v, 40, `${label}: SUBTOTAL(9, B2:B4) recalculates to 40 after saveFilter`)
    assert.equal(data[5][1].v, 40, `${label}: SUBTOTAL(109, B2:B4) recalculates to 40 after saveFilter`)
    assert.equal(data[4][2].v, 80, `${label}: downstream dependent recalculates to 80 after saveFilter`)
    assert.equal(data[8][1].v, 140, `${label}: SUBTOTAL(9, B2:B8) excludes filtered row 2, includes manual row 7, skips nested SUBTOTAL`)
    assert.equal(data[9][1].v, 40, `${label}: SUBTOTAL(109, B2:B8) excludes both filtered row 2 and manual row 7`)
    assert.equal(data[10][1].v, 60, `${label}: SUM(B2:B4) unaffected by AutoFilter`)

    // Update AutoFilter to hide row 3 (30) instead of row 2 (20) -> row 2 unhidden, row 3 hidden, manual row 7 preserved
    core.saveFilter(ctx, true, { 3: 0 }, {}, 0, 3, 0, 0, 1)
    assert.equal(ctx.config.rowhidden[2], undefined, `${label}: updated filter unhides previous filtered row 2`)
    assert.equal(ctx.config.rowhidden[3], 0, `${label}: updated filter hides row 3`)
    assert.equal(ctx.config.rowhidden[7], 0, `${label}: updated filter still preserves manual row 7`)
    assert.equal(data[4][1].v, 30, `${label}: SUBTOTAL(9) recalculates to 30 after filter update`)
    assert.equal(data[5][1].v, 30, `${label}: SUBTOTAL(109) recalculates to 30 after filter update`)

    // Clear AutoFilter -> unhides row 3, keeps manual row 7 intact, recalculates SUBTOTAL back to 60
    core.clearFilter(ctx)
    assert.equal(ctx.config.rowhidden[3], undefined, `${label}: clearFilter unhides filtered row 3`)
    assert.equal(ctx.config.rowhidden[7], 0, `${label}: clearFilter preserves manual row 7`)
    assert.equal(ctx.luckysheetfile[0].config.rowhidden[7], 0, `${label}: sheet.config.rowhidden preserves row 7 after clearFilter`)
    assert.equal(data[4][1].v, 60, `${label}: SUBTOTAL(9) recalculates back to 60 after clearFilter`)
    assert.equal(data[5][1].v, 60, `${label}: SUBTOTAL(109) recalculates back to 60 after clearFilter`)
    assert.equal(data[4][2].v, 120, `${label}: downstream dependent recalculates back to 120 after clearFilter`)
    assert.equal(data[8][1].v, 160, `${label}: SUBTOTAL(9, B2:B8) recalculates back to 160 after clearFilter`)
    assert.equal(data[9][1].v, 60, `${label}: SUBTOTAL(109, B2:B8) stays 60 (row 7 still manually hidden)`)
  }

  // 3. Cross-sheet SUBTOTAL + multi-range SUBTOTAL + string literal containing "SUBTOTAL("
  {
    const s1Data = makeEmptyMatrix(8, 4)
    s1Data[0][0] = { v: 10, m: '10', ct: { fa: 'General', t: 'n' } }
    s1Data[1][0] = { v: 20, m: '20', ct: { fa: 'General', t: 'n' } }
    s1Data[2][0] = { v: 30, m: '30', ct: { fa: 'General', t: 'n' } }
    s1Data[0][1] = { v: 5, m: '5', ct: { fa: 'General', t: 'n' } }
    s1Data[1][1] = { v: 15, m: '15', ct: { fa: 'General', t: 'n' } }
    s1Data[2][1] = { v: 25, m: '25', ct: { fa: 'General', t: 'n' } }
    // Cell with a formula containing literal string "SUBTOTAL(" is NOT a nested SUBTOTAL call
    s1Data[3][0] = { v: 'SUBTOTAL(9,A1)', m: 'SUBTOTAL(9,A1)', f: '="SUBTOTAL(9,A1)"' }

    const s2Data = makeEmptyMatrix(6, 4)
    const ctx = makeSheetCtx(core, [
      { id: 's1', name: 'DataSheet', status: 1, order: 0, data: s1Data, calcChain: [], config: { rowhidden: { 1: 0 } } },
      { id: 's2', name: 'Summary', status: 0, order: 1, data: s2Data, calcChain: [], config: {} },
    ])

    // Cross-sheet SUBTOTAL(109) with multiple range args
    assert.equal(
      setFormulaCell(core, ctx, 's2', 0, 0, '=SUBTOTAL(109, DataSheet!A1:A3, DataSheet!B1:B3)'),
      70,
      `${label}: cross-sheet multi-range SUBTOTAL(109) excludes hidden row 1 (10+30+5+25=70)`,
    )
    // COUNTA over A1:A4 on DataSheet with row 1 hidden: includes A1(10), A3(30), A4(string literal formula) -> 3
    assert.equal(
      setFormulaCell(core, ctx, 's2', 1, 0, '=SUBTOTAL(103, DataSheet!A1:A4)'),
      3,
      `${label}: string literal containing SUBTOTAL( is not falsely skipped`,
    )
    core.setFormulaCellInfoMap(ctx, ctx.luckysheetfile[1].calcChain)

    // Unhiding row 1 on DataSheet recalculates cross-sheet SUBTOTAL on Summary!
    core.api.showRowOrColumn(ctx, ['1'], 'row')
    assert.equal(
      s2Data[0][0].v,
      105,
      `${label}: unhiding row 1 recalculates cross-sheet SUBTOTAL(109) to 105`,
    )
  }

  // 4. SUBTOTAL error propagation with visible, manually hidden, and filter-hidden rows
  {
    const data = makeEmptyMatrix(12, 4)
    data[0][0] = { v: 'Item', m: 'Item' }
    data[0][1] = { v: 'Amount', m: 'Amount' }
    data[1][0] = { v: 'A', m: 'A' }
    data[1][1] = { v: 100, m: '100', ct: { fa: 'General', t: 'n' } }
    data[2][0] = { v: 'B', m: 'B' }
    data[2][1] = { v: '#N/A', m: '#N/A', ct: { fa: 'General', t: 'e' } }
    data[3][0] = { v: 'C', m: 'C' }
    data[3][1] = { v: 300, m: '300', ct: { fa: 'General', t: 'n' } }

    const ctx = makeSheetCtx(core, [
      { id: 's1', name: 'Sheet1', status: 1, order: 0, data, calcChain: [], config: {} },
    ])

    // All rows visible: SUBTOTAL(9), SUBTOTAL(109), SUBTOTAL(1), SUBTOTAL(4), SUBTOTAL(5) all propagate #N/A
    assert.equal(setFormulaCell(core, ctx, 's1', 5, 1, '=SUBTOTAL(9, B2:B4)'), '#N/A', `${label}: visible error propagates in SUBTOTAL(9)`)
    assert.equal(setFormulaCell(core, ctx, 's1', 6, 1, '=SUBTOTAL(109, B2:B4)'), '#N/A', `${label}: visible error propagates in SUBTOTAL(109)`)
    assert.equal(setFormulaCell(core, ctx, 's1', 7, 1, '=SUBTOTAL(1, B2:B4)'), '#N/A', `${label}: visible error propagates in SUBTOTAL(1)`)
    assert.equal(setFormulaCell(core, ctx, 's1', 8, 1, '=SUBTOTAL(101, B2:B4)'), '#N/A', `${label}: visible error propagates in SUBTOTAL(101)`)
    core.setFormulaCellInfoMap(ctx, ctx.luckysheetfile[0].calcChain, data)

    // Manually hide row 3 (index 2, #N/A): SUBTOTAL(9/1) still propagate #N/A, SUBTOTAL(109/101) skip manually hidden error row
    core.api.hideRowOrColumn(ctx, ['2'], 'row')
    assert.equal(data[5][1].v, '#N/A', `${label}: manually hidden error row still propagates in SUBTOTAL(9)`)
    assert.equal(data[6][1].v, 400, `${label}: manually hidden error row skipped in SUBTOTAL(109)`)
    assert.equal(data[7][1].v, '#N/A', `${label}: manually hidden error row still propagates in SUBTOTAL(1)`)
    assert.equal(data[8][1].v, 200, `${label}: manually hidden error row skipped in SUBTOTAL(101)`)

    // Unhide row 3 and hide via AutoFilter: both SUBTOTAL(9) and SUBTOTAL(109) skip filter-hidden error row
    core.api.showRowOrColumn(ctx, ['2'], 'row')
    assert.equal(data[6][1].v, '#N/A', `${label}: unhiding error row propagates #N/A in SUBTOTAL(109) again`)

    core.saveFilter(ctx, true, { 2: 0 }, {}, 0, 3, 0, 0, 1)
    assert.equal(data[5][1].v, 400, `${label}: filter-hidden error row skipped in SUBTOTAL(9)`)
    assert.equal(data[6][1].v, 400, `${label}: filter-hidden error row skipped in SUBTOTAL(109)`)
    assert.equal(data[7][1].v, 200, `${label}: filter-hidden error row skipped in SUBTOTAL(1)`)
    assert.equal(data[8][1].v, 200, `${label}: filter-hidden error row skipped in SUBTOTAL(101)`)

    // Clear AutoFilter: #N/A propagates again
    core.clearFilter(ctx)
    assert.equal(data[5][1].v, '#N/A', `${label}: clearing filter restores #N/A in SUBTOTAL(9)`)
    assert.equal(data[6][1].v, '#N/A', `${label}: clearing filter restores #N/A in SUBTOTAL(109)`)
  }
}

runSuite('ESM', coreEsm)
runSuite('CJS', coreCjs)

console.log('PASS test-excel-subtotal-hidden-rows (ESM + CJS)')
