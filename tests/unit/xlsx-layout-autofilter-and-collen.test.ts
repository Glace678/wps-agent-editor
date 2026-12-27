import assert from 'node:assert/strict'
import ExcelJS from 'exceljs'
import JSZip from 'jszip'
import type { Sheet } from '@fortune-sheet/core'
import {
  sheetsToXlsxBuffer,
  xlsxBufferToSheets,
} from '../../src/lightweight-office/utils/xlsx-convert'
import { asArrayBuffer, excelColumnWidthToPixels } from '../../src/lightweight-office/utils/xlsx-coordinates'
import { exportSheetLayout } from '../../src/lightweight-office/utils/xlsx-layout'

async function buildXlsxWithPatchedSheetXml(
  setup: (ws: ExcelJS.Worksheet) => void,
  patchXml: (xml: string) => string,
): Promise<ArrayBuffer> {
  const wb = new ExcelJS.Workbook()
  const ws = wb.addWorksheet('Sheet1')
  setup(ws)
  const rawBuf = asArrayBuffer((await wb.xlsx.writeBuffer()) as ArrayBuffer | Uint8Array)
  const zip = await JSZip.loadAsync(rawBuf)
  const sheetFile = zip.file('xl/worksheets/sheet1.xml')
  assert.ok(sheetFile, 'sheet1.xml should exist in generated workbook')
  const xml = await sheetFile.async('string')
  const patched = patchXml(xml)
  assert.notEqual(patched, xml, 'patchXml must modify sheet1.xml')
  zip.file('xl/worksheets/sheet1.xml', patched)
  return zip.generateAsync({ type: 'arraybuffer', compression: 'DEFLATE' })
}

async function testFullColumnAutoFilterClamping(): Promise<void> {
  const xlsxBuf = await buildXlsxWithPatchedSheetXml(
    (ws) => {
      ws.getCell('A1').value = 'Item'
      ws.getCell('B1').value = 'Status'
      ws.getCell('A2').value = 'KeepRow'
      ws.getCell('B2').value = 'Active'
      ws.getCell('A3').value = 'DropRow'
      ws.getCell('B3').value = 'Archived'
      ws.getRow(3).hidden = true
      ws.autoFilter = 'A1:B100000'
    },
    (xml) => xml.replace(
      '<autoFilter ref="A1:B100000"/>',
      '<autoFilter ref="A1:B100000"><filterColumn colId="1"><filters><filter val="Active"/></filters></filterColumn></autoFilter>',
    ),
  )

  const [sheet] = await xlsxBufferToSheets(xlsxBuf)
  assert.ok(sheet.filter?.['1'], 'expected reconstructed filter entry for column 1')
  assert.equal(
    Object.keys(sheet.filter['1'].rowhidden).length,
    1,
    'full-column autofilter must clamp rowhidden to populated rows (expected 1 hidden row)',
  )
  assert.deepEqual(sheet.filter['1'].rowhidden, { '2': 0 })
  assert.equal(Object.keys(sheet.config?.rowhidden ?? {}).length, 1)

  const exportedBuf = await sheetsToXlsxBuffer([sheet])
  const reloadedWb = new ExcelJS.Workbook()
  await reloadedWb.xlsx.load(exportedBuf as never)
  const reloadedWs = reloadedWb.getWorksheet('Sheet1')
  assert.ok(reloadedWs, 'reloaded Sheet1 should exist')
  assert.equal(
    reloadedWs.rowCount,
    3,
    'exported worksheet.rowCount must remain 3 without materializing blank filtered rows',
  )
  assert.equal(reloadedWs.getRow(2).hidden, false)
  assert.equal(reloadedWs.getRow(3).hidden, true)

  // Explicit user-hidden row in sheet.config.rowhidden must remain intact even past authored cells,
  // while stale filter.rowhidden entries past authored cells are skipped by exportSheetLayout.
  const syntheticSheet: Sheet = {
    name: 'ExplicitHidden',
    id: 'sheet_explicit',
    row: 84,
    column: 60,
    celldata: [
      { r: 0, c: 0, v: { v: 'Header', m: 'Header' } },
      { r: 1, c: 0, v: { v: 'Keep', m: 'Keep' } },
      { r: 2, c: 0, v: { v: 'Drop', m: 'Drop' } },
    ],
    config: {
      rowhidden: { '5': 1 },
    },
    filter_select: { row: [0, 99999], column: [0, 0] },
    filter: {
      '0': {
        caljs: {},
        rowhidden: { '2': 0, '500': 0, '99999': 0 },
        optionstate: true,
        str: 0,
        edr: 99999,
        cindex: 0,
        stc: 0,
        edc: 0,
      },
    },
  }
  const checkWb = new ExcelJS.Workbook()
  const checkWs = checkWb.addWorksheet('ExplicitHidden')
  exportSheetLayout(checkWs, syntheticSheet)
  assert.equal(checkWs.rowCount, 6, 'explicit rowhidden at row 6 (index 5) must stay intact while filter rows 500/99999 are skipped')
  assert.equal(checkWs.getRow(3).hidden, true)
  assert.equal(checkWs.getRow(6).hidden, true)
}

