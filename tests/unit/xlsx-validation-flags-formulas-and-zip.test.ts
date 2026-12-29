import assert from 'node:assert/strict'
import ExcelJS from 'exceljs'
import JSZip from 'jszip'
import {
  sheetsToXlsxBuffer,
  xlsxBufferToSheets,
} from '../../src/lightweight-office/utils/xlsx-convert'
import {
  applyFortuneDataValidations,
  collectFortuneDataVerification,
  extractRawWorksheetDataValidations,
} from '../../src/lightweight-office/utils/xlsx-validation'
import type { Sheet } from '@fortune-sheet/core'

function toArrayBuffer(data: ArrayBuffer | Uint8Array): ArrayBuffer {
  const bytes = data instanceof Uint8Array ? data : new Uint8Array(data)
  return bytes.slice().buffer
}

async function buildBaseXlsxWithDataValidationsXml(
  dataValidationsXml: string,
  setupSheet?: (ws: ExcelJS.Worksheet) => void,
): Promise<ArrayBuffer> {
  const wb = new ExcelJS.Workbook()
  const ws = wb.addWorksheet('Sheet1')
  ws.getCell('A1').value = 'Header'
  ws.getCell('B1').value = 10
  ws.getCell('B2').value = 'Open'
  ws.getCell('B3').value = 'Closed'
  setupSheet?.(ws)
  const raw = await wb.xlsx.writeBuffer()
  const zip = await JSZip.loadAsync(raw)
  const sheetPath = 'xl/worksheets/sheet1.xml'
  const sheetXml = await zip.file(sheetPath)!.async('string')
  const patched = sheetXml.replace('</worksheet>', `${dataValidationsXml}</worksheet>`)
  assert.notEqual(patched, sheetXml, 'expected </worksheet> closing tag in sheet XML')
  zip.file(sheetPath, patched)
  return toArrayBuffer(await zip.generateAsync({ type: 'uint8array' }))
}

async function readSheetDataValidationsXml(buffer: ArrayBuffer): Promise<string> {
  const zip = await JSZip.loadAsync(buffer)
  const xml = await zip.file('xl/worksheets/sheet1.xml')!.async('string')
  const match = /<dataValidations\b[\s\S]*?<\/dataValidations>/.exec(xml)
  return match ? match[0] : ''
}

function findDvElementBySqref(dvBlockXml: string, sqref: string): string {
  const re = /<dataValidation\b([^>]*?)(?:\/>|>([\s\S]*?)<\/dataValidation>)/g
  let match: RegExpExecArray | null
  while ((match = re.exec(dvBlockXml)) !== null) {
    if (match[1].includes(`sqref="${sqref}"`)) {
      return match[0]
    }
  }
  return ''
}

