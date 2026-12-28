import assert from 'node:assert/strict'
import ExcelJS from 'exceljs'
import JSZip from 'jszip'
import type { Sheet } from '@fortune-sheet/core'
import {
  sheetsToXlsxBuffer,
  xlsxBufferToSheets,
} from '../src/lightweight-office/utils/xlsx-convert'
import {
  excelSerialToUtcDate,
  utcDateToExcelSerial,
} from '../src/lightweight-office/utils/xlsx-values'

function findCell(sheet: Sheet, r: number, c: number) {
  return sheet.celldata?.find((cell) => cell.r === r && cell.c === c)?.v
}

async function readWorksheetRawValues(buffer: ArrayBuffer): Promise<Map<string, string>> {
  const zip = await JSZip.loadAsync(buffer)
  const sheetXml = await zip.file('xl/worksheets/sheet1.xml')?.async('string')
  assert.ok(sheetXml, 'expected xl/worksheets/sheet1.xml in exported workbook')
  const values = new Map<string, string>()
  const cellPattern = /<c\b[^>]*\br="([A-Z]+\d+)"[^>]*>[\s\S]*?<v>([^<]+)<\/v>[\s\S]*?<\/c>/g
  let match: RegExpExecArray | null
  while ((match = cellPattern.exec(sheetXml)) !== null) {
    values.set(match[1], match[2])
  }
  return values
}

