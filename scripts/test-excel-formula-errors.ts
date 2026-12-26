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

async function main(): Promise<void> {
  const cjsMod = require('@fortune-sheet/formula-parser') as { Parser: ParserCtor }
  const esmEntry = pathToFileURL(
    path.join(repoRoot, 'node_modules', '@fortune-sheet', 'formula-parser', 'es', 'index.js'),
  ).href
  const esmMod = (await import(esmEntry)) as { Parser: ParserCtor }

  runParserSuite('cjs', cjsMod.Parser)
  runParserSuite('esm', esmMod.Parser)
  await runCoreAndRoundtripSuite()
  console.log('excel formula error regression tests passed')
}

main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