async function testCase05SixRulesRoundTrip(): Promise<void> {
  const sourceDvXml = [
    '<dataValidations count="6">',
    // A1: allowBlank="0" and omitted showErrorMessage (OOXML default false)
    '<dataValidation type="list" allowBlank="0" sqref="A1"><formula1>"Yes,No"</formula1></dataValidation>',
    // A2: whole-column dropdown source =$B:$B
    '<dataValidation type="list" allowBlank="1" showErrorMessage="1" sqref="A2"><formula1>=$B:$B</formula1></dataValidation>',
    // A3: defined-name dropdown source =StatusList
    '<dataValidation type="list" allowBlank="1" showErrorMessage="1" sqref="A3"><formula1>=StatusList</formula1></dataValidation>',
    // A4: function-expression dropdown source =INDIRECT("B1:B2")
    '<dataValidation type="list" allowBlank="1" showErrorMessage="1" sqref="A4"><formula1>=INDIRECT("B1:B2")</formula1></dataValidation>',
    // A5: date rule with formula bound TODAY()
    '<dataValidation type="date" operator="greaterThan" allowBlank="1" showErrorMessage="1" sqref="A5"><formula1>TODAY()</formula1></dataValidation>',
    // A6: whole-number rule with cell reference bound B1
    '<dataValidation type="whole" operator="greaterThan" allowBlank="1" showErrorMessage="1" sqref="A6"><formula1>B1</formula1></dataValidation>',
    '</dataValidations>',
  ].join('')

  const sourceBuffer = await buildBaseXlsxWithDataValidationsXml(sourceDvXml)
  const importedSheets = await xlsxBufferToSheets(sourceBuffer)
  assert.equal(importedSheets.length, 1)

  const dv = importedSheets[0].dataVerification as Record<string, Record<string, unknown>> | undefined
  assert.ok(dv, 'expected imported dataVerification map')

  // Verify imported flags on A1 (r=0, c=0)
  assert.equal(dv['0_0']?.allowBlank, false, 'A1 allowBlank="0" must import as false')
  assert.equal(dv['0_0']?.prohibitInput, false, 'A1 omitted showErrorMessage must import as false')
  assert.equal(dv['0_0']?.value1, 'Yes,No')
  assert.equal(dv['0_0']?.listFormula, false)

  // Verify imported formula dropdowns preserve formula semantics
  assert.equal(dv['1_0']?.value1, '$B:$B')
  assert.equal(dv['1_0']?.listFormula, true)
  assert.equal(dv['2_0']?.value1, 'StatusList')
  assert.equal(dv['2_0']?.listFormula, true)
  assert.equal(dv['3_0']?.value1, 'INDIRECT("B1:B2")')
  assert.equal(dv['3_0']?.listFormula, true)

  // Verify imported formula bounds recovered from raw XML (not NaN / empty)
  assert.equal(dv['4_0']?.type, 'date')
  assert.equal(dv['4_0']?.type2, 'laterThan')
  assert.equal(dv['4_0']?.value1, 'TODAY()')
  assert.equal(dv['5_0']?.type, 'number_integer')
  assert.equal(dv['5_0']?.type2, 'moreThanThe')
  assert.equal(dv['5_0']?.value1, 'B1')

  // Re-export and inspect raw OOXML <dataValidations>
  const exportedBuffer = await sheetsToXlsxBuffer(importedSheets)
  const exportedDvXml = await readSheetDataValidationsXml(exportedBuffer)
  assert.ok(exportedDvXml.length > 0, 'expected <dataValidations> in exported worksheet')
  assert.ok(!exportedDvXml.includes('<formula1>NaN</formula1>'), `exported XML must not contain NaN: ${exportedDvXml}`)
  assert.ok(!exportedDvXml.includes('<formula2>NaN</formula2>'), `exported XML must not contain NaN: ${exportedDvXml}`)

  // A1: allowBlank="0" and omitted showErrorMessage must NOT flip to "1"
  const a1Xml = findDvElementBySqref(exportedDvXml, 'A1')
  assert.ok(a1Xml, 'expected A1 dataValidation')
  assert.ok(!a1Xml.includes('allowBlank="1"'), `A1 must not export allowBlank="1": ${a1Xml}`)
  assert.ok(!a1Xml.includes('showErrorMessage="1"'), `A1 must not export showErrorMessage="1": ${a1Xml}`)
  assert.ok(
    a1Xml.includes('<formula1>"Yes,No"</formula1>')
      || a1Xml.includes('<formula1>&quot;Yes,No&quot;</formula1>'),
    `A1 literal list must remain quoted: ${a1Xml}`,
  )

  // A2: =$B:$B must export unquoted
  const a2Xml = findDvElementBySqref(exportedDvXml, 'A2')
  assert.ok(a2Xml, 'expected A2 dataValidation')
  assert.ok(a2Xml.includes('<formula1>$B:$B</formula1>'), `A2 must export unquoted $B:$B: ${a2Xml}`)
  assert.ok(a2Xml.includes('allowBlank="1"'), `A2 must preserve allowBlank="1": ${a2Xml}`)
  assert.ok(a2Xml.includes('showErrorMessage="1"'), `A2 must preserve showErrorMessage="1": ${a2Xml}`)

  // A3: =StatusList must export unquoted
  const a3Xml = findDvElementBySqref(exportedDvXml, 'A3')
  assert.ok(a3Xml, 'expected A3 dataValidation')
  assert.ok(a3Xml.includes('<formula1>StatusList</formula1>'), `A3 must export unquoted StatusList: ${a3Xml}`)

  // A4: =INDIRECT("B1:B2") must export unquoted
  const a4Xml = findDvElementBySqref(exportedDvXml, 'A4')
  assert.ok(a4Xml, 'expected A4 dataValidation')
  assert.ok(
    a4Xml.includes('<formula1>INDIRECT("B1:B2")</formula1>')
      || a4Xml.includes('<formula1>INDIRECT(&quot;B1:B2&quot;)</formula1>'),
    `A4 must export unquoted INDIRECT("B1:B2"): ${a4Xml}`,
  )

  // A5: TODAY() date rule must export as equivalent custom formula anchored to A5 without NaN
  const a5Xml = findDvElementBySqref(exportedDvXml, 'A5')
  assert.ok(a5Xml, 'expected A5 dataValidation')
  assert.ok(a5Xml.includes('type="custom"'), `A5 date formula rule must export as type="custom": ${a5Xml}`)
  assert.ok(!a5Xml.includes('operator='), `A5 custom rule must not emit operator attribute: ${a5Xml}`)
  assert.ok(
    a5Xml.includes('<formula1>A5&gt;TODAY()</formula1>')
      || a5Xml.includes('<formula1>A5>TODAY()</formula1>'),
    `A5 must export A5>TODAY(): ${a5Xml}`,
  )

  // A6: B1 whole-number rule must export raw B1 bound without NaN
  const a6Xml = findDvElementBySqref(exportedDvXml, 'A6')
  assert.ok(a6Xml, 'expected A6 dataValidation')
  assert.ok(a6Xml.includes('type="whole"'), `A6 must remain type="whole": ${a6Xml}`)
  assert.ok(a6Xml.includes('operator="greaterThan"'), `A6 must preserve operator="greaterThan": ${a6Xml}`)
  assert.ok(a6Xml.includes('<formula1>B1</formula1>'), `A6 must export <formula1>B1</formula1>: ${a6Xml}`)
}

