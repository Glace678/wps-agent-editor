import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { FormulaCache, execfunction, type Cell, type Sheet } from '@fortune-sheet/core'
import { sheetsToXlsxBuffer, xlsxBufferToSheets } from '../src/lightweight-office/utils/xlsx-convert'

const require = createRequire(import.meta.url)
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

interface FormulaParserInstance {
  parse(expression: string): { error: string | null; result: unknown }
  on(event: string, listener: (...args: unknown[]) => void): void
  setVariable(name: string, value: unknown): FormulaParserInstance
  setFunction(name: string, fn: (params: unknown[]) => unknown): FormulaParserInstance
}

type ParserCtor = new () => FormulaParserInstance

function runParserSuite(label: string, Parser: ParserCtor): void {
  const parser = new Parser()
  parser.on('callCellValue', (coord, _opts, done) => {
    const cellCoord = coord as { label?: string }
    const cb = done as (value: unknown) => void
    if (cellCoord.label === 'A1') cb('#DIV/0!')
    else if (cellCoord.label === 'A2') cb('#N/A')
    else if (cellCoord.label === 'A3') cb('hello')
    else if (cellCoord.label === 'A4') cb('#NOTANERROR')
    else cb(undefined)
  })

  // Division by zero must produce #DIV/0! across positive, negative, and 0/0 numerators.
  assert.deepEqual(parser.parse('1/0'), { error: '#DIV/0!', result: null }, `${label}: 1/0`)
  assert.deepEqual(parser.parse('-1/0'), { error: '#DIV/0!', result: null }, `${label}: -1/0`)
  assert.deepEqual(parser.parse('(-1)/0'), { error: '#DIV/0!', result: null }, `${label}: (-1)/0`)
  assert.deepEqual(parser.parse('0/0'), { error: '#DIV/0!', result: null }, `${label}: 0/0`)
  assert.deepEqual(parser.parse('1/-0'), { error: '#DIV/0!', result: null }, `${label}: 1/-0`)

  // IFERROR / ISERROR / ISERR / ISNA must intercept division-by-zero and propagated errors.
  assert.deepEqual(parser.parse('IFERROR(1/0, 99)'), { error: null, result: 99 }, `${label}: IFERROR(1/0, 99)`)
  assert.deepEqual(parser.parse('IFERROR(-1/0, 99)'), { error: null, result: 99 }, `${label}: IFERROR(-1/0, 99)`)
  assert.deepEqual(parser.parse('IFERROR(0/0, 99)'), { error: null, result: 99 }, `${label}: IFERROR(0/0, 99)`)
  assert.deepEqual(parser.parse('ISERROR(1/0)'), { error: null, result: true }, `${label}: ISERROR(1/0)`)
  assert.deepEqual(parser.parse('ISERR(1/0)'), { error: null, result: true }, `${label}: ISERR(1/0)`)
  assert.deepEqual(parser.parse('ISNA(1/0)'), { error: null, result: false }, `${label}: ISNA(1/0)`)
  assert.deepEqual(parser.parse('ISNA(NA())'), { error: null, result: true }, `${label}: ISNA(NA())`)

  // Upstream Excel errors must propagate unchanged across all binary arithmetic, concatenation, and comparison operators.
  for (const expr of [
    'NA()+1',
    '1+NA()',
    'NA()-1',
    '1-NA()',
    'NA()*2',
    '2*NA()',
    'NA()/2',
    '2/NA()',
    'NA()^2',
    '2^NA()',
    'NA()&"x"',
    '"x"&NA()',
    'NA()=1',
    '1=NA()',
    'NA()<>1',
    'NA()>1',
    'NA()>=1',
    'NA()<1',
    'NA()<=1',
    '-NA()',
    '+NA()',
  ]) {
    assert.deepEqual(parser.parse(expr), { error: '#N/A', result: null }, `${label}: ${expr}`)
  }

  assert.deepEqual(parser.parse('IFERROR(NA()+1, 42)'), { error: null, result: 42 }, `${label}: IFERROR(NA()+1, 42)`)
  assert.deepEqual(parser.parse('ISNA(NA()+1)'), { error: null, result: true }, `${label}: ISNA(NA()+1)`)
  assert.deepEqual(parser.parse('ISERROR(NA()=1)'), { error: null, result: true }, `${label}: ISERROR(NA()=1)`)

  // Cell references containing Excel error tokens must also propagate and be caught by IFERROR/ISERROR/ISNA.
  assert.deepEqual(parser.parse('IFERROR(A1, 99)'), { error: null, result: 99 }, `${label}: IFERROR(A1, 99)`)
  assert.deepEqual(parser.parse('ISERROR(A1)'), { error: null, result: true }, `${label}: ISERROR(A1)`)
  assert.deepEqual(parser.parse('ISNA(A2)'), { error: null, result: true }, `${label}: ISNA(A2)`)
  assert.deepEqual(parser.parse('A2+1'), { error: '#N/A', result: null }, `${label}: A2+1`)
  assert.deepEqual(parser.parse('A2&"x"'), { error: '#N/A', result: null }, `${label}: A2&"x"`)
  assert.deepEqual(parser.parse('A2=1'), { error: '#N/A', result: null }, `${label}: A2=1`)
  assert.deepEqual(parser.parse('-A2'), { error: '#N/A', result: null }, `${label}: -A2`)

  // Normal numeric, string, boolean operations and non-error string literals must remain unchanged.
  assert.deepEqual(parser.parse('10/2'), { error: null, result: 5 }, `${label}: 10/2`)
  assert.deepEqual(parser.parse('-10/2'), { error: null, result: -5 }, `${label}: -10/2`)
  assert.deepEqual(parser.parse('2+3'), { error: null, result: 5 }, `${label}: 2+3`)
  assert.deepEqual(parser.parse('2*3'), { error: null, result: 6 }, `${label}: 2*3`)
  assert.deepEqual(parser.parse('"hello"&"x"'), { error: null, result: 'hellox' }, `${label}: string concat`)
  assert.deepEqual(parser.parse('"#NOTANERROR"&"x"'), { error: null, result: '#NOTANERRORx' }, `${label}: non-error hash string`)
  assert.deepEqual(parser.parse('"DIV/0"&"x"'), { error: null, result: 'DIV/0x' }, `${label}: DIV/0 string literal`)
  assert.deepEqual(parser.parse('IFERROR("DIV/0", 99)'), { error: null, result: 'DIV/0' }, `${label}: IFERROR("DIV/0", 99)`)
  assert.deepEqual(parser.parse('ISERROR("#NOTANERROR")'), { error: null, result: false }, `${label}: ISERROR("#NOTANERROR")`)
  assert.deepEqual(parser.parse('A3&"!"'), { error: null, result: 'hello!' }, `${label}: A3&"!"`)
  assert.deepEqual(parser.parse('A4&"!"'), { error: null, result: '#NOTANERROR!' }, `${label}: A4&"!"`)
  assert.deepEqual(parser.parse('1=1'), { error: null, result: true }, `${label}: 1=1`)
  assert.deepEqual(parser.parse('1<>2'), { error: null, result: true }, `${label}: 1<>2`)
  assert.deepEqual(parser.parse('1<2'), { error: null, result: true }, `${label}: 1<2`)

  // Bare boolean and null literals (case-insensitive) must tokenize as VARIABLE, not RELATIVE_CELL.
  assert.deepEqual(parser.parse('TRUE'), { error: null, result: true }, `${label}: TRUE`)
  assert.deepEqual(parser.parse('FALSE'), { error: null, result: false }, `${label}: FALSE`)
  assert.deepEqual(parser.parse('true'), { error: null, result: true }, `${label}: true`)
  assert.deepEqual(parser.parse('False'), { error: null, result: false }, `${label}: False`)
  assert.deepEqual(parser.parse('NULL'), { error: null, result: null }, `${label}: NULL`)
  assert.deepEqual(parser.parse('null'), { error: null, result: null }, `${label}: null`)
  assert.deepEqual(parser.parse('TRUE()'), { error: null, result: true }, `${label}: TRUE()`)
  assert.deepEqual(parser.parse('FALSE()'), { error: null, result: false }, `${label}: FALSE()`)
  assert.deepEqual(parser.parse('IF(TRUE, 1, 2)'), { error: null, result: 1 }, `${label}: IF(TRUE, 1, 2)`)
  assert.deepEqual(parser.parse('IF(FALSE, 1, 2)'), { error: null, result: 2 }, `${label}: IF(FALSE, 1, 2)`)
  assert.deepEqual(parser.parse('IF(false, 1, 2)'), { error: null, result: 2 }, `${label}: IF(false, 1, 2)`)
  assert.deepEqual(parser.parse('IFS(1=2, "no", TRUE, "yes")'), { error: null, result: 'yes' }, `${label}: IFS with TRUE`)
  assert.deepEqual(parser.parse('AND(TRUE, true)'), { error: null, result: true }, `${label}: AND(TRUE, true)`)
  assert.deepEqual(parser.parse('OR(FALSE, true)'), { error: null, result: true }, `${label}: OR(FALSE, true)`)
  assert.deepEqual(parser.parse('NOT(false)'), { error: null, result: true }, `${label}: NOT(false)`)

  // Verify boolean literal arguments pass as JS booleans to custom functions such as TEXTJOIN.
  parser.setFunction('TEXTJOIN', (params) => {
    const [delimiter, ignoreEmpty, ...rest] = params
    assert.equal(typeof ignoreEmpty, 'boolean', `${label}: TEXTJOIN ignoreEmpty is boolean`)
    const items = rest.map((item) => String(item ?? ''))
    return (ignoreEmpty ? items.filter((item) => item !== '') : items).join(String(delimiter ?? ''))
  })
  assert.deepEqual(parser.parse('TEXTJOIN(", ", TRUE, "a", "", "c")'), { error: null, result: 'a, c' }, `${label}: TEXTJOIN with TRUE`)
  assert.deepEqual(parser.parse('TEXTJOIN(", ", FALSE, "a", "", "c")'), { error: null, result: 'a, , c' }, `${label}: TEXTJOIN with FALSE`)

  // Sheet-prefixed / absolute non-cells and unknown identifiers must still return #NAME?.
  assert.deepEqual(parser.parse('FOOBAR'), { error: '#NAME?', result: null }, `${label}: FOOBAR`)
  assert.deepEqual(parser.parse('Sheet1!TRUE'), { error: '#NAME?', result: null }, `${label}: Sheet1!TRUE`)
  assert.deepEqual(parser.parse('$TRUE'), { error: '#NAME?', result: null }, `${label}: $TRUE`)

  // Registered custom variables must resolve via _callCellValue defensive guard without #NAME?.
  parser.setVariable('CUSTOMVAR', 42)
  assert.deepEqual(parser.parse('CUSTOMVAR'), { error: null, result: 42 }, `${label}: CUSTOMVAR`)
  assert.deepEqual(parser.parse('Sheet1!CUSTOMVAR'), { error: '#NAME?', result: null }, `${label}: Sheet1!CUSTOMVAR`)

  // Whole-column and whole-row range references must continue tokenizing as ranges.
  const rangeCalls: Array<{ start: unknown; end: unknown }> = []
  parser.on('callRangeValue', (start, end, _opts, done) => {
    rangeCalls.push({ start, end })
    const cb = done as (value: unknown) => void
    cb([[10], [20]])
  })
  assert.deepEqual(parser.parse('SUM(A:A)'), { error: null, result: 30 }, `${label}: SUM(A:A)`)
  assert.deepEqual(parser.parse('SUM(1:2)'), { error: null, result: 30 }, `${label}: SUM(1:2)`)
  assert.deepEqual(parser.parse('SUM(Sheet1!A:B)'), { error: null, result: 30 }, `${label}: SUM(Sheet1!A:B)`)
  assert.equal(rangeCalls.length, 3, `${label}: range calls recorded`)
}

