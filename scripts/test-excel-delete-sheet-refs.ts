import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'
import ExcelJS from 'exceljs'
import JSZip from 'jszip'
import {
  api,
  defaultContext,
  deleteSheet,
  ensureSheetIndex,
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

function testBothCoreBundlesPatched(): void {
  for (const distFile of ['index.esm.js', 'index.js']) {
    const bundlePath = path.join(root, 'node_modules', '@fortune-sheet', 'core', 'dist', distFile)
    const source = readFileSync(bundlePath, 'utf8')
    assert.ok(
      source.includes('function invalidateFormulaSheetName(formula, deletedName)'),
      `${distFile} must include invalidateFormulaSheetName`,
    )
    assert.ok(
      source.includes('function invalidateDeletedSheetReferences(ctx, deletedName)'),
      `${distFile} must include invalidateDeletedSheetReferences`,
    )
  }
}

function testReactDeleteAndAddSheetUndoSnapshotWithoutDataCloneDeep(): void {
  const require = createRequire(import.meta.url)
  const realLodash = require('lodash') as { cloneDeep: <T>(value: T) => T }
  const dataToCelldataLocal = (data: Array<Array<unknown>>): Array<{ r: number; c: number; v: unknown }> => {
    const out: Array<{ r: number; c: number; v: unknown }> = []
    for (let r = 0; r < data.length; r += 1) {
      const row = data[r]
      if (!Array.isArray(row)) {
        continue
      }
      for (let c = 0; c < row.length; c += 1) {
        if (row[c] !== null && row[c] !== undefined) {
          out.push({ r, c, v: row[c] })
        }
      }
    }
    return out
  }

  for (const distFile of ['index.esm.js', 'index.js']) {
    const bundlePath = path.join(root, 'node_modules', '@fortune-sheet', 'react', 'dist', distFile)
    const source = readFileSync(bundlePath, 'utf8')
    assert.ok(
      !source.includes('cloneDeep(ctx_.luckysheetfile[index])'),
      `${distFile} must not call _.cloneDeep on full sheet in deleteSheetOp/addSheetOp`,
    )
    assert.ok(
      source.includes('cloneSheetSnapshotForUndo(ctx_.luckysheetfile[index], 0, dataToCelldata)'),
      `${distFile} deleteSheetOp must use cloneSheetSnapshotForUndo`,
    )
    assert.ok(
      source.includes('cloneSheetSnapshotForUndo(ctx_.luckysheetfile[index], undefined, dataToCelldata)'),
      `${distFile} addSheetOp undo must use cloneSheetSnapshotForUndo`,
    )

    const startIdx = source.indexOf('var MAX_UNDO_STEPS = 100;')
    const endIdx = source.indexOf('var Workbook = ')
    assert.ok(startIdx >= 0 && endIdx > startIdx, `${distFile}: undo helper block not found`)

    const data: Array<Array<Record<string, unknown> | null>> = [
      [{ v: 100, m: '100', ct: { fa: 'General', t: 'n' } }, null],
      [null, { v: 'hello', m: 'hello', f: '="hello"' }],
    ]
    let clonedData = false
    const spyLodash = {
      ...realLodash,
      cloneDeep<T>(value: T): T {
        if ((value as unknown) === data) {
          clonedData = true
        }
        return realLodash.cloneDeep(value)
      },
    }
    const sandbox: Record<string, unknown> = {
      _: spyLodash,
      ___default: { default: spyLodash },
      getSheetIndex: () => 0,
      groupValuesRefresh: () => {},
      core: { getSheetIndex: () => 0, groupValuesRefresh: () => {} },
      enablePatches: () => {},
      produce: { enablePatches: () => {} },
      Set,
      Map,
      WeakSet,
      Array,
      Object,
      Number,
      Math,
      navigator: undefined,
    }
    vm.runInNewContext(`${source.slice(startIdx, endIdx)}\nthis.cloneSheetSnapshotForUndo = cloneSheetSnapshotForUndo;`, sandbox)
    const cloneSheetSnapshotForUndo = sandbox.cloneSheetSnapshotForUndo as (
      sheet: Record<string, unknown>,
      statusOverride: number | undefined,
      fn: typeof dataToCelldataLocal,
    ) => Record<string, unknown>

    const sheet: Record<string, unknown> = {
      id: 's-del',
      name: 'DeletedSheet',
      status: 1,
      order: 1,
      data,
      config: { merge: { '0_0': { r: 0, c: 0, rs: 1, cs: 2 } }, rowlen: { 0: 32 } },
      calcChain: [{ r: 1, c: 1, id: 's-del', func: [true, 'hello', '="hello"'] }],
      __waeWorkbookMetadata: { definedNames: [{ name: 'Rate', formula: 'DeletedSheet!$A$1' }] },
    }

    const deleteSnap = cloneSheetSnapshotForUndo(sheet, 0, dataToCelldataLocal)
    assert.equal(clonedData, false, `${distFile}: sheet.data must not be deep-cloned`)
    assert.equal('data' in deleteSnap, false)
    assert.equal(deleteSnap.status, 0)
    const celldata = deleteSnap.celldata as Array<{ r: number; c: number; v: { v: unknown } }>
    assert.equal(celldata.length, 2)
    assert.equal(celldata[0].r, 0)
    assert.equal(celldata[0].c, 0)
    assert.equal(celldata[0].v.v, 100)
    assert.equal(celldata[1].r, 1)
    assert.equal(celldata[1].c, 1)
    assert.equal(celldata[1].v.v, 'hello')

    // Mutate original sheet metadata & data array; snapshot must remain isolated
    ;(sheet.config as { rowlen: Record<string, number> }).rowlen['0'] = 999
    ;(sheet.calcChain as Array<unknown>).push({ r: 0, c: 0, id: 's-del' })
    data[0][0] = { v: 999, m: '999' }
    assert.equal((deleteSnap.config as { rowlen: Record<string, number> }).rowlen['0'], 32)
    assert.equal((deleteSnap.calcChain as Array<unknown>).length, 1)
    assert.equal(celldata[0].v.v, 100)

    const addSnap = cloneSheetSnapshotForUndo(sheet, undefined, dataToCelldataLocal)
    assert.equal(addSnap.status, 1)
    assert.equal('data' in addSnap, false)
  }
}

async function main(): Promise<void> {
  await testProbeP6DeleteSheetAndRenameCollision()
  await testProbeP9DeleteFirstSheetPreservesMetadataWithoutOptions()
  testQuotedSheetAndSpecialRefTargets()
  testBothCoreBundlesPatched()
  testReactDeleteAndAddSheetUndoSnapshotWithoutDataCloneDeep()
  console.log('test-excel-delete-sheet-refs passed')
}

main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
