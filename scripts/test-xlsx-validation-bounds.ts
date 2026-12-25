import assert from 'node:assert/strict'
import ExcelJS from 'exceljs'
import {
  asArrayBuffer,
} from '../src/lightweight-office/utils/xlsx-coordinates'
import {
  sheetsToXlsxBuffer,
  xlsxBufferToSheets,
} from '../src/lightweight-office/utils/xlsx-convert'
import {
  collectFortuneDataVerification,
} from '../src/lightweight-office/utils/xlsx-validation'

function addValidation(
  worksheet: ExcelJS.Worksheet,
  address: string,
  validation: Record<string, unknown>,
): void {
  ;(worksheet as unknown as {
    dataValidations: { add(addr: string, dv: unknown): void }
  }).dataValidations.add(address, validation)
}

async function buildOneRowWorkbookWithValidation(
  address: string,
): Promise<ArrayBuffer> {
  const workbook = new ExcelJS.Workbook()
  const worksheet = workbook.addWorksheet('Sheet1')
  worksheet.getCell('A1').value = 'Status'
  addValidation(worksheet, address, {
    type: 'list',
    allowBlank: true,
    formulae: ['"Open,Closed"'],
  })
  const buf = await workbook.xlsx.writeBuffer()
  return asArrayBuffer(buf as unknown as ArrayBuffer | Uint8Array)
}