const EXCEL_ERROR_TOKENS = new Set([
  '#DIV/0!',
  '#N/A',
  '#VALUE!',
  '#REF!',
  '#NAME?',
  '#NUM!',
  '#NULL!',
  '#ERROR!',
])

async function runCoreAndRoundtripSuite(): Promise<void> {
  const formulas: Array<{ formula: string; expected: string | number | boolean }> = [
    { formula: '=1/0', expected: '#DIV/0!' },
    { formula: '=-1/0', expected: '#DIV/0!' },
    { formula: '=0/0', expected: '#DIV/0!' },
    { formula: '=IFERROR(1/0, 99)', expected: 99 },
    { formula: '=ISERROR(1/0)', expected: true },
    { formula: '=NA()+1', expected: '#N/A' },
    { formula: '=NA()*2', expected: '#N/A' },
    { formula: '=NA()&"x"', expected: '#N/A' },
    { formula: '=NA()=1', expected: '#N/A' },
  ]

  const flowdata: Array<Array<Cell | null>> = formulas.map(() => [null])
  const ctx = {
    currentSheetId: 'sheet-errors',
    luckysheetfile: [
      {
        id: 'sheet-errors',
        name: 'Errors',
        data: flowdata,
      },
    ],
    formulaCache: new FormulaCache(),
  }

  const celldata: Array<{ r: number; c: number; v: Cell }> = []

  for (let row = 0; row < formulas.length; row += 1) {
    const { formula, expected } = formulas[row]
    const [ok, evaluated] = execfunction(ctx as never, formula, row, 0, 'sheet-errors', undefined, false, true)
    assert.equal(ok, true, `execfunction ok for ${formula}`)
    assert.equal(evaluated, expected, `execfunction result for ${formula}`)

    const isError = typeof evaluated === 'string' && EXCEL_ERROR_TOKENS.has(evaluated)
    const cell: Cell = {
      f: formula,
      v: evaluated as string | number | boolean,
      m: String(evaluated),
      ct: isError
        ? { fa: 'General', t: 'e' }
        : typeof evaluated === 'boolean'
          ? { fa: 'General', t: 'b' }
          : typeof evaluated === 'number'
            ? { fa: 'General', t: 'n' }
            : { fa: 'General', t: 'g' },
    }
    flowdata[row][0] = cell
    celldata.push({ r: row, c: 0, v: cell })
  }

  const sheets: Sheet[] = [
    {
      id: 'sheet-errors',
      name: 'Errors',
      order: 0,
      status: 1,
      row: 20,
      column: 5,
      celldata,
    },
  ]

  // Save to .xlsx and reopen via xlsxBufferToSheets to verify persistence.
  const buffer = await sheetsToXlsxBuffer(sheets)
  const reopened = await xlsxBufferToSheets(buffer)
  assert.equal(reopened.length, 1)
  const reopenedSheet = reopened[0]

  for (let row = 0; row < formulas.length; row += 1) {
    const { formula, expected } = formulas[row]
    const cell = reopenedSheet.celldata?.find((item) => item.r === row && item.c === 0)?.v
    assert.ok(cell, `reopened cell missing at row ${row} (${formula})`)
    assert.equal(cell.f, formula, `reopened formula mismatch at row ${row}`)
    assert.equal(cell.v, expected, `reopened cached value mismatch for ${formula}`)
    if (typeof expected === 'string' && EXCEL_ERROR_TOKENS.has(expected)) {
      assert.equal(cell.m, expected, `reopened display text mismatch for ${formula}`)
    }
  }
}

