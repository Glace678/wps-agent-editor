import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import ExcelJS from 'exceljs'
import JSZip from 'jszip'
import { applyPatches, enablePatches, produce, produceWithPatches } from 'immer'
import {
  api,
  defaultContext,
  deleteSheet,
  editSheetName,
  ensureSheetIndex,
  execFunctionGroup,
  execfunction,
  filterPatch,
  getDropdownList,
  getSheetIndex,
  getcellrange,
  goToLink,
  groupValuesRefresh,
  rewriteFormulaSheetNames,
  setCellValue,
  setFormulaCellInfoMap,
  validateCellData,
  type Cell,
  type CellMatrix,
  type Context,
  type Sheet,
} from '@fortune-sheet/core'
import {
  sheetsToXlsxBuffer,
  xlsxBufferToSheetsWithMetadata,
  type CseArrayFormulaMeta,
} from '../src/lightweight-office/utils/xlsx-convert'
import { asArrayBuffer } from '../src/lightweight-office/utils/xlsx-coordinates'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

function makeCell(v: number | string, f?: string): Cell {
  if (typeof v === 'number') {
    return {
      v,
      m: String(v),
      ct: { fa: 'General', t: 'n' },
      ...(f ? { f } : {}),
    }
  }
  return {
    v,
    m: v,
    ct: { fa: 'General', t: 'g' },
    ...(f ? { f } : {}),
  }
}

function hydrateSheetMatrix(sheet: Sheet, rows = 20, cols = 10): CellMatrix {
  const matrix: CellMatrix = Array.from({ length: rows }, () =>
    Array.from({ length: cols }, () => null),
  )
  for (const item of sheet.celldata ?? []) {
    if (item.r >= 0 && item.r < rows && item.c >= 0 && item.c < cols) {
      matrix[item.r][item.c] = item.v ?? null
    }
  }
  sheet.data = matrix
  delete sheet.celldata
  return matrix
}

function mountWorkbook(sheets: Sheet[]): Context {
  const ctx = defaultContext({} as Parameters<typeof defaultContext>[0])
  const cloned: Sheet[] = structuredClone(sheets)
  ensureSheetIndex(cloned, () => `sheet_${Math.random().toString(36).slice(2)}`)
  ctx.luckysheetfile = cloned
  ctx.currentSheetId = cloned[0].id!
  ctx.allowEdit = true

  for (const sheet of cloned) {
    hydrateSheetMatrix(sheet)
  }
  for (const sheet of cloned) {
    if (sheet.calcChain?.length) {
      setFormulaCellInfoMap(ctx, sheet.calcChain, sheet.data)
    }
  }
  return ctx
}

function createWorkbookFixture(): Sheet[] {
  return [
    {
      id: 'sheet-summary',
      name: 'Summary',
      order: 0,
      celldata: [
        { r: 0, c: 0, v: makeCell(30, '=Data!A1+Data!A2') },
        { r: 1, c: 0, v: makeCell(30, '=SUM(Data!A1:A2)') },
        { r: 2, c: 0, v: makeCell(100, "='My Data'!A1") },
        { r: 3, c: 0, v: makeCell(60, '=A1*2') },
        { r: 4, c: 0, v: makeCell('Data!A1', '="Data!A1"') },
        { r: 5, c: 0, v: makeCell('Say "Data!A1"', '="Say ""Data!A1"""') },
        { r: 6, c: 0, v: makeCell(999, '=Data2!A1') },
        { r: 7, c: 0, v: makeCell(10, '=data!A1') },
        { r: 8, c: 0, v: makeCell(42, '=表2!A1') },
      ],
      calcChain: [
        { r: 0, c: 0, id: 'sheet-summary', func: [true, 30, '=Data!A1+Data!A2'] },
        { r: 1, c: 0, id: 'sheet-summary', func: [true, 30, '=SUM(Data!A1:A2)'] },
        { r: 2, c: 0, id: 'sheet-summary', func: [true, 100, "='My Data'!A1"] },
        { r: 3, c: 0, id: 'sheet-summary', func: [true, 60, '=A1*2'] },
        { r: 4, c: 0, id: 'sheet-summary', func: [true, 'Data!A1', '="Data!A1"'] },
        { r: 5, c: 0, id: 'sheet-summary', func: [true, 'Say "Data!A1"', '="Say ""Data!A1"""'] },
        { r: 6, c: 0, id: 'sheet-summary', func: [true, 999, '=Data2!A1'] },
        { r: 7, c: 0, id: 'sheet-summary', func: [true, 10, '=data!A1'] },
        { r: 8, c: 0, id: 'sheet-summary', func: [true, 42, '=表2!A1'] },
      ],
    },
    {
      id: 'sheet-data',
      name: 'Data',
      order: 1,
      celldata: [
        { r: 0, c: 0, v: makeCell(10) },
        { r: 1, c: 0, v: makeCell(20) },
      ],
    },
    {
      id: 'sheet-my-data',
      name: 'My Data',
      order: 2,
      celldata: [{ r: 0, c: 0, v: makeCell(100) }],
    },
    {
      id: 'sheet-data2',
      name: 'Data2',
      order: 3,
      celldata: [{ r: 0, c: 0, v: makeCell(999) }],
    },
    {
      id: 'sheet-cjk',
      name: '表2',
      order: 4,
      celldata: [{ r: 0, c: 0, v: makeCell(42) }],
    },
  ]
}

function makeEditable(oldText: string, nextText: string): HTMLSpanElement {
  return {
    innerText: nextText,
    dataset: { oldText },
  } as unknown as HTMLSpanElement
}

function evalFormula(ctx: Context, formula: string, sheetId: string): unknown {
  const [, result] = execfunction(
    ctx,
    formula,
    undefined as unknown as number,
    undefined as unknown as number,
    sheetId,
  )
  return result
}

function editCellAndRecalc(
  ctx: Context,
  sheetId: string,
  r: number,
  c: number,
  nextValue: number,
): void {
  const idx = getSheetIndex(ctx, sheetId)!
  const data = ctx.luckysheetfile[idx].data!
  setCellValue(ctx, r, c, data, nextValue)
  execFunctionGroup(ctx, r, c, nextValue, sheetId, data)
  groupValuesRefresh(ctx)
}

function assertSummaryAfterPrimaryRenames(ctx: Context): void {
  const summary = ctx.luckysheetfile[0]
  const data = summary.data!

  // Rewritten formulas & preserved numeric values
  assert.equal(data[0][0]?.f, "='Sales Q1'!A1+'Sales Q1'!A2")
  assert.equal(data[0][0]?.v, 30)
  assert.equal(evalFormula(ctx, data[0][0]!.f!, summary.id!), 30)

  assert.equal(data[1][0]?.f, "=SUM('Sales Q1'!A1:A2)")
  assert.equal(data[1][0]?.v, 30)
  assert.equal(evalFormula(ctx, data[1][0]!.f!, summary.id!), 30)

  assert.equal(data[2][0]?.f, "='O''Brien'!A1")
  assert.equal(data[2][0]?.v, 100)
  assert.equal(evalFormula(ctx, data[2][0]!.f!, summary.id!), 100)

  // Downstream dependent cell remains valid
  assert.equal(data[3][0]?.f, '=A1*2')
  assert.equal(data[3][0]?.v, 60)

  // Guardrails: double-quoted string literals and substring sheet names untouched
  assert.equal(data[4][0]?.f, '="Data!A1"')
  assert.equal(data[5][0]?.f, '="Say ""Data!A1"""')
  assert.equal(data[6][0]?.f, '=Data2!A1')
  assert.equal(data[6][0]?.v, 999)
  assert.equal(evalFormula(ctx, data[6][0]!.f!, summary.id!), 999)

  // Case-insensitive reference rewritten
  assert.equal(data[7][0]?.f, "='Sales Q1'!A1")
  assert.equal(data[7][0]?.v, 10)

  // calcChain synced
  const findCalc = (r: number, c: number) =>
    summary.calcChain?.find((entry) => entry.r === r && entry.c === c)
  assert.equal(findCalc(0, 0)?.func?.[2], "='Sales Q1'!A1+'Sales Q1'!A2")
  assert.equal(findCalc(0, 0)?.func?.[1], 30)
  assert.equal(findCalc(1, 0)?.func?.[2], "=SUM('Sales Q1'!A1:A2)")
  assert.equal(findCalc(1, 0)?.func?.[1], 30)
  assert.equal(findCalc(2, 0)?.func?.[2], "='O''Brien'!A1")
  assert.equal(findCalc(2, 0)?.func?.[1], 100)
  assert.equal(findCalc(4, 0)?.func?.[2], '="Data!A1"')
  assert.equal(findCalc(6, 0)?.func?.[2], '=Data2!A1')
  assert.equal(findCalc(7, 0)?.func?.[2], "='Sales Q1'!A1")

  // formulaCache rebuilt with updated dependencies
  const infoMap = ctx.formulaCache.formulaCellInfoMap ?? {}
  const a1Info = infoMap[`r0c0i${summary.id}`]
  assert.ok(a1Info, 'Summary!A1 must remain registered in formulaCellInfoMap')
  assert.equal(a1Info.calc_funcStr, "='Sales Q1'!A1+'Sales Q1'!A2")
  assert.ok(
    a1Info.formulaDependency.some((dep) => dep.sheetId === 'sheet-data'),
    'Summary!A1 dependency must still point to sheet-data after rename',
  )

  // Subsequent edit on renamed sheet triggers live recalculation without #REF!
  editCellAndRecalc(ctx, 'sheet-data', 0, 0, 50)
  assert.equal(data[0][0]?.v, 70)
  assert.equal(data[1][0]?.v, 70)
  assert.equal(data[3][0]?.v, 140)
  assert.equal(data[7][0]?.v, 50)
}

