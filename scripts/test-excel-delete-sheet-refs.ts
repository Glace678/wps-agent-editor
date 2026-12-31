import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import ExcelJS from 'exceljs'
import JSZip from 'jszip'
import {
  api,
  defaultContext,
  deleteSheet,
  ensureSheetIndex,
  rewriteFormulaSheetNames,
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
import { asArrayBuffer } from '../src/lightweight-office/utils/xlsx-coordinates'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

function hydrateSheetMatrix(sheet: Sheet, rows = 20, cols = 10): CellMatrix {
  const matrix: CellMatrix = Array.from({ length: rows }, () =>
    Array.from({ length: cols }, () => null),
  )
  const calcChain: NonNullable<Sheet['calcChain']> = []
  for (const item of sheet.celldata ?? []) {
    if (item.r >= 0 && item.r < rows && item.c >= 0 && item.c < cols) {
      matrix[item.r][item.c] = item.v ?? null
      if (item.v?.f) {
        calcChain.push({
          r: item.r,
          c: item.c,
          id: sheet.id!,
          func: [true, item.v.v, item.v.f],
        })
      }
    }
  }
  sheet.data = matrix
  delete sheet.celldata
  if (calcChain.length > 0) {
    sheet.calcChain = calcChain
  }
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

async function readZipEntry(buffer: ArrayBuffer, entryPath: string): Promise<string> {
  const zip = await JSZip.loadAsync(buffer)
  const file = zip.file(entryPath)
  assert.ok(file, `missing ZIP entry: ${entryPath}`)
  return file.async('string')
}

async function buildDeleteSheetFixtureBuffer(): Promise<ArrayBuffer> {
  const wb = new ExcelJS.Workbook()

  const ws1 = wb.addWorksheet('Sheet1')
  ws1.getCell('D3').value = { formula: 'Sheet2!A1*100', result: 200 }
  ws1.getCell('E3').value = { formula: 'D3+1', result: 201 }
  ws1.getCell('A1').value = { formula: 'SUM(Sheet2!A1:B2)', result: 14 }
  ws1.getCell('A2').value = { formula: 'Sheet3!A1+10', result: 109 }
  ws1.getCell('A3').value = { formula: '"Sheet2!A1"', result: 'Sheet2!A1' }
  ws1.getCell('A4').value = { formula: 'Sheet20!A1', result: 777 }

  const ws2 = wb.addWorksheet('Sheet2')
  ws2.getCell('A1').value = 2
  ws2.getCell('B1').value = 3
  ws2.getCell('A2').value = 4
  ws2.getCell('B2').value = 5
  ws2.getCell('C1').value = { formula: 'A1*10', result: 20 }

  const ws3 = wb.addWorksheet('Sheet3')
  ws3.getCell('A1').value = 99

  const ws20 = wb.addWorksheet('Sheet20')
  ws20.getCell('A1').value = 777

  const rawBuf = await wb.xlsx.writeBuffer()
  const zip = await JSZip.loadAsync(rawBuf)
  let workbookXml = await zip.file('xl/workbook.xml')!.async('string')
  workbookXml = workbookXml.replace(
    '</sheets>',
    '</sheets><definedNames>'
      + '<definedName name="Sheet1Local" localSheetId="0">Sheet1!$A$1</definedName>'
      + '<definedName name="TaxRate" localSheetId="1">Sheet2!$A$1</definedName>'
      + '<definedName name="GlobalSheet2Ref">Sheet2!$A$1:$B$2</definedName>'
      + '<definedName name="GlobalSheet3Ref">Sheet3!$A$1</definedName>'
      + '<definedName name="GlobalStringGuard">IF(Sheet2!$A$1&gt;0,"Sheet2!A1",Sheet3!$A$1)</definedName>'
      + '</definedNames>',
  )
  zip.file('xl/workbook.xml', workbookXml)

  return asArrayBuffer(await zip.generateAsync({ type: 'arraybuffer' }))
}

async function testProbeP6DeleteSheetAndRenameCollision(): Promise<void> {
  const fixture = await buildDeleteSheetFixtureBuffer()
  const importedSheets = await xlsxBufferToSheets(fixture)
  assert.equal(importedSheets.length, 4)

  const ctx = mountWorkbook(importedSheets)
  const sheet1 = ctx.luckysheetfile.find((s) => s.name === 'Sheet1')!
  const sheet2 = ctx.luckysheetfile.find((s) => s.name === 'Sheet2')!
  const sheet3 = ctx.luckysheetfile.find((s) => s.name === 'Sheet3')!

  const deletedSheetFormulaKey = `r0c2i${sheet2.id}`
  assert.ok(
    ctx.formulaCache.formulaCellInfoMap?.[deletedSheetFormulaKey],
    'Sheet2 formula cell should be registered in formulaCellInfoMap before deletion',
  )

  // Step 1: Delete Sheet2
  api.deleteSheet(ctx, { id: sheet2.id })
  assert.equal(ctx.luckysheetfile.length, 3)

  const s1Data = sheet1.data!
  // Cross-sheet formula references to deleted Sheet2 must become #REF! and evaluate to #REF!
  assert.equal(s1Data[2][3]?.f, '=#REF!*100', 'Sheet1!D3 formula must invalidate Sheet2!A1 to #REF!')
  assert.equal(s1Data[2][3]?.v, '#REF!', 'Sheet1!D3 value must recalculate to #REF!')
  assert.equal(s1Data[2][3]?.m, '#REF!', 'Sheet1!D3 display text must recalculate to #REF!')
  assert.equal(s1Data[2][4]?.v, '#REF!', 'Downstream dependent Sheet1!E3 must recalculate to #REF!')
  assert.equal(s1Data[0][0]?.f, '=SUM(#REF!)', 'Range ref Sheet2!A1:B2 must collapse to #REF!')
  assert.equal(s1Data[0][0]?.v, '#REF!', 'Sheet1!A1 value must recalculate to #REF!')

  // Unaffected formulas, string literals, and substring sheet names must stay intact
  assert.equal(s1Data[1][0]?.f, '=Sheet3!A1+10')
  assert.equal(s1Data[2][0]?.f, '="Sheet2!A1"')
  assert.equal(s1Data[3][0]?.f, '=Sheet20!A1')

  // formulaCellInfoMap must no longer contain stale entries for deleted Sheet2
  const remainingKeys = Object.keys(ctx.formulaCache.formulaCellInfoMap ?? {})
  assert.equal(
    remainingKeys.some((k) => k.endsWith(`i${sheet2.id}`)),
    false,
    'formulaCellInfoMap must not retain entries from deleted Sheet2',
  )

  // Step 2: Rename Sheet3 -> Sheet2 (same name as deleted sheet!)
  api.setSheetName(ctx, 'Sheet2', { id: sheet3.id })

  // Sheet1!D3 must remain #REF! and MUST NOT silently rebind onto renamed Sheet3
  assert.equal(s1Data[2][3]?.f, '=#REF!*100')
  assert.equal(s1Data[2][3]?.v, '#REF!')
  // Sheet1!A2 (which originally referenced Sheet3) must follow the rename to Sheet2
  assert.equal(s1Data[1][0]?.f, '=Sheet2!A1+10')
  assert.equal(s1Data[1][0]?.v, 109)

  // Step 3: Export to XLSX and verify definedNames
  const exported = await sheetsToXlsxBuffer(ctx.luckysheetfile)
  const wbXml = await readZipEntry(exported, 'xl/workbook.xml')
  assert.ok(
    !wbXml.includes('name="TaxRate"'),
    'Deleted Sheet2 local definedName TaxRate must be dropped, not silently rebound to renamed Sheet3->Sheet2',
  )
  assert.match(wbXml, /<definedName name="Sheet1Local" localSheetId="0">Sheet1!\$A\$1<\/definedName>/)
  assert.match(wbXml, /<definedName name="GlobalSheet2Ref">#REF!<\/definedName>/)
  assert.match(wbXml, /<definedName name="GlobalSheet3Ref">Sheet2!\$A\$1<\/definedName>/)
  assert.match(
    wbXml,
    /<definedName name="GlobalStringGuard">IF\(#REF!&gt;0,"Sheet2!A1",Sheet2!\$A\$1\)<\/definedName>/,
  )
}

async function testProbeP9DeleteFirstSheetPreservesMetadataWithoutOptions(): Promise<void> {
  const fixture = await buildDeleteSheetFixtureBuffer()
  const importedSheets = await xlsxBufferToSheets(fixture)

  // Case A: Delete Sheet1 via deleteSheet and export WITHOUT options.workbookMetadata
  const ctx = mountWorkbook(importedSheets)
  const sheet1Id = ctx.luckysheetfile[0].id!
  deleteSheet(ctx, sheet1Id)
  assert.equal(ctx.luckysheetfile.length, 3)
  assert.equal(ctx.luckysheetfile[0].name, 'Sheet2')

  const exported = await sheetsToXlsxBuffer(ctx.luckysheetfile)
  const wbXml = await readZipEntry(exported, 'xl/workbook.xml')
  assert.ok(!wbXml.includes('name="Sheet1Local"'), 'Deleted Sheet1 local definedName must be dropped')
  assert.match(wbXml, /<definedName name="TaxRate" localSheetId="0">Sheet2!\$A\$1<\/definedName>/)
  assert.match(wbXml, /<definedName name="GlobalSheet2Ref">Sheet2!\$A\$1:\$B\$2<\/definedName>/)
  assert.match(wbXml, /<definedName name="GlobalSheet3Ref">Sheet3!\$A\$1<\/definedName>/)

  // Case B: Simulate legacy single-carrier sheet[0]-only attachment; deleteSheet must migrate it
  const ctxSingleCarrier = mountWorkbook(importedSheets)
  for (let i = 1; i < ctxSingleCarrier.luckysheetfile.length; i += 1) {
    delete (ctxSingleCarrier.luckysheetfile[i] as Record<string, unknown>).__waeWorkbookMetadata
  }
  deleteSheet(ctxSingleCarrier, ctxSingleCarrier.luckysheetfile[0].id!)
  assert.ok(
    (ctxSingleCarrier.luckysheetfile[0] as Record<string, unknown>).__waeWorkbookMetadata,
    'deleteSheet must migrate __waeWorkbookMetadata to remaining luckysheetfile[0]',
  )
  const exportedMigrated = await sheetsToXlsxBuffer(ctxSingleCarrier.luckysheetfile)
  const wbXmlMigrated = await readZipEntry(exportedMigrated, 'xl/workbook.xml')
  assert.match(wbXmlMigrated, /<definedName name="TaxRate" localSheetId="0">Sheet2!\$A\$1<\/definedName>/)
  assert.match(wbXmlMigrated, /<definedName name="GlobalSheet2Ref">Sheet2!\$A\$1:\$B\$2<\/definedName>/)
}

function testQuotedSheetAndSpecialRefTargets(): void {
  const makeCell = (v: number, f?: string): Cell => ({
    v,
    m: String(v),
    ct: { fa: 'General', t: 'n' },
    ...(f ? { f } : {}),
  })

  const ctx = mountWorkbook([
    {
      id: 's-main',
      name: 'Main',
      order: 0,
      celldata: [
        { r: 0, c: 0, v: makeCell(10, "='O''Brien Data'!$A$1:$B$5+1") },
        { r: 1, c: 0, v: makeCell(20, "=SUM('O''Brien Data'!A:C)") },
        { r: 2, c: 0, v: makeCell(30, "=SUM('O''Brien Data'!1:5)") },
        { r: 3, c: 0, v: makeCell(40, "='O''Brien Data'!A1_Rate*2") },
      ],
    },
    {
      id: 's-obrien',
      name: "O'Brien Data",
      order: 1,
      celldata: [{ r: 0, c: 0, v: makeCell(5) }],
    },
  ])

  deleteSheet(ctx, 's-obrien')
  const mainData = ctx.luckysheetfile[0].data!
  assert.equal(mainData[0][0]?.f, '=#REF!+1')
  assert.equal(mainData[0][0]?.v, '#REF!')
  assert.equal(mainData[1][0]?.f, '=SUM(#REF!)')
  assert.equal(mainData[1][0]?.v, '#REF!')
  assert.equal(mainData[2][0]?.f, '=SUM(#REF!)')
  assert.equal(mainData[2][0]?.v, '#REF!')
  assert.equal(mainData[3][0]?.f, '=#REF!*2')
  assert.equal(mainData[3][0]?.v, '#REF!')
}

async function buildThreeDDeleteFixtureBuffer(): Promise<ArrayBuffer> {
  const wb = new ExcelJS.Workbook()

  const wsSummary = wb.addWorksheet('Summary')
  wsSummary.getCell('A1').value = { formula: 'SUM(Sheet1:Sheet3!A1)', result: 60 }
  wsSummary.getCell('A2').value = { formula: "SUM('Sheet 1:Sheet3'!A1)", result: 65 }
  wsSummary.getCell('A3').value = { formula: "SUM('Sheet 1':Sheet3!A1)", result: 65 }
  wsSummary.getCell('A4').value = { formula: "SUM(Sheet1:'Sheet 4'!A1)", result: 100 }

  const ws1 = wb.addWorksheet('Sheet1')
  ws1.getCell('A1').value = 10

  const ws1Spaced = wb.addWorksheet('Sheet 1')
  ws1Spaced.getCell('A1').value = 15

  const ws2 = wb.addWorksheet('Sheet2')
  ws2.getCell('A1').value = 20

  const ws3 = wb.addWorksheet('Sheet3')
  ws3.getCell('A1').value = 30

  const ws4 = wb.addWorksheet('Sheet 4')
  ws4.getCell('A1').value = 40

  const rawBuf = await wb.xlsx.writeBuffer()
  const zip = await JSZip.loadAsync(rawBuf)
  let workbookXml = await zip.file('xl/workbook.xml')!.async('string')
  workbookXml = workbookXml.replace(
    '</sheets>',
    '</sheets><definedNames>'
      + '<definedName name="Span3D">SUM(Sheet1:Sheet3!$A$1)</definedName>'
      + "<definedName name=\"Span3DQuoted\">SUM('Sheet 1:Sheet3'!$A$1)</definedName>"
      + '</definedNames>',
  )
  zip.file('xl/workbook.xml', workbookXml)

  return asArrayBuffer(await zip.generateAsync({ type: 'arraybuffer' }))
}

async function testThreeDSheetRefInvalidationOnDelete(): Promise<void> {
  // Direct rewriteFormulaSheetNames coverage across all three 3D syntax variants
  assert.equal(
    rewriteFormulaSheetNames('=SUM(Sheet1:Sheet3!A1)', null, { deletedSheetNames: ['Sheet3'] }),
    '=SUM(#REF!)',
  )
  assert.equal(
    rewriteFormulaSheetNames('=SUM(Sheet1:Sheet3!A1)', null, { deletedSheetNames: ['sheet1'] }),
    '=SUM(#REF!)',
  )
  assert.equal(
    rewriteFormulaSheetNames('=SUM(Sheet1:Sheet3!A1)', null, { deletedSheetNames: ['Sheet2'] }),
    '=SUM(Sheet1:Sheet3!A1)',
  )
  assert.equal(
    rewriteFormulaSheetNames("=SUM('Sheet 1:Sheet3'!A1:B2)", null, { deletedSheetNames: ['Sheet3'] }),
    '=SUM(#REF!)',
  )
  assert.equal(
    rewriteFormulaSheetNames("=SUM('Sheet 1:Sheet3'!A1:B2)", null, { deletedSheetNames: ['Sheet 1'] }),
    '=SUM(#REF!)',
  )
  assert.equal(
    rewriteFormulaSheetNames("=SUM('Sheet 1':Sheet3!A1)", null, { deletedSheetNames: ['Sheet3'] }),
    '=SUM(#REF!)',
  )
  assert.equal(
    rewriteFormulaSheetNames("=SUM('Sheet 1':'Sheet 3'!$A$1)", null, { deletedSheetNames: ['Sheet 3'] }),
    '=SUM(#REF!)',
  )
  assert.equal(
    rewriteFormulaSheetNames("=SUM(Sheet1:'Sheet 3'!$A$1)", null, { deletedSheetNames: ['Sheet 3'] }),
    '=SUM(#REF!)',
  )
  // Guardrails: string literals and external workbook 3D refs remain untouched
  assert.equal(
    rewriteFormulaSheetNames('="Sheet1:Sheet3!A1"', null, { deletedSheetNames: ['Sheet3'] }),
    '="Sheet1:Sheet3!A1"',
  )
  assert.equal(
    rewriteFormulaSheetNames("=SUM('[Book.xlsx]Sheet1:Sheet3'!A1)", null, { deletedSheetNames: ['Sheet3'] }),
    "=SUM('[Book.xlsx]Sheet1:Sheet3'!A1)",
  )
  // Control: endpoint rename without deletion still rewrites 3D endpoints normally
  assert.equal(
    rewriteFormulaSheetNames('=SUM(Sheet1:Sheet3!A1)', new Map([['Sheet3', 'Sheet 3']])),
    "=SUM('Sheet1:Sheet 3'!A1)",
  )
  assert.equal(
    rewriteFormulaSheetNames("=SUM('Sheet 1:Sheet3'!A1)", new Map([['Sheet3', 'Sheet 3']])),
    "=SUM('Sheet 1:Sheet 3'!A1)",
  )

  // End-to-end: delete Sheet3, then rename Sheet 4 -> Sheet3 (must not hijack formulas or Span3D)
  const fixture = await buildThreeDDeleteFixtureBuffer()
  const importedSheets = await xlsxBufferToSheets(fixture)
  const ctx = mountWorkbook(importedSheets)
  const summary = ctx.luckysheetfile.find((s) => s.name === 'Summary')!
  const sheet3 = ctx.luckysheetfile.find((s) => s.name === 'Sheet3')!
  const sheet4 = ctx.luckysheetfile.find((s) => s.name === 'Sheet 4')!

  api.deleteSheet(ctx, { id: sheet3.id })
  const summaryData = summary.data!
  assert.equal(summaryData[0][0]?.f, '=SUM(#REF!)')
  assert.equal(summaryData[0][0]?.v, '#REF!')
  assert.equal(summaryData[1][0]?.f, '=SUM(#REF!)')
  assert.equal(summaryData[1][0]?.v, '#REF!')
  assert.equal(summaryData[2][0]?.f, '=SUM(#REF!)')
  assert.equal(summaryData[2][0]?.v, '#REF!')
  assert.equal(summaryData[3][0]?.f, "=SUM(Sheet1:'Sheet 4'!A1)")

  // Renaming Sheet 4 -> Sheet3 must not rebind invalidated 3D refs, while valid 3D endpoint rewrites
  api.setSheetName(ctx, 'Sheet3', { id: sheet4.id })
  assert.equal(summaryData[0][0]?.f, '=SUM(#REF!)')
  assert.equal(summaryData[0][0]?.v, '#REF!')
  assert.equal(summaryData[1][0]?.f, '=SUM(#REF!)')
  assert.equal(summaryData[1][0]?.v, '#REF!')
  assert.equal(summaryData[2][0]?.f, '=SUM(#REF!)')
  assert.equal(summaryData[2][0]?.v, '#REF!')
  assert.equal(summaryData[3][0]?.f, '=SUM(Sheet1:Sheet3!A1)')

  const exported = await sheetsToXlsxBuffer(ctx.luckysheetfile)
  const wbXml = await readZipEntry(exported, 'xl/workbook.xml')
  assert.match(wbXml, /<definedName name="Span3D">SUM\(#REF!\)<\/definedName>/)
  assert.match(wbXml, /<definedName name="Span3DQuoted">SUM\(#REF!\)<\/definedName>/)
}

function testBothCoreBundlesPatched(): void {
  for (const distFile of ['index.esm.js', 'index.js']) {
    const bundlePath = path.join(root, 'node_modules', '@fortune-sheet', 'core', 'dist', distFile)
    const source = readFileSync(bundlePath, 'utf8')
    assert.ok(
      source.includes('function invalidateFormulaSheetName(formula, deletedName)'),
      `${distFile} must include invalidateFormulaSheetName`,
    )
    assert.ok(
      source.includes('function invalidateDeletedSheetReferences(ctx, deletedName)'),
      `${distFile} must include invalidateDeletedSheetReferences`,
    )
    assert.ok(
      source.includes('deletedByLower.has(qStartLower) || deletedByLower.has(qEndLower)')
        && source.includes('deletedByLower.has(splitStartLower) || deletedByLower.has(splitEndLower)')
        && source.includes('deletedByLower.has(spanStartLower) || deletedByLower.has(spanEndLower)'),
      `${distFile} must invalidate 3D cross-sheet references when an endpoint sheet is deleted`,
    )
  }
}

async function main(): Promise<void> {
  await testProbeP6DeleteSheetAndRenameCollision()
  await testProbeP9DeleteFirstSheetPreservesMetadataWithoutOptions()
  testQuotedSheetAndSpecialRefTargets()
  await testThreeDSheetRefInvalidationOnDelete()
  testBothCoreBundlesPatched()
  console.log('test-excel-delete-sheet-refs passed')
}

main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
