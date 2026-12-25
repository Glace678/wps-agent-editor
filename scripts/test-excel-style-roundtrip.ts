import assert from 'node:assert/strict'
import { performance } from 'node:perf_hooks'
import ExcelJS from 'exceljs'
import type { Cell, Sheet } from '@fortune-sheet/core'
import {
  applyFortuneCellStyle,
  fortuneStyleToExcelFont,
  resolveExcelColor,
} from '../src/lightweight-office/utils/xlsx-cell-formats'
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
  verifySharedExportStyleIdentity()
  await runExportStyleBenchmark()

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

  applyFortuneCellStyle(c1, sampleStyleA)
  applyFortuneCellStyle(c2, sampleStyleB)
  applyFortuneCellStyle(c3, sampleStyleB)
  applyFortuneCellStyle(c4, distinctStyle)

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

  // Applying a border to A1 must copy-on-write without mutating A2's shared style.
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
      ],
    },
  } as Sheet)
  assert.ok(c1.border?.top)
  assert.equal(c2.border, undefined)
  assert.notEqual(c1.style, c2.style)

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

function percentile(sorted: number[], p: number): number {
  const index = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)
  return sorted[Math.max(0, index)]
}

async function runExportStyleBenchmark(): Promise<void> {
  const rows = 3000
  const cols = 10
  const palette: Cell[] = [
    { v: 'Header', ff: 'Segoe UI', fs: 11, fc: '#FFFFFF', bg: '#4472C4', bl: 1, ht: 0, vt: 0 },
    { v: 'Even', ff: 'Segoe UI', fs: 11, fc: '#1F497D', bg: '#D9E1F2', ht: 1, vt: 0 },
    { v: 'Odd', ff: 'Segoe UI', fs: 11, fc: '#000000', bg: '#FFFFFF', ht: 2, vt: 0 },
    { v: 'Accent', ff: 'Segoe UI', fs: 11, fc: '#2F5597', bg: '#FCE4D6', it: 1, ht: 0, vt: 2 },
  ]

  const celldata: NonNullable<Sheet['celldata']> = []
  for (let r = 0; r < rows; r += 1) {
    for (let c = 0; c < cols; c += 1) {
      const template = palette[(r + c) % palette.length]
      celldata.push({ r, c, v: { ...template, v: `R${r}C${c}` } })
    }
  }
  const sheet: Sheet = {
    name: 'Bench30k',
    id: 'bench-30k',
    order: 0,
    status: 1,
    row: rows,
    column: cols,
    celldata,
  }

  const runs = 5
  const unsharedMs: number[] = []
  const sharedMs: number[] = []

  for (let run = 0; run < runs; run += 1) {
    // Baseline A: allocate fresh font/fill/alignment per cell without workbook memoization.
    const t0 = performance.now()
    const wbUnshared = new ExcelJS.Workbook()
    const wsUnshared = wbUnshared.addWorksheet('Bench30k')
    for (const entry of celldata) {
      const cell = wsUnshared.getCell(entry.r + 1, entry.c + 1)
      cell.value = entry.v?.v ?? null
      cell.font = fortuneStyleToExcelFont(entry.v!)
      const bg = entry.v?.bg?.replace('#', '')
      if (bg) {
        cell.fill = {
          type: 'pattern',
          pattern: 'solid',
          fgColor: { argb: `FF${bg}` },
          bgColor: { argb: `FF${bg}` },
        }
      }
      cell.alignment = {
        horizontal: entry.v?.ht === 0 ? 'center' : entry.v?.ht === 1 ? 'left' : 'right',
        vertical: entry.v?.vt === 0 ? 'middle' : 'bottom',
      }
    }
    await wbUnshared.xlsx.writeBuffer()
    unsharedMs.push(performance.now() - t0)

    // Candidate B: production sheetsToXlsxBuffer using memoized applyFortuneCellStyle.
    const t1 = performance.now()
    await sheetsToXlsxBuffer([sheet])
    sharedMs.push(performance.now() - t1)
  }

  const sortedUnshared = [...unsharedMs].sort((a, b) => a - b)
  const sortedShared = [...sharedMs].sort((a, b) => a - b)
  const unsharedMedian = percentile(sortedUnshared, 50)
  const unsharedP95 = percentile(sortedUnshared, 95)
  const sharedMedian = percentile(sortedShared, 50)
  const sharedP95 = percentile(sortedShared, 95)
  const speedup = unsharedMedian / sharedMedian

  console.log(
    `export30kStyleAB (5 runs): unshared median=${unsharedMedian.toFixed(2)}ms p95=${unsharedP95.toFixed(2)}ms | `
    + `shared median=${sharedMedian.toFixed(2)}ms p95=${sharedP95.toFixed(2)}ms (${speedup.toFixed(2)}x faster)`,
  )
  assert.ok(
    sharedMedian < unsharedMedian,
    `Expected memoized export median (${sharedMedian.toFixed(2)}ms) to be faster than unshared (${unsharedMedian.toFixed(2)}ms)`,
  )
}

main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
