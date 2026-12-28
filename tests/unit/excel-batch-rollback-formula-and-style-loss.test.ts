import assert from 'node:assert/strict'
import type { WorkbookInstance } from '@fortune-sheet/react'
import {
  captureExcelCommandRollbackEntries,
  rollbackExcelCellWrites,
  setExcelCellsBatch,
} from '@/lightweight-office/agent/excel-document-ops'

interface MockSheet {
  id: string
  name: string
  status: number
  data?: any[][]
  celldata?: Array<{ r: number; c: number; v: any }>
}

function createMockWorkbook(
  sheets: MockSheet[],
  options?: {
    failAt?: (row: number, col: number, sheetId?: string) => boolean
    throwOnCalculateFormula?: boolean
  },
) {
  const clearCellCalls: Array<{ row: number; col: number; id?: string }> = []
  const setCellCalls: Array<{ row: number; col: number; value: unknown; id?: string }> = []
  const calculateFormulaCalls: Array<string | undefined> = []

  const getSheetById = (id?: string): MockSheet => {
    if (!id) return sheets[0]
    return sheets.find((s) => s.id === id) ?? sheets[0]
  }

  const readCell = (sheet: MockSheet, row: number, col: number): any => {
    if (Array.isArray(sheet.data)) {
      return sheet.data[row]?.[col] ?? null
    }
    if (Array.isArray(sheet.celldata)) {
      return sheet.celldata.find((entry) => entry.r === row && entry.c === col)?.v ?? null
    }
    return null
  }

  const writeCell = (sheet: MockSheet, row: number, col: number, cell: any): void => {
    if (Array.isArray(sheet.data)) {
      while (sheet.data.length <= row) sheet.data.push([])
      sheet.data[row][col] = cell
      return
    }
    if (Array.isArray(sheet.celldata)) {
      const idx = sheet.celldata.findIndex((entry) => entry.r === row && entry.c === col)
      if (cell === null) {
        if (idx >= 0) sheet.celldata.splice(idx, 1)
      } else if (idx >= 0) {
        sheet.celldata[idx] = { r: row, c: col, v: cell }
      } else {
        sheet.celldata.push({ r: row, c: col, v: cell })
      }
    }
  }

  const workbook = {
    getAllSheets: () => sheets,
    getSheet: () => sheets[0],
    getCellValue: (row: number, col: number, opts?: { id?: string; type?: string }) => {
      const cell = readCell(getSheetById(opts?.id), row, col)
      if (!cell) return null
      if (opts?.type === 'f') return cell.f ?? null
      if (opts?.type === 'm') return cell.m ?? cell.v ?? null
      return cell.v ?? null
    },
    setCellValue: (row: number, col: number, value: unknown, opts?: { id?: string }) => {
      if (options?.failAt?.(row, col, opts?.id)) {
        throw new Error(`Simulated write failure at (${row},${col})`)
      }
      setCellCalls.push({ row, col, value, id: opts?.id })
      const sheet = getSheetById(opts?.id)
      if (value !== null && typeof value === 'object') {
        writeCell(sheet, row, col, structuredClone(value))
      } else if (typeof value === 'string' && value.startsWith('=')) {
        const existing = readCell(sheet, row, col)
        writeCell(sheet, row, col, { ...(existing && typeof existing === 'object' ? existing : {}), f: value, v: 0, m: '0' })
      } else {
        const existing = readCell(sheet, row, col)
        writeCell(sheet, row, col, { ...(existing && typeof existing === 'object' ? existing : {}), v: value, m: String(value) })
      }
    },
    clearCell: (row: number, col: number, opts?: { id?: string }) => {
      clearCellCalls.push({ row, col, id: opts?.id })
      writeCell(getSheetById(opts?.id), row, col, null)
    },
    calculateFormula: (id?: string) => {
      calculateFormulaCalls.push(id)
      if (options?.throwOnCalculateFormula) {
        throw new Error('Simulated calculateFormula failure')
      }
    },
  } as unknown as WorkbookInstance

  return { workbook, clearCellCalls, setCellCalls, calculateFormulaCalls }
}

