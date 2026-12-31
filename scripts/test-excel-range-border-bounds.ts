import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import ExcelJS from 'exceljs'
import * as coreEsm from '@fortune-sheet/core'
import type { Sheet } from '@fortune-sheet/core'
import {
  buildExcelPrintHtml,
  buildExcelPrintModel,
  DEFAULT_MAX_PRINT_CELLS,
} from '../src/lightweight-office/excel-print'

const require = createRequire(import.meta.url)
const coreCjs = require('@fortune-sheet/core')
import {
  applyFortuneBorders,
  MAX_EXPORT_RANGE_BORDER_CELLS,
} from '../src/lightweight-office/utils/xlsx-borders'
import { applyFortuneCellStyle } from '../src/lightweight-office/utils/xlsx-cell-formats'
import { sheetsToXlsxBuffer } from '../src/lightweight-office/utils/xlsx-convert'

function findPrintCell(
  model: ReturnType<typeof buildExcelPrintModel>,
  r: number,
  c: number,
) {
  for (const row of model.rows) {
    if (row.rowIndex !== r) continue
    return row.cells.find((cell) => cell.col === c)
  }
  return undefined
}

async function testAllBorderTypesInPrintAndExport(): Promise<void> {
  const borderTypes = [
    'border-all',
    'border-outside',
    'border-inside',
    'border-horizontal',
    'border-vertical',
    'border-top',
    'border-bottom',
    'border-left',
    'border-right',
  ] as const

  for (const borderType of borderTypes) {
    const data = Array.from({ length: 3 }, (_, r) =>
      Array.from({ length: 3 }, (_, c) => ({ v: `${r},${c}`, m: `${r},${c}` })),
    )
    const sheet: Sheet = {
      name: `Type_${borderType}`,
      row: 10,
      column: 10,
      data,
      config: {
        borderInfo: [
          {
            rangeType: 'range',
            borderType,
            style: 1,
            color: '#112233',
            range: [{ row: [0, 2], column: [0, 2] }],
          },
        ],
      },
    }

    const model = buildExcelPrintModel(sheet)
    assert.equal(model.renderedRows, 3, `${borderType}: print rows`)
    assert.equal(model.renderedCols, 3, `${borderType}: print cols`)

    const buf = await sheetsToXlsxBuffer([sheet])
    const wb = new ExcelJS.Workbook()
    await wb.xlsx.load(buf as never)
    const ws = wb.getWorksheet(`Type_${borderType}`)
    assert.ok(ws, `${borderType}: exported worksheet must exist`)

    for (let r = 0; r < 3; r += 1) {
      for (let c = 0; c < 3; c += 1) {
        const expectedTop =
          borderType === 'border-all'
          || ((borderType === 'border-outside' || borderType === 'border-top') && r === 0)
          || ((borderType === 'border-inside' || borderType === 'border-horizontal') && r > 0)
        const expectedBottom =
          borderType === 'border-all'
          || ((borderType === 'border-outside' || borderType === 'border-bottom') && r === 2)
          || ((borderType === 'border-inside' || borderType === 'border-horizontal') && r < 2)
        const expectedLeft =
          borderType === 'border-all'
          || ((borderType === 'border-outside' || borderType === 'border-left') && c === 0)
          || ((borderType === 'border-inside' || borderType === 'border-vertical') && c > 0)
        const expectedRight =
          borderType === 'border-all'
          || ((borderType === 'border-outside' || borderType === 'border-right') && c === 2)
          || ((borderType === 'border-inside' || borderType === 'border-vertical') && c < 2)

        const printBorders = findPrintCell(model, r, c)?.style.borders
        assert.equal(Boolean(printBorders?.top), expectedTop, `${borderType} print (${r},${c}) top`)
        assert.equal(Boolean(printBorders?.bottom), expectedBottom, `${borderType} print (${r},${c}) bottom`)
        assert.equal(Boolean(printBorders?.left), expectedLeft, `${borderType} print (${r},${c}) left`)
        assert.equal(Boolean(printBorders?.right), expectedRight, `${borderType} print (${r},${c}) right`)

        const xlBorder: Partial<ExcelJS.Borders> | undefined = ws.getCell(r + 1, c + 1).border
        assert.equal(Boolean(xlBorder?.top?.style), expectedTop, `${borderType} xlsx (${r},${c}) top`)
        assert.equal(Boolean(xlBorder?.bottom?.style), expectedBottom, `${borderType} xlsx (${r},${c}) bottom`)
        assert.equal(Boolean(xlBorder?.left?.style), expectedLeft, `${borderType} xlsx (${r},${c}) left`)
        assert.equal(Boolean(xlBorder?.right?.style), expectedRight, `${borderType} xlsx (${r},${c}) right`)
      }
    }
  }
}

