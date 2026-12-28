import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  defaultContext,
  deleteRowCol,
  ensureSheetIndex,
  functionStrChange,
  getSheetIndex,
  insertRowCol,
  setFormulaCellInfoMap,
  type Cell,
  type CellMatrix,
  type Context,
  type Sheet,
} from '@fortune-sheet/core'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

function numCell(v: number, f?: string): Cell {
  return {
    v,
    m: String(v),
    ct: { fa: 'General', t: 'n' },
    ...(f ? { f } : {}),
  }
}

function hydrateSheet(sheet: Sheet, rows = 20, cols = 10): CellMatrix {
  const rCount = Math.max(sheet.row ?? rows, 1)
  const cCount = Math.max(sheet.column ?? cols, 1)
  const grid: CellMatrix = Array.from({ length: rCount }, () =>
    Array.from({ length: cCount }, () => null),
  )
  for (const item of sheet.celldata ?? []) {
    if (item.r >= 0 && item.r < rCount && item.c >= 0 && item.c < cCount) {
      grid[item.r][item.c] = item.v
    }
  }
  sheet.data = grid
  sheet.row = rCount
  sheet.column = cCount
  delete sheet.celldata
  return grid
}

function createWorkbookContext(sheets: Sheet[], rows = 20, cols = 10): Context {
  const ctx = defaultContext({} as Parameters<typeof defaultContext>[0])
  const cloned = structuredClone(sheets)
  ensureSheetIndex(cloned, () => `sheet_${Math.random().toString(36).slice(2)}`)
  ctx.luckysheetfile = cloned
  ctx.currentSheetId = cloned[0].id!
  ctx.groupValuesRefreshData = []

  const hydrated: Array<{ index: number; data: CellMatrix }> = []
  for (const sheet of cloned) {
    const index = getSheetIndex(ctx, sheet.id!)!
    const data = hydrateSheet(ctx.luckysheetfile[index], rows, cols)
    hydrated.push({ index, data })
  }
  for (const entry of hydrated) {
    const sheet = ctx.luckysheetfile[entry.index]
    setFormulaCellInfoMap(ctx, sheet.calcChain, entry.data)
  }
  return ctx
}

function testDirectFunctionStrChangeScoping(): void {
  // Same sheet: unprefixed shifts, own-sheet prefix shifts, other-sheet prefix stays untouched.
  assert.equal(
    functionStrChange('=A1+Sheet1!A1+Sheet2!A1', 'add', 'row', 'lefttop', 0, 1, 'Sheet1', true),
    'A2+Sheet1!A2+Sheet2!A1',
  )
  // Different sheet: unprefixed stays untouched, edited-sheet prefix shifts, other-sheet stays untouched.
  assert.equal(
    functionStrChange('=A1+A2', 'del', 'row', null, 0, 1, 'Sheet1', false),
    'A1+A2',
  )
  assert.equal(
    functionStrChange('=Sheet1!A1*2+A1', 'add', 'row', 'lefttop', 0, 1, 'Sheet1', false),
    'Sheet1!A2*2+A1',
  )
  // Case-insensitive + quoted + Unicode + escaped apostrophe + hyphen sheet names.
  assert.equal(
    functionStrChange('=sheet1!A1+SUM(Sheet1!A1:A3)', 'del', 'row', null, 1, 1, 'Sheet1', false),
    'sheet1!A1+SUM(Sheet1!A1:A2)',
  )
  assert.equal(
    functionStrChange("='Q1-2026'!A1*2+'Other-Sheet'!A1", 'add', 'row', 'lefttop', 0, 1, 'Q1-2026', false),
    "'Q1-2026'!A2*2+'Other-Sheet'!A1",
  )
  assert.equal(
    functionStrChange("='O''Brien'!A1+1", 'add', 'row', 'lefttop', 0, 2, "O'Brien", false),
    "'O''Brien'!A3+1",
  )
  assert.equal(
    functionStrChange("='o''brien'!A1+1", 'del', 'row', null, 0, 1, "O'Brien", false),
    '#REF!+1',
  )
  assert.equal(
    functionStrChange("=表2!A1+'表2'!B2+Sheet2!A1", 'add', 'col', 'lefttop', 0, 1, '表2', false),
    "表2!B1+'表2'!C2+Sheet2!A1",
  )
}

