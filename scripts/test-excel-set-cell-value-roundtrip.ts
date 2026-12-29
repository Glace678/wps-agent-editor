import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import ExcelJS from 'exceljs'
import JSZip from 'jszip'
import {
  FormulaCache,
  setCellValue,
  updateCell,
  valueIsError,
  type Cell,
  type Sheet,
} from '@fortune-sheet/core'
import { sheetsToXlsxBuffer, xlsxBufferToSheets } from '../src/lightweight-office/utils/xlsx-convert'
import { applyFortuneCellValue } from '../src/lightweight-office/utils/xlsx-values'

const require = createRequire(import.meta.url)

const ALL_EXCEL_ERRORS = [
  '#VALUE!',
  '#NAME?',
  '#N/A',
  '#REF!',
  '#DIV/0!',
  '#NUM!',
  '#NULL!',
  '#SPILL!',
  '#CALC!',
  '#GETTING_DATA',
  '#FIELD!',
  '#CONNECT!',
  '#BLOCKED!',
  '#UNKNOWN!',
] as const

const EXCEL_365_ERRORS = [
  '#CALC!',
  '#GETTING_DATA',
  '#FIELD!',
  '#CONNECT!',
  '#BLOCKED!',
  '#UNKNOWN!',
] as const

function createContext(rows: number, cols: number) {
  const data: Array<Array<Cell | null>> = Array.from({ length: rows }, () =>
    Array.from({ length: cols }, () => null),
  )
  const ctx = {
    currentSheetId: 'sheet-edit',
    luckysheetfile: [
      {
        id: 'sheet-edit',
        name: 'EditRoundtrip',
        order: 0,
        status: 1,
        row: rows,
        column: cols,
        data,
        calcChain: [],
      },
    ],
    formulaCache: new FormulaCache(),
    hooks: {},
    luckysheet_select_save: [],
    luckysheetCellUpdate: [],
    defaultrowlen: 19,
    defaultcollen: 73,
  }
  return { ctx, data }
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

function runBundleContractChecks(
  label: string,
  mod: {
    setCellValue: typeof setCellValue
    valueIsError: typeof valueIsError
  },
): void {
  for (const token of ALL_EXCEL_ERRORS) {
    assert.equal(mod.valueIsError(token), true, `${label}: valueIsError(${token})`)
  }
  assert.equal(mod.valueIsError('#NOT_AN_ERROR!'), false, `${label}: non-error string`)

  const { ctx, data } = createContext(12, 4)

  // EDIT-01: numeric strings under General -> number v
  mod.setCellValue(ctx as never, 0, 0, data as never, '42')
  assert.equal(typeof data[0][0]?.v, 'number', `${label}: "42" typeof v === number`)
  assert.equal(data[0][0]?.v, 42, `${label}: "42" v === 42`)
  assert.equal(data[0][0]?.m, '42', `${label}: "42" m === "42"`)
  assert.equal(data[0][0]?.ct?.t, 'n', `${label}: "42" ct.t === "n"`)

  mod.setCellValue(ctx as never, 1, 0, data as never, '-3.14')
  assert.equal(typeof data[1][0]?.v, 'number', `${label}: "-3.14" typeof v === number`)
  assert.equal(data[1][0]?.v, -3.14, `${label}: "-3.14" v === -3.14`)
  assert.equal(data[1][0]?.m, '-3.14', `${label}: "-3.14" m === "-3.14"`)

  // EDIT-02: leading zeros under General -> number 123, m "123"
  mod.setCellValue(ctx as never, 2, 0, data as never, '00123')
  assert.equal(typeof data[2][0]?.v, 'number', `${label}: "00123" typeof v === number`)
  assert.equal(data[2][0]?.v, 123, `${label}: "00123" v === 123`)
  assert.equal(data[2][0]?.m, '123', `${label}: "00123" m === "123"`)
  assert.equal(data[2][0]?.ct?.t, 'n', `${label}: "00123" ct.t === "n"`)

  // EDIT-03: leading apostrophe and @ text format remain string
  mod.setCellValue(ctx as never, 3, 0, data as never, "'00123")
  assert.equal(typeof data[3][0]?.v, 'string', `${label}: "'00123" typeof v === string`)
  assert.equal(data[3][0]?.v, '00123', `${label}: "'00123" v === "00123"`)
  assert.equal(data[3][0]?.m, '00123', `${label}: "'00123" m === "00123"`)
  assert.equal(data[3][0]?.ct?.fa, '@', `${label}: "'00123" ct.fa === "@"`)
  assert.equal(data[3][0]?.ct?.t, 's', `${label}: "'00123" ct.t === "s"`)

  data[4][0] = { ct: { fa: '@', t: 's' } }
  mod.setCellValue(ctx as never, 4, 0, data as never, '00123')
  assert.equal(typeof data[4][0]?.v, 'string', `${label}: @ cell "00123" typeof v === string`)
  assert.equal(data[4][0]?.v, '00123', `${label}: @ cell "00123" v === "00123"`)
  assert.equal(data[4][0]?.m, '00123', `${label}: @ cell "00123" m === "00123"`)

  // Precision protection: 18-digit Chinese ID & >MAX_SAFE_INTEGER card number remain string
  mod.setCellValue(ctx as never, 5, 0, data as never, '110101199001011234')
  assert.equal(typeof data[5][0]?.v, 'string', `${label}: 18-digit ID stays string`)
  assert.equal(data[5][0]?.v, '110101199001011234', `${label}: 18-digit ID exact value`)

  mod.setCellValue(ctx as never, 6, 0, data as never, '6222021234567890123')
  assert.equal(typeof data[6][0]?.v, 'string', `${label}: 19-digit bank card stays string`)
  assert.equal(data[6][0]?.v, '6222021234567890123', `${label}: 19-digit bank card exact value`)

  mod.setCellValue(ctx as never, 7, 0, data as never, '9007199254740993')
  assert.equal(typeof data[7][0]?.v, 'string', `${label}: MAX_SAFE_INTEGER+2 stays string`)
  assert.equal(data[7][0]?.v, '9007199254740993', `${label}: MAX_SAFE_INTEGER+2 exact value`)

  // EDIT-06: Excel 365 error literals marked ct.t = "e", while leading apostrophe stays text
  mod.setCellValue(ctx as never, 8, 0, data as never, '#CALC!')
  assert.equal(data[8][0]?.v, '#CALC!', `${label}: #CALC! v`)
  assert.equal(data[8][0]?.m, '#CALC!', `${label}: #CALC! m`)
  assert.equal(data[8][0]?.ct?.t, 'e', `${label}: #CALC! ct.t === "e"`)

  mod.setCellValue(ctx as never, 8, 1, data as never, "'#CALC!")
  assert.equal(data[8][1]?.v, '#CALC!', `${label}: "'#CALC!" v`)
  assert.equal(data[8][1]?.ct?.t, 's', `${label}: "'#CALC!" ct.t === "s"`)

  // EDIT-07: formula evaluating to "" retains v: "", m: "", ct: { fa: "General", t: "g" }
  mod.setCellValue(ctx as never, 9, 0, data as never, { f: '=IF(1=1,"","x")', v: '' })
  assert.equal(data[9][0]?.f, '=IF(1=1,"","x")', `${label}: empty formula f`)
  assert.equal(data[9][0]?.v, '', `${label}: empty formula v === ""`)
  assert.equal(data[9][0]?.m, '', `${label}: empty formula m === ""`)
  assert.deepEqual(data[9][0]?.ct, { fa: 'General', t: 'g' }, `${label}: empty formula ct`)

  // Clearing a non-formula cell still removes v and m
  data[10][0] = { v: 99, m: '99', ct: { fa: 'General', t: 'n' } }
  mod.setCellValue(ctx as never, 10, 0, data as never, '')
  assert.equal('v' in (data[10][0] ?? {}), false, `${label}: clearing non-formula cell deletes v`)
  assert.equal('m' in (data[10][0] ?? {}), false, `${label}: clearing non-formula cell deletes m`)
}

async function runXlsxRoundtripSuite(): Promise<void> {
  const { ctx, data } = createContext(30, 4)

  // Direct edits via updateCell (the UI commit path)
  updateCell(ctx as never, 0, 0, null as never, '42')
  updateCell(ctx as never, 1, 0, null as never, '00123')
  updateCell(ctx as never, 2, 0, null as never, "'00123")
  data[3][0] = { ct: { fa: '@', t: 's' } }
  updateCell(ctx as never, 3, 0, null as never, '00123')
  updateCell(ctx as never, 4, 0, null as never, '0.00')
  updateCell(ctx as never, 5, 0, null as never, '6222021234567890123')
  updateCell(ctx as never, 6, 0, null as never, '=IF(1=1,"","x")')

  // All 6 Excel 365 error literals via updateCell
  for (let i = 0; i < EXCEL_365_ERRORS.length; i += 1) {
    updateCell(ctx as never, 10 + i, 0, null as never, EXCEL_365_ERRORS[i])
  }

  // Verify in-memory state after updateCell before export
  assert.equal(data[0][0]?.v, 42)
  assert.equal(typeof data[0][0]?.v, 'number')
  assert.equal(data[0][0]?.m, '42')
  assert.equal(data[1][0]?.v, 123)
  assert.equal(typeof data[1][0]?.v, 'number')
  assert.equal(data[1][0]?.m, '123')
  assert.equal(data[2][0]?.v, '00123')
  assert.equal(data[2][0]?.ct?.t, 's')
  assert.equal(data[3][0]?.v, '00123')
  assert.equal(data[3][0]?.ct?.fa, '@')
  assert.equal(data[4][0]?.v, 0)
  assert.equal(typeof data[4][0]?.v, 'number')
  assert.equal(data[5][0]?.v, '6222021234567890123')
  assert.equal(typeof data[5][0]?.v, 'string')
  assert.equal(data[6][0]?.f, '=IF(1=1,"","x")')
  assert.equal(data[6][0]?.v, '')
  assert.equal(data[6][0]?.m, '')
  assert.deepEqual(data[6][0]?.ct, { fa: 'General', t: 'g' })

  for (let i = 0; i < EXCEL_365_ERRORS.length; i += 1) {
    const err = EXCEL_365_ERRORS[i]
    assert.equal(data[10 + i][0]?.v, err, `in-memory ${err} v`)
    assert.equal(data[10 + i][0]?.m, err, `in-memory ${err} m`)
    assert.equal(data[10 + i][0]?.ct?.t, 'e', `in-memory ${err} ct.t`)
  }

  const sheets: Sheet[] = [
    {
      id: 'sheet-edit',
      name: 'EditRoundtrip',
      order: 0,
      status: 1,
      row: 30,
      column: 4,
      celldata: dataToCelldata(data),
    },
  ]

  const buffer = await sheetsToXlsxBuffer(sheets)

  // Inspect raw ExcelJS workbook to verify OOXML cell ValueTypes
  const wb = new ExcelJS.Workbook()
  await wb.xlsx.load(buffer as never)
  const ws = wb.getWorksheet('EditRoundtrip')
  assert.ok(ws, 'worksheet EditRoundtrip exists in exported XLSX')

  // EDIT-01: A1 ("42") -> ValueType.Number (2)
  const a1 = ws.getCell('A1')
  assert.equal(a1.type, ExcelJS.ValueType.Number, 'A1 exported as OOXML Number')
  assert.equal(a1.value, 42)

  // EDIT-02: A2 ("00123" under General) -> ValueType.Number (2), value 123
  const a2 = ws.getCell('A2')
  assert.equal(a2.type, ExcelJS.ValueType.Number, 'A2 exported as OOXML Number')
  assert.equal(a2.value, 123)

  // EDIT-03: A3 ("'00123") and A4 (@ format "00123") -> ValueType.String (3)
  const a3 = ws.getCell('A3')
  assert.equal(a3.type, ExcelJS.ValueType.String, 'A3 exported as OOXML String')
  assert.equal(a3.value, '00123')
  const a4 = ws.getCell('A4')
  assert.equal(a4.type, ExcelJS.ValueType.String, 'A4 exported as OOXML String')
  assert.equal(a4.value, '00123')

  // A5 ("0.00") -> ValueType.Number (2), value 0
  const a5 = ws.getCell('A5')
  assert.equal(a5.type, ExcelJS.ValueType.Number, 'A5 exported as OOXML Number')
  assert.equal(a5.value, 0)

  // A6 (19-digit bank card) -> ValueType.String (3), no precision loss
  const a6 = ws.getCell('A6')
  assert.equal(a6.type, ExcelJS.ValueType.String, 'A6 exported as OOXML String')
  assert.equal(a6.value, '6222021234567890123')

  // EDIT-07: A7 (=IF(1=1,"","x")) -> applyFortuneCellValue writes { formula, result: "" }
  // and OOXML emits t="str" with empty <v></v> (ExcelJS reload drops empty <v>, which xlsxBufferToSheets recovers)
  const directWb = new ExcelJS.Workbook()
  const directWs = directWb.addWorksheet('Direct')
  const directA1 = directWs.getCell('A1')
  applyFortuneCellValue(directA1, data[6][0])
  assert.equal(directA1.formula, 'IF(1=1,"","x")')
  assert.equal(directA1.result, '')

  const zip = await JSZip.loadAsync(buffer)
  const sheetXml = await zip.file('xl/worksheets/sheet1.xml')!.async('string')
  const a7Xml = sheetXml.match(/<c [^>]*r="A7"[^>]*>.*?<\/c>/)?.[0] ?? ''
  assert.ok(a7Xml.includes('t="str"'), `A7 XML should carry t="str": ${a7Xml}`)
  assert.ok(a7Xml.includes('<v></v>') || a7Xml.includes('<v/>'), `A7 XML should carry empty <v>: ${a7Xml}`)

  const a7 = ws.getCell('A7')
  assert.equal(a7.type, ExcelJS.ValueType.Formula, 'A7 exported as OOXML Formula')

  // EDIT-06: A11..A16 (Excel 365 errors) -> ValueType.Error (10)
  for (let i = 0; i < EXCEL_365_ERRORS.length; i += 1) {
    const err = EXCEL_365_ERRORS[i]
    const errCell: ExcelJS.Cell = ws.getCell(11 + i, 1)
    assert.equal(errCell.type, ExcelJS.ValueType.Error, `row ${11 + i} (${err}) exported as OOXML Error`)
    assert.deepEqual(errCell.value, { error: err }, `row ${11 + i} (${err}) error payload`)
  }

  // Reopen via xlsxBufferToSheets and verify memory <-> reopened consistency
  const reopened = await xlsxBufferToSheets(buffer)
  assert.equal(reopened.length, 1)
  const reopenedSheet = reopened[0]

  const r0 = getReopenedCell(reopenedSheet, 0, 0)
  assert.equal(typeof r0?.v, 'number')
  assert.equal(r0?.v, 42)
  assert.equal(r0?.m, '42')

  const r1 = getReopenedCell(reopenedSheet, 1, 0)
  assert.equal(typeof r1?.v, 'number')
  assert.equal(r1?.v, 123)
  assert.equal(r1?.m, '123')

  const r2 = getReopenedCell(reopenedSheet, 2, 0)
  assert.equal(typeof r2?.v, 'string')
  assert.equal(r2?.v, '00123')

  const r3 = getReopenedCell(reopenedSheet, 3, 0)
  assert.equal(typeof r3?.v, 'string')
  assert.equal(r3?.v, '00123')

  const r5 = getReopenedCell(reopenedSheet, 5, 0)
  assert.equal(typeof r5?.v, 'string')
  assert.equal(r5?.v, '6222021234567890123')

  const r6 = getReopenedCell(reopenedSheet, 6, 0)
  assert.equal(r6?.f, '=IF(1=1,"","x")')
  assert.equal(r6?.v, '')

  for (let i = 0; i < EXCEL_365_ERRORS.length; i += 1) {
    const err = EXCEL_365_ERRORS[i]
    const reopenedErr = getReopenedCell(reopenedSheet, 10 + i, 0)
    assert.equal(reopenedErr?.v, err, `reopened ${err} v`)
    assert.equal(reopenedErr?.m, err, `reopened ${err} m`)
    assert.equal(reopenedErr?.ct?.t, 'e', `reopened ${err} ct.t`)
  }
}

async function runNonCurrentSheetCalcChainSuite(
  label: string,
  mod: {
    api: {
      setCellValue: (
        ctx: unknown,
        row: number,
        col: number,
        value: unknown,
        cellInput?: unknown,
        options?: { id?: string },
      ) => void
      setCellValuesByRange: (
        ctx: unknown,
        data: unknown[][],
        range: { row: [number, number]; column: [number, number] },
        cellInput?: unknown,
        options?: { id?: string },
      ) => void
    }
    defaultContext: () => Record<string, unknown>
    FormulaCache: new () => Record<string, unknown>
    execFunctionGroup: (...args: unknown[]) => void
    groupValuesRefresh: (ctx: unknown) => void
  },
): Promise<void> {
  const ctx = mod.defaultContext()
  ctx.formulaCache = new mod.FormulaCache()
  ctx.currentSheetId = 'sheet-current'
  ctx.allowEdit = true
  const currentData = [
    [{ f: '=10+20', v: 30, m: '30', ct: { fa: 'General', t: 'n' } }],
    [{ f: '=5+5', v: 10, m: '10', ct: { fa: 'General', t: 'n' } }],
  ]
  const otherData = [
    [{ f: '=100+200', v: 300, m: '300', ct: { fa: 'General', t: 'n' } }],
    [{ f: '=50+50', v: 100, m: '100', ct: { fa: 'General', t: 'n' } }],
  ]
  const currentCalcChain = [
    { r: 0, c: 0, id: 'sheet-current', func: [true, 30, '=10+20'] },
    { r: 1, c: 0, id: 'sheet-current', func: [true, 10, '=5+5'] },
  ]
  const otherCalcChain = [
    { r: 0, c: 0, id: 'sheet-other', func: [true, 300, '=100+200'] },
    { r: 1, c: 0, id: 'sheet-other', func: [true, 100, '=50+50'] },
  ]
  const files = [
    {
      id: 'sheet-current',
      name: 'Current',
      status: 1,
      order: 0,
      row: 2,
      column: 1,
      data: currentData,
      calcChain: currentCalcChain,
      config: {},
    },
    {
      id: 'sheet-other',
      name: 'Other',
      status: 0,
      order: 1,
      row: 2,
      column: 1,
      data: otherData,
      calcChain: otherCalcChain,
      config: {},
    },
  ]
  ctx.luckysheetfile = files
  mod.execFunctionGroup(ctx, undefined, undefined, undefined, undefined, currentData, true)
  mod.groupValuesRefresh(ctx)

  // Overwrite (0,0) on non-current sheet-other via api.setCellValue with options.id
  mod.api.setCellValue(ctx, 0, 0, 42, null, { id: 'sheet-other' })
  assert.equal(otherData[0][0].v, 42, `${label}: non-current sheet cell (0,0) updated to 42`)
  assert.equal(
    files[1].calcChain.some((entry) => entry.r === 0 && entry.c === 0),
    false,
    `${label}: non-current sheet calcChain must remove (0,0)`,
  )
  assert.equal(
    files[0].calcChain.some((entry) => entry.r === 0 && entry.c === 0),
    true,
    `${label}: current sheet calcChain must retain (0,0)`,
  )

  // Overwrite (1,0) on non-current sheet-other via api.setCellValuesByRange with options.id
  mod.api.setCellValuesByRange(ctx, [[99]], { row: [1, 1], column: [0, 0] }, null, { id: 'sheet-other' })
  assert.equal(otherData[1][0].v, 99, `${label}: non-current sheet cell (1,0) updated to 99`)
  assert.equal(
    files[1].calcChain.length,
    0,
    `${label}: non-current sheet calcChain must be empty after overwriting both formulas`,
  )
  assert.equal(
    files[0].calcChain.length,
    2,
    `${label}: current sheet calcChain must remain untouched with both entries`,
  )
  assert.equal(currentData[0][0].f, '=10+20', `${label}: current sheet formula at (0,0) preserved`)
  assert.equal(currentData[1][0].f, '=5+5', `${label}: current sheet formula at (1,0) preserved`)
}

async function main(): Promise<void> {
  const esmCore = await import('@fortune-sheet/core')
  const cjsCore = require('@fortune-sheet/core') as {
    setCellValue: typeof setCellValue
    valueIsError: typeof valueIsError
    api: Parameters<typeof runNonCurrentSheetCalcChainSuite>[1]['api']
    defaultContext: Parameters<typeof runNonCurrentSheetCalcChainSuite>[1]['defaultContext']
    FormulaCache: Parameters<typeof runNonCurrentSheetCalcChainSuite>[1]['FormulaCache']
    execFunctionGroup: Parameters<typeof runNonCurrentSheetCalcChainSuite>[1]['execFunctionGroup']
    groupValuesRefresh: Parameters<typeof runNonCurrentSheetCalcChainSuite>[1]['groupValuesRefresh']
  }
  runBundleContractChecks('esm', { setCellValue, valueIsError })
  runBundleContractChecks('cjs', cjsCore)
  await runNonCurrentSheetCalcChainSuite('esm', esmCore as unknown as Parameters<typeof runNonCurrentSheetCalcChainSuite>[1])
  await runNonCurrentSheetCalcChainSuite('cjs', cjsCore)
  await runXlsxRoundtripSuite()
  console.log('excel setCellValue numeric, 365 error, and empty formula roundtrip tests passed')
}

main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
