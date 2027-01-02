import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import JSZip from 'jszip'
import {
  FormulaCache,
  handleNumberDecrease,
  handleNumberIncrease,
  pasteHandlerOfPaintModel,
  updateFormatCell,
  type Cell,
  type Sheet,
} from '@fortune-sheet/core'
import { sheetsToXlsxBuffer, xlsxBufferToSheets } from '../src/lightweight-office/utils/xlsx-convert'

const require = createRequire(import.meta.url)

interface FortuneCoreSubset {
  updateFormatCell: typeof updateFormatCell
  pasteHandlerOfPaintModel: typeof pasteHandlerOfPaintModel
  handleNumberIncrease: typeof handleNumberIncrease
  handleNumberDecrease: typeof handleNumberDecrease
}

function createContext(rows: number, cols: number) {
  const data: Array<Array<Cell | null>> = Array.from({ length: rows }, () =>
    Array.from({ length: cols }, () => null),
  )
  const sheet: Record<string, unknown> = {
    id: 'sheet-format-ct',
    name: 'FormatCt',
    order: 0,
    status: 1,
    row: rows,
    column: cols,
    data,
    config: {},
    calcChain: [],
  }
  const ctx: Record<string, unknown> = {
    currentSheetId: 'sheet-format-ct',
    luckysheetfile: [sheet],
    config: {},
    formulaCache: new FormulaCache(),
    hooks: {},
    luckysheet_select_save: [{ row: [0, 0], column: [0, 0], row_focus: 0, column_focus: 0 }],
    luckysheet_copy_save: null,
    luckysheetCellUpdate: [],
    defaultrowlen: 19,
    defaultcollen: 73,
    allowEdit: true,
  }
  return { ctx, data, sheet }
}

function selectSingle(ctx: Record<string, unknown>, r: number, c: number): void {
  ctx.luckysheet_select_save = [{ row: [r, r], column: [c, c], row_focus: r, column_focus: c }]
}

function dataToCelldata(data: Array<Array<Cell | null>>): Array<{ r: number; c: number; v: Cell }> {
  const celldata: Array<{ r: number; c: number; v: Cell }> = []
  for (let r = 0; r < data.length; r += 1) {
    for (let c = 0; c < data[r].length; c += 1) {
      const cell = data[r][c]
      if (cell != null) {
        celldata.push({ r, c, v: cell })
      }
    }
  }
  return celldata
}

function getReopenedCell(sheet: Sheet, r: number, c: number): Cell | null | undefined {
  return sheet.celldata?.find((item) => item.r === r && item.c === c)?.v
}

