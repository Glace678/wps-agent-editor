import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import ExcelJS from 'exceljs'
import * as esmCore from '@fortune-sheet/core'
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

const require = createRequire(import.meta.url)
const cjsCore = require('@fortune-sheet/core') as typeof esmCore
type CoreModule = typeof esmCore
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

  // 10f. Verify batched interdependent formula chain (forward & reverse order) matches full recalculation
  //     and that batchDepth resets safely if an exception is thrown inside a batch.
  const coreModule = await import('@fortune-sheet/core')
  const verifyChainEquivalence = (label: string, writeValues: string[][]) => {
    const rows = 200
    const buildChainSheet = (): { ctx: ReturnType<typeof defaultContext>; matrix: CellMatrix } => {
      const matrix: CellMatrix = Array.from({ length: rows }, (_, r) => [
        r === 0 ? ({ v: 10, m: '10', ct: { fa: 'General', t: 'n' } } as Cell) : null,
        null,
      ])
      const sheet: Sheet = {
        id: 'sheet_batch_chain',
        name: 'BatchChain',
        status: 1,
        order: 0,
        row: rows,
        column: 2,
        data: matrix,
        calcChain: [],
      }
      const ctx = defaultContext({} as Parameters<typeof defaultContext>[0])
      ensureSheetIndex([sheet], () => 'sheet_batch_chain')
      ctx.luckysheetfile = [sheet]
      ctx.currentSheetId = 'sheet_batch_chain'
      ctx.allowEdit = true
      return { ctx, matrix }
    }

    const batched = buildChainSheet()
    coreModule.api.setCellValuesByRange(batched.ctx, writeValues, { row: [0, rows - 1], column: [1, 1] }, null)

    // Build an independent reference workbook and perform a full forced recalculation.
    const ref = buildChainSheet()
    const refCalcChain: Array<{ r: number; c: number; id: string }> = []
    for (let r = 0; r < rows; r += 1) {
      ref.matrix[r][1] = { f: writeValues[r][0], ct: { fa: 'General', t: 'n' } } as Cell
      refCalcChain.push({ r, c: 1, id: 'sheet_batch_chain' })
    }
    ref.ctx.luckysheetfile[0].calcChain = refCalcChain
    setFormulaCellInfoMap(ref.ctx, refCalcChain, ref.matrix)
    coreModule.execFunctionGroup(ref.ctx, 0, 0, undefined, undefined, ref.matrix, true)
    coreModule.groupValuesRefresh(ref.ctx)

    for (let r = 0; r < rows; r += 1) {
      assert.equal(
        batched.matrix[r][1]?.v,
        ref.matrix[r][1]?.v,
        `${label}: row ${r} value must match full recalculation`,
      )
    }
    const batchedCache = batched.ctx.formulaCache as unknown as { batchDepth?: number }
    assert.equal(batchedCache.batchDepth, 0, `${label}: batchDepth must return to 0`)
  }

  const forwardChain: string[][] = Array.from({ length: 200 }, (_, r) => [
    r === 0 ? '=A1+1' : `=B${r}+1`,
  ])
  verifyChainEquivalence('forward-200-chain', forwardChain)

  const reverseChain: string[][] = Array.from({ length: 200 }, (_, r) => [
    r === 199 ? '=A1+1' : `=B${r + 2}+1`,
  ])
  verifyChainEquivalence('reverse-200-chain', reverseChain)

  // Verify exception inside batch resets batchDepth and does not corrupt subsequent single-cell recalcs
  {
    const errMatrix: CellMatrix = [
      [{ v: 5, m: '5', ct: { fa: 'General', t: 'n' } } as Cell, { f: '=A1*2', v: 10, m: '10', ct: { fa: 'General', t: 'n' } } as Cell],
    ]
    const errSheet: Sheet = {
      id: 'sheet_batch_err',
      name: 'BatchErr',
      status: 1,
      order: 0,
      row: 1,
      column: 2,
      data: errMatrix,
      calcChain: [{ r: 0, c: 1, id: 'sheet_batch_err', func: [true, 10, '=A1*2'] }],
    }
    const errCtx = defaultContext({} as Parameters<typeof defaultContext>[0])
    ensureSheetIndex([errSheet], () => 'sheet_batch_err')
    errCtx.luckysheetfile = [errSheet]
    errCtx.currentSheetId = 'sheet_batch_err'
    errCtx.allowEdit = true
    setFormulaCellInfoMap(errCtx, errSheet.calcChain, errMatrix)

    assert.throws(() => {
      coreModule.api.setCellValuesByRange(errCtx, [[1], [2]], { row: [0, 0], column: [0, 0] }, null)
    })
    const errCache = errCtx.formulaCache as unknown as { batchDepth?: number }
    assert.equal(errCache.batchDepth, 0, 'batchDepth must reset to 0 after thrown error')
    coreModule.updateCell(errCtx, 0, 0, null, '7')
    coreModule.groupValuesRefresh(errCtx)
    assert.equal(errMatrix[0][1]?.v, 14, 'subsequent single-cell edit must still recalculate immediately')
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

  // 11. Dual ESM/CJS parity tests for INDEX dependencies, 3D refs, cache invalidation, and 7-scenario parity.
  const coreVariants: Array<{ label: string; core: CoreModule }> = [
    { label: 'ESM', core: esmCore },
    { label: 'CJS', core: cjsCore },
  ]
  for (const { label, core } of coreVariants) {
    runIndexDependencySuite(core, label)
    runThreeDReferenceSuite(core, label)
    runCellTextToIndexListInvalidationSuite(core, label)
    runSevenScenarioFullRecalcParitySuite(core, label)
    runRowColChangeClassificationSuite(core, label)
  }

  console.log('test-excel-formula-recalc passed')
}

function makeNumCell(val: number): Cell {
  return { v: val, m: String(val), ct: { fa: 'General', t: 'n' } }
}

function makeStrCell(val: string): Cell {
  return { v: val, m: val, ct: { fa: 'General', t: 's' } }
}

function makeFormulaCell(formula: string, val?: unknown): Cell {
  if (val === undefined) {
    return { f: formula }
  }
  return {
    f: formula,
    v: val as Cell['v'],
    m: String(val),
    ct: { fa: 'General', t: typeof val === 'number' ? 'n' : 'g' },
  }
}

function makeMatrix(rows: number, cols: number): CellMatrix {
  return Array.from({ length: rows }, () => Array.from({ length: cols }, () => null))
}

function createCoreContext(core: CoreModule, sheets: Sheet[]): Context {
  const ctx = core.defaultContext({} as Parameters<CoreModule['defaultContext']>[0])
  core.ensureSheetIndex(sheets, () => `sheet_${Math.random().toString(36).slice(2)}`)
  ctx.luckysheetfile = sheets
  ctx.currentSheetId = sheets[0].id!
  for (const sheet of sheets) {
    const chain = sheet.calcChain ?? []
    for (const entry of chain) {
      const res = core.execfunction(ctx, entry.func?.[2] ?? '', entry.r, entry.c, sheet.id, undefined, false, true)
      if (sheet.data && sheet.data[entry.r]) {
        sheet.data[entry.r][entry.c] = makeFormulaCell(entry.func?.[2] ?? '', res[1])
      }
      entry.func = [true, res[1], entry.func?.[2] ?? '']
    }
    if (chain.length > 0 && sheet.data) {
      core.setFormulaCellInfoMap(ctx, chain, sheet.data)
    }
  }
  return ctx
}

