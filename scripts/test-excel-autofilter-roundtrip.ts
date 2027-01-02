import assert from 'node:assert/strict'
import ExcelJS from 'exceljs'
import JSZip from 'jszip'
import {
  clearFilter,
  createFilter,
  defaultContext,
  getFilterColumnValues,
  type Cell,
  type Context,
  type Sheet,
} from '@fortune-sheet/core'
import {
  sheetsToXlsxBuffer,
  xlsxBufferToSheets,
} from '../src/lightweight-office/utils/xlsx-convert'
import { asArrayBuffer } from '../src/lightweight-office/utils/xlsx-coordinates'

function buildDenseData(rows: number, cols: number, celldata: NonNullable<Sheet['celldata']>): (Cell | null)[][] {
  const data: (Cell | null)[][] = Array.from({ length: rows }, () => Array<Cell | null>(cols).fill(null))
  for (const entry of celldata) {
    if (entry.r >= 0 && entry.r < rows && entry.c >= 0 && entry.c < cols) {
      data[entry.r][entry.c] = entry.v ?? null
    }
  }
  return data
}

function makeFortuneContext(sheet: Sheet, selection: { row: [number, number]; column: [number, number] }): Context {
  const ctx = defaultContext({} as Parameters<typeof defaultContext>[0])
  const rows = sheet.row ?? 84
  const cols = sheet.column ?? 60
  const denseData = sheet.data ?? buildDenseData(rows, cols, sheet.celldata ?? [])
  const liveSheet: Sheet = {
    ...sheet,
    id: sheet.id ?? 'sheet_0',
    status: 1,
    data: denseData,
  }
  ctx.currentSheetId = liveSheet.id!
  ctx.luckysheetfile = [liveSheet]
  ctx.config = { ...(liveSheet.config ?? {}) }
  ctx.luckysheet_select_save = [{
    row: selection.row,
    column: selection.column,
    row_focus: selection.row[0],
    column_focus: selection.column[0],
  }]
  ctx.luckysheet_filter_save = liveSheet.filter_select
  ctx.filter = { ...(liveSheet.filter ?? {}) }
  ctx.visibledatarow = Array.from({ length: rows }, (_, i) => (i + 1) * 20)
  ctx.visibledatacolumn = Array.from({ length: cols }, (_, i) => (i + 1) * 80)
  return ctx
}

