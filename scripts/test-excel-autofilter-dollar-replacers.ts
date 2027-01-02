import assert from 'node:assert/strict'
import ExcelJS from 'exceljs'
import JSZip from 'jszip'
import type { Sheet } from '@fortune-sheet/core'
import {
  sheetsToXlsxBuffer,
  xlsxBufferToSheets,
} from '../src/lightweight-office/utils/xlsx-convert'
import { asArrayBuffer } from '../src/lightweight-office/utils/xlsx-coordinates'
import {
  matchesExcelWildcard,
  patchAutoFilterCriteriaInXlsxBuffer,
} from '../src/lightweight-office/utils/xlsx-layout'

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

function testExcelWildcardSemantics(): void {
  // Basic * and ? wildcards and consecutive * collapsing.
  assert.equal(matchesExcelWildcard('hello world', 'hello*'), true)
  assert.equal(matchesExcelWildcard('hello world', '*world'), true)
  assert.equal(matchesExcelWildcard('hello world', '*lo*wo*'), true)
  assert.equal(matchesExcelWildcard('hello world', '****hello***world****'), true)
  assert.equal(matchesExcelWildcard('hello', 'h?llo'), true)
  assert.equal(matchesExcelWildcard('hllo', 'h?llo'), false)
  assert.equal(matchesExcelWildcard('hello', 'h??lo'), true)
  assert.equal(matchesExcelWildcard('hello', 'h?lo'), false)

  // Empty string edge cases.
  assert.equal(matchesExcelWildcard('', ''), true)
  assert.equal(matchesExcelWildcard('', '*'), true)
  assert.equal(matchesExcelWildcard('', '***'), true)
  assert.equal(matchesExcelWildcard('', '?'), false)
  assert.equal(matchesExcelWildcard('a', ''), false)

  // Tilde (~) escape sequences and trailing lone ~.
  assert.equal(matchesExcelWildcard('a*b', 'a~*b'), true)
  assert.equal(matchesExcelWildcard('axxxb', 'a~*b'), false)
  assert.equal(matchesExcelWildcard('a?b', 'a~?b'), true)
  assert.equal(matchesExcelWildcard('axb', 'a~?b'), false)
  assert.equal(matchesExcelWildcard('a~b', 'a~~b'), true)
  assert.equal(matchesExcelWildcard('a~~b', 'a~~b'), false)
  assert.equal(matchesExcelWildcard('~*', '~~~*'), true)
  assert.equal(matchesExcelWildcard('~abc', '~~~*'), false)
  assert.equal(matchesExcelWildcard('abc', '~a~b~c'), true)
  assert.equal(matchesExcelWildcard('ABC', '~a~b~c'), true)
  assert.equal(matchesExcelWildcard('~a', '~a'), false)
  assert.equal(matchesExcelWildcard('trail~', 'trail~'), true)
  assert.equal(matchesExcelWildcard('trail', 'trail~'), false)

  // Case-insensitivity including multi-code-unit Unicode lowercase folding ('İ' -> 'i\u0307').
  assert.equal(matchesExcelWildcard('Hello World', 'HELLO*WORLD'), true)
  assert.equal(matchesExcelWildcard('İSTANBUL', 'i\u0307stan*'), true)
  assert.equal(matchesExcelWildcard('i\u0307stanbul', 'İSTAN*'), true)
  assert.equal(matchesExcelWildcard('İ', '~İ'), true)

  // Multiline cells containing \n and \r match * and ? like Excel AutoFilter.
  assert.equal(matchesExcelWildcard('line1\nline2', 'line1*line2'), true)
  assert.equal(matchesExcelWildcard('line1\nline2', 'line1?line2'), true)
  assert.equal(matchesExcelWildcard('line1\r\nline2', 'line1??line2'), true)
  assert.equal(matchesExcelWildcard('line1\r\nline2\nline3', '*line2*'), true)
}

async function testExcelWildcardRedosProtection(): Promise<void> {
  const adversarialText = 'a'.repeat(64)
  const adversarialPattern = `${'*a'.repeat(30)}*b`

  // Direct matcher must finish in polynomial time without exponential backtracking.
  const directStart = performance.now()
  const directMatched = matchesExcelWildcard(adversarialText, adversarialPattern)
  const directElapsedMs = performance.now() - directStart
  assert.equal(directMatched, false)
  assert.ok(
    directElapsedMs < 50,
    `matchesExcelWildcard took ${directElapsedMs.toFixed(2)}ms on adversarial input (expected < 50ms)`,
  )

  // End-to-end .xlsx import with <customFilter val="..."/> must also stay fast and accurate.
  const wb = new ExcelJS.Workbook()
  const ws = wb.addWorksheet('WildcardRedos')
  ws.getCell('A1').value = 'Header'
  ws.getCell('A2').value = adversarialText
  ws.getCell('A3').value = `${'a'.repeat(32)}b`
  ws.autoFilter = 'A1:A3'

  const rawBuf = asArrayBuffer((await wb.xlsx.writeBuffer()) as ArrayBuffer | Uint8Array)
  const zip = await JSZip.loadAsync(rawBuf)
  const rawXml = await zip.file('xl/worksheets/sheet1.xml')?.async('string')
  assert.ok(rawXml, 'sheet1.xml should exist in ReDoS test workbook')

  const customFilterXml = [
    '<autoFilter ref="A1:A3">',
    '<filterColumn colId="0">',
    '<customFilters>',
    `<customFilter operator="equal" val="${adversarialPattern}"/>`,
    '</customFilters>',
    '</filterColumn>',
    '</autoFilter>',
  ].join('')
  const injectedXml = rawXml.replace('<autoFilter ref="A1:A3"/>', () => customFilterXml)
  assert.ok(
    injectedXml.includes(customFilterXml),
    'ReDoS test workbook should contain injected <customFilter> XML',
  )
  zip.file('xl/worksheets/sheet1.xml', injectedXml)
  const maliciousBuf = await zip.generateAsync({ type: 'arraybuffer' })

  const importStart = performance.now()
  const importedSheets = await xlsxBufferToSheets(maliciousBuf)
  const importElapsedMs = performance.now() - importStart
  assert.equal(importedSheets.length, 1)
  assert.ok(
    importElapsedMs < 500,
    `xlsxBufferToSheets took ${importElapsedMs.toFixed(2)}ms on adversarial customFilter (expected < 500ms)`,
  )
  // Row 1 (A2 = 'a'.repeat(64)) does not match and should be hidden; Row 2 (A3 = 'a'.repeat(32) + 'b') matches.
  assert.equal(importedSheets[0].config?.rowhidden?.['1'], 0)
  assert.equal(importedSheets[0].config?.rowhidden?.['2'], undefined)
}

async function main(): Promise<void> {
  await testExactLeafCallbackReplacer()
  await testNamespacedRegexCallbackReplacer()
  testExcelWildcardSemantics()
  await testExcelWildcardRedosProtection()
  console.log('test-excel-autofilter-dollar-replacers: all assertions passed')
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
