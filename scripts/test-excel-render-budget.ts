import assert from 'node:assert/strict'
import ExcelJS from 'exceljs'
import { csvBufferToSheets, xlsxBufferToSheets } from '../src/lightweight-office/utils/xlsx-convert'
import { checkWorkbookRenderBudget } from '../src/lightweight-office/utils/xlsx-coordinates'

const LAYOUT_TOO_LARGE_ERROR = {
  message: 'The spreadsheet layout is too large to display',
}

async function buildSparse40kXlsxBuffer(): Promise<ArrayBuffer> {
  const workbook = new ExcelJS.Workbook()
  const sheet = workbook.addWorksheet('Sparse40k')
  sheet.getCell('A1').value = 'Header'
  sheet.getCell('A40000').value = 'Footer'
  const raw = await workbook.xlsx.writeBuffer()
  const bytes = new Uint8Array(raw as ArrayBuffer)
  return bytes.slice().buffer
}

function buildCsv50kBuffer(): ArrayBuffer {
  const lines = new Array<string>(50_000)
  lines[0] = 'id,label,amount'
  for (let i = 1; i < 50_000; i += 1) {
    lines[i] = `${i},row-${i},${i * 10}`
  }
  const encoded = new TextEncoder().encode(lines.join('\n'))
  return encoded.slice().buffer
}

async function testSparse40kXlsxOpens(): Promise<void> {
  const buffer = await buildSparse40kXlsxBuffer()
  const sheets = await xlsxBufferToSheets(buffer)
  assert.equal(sheets.length, 1, 'sparse 40k workbook should open with 1 sheet')
  const cells = sheets[0].celldata ?? []
  const a1 = cells.find((cell) => cell.r === 0 && cell.c === 0)
  const a40000 = cells.find((cell) => cell.r === 39_999 && cell.c === 0)
  assert.equal(a1?.v?.v, 'Header', 'A1 cell value should be intact')
  assert.equal(a40000?.v?.v, 'Footer', 'A40000 cell value should be intact')
}

function testCsv50kOpens(): void {
  const buffer = buildCsv50kBuffer()
  const sheets = csvBufferToSheets(buffer)
  assert.equal(sheets.length, 1, '50k-row CSV should open with 1 sheet')
  assert.equal(sheets[0].row, 50_049, 'padded row count should match 50,000 + 49')
  const cells = sheets[0].celldata ?? []
  const first = cells.find((cell) => cell.r === 0 && cell.c === 0)
  const last = cells.find((cell) => cell.r === 49_999 && cell.c === 2)
  assert.equal(first?.v?.v, 'id', 'first CSV header cell should be intact')
  assert.equal(last?.v?.v, 499_990, 'last CSV row value should be intact')
}

function testRenderBudgetLimits(): void {
  // Backward-compatible 2-tuples for sparse 40k XLSX and 50k CSV.
  assert.doesNotThrow(() => checkWorkbookRenderBudget([[40_049, 60]]))
  assert.doesNotThrow(() => checkWorkbookRenderBudget([[50_049, 60]]))

  // Per-sheet active matrix limit: 4,000,000 passes, 4,000,001 and 100,000 x 100 fail.
  assert.doesNotThrow(() => checkWorkbookRenderBudget([[4_000_000, 1]]))
  assert.throws(
    () => checkWorkbookRenderBudget([[4_000_001, 1]]),
    LAYOUT_TOO_LARGE_ERROR,
  )
  assert.throws(
    () => checkWorkbookRenderBudget([[100_000, 100]]),
    LAYOUT_TOO_LARGE_ERROR,
  )

  // Workbook cumulative matrix limit: 8,000,000 passes across sheets, > 8,000,000 fails.
  assert.doesNotThrow(() => checkWorkbookRenderBudget([[4_000_000, 1], [4_000_000, 1]]))
  assert.throws(
    () => checkWorkbookRenderBudget([[4_000_000, 1], [4_000_000, 1], [1, 1]]),
    LAYOUT_TOO_LARGE_ERROR,
  )
  assert.throws(
    () => checkWorkbookRenderBudget([[50_049, 60], [50_049, 60], [50_049, 60]]),
    LAYOUT_TOO_LARGE_ERROR,
  )

  // Optional populated-cell cap: 1,000,000 passes, > 1,000,000 fails (single and multi-sheet).
  assert.doesNotThrow(() => checkWorkbookRenderBudget([[50_049, 60, 1_000_000]]))
  assert.throws(
    () => checkWorkbookRenderBudget([[50_049, 60, 1_000_001]]),
    LAYOUT_TOO_LARGE_ERROR,
  )
  assert.throws(
    () => checkWorkbookRenderBudget([[20_000, 60, 600_000], [20_000, 60, 400_001]]),
    LAYOUT_TOO_LARGE_ERROR,
  )
}

async function main(): Promise<void> {
  await testSparse40kXlsxOpens()
  testCsv50kOpens()
  testRenderBudgetLimits()
  console.log('Excel render budget regression tests passed')
}

main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