function assertFullRecalcParity(core: CoreModule, ctx: Context, scenario: string): void {
  for (const sheet of ctx.luckysheetfile) {
    const data: CellMatrix | undefined = sheet.data
    if (!data) {
      continue
    }
    for (let r = 0; r < data.length; r += 1) {
      const row: (Cell | null)[] | undefined = data[r]
      if (!row) {
        continue
      }
      for (let c = 0; c < row.length; c += 1) {
        const cell: Cell | null | undefined = row[c]
        if (!cell || typeof cell.f !== 'string' || !cell.f.startsWith('=')) {
          continue
        }
        const fresh = core.execfunction(ctx, cell.f, r, c, sheet.id, undefined, false, true)
        assert.deepEqual(
          cell.v,
          fresh[1],
          `[${scenario}] incremental vs full recalc mismatch at ${sheet.name}!R${r + 1}C${c + 1} (${cell.f})`,
        )
      }
    }
  }
}

function runIndexDependencySuite(core: CoreModule, label: string): void {
  const m1 = makeMatrix(6, 6)
  m1[0][0] = makeNumCell(100)
  m1[1][0] = makeNumCell(200)
  m1[2][0] = makeNumCell(300)
  m1[0][1] = makeStrCell('k2')
  m1[0][2] = makeStrCell('k1')
  m1[1][2] = makeStrCell('k2')
  m1[2][2] = makeStrCell('k3')
  m1[0][3] = makeFormulaCell('=INDEX(A1:A3,2,1)')
  m1[1][3] = makeFormulaCell('=INDEX(Sheet2!A1:B3,2,2)')
  m1[2][3] = makeFormulaCell("=INDEX('Sheet 2'!A1:B3,2,2)")
  m1[3][3] = makeFormulaCell('=INDEX(A1:A3,MATCH(B1,C1:C3,0),1)')

  const m2 = makeMatrix(4, 4)
  m2[0][0] = makeNumCell(11)
  m2[0][1] = makeNumCell(12)
  m2[1][0] = makeNumCell(21)
  m2[1][1] = makeNumCell(22)
  m2[2][0] = makeNumCell(31)
  m2[2][1] = makeNumCell(32)

  const m3 = makeMatrix(4, 4)
  m3[0][0] = makeNumCell(41)
  m3[0][1] = makeNumCell(42)
  m3[1][0] = makeNumCell(43)
  m3[1][1] = makeNumCell(44)
  m3[2][0] = makeNumCell(45)
  m3[2][1] = makeNumCell(46)

  const s1: Sheet = {
    id: 'idx_s1',
    name: 'Sheet1',
    order: 0,
    row: 6,
    column: 6,
    data: m1,
    calcChain: [
      { r: 0, c: 3, id: 'idx_s1', func: [true, 0, '=INDEX(A1:A3,2,1)'] },
      { r: 1, c: 3, id: 'idx_s1', func: [true, 0, '=INDEX(Sheet2!A1:B3,2,2)'] },
      { r: 2, c: 3, id: 'idx_s1', func: [true, 0, "=INDEX('Sheet 2'!A1:B3,2,2)"] },
      { r: 3, c: 3, id: 'idx_s1', func: [true, 0, '=INDEX(A1:A3,MATCH(B1,C1:C3,0),1)'] },
    ],
  }
  const s2: Sheet = { id: 'idx_s2', name: 'Sheet2', order: 1, row: 4, column: 4, data: m2, calcChain: [] }
  const s3: Sheet = { id: 'idx_s3', name: 'Sheet 2', order: 2, row: 4, column: 4, data: m3, calcChain: [] }

  const ctx = createCoreContext(core, [s1, s2, s3])
  const infoMap = ctx.formulaCache.formulaCellInfoMap
  assert.ok(infoMap, `[${label}] formulaCellInfoMap must be initialized`)
  for (let r = 0; r < 4; r += 1) {
    const info = infoMap[`r${r}c3iidx_s1`]
    assert.ok(info, `[${label}] missing formulaCellInfo for D${r + 1}`)
    assert.ok(
      info.formulaDependency.length > 0,
      `[${label}] INDEX formula at D${r + 1} must extract non-empty dependencies`,
    )
  }

  assert.equal(m1[0][3]?.v, 200)
  assert.equal(m1[1][3]?.v, 22)
  assert.equal(m1[2][3]?.v, 44)
  assert.equal(m1[3][3]?.v, 200)

  // Edit A2: 200 -> 999
  core.setCellValue(ctx, 1, 0, m1, makeNumCell(999))
  core.execFunctionGroup(ctx, 1, 0, 999, 'idx_s1', m1)
  core.groupValuesRefresh(ctx)
  assert.equal(m1[0][3]?.v, 999, `[${label}] INDEX(A1:A3,2,1) should update incrementally`)
  assert.equal(m1[3][3]?.v, 999, `[${label}] nested INDEX/MATCH should update incrementally`)
  assertFullRecalcParity(core, ctx, `${label}-INDEX-A2`)

  // Edit Sheet2!B2: 22 -> 220
  core.setCellValue(ctx, 1, 1, m2, makeNumCell(220))
  core.execFunctionGroup(ctx, 1, 1, 220, 'idx_s2', m2)
  core.groupValuesRefresh(ctx)
  assert.equal(m1[1][3]?.v, 220, `[${label}] cross-sheet INDEX should update incrementally`)

  // Edit 'Sheet 2'!B2: 44 -> 440
  core.setCellValue(ctx, 1, 1, m3, makeNumCell(440))
  core.execFunctionGroup(ctx, 1, 1, 440, 'idx_s3', m3)
  core.groupValuesRefresh(ctx)
  assert.equal(m1[2][3]?.v, 440, `[${label}] quoted-sheet INDEX should update incrementally`)

  // Edit B1: 'k2' -> 'k3'
  core.setCellValue(ctx, 0, 1, m1, makeStrCell('k3'))
  core.execFunctionGroup(ctx, 0, 1, 'k3', 'idx_s1', m1)
  core.groupValuesRefresh(ctx)
  assert.equal(m1[3][3]?.v, 300, `[${label}] MATCH lookup change should update nested INDEX`)
  assertFullRecalcParity(core, ctx, `${label}-INDEX-final`)
}