async function testYearOnlyDateGroupItemRoundtrip(): Promise<void> {
  const xlsxBuf = await buildXlsxWithPatchedSheetXml(
    (ws) => {
      ws.getCell('A1').value = 'Date'
      ws.getCell('B1').value = 'Note'
      ws.getCell('A2').value = new Date(Date.UTC(2025, 2, 15))
      ws.getCell('A2').numFmt = 'yyyy-mm-dd'
      ws.getCell('B2').value = 'Y2025'
      ws.getCell('A3').value = new Date(Date.UTC(2024, 10, 20))
      ws.getCell('A3').numFmt = 'yyyy-mm-dd'
      ws.getCell('B3').value = 'Y2024'
      ws.getRow(3).hidden = true
      ws.autoFilter = 'A1:B3'
    },
    (xml) => xml.replace(
      '<autoFilter ref="A1:B3"/>',
      '<autoFilter ref="A1:B3"><filterColumn colId="0"><filters><dateGroupItem year="2025" dateTimeGrouping="year"/></filters></filterColumn></autoFilter>',
    ),
  )

  const [sheet] = await xlsxBufferToSheets(xlsxBuf)
  assert.ok(sheet.filter?.['0'], 'year-only dateGroupItem must reconstruct sheet.filter')
  assert.equal(sheet.filter['0'].rowhidden['1'], undefined, '2025 row must remain visible')
  assert.equal(sheet.filter['0'].rowhidden['2'], 0, '2024 row must be hidden')

  const exportedBuf = await sheetsToXlsxBuffer([sheet])
  const zip = await JSZip.loadAsync(exportedBuf)
  const exportedXml = await zip.file('xl/worksheets/sheet1.xml')?.async('string')
  assert.ok(exportedXml, 'exported sheet1.xml should exist')
  assert.ok(
    exportedXml.includes('<dateGroupItem year="2025" dateTimeGrouping="year"/>'),
    `exported XML must preserve <dateGroupItem year="2025" dateTimeGrouping="year"/>, got: ${exportedXml}`,
  )
  assert.equal(
    exportedXml.includes('<filters/>'),
    false,
    'exported XML must not emit an empty <filters/> tag for dateGroupItem',
  )

  // Verify second re-import still preserves visible/hidden rows and criteria.
  const [reopened] = await xlsxBufferToSheets(exportedBuf)
  assert.ok(reopened.filter?.['0'])
  assert.equal(reopened.filter['0'].rowhidden['1'], undefined)
  assert.equal(reopened.filter['0'].rowhidden['2'], 0)
}

