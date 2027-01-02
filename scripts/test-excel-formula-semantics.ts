import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { FormulaCache, execfunction, type Cell } from '@fortune-sheet/core'

const require = createRequire(import.meta.url)
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

interface FormulaParserInstance {
  parse(expression: string): { error: string | null; result: unknown }
  on(event: string, listener: (...args: unknown[]) => void): void
}

type ParserCtor = new () => FormulaParserInstance

function runParserSemanticsSuite(label: string, Parser: ParserCtor): void {
  const parser = new Parser()

  const grid: Array<Array<unknown>> = [
    // Row 1 (index 0): headers
    ['Item', 'Qty', 'Price', 'Note'],
    // Row 2 (index 1)
    ['Apple', 10, 1.5, 'a*b'],
    // Row 3 (index 2)
    ['Banana', 20, 2.5, 'a?b'],
    // Row 4 (index 3)
    ['Apricot', 30, 3.5, 'a~b'],
    // Row 5 (index 4)
    ['Grape', 40, 4.5, 'foo.bar (1)+[2]'],
    // Row 6 (index 5)
    ['', 50, 5.5, null],
    // Row 7 (index 6)
    [null, 60, 6.5, undefined],
    // Row 8 (index 7)
    [0, 70, 7.5, 'APPLE'],
  ]

  // Horizontal lookup table in F1:I2 (cols 5..8, rows 0..1)
  const hTable: Array<Array<unknown>> = [
    ['Apple', 'Banana', 'Apricot', 'Grape'],
    [100, 200, 300, 400],
  ]

  function readCell(r: number, c: number): unknown {
    if (c >= 5 && c <= 8 && r >= 0 && r <= 1) {
      return hTable[r][c - 5]
    }
    return grid[r]?.[c]
  }

  parser.on('callCellValue', (coord, _opts, done) => {
    const cellCoord = coord as { row: { index: number }; column: { index: number } }
    const cb = done as (value: unknown) => void
    cb(readCell(cellCoord.row.index, cellCoord.column.index))
  })

  parser.on('callRangeValue', (startCell, endCell, _opts, done) => {
    const s = startCell as { row: { index: number }; column: { index: number } }
    const e = endCell as { row: { index: number }; column: { index: number } }
    const cb = done as (value: unknown[][]) => void
    const fragment: unknown[][] = []
    for (let r = s.row.index; r <= e.row.index; r += 1) {
      const row: unknown[] = []
      for (let c = s.column.index; c <= e.column.index; c += 1) {
        row.push(readCell(r, c))
      }
      fragment.push(row)
    }
    cb(fragment)
  })

  // 1. Bare TRUE and FALSE boolean literals (case-insensitive) and function forms.
  assert.deepEqual(parser.parse('TRUE'), { error: null, result: true }, `${label}: TRUE`)
  assert.deepEqual(parser.parse('FALSE'), { error: null, result: false }, `${label}: FALSE`)
  assert.deepEqual(parser.parse('true'), { error: null, result: true }, `${label}: true`)
  assert.deepEqual(parser.parse('false'), { error: null, result: false }, `${label}: false`)
  assert.deepEqual(parser.parse('True'), { error: null, result: true }, `${label}: True`)
  assert.deepEqual(parser.parse('False'), { error: null, result: false }, `${label}: False`)
  assert.deepEqual(parser.parse('TRUE()'), { error: null, result: true }, `${label}: TRUE()`)
  assert.deepEqual(parser.parse('FALSE()'), { error: null, result: false }, `${label}: FALSE()`)
  assert.deepEqual(parser.parse('NOT(FALSE)'), { error: null, result: true }, `${label}: NOT(FALSE)`)
  assert.deepEqual(parser.parse('IF(TRUE, 1, 2)'), { error: null, result: 1 }, `${label}: IF(TRUE, 1, 2)`)
  assert.deepEqual(parser.parse('IF(FALSE, 1, 2)'), { error: null, result: 2 }, `${label}: IF(FALSE, 1, 2)`)
  assert.deepEqual(parser.parse('AND(TRUE, FALSE)'), { error: null, result: false }, `${label}: AND(TRUE, FALSE)`)
  assert.deepEqual(parser.parse('OR(FALSE, TRUE)'), { error: null, result: true }, `${label}: OR(FALSE, TRUE)`)
  assert.deepEqual(
    parser.parse('IFS(1=2, "no", TRUE, "fallback")'),
    { error: null, result: 'fallback' },
    `${label}: IFS(..., TRUE, ...)`,
  )
  // Unknown bare identifiers must still fail with #NAME?.
  assert.deepEqual(parser.parse('FOOBAR'), { error: '#NAME?', result: null }, `${label}: unknown ident`)

  // 2. TEXT formatting: numbers, percentages, and Excel date serials / DATE().
  assert.deepEqual(parser.parse('TEXT(1234.5, "#,##0.00")'), { error: null, result: '1,234.50' }, `${label}: TEXT #,##0.00`)
  assert.deepEqual(parser.parse('TEXT(-1234.5, "#,##0.00")'), { error: null, result: '-1,234.50' }, `${label}: TEXT negative #,##0.00`)
  assert.deepEqual(parser.parse('TEXT(3.14159, "0.00")'), { error: null, result: '3.14' }, `${label}: TEXT 0.00`)
  assert.deepEqual(parser.parse('TEXT(1.005, "0.00")'), { error: null, result: '1.01' }, `${label}: TEXT 1.005 half-up`)
  assert.deepEqual(parser.parse('TEXT(42, "0000")'), { error: null, result: '0042' }, `${label}: TEXT 0000`)
  assert.deepEqual(parser.parse('TEXT(0.256, "0.0%")'), { error: null, result: '25.6%' }, `${label}: TEXT 0.0%`)
  assert.deepEqual(parser.parse('TEXT(0.1234, "0.00%")'), { error: null, result: '12.34%' }, `${label}: TEXT 0.00%`)
  assert.deepEqual(parser.parse('TEXT(45292, "yyyy-mm-dd")'), { error: null, result: '2024-01-01' }, `${label}: TEXT serial date`)
  assert.deepEqual(parser.parse('TEXT(DATE(2024, 3, 5), "yyyy-mm-dd")'), { error: null, result: '2024-03-05' }, `${label}: TEXT DATE()`)
  assert.deepEqual(parser.parse('TEXT(45292, "yyyy/m/d")'), { error: null, result: '2024/1/1' }, `${label}: TEXT yyyy/m/d`)
  assert.deepEqual(parser.parse('TEXT(1234.5, "$#,##0.00")'), { error: null, result: '$1,234.50' }, `${label}: TEXT currency`)
  assert.deepEqual(parser.parse('TEXT(NA(), "0.00")'), { error: '#N/A', result: null }, `${label}: TEXT error propagation`)

  // 3. ROUND: half away from zero, floating-point drift, negative digits, no -0.
  assert.deepEqual(parser.parse('ROUND(-2.5, 0)'), { error: null, result: -3 }, `${label}: ROUND(-2.5, 0)`)
  assert.deepEqual(parser.parse('ROUND(2.5, 0)'), { error: null, result: 3 }, `${label}: ROUND(2.5, 0)`)
  assert.deepEqual(parser.parse('ROUND(-2.4, 0)'), { error: null, result: -2 }, `${label}: ROUND(-2.4, 0)`)
  assert.deepEqual(parser.parse('ROUND(1.005, 2)'), { error: null, result: 1.01 }, `${label}: ROUND(1.005, 2)`)
  assert.deepEqual(parser.parse('ROUND(-1.005, 2)'), { error: null, result: -1.01 }, `${label}: ROUND(-1.005, 2)`)
  assert.deepEqual(parser.parse('ROUND(1250, -2)'), { error: null, result: 1300 }, `${label}: ROUND(1250, -2)`)
  assert.deepEqual(parser.parse('ROUND(-1250, -2)'), { error: null, result: -1300 }, `${label}: ROUND(-1250, -2)`)
  const negZeroCheck = parser.parse('ROUND(-0.4, 0)')
  assert.equal(negZeroCheck.error, null, `${label}: ROUND(-0.4, 0) error`)
  assert.equal(Object.is(negZeroCheck.result, 0), true, `${label}: ROUND(-0.4, 0) must be +0 not -0`)

  // 4. MATCH: anchored case-insensitive wildcards, escaped wildcards, regex metacharacters, mixed types.
  assert.deepEqual(parser.parse('MATCH("Ap*t", A2:A8, 0)'), { error: null, result: 3 }, `${label}: MATCH Ap*t`)
  assert.deepEqual(parser.parse('MATCH("apple", A2:A8, 0)'), { error: null, result: 1 }, `${label}: MATCH case-insensitive`)
  assert.deepEqual(parser.parse('MATCH("Ap?", A2:A8, 0)'), { error: '#N/A', result: null }, `${label}: MATCH anchored Ap?`)
  assert.deepEqual(parser.parse('MATCH("a~*b", D2:D8, 0)'), { error: null, result: 1 }, `${label}: MATCH escaped ~*`)
  assert.deepEqual(parser.parse('MATCH("a~?b", D2:D8, 0)'), { error: null, result: 2 }, `${label}: MATCH escaped ~?`)
  assert.deepEqual(parser.parse('MATCH("a~~b", D2:D8, 0)'), { error: null, result: 3 }, `${label}: MATCH escaped ~~`)
  assert.deepEqual(
    parser.parse('MATCH("foo.bar (1)+[2]", D2:D8, 0)'),
    { error: null, result: 4 },
    `${label}: MATCH regex metacharacters`,
  )
  assert.deepEqual(parser.parse('MATCH(0, A2:A8, 0)'), { error: null, result: 7 }, `${label}: MATCH numeric 0`)

  // 5. VLOOKUP and HLOOKUP: bare FALSE, case-insensitive, wildcard, escaped wildcard.
  assert.deepEqual(parser.parse('VLOOKUP("apricot", A2:C8, 2, FALSE)'), { error: null, result: 30 }, `${label}: VLOOKUP case-insensitive FALSE`)
  assert.deepEqual(parser.parse('VLOOKUP("Ap*t", A2:C8, 3, FALSE)'), { error: null, result: 3.5 }, `${label}: VLOOKUP wildcard FALSE`)
  assert.deepEqual(parser.parse('VLOOKUP("banana", A2:C8, 2, false)'), { error: null, result: 20 }, `${label}: VLOOKUP lowercase false`)
  assert.deepEqual(parser.parse('VLOOKUP("Missing", A2:C8, 2, FALSE)'), { error: '#N/A', result: null }, `${label}: VLOOKUP miss`)
  assert.deepEqual(parser.parse('HLOOKUP("apricot", F1:I2, 2, FALSE)'), { error: null, result: 300 }, `${label}: HLOOKUP case-insensitive FALSE`)
  assert.deepEqual(parser.parse('HLOOKUP("Ap*t", F1:I2, 2, FALSE)'), { error: null, result: 300 }, `${label}: HLOOKUP wildcard FALSE`)
  assert.deepEqual(parser.parse('HLOOKUP("Gr?pe", F1:I2, 2, FALSE)'), { error: null, result: 400 }, `${label}: HLOOKUP ? wildcard FALSE`)

  // 6. SUMIF and COUNTIF: wildcards, escaped wildcards, blanks (""), not-blank ("<>"), case-insensitive, numeric ops.
  assert.deepEqual(parser.parse('SUMIF(A2:A8, "Ap*", B2:B8)'), { error: null, result: 40 }, `${label}: SUMIF Ap*`)
  assert.deepEqual(parser.parse('SUMIF(A2:A8, "apple", B2:B8)'), { error: null, result: 10 }, `${label}: SUMIF case-insensitive`)
  assert.deepEqual(parser.parse('SUMIF(A2:A8, "", B2:B8)'), { error: null, result: 110 }, `${label}: SUMIF blank ""`)
  assert.deepEqual(parser.parse('SUMIF(D2:D8, "a~*b", B2:B8)'), { error: null, result: 10 }, `${label}: SUMIF escaped ~*`)
  assert.deepEqual(parser.parse('SUMIF(B2:B8, ">40")'), { error: null, result: 180 }, `${label}: SUMIF >40`)

  assert.deepEqual(parser.parse('COUNTIF(A2:A8, "Ap*")'), { error: null, result: 2 }, `${label}: COUNTIF Ap*`)
  assert.deepEqual(parser.parse('COUNTIF(A2:A8, "")'), { error: null, result: 2 }, `${label}: COUNTIF blank "" excludes 0`)
  assert.deepEqual(parser.parse('COUNTIF(A2:A8, "<>")'), { error: null, result: 5 }, `${label}: COUNTIF non-blank <>`)
  assert.deepEqual(parser.parse('COUNTIF(D2:D8, "apple")'), { error: null, result: 1 }, `${label}: COUNTIF case-insensitive`)
  assert.deepEqual(parser.parse('COUNTIF(D2:D8, "a~*b")'), { error: null, result: 1 }, `${label}: COUNTIF escaped ~*`)
  assert.deepEqual(parser.parse('COUNTIF(B2:B8, ">=50")'), { error: null, result: 3 }, `${label}: COUNTIF >=50`)
  assert.deepEqual(parser.parse('COUNTIF(A2:A8, 0)'), { error: null, result: 1 }, `${label}: COUNTIF numeric 0 excludes blanks`)
}