async function runBooleanLiteralCoreSuite(): Promise<void> {
  const data: Array<Array<Cell | null>> = [
    [{ v: 'k1', m: 'k1' }, { v: 10, m: '10' }, { v: 'a', m: 'a' }],
    [{ v: 'k2', m: 'k2' }, { v: 20, m: '20' }, { v: '', m: '' }],
    [{ v: 'k3', m: 'k3' }, { v: 30, m: '30' }, { v: 'c', m: 'c' }],
  ]
  const ctx = {
    currentSheetId: 'sheet-bools',
    luckysheetfile: [
      {
        id: 'sheet-bools',
        name: 'Sheet1',
        data,
      },
    ],
    formulaCache: new FormulaCache(),
  }

  const cases: Array<{ formula: string; expected: string | number | boolean }> = [
    { formula: '=TRUE', expected: true },
    { formula: '=FALSE', expected: false },
    { formula: '=true', expected: true },
    { formula: '=False', expected: false },
    { formula: '=TRUE()', expected: true },
    { formula: '=FALSE()', expected: false },
    { formula: '=VLOOKUP("k2", A1:B3, 2, FALSE)', expected: 20 },
    { formula: '=VLOOKUP("k2", A1:B3, 2, false)', expected: 20 },
    { formula: '=HLOOKUP(10, B1:C3, 2, FALSE)', expected: 20 },
    { formula: '=IFNA(VLOOKUP("missing", A1:B3, 2, FALSE), "fallback")', expected: 'fallback' },
    { formula: '=IFS(1=2, "no", TRUE, "yes")', expected: 'yes' },
    { formula: '=IF(TRUE, "yes", "no")', expected: 'yes' },
    { formula: '=IF(false, "yes", "no")', expected: 'no' },
    { formula: '=AND(TRUE, true)', expected: true },
    { formula: '=OR(FALSE, true)', expected: true },
    { formula: '=SUM(B:B)', expected: 60 },
    { formula: '=SUM(1:2)', expected: 30 },
    { formula: '=SUM(Sheet1!B:B)', expected: 60 },
    { formula: '=FOOBAR', expected: '#NAME?' },
    { formula: '=Sheet1!TRUE', expected: '#NAME?' },
  ]

  for (let i = 0; i < cases.length; i += 1) {
    const { formula, expected } = cases[i]
    const [ok, evaluated] = execfunction(ctx as never, formula, 10 + i, 0, 'sheet-bools', undefined, false, true)
    assert.equal(ok, true, `execfunction ok for ${formula}`)
    assert.equal(evaluated, expected, `execfunction result for ${formula}`)
  }
}