async function runProbeP5ThreeDSheetRefs(): Promise<void> {
  // P5a: Opening and renaming a workbook with =SUM(Sheet1:Sheet3!A1) must not crash in getcellrange.
  const sheet1To3Fixture: Sheet[] = [
    {
      id: 'sheet-summary-3d',
      name: 'Summary',
      order: 0,
      celldata: [{ r: 0, c: 0, v: makeCell(60, '=SUM(Sheet1:Sheet3!A1)') }],
      calcChain: [{ r: 0, c: 0, id: 'sheet-summary-3d', func: [true, 60, '=SUM(Sheet1:Sheet3!A1)'] }],
    },
    { id: 'sheet-1', name: 'Sheet1', order: 1, celldata: [{ r: 0, c: 0, v: makeCell(10) }] },
    { id: 'sheet-2', name: 'Sheet2', order: 2, celldata: [{ r: 0, c: 0, v: makeCell(20) }] },
    { id: 'sheet-3', name: 'Sheet3', order: 3, celldata: [{ r: 0, c: 0, v: makeCell(30) }] },
  ]
  const ctx3d = mountWorkbook(sheet1To3Fixture)

  assert.deepEqual(getcellrange(ctx3d, 'Sheet1:Sheet3!A1'), {
    row: [0, 0],
    column: [0, 0],
    sheetId: 'sheet-1',
  })
  assert.equal(getcellrange(ctx3d, "'Sheet 1:Sheet 3'!A1"), null)
  assert.equal(getcellrange(ctx3d, "'Sheet 1':'Sheet 3'!A1"), null)
  assert.equal(getcellrange(ctx3d, 'Alpha:Gamma!A1:B2'), null)

  ctx3d.currentSheetId = 'sheet-1'
  editSheetName(ctx3d, makeEditable('Sheet1', 'Sheet 1'))
  assert.equal(ctx3d.luckysheetfile[0].data![0][0]?.f, "=SUM('Sheet 1:Sheet3'!A1)")
  ctx3d.currentSheetId = 'sheet-3'
  editSheetName(ctx3d, makeEditable('Sheet3', 'Sheet 3'))
  assert.equal(ctx3d.luckysheetfile[0].data![0][0]?.f, "=SUM('Sheet 1:Sheet 3'!A1)")

  const alphaGammaFixture: Sheet[] = [
    {
      id: 'sheet-sum-ag',
      name: 'Summary',
      order: 0,
      celldata: [
        { r: 0, c: 0, v: makeCell(30, '=SUM(Alpha:Gamma!A1)') },
        { r: 1, c: 0, v: makeCell(30, '=SUM(Alpha!A1:Alpha!A2)') },
        { r: 2, c: 0, v: makeCell(30, '=SUM(Alpha!$A1:Alpha!$A2)') },
      ],
      calcChain: [
        { r: 0, c: 0, id: 'sheet-sum-ag', func: [true, 30, '=SUM(Alpha:Gamma!A1)'] },
        { r: 1, c: 0, id: 'sheet-sum-ag', func: [true, 30, '=SUM(Alpha!A1:Alpha!A2)'] },
        { r: 2, c: 0, id: 'sheet-sum-ag', func: [true, 30, '=SUM(Alpha!$A1:Alpha!$A2)'] },
      ],
    },
    { id: 'sheet-alpha', name: 'Alpha', order: 1, celldata: [{ r: 0, c: 0, v: makeCell(10) }, { r: 1, c: 0, v: makeCell(20) }] },
    { id: 'sheet-beta', name: 'Beta', order: 2, celldata: [{ r: 0, c: 0, v: makeCell(10) }] },
    { id: 'sheet-gamma', name: 'Gamma', order: 3, celldata: [{ r: 0, c: 0, v: makeCell(10) }] },
  ]
  const agUiCtx = mountWorkbook(alphaGammaFixture)
  agUiCtx.currentSheetId = 'sheet-alpha'
  editSheetName(agUiCtx, makeEditable('Alpha', 'Alpha New'))
  assert.equal(agUiCtx.luckysheetfile[0].data![0][0]?.f, "=SUM('Alpha New:Gamma'!A1)")
  assert.equal(agUiCtx.luckysheetfile[0].data![1][0]?.f, "=SUM('Alpha New'!A1:'Alpha New'!A2)")
  assert.equal(agUiCtx.luckysheetfile[0].data![2][0]?.f, "=SUM('Alpha New'!$A1:'Alpha New'!$A2)")

  agUiCtx.currentSheetId = 'sheet-gamma'
  editSheetName(agUiCtx, makeEditable('Gamma', 'Gamma New'))
  assert.equal(agUiCtx.luckysheetfile[0].data![0][0]?.f, "=SUM('Alpha New:Gamma New'!A1)")
  assert.equal(agUiCtx.luckysheetfile[0].calcChain?.[0]?.func?.[2], "=SUM('Alpha New:Gamma New'!A1)")

  agUiCtx.currentSheetId = 'sheet-alpha'
  editSheetName(agUiCtx, makeEditable('Alpha New', "O'Brien"))
  assert.equal(agUiCtx.luckysheetfile[0].data![0][0]?.f, "=SUM('O''Brien:Gamma New'!A1)")
  editSheetName(agUiCtx, makeEditable("O'Brien", 'Alpha2'))
  agUiCtx.currentSheetId = 'sheet-gamma'
  editSheetName(agUiCtx, makeEditable('Gamma New', 'Gamma2'))
  assert.equal(agUiCtx.luckysheetfile[0].data![0][0]?.f, '=SUM(Alpha2:Gamma2!A1)')
  // API setSheetName path (reverse order: Gamma first, then Alpha)
  const agApiCtx = mountWorkbook(alphaGammaFixture)
  api.setSheetName(agApiCtx, 'Gamma New', { id: 'sheet-gamma' })
  assert.equal(agApiCtx.luckysheetfile[0].data![0][0]?.f, "=SUM('Alpha:Gamma New'!A1)")
  api.setSheetName(agApiCtx, 'Alpha New', { id: 'sheet-alpha' })
  assert.equal(agApiCtx.luckysheetfile[0].data![0][0]?.f, "=SUM('Alpha New:Gamma New'!A1)")

  // Unified helper direct checks
  assert.equal(
    rewriteFormulaSheetNames(
      "SUM('Alpha':'Gamma'!$A$1)+SUM('[Book.xlsx]Alpha:Gamma'!$A$1)",
      new Map([['Alpha', 'Alpha New'], ['Gamma', 'Gamma New']]),
    ),
    "SUM('Alpha New:Gamma New'!$A$1)+SUM('[Book.xlsx]Alpha:Gamma'!$A$1)",
  )
  assert.equal(
    rewriteFormulaSheetNames(
      '="Alpha:Gamma!A1"',
      new Map([['Alpha', 'Alpha New'], ['Gamma', 'Gamma New']]),
    ),
    '="Alpha:Gamma!A1"',
  )

  // P5c: Defined name Span3D=SUM(Alpha:Gamma!$A$1) round-trip export after renaming Alpha & Gamma
  const wb = new ExcelJS.Workbook()
  const wsSummary = wb.addWorksheet('Summary')
  wsSummary.getCell('A1').value = { formula: 'SUM(Alpha:Gamma!A1)', result: 30 }
  const wsAlpha = wb.addWorksheet('Alpha')
  wsAlpha.getCell('A1').value = 10
  const wsBeta = wb.addWorksheet('Beta')
  wsBeta.getCell('A1').value = 10
  const wsGamma = wb.addWorksheet('Gamma')
  wsGamma.getCell('A1').value = 10

  const rawBuf = await wb.xlsx.writeBuffer()
  const rawZip = await JSZip.loadAsync(rawBuf)
  const wbXmlEntry = rawZip.file('xl/workbook.xml')!
  const rawWbXml = await wbXmlEntry.async('string')
  rawZip.file(
    'xl/workbook.xml',
    rawWbXml.replace(
      '</sheets>',
      '</sheets><definedNames><definedName name="Span3D">SUM(Alpha:Gamma!$A$1)</definedName></definedNames>',
    ),
  )
  const fixtureBuf = asArrayBuffer(await rawZip.generateAsync({ type: 'arraybuffer' }))
  const { sheets, workbookMetadata } = await xlsxBufferToSheetsWithMetadata(fixtureBuf)
  const renamedSheets = structuredClone(sheets)
  renamedSheets.find((s) => s.name === 'Alpha')!.name = 'Alpha New'
  renamedSheets.find((s) => s.name === 'Gamma')!.name = 'Gamma New'

  const exportedBuf = await sheetsToXlsxBuffer(renamedSheets, { workbookMetadata })
  const exportedZip = await JSZip.loadAsync(exportedBuf)
  const exportedWbXml = await exportedZip.file('xl/workbook.xml')!.async('string')
  assert.match(
    exportedWbXml,
    /<definedName name="Span3D">SUM\('Alpha New:Gamma New'!\$A\$1\)<\/definedName>/,
    'Span3D defined name must rewrite 3D sheet span to valid quoted Excel syntax',
  )
}

