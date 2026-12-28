import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import ExcelJS from 'exceljs'
import JSZip from 'jszip'
import {
  api,
  defaultContext,
  editSheetName,
  ensureSheetIndex,
  execFunctionGroup,
  execfunction,
  getSheetIndex,
  getcellrange,
  groupValuesRefresh,
  rewriteFormulaSheetNames,
  setCellValue,
  setFormulaCellInfoMap,
  type Cell,
  type CellMatrix,
  type Context,
  type Sheet,
} from '@fortune-sheet/core'
import {
  sheetsToXlsxBuffer,
  xlsxBufferToSheetsWithMetadata,
} from '../src/lightweight-office/utils/xlsx-convert'
import { asArrayBuffer } from '../src/lightweight-office/utils/xlsx-coordinates'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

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

function hydrateSheetMatrix(sheet: Sheet, rows = 20, cols = 10): CellMatrix {
  const matrix: CellMatrix = Array.from({ length: rows }, () =>
    Array.from({ length: cols }, () => null),
  )
  for (const item of sheet.celldata ?? []) {
    if (item.r >= 0 && item.r < rows && item.c >= 0 && item.c < cols) {
      matrix[item.r][item.c] = item.v ?? null
    }
  }
  sheet.data = matrix
  delete sheet.celldata
  return matrix
}

function mountWorkbook(sheets: Sheet[]): Context {
  const ctx = defaultContext({} as Parameters<typeof defaultContext>[0])
  const cloned: Sheet[] = structuredClone(sheets)
  ensureSheetIndex(cloned, () => `sheet_${Math.random().toString(36).slice(2)}`)
  ctx.luckysheetfile = cloned
  ctx.currentSheetId = cloned[0].id!
  ctx.allowEdit = true

  for (const sheet of cloned) {
    hydrateSheetMatrix(sheet)
  }
  for (const sheet of cloned) {
    if (sheet.calcChain?.length) {
      setFormulaCellInfoMap(ctx, sheet.calcChain, sheet.data)
    }
  }
  return ctx
}

function createWorkbookFixture(): Sheet[] {
  return [
    {
      id: 'sheet-summary',
      name: 'Summary',
      order: 0,
      celldata: [
        { r: 0, c: 0, v: makeCell(30, '=Data!A1+Data!A2') },
        { r: 1, c: 0, v: makeCell(30, '=SUM(Data!A1:A2)') },
        { r: 2, c: 0, v: makeCell(100, "='My Data'!A1") },
        { r: 3, c: 0, v: makeCell(60, '=A1*2') },
        { r: 4, c: 0, v: makeCell('Data!A1', '="Data!A1"') },
        { r: 5, c: 0, v: makeCell('Say "Data!A1"', '="Say ""Data!A1"""') },
        { r: 6, c: 0, v: makeCell(999, '=Data2!A1') },
        { r: 7, c: 0, v: makeCell(10, '=data!A1') },
        { r: 8, c: 0, v: makeCell(42, '=表2!A1') },
      ],
      calcChain: [
        { r: 0, c: 0, id: 'sheet-summary', func: [true, 30, '=Data!A1+Data!A2'] },
        { r: 1, c: 0, id: 'sheet-summary', func: [true, 30, '=SUM(Data!A1:A2)'] },
        { r: 2, c: 0, id: 'sheet-summary', func: [true, 100, "='My Data'!A1"] },
        { r: 3, c: 0, id: 'sheet-summary', func: [true, 60, '=A1*2'] },
        { r: 4, c: 0, id: 'sheet-summary', func: [true, 'Data!A1', '="Data!A1"'] },
        { r: 5, c: 0, id: 'sheet-summary', func: [true, 'Say "Data!A1"', '="Say ""Data!A1"""'] },
        { r: 6, c: 0, id: 'sheet-summary', func: [true, 999, '=Data2!A1'] },
        { r: 7, c: 0, id: 'sheet-summary', func: [true, 10, '=data!A1'] },
        { r: 8, c: 0, id: 'sheet-summary', func: [true, 42, '=表2!A1'] },
      ],
    },
    {
      id: 'sheet-data',
      name: 'Data',
      order: 1,
      celldata: [
        { r: 0, c: 0, v: makeCell(10) },
        { r: 1, c: 0, v: makeCell(20) },
      ],
    },
    {
      id: 'sheet-my-data',
      name: 'My Data',
      order: 2,
      celldata: [{ r: 0, c: 0, v: makeCell(100) }],
    },
    {
      id: 'sheet-data2',
      name: 'Data2',
      order: 3,
      celldata: [{ r: 0, c: 0, v: makeCell(999) }],
    },
    {
      id: 'sheet-cjk',
      name: '表2',
      order: 4,
      celldata: [{ r: 0, c: 0, v: makeCell(42) }],
    },
  ]
}