async function testCustomFiltersRoundtrip(): Promise<void> {
  const xlsxBuf = await buildXlsxWithPatchedSheetXml(
    (ws) => {
      ws.getCell('A1').value = 'Date'
      ws.getCell('B1').value = 'Amount'
      ws.getCell('A2').value = new Date(Date.UTC(2025, 0, 15))
      ws.getCell('A2').numFmt = 'yyyy-mm-dd'
      ws.getCell('B2').value = 250
      ws.getCell('A3').value = new Date(Date.UTC(2024, 11, 31))
      ws.getCell('A3').numFmt = 'yyyy-mm-dd'
      ws.getCell('B3').value = 100
      ws.getCell('A4').value = new Date(Date.UTC(2024, 5, 1))
      ws.getCell('A4').numFmt = 'yyyy-mm-dd'
      ws.getCell('B4').value = 50
      ws.getRow(3).hidden = true
      ws.getRow(4).hidden = true
      ws.autoFilter = 'A1:B4'
    },
    (xml) => xml.replace(
      '<autoFilter ref="A1:B4"/>',
      '<autoFilter ref="A1:B4">'
        + '<filterColumn colId="0"><customFilters><customFilter operator="greaterThan" val="2024-12-31"/></customFilters></filterColumn>'
        + '<filterColumn colId="1"><customFilters and="1"><customFilter operator="greaterThanOrEqual" val="100"/><customFilter operator="lessThan" val="300"/></customFilters></filterColumn>'
        + '</autoFilter>',
    ),
  )

  const [sheet] = await xlsxBufferToSheets(xlsxBuf)
  assert.ok(sheet.filter?.['0'], 'customFilters must import a non-null sheet.filter entry for col 0')
  assert.deepEqual(sheet.filter['0'].rowhidden, { '2': 0, '3': 0 })
  assert.ok(sheet.filter?.['1'], 'and customFilters must import a non-null sheet.filter entry for col 1')
  assert.deepEqual(sheet.filter['1'].rowhidden, { '3': 0 })

  const exportedBuf = await sheetsToXlsxBuffer([sheet])
  const zip = await JSZip.loadAsync(exportedBuf)
  const exportedXml = await zip.file('xl/worksheets/sheet1.xml')?.async('string')
  assert.ok(exportedXml, 'exported sheet1.xml should exist')
  assert.ok(
    exportedXml.includes('<customFilters><customFilter operator="greaterThan" val="2024-12-31"/></customFilters>'),
    `exported XML must preserve date <customFilters>, got: ${exportedXml}`,
  )
  assert.ok(
    exportedXml.includes('<customFilters and="1"><customFilter operator="greaterThanOrEqual" val="100"/><customFilter operator="lessThan" val="300"/></customFilters>'),
    `exported XML must preserve AND numeric <customFilters>, got: ${exportedXml}`,
  )

  // Verify re-import preserves custom filter state.
  const [reopened] = await xlsxBufferToSheets(exportedBuf)
  assert.ok(reopened.filter?.['0'])
  assert.deepEqual(reopened.filter['0'].rowhidden, { '2': 0, '3': 0 })
  assert.ok(reopened.filter?.['1'])
  assert.deepEqual(reopened.filter['1'].rowhidden, { '3': 0 })
}

async function testFullSheetColumnWidthBounding(): Promise<void> {
  const xlsxBuf = await buildXlsxWithPatchedSheetXml(
    (ws) => {
      ws.getCell('A1').value = 'OnlyCell'
    },
    (xml) => xml.replace(
      '<sheetData>',
      '<cols><col min="1" max="16384" width="12" customWidth="1"/></cols><sheetData>',
    ),
  )

  const [sheet] = await xlsxBufferToSheets(xlsxBuf)
  const colKeys = Object.keys(sheet.config?.columnlen ?? {})
  assert.ok(
    colKeys.length <= 60,
    `1-cell worksheet with full-sheet <col> must produce at most 60 columnlen keys, got ${colKeys.length}`,
  )
  assert.equal(sheet.config?.columnlen?.['0'], excelColumnWidthToPixels(12))
}

async function main(): Promise<void> {
  const cases: Array<[string, () => Promise<void>]> = [
    ['full-column autofilter clamping', testFullColumnAutoFilterClamping],
    ['year-only dateGroupItem roundtrip', testYearOnlyDateGroupItemRoundtrip],
    ['customFilters roundtrip', testCustomFiltersRoundtrip],
    ['full-sheet column width bounding', testFullSheetColumnWidthBounding],
  ]

  let failed = 0
  for (const [name, fn] of cases) {
    try {
      await fn()
      console.log(`PASS: ${name}`)
    } catch (error) {
      failed += 1
      console.error(`FAIL: ${name}:`, error instanceof Error ? error.message : error)
    }
  }
  if (failed > 0) {
    process.exit(1)
  }
  console.log('xlsx-layout-autofilter-and-collen: all assertions passed')
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