async function buildCopySheetDefinedNamesFixture(): Promise<ArrayBuffer> {
  const wb = new ExcelJS.Workbook()
  const ws1 = wb.addWorksheet('Sheet1')
  ws1.getCell('A1').value = 10
  const ws2 = wb.addWorksheet('Sheet2')
  ws2.getCell('A1').value = 0.15
  ws2.getCell('B1').value = 100
  ws2.getCell('C1').value = { formula: 'Sheet1!A1', result: 10 }
  ws2.getCell('D1').value = { formula: 'B1*2', result: 200 }

  const rawBuf = await wb.xlsx.writeBuffer()
  const zip = await JSZip.loadAsync(rawBuf)
  let workbookXml = await zip.file('xl/workbook.xml')!.async('string')
  workbookXml = workbookXml.replace(
    '</sheets>',
    '</sheets><definedNames>'
      + '<definedName name="TaxRate" localSheetId="1">Sheet2!$A$1</definedName>'
      + '<definedName name="NetFactor" localSheetId="1">Sheet2!$A$1+Sheet1!$A$1</definedName>'
      + '</definedNames>',
  )
  zip.file('xl/workbook.xml', workbookXml)
  return asArrayBuffer(await zip.generateAsync({ type: 'arraybuffer' }))
}

async function testCopySheetCalcChainAndLocalDefinedNames(): Promise<void> {
  const fixtureBuf = await buildCopySheetDefinedNamesFixture()
  const imported = await xlsxBufferToSheetsWithMetadata(fixtureBuf)
  assert.equal(imported.sheets.length, 2)
  const ctx = mountWorkbook(imported.sheets)
  const sheet1 = ctx.luckysheetfile[0]
  const sheet2 = ctx.luckysheetfile[1]
  assert.equal(sheet1.name, 'Sheet1')
  assert.equal(sheet2.name, 'Sheet2')

  api.copySheet(ctx, sheet2.id!)
  const sheet2Copy = ctx.luckysheetfile.find((s) => s.name === 'Sheet2(Copy)')
  assert.ok(sheet2Copy && sheet2Copy.id, 'Sheet2(Copy) must be created by copySheet')
  assert.notEqual(sheet2Copy.id, sheet2.id, 'Sheet2(Copy) must receive a distinct sheet id')
  assert.ok(Array.isArray(sheet2Copy.calcChain) && sheet2Copy.calcChain.length >= 2)
  for (const entry of sheet2Copy.calcChain) {
    assert.equal(entry.id, sheet2Copy.id, 'copied sheet calcChain entry id must be rebound to newSheetId')
  }
  assert.equal((sheet2Copy as unknown as Record<string, unknown>).__copiedFromSheetId, sheet2.id)
  assert.equal((sheet2Copy as unknown as Record<string, unknown>).__waeWorkbookMetadata, undefined)

  api.copySheet(ctx, sheet1.id!)
  const sheet1Copy = ctx.luckysheetfile.find((s) => s.name === 'Sheet1(Copy)')
  assert.ok(sheet1Copy, 'Sheet1(Copy) must be created')
  assert.ok((sheet1 as unknown as Record<string, unknown>).__waeWorkbookMetadata)
  assert.equal((sheet1Copy as unknown as Record<string, unknown>).__waeWorkbookMetadata, undefined)
  ctx.luckysheetfile = ctx.luckysheetfile.filter((s) => s.id !== sheet1Copy.id)
  ctx.luckysheetfile.forEach((s, idx) => { s.order = idx })
  api.setSheetName(ctx, 'SrcData', { id: sheet1.id })
  assert.equal(sheet1.name, 'SrcData')
  assert.equal(sheet2.data![0][2]?.f, '=SrcData!A1')
  assert.equal(sheet2Copy.data![0][2]?.f, '=SrcData!A1')

  editCellAndRecalc(ctx, sheet2Copy.id!, 0, 1, 500)
  assert.equal(sheet2Copy.data![0][3]?.v, 1000, 'Sheet2(Copy)!D1 must recalculate to 1000')
  assert.equal(sheet2.data![0][3]?.v, 200, 'Sheet2!D1 must remain 200')

  editCellAndRecalc(ctx, sheet1.id!, 0, 0, 25)
  assert.equal(sheet2.data![0][2]?.v, 25, 'Sheet2!C1 must recalculate to 25')
  assert.equal(sheet2Copy.data![0][2]?.v, 25, 'Sheet2(Copy)!C1 must recalculate to 25')

  const exported = await sheetsToXlsxBuffer(ctx.luckysheetfile)
  const exportedZip = await JSZip.loadAsync(exported)
  const exportedWbXml = await exportedZip.file('xl/workbook.xml')!.async('string')
  assert.match(exportedWbXml, /<definedName name="TaxRate" localSheetId="1">Sheet2!\$A\$1<\/definedName>/)
  assert.match(exportedWbXml, /<definedName name="TaxRate" localSheetId="2">'Sheet2\(Copy\)'!\$A\$1<\/definedName>/)
  const taxRateMatches = exportedWbXml.match(/<definedName name="TaxRate"[^>]*>[^<]*<\/definedName>/g) ?? []
  assert.equal(taxRateMatches.length, 2)
  assert.match(exportedWbXml, /<definedName name="NetFactor" localSheetId="1">Sheet2!\$A\$1\+SrcData!\$A\$1<\/definedName>/)
  assert.match(exportedWbXml, /<definedName name="NetFactor" localSheetId="2">'Sheet2\(Copy\)'!\$A\$1\+SrcData!\$A\$1<\/definedName>/)

  const withoutOriginalSheet2 = ctx.luckysheetfile.filter((s) => s.id !== sheet2.id)
  const exportedAfterDelete = await sheetsToXlsxBuffer(withoutOriginalSheet2)
  const deletedZip = await JSZip.loadAsync(exportedAfterDelete)
  const deletedWbXml = await deletedZip.file('xl/workbook.xml')!.async('string')
  assert.match(deletedWbXml, /<definedName name="TaxRate" localSheetId="1">'Sheet2\(Copy\)'!\$A\$1<\/definedName>/)
  const taxRateAfterDelete = deletedWbXml.match(/<definedName name="TaxRate"[^>]*>[^<]*<\/definedName>/g) ?? []
  assert.equal(taxRateAfterDelete.length, 1)
}

