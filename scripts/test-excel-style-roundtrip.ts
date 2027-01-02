import assert from 'node:assert/strict'
import ExcelJS from 'exceljs'
import JSZip from 'jszip'
import type { Cell, Sheet } from '@fortune-sheet/core'
import {
  applyFortuneCellStyle,
  fortuneColorToArgb,
  hasVisibleExplicitStyle,
  normalizeRgb,
  resolveExcelColor,
  toFortuneStyle,
  type FortuneCellWithXlsxStyle,
  type FortuneInlineStringRun,
} from '../src/lightweight-office/utils/xlsx-cell-formats'
import { utcDateToExcelSerial } from '../src/lightweight-office/utils/xlsx-values'
import { applyFortuneBorders } from '../src/lightweight-office/utils/xlsx-borders'
import {
  sheetsToXlsxBuffer,
  xlsxBufferToSheets,
} from '../src/lightweight-office/utils/xlsx-convert'

function findCell(sheet: Sheet, row: number, column: number): Cell | undefined {
  return sheet.celldata?.find((cell) => cell.r === row && cell.c === column)?.v ?? undefined
}

async function main() {
  const sheets: Sheet[] = [{
    name: 'Styled',
    id: 'styled-sheet',
    order: 0,
    status: 1,
    row: 20,
    column: 10,
    celldata: [
      {
        r: 0,
        c: 0,
        v: {
          v: 'RED FONT',
          m: 'RED FONT',
          ff: 'Microsoft YaHei',
          fs: 18,
          fc: '#FF2020',
          bl: 1,
          it: 1,
          ht: 2,
          vt: 2,
        },
      },
      {
        r: 0,
        c: 1,
        v: {
          v: 'GREEN FILL',
          m: 'GREEN FILL',
          ff: 'Segoe UI',
          fs: 14,
          fc: '#FFFFFF',
          bg: '#16A05D',
          ht: 0,
          vt: 0,
        },
      },
      {
        r: 1,
        c: 0,
        v: {
          v: 'RED BLUE',
          m: 'RED BLUE',
          ff: 'Segoe UI',
          fs: 13,
          ct: {
            fa: 'General',
            t: 'inlineStr',
            s: [
              { v: 'RED', ff: 'Segoe UI', fs: 13, fc: '#F00F00', bl: 1 },
              { v: ' BLUE', ff: 'Segoe UI', fs: 13, fc: '#0F00F0', it: 1 },
            ],
          },
        },
      },
      {
        r: 1,
        c: 1,
        v: {
          v: 3,
          m: '3',
          f: 'SUM(1,2)',
          ff: 'Segoe UI',
          fs: 11,
          fc: '#000000',
          bg: '#FFF4F4',
          ct: { fa: '0.00', t: 'n' },
        },
      },
      {
        // Toolbar string-coded alignment, wrap text, text rotation, and font flags.
        r: 2,
        c: 0,
        v: {
          v: 'WRAPPED ROTATED',
          m: 'WRAPPED ROTATED',
          ff: 'Segoe UI',
          fs: '12' as unknown as number,
          bl: '1' as unknown as number,
          un: '1' as unknown as number,
          ht: '0' as unknown as number,
          vt: '1' as unknown as number,
          tb: '2',
          tr: '1',
        },
      },
      {
        r: 2,
        c: 1,
        v: {
          v: 'VERTICAL',
          m: 'VERTICAL',
          ht: '2' as unknown as number,
          vt: '2' as unknown as number,
          tr: '3',
        },
      },
    ],
  }] satisfies Sheet[]

  const buffer = await sheetsToXlsxBuffer(sheets)
  assert.ok(buffer.byteLength > 0, 'xlsx buffer should not be empty')

  const workbook = new ExcelJS.Workbook()
  await workbook.xlsx.load(buffer as never)
  const worksheet = workbook.getWorksheet('Styled')
  assert.ok(worksheet, 'worksheet should exist after export')

  const a1 = worksheet.getCell('A1')
  assert.equal(a1.value, 'RED FONT')
  assert.equal(a1.font?.name, 'Microsoft YaHei')
  assert.equal(a1.font?.size, 18)
  assert.equal(a1.font?.bold, true)
  assert.equal(a1.font?.italic, true)
  assert.equal(a1.font?.color?.argb, 'FFFF2020')
  assert.equal(a1.alignment?.horizontal, 'right')
  assert.equal(a1.alignment?.vertical, 'bottom')

  const b1 = worksheet.getCell('B1')
  assert.equal(b1.value, 'GREEN FILL')
  assert.equal(b1.font?.color?.argb, 'FFFFFFFF')
  assert.equal((b1.fill as ExcelJS.FillPattern | undefined)?.fgColor?.argb, 'FF16A05D')
  assert.equal(b1.alignment?.horizontal, 'center')
  assert.equal(b1.alignment?.vertical, 'middle')

  const a2 = worksheet.getCell('A2')
  assert.ok(a2.value && typeof a2.value === 'object' && 'richText' in a2.value)
  const exportedRuns = (a2.value as ExcelJS.CellRichTextValue).richText
  assert.deepEqual(exportedRuns.map((run) => run.text), ['RED', ' BLUE'])
  assert.equal(exportedRuns[0].font?.color?.argb, 'FFF00F00')
  assert.equal(exportedRuns[0].font?.bold, true)
  assert.equal(exportedRuns[1].font?.color?.argb, 'FF0F00F0')
  assert.equal(exportedRuns[1].font?.italic, true)

  const b2 = worksheet.getCell('B2')
  assert.deepEqual(b2.value, { formula: 'SUM(1,2)', result: 3 })
  assert.equal(b2.numFmt, '0.00')
  assert.equal((b2.fill as ExcelJS.FillPattern | undefined)?.fgColor?.argb, 'FFFFF4F4')

  const a3 = worksheet.getCell('A3')
  assert.equal(a3.font?.size, 12)
  assert.equal(a3.font?.bold, true)
  assert.equal(a3.font?.underline, true)
  assert.equal(a3.alignment?.horizontal, 'center')
  assert.equal(a3.alignment?.vertical, 'top')
  assert.equal(a3.alignment?.wrapText, true)
  assert.equal(a3.alignment?.textRotation, 45)

  const b3 = worksheet.getCell('B3')
  assert.equal(b3.alignment?.horizontal, 'right')
  assert.equal(b3.alignment?.vertical, 'bottom')
  assert.equal(b3.alignment?.textRotation, 'vertical')

  const importedSheets = await xlsxBufferToSheets(buffer)
  assert.equal(importedSheets.length, 1)

  const importedA1 = findCell(importedSheets[0], 0, 0)
  assert.equal(importedA1?.ff, 'Microsoft YaHei')
  assert.equal(importedA1?.fs, 18)
  assert.equal(importedA1?.fc, '#FF2020')
  assert.equal(importedA1?.bl, 1)
  assert.equal(importedA1?.it, 1)
  assert.equal(importedA1?.ht, 2)
  assert.equal(importedA1?.vt, 2)

  const importedB1 = findCell(importedSheets[0], 0, 1)
  assert.equal(importedB1?.fc, '#FFFFFF')
  assert.equal(importedB1?.bg, '#16A05D')
  assert.equal(importedB1?.ht, 0)
  assert.equal(importedB1?.vt, 0)

  const importedA2 = findCell(importedSheets[0], 1, 0)
  assert.equal(importedA2?.v, 'RED BLUE')
  assert.equal(importedA2?.ct?.t, 'inlineStr')
  assert.deepEqual(
    importedA2?.ct?.s?.map((run: { v?: string }) => run.v),
    ['RED', ' BLUE'],
  )
  assert.equal(importedA2?.ct?.s?.[0]?.fc, '#F00F00')
  assert.equal(importedA2?.ct?.s?.[0]?.bl, 1)
  assert.equal(importedA2?.ct?.s?.[1]?.fc, '#0F00F0')
  assert.equal(importedA2?.ct?.s?.[1]?.it, 1)

  const importedB2 = findCell(importedSheets[0], 1, 1)
  assert.equal(importedB2?.f, '=SUM(1,2)')
  assert.equal(importedB2?.v, 3)
  assert.equal(importedB2?.m, '3.00')
  assert.equal(importedB2?.ct?.fa, '0.00')
  assert.equal(importedB2?.bg, '#FFF4F4')

  const importedA3 = findCell(importedSheets[0], 2, 0)
  assert.equal(importedA3?.ht, 0)
  assert.equal(importedA3?.vt, 1)
  assert.equal(importedA3?.tb, '2')
  assert.equal(importedA3?.tr, '1')
  assert.equal(importedA3?.rt, 45)
  assert.equal(importedA3?.bl, 1)
  assert.equal(importedA3?.un, 1)

  const importedB3 = findCell(importedSheets[0], 2, 1)
  assert.equal(importedB3?.ht, 2)
  assert.equal(importedB3?.vt, 2)
  assert.equal(importedB3?.tr, '3')

  verifyIndexedColorsAndTint()
  verifyAlphaNormalizeAndFillFallback()
  verifySharedExportStyleIdentity()
  await verifyNumFmtDisplayAndEmptyCells()
  await verifyExtendedStyleBorderTextAndFormulaRoundtrip()
  await verifyOoxmlZeroAlphaColorsRoundtrip()

  console.log('Excel style round-trip passed')
}