function runThreeDReferenceSuite(core: CoreModule, label: string): void {
  const m1 = makeMatrix(6, 4)
  const m2 = makeMatrix(6, 4)
  const m3 = makeMatrix(6, 4)
  const mSummary = makeMatrix(8, 4)

  m1[0][0] = makeNumCell(10)
  m1[0][1] = makeNumCell(1)
  m1[1][0] = makeNumCell(2)
  m1[1][1] = makeNumCell(3)

  m2[0][0] = makeNumCell(20)
  m2[0][1] = makeNumCell(4)
  m2[1][0] = makeNumCell(5)
  m2[1][1] = makeNumCell(6)

  m3[0][0] = makeNumCell(30)
  m3[0][1] = makeNumCell(7)
  m3[1][0] = makeNumCell(8)
  m3[1][1] = makeNumCell(9)

  mSummary[0][0] = makeFormulaCell('=SUM(Sheet1:Sheet3!A1)')
  mSummary[1][0] = makeFormulaCell('=AVERAGE(Sheet1:Sheet3!A1:B2)')
  mSummary[2][0] = makeFormulaCell('=SUM(Sheet3:Sheet1!A1)')
  mSummary[3][0] = makeFormulaCell('=SUM(Sheet1:NoSheet!A1)')

  const s1: Sheet = { id: 'td_s1', name: 'Sheet1', order: 0, row: 6, column: 4, data: m1, calcChain: [] }
  const s2: Sheet = { id: 'td_s2', name: 'Sheet2', order: 1, row: 6, column: 4, data: m2, calcChain: [] }
  const s3: Sheet = { id: 'td_s3', name: 'Sheet3', order: 2, row: 6, column: 4, data: m3, calcChain: [] }
  const sSummary: Sheet = {
    id: 'td_sum',
    name: 'Summary',
    order: 3,
    row: 8,
    column: 4,
    data: mSummary,
    calcChain: [
      { r: 0, c: 0, id: 'td_sum', func: [true, 0, '=SUM(Sheet1:Sheet3!A1)'] },
      { r: 1, c: 0, id: 'td_sum', func: [true, 0, '=AVERAGE(Sheet1:Sheet3!A1:B2)'] },
      { r: 2, c: 0, id: 'td_sum', func: [true, 0, '=SUM(Sheet3:Sheet1!A1)'] },
      { r: 3, c: 0, id: 'td_sum', func: [true, 0, '=SUM(Sheet1:NoSheet!A1)'] },
    ],
  }

  const ctx = createCoreContext(core, [s1, s2, s3, sSummary])
  assert.equal(mSummary[0][0]?.v, 60, `[${label}] SUM(Sheet1:Sheet3!A1) initial`)
  assert.equal(mSummary[1][0]?.v, (10 + 1 + 2 + 3 + 20 + 4 + 5 + 6 + 30 + 7 + 8 + 9) / 12)
  assert.equal(mSummary[2][0]?.v, 60, `[${label}] reversed SUM(Sheet3:Sheet1!A1) initial`)
  assert.equal(mSummary[3][0]?.v, '#REF!', `[${label}] missing endpoint sheet must return #REF!`)

  // Edit middle sheet Sheet2!A1: 20 -> 200
  core.setCellValue(ctx, 0, 0, m2, makeNumCell(200))
  core.execFunctionGroup(ctx, 0, 0, 200, 'td_s2', m2)
  core.groupValuesRefresh(ctx)
  assert.equal(mSummary[0][0]?.v, 240, `[${label}] middle sheet edit must update 3D SUM`)
  assert.equal(mSummary[2][0]?.v, 240, `[${label}] middle sheet edit must update reversed 3D SUM`)
  assertFullRecalcParity(core, ctx, `${label}-3D-edit-middle`)

  // Quoted sheet names with spaces: 'Sheet 1':'Sheet 3'!A1
  const q1 = makeMatrix(4, 2)
  const q2 = makeMatrix(4, 2)
  const q3 = makeMatrix(4, 2)
  const qSum = makeMatrix(4, 2)
  q1[0][0] = makeNumCell(5)
  q2[0][0] = makeNumCell(15)
  q3[0][0] = makeNumCell(25)
  qSum[0][0] = makeFormulaCell("=SUM('Sheet 1':'Sheet 3'!A1)")
  const qs1: Sheet = { id: 'qd_1', name: 'Sheet 1', order: 0, row: 4, column: 2, data: q1, calcChain: [] }
  const qs2: Sheet = { id: 'qd_2', name: 'Sheet 2', order: 1, row: 4, column: 2, data: q2, calcChain: [] }
  const qs3: Sheet = { id: 'qd_3', name: 'Sheet 3', order: 2, row: 4, column: 2, data: q3, calcChain: [] }
  const qsSum: Sheet = {
    id: 'qd_s',
    name: 'Totals',
    order: 3,
    row: 4,
    column: 2,
    data: qSum,
    calcChain: [{ r: 0, c: 0, id: 'qd_s', func: [true, 0, "=SUM('Sheet 1':'Sheet 3'!A1)"] }],
  }
  const qCtx = createCoreContext(core, [qs1, qs2, qs3, qsSum])
  assert.equal(qSum[0][0]?.v, 45, `[${label}] quoted 3D SUM initial`)
  core.setCellValue(qCtx, 0, 0, q2, makeNumCell(115))
  core.execFunctionGroup(qCtx, 0, 0, 115, 'qd_2', q2)
  core.groupValuesRefresh(qCtx)
  assert.equal(qSum[0][0]?.v, 145, `[${label}] quoted 3D SUM incremental update`)
  assertFullRecalcParity(core, qCtx, `${label}-3D-quoted`)

  // insertRowCol / deleteRowCol on middle sheet shifts and recalcs 3D formula
  const ins1 = makeMatrix(5, 2)
  const ins2 = makeMatrix(5, 2)
  const ins3 = makeMatrix(5, 2)
  const insSum = makeMatrix(5, 2)
  ins1[1][0] = makeNumCell(10)
  ins2[1][0] = makeNumCell(20)
  ins3[1][0] = makeNumCell(30)
  insSum[0][0] = makeFormulaCell('=SUM(S1:S3!A2)')
  const iS1: Sheet = { id: 'i3d_1', name: 'S1', order: 0, row: 5, column: 2, data: ins1, calcChain: [] }
  const iS2: Sheet = { id: 'i3d_2', name: 'S2', order: 1, row: 5, column: 2, data: ins2, calcChain: [] }
  const iS3: Sheet = { id: 'i3d_3', name: 'S3', order: 2, row: 5, column: 2, data: ins3, calcChain: [] }
  const iSSum: Sheet = {
    id: 'i3d_sum',
    name: 'Sum',
    order: 3,
    row: 5,
    column: 2,
    data: insSum,
    calcChain: [{ r: 0, c: 0, id: 'i3d_sum', func: [true, 0, '=SUM(S1:S3!A2)'] }],
  }
  const iCtx = createCoreContext(core, [iS1, iS2, iS3, iSSum])
  assert.equal(insSum[0][0]?.v, 60)
  core.insertRowCol(iCtx, {
    type: 'row',
    index: 0,
    count: 1,
    direction: 'lefttop',
    id: 'i3d_2',
  })
  assert.equal(insSum[0][0]?.f, '=SUM(S1:S3!A3)', `[${label}] 3D ref should shift on middle sheet insertRowCol`)
  assertFullRecalcParity(core, iCtx, `${label}-3D-insertRowCol`)

  core.deleteRowCol(iCtx, {
    type: 'row',
    start: 0,
    end: 0,
    id: 'i3d_2',
  })
  assert.equal(insSum[0][0]?.f, '=SUM(S1:S3!A2)', `[${label}] 3D ref should shift back on middle sheet deleteRowCol`)
  assert.equal(insSum[0][0]?.v, 60)
  assertFullRecalcParity(core, iCtx, `${label}-3D-deleteRowCol`)
}

