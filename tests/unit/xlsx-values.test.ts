import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import ExcelJS from 'exceljs'
import type { Cell } from '@fortune-sheet/core'
import {
  applyFortuneCellValue,
  excelSerialToUtcDate,
  normalizeExcelValue,
  utcDateToExcelSerial,
} from '../../src/lightweight-office/utils/xlsx-values'

describe('xlsx-values', () => {
  describe('Excel serial epoch alignment with ExcelJS', () => {
    it('round-trips time-only serial 0.5 with ExcelJS without 1-day drift', async () => {
      const date = excelSerialToUtcDate(0.5)
      assert.equal(date.toISOString(), '1899-12-30T12:00:00.000Z')
      assert.equal(utcDateToExcelSerial(date), 0.5)

      const wb = new ExcelJS.Workbook()
      const ws = wb.addWorksheet('TimeOnly')
      ws.getCell('A1').value = date
      ws.getCell('A1').numFmt = 'hh:mm:ss'
      const buffer = await wb.xlsx.writeBuffer()

      const reloaded = new ExcelJS.Workbook()
      await reloaded.xlsx.load(buffer)
      const loadedValue = reloaded.getWorksheet('TimeOnly')?.getCell('A1').value
      assert.ok(loadedValue instanceof Date)
      assert.equal(utcDateToExcelSerial(loadedValue), 0.5)
    })

    it('round-trips pre-March 1900 serial 15 with ExcelJS without 1-day drift', async () => {
      const date = excelSerialToUtcDate(15)
      assert.equal(date.toISOString(), '1900-01-14T00:00:00.000Z')
      assert.equal(utcDateToExcelSerial(date), 15)

      const wb = new ExcelJS.Workbook()
      const ws = wb.addWorksheet('Early1900')
      ws.getCell('A1').value = date
      ws.getCell('A1').numFmt = 'yyyy-mm-dd'
      const buffer = await wb.xlsx.writeBuffer()

      const reloaded = new ExcelJS.Workbook()
      await reloaded.xlsx.load(buffer)
      const loadedValue = reloaded.getWorksheet('Early1900')?.getCell('A1').value
      assert.ok(loadedValue instanceof Date)
      assert.equal(utcDateToExcelSerial(loadedValue), 15)
    })

    it('keeps post-leap dates (1900-03-01 and 2026-03-15) identical', () => {
      const march1900 = new Date(Date.UTC(1900, 2, 1, 0, 0, 0, 0))
      assert.equal(utcDateToExcelSerial(march1900), 61)
      assert.equal(excelSerialToUtcDate(61).toISOString(), '1900-03-01T00:00:00.000Z')

      const march2026 = new Date(Date.UTC(2026, 2, 15, 0, 0, 0, 0))
      assert.equal(utcDateToExcelSerial(march2026), 46096)
      assert.equal(excelSerialToUtcDate(46096).toISOString(), '2026-03-15T00:00:00.000Z')
    })
  })

  describe('applyFortuneCellValue UTC datetime parsing', () => {
    function exportDateCell(value: string): Date {
      const wb = new ExcelJS.Workbook()
      const ws = wb.addWorksheet('Dates')
      const excelCell = ws.getCell('A1')
      const fortuneCell: Cell = {
        v: value,
        ct: { fa: 'yyyy-mm-dd hh:mm:ss', t: 'd' },
      }
      applyFortuneCellValue(excelCell, fortuneCell)
      assert.ok(excelCell.value instanceof Date, `expected Date for "${value}"`)
      return excelCell.value
    }

    it('parses space-separated offset-less datetimes in UTC regardless of host TZ', () => {
      assert.equal(exportDateCell('2026-03-15 14:30:00').toISOString(), '2026-03-15T14:30:00.000Z')
      assert.equal(exportDateCell('2026-03-15 14:30').toISOString(), '2026-03-15T14:30:00.000Z')
      assert.equal(exportDateCell('2026-03-15 14:30:00.250').toISOString(), '2026-03-15T14:30:00.250Z')
    })

    it('parses T-separated offset-less datetimes in UTC', () => {
      assert.equal(exportDateCell('2026-03-15T14:30:00').toISOString(), '2026-03-15T14:30:00.000Z')
    })

    it('preserves explicit timezone offsets without appending a second Z', () => {
      assert.equal(exportDateCell('2026-03-15T14:30:00Z').toISOString(), '2026-03-15T14:30:00.000Z')
      assert.equal(exportDateCell('2026-03-15T14:30:00+08:00').toISOString(), '2026-03-15T06:30:00.000Z')
      assert.equal(exportDateCell('2026-03-15T14:30:00-07:00').toISOString(), '2026-03-15T21:30:00.000Z')
    })
  })

  describe('normalizeExcelValue rich-text hyperlinks', () => {
    it('extracts display text from rich-text hyperlink objects', () => {
      const value = {
        text: {
          richText: [{ text: 'Click ' }, { text: 'Here' }],
        },
        hyperlink: 'https://example.com',
      }
      assert.equal(normalizeExcelValue(value), 'Click Here')
    })

    it('falls back to hyperlink when text is undefined or an empty object without richText', () => {
      assert.equal(
        normalizeExcelValue({ text: undefined, hyperlink: 'https://example.com' }),
        'https://example.com',
      )
      assert.equal(
        normalizeExcelValue({ text: {}, hyperlink: 'https://example.com' }),
        'https://example.com',
      )
    })

    it('guards against cyclic text objects via depth > 2', () => {
      const cyclicWithLink: Record<string, unknown> = {
        hyperlink: 'https://example.com/cyclic',
      }
      cyclicWithLink.text = cyclicWithLink
      assert.equal(normalizeExcelValue(cyclicWithLink), 'https://example.com/cyclic')

      const cyclicWithoutLink: Record<string, unknown> = {}
      cyclicWithoutLink.text = cyclicWithoutLink
      assert.doesNotThrow(() => normalizeExcelValue(cyclicWithoutLink))
    })
  })
})