function runProbeP3UndoRedoFormulaCache(): void {
  enablePatches()
  const p3BaseCtx = mountWorkbook([
    {
      id: 'sheet-1',
      name: 'Sheet1',
      order: 0,
      celldata: [
        { r: 0, c: 0, v: makeCell(10) },
        { r: 1, c: 0, v: makeCell(20) },
      ],
    },
    {
      id: 'sheet-2',
      name: 'Sheet2',
      order: 1,
      celldata: [{ r: 1, c: 2, v: makeCell(30, '=Sheet1!A1+Sheet1!A2') }],
      calcChain: [{ r: 1, c: 2, id: 'sheet-2', func: [true, 30, '=Sheet1!A1+Sheet1!A2'] }],
    },
  ])
  assert.equal(p3BaseCtx.currentSheetId, 'sheet-1')

  const [renamedCtx, rawPatches, rawInversePatches] = produceWithPatches(p3BaseCtx, (draftCtx) => {
    editSheetName(draftCtx, makeEditable('Sheet1', 'Sales Data'))
  })
  const renameHistory = {
    patches: filterPatch(rawPatches),
    inversePatches: filterPatch(rawInversePatches),
    options: { id: p3BaseCtx.currentSheetId },
  }
  assert.equal(renamedCtx.luckysheetfile[0].name, 'Sales Data')
  assert.equal(renamedCtx.luckysheetfile[1].data![1][2]?.f, "='Sales Data'!A1+'Sales Data'!A2")
  assert.equal(renamedCtx.formulaCache.formulaCellInfoMap?.['r1c2isheet-2']?.calc_funcStr, "='Sales Data'!A1+'Sales Data'!A2")

  const undoneCtx = applyPatches(renamedCtx, renameHistory.inversePatches)
  undoneCtx.formulaCache.updateFormulaCache(undoneCtx, renameHistory, 'undo')
  assert.equal(undoneCtx.luckysheetfile[0].name, 'Sheet1')
  assert.equal(undoneCtx.luckysheetfile[1].data![1][2]?.f, '=Sheet1!A1+Sheet1!A2')
  const undoneInfo = undoneCtx.formulaCache.formulaCellInfoMap?.['r1c2isheet-2']
  assert.ok(undoneInfo, 'P3: Sheet2!C2 must remain in formulaCellInfoMap after rename undo')
  assert.equal(undoneInfo.calc_funcStr, '=Sheet1!A1+Sheet1!A2')
  assert.ok(undoneInfo.formulaDependency.some((dep) => dep.sheetId === 'sheet-1'))

  const afterUndoEditCtx = produce(undoneCtx, (draftCtx) => {
    editCellAndRecalc(draftCtx, 'sheet-1', 0, 0, 50)
  })
  assert.equal(afterUndoEditCtx.luckysheetfile[1].data![1][2]?.f, '=Sheet1!A1+Sheet1!A2')
  assert.equal(afterUndoEditCtx.luckysheetfile[1].data![1][2]?.v, 70)

  const redoneCtx = applyPatches(undoneCtx, renameHistory.patches)
  redoneCtx.formulaCache.updateFormulaCache(redoneCtx, renameHistory, 'redo')
  assert.equal(redoneCtx.luckysheetfile[0].name, 'Sales Data')
  assert.equal(redoneCtx.luckysheetfile[1].data![1][2]?.f, "='Sales Data'!A1+'Sales Data'!A2")
  const redoneInfo = redoneCtx.formulaCache.formulaCellInfoMap?.['r1c2isheet-2']
  assert.ok(redoneInfo, 'P3: Sheet2!C2 must remain in formulaCellInfoMap after rename redo')
  assert.equal(redoneInfo.calc_funcStr, "='Sales Data'!A1+'Sales Data'!A2")
  assert.ok(redoneInfo.formulaDependency.some((dep) => dep.sheetId === 'sheet-1'))

  const afterRedoEditCtx = produce(redoneCtx, (draftCtx) => {
    editCellAndRecalc(draftCtx, 'sheet-1', 0, 0, 100)
  })
  assert.equal(afterRedoEditCtx.luckysheetfile[1].data![1][2]?.f, "='Sales Data'!A1+'Sales Data'!A2")
  assert.equal(afterRedoEditCtx.luckysheetfile[1].data![1][2]?.v, 120)
  // Cross-sheet patch without sheet-name change must resolve sheet ID from patch.path[1]
  const crossSheetBase = mountWorkbook([
    { id: 'sheet-1', name: 'Sheet1', order: 0, celldata: [{ r: 0, c: 0, v: makeCell(10) }] },
    {
      id: 'sheet-2',
      name: 'Sheet2',
      order: 1,
      celldata: [{ r: 1, c: 2, v: makeCell(30, '=Sheet1!A1*3') }],
      calcChain: [{ r: 1, c: 2, id: 'sheet-2', func: [true, 30, '=Sheet1!A1*3'] }],
    },
  ])
  const [crossEditedCtx, crossRawPatches, crossRawInverse] = produceWithPatches(
    crossSheetBase,
    (draftCtx) => { draftCtx.luckysheetfile[1].data![1][2]!.f = '=Sheet1!A1*4' },
  )
  const crossHistory = {
    patches: filterPatch(crossRawPatches),
    inversePatches: filterPatch(crossRawInverse),
    options: { id: 'sheet-1' },
  }
  crossEditedCtx.formulaCache.updateFormulaCache(crossEditedCtx, crossHistory, 'redo')
  assert.equal(crossEditedCtx.formulaCache.formulaCellInfoMap?.['r1c2isheet-2']?.calc_funcStr, '=Sheet1!A1*4')
  const crossUndoneCtx = applyPatches(crossEditedCtx, crossHistory.inversePatches)
  crossUndoneCtx.formulaCache.updateFormulaCache(crossUndoneCtx, crossHistory, 'undo')
  assert.equal(crossUndoneCtx.formulaCache.formulaCellInfoMap?.['r1c2isheet-2']?.calc_funcStr, '=Sheet1!A1*3')
}