function verifyIndexedColorsAndTint(): void {
  const themeColors: string[] = []

  // All 64 standard OOXML indexed colors (0..63), including legacy indices 24..63.
  for (let index = 0; index <= 63; index += 1) {
    const resolved = resolveExcelColor({ indexed: index }, themeColors)
    assert.match(
      resolved ?? '',
      /^#[0-9A-F]{6}$/,
      `OOXML indexed color ${index} should resolve to a #RRGGBB hex string`,
    )
  }

  // Spot-check legacy indices 24..63 per ECMA-376 §18.8.27.
  assert.equal(resolveExcelColor({ indexed: 24 }, themeColors), '#9999FF')
  assert.equal(resolveExcelColor({ indexed: 44 }, themeColors), '#99CCFF')
  assert.equal(resolveExcelColor({ indexed: 47 }, themeColors), '#FFCC99')
  assert.equal(resolveExcelColor({ indexed: 63 }, themeColors), '#333333')

  // System color indices 64 (system foreground) and 65 (system background) stay implicit.
  assert.equal(resolveExcelColor({ indexed: 64 }, themeColors), undefined)
  assert.equal(resolveExcelColor({ indexed: 65 }, themeColors), undefined)
  // Out-of-range indices resolve to undefined.
  assert.equal(resolveExcelColor({ indexed: -1 }, themeColors), undefined)
  assert.equal(resolveExcelColor({ indexed: 66 }, themeColors), undefined)

  // OOXML HSL luminance tinting.
  assert.equal(
    resolveExcelColor({ argb: 'FF4472C4', tint: -0.25 }, themeColors),
    '#2F5597',
  )
  assert.equal(
    resolveExcelColor({ argb: 'FF4472C4', tint: 0.4 }, themeColors),
    '#8FAADC',
  )
  // Achromatic color (r === g === b) must not divide by zero.
  assert.equal(
    resolveExcelColor({ argb: 'FF808080', tint: -0.25 }, themeColors),
    '#606060',
  )
  assert.equal(
    resolveExcelColor({ argb: 'FF4472C4', tint: -1 }, themeColors),
    '#000000',
  )
  assert.equal(
    resolveExcelColor({ argb: 'FF4472C4', tint: 1 }, themeColors),
    '#FFFFFF',
  )
}

