import test from 'node:test'
import assert from 'node:assert/strict'
import { performance } from 'node:perf_hooks'
import ExcelJS from 'exceljs'
import type { Sheet } from '@fortune-sheet/core'
import {
  applyFortuneBorders,
  createFortuneBorderConverter,
  type FortuneBorderInfoEntry,
} from '../../src/lightweight-office/utils/xlsx-borders'

type CellBorderEntry = {
  rangeType: 'cell'
  value: {
    row_index: number
    col_index: number
    l: { style: number; color: string } | null
    r: { style: number; color: string } | null
    t: { style: number; color: string } | null
    b: { style: number; color: string } | null
  }
}

function asCellEntry(entry: FortuneBorderInfoEntry | undefined): CellBorderEntry {
  assert.ok(entry && entry.rangeType === 'cell', 'expected cell borderInfo entry')
  return entry as unknown as CellBorderEntry
}

function percentile(sorted: number[], p: number): number {
  const index = Math.min(sorted.length - 1, Math.ceil(sorted.length * p) - 1)
  return sorted[Math.max(0, index)]
}

function cloneBorderInfoSides(borderInfo: FortuneBorderInfoEntry[]): FortuneBorderInfoEntry[] {
  return borderInfo.map((entry) => {
    if (!entry || entry.rangeType !== 'cell') return entry
    const cellEntry = entry as unknown as CellBorderEntry
    return {
      rangeType: 'cell',
      value: {
        row_index: cellEntry.value.row_index,
        col_index: cellEntry.value.col_index,
        l: cellEntry.value.l ? { ...cellEntry.value.l } : null,
        r: cellEntry.value.r ? { ...cellEntry.value.r } : null,
        t: cellEntry.value.t ? { ...cellEntry.value.t } : null,
        b: cellEntry.value.b ? { ...cellEntry.value.b } : null,
      },
    } as unknown as FortuneBorderInfoEntry
  })
}

test('createFortuneBorderConverter shares immutable side references across same and distinct border objects', () => {
  const convert = createFortuneBorderConverter(['FFFFFF', '112233'])
  const sharedExcelBorder = {
    top: { style: 'thin', color: { argb: 'FF334455' } },
    left: { style: 'medium', color: { theme: 1 } },
    bottom: { style: 'thin', color: { argb: 'FF334455' } },
    right: { style: 'dashed' },
  }

  const entryA = asCellEntry(convert(sharedExcelBorder, 0, 0))
  const entryB = asCellEntry(convert(sharedExcelBorder, 0, 1))

  // Same cell.border reference shares all four side references
  assert.strictEqual(entryA.value.t, entryB.value.t)
  assert.strictEqual(entryA.value.l, entryB.value.l)
  assert.strictEqual(entryA.value.b, entryB.value.b)
  assert.strictEqual(entryA.value.r, entryB.value.r)

  // Identical edge styles (top and bottom both thin #334455) share one interned side
  assert.strictEqual(entryA.value.t, entryA.value.b)
  assert.deepEqual(entryA.value.t, { style: 1, color: '#334455' })
  assert.deepEqual(entryA.value.l, { style: 8, color: '#112233' })
  assert.deepEqual(entryA.value.r, { style: 4, color: '#000000' })

  // Distinct cell.border objects with identical edge styles still share side references
  const distinctExcelBorder = {
    top: { style: 'thin', color: { argb: 'FF334455' } },
    left: { style: 'medium', color: { argb: 'FF112233' } },
    bottom: { style: 'dotted', color: { argb: 'FFAA0000' } },
    right: undefined,
  }
  const entryC = asCellEntry(convert(distinctExcelBorder, 1, 0))
  assert.strictEqual(entryC.value.t, entryA.value.t)
  assert.strictEqual(entryC.value.l, entryA.value.l)
  assert.deepEqual(entryC.value.b, { style: 3, color: '#AA0000' })
  assert.strictEqual(entryC.value.r, null)

  // Plain extensible objects (not frozen) to stay compatible with Fortune Sheet
  assert.ok(entryA.value.t && Object.isExtensible(entryA.value.t))
  assert.ok(!Object.isFrozen(entryA.value.t))
})

