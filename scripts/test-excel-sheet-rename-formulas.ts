import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { applyPatches, enablePatches, produce, produceWithPatches } from 'immer'
import {
  api,
  defaultContext,
  editSheetName,
  ensureSheetIndex,
  execFunctionGroup,
  execfunction,
  filterPatch,
  getSheetIndex,
  groupValuesRefresh,
  setCellValue,
  setFormulaCellInfoMap,
  type Cell,
  type CellMatrix,
  type Context,
  type Sheet,
} from '@fortune-sheet/core'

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

function run(): void {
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

  // 3. P3: Sheet rename undo/redo formula cache rebuild & cross-sheet patch ID resolution
  enablePatches()
  const p3BaseCtx = mountWorkbook([
    {
      id: 'sheet-1',
      name: 'Sheet1',
      order: 0,
      celldata: [
        { r: 0, c: 0, v: makeCell(10) },
        { r: 1, c: 0, v: makeCell(20) },
      ],
    },
    {
      id: 'sheet-2',
      name: 'Sheet2',
      order: 1,
      celldata: [{ r: 1, c: 2, v: makeCell(30, '=Sheet1!A1+Sheet1!A2') }],
      calcChain: [{ r: 1, c: 2, id: 'sheet-2', func: [true, 30, '=Sheet1!A1+Sheet1!A2'] }],
    },
  ])
  assert.equal(p3BaseCtx.currentSheetId, 'sheet-1')

  const [renamedCtx, rawPatches, rawInversePatches] = produceWithPatches(p3BaseCtx, (draftCtx) => {
    editSheetName(draftCtx, makeEditable('Sheet1', 'Sales Data'))
  })
  const renameHistory = {
    patches: filterPatch(rawPatches),
    inversePatches: filterPatch(rawInversePatches),
    options: { id: p3BaseCtx.currentSheetId },
  }
  assert.equal(renamedCtx.luckysheetfile[0].name, 'Sales Data')
  assert.equal(renamedCtx.luckysheetfile[1].data![1][2]?.f, "='Sales Data'!A1+'Sales Data'!A2")
  assert.equal(
    renamedCtx.formulaCache.formulaCellInfoMap?.['r1c2isheet-2']?.calc_funcStr,
    "='Sales Data'!A1+'Sales Data'!A2",
  )

  // Undo rename via inversePatches + updateFormulaCache
  const undoneCtx = applyPatches(renamedCtx, renameHistory.inversePatches)
  undoneCtx.formulaCache.updateFormulaCache(undoneCtx, renameHistory, 'undo')
  assert.equal(undoneCtx.luckysheetfile[0].name, 'Sheet1')
  assert.equal(undoneCtx.luckysheetfile[1].data![1][2]?.f, '=Sheet1!A1+Sheet1!A2')
  const undoneInfo = undoneCtx.formulaCache.formulaCellInfoMap?.['r1c2isheet-2']
  assert.ok(undoneInfo, 'P3: Sheet2!C2 must remain in formulaCellInfoMap after rename undo')
  assert.equal(undoneInfo.calc_funcStr, '=Sheet1!A1+Sheet1!A2')
  assert.ok(
    undoneInfo.formulaDependency.some((dep) => dep.sheetId === 'sheet-1'),
    'P3: Sheet2!C2 dependency must point to sheet-1 after rename undo',
  )

  // Edit Sheet1!A1 = 50 after undo -> Sheet2!C2 must keep formula and recalculate to 70 (not #REF!)
  const afterUndoEditCtx = produce(undoneCtx, (draftCtx) => {
    editCellAndRecalc(draftCtx, 'sheet-1', 0, 0, 50)
  })
  assert.equal(afterUndoEditCtx.luckysheetfile[1].data![1][2]?.f, '=Sheet1!A1+Sheet1!A2')
  assert.equal(afterUndoEditCtx.luckysheetfile[1].data![1][2]?.v, 70)

  // Redo rename via patches + updateFormulaCache
  const redoneCtx = applyPatches(undoneCtx, renameHistory.patches)
  redoneCtx.formulaCache.updateFormulaCache(redoneCtx, renameHistory, 'redo')
  assert.equal(redoneCtx.luckysheetfile[0].name, 'Sales Data')
  assert.equal(redoneCtx.luckysheetfile[1].data![1][2]?.f, "='Sales Data'!A1+'Sales Data'!A2")
  const redoneInfo = redoneCtx.formulaCache.formulaCellInfoMap?.['r1c2isheet-2']
  assert.ok(redoneInfo, 'P3: Sheet2!C2 must remain in formulaCellInfoMap after rename redo')
  assert.equal(redoneInfo.calc_funcStr, "='Sales Data'!A1+'Sales Data'!A2")
  assert.ok(
    redoneInfo.formulaDependency.some((dep) => dep.sheetId === 'sheet-1'),
    'P3: Sheet2!C2 dependency must point to sheet-1 after rename redo',
  )

  // Edit Sales Data!A1 = 100 after redo -> Sheet2!C2 must keep renamed formula and recalculate to 120
  const afterRedoEditCtx = produce(redoneCtx, (draftCtx) => {
    editCellAndRecalc(draftCtx, 'sheet-1', 0, 0, 100)
  })
  assert.equal(afterRedoEditCtx.luckysheetfile[1].data![1][2]?.f, "='Sales Data'!A1+'Sales Data'!A2")
  assert.equal(afterRedoEditCtx.luckysheetfile[1].data![1][2]?.v, 120)

  // Cross-sheet patch without sheet-name change must resolve sheet ID from patch.path[1]
  const crossSheetBase = mountWorkbook([
    {
      id: 'sheet-1',
      name: 'Sheet1',
      order: 0,
      celldata: [{ r: 0, c: 0, v: makeCell(10) }],
    },
    {
      id: 'sheet-2',
      name: 'Sheet2',
      order: 1,
      celldata: [{ r: 1, c: 2, v: makeCell(30, '=Sheet1!A1*3') }],
      calcChain: [{ r: 1, c: 2, id: 'sheet-2', func: [true, 30, '=Sheet1!A1*3'] }],
    },
  ])
  const [crossEditedCtx, crossRawPatches, crossRawInverse] = produceWithPatches(
    crossSheetBase,
    (draftCtx) => {
      draftCtx.luckysheetfile[1].data![1][2]!.f = '=Sheet1!A1*4'
    },
  )
  const crossHistory = {
    patches: filterPatch(crossRawPatches),
    inversePatches: filterPatch(crossRawInverse),
    options: { id: 'sheet-1' },
  }
  crossEditedCtx.formulaCache.updateFormulaCache(crossEditedCtx, crossHistory, 'redo')
  assert.equal(
    crossEditedCtx.formulaCache.formulaCellInfoMap?.['r1c2isheet-2']?.calc_funcStr,
    '=Sheet1!A1*4',
  )
  const crossUndoneCtx = applyPatches(crossEditedCtx, crossHistory.inversePatches)
  crossUndoneCtx.formulaCache.updateFormulaCache(crossUndoneCtx, crossHistory, 'undo')
  assert.equal(
    crossUndoneCtx.formulaCache.formulaCellInfoMap?.['r1c2isheet-2']?.calc_funcStr,
    '=Sheet1!A1*3',
  )

  // 4. Verify both ESM and CJS @fortune-sheet/core and @fortune-sheet/react bundles contain the patches
  for (const distFile of ['index.esm.js', 'index.js']) {
    const bundlePath = path.join(root, 'node_modules', '@fortune-sheet', 'core', 'dist', distFile)
    const source = readFileSync(bundlePath, 'utf8')
    assert.ok(
      source.includes('function formatSheetNameForFormula(name)'),
      `${distFile} must include formatSheetNameForFormula`,
    )
    assert.ok(
      source.includes('function rewriteFormulaSheetName(formula, oldName, newName)'),
      `${distFile} must include rewriteFormulaSheetName`,
    )
    assert.ok(
      source.includes('function renameSheetReferences(ctx, oldName, newName)'),
      `${distFile} must include renameSheetReferences`,
    )
    assert.ok(
      source.includes('var hasSheetNamePatch = changesHistory.some('),
      `core ${distFile} must rebuild formulaCellInfoMap on sheet name patches`,
    )
    assert.ok(
      source.includes('var patchSheetId = patch && Array.isArray(patch.path)'),
      `core ${distFile} must resolve cross-sheet patch IDs from patch.path[1]`,
    )

    const reactBundlePath = path.join(root, 'node_modules', '@fortune-sheet', 'react', 'dist', distFile)
    const reactSource = readFileSync(reactBundlePath, 'utf8')
    assert.ok(
      reactSource.includes('history.inversePatches.some(function (patch)')
        && reactSource.includes('history.patches.some(function (patch)'),
      `react ${distFile} must symmetrically handle sheet rename patches in handleUndo/handleRedo`,
    )
  }

  console.log('test-excel-sheet-rename-formulas passed')
}

run()