function runCellTextToIndexListInvalidationSuite(core: CoreModule, label: string): void {
  const m = makeMatrix(4, 3)
  m[0][0] = makeNumCell(10)
  m[1][0] = makeNumCell(20)
  m[2][0] = makeNumCell(30)
  m[3][0] = makeNumCell(40)
  m[0][1] = makeFormulaCell('=SUM(A:A)')

  const s: Sheet = {
    id: 'cache_s1',
    name: 'CacheSheet',
    order: 0,
    row: 4,
    column: 3,
    data: m,
    calcChain: [{ r: 0, c: 1, id: 'cache_s1', func: [true, 0, '=SUM(A:A)'] }],
  }
  const ctx = createCoreContext(core, [s])
  assert.equal(m[0][1]?.v, 100)
  // Prime cellTextToIndexList cache with whole-column range A:A.
  assert.ok(Object.keys(ctx.formulaCache.cellTextToIndexList).length > 0, `[${label}] expected populated cellTextToIndexList`)

  // Insert row at bottom so =SUM(A:A) has affectedFormulas.length === 0 (formula text unchanged).
  core.insertRowCol(ctx, {
    type: 'row',
    index: 3,
    count: 1,
    direction: 'rightbottom',
    id: 'cache_s1',
  })
  // After insertRowCol, stale whole-column bounds must be cleared and a new value in row 5 must be summed.
  const updatedData = ctx.luckysheetfile[0].data!
  core.setCellValue(ctx, 4, 0, updatedData, makeNumCell(50))
  core.execFunctionGroup(ctx, 4, 0, 50, 'cache_s1', updatedData)
  core.groupValuesRefresh(ctx)
  assert.equal(updatedData[0][1]?.v, 150, `[${label}] =SUM(A:A) must include newly inserted row 5`)
  assertFullRecalcParity(core, ctx, `${label}-cache-insertRowCol`)

  // Delete row 5 (index 4) and verify cellTextToIndexList is cleared and sum returns to 100.
  core.deleteRowCol(ctx, {
    type: 'row',
    start: 4,
    end: 4,
    id: 'cache_s1',
  })
  assert.equal(ctx.luckysheetfile[0].data?.[0]?.[1]?.v, 100, `[${label}] =SUM(A:A) must shrink after deleteRowCol`)
  assertFullRecalcParity(core, ctx, `${label}-cache-deleteRowCol`)

  // Undo/Redo via updateFormulaCache with structural patch must invalidate stale cellTextToIndexList bounds.
  ctx.formulaCache.cellTextToIndexList['A:A'] = { row: [0, 999], column: [0, 0] }
  ctx.formulaCache.cellTextToIndexList['STALE_KEY'] = { row: [0, 999], column: [0, 0] }
  ctx.formulaCache.updateFormulaCache(
    ctx,
    {
      patches: [],
      inversePatches: [{ op: 'replace', path: ['luckysheetfile', 0, 'data'], value: ctx.luckysheetfile[0].data }],
    },
    'undo',
  )
  assert.equal(
    ctx.formulaCache.cellTextToIndexList['STALE_KEY'],
    undefined,
    `[${label}] updateFormulaCache must clear stale cellTextToIndexList keys on structural patch`,
  )
  assert.notEqual(
    ctx.formulaCache.cellTextToIndexList['A:A']?.row?.[1],
    999,
    `[${label}] updateFormulaCache must not retain poisoned A:A bounds`,
  )
}