async function run(): Promise<void> {
  const serial123456 = (12 * 3600 + 34 * 60 + 56) / 86_400
  const date20260615 = new Date(Date.UTC(2026, 5, 15, 0, 0, 0, 0))
  const date20260615_1430 = new Date(Date.UTC(2026, 5, 15, 14, 30, 0, 0))
  const serial20260615 = 46188
  const serial20260615_1430 = 46188 + (14 * 3600 + 30 * 60) / 86_400

  // 1. Direct helper checks against ExcelJS's uniform 1899-12-30 epoch.
  assert.equal(utcDateToExcelSerial(new Date(Date.UTC(1899, 11, 30, 0, 0, 0, 0))), 0)
  assert.equal(utcDateToExcelSerial(new Date(Date.UTC(1899, 11, 30, 12, 0, 0, 0))), 0.5)
  assert.equal(utcDateToExcelSerial(new Date(Date.UTC(1899, 11, 30, 18, 0, 0, 0))), 0.75)
  assert.ok(
    Math.abs(
      utcDateToExcelSerial(new Date(Date.UTC(1899, 11, 30, 12, 34, 56, 0))) - serial123456,
    ) < 1e-9,
  )
  assert.equal(utcDateToExcelSerial(new Date(Date.UTC(1899, 11, 31, 0, 0, 0, 0))), 1)
  assert.equal(utcDateToExcelSerial(new Date(Date.UTC(1900, 0, 14, 0, 0, 0, 0))), 15)
  assert.equal(utcDateToExcelSerial(new Date(Date.UTC(1900, 1, 27, 0, 0, 0, 0))), 59)
  assert.equal(utcDateToExcelSerial(date20260615), serial20260615)
  assert.ok(Math.abs(utcDateToExcelSerial(date20260615_1430) - serial20260615_1430) < 1e-9)

  assert.equal(excelSerialToUtcDate(0).toISOString(), '1899-12-30T00:00:00.000Z')
  assert.equal(excelSerialToUtcDate(0.5).toISOString(), '1899-12-30T12:00:00.000Z')
  assert.equal(excelSerialToUtcDate(0.75).toISOString(), '1899-12-30T18:00:00.000Z')
  assert.equal(excelSerialToUtcDate(serial123456).toISOString(), '1899-12-30T12:34:56.000Z')
  assert.equal(excelSerialToUtcDate(1).toISOString(), '1899-12-31T00:00:00.000Z')
  assert.equal(excelSerialToUtcDate(15).toISOString(), '1900-01-14T00:00:00.000Z')
  assert.equal(excelSerialToUtcDate(59).toISOString(), '1900-02-27T00:00:00.000Z')
  assert.equal(excelSerialToUtcDate(serial20260615).toISOString(), '2026-06-15T00:00:00.000Z')
  assert.equal(
    excelSerialToUtcDate(serial20260615_1430).toISOString(),
    '2026-06-15T14:30:00.000Z',
  )

  // 2. End-to-end XLSX import -> export round-trip with exact <v> verification.
  const sourceWb = new ExcelJS.Workbook()
  const ws = sourceWb.addWorksheet('TimeAndDates')

  const cases: Array<{
    addr: string
    r: number
    c: number
    date: Date
    numFmt: string
    expectedSerial: number
    expectedDisplay: string
    exactXml?: string
  }> = [
    {
      addr: 'A1',
      r: 0,
      c: 0,
      date: new Date(Date.UTC(1899, 11, 30, 0, 0, 0, 0)),
      numFmt: 'hh:mm:ss',
      expectedSerial: 0,
      expectedDisplay: '00:00:00',
      exactXml: '0',
    },
    {
      addr: 'A2',
      r: 1,
      c: 0,
      date: new Date(Date.UTC(1899, 11, 30, 12, 0, 0, 0)),
      numFmt: 'hh:mm:ss',
      expectedSerial: 0.5,
      expectedDisplay: '12:00:00',
      exactXml: '0.5',
    },
    {
      addr: 'A3',
      r: 2,
      c: 0,
      date: new Date(Date.UTC(1899, 11, 30, 18, 0, 0, 0)),
      numFmt: 'hh:mm:ss',
      expectedSerial: 0.75,
      expectedDisplay: '18:00:00',
      exactXml: '0.75',
    },
    {
      addr: 'A4',
      r: 3,
      c: 0,
      date: new Date(Date.UTC(1899, 11, 30, 12, 34, 56, 0)),
      numFmt: 'hh:mm:ss',
      expectedSerial: serial123456,
      expectedDisplay: '12:34:56',
    },
    {
      addr: 'A5',
      r: 4,
      c: 0,
      date: new Date(Date.UTC(1899, 11, 31, 0, 0, 0, 0)),
      numFmt: 'yyyy-mm-dd',
      expectedSerial: 1,
      expectedDisplay: '1900-01-01',
      exactXml: '1',
    },
    {
      addr: 'A6',
      r: 5,
      c: 0,
      date: new Date(Date.UTC(1900, 1, 27, 0, 0, 0, 0)),
      numFmt: 'yyyy-mm-dd',
      expectedSerial: 59,
      expectedDisplay: '1900-02-28',
      exactXml: '59',
    },
    {
      addr: 'A7',
      r: 6,
      c: 0,
      date: date20260615,
      numFmt: 'yyyy-mm-dd',
      expectedSerial: serial20260615,
      expectedDisplay: '2026-06-15',
      exactXml: '46188',
    },
    {
      addr: 'A8',
      r: 7,
      c: 0,
      date: date20260615_1430,
      numFmt: 'yyyy-mm-dd hh:mm:ss',
      expectedSerial: serial20260615_1430,
      expectedDisplay: '2026-06-15 14:30:00',
    },
  ]

  for (const item of cases) {
    const cell = ws.getCell(item.addr)
    cell.value = item.date
    cell.numFmt = item.numFmt
  }

  const sourceBuffer = Uint8Array.from(new Uint8Array(await sourceWb.xlsx.writeBuffer())).buffer
  const sourceRawValues = await readWorksheetRawValues(sourceBuffer)
  for (const item of cases) {
    const raw = sourceRawValues.get(item.addr)
    assert.ok(raw !== undefined, `expected source <v> for ${item.addr}`)
    if (item.exactXml !== undefined) {
      assert.equal(raw, item.exactXml, `source <v> for ${item.addr}`)
    } else {
      assert.ok(Math.abs(Number(raw) - item.expectedSerial) < 1e-9, `source <v> for ${item.addr}`)
    }
  }

  // Import into FortuneSheet representation
  const sheets = await xlsxBufferToSheets(sourceBuffer)
  assert.equal(sheets.length, 1)
  const importedSheet = sheets[0]

  for (const item of cases) {
    const cell = findCell(importedSheet, item.r, item.c)
    assert.ok(cell, `expected imported cell at ${item.addr}`)
    assert.equal(cell.ct?.t, 'd', `cell type for ${item.addr}`)
    assert.equal(typeof cell.v, 'number', `numeric serial for ${item.addr}`)
    assert.ok(
      Math.abs((cell.v as number) - item.expectedSerial) < 1e-9,
      `imported serial for ${item.addr}: got ${cell.v}, expected ${item.expectedSerial}`,
    )
    assert.equal(cell.m, item.expectedDisplay, `imported display text for ${item.addr}`)
  }

  // Re-export to XLSX and verify exact <v> preservation in worksheet XML
  const exportedBuffer = await sheetsToXlsxBuffer(sheets)
  const exportedRawValues = await readWorksheetRawValues(exportedBuffer)
  for (const item of cases) {
    const raw = exportedRawValues.get(item.addr)
    assert.ok(raw !== undefined, `expected exported <v> for ${item.addr}`)
    if (item.exactXml !== undefined) {
      assert.equal(raw, item.exactXml, `exported <v> for ${item.addr}`)
    } else {
      assert.ok(
        Math.abs(Number(raw) - item.expectedSerial) < 1e-9,
        `exported <v> for ${item.addr}: got ${raw}, expected ${item.expectedSerial}`,
      )
    }
  }

  // Direct export of a FortuneSheet time-only cell (v: 0.5) must write <v>0.5</v>, not <v>1.5</v>.
  const directExportBuffer = await sheetsToXlsxBuffer([
    {
      name: 'DirectTime',
      id: 'direct-time',
      celldata: [
        {
          r: 0,
          c: 0,
          v: { v: 0.5, m: '12:00:00', ct: { fa: 'hh:mm:ss', t: 'd' } },
        },
      ],
    },
  ])
  const directRawValues = await readWorksheetRawValues(directExportBuffer)
  assert.equal(directRawValues.get('A1'), '0.5')

  console.log('test-excel-serial-date-epoch: PASS')
}

run().catch((error) => {
  console.error(error)
  process.exit(1)
})
