import assert from 'node:assert/strict'
import ExcelJS from 'exceljs'
import JSZip from 'jszip'
import type { Sheet } from '@fortune-sheet/core'
import {
  sheetsToXlsxBuffer,
  xlsxBufferToSheets,
} from '../src/lightweight-office/utils/xlsx-convert'

async function run(): Promise<void> {
  const sheet: Sheet = {
    id: 'sheet-formula-hyperlink',
    name: 'LinksAndFormulas',
    order: 0,
    status: 1,
    row: 84,
    column: 60,
    celldata: [
      // A1: arithmetic formula cell that also has an entry in sheet.hyperlink
      {
        r: 0,
        c: 0,
        v: {
          f: '=20+22',
          v: 42,
          m: '42',
          ct: { fa: 'General', t: 'n' },
        },
      },
      // B1: =HYPERLINK(...) formula cell that also has an entry in sheet.hyperlink
      {
        r: 0,
        c: 1,
        v: {
          f: '=HYPERLINK("https://example.com/docs", "Docs")',
          v: 'Docs',
          m: 'Docs',
          ct: { fa: 'General', t: 'g' },
        },
      },
      // C1: normal text cell with a hyperlink
      {
        r: 0,
        c: 2,
        v: {
          v: 'Visit Example',
          m: 'Visit Example',
          ct: { fa: 'General', t: 'g' },
        },
      },
      // D1: empty celldata entry (no f) with a valid hyperlink
      {
        r: 0,
        c: 3,
        v: {},
      },
    ],
    hyperlink: {
      '0_0': { linkType: 'webpage', linkAddress: 'https://example.com/formula-cell' },
      '0_1': { linkType: 'webpage', linkAddress: 'https://example.com/docs' },
      '0_2': { linkType: 'webpage', linkAddress: 'https://example.com/normal' },
      '0_3': { linkType: 'webpage', linkAddress: 'https://example.com/empty-cell' },
      // A2: true orphan hyperlink with no celldata entry
      '1_0': { linkType: 'webpage', linkAddress: 'https://example.com/orphan' },
    },
  }

  const xlsxBuffer = await sheetsToXlsxBuffer([sheet])

  // Inspect exported worksheet XML directly for formula cells with deferred hyperlinks,
  // since ExcelJS's reader collapses cell.value to { text, hyperlink } when both <f> and <hyperlink> exist.
  const zip = await JSZip.loadAsync(xlsxBuffer)
  const sheetXml = await zip.file('xl/worksheets/sheet1.xml')?.async('string')
  assert.ok(sheetXml, 'Expected xl/worksheets/sheet1.xml to exist in exported XLSX')
  assert.match(
    sheetXml,
    /<c r="A1"[^>]*><f>20\+22<\/f><v>42<\/v><\/c>/,
    'A1 formula cell must not be overwritten by the orphan hyperlink loop',
  )
  assert.match(
    sheetXml,
    /<hyperlink ref="A1" r:id="rId\d+"\/>/,
    'A1 formula cell should preserve its deferred external hyperlink in sheet XML',
  )
  assert.match(
    sheetXml,
    /<c r="B1"[^>]*><f>HYPERLINK\(&quot;https:\/\/example\.com\/docs&quot;, &quot;Docs&quot;\)<\/f><v>Docs<\/v><\/c>/,
    'B1 =HYPERLINK(...) formula cell must preserve its formula and cached result',
  )
  assert.match(
    sheetXml,
    /<hyperlink ref="B1" r:id="rId\d+"\/>/,
    'B1 =HYPERLINK(...) formula cell should preserve its deferred external hyperlink in sheet XML',
  )

  // Inspect non-formula hyperlink cells with ExcelJS
  const workbook = new ExcelJS.Workbook()
  await workbook.xlsx.load(xlsxBuffer)
  const worksheet = workbook.getWorksheet('LinksAndFormulas')
  assert.ok(worksheet, 'Expected exported worksheet LinksAndFormulas to exist')

  const c1 = worksheet.getCell('C1').value
  assert.deepEqual(
    c1,
    { text: 'Visit Example', hyperlink: 'https://example.com/normal' },
    'C1 normal text hyperlink must export intact',
  )

  const d1 = worksheet.getCell('D1').value
  assert.deepEqual(
    d1,
    { text: 'https://example.com/empty-cell', hyperlink: 'https://example.com/empty-cell' },
    'D1 empty celldata entry with valid sheet.hyperlink must export its hyperlink',
  )

  const a2 = worksheet.getCell('A2').value
  assert.deepEqual(
    a2,
    { text: 'https://example.com/orphan', hyperlink: 'https://example.com/orphan' },
    'A2 orphan hyperlink (no celldata entry) must export intact',
  )

  // Verify roundtrip back to FortuneSheet preserves both formulas and hyperlinks
  const reopenedSheets = await xlsxBufferToSheets(xlsxBuffer)
  const reopened = reopenedSheets.find((s) => s.name === 'LinksAndFormulas')
  assert.ok(reopened, 'Expected LinksAndFormulas sheet after roundtrip')

  const cellMap = new Map(
    (reopened.celldata ?? []).map((entry) => [`${entry.r}_${entry.c}`, entry.v]),
  )

  assert.equal(cellMap.get('0_0')?.f, '=20+22')
  assert.equal(cellMap.get('0_0')?.v, 42)
  assert.deepEqual(reopened.hyperlink?.['0_0'], {
    linkType: 'webpage',
    linkAddress: 'https://example.com/formula-cell',
  })

  assert.equal(cellMap.get('0_1')?.f, '=HYPERLINK("https://example.com/docs", "Docs")')
  assert.equal(cellMap.get('0_1')?.v, 'Docs')
  assert.deepEqual(reopened.hyperlink?.['0_1'], {
    linkType: 'webpage',
    linkAddress: 'https://example.com/docs',
  })

  assert.equal(cellMap.get('0_2')?.v, 'Visit Example')
  assert.deepEqual(reopened.hyperlink?.['0_2'], {
    linkType: 'webpage',
    linkAddress: 'https://example.com/normal',
  })

  assert.equal(cellMap.get('0_3')?.v, 'https://example.com/empty-cell')
  assert.deepEqual(reopened.hyperlink?.['0_3'], {
    linkType: 'webpage',
    linkAddress: 'https://example.com/empty-cell',
  })

  assert.equal(cellMap.get('1_0')?.v, 'https://example.com/orphan')
  assert.deepEqual(reopened.hyperlink?.['1_0'], {
    linkType: 'webpage',
    linkAddress: 'https://example.com/orphan',
  })
}

run().catch((err) => {
  console.error(err)
  process.exit(1)
})
