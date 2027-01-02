import assert from 'node:assert/strict'
import ExcelJS from 'exceljs'
import JSZip from 'jszip'
import {
  sheetsToXlsxBuffer,
  xlsxBufferToSheets,
  xlsxBufferToSheetsWithMetadata,
  type CseArrayFormulaMeta,
} from '../src/lightweight-office/utils/xlsx-convert'
import { asArrayBuffer } from '../src/lightweight-office/utils/xlsx-coordinates'
import {
  clearWorkbookSheetsCache,
  getCachedWorkbookEntry,
  setCachedWorkbookSheets,
} from '../src/lightweight-office/utils/xlsx-workbook-cache'
import type { Cell, Sheet } from '@fortune-sheet/core'

type CellWithCse = Cell & { cseArrayFormula?: CseArrayFormulaMeta }

const EXCEL_365_ERRORS = [
  '#SPILL!',
  '#CALC!',
  '#FIELD!',
  '#CONNECT!',
  '#BLOCKED!',
  '#UNKNOWN!',
  '#GETTING_DATA',
] as const

const LEGACY_ERRORS = [
  '#N/A',
  '#DIV/0!',
  '#REF!',
  '#NAME?',
  '#NULL!',
  '#VALUE!',
  '#NUM!',
] as const

async function buildComplexFixtureBuffer(): Promise<ArrayBuffer> {
  const wb = new ExcelJS.Workbook()
  const ws1 = wb.addWorksheet('Formulas')
  ws1.getCell('A1').value = 10
  ws1.getCell('A2').value = 20
  ws1.getCell('A3').value = 30
  ws1.getCell('B1').value = 2
  ws1.getCell('B2').value = 3
  ws1.getCell('B3').value = 4
  ws1.getCell('C1').value = { formula: 'SUM(MyNums)', result: 60 }
  ws1.getCell('G1').value = { formula: 'SUM(A1:A3*B1:B3)', result: 200 }
  ws1.getCell('G2').value = { formula: 'A1:A3*B1:B3', result: 20 }
  ws1.getCell('G3').value = 60
  ws1.getCell('G4').value = 120

  const allErrors = [...EXCEL_365_ERRORS, ...LEGACY_ERRORS]
  allErrors.forEach((_token, idx) => {
    const row = idx + 1
    ws1.getCell(row, 8).value = { error: '#N/A' } // Col H: standalone error placeholder
    ws1.getCell(row, 9).value = { formula: `ERR_FN(${row})`, result: { error: '#N/A' } } // Col I: formula error placeholder
  })

  const ws2 = wb.addWorksheet('Rates')
  ws2.getCell('A1').value = 0.15

  const rawBuf = await wb.xlsx.writeBuffer()
  const zip = await JSZip.loadAsync(rawBuf)

  // Inject global + sheet-scoped definedNames (with XML special characters & hidden flag).
  let workbookXml = await zip.file('xl/workbook.xml')!.async('string')
  workbookXml = workbookXml.replace(
    '</sheets>',
    '</sheets><definedNames>'
      + '<definedName name="MyNums">Formulas!$A$1:$A$3</definedName>'
      + '<definedName name="LocalRate" localSheetId="1" hidden="1" comment="Tax &lt;rate&gt; &amp; &quot;fee&quot;">Rates!$A$1</definedName>'
      + '<definedName name="ComplexExpr">IF(Formulas!$A$1&gt;5,"Formulas!A1",0)</definedName>'
      + '</definedNames>',
  )
  zip.file('xl/workbook.xml', workbookXml)

  // Inject CSE array attributes and Excel 365 / legacy error tokens.
  let sheet1Xml = await zip.file('xl/worksheets/sheet1.xml')!.async('string')
  sheet1Xml = sheet1Xml.replace(
    '<f>SUM(A1:A3*B1:B3)</f>',
    '<f t="array" ref="G1">SUM(A1:A3*B1:B3)</f>',
  )
  sheet1Xml = sheet1Xml.replace(
    '<f>A1:A3*B1:B3</f>',
    '<f t="array" ref="G2:G4">A1:A3*B1:B3</f>',
  )
  allErrors.forEach((token, idx) => {
    const row = idx + 1
    sheet1Xml = sheet1Xml.replace(
      `<c r="H${row}" t="e"><v>#N/A</v></c>`,
      `<c r="H${row}" t="e"><v>${token}</v></c>`,
    )
    sheet1Xml = sheet1Xml.replace(
      `<c r="I${row}" t="e"><f>ERR_FN(${row})</f><v>#N/A</v></c>`,
      `<c r="I${row}" t="e"><f>ERR_FN(${row})</f><v>${token}</v></c>`,
    )
  })
  zip.file('xl/worksheets/sheet1.xml', sheet1Xml)

  return asArrayBuffer(await zip.generateAsync({ type: 'arraybuffer' }))
}

