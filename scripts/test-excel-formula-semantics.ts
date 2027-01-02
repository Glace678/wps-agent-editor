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

  // Filter include flags: col 4 (E2:E5 = [true, false, true, false], E6:E9 = [false, false, false, false]),
  // col 9 (J2:J5 = [1, 0, 1, 0])
  const flagColE: Array<unknown> = [null, true, false, true, false, false, false, false, false]
  const flagColJ: Array<unknown> = [null, 1, 0, 1, 0]

  function readCell(r: number, c: number): unknown {
    if (c === 4) {
      return flagColE[r]
    }
    if (c === 9) {
      return flagColJ[r]
    }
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

  // Phase A: ERROR.TYPE (dotted formula registration), XLOOKUP, XMATCH, TEXTJOIN, MAXIFS, MINIFS, FILTER.
  assert.deepEqual(parser.parse('ERROR.TYPE(#DIV/0!)'), { error: null, result: 2 }, `${label}: ERROR.TYPE(#DIV/0!)`)
  assert.deepEqual(parser.parse('ERROR.TYPE(1/0)'), { error: null, result: 2 }, `${label}: ERROR.TYPE(1/0)`)
  assert.deepEqual(parser.parse('ERROR.TYPE(#N/A)'), { error: null, result: 7 }, `${label}: ERROR.TYPE(#N/A)`)
  assert.deepEqual(parser.parse('ERROR.TYPE(#VALUE!)'), { error: null, result: 3 }, `${label}: ERROR.TYPE(#VALUE!)`)
  assert.deepEqual(parser.parse('ERROR.TYPE(42)'), { error: '#N/A', result: null }, `${label}: ERROR.TYPE(42)`)

  assert.deepEqual(
    parser.parse('XLOOKUP("Banana", A2:A5, B2:B5)'),
    { error: null, result: 20 },
    `${label}: XLOOKUP exact match`,
  )
  assert.deepEqual(
    parser.parse('XLOOKUP("Missing", A2:A5, B2:B5, "NotFound")'),
    { error: null, result: 'NotFound' },
    `${label}: XLOOKUP if_not_found fallback`,
  )
  assert.deepEqual(
    parser.parse('XLOOKUP("Missing", A2:A5, B2:B5)'),
    { error: '#N/A', result: null },
    `${label}: XLOOKUP missing default #N/A`,
  )
  assert.deepEqual(
    parser.parse('XLOOKUP("Ap*t", A2:A5, B2:B5, "NF", 2)'),
    { error: null, result: 30 },
    `${label}: XLOOKUP wildcard match`,
  )
  assert.deepEqual(
    parser.parse('XLOOKUP("Ap*", A2:A5, B2:B5, "NF", 2, -1)'),
    { error: null, result: 30 },
    `${label}: XLOOKUP reverse wildcard search`,
  )
  assert.deepEqual(
    parser.parse('XLOOKUP(25, B2:B5, A2:A5, "NF", -1)'),
    { error: null, result: 'Banana' },
    `${label}: XLOOKUP exact or next smaller`,
  )
  assert.deepEqual(
    parser.parse('XLOOKUP(25, B2:B5, A2:A5, "NF", 1)'),
    { error: null, result: 'Apricot' },
    `${label}: XLOOKUP exact or next larger`,
  )
  assert.deepEqual(
    parser.parse('XLOOKUP("Apricot", F1:I1, F2:I2)'),
    { error: null, result: 300 },
    `${label}: XLOOKUP horizontal range`,
  )

  assert.deepEqual(parser.parse('XMATCH("Apricot", A2:A5)'), { error: null, result: 3 }, `${label}: XMATCH exact`)
  assert.deepEqual(parser.parse('XMATCH(25, B2:B5, -1)'), { error: null, result: 2 }, `${label}: XMATCH next smaller`)
  assert.deepEqual(parser.parse('XMATCH(25, B2:B5, 1)'), { error: null, result: 3 }, `${label}: XMATCH next larger`)
  assert.deepEqual(parser.parse('XMATCH("Ap*", A2:A5, 2, -1)'), { error: null, result: 3 }, `${label}: XMATCH reverse wildcard`)
  assert.deepEqual(parser.parse('XMATCH("None", A2:A5)'), { error: '#N/A', result: null }, `${label}: XMATCH missing`)

  assert.deepEqual(
    parser.parse('TEXTJOIN(",", TRUE, A2:A7)'),
    { error: null, result: 'Apple,Banana,Apricot,Grape' },
    `${label}: TEXTJOIN ignore_empty=TRUE skips empty/null`,
  )
  assert.deepEqual(
    parser.parse('TEXTJOIN(",", FALSE, A5:A7)'),
    { error: null, result: 'Grape,,' },
    `${label}: TEXTJOIN ignore_empty=FALSE preserves delimiters`,
  )
  assert.deepEqual(
    parser.parse('TEXTJOIN("-", TRUE, "X", 1/0, "Y")'),
    { error: '#DIV/0!', result: null },
    `${label}: TEXTJOIN propagates errors`,
  )

  assert.deepEqual(
    parser.parse('MAXIFS(B2:B5, A2:A5, "Ap*")'),
    { error: null, result: 30 },
    `${label}: MAXIFS wildcard criteria`,
  )
  assert.deepEqual(
    parser.parse('MINIFS(B2:B5, A2:A5, "Ap*")'),
    { error: null, result: 10 },
    `${label}: MINIFS wildcard criteria`,
  )
  assert.deepEqual(
    parser.parse('MAXIFS(B2:B5, A2:A5, "Ap*", C2:C5, ">2")'),
    { error: null, result: 30 },
    `${label}: MAXIFS multi-criteria`,
  )
  assert.deepEqual(
    parser.parse('MINIFS(B2:B5, A2:A5, "NoSuch")'),
    { error: null, result: 0 },
    `${label}: MINIFS no match returns 0`,
  )
  assert.deepEqual(
    parser.parse('MAXIFS(B2:B5, A2:A4, "Ap*")'),
    { error: '#VALUE!', result: null },
    `${label}: MAXIFS mismatched range dimensions returns #VALUE!`,
  )

  assert.deepEqual(
    parser.parse('FILTER(A2:A5, E2:E5)'),
    { error: null, result: [['Apple'], ['Apricot']] },
    `${label}: FILTER single column`,
  )
  assert.deepEqual(
    parser.parse('FILTER(A2:B5, J2:J5)'),
    { error: null, result: [['Apple', 10], ['Apricot', 30]] },
    `${label}: FILTER multi-column`,
  )
  assert.deepEqual(
    parser.parse('COUNTA(FILTER(A2:A5, E2:E5))'),
    { error: null, result: 2 },
    `${label}: COUNTA(FILTER(...))`,
  )
  assert.deepEqual(
    parser.parse('INDEX(FILTER(B2:B5, E2:E5), 2)'),
    { error: null, result: 30 },
    `${label}: INDEX(FILTER(...), 2)`,
  )
  assert.deepEqual(
    parser.parse('FILTER(A2:A5, E6:E9, "Empty")'),
    { error: null, result: 'Empty' },
    `${label}: FILTER empty with if_empty`,
  )
  assert.deepEqual(
    parser.parse('FILTER(A2:A5, E6:E9)'),
    { error: '#CALC!', result: null },
    `${label}: FILTER empty without if_empty returns #CALC!`,
  )

  // Phase B: Union ranges inside aggregate functions.
  assert.deepEqual(
    parser.parse('SUM((B2:B3,B5:B6))'),
    { error: null, result: 120 },
    `${label}: SUM((B2:B3,B5:B6))`,
  )
  assert.deepEqual(
    parser.parse('AVERAGE((B2:B3,B5:B6))'),
    { error: null, result: 30 },
    `${label}: AVERAGE((B2:B3,B5:B6))`,
  )
  assert.deepEqual(
    parser.parse('MIN((B2:B3,B5:B6))'),
    { error: null, result: 10 },
    `${label}: MIN((B2:B3,B5:B6))`,
  )
  assert.deepEqual(
    parser.parse('MAX((B2:B3,B5:B6))'),
    { error: null, result: 50 },
    `${label}: MAX((B2:B3,B5:B6))`,
  )
  assert.deepEqual(
    parser.parse('COUNT((B2:B3,B5:B6))'),
    { error: null, result: 4 },
    `${label}: COUNT((B2:B3,B5:B6))`,
  )
}