function runAggregationErrorPropagationParserSuite(label: string, Parser: ParserCtor): void {
  const parser = new Parser()
  // C2:C5 = ["Fruit", "Fruit", "Veg", "Fruit"]
  // D2:D6 = [100, #N/A, 300, #DIV/0!, 500]
  const grid: Array<Array<unknown>> = [
    [null, null, 'Category', 'Amount'],
    [null, null, 'Fruit', 100],
    [null, null, 'Fruit', '#N/A'],
    [null, null, 'Veg', 300],
    [null, null, 'Fruit', '#DIV/0!'],
    [null, null, 'Veg', 500],
  ]

  parser.on('callCellValue', (coord, _opts, done) => {
    const cellCoord = coord as { row: { index: number }; column: { index: number } }
    const cb = done as (value: unknown) => void
    cb(grid[cellCoord.row.index]?.[cellCoord.column.index])
  })

  parser.on('callRangeValue', (startCell, endCell, _opts, done) => {
    const s = startCell as { row: { index: number }; column: { index: number } }
    const e = endCell as { row: { index: number }; column: { index: number } }
    const cb = done as (value: unknown[][]) => void
    const fragment: unknown[][] = []
    for (let r = s.row.index; r <= e.row.index; r += 1) {
      const row: unknown[] = []
      for (let c = s.column.index; c <= e.column.index; c += 1) {
        row.push(grid[r]?.[c])
      }
      fragment.push(row)
    }
    cb(fragment)
  })

  for (const expr of [
    'SUM(D2:D4)',
    'SUM(D2,D3,D4)',
    'AVERAGE(D2:D4)',
    'MIN(D2:D4)',
    'MAX(D2:D4)',
    'MEDIAN(D2:D4)',
    'STDEV(D2:D4)',
    'STDEVS(D2:D4)',
    'STDEVP(D2:D4)',
    'VAR(D2:D4)',
    'VARS(D2:D4)',
    'VARP(D2:D4)',
    'SUBTOTAL(9,D2:D4)',
    'SUMIF(C2:C5,"Fruit",D2:D5)',
    'SUMIF(C2:C5,NA(),D2:D5)',
    'SUM(1,NA())',
    'AGGREGATE(9,4,D2:D4)',
  ]) {
    assert.deepEqual(parser.parse(expr), { error: '#N/A', result: null }, `${label}: ${expr}`)
  }

  assert.deepEqual(parser.parse('SUM(D4:D6)'), { error: '#DIV/0!', result: null }, `${label}: SUM(D4:D6)`)
  assert.deepEqual(parser.parse('ISERROR(SUM(D2:D4))'), { error: null, result: true }, `${label}: ISERROR(SUM(D2:D4))`)
  assert.deepEqual(parser.parse('ISNA(SUM(D2:D4))'), { error: null, result: true }, `${label}: ISNA(SUM(D2:D4))`)
  assert.deepEqual(parser.parse('IFERROR(SUM(D2:D4), -1)'), { error: null, result: -1 }, `${label}: IFERROR(SUM(D2:D4), -1)`)
  assert.deepEqual(parser.parse('IFNA(SUM(D2:D4), -2)'), { error: null, result: -2 }, `${label}: IFNA(SUM(D2:D4), -2)`)
  assert.deepEqual(parser.parse('SUM(100,300)'), { error: null, result: 400 }, `${label}: SUM(100,300)`)
  assert.deepEqual(parser.parse('SUMIF(C2:C5,"Veg",D2:D5)'), { error: null, result: 300 }, `${label}: SUMIF unmatched error row ignored`)
  assert.deepEqual(parser.parse('COUNTIF(D2:D6,"#N/A")'), { error: null, result: 1 }, `${label}: COUNTIF #N/A`)
  assert.deepEqual(parser.parse('COUNTIF(D2:D6,"#DIV/0!")'), { error: null, result: 1 }, `${label}: COUNTIF #DIV/0!`)
  assert.deepEqual(parser.parse('AGGREGATE(9,6,D2:D4)'), { error: null, result: 400 }, `${label}: AGGREGATE ignore errors`)
}