// 1. Styled empty cell, rich-text cell, number-formatted cell, and truly absent cell rollback + formula recalc.
{
  const styledEmptyCell = {
    bg: '#fff3cd',
    fc: '#856404',
    ff: 'Arial',
    fs: 12,
    bl: 1,
    it: 1,
  }
  const richTextCell = {
    bg: '#eef6ff',
    ct: {
      fa: 'General',
      t: 'inlineStr',
      s: [
        { v: 'Important ', bl: 1, fc: '#d93025' },
        { v: 'Notice', it: 1, fc: '#1a73e8' },
      ],
    },
  }
  const formattedNumberCell = {
    v: 0.425,
    m: '42.5%',
    ct: { fa: '0.0%', t: 'n' },
    bg: '#e6f4ea',
  }

  const sheet1: MockSheet = {
    id: 's1',
    name: 'Sheet1',
    status: 1,
    data: [
      [styledEmptyCell, richTextCell, formattedNumberCell, null, null],
    ],
  }
  const sheet2: MockSheet = {
    id: 's2',
    name: 'Sheet2',
    status: 0,
    data: [
      [{ v: 100, m: '$100.00', ct: { fa: '$#,##0.00', t: 'n' }, bl: 1 }],
    ],
  }

  const { workbook, clearCellCalls, calculateFormulaCalls } = createMockWorkbook([sheet1, sheet2], {
    failAt: (row, col, id) => id === 's1' && row === 0 && col === 4,
  })

  const res = setExcelCellsBatch(workbook, {
    action: 'setCells',
    cells: [
      { ref: 'Sheet1!A1', value: 'OVERWRITTEN_EMPTY' },
      { ref: 'Sheet1!B1', value: 'OVERWRITTEN_RICH' },
      { ref: 'Sheet1!C1', value: 999 },
      { ref: 'Sheet1!D1', value: 'WAS_ABSENT' },
      { ref: 'Sheet2!A1', value: 555 },
      { ref: 'Sheet1!E1', value: 'TRIGGER_FAIL' },
    ],
  }) as { success: boolean; changed?: boolean; failedIndex?: number; error?: string }

  assert.equal(res.success, false)
  assert.equal(res.changed, false)
  assert.equal(res.failedIndex, 5)
  assert.match(res.error ?? '', /BATCH_WRITE_FAILED/)

  // Styled empty cell A1 must keep bg and font properties (pre-cleared before object restore so stale v/m is dropped).
  assert.deepEqual(sheet1.data![0][0], {
    bg: '#fff3cd',
    fc: '#856404',
    ff: 'Arial',
    fs: 12,
    bl: 1,
    it: 1,
  })

  // Rich-text cell B1 must restore ct.s runs and bg.
  assert.deepEqual(sheet1.data![0][1], {
    bg: '#eef6ff',
    ct: {
      fa: 'General',
      t: 'inlineStr',
      s: [
        { v: 'Important ', bl: 1, fc: '#d93025' },
        { v: 'Notice', it: 1, fc: '#1a73e8' },
      ],
    },
  })

  // Number-formatted cell C1 must restore ct and styling.
  assert.deepEqual(sheet1.data![0][2], {
    v: 0.425,
    m: '42.5%',
    ct: { fa: '0.0%', t: 'n' },
    bg: '#e6f4ea',
  })

  // Truly absent cell D1 stays null; v==null object restores (B1 rich-text, A1 styled-empty) pre-clear before setCellValue.
  assert.equal(sheet1.data![0][3], null)
  assert.deepEqual(clearCellCalls, [
    { row: 0, col: 3, id: 's1' },
    { row: 0, col: 1, id: 's1' },
    { row: 0, col: 0, id: 's1' },
  ])

  // Sheet2!A1 must also be restored with its currency format and bold style.
  assert.deepEqual(sheet2.data![0][0], {
    v: 100,
    m: '$100.00',
    ct: { fa: '$#,##0.00', t: 'n' },
    bl: 1,
  })

  // Rollback must invoke calculateFormula once per affected sheet ID.
  assert.deepEqual(calculateFormulaCalls.sort(), ['s1', 's2'])
}