function runBundleFormatChecks(label: string, mod: FortuneCoreSubset): void {
  const { ctx, data } = createContext(16, 4)

  // Row 0: inlineStr rich text (no v)
  data[0][0] = {
    ct: {
      fa: 'General',
      t: 'inlineStr',
      s: [
        { v: 'Hello ', bl: 1 },
        { v: 'World', fc: '#ff0000' },
      ],
    },
  }
  // Row 1: literal error #DIV/0!
  data[1][0] = { v: '#DIV/0!', m: '#DIV/0!', ct: { fa: 'General', t: 'e' } }
  // Row 2: formula error =1/0
  data[2][0] = { f: '=1/0', v: '#DIV/0!', m: '#DIV/0!', ct: { fa: 'General', t: 'e' } }
  // Row 3: literal boolean false
  data[3][0] = { v: false, m: 'FALSE', ct: { fa: 'General', t: 'b' } }
  // Row 4: formula boolean =1=2
  data[4][0] = { f: '=1=2', v: false, m: 'FALSE', ct: { fa: 'General', t: 'b' } }
  // Row 5: leading-zero string "00123"
  data[5][0] = { v: '00123', m: '00123', ct: { fa: '@', t: 's' } }
  // Row 6: general-typed string "00456"
  data[6][0] = { v: '00456', m: '00456', ct: { fa: 'General', t: 'g' } }
  // Row 7: numeric 0
  data[7][0] = { v: 0, m: '0', ct: { fa: 'General', t: 'n' } }
  // Row 8: numeric 5
  data[8][0] = { v: 5, m: '5', ct: { fa: 'General', t: 'n' } }
  // Row 9: null empty cell
  data[9][0] = null
  // Row 10: styled empty cell (no v)
  data[10][0] = { bg: '#ffeeaa' }

  // 1. Apply numeric format "0.00" across rows 0..10
  mod.updateFormatCell(ctx as never, data as never, 'ct', '0.00', 0, 10, 0, 0)

  // inlineStr preserved
  assert.equal(data[0][0]?.ct?.t, 'inlineStr', `${label}: inlineStr keeps ct.t`)
  assert.equal(data[0][0]?.ct?.fa, '0.00', `${label}: inlineStr updates ct.fa`)
  assert.equal(data[0][0]?.ct?.s?.length, 2, `${label}: inlineStr keeps ct.s runs`)
  assert.equal(data[0][0]?.m, undefined, `${label}: inlineStr does not fabricate empty m`)

  // literal & formula error preserved
  assert.equal(data[1][0]?.ct?.t, 'e', `${label}: #DIV/0! keeps ct.t === "e"`)
  assert.equal(data[1][0]?.ct?.fa, '0.00', `${label}: #DIV/0! updates ct.fa`)
  assert.equal(data[1][0]?.m, '#DIV/0!', `${label}: #DIV/0! keeps m`)
  assert.equal(data[2][0]?.ct?.t, 'e', `${label}: =1/0 keeps ct.t === "e"`)
  assert.equal(data[2][0]?.m, '#DIV/0!', `${label}: =1/0 keeps m`)

  // literal & formula boolean preserved
  assert.equal(data[3][0]?.ct?.t, 'b', `${label}: false keeps ct.t === "b"`)
  assert.equal(data[3][0]?.ct?.fa, '0.00', `${label}: false updates ct.fa`)
  assert.equal(data[3][0]?.m, 'FALSE', `${label}: false keeps m`)
  assert.equal(data[4][0]?.ct?.t, 'b', `${label}: =1=2 keeps ct.t === "b"`)
  assert.equal(data[4][0]?.m, 'FALSE', `${label}: =1=2 keeps m`)

  // leading-zero text not coerced to Number and keeps m & ct.t
  assert.equal(typeof data[5][0]?.v, 'string', `${label}: "00123" stays string`)
  assert.equal(data[5][0]?.v, '00123', `${label}: "00123" keeps raw v`)
  assert.equal(data[5][0]?.m, '00123', `${label}: "00123" keeps raw m`)
  assert.equal(data[5][0]?.ct?.t, 's', `${label}: "00123" keeps ct.t === "s"`)
  assert.equal(data[5][0]?.ct?.fa, '0.00', `${label}: "00123" updates ct.fa`)

  assert.equal(data[6][0]?.v, '00456', `${label}: general string keeps raw v`)
  assert.equal(data[6][0]?.m, '00456', `${label}: general string keeps raw m`)
  assert.equal(data[6][0]?.ct?.t, 'g', `${label}: general string keeps ct.t === "g"`)

  // numeric 0 and 5 formatted normally
  assert.equal(data[7][0]?.v, 0, `${label}: 0 keeps numeric v`)
  assert.equal(data[7][0]?.m, '0.00', `${label}: 0 formats to 0.00`)
  assert.equal(data[7][0]?.ct?.t, 'n', `${label}: 0 ct.t === "n"`)
  assert.equal(data[8][0]?.v, 5, `${label}: 5 keeps numeric v`)
  assert.equal(data[8][0]?.m, '5.00', `${label}: 5 formats to 5.00`)
  assert.equal(data[8][0]?.ct?.t, 'n', `${label}: 5 ct.t === "n"`)

  // empty cells only get ct metadata, no fabricated m
  assert.deepEqual(data[9][0], { ct: { fa: '0.00', t: 'n' } }, `${label}: null cell gets ct only`)
  assert.equal('m' in (data[9][0] ?? {}), false, `${label}: null cell has no m`)
  assert.equal('v' in (data[9][0] ?? {}), false, `${label}: null cell has no v`)
  assert.deepEqual(data[10][0]?.ct, { fa: '0.00', t: 'n' }, `${label}: styled empty cell gets ct`)
  assert.equal('m' in (data[10][0] ?? {}), false, `${label}: styled empty cell has no m`)

  // 2. Edge case: numeric 5 toggled to "@" then back to "0.00"
  mod.updateFormatCell(ctx as never, data as never, 'ct', '@', 8, 8, 0, 0)
  assert.equal(typeof data[8][0]?.v, 'number', `${label}: numeric 5 under @ keeps typeof v === number`)
  assert.equal(data[8][0]?.ct?.t, 's', `${label}: numeric 5 under @ sets ct.t === "s"`)
  assert.equal(data[8][0]?.m, '5', `${label}: numeric 5 under @ displays "5"`)
  mod.updateFormatCell(ctx as never, data as never, 'ct', '0.00', 8, 8, 0, 0)
  assert.equal(data[8][0]?.ct?.t, 'n', `${label}: numeric 5 back to 0.00 restores ct.t === "n"`)
  assert.equal(data[8][0]?.m, '5.00', `${label}: numeric 5 back to 0.00 formats as "5.00"`)

  // 3. pasteHandlerOfPaintModel: paint numeric currency/bg/bold style from (0, 2) onto rows 0..9 col 1
  data[0][2] = {
    v: 12.5,
    m: '12.50%',
    ct: { fa: '0.00%', t: 'n' },
    bg: '#ddeeff',
    fc: '#112233',
    bl: 1,
  }
  data[0][1] = {
    ct: {
      fa: 'General',
      t: 'inlineStr',
      s: [{ v: 'Rich', it: 1 }],
    },
  }
  data[1][1] = { v: '#DIV/0!', m: '#DIV/0!', ct: { fa: 'General', t: 'e' } }
  data[2][1] = { v: false, m: 'FALSE', ct: { fa: 'General', t: 'b' } }
  data[3][1] = { v: '00123', m: '00123', ct: { fa: '@', t: 's' } }
  data[4][1] = { v: 0, m: '0', ct: { fa: 'General', t: 'n' } }
  data[5][1] = { v: 5, m: '5', ct: { fa: 'General', t: 'n' } }
  data[6][1] = null

  ctx.luckysheet_copy_save = {
    dataSheetId: 'sheet-format-ct',
    copyRange: [{ row: [0, 0], column: [2, 2] }],
    RowlChange: false,
    HasMC: false,
  }
  ctx.luckysheet_select_save = [{ row: [0, 6], column: [1, 1], row_focus: 0, column_focus: 1 }]
  mod.pasteHandlerOfPaintModel(ctx as never, ctx.luckysheet_copy_save as never)

  // inlineStr painted with style while preserving ct.t and ct.s
  assert.equal(data[0][1]?.ct?.t, 'inlineStr', `${label}: paint keeps inlineStr ct.t`)
  assert.equal(data[0][1]?.ct?.fa, '0.00%', `${label}: paint updates inlineStr ct.fa`)
  assert.equal(data[0][1]?.ct?.s?.[0]?.v, 'Rich', `${label}: paint keeps inlineStr run text`)
  assert.equal(data[0][1]?.bg, '#ddeeff', `${label}: paint copies bg to inlineStr`)
  assert.equal(data[0][1]?.m, undefined, `${label}: paint does not fabricate m on inlineStr`)

  // error painted with style while preserving ct.t & m
  assert.equal(data[1][1]?.ct?.t, 'e', `${label}: paint keeps error ct.t === "e"`)
  assert.equal(data[1][1]?.ct?.fa, '0.00%', `${label}: paint updates error ct.fa`)
  assert.equal(data[1][1]?.m, '#DIV/0!', `${label}: paint keeps error m`)
  assert.equal(data[1][1]?.bg, '#ddeeff', `${label}: paint copies bg to error`)
  assert.equal(data[1][1]?.bl, 1, `${label}: paint copies bl to error`)

  // boolean painted with style while preserving ct.t & m
  assert.equal(data[2][1]?.ct?.t, 'b', `${label}: paint keeps boolean ct.t === "b"`)
  assert.equal(data[2][1]?.ct?.fa, '0.00%', `${label}: paint updates boolean ct.fa`)
  assert.equal(data[2][1]?.m, 'FALSE', `${label}: paint keeps boolean m`)
  assert.equal(data[2][1]?.fc, '#112233', `${label}: paint copies fc to boolean`)

  // string "00123" painted with style while preserving ct.t & m
  assert.equal(data[3][1]?.ct?.t, 's', `${label}: paint keeps string ct.t === "s"`)
  assert.equal(data[3][1]?.ct?.fa, '0.00%', `${label}: paint updates string ct.fa`)
  assert.equal(data[3][1]?.m, '00123', `${label}: paint keeps string m`)
  assert.equal(data[3][1]?.v, '00123', `${label}: paint keeps string v`)
  assert.equal(data[3][1]?.bg, '#ddeeff', `${label}: paint copies bg to string`)

  // numeric 0 and 5 painted AFTER inlineStr still receive 0.00% (no copyData mutation across tiles)
  assert.equal(data[4][1]?.ct?.fa, '0.00%', `${label}: tiled paint applies ct.fa to numeric 0`)
  assert.equal(data[4][1]?.ct?.t, 'n', `${label}: tiled paint keeps ct.t === "n" on numeric 0`)
  assert.equal(data[4][1]?.m, '0.00%', `${label}: tiled paint formats numeric 0 as 0.00%`)
  assert.equal(data[5][1]?.ct?.fa, '0.00%', `${label}: tiled paint applies ct.fa to numeric 5`)
  assert.equal(data[5][1]?.m, '500.00%', `${label}: tiled paint formats numeric 5 as 500.00%`)

  // empty cell painted gets style & ct, no v/m
  const paintedEmpty = data[6][1] as Cell | null
  assert.equal(paintedEmpty?.bg, '#ddeeff', `${label}: paint copies bg to empty cell`)
  assert.equal(paintedEmpty?.ct?.fa, '0.00%', `${label}: paint copies ct.fa to empty cell`)
  assert.equal('m' in (paintedEmpty ?? {}), false, `${label}: paint does not fabricate m on empty cell`)

  // 4. handleNumberIncrease / handleNumberDecrease on numeric 0 and 5
  data[12][0] = { v: 0, m: '0', ct: { fa: 'General', t: 'n' } }
  selectSingle(ctx, 12, 0)
  mod.handleNumberIncrease(ctx as never, null as never)
  assert.equal(data[12][0]?.ct?.fa, '0.0', `${label}: 0 increase #1 -> 0.0`)
  assert.equal(data[12][0]?.m, '0.0', `${label}: 0 increase #1 displays "0.0"`)
  mod.handleNumberIncrease(ctx as never, null as never)
  assert.equal(data[12][0]?.ct?.fa, '0.00', `${label}: 0 increase #2 -> 0.00`)
  assert.equal(data[12][0]?.m, '0.00', `${label}: 0 increase #2 displays "0.00"`)
  mod.handleNumberDecrease(ctx as never, null as never)
  assert.equal(data[12][0]?.ct?.fa, '0.0', `${label}: 0 decrease #1 -> 0.0`)
  assert.equal(data[12][0]?.m, '0.0', `${label}: 0 decrease #1 displays "0.0"`)
  mod.handleNumberDecrease(ctx as never, null as never)
  assert.equal(data[12][0]?.ct?.fa, '0', `${label}: 0 decrease #2 -> 0`)
  assert.equal(data[12][0]?.m, '0', `${label}: 0 decrease #2 displays "0"`)

  // numeric 5 under General: 5 -> 5.0 -> 5
  data[13][0] = { v: 5, m: '5', ct: { fa: 'General', t: 'n' } }
  selectSingle(ctx, 13, 0)
  mod.handleNumberIncrease(ctx as never, null as never)
  assert.equal(data[13][0]?.ct?.fa, '0.0', `${label}: 5 increase -> 0.0`)
  assert.equal(data[13][0]?.m, '5.0', `${label}: 5 increase displays "5.0"`)
  mod.handleNumberDecrease(ctx as never, null as never)
  assert.equal(data[13][0]?.ct?.fa, '0', `${label}: 5 decrease -> 0`)
  assert.equal(data[13][0]?.m, '5', `${label}: 5 decrease displays "5"`)
}

