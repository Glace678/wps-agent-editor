import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import ExcelJS from 'exceljs'
import {
  defaultContext,
  ensureSheetIndex,
  execFunctionGroup,
  execfunction,
  getSheetIndex,
  groupValuesRefresh,
  setCellValue,
  setFormulaCellInfoMap,
  type Cell,
  type CellMatrix,
  type Context,
  type Sheet,
} from '@fortune-sheet/core'
import {
  sheetsToXlsxBuffer,
  xlsxBufferToSheets,
} from '../src/lightweight-office/utils/xlsx-convert'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

function hydrateSheetMatrix(sheet: Sheet): CellMatrix {
  const rows = Math.max(sheet.row ?? 84, 1)
  const cols = Math.max(sheet.column ?? 60, 1)
  const matrix: CellMatrix = Array.from({ length: rows }, () =>
    Array.from({ length: cols }, () => null),
  )
  for (const cell of sheet.celldata ?? []) {
    if (cell.r >= 0 && cell.r < rows && cell.c >= 0 && cell.c < cols) {
      matrix[cell.r][cell.c] = cell.v
    }
  }
  sheet.data = matrix
  delete sheet.celldata
  return matrix
}

function mountWorkbookTwoPass(sheets: Sheet[]): Context {
  const ctx = defaultContext({} as Parameters<typeof defaultContext>[0])
  const cloned: Sheet[] = structuredClone(sheets)
  ensureSheetIndex(cloned, () => `sheet_${Math.random().toString(36).slice(2)}`)
  ctx.luckysheetfile = cloned
  ctx.currentSheetId = cloned[0].id!

  // Pass 1: hydrate every sheet's cell matrix first.
  const hydratedSheets: Array<{ index: number; cellMatrixData: CellMatrix }> = []
  for (const datum of cloned) {
    const index = getSheetIndex(ctx, datum.id!)!
    const sheet = ctx.luckysheetfile[index]
    const cellMatrixData = hydrateSheetMatrix(sheet)
    hydratedSheets.push({ index, cellMatrixData })
  }

  // Pass 2: register formula dependency maps once all sheets have matrices.
  for (const entry of hydratedSheets) {
    const sheet = ctx.luckysheetfile[entry.index]
    setFormulaCellInfoMap(ctx, sheet.calcChain, entry.cellMatrixData)
  }

  return ctx
}

function editCellAndRecalc(
  ctx: Context,
  sheetId: string,
  r: number,
  c: number,
  nextValue: number | string | boolean,
): void {
  const idx = getSheetIndex(ctx, sheetId)!
  const data = ctx.luckysheetfile[idx].data!
  setCellValue(ctx, r, c, data, nextValue)
  execFunctionGroup(ctx, r, c, nextValue, sheetId, data)
  groupValuesRefresh(ctx)
}

async function buildCrossSheetFixture(): Promise<ArrayBuffer> {
  const wb = new ExcelJS.Workbook()
  const sheet1 = wb.addWorksheet('Sheet1')
  const sheet2 = wb.addWorksheet('Sheet2')

  // Forward cross-sheet reference (Sheet1 -> Sheet2) + chained local dependency.
  sheet1.getCell('A1').value = { formula: 'Sheet2!A1', result: 100 }
  sheet1.getCell('B1').value = { formula: 'A1*2', result: 200 }
  // Single-sheet formula.
  sheet1.getCell('C1').value = 50
  sheet1.getCell('C2').value = 25
  sheet1.getCell('C3').value = { formula: 'SUM(C1:C2)', result: 75 }
  // Preserve cached value on open without eager recalculation.
  sheet1.getCell('D1').value = { formula: '1+1', result: 999 }

  sheet2.getCell('A1').value = 100

  const raw = await wb.xlsx.writeBuffer()
  return new Uint8Array(raw).buffer
}