async function testXlsxFilterCriteriaRoundtrip(): Promise<void> {
  const sourceSheet: Sheet = {
    name: 'Orders',
    id: 'sheet_0',
    order: 0,
    status: 1,
    row: 84,
    column: 60,
    celldata: [
      { r: 0, c: 0, v: { v: 'Item', m: 'Item' } },
      { r: 0, c: 1, v: { v: 'Region', m: 'Region' } },
      { r: 0, c: 2, v: { v: 'Amount', m: 'Amount' } },
      { r: 1, c: 0, v: { v: 'A & "B" <C>', m: 'A & "B" <C>' } },
      { r: 1, c: 1, v: { v: 'East', m: 'East' } },
      { r: 1, c: 2, v: { v: 100, m: '100' } },
      { r: 2, c: 0, v: { v: 'Banana', m: 'Banana' } },
      { r: 2, c: 1, v: { v: 'East', m: 'East' } },
      { r: 2, c: 2, v: { v: 200, m: '200' } },
      { r: 3, c: 0, v: { v: 'A & "B" <C>', m: 'A & "B" <C>' } },
      { r: 3, c: 1, v: { v: 'West', m: 'West' } },
      { r: 3, c: 2, v: { v: 300, m: '300' } },
      { r: 4, c: 0, v: { v: 'Cherry', m: 'Cherry' } },
      { r: 4, c: 1, v: { v: 'East', m: 'East' } },
      { r: 4, c: 2, v: { v: 400, m: '400' } },
      // Row 5 has blank Item cell (visible blank)
      { r: 5, c: 1, v: { v: 'East', m: 'East' } },
      { r: 5, c: 2, v: { v: 500, m: '500' } },
    ],
    config: {
      rowhidden: { '2': 0, '3': 0, '4': 0 },
    },
    filter_select: {
      row: [0, 5],
      column: [0, 2],
    },
    filter: {
      '0': {
        caljs: {},
        rowhidden: { '2': 0, '4': 0 },
        optionstate: true,
        str: 0,
        edr: 5,
        cindex: 0,
        stc: 0,
        edc: 2,
      },
      '1': {
        caljs: { type: 'textinclude', value: 'East' },
        rowhidden: { '3': 0 },
        optionstate: true,
        str: 0,
        edr: 5,
        cindex: 1,
        stc: 0,
        edc: 2,
      },
    },
  }

  const xlsxBuf = await sheetsToXlsxBuffer([sourceSheet])

  // Verify valid standard OOXML <autoFilter> + <filterColumn> XML in the exported workbook.
  const zip = await JSZip.loadAsync(xlsxBuf)
  const sheetXml = await zip.file('xl/worksheets/sheet1.xml')?.async('string')
  assert.ok(sheetXml, 'sheet1.xml should exist')
  assert.match(sheetXml, /<autoFilter ref="A1:C6">/)
  assert.match(sheetXml, /<filterColumn colId="0"><filters blank="1"><filter val="A &amp; &quot;B&quot; &lt;C&gt;"\/><\/filters><\/filterColumn>/)
  assert.match(sheetXml, /<filterColumn colId="1"><filters><filter val="East"\/><\/filters><\/filterColumn>/)
  assert.match(sheetXml, /<extLst>[\s\S]*<wae:fortuneFilter>/)

  // Re-import and verify filter_select, sheet.filter, and rowhidden all survive.
  const reimportedSheets = await xlsxBufferToSheets(xlsxBuf)
  assert.equal(reimportedSheets.length, 1)
  const reopened = reimportedSheets[0]

  assert.deepEqual(reopened.filter_select, { row: [0, 5], column: [0, 2] })
  assert.ok(reopened.filter, 'reopened sheet.filter should be preserved')
  assert.deepEqual(reopened.filter['0'], {
    caljs: {},
    rowhidden: { '2': 0, '4': 0 },
    optionstate: true,
    str: 0,
    edr: 5,
    cindex: 0,
    stc: 0,
    edc: 2,
  })
  assert.deepEqual(reopened.filter['1'], {
    caljs: { type: 'textinclude', value: 'East' },
    rowhidden: { '3': 0 },
    optionstate: true,
    str: 0,
    edr: 5,
    cindex: 1,
    stc: 0,
    edc: 2,
  })
  assert.equal(reopened.config?.rowhidden?.['2'], 1)
  assert.equal(reopened.config?.rowhidden?.['3'], 1)
  assert.equal(reopened.config?.rowhidden?.['4'], 1)

  // Clearing the filter on the reopened workbook must unhide all filtered rows.
  const ctx = makeFortuneContext(reopened, { row: [0, 0], column: [0, 0] })
  clearFilter(ctx)
  assert.deepEqual(ctx.config.rowhidden, {})
  assert.deepEqual(ctx.filter, {})
  assert.equal(ctx.luckysheetfile[0].filter, undefined)
  assert.equal(ctx.luckysheetfile[0].filter_select, undefined)
}