function verifyAlphaNormalizeAndFillFallback(): void {
  // Fully transparent CSS colors return undefined.
  assert.equal(normalizeRgb('#FF000000'), undefined)
  assert.equal(normalizeRgb('#F000'), undefined)
  assert.equal(normalizeRgb('rgba(0,0,0,0)'), undefined)
  assert.equal(normalizeRgb('rgba(255, 0, 0, 0.0)'), undefined)
  assert.equal(normalizeRgb('rgba(255, 0, 0, .0)'), undefined)
  assert.equal(fortuneColorToArgb('rgba(0,0,0,0)'), undefined)
  assert.equal(fortuneColorToArgb('#FF000000'), undefined)

  // OOXML 8-digit ARGB ignores the leading alpha byte per ECMA-376 (00RRGGBB is common).
  assert.equal(normalizeRgb('00000000'), '000000')
  assert.equal(normalizeRgb('00FF0000'), 'FF0000')
  assert.equal(normalizeRgb('00FFFF00'), 'FFFF00')
  assert.equal(normalizeRgb('000000FF'), '0000FF')
  assert.equal(normalizeRgb('0000FF00'), '00FF00')

  // Distinguish CSS #RRGGBBAA from OOXML AARRGGBB.
  assert.equal(normalizeRgb('#FF000080'), 'FF0000')
  assert.equal(normalizeRgb('#112233ff'), '112233')
  assert.equal(normalizeRgb('#F008'), 'FF0000')
  assert.equal(normalizeRgb('80FF0000'), 'FF0000')
  assert.equal(normalizeRgb('FF112233'), '112233')

  // Standard formats remain intact.
  assert.equal(normalizeRgb('#abc'), 'AABBCC')
  assert.equal(normalizeRgb('112233'), '112233')
  assert.equal(normalizeRgb('#112233'), '112233')
  assert.equal(normalizeRgb('rgb(0, 0, 0)'), '000000')
  assert.equal(normalizeRgb('rgba(255, 0, 0, 0.5)'), 'FF0000')
  assert.equal(normalizeRgb('rgba(16, 32, 48, .25)'), '102030')

  // Fill fallback to bgColor when fgColor is auto or transparent CSS color.
  assert.equal(
    toFortuneStyle({
      fill: {
        type: 'pattern',
        pattern: 'solid',
        fgColor: { auto: true },
        bgColor: { argb: 'FF16A05D' },
      },
    } as unknown as ExcelJS.Cell, []).bg,
    '#16A05D',
  )
  assert.equal(
    toFortuneStyle({
      fill: {
        type: 'pattern',
        pattern: 'solid',
        fgColor: { argb: '#00000000' },
        bgColor: { argb: 'FF3366FF' },
      },
    } as unknown as ExcelJS.Cell, []).bg,
    '#3366FF',
  )
  // Blank pattern:'none' fill or auto:true color must not turn 00000000 into solid black.
  assert.equal(
    toFortuneStyle({
      fill: {
        type: 'pattern',
        pattern: 'none',
        fgColor: { argb: '00000000' },
        bgColor: { argb: '00000000' },
      },
    } as unknown as ExcelJS.Cell, []).bg,
    undefined,
  )
  assert.equal(
    toFortuneStyle({
      fill: {
        type: 'pattern',
        pattern: 'solid',
        fgColor: { auto: true, argb: '00000000' },
        bgColor: { indexed: 65 },
      },
    } as unknown as ExcelJS.Cell, []).bg,
    undefined,
  )
  // Explicit solid fill with 00000000 represents black (#000000).
  assert.equal(
    toFortuneStyle({
      fill: {
        type: 'pattern',
        pattern: 'solid',
        fgColor: { argb: '00000000' },
        bgColor: { indexed: 65 },
      },
    } as unknown as ExcelJS.Cell, []).bg,
    '#000000',
  )
}