async function testBorderNoneNeighborEdgeClearing(): Promise<void> {
  const data = Array.from({ length: 3 }, (_, r) =>
    Array.from({ length: 3 }, (_, c) => ({ v: `R${r}C${c}`, m: `R${r}C${c}` })),
  )
  const sheet: Sheet = {
    name: 'ClearNeighbors',
    row: 10,
    column: 10,
    data,
    config: {
      borderInfo: [
        {
          rangeType: 'range',
          borderType: 'border-all',
          style: 1,
          color: '#000000',
          range: [{ row: [0, 2], column: [0, 2] }],
        },
        {
          rangeType: 'range',
          borderType: 'border-none',
          range: [{ row: [1, 1], column: [1, 1] }],
        },
      ],
    },
  }

  // Print model: center cell (1,1) cleared AND immediate neighbor touching edges stripped.
  const model = buildExcelPrintModel(sheet)
  assert.equal(findPrintCell(model, 1, 1)?.style.borders, undefined, 'center cell cleared in print')
  assert.equal(findPrintCell(model, 0, 1)?.style.borders?.bottom, undefined, 'above neighbor bottom cleared in print')
  assert.equal(findPrintCell(model, 2, 1)?.style.borders?.top, undefined, 'below neighbor top cleared in print')
  assert.equal(findPrintCell(model, 1, 0)?.style.borders?.right, undefined, 'left neighbor right cleared in print')
  assert.equal(findPrintCell(model, 1, 2)?.style.borders?.left, undefined, 'right neighbor left cleared in print')
  assert.ok(findPrintCell(model, 0, 1)?.style.borders?.top, 'non-touching edge preserved in print')

  // XLSX export: same neighbor clearing verified after write + reload.
  const buf = await sheetsToXlsxBuffer([sheet])
  const wb = new ExcelJS.Workbook()
  await wb.xlsx.load(buf as never)
  const ws = wb.getWorksheet('ClearNeighbors')
  assert.ok(ws)
  assert.equal(ws.getCell('B2').border?.top, undefined)
  assert.equal(ws.getCell('B1').border?.bottom, undefined)
  assert.equal(ws.getCell('B3').border?.top, undefined)
  assert.equal(ws.getCell('A2').border?.right, undefined)
  assert.equal(ws.getCell('C2').border?.left, undefined)
  assert.equal(ws.getCell('B1').border?.top?.style, 'thin')
}