function runSevenScenarioFullRecalcParitySuite(core: CoreModule, label: string): void {
  // Scenario 1: Undo/Redo cache restoration
  {
    const m = makeMatrix(4, 3)
    m[0][0] = makeNumCell(5)
    m[0][1] = makeFormulaCell('=A1*2')
    const s: Sheet = {
      id: 'sc1',
      name: 'UndoRedo',
      order: 0,
      row: 4,
      column: 3,
      data: m,
      calcChain: [{ r: 0, c: 1, id: 'sc1', func: [true, 0, '=A1*2'] }],
    }
    const ctx = createCoreContext(core, [s])
    const snapshot = structuredClone(m)
    core.updateCell(ctx, 0, 0, undefined, '25')
    assert.equal(ctx.luckysheetfile[0].data?.[0]?.[1]?.v, 50)
    ctx.luckysheetfile[0].data = snapshot
    ctx.formulaCache.updateFormulaCache(
      ctx,
      {
        patches: [],
        inversePatches: [{ op: 'replace', path: ['luckysheetfile', 0, 'data'], value: snapshot }],
      },
      'undo',
    )
    core.execFunctionGroup(ctx, 0, 0, 5, 'sc1', snapshot)
    core.groupValuesRefresh(ctx)
    assertFullRecalcParity(core, ctx, `${label}-scenario1-undo-redo`)
  }

  // Scenario 2: Sort (reorder rows and refresh formulas)
  {
    const m = makeMatrix(4, 3)
    m[0][0] = makeNumCell(30)
    m[1][0] = makeNumCell(10)
    m[2][0] = makeNumCell(20)
    m[0][1] = makeFormulaCell('=INDEX(A1:A3,1,1)')
    m[1][1] = makeFormulaCell('=SUM(A1:A3)')
    const s: Sheet = {
      id: 'sc2',
      name: 'SortSheet',
      order: 0,
      row: 4,
      column: 3,
      data: m,
      calcChain: [
        { r: 0, c: 1, id: 'sc2', func: [true, 0, '=INDEX(A1:A3,1,1)'] },
        { r: 1, c: 1, id: 'sc2', func: [true, 0, '=SUM(A1:A3)'] },
      ],
    }
    const ctx = createCoreContext(core, [s])
    // Simulate ascending sort on A1:A3 -> [10, 20, 30]
    core.setCellValue(ctx, 0, 0, m, makeNumCell(10))
    core.setCellValue(ctx, 1, 0, m, makeNumCell(20))
    core.setCellValue(ctx, 2, 0, m, makeNumCell(30))
    core.execFunctionGroup(ctx, 0, 0, 10, 'sc2', m)
    core.groupValuesRefresh(ctx)
    assert.equal(m[0][1]?.v, 10)
    assert.equal(m[1][1]?.v, 60)
    assertFullRecalcParity(core, ctx, `${label}-scenario2-sort`)
  }

  // Scenario 3: Row/col insert & delete
  {
    const m = makeMatrix(4, 3)
    m[0][0] = makeNumCell(7)
    m[1][0] = makeNumCell(8)
    m[0][1] = makeFormulaCell('=SUM(A1:A2)')
    const s: Sheet = {
      id: 'sc3',
      name: 'RowCol',
      order: 0,
      row: 4,
      column: 3,
      data: m,
      calcChain: [{ r: 0, c: 1, id: 'sc3', func: [true, 0, '=SUM(A1:A2)'] }],
    }
    const ctx = createCoreContext(core, [s])
    core.insertRowCol(ctx, { type: 'row', index: 0, count: 1, direction: 'lefttop', id: 'sc3' })
    assertFullRecalcParity(core, ctx, `${label}-scenario3-insert`)
    core.deleteRowCol(ctx, { type: 'row', start: 0, end: 0, id: 'sc3' })
    assertFullRecalcParity(core, ctx, `${label}-scenario3-delete`)
  }

  // Scenario 4: Error propagation
  {
    const m = makeMatrix(3, 3)
    m[0][0] = makeNumCell(2)
    m[0][1] = makeFormulaCell('=10/A1')
    m[0][2] = makeFormulaCell('=B1+5')
    const s: Sheet = {
      id: 'sc4',
      name: 'Errors',
      order: 0,
      row: 3,
      column: 3,
      data: m,
      calcChain: [
        { r: 0, c: 1, id: 'sc4', func: [true, 0, '=10/A1'] },
        { r: 0, c: 2, id: 'sc4', func: [true, 0, '=B1+5'] },
      ],
    }
    const ctx = createCoreContext(core, [s])
    core.updateCell(ctx, 0, 0, undefined, '0')
    assert.equal(m[0][1]?.v, '#DIV/0!')
    assert.equal(m[0][2]?.v, '#DIV/0!')
    assertFullRecalcParity(core, ctx, `${label}-scenario4-error-prop`)
  }

  // Scenario 5: Cycles (create and break via updateCell)
  {
    const m = makeMatrix(3, 3)
    m[0][0] = makeFormulaCell('=B1+1')
    m[0][1] = makeNumCell(10)
    const s: Sheet = {
      id: 'sc5',
      name: 'Cycles',
      order: 0,
      row: 3,
      column: 3,
      data: m,
      calcChain: [{ r: 0, c: 0, id: 'sc5', func: [true, 0, '=B1+1'] }],
    }
    const ctx = createCoreContext(core, [s])
    core.updateCell(ctx, 0, 1, undefined, '=A1+1')
    assert.equal(m[0][0]?.v, '#REF!')
    assert.equal(m[0][1]?.v, '#REF!')
    core.updateCell(ctx, 0, 1, undefined, '20')
    assert.equal(m[0][0]?.v, 21)
    assert.equal(m[0][1]?.v, 20)
    assertFullRecalcParity(core, ctx, `${label}-scenario5-cycle-break`)
  }

  // Scenario 6: 3D references
  {
    const a = makeMatrix(3, 2)
    const b = makeMatrix(3, 2)
    const c = makeMatrix(3, 2)
    a[0][0] = makeNumCell(1)
    b[0][0] = makeNumCell(2)
    c[0][0] = makeNumCell(3)
    c[0][1] = makeFormulaCell('=SUM(P1:P3!A1)')
    const sA: Sheet = { id: 'p1', name: 'P1', order: 0, row: 3, column: 2, data: a, calcChain: [] }
    const sB: Sheet = { id: 'p2', name: 'P2', order: 1, row: 3, column: 2, data: b, calcChain: [] }
    const sC: Sheet = {
      id: 'p3',
      name: 'P3',
      order: 2,
      row: 3,
      column: 2,
      data: c,
      calcChain: [{ r: 0, c: 1, id: 'p3', func: [true, 0, '=SUM(P1:P3!A1)'] }],
    }
    const ctx = createCoreContext(core, [sA, sB, sC])
    core.setCellValue(ctx, 0, 0, b, makeNumCell(12))
    core.execFunctionGroup(ctx, 0, 0, 12, 'p2', b)
    core.groupValuesRefresh(ctx)
    assert.equal(c[0][1]?.v, 16)
    assertFullRecalcParity(core, ctx, `${label}-scenario6-3d`)
  }

  // Scenario 7: Defined names
  {
    const m = makeMatrix(4, 3)
    m[0][0] = makeNumCell(10)
    m[1][0] = makeNumCell(20)
    m[0][1] = makeFormulaCell('=SUM(SalesData)')
    const s: Sheet = {
      id: 'sc7',
      name: 'Names',
      order: 0,
      row: 4,
      column: 3,
      data: m,
      calcChain: [{ r: 0, c: 1, id: 'sc7', func: [true, 0, '=SUM(SalesData)'] }],
    }
    const ctx = core.defaultContext({} as Parameters<CoreModule['defaultContext']>[0])
    core.ensureSheetIndex([s], () => 'sc7')
    ctx.luckysheetfile = [s]
    ctx.currentSheetId = 'sc7'
    ;(ctx as Context & { definedNames?: Array<{ name: string; formula: string }> }).definedNames = [
      { name: 'SalesData', formula: 'Names!$A$1:$A$2' },
    ]
    const initVal = core.execfunction(ctx, '=SUM(SalesData)', 0, 1, 'sc7', undefined, false, true)[1]
    m[0][1] = makeFormulaCell('=SUM(SalesData)', initVal)
    s.calcChain![0].func = [true, initVal, '=SUM(SalesData)']
    core.setFormulaCellInfoMap(ctx, s.calcChain!, m)
    core.updateCell(ctx, 1, 0, undefined, '50')
    assert.equal(m[0][1]?.v, 60)
    assertFullRecalcParity(core, ctx, `${label}-scenario7-defined-names`)
  }
}