function testMultiSheetRowInsertAndDelete(): void {
  const sheets: Sheet[] = [
    {
      id: 's1',
      name: 'Sheet1',
      order: 0,
      celldata: [
        { r: 0, c: 0, v: numCell(10) },
        { r: 1, c: 0, v: numCell(20) },
        { r: 2, c: 0, v: numCell(30) },
        { r: 3, c: 0, v: numCell(60, '=SUM(A1:A3)') },
        { r: 1, c: 1, v: numCell(200, '=Sheet2!A1*2') },
      ],
      calcChain: [
        { r: 3, c: 0, id: 's1', func: [true, 60, '=SUM(A1:A3)'] },
        { r: 1, c: 1, id: 's1', func: [true, 200, '=Sheet2!A1*2'] },
      ],
    },
    {
      id: 's2',
      name: 'Sheet2',
      order: 1,
      celldata: [
        { r: 0, c: 0, v: numCell(100) },
        { r: 1, c: 0, v: numCell(50) },
        { r: 2, c: 0, v: numCell(150, '=A1+A2') },
        { r: 0, c: 1, v: numCell(20, '=Sheet1!A1*2') },
        { r: 0, c: 2, v: numCell(30, '=B1+10') },
        { r: 1, c: 1, v: numCell(60, '=SUM(Sheet1!A1:A3)') },
      ],
      calcChain: [
        { r: 2, c: 0, id: 's2', func: [true, 150, '=A1+A2'] },
        { r: 0, c: 1, id: 's2', func: [true, 20, '=Sheet1!A1*2'] },
        { r: 0, c: 2, id: 's2', func: [true, 30, '=B1+10'] },
        { r: 1, c: 1, id: 's2', func: [true, 60, '=SUM(Sheet1!A1:A3)'] },
      ],
    },
  ]

  const ctx = createWorkbookContext(sheets)
  const s1 = ctx.luckysheetfile[0]
  const s2 = ctx.luckysheetfile[1]

  // 1. Insert 1 row at top (index 0, lefttop) on Sheet1.
  insertRowCol(ctx, { type: 'row', index: 0, count: 1, direction: 'lefttop', id: 's1' })

  // Sheet1 local formula moved to row 4 and shifted to =SUM(A2:A4) with synced calcChain.
  assert.equal(s1.data?.[4]?.[0]?.f, '=SUM(A2:A4)')
  assert.equal(s1.data?.[4]?.[0]?.v, 60)
  assert.equal(s1.data?.[4]?.[0]?.m, '60')
  assert.equal(s1.calcChain?.find((c) => c.r === 4 && c.c === 0)?.func?.[2], '=SUM(A2:A4)')

  // Sheet1 formula referencing Sheet2 moved to row 2, but its Sheet2!A1 ref is UNCHANGED!
  assert.equal(s1.data?.[2]?.[1]?.f, '=Sheet2!A1*2')
  assert.equal(s1.data?.[2]?.[1]?.v, 200)
  assert.equal(s1.calcChain?.find((c) => c.r === 2 && c.c === 1)?.func?.[2], '=Sheet2!A1*2')

  // Sheet2 local formula A3 (=A1+A2) is COMPLETELY UNCHANGED!
  assert.equal(s2.data?.[2]?.[0]?.f, '=A1+A2')
  assert.equal(s2.data?.[2]?.[0]?.v, 150)
  assert.equal(s2.calcChain?.find((c) => c.r === 2 && c.c === 0)?.func?.[2], '=A1+A2')

  // Sheet2 cross-sheet formulas targeting Sheet1 shifted accurately and synced calcChain.func[2].
  assert.equal(s2.data?.[0]?.[1]?.f, '=Sheet1!A2*2')
  assert.equal(s2.data?.[0]?.[1]?.v, 20)
  assert.equal(s2.calcChain?.find((c) => c.r === 0 && c.c === 1)?.func?.[2], '=Sheet1!A2*2')
  assert.equal(s2.data?.[1]?.[1]?.f, '=SUM(Sheet1!A2:A4)')
  assert.equal(s2.data?.[1]?.[1]?.v, 60)
  assert.equal(s2.calcChain?.find((c) => c.r === 1 && c.c === 1)?.func?.[2], '=SUM(Sheet1!A2:A4)')

  // 2. Delete row 2 (which currently holds 20) on Sheet1 -> SUM should shrink to 40 immediately.
  deleteRowCol(ctx, { type: 'row', start: 2, end: 2, id: 's1' })
  assert.equal(s1.data?.[3]?.[0]?.f, '=SUM(A2:A3)')
  assert.equal(s1.data?.[3]?.[0]?.v, 40)
  assert.equal(s1.data?.[3]?.[0]?.m, '40')
  assert.equal(s1.calcChain?.find((c) => c.r === 3 && c.c === 0)?.func?.[2], '=SUM(A2:A3)')
  assert.equal(s1.calcChain?.find((c) => c.r === 3 && c.c === 0)?.func?.[1], 40)

  assert.equal(s2.data?.[1]?.[1]?.f, '=SUM(Sheet1!A2:A3)')
  assert.equal(s2.data?.[1]?.[1]?.v, 40)
  assert.equal(s2.data?.[1]?.[1]?.m, '40')
  assert.equal(s2.calcChain?.find((c) => c.r === 1 && c.c === 1)?.func?.[2], '=SUM(Sheet1!A2:A3)')
  assert.equal(s2.calcChain?.find((c) => c.r === 1 && c.c === 1)?.func?.[1], 40)

  // Sheet2 local formula A3 (=A1+A2) STILL untouched!
  assert.equal(s2.data?.[2]?.[0]?.f, '=A1+A2')
  assert.equal(s2.data?.[2]?.[0]?.v, 150)

  // 3. Delete row 1 (which holds 10, referenced by Sheet2!B1 =Sheet1!A2*2) -> #REF! + propagation to Sheet2!C1!
  deleteRowCol(ctx, { type: 'row', start: 1, end: 1, id: 's1' })
  assert.equal(s2.data?.[0]?.[1]?.f, '=#REF!*2')
  assert.equal(s2.data?.[0]?.[1]?.v, '#REF!')
  assert.equal(s2.data?.[0]?.[1]?.m, '#REF!')
  assert.equal(s2.calcChain?.find((c) => c.r === 0 && c.c === 1)?.func?.[2], '=#REF!*2')
  assert.equal(s2.calcChain?.find((c) => c.r === 0 && c.c === 1)?.func?.[1], '#REF!')

  // Transitive dependent Sheet2!C1 (=B1+10) must propagate #REF! immediately!
  assert.equal(s2.data?.[0]?.[2]?.f, '=B1+10')
  assert.equal(s2.data?.[0]?.[2]?.v, '#REF!')
  assert.equal(s2.data?.[0]?.[2]?.m, '#REF!')

  // Sheet2 local formula A3 (=A1+A2) STILL untouched!
  assert.equal(s2.data?.[2]?.[0]?.f, '=A1+A2')
  assert.equal(s2.data?.[2]?.[0]?.v, 150)
}

