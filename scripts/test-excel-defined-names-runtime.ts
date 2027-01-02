import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import ExcelJS from 'exceljs'
import JSZip from 'jszip'
import {
  api,
  defaultContext,
  deleteRowCol,
  ensureSheetIndex,
  execFunctionGroup,
  execfunction,
  getcellrange,
  getSheetIndex,
  groupValuesRefresh,
  insertRowCol,
  setCellValue,
  setFormulaCellInfoMap,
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

function hydrateSheet(sheet: Sheet, rows = 20, cols = 10): CellMatrix {
  const rCount = Math.max(sheet.row ?? rows, rows)
  const cCount = Math.max(sheet.column ?? cols, cols)
  const grid: CellMatrix = Array.from({ length: rCount }, () =>
    Array.from({ length: cCount }, () => null),
  )
  for (const item of sheet.celldata ?? []) {
    if (item.r >= 0 && item.r < rCount && item.c >= 0 && item.c < cCount) {
      grid[item.r][item.c] = item.v ?? null
    }
  }
  sheet.data = grid
  sheet.row = rCount
  sheet.column = cCount
  delete sheet.celldata
  return grid
}

function mountWorkbook(sheets: Sheet[]): Context {
  const ctx = defaultContext({} as Parameters<typeof defaultContext>[0])
  const cloned = structuredClone(sheets)
  ensureSheetIndex(cloned, () => `sheet_${Math.random().toString(36).slice(2)}`)
  ctx.luckysheetfile = cloned
  ctx.currentSheetId = cloned[0].id!
  ctx.groupValuesRefreshData = []
  ctx.allowEdit = true

  for (const sheet of cloned) {
    hydrateSheet(sheet)
  }
  for (const sheet of cloned) {
    if (sheet.calcChain?.length) {
      setFormulaCellInfoMap(ctx, sheet.calcChain, sheet.data)
    }
  }
  return ctx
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

async function readZipEntry(buffer: ArrayBuffer, entryPath: string): Promise<string> {
  const zip = await JSZip.loadAsync(buffer)
  const file = zip.file(entryPath)
  assert.ok(file, `missing ZIP entry: ${entryPath}`)
  return file.async('string')
}

async function buildRuntimeFixtureBuffer(): Promise<ArrayBuffer> {
  const wb = new ExcelJS.Workbook()
  const ws1 = wb.addWorksheet('Sheet1')
  ws1.getCell('A1').value = 10
  ws1.getCell('A2').value = 20
  ws1.getCell('A3').value = 30
  ws1.getCell('B1').value = 100
  ws1.getCell('D1').value = { formula: 'SUM(MyNums)', result: 60 }
  ws1.getCell('E1').value = { formula: 'B1*TaxRate', result: 20 }
  ws1.getCell('F1').value = { formula: 'DoubleNums', result: 120 }

  const ws2 = wb.addWorksheet('Sheet2')
  ws2.getCell('A1').value = 100
  ws2.getCell('B1').value = { formula: 'A1*TaxRate', result: 25 }
  ws2.getCell('C1').value = { formula: 'SUM(mynums)', result: 60 }

  const rawBuf = await wb.xlsx.writeBuffer()
  const zip = await JSZip.loadAsync(rawBuf)
  let workbookXml = await zip.file('xl/workbook.xml')!.async('string')
  workbookXml = workbookXml.replace(
    '</sheets>',
    '</sheets><definedNames>'
      + '<definedName name="MyNums">Sheet1!$A$1:$A$3</definedName>'
      + '<definedName name="BaseVal">Sheet1!$B$1</definedName>'
      + '<definedName name="DoubleNums">SUM(MyNums)*2</definedName>'
      + '<definedName name="TaxRate">0.2</definedName>'
      + '<definedName name="TaxRate" localSheetId="1">0.25</definedName>'
      + '</definedNames>',
  )
  zip.file('xl/workbook.xml', workbookXml)
  return asArrayBuffer(await zip.generateAsync({ type: 'arraybuffer' }))
}

async function testRuntimeEvalDependencyAndScoping(): Promise<void> {
  const fixture = await buildRuntimeFixtureBuffer()
  const imported = await xlsxBufferToSheetsWithMetadata(fixture)
  const ctx = mountWorkbook(imported.sheets)
  const sheet1 = ctx.luckysheetfile[0]
  const sheet2 = ctx.luckysheetfile[1]

  // 1. Direct evaluation of =SUM(MyNums) yields 60 and preserves formula text.
  const sumRes = execfunction(ctx, '=SUM(MyNums)', 0, 3, sheet1.id!)
  assert.equal(sumRes[1], 60)
  assert.equal(sumRes[2], '=SUM(MyNums)')

  // Global TaxRate on Sheet1 -> 100 * 0.2 = 20; local TaxRate on Sheet2 -> 100 * 0.25 = 25.
  const globalTaxRes = execfunction(ctx, '=B1*TaxRate', 0, 4, sheet1.id!)
  assert.equal(globalTaxRes[1], 20)
  assert.equal(globalTaxRes[2], '=B1*TaxRate')

  const localTaxRes = execfunction(ctx, '=A1*TaxRate', 0, 1, sheet2.id!)
  assert.equal(localTaxRes[1], 25)
  assert.equal(localTaxRes[2], '=A1*TaxRate')

  // Case-insensitive lookup on Sheet2: SUM(mynums) -> 60.
  const caseInsensitiveRes = execfunction(ctx, '=SUM(mynums)', 0, 2, sheet2.id!)
  assert.equal(caseInsensitiveRes[1], 60)

  // Nested defined name DoubleNums -> 120.
  const nestedRes = execfunction(ctx, '=DoubleNums', 0, 5, sheet1.id!)
  assert.equal(nestedRes[1], 120)

  // 2. Edit Sheet1!A1 = 100 -> D1 (=SUM(MyNums)), F1 (=DoubleNums), and Sheet2!C1 auto-recalc!
  editCellAndRecalc(ctx, sheet1.id!, 0, 0, 100)
  assert.equal(sheet1.data?.[0]?.[3]?.v, 150)
  assert.equal(sheet1.data?.[0]?.[3]?.f, '=SUM(MyNums)', 'cell.f must remain unexpanded')
  assert.equal(sheet1.data?.[0]?.[5]?.v, 300)
  assert.equal(sheet1.data?.[0]?.[5]?.f, '=DoubleNums', 'nested defined name cell.f must remain unexpanded')
  assert.equal(sheet2.data?.[0]?.[2]?.v, 150)
  assert.equal(sheet2.data?.[0]?.[2]?.f, '=SUM(mynums)')
}

async function testRowInsertRenameAndExportSync(): Promise<void> {
  const fixture = await buildRuntimeFixtureBuffer()
  const imported = await xlsxBufferToSheetsWithMetadata(fixture)
  const ctx = mountWorkbook(imported.sheets)
  const sheet1 = ctx.luckysheetfile[0]

  // Update Sheet1!A1 to 100 first so expected sum is 150.
  editCellAndRecalc(ctx, sheet1.id!, 0, 0, 100)
  assert.equal(sheet1.data?.[0]?.[3]?.v, 150)

  // Insert 1 row at top (index 0, lefttop) on Sheet1.
  insertRowCol(ctx, { type: 'row', index: 0, count: 1, direction: 'lefttop', id: sheet1.id! })

  // D1 moved to D2, still keeps =SUM(MyNums) and evaluates to 150 using shifted Sheet1!$A$2:$A$4.
  assert.equal(sheet1.data?.[1]?.[3]?.f, '=SUM(MyNums)')
  assert.equal(sheet1.data?.[1]?.[3]?.v, 150)

  // Rename Sheet1 -> Revenue via programmatic API.
  api.setSheetName(ctx, 'Revenue', { id: sheet1.id! })
  assert.equal(sheet1.name, 'Revenue')

  // Runtime eval after rename must still work (defined names rewritten to Revenue!...).
  const afterRenameEval = execfunction(ctx, '=SUM(MyNums)', 1, 3, sheet1.id!)
  assert.equal(afterRenameEval[1], 150)

  // Subsequent edit on Revenue!A2 (was A1) must still propagate to D2!
  editCellAndRecalc(ctx, sheet1.id!, 1, 0, 200)
  assert.equal(sheet1.data?.[1]?.[3]?.v, 250)

  // Export even while passing stale import-time workbookMetadata (mirrors ExcelEditor save path).
  const exported = await sheetsToXlsxBuffer(ctx.luckysheetfile, {
    workbookMetadata: imported.workbookMetadata,
  })
  const wbXml = await readZipEntry(exported, 'xl/workbook.xml')
  assert.match(wbXml, /<definedName name="MyNums">Revenue!\$A\$2:\$A\$4<\/definedName>/)
  assert.match(wbXml, /<definedName name="BaseVal">Revenue!\$B\$2<\/definedName>/)
  assert.match(wbXml, /<definedName name="TaxRate">0\.2<\/definedName>/)
  assert.match(wbXml, /<definedName name="TaxRate" localSheetId="1">0\.25<\/definedName>/)

  // Verify deleting a row inside MyNums (row index 2 -> holds 20) shrinks range & recalcs D2!
  deleteRowCol(ctx, { type: 'row', start: 2, end: 2, id: sheet1.id! })
  assert.equal(sheet1.data?.[1]?.[3]?.f, '=SUM(MyNums)')
  assert.equal(sheet1.data?.[1]?.[3]?.v, 230, 'deleting row with 20 must recalc 250 -> 230')
  const exportedAfterDel = await sheetsToXlsxBuffer(ctx.luckysheetfile, {
    workbookMetadata: imported.workbookMetadata,
  })
  const wbXmlAfterDel = await readZipEntry(exportedAfterDel, 'xl/workbook.xml')
  assert.match(wbXmlAfterDel, /<definedName name="MyNums">Revenue!\$A\$2:\$A\$3<\/definedName>/)

  // Verify deleting the row of BaseVal (row index 1 -> Revenue!$B$2) turns BaseVal into #REF!.
  deleteRowCol(ctx, { type: 'row', start: 1, end: 1, id: sheet1.id! })
  const deletedBaseEval = execfunction(ctx, '=BaseVal*2', 0, 0, sheet1.id!)
  assert.equal(deletedBaseEval[1], '#REF!')
}

function testLexicalSafetyCyclesAndUnknownNames(): void {
  const ctx = defaultContext({} as Parameters<typeof defaultContext>[0])
  const sheets: Sheet[] = [
    {
      id: 's1',
      name: 'MyNums',
      order: 0,
      row: 10,
      column: 10,
      data: Array.from({ length: 10 }, () => Array.from({ length: 10 }, () => null)),
      calcChain: [],
    },
  ]
  sheets[0].data![0][0] = { v: 7, m: '7', ct: { fa: 'General', t: 'n' } }
  sheets[0].data![1][0] = { v: 13, m: '13', ct: { fa: 'General', t: 'n' } }
  ctx.luckysheetfile = sheets
  ctx.currentSheetId = 's1'
  ctx.groupValuesRefreshData = []
  ;(ctx as Context & { workbookMetadata?: { definedNames: Array<{ name: string; formula: string }> } }).workbookMetadata = {
    definedNames: [
      { name: 'MyNums', formula: 'MyNums!$A$1:$A$2' },
      { name: 'SUM', formula: '999' },
      { name: 'SelfLoop', formula: 'SelfLoop+1' },
      { name: 'CycleA', formula: 'CycleB+1' },
      { name: 'CycleB', formula: 'CycleA+1' },
      ...Array.from({ length: 20 }, (_, i) => ({
        name: `Chain${i}`,
        formula: i === 19 ? '1' : `Chain${i + 1}+1`,
      })),
    ],
  }

  // String literal must NOT expand.
  assert.equal(execfunction(ctx, '="MyNums"', 2, 0, 's1')[1], 'MyNums')

  // Sheet prefix `MyNums!A1` must NOT expand `MyNums`.
  assert.equal(execfunction(ctx, '=MyNums!A1', 2, 1, 's1')[1], 7)

  // Function call `SUM(...)` must NOT expand `SUM` defined name; `MyNums` inside args DOES expand.
  assert.equal(execfunction(ctx, '=SUM(MyNums)', 2, 2, 's1')[1], 20)

  // Unknown identifier must still yield #NAME? from formula-parser (no silent fallback).
  assert.equal(execfunction(ctx, '=UnknownDefinedName+1', 2, 3, 's1')[1], '#NAME?')

  // Self-reference, mutual cycle, and depth > 16 must return #NAME? directly.
  assert.equal(execfunction(ctx, '=SelfLoop', 2, 4, 's1')[1], '#NAME?')
  assert.equal(execfunction(ctx, '=CycleA', 2, 5, 's1')[1], '#NAME?')
  assert.equal(execfunction(ctx, '=Chain0', 2, 6, 's1')[1], '#NAME?')
}

function testDefinedNameCacheAndEscapedQuoteCacheKey(): void {
  const ctx = defaultContext({} as Parameters<typeof defaultContext>[0])
  const bobData: CellMatrix = [[{ v: 42, m: '42', ct: { fa: 'General', t: 'n' } }, { v: 10, m: '10', ct: { fa: 'General', t: 'n' } }]]
  const mainData: CellMatrix = [[{ v: 1, m: '1', ct: { fa: 'General', t: 'n' } }, null, null]]
  ctx.luckysheetfile = [
    { id: 's-main', name: 'Main', order: 0, row: 5, column: 5, data: mainData, calcChain: [] },
    { id: 's-bob', name: "Bob's Sheet", order: 1, row: 5, column: 5, data: bobData, calcChain: [] },
  ]
  ctx.currentSheetId = 's-main'
  ctx.groupValuesRefreshData = []
  const metaCtx = ctx as Context & {
    workbookMetadata?: { definedNames: Array<{ name: string; formula: string; localSheetId?: number }> }
    formulaCache: Context['formulaCache'] & {
      definedNameLookupCache?: { orderedSheetIds: string[]; bySheetId: Map<string, unknown> } | null
      cellTextToIndexList?: Record<string, unknown>
    }
  }
  metaCtx.workbookMetadata = {
    definedNames: [
      { name: 'BaseRef', formula: "'Bob''s Sheet'!$A$1" },
      { name: 'NestedRef', formula: 'BaseRef*2' },
      { name: 'LocalRate', formula: '10', localSheetId: 0 },
      { name: 'LocalRate', formula: '20', localSheetId: 1 },
    ],
  }

  // 1. Nested defined name expansion populates and reuses definedNameLookupCache
  assert.equal(execfunction(ctx, '=NestedRef+LocalRate', 0, 1, 's-main')[1], 94)
  const firstCache = metaCtx.formulaCache.definedNameLookupCache
  assert.ok(firstCache, 'definedNameLookupCache must be populated after expansion')
  assert.deepEqual(firstCache.orderedSheetIds, ['s-main', 's-bob'])

  assert.equal(execfunction(ctx, '=NestedRef+LocalRate', 0, 2, 's-bob')[1], 104)
  assert.equal(metaCtx.formulaCache.definedNameLookupCache, firstCache, 'same workbook state must reuse definedNameLookupCache')

  // 2. Modifying a defined name invalidates the cache automatically
  metaCtx.workbookMetadata.definedNames[2].formula = '30'
  assert.equal(execfunction(ctx, '=NestedRef+LocalRate', 0, 1, 's-main')[1], 114)
  const secondCache = metaCtx.formulaCache.definedNameLookupCache
  assert.notEqual(secondCache, firstCache, 'mutating definedNames entry must invalidate definedNameLookupCache')

  // 3. Reordering sheets invalidates definedNameLookupCache so localSheetId resolves to new order
  ctx.luckysheetfile[0].order = 1
  ctx.luckysheetfile[1].order = 0
  assert.equal(execfunction(ctx, '=LocalRate', 0, 1, 's-main')[1], 20)
  assert.notEqual(metaCtx.formulaCache.definedNameLookupCache, secondCache, 'reordering sheets must invalidate definedNameLookupCache')

  // 4. Escaped single-quote sheet name hits cellTextToIndexList cache consistently
  ctx.formulaCache.cellTextToIndexList = {}
  const escapedSingle = "'Bob''s Sheet'!A1"
  const escapedBackslash = "'Bob\\'s Sheet'!A1"
  // Populate via setFormulaCellInfo (calls getcellrange -> addToCellIndexList)
  mainData[0][1] = { v: 42, m: '42', f: `=${escapedSingle}`, ct: { fa: 'General', t: 'n' } }
  setFormulaCellInfoMap(ctx, [{ r: 0, c: 1, id: 's-main' }], mainData)
  const cacheMap = metaCtx.formulaCache.cellTextToIndexList ?? {}
  assert.ok("'Bob's Sheet'!A1" in cacheMap, "normalized key 'Bob's Sheet'!A1 must be stored in cellTextToIndexList")
  const cachedObj = cacheMap["'Bob's Sheet'!A1"]
  const dep1 = ctx.formulaCache.formulaCellInfoMap?.['r0c1is-main']?.formulaDependency?.[0]
  assert.equal(dep1, cachedObj, 'first escaped-quote ref must reference cached cellTextToIndexList entry')
  // Subsequent lookup via second formula with '' and direct getcellrange with \' must hit the exact cached object
  mainData[0][2] = { v: 42, m: '42', f: `=${escapedSingle}`, ct: { fa: 'General', t: 'n' } }
  setFormulaCellInfoMap(ctx, [{ r: 0, c: 2, id: 's-main' }], mainData)
  const dep2 = ctx.formulaCache.formulaCellInfoMap?.['r0c2is-main']?.formulaDependency?.[0]
  assert.equal(dep2, cachedObj, 'second escaped-quote formula must hit the same normalized cache entry')
  assert.equal(getcellrange(ctx, escapedSingle), cachedObj, "getcellrange with '' must hit normalized cache")
  assert.equal(getcellrange(ctx, escapedBackslash), cachedObj, "getcellrange with \\' must hit normalized cache")
}

function testBothCoreBundlesPatched(): void {
  for (const distFile of ['index.esm.js', 'index.js']) {
    const filePath = path.join(root, 'node_modules', '@fortune-sheet', 'core', 'dist', distFile)
    const content = readFileSync(filePath, 'utf8')
    assert.ok(content.includes('function expandDefinedNames(formula, sheetId, ctx)'), `${distFile} missing expandDefinedNames`)
    assert.ok(content.includes('function buildDefinedNameLookup(ctx, sheetId)'), `${distFile} missing buildDefinedNameLookup`)
    assert.ok(content.includes('function shiftDefinedNamesAfterRowCol('), `${distFile} missing shiftDefinedNamesAfterRowCol`)
    assert.ok(content.includes('function renameDefinedNamesSheetReferences('), `${distFile} missing renameDefinedNamesSheetReferences`)
    assert.ok(content.includes('function getOrBuildDefinedNameCache(ctx, definedNames)'), `${distFile} missing getOrBuildDefinedNameCache`)
    assert.ok(content.includes('function normalizeCellRangeCacheKey(txt)'), `${distFile} missing normalizeCellRangeCacheKey`)
  }
}

function testDefinedNamesIndexAndThreeD(): void {
  const ctx = defaultContext({} as Parameters<typeof defaultContext>[0])
  const makeGrid = (a1: number, a2: number, a3: number): CellMatrix => {
    const grid: CellMatrix = Array.from({ length: 6 }, () => Array.from({ length: 4 }, () => null))
    grid[0][0] = { v: a1, m: String(a1), ct: { fa: 'General', t: 'n' } }
    grid[1][0] = { v: a2, m: String(a2), ct: { fa: 'General', t: 'n' } }
    grid[2][0] = { v: a3, m: String(a3), ct: { fa: 'General', t: 'n' } }
    return grid
  }
  const sheets: Sheet[] = [
    { id: 's1', name: 'Sheet1', order: 0, row: 6, column: 4, data: makeGrid(10, 200, 30), calcChain: [] },
    { id: 's2', name: 'Sheet2', order: 1, row: 6, column: 4, data: makeGrid(20, 40, 60), calcChain: [] },
    { id: 's3', name: 'Sheet3', order: 2, row: 6, column: 4, data: makeGrid(30, 50, 70), calcChain: [] },
    { id: 's4', name: 'Summary', order: 3, row: 6, column: 4, data: makeGrid(0, 0, 0), calcChain: [] },
  ]
  sheets[3].data![0][1] = { f: '=PickSecond', v: 200, m: '200', ct: { fa: 'General', t: 'n' } }
  sheets[3].data![1][1] = { f: '=SUM(AllFirst)', v: 60, m: '60', ct: { fa: 'General', t: 'n' } }
  sheets[3].calcChain = [
    { r: 0, c: 1, id: 's4', func: [true, 200, '=PickSecond'] },
    { r: 1, c: 1, id: 's4', func: [true, 60, '=SUM(AllFirst)'] },
  ]

  ctx.luckysheetfile = sheets
  ctx.currentSheetId = 's4'
  ctx.groupValuesRefreshData = []
  ctx.allowEdit = true
  ;(ctx as Context & { workbookMetadata?: { definedNames: Array<{ name: string; formula: string }> } }).workbookMetadata = {
    definedNames: [
      { name: 'PickSecond', formula: 'INDEX(Sheet1!$A$1:$A$3,2,1)' },
      { name: 'AllFirst', formula: 'Sheet1:Sheet3!$A$1' },
    ],
  }
  setFormulaCellInfoMap(ctx, sheets[3].calcChain, sheets[3].data)

  const infoMap = ctx.formulaCache.formulaCellInfoMap ?? {}
  assert.ok(infoMap['r0c1is4']?.formulaDependency?.length > 0, 'INDEX defined name must extract dependency')
  assert.equal(infoMap['r1c1is4']?.formulaDependency?.length, 3, '3D defined name must register all 3 sheet dependencies')

  // Initial eval matches expected values.
  assert.equal(execfunction(ctx, '=PickSecond', 0, 1, 's4')[1], 200)
  assert.equal(execfunction(ctx, '=SUM(AllFirst)', 1, 1, 's4')[1], 60)

  // Incremental edit on Sheet1!A2 -> PickSecond updates from 200 to 999.
  editCellAndRecalc(ctx, 's1', 1, 0, 999)
  assert.equal(sheets[3].data?.[0]?.[1]?.v, 999)
  assert.equal(
    sheets[3].data?.[0]?.[1]?.v,
    execfunction(ctx, '=PickSecond', 0, 1, 's4', undefined, false, true)[1],
    'INDEX defined name incremental recalc must match full recalc',
  )

  // Incremental edit on middle sheet Sheet2!A1 -> SUM(AllFirst) updates from 60 to 140.
  editCellAndRecalc(ctx, 's2', 0, 0, 100)
  assert.equal(sheets[3].data?.[1]?.[1]?.v, 140)
  assert.equal(
    sheets[3].data?.[1]?.[1]?.v,
    execfunction(ctx, '=SUM(AllFirst)', 1, 1, 's4', undefined, false, true)[1],
    '3D defined name incremental recalc must match full recalc',
  )
}

async function buildChartsheetDefinedNamesFixture(options: {
  worksheets: Array<{ name: string; value: number }>
  chartsheets: Array<{ name: string; sheetId: number; ordinal: number; fileName: string; relId: string }>
  definedNames: Array<{ name: string; localSheetId?: number; formula: string }>
}): Promise<ArrayBuffer> {
  const wb = new ExcelJS.Workbook()
  for (const wsDef of options.worksheets) {
    const ws = wb.addWorksheet(wsDef.name)
    ws.getCell('A1').value = wsDef.value
  }
  const rawBuf = await wb.xlsx.writeBuffer()
  const zip = await JSZip.loadAsync(rawBuf)

  let workbookXml = await zip.file('xl/workbook.xml')!.async('string')
  let workbookRelsXml = await zip.file('xl/_rels/workbook.xml.rels')!.async('string')
  let contentTypesXml = await zip.file('[Content_Types].xml')!.async('string')

  const sheetsContainerRe = /(<sheets\b[^>]*>)([\s\S]*?)(<\/sheets>)/i
  const containerMatch = sheetsContainerRe.exec(workbookXml)
  assert.ok(containerMatch, 'fixture workbook.xml must contain <sheets>')
  const sheetTagRe = /<sheet\b[^>]*\/>/gi
  const sheetTags = containerMatch[2].match(sheetTagRe) ?? []

  const sortedCharts = [...options.chartsheets].sort((a, b) => a.ordinal - b.ordinal)
  for (const cs of sortedCharts) {
    zip.file(
      `xl/chartsheets/${cs.fileName}`,
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        + '<chartsheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"/>',
    )
    const chartTag = `<sheet name="${cs.name}" sheetId="${cs.sheetId}" r:id="${cs.relId}"/>`
    const insertIdx = Math.max(0, Math.min(cs.ordinal, sheetTags.length))
    sheetTags.splice(insertIdx, 0, chartTag)
    workbookRelsXml = workbookRelsXml.replace(
      '</Relationships>',
      `<Relationship Id="${cs.relId}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/chartsheet" Target="chartsheets/${cs.fileName}"/></Relationships>`,
    )
    contentTypesXml = contentTypesXml.replace(
      '</Types>',
      `<Override PartName="/xl/chartsheets/${cs.fileName}" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.chartsheet+xml"/></Types>`,
    )
  }

  const definedNamesXml = options.definedNames
    .map((dn) => {
      const scopeAttr = dn.localSheetId !== undefined ? ` localSheetId="${dn.localSheetId}"` : ''
      return `<definedName name="${dn.name}"${scopeAttr}>${dn.formula}</definedName>`
    })
    .join('')

  workbookXml = workbookXml.replace(
    sheetsContainerRe,
    (_match, openTag: string, _inner: string, closeTag: string) =>
      `${openTag}${sheetTags.join('')}${closeTag}<definedNames>${definedNamesXml}</definedNames>`,
  )
  zip.file('xl/workbook.xml', workbookXml)
  zip.file('xl/_rels/workbook.xml.rels', workbookRelsXml)
  zip.file('[Content_Types].xml', contentTypesXml)
  return asArrayBuffer(await zip.generateAsync({ type: 'arraybuffer' }))
}

async function testChartsheetLocalSheetIdRoundTrip(): Promise<void> {
  // 1. Leading chartsheet (Chart1 at ordinal 0, DataSheet at ordinal 1): two-pass round-trip.
  const leadingFixture = await buildChartsheetDefinedNamesFixture({
    worksheets: [{ name: 'DataSheet', value: 100 }],
    chartsheets: [
      { name: 'Chart1', sheetId: 99, ordinal: 0, fileName: 'sheet1.xml', relId: 'rIdChart1' },
    ],
    definedNames: [
      { name: 'LocalTax', localSheetId: 1, formula: '0.15' },
      { name: '_xlnm.Print_Area', localSheetId: 1, formula: 'DataSheet!$A$1:$A$1' },
    ],
  })

  const pass1Import = await xlsxBufferToSheetsWithMetadata(leadingFixture)
  assert.equal(pass1Import.sheets.length, 1)
  assert.equal(pass1Import.sheets[0].name, 'DataSheet')
  assert.equal(pass1Import.definedNames?.length, 2)

  const pass1Export = await sheetsToXlsxBuffer(pass1Import.sheets, {
    workbookMetadata: pass1Import.workbookMetadata,
  })
  const pass1WbXml = await readZipEntry(pass1Export, 'xl/workbook.xml')
  const chartIdx = pass1WbXml.indexOf('name="Chart1"')
  const dataIdx = pass1WbXml.indexOf('name="DataSheet"')
  assert.ok(chartIdx >= 0 && dataIdx > chartIdx, 'Chart1 must precede DataSheet in exported <sheets>')
  assert.match(pass1WbXml, /<definedName name="LocalTax" localSheetId="1">0\.15<\/definedName>/)
  assert.match(
    pass1WbXml,
    /<definedName name="_xlnm\.Print_Area" localSheetId="1">DataSheet!\$A\$1:\$A\$1<\/definedName>/,
  )

  const pass2Import = await xlsxBufferToSheetsWithMetadata(pass1Export)
  const pass2Names = pass2Import.definedNames ?? []
  const localTax = pass2Names.find((n) => n.name === 'LocalTax')
  const printArea = pass2Names.find((n) => n.name === '_xlnm.Print_Area')
  assert.ok(localTax, 'Pass 2 re-import must preserve LocalTax')
  assert.equal(localTax.localSheetId, 0)
  assert.equal(localTax.localSheetRefName, 'DataSheet')
  assert.equal(localTax.formula, '0.15')
  assert.ok(printArea, 'Pass 2 re-import must preserve _xlnm.Print_Area')
  assert.equal(printArea.localSheetId, 0)
  assert.equal(printArea.localSheetRefName, 'DataSheet')
  assert.equal(printArea.formula, 'DataSheet!$A$1:$A$1')

  // 2. Rename DataSheet while leading chartsheet is preserved -> still maps to ordinal 1.
  const renamedSheets = structuredClone(pass1Import.sheets)
  renamedSheets[0].name = 'SalesSummary'
  const renamedExport = await sheetsToXlsxBuffer(renamedSheets, {
    workbookMetadata: pass1Import.workbookMetadata,
  })
  const renamedWbXml = await readZipEntry(renamedExport, 'xl/workbook.xml')
  assert.match(renamedWbXml, /<definedName name="LocalTax" localSheetId="1">0\.15<\/definedName>/)
  assert.match(
    renamedWbXml,
    /<definedName name="_xlnm\.Print_Area" localSheetId="1">SalesSummary!\$A\$1:\$A\$1<\/definedName>/,
  )
  const renamedReimport = await xlsxBufferToSheetsWithMetadata(renamedExport)
  assert.equal(renamedReimport.definedNames?.length, 2)
  assert.equal(renamedReimport.definedNames?.find((n) => n.name === 'LocalTax')?.localSheetRefName, 'SalesSummary')

  // 3. Multiple chartsheets (leading + middle) + XML-special-character sheet name.
  //    Final <sheets>: [ChartLead (0), R&D '26 (1), ChartMid (2), Summary (3)]
  const multiChartFixture = await buildChartsheetDefinedNamesFixture({
    worksheets: [
      { name: "R&D '26", value: 42 },
      { name: 'Summary', value: 84 },
    ],
    chartsheets: [
      { name: 'ChartLead', sheetId: 91, ordinal: 0, fileName: 'sheet1.xml', relId: 'rIdChartLead' },
      { name: 'ChartMid', sheetId: 92, ordinal: 2, fileName: 'sheet2.xml', relId: 'rIdChartMid' },
    ],
    definedNames: [
      { name: 'GlobalRate', formula: '0.05' },
      { name: 'RdLocal', localSheetId: 1, formula: "'R&amp;D ''26'!$A$1" },
      { name: 'SummaryLocal', localSheetId: 3, formula: 'Summary!$A$1' },
    ],
  })
  const multiImport = await xlsxBufferToSheetsWithMetadata(multiChartFixture)
  assert.equal(multiImport.sheets.length, 2)
  assert.equal(multiImport.definedNames?.length, 3)

  const multiExport = await sheetsToXlsxBuffer(multiImport.sheets, {
    workbookMetadata: multiImport.workbookMetadata,
  })
  const multiWbXml = await readZipEntry(multiExport, 'xl/workbook.xml')
  assert.match(multiWbXml, /<definedName name="GlobalRate">0\.05<\/definedName>/)
  assert.match(multiWbXml, /<definedName name="RdLocal" localSheetId="1">'R&amp;D ''26'!\$A\$1<\/definedName>/)
  assert.match(multiWbXml, /<definedName name="SummaryLocal" localSheetId="3">Summary!\$A\$1<\/definedName>/)

  const multiReimport = await xlsxBufferToSheetsWithMetadata(multiExport)
  const rdReimported = multiReimport.definedNames?.find((n) => n.name === 'RdLocal')
  const summaryReimported = multiReimport.definedNames?.find((n) => n.name === 'SummaryLocal')
  assert.equal(rdReimported?.localSheetId, 0)
  assert.equal(rdReimported?.localSheetRefName, "R&D '26")
  assert.equal(summaryReimported?.localSheetId, 1)
  assert.equal(summaryReimported?.localSheetRefName, 'Summary')
}

async function main(): Promise<void> {
  await testRuntimeEvalDependencyAndScoping()
  await testRowInsertRenameAndExportSync()
  testLexicalSafetyCyclesAndUnknownNames()
  testDefinedNameCacheAndEscapedQuoteCacheKey()
  testDefinedNamesIndexAndThreeD()
  testBothCoreBundlesPatched()
  await testChartsheetLocalSheetIdRoundTrip()
  console.log('excel definedNames runtime eval and structural sync tests passed')
}

main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
