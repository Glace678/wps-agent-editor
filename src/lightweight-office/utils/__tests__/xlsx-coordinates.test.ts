import assert from 'node:assert/strict'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import ExcelJS from 'exceljs'
import type { Sheet } from '@fortune-sheet/core'
import { uniqueSheetName } from '../xlsx-coordinates'
import { sheetsToXlsxBuffer } from '../xlsx-convert'

function makeSheet(name: string, index: number): Sheet {
  return {
    name,
    id: `sheet_${index}`,
    row: 84,
    column: 60,
    status: index === 0 ? 1 : 0,
    celldata: [{ r: 0, c: 0, v: { v: name, m: name } }],
  }
}

export async function runUniqueSheetNameTests(): Promise<void> {
  // 1. Direct unit tests for uniqueSheetName
  {
    const used = new Set<string>()
    assert.equal(uniqueSheetName("'Q1 Report'", 0, used), 'Q1 Report')
    assert.equal(uniqueSheetName("'''", 1, used), 'Sheet2')
    assert.equal(uniqueSheetName("' '", 2, used), 'Sheet3')
    assert.equal(uniqueSheetName("' 'Report' '", 3, used), 'Report')
    assert.equal(uniqueSheetName("O'Brien", 4, used), "O'Brien")
    assert.equal(uniqueSheetName("Q1's Summary", 5, used), "Q1's Summary")
  }

  // 2. 32-character name whose 31st character is an apostrophe (truncation exposes trailing `'`)
  {
    const used = new Set<string>()
    const truncatedAtQuote = `${'a'.repeat(30)}'b`
    assert.equal(truncatedAtQuote.length, 32)
    const result = uniqueSheetName(truncatedAtQuote, 0, used)
    assert.equal(result, 'a'.repeat(30))
    assert.ok(!result.startsWith("'") && !result.endsWith("'"))
    assert.ok(result.length <= 31)

    const truncatedAtSpaceQuote = `${'b'.repeat(29)} 'c`
    const result2 = uniqueSheetName(truncatedAtSpaceQuote, 1, used)
    assert.equal(result2, 'b'.repeat(29))
    assert.ok(!result2.startsWith("'") && !result2.endsWith("'"))
    assert.ok(result2.length <= 31)
  }

  // 3. Duplicate names colliding after apostrophe stripping (case-insensitive)
  {
    const used = new Set<string>()
    assert.equal(uniqueSheetName('Q1 Report', 0, used), 'Q1 Report')
    assert.equal(uniqueSheetName("'Q1 Report'", 1, used), 'Q1 Report 2')
    assert.equal(uniqueSheetName("' 'q1 report' '", 2, used), 'q1 report 3')
  }

  // 4. Duplicate long names where suffix truncation exposes a trailing apostrophe
  {
    const used = new Set<string>()
    const longWithQuoteAt29 = `${'x'.repeat(28)}'yz`
    assert.equal(longWithQuoteAt29.length, 31)
    const first = uniqueSheetName(longWithQuoteAt29, 0, used)
    const second = uniqueSheetName(longWithQuoteAt29, 1, used)
    assert.equal(first, longWithQuoteAt29)
    assert.equal(second, `${'x'.repeat(28)} 2`)
    assert.ok(!second.startsWith("'") && !second.endsWith("'"))
    assert.ok(second.length <= 31)
  }

  // 5. End-to-end sheetsToXlsxBuffer export & ExcelJS reload verification
  {
    const inputNames = [
      "'Q1 Report'",
      "'''",
      "O'Brien",
      `${'a'.repeat(30)}'b`,
      'Q1 Report',
      "' 'Q1 Report' '",
      `${'x'.repeat(28)}'yz`,
      `${'x'.repeat(28)}'yz`,
    ]
    const sheets = inputNames.map((name, index) => makeSheet(name, index))
    const buffer = await sheetsToXlsxBuffer(sheets)
    assert.ok(buffer.byteLength > 0, 'exported xlsx buffer must be non-empty')

    const workbook = new ExcelJS.Workbook()
    await workbook.xlsx.load(buffer as never)
    const exportedNames = workbook.worksheets.map((ws) => ws.name)

    assert.deepEqual(exportedNames, [
      'Q1 Report',
      'Sheet2',
      "O'Brien",
      'a'.repeat(30),
      'Q1 Report 2',
      'Q1 Report 3',
      `${'x'.repeat(28)}'yz`,
      `${'x'.repeat(28)} 2`,
    ])

    for (const exportedName of exportedNames) {
      assert.ok(exportedName.length >= 1 && exportedName.length <= 31)
      assert.ok(!exportedName.startsWith("'") && !exportedName.endsWith("'"))
    }
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runUniqueSheetNameTests()
    .then(() => {
      console.log('uniqueSheetName apostrophe tests passed')
    })
    .catch((error) => {
      console.error(error)
      process.exitCode = 1
    })
}
