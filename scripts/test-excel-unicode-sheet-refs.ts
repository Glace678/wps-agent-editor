import assert from 'node:assert/strict'
import {
  FormulaCache,
  execfunction,
  getSheetIdByName,
  getcellrange,
  type Cell,
  type Context,
  type Sheet,
} from '@fortune-sheet/core'
import {
  sheetsToXlsxBuffer,
  xlsxBufferToSheets,
} from '../src/lightweight-office/utils/xlsx-convert'

function makeCell(v: number | string, f?: string): Cell {
  if (typeof v === 'number') {
    return {
      v,
      m: String(v),
      ct: { fa: 'General', t: 'n' },
      ...(f ? { f } : {}),
    }
  }
  return {
    v,
    m: v,
    ct: { fa: 'General', t: 'g' },
    ...(f ? { f } : {}),
  }
}

function buildGridFromCelldata(sheet: Sheet, rows = 20, cols = 10): (Cell | null)[][] {
  const grid: (Cell | null)[][] = Array.from({ length: rows }, () =>
    Array.from({ length: cols }, () => null),
  )
  for (const item of sheet.celldata ?? []) {
    if (item.r >= 0 && item.r < rows && item.c >= 0 && item.c < cols) {
      grid[item.r][item.c] = item.v ?? null
    }
  }
  return grid
}

function createEvalContext(sheets: Sheet[]): Context {
  const luckysheetfile = sheets.map((sheet, idx) => ({
    ...sheet,
    id: sheet.id ?? `sheet-${idx + 1}`,
    data: sheet.data ?? buildGridFromCelldata(sheet),
  }))
  return {
    currentSheetId: luckysheetfile[0].id!,
    luckysheetfile,
    formulaCache: new FormulaCache(),
  } as unknown as Context
}

function evalFormula(ctx: Context, formula: string, sheetId?: string): unknown {
  const [, result] = execfunction(
    ctx,
    formula,
    undefined as unknown as number,
    undefined as unknown as number,
    sheetId ?? ctx.currentSheetId,
  )
  return result
}