function verifySharedExportStyleIdentity(): void {
  const sampleStyleA: Cell = {
    v: 'A',
    ff: 'Segoe UI',
    fs: 11,
    fc: '#1F497D',
    bg: '#D9E1F2',
    bl: 1,
    ht: 0,
    vt: 0,
    tb: '2',
  }
  const sampleStyleB: Cell = {
    v: 'B',
    ff: 'Segoe UI',
    fs: 11,
    fc: '#1F497D',
    bg: '#D9E1F2',
    bl: 1,
    ht: 0,
    vt: 0,
    tb: '2',
  }
  const distinctStyle: Cell = {
    v: 'C',
    ff: 'Segoe UI',
    fs: 12,
    fc: '#000000',
    bg: '#FCE4D6',
    ht: 2,
    vt: 2,
  }

  const wb1 = new ExcelJS.Workbook()
  const ws1 = wb1.addWorksheet('S1')
  const ws2 = wb1.addWorksheet('S2')
  const c1 = ws1.getCell('A1')
  const c2 = ws1.getCell('A2')
  const c3 = ws2.getCell('B1')
  const c4 = ws1.getCell('A3')
  const c5 = ws1.getCell('B1')

  applyFortuneCellStyle(c1, sampleStyleA)
  applyFortuneCellStyle(c2, sampleStyleB)
  applyFortuneCellStyle(c3, sampleStyleB)
  applyFortuneCellStyle(c4, distinctStyle)
  applyFortuneCellStyle(c5, sampleStyleA)

  // Identical styles within the same workbook share style, font, fill, and alignment references.
  assert.equal(c1.style, c2.style)
  assert.equal(c1.font, c2.font)
  assert.equal(c1.fill, c2.fill)
  assert.equal(c1.alignment, c2.alignment)
  assert.equal(c1.style, c3.style)
  assert.equal(c1.font, c3.font)
  assert.equal(c1.fill, c3.fill)
  assert.equal(c1.alignment, c3.alignment)
  assert.notEqual(c1.style, c4.style)
  assert.notEqual(c1.font, c4.font)
  assert.notEqual(c1.fill, c4.fill)
  assert.notEqual(c1.alignment, c4.alignment)

  // Applying a border to A1 and B1 must copy-on-write without mutating A2's shared style,
  // while sharing the composite styled+bordered object between A1 and B1.
  applyFortuneBorders(ws1, {
    name: 'S1',
    config: {
      borderInfo: [
        {
          rangeType: 'cell',
          value: {
            row_index: 0,
            col_index: 0,
            t: { style: 1, color: '#000000' },
          },
        },
        {
          rangeType: 'cell',
          value: {
            row_index: 0,
            col_index: 1,
            t: { style: 1, color: '#000000' },
          },
        },
      ],
    },
  } as Sheet)
  assert.ok(c1.border?.top)
  assert.ok(c5.border?.top)
  assert.equal(c2.border, undefined)
  assert.notEqual(c1.style, c2.style)
  assert.equal(c1.style, c5.style)

  // Separate workbooks do not share style object instances.
  const wb2 = new ExcelJS.Workbook()
  const wsOther = wb2.addWorksheet('S1')
  const otherCell = wsOther.getCell('A1')
  applyFortuneCellStyle(otherCell, sampleStyleA)
  assert.notEqual(c1.font, otherCell.font)
  assert.notEqual(c1.fill, otherCell.fill)
  assert.notEqual(c1.alignment, otherCell.alignment)

  // Mock cell without a worksheet/workbook gracefully falls back to fresh objects.
  const mockCellA = {} as ExcelJS.Cell
  const mockCellB = {} as ExcelJS.Cell
  applyFortuneCellStyle(mockCellA, sampleStyleA)
  applyFortuneCellStyle(mockCellB, sampleStyleB)
  assert.deepEqual(mockCellA.font, mockCellB.font)
  assert.notEqual(mockCellA.font, mockCellB.font)
  assert.notEqual(mockCellA.fill, mockCellB.fill)
  assert.notEqual(mockCellA.alignment, mockCellB.alignment)
}

