import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { applyPatches, enablePatches, produceWithPatches } from 'immer'
import * as coreEsm from '@fortune-sheet/core'

enablePatches()

const require = createRequire(import.meta.url)
const coreCjs = require('@fortune-sheet/core')

function makeGrid(rows, cols) {
  return Array.from({ length: rows }, () => Array.from({ length: cols }, () => null))
}

function makeSheet(id, name, order, rows = 15, cols = 15) {
  return {
    id,
    name,
    order,
    status: order === 0 ? 1 : 0,
    row: rows,
    column: cols,
    data: makeGrid(rows, cols),
    config: {},
    calcChain: [],
  }
}

function makeCtx(sheets) {
  const ctx = coreEsm.defaultContext()
  ctx.formulaCache = new coreEsm.FormulaCache()
  ctx.currentSheetId = sheets[0].id
  ctx.allowEdit = true
  ctx.luckysheetCellUpdate = []
  ctx.groupValuesRefreshData = []
  ctx.config = sheets[0].config
  ctx.luckysheetfile = sheets
  ctx.luckysheet_select_save = [{ row: [0, 0], column: [0, 0], row_focus: 0, column_focus: 0 }]
  return ctx
}

function makeCutPasteEvent(html, plain = '') {
  return {
    clipboardData: {
      files: [],
      getData(type) {
        if (type === 'text/html') return html
        if (type === 'text/plain') return plain
        return ''
      },
    },
    preventDefault() {},
    stopPropagation() {},
  }
}

function performCutPaste(core, ctx, sourceSheetId, srcRow, srcCol, targetSheetId, dstRow, dstCol) {
  const srcIdx = core.getSheetIndex(ctx, sourceSheetId)
  const srcData = ctx.luckysheetfile[srcIdx].data
  const lines = []
  const trs = []
  for (let r = srcRow[0]; r <= srcRow[1]; r += 1) {
    const rowVals = []
    const tds = []
    for (let c = srcCol[0]; c <= srcCol[1]; c += 1) {
      const cell = srcData[r] && srcData[r][c]
      const val = cell ? (cell.m != null ? cell.m : cell.v != null ? cell.v : '') : ''
      const str = String(val)
      rowVals.push(str)
      tds.push(`<td>${str}</td>`)
    }
    lines.push(rowVals.join('\t'))
    trs.push(`<tr>${tds.join('')}</tr>`)
  }
  const plain = lines.join('\n')
  const html = `<table data-type="fortune-copy-action-table">${trs.join('')}</table>`
  ctx.luckysheet_copy_save = {
    dataSheetId: sourceSheetId,
    copyRange: [{ row: srcRow, column: srcCol }],
    RowlChange: false,
    HasMC: false,
  }
  ctx.luckysheet_paste_iscut = true
  ctx.currentSheetId = targetSheetId
  const targetIdx = core.getSheetIndex(ctx, targetSheetId)
  ctx.config = ctx.luckysheetfile[targetIdx].config || {}
  ctx.luckysheet_select_save = [
    {
      row: [dstRow, dstRow],
      column: [dstCol, dstCol],
      row_focus: dstRow,
      column_focus: dstCol,
    },
  ]
  core.selectionCache.isPasteAction = true
  core.handlePaste(ctx, makeCutPasteEvent(html, plain))
}

function setFormula(core, ctx, sheetId, r, c, formula) {
  const prevSheet = ctx.currentSheetId
  ctx.currentSheetId = sheetId
  core.updateCell(ctx, r, c, null, formula)
  core.jfrefreshgrid(ctx, null, undefined)
  if (ctx.groupValuesRefreshData && ctx.groupValuesRefreshData.length > 0) {
    core.groupValuesRefresh(ctx)
  }
  ctx.currentSheetId = prevSheet
}