async function testWholeColumnBordersPrintAndExport(): Promise<void> {
  // 5 active rows x 3 columns, with whole-column border-all across columns A..AE (0..30) and 10,001 rows.
  const celldata = []
  for (let r = 0; r < 5; r += 1) {
    for (let c = 0; c < 3; c += 1) {
      celldata.push({ r, c, v: { v: `V_${r}_${c}`, m: `V_${r}_${c}`, bl: r === 0 ? 1 : 0 } })
    }
  }

  const sheet: Sheet = {
    name: 'WholeColBorders',
    row: 10_001,
    column: 31,
    celldata,
    config: {
      borderInfo: [
        {
          rangeType: 'range',
          borderType: 'border-all',
          style: 1,
          color: '#222222',
          range: [{ row: [0, 10_000], column: [0, 30] }],
        },
        // Clear a single active cell (B2) inside the whole-column border.
        {
          rangeType: 'range',
          borderType: 'border-none',
          range: [{ row: [1, 1], column: [1, 1] }],
        },
      ],
    },
  }

  // Print: initial used range is 5 x 3 (from populated cells), NOT 10,001 x 31.
  const model = buildExcelPrintModel(sheet)
  assert.equal(model.renderedRows, 5, 'whole-column border must not inflate print rows beyond active data')
  assert.equal(model.renderedCols, 3, 'whole-column border must not inflate print cols beyond active data')
  assert.equal(model.truncated, false)
  assert.equal(findPrintCell(model, 0, 0)?.style.borders?.top?.color, '#222222')
  assert.equal(findPrintCell(model, 4, 2)?.style.borders?.bottom?.color, '#222222')
  assert.equal(findPrintCell(model, 1, 1)?.style.borders, undefined, 'B2 cleared by border-none in print')
  assert.equal(findPrintCell(model, 0, 1)?.style.borders?.bottom, undefined, 'B1 bottom cleared by B2 border-none')

  // Direct applyFortuneBorders check: ZERO empty rows materialized outside active rows (1..5).
  const wbDirect = new ExcelJS.Workbook()
  const wsDirect = wbDirect.addWorksheet('WholeColBorders')
  const sharedStyle = { font: { bold: true } }
  for (let r = 0; r < 5; r += 1) {
    for (let c = 0; c < 3; c += 1) {
      const cell = wsDirect.getCell(r + 1, c + 1)
      cell.value = `V_${r}_${c}`
      if (r === 0) applyFortuneCellStyle(cell, { bl: 1 })
    }
  }
  wsDirect.getCell('D1').style = sharedStyle
  applyFortuneBorders(wsDirect, sheet)
  assert.equal(wsDirect.rowCount, 5, 'applyFortuneBorders must create zero empty rows beyond active data')
  assert.equal(wsDirect.actualRowCount, 5, 'actualRowCount must remain bounded to active rows')
  // Column styles applied for A..AE without mutating sharedStyle.
  assert.equal(sharedStyle.font.bold, true)
  assert.equal((sharedStyle as Partial<ExcelJS.Style>).border, undefined, 'shared cell style must not be mutated')
  assert.equal(wsDirect.getColumn(1).border?.top?.style, 'thin')
  assert.equal(wsDirect.getColumn(31).border?.right?.style, 'thin')

  // Full XLSX export roundtrip: trailing cells inherit column border, active styled cell preserves bold + border,
  // and B2 overrides column border with empty border.
  const buf = await sheetsToXlsxBuffer([sheet])
  const wbReloaded = new ExcelJS.Workbook()
  await wbReloaded.xlsx.load(buf as never)
  const wsReloaded = wbReloaded.getWorksheet('WholeColBorders')
  assert.ok(wsReloaded)
  assert.equal(wsReloaded.rowCount, 5, 'exported XLSX must contain zero empty trailing rows')
  assert.equal(wsReloaded.getCell('A1').font?.bold, true)
  assert.equal(wsReloaded.getCell('A1').border?.top?.style, 'thin')
  assert.equal(wsReloaded.getCell('B2').border?.top, undefined, 'B2 border-none must override column border')
  assert.equal(wsReloaded.getCell('B2').border?.left, undefined)
  assert.equal(wsReloaded.getCell('AE500').border?.top?.style, 'thin', 'trailing col AE cell inherits column border')
  assert.equal(wsReloaded.getCell('A500').border?.bottom?.style, 'thin', 'trailing col A cell inherits column border')
}

async function testWholeColumnOutsideAndInsideBorders(): Promise<void> {
  const sheet: Sheet = {
    name: 'WholeColOutsideInside',
    row: 10_001,
    column: 10,
    celldata: [
      { r: 0, c: 0, v: { v: 'H1', m: 'H1' } },
      { r: 0, c: 1, v: { v: 'H2', m: 'H2' } },
      { r: 0, c: 2, v: { v: 'H3', m: 'H3' } },
      { r: 2, c: 0, v: { v: 'D1', m: 'D1' } },
      { r: 2, c: 2, v: { v: 'D3', m: 'D3' } },
    ],
    config: {
      borderInfo: [
        {
          rangeType: 'range',
          borderType: 'border-outside',
          style: 8,
          color: '#0000FF',
          range: [{ row: [0, 10_000], column: [0, 2] }],
        },
        {
          rangeType: 'range',
          borderType: 'border-inside',
          style: 1,
          color: '#00AA00',
          range: [{ row: [0, 10_000], column: [0, 2] }],
        },
      ],
    },
  }

  // Print: active bounds are rows 0..2, cols 0..2.
  // Row 2 is NOT row 10,000, so row 2 must NOT get a false outside bottom border; it gets inner horizontal bottom!
  const model = buildExcelPrintModel(sheet)
  assert.equal(model.renderedRows, 3)
  assert.equal(model.renderedCols, 3)
  assert.equal(findPrintCell(model, 0, 0)?.style.borders?.top?.color, '#0000FF')
  assert.equal(findPrintCell(model, 0, 0)?.style.borders?.left?.color, '#0000FF')
  assert.equal(findPrintCell(model, 0, 0)?.style.borders?.right?.color, '#00AA00')
  assert.equal(findPrintCell(model, 0, 0)?.style.borders?.bottom?.color, '#00AA00')
  assert.equal(findPrintCell(model, 2, 0)?.style.borders?.bottom?.color, '#00AA00', 'clamped row 2 gets inner bottom, not false outside bottom')
  assert.equal(findPrintCell(model, 2, 2)?.style.borders?.right?.color, '#0000FF')

  // XLSX export: zero rows beyond row 3, column styles preserve left/right outside + inside.
  const buf = await sheetsToXlsxBuffer([sheet])
  const wb = new ExcelJS.Workbook()
  await wb.xlsx.load(buf as never)
  const ws = wb.getWorksheet('WholeColOutsideInside')
  assert.ok(ws)
  assert.equal(ws.rowCount, 3)
  assert.equal(ws.getCell('A1').border?.top?.style, 'medium')
  assert.equal(ws.getCell('A1').border?.left?.style, 'medium')
  assert.equal(ws.getCell('A1').border?.right?.style, 'thin')
  assert.equal(ws.getColumn(1).border?.left?.style, 'medium')
  assert.equal(ws.getColumn(3).border?.right?.style, 'medium')
}