async function testExternalOoxmlFilterColumnImport(): Promise<void> {
  const wb = new ExcelJS.Workbook()
  const ws = wb.addWorksheet('External')
  ws.getCell('A1').value = 'Status'
  ws.getCell('B1').value = 'Value'
  ws.getCell('A2').value = 'Keep'
  ws.getCell('B2').value = 10
  ws.getCell('A3').value = 'Drop'
  ws.getCell('B3').value = 20
  ws.getCell('A4').value = 'Drop'
  ws.getCell('B4').value = 30
  ws.getRow(3).hidden = true
  ws.getRow(4).hidden = true
  ws.autoFilter = 'A1:B4'

  const rawBuf = asArrayBuffer((await wb.xlsx.writeBuffer()) as ArrayBuffer | Uint8Array)
  const zip = await JSZip.loadAsync(rawBuf)
  const xml = await zip.file('xl/worksheets/sheet1.xml')!.async('string')
  const patched = xml.replace(
    '<autoFilter ref="A1:B4"/>',
    '<autoFilter ref="A1:B4"><filterColumn colId="0"><filters><filter val="Keep"/></filters></filterColumn></autoFilter>',
  )
  zip.file('xl/worksheets/sheet1.xml', patched)
  const externalBuf = await zip.generateAsync({ type: 'arraybuffer' })

  const imported = await xlsxBufferToSheets(externalBuf)
  const sheet = imported[0]
  assert.deepEqual(sheet.filter_select, { row: [0, 3], column: [0, 1] })
  assert.ok(sheet.filter?.['0'], 'standard OOXML filterColumn should reconstruct sheet.filter')
  assert.deepEqual(sheet.filter['0'].rowhidden, { '2': 0, '3': 0 })
  assert.equal(sheet.filter['0'].optionstate, true)

  const ctx = makeFortuneContext(sheet, { row: [0, 0], column: [0, 0] })
  clearFilter(ctx)
  assert.deepEqual(ctx.config.rowhidden, {})
}

function testSingleCellCreateFilterExpansion(): void {
  // 1) 5,000-row x 4-col table: clicking A1 expands to full table.
  const rowCount = 5000
  const data: (Cell | null)[][] = Array.from({ length: rowCount + 10 }, () => Array<Cell | null>(10).fill(null))
  data[0][0] = { v: 'ID', m: 'ID' }
  data[0][1] = { v: 'Category', m: 'Category' }
  data[0][2] = { v: 'Value', m: 'Value' }
  data[0][3] = { v: 'Note', m: 'Note' }
  for (let r = 1; r < rowCount; r += 1) {
    data[r][0] = { v: r, m: String(r) }
    data[r][1] = { v: `Cat_${r % 50}`, m: `Cat_${r % 50}` }
    data[r][2] = { v: r * 10, m: String(r * 10) }
    data[r][3] = { v: `Row ${r}`, m: `Row ${r}` }
  }
  const sheetLarge: Sheet = {
    name: 'Large',
    id: 'sheet_large',
    row: data.length,
    column: 10,
    data,
  }
  const ctxLarge = makeFortuneContext(sheetLarge, { row: [0, 0], column: [0, 0] })
  createFilter(ctxLarge)
  assert.deepEqual(ctxLarge.luckysheet_filter_save?.row, [0, rowCount - 1])
  assert.deepEqual(ctxLarge.luckysheet_filter_save?.column, [0, 3])
  assert.equal(ctxLarge.filterOptions?.items.length, 4)

  // 2) Offset table B2:E6 separated by blank col F from unrelated table G2:H6; interior cell C4 is blank.
  const offsetData: (Cell | null)[][] = Array.from({ length: 15 }, () => Array<Cell | null>(12).fill(null))
  for (let r = 1; r <= 5; r += 1) {
    for (let c = 1; c <= 4; c += 1) {
      if (r === 3 && c === 2) continue // interior blank cell
      offsetData[r][c] = { v: `T1_${r}_${c}`, m: `T1_${r}_${c}` }
    }
  }
  for (let r = 1; r <= 5; r += 1) {
    offsetData[r][6] = { v: `T2_${r}_6`, m: `T2_${r}_6` }
    offsetData[r][7] = { v: `T2_${r}_7`, m: `T2_${r}_7` }
  }
  const ctxOffset = makeFortuneContext(
    { name: 'Offset', id: 'sheet_offset', row: 15, column: 12, data: offsetData },
    { row: [2, 2], column: [2, 2] }, // C3 inside B2:E6
  )
  createFilter(ctxOffset)
  assert.deepEqual(ctxOffset.luckysheet_filter_save?.row, [1, 5])
  assert.deepEqual(ctxOffset.luckysheet_filter_save?.column, [1, 4])

  // 3) Empty isolated cell J10 stays single cell (does not span all columns).
  const ctxEmpty = makeFortuneContext(
    { name: 'EmptyCell', id: 'sheet_empty', row: 15, column: 12, data: offsetData },
    { row: [9, 9], column: [9, 9] },
  )
  createFilter(ctxEmpty)
  assert.deepEqual(ctxEmpty.luckysheet_filter_save?.row, [9, 9])
  assert.deepEqual(ctxEmpty.luckysheet_filter_save?.column, [9, 9])

  // 4) Explicit multi-cell selection is preserved unchanged.
  const ctxManual = makeFortuneContext(
    { name: 'Manual', id: 'sheet_manual', row: 15, column: 12, data: offsetData },
    { row: [1, 3], column: [1, 2] },
  )
  createFilter(ctxManual)
  assert.deepEqual(ctxManual.luckysheet_filter_save?.row, [1, 3])
  assert.deepEqual(ctxManual.luckysheet_filter_save?.column, [1, 2])
}