async function testCseArrayAndConditionalFormatOnSheetRename(): Promise<void> {
  type CellWithCse = Cell & { cseArrayFormula?: CseArrayFormulaMeta }
  type CfRuleShape = {
    conditionName?: string
    conditionValue?: unknown[]
    _xlsxCfvo?: Array<{ type: string; value?: number | string }>
  }

  const wb = new ExcelJS.Workbook()
  const wsSummary = wb.addWorksheet('Summary')
  wsSummary.getCell('B2').value = { formula: 'Q1!B2+Q2!B2', result: 150 }
  wsSummary.getCell('B4').value = { formula: 'SUM(Q1!B2:B4*Q2!B2:B4)', result: 130000 }
  wsSummary.getCell('B7').value = { formula: 'Q1!B2:B4-Q2!B2:B4', result: 50 }
  wsSummary.getCell('B8').value = 100
  wsSummary.getCell('B9').value = -50
  wsSummary.getCell('B10').value = { formula: 'Q1!B2:B4+Q2!B2:B4', result: 200 }
  wsSummary.getCell('B11').value = 300
  wsSummary.getCell('B12').value = 650

  const wsQ1 = wb.addWorksheet('Q1')
  wsQ1.getCell('B2').value = 100
  wsQ1.getCell('B3').value = 200
  wsQ1.getCell('B4').value = 300
  wsQ1.addConditionalFormatting({
    ref: 'B2:B4',
    rules: [
      {
        type: 'expression',
        priority: 1,
        formulae: ['B2>Q2!$B$2'],
        style: {
          fill: { type: 'pattern', pattern: 'solid', bgColor: { argb: 'FFFFC7CE' } },
        },
      },
      {
        type: 'cellIs',
        operator: 'greaterThan',
        priority: 2,
        formulae: ['100'],
        style: {
          font: { bold: true },
        },
      },
    ],
  })

  const wsQ2 = wb.addWorksheet('Q2')
  wsQ2.getCell('B2').value = 50
  wsQ2.getCell('B3').value = 100
  wsQ2.getCell('B4').value = 350

  const rawBuf = await wb.xlsx.writeBuffer()
  const rawZip = await JSZip.loadAsync(rawBuf)
  let summaryXml = await rawZip.file('xl/worksheets/sheet1.xml')!.async('string')
  summaryXml = summaryXml
    .replace('<f>SUM(Q1!B2:B4*Q2!B2:B4)</f>', '<f t="array" ref="B4">SUM(Q1!B2:B4*Q2!B2:B4)</f>')
    .replace('<f>Q1!B2:B4-Q2!B2:B4</f>', '<f t="array" ref="B7:B9">Q1!B2:B4-Q2!B2:B4</f>')
    .replace('<f>Q1!B2:B4+Q2!B2:B4</f>', '<f t="array" ref="B10:B12">Q1!B2:B4+Q2!B2:B4</f>')
  rawZip.file('xl/worksheets/sheet1.xml', summaryXml)
  const fixtureBuf = asArrayBuffer(await rawZip.generateAsync({ type: 'arraybuffer' }))

  const { sheets, workbookMetadata } = await xlsxBufferToSheetsWithMetadata(fixtureBuf)
  const ctx = mountWorkbook(sheets)
  const summarySheet = ctx.luckysheetfile[0]
  const q1Sheet = ctx.luckysheetfile[1]
  const q2Sheet = ctx.luckysheetfile[2]
  assert.equal(summarySheet.name, 'Summary')
  assert.equal(q1Sheet.name, 'Q1')
  assert.equal(q2Sheet.name, 'Q2')

  // Attach synthetic _xlsxCfvo formula thresholds to verify both leading-'=' and no-'=' preservation
  const q1CfRules = q1Sheet.luckysheet_conditionformat_save as unknown as CfRuleShape[]
  assert.ok(Array.isArray(q1CfRules) && q1CfRules.length >= 2, 'Q1 must have imported CF rules')
  q1CfRules[0]._xlsxCfvo = [
    { type: 'formula', value: 'Q2!$B$2' },
    { type: 'formula', value: '=Q2!$B$4' },
    { type: 'num', value: 100 },
  ]

  // Rename Q2 -> Q2_Renamed via UI editSheetName, then Q1 -> Q1_Renamed via api.setSheetName
  ctx.currentSheetId = q2Sheet.id!
  editSheetName(ctx, makeEditable('Q2', 'Q2_Renamed'))
  api.setSheetName(ctx, 'Q1_Renamed', { id: q1Sheet.id })
  assert.equal(q2Sheet.name, 'Q2_Renamed')
  assert.equal(q1Sheet.name, 'Q1_Renamed')

  const summaryData = summarySheet.data!
  // Scalar formula still rewrites and preserves numeric value
  assert.equal(summaryData[1][1]?.f, '=Q1_Renamed!B2+Q2_Renamed!B2')
  assert.equal(summaryData[1][1]?.v, 150)

  // Single-cell CSE formula (B4): synced cseArrayFormula + preserved cache 130000
  const b4 = summaryData[3][1] as CellWithCse | null
  assert.ok(b4, 'Summary!B4 must exist')
  assert.equal(b4.f, '=SUM(Q1_Renamed!B2:B4*Q2_Renamed!B2:B4)')
  assert.deepEqual(b4.cseArrayFormula, {
    ref: 'B4',
    formula: 'SUM(Q1_Renamed!B2:B4*Q2_Renamed!B2:B4)',
  })
  assert.equal(b4.v, 130000, 'Summary!B4 cached value must be preserved on sheet rename')
  const b4Calc = summarySheet.calcChain?.find((e) => e.r === 3 && e.c === 1)
  assert.equal(b4Calc?.func?.[2], '=SUM(Q1_Renamed!B2:B4*Q2_Renamed!B2:B4)')
  assert.equal(b4Calc?.func?.[1], 130000)

  // Dynamic array formula (B7, ref B7:B9): synced cseArrayFormula + preserved cache 50
  const b7 = summaryData[6][1] as CellWithCse | null
  assert.ok(b7, 'Summary!B7 must exist')
  assert.equal(b7.f, '=Q1_Renamed!B2:B4-Q2_Renamed!B2:B4')
  assert.deepEqual(b7.cseArrayFormula, {
    ref: 'B7:B9',
    formula: 'Q1_Renamed!B2:B4-Q2_Renamed!B2:B4',
  })
  assert.equal(b7.v, 50, 'Summary!B7 cached value must be preserved on sheet rename')

  // Multi-cell CSE formula (B10, ref B10:B12): synced cseArrayFormula + preserved cache 200
  const b10 = summaryData[9][1] as CellWithCse | null
  assert.ok(b10, 'Summary!B10 must exist')
  assert.equal(b10.f, '=Q1_Renamed!B2:B4+Q2_Renamed!B2:B4')
  assert.deepEqual(b10.cseArrayFormula, {
    ref: 'B10:B12',
    formula: 'Q1_Renamed!B2:B4+Q2_Renamed!B2:B4',
  })
  assert.equal(b10.v, 200, 'Summary!B10 cached value must be preserved on sheet rename')

  // Conditional formatting on Q1_Renamed: cross-sheet formula rewritten without adding '='; literal threshold untouched
  const renamedCfRules = q1Sheet.luckysheet_conditionformat_save as unknown as CfRuleShape[]
  const exprRule = renamedCfRules.find((r) => r.conditionName === 'formula')
  const cellIsRule = renamedCfRules.find((r) => r.conditionName === 'greaterThan')
  assert.equal(exprRule?.conditionValue?.[0], 'B2>Q2_Renamed!$B$2')
  assert.equal(cellIsRule?.conditionValue?.[0], '100')
  assert.deepEqual(renamedCfRules[0]._xlsxCfvo, [
    { type: 'formula', value: 'Q2_Renamed!$B$2' },
    { type: 'formula', value: '=Q2_Renamed!$B$4' },
    { type: 'num', value: 100 },
  ])

  // Exported XLSX XML preserves t="array", ref, cached values, and rewritten CF formula
  const exportedBuf = await sheetsToXlsxBuffer(ctx.luckysheetfile, { workbookMetadata })
  const exportedZip = await JSZip.loadAsync(exportedBuf)
  const exportedSummaryXml = await exportedZip.file('xl/worksheets/sheet1.xml')!.async('string')
  assert.match(
    exportedSummaryXml,
    /<f t="array" ref="B4">SUM\(Q1_Renamed!B2:B4\*Q2_Renamed!B2:B4\)<\/f><v>130000<\/v>/,
    'Exported Summary!B4 must preserve t="array", ref="B4", rewritten formula, and cached 130000',
  )
  assert.match(
    exportedSummaryXml,
    /<f t="array" ref="B7:B9">Q1_Renamed!B2:B4-Q2_Renamed!B2:B4<\/f><v>50<\/v>/,
    'Exported Summary!B7 must preserve t="array", ref="B7:B9", rewritten formula, and cached 50',
  )
  assert.match(
    exportedSummaryXml,
    /<f t="array" ref="B10:B12">Q1_Renamed!B2:B4\+Q2_Renamed!B2:B4<\/f><v>200<\/v>/,
    'Exported Summary!B10 must preserve t="array", ref="B10:B12", rewritten formula, and cached 200',
  )
  const exportedQ1Xml = await exportedZip.file('xl/worksheets/sheet2.xml')!.async('string')
  assert.match(
    exportedQ1Xml,
    /<formula>B2&gt;Q2_Renamed!\$B\$2<\/formula>/,
    'Exported Q1_Renamed conditional formatting must reference Q2_Renamed',
  )

  // Control test: deleting a referenced sheet still invalidates CSE formula to #REF! and recalculates
  deleteSheet(ctx, q2Sheet.id!)
  const b4AfterDelete = ctx.luckysheetfile[0].data![3][1] as CellWithCse | null
  assert.ok(b4AfterDelete, 'Summary!B4 must still exist after deleting Q2_Renamed')
  assert.equal(b4AfterDelete.f, '=SUM(Q1_Renamed!B2:B4*#REF!)')
  assert.equal(b4AfterDelete.cseArrayFormula?.formula, 'SUM(Q1_Renamed!B2:B4*#REF!)')
  assert.notEqual(
    b4AfterDelete.v,
    130000,
    'Summary!B4 must recalculate and invalidate cached value when referenced sheet is deleted',
  )

  // Conditional formatting on Q1_Renamed must also invalidate references to deleted Q2_Renamed
  const cfAfterDelete = q1Sheet.luckysheet_conditionformat_save as unknown as CfRuleShape[]
  const exprRuleAfterDelete = cfAfterDelete.find((r) => r.conditionName === 'formula')
  const cellIsRuleAfterDelete = cfAfterDelete.find((r) => r.conditionName === 'greaterThan')
  assert.equal(exprRuleAfterDelete?.conditionValue?.[0], 'B2>#REF!')
  assert.equal(cellIsRuleAfterDelete?.conditionValue?.[0], '100')
  assert.deepEqual(cfAfterDelete[0]._xlsxCfvo, [
    { type: 'formula', value: '#REF!' },
    { type: 'formula', value: '=#REF!' },
    { type: 'num', value: 100 },
  ])
}