async function verifyNumFmtDisplayAndEmptyCells(): Promise<void> {
  // hasVisibleExplicitStyle treats non-General numFmt as explicit, ignoring General/empty.
  assert.equal(hasVisibleExplicitStyle({ ct: { fa: '0.00%', t: 'g' } }), true)
  assert.equal(hasVisibleExplicitStyle({ ct: { fa: '@', t: 'g' } }), true)
  assert.equal(hasVisibleExplicitStyle({ ct: { fa: 'General', t: 'g' } }), false)
  assert.equal(hasVisibleExplicitStyle({ ct: { fa: 'general', t: 'g' } }), false)
  assert.equal(hasVisibleExplicitStyle({ ct: { fa: '  ', t: 'g' } }), false)

  const wb = new ExcelJS.Workbook()
  const ws = wb.addWorksheet('NumFmt')

  // Formatted numbers: display text (m) applies numFmt while raw v remains exact.
  ws.getCell('A1').value = 0.256
  ws.getCell('A1').numFmt = '0.0%'
  ws.getCell('A2').value = 12345.67
  ws.getCell('A2').numFmt = '$#,##0.00'
  ws.getCell('A3').value = 42
  ws.getCell('A3').numFmt = '[[[0'

  // Formatted dates: timezone-independent display text with unified Excel serial v (#303).
  const d1 = new Date('2025-03-15T00:00:00.000Z')
  const d2 = new Date('2025-03-15T14:30:00.000Z')
  ws.getCell('B1').value = d1
  ws.getCell('B1').numFmt = 'yyyy-mm-dd'
  ws.getCell('B2').value = d2
  ws.getCell('B2').numFmt = 'yyyy/mm/dd hh:mm'

  // Empty pre-formatted template cells with explicit non-General numFmt.
  ws.getCell('C1').numFmt = '0.00%'
  ws.getCell('C2').numFmt = '0.00%'
  ws.getCell('C3').numFmt = '@'
  // Empty cell with default General numFmt must NOT be materialized.
  ws.getCell('C4').numFmt = 'General'

  const rawBuf = await wb.xlsx.writeBuffer()
  const imported = await xlsxBufferToSheets(
    Uint8Array.from(new Uint8Array(rawBuf as ArrayBuffer)).buffer,
  )
  assert.equal(imported.length, 1)
  const sheet = imported[0]

  const a1 = findCell(sheet, 0, 0)
  assert.equal(a1?.v, 0.256)
  assert.equal(a1?.m, '25.6%')
  assert.equal(a1?.ct?.fa, '0.0%')
  assert.equal(a1?.ct?.t, 'n')

  const a2 = findCell(sheet, 1, 0)
  assert.equal(a2?.v, 12345.67)
  assert.equal(a2?.m, '$12,345.67')
  assert.equal(a2?.ct?.fa, '$#,##0.00')
  assert.equal(a2?.ct?.t, 'n')

  const a3 = findCell(sheet, 2, 0)
  assert.equal(a3?.v, 42)
  assert.equal(a3?.m, '42')

  const b1 = findCell(sheet, 0, 1)
  assert.equal(b1?.v, utcDateToExcelSerial(d1))
  assert.equal(b1?.m, '2025-03-15')
  assert.equal(b1?.ct?.fa, 'yyyy-mm-dd')
  assert.equal(b1?.ct?.t, 'd')

  const b2 = findCell(sheet, 1, 1)
  assert.equal(b2?.v, utcDateToExcelSerial(d2))
  assert.equal(b2?.m, '2025/03/15 14:30')
  assert.equal(b2?.ct?.fa, 'yyyy/mm/dd hh:mm')
  assert.equal(b2?.ct?.t, 'd')

  const c1 = findCell(sheet, 0, 2)
  const c2 = findCell(sheet, 1, 2)
  const c3 = findCell(sheet, 2, 2)
  const c4 = findCell(sheet, 3, 2)
  assert.equal(c1?.v, undefined)
  assert.deepEqual(c1?.ct, { fa: '0.00%', t: 'g' })
  assert.equal(c2?.v, undefined)
  assert.deepEqual(c2?.ct, { fa: '0.00%', t: 'g' })
  assert.notEqual(c1?.ct, c2?.ct, 'empty formatted cells must not share a mutable ct object')
  assert.equal(c3?.v, undefined)
  assert.deepEqual(c3?.ct, { fa: '@', t: 'g' })
  assert.equal(c4, undefined, 'empty cell with General numFmt should not be materialized')

  // Round-trip export and reload: empty template cells retain numFmt and remain blank.
  const exportedBuf = await sheetsToXlsxBuffer(imported)
  const reloadedWb = new ExcelJS.Workbook()
  await reloadedWb.xlsx.load(exportedBuf as never)
  const reloadedWs = reloadedWb.getWorksheet('NumFmt')
  assert.ok(reloadedWs)
  assert.equal(reloadedWs.getCell('A1').value, 0.256)
  assert.equal(reloadedWs.getCell('A1').numFmt, '0.0%')
  assert.equal(reloadedWs.getCell('A2').value, 12345.67)
  assert.equal(reloadedWs.getCell('A2').numFmt, '$#,##0.00')
  assert.equal(reloadedWs.getCell('C1').value, null)
  assert.equal(reloadedWs.getCell('C1').numFmt, '0.00%')
  assert.equal(reloadedWs.getCell('C3').value, null)
  assert.equal(reloadedWs.getCell('C3').numFmt, '@')
}