function makeEditable(oldText: string, nextText: string): HTMLSpanElement {
  return {
    innerText: nextText,
    dataset: { oldText },
  } as unknown as HTMLSpanElement
}

function evalFormula(ctx: Context, formula: string, sheetId: string): unknown {
  const [, result] = execfunction(
    ctx,
    formula,
    undefined as unknown as number,
    undefined as unknown as number,
    sheetId,
  )
  return result
}

function editCellAndRecalc(
  ctx: Context,
  sheetId: string,
  r: number,
  c: number,
  nextValue: number,
): void {
  const idx = getSheetIndex(ctx, sheetId)!
  const data = ctx.luckysheetfile[idx].data!
  setCellValue(ctx, r, c, data, nextValue)
  execFunctionGroup(ctx, r, c, nextValue, sheetId, data)
  groupValuesRefresh(ctx)
}

function assertSummaryAfterPrimaryRenames(ctx: Context): void {
  const summary = ctx.luckysheetfile[0]
  const data = summary.data!

  // Rewritten formulas & preserved numeric values
  assert.equal(data[0][0]?.f, "='Sales Q1'!A1+'Sales Q1'!A2")
  assert.equal(data[0][0]?.v, 30)
  assert.equal(evalFormula(ctx, data[0][0]!.f!, summary.id!), 30)

  assert.equal(data[1][0]?.f, "=SUM('Sales Q1'!A1:A2)")
  assert.equal(data[1][0]?.v, 30)
  assert.equal(evalFormula(ctx, data[1][0]!.f!, summary.id!), 30)

  assert.equal(data[2][0]?.f, "='O''Brien'!A1")
  assert.equal(data[2][0]?.v, 100)
  assert.equal(evalFormula(ctx, data[2][0]!.f!, summary.id!), 100)

  // Downstream dependent cell remains valid
  assert.equal(data[3][0]?.f, '=A1*2')
  assert.equal(data[3][0]?.v, 60)

  // Guardrails: double-quoted string literals and substring sheet names untouched
  assert.equal(data[4][0]?.f, '="Data!A1"')
  assert.equal(data[5][0]?.f, '="Say ""Data!A1"""')
  assert.equal(data[6][0]?.f, '=Data2!A1')
  assert.equal(data[6][0]?.v, 999)
  assert.equal(evalFormula(ctx, data[6][0]!.f!, summary.id!), 999)

  // Case-insensitive reference rewritten
  assert.equal(data[7][0]?.f, "='Sales Q1'!A1")
  assert.equal(data[7][0]?.v, 10)

  // calcChain synced
  const findCalc = (r: number, c: number) =>
    summary.calcChain?.find((entry) => entry.r === r && entry.c === c)
  assert.equal(findCalc(0, 0)?.func?.[2], "='Sales Q1'!A1+'Sales Q1'!A2")
  assert.equal(findCalc(0, 0)?.func?.[1], 30)
  assert.equal(findCalc(1, 0)?.func?.[2], "=SUM('Sales Q1'!A1:A2)")
  assert.equal(findCalc(1, 0)?.func?.[1], 30)
  assert.equal(findCalc(2, 0)?.func?.[2], "='O''Brien'!A1")
  assert.equal(findCalc(2, 0)?.func?.[1], 100)
  assert.equal(findCalc(4, 0)?.func?.[2], '="Data!A1"')
  assert.equal(findCalc(6, 0)?.func?.[2], '=Data2!A1')
  assert.equal(findCalc(7, 0)?.func?.[2], "='Sales Q1'!A1")

  // formulaCache rebuilt with updated dependencies
  const infoMap = ctx.formulaCache.formulaCellInfoMap ?? {}
  const a1Info = infoMap[`r0c0i${summary.id}`]
  assert.ok(a1Info, 'Summary!A1 must remain registered in formulaCellInfoMap')
  assert.equal(a1Info.calc_funcStr, "='Sales Q1'!A1+'Sales Q1'!A2")
  assert.ok(
    a1Info.formulaDependency.some((dep) => dep.sheetId === 'sheet-data'),
    'Summary!A1 dependency must still point to sheet-data after rename',
  )

  // Subsequent edit on renamed sheet triggers live recalculation without #REF!
  editCellAndRecalc(ctx, 'sheet-data', 0, 0, 50)
  assert.equal(data[0][0]?.v, 70)
  assert.equal(data[1][0]?.v, 70)
  assert.equal(data[3][0]?.v, 140)
  assert.equal(data[7][0]?.v, 50)
}