async function testDataVerificationAndHyperlinkSheetSync(): Promise<void> {
  type DvEntry = {
    type: string
    type2?: string
    value1?: string
    value2?: string
    listFormula?: boolean
    allowBlank?: boolean
    prohibitInput?: boolean
  }
  type LinkEntry = {
    linkType: string
    linkAddress: string
    linkTooltip?: string
  }

  const wb = new ExcelJS.Workbook()
  const wsMain = wb.addWorksheet('Main')
  wsMain.getCell('A1').value = 'Alpha'
  wsMain.getCell('A2').value = 'Beta'
  wsMain.getCell('B1').value = 25
  wsMain.getCell('C1').value = 20
  wsMain.getCell('D1').value = 'Bar'
  wsMain.getCell('E1').value = 'Keep1'
  wsMain.getCell('F1').value = 1
  wsMain.getCell('G1').value = 'GoCell'
  wsMain.getCell('G2').value = 'GoSheet'
  wsMain.getCell('G3').value = 'GoWeb'
  wsMain.getCell('G4').value = 'GoOther'

  const mainDataValidations = (wsMain as unknown as {
    dataValidations: { add: (address: string, validation: ExcelJS.DataValidation) => void }
  }).dataValidations
  mainDataValidations.add('A1:A2', {
    type: 'list',
    allowBlank: true,
    formulae: ['Source!$A$1:$A$3'],
  })
  mainDataValidations.add('B1', {
    type: 'whole',
    operator: 'between',
    allowBlank: true,
    formulae: ['Source!$B$1', 'Source!$B$2'],
  })
  mainDataValidations.add('C1', {
    type: 'custom',
    allowBlank: true,
    formulae: ['C1>Source!$B$1'],
  })
  mainDataValidations.add('D1', {
    type: 'list',
    allowBlank: true,
    formulae: ['"Source!foo,Bar"'],
  })
  mainDataValidations.add('E1', {
    type: 'list',
    allowBlank: true,
    formulae: ['Source2!$A$1:$A$2'],
  })
  mainDataValidations.add('F1', {
    type: 'custom',
    allowBlank: true,
    formulae: ["F1>'[1]Source'!$A$1"],
  })

  const wsSource = wb.addWorksheet('Source')
  wsSource.getCell('A1').value = 'Alpha'
  wsSource.getCell('A2').value = 'Beta'
  wsSource.getCell('A3').value = 'Gamma'
  wsSource.getCell('B1').value = 10
  wsSource.getCell('B2').value = 50

  const wsSource2 = wb.addWorksheet('Source2')
  wsSource2.getCell('A1').value = 'Keep1'
  wsSource2.getCell('A2').value = 'Keep2'

  const fixtureBuf = asArrayBuffer(await wb.xlsx.writeBuffer())
  const imported = await xlsxBufferToSheetsWithMetadata(fixtureBuf)
  const importedMainDv = imported.sheets[0].dataVerification as Record<string, DvEntry>
  assert.ok(importedMainDv, 'Main must have imported dataVerification')
  assert.equal(importedMainDv['0_0'], importedMainDv['1_0'], 'Imported A1:A2 must share one frozen rule object')
  assert.ok(Object.isFrozen(importedMainDv['0_0']), 'Imported rule object must be frozen')
  assert.equal(importedMainDv['0_3']?.listFormula, false, 'Literal dropdown must have listFormula: false')

  // Mount without losing frozen shared object identity on dataVerification
  const ctx = mountWorkbook(imported.sheets)
  const mainSheet = ctx.luckysheetfile[0]
  const sourceSheet = ctx.luckysheetfile[1]
  mainSheet.dataVerification = { ...importedMainDv } as Sheet['dataVerification']
  mainSheet.hyperlink = {
    '0_6': { linkType: 'cellrange', linkAddress: 'Source!B2' },
    '1_6': { linkType: 'sheet', linkAddress: 'Source' },
    '2_6': { linkType: 'webpage', linkAddress: 'https://example.com/#!Source!A1' },
    '3_6': { linkType: 'cellrange', linkAddress: 'Source2!A1' },
  } as Sheet['hyperlink']
  ctx.visibledatarow = Array.from({ length: 20 }, (_, i) => (i + 1) * 20)
  ctx.visibledatacolumn = Array.from({ length: 10 }, (_, i) => (i + 1) * 80)

  // 1. Rename Source -> "Renamed Target" (space) via editSheetName
  ctx.currentSheetId = sourceSheet.id!
  editSheetName(ctx, makeEditable('Source', 'Renamed Target'))
  assert.equal(sourceSheet.name, 'Renamed Target')

  const dvAfterRename1 = mainSheet.dataVerification as Record<string, DvEntry>
  assert.equal(dvAfterRename1['0_0'], dvAfterRename1['1_0'], 'Shared DV rule identity must be preserved across cells')
  assert.ok(Object.isFrozen(dvAfterRename1['0_0']), 'Rewritten DV rule must remain frozen')
  assert.equal(dvAfterRename1['0_0'].value1, "'Renamed Target'!$A$1:$A$3")
  assert.deepEqual(getDropdownList(ctx, dvAfterRename1['0_0'].value1!), ['Alpha', 'Beta', 'Gamma'])
  assert.equal(validateCellData(ctx, dvAfterRename1['0_0'], 'Beta'), true)
  assert.equal(validateCellData(ctx, dvAfterRename1['0_0'], 'Invalid'), false)
  assert.equal(dvAfterRename1['0_1'].value1, "'Renamed Target'!$B$1")
  assert.equal(dvAfterRename1['0_1'].value2, "'Renamed Target'!$B$2")
  assert.equal(dvAfterRename1['0_2'].value1, "C1>'Renamed Target'!$B$1")
  // Guardrails untouched
  assert.equal(dvAfterRename1['0_3'].value1, 'Source!foo,Bar')
  assert.equal(dvAfterRename1['0_3'].listFormula, false)
  assert.equal(dvAfterRename1['0_4'].value1, 'Source2!$A$1:$A$2')
  assert.equal(dvAfterRename1['0_5'].value1, "F1>'[1]Source'!$A$1")

  const linksAfterRename1 = mainSheet.hyperlink as Record<string, LinkEntry>
  assert.equal(linksAfterRename1['0_6'].linkAddress, "'Renamed Target'!B2")
  assert.equal(linksAfterRename1['1_6'].linkAddress, 'Renamed Target')
  assert.equal(linksAfterRename1['2_6'].linkAddress, 'https://example.com/#!Source!A1')
  assert.equal(linksAfterRename1['3_6'].linkAddress, 'Source2!A1')

  // 2. Rename "Renamed Target" -> "O'Brien's Sheet" (apostrophe + space) via api.setSheetName
  api.setSheetName(ctx, "O'Brien's Sheet", { id: sourceSheet.id })
  assert.equal(sourceSheet.name, "O'Brien's Sheet")

  const dvAfterRename2 = mainSheet.dataVerification as Record<string, DvEntry>
  assert.equal(dvAfterRename2['0_0'], dvAfterRename2['1_0'])
  assert.ok(Object.isFrozen(dvAfterRename2['0_0']))
  assert.equal(dvAfterRename2['0_0'].value1, "'O''Brien''s Sheet'!$A$1:$A$3")
  assert.deepEqual(getDropdownList(ctx, dvAfterRename2['0_0'].value1!), ['Alpha', 'Beta', 'Gamma'])
  assert.equal(dvAfterRename2['0_1'].value1, "'O''Brien''s Sheet'!$B$1")
  assert.equal(dvAfterRename2['0_1'].value2, "'O''Brien''s Sheet'!$B$2")
  assert.equal(dvAfterRename2['0_2'].value1, "C1>'O''Brien''s Sheet'!$B$1")

  const linksAfterRename2 = mainSheet.hyperlink as Record<string, LinkEntry>
  assert.equal(linksAfterRename2['0_6'].linkAddress, "'O''Brien''s Sheet'!B2")
  assert.equal(linksAfterRename2['1_6'].linkAddress, "O'Brien's Sheet")
  assert.equal(linksAfterRename2['2_6'].linkAddress, 'https://example.com/#!Source!A1')

  // Runtime goToLink jumps to renamed sheet for both cellrange and sheet links
  const scrollX = { scrollLeft: 0 } as unknown as HTMLDivElement
  const scrollY = { scrollLeft: 0 } as unknown as HTMLDivElement
  ctx.currentSheetId = mainSheet.id!
  goToLink(ctx, 0, 6, linksAfterRename2['0_6'].linkType, linksAfterRename2['0_6'].linkAddress, scrollX, scrollY)
  assert.equal(ctx.currentSheetId, sourceSheet.id, 'cellrange goToLink must navigate to renamed sheet')
  ctx.currentSheetId = mainSheet.id!
  goToLink(ctx, 1, 6, linksAfterRename2['1_6'].linkType, linksAfterRename2['1_6'].linkAddress, scrollX, scrollY)
  assert.equal(ctx.currentSheetId, sourceSheet.id, 'sheet goToLink must navigate to renamed sheet')

  // 3. Save & reopen XLSX round-trip preserves rewritten DV & hyperlinks
  const exportedBuf = await sheetsToXlsxBuffer(ctx.luckysheetfile, {
    workbookMetadata: imported.workbookMetadata,
  })
  const reopened = await xlsxBufferToSheetsWithMetadata(exportedBuf)
  const reopenedMain = reopened.sheets[0]
  const reopenedDv = reopenedMain.dataVerification as Record<string, DvEntry>
  assert.equal(reopenedDv['0_0'].value1, "'O''Brien''s Sheet'!$A$1:$A$3")
  assert.equal(reopenedDv['0_1'].value1, "'O''Brien''s Sheet'!$B$1")
  assert.equal(reopenedDv['0_1'].value2, "'O''Brien''s Sheet'!$B$2")
  assert.equal(reopenedDv['0_2'].value1, "C1>'O''Brien''s Sheet'!$B$1")
  assert.equal(reopenedDv['0_3'].value1, 'Source!foo,Bar')
  assert.equal(reopenedDv['0_3'].listFormula, false)
  const reopenedLinks = reopenedMain.hyperlink as Record<string, LinkEntry>
  assert.equal(reopenedLinks['0_6']?.linkAddress, "'O''Brien''s Sheet'!B2")
  assert.equal(reopenedLinks['1_6']?.linkAddress, "'O''Brien''s Sheet'!A1")
  assert.equal(reopenedLinks['2_6']?.linkAddress, 'https://example.com/#!Source!A1')

  // 4. Delete "O'Brien's Sheet" -> invalidate DV and hyperlinks; recreating same-name sheet must not hijack
  deleteSheet(ctx, sourceSheet.id!)
  const dvAfterDelete = mainSheet.dataVerification as Record<string, DvEntry>
  assert.equal(dvAfterDelete['0_0'], dvAfterDelete['1_0'])
  assert.ok(Object.isFrozen(dvAfterDelete['0_0']))
  assert.equal(dvAfterDelete['0_0'].value1, '#REF!')
  assert.equal(dvAfterDelete['0_1'].value1, '#REF!')
  assert.equal(dvAfterDelete['0_1'].value2, '#REF!')
  assert.equal(dvAfterDelete['0_2'].value1, 'C1>#REF!')
  assert.equal(dvAfterDelete['0_3'].value1, 'Source!foo,Bar', 'Literal dropdown must survive sheet deletion')
  assert.equal(dvAfterDelete['0_4'].value1, 'Source2!$A$1:$A$2', 'Unrelated sheet DV must survive deletion')

  const linksAfterDelete = mainSheet.hyperlink as Record<string, LinkEntry>
  assert.equal(linksAfterDelete['0_6'].linkAddress, '#REF!')
  assert.equal(linksAfterDelete['1_6'].linkAddress, '')
  assert.equal(linksAfterDelete['2_6'].linkAddress, 'https://example.com/#!Source!A1')
  assert.equal(linksAfterDelete['3_6'].linkAddress, 'Source2!A1')

  // Recreate a new sheet with the deleted name; stale rules & links must NOT bind to it
  const recreatedSheet: Sheet = {
    id: 'sheet-recreated',
    name: "O'Brien's Sheet",
    order: ctx.luckysheetfile.length,
    celldata: [{ r: 0, c: 0, v: makeCell('Hijacked') }],
  }
  hydrateSheetMatrix(recreatedSheet)
  ctx.luckysheetfile.push(recreatedSheet)
  assert.equal(
    getDropdownList(ctx, dvAfterDelete['0_0'].value1!).includes('Hijacked'),
    false,
    'Deleted DV must not silently bind to newly created same-name sheet',
  )
  assert.equal(validateCellData(ctx, dvAfterDelete['0_0'], 'Hijacked'), false)

  ctx.currentSheetId = mainSheet.id!
  goToLink(ctx, 0, 6, linksAfterDelete['0_6'].linkType, linksAfterDelete['0_6'].linkAddress, scrollX, scrollY)
  assert.equal(ctx.currentSheetId, mainSheet.id, 'Invalidated cellrange link must not jump to recreated sheet')
  goToLink(ctx, 1, 6, linksAfterDelete['1_6'].linkType, linksAfterDelete['1_6'].linkAddress, scrollX, scrollY)
  assert.equal(ctx.currentSheetId, mainSheet.id, 'Cleared sheet link must not jump to recreated sheet')

  // 5. Undo/redo consistency with Immer produceWithPatches on frozen DV & hyperlinks
  enablePatches()
  const undoCtx = mountWorkbook(imported.sheets)
  undoCtx.luckysheetfile[0].dataVerification = { ...importedMainDv } as Sheet['dataVerification']
  undoCtx.luckysheetfile[0].hyperlink = {
    '0_6': { linkType: 'cellrange', linkAddress: 'Source!B2' },
    '1_6': { linkType: 'sheet', linkAddress: 'Source' },
  } as Sheet['hyperlink']
  undoCtx.currentSheetId = undoCtx.luckysheetfile[1].id!

  const [renamedUndoCtx, rawPatches, rawInversePatches] = produceWithPatches(undoCtx, (draftCtx) => {
    editSheetName(draftCtx, makeEditable('Source', 'Undo Target'))
  })
  assert.equal(
    (renamedUndoCtx.luckysheetfile[0].dataVerification as Record<string, DvEntry>)['0_0'].value1,
    "'Undo Target'!$A$1:$A$3",
  )
  assert.equal(
    (renamedUndoCtx.luckysheetfile[0].hyperlink as Record<string, LinkEntry>)['0_6'].linkAddress,
    "'Undo Target'!B2",
  )
  assert.equal(
    (renamedUndoCtx.luckysheetfile[0].hyperlink as Record<string, LinkEntry>)['1_6'].linkAddress,
    'Undo Target',
  )

  const undoneCtx = applyPatches(renamedUndoCtx, filterPatch(rawInversePatches))
  assert.equal(
    (undoneCtx.luckysheetfile[0].dataVerification as Record<string, DvEntry>)['0_0'].value1,
    'Source!$A$1:$A$3',
  )
  assert.equal(
    (undoneCtx.luckysheetfile[0].hyperlink as Record<string, LinkEntry>)['0_6'].linkAddress,
    'Source!B2',
  )
  assert.equal(
    (undoneCtx.luckysheetfile[0].hyperlink as Record<string, LinkEntry>)['1_6'].linkAddress,
    'Source',
  )

  const redoneCtx = applyPatches(undoneCtx, filterPatch(rawPatches))
  assert.equal(
    (redoneCtx.luckysheetfile[0].dataVerification as Record<string, DvEntry>)['0_0'].value1,
    "'Undo Target'!$A$1:$A$3",
  )
  assert.equal(
    (redoneCtx.luckysheetfile[0].hyperlink as Record<string, LinkEntry>)['0_6'].linkAddress,
    "'Undo Target'!B2",
  )
}