// 2. Failure on first cell (applied.length === 0) must not call calculateFormula or clearCell.
{
  const sheet: MockSheet = {
    id: 's1',
    name: 'Sheet1',
    status: 1,
    data: [[{ bg: '#abcdef', bl: 1 }]],
  }
  const { workbook, clearCellCalls, calculateFormulaCalls } = createMockWorkbook([sheet], {
    failAt: (row, col) => row === 0 && col === 0,
  })

  const res = setExcelCellsBatch(workbook, {
    action: 'setCells',
    cells: [{ ref: 'A1', value: 'FAIL_FIRST' }],
  }) as { success: boolean; error?: string; failedIndex?: number }

  assert.equal(res.success, false)
  assert.equal(res.failedIndex, 0)
  assert.match(res.error ?? '', /BATCH_WRITE_FAILED/)
  assert.deepEqual(clearCellCalls, [])
  assert.deepEqual(calculateFormulaCalls, [])
  assert.deepEqual(sheet.data![0][0], { bg: '#abcdef', bl: 1 })
}

// 3. calculateFormula throwing during rollback must never mask BATCH_WRITE_FAILED.
{
  const sheet: MockSheet = {
    id: 's1',
    name: 'Sheet1',
    status: 1,
    data: [[{ bg: '#123456', fc: '#ffffff' }, null]],
  }
  const { workbook, calculateFormulaCalls } = createMockWorkbook([sheet], {
    failAt: (row, col) => row === 0 && col === 1,
    throwOnCalculateFormula: true,
  })

  const res = setExcelCellsBatch(workbook, {
    action: 'setCells',
    cells: [
      { ref: 'A1', value: 'TEMP' },
      { ref: 'B1', value: 'BOOM' },
    ],
  }) as { success: boolean; error?: string }

  assert.equal(res.success, false)
  assert.match(res.error ?? '', /BATCH_WRITE_FAILED/)
  assert.match(res.error ?? '', /Simulated write failure/)
  assert.deepEqual(calculateFormulaCalls, ['s1'])
  assert.deepEqual(sheet.data![0][0], { bg: '#123456', fc: '#ffffff' })
}

// 4. celldata-only sheet preserves styled/rich-text cell on rollback.
{
  const sheet: MockSheet = {
    id: 'c1',
    name: 'CellDataSheet',
    status: 1,
    celldata: [
      { r: 0, c: 0, v: { bg: '#fce8e6', bl: 1, ff: 'Calibri', fs: 11 } },
    ],
  }
  const { workbook, clearCellCalls, calculateFormulaCalls } = createMockWorkbook([sheet], {
    failAt: (row, col) => row === 0 && col === 1,
  })

  const res = setExcelCellsBatch(workbook, {
    action: 'setCells',
    cells: [
      { ref: 'A1', value: 'MUTATED' },
      { ref: 'B1', value: 'FAIL' },
    ],
  }) as { success: boolean; error?: string }

  assert.equal(res.success, false)
  assert.match(res.error ?? '', /BATCH_WRITE_FAILED/)
  assert.deepEqual(clearCellCalls, [{ row: 0, col: 0, id: 'c1' }])
  assert.deepEqual(calculateFormulaCalls, ['c1'])
  assert.deepEqual(sheet.celldata, [
    { r: 0, c: 0, v: { bg: '#fce8e6', bl: 1, ff: 'Calibri', fs: 11 } },
  ])
}