async function runAggregationErrorPropagationCoreSuite(): Promise<void> {
  const makeCell = (v: string | number | null): Cell | null => {
    if (v === null) {
      return null
    }
    const isErr = typeof v === 'string' && EXCEL_ERROR_TOKENS.has(v)
    return {
      v,
      m: String(v),
      ct: isErr
        ? { fa: 'General', t: 'e' }
        : typeof v === 'number'
          ? { fa: 'General', t: 'n' }
          : { fa: 'General', t: 'g' },
    }
  }

  // Row 1 (index 0): headers; Row 2..6 (indices 1..5): C2:C6, D2:D6
  const data: Array<Array<Cell | null>> = [
    [null, null, makeCell('Category'), makeCell('Amount')],
    [null, null, makeCell('Fruit'), makeCell(100)],
    [null, null, makeCell('Fruit'), makeCell('#N/A')],
    [null, null, makeCell('Veg'), makeCell(300)],
    [null, null, makeCell('Fruit'), makeCell('#DIV/0!')],
    [null, null, makeCell('Veg'), makeCell(500)],
  ]

  const ctx = {
    currentSheetId: 'sheet-agg-errors',
    luckysheetfile: [
      {
        id: 'sheet-agg-errors',
        name: 'AggErrors',
        data,
      },
    ],
    formulaCache: new FormulaCache(),
  }

  const cases: Array<{ formula: string; expected: string | number | boolean }> = [
    { formula: '=SUM(D2:D4)', expected: '#N/A' },
    { formula: '=SUM(D2,D3,D4)', expected: '#N/A' },
    { formula: '=AVERAGE(D2:D4)', expected: '#N/A' },
    { formula: '=MIN(D2:D4)', expected: '#N/A' },
    { formula: '=MAX(D2:D4)', expected: '#N/A' },
    { formula: '=MEDIAN(D2:D4)', expected: '#N/A' },
    { formula: '=STDEV(D2:D4)', expected: '#N/A' },
    { formula: '=STDEVS(D2:D4)', expected: '#N/A' },
    { formula: '=STDEVP(D2:D4)', expected: '#N/A' },
    { formula: '=SUBTOTAL(9,D2:D4)', expected: '#N/A' },
    { formula: '=SUMIF(C2:C5,"Fruit",D2:D5)', expected: '#N/A' },
    { formula: '=SUM(D4:D6)', expected: '#DIV/0!' },
    { formula: '=ISERROR(SUM(D2:D4))', expected: true },
    { formula: '=ISNA(SUM(D2:D4))', expected: true },
    { formula: '=IFERROR(SUM(D2:D4), -1)', expected: -1 },
    { formula: '=IFNA(SUM(D2:D4), -2)', expected: -2 },
    { formula: '=SUM(1,NA())', expected: '#N/A' },
    { formula: '=SUM(100,300)', expected: 400 },
    { formula: '=SUMIF(C2:C5,"Veg",D2:D5)', expected: 300 },
    { formula: '=SUMIF(C2:C5,NA(),D2:D5)', expected: '#N/A' },
    { formula: '=COUNTIF(D2:D6,"#N/A")', expected: 1 },
    { formula: '=COUNTIF(D2:D6,"#DIV/0!")', expected: 1 },
    { formula: '=AGGREGATE(9,4,D2:D4)', expected: '#N/A' },
    { formula: '=AGGREGATE(9,6,D2:D4)', expected: 400 },
  ]

  for (let i = 0; i < cases.length; i += 1) {
    const { formula, expected } = cases[i]
    const [ok, evaluated] = execfunction(ctx as never, formula, 12 + i, 0, 'sheet-agg-errors', undefined, false, true)
    assert.equal(ok, true, `core execfunction ok for ${formula}`)
    assert.equal(evaluated, expected, `core execfunction result for ${formula}`)
  }
}

async function main(): Promise<void> {
  const cjsMod = require('@fortune-sheet/formula-parser') as { Parser: ParserCtor }
  const esmEntry = pathToFileURL(
    path.join(repoRoot, 'node_modules', '@fortune-sheet', 'formula-parser', 'es', 'index.js'),
  ).href
  const esmMod = (await import(esmEntry)) as { Parser: ParserCtor }

  runParserSuite('cjs', cjsMod.Parser)
  runParserSuite('esm', esmMod.Parser)
  runAggregationErrorPropagationParserSuite('cjs', cjsMod.Parser)
  runAggregationErrorPropagationParserSuite('esm', esmMod.Parser)
  await runCoreAndRoundtripSuite()
  await runBooleanLiteralCoreSuite()
  await runAggregationErrorPropagationCoreSuite()
  console.log('excel formula error regression tests passed')
}

main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