function runRowColChangeClassificationSuite(core: CoreModule, label: string): void {
  // 1. Pure-shift formulas: insert/delete row 0 shifts text & dep cache without changing values,
  //    and subsequent upstream edits recalc accurately via shifted dependency graph.
  {
    const m = makeMatrix(20, 6)
    for (let r = 4; r < 14; r += 1) {
      m[r][0] = makeNumCell(r + 1)
      m[r][1] = makeNumCell(2)
      m[r][2] = makeNumCell(3)
      m[r][3] = makeNumCell(4)
    }
    m[4][4] = makeFormulaCell('=SUM(A5:D14)')
    m[4][5] = makeFormulaCell('=A5+B5')
    const s: Sheet = {
      id: 'ps_s1',
      name: 'PureShift',
      order: 0,
      row: 20,
      column: 6,
      data: m,
      calcChain: [
        { r: 4, c: 4, id: 'ps_s1', func: [true, 0, '=SUM(A5:D14)'] },
        { r: 4, c: 5, id: 'ps_s1', func: [true, 0, '=A5+B5'] },
      ],
    }
    const ctx = createCoreContext(core, [s])
    const expectedSum = m[4][4]?.v
    const expectedAdd = m[4][5]?.v
    assert.equal(expectedAdd, 7, `[${label}] pure-shift initial A5+B5`)

    core.insertRowCol(ctx, { type: 'row', index: 0, count: 1, direction: 'lefttop', id: 'ps_s1' })
    const afterIns = ctx.luckysheetfile[0].data!
    assert.equal(afterIns[5][4]?.f, '=SUM(A6:D15)', `[${label}] pure-shift SUM formula text after insert`)
    assert.equal(afterIns[5][5]?.f, '=A6+B6', `[${label}] pure-shift add formula text after insert`)
    assert.equal(afterIns[5][4]?.v, expectedSum, `[${label}] pure-shift SUM value preserved after insert`)
    assert.equal(afterIns[5][5]?.v, expectedAdd, `[${label}] pure-shift add value preserved after insert`)
    assert.ok(ctx.formulaCache.formulaCellInfoMap && 'r5c4ips_s1' in ctx.formulaCache.formulaCellInfoMap, `[${label}] formulaCellInfoMap shifted in-place`)

    core.setCellValue(ctx, 5, 0, afterIns, makeNumCell(105))
    core.execFunctionGroup(ctx, 5, 0, 105, 'ps_s1', afterIns)
    core.groupValuesRefresh(ctx)
    assert.equal(afterIns[5][4]?.v, Number(expectedSum) + 100, `[${label}] upstream edit after pure-shift insert recalculates SUM`)
    assert.equal(afterIns[5][5]?.v, 107, `[${label}] upstream edit after pure-shift insert recalculates A6+B6`)
    assertFullRecalcParity(core, ctx, `${label}-pure-shift-insert-edit`)

    core.deleteRowCol(ctx, { type: 'row', start: 0, end: 0, id: 'ps_s1' })
    const afterDel = ctx.luckysheetfile[0].data!
    assert.equal(afterDel[4][4]?.f, '=SUM(A5:D14)', `[${label}] pure-shift SUM text restored after delete`)
    assert.equal(afterDel[4][5]?.f, '=A5+B5', `[${label}] pure-shift add text restored after delete`)
    assert.equal(afterDel[4][4]?.v, Number(expectedSum) + 100, `[${label}] pure-shift SUM value preserved after delete`)
    assert.equal(afterDel[4][5]?.v, 107, `[${label}] pure-shift add value preserved after delete`)
    assert.ok(ctx.formulaCache.formulaCellInfoMap && 'r4c4ips_s1' in ctx.formulaCache.formulaCellInfoMap, `[${label}] formulaCellInfoMap shifted back on delete`)

    core.setCellValue(ctx, 4, 0, afterDel, makeNumCell(5))
    core.execFunctionGroup(ctx, 4, 0, 5, 'ps_s1', afterDel)
    core.groupValuesRefresh(ctx)
    assert.equal(afterDel[4][4]?.v, expectedSum, `[${label}] upstream edit after pure-shift delete recalculates SUM`)
    assert.equal(afterDel[4][5]?.v, expectedAdd, `[${label}] upstream edit after pure-shift delete recalculates A5+B5`)
    assertFullRecalcParity(core, ctx, `${label}-pure-shift-delete-edit`)
  }

  // 2. Position-sensitive functions: ROW(), COLUMN(), ROW(A5), COLUMN(C1), ROWS(A1:A5), CELL("row", A5)
  {
    const m = makeMatrix(12, 8)
    for (let r = 0; r < 6; r += 1) {
      m[r][0] = makeNumCell(r + 1)
    }
    m[0][1] = makeFormulaCell('=ROW(A5)')
    m[0][2] = makeFormulaCell('=COLUMN(F1)')
    m[0][3] = makeFormulaCell('=ROWS(A1:A5)')
    m[0][4] = makeFormulaCell('=CELL("row", A5)')
    m[3][1] = makeFormulaCell('=ROW()')
    m[3][2] = makeFormulaCell('=COLUMN()')
    const s: Sheet = {
      id: 'pos_s1',
      name: 'PosSheet',
      order: 0,
      row: 12,
      column: 8,
      data: m,
      calcChain: [
        { r: 0, c: 1, id: 'pos_s1', func: [true, 0, '=ROW(A5)'] },
        { r: 0, c: 2, id: 'pos_s1', func: [true, 0, '=COLUMN(F1)'] },
        { r: 0, c: 3, id: 'pos_s1', func: [true, 0, '=ROWS(A1:A5)'] },
        { r: 0, c: 4, id: 'pos_s1', func: [true, 0, '=CELL("row", A5)'] },
        { r: 3, c: 1, id: 'pos_s1', func: [true, 0, '=ROW()'] },
        { r: 3, c: 2, id: 'pos_s1', func: [true, 0, '=COLUMN()'] },
      ],
    }
    const ctx = createCoreContext(core, [s])
    assert.equal(m[0][3]?.v, 5, `[${label}] initial ROWS(A1:A5) should be 5`)

    // Poison cached values with a sentinel to prove insertRowCol actually recalculates every affected position-sensitive formula.
    for (const [r, c] of [[0, 1], [0, 3], [0, 4], [3, 1], [3, 2]]) {
      m[r][c]!.v = '__STALE_SENTINEL__'
    }

    // Insert row at row 2 (index=2): row 0 formulas do NOT move, but A5 -> A6 and A1:A5 -> A1:A6; row 3 moves to row 4.
    core.insertRowCol(ctx, { type: 'row', index: 2, count: 1, direction: 'lefttop', id: 'pos_s1' })
    const d1 = ctx.luckysheetfile[0].data!
    assert.equal(d1[0][1]?.f, '=ROW(A6)')
    assert.notEqual(d1[0][1]?.v, '__STALE_SENTINEL__', `[${label}] ROW(A5) -> ROW(A6) must recalc even when formula cell did not move`)
    assert.equal(d1[0][3]?.f, '=ROWS(A1:A6)')
    assert.equal(d1[0][3]?.v, 6, `[${label}] ROWS(A1:A5) -> ROWS(A1:A6) must recalc to 6`)
    assert.equal(d1[0][4]?.f, '=CELL("row",A6)')
    assert.notEqual(d1[0][4]?.v, '__STALE_SENTINEL__', `[${label}] CELL("row", A5) -> CELL("row", A6) must recalc`)
    assert.notEqual(d1[4][1]?.v, '__STALE_SENTINEL__', `[${label}] ROW() must recalc when formula cell shifts down`)
    assert.notEqual(d1[4][2]?.v, '__STALE_SENTINEL__', `[${label}] COLUMN() must recalc when formula cell shifts down`)
    assertFullRecalcParity(core, ctx, `${label}-pos-insert-row`)

    // Insert column at col 1 (index=1): F1 -> G1, COLUMN() shifts right.
    d1[0][2]!.v = '__STALE_SENTINEL__'
    d1[4][2]!.v = '__STALE_SENTINEL__'
    core.insertRowCol(ctx, { type: 'column', index: 1, count: 1, direction: 'lefttop', id: 'pos_s1' })
    const d2 = ctx.luckysheetfile[0].data!
    assert.equal(d2[0][3]?.f, '=COLUMN(G1)')
    assert.notEqual(d2[0][3]?.v, '__STALE_SENTINEL__', `[${label}] COLUMN(F1) -> COLUMN(G1) must recalc`)
    assert.notEqual(d2[4][3]?.v, '__STALE_SENTINEL__', `[${label}] COLUMN() must recalc when formula cell shifts right`)
    assertFullRecalcParity(core, ctx, `${label}-pos-insert-col`)
  }

  // 3. Dynamic / whole-row-col functions: OFFSET, INDIRECT, INDEX, SUM(A:D), SUM(1:3)
  {
    const m = makeMatrix(12, 8)
    for (let r = 0; r < 10; r += 1) {
      m[r][0] = makeNumCell((r + 1) * 10)
    }
    m[0][4] = makeFormulaCell('=OFFSET(A1,2,0)')
    m[1][4] = makeFormulaCell('=INDIRECT("A5")')
    m[2][4] = makeFormulaCell('=INDEX(A1:A10,3)')
    m[3][4] = makeFormulaCell('=SUM(A:D)')
    m[4][4] = makeFormulaCell('=SUM(1:3)')
    const s: Sheet = {
      id: 'dyn_s1',
      name: 'DynSheet',
      order: 0,
      row: 12,
      column: 8,
      data: m,
      calcChain: [
        { r: 0, c: 4, id: 'dyn_s1', func: [true, 0, '=OFFSET(A1,2,0)'] },
        { r: 1, c: 4, id: 'dyn_s1', func: [true, 0, '=INDIRECT("A5")'] },
        { r: 2, c: 4, id: 'dyn_s1', func: [true, 0, '=INDEX(A1:A10,3)'] },
        { r: 3, c: 4, id: 'dyn_s1', func: [true, 0, '=SUM(A:D)'] },
        { r: 4, c: 4, id: 'dyn_s1', func: [true, 0, '=SUM(1:3)'] },
      ],
    }
    const ctx = createCoreContext(core, [s])
    assert.equal(m[2][4]?.v, 30)
    assert.equal(m[3][4]?.v, 550)
    m[0][4]!.v = '__STALE_SENTINEL__'
    m[1][4]!.v = '__STALE_SENTINEL__'

    core.insertRowCol(ctx, { type: 'row', index: 0, count: 1, direction: 'lefttop', id: 'dyn_s1' })
    const dIns = ctx.luckysheetfile[0].data!
    assert.notEqual(dIns[1][4]?.v, '__STALE_SENTINEL__', `[${label}] OFFSET must recalc after top row insert`)
    assert.notEqual(dIns[2][4]?.v, '__STALE_SENTINEL__', `[${label}] INDIRECT("A5") must recalc after top row insert`)
    assertFullRecalcParity(core, ctx, `${label}-dyn-insert-row`)

    dIns[1][4]!.v = '__STALE_SENTINEL__'
    dIns[2][4]!.v = '__STALE_SENTINEL__'
    core.deleteRowCol(ctx, { type: 'row', start: 0, end: 0, id: 'dyn_s1' })
    const dDel = ctx.luckysheetfile[0].data!
    assert.notEqual(dDel[0][4]?.v, '__STALE_SENTINEL__', `[${label}] OFFSET must recalc after top row delete`)
    assert.notEqual(dDel[1][4]?.v, '__STALE_SENTINEL__', `[${label}] INDIRECT("A5") must recalc after top row delete`)
    assertFullRecalcParity(core, ctx, `${label}-dyn-delete-row`)
  }

  // 4. Cross-boundary expansion, partial deletion contraction, full deletion #REF! & downstream propagation
  {
    const m = makeMatrix(8, 5)
    m[0][0] = makeNumCell(10)
    m[1][0] = makeNumCell(20)
    m[2][0] = makeNumCell(30)
    m[3][0] = makeNumCell(40)
    m[0][1] = makeFormulaCell('=SUM(A1:A4)')
    m[0][2] = makeFormulaCell('=COUNTBLANK(A1:A4)')
    m[0][3] = makeFormulaCell('=B1*2+C1')
    m[1][1] = makeFormulaCell('=SUM(A2:A3)')
    m[1][2] = makeFormulaCell('=B2+1')
    const s: Sheet = {
      id: 'bnd_s1',
      name: 'BoundarySheet',
      order: 0,
      row: 8,
      column: 5,
      data: m,
      calcChain: [
        { r: 0, c: 1, id: 'bnd_s1', func: [true, 0, '=SUM(A1:A4)'] },
        { r: 0, c: 2, id: 'bnd_s1', func: [true, 0, '=COUNTBLANK(A1:A4)'] },
        { r: 0, c: 3, id: 'bnd_s1', func: [true, 0, '=B1*2+C1'] },
        { r: 1, c: 1, id: 'bnd_s1', func: [true, 0, '=SUM(A2:A3)'] },
        { r: 1, c: 2, id: 'bnd_s1', func: [true, 0, '=B2+1'] },
      ],
    }
    const ctx = createCoreContext(core, [s])
    assert.equal(m[0][1]?.v, 100)
    assert.equal(m[0][2]?.v, 0)
    assert.equal(m[0][3]?.v, 200)

    // Cross-boundary insert at row 2 (index=2, lefttop): A1:A4 expands to A1:A5 with a blank row.
    core.insertRowCol(ctx, { type: 'row', index: 2, count: 1, direction: 'lefttop', id: 'bnd_s1' })
    const dExp = ctx.luckysheetfile[0].data!
    assert.equal(dExp[0][1]?.f, '=SUM(A1:A5)')
    assert.equal(dExp[0][2]?.f, '=COUNTBLANK(A1:A5)')
    assert.equal(dExp[0][2]?.v, 1, `[${label}] COUNTBLANK must increase to 1 on cross-boundary insert`)
    assert.equal(dExp[0][3]?.v, 201, `[${label}] downstream formula must receive updated COUNTBLANK`)
    assertFullRecalcParity(core, ctx, `${label}-boundary-expand`)

    // Partial deletion: delete row 2 (the blank row) -> A1:A5 contracts back to A1:A4.
    core.deleteRowCol(ctx, { type: 'row', start: 2, end: 2, id: 'bnd_s1' })
    const dCon = ctx.luckysheetfile[0].data!
    assert.equal(dCon[0][1]?.f, '=SUM(A1:A4)')
    assert.equal(dCon[0][2]?.v, 0, `[${label}] COUNTBLANK must contract back to 0`)
    assert.equal(dCon[0][3]?.v, 200, `[${label}] downstream formula must contract back to 200`)
    assertFullRecalcParity(core, ctx, `${label}-boundary-contract`)

    // Partial deletion of non-blank row 3 (index=3, value 40) -> A1:A3 sum = 60.
    core.deleteRowCol(ctx, { type: 'row', start: 3, end: 3, id: 'bnd_s1' })
    const dPart = ctx.luckysheetfile[0].data!
    assert.equal(dPart[0][1]?.f, '=SUM(A1:A3)')
    assert.equal(dPart[0][1]?.v, 60, `[${label}] partial delete must recalc SUM to 60`)
    assert.equal(dPart[0][3]?.v, 120, `[${label}] downstream must recalc to 120`)
    assertFullRecalcParity(core, ctx, `${label}-boundary-partial-del`)

    // Full deletion of A2:A3 (rows 1..2): B1=SUM(A1) remains 10; delete B2's referenced rows by referencing A2:A3 from row 0.
    core.updateCell(ctx, 0, 1, undefined, '=SUM(A2:A3)')
    assert.equal(ctx.luckysheetfile[0].data?.[0]?.[1]?.v, 50)
    core.deleteRowCol(ctx, { type: 'row', start: 1, end: 2, id: 'bnd_s1' })
    const dRef = ctx.luckysheetfile[0].data!
    assert.equal(dRef[0][1]?.v, '#REF!', `[${label}] full deletion of referenced range must produce #REF!`)
    assert.equal(dRef[0][3]?.v, '#REF!', `[${label}] #REF! must propagate to downstream dependent`)
    assertFullRecalcParity(core, ctx, `${label}-boundary-full-del-ref`)
  }

  // 5. 3D reference, defined names, circular reference, and simulated undo/redo after row/col shifts
  {
    const s1m = makeMatrix(12, 3)
    const s2m = makeMatrix(12, 3)
    const s3m = makeMatrix(12, 3)
    const sumM = makeMatrix(12, 4)
    for (let r = 4; r < 10; r += 1) {
      s1m[r][0] = makeNumCell(1)
      s2m[r][0] = makeNumCell(2)
      s3m[r][0] = makeNumCell(3)
    }
    sumM[0][0] = makeFormulaCell('=SUM(S3D1:S3D3!A5:A10)')
    sumM[1][0] = makeFormulaCell('=SUM(NamedBlock)')
    sumM[2][0] = makeFormulaCell('=B3+1')
    sumM[2][1] = makeFormulaCell('=A3+1')

    const s1: Sheet = { id: 'tdc1', name: 'S3D1', order: 0, row: 12, column: 3, data: s1m, calcChain: [] }
    const s2: Sheet = { id: 'tdc2', name: 'S3D2', order: 1, row: 12, column: 3, data: s2m, calcChain: [] }
    const s3: Sheet = { id: 'tdc3', name: 'S3D3', order: 2, row: 12, column: 3, data: s3m, calcChain: [] }
    const sSum: Sheet = {
      id: 'tdcs',
      name: 'Summary3D',
      order: 3,
      row: 12,
      column: 4,
      data: sumM,
      calcChain: [
        { r: 0, c: 0, id: 'tdcs', func: [true, 0, '=SUM(S3D1:S3D3!A5:A10)'] },
        { r: 1, c: 0, id: 'tdcs', func: [true, 0, '=SUM(NamedBlock)'] },
        { r: 2, c: 0, id: 'tdcs', func: [true, 0, '=B3+1'] },
        { r: 2, c: 1, id: 'tdcs', func: [true, 0, '=A3+1'] },
      ],
    }
    const ctx = core.defaultContext({} as Parameters<CoreModule['defaultContext']>[0])
    const sheets = [s1, s2, s3, sSum]
    core.ensureSheetIndex(sheets, () => 'tdcs')
    ctx.luckysheetfile = sheets
    ctx.currentSheetId = 'tdcs'
    ;(ctx as Context & { definedNames?: Array<{ name: string; formula: string }> }).definedNames = [
      { name: 'NamedBlock', formula: 'S3D1!$A$5:$A$10' },
    ]
    for (const sh of sheets) {
      for (const cc of sh.calcChain ?? []) {
        const res = core.execfunction(ctx, sh.data![cc.r][cc.c]!.f!, cc.r, cc.c, sh.id, undefined, false, true)
        sh.data![cc.r][cc.c]!.v = res[1]
        sh.data![cc.r][cc.c]!.m = String(res[1])
        cc.func = [true, res[1], sh.data![cc.r][cc.c]!.f!]
      }
    }
    core.setFormulaCellInfoMap(ctx, sSum.calcChain!, sumM)
    core.execFunctionGroup(ctx, 2, 0, undefined, 'tdcs', sumM, true)
    core.groupValuesRefresh(ctx)
    assert.equal(sumM[0][0]?.v, 36, `[${label}] initial 3D SUM(S3D1:S3D3!A5:A10)`)
    assert.equal(sumM[1][0]?.v, 6, `[${label}] initial defined name SUM(NamedBlock)`)

    // Snapshot before insert for simulated undo/redo
    const snapFiles = structuredClone(ctx.luckysheetfile)
    const snapNames = structuredClone((ctx as Context & { definedNames?: Array<{ name: string; formula: string }> }).definedNames)

    // Insert row 0 on S3D1: 3D formula shifts to A6:A11 (S3D2/S3D3 did not shift -> semantic recalc!),
    // NamedBlock shifts to S3D1!$A$6:$A$11 -> still sums to 6.
    core.insertRowCol(ctx, { type: 'row', index: 0, count: 1, direction: 'lefttop', id: 'tdc1' })
    assert.equal(sumM[0][0]?.f, '=SUM(S3D1:S3D3!A6:A11)')
    assert.equal(sumM[0][0]?.v, 31, `[${label}] 3D SUM must recalc semantically when only S3D1 shifts`)
    assert.equal(sumM[1][0]?.v, 6, `[${label}] defined name must remain 6 after S3D1 insert`)
    assertFullRecalcParity(core, ctx, `${label}-3d-defined-insert`)

    // Shift circular formulas on Summary3D via top row insert
    core.insertRowCol(ctx, { type: 'row', index: 0, count: 1, direction: 'lefttop', id: 'tdcs' })
    assert.equal(ctx.luckysheetfile[3].data?.[3]?.[0]?.f, '=B4+1')
    assert.equal(ctx.luckysheetfile[3].data?.[3]?.[1]?.f, '=A4+1')
    assertFullRecalcParity(core, ctx, `${label}-circular-shift-insert`)

    // Simulate undo (restore snapshot & clear formulaCellInfoMap as React handleUndo does)
    ctx.luckysheetfile = structuredClone(snapFiles)
    ;(ctx as Context & { definedNames?: Array<{ name: string; formula: string }> }).definedNames = structuredClone(snapNames)
    ctx.formulaCache.formulaCellInfoMap = null
    ;(ctx.formulaCache as unknown as { reverseDepIndex?: unknown }).reverseDepIndex = null
    ctx.formulaCache.cellTextToIndexList = {}
    assert.equal(ctx.luckysheetfile[3].data?.[0]?.[0]?.f, '=SUM(S3D1:S3D3!A5:A10)')
    assert.equal(ctx.luckysheetfile[3].data?.[0]?.[0]?.v, 36)
    assertFullRecalcParity(core, ctx, `${label}-undo-restore`)
  }
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
