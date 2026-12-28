import assert from 'node:assert/strict'
import ExcelJS from 'exceljs'
import JSZip from 'jszip'
import type { Sheet } from '@fortune-sheet/core'
import {
  sheetsToXlsxBuffer,
  xlsxBufferToSheets,
} from '../src/lightweight-office/utils/xlsx-convert'

async function readSheetXml(buffer: ArrayBuffer, sheetPath = 'xl/worksheets/sheet1.xml'): Promise<string> {
  const zip = await JSZip.loadAsync(buffer)
  const file = zip.file(sheetPath)
  assert.ok(file, `Expected ${sheetPath} in exported workbook`)
  return file.async('string')
}

function extractValidationTagBySqref(xml: string, sqref: string): string {
  const re = /<dataValidation\b[^>]*>[\s\S]*?<\/dataValidation>/g
  let match: RegExpExecArray | null
  while ((match = re.exec(xml)) !== null) {
    if (match[0].includes(`sqref="${sqref}"`)) {
      return match[0]
    }
  }
  assert.fail(`Expected <dataValidation> with sqref="${sqref}" in XML:\n${xml}`)
}

async function testRoundTripPreservesDropdownRangesNamedRangesAndAllowBlank(): Promise<void> {
  const wb = new ExcelJS.Workbook()
  const ws = wb.addWorksheet('Sheet1')
  wb.addWorksheet('Sheet2')
  wb.addWorksheet('Ref Sheet')

  const dvApi = (ws as unknown as {
    dataValidations: { add(address: string, validation: unknown): void }
  }).dataValidations

  // Named range with leading '=' and allowBlank: false
  dvApi.add('A1', {
    type: 'list',
    allowBlank: false,
    formulae: ['=StatusList'],
  })
  // Named range without leading '=' and allowBlank: true
  dvApi.add('A2', {
    type: 'list',
    allowBlank: true,
    formulae: ['StatusList'],
  })
  // Formula-backed dropdown with allowBlank: false
  dvApi.add('A3', {
    type: 'list',
    allowBlank: false,
    formulae: ['=INDIRECT(B3)'],
  })
  // Cross-sheet whole-column reference with allowBlank: false
  dvApi.add('A4', {
    type: 'list',
    allowBlank: false,
    formulae: ['Sheet2!$A:$A'],
  })
  // Quoted sheet-name whole-column reference with allowBlank: true
  dvApi.add('A5', {
    type: 'list',
    allowBlank: true,
    formulae: ["'Ref Sheet'!$B:$D"],
  })
  // Whole-row reference with allowBlank: true
  dvApi.add('A6', {
    type: 'list',
    allowBlank: true,
    formulae: ['$1:$1'],
  })
  // Cross-sheet whole-row reference with allowBlank: false
  dvApi.add('A7', {
    type: 'list',
    allowBlank: false,
    formulae: ['Sheet2!$2:$5'],
  })
  // Quoted literal list with allowBlank: false
  dvApi.add('A8', {
    type: 'list',
    allowBlank: false,
    formulae: ['"Open,Closed"'],
  })
  // Quoted literal list with allowBlank: true (adjacent to A8 — must NOT be merged with A8!)
  dvApi.add('A9', {
    type: 'list',
    allowBlank: true,
    formulae: ['"Open,Closed"'],
  })
  // Single quoted literal items that resemble cell refs or identifiers must stay quoted
  dvApi.add('A10', {
    type: 'list',
    allowBlank: true,
    formulae: ['"Q1"'],
  })
  dvApi.add('A11', {
    type: 'list',
    allowBlank: false,
    formulae: ['"Item1"'],
  })
  // Standard cell-range dropdown keeps existing behavior
  dvApi.add('A12', {
    type: 'list',
    allowBlank: true,
    formulae: ['$C$1:$C$10'],
  })
  // Non-list rule with explicit allowBlank: false
  dvApi.add('A13', {
    type: 'whole',
    operator: 'between',
    allowBlank: false,
    formulae: [1, 100],
  })

  const rawBuf = await wb.xlsx.writeBuffer()
  const sourceBuf = Uint8Array.from(new Uint8Array(rawBuf)).buffer

  // Also test explicit allowBlank="0" attribute in source XML (in addition to omitted allowBlank).
  const zip = await JSZip.loadAsync(sourceBuf)
  const sheet1Xml = await zip.file('xl/worksheets/sheet1.xml')!.async('string')
  const patchedXml = sheet1Xml.replace(
    '<dataValidation type="list" sqref="A4">',
    '<dataValidation type="list" allowBlank="0" sqref="A4">',
  )
  assert.notEqual(patchedXml, sheet1Xml, 'Expected to patch A4 with explicit allowBlank="0"')
  zip.file('xl/worksheets/sheet1.xml', patchedXml)
  const patchedSourceBuf = Uint8Array.from(await zip.generateAsync({ type: 'uint8array' })).buffer

  const sheets = await xlsxBufferToSheets(patchedSourceBuf)
  const imported = sheets[0]
  const dv = imported.dataVerification as Record<string, Record<string, unknown>> | undefined
  assert.ok(dv, 'Expected imported dataVerification entries')

  // Verify imported allowBlank booleans
  assert.equal(dv['0_0']?.allowBlank, false)
  assert.equal(dv['1_0']?.allowBlank, true)
  assert.equal(dv['2_0']?.allowBlank, false)
  assert.equal(dv['3_0']?.allowBlank, false)
  assert.equal(dv['4_0']?.allowBlank, true)
  assert.equal(dv['5_0']?.allowBlank, true)
  assert.equal(dv['6_0']?.allowBlank, false)
  assert.equal(dv['7_0']?.allowBlank, false)
  assert.equal(dv['8_0']?.allowBlank, true)
  assert.equal(dv['9_0']?.allowBlank, true)
  assert.equal(dv['10_0']?.allowBlank, false)
  assert.equal(dv['11_0']?.allowBlank, true)
  assert.equal(dv['12_0']?.allowBlank, false)

  // Export back to XLSX and inspect exact XML
  const exportedBuf = await sheetsToXlsxBuffer(sheets)
  const exportedXml = await readSheetXml(exportedBuf)

  // A1: =StatusList unquoted, allowBlank false (no allowBlank="1")
  const a1Tag = extractValidationTagBySqref(exportedXml, 'A1')
  assert.match(a1Tag, /<formula1>StatusList<\/formula1>/)
  assert.doesNotMatch(a1Tag, /&quot;/)
  assert.doesNotMatch(a1Tag, /allowBlank="1"/)

  // A2: StatusList unquoted, allowBlank="1"
  const a2Tag = extractValidationTagBySqref(exportedXml, 'A2')
  assert.match(a2Tag, /<formula1>StatusList<\/formula1>/)
  assert.match(a2Tag, /allowBlank="1"/)

  // A3: =INDIRECT(B3) unquoted, allowBlank false
  const a3Tag = extractValidationTagBySqref(exportedXml, 'A3')
  assert.match(a3Tag, /<formula1>INDIRECT\(B3\)<\/formula1>/)
  assert.doesNotMatch(a3Tag, /&quot;/)
  assert.doesNotMatch(a3Tag, /allowBlank="1"/)

  // A4: Sheet2!$A:$A unquoted, allowBlank false (was explicit allowBlank="0")
  const a4Tag = extractValidationTagBySqref(exportedXml, 'A4')
  assert.match(a4Tag, /<formula1>Sheet2!\$A:\$A<\/formula1>/)
  assert.doesNotMatch(a4Tag, /allowBlank="1"/)

  // A5: 'Ref Sheet'!$B:$D unquoted, allowBlank="1"
  const a5Tag = extractValidationTagBySqref(exportedXml, 'A5')
  assert.match(a5Tag, /<formula1>&apos;Ref Sheet&apos;!\$B:\$D<\/formula1>/)
  assert.doesNotMatch(a5Tag, /&quot;/)
  assert.match(a5Tag, /allowBlank="1"/)

  // A6: $1:$1 unquoted, allowBlank="1"
  const a6Tag = extractValidationTagBySqref(exportedXml, 'A6')
  assert.match(a6Tag, /<formula1>\$1:\$1<\/formula1>/)
  assert.match(a6Tag, /allowBlank="1"/)

  // A7: Sheet2!$2:$5 unquoted, allowBlank false
  const a7Tag = extractValidationTagBySqref(exportedXml, 'A7')
  assert.match(a7Tag, /<formula1>Sheet2!\$2:\$5<\/formula1>/)
  assert.doesNotMatch(a7Tag, /allowBlank="1"/)

  // A8 & A9: same literal list "Open,Closed", different allowBlank -> must remain separate rules
  const a8Tag = extractValidationTagBySqref(exportedXml, 'A8')
  assert.match(a8Tag, /<formula1>&quot;Open,Closed&quot;<\/formula1>/)
  assert.doesNotMatch(a8Tag, /allowBlank="1"/)

  const a9Tag = extractValidationTagBySqref(exportedXml, 'A9')
  assert.match(a9Tag, /<formula1>&quot;Open,Closed&quot;<\/formula1>/)
  assert.match(a9Tag, /allowBlank="1"/)

  // A10 & A11: quoted single literal items stay quoted
  const a10Tag = extractValidationTagBySqref(exportedXml, 'A10')
  assert.match(a10Tag, /<formula1>&quot;Q1&quot;<\/formula1>/)
  assert.match(a10Tag, /allowBlank="1"/)

  const a11Tag = extractValidationTagBySqref(exportedXml, 'A11')
  assert.match(a11Tag, /<formula1>&quot;Item1&quot;<\/formula1>/)
  assert.doesNotMatch(a11Tag, /allowBlank="1"/)

  // A12: standard cell range
  const a12Tag = extractValidationTagBySqref(exportedXml, 'A12')
  assert.match(a12Tag, /<formula1>\$C\$1:\$C\$10<\/formula1>/)
  assert.match(a12Tag, /allowBlank="1"/)

  // A13: non-list rule with allowBlank false
  const a13Tag = extractValidationTagBySqref(exportedXml, 'A13')
  assert.doesNotMatch(a13Tag, /allowBlank="1"/)
}