async function runXlsxRoundtripChecks(): Promise<void> {
  const { ctx, data } = createContext(12, 2)

  data[0][0] = {
    ct: {
      fa: 'General',
      t: 'inlineStr',
      s: [
        { v: 'Bold ', bl: 1 },
        { v: 'Red', fc: '#cc0000' },
      ],
    },
  }
  data[1][0] = { v: '#DIV/0!', m: '#DIV/0!', ct: { fa: 'General', t: 'e' } }
  data[2][0] = { f: '=1/0', v: '#DIV/0!', m: '#DIV/0!', ct: { fa: 'General', t: 'e' } }
  data[3][0] = { v: false, m: 'FALSE', ct: { fa: 'General', t: 'b' } }
  data[4][0] = { f: '=1=2', v: false, m: 'FALSE', ct: { fa: 'General', t: 'b' } }
  data[5][0] = { v: '00123', m: '00123', ct: { fa: '@', t: 's' } }
  data[6][0] = { v: 0, m: '0', ct: { fa: 'General', t: 'n' } }
  data[7][0] = { v: 5, m: '5', ct: { fa: 'General', t: 'n' } }
  data[8][0] = null

  // Apply 0.00 across rows 0..8, and increase decimal on row 6 (0) after resetting to General
  updateFormatCell(ctx as never, data as never, 'ct', '0.00', 0, 8, 0, 0)
  data[6][0] = { v: 0, m: '0', ct: { fa: 'General', t: 'n' } }
  selectSingle(ctx, 6, 0)
  handleNumberIncrease(ctx as never, null as never)

  const sheet: Sheet = {
    name: 'FormatCtRoundtrip',
    id: 'sheet-rt',
    order: 0,
    status: 1,
    row: 12,
    column: 2,
    celldata: dataToCelldata(data),
  }

  const buffer = await sheetsToXlsxBuffer([sheet])

  // Inspect raw OOXML XML to verify true Excel cell types
  const zip = await JSZip.loadAsync(buffer)
  const sheetXml = await zip.file('xl/worksheets/sheet1.xml')?.async('string')
  assert.ok(sheetXml, 'xl/worksheets/sheet1.xml must exist')
  assert.match(sheetXml, /r="A2"[^>]*t="e"/, 'A2 (#DIV/0!) exported as OOXML t="e"')
  assert.match(sheetXml, /r="A3"[^>]*t="e"/, 'A3 (=1/0) exported as OOXML t="e"')
  assert.match(sheetXml, /r="A4"[^>]*t="b"/, 'A4 (false) exported as OOXML t="b"')
  assert.match(sheetXml, /r="A5"[^>]*t="b"/, 'A5 (=1=2) exported as OOXML t="b"')
  assert.doesNotMatch(sheetXml, /r="A9"[^>]*><v>/, 'A9 (empty formatted cell) must not export a value')

  const reopened = await xlsxBufferToSheets(buffer)
  assert.equal(reopened.length, 1, 'roundtrip yields 1 sheet')
  const rtSheet = reopened[0]

  // A1: inlineStr rich text survived roundtrip with both runs intact
  const rtA1 = getReopenedCell(rtSheet, 0, 0)
  assert.equal(rtA1?.ct?.t, 'inlineStr', 'roundtrip A1 keeps inlineStr')
  const rtA1Text = ((rtA1?.ct?.s ?? []) as Array<{ v?: unknown }>)
    .map((run) => String(run.v ?? ''))
    .join('')
  assert.equal(rtA1Text, 'Bold Red', 'roundtrip A1 preserves rich text content')

  // A2 & A3: error values preserved as ct.t === "e"
  const rtA2 = getReopenedCell(rtSheet, 1, 0)
  assert.equal(rtA2?.ct?.t, 'e', 'roundtrip A2 keeps ct.t === "e"')
  assert.equal(rtA2?.v, '#DIV/0!', 'roundtrip A2 keeps #DIV/0!')
  const rtA3 = getReopenedCell(rtSheet, 2, 0)
  assert.equal(rtA3?.ct?.t, 'e', 'roundtrip A3 keeps ct.t === "e"')
  assert.equal(rtA3?.v, '#DIV/0!', 'roundtrip A3 keeps #DIV/0!')
  assert.equal(rtA3?.f, '=1/0', 'roundtrip A3 keeps formula =1/0')

  // A4 & A5: boolean values preserved
  const rtA4 = getReopenedCell(rtSheet, 3, 0)
  assert.equal(rtA4?.v, false, 'roundtrip A4 keeps boolean false')
  const rtA5 = getReopenedCell(rtSheet, 4, 0)
  assert.equal(rtA5?.v, false, 'roundtrip A5 keeps formula boolean false')
  assert.equal(rtA5?.f, '=1=2', 'roundtrip A5 keeps formula =1=2')

  // A6: leading-zero string "00123" preserved as string
  const rtA6 = getReopenedCell(rtSheet, 5, 0)
  assert.equal(typeof rtA6?.v, 'string', 'roundtrip A6 keeps string type')
  assert.equal(rtA6?.v, '00123', 'roundtrip A6 keeps "00123"')

  // A7: numeric 0 with 0.0 format preserved
  const rtA7 = getReopenedCell(rtSheet, 6, 0)
  assert.equal(rtA7?.v, 0, 'roundtrip A7 keeps numeric 0')
  assert.equal(rtA7?.ct?.fa, '0.0', 'roundtrip A7 keeps ct.fa === "0.0"')
  assert.equal(rtA7?.m, '0.0', 'roundtrip A7 displays "0.0"')

  // A8: numeric 5 with 0.00 format preserved
  const rtA8 = getReopenedCell(rtSheet, 7, 0)
  assert.equal(rtA8?.v, 5, 'roundtrip A8 keeps numeric 5')
  assert.equal(rtA8?.ct?.fa, '0.00', 'roundtrip A8 keeps ct.fa === "0.00"')
  assert.equal(rtA8?.m, '5.00', 'roundtrip A8 displays "5.00"')

  // A9: empty cell has no fabricated value
  const rtA9 = getReopenedCell(rtSheet, 8, 0)
  assert.equal(rtA9?.v, undefined, 'roundtrip A9 has no fabricated v')
  assert.equal(rtA9?.m, undefined, 'roundtrip A9 has no fabricated m')
}

async function main(): Promise<void> {
  runBundleFormatChecks('ESM', {
    updateFormatCell,
    pasteHandlerOfPaintModel,
    handleNumberIncrease,
    handleNumberDecrease,
  })
  const cjsCore = require('@fortune-sheet/core/dist/index.js') as FortuneCoreSubset
  runBundleFormatChecks('CJS', cjsCore)
  await runXlsxRoundtripChecks()
  console.log('excel format ct.t preservation and zero decimal adjustment tests passed')
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