async function testHiddenRowsColsAndMergedCells(): Promise<void> {
  const sheet: Sheet = {
    name: 'HiddenMerged',
    row: 5000,
    column: 20,
    celldata: [
      { r: 0, c: 0, v: { v: 'MergedHeader', m: 'MergedHeader', mc: { r: 0, c: 0, rs: 2, cs: 3 } } },
      { r: 2, c: 0, v: { v: 'HiddenRow', m: 'HiddenRow' } },
      { r: 3, c: 0, v: { v: 'VisibleA4', m: 'VisibleA4' } },
      { r: 3, c: 2, v: { v: 'VisibleC4', m: 'VisibleC4' } },
    ],
    config: {
      merge: {
        '0_0': { r: 0, c: 0, rs: 2, cs: 3 },
      },
      rowhidden: { '2': 0 },
      colhidden: { '1': 0 },
      borderInfo: [
        {
          rangeType: 'range',
          borderType: 'border-all',
          style: 1,
          color: '#334155',
          range: [{ row: [0, 4999], column: [0, 2] }],
        },
      ],
    },
  }

  const model = buildExcelPrintModel(sheet)
  assert.equal(model.renderedRows, 3, 'hidden row 2 excluded')
  assert.equal(model.renderedCols, 2, 'hidden col 1 excluded')
  const anchor = model.rows[0].cells[0]
  assert.equal(anchor.rowSpan, 2)
  assert.equal(anchor.colSpan, 2)
  assert.equal(anchor.style.borders?.top?.color, '#334155')
  assert.equal(anchor.style.borders?.right?.color, '#334155')
  assert.equal(anchor.style.borders?.bottom?.color, '#334155')
  assert.equal(anchor.style.borders?.left?.color, '#334155')

  const buf = await sheetsToXlsxBuffer([sheet])
  const wb = new ExcelJS.Workbook()
  await wb.xlsx.load(buf as never)
  const ws = wb.getWorksheet('HiddenMerged')
  assert.ok(ws)
  assert.equal(ws.rowCount, 4, 'no empty trailing rows beyond row 4')
  assert.equal(ws.getCell('A1').border?.top?.style, 'thin')
  assert.equal(ws.getCell('C2').border?.right?.style, 'thin')
  assert.equal(ws.getCell('C2').border?.bottom?.style, 'thin')
}