async function verifyExtendedStyleBorderTextAndFormulaRoundtrip(): Promise<void> {
  // hasVisibleExplicitStyle recognizes extended alignment and font attributes.
  assert.equal(hasVisibleExplicitStyle({ xlsxIndent: 3 }), true)
  assert.equal(hasVisibleExplicitStyle({ xlsxShrinkToFit: true }), true)
  assert.equal(hasVisibleExplicitStyle({ xlsxHorizontalAlign: 'justify' }), true)
  assert.equal(hasVisibleExplicitStyle({ xlsxVerticalAlign: 'distributed' }), true)
  assert.equal(hasVisibleExplicitStyle({ xlsxUnderline: 'double' }), true)
  assert.equal(hasVisibleExplicitStyle({ xlsxVertAlign: 'superscript' }), true)

  const wb = new ExcelJS.Workbook()
  const ws = wb.addWorksheet('Extended')

  // 1. indent + shrinkToFit
  ws.getCell('A1').value = 'Indented Shrink'
  ws.getCell('A1').alignment = { horizontal: 'left', indent: 3, shrinkToFit: true }

  // 2. justify and distributed horizontal & vertical alignments
  ws.getCell('A2').value = 'Justified'
  ws.getCell('A2').alignment = { horizontal: 'justify', vertical: 'justify' }
  ws.getCell('A3').value = 'Distributed'
  ws.getCell('A3').alignment = { horizontal: 'distributed', vertical: 'distributed' }

  // 3. Diagonal borders: up+down with box edge, up-only standalone, and one to clear via border-none
  ws.getCell('B1').value = 'DiagBoth'
  ws.getCell('B1').border = {
    top: { style: 'thin', color: { argb: 'FF112233' } },
    diagonal: { up: true, down: true, style: 'medium', color: { argb: 'FFFF0000' } },
  }
  ws.getCell('B2').value = 'DiagUpOnly'
  ws.getCell('B2').border = {
    diagonal: { up: true, down: false, style: 'dashed', color: { argb: 'FF00AA00' } },
  }
  ws.getCell('B3').value = 'DiagToClear'
  ws.getCell('B3').border = {
    diagonal: { up: false, down: true, style: 'thin', color: { argb: 'FF0000FF' } },
  }

  // 4. Cell-level double underline & vertAlign, plus rich-text vertAlign & double underline
  ws.getCell('C1').value = 'DoubleUnderline'
  ws.getCell('C1').font = { name: 'Segoe UI', size: 11, underline: 'double', vertAlign: 'superscript' }
  ws.getCell('C2').value = {
    richText: [
      { text: 'H', font: { name: 'Segoe UI', size: 11 } },
      { text: '2', font: { name: 'Segoe UI', size: 11, vertAlign: 'subscript' } },
      { text: 'O', font: { name: 'Segoe UI', size: 11, underline: 'double', vertAlign: 'superscript' } },
    ],
  }

  // 5. @-formatted leading-zero text vs General string
  ws.getCell('D1').value = '00123'
  ws.getCell('D1').numFmt = '@'
  ws.getCell('D2').value = 'plain text'
  ws.getCell('D2').numFmt = 'General'

  // 6. Formula with empty-string cached result vs formula with no cached result
  ws.getCell('E1').value = { formula: 'IF(1=1,"","x")', result: '' }
  ws.getCell('E2').value = { formula: '1+1' }

  const rawBuf = await wb.xlsx.writeBuffer()
  const initialBuffer = Uint8Array.from(new Uint8Array(rawBuf as ArrayBuffer)).buffer
  const imported = await xlsxBufferToSheets(initialBuffer)
  assert.equal(imported.length, 1)
  const sheet = imported[0]

  // Verify import state
  const impA1 = findCell(sheet, 0, 0) as FortuneCellWithXlsxStyle | undefined
  assert.equal(impA1?.ht, 1)
  assert.equal(impA1?.xlsxIndent, 3)
  assert.equal(impA1?.xlsxShrinkToFit, true)

  const impA2 = findCell(sheet, 1, 0) as FortuneCellWithXlsxStyle | undefined
  assert.equal(impA2?.ht, undefined)
  assert.equal(impA2?.vt, undefined)
  assert.equal(impA2?.xlsxHorizontalAlign, 'justify')
  assert.equal(impA2?.xlsxVerticalAlign, 'justify')

  const impA3 = findCell(sheet, 2, 0) as FortuneCellWithXlsxStyle | undefined
  assert.equal(impA3?.xlsxHorizontalAlign, 'distributed')
  assert.equal(impA3?.xlsxVerticalAlign, 'distributed')

  const impC1 = findCell(sheet, 0, 2) as FortuneCellWithXlsxStyle | undefined
  assert.equal(impC1?.un, 1)
  assert.equal(impC1?.xlsxUnderline, 'double')
  assert.equal(impC1?.xlsxVertAlign, 'superscript')

  const impC2 = findCell(sheet, 1, 2)
  assert.equal(impC2?.ct?.t, 'inlineStr')
  const impRuns = impC2?.ct?.s as FortuneInlineStringRun[] | undefined
  assert.equal(impRuns?.length, 3)
  assert.equal(impRuns?.[1]?.xlsxVertAlign, 'subscript')
  assert.equal(impRuns?.[2]?.un, 1)
  assert.equal(impRuns?.[2]?.xlsxUnderline, 'double')
  assert.equal(impRuns?.[2]?.xlsxVertAlign, 'superscript')

  const impD1 = findCell(sheet, 0, 3)
  assert.equal(impD1?.v, '00123')
  assert.equal(impD1?.m, '00123')
  assert.equal(impD1?.ct?.fa, '@')
  assert.equal(impD1?.ct?.t, 's')

  const impD2 = findCell(sheet, 1, 3)
  assert.equal(impD2?.v, 'plain text')
  assert.equal(impD2?.ct?.t, 'g')

  const impE1 = findCell(sheet, 0, 4)
  assert.equal(impE1?.f, '=IF(1=1,"","x")')
  assert.equal(impE1?.v, '')
  assert.equal(impE1?.m, '')
  const impE2 = findCell(sheet, 1, 4)
  assert.equal(impE2?.f, '=1+1')
  assert.equal(impE2?.v, undefined)
  assert.equal(impE2?.m, undefined)

  // Verify diagonal border entries imported
  const borderInfo = sheet.config?.borderInfo ?? []
  const b1Border = borderInfo.find(
    (entry: { rangeType?: string; value?: { row_index?: number; col_index?: number } }) =>
      entry.rangeType === 'cell' && entry.value?.row_index === 0 && entry.value?.col_index === 1,
  )
  assert.equal(b1Border?.value?.diagonal?.up, true)
  assert.equal(b1Border?.value?.diagonal?.down, true)
  assert.equal(b1Border?.value?.diagonal?.style, 8) // medium
  assert.equal(b1Border?.value?.diagonal?.color, '#FF0000')

  const b2Border = borderInfo.find(
    (entry: { rangeType?: string; value?: { row_index?: number; col_index?: number } }) =>
      entry.rangeType === 'cell' && entry.value?.row_index === 1 && entry.value?.col_index === 1,
  )
  assert.equal(b2Border?.value?.diagonal?.up, true)
  assert.equal(b2Border?.value?.diagonal?.down, false)
  assert.equal(b2Border?.value?.diagonal?.style, 4) // dashed
  assert.equal(b2Border?.value?.diagonal?.color, '#00AA00')

  // Clear B3's diagonal border via a range border-none entry to verify clearing works.
  sheet.config = sheet.config ?? {}
  sheet.config.borderInfo = [
    ...borderInfo,
    {
      rangeType: 'range',
      borderType: 'border-none',
      range: [{ row: [2, 2], column: [1, 1] }],
    },
  ]

  // Round-trip export
  const exportedBuf = await sheetsToXlsxBuffer(imported)
  const exportedWb = new ExcelJS.Workbook()
  await exportedWb.xlsx.load(exportedBuf as never)
  const exportedWs = exportedWb.getWorksheet('Extended')
  assert.ok(exportedWs)

  assert.equal(exportedWs.getCell('A1').alignment?.horizontal, 'left')
  assert.equal(exportedWs.getCell('A1').alignment?.indent, 3)
  assert.equal(exportedWs.getCell('A1').alignment?.shrinkToFit, true)
  assert.equal(exportedWs.getCell('A2').alignment?.horizontal, 'justify')
  assert.equal(exportedWs.getCell('A2').alignment?.vertical, 'justify')
  assert.equal(exportedWs.getCell('A3').alignment?.horizontal, 'distributed')
  assert.equal(exportedWs.getCell('A3').alignment?.vertical, 'distributed')

  assert.equal(exportedWs.getCell('B1').border?.top?.style, 'thin')
  assert.equal(exportedWs.getCell('B1').border?.diagonal?.up, true)
  assert.equal(exportedWs.getCell('B1').border?.diagonal?.down, true)
  assert.equal(exportedWs.getCell('B1').border?.diagonal?.style, 'medium')
  assert.equal(exportedWs.getCell('B1').border?.diagonal?.color?.argb, 'FFFF0000')
  assert.equal(exportedWs.getCell('B2').border?.diagonal?.up, true)
  assert.equal(exportedWs.getCell('B2').border?.diagonal?.down, false)
  assert.equal(exportedWs.getCell('B2').border?.diagonal?.style, 'dashed')
  assert.equal(exportedWs.getCell('B2').border?.diagonal?.color?.argb, 'FF00AA00')
  assert.equal(exportedWs.getCell('B3').border?.diagonal, undefined)

  assert.equal(exportedWs.getCell('C1').font?.underline, 'double')
  assert.equal(exportedWs.getCell('C1').font?.vertAlign, 'superscript')
  const expRuns = (exportedWs.getCell('C2').value as ExcelJS.CellRichTextValue).richText
  assert.equal(expRuns[1].font?.vertAlign, 'subscript')
  assert.equal(expRuns[2].font?.underline, 'double')
  assert.equal(expRuns[2].font?.vertAlign, 'superscript')

  assert.equal(exportedWs.getCell('D1').value, '00123')
  assert.equal(exportedWs.getCell('D1').numFmt, '@')

  // Verify raw XML distinguishes cached empty-string formula (<v></v>) from uncached formula (no <v>).
  const exportedZip = await JSZip.loadAsync(exportedBuf)
  const sheetXml = await exportedZip.file('xl/worksheets/sheet1.xml')?.async('string')
  assert.ok(sheetXml, 'exported worksheet XML should exist')
  assert.match(sheetXml, /<c r="E1"[^>]*t="str"[^>]*><f>IF\(1=1,&quot;&quot;,&quot;x&quot;\)<\/f><v><\/v><\/c>/)
  assert.match(sheetXml, /<c r="E2"[^>]*><f>1\+1<\/f><\/c>/)

  // Re-import exported buffer to verify full 2nd-pass round-trip fidelity (especially E1 vs E2 and D1).
  const reimported = await xlsxBufferToSheets(exportedBuf)
  const reSheet = reimported[0]
  assert.equal(findCell(reSheet, 0, 3)?.ct?.t, 's')
  assert.equal(findCell(reSheet, 0, 3)?.v, '00123')
  assert.equal(findCell(reSheet, 0, 4)?.v, '')
  assert.equal(findCell(reSheet, 0, 4)?.m, '')
  assert.equal(findCell(reSheet, 1, 4)?.v, undefined)
  assert.equal(findCell(reSheet, 1, 4)?.m, undefined)

  // Verify user edits in Fortune Sheet override stale preserved metadata on export.
  const editedSheet: Sheet = {
    name: 'EditedOverrides',
    id: 'edited-overrides',
    order: 0,
    status: 1,
    row: 10,
    column: 10,
    celldata: [
      {
        r: 0,
        c: 0,
        v: {
          v: 'OverrideAlign',
          m: 'OverrideAlign',
          ht: 2, // user switched justify -> right
          vt: 1, // user switched distributed -> top
          xlsxHorizontalAlign: 'justify',
          xlsxVerticalAlign: 'distributed',
        } as Cell,
      },
      {
        r: 0,
        c: 1,
        v: {
          v: 'ClearedUnderline',
          m: 'ClearedUnderline',
          un: 0, // user cleared underline
          xlsxUnderline: 'double',
        } as Cell,
      },
    ],
  }
  const editedBuf = await sheetsToXlsxBuffer([editedSheet])
  const editedWb = new ExcelJS.Workbook()
  await editedWb.xlsx.load(editedBuf as never)
  const editedWs = editedWb.getWorksheet('EditedOverrides')
  assert.ok(editedWs)
  assert.equal(editedWs.getCell('A1').alignment?.horizontal, 'right')
  assert.equal(editedWs.getCell('A1').alignment?.vertical, 'top')
  assert.equal(editedWs.getCell('B1').font?.underline, undefined)
}

