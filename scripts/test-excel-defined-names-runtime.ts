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
    assert.ok(content.includes('function isAtomicDefinedNameExpansion(text)'), `${distFile} missing isAtomicDefinedNameExpansion`)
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

async function testAtomicDefinedNameRangeOperatorAndPrecedence(): Promise<void> {
  const wb = new ExcelJS.Workbook()
  const ws1 = wb.addWorksheet('Sheet1')
  ws1.getCell('A1').value = 5
  ws1.getCell('A2').value = 10
  ws1.getCell('A3').value = 15
  ws1.getCell('C1').value = { formula: 'SUM(StartCell:EndCell)', result: 0 }
  ws1.getCell('C2').value = { formula: 'SUM(StartCell:A3)', result: 0 }
  ws1.getCell('C3').value = { formula: 'AVERAGE(StartCell:EndCell)', result: 0 }
  ws1.getCell('C4').value = { formula: 'COUNT(StartCell:EndCell)', result: 0 }
  ws1.getCell('C5').value = { formula: 'SUM(UnqStart:UnqEnd)', result: 0 }
  ws1.getCell('C6').value = { formula: 'ExprSum*2', result: 0 }
  ws1.getCell('C7').value = { formula: '100-DiffExpr', result: 0 }
  ws1.getCell('C8').value = { formula: '10-NegCell', result: 0 }
  ws1.getCell('C9').value = { formula: 'SUM(AliasStart:EndCell)', result: 0 }

  const wsCn = wb.addWorksheet('数据表')
  wsCn.getCell('A1').value = 10
  wsCn.getCell('A2').value = 20
  wsCn.getCell('A3').value = 30
  wsCn.getCell('B1').value = { formula: 'SUM(起点:终点)', result: 0 }

  const wsQuote = wb.addWorksheet("O'Brien")
  wsQuote.getCell('A1').value = 2
  wsQuote.getCell('A2').value = 4
  wsQuote.getCell('A3').value = 6
  wsQuote.getCell('B1').value = { formula: 'SUM(OBStart:OBEnd)', result: 0 }

  const wsPlus = wb.addWorksheet('Q1+Q2')
  wsPlus.getCell('A1').value = 7
  wsPlus.getCell('A2').value = 8
  wsPlus.getCell('A3').value = 9
  wsPlus.getCell('B1').value = { formula: 'SUM(QStart:QEnd)', result: 0 }

  const rawBuf = await wb.xlsx.writeBuffer()
  const zip = await JSZip.loadAsync(rawBuf)
  let workbookXml = await zip.file('xl/workbook.xml')!.async('string')
  workbookXml = workbookXml.replace(
    '</sheets>',
    '</sheets><definedNames>'
      + '<definedName name="StartCell">Sheet1!$A$1</definedName>'
      + '<definedName name="EndCell">Sheet1!$A$3</definedName>'
      + '<definedName name="AliasStart">StartCell</definedName>'
      + '<definedName name="UnqStart">$A$1</definedName>'
      + '<definedName name="UnqEnd">$A$3</definedName>'
      + '<definedName name="起点">数据表!$A$1</definedName>'
      + '<definedName name="终点">数据表!$A$3</definedName>'
      + "<definedName name=\"OBStart\">'O''Brien'!$A$1</definedName>"
      + "<definedName name=\"OBEnd\">'O''Brien'!$A$3</definedName>"
      + "<definedName name=\"QStart\">'Q1+Q2'!$A$1</definedName>"
      + "<definedName name=\"QEnd\">'Q1+Q2'!$A$3</definedName>"
      + '<definedName name="ExprSum">Sheet1!$A$1+Sheet1!$A$2</definedName>'
      + '<definedName name="DiffExpr">Sheet1!$A$2-Sheet1!$A$1</definedName>'
      + '<definedName name="NegCell">-Sheet1!$A$1</definedName>'
      + '<definedName name="UnionRef">Sheet1!$A$1,Sheet1!$A$3</definedName>'
      + '</definedNames>',
  )
  zip.file('xl/workbook.xml', workbookXml)
  const fixtureBuf = asArrayBuffer(await zip.generateAsync({ type: 'arraybuffer' }))

  const imported = await xlsxBufferToSheetsWithMetadata(fixtureBuf)
  const ctx = mountWorkbook(imported.sheets)
  const sheet1 = ctx.luckysheetfile[0]
  const sheetCn = ctx.luckysheetfile[1]
  const sheetQuote = ctx.luckysheetfile[2]
  const sheetPlus = ctx.luckysheetfile[3]

  // 1. Direct evaluation of range-operator defined names (qualified, mixed, unqualified, Unicode, quoted).
  assert.equal(execfunction(ctx, '=SUM(StartCell:EndCell)', 0, 2, sheet1.id!)[1], 30)
  assert.equal(execfunction(ctx, '=SUM(StartCell:A3)', 1, 2, sheet1.id!)[1], 30)
  assert.equal(execfunction(ctx, '=AVERAGE(StartCell:EndCell)', 2, 2, sheet1.id!)[1], 10)
  assert.equal(execfunction(ctx, '=COUNT(StartCell:EndCell)', 3, 2, sheet1.id!)[1], 3)
  assert.equal(execfunction(ctx, '=SUM(UnqStart:UnqEnd)', 4, 2, sheet1.id!)[1], 30)
  assert.equal(execfunction(ctx, '=SUM(AliasStart:EndCell)', 8, 2, sheet1.id!)[1], 30)
  assert.equal(execfunction(ctx, '=SUM(起点:终点)', 0, 1, sheetCn.id!)[1], 60)
  assert.equal(execfunction(ctx, '=SUM(OBStart:OBEnd)', 0, 1, sheetQuote.id!)[1], 12)
  assert.equal(execfunction(ctx, '=SUM(QStart:QEnd)', 0, 1, sheetPlus.id!)[1], 24)

  // 2. Compound expressions preserve outer parentheses and operator precedence.
  assert.equal(execfunction(ctx, '=ExprSum*2', 5, 2, sheet1.id!)[1], 30, 'ExprSum*2 must evaluate (5+10)*2 = 30')
  assert.equal(execfunction(ctx, '=100-DiffExpr', 6, 2, sheet1.id!)[1], 95, '100-DiffExpr must evaluate 100-(10-5) = 95')
  assert.equal(execfunction(ctx, '=10-NegCell', 7, 2, sheet1.id!)[1], 15, '10-NegCell must evaluate 10-(-5) = 15')

  // Multi-area union must remain wrapped in parens so argument arity is not altered.
  assert.notEqual(
    execfunction(ctx, '=INDEX(UnionRef,1)', 9, 2, sheet1.id!)[1],
    execfunction(ctx, '=INDEX(Sheet1!$A$1,Sheet1!$A$3,1)', 9, 2, sheet1.id!)[1],
    'multi-area union defined name must stay parenthesized and not split into extra function arguments',
  )

  // 3. Incremental recalculation after editing A1 (5 -> 25) and middle cell A2 (10 -> 20).
  editCellAndRecalc(ctx, sheet1.id!, 0, 0, 25)
  assert.equal(sheet1.data?.[0]?.[2]?.v, 50)
  assert.equal(sheet1.data?.[0]?.[2]?.f, '=SUM(StartCell:EndCell)')
  assert.equal(sheet1.data?.[1]?.[2]?.v, 50)
  assert.equal(sheet1.data?.[1]?.[2]?.f, '=SUM(StartCell:A3)')
  assert.equal(sheet1.data?.[2]?.[2]?.v, (25 + 10 + 15) / 3)
  assert.equal(sheet1.data?.[3]?.[2]?.v, 3)
  assert.equal(sheet1.data?.[4]?.[2]?.v, 50)
  assert.equal(sheet1.data?.[5]?.[2]?.v, 70, 'ExprSum*2 after A1=25 must recalc (25+10)*2 = 70')
  assert.equal(sheet1.data?.[6]?.[2]?.v, 115, '100-DiffExpr after A1=25 must recalc 100-(10-25) = 115')
  assert.equal(sheet1.data?.[7]?.[2]?.v, 35, '10-NegCell after A1=25 must recalc 10-(-25) = 35')
  assert.equal(sheet1.data?.[8]?.[2]?.v, 50)

  editCellAndRecalc(ctx, sheet1.id!, 1, 0, 20)
  assert.equal(sheet1.data?.[0]?.[2]?.v, 60)
  assert.equal(sheet1.data?.[1]?.[2]?.v, 60)
  assert.equal(sheet1.data?.[2]?.[2]?.v, 20)
  assert.equal(sheet1.data?.[4]?.[2]?.v, 60)
  assert.equal(sheet1.data?.[5]?.[2]?.v, 90)

  // Also recalc Unicode sheet range after editing 数据表!A1 (10 -> 40).
  editCellAndRecalc(ctx, sheetCn.id!, 0, 0, 40)
  assert.equal(sheetCn.data?.[0]?.[1]?.v, 90)
  assert.equal(sheetCn.data?.[0]?.[1]?.f, '=SUM(起点:终点)')

  // 4. XLSX export and reopen must persist numeric cached <v> values (no #ERROR!).
  const exportedBuf = await sheetsToXlsxBuffer(ctx.luckysheetfile, {
    workbookMetadata: imported.workbookMetadata,
  })
  const sheet1Xml = await readZipEntry(exportedBuf, 'xl/worksheets/sheet1.xml')
  assert.ok(!sheet1Xml.includes('#ERROR!'), 'exported sheet1.xml must not contain #ERROR! cached values')
  assert.match(sheet1Xml, /<f>SUM\(StartCell:EndCell\)<\/f><v>60<\/v>/)
  assert.match(sheet1Xml, /<f>SUM\(StartCell:A3\)<\/f><v>60<\/v>/)
  assert.match(sheet1Xml, /<f>AVERAGE\(StartCell:EndCell\)<\/f><v>20<\/v>/)
  assert.match(sheet1Xml, /<f>COUNT\(StartCell:EndCell\)<\/f><v>3<\/v>/)
  assert.match(sheet1Xml, /<f>SUM\(UnqStart:UnqEnd\)<\/f><v>60<\/v>/)
  assert.match(sheet1Xml, /<f>ExprSum\*2<\/f><v>90<\/v>/)

  const reopened = await xlsxBufferToSheetsWithMetadata(exportedBuf)
  const reopenedCtx = mountWorkbook(reopened.sheets)
  const reopenedSheet1 = reopenedCtx.luckysheetfile[0]
  assert.equal(reopenedSheet1.data?.[0]?.[2]?.v, 60)
  assert.equal(reopenedSheet1.data?.[1]?.[2]?.v, 60)
  assert.equal(reopenedSheet1.data?.[2]?.[2]?.v, 20)
  assert.equal(reopenedSheet1.data?.[3]?.[2]?.v, 3)
  assert.equal(reopenedSheet1.data?.[4]?.[2]?.v, 60)
  assert.equal(reopenedSheet1.data?.[5]?.[2]?.v, 90)
}

async function main(): Promise<void> {
  await testRuntimeEvalDependencyAndScoping()
  await testRowInsertRenameAndExportSync()
  testLexicalSafetyCyclesAndUnknownNames()
  testDefinedNameCacheAndEscapedQuoteCacheKey()
  testDefinedNamesIndexAndThreeD()
  await testAtomicDefinedNameRangeOperatorAndPrecedence()
  testBothCoreBundlesPatched()
  console.log('excel definedNames runtime eval and structural sync tests passed')
}

main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
