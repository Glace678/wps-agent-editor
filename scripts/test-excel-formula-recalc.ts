import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import ExcelJS from 'exceljs'
import {
  defaultContext,
  ensureSheetIndex,
  execFunctionGroup,
  getSheetIndex,
  groupValuesRefresh,
  setCellValue,
  setFormulaCellInfoMap,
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

  console.log('test-excel-formula-recalc passed')
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