async function readZipEntry(buffer: ArrayBuffer, entryPath: string): Promise<string> {
  const zip = await JSZip.loadAsync(buffer)
  const file = zip.file(entryPath)
  assert.ok(file, `missing ZIP entry: ${entryPath}`)
  return file.async('string')
}

async function testDirectRoundTrip(): Promise<void> {
  const fixture = await buildComplexFixtureBuffer()
  const sheets = await xlsxBufferToSheets(fixture)
  assert.equal(sheets.length, 2)

  // Verify CSE array metadata captured without changing cell.f display text.
  const g1 = sheets[0].celldata?.find((c) => c.r === 0 && c.c === 6)?.v as CellWithCse | undefined
  assert.ok(g1, 'G1 cell should be imported')
  assert.equal(g1.f, '=SUM(A1:A3*B1:B3)')
  assert.deepEqual(g1.cseArrayFormula, { formula: 'SUM(A1:A3*B1:B3)', ref: 'G1' })

  const g2 = sheets[0].celldata?.find((c) => c.r === 1 && c.c === 6)?.v as CellWithCse | undefined
  assert.ok(g2, 'G2 cell should be imported')
  assert.equal(g2.f, '=A1:A3*B1:B3')
  assert.deepEqual(g2.cseArrayFormula, { formula: 'A1:A3*B1:B3', ref: 'G2:G4' })

  // Verify Excel 365 and legacy errors imported with ct.t === 'e'.
  const allErrors = [...EXCEL_365_ERRORS, ...LEGACY_ERRORS]
  allErrors.forEach((token, idx) => {
    const plain = sheets[0].celldata?.find((c) => c.r === idx && c.c === 7)?.v
    assert.ok(plain, `H${idx + 1} (${token}) should be imported`)
    assert.equal(plain.ct?.t, 'e', `H${idx + 1} (${token}) ct.t should be 'e'`)
    assert.equal(plain.v, token, `H${idx + 1} (${token}) value mismatch`)
    assert.equal(plain.m, token, `H${idx + 1} (${token}) display text mismatch`)

    const formulaErr = sheets[0].celldata?.find((c) => c.r === idx && c.c === 8)?.v
    assert.ok(formulaErr, `I${idx + 1} (${token}) should be imported`)
    assert.equal(formulaErr.ct?.t, 'e', `I${idx + 1} (${token}) ct.t should be 'e'`)
    assert.equal(formulaErr.v, token, `I${idx + 1} (${token}) value mismatch`)
    assert.equal(formulaErr.f, `=ERR_FN(${idx + 1})`, `I${idx + 1} formula mismatch`)
  })

  // Export directly via sheetsToXlsxBuffer(sheets) (carrier fallback path).
  const exported = await sheetsToXlsxBuffer(sheets)
  const exportedWbXml = await readZipEntry(exported, 'xl/workbook.xml')
  assert.match(exportedWbXml, /<definedNames>[\s\S]*<\/definedNames>/)
  assert.match(exportedWbXml, /<definedName name="MyNums">Formulas!\$A\$1:\$A\$3<\/definedName>/)
  assert.match(
    exportedWbXml,
    /<definedName name="LocalRate" localSheetId="1" hidden="1" comment="Tax &lt;rate&gt; &amp; &quot;fee&quot;">Rates!\$A\$1<\/definedName>/,
  )
  assert.match(
    exportedWbXml,
    /<definedName name="ComplexExpr">IF\(Formulas!\$A\$1&gt;5,"Formulas!A1",0\)<\/definedName>/,
  )

  const exportedSheet1Xml = await readZipEntry(exported, 'xl/worksheets/sheet1.xml')
  assert.match(exportedSheet1Xml, /<f t="array" ref="G1">SUM\(A1:A3\*B1:B3\)<\/f>/)
  assert.match(exportedSheet1Xml, /<f t="array" ref="G2:G4">A1:A3\*B1:B3<\/f>/)

  allErrors.forEach((token, idx) => {
    const row = idx + 1
    const escapedToken = token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    assert.match(
      exportedSheet1Xml,
      new RegExp(`<c r="H${row}"(?:\\s+s="\\d+")?\\s+t="e"><v>${escapedToken}</v></c>`),
      `exported H${row} must serialize ${token} with t="e"`,
    )
    assert.match(
      exportedSheet1Xml,
      new RegExp(`<c r="I${row}"(?:\\s+s="\\d+")?\\s+t="e"><f>ERR_FN\\(${row}\\)</f><v>${escapedToken}</v></c>`),
      `exported I${row} must serialize formula error ${token} with t="e"`,
    )
    assert.doesNotMatch(
      exportedSheet1Xml,
      new RegExp(`<c r="H${row}"[^>]*\\bt="str"`),
      `exported H${row} must not downgrade ${token} to t="str"`,
    )
  })

  // Second round-trip: re-import exported buffer and verify lossless preservation.
  const reimported = await xlsxBufferToSheetsWithMetadata(exported)
  assert.equal(reimported.definedNames?.length, 3)
  assert.equal(reimported.definedNames?.[0].name, 'MyNums')
  assert.equal(reimported.definedNames?.[0].formula, 'Formulas!$A$1:$A$3')
  assert.equal(reimported.definedNames?.[1].name, 'LocalRate')
  assert.equal(reimported.definedNames?.[1].localSheetId, 1)
  assert.equal(reimported.definedNames?.[1].hidden, true)
  assert.equal(reimported.definedNames?.[1].comment, 'Tax <rate> & "fee"')
  assert.equal(reimported.definedNames?.[2].formula, 'IF(Formulas!$A$1>5,"Formulas!A1",0)')

  const g1Reimported = reimported.sheets[0].celldata?.find((c) => c.r === 0 && c.c === 6)?.v as CellWithCse | undefined
  assert.deepEqual(g1Reimported?.cseArrayFormula, { formula: 'SUM(A1:A3*B1:B3)', ref: 'G1' })
  allErrors.forEach((token, idx) => {
    const plain = reimported.sheets[0].celldata?.find((c) => c.r === idx && c.c === 7)?.v
    assert.equal(plain?.ct?.t, 'e', `re-imported H${idx + 1} (${token}) ct.t must stay 'e'`)
    assert.equal(plain?.v, token, `re-imported H${idx + 1} (${token}) value must stay intact`)
  })
}