async function verifyOoxmlZeroAlphaColorsRoundtrip(): Promise<void> {
  const wb = new ExcelJS.Workbook()
  const ws = wb.addWorksheet('ZeroAlpha', {
    properties: {
      tabColor: { argb: '0000FF00' },
    },
  })

  // Font color with 00 leading alpha (openpyxl / Apache POI / SheetJS default format).
  ws.getCell('A1').value = 'RedFont'
  ws.getCell('A1').font = { name: 'Segoe UI', size: 11, color: { argb: '00FF0000' } }

  // Solid fill color with 00 leading alpha.
  ws.getCell('A2').value = 'YellowFill'
  ws.getCell('A2').fill = {
    type: 'pattern',
    pattern: 'solid',
    fgColor: { argb: '00FFFF00' },
  }

  // Border color with 00 leading alpha.
  ws.getCell('A3').value = 'BlueBorder'
  ws.getCell('A3').border = {
    top: { style: 'thin', color: { argb: '000000FF' } },
    left: { style: 'thin', color: { argb: '000000FF' } },
    bottom: { style: 'thin', color: { argb: '000000FF' } },
    right: { style: 'thin', color: { argb: '000000FF' } },
  }

  // Blank fill (pattern: 'none') with 00000000 must stay uncolored.
  ws.getCell('A4').value = 'NoFill'
  ws.getCell('A4').fill = {
    type: 'pattern',
    pattern: 'none',
    fgColor: { argb: '00000000' },
  }

  const rawBuf = await wb.xlsx.writeBuffer()
  const imported = await xlsxBufferToSheets(
    Uint8Array.from(new Uint8Array(rawBuf as ArrayBuffer)).buffer,
  )
  assert.equal(imported.length, 1)
  const sheet = imported[0]

  // Verify imported colors preserve RGB from 00RRGGBB.
  assert.equal(sheet.color, '#00FF00')
  assert.equal(findCell(sheet, 0, 0)?.fc, '#FF0000')
  assert.equal(findCell(sheet, 1, 0)?.bg, '#FFFF00')
  assert.equal(findCell(sheet, 3, 0)?.bg, undefined)

  const a3Border = (sheet.config?.borderInfo ?? []).find(
    (entry: { rangeType?: string; value?: { row_index?: number; col_index?: number } }) =>
      entry.rangeType === 'cell' && entry.value?.row_index === 2 && entry.value?.col_index === 0,
  )
  assert.equal(a3Border?.value?.t?.color, '#0000FF')
  assert.equal(a3Border?.value?.l?.color, '#0000FF')
  assert.equal(a3Border?.value?.b?.color, '#0000FF')
  assert.equal(a3Border?.value?.r?.color, '#0000FF')

  // Verify re-export preserves all RGB colors (normalized with FF alpha) and keeps A4 uncolored.
  const exportedBuf = await sheetsToXlsxBuffer(imported)
  const reloadedWb = new ExcelJS.Workbook()
  await reloadedWb.xlsx.load(exportedBuf as never)
  const reloadedWs = reloadedWb.getWorksheet('ZeroAlpha')
  assert.ok(reloadedWs)
  assert.equal(reloadedWs.properties.tabColor?.argb, 'FF00FF00')
  assert.equal(reloadedWs.getCell('A1').font?.color?.argb, 'FFFF0000')
  assert.equal((reloadedWs.getCell('A2').fill as ExcelJS.FillPattern | undefined)?.fgColor?.argb, 'FFFFFF00')
  assert.equal(reloadedWs.getCell('A3').border?.top?.color?.argb, 'FF0000FF')
  assert.equal(reloadedWs.getCell('A3').border?.left?.color?.argb, 'FF0000FF')
  assert.equal(reloadedWs.getCell('A3').border?.bottom?.color?.argb, 'FF0000FF')
  assert.equal(reloadedWs.getCell('A3').border?.right?.color?.argb, 'FF0000FF')
  const reloadedA4Fill = reloadedWs.getCell('A4').fill as ExcelJS.FillPattern | undefined
  assert.notEqual(reloadedA4Fill?.pattern, 'solid')
}

main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