function runSuite(label, core) {
  // 1. Same-sheet cut-paste rewrites dependent formulas, preserves $ anchors,
  //    and leaves string literals, function names, and other sheets untouched.
  {
    const s1 = makeSheet('sheet-1', 'Sheet1', 0)
    const s2 = makeSheet('sheet-2', 'Sheet2', 1)
    s1.data[0][0] = { v: 10, m: '10' } // A1 = 10
    s2.data[0][0] = { v: 99, m: '99' } // Sheet2!A1 = 99
    const ctx = makeCtx([s1, s2])
    ctx.formulaCache = new core.FormulaCache()

    setFormula(core, ctx, 'sheet-1', 0, 2, '=A1*2') // C1
    setFormula(core, ctx, 'sheet-1', 1, 2, '=$A$1+$A1+A$1') // C2
    setFormula(core, ctx, 'sheet-1', 2, 2, '="A1"&A1') // C3
    setFormula(core, ctx, 'sheet-1', 3, 2, '=LOG10(A1)+Sheet2!A1') // C4
    setFormula(core, ctx, 'sheet-1', 4, 2, '=C1+5') // C5 transitive dependent

    performCutPaste(core, ctx, 'sheet-1', [0, 0], [0, 0], 'sheet-1', 0, 1) // cut A1 -> B1

    assert.equal(s1.data[0][0], null, `${label}: source A1 cleared`)
    assert.equal(s1.data[0][1].v, 10, `${label}: target B1 received value`)
    assert.equal(s1.data[0][2].f, '=B1*2', `${label}: C1 relinked to B1`)
    assert.equal(s1.data[0][2].v, 20, `${label}: C1 value preserved`)
    assert.equal(s1.data[1][2].f, '=$B$1+$B1+B$1', `${label}: $ anchors preserved`)
    assert.equal(s1.data[1][2].v, 30, `${label}: anchored formula evaluated`)
    assert.equal(s1.data[2][2].f, '="A1"&B1', `${label}: string literal untouched`)
    assert.equal(s1.data[2][2].v, 'A110', `${label}: string concat evaluated`)
    assert.equal(s1.data[3][2].f, '=LOG10(B1)+Sheet2!A1', `${label}: LOG10 and Sheet2!A1 untouched`)
    assert.equal(s1.data[3][2].v, 100, `${label}: LOG10(10)+99 = 100`)
    assert.equal(s1.data[4][2].v, 25, `${label}: transitive dependent C5 intact`)

    // Editing B1 propagates to C1 and C5; editing A1 does NOT affect C1
    core.updateCell(ctx, 0, 1, null, 50)
    core.jfrefreshgrid(ctx, null, [{ row: [0, 0], column: [1, 1] }])
    core.groupValuesRefresh(ctx)
    assert.equal(s1.data[0][2].v, 100, `${label}: editing new target B1 updates C1`)
    assert.equal(s1.data[4][2].v, 105, `${label}: editing new target B1 updates transitive C5`)

    core.updateCell(ctx, 0, 0, null, 999)
    core.jfrefreshgrid(ctx, null, [{ row: [0, 0], column: [0, 0] }])
    core.groupValuesRefresh(ctx)
    assert.equal(s1.data[0][2].v, 100, `${label}: editing old source A1 no longer affects C1`)
  }

  // 2. Range cut-paste rewrites fully contained ranges and does NOT corrupt partial ranges
  {
    const s1 = makeSheet('sheet-1', 'Sheet1', 0)
    s1.data[0][0] = { v: 1, m: '1' }
    s1.data[1][0] = { v: 2, m: '2' }
    s1.data[2][0] = { v: 3, m: '3' }
    const ctx = makeCtx([s1])
    ctx.formulaCache = new core.FormulaCache()

    setFormula(core, ctx, 'sheet-1', 0, 1, '=SUM(A1:A3)') // B1
    setFormula(core, ctx, 'sheet-1', 1, 1, '=SUM($A$1:$A$3)') // B2

    // Full range cut A1:A3 -> D1:D3
    performCutPaste(core, ctx, 'sheet-1', [0, 2], [0, 0], 'sheet-1', 0, 3)
    assert.equal(s1.data[0][1].f, '=SUM(D1:D3)', `${label}: full range relinked`)
    assert.equal(s1.data[0][1].v, 6, `${label}: full range sum preserved`)
    assert.equal(s1.data[1][1].f, '=SUM($D$1:$D$3)', `${label}: anchored range relinked`)

    // Partial cut D1 -> E1 must NOT corrupt SUM(D1:D3), and must recalculate to 5
    performCutPaste(core, ctx, 'sheet-1', [0, 0], [3, 3], 'sheet-1', 0, 4)
    assert.equal(s1.data[0][1].f, '=SUM(D1:D3)', `${label}: partial cut does not corrupt range`)
    assert.equal(s1.data[0][1].v, 5, `${label}: partial cut recalculates SUM to 5`)
  }

  // 3. Overlapping cut-paste and calcChain migration (including overwriting a target formula)
  {
    const s1 = makeSheet('sheet-1', 'Sheet1', 0)
    s1.data[0][0] = { v: 5, m: '5' } // A1
    s1.data[1][0] = { v: 7, m: '7' } // A2
    const ctx = makeCtx([s1])
    ctx.formulaCache = new core.FormulaCache()

    setFormula(core, ctx, 'sheet-1', 0, 1, '=A1*10') // B1 = 50
    setFormula(core, ctx, 'sheet-1', 1, 1, '=A2*10') // B2 = 70
    setFormula(core, ctx, 'sheet-1', 0, 3, '=B1+B2') // D1 = 120

    // Overlapping cut B1:B2 -> B2:B3
    performCutPaste(core, ctx, 'sheet-1', [0, 1], [1, 1], 'sheet-1', 1, 1)

    assert.equal(s1.data[0][1], null, `${label}: overlap source B1 cleared`)
    assert.equal(s1.data[1][1].f, '=A1*10', `${label}: B2 has moved B1 formula`)
    assert.equal(s1.data[2][1].f, '=A2*10', `${label}: B3 has moved B2 formula`)
    assert.equal(s1.data[0][3].f, '=B2+B3', `${label}: D1 relinked once without double-shifting`)
    assert.equal(s1.data[0][3].v, 120, `${label}: D1 value accurate`)

    const b1InChain = s1.calcChain.filter((e) => e.r === 0 && e.c === 1)
    const b2InChain = s1.calcChain.filter((e) => e.r === 1 && e.c === 1)
    const b3InChain = s1.calcChain.filter((e) => e.r === 2 && e.c === 1)
    assert.equal(b1InChain.length, 0, `${label}: old B1 removed from calcChain`)
    assert.equal(b2InChain.length, 1, `${label}: overlapped B2 appears once in calcChain`)
    assert.equal(b3InChain.length, 1, `${label}: moved B3 appears once in calcChain`)

    // Overwriting formula B2 with plain value A1 must remove B2 from calcChain
    performCutPaste(core, ctx, 'sheet-1', [0, 0], [0, 0], 'sheet-1', 1, 1)
    assert.equal(s1.data[1][1].v, 5, `${label}: B2 overwritten with value 5`)
    assert.equal(
      s1.calcChain.filter((e) => e.r === 1 && e.c === 1).length,
      0,
      `${label}: overwritten formula B2 removed from calcChain`,
    )
    assert.equal(
      ctx.formulaCache.formulaCellInfoMap['r1c1isheet-1'],
      undefined,
      `${label}: overwritten formula B2 removed from formulaCellInfoMap`,
    )
  }

  // 4. Cross-sheet cut-paste updates target.sheetId, sheet prefixes (including quoted names),
  //    calcChain, and formulaCellInfoMap across sheets
  {
    const s1 = makeSheet('sheet-1', 'Sheet1', 0)
    const s2 = makeSheet('sheet-2', "Bob's Sheet", 1)
    const s3 = makeSheet('sheet-3', 'Sheet3', 2)
    s1.data[0][0] = { v: 12, m: '12' } // Sheet1!A1 = 12
    const ctx = makeCtx([s1, s2, s3])
    ctx.formulaCache = new core.FormulaCache()

    setFormula(core, ctx, 'sheet-1', 0, 1, '=A1+1') // Sheet1!B1 = 13 (formula to be cut too)
    setFormula(core, ctx, 'sheet-1', 1, 0, '=A1*2') // Sheet1!A2 = 24
    setFormula(core, ctx, 'sheet-2', 0, 2, '=Sheet1!A1*3') // Bob's Sheet!C1 = 36
    setFormula(core, ctx, 'sheet-3', 0, 0, '=Sheet1!A1+Sheet1!B1') // Sheet3!A1 = 25

    // Cut Sheet1!A1:B1 -> 'Bob's Sheet'!A2:B2
    performCutPaste(core, ctx, 'sheet-1', [0, 0], [0, 1], 'sheet-2', 1, 0)

    assert.equal(s1.data[0][0], null, `${label}: cross-sheet source A1 cleared`)
    assert.equal(s1.data[0][1], null, `${label}: cross-sheet source B1 cleared`)
    assert.equal(s2.data[1][0].v, 12, `${label}: cross-sheet target A2 has 12`)
    assert.equal(s2.data[1][1].f, '=A2+1', `${label}: moved formula on target sheet drops redundant prefix`)
    assert.equal(s1.data[1][0].f, "='Bob''s Sheet'!A2*2", `${label}: Sheet1 dependent adds escaped quoted prefix`)
    assert.equal(s1.data[1][0].v, 24, `${label}: Sheet1 dependent evaluates accurately`)
    assert.equal(s2.data[0][2].f, '=A2*3', `${label}: target-sheet dependent simplifies prefix`)
    assert.equal(s2.data[0][2].v, 36, `${label}: target-sheet dependent evaluates accurately`)
    assert.equal(
      s3.data[0][0].f,
      "='Bob''s Sheet'!A2+'Bob''s Sheet'!B2",
      `${label}: third-sheet dependent updated to target sheet`,
    )
    assert.equal(s3.data[0][0].v, 25, `${label}: third-sheet dependent evaluates accurately`)

    // calcChain & formulaCellInfoMap registered under target.sheetId (sheet-2), not source.sheetId
    assert.equal(
      s1.calcChain.some((e) => e.r === 0 && e.c === 1),
      false,
      `${label}: moved formula removed from Sheet1 calcChain`,
    )
    assert.equal(
      s2.calcChain.some((e) => e.r === 1 && e.c === 1 && e.id === 'sheet-2'),
      true,
      `${label}: moved formula registered in Sheet2 calcChain`,
    )
    assert.ok(
      ctx.formulaCache.formulaCellInfoMap['r1c1isheet-2'],
      `${label}: target cell registered under target.sheetId in formulaCellInfoMap`,
    )
    assert.equal(
      ctx.formulaCache.formulaCellInfoMap['r1c1isheet-1'],
      undefined,
      `${label}: target cell NOT registered under source.sheetId`,
    )
  }

  // 5. updateparam / functionCopy underflow guards emit #REF! instead of malformed formulas
  {
    const s1 = makeSheet('sheet-1', 'Sheet1', 0)
    const ctx = makeCtx([s1])

    assert.equal(
      core.functionCopy(ctx, '=A1*2', 'up', 2),
      '#REF!*2',
      `${label}: single-cell row underflow (<1) returns #REF! instead of A-1`,
    )
    assert.equal(
      core.functionCopy(ctx, '=A1*2', 'up', 1),
      '#REF!*2',
      `${label}: single-cell row 0 underflow returns #REF! instead of A0`,
    )
    assert.equal(
      core.functionCopy(ctx, '=A1', 'left', 1),
      '#REF!',
      `${label}: single-cell col underflow (<0) returns #REF! instead of 1`,
    )
    assert.equal(
      core.functionCopy(ctx, '=A$1', 'left', 1),
      '#REF!',
      `${label}: mixed anchor col underflow returns #REF!`,
    )
    assert.equal(
      core.functionCopy(ctx, '=$A1', 'up', 1),
      '#REF!',
      `${label}: mixed anchor row underflow returns #REF!`,
    )
    assert.equal(
      core.functionCopy(ctx, '=$A$1', 'up', 5),
      '$A$1',
      `${label}: fully anchored $A$1 does not underflow`,
    )
    assert.equal(
      core.functionCopy(ctx, '=SUM(A1:B2)', 'up', 1),
      'SUM(#REF!)',
      `${label}: range row underflow (<1) returns #REF!`,
    )
    assert.equal(
      core.functionCopy(ctx, '=SUM(A1:B2)', 'left', 1),
      'SUM(#REF!)',
      `${label}: range col underflow (<0) returns #REF!`,
    )
    assert.equal(
      core.functionCopy(ctx, '=SUM(A$1:B2)', 'up', 2),
      'SUM(#REF!)',
      `${label}: range end row underflow (<1) returns #REF!`,
    )
    assert.equal(
      core.functionCopy(ctx, '=SUM($A1:B2)', 'left', 2),
      'SUM(#REF!)',
      `${label}: range end col underflow (<0) returns #REF!`,
    )
    assert.equal(
      core.functionCopy(ctx, '=B2*3', 'up', 1),
      'B1*3',
      `${label}: valid up shift still works`,
    )
    assert.equal(
      core.functionCopy(ctx, '=B2*3', 'left', 1),
      'A2*3',
      `${label}: valid left shift still works`,
    )
  }

  // 6. Cross-sheet cut-paste with merged cells, error propagation, and Immer undo/redo restoration
  {
    const s1 = makeSheet('sheet-1', 'Sheet1', 0)
    const s2 = makeSheet('sheet-2', 'Sheet2', 1)
    s1.config.merge = { '0_0': { r: 0, c: 0, rs: 2, cs: 1 } }
    s1.data[0][0] = { v: 20, m: '20', mc: { r: 0, c: 0, rs: 2, cs: 1 } }
    s1.data[1][0] = { mc: { r: 0, c: 0 } }
    s1.data[0][1] = { v: 0, m: '0' }
    const baseCtx = makeCtx([s1, s2])
    baseCtx.formulaCache = new core.FormulaCache()

    setFormula(core, baseCtx, 'sheet-1', 2, 0, '=A1*3') // Sheet1!A3 = 60
    setFormula(core, baseCtx, 'sheet-2', 0, 2, '=Sheet1!A1/Sheet1!B1') // Sheet2!C1 = #DIV/0!
    assert.equal(s1.data[2][0].v, 60, `${label}: initial Sheet1!A3 = 60`)
    assert.equal(s2.data[0][2].v, '#DIV/0!', `${label}: initial Sheet2!C1 = #DIV/0!`)

    const html = core.rangeValueToHtml(baseCtx, 'sheet-1', [{ row: [0, 1], column: [0, 0] }])
    const [afterCut, patches, inversePatches] = produceWithPatches(baseCtx, (draftCtx) => {
      draftCtx.formulaCache = new core.FormulaCache()
      for (const sf of draftCtx.luckysheetfile) {
        core.setFormulaCellInfoMap(draftCtx, sf.calcChain, sf.data)
      }
      draftCtx.luckysheet_copy_save = {
        dataSheetId: 'sheet-1',
        copyRange: [{ row: [0, 1], column: [0, 0] }],
        RowlChange: false,
        HasMC: true,
      }
      draftCtx.luckysheet_paste_iscut = true
      draftCtx.currentSheetId = 'sheet-2'
      draftCtx.config = draftCtx.luckysheetfile[1].config
      draftCtx.luckysheet_select_save = [{ row: [3, 3], column: [1, 1], row_focus: 3, column_focus: 1 }]
      core.selectionCache.isPasteAction = true
      core.handlePaste(draftCtx, makeCutPasteEvent(html, '20\n'))
    })

    assert.ok(patches.length > 0 && inversePatches.length > 0, `${label}: Immer patches recorded`)
    assert.equal(afterCut.luckysheetfile[0].data[0][0], null, `${label}: source merge anchor cleared`)
    assert.equal(afterCut.luckysheetfile[0].data[1][0], null, `${label}: source merge slave cleared`)
    assert.equal(afterCut.luckysheetfile[0].config.merge['0_0'], undefined, `${label}: source merge removed`)
    assert.equal(afterCut.luckysheetfile[1].data[3][1].v, 20, `${label}: target merge anchor received value`)
    assert.deepEqual(
      afterCut.luckysheetfile[1].config.merge['3_1'],
      { r: 3, c: 1, rs: 2, cs: 1 },
      `${label}: target merge registered`,
    )
    assert.equal(afterCut.luckysheetfile[0].data[2][0].f, '=Sheet2!B4*3', `${label}: Sheet1 dependent rewritten`)
    assert.equal(afterCut.luckysheetfile[0].data[2][0].v, 60, `${label}: Sheet1 dependent value preserved`)
    assert.equal(afterCut.luckysheetfile[1].data[0][2].f, '=B4/Sheet1!B1', `${label}: Sheet2 error formula rewritten`)
    assert.equal(afterCut.luckysheetfile[1].data[0][2].v, '#DIV/0!', `${label}: Sheet2 error propagation preserved`)

    // Undo restores both source and target sheets completely
    const afterUndo = applyPatches(afterCut, inversePatches)
    assert.equal(afterUndo.luckysheetfile[0].data[0][0].v, 20, `${label}: undo restored source A1`)
    assert.deepEqual(afterUndo.luckysheetfile[0].config.merge['0_0'], { r: 0, c: 0, rs: 2, cs: 1 }, `${label}: undo restored source merge`)
    assert.equal(afterUndo.luckysheetfile[0].data[2][0].f, '=A1*3', `${label}: undo restored Sheet1 formula`)
    assert.equal(afterUndo.luckysheetfile[1].data[3][1], null, `${label}: undo cleared target B4`)
    assert.equal(afterUndo.luckysheetfile[1].data[0][2].f, '=Sheet1!A1/Sheet1!B1', `${label}: undo restored Sheet2 formula`)

    // Redo reapplies cleanly
    const afterRedo = applyPatches(afterUndo, patches)
    assert.equal(afterRedo.luckysheetfile[0].data[0][0], null, `${label}: redo cleared source A1`)
    assert.equal(afterRedo.luckysheetfile[1].data[3][1].v, 20, `${label}: redo restored target B4`)
    assert.equal(afterRedo.luckysheetfile[0].data[2][0].f, '=Sheet2!B4*3', `${label}: redo restored Sheet1 formula`)
  }
}

runSuite('ESM', coreEsm)
runSuite('CJS', coreCjs)

console.log('PASS test-excel-cut-paste-and-formula-shift (ESM + CJS)')