async function testDirectFortuneEntriesOmitAllowBlankDefaultsTrue(): Promise<void> {
  const sheets: Sheet[] = [
    {
      name: 'Direct',
      id: 'direct',
      order: 0,
      status: 1,
      celldata: [],
      dataVerification: {
        '0_0': {
          type: 'dropdown',
          type2: 0,
          value1: 'Item1,Item2',
          value2: '',
        },
        '1_0': {
          type: 'dropdown',
          type2: 0,
          value1: '=StatusList',
          value2: '',
          allowBlank: false,
        },
        '2_0': {
          type: 'dropdown',
          type2: 0,
          value1: 'Sheet2!$A:$A',
          value2: '',
        },
        '3_0': {
          type: 'dropdown',
          type2: 0,
          value1: '$1:$1',
          value2: '',
        },
      },
    } as Sheet,
  ]

  const exportedBuf = await sheetsToXlsxBuffer(sheets)
  const exportedXml = await readSheetXml(exportedBuf)

  const a1Tag = extractValidationTagBySqref(exportedXml, 'A1')
  assert.match(a1Tag, /allowBlank="1"/)
  assert.match(a1Tag, /<formula1>&quot;Item1,Item2&quot;<\/formula1>/)

  const a2Tag = extractValidationTagBySqref(exportedXml, 'A2')
  assert.doesNotMatch(a2Tag, /allowBlank="1"/)
  assert.match(a2Tag, /<formula1>StatusList<\/formula1>/)
  assert.doesNotMatch(a2Tag, /&quot;/)

  const a3Tag = extractValidationTagBySqref(exportedXml, 'A3')
  assert.match(a3Tag, /allowBlank="1"/)
  assert.match(a3Tag, /<formula1>Sheet2!\$A:\$A<\/formula1>/)

  const a4Tag = extractValidationTagBySqref(exportedXml, 'A4')
  assert.match(a4Tag, /allowBlank="1"/)
  assert.match(a4Tag, /<formula1>\$1:\$1<\/formula1>/)
}

async function main(): Promise<void> {
  await testRoundTripPreservesDropdownRangesNamedRangesAndAllowBlank()
  await testDirectFortuneEntriesOmitAllowBlankDefaultsTrue()
  console.log('Excel validation dropdown ranges, named ranges, and allowBlank round-trip passed')
}

void main().catch((error) => {
  console.error(error)
  process.exit(1)
})