function runIndexUniqueBroadcastSuite(label: string, Parser: ParserCtor): void {
  // Suite A: INDEX whole-column / whole-row slicing + MATCH
  const indexParser = new Parser()
  const indexGrid: Array<Array<unknown>> = [
    ['Item', 10, 1.5],
    ['Apple', 20, 2.5],
    ['Banana', 30, 3.5],
    ['Apricot', 40, 4.5],
  ]
  indexParser.on('callCellValue', (coord, _opts, done) => {
    const c = coord as { row: { index: number }; column: { index: number } }
    ;(done as (v: unknown) => void)(indexGrid[c.row.index]?.[c.column.index])
  })
  indexParser.on('callRangeValue', (startCell, endCell, _opts, done) => {
    const s = startCell as { row: { index: number }; column: { index: number } }
    const e = endCell as { row: { index: number }; column: { index: number } }
    const frag: unknown[][] = []
    for (let r = s.row.index; r <= e.row.index; r += 1) {
      const row: unknown[] = []
      for (let c = s.column.index; c <= e.column.index; c += 1) {
        row.push(indexGrid[r]?.[c])
      }
      frag.push(row)
    }
    ;(done as (v: unknown[][]) => void)(frag)
  })

  assert.deepEqual(indexParser.parse('SUM(INDEX(B1:C4,0,1))'), { error: null, result: 100 }, `${label}: SUM(INDEX(B1:C4,0,1))`)
  assert.deepEqual(indexParser.parse('SUM(INDEX(B1:C4,2,0))'), { error: null, result: 22.5 }, `${label}: SUM(INDEX(B1:C4,2,0))`)
  assert.deepEqual(indexParser.parse('SUM(INDEX(B1:C4,0,0))'), { error: null, result: 112 }, `${label}: SUM(INDEX(B1:C4,0,0))`)
  assert.deepEqual(indexParser.parse('MATCH("Apricot",INDEX(A1:C4,0,1),0)'), { error: null, result: 4 }, `${label}: MATCH with INDEX col slice`)
  assert.deepEqual(indexParser.parse('INDEX(B1:C4,-1,1)'), { error: '#VALUE!', result: null }, `${label}: INDEX negative row`)
  assert.deepEqual(indexParser.parse('INDEX(B1:C4,1,-1)'), { error: '#VALUE!', result: null }, `${label}: INDEX negative col`)
  assert.deepEqual(indexParser.parse('INDEX(B1:C4,5,1)'), { error: '#REF!', result: null }, `${label}: INDEX out-of-bounds row`)
  assert.deepEqual(indexParser.parse('INDEX(B1:C4,0,3)'), { error: '#REF!', result: null }, `${label}: INDEX out-of-bounds col slice`)
  assert.deepEqual(indexParser.parse('INDEX(B1:C4,5,0)'), { error: '#REF!', result: null }, `${label}: INDEX out-of-bounds row slice`)

  // Suite B: SUMPRODUCT array broadcasting, unary minus, UNIQUE, error propagation
  const arrayParser = new Parser()
  const arrayGrid: Array<Array<unknown>> = [
    // Row 1 (index 0): headers
    ['Item', 'Qty', 'Category', 'Divisor', 'PairCat', 'PairVal', 'FactorA', 'FactorB'],
    // Row 2 (index 1)
    ['Apple', 10, 'Fruit', 2, 'Fruit', 10, 10, 2],
    // Row 3 (index 2)
    ['Carrot', 20, 'Veg', 0, 'Veg', 20, null, null],
    // Row 4 (index 3)
    ['Banana', 25, 'Fruit', 5, 'fruit', 10, null, null],
    // Row 5 (index 4)
    ['Orange', 35, 'Fruit', 7, 'Fruit', 30, null, null],
    // Row 6 (index 5): mixed-type values for UNIQUE
    [1, '1', true, null, undefined, '', null, null],
  ]
  arrayParser.on('callCellValue', (coord, _opts, done) => {
    const c = coord as { row: { index: number }; column: { index: number } }
    ;(done as (v: unknown) => void)(arrayGrid[c.row.index]?.[c.column.index])
  })
  arrayParser.on('callRangeValue', (startCell, endCell, _opts, done) => {
    const s = startCell as { row: { index: number }; column: { index: number } }
    const e = endCell as { row: { index: number }; column: { index: number } }
    const frag: unknown[][] = []
    for (let r = s.row.index; r <= e.row.index; r += 1) {
      const row: unknown[] = []
      for (let c = s.column.index; c <= e.column.index; c += 1) {
        row.push(arrayGrid[r]?.[c])
      }
      frag.push(row)
    }
    ;(done as (v: unknown[][]) => void)(frag)
  })

  assert.deepEqual(
    arrayParser.parse('SUMPRODUCT((C2:C5="Fruit")*B2:B5)'),
    { error: null, result: 70 },
    `${label}: SUMPRODUCT((C2:C5="Fruit")*B2:B5)`,
  )
  assert.deepEqual(
    arrayParser.parse('SUMPRODUCT(--(C2:C5="Fruit"),B2:B5)'),
    { error: null, result: 70 },
    `${label}: SUMPRODUCT(--(C2:C5="Fruit"),B2:B5)`,
  )
  assert.deepEqual(
    arrayParser.parse('SUMPRODUCT((C2:C5="Fruit")*(B2:B5>15)*B2:B5)'),
    { error: null, result: 60 },
    `${label}: SUMPRODUCT multi-condition`,
  )
  assert.deepEqual(
    arrayParser.parse('SUMPRODUCT((C2:C5<>"Veg")*(B2:B5>=25)*B2:B5)'),
    { error: null, result: 60 },
    `${label}: SUMPRODUCT <> and >= broadcast`,
  )
  assert.deepEqual(
    arrayParser.parse('COUNTA(UNIQUE(C2:C5))'),
    { error: null, result: 2 },
    `${label}: COUNTA(UNIQUE(C2:C5))`,
  )
  // Multi-column UNIQUE deduplicates by full row value (case-insensitive strings)
  assert.deepEqual(
    arrayParser.parse('COUNTA(UNIQUE(E2:F5))'),
    { error: null, result: 6 },
    `${label}: multi-column UNIQUE row dedupe count`,
  )
  assert.deepEqual(
    arrayParser.parse('INDEX(UNIQUE(E2:F5),3,2)'),
    { error: null, result: 30 },
    `${label}: multi-column UNIQUE preserves order`,
  )
  // UNIQUE strict type distinction (1 vs '1' vs true) and blank unification
  assert.deepEqual(
    arrayParser.parse('COUNTA(UNIQUE(A6:C6))'),
    { error: null, result: 3 },
    `${label}: UNIQUE strict type distinction`,
  )
  assert.deepEqual(
    arrayParser.parse('COUNTA(UNIQUE(D6:F6))'),
    { error: null, result: 0 },
    `${label}: UNIQUE blank unification`,
  )
  // Array broadcast error propagation (#DIV/0! in element-wise division)
  assert.deepEqual(
    arrayParser.parse('SUMPRODUCT(B2:B5/D2:D5)'),
    { error: '#DIV/0!', result: null },
    `${label}: array broadcast #DIV/0! propagation`,
  )
  assert.deepEqual(
    arrayParser.parse('SUM(B2:B5/D2:D5)'),
    { error: '#DIV/0!', result: null },
    `${label}: SUM array broadcast #DIV/0! propagation`,
  )
  // 1xC * Rx1 outer-product broadcast: [10, 2] * [[10], [20]] => [[100, 20], [200, 40]] => SUM = 360
  assert.deepEqual(
    arrayParser.parse('SUM(B2:B3*G2:H2)'),
    { error: null, result: 360 },
    `${label}: Rx1 * 1xC outer broadcast`,
  )
  // Concatenation broadcast (&)
  assert.deepEqual(
    arrayParser.parse('MATCH("Fruit-25",C2:C5&"-"&B2:B5,0)'),
    { error: null, result: 3 },
    `${label}: ampersand array broadcast`,
  )
  // Incompatible dimension broadcast produces #N/A at out-of-bounds cell
  assert.deepEqual(
    arrayParser.parse('SUM(B2:B5+B2:B4)'),
    { error: '#N/A', result: null },
    `${label}: mismatched dimensions produce #N/A`,
  )
}

