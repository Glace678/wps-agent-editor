import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import ExcelJS from 'exceljs'
import JSZip from 'jszip'
import {
  api,
  defaultContext,
  editSheetName,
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

function run(): void {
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

  // 3. Verify both ESM and CJS @fortune-sheet/core bundles contain the patched helpers
  for (const distFile of ['index.esm.js', 'index.js']) {
    const bundlePath = path.join(root, 'node_modules', '@fortune-sheet', 'core', 'dist', distFile)
    const source = readFileSync(bundlePath, 'utf8')
    assert.ok(
      source.includes('function formatSheetNameForFormula(name)'),
      `${distFile} must include formatSheetNameForFormula`,
    )
    assert.ok(
      source.includes('function rewriteFormulaSheetName(formula, oldName, newName)'),
      `${distFile} must include rewriteFormulaSheetName`,
    )
    assert.ok(
      source.includes('function renameSheetReferences(ctx, oldName, newName)'),
      `${distFile} must include renameSheetReferences`,
    )
    assert.ok(
      source.includes('delete sheetData.__waeWorkbookMetadata;'),
      `${distFile} must strip __waeWorkbookMetadata in copySheet`,
    )
    assert.ok(
      source.includes('sheetData.__copiedFromSheetId = sourceSheet.__copiedFromSheetId || sheetId;'),
      `${distFile} must record __copiedFromSheetId in copySheet`,
    )
  }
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

  // Probe P4 step 1: copy Sheet2 -> Sheet2(Copy)
  api.copySheet(ctx, sheet2.id!)
  const sheet2Copy = ctx.luckysheetfile.find((s) => s.name === 'Sheet2(Copy)')
  assert.ok(sheet2Copy && sheet2Copy.id, 'Sheet2(Copy) must be created by copySheet')
  assert.notEqual(sheet2Copy.id, sheet2.id, 'Sheet2(Copy) must receive a distinct sheet id')

  // Verify calcChain IDs rebound to newSheetId and __copiedFromSheetId recorded
  assert.ok(
    Array.isArray(sheet2Copy.calcChain) && sheet2Copy.calcChain.length >= 2,
    'Sheet2(Copy) must retain calcChain entries',
  )
  for (const entry of sheet2Copy.calcChain) {
    assert.equal(
      entry.id,
      sheet2Copy.id,
      'copied sheet calcChain entry id must be rebound to newSheetId',
    )
  }
  assert.equal(
    (sheet2Copy as unknown as Record<string, unknown>).__copiedFromSheetId,
    sheet2.id,
    'copied sheet must record __copiedFromSheetId',
  )
  assert.equal(
    (sheet2Copy as unknown as Record<string, unknown>).__waeWorkbookMetadata,
    undefined,
    'copied sheet must not carry __waeWorkbookMetadata',
  )

  // Copying sheets[0] must strip inherited __waeWorkbookMetadata while keeping it on sheets[0]
  api.copySheet(ctx, sheet1.id!)
  const sheet1Copy = ctx.luckysheetfile.find((s) => s.name === 'Sheet1(Copy)')
  assert.ok(sheet1Copy, 'Sheet1(Copy) must be created')
  assert.ok(
    (sheet1 as unknown as Record<string, unknown>).__waeWorkbookMetadata,
    'original sheets[0] must retain __waeWorkbookMetadata',
  )
  assert.equal(
    (sheet1Copy as unknown as Record<string, unknown>).__waeWorkbookMetadata,
    undefined,
    'copy of sheets[0] must strip __waeWorkbookMetadata',
  )
  // Remove Sheet1(Copy) so sheet order matches Probe P4 cleanly
  ctx.luckysheetfile = ctx.luckysheetfile.filter((s) => s.id !== sheet1Copy.id)
  ctx.luckysheetfile.forEach((s, idx) => {
    s.order = idx
  })

  // Probe P4 step 2: rename Sheet1 -> SrcData
  api.setSheetName(ctx, 'SrcData', { id: sheet1.id })
  assert.equal(sheet1.name, 'SrcData')
  assert.equal(sheet2.data![0][2]?.f, '=SrcData!A1')
  assert.equal(sheet2Copy.data![0][2]?.f, '=SrcData!A1')

  // Probe P4 step 3: edit Sheet2(Copy)!B1 = 500 -> assert Sheet2(Copy)!D1 === 1000, Sheet2!D1 untouched (200)
  editCellAndRecalc(ctx, sheet2Copy.id!, 0, 1, 500)
  assert.equal(sheet2Copy.data![0][3]?.v, 1000, 'Sheet2(Copy)!D1 must recalculate to 1000')
  assert.equal(sheet2.data![0][3]?.v, 200, 'Sheet2!D1 must remain 200')

  // Cross-sheet edit on renamed SrcData!A1 = 25 must recalculate both Sheet2!C1 and Sheet2(Copy)!C1
  editCellAndRecalc(ctx, sheet1.id!, 0, 0, 25)
  assert.equal(sheet2.data![0][2]?.v, 25, 'Sheet2!C1 must recalculate to 25')
  assert.equal(sheet2Copy.data![0][2]?.v, 25, 'Sheet2(Copy)!C1 must recalculate to 25')

  // Probe P4 step 4: export and assert 2 local TaxRate entries pointing to Sheet2!$A$1 and 'Sheet2(Copy)'!$A$1
  const exported = await sheetsToXlsxBuffer(ctx.luckysheetfile)
  const exportedZip = await JSZip.loadAsync(exported)
  const exportedWbXml = await exportedZip.file('xl/workbook.xml')!.async('string')
  assert.match(
    exportedWbXml,
    /<definedName name="TaxRate" localSheetId="1">Sheet2!\$A\$1<\/definedName>/,
    'original Sheet2 must retain local TaxRate pointing to Sheet2!$A$1',
  )
  assert.match(
    exportedWbXml,
    /<definedName name="TaxRate" localSheetId="2">'Sheet2\(Copy\)'!\$A\$1<\/definedName>/,
    'copied Sheet2(Copy) must have cloned local TaxRate pointing to \'Sheet2(Copy)\'!$A$1',
  )
  const taxRateMatches = exportedWbXml.match(/<definedName name="TaxRate"[^>]*>[^<]*<\/definedName>/g) ?? []
  assert.equal(taxRateMatches.length, 2, 'exported workbook must contain exactly 2 local TaxRate entries')

  // Single-pass rewrite must also update cross-sheet ref Sheet1 -> SrcData on both original and cloned local names
  assert.match(
    exportedWbXml,
    /<definedName name="NetFactor" localSheetId="1">Sheet2!\$A\$1\+SrcData!\$A\$1<\/definedName>/,
  )
  assert.match(
    exportedWbXml,
    /<definedName name="NetFactor" localSheetId="2">'Sheet2\(Copy\)'!\$A\$1\+SrcData!\$A\$1<\/definedName>/,
  )

  // Deleting original Sheet2 after copying must still preserve Sheet2(Copy)'s cloned local TaxRate
  const withoutOriginalSheet2 = ctx.luckysheetfile.filter((s) => s.id !== sheet2.id)
  const exportedAfterDelete = await sheetsToXlsxBuffer(withoutOriginalSheet2)
  const deletedZip = await JSZip.loadAsync(exportedAfterDelete)
  const deletedWbXml = await deletedZip.file('xl/workbook.xml')!.async('string')
  assert.match(
    deletedWbXml,
    /<definedName name="TaxRate" localSheetId="1">'Sheet2\(Copy\)'!\$A\$1<\/definedName>/,
    'copied sheet must retain cloned local TaxRate even after source sheet is deleted',
  )
  const taxRateAfterDelete = deletedWbXml.match(/<definedName name="TaxRate"[^>]*>[^<]*<\/definedName>/g) ?? []
  assert.equal(taxRateAfterDelete.length, 1)
}

async function main(): Promise<void> {
  run()
  await testCopySheetCalcChainAndLocalDefinedNames()
  console.log('test-excel-sheet-rename-formulas passed')
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
