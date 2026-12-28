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
  editSheetName,
  ensureSheetIndex,
  execFunctionGroup,
  execfunction,
  filterPatch,
  getSheetIndex,
  getcellrange,
  groupValuesRefresh,
  rewriteFormulaSheetNames,
  setCellValue,
  setFormulaCellInfoMap,
  type Cell,
  type CellMatrix,
  type Context,
  type Sheet,
} from '@fortune-sheet/core'
import {
  sheetsToXlsxBuffer,
  xlsxBufferToSheetsWithMetadata,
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

  // 3. Probe P3 (undo/redo cache rebuild), Probe P5 (3D refs), and Probe P4 (copySheet)
  runProbeP3UndoRedoFormulaCache()
  await runProbeP5ThreeDSheetRefs()
  await testCopySheetCalcChainAndLocalDefinedNames()

  // 4. Verify both ESM and CJS @fortune-sheet/core and @fortune-sheet/react bundles contain the patched helpers
  for (const distFile of ['index.esm.js', 'index.js']) {
    const bundlePath = path.join(root, 'node_modules', '@fortune-sheet', 'core', 'dist', distFile)
    const source = readFileSync(bundlePath, 'utf8')
    assert.ok(source.includes('THREE_D_SHEET_REF_REGEXP'), `${distFile} must include THREE_D_SHEET_REF_REGEXP`)
    assert.ok(source.includes('function formatSheetNameForFormula(name)'), `${distFile} must include formatSheetNameForFormula`)
    assert.ok(source.includes('function rewriteFormulaSheetNames(formula, renamedSheets, options)'), `${distFile} must include rewriteFormulaSheetNames`)
    assert.ok(source.includes('function rewriteFormulaSheetName(formula, oldName, newName)'), `${distFile} must include rewriteFormulaSheetName`)
    assert.ok(source.includes('function renameSheetReferences(ctx, oldName, newName)'), `${distFile} must include renameSheetReferences`)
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