function runCoreExecSuite(): void {
  const makeCell = (v: string | number | boolean | null): Cell | null =>
    v === null ? null : { v, m: String(v) }

  const flowdata: Array<Array<Cell | null>> = [
    [makeCell('Apple'), makeCell(10), null, makeCell(true)],
    [makeCell('Banana'), makeCell(20), null, makeCell(false)],
    [makeCell('Apricot'), makeCell(30), null, makeCell(true)],
    [makeCell(''), makeCell(40), null, makeCell(false)],
    [null, makeCell(50), null, makeCell(false)],
  ]

  const sheet2Data: Array<Array<Cell | null>> = [
    [{ v: 777, m: '777', ct: { fa: 'General', t: 'n' } }, { v: 111, m: '111', ct: { fa: 'General', t: 'n' } }],
    [{ v: 222, m: '222', ct: { fa: 'General', t: 'n' } }, { v: 333, m: '333', ct: { fa: 'General', t: 'n' } }],
  ]
  const sheet3Data: Array<Array<Cell | null>> = [
    [{ v: 888, m: '888', ct: { fa: 'General', t: 'n' } }],
  ]

  const ctx = {
    currentSheetId: 'sheet-semantics',
    luckysheetfile: [
      {
        id: 'sheet-semantics',
        name: 'Semantics',
        data: flowdata,
      },
      {
        id: 'sheet-two',
        name: 'Sheet2',
        data: sheet2Data,
      },
      {
        id: 'sheet-three',
        name: 'Sales Data',
        data: sheet3Data,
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
    // Phase A via core execfunction
    { formula: '=ERROR.TYPE(#DIV/0!)', expected: 2 },
    { formula: '=ERROR.TYPE(#N/A)', expected: 7 },
    { formula: '=XLOOKUP("Apricot", A1:A5, B1:B5, "NF")', expected: 30 },
    { formula: '=XMATCH("Banana", A1:A5)', expected: 2 },
    { formula: '=TEXTJOIN(",", TRUE, A1:A5)', expected: 'Apple,Banana,Apricot' },
    { formula: '=MAXIFS(B1:B5, A1:A5, "Ap*")', expected: 30 },
    { formula: '=MINIFS(B1:B5, A1:A5, "Ap*")', expected: 10 },
    { formula: '=SUM(FILTER(B1:B3, D1:D3))', expected: 40 },
    { formula: '=FILTER(B1:B2, D4:D5, "None")', expected: 'None' },
    { formula: '=FILTER(B1:B2, D4:D5)', expected: '#CALC!' },
    // Phase B: INDIRECT, OFFSET, and union ranges via core execfunction
    { formula: '=INDIRECT("B2")', expected: 20 },
    { formula: '=INDIRECT("B" & 3)', expected: 30 },
    { formula: '=INDIRECT("Sheet2!A1")', expected: 777 },
    { formula: '=INDIRECT("\'Sales Data\'!A1")', expected: 888 },
    { formula: '=SUM(INDIRECT("Sheet2!A1:B2"))', expected: 1443 },
    { formula: '=INDIRECT("InvalidRef")', expected: '#REF!' },
    { formula: '=INDIRECT("NoSheet!A1")', expected: '#REF!' },
    { formula: '=OFFSET(A1, 1, 1)', expected: 20 },
    { formula: '=SUM(OFFSET(A1, 1, 1, 3, 1))', expected: 90 },
    { formula: '=SUM(OFFSET(Sheet2!A1, 0, 0, 2, 2))', expected: 1443 },
    { formula: '=OFFSET(INDIRECT("Sheet2!A1"), 1, 1)', expected: 333 },
    { formula: '=OFFSET(A1, -1, 0)', expected: '#REF!' },
    { formula: '=OFFSET(A1, 0, 0, 0, 1)', expected: '#REF!' },
    { formula: '=SUM((B1:B2,B4:B5))', expected: 120 },
    { formula: '=AVERAGE((B1:B2,B4:B5))', expected: 30 },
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
  runCoreExecSuite()
  console.log('excel formula semantics regression tests passed')
}

main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
