import assert from 'node:assert/strict'
import ExcelJS from 'exceljs'
import JSZip from 'jszip'
import type { Sheet } from '@fortune-sheet/core'
import {
  sheetsToXlsxBuffer,
  xlsxBufferToSheets,
} from '../src/lightweight-office/utils/xlsx-convert'
import { asArrayBuffer } from '../src/lightweight-office/utils/xlsx-coordinates'
import { patchAutoFilterCriteriaInXlsxBuffer } from '../src/lightweight-office/utils/xlsx-layout'

function buildDollarCriteriaSheet(): Sheet {
  return {
    name: 'DollarFilter',
    id: 'sheet_dollar',
    order: 0,
    status: 1,
    row: 20,
    column: 10,
    celldata: [
      { r: 0, c: 0, v: { v: 'Label', m: 'Label' } },
      { r: 1, c: 0, v: { v: 'Price $& Tax', m: 'Price $& Tax' } },
      { r: 2, c: 0, v: { v: '$$100', m: '$$100' } },
      { r: 3, c: 0, v: { v: 'Prefix $` Backtick', m: 'Prefix $` Backtick' } },
      { r: 4, c: 0, v: { v: "Quote $' After", m: "Quote $' After" } },
      { r: 5, c: 0, v: { v: 'Group $1 Ref', m: 'Group $1 Ref' } },
      { r: 6, c: 0, v: { v: 'HiddenRow', m: 'HiddenRow' } },
    ],
    config: {
      rowhidden: { '6': 0 },
    },
    filter_select: {
      row: [0, 6],
      column: [0, 0],
    },
    filter: {
      '0': {
        caljs: { type: 'textinclude', value: "Price $& $$100 $` $' $1" },
        rowhidden: { '6': 0 },
        optionstate: true,
        str: 0,
        edr: 6,
        cindex: 0,
        stc: 0,
        edc: 0,
      },
    },
  }
}

async function testExactLeafCallbackReplacer(): Promise<void> {
  const sourceSheet = buildDollarCriteriaSheet()
  const xlsxBuf = await sheetsToXlsxBuffer([sourceSheet])

  const zip = await JSZip.loadAsync(xlsxBuf)
  const sheetXml = await zip.file('xl/worksheets/sheet1.xml')?.async('string')
  assert.ok(sheetXml, 'sheet1.xml should exist in exported workbook')

  // Verify literal dollar sequences are preserved without JS String.prototype.replace expansion.
  assert.ok(
    sheetXml.includes('<autoFilter ref="A1:A7">'),
    'exact-match branch should open <autoFilter ref="A1:A7">',
  )
  assert.ok(
    sheetXml.includes('<filter val="Price $&amp; Tax"/>'),
    'filter val should preserve literal $& sequence',
  )
  assert.ok(
    sheetXml.includes('<filter val="$$100"/>'),
    'filter val should preserve literal $$ sequence without collapsing to $',
  )
  assert.ok(
    sheetXml.includes('<filter val="Prefix $` Backtick"/>'),
    'filter val should preserve literal $` sequence',
  )
  assert.ok(
    sheetXml.includes('<filter val="Quote $&apos; After"/>'),
    'filter val should preserve literal $\' sequence',
  )
  assert.ok(
    sheetXml.includes('<filter val="Group $1 Ref"/>'),
    'filter val should preserve literal $1 sequence',
  )
  assert.ok(
    !sheetXml.includes('val="Price <autoFilter'),
    'must not inject <autoFilter .../> inside filter val attribute',
  )

  // Verify ExcelJS reloads the exported workbook cleanly without XML parse errors.
  const reloadedWb = new ExcelJS.Workbook()
  await reloadedWb.xlsx.load(xlsxBuf)
  const ws = reloadedWb.worksheets[0]
  assert.ok(ws, 'reloaded workbook should contain worksheet')
  assert.equal(ws.getCell('A2').value, 'Price $& Tax')
  assert.equal(ws.getCell('A3').value, '$$100')
  assert.equal(ws.getCell('A4').value, 'Prefix $` Backtick')
  assert.equal(ws.getCell('A5').value, "Quote $' After")
  assert.equal(ws.getCell('A6').value, 'Group $1 Ref')

  // Verify full FortuneSheet round-trip preserves filter_select, caljs, and rowhidden.
  const reimportedSheets = await xlsxBufferToSheets(xlsxBuf)
  assert.equal(reimportedSheets.length, 1)
  const reopened = reimportedSheets[0]
  assert.deepEqual(reopened.filter_select, { row: [0, 6], column: [0, 0] })
  assert.deepEqual(reopened.filter?.['0']?.rowhidden, { '6': 0 })
  assert.deepEqual(reopened.filter?.['0']?.caljs, {
    type: 'textinclude',
    value: "Price $& $$100 $` $' $1",
  })
}