async function run(): Promise<void> {
  // 1. UI path: editSheetName
  const uiCtx = mountWorkbook(createWorkbookFixture())
  uiCtx.currentSheetId = 'sheet-data'
  editSheetName(uiCtx, makeEditable('Data', 'Sales Q1'))
  assert.equal(uiCtx.luckysheetfile[1].name, 'Sales Q1')

  uiCtx.currentSheetId = 'sheet-my-data'
  editSheetName(uiCtx, makeEditable('My Data', "O'Brien"))
  assert.equal(uiCtx.luckysheetfile[2].name, "O'Brien")

  assertSummaryAfterPrimaryRenames(uiCtx)

  // Unicode & hyphen & cell-like token targets via editSheetName
  uiCtx.currentSheetId = 'sheet-cjk'
  editSheetName(uiCtx, makeEditable('表2', 'Q1-2026'))
  assert.equal(uiCtx.luckysheetfile[0].data![8][0]?.f, "='Q1-2026'!A1")
  assert.equal(uiCtx.luckysheetfile[0].data![8][0]?.v, 42)

  // Cell-like target name (e.g. Q1) must be quoted
  editSheetName(uiCtx, makeEditable('Q1-2026', 'Q1'))
  assert.equal(uiCtx.luckysheetfile[0].data![8][0]?.f, "='Q1'!A1")
  assert.equal(uiCtx.luckysheetfile[0].data![8][0]?.v, 42)

  // Simple Unicode target name does not require quotes
  editSheetName(uiCtx, makeEditable('Q1', '数据表'))
  assert.equal(uiCtx.luckysheetfile[0].data![8][0]?.f, '=数据表!A1')
  assert.equal(uiCtx.luckysheetfile[0].data![8][0]?.v, 42)

  // Existing editSheetName validation rules are preserved
  assert.throws(() => {
    editSheetName(uiCtx, makeEditable('数据表', ''))
  })
  assert.throws(() => {
    editSheetName(uiCtx, makeEditable('数据表', 'A'.repeat(32)))
  })
  assert.throws(() => {
    editSheetName(uiCtx, makeEditable('数据表', 'Bad:Name'))
  })
  const dupEditable = makeEditable('数据表', 'Summary')
  editSheetName(uiCtx, dupEditable)
  assert.equal(uiCtx.luckysheetfile[4].name, '数据表', 'duplicate sheet name must be rejected')
  assert.equal(dupEditable.innerText, '数据表')

  // 2. Programmatic API path: api.setSheetName
  const apiCtx = mountWorkbook(createWorkbookFixture())
  api.setSheetName(apiCtx, 'Sales Q1', { id: 'sheet-data' })
  api.setSheetName(apiCtx, "O'Brien", { id: 'sheet-my-data' })
  assertSummaryAfterPrimaryRenames(apiCtx)

  // 3. Probe P3 (undo/redo cache rebuild), Probe P5 (3D refs), Probe P4 (copySheet), CSE/CF, and DV/hyperlink sync
  runProbeP3UndoRedoFormulaCache()
  await runProbeP5ThreeDSheetRefs()
  await testCopySheetCalcChainAndLocalDefinedNames()
  await testCseArrayAndConditionalFormatOnSheetRename()
  await testDataVerificationAndHyperlinkSheetSync()

  // 4. Verify both ESM and CJS @fortune-sheet/core and @fortune-sheet/react bundles contain the patched helpers
  for (const distFile of ['index.esm.js', 'index.js']) {
    const bundlePath = path.join(root, 'node_modules', '@fortune-sheet', 'core', 'dist', distFile)
    const source = readFileSync(bundlePath, 'utf8')
    assert.ok(source.includes('THREE_D_SHEET_REF_REGEXP'), `${distFile} must include THREE_D_SHEET_REF_REGEXP`)
    assert.ok(source.includes('function formatSheetNameForFormula(name)'), `${distFile} must include formatSheetNameForFormula`)
    assert.ok(source.includes('function rewriteFormulaSheetNames(formula, renamedSheets, options)'), `${distFile} must include rewriteFormulaSheetNames`)
    assert.ok(source.includes('function rewriteFormulaSheetName(formula, oldName, newName)'), `${distFile} must include rewriteFormulaSheetName`)
    assert.ok(source.includes('function renameSheetReferences(ctx, oldName, newName)'), `${distFile} must include renameSheetReferences`)
    assert.ok(source.includes('function syncCseArrayFormula(cell, rewriteFn)'), `${distFile} must include syncCseArrayFormula`)
    assert.ok(source.includes('function rewriteSheetConditionalFormatReferences(ctx, rewriteFn)'), `${distFile} must include rewriteSheetConditionalFormatReferences`)
    assert.ok(source.includes('function rewriteSheetDataVerificationReferences(ctx, rewriteFn)'), `${distFile} must include rewriteSheetDataVerificationReferences`)
    assert.ok(source.includes('function rewriteSheetHyperlinkReferences(ctx, oldName, newName, isDelete)'), `${distFile} must include rewriteSheetHyperlinkReferences`)
    assert.ok(source.includes('skipRecalcForCseArray: true'), `${distFile} must pass skipRecalcForCseArray in renameSheetReferences`)
    assert.ok(source.includes('delete sheetData.__waeWorkbookMetadata;'), `${distFile} must strip __waeWorkbookMetadata in copySheet`)
    assert.ok(source.includes('sheetData.__copiedFromSheetId = sourceSheet.__copiedFromSheetId || sheetId;'), `${distFile} must record __copiedFromSheetId in copySheet`)
    assert.ok(source.includes('var hasSheetNamePatch = changesHistory.some('), `core ${distFile} must rebuild formulaCellInfoMap on sheet name patches`)
    assert.ok(source.includes('var patchSheetId = patch && Array.isArray(patch.path)'), `core ${distFile} must resolve cross-sheet patch IDs from patch.path[1]`)

    const reactBundlePath = path.join(root, 'node_modules', '@fortune-sheet', 'react', 'dist', distFile)
    const reactSource = readFileSync(reactBundlePath, 'utf8')
    assert.ok(
      reactSource.includes('history.inversePatches.some(function (patch)')
        && reactSource.includes('history.patches.some(function (patch)'),
      `react ${distFile} must symmetrically handle sheet rename patches in handleUndo/handleRedo`,
    )
  }

  console.log('test-excel-sheet-rename-formulas passed')
}

run().catch((err) => {
  console.error(err)
  process.exit(1)
})