async function testSheetReorderRenameDeleteAndExplicitMetadata(): Promise<void> {
  const fixture = await buildComplexFixtureBuffer()
  const imported = await xlsxBufferToSheetsWithMetadata(fixture)
  assert.ok(imported.workbookMetadata?.definedNames?.length === 3)

  // Strip the carrier property to simulate FortuneSheet returning fresh Sheet objects.
  const strippedSheets = imported.sheets.map((sheet) => {
    const clone = { ...sheet } as Record<string, unknown>
    delete clone.__waeWorkbookMetadata
    return clone as typeof sheet
  })

  // 1. Reorder sheets (Rates -> order 0, Formulas -> order 1) AND rename Formulas -> "My Calc".
  const reorderedAndRenamed = [
    { ...strippedSheets[0], name: 'My Calc', order: 1 },
    { ...strippedSheets[1], order: 0 },
  ]
  const exported1 = await sheetsToXlsxBuffer(reorderedAndRenamed, {
    workbookMetadata: imported.workbookMetadata,
  })
  const wbXml1 = await readZipEntry(exported1, 'xl/workbook.xml')
  // Rates is now at index 0 -> localSheetId must remap from 1 to 0.
  assert.match(wbXml1, /<definedName name="LocalRate" localSheetId="0" hidden="1"/)
  // Formulas renamed to "My Calc" -> formula references rewritten with quotes, string literal untouched!
  assert.match(wbXml1, /<definedName name="MyNums">'My Calc'!\$A\$1:\$A\$3<\/definedName>/)
  assert.match(
    wbXml1,
    /<definedName name="ComplexExpr">IF\('My Calc'!\$A\$1&gt;5,"Formulas!A1",0\)<\/definedName>/,
  )

  // 2. Delete the Rates sheet -> sheet-scoped LocalRate must be dropped safely, global MyNums kept.
  const deletedRates = [{ ...strippedSheets[0], order: 0 }]
  const exported2 = await sheetsToXlsxBuffer(deletedRates, {
    workbookMetadata: imported.workbookMetadata,
  })
  const wbXml2 = await readZipEntry(exported2, 'xl/workbook.xml')
  assert.match(wbXml2, /<definedName name="MyNums">Formulas!\$A\$1:\$A\$3<\/definedName>/)
  assert.ok(!wbXml2.includes('LocalRate'), 'definedName scoped to deleted sheet must be dropped')

  // 3. Editing a CSE array cell's formula to a normal formula must drop t="array".
  const editedSheets = structuredClone(imported.sheets)
  const g1Entry = editedSheets[0].celldata?.find((c) => c.r === 0 && c.c === 6)
  assert.ok(g1Entry?.v)
  g1Entry.v.f = '=SUM(A1:A3)'
  const exported3 = await sheetsToXlsxBuffer(editedSheets, {
    workbookMetadata: imported.workbookMetadata,
  })
  const sheet1Xml3 = await readZipEntry(exported3, 'xl/worksheets/sheet1.xml')
  assert.ok(
    sheet1Xml3.includes('<f>SUM(A1:A3)</f>'),
    'edited CSE formula must serialize as a regular formula without t="array"',
  )
  assert.ok(
    !sheet1Xml3.includes('<f t="array" ref="G1">SUM(A1:A3)</f>'),
    'edited CSE formula must not retain stale t="array" attribute',
  )
}