function testMultiSheetColumnInsertAndDelete(): void {
  const sheets: Sheet[] = [
    {
      id: 's1',
      name: "O'Brien",
      order: 0,
      celldata: [
        { r: 0, c: 0, v: numCell(5) },
        { r: 0, c: 1, v: numCell(7) },
        { r: 0, c: 2, v: numCell(12, '=SUM(A1:B1)') },
        { r: 1, c: 0, v: numCell(100, '=表2!A1') },
      ],
      calcChain: [
        { r: 0, c: 2, id: 's1', func: [true, 12, '=SUM(A1:B1)'] },
        { r: 1, c: 0, id: 's1', func: [true, 100, '=表2!A1'] },
      ],
    },
    {
      id: 's2',
      name: '表2',
      order: 1,
      celldata: [
        { r: 0, c: 0, v: numCell(100) },
        { r: 0, c: 1, v: numCell(200) },
        { r: 0, c: 2, v: numCell(300, '=A1+B1') },
        { r: 1, c: 0, v: numCell(15, "='O''Brien'!A1*3") },
      ],
      calcChain: [
        { r: 0, c: 2, id: 's2', func: [true, 300, '=A1+B1'] },
        { r: 1, c: 0, id: 's2', func: [true, 15, "='O''Brien'!A1*3"] },
      ],
    },
  ]

  const ctx = createWorkbookContext(sheets)
  const s1 = ctx.luckysheetfile[0]
  const s2 = ctx.luckysheetfile[1]

  // Insert 1 column at index 0 (lefttop) on O'Brien.
  insertRowCol(ctx, { type: 'column', index: 0, count: 1, direction: 'lefttop', id: 's1' })
  assert.equal(s1.data?.[0]?.[3]?.f, '=SUM(B1:C1)')
  assert.equal(s1.data?.[0]?.[3]?.v, 12)
  assert.equal(s1.data?.[1]?.[1]?.f, '=表2!A1')
  assert.equal(s2.data?.[0]?.[2]?.f, '=A1+B1')
  assert.equal(s2.data?.[1]?.[0]?.f, "='O''Brien'!B1*3")
  assert.equal(s2.data?.[1]?.[0]?.v, 15)

  // Delete column 1 on O'Brien (where 5 moved) -> 'O''Brien'!B1 becomes #REF!.
  deleteRowCol(ctx, { type: 'column', start: 1, end: 1, id: 's1' })
  assert.equal(s2.data?.[1]?.[0]?.f, '=#REF!*3')
  assert.equal(s2.data?.[1]?.[0]?.v, '#REF!')
  assert.equal(s2.data?.[0]?.[2]?.f, '=A1+B1')
  assert.equal(s2.data?.[0]?.[2]?.v, 300)
}