function testGetFilterColumnValuesLinearPerformanceAndCorrectness(): void {
  const rowCount = 5000
  const data: (Cell | null)[][] = Array.from({ length: rowCount + 1 }, () => [null, null])
  data[0][0] = { v: 'Label', m: 'Label' }
  data[0][1] = { v: 'Date', m: 'Date' }

  const hiddenRows: Record<string, number> = {}
  for (let r = 1; r <= rowCount; r += 1) {
    if (r % 500 === 0) {
      data[r][0] = null // blank cell
    } else {
      const val = `Val_${r % 2500}`
      data[r][0] = { v: val, m: val }
    }
    const day = (r % 28) + 1
    const month = (r % 12) + 1
    const dateSerial = 45000 + (r % 365)
    data[r][1] = {
      v: dateSerial,
      m: `2023-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`,
      ct: { fa: 'yyyy-MM-dd', t: 'd' },
    }
    if (r % 2 === 0) {
      hiddenRows[String(r)] = 0
    }
  }

  const sheet: Sheet = {
    name: 'Perf',
    id: 'sheet_perf',
    row: rowCount + 1,
    column: 2,
    data,
    filter_select: { row: [0, rowCount], column: [0, 1] },
    filter: {
      '0': {
        caljs: {},
        rowhidden: hiddenRows,
        optionstate: true,
        str: 0,
        edr: rowCount,
        cindex: 0,
        stc: 0,
        edc: 1,
      },
      '1': {
        caljs: {},
        rowhidden: hiddenRows,
        optionstate: true,
        str: 0,
        edr: rowCount,
        cindex: 1,
        stc: 0,
        edc: 1,
      },
    },
  }

  const ctx = makeFortuneContext(sheet, { row: [0, 0], column: [0, 0] })
  // Measure value column with 2,500+ distinct values and 2,500 hidden rows (no other column filter hiding them).
  ctx.filter = { '0': sheet.filter!['0'] }
  const col0 = getFilterColumnValues(ctx, 0, 0, rowCount, 0)

  assert.equal(col0.visibleRows.length, rowCount)
  assert.ok(col0.values.length > 2000, `expected >2000 distinct values, got ${col0.values.length}`)
  assert.ok(col0.valuesUncheck.length > 1000, `expected >1000 unchecked values, got ${col0.valuesUncheck.length}`)
  assert.equal(new Set(col0.valuesUncheck).size, col0.valuesUncheck.length, 'valuesUncheck must be deduplicated')
  assert.equal(col0.valueRowMap['null#$$$#null']?.length, 10, '10 blank rows (500..5000 step 500)')

  // Measure date column with 5,000 date rows and 2,500 hidden rows.
  ctx.filter = { '1': sheet.filter!['1'] }
  const col1 = getFilterColumnValues(ctx, 1, 0, rowCount, 0)

  assert.equal(col1.visibleRows.length, rowCount)
  assert.ok(col1.dates.length >= 1, 'expected grouped date years')
  assert.ok(col1.datesUncheck.length > 100, 'expected unchecked dates')
  assert.equal(new Set(col1.datesUncheck).size, col1.datesUncheck.length, 'datesUncheck must be deduplicated')
}