function runCoreExecSuite(): void {
  const makeCell = (v: string | number | boolean | null): Cell | null =>
    v === null ? null : { v, m: String(v) }

  const flowdata: Array<Array<Cell | null>> = [
    [makeCell('Apple'), makeCell(10), null],
    [makeCell('Banana'), makeCell(20), null],
    [makeCell('Apricot'), makeCell(30), null],
    [makeCell(''), makeCell(40), null],
    [null, makeCell(50), null],
  ]

  const ctx = {
    currentSheetId: 'sheet-semantics',
    luckysheetfile: [
      {
        id: 'sheet-semantics',
        name: 'Semantics',
        data: flowdata,
      },
    ],
    formulaCache: new FormulaCache(),
  }

  const cases: Array<{ formula: string; expected: string | number | boolean }> = [
    { formula: '=TEXT(1234.5, "#,##0.00")', expected: '1,234.50' },
    { formula: '=TEXT(0.256, "0.0%")', expected: '25.6%' },
    { formula: '=TEXT(45292, "yyyy-mm-dd")', expected: '2024-01-01' },
    { formula: '=ROUND(-2.5, 0)', expected: -3 },
    { formula: '=ROUND(1.005, 2)', expected: 1.01 },
    { formula: '=MATCH("Ap*t", A1:A5, 0)', expected: 3 },
    { formula: '=VLOOKUP("apricot", A1:B5, 2, FALSE)', expected: 30 },
    { formula: '=VLOOKUP("Ap*t", A1:B5, 2, FALSE)', expected: 30 },
    { formula: '=SUMIF(A1:A5, "Ap*", B1:B5)', expected: 40 },
    { formula: '=SUMIF(A1:A5, "", B1:B5)', expected: 90 },
    { formula: '=COUNTIF(A1:A5, "Ap*")', expected: 2 },
    { formula: '=COUNTIF(A1:A5, "")', expected: 2 },
    { formula: '=IFS(1=2, "no", TRUE, "ok")', expected: 'ok' },
    { formula: '=SUM(INDEX(A1:B4,0,2))', expected: 100 },
    { formula: '=MATCH("Apricot",INDEX(A1:B4,0,1),0)', expected: 3 },
    { formula: '=SUMPRODUCT((A1:A5="Apple")*B1:B5)', expected: 10 },
    { formula: '=SUMPRODUCT(--(A1:A5="Apricot"),B1:B5)', expected: 30 },
    { formula: '=COUNTA(UNIQUE(A1:A5))', expected: 3 },
  ]

  for (let row = 0; row < cases.length; row += 1) {
    const { formula, expected } = cases[row]
    const [ok, evaluated] = execfunction(ctx as never, formula, row, 2, 'sheet-semantics', undefined, false, true)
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

  runParserSemanticsSuite('cjs', cjsMod.Parser)
  runParserSemanticsSuite('esm', esmMod.Parser)
  runIndexUniqueBroadcastSuite('cjs', cjsMod.Parser)
  runIndexUniqueBroadcastSuite('esm', esmMod.Parser)
  runCoreExecSuite()
  console.log('excel formula semantics regression tests passed')
}

main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