async function testNamespacedRegexCallbackReplacer(): Promise<void> {
  const sourceSheet = buildDollarCriteriaSheet()
  const wb = new ExcelJS.Workbook()
  const ws = wb.addWorksheet('DollarFilter')
  ws.getCell('A1').value = 'Label'
  ws.getCell('A2').value = 'Price $& Tax'
  ws.getCell('A3').value = '$$100'
  ws.getCell('A4').value = 'Prefix $` Backtick'
  ws.getCell('A5').value = "Quote $' After"
  ws.getCell('A6').value = 'Group $1 Ref'
  ws.getCell('A7').value = 'HiddenRow'
  ws.autoFilter = 'A1:A7'

  const rawBuf = asArrayBuffer((await wb.xlsx.writeBuffer()) as ArrayBuffer | Uint8Array)
  const preZip = await JSZip.loadAsync(rawBuf)
  const rawXml = await preZip.file('xl/worksheets/sheet1.xml')?.async('string')
  assert.ok(rawXml, 'raw sheet1.xml should exist')

  // Rewrite to a namespace-prefixed tag with extra attributes so patchAutoFilterCriteriaInXlsxBuffer
  // takes the regex branch rather than the exactLeaf branch.
  const namespacedXml = rawXml.replace(
    '<autoFilter ref="A1:A7"/>',
    () => '<x:autoFilter ref="A1:A7" customAttr="keep"/>',
  )
  assert.ok(
    namespacedXml.includes('<x:autoFilter ref="A1:A7" customAttr="keep"/>'),
    'fixture should contain namespaced <x:autoFilter .../> tag',
  )
  preZip.file('xl/worksheets/sheet1.xml', namespacedXml)
  const namespacedBuf = await preZip.generateAsync({ type: 'arraybuffer' })

  const patchedBuf = await patchAutoFilterCriteriaInXlsxBuffer(wb, [sourceSheet], namespacedBuf)
  const postZip = await JSZip.loadAsync(patchedBuf)
  const patchedXml = await postZip.file('xl/worksheets/sheet1.xml')?.async('string')
  assert.ok(patchedXml, 'patched sheet1.xml should exist')

  assert.ok(
    patchedXml.includes('<x:autoFilter ref="A1:A7" customAttr="keep">'),
    'regex callback should preserve namespace-prefixed tag and attributes',
  )
  assert.ok(
    patchedXml.includes('</x:autoFilter>'),
    'regex callback should close with the matching namespace-prefixed tag',
  )
  assert.ok(
    patchedXml.includes('<filter val="Price $&amp; Tax"/>'),
    'regex branch should preserve literal $& sequence',
  )
  assert.ok(
    patchedXml.includes('<filter val="$$100"/>'),
    'regex branch should preserve literal $$ sequence',
  )
  assert.ok(
    patchedXml.includes('<filter val="Prefix $` Backtick"/>'),
    'regex branch should preserve literal $` sequence',
  )
  assert.ok(
    patchedXml.includes('<filter val="Quote $&apos; After"/>'),
    'regex branch should preserve literal $\' sequence',
  )
  assert.ok(
    patchedXml.includes('<filter val="Group $1 Ref"/>'),
    'regex branch should preserve literal $1 without expanding capture group 1',
  )
  assert.ok(
    !patchedXml.includes('Group x:autoFilter Ref'),
    'regex branch must not expand $1 to capture group tag name',
  )
}

async function main(): Promise<void> {
  await testExactLeafCallbackReplacer()
  await testNamespacedRegexCallbackReplacer()
  console.log('test-excel-autofilter-dollar-replacers: all assertions passed')
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