async function testAdditionalFormulaAndLiteralEdgeCases(): Promise<void> {
  // 1. Whole-row dropdown ($1:$1), decimal/textLength formula bounds, date between formula bounds,
  //    literal numeric bounds, literal UTC date, and unbounded A:A / 1:1 sqref round-trip.
  const sourceDvXml = [
    '<dataValidations count="7">',
    '<dataValidation type="list" allowBlank="1" sqref="B2"><formula1>=$1:$1</formula1></dataValidation>',
    '<dataValidation type="decimal" operator="between" allowBlank="1" sqref="B3"><formula1>C1</formula1><formula2>C2*1.5</formula2></dataValidation>',
    '<dataValidation type="textLength" operator="lessThanOrEqual" allowBlank="0" sqref="B4"><formula1>LEN(C1)</formula1></dataValidation>',
    '<dataValidation type="date" operator="between" allowBlank="1" sqref="B5:B6"><formula1>2025-01-01</formula1><formula2>TODAY()</formula2></dataValidation>',
    '<dataValidation type="whole" operator="between" allowBlank="1" sqref="B7"><formula1>10</formula1><formula2>20</formula2></dataValidation>',
    '<dataValidation type="date" operator="greaterThanOrEqual" allowBlank="1" sqref="B8"><formula1>45672</formula1></dataValidation>',
    '<dataValidation type="list" allowBlank="1" sqref="D:D"><formula1>"Alpha,Beta"</formula1></dataValidation>',
    '</dataValidations>',
  ].join('')

  const buffer = await buildBaseXlsxWithDataValidationsXml(sourceDvXml)
  const [sheet] = await xlsxBufferToSheets(buffer)
  const dv = sheet.dataVerification as Record<string, Record<string, unknown>> | undefined
  assert.ok(dv)

  assert.equal(dv['1_1']?.value1, '$1:$1')
  assert.equal(dv['1_1']?.listFormula, true)
  assert.equal(dv['2_1']?.value1, 'C1')
  assert.equal(dv['2_1']?.value2, 'C2*1.5')
  assert.equal(dv['3_1']?.value1, 'LEN(C1)')
  assert.equal(dv['3_1']?.allowBlank, false)
  assert.equal(dv['4_1']?.value1, '2025-01-01')
  assert.equal(dv['4_1']?.value2, 'TODAY()')
  assert.equal(dv['6_1']?.value1, '10')
  assert.equal(dv['6_1']?.value2, '20')
  assert.equal(dv['7_1']?.value1, '2025-01-15')
  // Unbounded D:D expanded to rendered rows
  assert.equal(dv['0_3']?.value1, 'Alpha,Beta')
  assert.equal(dv['83_3']?.value1, 'Alpha,Beta')

  const exported = await sheetsToXlsxBuffer([sheet])
  const exportedXml = await readSheetDataValidationsXml(exported)
  assert.ok(!exportedXml.includes('NaN'), `no NaN allowed in exported XML: ${exportedXml}`)

  const b2Xml = findDvElementBySqref(exportedXml, 'B2')
  assert.ok(b2Xml.includes('<formula1>$1:$1</formula1>'), `B2 whole-row ref must be unquoted: ${b2Xml}`)

  const b3Xml = findDvElementBySqref(exportedXml, 'B3')
  assert.ok(b3Xml.includes('<formula1>C1</formula1>') && b3Xml.includes('<formula2>C2*1.5</formula2>'), b3Xml)

  const b4Xml = findDvElementBySqref(exportedXml, 'B4')
  assert.ok(b4Xml.includes('<formula1>LEN(C1)</formula1>'), b4Xml)
  assert.ok(!b4Xml.includes('allowBlank="1"'), b4Xml)

  // Coalesced B5:B6 date-between formula anchored to top-left B5
  const b5b6Xml = findDvElementBySqref(exportedXml, 'B5:B6')
  assert.ok(b5b6Xml.includes('type="custom"'), b5b6Xml)
  assert.ok(
    b5b6Xml.includes('AND(B5&gt;=DATE(2025,1,1),B5&lt;=TODAY())')
      || b5b6Xml.includes('AND(B5>=DATE(2025,1,1),B5<=TODAY())'),
    `expected coalesced custom between formula anchored at B5: ${b5b6Xml}`,
  )

  // Literal numeric and literal UTC date remain native types
  const b7Xml = findDvElementBySqref(exportedXml, 'B7')
  assert.ok(b7Xml.includes('type="whole"') && b7Xml.includes('<formula1>10</formula1>') && b7Xml.includes('<formula2>20</formula2>'), b7Xml)

  const b8Xml = findDvElementBySqref(exportedXml, 'B8')
  assert.ok(b8Xml.includes('type="date"') && b8Xml.includes('<formula1>45672</formula1>'), b8Xml)

  // Unbounded 1:1 row rule round-trip
  const rowOnlyBuf = await buildBaseXlsxWithDataValidationsXml(
    '<dataValidations count="1"><dataValidation type="list" allowBlank="1" sqref="1:1"><formula1>"Row1A,Row1B"</formula1></dataValidation></dataValidations>',
  )
  const [rowSheet] = await xlsxBufferToSheets(rowOnlyBuf)
  const rowDv = rowSheet.dataVerification as Record<string, Record<string, unknown>> | undefined
  assert.equal(rowDv?.['0_0']?.value1, 'Row1A,Row1B')
  assert.equal(rowDv?.['0_59']?.value1, 'Row1A,Row1B')
  assert.equal(rowDv?.['1_0'], undefined)

  // Newly created Fortune entry with undefined allowBlank defaults to allowBlank: true
  const added: Array<{ address: string; validation: unknown }> = []
  applyFortuneDataValidations(
    {
      dataValidations: {
        add(address: string, validation: unknown) {
          added.push({ address, validation })
        },
      },
    } as unknown as ExcelJS.Worksheet,
    {
      name: 'NewEntries',
      id: 'new',
      dataVerification: {
        '0_0': { type: 'dropdown', type2: 0, value1: 'Q1', value2: '' },
        '1_0': { type: 'dropdown', type2: 0, value1: 'Yes,No', value2: '', allowBlank: false, prohibitInput: true },
      },
    } as unknown as Sheet,
  )
  const a1Added = added.find((x) => x.address === 'A1')?.validation as Record<string, unknown>
  const a2Added = added.find((x) => x.address === 'A2')?.validation as Record<string, unknown>
  assert.equal(a1Added?.allowBlank, true)
  assert.equal(a1Added?.showErrorMessage, false)
  assert.deepEqual(a1Added?.formulae, ['"Q1"'])
  assert.equal(a2Added?.allowBlank, false)
  assert.equal(a2Added?.showErrorMessage, true)
  assert.deepEqual(a2Added?.formulae, ['"Yes,No"'])
}