async function test10001x31RangeClampingPrintAndExport(): Promise<void> {
  // Border-only 10,001 x 31 sheet (Probe 4 scenario): must clamp to maxCells (20,000) before map allocation.
  const borderOnlySheet: Sheet = {
    name: 'Range10001x31',
    row: 10_001,
    column: 31,
    celldata: [],
    config: {
      borderInfo: [
        {
          rangeType: 'range',
          borderType: 'border-outside',
          style: 8,
          color: '#111827',
          range: [{ row: [0, 10_000], column: [0, 30] }],
        },
      ],
    },
  }

  const start = performance.now()
  const model = buildExcelPrintModel(borderOnlySheet)
  const elapsedMs = performance.now() - start

  assert.equal(model.truncated, true)
  assert.equal(model.totalVisibleRows, 10_001)
  assert.equal(model.totalVisibleCols, 31)
  assert.equal(model.renderedCols, 31)
  assert.equal(model.renderedRows, Math.floor(DEFAULT_MAX_PRINT_CELLS / 31))
  assert.ok(model.renderedCells <= DEFAULT_MAX_PRINT_CELLS)
  assert.ok(elapsedMs < 2000, `clamped 10,001x31 print model should be fast (took ${elapsedMs.toFixed(1)}ms)`)

  // Top edge (row 0) has outside top border; clipped last rendered row (644) must NOT have false bottom border.
  assert.equal(findPrintCell(model, 0, 0)?.style.borders?.top?.color, '#111827')
  assert.equal(findPrintCell(model, 0, 0)?.style.borders?.left?.color, '#111827')
  assert.equal(findPrintCell(model, model.renderedRows - 1, 0)?.style.borders?.bottom, undefined)
  assert.equal(findPrintCell(model, model.renderedRows - 1, 30)?.style.borders?.right?.color, '#111827')

  // CSS sanitization still enforced on clamped range borders.
  const maliciousSheet: Sheet = {
    name: 'SanitizedRange',
    data: [[{ v: 'ok', m: 'ok' }]],
    config: {
      borderInfo: [
        {
          rangeType: 'range',
          borderType: 'border-all',
          style: 1,
          color: 'red; background:url(javascript:alert(1))',
          range: [{ row: [0, 10_000], column: [0, 30] }],
        },
      ],
    },
  }
  const { html } = buildExcelPrintHtml(maliciousSheet)
  assert.ok(!html.includes('javascript:'), 'malicious border color must be sanitized to fallback #000000')
  assert.ok(html.includes('border-top:1px solid #000000'))

  // Large non-whole-column range (e.g., rows 10..10010 x cols 0..30) on a 10-row sheet must create zero trailing rows.
  const wbNonWhole = new ExcelJS.Workbook()
  const wsNonWhole = wbNonWhole.addWorksheet('NonWholeLarge')
  for (let r = 0; r < 5; r += 1) {
    wsNonWhole.getCell(r + 1, 1).value = `Row${r}`
  }
  applyFortuneBorders(wsNonWhole, {
    name: 'NonWholeLarge',
    row: 20_000,
    column: 40,
    config: {
      borderInfo: [
        {
          rangeType: 'range',
          borderType: 'border-all',
          style: 1,
          color: '#444444',
          range: [{ row: [10, 10_010], column: [0, 30] }],
        },
      ],
    },
  })
  assert.equal(wsNonWhole.rowCount, 5, 'non-whole-column oversized range outside active bounds creates zero trailing rows')

  // Oversized active sheet (1000 x 31 = 31,000 populated cells) with non-whole-column range respects MAX_EXPORT_RANGE_BORDER_CELLS cap.
  const wbCapped = new ExcelJS.Workbook()
  const wsCapped = wbCapped.addWorksheet('CappedActive')
  wsCapped.getCell(1, 1).value = 'Start'
  wsCapped.getCell(1000, 31).value = 'End'
  applyFortuneBorders(wsCapped, {
    name: 'CappedActive',
    row: 5000,
    column: 50,
    config: {
      borderInfo: [
        {
          rangeType: 'range',
          borderType: 'border-all',
          style: 1,
          color: '#555555',
          range: [{ row: [1, 999], column: [0, 30] }],
        },
      ],
    },
  })
  let borderedCells = 0
  wsCapped.eachRow({ includeEmpty: true }, (row) => {
    row.eachCell({ includeEmpty: true }, (cell) => {
      if (cell.border?.top?.style) borderedCells += 1
    })
  })
  assert.ok(borderedCells > 0 && borderedCells <= MAX_EXPORT_RANGE_BORDER_CELLS, `bordered cells (${borderedCells}) must be capped at ${MAX_EXPORT_RANGE_BORDER_CELLS}`)
}

