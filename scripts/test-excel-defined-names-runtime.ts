import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import ExcelJS from 'exceljs'
import JSZip from 'jszip'
import { applyPatches, enablePatches, produceWithPatches } from 'immer'
import {
  api,
  defaultContext,
  deleteRowCol,
  deleteSheet,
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
    assert.ok(content.includes('function cloneLocalDefinedNamesForCopiedSheet('), `${distFile} missing cloneLocalDefinedNamesForCopiedSheet`)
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

async function buildCopySheetLocalDefinedNamesFixture(): Promise<ArrayBuffer> {
  const wb = new ExcelJS.Workbook()
  const ws1 = wb.addWorksheet('Sheet1')
  ws1.getCell('A1').value = 100
  ws1.getCell('B1').value = 0.2
  ws1.getCell('C1').value = { formula: 'A1*TaxRate', result: 20 }

  const ws2 = wb.addWorksheet('Sheet2')
  ws2.getCell('A1').value = 25
  ws2.getCell('B1').value = 0.25
  ws2.getCell('B2').value = 0.5
  ws2.getCell('C1').value = { formula: 'A1*TaxRate', result: 6.25 }
  ws2.getCell('D1').value = { formula: 'A1*LocalOnly', result: 12.5 }

  const rawBuf = await wb.xlsx.writeBuffer()
  const zip = await JSZip.loadAsync(rawBuf)
  let workbookXml = await zip.file('xl/workbook.xml')!.async('string')
  workbookXml = workbookXml.replace(
    '</sheets>',
    '</sheets><definedNames>'
      + '<definedName name="TaxRate">Sheet1!$B$1</definedName>'
      + '<definedName name="TaxRate" localSheetId="1">Sheet2!$B$1</definedName>'
      + '<definedName name="LocalOnly" localSheetId="1">Sheet2!$B$2</definedName>'
      + '</definedNames>',
  )
  zip.file('xl/workbook.xml', workbookXml)
  return asArrayBuffer(await zip.generateAsync({ type: 'arraybuffer' }))
}

interface WorkbookMetaCarrier {
  __waeWorkbookMetadata?: {
    definedNames?: Array<{
      name: string
      formula: string
      localSheetId?: number
      localSheetRefId?: string
      localSheetRefName?: string
    }>
    importedSheetNames?: Record<string, string>
  }
}

async function testCopySheetLocalDefinedNamesLifecycle(): Promise<void> {
  const fixture = await buildCopySheetLocalDefinedNamesFixture()

  // 1. Pre-save runtime evaluation and independent cell edit recalculation
  {
    const imported = await xlsxBufferToSheetsWithMetadata(fixture)
    const ctx = mountWorkbook(imported.sheets)
    const sheet2 = ctx.luckysheetfile[1]
    assert.equal(sheet2.name, 'Sheet2')

    api.copySheet(ctx, sheet2.id!)
    const sheet2Copy = ctx.luckysheetfile.find((s) => s.name === 'Sheet2(Copy)')
    assert.ok(sheet2Copy && sheet2Copy.id, 'Sheet2(Copy) must be created')

    assert.equal(
      execfunction(ctx, '=A1*TaxRate', 0, 2, sheet2Copy.id)[1],
      6.25,
      'copied sheet must evaluate local TaxRate (6.25) rather than global TaxRate (5)',
    )
    assert.equal(
      execfunction(ctx, '=A1*LocalOnly', 0, 3, sheet2Copy.id)[1],
      12.5,
      'copied sheet must evaluate LocalOnly (12.5) rather than #NAME?',
    )

    editCellAndRecalc(ctx, sheet2Copy.id, 0, 1, 0.5)
    editCellAndRecalc(ctx, sheet2Copy.id, 0, 0, 100)
    assert.equal(sheet2Copy.data?.[0]?.[2]?.v, 50, 'copied sheet =A1*TaxRate must recalc to 50')
    assert.equal(sheet2Copy.data?.[0]?.[3]?.v, 50, 'copied sheet =A1*LocalOnly must recalc to 50')
    assert.equal(sheet2.data?.[0]?.[1]?.v, 0.25, 'source sheet B1 must remain 0.25')
    assert.equal(sheet2.data?.[0]?.[2]?.v, 6.25, 'source sheet =A1*TaxRate must remain 6.25')
  }

  // 2. Continuous structural edits isolation (insertRow on source vs insertRow on copy)
  {
    const importedA = await xlsxBufferToSheetsWithMetadata(fixture)
    const ctxA = mountWorkbook(importedA.sheets)
    const sheet2A = ctxA.luckysheetfile[1]
    api.copySheet(ctxA, sheet2A.id!)
    insertRowCol(ctxA, { type: 'row', index: 0, count: 2, direction: 'lefttop', id: sheet2A.id! })

    const exportedA = await sheetsToXlsxBuffer(ctxA.luckysheetfile, {
      workbookMetadata: importedA.workbookMetadata,
    })
    const wbXmlA = await readZipEntry(exportedA, 'xl/workbook.xml')
    assert.match(wbXmlA, /<definedName name="TaxRate" localSheetId="1">Sheet2!\$B\$3<\/definedName>/)
    assert.match(wbXmlA, /<definedName name="TaxRate" localSheetId="2">'Sheet2\(Copy\)'!\$B\$1<\/definedName>/)
    assert.match(wbXmlA, /<definedName name="LocalOnly" localSheetId="1">Sheet2!\$B\$4<\/definedName>/)
    assert.match(wbXmlA, /<definedName name="LocalOnly" localSheetId="2">'Sheet2\(Copy\)'!\$B\$2<\/definedName>/)

    const importedB = await xlsxBufferToSheetsWithMetadata(fixture)
    const ctxB = mountWorkbook(importedB.sheets)
    const sheet2B = ctxB.luckysheetfile[1]
    api.copySheet(ctxB, sheet2B.id!)
    const sheet2CopyB = ctxB.luckysheetfile.find((s) => s.name === 'Sheet2(Copy)')
    assert.ok(sheet2CopyB && sheet2CopyB.id)
    insertRowCol(ctxB, { type: 'row', index: 0, count: 2, direction: 'lefttop', id: sheet2CopyB.id })

    const exportedB = await sheetsToXlsxBuffer(ctxB.luckysheetfile, {
      workbookMetadata: importedB.workbookMetadata,
    })
    const wbXmlB = await readZipEntry(exportedB, 'xl/workbook.xml')
    assert.match(wbXmlB, /<definedName name="TaxRate" localSheetId="1">Sheet2!\$B\$1<\/definedName>/)
    assert.match(wbXmlB, /<definedName name="TaxRate" localSheetId="2">'Sheet2\(Copy\)'!\$B\$3<\/definedName>/)
    assert.match(wbXmlB, /<definedName name="LocalOnly" localSheetId="1">Sheet2!\$B\$2<\/definedName>/)
    assert.match(wbXmlB, /<definedName name="LocalOnly" localSheetId="2">'Sheet2\(Copy\)'!\$B\$4<\/definedName>/)
  }

  // 3. Delete source sheet & rename source sheet -> export -> reopen round-trip
  {
    const importedDel = await xlsxBufferToSheetsWithMetadata(fixture)
    const ctxDel = mountWorkbook(importedDel.sheets)
    const sheet2Del = ctxDel.luckysheetfile[1]
    api.copySheet(ctxDel, sheet2Del.id!)
    deleteSheet(ctxDel, sheet2Del.id!)

    const exportedDel = await sheetsToXlsxBuffer(ctxDel.luckysheetfile, {
      workbookMetadata: importedDel.workbookMetadata,
    })
    const wbXmlDel = await readZipEntry(exportedDel, 'xl/workbook.xml')
    assert.match(wbXmlDel, /<definedName name="TaxRate" localSheetId="1">'Sheet2\(Copy\)'!\$B\$1<\/definedName>/)
    assert.match(wbXmlDel, /<definedName name="LocalOnly" localSheetId="1">'Sheet2\(Copy\)'!\$B\$2<\/definedName>/)

    const reopenedDel = await xlsxBufferToSheetsWithMetadata(exportedDel)
    const ctxReopenedDel = mountWorkbook(reopenedDel.sheets)
    const copyReopenedDel = ctxReopenedDel.luckysheetfile.find((s) => s.name === 'Sheet2(Copy)')
    assert.ok(copyReopenedDel && copyReopenedDel.id)
    assert.equal(execfunction(ctxReopenedDel, '=A1*TaxRate', 0, 2, copyReopenedDel.id)[1], 6.25)
    assert.equal(execfunction(ctxReopenedDel, '=A1*LocalOnly', 0, 3, copyReopenedDel.id)[1], 12.5)

    const importedRen = await xlsxBufferToSheetsWithMetadata(fixture)
    const ctxRen = mountWorkbook(importedRen.sheets)
    const sheet2Ren = ctxRen.luckysheetfile[1]
    api.copySheet(ctxRen, sheet2Ren.id!)
    api.setSheetName(ctxRen, 'Sales', { id: sheet2Ren.id! })

    const exportedRen = await sheetsToXlsxBuffer(ctxRen.luckysheetfile, {
      workbookMetadata: importedRen.workbookMetadata,
    })
    const wbXmlRen = await readZipEntry(exportedRen, 'xl/workbook.xml')
    assert.match(wbXmlRen, /<definedName name="TaxRate" localSheetId="1">Sales!\$B\$1<\/definedName>/)
    assert.match(wbXmlRen, /<definedName name="TaxRate" localSheetId="2">'Sheet2\(Copy\)'!\$B\$1<\/definedName>/)
    assert.match(wbXmlRen, /<definedName name="LocalOnly" localSheetId="1">Sales!\$B\$2<\/definedName>/)
    assert.match(wbXmlRen, /<definedName name="LocalOnly" localSheetId="2">'Sheet2\(Copy\)'!\$B\$2<\/definedName>/)

    const reopenedRen = await xlsxBufferToSheetsWithMetadata(exportedRen)
    const ctxReopenedRen = mountWorkbook(reopenedRen.sheets)
    const salesReopened = ctxReopenedRen.luckysheetfile.find((s) => s.name === 'Sales')
    const copyReopenedRen = ctxReopenedRen.luckysheetfile.find((s) => s.name === 'Sheet2(Copy)')
    assert.ok(salesReopened && salesReopened.id && copyReopenedRen && copyReopenedRen.id)
    assert.equal(execfunction(ctxReopenedRen, '=A1*TaxRate', 0, 2, salesReopened.id)[1], 6.25)
    assert.equal(execfunction(ctxReopenedRen, '=A1*LocalOnly', 0, 3, salesReopened.id)[1], 12.5)
    assert.equal(execfunction(ctxReopenedRen, '=A1*TaxRate', 0, 2, copyReopenedRen.id)[1], 6.25)
    assert.equal(execfunction(ctxReopenedRen, '=A1*LocalOnly', 0, 3, copyReopenedRen.id)[1], 12.5)
  }

  // 4. Undo of copySheet via Immer transaction leaves no orphaned local defined names
  {
    enablePatches()
    const importedUndo = await xlsxBufferToSheetsWithMetadata(fixture)
    const baseCtx = mountWorkbook(importedUndo.sheets)
    const sheet2Id = baseCtx.luckysheetfile[1].id!
    const [afterCopyCtx, , inversePatches] = produceWithPatches(baseCtx, (draft) => {
      api.copySheet(draft, sheet2Id)
    })
    const copiedSheet = afterCopyCtx.luckysheetfile.find((s) => s.name === 'Sheet2(Copy)')
    assert.ok(copiedSheet && copiedSheet.id)
    const copiedSheetId = copiedSheet.id
    const carrierAfterCopy = afterCopyCtx.luckysheetfile[0] as unknown as WorkbookMetaCarrier
    const clonedAfterCopy = (carrierAfterCopy.__waeWorkbookMetadata?.definedNames ?? []).filter(
      (entry) => entry.localSheetRefId === copiedSheetId,
    )
    assert.equal(clonedAfterCopy.length, 2, 'copySheet must append 2 cloned local defined names')

    const undoneCtx = applyPatches(afterCopyCtx, inversePatches)
    assert.equal(
      undoneCtx.luckysheetfile.some((s) => s.id === copiedSheetId),
      false,
      'undo must remove copied sheet',
    )
    const carrierAfterUndo = undoneCtx.luckysheetfile[0] as unknown as WorkbookMetaCarrier
    const residualAfterUndo = (carrierAfterUndo.__waeWorkbookMetadata?.definedNames ?? []).filter(
      (entry) => entry.localSheetRefId === copiedSheetId,
    )
    assert.equal(
      residualAfterUndo.length,
      0,
      'undo of copySheet must roll back cloned local defined names without orphan entries',
    )
  }
}

async function main(): Promise<void> {
  await testRuntimeEvalDependencyAndScoping()
  await testRowInsertRenameAndExportSync()
  testLexicalSafetyCyclesAndUnknownNames()
  testDefinedNameCacheAndEscapedQuoteCacheKey()
  testDefinedNamesIndexAndThreeD()
  await testCopySheetLocalDefinedNamesLifecycle()
  testBothCoreBundlesPatched()
  console.log('excel definedNames runtime eval and structural sync tests passed')
}

main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
