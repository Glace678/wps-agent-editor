import assert from 'node:assert/strict'
import ExcelJS from 'exceljs'
import {
  FormulaCache,
  defaultContext,
  deleteSelectedCellText,
  handlePaste,
  selectionCache,
  type Sheet,
} from '@fortune-sheet/core'
import { sheetsToXlsxBuffer } from '../src/lightweight-office/utils/xlsx-convert'

function makeGrid(rows: number, cols: number) {
  return Array.from({ length: rows }, () => Array.from({ length: cols }, () => null as unknown))
}

function makeContext(rows = 12, cols = 12) {
  const ctx = defaultContext(undefined as never)
  ctx.formulaCache = new FormulaCache()
  ctx.currentSheetId = 'sheet-1'
  ctx.allowEdit = true
  ctx.luckysheetCellUpdate = []
  ctx.groupValuesRefreshData = []
  ctx.config = {}
  ctx.luckysheetfile = [
    {
      id: 'sheet-1',
      name: 'Sheet1',
      order: 0,
      row: rows,
      column: cols,
      data: makeGrid(rows, cols) as Sheet['data'],
      config: {},
      calcChain: [],
    },
  ]
  ctx.luckysheet_select_save = [{ row: [0, 0], column: [0, 0], row_focus: 0, column_focus: 0 }]
  return ctx
}

function makePasteEvent(plain: string) {
  return {
    clipboardData: {
      files: [],
      getData(type: string) {
        return type === 'text/plain' ? plain : ''
      },
    },
    preventDefault() {},
    stopPropagation() {},
  } as unknown as ClipboardEvent
}