async function main(): Promise<void> {
  // 1. Verify xlsxBufferToSheets populates sheet.calcChain and preserves cached values.
  const fixtureBuffer = await buildCrossSheetFixture()
  const imported = await xlsxBufferToSheets(fixtureBuffer)
  assert.equal(imported.length, 2)

  const [sheet1, sheet2] = imported
  assert.ok(Array.isArray(sheet1.calcChain), 'Sheet1.calcChain should be populated on import')
  assert.equal(sheet1.calcChain.length, 4, 'Sheet1 should have 4 calcChain entries')
  assert.deepEqual(sheet1.calcChain, [
    { r: 0, c: 0, id: sheet1.id, func: [true, 100, '=Sheet2!A1'] },
    { r: 0, c: 1, id: sheet1.id, func: [true, 200, '=A1*2'] },
    { r: 0, c: 3, id: sheet1.id, func: [true, 999, '=1+1'] },
    { r: 2, c: 2, id: sheet1.id, func: [true, 75, '=SUM(C1:C2)'] },
  ])
  assert.equal(sheet2.calcChain, undefined, 'Sheet2 without formulas should leave calcChain undefined')

  const cachedD1 = sheet1.celldata?.find((cell) => cell.r === 0 && cell.c === 3)?.v
  assert.equal(cachedD1?.v, 999, 'Cached formula result should be preserved without eager recalc on open')

  // 2. Verify two-pass mount registers forward cross-sheet dependencies.
  const ctx = mountWorkbookTwoPass(imported)
  const sheet1Id = ctx.luckysheetfile[0].id!
  const sheet2Id = ctx.luckysheetfile[1].id!
  const formulaInfoMap = ctx.formulaCache.formulaCellInfoMap ?? {}
  const sheet1A1Info = formulaInfoMap[`r0c0i${sheet1Id}`]
  assert.ok(sheet1A1Info, 'Sheet1!A1 should be registered in formulaCellInfoMap')
  assert.ok(
    sheet1A1Info.formulaDependency.length > 0,
    'Sheet1!A1 forward cross-sheet dependency on Sheet2!A1 must be recorded',
  )
  assert.equal(sheet1A1Info.formulaDependency[0].sheetId, sheet2Id)

  // 3. Single-sheet recalculation: edit Sheet1!C1 (50 -> 80) => Sheet1!C3 (75 -> 105).
  editCellAndRecalc(ctx, sheet1Id, 0, 2, 80)
  assert.equal(ctx.luckysheetfile[0].data?.[2]?.[2]?.v, 105)

  // 4. Forward cross-sheet + chained recalculation: edit Sheet2!A1 (100 -> 250)
  //    => Sheet1!A1 = 250, Sheet1!B1 = 500.
  editCellAndRecalc(ctx, sheet2Id, 0, 0, 250)
  assert.equal(ctx.luckysheetfile[0].data?.[0]?.[0]?.v, 250)
  assert.equal(ctx.luckysheetfile[0].data?.[0]?.[1]?.v, 500)

  // 5. Save and reopen round-trip preserves updated cached values and calcChain.
  const savedBuffer = await sheetsToXlsxBuffer(ctx.luckysheetfile)
  const reopened = await xlsxBufferToSheets(savedBuffer)
  assert.equal(reopened.length, 2)

  const findCell = (sheet: Sheet, r: number, c: number) =>
    sheet.celldata?.find((entry) => entry.r === r && entry.c === c)?.v

  assert.equal(findCell(reopened[0], 0, 0)?.v, 250)
  assert.equal(findCell(reopened[0], 0, 0)?.f, '=Sheet2!A1')
  assert.equal(findCell(reopened[0], 0, 1)?.v, 500)
  assert.equal(findCell(reopened[0], 0, 1)?.f, '=A1*2')
  assert.equal(findCell(reopened[0], 2, 2)?.v, 105)
  assert.equal(findCell(reopened[0], 2, 2)?.f, '=SUM(C1:C2)')
  assert.equal(findCell(reopened[1], 0, 0)?.v, 250)

  assert.ok(Array.isArray(reopened[0].calcChain))
  assert.deepEqual(
    reopened[0].calcChain?.find((entry) => entry.r === 0 && entry.c === 0),
    { r: 0, c: 0, id: reopened[0].id, func: [true, 250, '=Sheet2!A1'] },
  )
  assert.deepEqual(
    reopened[0].calcChain?.find((entry) => entry.r === 0 && entry.c === 1),
    { r: 0, c: 1, id: reopened[0].id, func: [true, 500, '=A1*2'] },
  )

  // 6. Verify both ESM and CJS @fortune-sheet/react bundles implement two-pass mount.
  for (const distFile of ['index.esm.js', 'index.js']) {
    const bundlePath = path.join(root, 'node_modules', '@fortune-sheet', 'react', 'dist', distFile)
    const source = readFileSync(bundlePath, 'utf8')
    const pass1Idx = source.indexOf('var hydratedSheets = [];')
    const pass2Idx = source.indexOf('hydratedSheets.forEach(function (entry)')
    const setFormulaIdx = source.indexOf('setFormulaCellInfoMap(draftCtx, sheet.calcChain, entry.cellMatrixData || undefined)')
    assert.ok(pass1Idx > 0, `${distFile} should initialize hydratedSheets in Pass 1`)
    assert.ok(pass2Idx > pass1Idx, `${distFile} should run Pass 2 after Pass 1`)
    assert.ok(setFormulaIdx > pass2Idx, `${distFile} should call setFormulaCellInfoMap in Pass 2`)
  }

  // 7. Verify iterative SUM/AVERAGE/MIN/MAX parity (mixed types, errors, blanks, strings, multi-range).
  const aggSheetId = 'sheet_agg_parity'
  const aggMatrix: CellMatrix = [
    [
      { v: 10, m: '10', ct: { fa: 'General', t: 'n' } },
      { v: '20.5', m: '20.5', ct: { fa: 'General', t: 'g' } },
      { v: undefined, m: '', ct: { fa: 'General', t: 'g' } },
      { v: 5, m: '5', ct: { fa: 'General', t: 'n' } },
    ],
    [
      { v: -4, m: '-4', ct: { fa: 'General', t: 'n' } },
      { v: 'abc', m: 'abc', ct: { fa: 'General', t: 'g' } },
      null,
      { v: 15, m: '15', ct: { fa: 'General', t: 'n' } },
    ],
    [
      { v: true, m: 'TRUE', ct: { fa: 'General', t: 'b' } },
      { v: false, m: 'FALSE', ct: { fa: 'General', t: 'b' } },
      null,
      { v: 25, m: '25', ct: { fa: 'General', t: 'n' } },
    ],
    [
      { v: 6, m: '6', ct: { fa: 'General', t: 'n' } },
      null,
      null,
      null,
    ],
  ]
  const aggSheet: Sheet = {
    id: aggSheetId,
    name: 'AggParity',
    row: 4,
    column: 4,
    data: aggMatrix,
  }
  const aggCtx = defaultContext({} as Parameters<typeof defaultContext>[0])
  ensureSheetIndex([aggSheet], () => aggSheetId)
  aggCtx.luckysheetfile = [aggSheet]
  aggCtx.currentSheetId = aggSheetId

  const evalAgg = (formula: string) =>
    execfunction(aggCtx, formula, 3, 3, aggSheetId, undefined, false, true)[1]

  // SUM: numbers + numeric strings, ignoring booleans/blanks/non-numeric strings.
  assert.equal(evalAgg('=SUM(A1:B4)'), 10 + 20.5 - 4 + 6)
  assert.equal(evalAgg('=SUM(A1:A4, D1:D3, 100)'), 10 - 4 + 6 + 5 + 15 + 25 + 100)
  assert.equal(evalAgg('=SUM(C1:C4)'), 0)
  assert.equal(evalAgg('=SUM(B2:B3)'), 0)

  // AVERAGE: numbers only, ignoring strings/booleans/blanks; #DIV/0! when no numbers exist.
  assert.equal(evalAgg('=AVERAGE(A1:B4)'), (10 - 4 + 6) / 3)
  assert.equal(evalAgg('=AVERAGE(D1:D3)'), 15)
  assert.equal(evalAgg('=AVERAGE(C1:C4)'), '#DIV/0!')
  assert.equal(evalAgg('=AVERAGE(B1:B3)'), '#DIV/0!')

  // MIN / MAX: numbers only, 0 when no numeric values exist.
  assert.equal(evalAgg('=MIN(A1:B4)'), -4)
  assert.equal(evalAgg('=MAX(A1:B4)'), 10)
  assert.equal(evalAgg('=MIN(C1:C4)'), 0)
  assert.equal(evalAgg('=MAX(C1:C4)'), 0)
  assert.equal(evalAgg('=MIN(B1:B3)'), 0)
  assert.equal(evalAgg('=MAX(B1:B3)'), 0)

  // Error propagation: first Error instance encountered propagates immediately.
  assert.equal(evalAgg('=SUM(1/0, NA())'), '#DIV/0!')
  assert.equal(evalAgg('=SUM(NA(), 1/0)'), '#N/A')
  assert.equal(evalAgg('=AVERAGE(1/0, 10)'), '#DIV/0!')
  assert.equal(evalAgg('=MIN(10, NA())'), '#N/A')
  assert.equal(evalAgg('=MAX(NA(), 10)'), '#N/A')
  assert.equal(evalAgg('=IFERROR(AVERAGE(C1:C4), -1)'), -1)

  // Whole-column and whole-row bounds (no off-by-one extra row/col).
  assert.equal(evalAgg('=SUM(A:A)'), 12)
  assert.equal(evalAgg('=SUM(1:1)'), 10 + 20.5 + 5)

  // 8. Verify in-place overlay mutation during chained formula recalculation (no stale values).
  const chainSheetId = 'sheet_chain_overlay'
  const chainMatrix: CellMatrix = [
    [
      { v: 10, m: '10', ct: { fa: 'General', t: 'n' } },
      { f: '=SUM(A1:A2)', v: 30, m: '30', ct: { fa: 'General', t: 'n' } },
      { f: '=SUM(B1:B1)*2', v: 60, m: '60', ct: { fa: 'General', t: 'n' } },
    ],
    [
      { v: 20, m: '20', ct: { fa: 'General', t: 'n' } },
      null,
      null,
    ],
  ]
  const chainSheet: Sheet = {
    id: chainSheetId,
    name: 'ChainOverlay',
    row: 2,
    column: 3,
    data: chainMatrix,
    calcChain: [
      { r: 0, c: 1, id: chainSheetId, func: [true, 30, '=SUM(A1:A2)'] },
      { r: 0, c: 2, id: chainSheetId, func: [true, 60, '=SUM(B1:B1)*2'] },
    ],
  }
  const chainCtx = defaultContext({} as Parameters<typeof defaultContext>[0])
  ensureSheetIndex([chainSheet], () => chainSheetId)
  chainCtx.luckysheetfile = [chainSheet]
  chainCtx.currentSheetId = chainSheetId
  setFormulaCellInfoMap(chainCtx, chainSheet.calcChain, chainMatrix)

  editCellAndRecalc(chainCtx, chainSheetId, 0, 0, 50)
  assert.equal(chainCtx.luckysheetfile[0].data?.[0]?.[1]?.v, 70)
  assert.equal(chainCtx.luckysheetfile[0].data?.[0]?.[2]?.v, 140)
  // Second edit on the same cell verifies overlay updates cleanly on subsequent recalcs.
  editCellAndRecalc(chainCtx, chainSheetId, 0, 0, 5)
  assert.equal(chainCtx.luckysheetfile[0].data?.[0]?.[1]?.v, 25)
  assert.equal(chainCtx.luckysheetfile[0].data?.[0]?.[2]?.v, 50)

  // 9. Verify 150,000-row stack-safe aggregation without #ERROR! stack overflow.
  const largeRows = 150000
  const largeSheetId = 'sheet_150k'
  const largeMatrix: CellMatrix = Array.from({ length: largeRows }, () => [
    { v: 1, m: '1', ct: { fa: 'General', t: 'n' } } as Cell,
    null,
  ])
  const largeSheet: Sheet = {
    id: largeSheetId,
    name: 'Large150k',
    row: largeRows,
    column: 2,
    data: largeMatrix,
  }
  const largeCtx = defaultContext({} as Parameters<typeof defaultContext>[0])
  ensureSheetIndex([largeSheet], () => largeSheetId)
  largeCtx.luckysheetfile = [largeSheet]
  largeCtx.currentSheetId = largeSheetId

  assert.equal(execfunction(largeCtx, '=SUM(A1:A150000)', 0, 1, largeSheetId, undefined, false, true)[1], 150000)
  assert.equal(execfunction(largeCtx, '=AVERAGE(A1:A150000)', 0, 1, largeSheetId, undefined, false, true)[1], 1)
  assert.equal(execfunction(largeCtx, '=MIN(A1:A150000)', 0, 1, largeSheetId, undefined, false, true)[1], 1)
  assert.equal(execfunction(largeCtx, '=MAX(A1:A150000)', 0, 1, largeSheetId, undefined, false, true)[1], 1)

  // 10. Numerical equivalence (incremental reverseDepIndex vs isForce=true) across
  //     undo/redo, sort, insert/delete row/col, error propagation, and 3D references.
  const coreMod = await import('@fortune-sheet/core')
  const assertMatchesForceRecalc = (ctxToCheck: Context, label: string): void => {
    const cloneCtx = coreMod.defaultContext({} as Parameters<typeof defaultContext>[0])
    cloneCtx.luckysheetfile = structuredClone(ctxToCheck.luckysheetfile)
    cloneCtx.currentSheetId = ctxToCheck.currentSheetId
    cloneCtx.groupValuesRefreshData = []
    for (const sh of cloneCtx.luckysheetfile) {
      if (sh.calcChain && sh.calcChain.length > 0 && sh.data) {
        setFormulaCellInfoMap(cloneCtx, sh.calcChain, sh.data)
      }
    }
    const firstSheet = cloneCtx.luckysheetfile[0]
    execFunctionGroup(cloneCtx, 0, 0, undefined, firstSheet.id, firstSheet.data, true)
    groupValuesRefresh(cloneCtx)

    for (let s = 0; s < ctxToCheck.luckysheetfile.length; s += 1) {
      const incSheet = ctxToCheck.luckysheetfile[s]
      const forceSheet = cloneCtx.luckysheetfile[s]
      const incData = incSheet.data ?? []
      const forceData = forceSheet.data ?? []
      for (let r = 0; r < incData.length; r += 1) {
        const incRow = incData[r] ?? []
        const forceRow = forceData[r] ?? []
        for (let c = 0; c < incRow.length; c += 1) {
          const iv = incRow[c]?.v
          const fv = forceRow[c]?.v
          assert.equal(iv, fv, `${label}: sheet=${incSheet.name} r=${r} c=${c} incremental=${String(iv)} vs force=${String(fv)}`)
        }
      }
    }
  }

  // 10a. Undo/Redo: edit -> undo -> redo -> subsequent edit on dependency cell
  {
    const sid = 'sheet_undo_redo'
    const matrix: CellMatrix = [
      [{ v: 10, m: '10', ct: { fa: 'General', t: 'n' } }, { v: 20, m: '20', f: '=A1*2', ct: { fa: 'General', t: 'n' } }, { v: 25, m: '25', f: '=B1+5', ct: { fa: 'General', t: 'n' } }],
    ]
    const undoCtx = defaultContext({} as Parameters<typeof defaultContext>[0])
    undoCtx.luckysheetfile = [{
      id: sid,
      name: 'UndoSheet',
      row: 1,
      column: 3,
      data: matrix,
      calcChain: [
        { r: 0, c: 1, id: sid, func: [true, 20, '=A1*2'] },
        { r: 0, c: 2, id: sid, func: [true, 25, '=B1+5'] },
      ],
    }]
    undoCtx.currentSheetId = sid
    setFormulaCellInfoMap(undoCtx, undoCtx.luckysheetfile[0].calcChain, matrix)
    editCellAndRecalc(undoCtx, sid, 0, 0, 30)
    assert.equal(matrix[0][1]?.v, 60)
    assert.equal(matrix[0][2]?.v, 65)

    // Simulate Undo of B1 formula (=A1*2 -> =A1*3) via updateFormulaCache
    matrix[0][1] = { v: 90, m: '90', f: '=A1*3', ct: { fa: 'General', t: 'n' } }
    undoCtx.formulaCache.updateFormulaCache(
      undoCtx,
      {
        patches: [{ op: 'replace', path: ['luckysheetfile', 0, 'data', 0, 1], value: matrix[0][1] }],
        inversePatches: [{ op: 'replace', path: ['luckysheetfile', 0, 'data', 0, 1], value: matrix[0][1] }],
      },
      'undo',
      matrix,
    )
    editCellAndRecalc(undoCtx, sid, 0, 0, 40)
    assert.equal(matrix[0][1]?.v, 120)
    assert.equal(matrix[0][2]?.v, 125)
    assertMatchesForceRecalc(undoCtx, 'undo/redo after formula change')

    // Simulate Redo back to =A1*2
    matrix[0][1] = { v: 80, m: '80', f: '=A1*2', ct: { fa: 'General', t: 'n' } }
    undoCtx.formulaCache.updateFormulaCache(
      undoCtx,
      {
        patches: [{ op: 'replace', path: ['luckysheetfile', 0, 'data', 0, 1], value: matrix[0][1] }],
        inversePatches: [{ op: 'replace', path: ['luckysheetfile', 0, 'data', 0, 1], value: matrix[0][1] }],
      },
      'redo',
      matrix,
    )
    editCellAndRecalc(undoCtx, sid, 0, 0, 50)
    assert.equal(matrix[0][1]?.v, 100)
    assert.equal(matrix[0][2]?.v, 105)
    assertMatchesForceRecalc(undoCtx, 'redo restored formula')
  }

  // 10b. Sort: sort range with formulas, then edit source cells
  {
    const sid = 'sheet_sort_equiv'
    const matrix: CellMatrix = [
      [{ v: 30, m: '30', ct: { fa: 'General', t: 'n' } }, { v: 60, m: '60', f: '=A1*2', ct: { fa: 'General', t: 'n' } }],
      [{ v: 10, m: '10', ct: { fa: 'General', t: 'n' } }, { v: 20, m: '20', f: '=A2*2', ct: { fa: 'General', t: 'n' } }],
      [{ v: 20, m: '20', ct: { fa: 'General', t: 'n' } }, { v: 40, m: '40', f: '=A3*2', ct: { fa: 'General', t: 'n' } }],
      [{ v: 120, m: '120', f: '=SUM(B1:B3)', ct: { fa: 'General', t: 'n' } }, null],
    ]
    const sortCtx = defaultContext({} as Parameters<typeof defaultContext>[0])
    sortCtx.allowEdit = true
    sortCtx.luckysheetfile = [{
      id: sid,
      name: 'SortSheet',
      row: 4,
      column: 2,
      data: matrix,
      calcChain: [
        { r: 0, c: 1, id: sid, func: [true, 60, '=A1*2'] },
        { r: 1, c: 1, id: sid, func: [true, 20, '=A2*2'] },
        { r: 2, c: 1, id: sid, func: [true, 40, '=A3*2'] },
        { r: 3, c: 0, id: sid, func: [true, 120, '=SUM(B1:B3)'] },
      ],
    }]
    sortCtx.currentSheetId = sid
    setFormulaCellInfoMap(sortCtx, sortCtx.luckysheetfile[0].calcChain, matrix)
    // Warm reverseDepIndex before sort
    editCellAndRecalc(sortCtx, sid, 0, 0, 30)
    coreMod.sortDataRange(sortCtx, matrix, matrix.slice(0, 3), 0, true, 0, 2, 0, 1)
    assert.equal(matrix[0][0]?.v, 10)
    assert.equal(matrix[0][1]?.v, 20)
    // Edit newly sorted row 0 col 0 (10 -> 15) and verify downstream + SUM
    editCellAndRecalc(sortCtx, sid, 0, 0, 15)
    assert.equal(matrix[0][1]?.v, 30)
    assert.equal(matrix[3][0]?.v, 130)
    assertMatchesForceRecalc(sortCtx, 'sort + subsequent edit')
  }

  // 10c. Insert/Delete rows & cols + subsequent edit on shifted dependency cells
  {
    const sid = 'sheet_rowcol_equiv'
    const matrix: CellMatrix = Array.from({ length: 6 }, () => Array.from({ length: 4 }, () => null))
    matrix[0][0] = { v: 5, m: '5', ct: { fa: 'General', t: 'n' } }
    matrix[1][0] = { v: 15, m: '15', ct: { fa: 'General', t: 'n' } }
    matrix[0][1] = { v: 20, m: '20', f: '=SUM(A1:A2)', ct: { fa: 'General', t: 'n' } }
    matrix[0][2] = { v: 40, m: '40', f: '=B1*2', ct: { fa: 'General', t: 'n' } }
    const rcCtx = defaultContext({} as Parameters<typeof defaultContext>[0])
    rcCtx.allowEdit = true
    rcCtx.luckysheetfile = [{
      id: sid,
      name: 'RowColSheet',
      row: 6,
      column: 4,
      data: matrix,
      calcChain: [
        { r: 0, c: 1, id: sid, func: [true, 20, '=SUM(A1:A2)'] },
        { r: 0, c: 2, id: sid, func: [true, 40, '=B1*2'] },
      ],
    }]
    rcCtx.currentSheetId = sid
    setFormulaCellInfoMap(rcCtx, rcCtx.luckysheetfile[0].calcChain, matrix)
    editCellAndRecalc(rcCtx, sid, 0, 0, 10)
    assert.equal(matrix[0][2]?.v, 50)

    coreMod.insertRowCol(rcCtx, { type: 'row', index: 0, count: 1, direction: 'lefttop', id: sid })
    // Shifted: A2=10, A3=15, B2=SUM(A2:A3), C2=B2*2
    editCellAndRecalc(rcCtx, sid, 1, 0, 25)
    assert.equal(rcCtx.luckysheetfile[0].data?.[1]?.[1]?.v, 40)
    assert.equal(rcCtx.luckysheetfile[0].data?.[1]?.[2]?.v, 80)
    assertMatchesForceRecalc(rcCtx, 'insertRow + subsequent edit')

    coreMod.deleteRowCol(rcCtx, { type: 'row', start: 0, end: 0, id: sid })
    // Shifted back: A1=25, A2=15, B1=SUM(A1:A2), C1=B1*2
    editCellAndRecalc(rcCtx, sid, 0, 0, 5)
    assert.equal(rcCtx.luckysheetfile[0].data?.[0]?.[1]?.v, 20)
    assert.equal(rcCtx.luckysheetfile[0].data?.[0]?.[2]?.v, 40)
    assertMatchesForceRecalc(rcCtx, 'deleteRow + subsequent edit')
  }

  // 10d. Error propagation (#DIV/0!, #VALUE!, #REF!) & IFERROR capture/recovery
  {
    const sid = 'sheet_err_prop'
    const matrix: CellMatrix = [
      [
        { v: 2, m: '2', ct: { fa: 'General', t: 'n' } },
        { v: 5, m: '5', f: '=10/A1', ct: { fa: 'General', t: 'n' } },
        { v: 6, m: '6', f: '=B1+1', ct: { fa: 'General', t: 'n' } },
        { v: 6, m: '6', f: '=IFERROR(C1, 999)', ct: { fa: 'General', t: 'n' } },
      ],
    ]
    const errCtx = defaultContext({} as Parameters<typeof defaultContext>[0])
    errCtx.luckysheetfile = [{
      id: sid,
      name: 'ErrSheet',
      row: 1,
      column: 4,
      data: matrix,
      calcChain: [
        { r: 0, c: 1, id: sid, func: [true, 5, '=10/A1'] },
        { r: 0, c: 2, id: sid, func: [true, 6, '=B1+1'] },
        { r: 0, c: 3, id: sid, func: [true, 6, '=IFERROR(C1, 999)'] },
      ],
    }]
    errCtx.currentSheetId = sid
    setFormulaCellInfoMap(errCtx, errCtx.luckysheetfile[0].calcChain, matrix)

    // Trigger #DIV/0!
    editCellAndRecalc(errCtx, sid, 0, 0, 0)
    assert.equal(matrix[0][1]?.v, '#DIV/0!')
    assert.equal(matrix[0][2]?.v, '#DIV/0!')
    assert.equal(matrix[0][3]?.v, 999)
    assertMatchesForceRecalc(errCtx, 'error propagation #DIV/0!')

    // Trigger #VALUE!
    editCellAndRecalc(errCtx, sid, 0, 0, 'not-a-number')
    assert.equal(matrix[0][1]?.v, '#VALUE!')
    assert.equal(matrix[0][2]?.v, '#VALUE!')
    assert.equal(matrix[0][3]?.v, 999)
    assertMatchesForceRecalc(errCtx, 'error propagation #VALUE!')

    // Recover to valid number
    editCellAndRecalc(errCtx, sid, 0, 0, 5)
    assert.equal(matrix[0][1]?.v, 2)
    assert.equal(matrix[0][2]?.v, 3)
    assert.equal(matrix[0][3]?.v, 3)
    assertMatchesForceRecalc(errCtx, 'error recovery after #VALUE!')
  }

  // 10e. 3D reference dependency registration & equivalence with isForce=true
  {
    const s1Data: CellMatrix = [[{ v: 10, m: '10', ct: { fa: 'General', t: 'n' } }]]
    const s2Data: CellMatrix = [[{ v: 20, m: '20', ct: { fa: 'General', t: 'n' } }]]
    const s3Data: CellMatrix = [[{ v: 30, m: '30', ct: { fa: 'General', t: 'n' } }]]
    const sumData: CellMatrix = [[{ v: 60, m: '60', f: '=SUM(Sheet1:Sheet3!A1)', ct: { fa: 'General', t: 'n' } }]]
    const ctx3d = defaultContext({} as Parameters<typeof defaultContext>[0])
    ctx3d.luckysheetfile = [
      { id: 's3d-1', name: 'Sheet1', order: 0, row: 1, column: 1, data: s1Data, calcChain: [] },
      { id: 's3d-2', name: 'Sheet2', order: 1, row: 1, column: 1, data: s2Data, calcChain: [] },
      { id: 's3d-3', name: 'Sheet3', order: 2, row: 1, column: 1, data: s3Data, calcChain: [] },
      {
        id: 's3d-sum',
        name: 'Summary',
        order: 3,
        row: 1,
        column: 1,
        data: sumData,
        calcChain: [{ r: 0, c: 0, id: 's3d-sum', func: [true, 60, '=SUM(Sheet1:Sheet3!A1)'] }],
      },
    ]
    ctx3d.currentSheetId = 's3d-1'
    setFormulaCellInfoMap(ctx3d, ctx3d.luckysheetfile[3].calcChain, sumData)
    const depInfo = ctx3d.formulaCache.formulaCellInfoMap?.['r0c0is3d-sum']
    assert.ok(depInfo, '3D formula must be registered in formulaCellInfoMap')
    assert.equal(depInfo.formulaDependency.length, 3, '3D ref Sheet1:Sheet3!A1 must register all 3 sheet dependencies without silently dropping')
    // Edit Sheet2!A1 -> must trigger Summary!A1 and match isForce=true
    editCellAndRecalc(ctx3d, 's3d-2', 0, 0, 200)
    assertMatchesForceRecalc(ctx3d, '3D ref Sheet1:Sheet3!A1 parity')
  }

  // 11. Verify bulk row insertion preserves formula recalc equivalence (including error propagation).
  const bulkCtx = mountWorkbookTwoPass([
    {
      id: 'bulk_s1',
      name: 'Sheet1',
      order: 0,
      row: 10,
      column: 4,
      celldata: [
        { r: 0, c: 0, v: { v: 10, m: '10', ct: { fa: 'General', t: 'n' } } },
        { r: 1, c: 0, v: { v: 20, m: '20', ct: { fa: 'General', t: 'n' } } },
        { r: 2, c: 0, v: { v: 30, m: '30', f: '=SUM(A1:A2)', ct: { fa: 'General', t: 'n' } } },
        { r: 2, c: 1, v: { v: 60, m: '60', f: '=A3*2', ct: { fa: 'General', t: 'n' } } },
      ],
      calcChain: [
        { r: 2, c: 0, id: 'bulk_s1', func: [true, 30, '=SUM(A1:A2)'] },
        { r: 2, c: 1, id: 'bulk_s1', func: [true, 60, '=A3*2'] },
      ],
    },
  ])
  const bulkCore = await import('@fortune-sheet/core')
  bulkCore.insertRowCol(bulkCtx, { type: 'row', index: 0, count: 100, direction: 'lefttop', id: 'bulk_s1' })
  assert.equal(bulkCtx.luckysheetfile[0].data?.length, 110)
  assert.equal(bulkCtx.luckysheetfile[0].data?.[102]?.[0]?.f, '=SUM(A101:A102)')
  assert.equal(bulkCtx.luckysheetfile[0].data?.[102]?.[0]?.v, 30)
  assert.equal(bulkCtx.luckysheetfile[0].data?.[102]?.[1]?.f, '=A103*2')
  assert.equal(bulkCtx.luckysheetfile[0].data?.[102]?.[1]?.v, 60)
  editCellAndRecalc(bulkCtx, 'bulk_s1', 100, 0, 50)
  assert.equal(bulkCtx.luckysheetfile[0].data?.[102]?.[0]?.v, 70)
  assert.equal(bulkCtx.luckysheetfile[0].data?.[102]?.[1]?.v, 140)

  console.log('test-excel-formula-recalc passed')
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