async function runProbeP5ThreeDSheetRefs(): Promise<void> {
  // P5a: Opening and renaming a workbook with =SUM(Sheet1:Sheet3!A1) must not crash in getcellrange.
  const sheet1To3Fixture: Sheet[] = [
    {
      id: 'sheet-summary-3d',
      name: 'Summary',
      order: 0,
      celldata: [
        { r: 0, c: 0, v: makeCell(60, '=SUM(Sheet1:Sheet3!A1)') },
      ],
      calcChain: [
        { r: 0, c: 0, id: 'sheet-summary-3d', func: [true, 60, '=SUM(Sheet1:Sheet3!A1)'] },
      ],
    },
    { id: 'sheet-1', name: 'Sheet1', order: 1, celldata: [{ r: 0, c: 0, v: makeCell(10) }] },
    { id: 'sheet-2', name: 'Sheet2', order: 2, celldata: [{ r: 0, c: 0, v: makeCell(20) }] },
    { id: 'sheet-3', name: 'Sheet3', order: 3, celldata: [{ r: 0, c: 0, v: makeCell(30) }] },
  ]
  const ctx3d = mountWorkbook(sheet1To3Fixture)

  // Direct getcellrange calls on 3D references return null cleanly instead of throwing.
  assert.equal(getcellrange(ctx3d, 'Sheet1:Sheet3!A1'), null)
  assert.equal(getcellrange(ctx3d, "'Sheet 1:Sheet 3'!A1"), null)
  assert.equal(getcellrange(ctx3d, "'Sheet 1':'Sheet 3'!A1"), null)
  assert.equal(getcellrange(ctx3d, 'Alpha:Gamma!A1:B2'), null)

  // Renaming Sheet1 and Sheet3 via editSheetName must not crash and must produce valid Excel 3D syntax.
  ctx3d.currentSheetId = 'sheet-1'
  editSheetName(ctx3d, makeEditable('Sheet1', 'Sheet 1'))
  assert.equal(ctx3d.luckysheetfile[0].data![0][0]?.f, "=SUM('Sheet 1:Sheet3'!A1)")
  ctx3d.currentSheetId = 'sheet-3'
  editSheetName(ctx3d, makeEditable('Sheet3', 'Sheet 3'))
  assert.equal(ctx3d.luckysheetfile[0].data![0][0]?.f, "=SUM('Sheet 1:Sheet 3'!A1)")

  // P5b: =SUM(Alpha:Gamma!A1) renamed sequentially on both ends -> =SUM('Alpha New:Gamma New'!A1)
  const alphaGammaFixture: Sheet[] = [
    {
      id: 'sheet-sum-ag',
      name: 'Summary',
      order: 0,
      celldata: [
        { r: 0, c: 0, v: makeCell(30, '=SUM(Alpha:Gamma!A1)') },
        { r: 1, c: 0, v: makeCell(30, '=SUM(Alpha!A1:Alpha!A2)') },
        { r: 2, c: 0, v: makeCell(30, '=SUM(Alpha!$A1:Alpha!$A2)') },
      ],
      calcChain: [
        { r: 0, c: 0, id: 'sheet-sum-ag', func: [true, 30, '=SUM(Alpha:Gamma!A1)'] },
        { r: 1, c: 0, id: 'sheet-sum-ag', func: [true, 30, '=SUM(Alpha!A1:Alpha!A2)'] },
        { r: 2, c: 0, id: 'sheet-sum-ag', func: [true, 30, '=SUM(Alpha!$A1:Alpha!$A2)'] },
      ],
    },
    { id: 'sheet-alpha', name: 'Alpha', order: 1, celldata: [{ r: 0, c: 0, v: makeCell(10) }, { r: 1, c: 0, v: makeCell(20) }] },
    { id: 'sheet-beta', name: 'Beta', order: 2, celldata: [{ r: 0, c: 0, v: makeCell(10) }] },
    { id: 'sheet-gamma', name: 'Gamma', order: 3, celldata: [{ r: 0, c: 0, v: makeCell(10) }] },
  ]

  // UI editSheetName path (Alpha -> Alpha New, then Gamma -> Gamma New)
  const agUiCtx = mountWorkbook(alphaGammaFixture)
  agUiCtx.currentSheetId = 'sheet-alpha'
  editSheetName(agUiCtx, makeEditable('Alpha', 'Alpha New'))
  assert.equal(agUiCtx.luckysheetfile[0].data![0][0]?.f, "=SUM('Alpha New:Gamma'!A1)")
  assert.equal(agUiCtx.luckysheetfile[0].data![1][0]?.f, "=SUM('Alpha New'!A1:'Alpha New'!A2)")
  assert.equal(agUiCtx.luckysheetfile[0].data![2][0]?.f, "=SUM('Alpha New'!$A1:'Alpha New'!$A2)")

  agUiCtx.currentSheetId = 'sheet-gamma'
  editSheetName(agUiCtx, makeEditable('Gamma', 'Gamma New'))
  assert.equal(agUiCtx.luckysheetfile[0].data![0][0]?.f, "=SUM('Alpha New:Gamma New'!A1)")
  assert.equal(agUiCtx.luckysheetfile[0].calcChain?.[0]?.func?.[2], "=SUM('Alpha New:Gamma New'!A1)")

  // Renaming to names with internal single quotes and back to simple unquoted names
  agUiCtx.currentSheetId = 'sheet-alpha'
  editSheetName(agUiCtx, makeEditable('Alpha New', "O'Brien"))
  assert.equal(agUiCtx.luckysheetfile[0].data![0][0]?.f, "=SUM('O''Brien:Gamma New'!A1)")

  editSheetName(agUiCtx, makeEditable("O'Brien", 'Alpha2'))
  agUiCtx.currentSheetId = 'sheet-gamma'
  editSheetName(agUiCtx, makeEditable('Gamma New', 'Gamma2'))
  assert.equal(agUiCtx.luckysheetfile[0].data![0][0]?.f, '=SUM(Alpha2:Gamma2!A1)')

  // API setSheetName path (reverse order: Gamma first, then Alpha)
  const agApiCtx = mountWorkbook(alphaGammaFixture)
  api.setSheetName(agApiCtx, 'Gamma New', { id: 'sheet-gamma' })
  assert.equal(agApiCtx.luckysheetfile[0].data![0][0]?.f, "=SUM('Alpha:Gamma New'!A1)")
  api.setSheetName(agApiCtx, 'Alpha New', { id: 'sheet-alpha' })
  assert.equal(agApiCtx.luckysheetfile[0].data![0][0]?.f, "=SUM('Alpha New:Gamma New'!A1)")

  // Unified helper direct checks (non-canonical quoted 3D forms, external workbook guardrails, string literals)
  assert.equal(
    rewriteFormulaSheetNames(
      "SUM('Alpha':'Gamma'!$A$1)+SUM('[Book.xlsx]Alpha:Gamma'!$A$1)",
      new Map([['Alpha', 'Alpha New'], ['Gamma', 'Gamma New']]),
    ),
    "SUM('Alpha New:Gamma New'!$A$1)+SUM('[Book.xlsx]Alpha:Gamma'!$A$1)",
  )
  assert.equal(
    rewriteFormulaSheetNames(
      '="Alpha:Gamma!A1"',
      new Map([['Alpha', 'Alpha New'], ['Gamma', 'Gamma New']]),
    ),
    '="Alpha:Gamma!A1"',
  )

  // P5c: Defined name Span3D=SUM(Alpha:Gamma!$A$1) round-trip export after renaming Alpha & Gamma
  const wb = new ExcelJS.Workbook()
  const wsSummary = wb.addWorksheet('Summary')
  wsSummary.getCell('A1').value = { formula: 'SUM(Alpha:Gamma!A1)', result: 30 }
  const wsAlpha = wb.addWorksheet('Alpha')
  wsAlpha.getCell('A1').value = 10
  const wsBeta = wb.addWorksheet('Beta')
  wsBeta.getCell('A1').value = 10
  const wsGamma = wb.addWorksheet('Gamma')
  wsGamma.getCell('A1').value = 10

  const rawBuf = await wb.xlsx.writeBuffer()
  const rawZip = await JSZip.loadAsync(rawBuf)
  const wbXmlEntry = rawZip.file('xl/workbook.xml')!
  const rawWbXml = await wbXmlEntry.async('string')
  rawZip.file(
    'xl/workbook.xml',
    rawWbXml.replace(
      '</sheets>',
      '</sheets><definedNames><definedName name="Span3D">SUM(Alpha:Gamma!$A$1)</definedName></definedNames>',
    ),
  )
  const fixtureBuf = asArrayBuffer(await rawZip.generateAsync({ type: 'arraybuffer' }))

  const { sheets, workbookMetadata } = await xlsxBufferToSheetsWithMetadata(fixtureBuf)
  const renamedSheets = structuredClone(sheets)
  renamedSheets.find((s) => s.name === 'Alpha')!.name = 'Alpha New'
  renamedSheets.find((s) => s.name === 'Gamma')!.name = 'Gamma New'

  const exportedBuf = await sheetsToXlsxBuffer(renamedSheets, { workbookMetadata })
  const exportedZip = await JSZip.loadAsync(exportedBuf)
  const exportedWbXml = await exportedZip.file('xl/workbook.xml')!.async('string')
  assert.match(
    exportedWbXml,
    /<definedName name="Span3D">SUM\('Alpha New:Gamma New'!\$A\$1\)<\/definedName>/,
    'Span3D defined name must rewrite 3D sheet span to valid quoted Excel syntax',
  )
}