function testAutoFilterSync(): void {
  const sheets: Sheet[] = [
    {
      id: 's1',
      name: 'Sheet1',
      order: 0,
      celldata: [
        { r: 0, c: 0, v: numCell(1) },
        { r: 1, c: 0, v: numCell(2) },
        { r: 2, c: 0, v: numCell(3) },
        { r: 3, c: 0, v: numCell(4) },
      ],
      filter_select: { row: [0, 3], column: [0, 2] },
    },
  ]

  const ctx = createWorkbookContext(sheets)
  ctx.luckysheet_filter_save = { row: [0, 3], column: [0, 2] }

  deleteRowCol(ctx, { type: 'row', start: 1, end: 1, id: 's1' })
  assert.deepEqual(ctx.luckysheetfile[0].filter_select, { row: [0, 2], column: [0, 2] })
  assert.deepEqual(ctx.luckysheet_filter_save, { row: [0, 2], column: [0, 2] })

  insertRowCol(ctx, { type: 'row', index: 1, count: 2, direction: 'lefttop', id: 's1' })
  assert.deepEqual(ctx.luckysheetfile[0].filter_select, { row: [0, 4], column: [0, 2] })
  assert.deepEqual(ctx.luckysheet_filter_save, { row: [0, 4], column: [0, 2] })
}

function testLargeSheetInsertAndNoUnnecessaryRecalc(): void {
  const rows20k = 20000
  const largeGrid: CellMatrix = Array.from({ length: rows20k }, () => [null, null])
  largeGrid[0][0] = numCell(1)
  largeGrid[rows20k - 1][0] = numCell(2)

  const unrelatedGrid: CellMatrix = Array.from({ length: 10 }, () => [null, null])
  unrelatedGrid[0][0] = numCell(1)
  // Intentionally stale cached value 999: must NOT be recalculated when editing LargeSheet!
  unrelatedGrid[0][1] = numCell(999, '=1+1')

  const ctx = defaultContext({} as Parameters<typeof defaultContext>[0])
  ctx.luckysheetfile = [
    {
      id: 'large',
      name: 'LargeSheet',
      order: 0,
      row: rows20k,
      column: 2,
      data: largeGrid,
      calcChain: [],
    },
    {
      id: 'other',
      name: 'OtherSheet',
      order: 1,
      row: 10,
      column: 2,
      data: unrelatedGrid,
      calcChain: [{ r: 0, c: 1, id: 'other', func: [true, 999, '=1+1'] }],
    },
  ]
  ctx.currentSheetId = 'large'
  ctx.groupValuesRefreshData = []

  // Inserting 5 rows into a 20,000-row sheet must succeed without throwing maxExceeded.
  insertRowCol(ctx, { type: 'row', index: 10, count: 5, direction: 'lefttop', id: 'large' })
  assert.equal(ctx.luckysheetfile[0].data?.length, 20005)
  assert.equal(ctx.luckysheetfile[0].row, 20005)

  // Unrelated sheet formula must NOT have been recalculated (cached 999 preserved).
  assert.equal(ctx.luckysheetfile[1].data?.[0]?.[1]?.v, 999)

  // Exceeding 1,048,576 rows or 16,384 columns must still throw maxExceeded.
  assert.throws(
    () => insertRowCol(ctx, { type: 'row', index: 0, count: 1048576, direction: 'lefttop', id: 'large' }),
    /maxExceeded/,
  )
  assert.throws(
    () => insertRowCol(ctx, { type: 'column', index: 0, count: 16384, direction: 'lefttop', id: 'large' }),
    /maxExceeded/,
  )
}