test('createFortuneBorderConverter and applyFortuneBorders preserve border fidelity and null clearing', () => {
  const sourceWb = new ExcelJS.Workbook()
  const sourceWs = sourceWb.addWorksheet('Borders')

  const boxBorder: Partial<ExcelJS.Borders> = {
    top: { style: 'thin', color: { argb: 'FF1F4E78' } },
    left: { style: 'thin', color: { argb: 'FF1F4E78' } },
    bottom: { style: 'double', color: { argb: 'FFC00000' } },
    right: { style: 'thick', color: { argb: 'FF2E75B6' } },
  }

  for (let r = 1; r <= 3; r += 1) {
    for (let c = 1; c <= 2; c += 1) {
      const cell = sourceWs.getCell(r, c)
      cell.value = `R${r}C${c}`
      cell.border = {
        top: { ...boxBorder.top },
        left: { ...boxBorder.left },
        bottom: { ...boxBorder.bottom },
        right: { ...boxBorder.right },
      }
    }
  }

  // Partial border cell with only top set (other sides must stay null)
  const partialCell = sourceWs.getCell(4, 1)
  partialCell.value = 'partial'
  partialCell.border = { top: { style: 'medium', color: { argb: 'FF00AA00' } } }

  const convert = createFortuneBorderConverter([])
  const borderInfo: FortuneBorderInfoEntry[] = []
  sourceWs.eachRow((row, rowNumber) => {
    row.eachCell((cell, colNumber) => {
      const entry = convert(cell.border, rowNumber - 1, colNumber - 1)
      if (entry) borderInfo.push(entry)
    })
  })
  assert.equal(borderInfo.length, 7)

  const first = asCellEntry(borderInfo[0])
  const lastBox = asCellEntry(borderInfo[5])
  assert.strictEqual(first.value.t, lastBox.value.t)
  assert.strictEqual(first.value.l, lastBox.value.l)
  assert.strictEqual(first.value.b, lastBox.value.b)
  assert.strictEqual(first.value.r, lastBox.value.r)

  const partialEntry = asCellEntry(borderInfo[6])
  assert.deepEqual(partialEntry.value.t, { style: 8, color: '#00AA00' })
  assert.strictEqual(partialEntry.value.l, null)
  assert.strictEqual(partialEntry.value.b, null)
  assert.strictEqual(partialEntry.value.r, null)

  // Verify null sides clear an inherited range border on export
  const exportWb = new ExcelJS.Workbook()
  const exportWs = exportWb.addWorksheet('Export')
  const sheet: Sheet = {
    name: 'Export',
    config: {
      borderInfo: [
        {
          rangeType: 'range',
          borderType: 'border-all',
          style: '1',
          color: '#000000',
          range: [{ row: [3, 3], column: [0, 0] }],
        },
        ...borderInfo,
      ] as NonNullable<Sheet['config']>['borderInfo'],
    },
  }

  applyFortuneBorders(exportWs, sheet)

  assert.deepEqual(exportWs.getCell(1, 1).border, boxBorder)
  assert.deepEqual(exportWs.getCell(3, 2).border, boxBorder)
  assert.deepEqual(exportWs.getCell(4, 1).border, {
    top: { style: 'medium', color: { argb: 'FF00AA00' } },
  })
})

test('applyFortuneBorders A/B benchmark on 50000 bordered cells improves median and p95 by >3x', () => {
  const ROWS = 5000
  const COLS = 10
  const ITERATIONS = 7

  const convert = createFortuneBorderConverter([])
  const sharedExcelBorder = {
    top: { style: 'thin', color: { argb: 'FF4472C4' } },
    left: { style: 'thin', color: { argb: 'FF4472C4' } },
    bottom: { style: 'thin', color: { argb: 'FF4472C4' } },
    right: { style: 'thin', color: { argb: 'FF4472C4' } },
  }

  const sharedBorderInfo: FortuneBorderInfoEntry[] = []
  for (let r = 0; r < ROWS; r += 1) {
    for (let c = 0; c < COLS; c += 1) {
      const entry = convert(sharedExcelBorder, r, c)
      if (entry) sharedBorderInfo.push(entry)
    }
  }
  assert.equal(sharedBorderInfo.length, ROWS * COLS)

  // Baseline simulates the previous per-cell `{ ...sides.* }` cloning behavior
  const clonedBorderInfo = cloneBorderInfoSides(sharedBorderInfo)

  const measureApply = (borderInfo: FortuneBorderInfoEntry[]): { elapsedMs: number; ws: ExcelJS.Worksheet } => {
    const wb = new ExcelJS.Workbook()
    const ws = wb.addWorksheet('Bench')
    const sheet: Sheet = {
      name: 'Bench',
      config: { borderInfo },
    }
    const start = performance.now()
    applyFortuneBorders(ws, sheet)
    const elapsedMs = performance.now() - start
    return { elapsedMs, ws }
  }

  // Warmup both paths once to stabilize JIT
  const warmCloned = measureApply(clonedBorderInfo)
  const warmShared = measureApply(sharedBorderInfo)
  assert.deepEqual(warmShared.ws.getCell(1, 1).border, warmCloned.ws.getCell(1, 1).border)
  assert.deepEqual(warmShared.ws.getCell(ROWS, COLS).border, warmCloned.ws.getCell(ROWS, COLS).border)

  const baselineTimes: number[] = []
  const optimizedTimes: number[] = []

  // Interleave A/B runs on the same machine to reduce thermal/GC drift
  for (let i = 0; i < ITERATIONS; i += 1) {
    if (i % 2 === 0) {
      baselineTimes.push(measureApply(clonedBorderInfo).elapsedMs)
      optimizedTimes.push(measureApply(sharedBorderInfo).elapsedMs)
    } else {
      optimizedTimes.push(measureApply(sharedBorderInfo).elapsedMs)
      baselineTimes.push(measureApply(clonedBorderInfo).elapsedMs)
    }
  }

  const sortedBase = [...baselineTimes].sort((a, b) => a - b)
  const sortedOpt = [...optimizedTimes].sort((a, b) => a - b)
  const baseMedian = percentile(sortedBase, 0.5)
  const optMedian = percentile(sortedOpt, 0.5)
  const baseP95 = percentile(sortedBase, 0.95)
  const optP95 = percentile(sortedOpt, 0.95)

  const medianSpeedup = baseMedian / optMedian
  const p95Speedup = baseP95 / optP95

  console.log(
    `[xlsx-borders A/B 50000 cells, n=${ITERATIONS}] `
    + `baseline median=${baseMedian.toFixed(2)}ms p95=${baseP95.toFixed(2)}ms | `
    + `shared median=${optMedian.toFixed(2)}ms p95=${optP95.toFixed(2)}ms | `
    + `speedup median=${medianSpeedup.toFixed(2)}x p95=${p95Speedup.toFixed(2)}x`,
  )

  assert.ok(
    medianSpeedup > 3,
    `expected median speedup > 3x, got ${medianSpeedup.toFixed(2)}x (${baseMedian.toFixed(2)}ms vs ${optMedian.toFixed(2)}ms)`,
  )
  assert.ok(
    p95Speedup > 3,
    `expected p95 speedup > 3x, got ${p95Speedup.toFixed(2)}x (${baseP95.toFixed(2)}ms vs ${optP95.toFixed(2)}ms)`,
  )
})