async function testZipExtractionAndWorksheetPrefilter(): Promise<void> {
  // Bounded literal workbook: both 1-arg and 2-arg paths return undefined; 2-arg skips ZIP completely.
  const boundedWb = new ExcelJS.Workbook()
  const boundedWs = boundedWb.addWorksheet('Bounded')
  for (let r = 1; r <= 200; r += 1) {
    boundedWs.getCell(r, 1).value = `Row-${r}`
  }
  ;(boundedWs as unknown as {
    dataValidations: { add(address: string, validation: unknown): void }
  }).dataValidations.add('A2:A200', {
    type: 'list',
    allowBlank: true,
    formulae: ['"Open,Closed"'],
  })
  const boundedBuf = toArrayBuffer(await boundedWb.xlsx.writeBuffer() as ArrayBuffer | Uint8Array)

  const loadedBounded = new ExcelJS.Workbook()
  await loadedBounded.xlsx.load(boundedBuf as never)

  // 1-arg path returns undefined without calling JSZip when DecompressionStream is available
  const origLoadAsync = JSZip.loadAsync
  let jsZipCalls = 0
  JSZip.loadAsync = ((...args: Parameters<typeof JSZip.loadAsync>) => {
    jsZipCalls += 1
    return origLoadAsync.apply(JSZip, args)
  }) as typeof JSZip.loadAsync
  try {
    const oneArgResult = await extractRawWorksheetDataValidations(boundedBuf)
    assert.equal(oneArgResult, undefined)
    if (typeof DecompressionStream !== 'undefined') {
      assert.equal(jsZipCalls, 0, '1-arg path should use DataView + DecompressionStream instead of JSZip')
    }

    const twoArgResult = await extractRawWorksheetDataValidations(boundedBuf, loadedBounded.worksheets)
    assert.equal(twoArgResult, undefined)
    assert.equal(jsZipCalls, 0, '2-arg path must skip ZIP parsing on bounded literal validations')
  } finally {
    JSZip.loadAsync = origLoadAsync
  }

  // Workbook with formula bound (NaN / Invalid Date): 2-arg path MUST still recover raw XML!
  const formulaBuf = await buildBaseXlsxWithDataValidationsXml(
    '<dataValidations count="2">'
      + '<dataValidation type="date" operator="greaterThan" allowBlank="1" sqref="A5:A10"><formula1>TODAY()</formula1></dataValidation>'
      + '<dataValidation type="whole" operator="greaterThan" allowBlank="1" sqref="B5:B10"><formula1>C1</formula1></dataValidation>'
      + '</dataValidations>',
  )
  const loadedFormula = new ExcelJS.Workbook()
  await loadedFormula.xlsx.load(formulaBuf as never)
  const recoveredFormula = await extractRawWorksheetDataValidations(formulaBuf, loadedFormula.worksheets)
  assert.ok(recoveredFormula?.has(0), '2-arg path must recover sheet with NaN / Invalid Date formula bounds')
  const recoveredDv = collectFortuneDataVerification(loadedFormula.worksheets[0], recoveredFormula?.get(0)) as
    | Record<string, Record<string, unknown>>
    | undefined
  assert.equal(recoveredDv?.['4_0']?.value1, 'TODAY()')
  assert.equal(recoveredDv?.['4_1']?.value1, 'C1')

  // Workbook with unbounded sqref (A:A): 2-arg path MUST still recover raw XML!
  const unboundedBuf = await buildBaseXlsxWithDataValidationsXml(
    '<dataValidations count="1"><dataValidation type="list" allowBlank="1" sqref="A:A"><formula1>"X,Y"</formula1></dataValidation></dataValidations>',
  )
  const loadedUnbounded = new ExcelJS.Workbook()
  await loadedUnbounded.xlsx.load(unboundedBuf as never)
  const recoveredUnbounded = await extractRawWorksheetDataValidations(unboundedBuf, loadedUnbounded.worksheets)
  assert.ok(recoveredUnbounded?.has(0), '2-arg path must recover sheet with collapsed A:A sqref')
}

async function run(): Promise<void> {
  await testCase05SixRulesRoundTrip()
  await testAdditionalFormulaAndLiteralEdgeCases()
  await testZipExtractionAndWorksheetPrefilter()
  console.log('xlsx-validation-flags-formulas-and-zip tests passed')
}

run().catch((error) => {
  console.error(error)
  process.exit(1)
})
