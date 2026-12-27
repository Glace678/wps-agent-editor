import assert from 'node:assert/strict'
import ExcelJS from 'exceljs'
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

  // Inspect exported XLSX directly with ExcelJS
  const workbook = new ExcelJS.Workbook()
  await workbook.xlsx.load(xlsxBuffer)
  const worksheet = workbook.getWorksheet('LinksAndFormulas')
  assert.ok(worksheet, 'Expected exported worksheet LinksAndFormulas to exist')

  const a1 = worksheet.getCell('A1').value
  assert.deepEqual(
    a1,
    { formula: '20+22', result: 42 },
    'A1 formula cell must not be overwritten by the orphan hyperlink loop',
  )

  const b1 = worksheet.getCell('B1').value
  assert.deepEqual(
    b1,
    { formula: 'HYPERLINK("https://example.com/docs", "Docs")', result: 'Docs' },
    'B1 =HYPERLINK(...) formula cell must preserve its formula and cached result',
  )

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

  // Verify roundtrip back to FortuneSheet preserves formulas and non-formula hyperlinks
  const reopenedSheets = await xlsxBufferToSheets(xlsxBuffer)
  const reopened = reopenedSheets.find((s) => s.name === 'LinksAndFormulas')
  assert.ok(reopened, 'Expected LinksAndFormulas sheet after roundtrip')

  const cellMap = new Map(
    (reopened.celldata ?? []).map((entry) => [`${entry.r}_${entry.c}`, entry.v]),
  )

  assert.equal(cellMap.get('0_0')?.f, '=20+22')
  assert.equal(cellMap.get('0_0')?.v, 42)
  assert.equal(reopened.hyperlink?.['0_0'], undefined)

  assert.equal(cellMap.get('0_1')?.f, '=HYPERLINK("https://example.com/docs", "Docs")')
  assert.equal(cellMap.get('0_1')?.v, 'Docs')
  assert.equal(reopened.hyperlink?.['0_1'], undefined)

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