async function testLeadingChartsheetDoesNotOffsetAutoFilter(): Promise<void> {
  const wb = new ExcelJS.Workbook()
  const ws = wb.addWorksheet('FilteredAfterChart')
  ws.getCell('A1').value = 'Status'
  ws.getCell('B1').value = 'Score'
  ws.getCell('A2').value = 'Keep'
  ws.getCell('B2').value = 10
  ws.getCell('A3').value = 'Drop'
  ws.getCell('B3').value = 20
  ws.getRow(3).hidden = true
  ws.autoFilter = 'A1:B3'

  const rawBuf = asArrayBuffer((await wb.xlsx.writeBuffer()) as ArrayBuffer | Uint8Array)
  for (const omitRelType of [false, true]) {
    const zip = await JSZip.loadAsync(rawBuf)
    zip.file(
      'xl/chartsheets/sheet1.xml',
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><chartsheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"/>',
    )
    const wbXml = await zip.file('xl/workbook.xml')!.async('string')
    zip.file(
      'xl/workbook.xml',
      wbXml.replace('<sheets>', '<sheets><sheet name="Chart1" sheetId="99" r:id="rIdChart1"/>'),
    )
    const relsXml = await zip.file('xl/_rels/workbook.xml.rels')!.async('string')
    const patchedRelsXml = omitRelType
      ? relsXml
          .replace(
            /<Relationship\b([^>]*\bId="[^"]+")[^>]*\bTarget="worksheets\/sheet1\.xml"[^>]*\/>/i,
            '<Relationship$1 Target="/xl/worksheets/sheet1.xml"/>',
          )
          .replace(
            '</Relationships>',
            '<Relationship Id="rIdChart1" Target="/xl/chartsheets/sheet1.xml"/></Relationships>',
          )
      : relsXml.replace(
          '</Relationships>',
          '<Relationship Id="rIdChart1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/chartsheet" Target="chartsheets/sheet1.xml"/></Relationships>',
        )
    zip.file('xl/_rels/workbook.xml.rels', patchedRelsXml)

    const sheetXml = await zip.file('xl/worksheets/sheet1.xml')!.async('string')
    zip.file(
      'xl/worksheets/sheet1.xml',
      sheetXml.replace(
        '<autoFilter ref="A1:B3"/>',
        '<autoFilter ref="A1:B3"><filterColumn colId="0"><filters><filter val="Keep"/></filters></filterColumn></autoFilter>',
      ),
    )

    const buf = await zip.generateAsync({ type: 'arraybuffer' })
    const imported = await xlsxBufferToSheets(buf)
    assert.equal(imported.length, 1)
    assert.equal(imported[0].name, 'FilteredAfterChart')
    assert.deepEqual(imported[0].filter_select, { row: [0, 2], column: [0, 1] })
    assert.ok(imported[0].filter?.['0'], 'autoFilter criteria must align with worksheet after leading chartsheet')
    assert.deepEqual(imported[0].filter['0'].rowhidden, { '2': 0 })
    assert.equal(imported[0].filter['0'].optionstate, true)
  }
}