async function testWholeRowBordersExport(): Promise<void> {
  const wb = new ExcelJS.Workbook()
  const ws = wb.addWorksheet('WholeRow')
  ws.getCell('A1').value = 'Header1'
  ws.getCell('B1').value = 'Header2'
  ws.getCell('A2').value = 'Data1'

  applyFortuneBorders(ws, {
    name: 'WholeRow',
    row: 100,
    column: 1000,
    config: {
      borderInfo: [
        {
          rangeType: 'range',
          borderType: 'border-bottom',
          style: 8,
          color: '#111111',
          range: [{ row: [0, 0], column: [0, 999] }],
        },
      ],
    },
  })

  // Row 1 must NOT materialize 1000 empty trailing cells.
  assert.equal(ws.getRow(1).cellCount, 2, 'whole-row border must not materialize empty trailing cells')
  assert.equal(ws.getCell('A1').border?.bottom?.style, 'medium')
  assert.equal(ws.getCell('B1').border?.bottom?.style, 'medium')

  const raw = await wb.xlsx.writeBuffer()
  const wb2 = new ExcelJS.Workbook()
  await wb2.xlsx.load(raw as never)
  const ws2 = wb2.getWorksheet('WholeRow')
  assert.ok(ws2)
  assert.equal(ws2.getCell('Z1').border?.bottom?.style, 'medium', 'trailing col in row 1 inherits row border')
  assert.equal(ws2.getCell('Z2').border?.bottom, undefined)
}

async function test50kBorderViewportSpatialIndex(): Promise<void> {
  const rowCount = 10_000
  const colCount = 5
  const data = Array.from({ length: rowCount }, () =>
    Array.from({ length: colCount }, () => ({ v: 'x', m: 'x' })),
  )
  // 50,000 individual cell borders (10,000 rows x 5 cols)
  const borderInfo: Array<Record<string, unknown>> = []
  for (let r = 0; r < rowCount; r += 1) {
    for (let c = 0; c < colCount; c += 1) {
      borderInfo.push({
        rangeType: 'cell',
        value: {
          row_index: r,
          col_index: c,
          l: { style: 1, color: '#111111' },
          r: { style: 1, color: '#222222' },
          t: { style: 1, color: '#333333' },
          b: { style: 1, color: '#444444' },
        },
      })
    }
  }
  // Interleaved range border-none clearing row 5002 col 2
  borderInfo.push({
    rangeType: 'range',
    borderType: 'border-none',
    range: [{ row: [5002, 5002], column: [2, 2] }],
  })
  // Range border-left overlapping a 2x2 merged region at (5005, 1)
  borderInfo.push({
    rangeType: 'range',
    borderType: 'border-left',
    style: 8,
    color: '#ff0000',
    range: [{ row: [5005, 5006], column: [2, 2] }],
  })

  for (const [label, core] of [['ESM', coreEsm], ['CJS', coreCjs]] as const) {
    const ctx = core.defaultContext()
    ctx.currentSheetId = 'border-50k'
    ctx.config = {
      borderInfo,
      merge: {
        '5005_1': { r: 5005, c: 1, rs: 2, cs: 2 },
      },
    }
    ctx.luckysheetfile = [
      {
        id: 'border-50k',
        name: 'Border50k',
        status: 1,
        order: 0,
        data,
        config: ctx.config,
      },
    ]

    // Warm up spatial index on first query
    const first = core.getBorderInfoComputeRange(ctx, 5000, 5030, 0, 4)
    assert.equal(first['5000_0']?.l?.color, '#111111', `${label}: viewport cell border present`)
    assert.equal(first['4999_0'], undefined, `${label}: out-of-viewport cell excluded`)
    assert.equal(first['5002_2'], undefined, `${label}: interleaved range border-none must clear cell border`)
    assert.equal(first['5005_2']?.l, null, `${label}: merged interior left border must be nulled by merge pre-index`)

    // Steady-state query over 30 visible rows must be O(R_vis * C_vis), well under 10ms
    const t0 = performance.now()
    for (let iter = 0; iter < 20; iter += 1) {
      const vp = core.getBorderInfoComputeRange(ctx, 5000 + iter, 5030 + iter, 0, 4)
      assert.ok(vp[`${5000 + iter}_0`] != null)
    }
    const avgMs = (performance.now() - t0) / 20
    assert.ok(avgMs < 10, `${label}: 50k border viewport query should average < 10ms (got ${avgMs.toFixed(2)}ms)`)

    // Replacing borderInfo reference invalidates spatial index immediately
    const updatedBorders = borderInfo.concat([
      {
        rangeType: 'cell',
        value: {
          row_index: 5000,
          col_index: 0,
          l: { style: 8, color: '#00ff00' },
        },
      },
    ])
    ctx.config = {
      ...ctx.config,
      borderInfo: updatedBorders,
    }
    ctx.luckysheetfile[0].config = ctx.config
    const afterUpdate = core.getBorderInfoComputeRange(ctx, 5000, 5005, 0, 4)
    assert.equal(afterUpdate['5000_0']?.l?.color, '#00ff00', `${label}: new borderInfo ref must invalidate spatial index`)
  }
}

