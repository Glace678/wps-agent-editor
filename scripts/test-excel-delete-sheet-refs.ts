import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import ExcelJS from 'exceljs'
import JSZip from 'jszip'
import { applyPatches, enablePatches, produce, produceWithPatches } from 'immer'
import {
  api,
  defaultContext,
  deleteSheet,
  ensureSheetIndex,
  execFunctionGroup,
  filterPatch,
  getSheetIndex,
  groupValuesRefresh,
  inverseRowColOptions,
  patchToOp,
  setFormulaCellInfoMap,
  type Cell,
  type CellMatrix,
  type Context,
  type Sheet,
} from '@fortune-sheet/core'
import {
  sheetsToXlsxBuffer,
  xlsxBufferToSheets,
} from '../src/lightweight-office/utils/xlsx-convert'
import { asArrayBuffer } from '../src/lightweight-office/utils/xlsx-coordinates'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const require = createRequire(import.meta.url)
const _ = require('lodash') as Record<string, unknown>

function hydrateSheetMatrix(sheet: Sheet, rows = 20, cols = 10): CellMatrix {
  const matrix: CellMatrix = Array.from({ length: rows }, () =>
    Array.from({ length: cols }, () => null),
  )
  const calcChain: NonNullable<Sheet['calcChain']> = []
  for (const item of sheet.celldata ?? []) {
    if (item.r >= 0 && item.r < rows && item.c >= 0 && item.c < cols) {
      matrix[item.r][item.c] = item.v ?? null
      if (item.v?.f) {
        calcChain.push({
          r: item.r,
          c: item.c,
          id: sheet.id!,
          func: [true, item.v.v, item.v.f],
        })
      }
    }
  }
  sheet.data = matrix
  delete sheet.celldata
  if (calcChain.length > 0) {
    sheet.calcChain = calcChain
  }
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

async function readZipEntry(buffer: ArrayBuffer, entryPath: string): Promise<string> {
  const zip = await JSZip.loadAsync(buffer)
  const file = zip.file(entryPath)
  assert.ok(file, `missing ZIP entry: ${entryPath}`)
  return file.async('string')
}

async function buildDeleteSheetFixtureBuffer(): Promise<ArrayBuffer> {
  const wb = new ExcelJS.Workbook()

  const ws1 = wb.addWorksheet('Sheet1')
  ws1.getCell('D3').value = { formula: 'Sheet2!A1*100', result: 200 }
  ws1.getCell('E3').value = { formula: 'D3+1', result: 201 }
  ws1.getCell('A1').value = { formula: 'SUM(Sheet2!A1:B2)', result: 14 }
  ws1.getCell('A2').value = { formula: 'Sheet3!A1+10', result: 109 }
  ws1.getCell('A3').value = { formula: '"Sheet2!A1"', result: 'Sheet2!A1' }
  ws1.getCell('A4').value = { formula: 'Sheet20!A1', result: 777 }

  const ws2 = wb.addWorksheet('Sheet2')
  ws2.getCell('A1').value = 2
  ws2.getCell('B1').value = 3
  ws2.getCell('A2').value = 4
  ws2.getCell('B2').value = 5
  ws2.getCell('C1').value = { formula: 'A1*10', result: 20 }

  const ws3 = wb.addWorksheet('Sheet3')
  ws3.getCell('A1').value = 99

  const ws20 = wb.addWorksheet('Sheet20')
  ws20.getCell('A1').value = 777

  const rawBuf = await wb.xlsx.writeBuffer()
  const zip = await JSZip.loadAsync(rawBuf)
  let workbookXml = await zip.file('xl/workbook.xml')!.async('string')
  workbookXml = workbookXml.replace(
    '</sheets>',
    '</sheets><definedNames>'
      + '<definedName name="Sheet1Local" localSheetId="0">Sheet1!$A$1</definedName>'
      + '<definedName name="TaxRate" localSheetId="1">Sheet2!$A$1</definedName>'
      + '<definedName name="GlobalSheet2Ref">Sheet2!$A$1:$B$2</definedName>'
      + '<definedName name="GlobalSheet3Ref">Sheet3!$A$1</definedName>'
      + '<definedName name="GlobalStringGuard">IF(Sheet2!$A$1&gt;0,"Sheet2!A1",Sheet3!$A$1)</definedName>'
      + '</definedNames>',
  )
  zip.file('xl/workbook.xml', workbookXml)

  return asArrayBuffer(await zip.generateAsync({ type: 'arraybuffer' }))
}

async function testProbeP6DeleteSheetAndRenameCollision(): Promise<void> {
  const fixture = await buildDeleteSheetFixtureBuffer()
  const importedSheets = await xlsxBufferToSheets(fixture)
  assert.equal(importedSheets.length, 4)

  const ctx = mountWorkbook(importedSheets)
  const sheet1 = ctx.luckysheetfile.find((s) => s.name === 'Sheet1')!
  const sheet2 = ctx.luckysheetfile.find((s) => s.name === 'Sheet2')!
  const sheet3 = ctx.luckysheetfile.find((s) => s.name === 'Sheet3')!

  const deletedSheetFormulaKey = `r0c2i${sheet2.id}`
  assert.ok(
    ctx.formulaCache.formulaCellInfoMap?.[deletedSheetFormulaKey],
    'Sheet2 formula cell should be registered in formulaCellInfoMap before deletion',
  )

  // Step 1: Delete Sheet2
  api.deleteSheet(ctx, { id: sheet2.id })
  assert.equal(ctx.luckysheetfile.length, 3)

  const s1Data = sheet1.data!
  // Cross-sheet formula references to deleted Sheet2 must become #REF! and evaluate to #REF!
  assert.equal(s1Data[2][3]?.f, '=#REF!*100', 'Sheet1!D3 formula must invalidate Sheet2!A1 to #REF!')
  assert.equal(s1Data[2][3]?.v, '#REF!', 'Sheet1!D3 value must recalculate to #REF!')
  assert.equal(s1Data[2][3]?.m, '#REF!', 'Sheet1!D3 display text must recalculate to #REF!')
  assert.equal(s1Data[2][4]?.v, '#REF!', 'Downstream dependent Sheet1!E3 must recalculate to #REF!')
  assert.equal(s1Data[0][0]?.f, '=SUM(#REF!)', 'Range ref Sheet2!A1:B2 must collapse to #REF!')
  assert.equal(s1Data[0][0]?.v, '#REF!', 'Sheet1!A1 value must recalculate to #REF!')

  // Unaffected formulas, string literals, and substring sheet names must stay intact
  assert.equal(s1Data[1][0]?.f, '=Sheet3!A1+10')
  assert.equal(s1Data[2][0]?.f, '="Sheet2!A1"')
  assert.equal(s1Data[3][0]?.f, '=Sheet20!A1')

  // formulaCellInfoMap must no longer contain stale entries for deleted Sheet2
  const remainingKeys = Object.keys(ctx.formulaCache.formulaCellInfoMap ?? {})
  assert.equal(
    remainingKeys.some((k) => k.endsWith(`i${sheet2.id}`)),
    false,
    'formulaCellInfoMap must not retain entries from deleted Sheet2',
  )

  // Step 2: Rename Sheet3 -> Sheet2 (same name as deleted sheet!)
  api.setSheetName(ctx, 'Sheet2', { id: sheet3.id })

  // Sheet1!D3 must remain #REF! and MUST NOT silently rebind onto renamed Sheet3
  assert.equal(s1Data[2][3]?.f, '=#REF!*100')
  assert.equal(s1Data[2][3]?.v, '#REF!')
  // Sheet1!A2 (which originally referenced Sheet3) must follow the rename to Sheet2
  assert.equal(s1Data[1][0]?.f, '=Sheet2!A1+10')
  assert.equal(s1Data[1][0]?.v, 109)

  // Step 3: Export to XLSX and verify definedNames
  const exported = await sheetsToXlsxBuffer(ctx.luckysheetfile)
  const wbXml = await readZipEntry(exported, 'xl/workbook.xml')
  assert.ok(
    !wbXml.includes('name="TaxRate"'),
    'Deleted Sheet2 local definedName TaxRate must be dropped, not silently rebound to renamed Sheet3->Sheet2',
  )
  assert.match(wbXml, /<definedName name="Sheet1Local" localSheetId="0">Sheet1!\$A\$1<\/definedName>/)
  assert.match(wbXml, /<definedName name="GlobalSheet2Ref">#REF!<\/definedName>/)
  assert.match(wbXml, /<definedName name="GlobalSheet3Ref">Sheet2!\$A\$1<\/definedName>/)
  assert.match(
    wbXml,
    /<definedName name="GlobalStringGuard">IF\(#REF!&gt;0,"Sheet2!A1",Sheet2!\$A\$1\)<\/definedName>/,
  )
}

async function testProbeP9DeleteFirstSheetPreservesMetadataWithoutOptions(): Promise<void> {
  const fixture = await buildDeleteSheetFixtureBuffer()
  const importedSheets = await xlsxBufferToSheets(fixture)

  // Case A: Delete Sheet1 via deleteSheet and export WITHOUT options.workbookMetadata
  const ctx = mountWorkbook(importedSheets)
  const sheet1Id = ctx.luckysheetfile[0].id!
  deleteSheet(ctx, sheet1Id)
  assert.equal(ctx.luckysheetfile.length, 3)
  assert.equal(ctx.luckysheetfile[0].name, 'Sheet2')

  const exported = await sheetsToXlsxBuffer(ctx.luckysheetfile)
  const wbXml = await readZipEntry(exported, 'xl/workbook.xml')
  assert.ok(!wbXml.includes('name="Sheet1Local"'), 'Deleted Sheet1 local definedName must be dropped')
  assert.match(wbXml, /<definedName name="TaxRate" localSheetId="0">Sheet2!\$A\$1<\/definedName>/)
  assert.match(wbXml, /<definedName name="GlobalSheet2Ref">Sheet2!\$A\$1:\$B\$2<\/definedName>/)
  assert.match(wbXml, /<definedName name="GlobalSheet3Ref">Sheet3!\$A\$1<\/definedName>/)

  // Case B: Simulate legacy single-carrier sheet[0]-only attachment; deleteSheet must migrate it
  const ctxSingleCarrier = mountWorkbook(importedSheets)
  for (let i = 1; i < ctxSingleCarrier.luckysheetfile.length; i += 1) {
    delete (ctxSingleCarrier.luckysheetfile[i] as Record<string, unknown>).__waeWorkbookMetadata
  }
  deleteSheet(ctxSingleCarrier, ctxSingleCarrier.luckysheetfile[0].id!)
  assert.ok(
    (ctxSingleCarrier.luckysheetfile[0] as Record<string, unknown>).__waeWorkbookMetadata,
    'deleteSheet must migrate __waeWorkbookMetadata to remaining luckysheetfile[0]',
  )
  const exportedMigrated = await sheetsToXlsxBuffer(ctxSingleCarrier.luckysheetfile)
  const wbXmlMigrated = await readZipEntry(exportedMigrated, 'xl/workbook.xml')
  assert.match(wbXmlMigrated, /<definedName name="TaxRate" localSheetId="0">Sheet2!\$A\$1<\/definedName>/)
  assert.match(wbXmlMigrated, /<definedName name="GlobalSheet2Ref">Sheet2!\$A\$1:\$B\$2<\/definedName>/)
}

function testQuotedSheetAndSpecialRefTargets(): void {
  const makeCell = (v: number, f?: string): Cell => ({
    v,
    m: String(v),
    ct: { fa: 'General', t: 'n' },
    ...(f ? { f } : {}),
  })

  const ctx = mountWorkbook([
    {
      id: 's-main',
      name: 'Main',
      order: 0,
      celldata: [
        { r: 0, c: 0, v: makeCell(10, "='O''Brien Data'!$A$1:$B$5+1") },
        { r: 1, c: 0, v: makeCell(20, "=SUM('O''Brien Data'!A:C)") },
        { r: 2, c: 0, v: makeCell(30, "=SUM('O''Brien Data'!1:5)") },
        { r: 3, c: 0, v: makeCell(40, "='O''Brien Data'!A1_Rate*2") },
      ],
    },
    {
      id: 's-obrien',
      name: "O'Brien Data",
      order: 1,
      celldata: [{ r: 0, c: 0, v: makeCell(5) }],
    },
  ])

  deleteSheet(ctx, 's-obrien')
  const mainData = ctx.luckysheetfile[0].data!
  assert.equal(mainData[0][0]?.f, '=#REF!+1')
  assert.equal(mainData[0][0]?.v, '#REF!')
  assert.equal(mainData[1][0]?.f, '=SUM(#REF!)')
  assert.equal(mainData[1][0]?.v, '#REF!')
  assert.equal(mainData[2][0]?.f, '=SUM(#REF!)')
  assert.equal(mainData[2][0]?.v, '#REF!')
  assert.equal(mainData[3][0]?.f, '=#REF!*2')
  assert.equal(mainData[3][0]?.v, '#REF!')
}

function createPatchedReactHistoryHarness(initialCtx: Context) {
  enablePatches()
  const reactEsmPath = path.join(root, 'node_modules', '@fortune-sheet', 'react', 'dist', 'index.esm.js')
  const source = readFileSync(reactEsmPath, 'utf8')

  const initStart = source.indexOf('  var initSheetData = useCallback(')
  const initEnd = source.indexOf('  var emitOp = useCallback(', initStart)
  assert.ok(initStart > 0 && initEnd > initStart, 'initSheetData must exist in @fortune-sheet/react/dist/index.esm.js')

  const historyStart = source.indexOf('  function dataToCelldata(data) {')
  const historyEnd = source.indexOf('  useEffect(function () {\n    if (context.luckysheet_select_save != null)', historyStart)
  assert.ok(
    historyStart > 0 && historyEnd > historyStart,
    'setContextWithProduce/handleUndo/handleRedo block must exist in @fortune-sheet/react/dist/index.esm.js',
  )

  const initCode = source.slice(initStart, initEnd)
  const historyCode = source.slice(historyStart, historyEnd)

  let currentCtx = initialCtx
  const emittedOps: Array<{ undo: boolean; ops: unknown[] }> = []
  const globalCache = {
    current: {
      undoList: [] as Array<Record<string, unknown>>,
      redoList: [] as Array<Record<string, unknown>>,
    },
  }

  const factory = new Function(
    'useCallback',
    '_',
    'produce',
    'produceWithPatches',
    'applyPatches',
    'getSheetIndex',
    'filterPatch',
    'inverseRowColOptions',
    'setFormulaCellInfoMap',
    'patchToOp',
    'globalCache',
    'setContext',
    'emitOp',
    'concatProducer',
    'triggerGroupValuesRefresh',
    'pushUndoHistoryEntry',
    'trimBoundedUndoList',
    'reduceUndoList',
    '_slicedToArray',
    `${initCode}\n${historyCode}\nreturn { setContextWithProduce, handleUndo, handleRedo };`,
  ) as (...args: unknown[]) => {
    setContextWithProduce: (recipe: (draft: Context) => void, options?: Record<string, unknown>) => void
    handleUndo: () => void
    handleRedo: () => void
  }

  const setContext = (updater: (ctx: Context) => Context) => {
    currentCtx = updater(currentCtx)
  }
  const emitOp = (ctx: Context, patches: unknown[], options: unknown, undo = false) => {
    emittedOps.push({
      undo,
      ops: patchToOp(ctx, patches as never, options as never, undo) as unknown[],
    })
  }
  const concatProducer = (...producers: Array<(draft: Context) => void>) => (draft: Context) => {
    for (const fn of producers) {
      fn(draft)
    }
  }
  const triggerGroupValuesRefresh = (ctx: Context) => {
    if (ctx.groupValuesRefreshData.length > 0) {
      groupValuesRefresh(ctx)
    }
  }
  const pushUndoHistoryEntry = (undoList: Array<Record<string, unknown>>, entry: Record<string, unknown>) => {
    undoList.push(entry)
  }
  const trimBoundedUndoList = () => {}
  const reduceUndoList = () => {}
  const _slicedToArray = <T,>(arr: T[]) => arr

  const handlers = factory(
    (fn: unknown) => fn,
    _,
    produce,
    produceWithPatches,
    applyPatches,
    getSheetIndex,
    filterPatch,
    inverseRowColOptions,
    setFormulaCellInfoMap,
    patchToOp,
    globalCache,
    setContext,
    emitOp,
    concatProducer,
    triggerGroupValuesRefresh,
    pushUndoHistoryEntry,
    trimBoundedUndoList,
    reduceUndoList,
    _slicedToArray,
  )

  return {
    getCtx: () => currentCtx,
    setCtxDirect: (next: Context) => {
      currentCtx = next
    },
    globalCache,
    emittedOps,
    ...handlers,
  }
}

async function buildDeleteSheetUndoFixtureBuffer(): Promise<ArrayBuffer> {
  const wb = new ExcelJS.Workbook()

  const ws1 = wb.addWorksheet('Sheet1')
  ws1.getCell('D1').value = { formula: 'Sheet2!A1*10', result: 250 }
  ws1.getCell('E1').value = { formula: 'D1+5', result: 255 }

  const ws2 = wb.addWorksheet('Sheet2')
  ws2.getCell('A1').value = 25
  ws2.getCell('B1').value = { formula: 'A1+1', result: 26 }

  const ws3 = wb.addWorksheet('Sheet3')
  ws3.getCell('A1').value = { formula: 'Sheet2!A1*2', result: 50 }

  const rawBuf = await wb.xlsx.writeBuffer()
  const zip = await JSZip.loadAsync(rawBuf)
  let workbookXml = await zip.file('xl/workbook.xml')!.async('string')
  workbookXml = workbookXml.replace(
    '</sheets>',
    '</sheets><definedNames>'
      + '<definedName name="GlobalS2Ref">Sheet2!$A$1</definedName>'
      + '</definedNames>',
  )
  zip.file('xl/workbook.xml', workbookXml)

  return asArrayBuffer(await zip.generateAsync({ type: 'arraybuffer' }))
}

async function testReactDeleteSheetUndoRedoRestoresFormulasDefinedNamesAndCache(): Promise<void> {
  const fixture = await buildDeleteSheetUndoFixtureBuffer()
  const importedSheets = await xlsxBufferToSheets(fixture)
  const initialCtx = mountWorkbook(importedSheets)
  const harness = createPatchedReactHistoryHarness(initialCtx)

  const sheet1Id = initialCtx.luckysheetfile.find((s) => s.name === 'Sheet1')!.id!
  const sheet2Id = initialCtx.luckysheetfile.find((s) => s.name === 'Sheet2')!.id!
  const sheet3Id = initialCtx.luckysheetfile.find((s) => s.name === 'Sheet3')!.id!

  // 1. Delete middle sheet Sheet2 through setContextWithProduce with deleteSheetOp
  harness.setContextWithProduce(
    (draftCtx) => {
      deleteSheet(draftCtx, sheet2Id)
    },
    { deleteSheetOp: { id: sheet2Id } },
  )

  const afterDelete = harness.getCtx()
  assert.equal(afterDelete.luckysheetfile.length, 2)
  assert.equal(afterDelete.luckysheetfile[0].id, sheet1Id)
  assert.equal(afterDelete.luckysheetfile[1].id, sheet3Id)
  assert.equal(afterDelete.luckysheetfile[1].order, 1)
  assert.equal(afterDelete.luckysheetfile[0].data![0][3]?.f, '=#REF!*10')
  assert.equal(afterDelete.luckysheetfile[0].data![0][3]?.v, '#REF!')
  assert.equal(afterDelete.luckysheetfile[0].data![0][4]?.v, '#REF!')
  assert.equal(afterDelete.luckysheetfile[1].data![0][0]?.f, '=#REF!*2')
  assert.equal(afterDelete.luckysheetfile[1].data![0][0]?.v, '#REF!')

  const deletedExportXml = await readZipEntry(
    await sheetsToXlsxBuffer(afterDelete.luckysheetfile),
    'xl/workbook.xml',
  )
  assert.match(deletedExportXml, /<definedName name="GlobalS2Ref">#REF!<\/definedName>/)

  const storedInversePatchCount = (
    harness.globalCache.current.undoList[0].inversePatches as unknown[]
  ).length
  assert.ok(
    storedInversePatchCount > 1,
    'deleteSheetOp inversePatches must retain surviving-sheet inverse patches alongside deleted sheet add patch',
  )

  // 2. Undo deleteSheet(Sheet2)
  harness.handleUndo()
  const afterUndo1 = harness.getCtx()
  assert.equal(afterUndo1.luckysheetfile.length, 3)
  assert.deepEqual(
    afterUndo1.luckysheetfile.map((s) => ({ id: s.id, name: s.name, order: s.order })),
    [
      { id: sheet1Id, name: 'Sheet1', order: 0 },
      { id: sheet2Id, name: 'Sheet2', order: 1 },
      { id: sheet3Id, name: 'Sheet3', order: 2 },
    ],
    'Undo must restore Sheet2 at original index 1 and restore order on right-hand Sheet3',
  )

  const restoredSheet1 = afterUndo1.luckysheetfile[0]
  const restoredSheet2 = afterUndo1.luckysheetfile[1]
  const restoredSheet3 = afterUndo1.luckysheetfile[2]

  assert.ok(Array.isArray(restoredSheet2.data), 'Restored Sheet2 must have hydrated data matrix')
  assert.equal(restoredSheet2.celldata, undefined, 'Restored Sheet2 celldata must be cleared after hydration')
  assert.equal(restoredSheet2.data![0][0]?.v, 25, 'Restored Sheet2!A1 value must be 25')

  assert.equal(restoredSheet1.data![0][3]?.f, '=Sheet2!A1*10', 'Sheet1!D1 formula must restore after undo')
  assert.equal(restoredSheet1.data![0][3]?.v, 250, 'Sheet1!D1 value must restore to 250 after undo')
  assert.equal(restoredSheet1.data![0][4]?.v, 255, 'Downstream Sheet1!E1 value must restore to 255 after undo')
  assert.equal(restoredSheet3.data![0][0]?.f, '=Sheet2!A1*2', 'Right-hand Sheet3!A1 formula must restore after undo')
  assert.equal(restoredSheet3.data![0][0]?.v, 50, 'Right-hand Sheet3!A1 value must restore to 50 after undo')

  assert.ok(
    afterUndo1.formulaCache.formulaCellInfoMap?.[`r0c3i${sheet1Id}`],
    'Rebuilt formulaCellInfoMap must include Sheet1!D1 after undo',
  )
  assert.ok(
    afterUndo1.formulaCache.formulaCellInfoMap?.[`r0c1i${sheet2Id}`],
    'Rebuilt formulaCellInfoMap must include restored Sheet2!B1 after undo',
  )
  assert.ok(
    afterUndo1.formulaCache.formulaCellInfoMap?.[`r0c0i${sheet3Id}`],
    'Rebuilt formulaCellInfoMap must include Sheet3!A1 after undo',
  )
  assert.equal(
    (afterUndo1.formulaCache as unknown as Record<string, unknown>).reverseDepIndex,
    null,
    'reverseDepIndex must be invalidated on deleteSheet undo so it rebuilds cleanly',
  )

  const undoneExportXml = await readZipEntry(
    await sheetsToXlsxBuffer(afterUndo1.luckysheetfile),
    'xl/workbook.xml',
  )
  assert.match(undoneExportXml, /<definedName name="GlobalS2Ref">Sheet2!\$A\$1<\/definedName>/)
  assert.ok(!undoneExportXml.includes('#REF!'), 'Exported xl/workbook.xml must not contain #REF! after undo')

  // Verify history.inversePatches was NOT mutated in place by handleUndo
  assert.equal(
    (harness.globalCache.current.redoList[0].inversePatches as unknown[]).length,
    storedInversePatchCount,
    'handleUndo must not mutate history.inversePatches in place',
  )

  // 3. Switch currentSheetId onto restored Sheet2, then Redo deleteSheet(Sheet2)
  harness.setCtxDirect(
    produce(afterUndo1, (draft) => {
      draft.currentSheetId = sheet2Id
    }),
  )
  harness.handleRedo()
  const afterRedo = harness.getCtx()
  assert.equal(afterRedo.luckysheetfile.length, 2, 'Redo must delete Sheet2 again')
  assert.equal(
    afterRedo.currentSheetId,
    sheet1Id,
    'Redo must switch currentSheetId away from re-deleted Sheet2 to a surviving sheet',
  )
  assert.equal(afterRedo.luckysheetfile[0].data![0][3]?.f, '=#REF!*10', 'Redo must re-invalidate Sheet1!D1')
  assert.equal(afterRedo.luckysheetfile[0].data![0][3]?.v, '#REF!')
  assert.equal(afterRedo.luckysheetfile[1].data![0][0]?.f, '=#REF!*2', 'Redo must re-invalidate Sheet3!A1')
  assert.equal(afterRedo.luckysheetfile[1].data![0][0]?.v, '#REF!')

  const redoneExportXml = await readZipEntry(
    await sheetsToXlsxBuffer(afterRedo.luckysheetfile),
    'xl/workbook.xml',
  )
  assert.match(redoneExportXml, /<definedName name="GlobalS2Ref">#REF!<\/definedName>/)

  // 4. Undo a SECOND time (Undo -> Redo -> Undo) and verify live recalculation on restored Sheet2
  harness.handleUndo()
  const afterUndo2 = harness.getCtx()
  assert.equal(afterUndo2.luckysheetfile.length, 3, 'Second undo must restore Sheet2 again')
  assert.equal(afterUndo2.luckysheetfile[0].data![0][3]?.f, '=Sheet2!A1*10')
  assert.equal(afterUndo2.luckysheetfile[0].data![0][3]?.v, 250)
  assert.equal(afterUndo2.luckysheetfile[1].data![0][0]?.v, 25)
  assert.equal(afterUndo2.luckysheetfile[2].data![0][0]?.f, '=Sheet2!A1*2')
  assert.equal(afterUndo2.luckysheetfile[2].data![0][0]?.v, 50)

  const undone2ExportXml = await readZipEntry(
    await sheetsToXlsxBuffer(afterUndo2.luckysheetfile),
    'xl/workbook.xml',
  )
  assert.match(undone2ExportXml, /<definedName name="GlobalS2Ref">Sheet2!\$A\$1<\/definedName>/)
  assert.ok(!undone2ExportXml.includes('#REF!'))

  // Edit restored Sheet2!A1 from 25 -> 30 and verify cross-sheet dependents recalculate via rebuilt cache
  harness.setContextWithProduce((draftCtx) => {
    api.setCellValue(draftCtx, 0, 0, 30, null, { id: sheet2Id })
    const sheet2Data = draftCtx.luckysheetfile[1].data!
    execFunctionGroup(draftCtx, 0, 0, sheet2Data[0][0], sheet2Id, sheet2Data)
  })
  const afterEdit = harness.getCtx()
  assert.equal(afterEdit.luckysheetfile[0].data![0][3]?.v, 300, 'Sheet1!D1 must recalculate to 300 after editing restored Sheet2!A1')
  assert.equal(afterEdit.luckysheetfile[0].data![0][4]?.v, 305, 'Sheet1!E1 must recalculate to 305 after editing restored Sheet2!A1')
  assert.equal(afterEdit.luckysheetfile[2].data![0][0]?.v, 60, 'Sheet3!A1 must recalculate to 60 after editing restored Sheet2!A1')
}

async function testReactDeleteFirstSheetUndoRestoresSingleCarrierMetadata(): Promise<void> {
  const fixture = await buildDeleteSheetUndoFixtureBuffer()
  const importedSheets = await xlsxBufferToSheets(fixture)
  const initialCtx = mountWorkbook(importedSheets)

  // Simulate single-carrier metadata attached only on Sheet1 (index 0)
  for (let i = 1; i < initialCtx.luckysheetfile.length; i += 1) {
    delete (initialCtx.luckysheetfile[i] as Record<string, unknown>).__waeWorkbookMetadata
  }
  const sheet1Id = initialCtx.luckysheetfile[0].id!
  const harness = createPatchedReactHistoryHarness(initialCtx)

  harness.setContextWithProduce(
    (draftCtx) => {
      deleteSheet(draftCtx, sheet1Id)
    },
    { deleteSheetOp: { id: sheet1Id } },
  )
  assert.equal(harness.getCtx().luckysheetfile.length, 2)
  assert.ok(
    (harness.getCtx().luckysheetfile[0] as Record<string, unknown>).__waeWorkbookMetadata,
    'deleteSheet must migrate single-carrier __waeWorkbookMetadata to Sheet2',
  )

  harness.handleUndo()
  const restored = harness.getCtx()
  assert.equal(restored.luckysheetfile.length, 3)
  assert.equal(restored.luckysheetfile[0].id, sheet1Id)
  assert.equal(restored.luckysheetfile[0].order, 0)
  assert.equal(restored.luckysheetfile[1].order, 1)
  assert.equal(restored.luckysheetfile[2].order, 2)
  assert.ok(
    (restored.luckysheetfile[0] as Record<string, unknown>).__waeWorkbookMetadata,
    'Undo must restore __waeWorkbookMetadata on Sheet1',
  )
  assert.equal(
    Object.prototype.hasOwnProperty.call(restored.luckysheetfile[1], '__waeWorkbookMetadata'),
    false,
    'Undo must remove migrated __waeWorkbookMetadata from Sheet2 that did not have it before deletion',
  )
}

function testBothCoreAndReactBundlesPatched(): void {
  for (const distFile of ['index.esm.js', 'index.js']) {
    const coreBundlePath = path.join(root, 'node_modules', '@fortune-sheet', 'core', 'dist', distFile)
    const coreSource = readFileSync(coreBundlePath, 'utf8')
    assert.ok(
      coreSource.includes('function invalidateFormulaSheetName(formula, deletedName)'),
      `core ${distFile} must include invalidateFormulaSheetName`,
    )
    assert.ok(
      coreSource.includes('function invalidateDeletedSheetReferences(ctx, deletedName)'),
      `core ${distFile} must include invalidateDeletedSheetReferences`,
    )

    const reactBundlePath = path.join(root, 'node_modules', '@fortune-sheet', 'react', 'dist', distFile)
    const reactSource = readFileSync(reactBundlePath, 'utf8')
    assert.ok(
      reactSource.includes('function buildDeleteSheetSurvivingInversePatches(beforeSheets, afterSheets, deletedId)'),
      `react ${distFile} must include buildDeleteSheetSurvivingInversePatches`,
    )
    assert.ok(
      reactSource.includes('function buildDeleteSheetUndoPatches(ctx_, history)'),
      `react ${distFile} must include buildDeleteSheetUndoPatches`,
    )
    assert.ok(
      reactSource.includes('function resetAndRebuildFormulaCache(ctx)'),
      `react ${distFile} must include resetAndRebuildFormulaCache`,
    )
  }
}

async function main(): Promise<void> {
  await testProbeP6DeleteSheetAndRenameCollision()
  await testProbeP9DeleteFirstSheetPreservesMetadataWithoutOptions()
  testQuotedSheetAndSpecialRefTargets()
  await testReactDeleteSheetUndoRedoRestoresFormulasDefinedNamesAndCache()
  await testReactDeleteFirstSheetUndoRestoresSingleCarrierMetadata()
  testBothCoreAndReactBundlesPatched()
  console.log('test-excel-delete-sheet-refs passed')
}

main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