function setWorksheetRowHiddenInXml(xml: string, rowNumber1Based: number, hidden: boolean): string {
  const rowTagRe = new RegExp(`<row\\b([^>]*\\br="${rowNumber1Based}"[^>]*)>`, 'i')
  return xml.replace(rowTagRe, (_match, attrs: string) => {
    const cleaned = attrs.replace(/\s+hidden="(?:1|0|true|false)"/gi, '')
    return hidden ? `<row${cleaned} hidden="1">` : `<row${cleaned}>`
  })
}

async function testExternalModifiedFilterIgnoresStaleExtLst(): Promise<void> {
  const sourceSheet: Sheet = {
    name: 'Orders',
    id: 'sheet_0',
    order: 0,
    status: 1,
    row: 84,
    column: 60,
    celldata: [
      { r: 0, c: 0, v: { v: 'Item', m: 'Item' } },
      { r: 0, c: 1, v: { v: 'Region', m: 'Region' } },
      { r: 0, c: 2, v: { v: 'Amount', m: 'Amount' } },
      { r: 1, c: 0, v: { v: 'Apple', m: 'Apple' } },
      { r: 1, c: 1, v: { v: 'East', m: 'East' } },
      { r: 1, c: 2, v: { v: 100, m: '100' } },
      { r: 2, c: 0, v: { v: 'Banana', m: 'Banana' } },
      { r: 2, c: 1, v: { v: 'East', m: 'East' } },
      { r: 2, c: 2, v: { v: 200, m: '200' } },
      { r: 3, c: 0, v: { v: 'Apple', m: 'Apple' } },
      { r: 3, c: 1, v: { v: 'West', m: 'West' } },
      { r: 3, c: 2, v: { v: 300, m: '300' } },
      { r: 4, c: 0, v: { v: 'Cherry', m: 'Cherry' } },
      { r: 4, c: 1, v: { v: 'East', m: 'East' } },
      { r: 4, c: 2, v: { v: 400, m: '400' } },
      { r: 5, c: 1, v: { v: 'East', m: 'East' } },
      { r: 5, c: 2, v: { v: 500, m: '500' } },
      // Row 7 (outside filter range A1:C6) is manually hidden.
      { r: 7, c: 0, v: { v: 'ManualHidden', m: 'ManualHidden' } },
    ],
    config: {
      rowhidden: { '2': 0, '3': 0, '4': 0, '7': 0 },
    },
    filter_select: {
      row: [0, 5],
      column: [0, 2],
    },
    filter: {
      '0': {
        caljs: {},
        rowhidden: { '2': 0, '4': 0 },
        optionstate: true,
        str: 0,
        edr: 5,
        cindex: 0,
        stc: 0,
        edc: 2,
      },
      '1': {
        caljs: { type: 'textinclude', value: 'East' },
        rowhidden: { '3': 0 },
        optionstate: true,
        str: 0,
        edr: 5,
        cindex: 1,
        stc: 0,
        edc: 2,
      },
    },
  }

  const exportedBuf = await sheetsToXlsxBuffer([sourceSheet])
  const zip = await JSZip.loadAsync(exportedBuf)
  const originalXml = await zip.file('xl/worksheets/sheet1.xml')!.async('string')
  assert.match(originalXml, /<wae:fortuneFilter>/)

  // 1) Simulate Excel/WPS modifying colId=0 filter value from Apple+blank -> Banana only,
  //    updating <row hidden="1"> accordingly, while preserving the unknown <extLst>.
  let modifiedXml = originalXml.replace(
    /<filterColumn colId="0">[\s\S]*?<\/filterColumn>/,
    '<filterColumn colId="0"><filters><filter val="Banana"/></filters></filterColumn>',
  )
  // 0-based rows 1, 3, 4, 5 (1-based 2, 4, 5, 6) hidden; 0-based row 2 (1-based 3) visible; row 7 (1-based 8) stays manually hidden.
  modifiedXml = setWorksheetRowHiddenInXml(modifiedXml, 2, true)
  modifiedXml = setWorksheetRowHiddenInXml(modifiedXml, 3, false)
  modifiedXml = setWorksheetRowHiddenInXml(modifiedXml, 4, true)
  modifiedXml = setWorksheetRowHiddenInXml(modifiedXml, 5, true)
  modifiedXml = setWorksheetRowHiddenInXml(modifiedXml, 6, true)

  zip.file('xl/worksheets/sheet1.xml', modifiedXml)
  const modifiedBuf = await zip.generateAsync({ type: 'arraybuffer' })
  const [reopenedModified] = await xlsxBufferToSheets(modifiedBuf)

  assert.deepEqual(
    reopenedModified.config?.rowhidden,
    { '1': 1, '3': 1, '4': 1, '5': 1, '7': 1 },
    'stale extLst must not re-hide row 2 or drop manually hidden row 7',
  )
  assert.deepEqual(reopenedModified.filter?.['0']?.rowhidden, { '1': 0, '3': 0, '4': 0, '5': 0 })
  assert.deepEqual(reopenedModified.filter?.['1']?.rowhidden, { '3': 0 })
  assert.deepEqual(reopenedModified.filter?.['1']?.caljs, {})

  // 2) Simulate Excel/WPS clearing all filters (removing <filterColumn> and unhiding filtered rows),
  //    while preserving <extLst> and manually hidden non-filter row 7.
  let clearedXml = originalXml.replace(/<filterColumn\b[\s\S]*?<\/filterColumn>/g, '')
  clearedXml = setWorksheetRowHiddenInXml(clearedXml, 3, false)
  clearedXml = setWorksheetRowHiddenInXml(clearedXml, 4, false)
  clearedXml = setWorksheetRowHiddenInXml(clearedXml, 5, false)

  const clearedZip = await JSZip.loadAsync(exportedBuf)
  clearedZip.file('xl/worksheets/sheet1.xml', clearedXml)
  const clearedBuf = await clearedZip.generateAsync({ type: 'arraybuffer' })
  const [reopenedCleared] = await xlsxBufferToSheets(clearedBuf)

  assert.deepEqual(reopenedCleared.filter_select, { row: [0, 5], column: [0, 2] })
  assert.equal(
    reopenedCleared.filter,
    undefined,
    'stale extLst must not resurrect cleared filters when <filterColumn> and row hidden flags are cleared',
  )
  assert.deepEqual(
    reopenedCleared.config?.rowhidden,
    { '7': 1 },
    'cleared filter rows must remain visible while manually hidden row 7 stays hidden',
  )

  // 3) Simulate external tool changing only <autoFilter ref="A1:C6"> -> "A1:C4" while keeping <extLst>.
  const shrunkRefXml = originalXml.replace('<autoFilter ref="A1:C6">', '<autoFilter ref="A1:C4">')
  const shrunkZip = await JSZip.loadAsync(exportedBuf)
  shrunkZip.file('xl/worksheets/sheet1.xml', shrunkRefXml)
  const shrunkBuf = await shrunkZip.generateAsync({ type: 'arraybuffer' })
  const [reopenedShrunk] = await xlsxBufferToSheets(shrunkBuf)

  assert.deepEqual(reopenedShrunk.filter_select, { row: [0, 3], column: [0, 2] })
  assert.deepEqual(
    reopenedShrunk.filter?.['0']?.rowhidden,
    { '2': 0 },
    'ref change must fall back to OOXML parsing and exclude out-of-range row 4',
  )
  assert.deepEqual(reopenedShrunk.filter?.['1']?.caljs, {})
}

async function main(): Promise<void> {
  await testXlsxFilterCriteriaRoundtrip()
  await testExternalOoxmlFilterColumnImport()
  await testExternalModifiedFilterIgnoresStaleExtLst()
  await testLeadingChartsheetDoesNotOffsetAutoFilter()
  testSingleCellCreateFilterExpansion()
  testGetFilterColumnValuesLinearPerformanceAndCorrectness()
  console.log('test-excel-autofilter-roundtrip: all assertions passed')
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