async function testCrossViewportRangeBorderClipping(): Promise<void> {
  const rowCount = 105
  const colCount = 12
  const data = Array.from({ length: rowCount }, () =>
    Array.from({ length: colCount }, () => ({ v: 'v', m: 'v' })),
  )

  for (const [label, core] of [['ESM', coreEsm], ['CJS', coreCjs]] as const) {
    const makeCtx = (borderType: string, color = '#112233') => {
      const ctx = core.defaultContext()
      ctx.currentSheetId = 'vp-clip'
      ctx.config = {
        borderInfo: [
          {
            rangeType: 'range',
            borderType,
            style: 1,
            color,
            range: [{ row: [0, 100], column: [0, 5] }],
          },
        ],
      }
      ctx.luckysheetfile = [
        {
          id: 'vp-clip',
          name: 'ViewportClip',
          status: 1,
          order: 0,
          data,
          config: ctx.config,
        },
      ]
      return ctx
    }

    // 1. border-outside clipped vertically to rows 20..50: no phantom top/bottom edges at viewport boundary
    const outsideCtx = makeCtx('border-outside')
    const outsideMid = core.getBorderInfoComputeRange(outsideCtx, 20, 50, 0, 10)
    for (let c = 0; c <= 5; c += 1) {
      assert.equal(outsideMid[`20_${c}`]?.t, undefined, `${label}: border-outside must not draw phantom top at row 20 col ${c}`)
      assert.equal(outsideMid[`50_${c}`]?.b, undefined, `${label}: border-outside must not draw phantom bottom at row 50 col ${c}`)
    }
    assert.equal(outsideMid['20_0']?.l?.color, '#112233', `${label}: real left edge preserved at row 20`)
    assert.equal(outsideMid['35_0']?.l?.color, '#112233', `${label}: real left edge preserved at row 35`)
    assert.equal(outsideMid['50_0']?.l?.color, '#112233', `${label}: real left edge preserved at row 50`)
    assert.equal(outsideMid['20_5']?.r?.color, '#112233', `${label}: real right edge preserved at row 20`)
    assert.equal(outsideMid['50_5']?.r?.color, '#112233', `${label}: real right edge preserved at row 50`)
    assert.equal(outsideMid['35_2'], undefined, `${label}: interior cell has no outside border`)

    // When viewport includes true top (row 0) or true bottom (row 100), real edges are drawn
    const outsideTop = core.getBorderInfoComputeRange(outsideCtx, 0, 30, 0, 10)
    assert.equal(outsideTop['0_2']?.t?.color, '#112233', `${label}: true top edge drawn at row 0`)
    assert.equal(outsideTop['30_2']?.b, undefined, `${label}: no phantom bottom edge at row 30`)
    const outsideBot = core.getBorderInfoComputeRange(outsideCtx, 80, 100, 0, 10)
    assert.equal(outsideBot['100_2']?.b?.color, '#112233', `${label}: true bottom edge drawn at row 100`)
    assert.equal(outsideBot['80_2']?.t, undefined, `${label}: no phantom top edge at row 80`)

    // 2. border-top & border-bottom outside viewport emit zero phantom borders
    const topCtx = makeCtx('border-top')
    const topMid = core.getBorderInfoComputeRange(topCtx, 20, 50, 0, 10)
    assert.equal(Object.keys(topMid).length, 0, `${label}: border-top outside viewport must emit no borders`)
    const topVis = core.getBorderInfoComputeRange(topCtx, 0, 10, 2, 4)
    assert.equal(topVis['0_2']?.t?.color, '#112233', `${label}: border-top draws on visible col segment`)
    assert.equal(topVis['0_4']?.t?.color, '#112233', `${label}: border-top draws on visible col segment end`)
    assert.equal(topVis['0_1'], undefined, `${label}: border-top excludes cols outside viewport`)

    const botCtx = makeCtx('border-bottom')
    const botMid = core.getBorderInfoComputeRange(botCtx, 20, 50, 0, 10)
    assert.equal(Object.keys(botMid).length, 0, `${label}: border-bottom outside viewport must emit no borders`)
    const botVis = core.getBorderInfoComputeRange(botCtx, 90, 100, 1, 3)
    assert.equal(botVis['100_1']?.b?.color, '#112233', `${label}: border-bottom draws on visible col segment`)
    assert.equal(botVis['100_3']?.b?.color, '#112233', `${label}: border-bottom draws on visible col segment end`)

    // 3. border-left & border-right respect original column boundaries
    const leftCtx = makeCtx('border-left')
    const leftHidden = core.getBorderInfoComputeRange(leftCtx, 20, 50, 2, 8)
    assert.equal(Object.keys(leftHidden).length, 0, `${label}: border-left outside viewport cols must emit no phantom borders`)
    const leftVis = core.getBorderInfoComputeRange(leftCtx, 20, 50, 0, 4)
    assert.equal(leftVis['20_0']?.l?.color, '#112233', `${label}: border-left draws on col 0 in visible rows`)
    assert.equal(leftVis['50_0']?.l?.color, '#112233', `${label}: border-left draws on col 0 at row 50`)

    const rightCtx = makeCtx('border-right')
    const rightHidden = core.getBorderInfoComputeRange(rightCtx, 20, 50, 0, 3)
    assert.equal(Object.keys(rightHidden).length, 0, `${label}: border-right outside viewport cols must emit no phantom borders`)
    const rightVis = core.getBorderInfoComputeRange(rightCtx, 20, 50, 3, 8)
    assert.equal(rightVis['20_5']?.r?.color, '#112233', `${label}: border-right draws on col 5 in visible rows`)
    assert.equal(rightVis['50_5']?.r?.color, '#112233', `${label}: border-right draws on col 5 at row 50`)

    // 4. border-inside uses original bounds so row 20 keeps top inner border and row 50 keeps bottom inner border
    const insideCtx = makeCtx('border-inside')
    const insideMid = core.getBorderInfoComputeRange(insideCtx, 20, 50, 0, 5)
    assert.equal(insideMid['20_0']?.t?.color, '#112233', `${label}: border-inside row 20 keeps interior top border`)
    assert.equal(insideMid['20_0']?.b?.color, '#112233', `${label}: border-inside row 20 keeps interior bottom border`)
    assert.equal(insideMid['20_0']?.l, undefined, `${label}: border-inside col 0 omits outer left border`)
    assert.equal(insideMid['20_0']?.r?.color, '#112233', `${label}: border-inside col 0 keeps interior right border`)
    assert.equal(insideMid['50_5']?.t?.color, '#112233', `${label}: border-inside row 50 keeps interior top border`)
    assert.equal(insideMid['50_5']?.b?.color, '#112233', `${label}: border-inside row 50 keeps interior bottom border`)
    assert.equal(insideMid['50_5']?.l?.color, '#112233', `${label}: border-inside col 5 keeps interior left border`)
    assert.equal(insideMid['50_5']?.r, undefined, `${label}: border-inside col 5 omits outer right border`)

    // 5. border-horizontal & border-vertical keep interior lines at viewport edges
    const horizCtx = makeCtx('border-horizontal')
    const horizMid = core.getBorderInfoComputeRange(horizCtx, 20, 50, 0, 5)
    assert.equal(horizMid['20_2']?.t?.color, '#112233', `${label}: border-horizontal row 20 keeps interior top`)
    assert.equal(horizMid['50_2']?.b?.color, '#112233', `${label}: border-horizontal row 50 keeps interior bottom`)

    const vertCtx = makeCtx('border-vertical')
    const vertMid = core.getBorderInfoComputeRange(vertCtx, 20, 50, 1, 4)
    assert.equal(vertMid['30_1']?.l?.color, '#112233', `${label}: border-vertical col 1 keeps interior left`)
    assert.equal(vertMid['30_4']?.r?.color, '#112233', `${label}: border-vertical col 4 keeps interior right`)
  }
}

async function main(): Promise<void> {
  await testAllBorderTypesInPrintAndExport()
  await testBorderNoneNeighborEdgeClearing()
  await testWholeColumnBordersPrintAndExport()
  await testWholeColumnOutsideAndInsideBorders()
  await testHiddenRowsColsAndMergedCells()
  await test10001x31RangeClampingPrintAndExport()
  await testWholeRowBordersExport()
  await test50kBorderViewportSpatialIndex()
  await testCrossViewportRangeBorderClipping()
  console.log('excel range border bounds: ok')
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