async function run(): Promise<void> {
  // 1. UI path: editSheetName
  const uiCtx = mountWorkbook(createWorkbookFixture())
  uiCtx.currentSheetId = 'sheet-data'
  editSheetName(uiCtx, makeEditable('Data', 'Sales Q1'))
  assert.equal(uiCtx.luckysheetfile[1].name, 'Sales Q1')

  uiCtx.currentSheetId = 'sheet-my-data'
  editSheetName(uiCtx, makeEditable('My Data', "O'Brien"))
  assert.equal(uiCtx.luckysheetfile[2].name, "O'Brien")

  assertSummaryAfterPrimaryRenames(uiCtx)

  // Unicode & hyphen & cell-like token targets via editSheetName
  uiCtx.currentSheetId = 'sheet-cjk'
  editSheetName(uiCtx, makeEditable('表2', 'Q1-2026'))
  assert.equal(uiCtx.luckysheetfile[0].data![8][0]?.f, "='Q1-2026'!A1")
  assert.equal(uiCtx.luckysheetfile[0].data![8][0]?.v, 42)

  // Cell-like target name (e.g. Q1) must be quoted
  editSheetName(uiCtx, makeEditable('Q1-2026', 'Q1'))
  assert.equal(uiCtx.luckysheetfile[0].data![8][0]?.f, "='Q1'!A1")
  assert.equal(uiCtx.luckysheetfile[0].data![8][0]?.v, 42)

  // Simple Unicode target name does not require quotes
  editSheetName(uiCtx, makeEditable('Q1', '数据表'))
  assert.equal(uiCtx.luckysheetfile[0].data![8][0]?.f, '=数据表!A1')
  assert.equal(uiCtx.luckysheetfile[0].data![8][0]?.v, 42)

  // Existing editSheetName validation rules are preserved
  assert.throws(() => {
    editSheetName(uiCtx, makeEditable('数据表', ''))
  })
  assert.throws(() => {
    editSheetName(uiCtx, makeEditable('数据表', 'A'.repeat(32)))
  })
  assert.throws(() => {
    editSheetName(uiCtx, makeEditable('数据表', 'Bad:Name'))
  })
  const dupEditable = makeEditable('数据表', 'Summary')
  editSheetName(uiCtx, dupEditable)
  assert.equal(uiCtx.luckysheetfile[4].name, '数据表', 'duplicate sheet name must be rejected')
  assert.equal(dupEditable.innerText, '数据表')

  // 2. Programmatic API path: api.setSheetName
  const apiCtx = mountWorkbook(createWorkbookFixture())
  api.setSheetName(apiCtx, 'Sales Q1', { id: 'sheet-data' })
  api.setSheetName(apiCtx, "O'Brien", { id: 'sheet-my-data' })
  assertSummaryAfterPrimaryRenames(apiCtx)

  // 3. Probe P5: 3D cross-sheet reference crash safety & unified rename rewriting
  await runProbeP5ThreeDSheetRefs()

  // 4. Verify both ESM and CJS @fortune-sheet/core bundles contain the patched helpers
  for (const distFile of ['index.esm.js', 'index.js']) {
    const bundlePath = path.join(root, 'node_modules', '@fortune-sheet', 'core', 'dist', distFile)
    const source = readFileSync(bundlePath, 'utf8')
    assert.ok(
      source.includes('THREE_D_SHEET_REF_REGEXP'),
      `${distFile} must include THREE_D_SHEET_REF_REGEXP`,
    )
    assert.ok(
      source.includes('function formatSheetNameForFormula(name)'),
      `${distFile} must include formatSheetNameForFormula`,
    )
    assert.ok(
      source.includes('function rewriteFormulaSheetNames(formula, renamedSheets, options)'),
      `${distFile} must include rewriteFormulaSheetNames`,
    )
    assert.ok(
      source.includes('function rewriteFormulaSheetName(formula, oldName, newName)'),
      `${distFile} must include rewriteFormulaSheetName`,
    )
    assert.ok(
      source.includes('function renameSheetReferences(ctx, oldName, newName)'),
      `${distFile} must include renameSheetReferences`,
    )
  }

  console.log('test-excel-sheet-rename-formulas passed')
}

run().catch((err) => {
  console.error(err)
  process.exit(1)
})