function testBothBundlesPatched(): void {
  for (const distFile of ['index.esm.js', 'index.js']) {
    const filePath = path.join(root, 'node_modules', '@fortune-sheet', 'core', 'dist', distFile)
    const content = readFileSync(filePath, 'utf8')
    assert.ok(content.includes('function unquoteSheetNameForFormula(rawName)'), `${distFile} missing unquoteSheetNameForFormula`)
    assert.ok(content.includes('function recalcAffectedFormulasAfterRowCol(ctx, affectedFormulas)'), `${distFile} missing recalcAffectedFormulasAfterRowCol`)
    assert.ok(content.includes('var MAX_INSERT_ROWS = 1048576;'), `${distFile} missing MAX_INSERT_ROWS`)
    assert.ok(content.includes('var MAX_INSERT_COLS = 16384;'), `${distFile} missing MAX_INSERT_COLS`)
    assert.ok(content.includes('ctx.luckysheet_filter_save = newFilterObj.filter_select;'), `${distFile} missing luckysheet_filter_save sync`)
    assert.ok(!content.includes('new Function('), `${distFile} must not contain new Function(`)
    assert.ok(content.includes('function cloneTemplateRow(templateRow)'), `${distFile} missing cloneTemplateRow`)
  }
}

function testBulkRowInsertBranchesAndBorderShift(): void {
  const sheets: Sheet[] = [
    {
      id: 's1',
      name: 'Sheet1',
      order: 0,
      row: 10,
      column: 4,
      celldata: [
        { r: 0, c: 0, v: numCell(10) },
        { r: 2, c: 0, v: numCell(20) },
        { r: 4, c: 0, v: numCell(30, '=A1+A3') },
      ],
      calcChain: [{ r: 4, c: 0, id: 's1', func: [true, 30, '=A1+A3'] }],
      config: {
        borderInfo: [
          {
            rangeType: 'cell',
            value: {
              row_index: 2,
              col_index: 0,
              t: { style: 1, color: '#000000' },
            },
          },
        ],
      },
    },
  ]
  const ctx = createWorkbookContext(sheets, 10, 4)
  const s1 = ctx.luckysheetfile[0]
  ctx.config = s1.config ?? {}

  // Branch 1: lefttop at index 0 (5 rows)
  insertRowCol(ctx, { type: 'row', index: 0, count: 5, direction: 'lefttop', id: 's1' })
  assert.equal(s1.data?.length, 15)
  assert.equal(s1.data?.[5]?.[0]?.v, 10)
  assert.equal(s1.data?.[7]?.[0]?.v, 20)
  assert.equal(s1.data?.[9]?.[0]?.f, '=A6+A8')
  assert.equal(s1.data?.[9]?.[0]?.v, 30)
  const borderAfterTop = (s1.config?.borderInfo ?? []).filter((b: any) => b.rangeType === 'cell')
  assert.equal(borderAfterTop[0].value.row_index, 7, 'cell border shifted down by 5 after lefttop index=0')

  // Branch 2: middle lefttop at index 7 (where cell border sits -> copies border into 3 inserted rows)
  insertRowCol(ctx, { type: 'row', index: 7, count: 3, direction: 'lefttop', id: 's1' })
  assert.equal(s1.data?.length, 18)
  assert.equal(s1.data?.[10]?.[0]?.v, 20)
  assert.equal(s1.data?.[12]?.[0]?.f, '=A6+A11')
  assert.equal(s1.data?.[12]?.[0]?.v, 30)
  const borderRowsAfterMid = (s1.config?.borderInfo ?? [])
    .filter((b: any) => b.rangeType === 'cell')
    .map((b: any) => b.value.row_index)
    .sort((a: number, b: number) => a - b)
  assert.deepEqual(borderRowsAfterMid, [7, 8, 9, 10], 'middle lefttop duplicates cell border across inserted rows and shifts original')

  // Branch 3: rightbottom at last row (append 500 rows)
  insertRowCol(ctx, { type: 'row', index: 17, count: 500, direction: 'rightbottom', id: 's1' })
  assert.equal(s1.data?.length, 518)
  assert.equal(s1.data?.[12]?.[0]?.f, '=A6+A11')
  assert.equal(s1.data?.[12]?.[0]?.v, 30)
  assert.notEqual(s1.data?.[18], s1.data?.[19], 'appended rows must not share array reference')
}

testDirectFunctionStrChangeScoping()
testMultiSheetRowInsertAndDelete()
testMultiSheetColumnInsertAndDelete()
testAutoFilterSync()
testLargeSheetInsertAndNoUnnecessaryRecalc()
testBulkRowInsertBranchesAndBorderShift()
testBothBundlesPatched()

console.log('test-excel-rowcol-formula-scope passed')