async function testWorkbookCachePreservesMetadata(): Promise<void> {
  clearWorkbookSheetsCache()
  const fixture = await buildComplexFixtureBuffer()
  const imported = await xlsxBufferToSheetsWithMetadata(fixture)
  const stat = { exists: true, size: fixture.byteLength, modifiedAt: 1700000000000 }

  setCachedWorkbookSheets('/tmp/defined-names-cache-test.xlsx', stat, imported.sheets, 'fp-1', {
    hasUnsupportedCharts: false,
    unsupportedChartCount: 0,
    workbookMetadata: imported.workbookMetadata,
  })

  const hit1 = getCachedWorkbookEntry('/tmp/defined-names-cache-test.xlsx', stat)
  assert.ok(hit1?.workbookMetadata?.definedNames?.length === 3)
  // Mutating returned metadata must not mutate the cached snapshot.
  hit1.workbookMetadata.definedNames[0].name = 'Mutated'

  const hit2 = getCachedWorkbookEntry('/tmp/defined-names-cache-test.xlsx', stat)
  assert.equal(hit2?.workbookMetadata?.definedNames?.[0].name, 'MyNums')
  clearWorkbookSheetsCache()
}

async function testChartsheetLocalSheetIdAndPrintAreaMerge(): Promise<void> {
  const wb = new ExcelJS.Workbook()
  const ws1 = wb.addWorksheet('Data1')
  const ws2 = wb.addWorksheet('Data2')
  ws1.getCell('A1').value = 10
  ws2.getCell('A1').value = 20
  const baseBuf = Buffer.from(await wb.xlsx.writeBuffer())
  const zip = await JSZip.loadAsync(baseBuf)
  zip.file(
    'xl/chartsheets/sheet1.xml',
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><chartsheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"/>',
  )
  const wbXml = await zip.file('xl/workbook.xml')!.async('string')
  const withChartAndNames = wbXml
    .replace('<sheets>', '<sheets><sheet name="Chart1" sheetId="99" r:id="rIdChart1"/>')
    .replace(
      '</workbook>',
      '<definedNames>'
        + '<definedName name="ChartScoped" localSheetId="0">Data1!$A$1</definedName>'
        + '<definedName name="Data1Scoped" localSheetId="1">Data1!$A$1</definedName>'
        + '<definedName name="Data2Scoped" localSheetId="2">Data2!$A$1</definedName>'
        + '<definedName name="_xlnm.Print_Area" localSheetId="1">Data1!$A$1:$A$1</definedName>'
        + '</definedNames></workbook>',
    )
  zip.file('xl/workbook.xml', withChartAndNames)
  const relsXml = await zip.file('xl/_rels/workbook.xml.rels')!.async('string')
  zip.file(
    'xl/_rels/workbook.xml.rels',
    relsXml.replace(
      '</Relationships>',
      '<Relationship Id="rIdChart1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/chartsheet" Target="chartsheets/sheet1.xml"/></Relationships>',
    ),
  )
  const buf = Uint8Array.from(await zip.generateAsync({ type: 'uint8array' })).buffer
  const imported = await xlsxBufferToSheetsWithMetadata(buf)
  const names = imported.definedNames ?? []
  assert.equal(names.some((n) => n.name === 'ChartScoped'), false, 'chartsheet-scoped definedName must be dropped')
  const d1 = names.find((n) => n.name === 'Data1Scoped')
  const d2 = names.find((n) => n.name === 'Data2Scoped')
  assert.equal(d1?.localSheetId, 0)
  assert.equal(d1?.localSheetRefName, 'Data1')
  assert.equal(d2?.localSheetId, 1)
  assert.equal(d2?.localSheetRefName, 'Data2')

  // Resolved definedName Print_Area on Data1 takes precedence over stale pageSetup.printArea,
  // while Data2's new pageSetup.printArea (absent from definedNames) is preserved alongside Data1Scoped/Data2Scoped.
  ;(imported.sheets[0] as Sheet & { pageSetup?: { printArea?: string } }).pageSetup = { printArea: 'A1:B2' }
  ;(imported.sheets[1] as Sheet & { pageSetup?: { printArea?: string } }).pageSetup = { printArea: 'A1:B2' }
  const exported = await sheetsToXlsxBuffer(imported.sheets, { workbookMetadata: imported.workbookMetadata })
  const exportedWbXml = await readZipEntry(exported, 'xl/workbook.xml')
  assert.ok(exportedWbXml.includes('name="Data1Scoped" localSheetId="0"'))
  assert.ok(exportedWbXml.includes('name="Data2Scoped" localSheetId="1"'))
  assert.ok(
    exportedWbXml.includes('<definedName name="_xlnm.Print_Area" localSheetId="0">Data1!$A$1:$A$1</definedName>'),
    'resolved _xlnm.Print_Area on Data1 must override stale pageSetup.printArea',
  )
  assert.match(
    exportedWbXml,
    /<definedName name="_xlnm\.Print_Area" localSheetId="1">(?:(?:'|&apos;)Data2(?:'|&apos;)|Data2)!\$A\$?1:\$B\$?2<\/definedName>/,
    'ExcelJS-generated _xlnm.Print_Area on Data2 without a resolved entry must be preserved',
  )
}

async function main(): Promise<void> {
  await testDirectRoundTrip()
  await testSheetReorderRenameDeleteAndExplicitMetadata()
  await testWorkbookCachePreservesMetadata()
  await testChartsheetLocalSheetIdAndPrintAreaMerge()
  console.log('excel definedNames, CSE array, and 365 error round-trip tests passed')
}

main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