// 5. Non-cloneable custom field falls back to JSON clone (or scalar extraction for circular refs) without aborting writes.
{
  const cellWithFunction: Record<string, unknown> = {
    v: 'keep-style',
    m: 'keep-style',
    bg: '#f1f3f4',
    bl: 1,
    customHelper: () => 'not-cloneable',
  }
  const circularCell: Record<string, unknown> = {
    v: 'circular-val',
    m: 'circular-val',
    bg: '#cccccc',
  }
  circularCell.self = circularCell

  const sheet: MockSheet = {
    id: 'nc1',
    name: 'NonCloneable',
    status: 1,
    data: [[cellWithFunction, circularCell, null]],
  }

  const { workbook, calculateFormulaCalls } = createMockWorkbook([sheet], {
    failAt: (row, col) => row === 0 && col === 2,
  })

  const res = setExcelCellsBatch(workbook, {
    action: 'setCells',
    cells: [
      { ref: 'A1', value: 'NEW_A1' },
      { ref: 'B1', value: 'NEW_B1' },
      { ref: 'C1', value: 'FAIL_C1' },
    ],
  }) as { success: boolean; error?: string }

  assert.equal(res.success, false)
  assert.match(res.error ?? '', /BATCH_WRITE_FAILED/)
  assert.deepEqual(calculateFormulaCalls, ['nc1'])
  // JSON fallback stripped customHelper and preserved bg, bl, v, m.
  assert.deepEqual(sheet.data![0][0], {
    v: 'keep-style',
    m: 'keep-style',
    bg: '#f1f3f4',
    bl: 1,
  })
  // Circular cell fell back to scalar extraction without aborting pre-write snapshot.
  assert.equal(sheet.data![0][1].v, 'circular-val')
}

// 6. Sparse/mock workbook without data or celldata falls back to getCellValue.
{
  const backing = new Map<string, unknown>([['0,0', 'sparse-initial']])
  const clearCalls: Array<{ r: number; c: number }> = []
  const recalcCalls: Array<string | undefined> = []

  const sparseWorkbook = {
    getAllSheets: () => [{ id: 'sp1', name: 'Sparse', status: 1 }],
    getSheet: () => ({ id: 'sp1', name: 'Sparse', status: 1 }),
    getCellValue: (r: number, c: number, opts?: { type?: string }) => {
      if (opts?.type === 'f') return null
      return backing.get(`${r},${c}`) ?? null
    },
    setCellValue: (r: number, c: number, v: unknown) => {
      if (r === 0 && c === 2) throw new Error('Sparse fail at C1')
      backing.set(`${r},${c}`, v)
    },
    clearCell: (r: number, c: number) => {
      clearCalls.push({ r, c })
      backing.delete(`${r},${c}`)
    },
    calculateFormula: (id?: string) => {
      recalcCalls.push(id)
    },
  } as unknown as WorkbookInstance

  const res = setExcelCellsBatch(sparseWorkbook, {
    action: 'setCells',
    cells: [
      { ref: 'A1', value: 'changed-sparse' },
      { ref: 'B1', value: 'was-absent-sparse' },
      { ref: 'C1', value: 'fail-sparse' },
    ],
  }) as { success: boolean; error?: string }

  assert.equal(res.success, false)
  assert.match(res.error ?? '', /BATCH_WRITE_FAILED/)
  assert.equal(backing.get('0,0'), 'sparse-initial')
  assert.equal(backing.has('0,1'), false)
  assert.deepEqual(clearCalls, [{ r: 0, c: 1 }])
  assert.deepEqual(recalcCalls, ['sp1'])
}

// 7. captureExcelCommandRollbackEntries + rollbackExcelCellWrites also preserve styled empty cells.
{
  const sheet: MockSheet = {
    id: 'br1',
    name: 'BridgeSheet',
    status: 1,
    data: [[{ bg: '#d2e3fc', bl: 1, fc: '#174ea6' }]],
  }
  const { workbook, clearCellCalls, calculateFormulaCalls } = createMockWorkbook([sheet])
  const entries = captureExcelCommandRollbackEntries(workbook, {
    action: 'setCellValue',
    ref: 'A1',
    value: 'TEMP',
  })
  assert.ok(entries && entries.length === 1)
  workbook.setCellValue(0, 0, 'TEMP', { id: 'br1' })
  assert.equal(rollbackExcelCellWrites(workbook, entries), true)
  assert.deepEqual(clearCellCalls, [{ row: 0, col: 0, id: 'br1' }])
  assert.deepEqual(calculateFormulaCalls, ['br1'])
  assert.deepEqual(sheet.data![0][0], { bg: '#d2e3fc', bl: 1, fc: '#174ea6' })
}

console.log('PASS excel-batch-rollback-formula-and-style-loss')