async function run(): Promise<void> {
  const sheets: Sheet[] = [
    {
      id: 'sheet-summary',
      name: 'Summary',
      order: 0,
      celldata: [
        { r: 0, c: 0, v: makeCell(0, '=表2!A1') },
        { r: 1, c: 0, v: makeCell(0, '=SUM(表2!A1:A2)') },
        { r: 2, c: 0, v: makeCell(0, "='表2'!A1") },
        { r: 3, c: 0, v: makeCell(0, '=datasheet!A1') },
        { r: 4, c: 0, v: makeCell(0, '=SUM(datasheet!A1:A2)') },
        { r: 5, c: 0, v: makeCell(0, "='My Sheet'!A1") },
        { r: 6, c: 0, v: makeCell(0, "='Q1-2026'!A1") },
        { r: 7, c: 0, v: makeCell(0, "='O''Brien'!A1") },
        { r: 8, c: 0, v: makeCell(0, "='2026'!A1") },
      ],
    },
    {
      id: 'sheet-cjk',
      name: '表2',
      order: 1,
      celldata: [
        { r: 0, c: 0, v: makeCell(42) },
        { r: 1, c: 0, v: makeCell(58) },
      ],
    },
    {
      id: 'sheet-data',
      name: 'DataSheet',
      order: 2,
      celldata: [
        { r: 0, c: 0, v: makeCell(125) },
        { r: 1, c: 0, v: makeCell(75) },
      ],
    },
    {
      id: 'sheet-space',
      name: 'My Sheet',
      order: 3,
      celldata: [{ r: 0, c: 0, v: makeCell(300) }],
    },
    {
      id: 'sheet-hyphen',
      name: 'Q1-2026',
      order: 4,
      celldata: [{ r: 0, c: 0, v: makeCell(400) }],
    },
    {
      id: 'sheet-quote',
      name: "O'Brien",
      order: 5,
      celldata: [{ r: 0, c: 0, v: makeCell(500) }],
    },
    {
      id: 'sheet-digits',
      name: '2026',
      order: 6,
      celldata: [{ r: 0, c: 0, v: makeCell(600) }],
    },
    {
      id: 'sheet-ja',
      name: 'データ1',
      order: 7,
      celldata: [{ r: 0, c: 0, v: makeCell(700) }],
    },
    {
      id: 'sheet-ko',
      name: '시트1',
      order: 8,
      celldata: [{ r: 0, c: 0, v: makeCell(800) }],
    },
    {
      id: 'sheet-sharp-s',
      name: 'ß',
      order: 9,
      celldata: [{ r: 0, c: 0, v: makeCell(900) }],
    },
  ]

  const ctx = createEvalContext(sheets)

  // 1. Unquoted & quoted CJK sheet references
  assert.equal(evalFormula(ctx, '=表2!A1'), 42)
  assert.equal(evalFormula(ctx, '=表2!$A$1'), 42)
  assert.equal(evalFormula(ctx, '=SUM(表2!A1:A2)'), 100)
  assert.equal(evalFormula(ctx, "='表2'!A1"), 42)
  assert.equal(evalFormula(ctx, "=SUM('表2'!A1:A2)"), 100)

  // 2. Other Unicode scripts (Japanese, Korean, German ß whose uppercase expands length)
  assert.equal(evalFormula(ctx, '=データ1!A1'), 700)
  assert.equal(evalFormula(ctx, '=시트1!A1'), 800)
  assert.equal(evalFormula(ctx, '=ß!A1'), 900)

  // 3. Case-insensitive lookup with exact-match preference
  assert.equal(getSheetIdByName(ctx, 'DataSheet'), 'sheet-data')
  assert.equal(getSheetIdByName(ctx, 'datasheet'), 'sheet-data')
  assert.equal(getSheetIdByName(ctx, 'DATASHEET'), 'sheet-data')
  assert.equal(getSheetIdByName(ctx, '表2'), 'sheet-cjk')
  assert.equal(getSheetIdByName(ctx, 'NonExistent'), null)

  assert.equal(evalFormula(ctx, '=DataSheet!A1'), 125)
  assert.equal(evalFormula(ctx, '=datasheet!A1'), 125)
  assert.equal(evalFormula(ctx, '=DATASHEET!A1'), 125)
  assert.equal(evalFormula(ctx, '=SUM(datasheet!A1:A2)'), 200)

  // Exact match takes precedence if both exact and different-case sheets exist
  const exactPrefCtx = createEvalContext([
    { id: 'upper-id', name: 'DataSheet', order: 0, celldata: [{ r: 0, c: 0, v: makeCell(10) }] },
    { id: 'lower-id', name: 'datasheet', order: 1, celldata: [{ r: 0, c: 0, v: makeCell(20) }] },
  ])
  assert.equal(getSheetIdByName(exactPrefCtx, 'datasheet'), 'lower-id')
  assert.equal(getSheetIdByName(exactPrefCtx, 'DataSheet'), 'upper-id')
  assert.equal(getSheetIdByName(exactPrefCtx, 'DATASHEET'), 'upper-id')

  // 4. Quoted sheet names with spaces, operators, leading digits, and escaped single quotes
  assert.equal(evalFormula(ctx, "='My Sheet'!A1"), 300)
  assert.equal(evalFormula(ctx, "='my sheet'!A1"), 300)
  assert.equal(evalFormula(ctx, "='Q1-2026'!A1"), 400)
  assert.equal(evalFormula(ctx, "='O''Brien'!A1"), 500)
  assert.equal(evalFormula(ctx, "='o''brien'!A1"), 500)
  assert.equal(evalFormula(ctx, "='2026'!A1"), 600)

  // 5. Negative edge cases: leading digits, spaces, and operators still require quotes
  assert.equal(evalFormula(ctx, '=2026!A1'), '#ERROR!')
  assert.equal(evalFormula(ctx, '=My Sheet!A1'), '#ERROR!')
  assert.equal(evalFormula(ctx, '=Q1-2026!A1'), '#ERROR!')

  // 6. getcellrange resolves unquoted Unicode and case-insensitive references
  const cjkRange = getcellrange(ctx, '表2!A1:A2')
  assert.ok(cjkRange, 'getcellrange should resolve unquoted CJK range')
  assert.equal(cjkRange.sheetId, 'sheet-cjk')
  assert.deepEqual(cjkRange.row, [0, 1])
  assert.deepEqual(cjkRange.column, [0, 0])

  const ciRange = getcellrange(ctx, 'datasheet!A1:DataSheet!A2')
  assert.ok(ciRange, 'getcellrange should resolve case-insensitive sheet range')
  assert.equal(ciRange.sheetId, 'sheet-data')
  assert.deepEqual(ciRange.row, [0, 1])
  assert.deepEqual(ciRange.column, [0, 0])

  assert.equal(getcellrange(ctx, '2026!A1'), null, 'unquoted leading-digit sheet name must be rejected')
  const quotedDigitRange = getcellrange(ctx, "'2026'!A1")
  assert.ok(quotedDigitRange, 'quoted leading-digit sheet name should resolve')
  assert.equal(quotedDigitRange.sheetId, 'sheet-digits')

  // 7. Save/reopen XLSX roundtrip preserves formulas and evaluates cleanly after reopen
  const xlsxBuf = await sheetsToXlsxBuffer(sheets)
  const reopenedSheets = await xlsxBufferToSheets(xlsxBuf)
  const reopenedSummary = reopenedSheets.find((s) => s.name === 'Summary')
  assert.ok(reopenedSummary, 'Summary sheet should survive XLSX roundtrip')

  const reopenedFormulas = new Map<number, string | undefined>()
  for (const item of reopenedSummary.celldata ?? []) {
    if (item.c === 0) reopenedFormulas.set(item.r, item.v?.f)
  }
  assert.equal(reopenedFormulas.get(0), '=表2!A1')
  assert.equal(reopenedFormulas.get(1), '=SUM(表2!A1:A2)')
  assert.equal(reopenedFormulas.get(2), "='表2'!A1")
  assert.equal(reopenedFormulas.get(3), '=datasheet!A1')
  assert.equal(reopenedFormulas.get(4), '=SUM(datasheet!A1:A2)')
  assert.equal(reopenedFormulas.get(5), "='My Sheet'!A1")
  assert.equal(reopenedFormulas.get(6), "='Q1-2026'!A1")
  assert.equal(reopenedFormulas.get(7), "='O''Brien'!A1")
  assert.equal(reopenedFormulas.get(8), "='2026'!A1")

  const reopenedCtx = createEvalContext(reopenedSheets)
  assert.equal(evalFormula(reopenedCtx, reopenedFormulas.get(0)!), 42)
  assert.equal(evalFormula(reopenedCtx, reopenedFormulas.get(1)!), 100)
  assert.equal(evalFormula(reopenedCtx, reopenedFormulas.get(2)!), 42)
  assert.equal(evalFormula(reopenedCtx, reopenedFormulas.get(3)!), 125)
  assert.equal(evalFormula(reopenedCtx, reopenedFormulas.get(4)!), 200)
  assert.equal(evalFormula(reopenedCtx, reopenedFormulas.get(5)!), 300)
  assert.equal(evalFormula(reopenedCtx, reopenedFormulas.get(6)!), 400)
  assert.equal(evalFormula(reopenedCtx, reopenedFormulas.get(7)!), 500)
  assert.equal(evalFormula(reopenedCtx, reopenedFormulas.get(8)!), 600)
}

run().catch((err) => {
  console.error(err)
  process.exit(1)
})