async function run(): Promise<void> {
  // 1. 1-row worksheet with A2:A50000 must clamp to active Fortune grid (84 rows -> A2..A84 = 83 entries).
  {
    const buffer = await buildOneRowWorkbookWithValidation('A2:A50000')
    const start = performance.now()
    const sheets = await xlsxBufferToSheets(buffer)
    const elapsedMs = performance.now() - start

    assert.equal(sheets.length, 1)
    const dv = sheets[0].dataVerification
    assert.ok(dv, 'expected dataVerification to be populated')
    assert.equal(Object.keys(dv).length, 83, 'expected A2..A84 (83 entries) on a 1-row sheet')
    assert.equal(dv['1_0']?.type, 'dropdown')
    assert.equal(dv['1_0']?.value1, 'Open,Closed')
    assert.equal(dv['83_0']?.type, 'dropdown')
    assert.equal(dv['83_0']?.value1, 'Open,Closed')
    assert.equal(dv['0_0'], undefined, 'A1 should not have validation')
    assert.equal(dv['84_0'], undefined, 'A85 should be clamped out')
    assert.ok(elapsedMs < 2000, `expected fast import for A2:A50000, got ${elapsedMs.toFixed(1)}ms`)
  }

  // 2. 1-row worksheet with whole-column A2:A1048576 must clamp cleanly without freezing or OOMing.
  {
    const buffer = await buildOneRowWorkbookWithValidation('A2:A1048576')
    const start = performance.now()
    const sheets = await xlsxBufferToSheets(buffer)
    const elapsedMs = performance.now() - start

    assert.equal(sheets.length, 1)
    const dv = sheets[0].dataVerification
    assert.ok(dv, 'expected dataVerification to be populated')
    assert.equal(Object.keys(dv).length, 83, 'expected A2..A84 (83 entries) for whole-column rule')
    assert.equal(dv['1_0']?.value1, 'Open,Closed')
    assert.equal(dv['83_0']?.value1, 'Open,Closed')
    assert.equal(dv['84_0'], undefined)
    assert.ok(elapsedMs < 5000, `expected bounded import for A2:A1048576, got ${elapsedMs.toFixed(1)}ms`)

    // Direct collectFortuneDataVerification on an unexpanded whole-column sqref must be near-instant.
    const directStart = performance.now()
    const directDv = collectFortuneDataVerification({
      name: 'DirectWholeCol',
      rowCount: 1,
      columnCount: 1,
      dataValidations: {
        model: {
          'A2:A1048576': { type: 'list', formulae: ['"Open,Closed"'] },
        },
      },
    } as unknown as ExcelJS.Worksheet)
    const directElapsedMs = performance.now() - directStart
    assert.ok(directDv)
    assert.equal(Object.keys(directDv).length, 83)
    assert.equal(directDv['1_0']?.value1, 'Open,Closed')
    assert.equal(directDv['83_0']?.value1, 'Open,Closed')
    assert.equal(directDv['84_0'], undefined)
    assert.ok(directElapsedMs < 50, `expected near-instant clamping for A2:A1048576, got ${directElapsedMs.toFixed(1)}ms`)

    // Round-trip export should preserve the clamped range cleanly.
    const exported = await sheetsToXlsxBuffer(sheets)
    const reimported = await xlsxBufferToSheets(exported)
    const roundtripDv = reimported[0].dataVerification
    assert.ok(roundtripDv)
    assert.equal(Object.keys(roundtripDv).length, 83)
    assert.equal(roundtripDv['1_0']?.value1, 'Open,Closed')
    assert.equal(roundtripDv['83_0']?.value1, 'Open,Closed')
    assert.equal(roundtripDv['84_0'], undefined)
  }

  // 3. Multi-area sqref (A2:A1048576 C2:C1048576) + completely out-of-bounds range (ZZ500:ZZ600).
  {
    const dv = collectFortuneDataVerification({
      name: 'MultiArea',
      rowCount: 1,
      columnCount: 3,
      dataValidations: {
        model: {
          'A2:A1048576 C2:C1048576': { type: 'list', formulae: ['"Yes,No"'] },
          'ZZ500:ZZ600': { type: 'list', formulae: ['"Out"'] },
        },
      },
    } as unknown as ExcelJS.Worksheet)
    assert.ok(dv)
    assert.equal(Object.keys(dv).length, 166, 'expected 83 entries in col A + 83 entries in col C')
    assert.equal(dv['1_0']?.value1, 'Yes,No')
    assert.equal(dv['83_0']?.value1, 'Yes,No')
    assert.equal(dv['1_2']?.value1, 'Yes,No')
    assert.equal(dv['83_2']?.value1, 'Yes,No')
    assert.equal(dv['84_0'], undefined)
    assert.equal(dv['84_2'], undefined)
  }

  // 4. Hard per-sheet entry budget caps sheets with >50,000 populated rows and logs a single warning.
  {
    const warnings: unknown[][] = []
    const origWarn = console.warn
    console.warn = (...args: unknown[]) => {
      warnings.push(args)
    }
    try {
      const dv = collectFortuneDataVerification({
        name: 'HugeSheet',
        rowCount: 60_000,
        columnCount: 10,
        dataValidations: {
          model: {
            'A1:A60000': { type: 'list', formulae: ['"A,B"'] },
            'B1:B60000': { type: 'list', formulae: ['"C,D"'] },
          },
        },
      } as unknown as ExcelJS.Worksheet)
      assert.ok(dv)
      assert.equal(Object.keys(dv).length, 50_000, 'expected hard cap at 50,000 entries')
      assert.equal(dv['0_0']?.value1, 'A,B')
      assert.equal(dv['49999_0']?.value1, 'A,B')
      assert.equal(dv['50000_0'], undefined)
      assert.equal(dv['0_1'], undefined)
      assert.equal(warnings.length, 1, 'expected exactly one console.warn on truncation')
    } finally {
      console.warn = origWarn
    }
  }

  // 5. Normal small-range validations remain unchanged with no warning.
  {
    const warnings: unknown[][] = []
    const origWarn = console.warn
    console.warn = (...args: unknown[]) => {
      warnings.push(args)
    }
    try {
      const workbook = new ExcelJS.Workbook()
      const worksheet = workbook.addWorksheet('Small')
      worksheet.getCell('A1').value = 'Header'
      addValidation(worksheet, 'A2:B5', {
        type: 'whole',
        operator: 'between',
        allowBlank: true,
        formulae: [1, 100],
      })
      const buf = await workbook.xlsx.writeBuffer()
      const ab = asArrayBuffer(buf as unknown as ArrayBuffer | Uint8Array)
      const sheets = await xlsxBufferToSheets(ab)
      const dv = sheets[0].dataVerification
      assert.ok(dv)
      assert.equal(Object.keys(dv).length, 8, 'A2:B5 has 4 rows x 2 cols = 8 cells')
      assert.equal(dv['1_0']?.type, 'number_integer')
      assert.equal(dv['1_0']?.value1, '1')
      assert.equal(dv['1_0']?.value2, '100')
      assert.equal(dv['4_1']?.type, 'number_integer')
      assert.equal(warnings.length, 0, 'expected no warning for normal small ranges')
    } finally {
      console.warn = origWarn
    }
  }

  console.log('XLSX validation bounds tests passed')
}

run().catch((error) => {
  console.error(error)
  process.exit(1)
})