async function main() {
  const ctx = makeContext(10, 10)
  const sheet = ctx.luckysheetfile[0]
  const data = sheet.data!
  const tsvRow = '\t0\tfalse\t#DIV/0!\t2026-01-15\t00123\t\'00123\t=1+1'

  // Row 0 (Excel row 1): null cells
  ctx.luckysheet_select_save = [{ row: [0, 0], column: [0, 0], row_focus: 0, column_focus: 0 }]
  selectionCache.isPasteAction = true
  handlePaste(ctx, makePasteEvent(tsvRow))

  // Row 1 (Excel row 2): cleared {} cells produced by deleteSelectedCellText
  for (let c = 0; c < 8; c += 1) {
    data[1][c] = { v: 'stale', m: 'stale', ct: { fa: 'General', t: 'g' } }
  }
  ctx.luckysheet_select_save = [{ row: [1, 1], column: [0, 7], row_focus: 1, column_focus: 0 }]
  deleteSelectedCellText(ctx)
  ctx.luckysheet_select_save = [{ row: [1, 1], column: [0, 0], row_focus: 1, column_focus: 0 }]
  selectionCache.isPasteAction = true
  handlePaste(ctx, makePasteEvent(tsvRow))

  // Row 2 (Excel row 3): existing numeric cells with style attributes
  for (let c = 0; c < 8; c += 1) {
    data[2][c] = {
      v: 777,
      m: '777',
      ct: { fa: 'General', t: 'n' },
      bg: '#fff3cd',
      bl: 1,
    }
  }
  ctx.luckysheet_select_save = [{ row: [2, 2], column: [0, 0], row_focus: 2, column_focus: 0 }]
  selectionCache.isPasteAction = true
  handlePaste(ctx, makePasteEvent(tsvRow))

  // Row 3 (Excel row 4): @ text-formatted cells (must remain literal text)
  for (let c = 0; c < 8; c += 1) {
    data[3][c] = { ct: { fa: '@', t: 's' } }
  }
  ctx.luckysheet_select_save = [{ row: [3, 3], column: [0, 0], row_focus: 3, column_focus: 0 }]
  selectionCache.isPasteAction = true
  handlePaste(ctx, makePasteEvent(tsvRow))

  const buffer = await sheetsToXlsxBuffer(ctx.luckysheetfile as unknown as Sheet[])
  const workbook = new ExcelJS.Workbook()
  await workbook.xlsx.load(Buffer.from(buffer) as unknown as ArrayBuffer)
  const ws = workbook.getWorksheet('Sheet1')
  assert.ok(ws, 'Sheet1 should exist in exported XLSX')
  if (!ws) throw new Error('Sheet1 missing')

  // Verify rows 1, 2, 3 (null, {}, existing numeric/styled General) produce identical XLSX types & values
  for (const excelRow of [1, 2, 3]) {
    // Col 1 (A): blank ""
    const blankCell = ws.getCell(excelRow, 1)
    assert.ok(
      blankCell.value === '' || blankCell.value === null || blankCell.value === undefined,
      `row ${excelRow} col A should be blank, got ${JSON.stringify(blankCell.value)}`,
    )
    assert.notEqual(blankCell.type, ExcelJS.ValueType.Number, `row ${excelRow} col A must not become number 0`)

    // Col 2 (B): 0 (Number)
    const zeroCell = ws.getCell(excelRow, 2)
    assert.equal(zeroCell.type, ExcelJS.ValueType.Number, `row ${excelRow} col B should be Number`)
    assert.equal(zeroCell.value, 0, `row ${excelRow} col B should equal 0`)

    // Col 3 (C): false (Boolean)
    const boolCell = ws.getCell(excelRow, 3)
    assert.equal(boolCell.type, ExcelJS.ValueType.Boolean, `row ${excelRow} col C should be Boolean`)
    assert.equal(boolCell.value, false, `row ${excelRow} col C should equal false`)

    // Col 4 (D): #DIV/0! (Error)
    const errCell = ws.getCell(excelRow, 4)
    assert.equal(errCell.type, ExcelJS.ValueType.Error, `row ${excelRow} col D should be Error`)
    assert.deepEqual(errCell.value, { error: '#DIV/0!' }, `row ${excelRow} col D should equal #DIV/0!`)

    // Col 5 (E): 2026-01-15 (Date)
    const dateCell = ws.getCell(excelRow, 5)
    assert.equal(dateCell.type, ExcelJS.ValueType.Date, `row ${excelRow} col E should be Date`)
    assert.ok(dateCell.value instanceof Date, `row ${excelRow} col E value should be Date`)
    assert.equal(dateCell.value.toISOString().slice(0, 10), '2026-01-15')

    // Col 6 (F): 00123 -> 123 (Number)
    const numCell = ws.getCell(excelRow, 6)
    assert.equal(numCell.type, ExcelJS.ValueType.Number, `row ${excelRow} col F should be Number`)
    assert.equal(numCell.value, 123)

    // Col 7 (G): '00123 -> "00123" (String without leading apostrophe)
    const quoteCell = ws.getCell(excelRow, 7)
    assert.equal(quoteCell.type, ExcelJS.ValueType.String, `row ${excelRow} col G should be String`)
    assert.equal(quoteCell.value, '00123')

    // Col 8 (H): =1+1 (Formula with numeric result 2)
    const formulaCell = ws.getCell(excelRow, 8)
    assert.equal(formulaCell.type, ExcelJS.ValueType.Formula, `row ${excelRow} col H should be Formula`)
    assert.deepEqual(formulaCell.value, { formula: '1+1', result: 2 })
  }

  // Verify row 4 (@ text-formatted cells) preserves every token as literal text
  const expectedLiteral = ['', '0', 'false', '#DIV/0!', '2026-01-15', '00123', "'00123", '=1+1']
  for (let i = 0; i < expectedLiteral.length; i += 1) {
    const literalCell: ExcelJS.Cell = ws.getCell(4, i + 1)
    if (expectedLiteral[i] === '') {
      assert.ok(literalCell.value === '' || literalCell.value === null || literalCell.value === undefined)
    } else {
      assert.equal(literalCell.type, ExcelJS.ValueType.String, `row 4 col ${i + 1} should remain String`)
      assert.equal(literalCell.value, expectedLiteral[i])
    }
  }

  console.log('PASS  TSV paste type parsing & apostrophe stripping round-trip cleanly through XLSX')
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
