import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import * as esmCore from '@fortune-sheet/core'
import type { Cell, CellMatrix, Context, Sheet } from '@fortune-sheet/core'

const require = createRequire(import.meta.url)
const cjsCore = require('@fortune-sheet/core') as typeof esmCore

type CoreModule = typeof esmCore

interface FormulaSpec {
  r: number
  c: number
  f?: string
  v: number | string | boolean
  m?: string
}

function mountSheet(core: CoreModule, specs: FormulaSpec[], rows = 12, cols = 8): { ctx: Context; sheetId: string } {
  const sheetId = 'sheet_cycles_volatile'
  const matrix: CellMatrix = Array.from({ length: rows }, () =>
    Array.from({ length: cols }, () => null),
  )
  const calcChain: NonNullable<Sheet['calcChain']> = []

  for (const spec of specs) {
    const cell: Cell = {
      v: spec.v,
      m: spec.m ?? String(spec.v),
      ct: { fa: 'General', t: typeof spec.v === 'number' ? 'n' : 'g' },
    }
    if (spec.f) {
      cell.f = spec.f
      calcChain.push({ r: spec.r, c: spec.c, id: sheetId, func: [true, spec.v, spec.f] })
    }
    matrix[spec.r][spec.c] = cell
  }

  const ctx = core.defaultContext({} as Parameters<CoreModule['defaultContext']>[0])
  ctx.luckysheetfile = [
    {
      id: sheetId,
      name: 'Sheet1',
      order: 0,
      status: 1,
      row: rows,
      column: cols,
      data: matrix,
      calcChain,
    },
  ]
  ctx.currentSheetId = sheetId
  core.setFormulaCellInfoMap(ctx, calcChain, matrix)
  return { ctx, sheetId }
}

function editAndRecalc(
  core: CoreModule,
  ctx: Context,
  sheetId: string,
  r: number,
  c: number,
  nextValue: number | string | boolean,
  isForce = false,
): void {
  const idx = core.getSheetIndex(ctx, sheetId)!
  const data = ctx.luckysheetfile[idx].data!
  core.setCellValue(ctx, r, c, data, nextValue)
  core.execFunctionGroup(ctx, r, c, nextValue, sheetId, data, isForce)
  core.groupValuesRefresh(ctx)
}

function triggerRecalc(
  core: CoreModule,
  ctx: Context,
  sheetId: string,
  r: number,
  c: number,
  isForce = false,
): void {
  const idx = core.getSheetIndex(ctx, sheetId)!
  const data = ctx.luckysheetfile[idx].data!
  core.execFunctionGroup(ctx, r, c, undefined, sheetId, data, isForce)
  core.groupValuesRefresh(ctx)
}

function cellVal(ctx: Context, r: number, c: number): unknown {
  return ctx.luckysheetfile[0].data?.[r]?.[c]?.v
}

function currentExcelTodaySerial(): number {
  const now = new Date()
  const localMidnightUtc = Date.UTC(now.getFullYear(), now.getMonth(), now.getDate())
  const excelEpochUtc = Date.UTC(1899, 11, 30)
  return Math.round((localMidnightUtc - excelEpochUtc) / 86_400_000)
}

function runCycleSuite(label: string, core: CoreModule): void {
  // Direct 2-node cycle: A1=B1+1, B1=A1+1
  // Downstream non-cycle dependents of 2-node cycle: D1=A1*2, E1=SUM(A1:B1), F1=E1+10
  // Self-cycle: A3=A3+1
  // 3-node cycle: A5=C5+1, B5=A5+1, C5=B5+1
  // Upstream non-cycle feeding into cycle: G1=10 -> H1=G1*2 -> A7=B7+H1, B7=A7+1
  // Independent non-cyclic DAG: A9=5, B9=A9*3, C9=B9+2
  const { ctx, sheetId } = mountSheet(core, [
    { r: 0, c: 0, f: '=B1+1', v: 1 },
    { r: 0, c: 1, f: '=A1+1', v: 2 },
    { r: 0, c: 3, f: '=A1*2', v: 99 },
    { r: 0, c: 4, f: '=SUM(A1:B1)', v: 99 },
    { r: 0, c: 5, f: '=E1+10', v: 109 },
    { r: 2, c: 0, f: '=A3+1', v: 1 },
    { r: 4, c: 0, f: '=C5+1', v: 1 },
    { r: 4, c: 1, f: '=A5+1', v: 2 },
    { r: 4, c: 2, f: '=B5+1', v: 3 },
    { r: 0, c: 6, v: 10 },
    { r: 0, c: 7, f: '=G1*2', v: 20 },
    { r: 6, c: 0, f: '=B7+H1', v: 21 },
    { r: 6, c: 1, f: '=A7+1', v: 22 },
    { r: 8, c: 0, v: 5 },
    { r: 8, c: 1, f: '=A9*3', v: 15 },
    { r: 8, c: 2, f: '=B9+2', v: 17 },
  ])

  // Cached values must be preserved on initial mount (no eager recalc on open).
  assert.equal(cellVal(ctx, 0, 0), 1, `${label}: cached A1 preserved on open`)
  assert.equal(cellVal(ctx, 0, 1), 2, `${label}: cached B1 preserved on open`)
  assert.equal(cellVal(ctx, 2, 0), 1, `${label}: cached A3 preserved on open`)

  // Repeated recalculations on direct 2-node cycle must produce deterministic #REF! and never increment.
  for (let pass = 1; pass <= 3; pass += 1) {
    triggerRecalc(core, ctx, sheetId, 0, 0, false)
    assert.equal(cellVal(ctx, 0, 0), '#REF!', `${label}: pass ${pass} A1 circular error`)
    assert.equal(cellVal(ctx, 0, 1), '#REF!', `${label}: pass ${pass} B1 circular error`)
    // Downstream non-cycle dependents must also propagate #REF! (no stale 99/109).
    assert.equal(cellVal(ctx, 0, 3), '#REF!', `${label}: pass ${pass} D1 downstream circular error`)
    assert.equal(cellVal(ctx, 0, 4), '#REF!', `${label}: pass ${pass} E1 SUM downstream circular error`)
    assert.equal(cellVal(ctx, 0, 5), '#REF!', `${label}: pass ${pass} F1 transitive downstream circular error`)
  }

  // Repeated recalculations on self-cycle A3=A3+1 must produce deterministic #REF!.
  for (let pass = 1; pass <= 3; pass += 1) {
    triggerRecalc(core, ctx, sheetId, 2, 0, false)
    assert.equal(cellVal(ctx, 2, 0), '#REF!', `${label}: pass ${pass} A3 self-cycle error`)
  }

  // Repeated recalculations on 3-node cycle A5->B5->C5->A5 must produce deterministic #REF!.
  for (let pass = 1; pass <= 3; pass += 1) {
    triggerRecalc(core, ctx, sheetId, 4, 0, false)
    assert.equal(cellVal(ctx, 4, 0), '#REF!', `${label}: pass ${pass} A5 3-node cycle error`)
    assert.equal(cellVal(ctx, 4, 1), '#REF!', `${label}: pass ${pass} B5 3-node cycle error`)
    assert.equal(cellVal(ctx, 4, 2), '#REF!', `${label}: pass ${pass} C5 3-node cycle error`)
  }

  // Editing upstream cell G1 feeding into cycle must still evaluate non-cycle H1=G1*2 cleanly,
  // while cycle cells A7 and B7 report #REF!.
  editAndRecalc(core, ctx, sheetId, 0, 6, 15)
  assert.equal(cellVal(ctx, 0, 7), 30, `${label}: upstream H1 evaluates normally`)
  assert.equal(cellVal(ctx, 6, 0), '#REF!', `${label}: downstream cycle A7 reports #REF!`)
  assert.equal(cellVal(ctx, 6, 1), '#REF!', `${label}: downstream cycle B7 reports #REF!`)

  // Independent non-cyclic DAG recalculates normally in topological order.
  editAndRecalc(core, ctx, sheetId, 8, 0, 10)
  assert.equal(cellVal(ctx, 8, 1), 30, `${label}: DAG B9=A9*3`)
  assert.equal(cellVal(ctx, 8, 2), 32, `${label}: DAG C9=B9+2`)

  // Breaking the 2-node cycle (replace B1 with literal 10) must restore normal evaluation.
  const data = ctx.luckysheetfile[0].data!
  data[0][1] = { v: 10, m: '10', ct: { fa: 'General', t: 'n' } }
  core.setFormulaCellInfoMap(ctx, [{ r: 0, c: 1, id: sheetId }], data)
  editAndRecalc(core, ctx, sheetId, 0, 1, 10)
  assert.equal(cellVal(ctx, 0, 0), 11, `${label}: A1 recovers after breaking cycle`)
  assert.equal(cellVal(ctx, 0, 3), 22, `${label}: D1 recovers after breaking cycle`)
  assert.equal(cellVal(ctx, 0, 4), 21, `${label}: E1 SUM recovers after breaking cycle`)
  assert.equal(cellVal(ctx, 0, 5), 31, `${label}: F1 recovers after breaking cycle`)
}

function runVolatileSuite(label: string, core: CoreModule): void {
  // A1: unrelated input cell
  // B1: =NOW() with stale cached 40000
  // C1: =TODAY() with stale cached 40000
  // D1: =B1+1 (dependent on NOW)
  // E1: =C1+7 (dependent on TODAY)
  // F1: =RAND() with stale cached -1
  // G1: =RANDBETWEEN(100,200) with stale cached -1
  // H1: ="TODAY()" (quoted literal, must NOT be classified volatile)
  // A2: =1+1 with stale cached 999 (non-volatile, must stay 999 on unrelated A1 edit)
  const { ctx, sheetId } = mountSheet(core, [
    { r: 0, c: 0, v: 1 },
    { r: 0, c: 1, f: '=NOW()', v: 40000 },
    { r: 0, c: 2, f: '=TODAY()', v: 40000 },
    { r: 0, c: 3, f: '=B1+1', v: 40001 },
    { r: 0, c: 4, f: '=C1+7', v: 40007 },
    { r: 0, c: 5, f: '=RAND()', v: -1 },
    { r: 0, c: 6, f: '=RANDBETWEEN(100,200)', v: -1 },
    { r: 0, c: 7, f: '="TODAY()"', v: 'STALE_LITERAL' },
    { r: 1, c: 0, f: '=1+1', v: 999 },
  ])

  const infoMap = (ctx.formulaCache.formulaCellInfoMap ?? {}) as Record<string, { isVolatile?: boolean }>
  assert.equal(infoMap[`r0c1i${sheetId}`]?.isVolatile, true, `${label}: NOW() indexed as volatile`)
  assert.equal(infoMap[`r0c2i${sheetId}`]?.isVolatile, true, `${label}: TODAY() indexed as volatile`)
  assert.equal(infoMap[`r0c5i${sheetId}`]?.isVolatile, true, `${label}: RAND() indexed as volatile`)
  assert.equal(infoMap[`r0c6i${sheetId}`]?.isVolatile, true, `${label}: RANDBETWEEN() indexed as volatile`)
  assert.equal(infoMap[`r0c7i${sheetId}`]?.isVolatile, false, `${label}: quoted "TODAY()" not volatile`)
  assert.equal(infoMap[`r1c0i${sheetId}`]?.isVolatile, false, `${label}: =1+1 not volatile`)

  // Cached values must remain untouched before any edit (no eager recalc on workbook open).
  assert.equal(cellVal(ctx, 0, 1), 40000, `${label}: cached NOW() preserved on open`)
  assert.equal(cellVal(ctx, 0, 2), 40000, `${label}: cached TODAY() preserved on open`)
  assert.equal(cellVal(ctx, 1, 0), 999, `${label}: cached =1+1 preserved on open`)

  // Edit unrelated cell A1 -> non-forced recalc must refresh all volatile cells and their dependents.
  editAndRecalc(core, ctx, sheetId, 0, 0, 42, false)

  const expectedToday = currentExcelTodaySerial()
  const nowVal = cellVal(ctx, 0, 1) as number
  const todayVal = cellVal(ctx, 0, 2) as number
  const nowDepVal = cellVal(ctx, 0, 3) as number
  const todayDepVal = cellVal(ctx, 0, 4) as number
  const randVal = cellVal(ctx, 0, 5) as number
  const randBetweenVal = cellVal(ctx, 0, 6) as number

  assert.equal(typeof todayVal, 'number', `${label}: TODAY() returns numeric serial`)
  assert.ok(
    Math.abs(todayVal - expectedToday) <= 1,
    `${label}: TODAY() refreshed from 40000 to current serial (${todayVal} vs ${expectedToday})`,
  )
  assert.equal(typeof nowVal, 'number', `${label}: NOW() returns numeric serial`)
  assert.ok(
    nowVal >= expectedToday - 1 && nowVal <= expectedToday + 2,
    `${label}: NOW() refreshed from 40000 to current serial (${nowVal})`,
  )
  assert.ok(
    Math.abs(nowDepVal - (nowVal + 1)) < 1e-9,
    `${label}: dependent D1=B1+1 refreshed (${nowDepVal} vs ${nowVal + 1})`,
  )
  assert.equal(todayDepVal, todayVal + 7, `${label}: dependent E1=C1+7 refreshed`)
  assert.ok(typeof randVal === 'number' && randVal >= 0 && randVal < 1, `${label}: RAND() refreshed to [0, 1)`)
  assert.ok(
    typeof randBetweenVal === 'number' && randBetweenVal >= 100 && randBetweenVal <= 200,
    `${label}: RANDBETWEEN(100,200) refreshed into [100, 200]`,
  )

  // Non-volatile unrelated formulas must not be unnecessarily recomputed on unrelated edits.
  assert.equal(cellVal(ctx, 0, 7), 'STALE_LITERAL', `${label}: quoted literal not treated as volatile`)
  assert.equal(cellVal(ctx, 1, 0), 999, `${label}: unrelated non-volatile =1+1 untouched`)

  // Verify persistent reverseDepIndex tracks volatileKeys and subsequent unrelated edits re-trigger RAND()
  const reverseIdx = (ctx.formulaCache as unknown as { reverseDepIndex?: { volatileKeys?: Set<string> } }).reverseDepIndex
  assert.ok(reverseIdx?.volatileKeys instanceof Set, `${label}: reverseDepIndex.volatileKeys should be populated`)
  assert.equal(reverseIdx.volatileKeys.has(`r0c1i${sheetId}`), true, `${label}: NOW() in volatileKeys`)
  assert.equal(reverseIdx.volatileKeys.has(`r0c5i${sheetId}`), true, `${label}: RAND() in volatileKeys`)
  assert.equal(reverseIdx.volatileKeys.has(`r1c0i${sheetId}`), false, `${label}: non-volatile not in volatileKeys`)

  // Force recalc parity on deterministic TODAY() and dependent E1=C1+7
  const prevToday = cellVal(ctx, 0, 2)
  const prevTodayDep = cellVal(ctx, 0, 4)
  editAndRecalc(core, ctx, sheetId, 0, 0, 99, true)
  assert.equal(cellVal(ctx, 0, 2), prevToday, `${label}: TODAY() incremental matches isForce=true`)
  assert.equal(cellVal(ctx, 0, 4), prevTodayDep, `${label}: E1=C1+7 incremental matches isForce=true`)
}

function runUpdateCellCycleSuite(label: string, core: CoreModule): void {
  const { ctx } = mountSheet(core, [
    { r: 0, c: 0, f: '=B1+1', v: 11 },
    { r: 0, c: 1, v: 10 },
  ])
  ctx.allowEdit = true

  let lastHookNewVal: unknown = null
  ctx.hooks = {
    afterUpdateCell(_r: number, _c: number, _oldVal: unknown, newVal: unknown) {
      lastHookNewVal = newVal
    },
  }

  // Step 1: Introduce cycle via updateCell(B1, "=A1+1") -> must immediately detect cycle on both A1 and B1.
  core.updateCell(ctx, 0, 1, null, '=A1+1')
  assert.equal(cellVal(ctx, 0, 0), '#REF!', `${label}: updateCell cycle creation must mark A1 as #REF!`)
  assert.equal(cellVal(ctx, 0, 1), '#REF!', `${label}: updateCell cycle creation must mark B1 as #REF!`)
  assert.equal(ctx.formulaCache.execFunctionGlobalData, null, `${label}: execFunctionGlobalData cleared after cycle creation`)

  // Step 2: Break cycle via updateCell(B1, "20") -> A1 must immediately recover to 21.
  core.updateCell(ctx, 0, 1, null, '20')
  assert.equal(cellVal(ctx, 0, 1), 20, `${label}: B1 updated to literal 20`)
  assert.equal(cellVal(ctx, 0, 0), 21, `${label}: updateCell cycle break must immediately recover A1 to 21`)
  assert.equal(ctx.formulaCache.execFunctionGlobalData, null, `${label}: execFunctionGlobalData cleared after cycle break`)

  // Verify self-cycle creation and recovery via updateCell.
  core.updateCell(ctx, 2, 0, null, '=A3+1')
  assert.equal(cellVal(ctx, 2, 0), '#REF!', `${label}: self-cycle via updateCell must mark A3 as #REF!`)
  core.updateCell(ctx, 2, 0, null, '42')
  assert.equal(cellVal(ctx, 2, 0), 42, `${label}: self-cycle break via updateCell restores literal`)
  assert.equal(lastHookNewVal, null, `${label}: afterUpdateCell is deferred via setTimeout`)
}

function runDynamicRefVolatileSuite(label: string, core: CoreModule): void {
  const sheet1Id = 'sheet_dyn_1'
  const sheet2Id = 'sheet_dyn_2'
  const makeGrid = (rows: number, cols: number): CellMatrix =>
    Array.from({ length: rows }, () => Array.from({ length: cols }, () => null))

  const s1Data = makeGrid(10, 8)
  const s2Data = makeGrid(6, 4)

  const setNum = (grid: CellMatrix, r: number, c: number, v: number): void => {
    grid[r][c] = { v, m: String(v), ct: { fa: 'General', t: 'n' } }
  }
  const calcChain: NonNullable<Sheet['calcChain']> = []
  const setFormula = (grid: CellMatrix, sheetId: string, r: number, c: number, f: string, v: number): void => {
    grid[r][c] = { v, m: String(v), f, ct: { fa: 'General', t: 'n' } }
    calcChain.push({ r, c, id: sheetId, func: [true, v, f] })
  }

  // Sheet1: B1=5, B2=10, B3=20, B4=30, C1=2
  setNum(s1Data, 0, 1, 5)
  setNum(s1Data, 1, 1, 10)
  setNum(s1Data, 2, 1, 20)
  setNum(s1Data, 3, 1, 30)
  setNum(s1Data, 0, 2, 2)

  // Sheet2: A1=100
  setNum(s2Data, 0, 0, 100)

  // Dynamic formulas on Sheet1:
  // D1 = INDIRECT("B2") -> initially 10
  // D2 = INDIRECT("B" & C1) -> initially 10
  // D3 = INDIRECT("Sheet2!A1") -> initially 100
  // D4 = SUM(OFFSET(A1, 1, 1, 3, 1)) -> B2:B4 = 60
  // D5 = OFFSET(A1, 0, 1) -> B1 = 5
  // E1 = D1 * 2 -> downstream dependent of INDIRECT
  setFormula(s1Data, sheet1Id, 0, 3, '=INDIRECT("B2")', 0)
  setFormula(s1Data, sheet1Id, 1, 3, '=INDIRECT("B" & C1)', 0)
  setFormula(s1Data, sheet1Id, 2, 3, '=INDIRECT("Sheet2!A1")', 0)
  setFormula(s1Data, sheet1Id, 3, 3, '=SUM(OFFSET(A1, 1, 1, 3, 1))', 0)
  setFormula(s1Data, sheet1Id, 4, 3, '=OFFSET(A1, 0, 1)', 0)
  setFormula(s1Data, sheet1Id, 0, 4, '=D1*2', 0)

  const ctx = core.defaultContext({} as Parameters<CoreModule['defaultContext']>[0])
  ctx.luckysheetfile = [
    {
      id: sheet1Id,
      name: 'Sheet1',
      order: 0,
      status: 1,
      row: 10,
      column: 8,
      data: s1Data,
      calcChain,
    },
    {
      id: sheet2Id,
      name: 'Sheet2',
      order: 1,
      status: 0,
      row: 6,
      column: 4,
      data: s2Data,
      calcChain: [],
    },
  ]
  ctx.currentSheetId = sheet1Id
  core.setFormulaCellInfoMap(ctx, calcChain, s1Data)

  // Initial recalc triggered by editing B2 to 15.
  editAndRecalc(core, ctx, sheet1Id, 1, 1, 15)
  assert.equal(cellVal(ctx, 0, 3), 15, `${label}: INDIRECT("B2") updates when B2 changes`)
  assert.equal(cellVal(ctx, 1, 3), 15, `${label}: INDIRECT("B" & C1) updates when B2 changes`)
  assert.equal(cellVal(ctx, 2, 3), 100, `${label}: INDIRECT("Sheet2!A1") reads Sheet2!A1`)
  assert.equal(cellVal(ctx, 3, 3), 65, `${label}: SUM(OFFSET(A1, 1, 1, 3, 1)) reflects B2=15`)
  assert.equal(cellVal(ctx, 4, 3), 5, `${label}: OFFSET(A1, 0, 1) reads B1=5`)
  assert.equal(cellVal(ctx, 0, 4), 30, `${label}: downstream dependent E1=D1*2 updates`)

  // Change C1 from 2 to 3 -> INDIRECT("B" & C1) switches from B2 to B3 (20).
  editAndRecalc(core, ctx, sheet1Id, 0, 2, 3)
  assert.equal(cellVal(ctx, 1, 3), 20, `${label}: INDIRECT("B" & C1) updates when C1 changes`)

  // Change Sheet2!A1 from 100 to 250 -> INDIRECT("Sheet2!A1") automatically recalculates.
  editAndRecalc(core, ctx, sheet2Id, 0, 0, 250)
  assert.equal(cellVal(ctx, 2, 3), 250, `${label}: cross-sheet INDIRECT updates when Sheet2!A1 changes`)

  // Change B1 from 5 to 9 -> OFFSET(A1, 0, 1) automatically recalculates.
  editAndRecalc(core, ctx, sheet1Id, 0, 1, 9)
  assert.equal(cellVal(ctx, 4, 3), 9, `${label}: OFFSET(A1, 0, 1) updates when B1 changes`)

  // Verify volatileKeys registration.
  const reverseIdx = (ctx.formulaCache as unknown as { reverseDepIndex?: { volatileKeys?: Set<string> } }).reverseDepIndex
  assert.ok(reverseIdx?.volatileKeys instanceof Set, `${label}: volatileKeys populated for INDIRECT/OFFSET`)
  assert.equal(reverseIdx.volatileKeys.has(`r0c3i${sheet1Id}`), true, `${label}: INDIRECT in volatileKeys`)
  assert.equal(reverseIdx.volatileKeys.has(`r3c3i${sheet1Id}`), true, `${label}: OFFSET in volatileKeys`)
  assert.equal(reverseIdx.volatileKeys.has(`r0c4i${sheet1Id}`), false, `${label}: non-volatile E1 not in volatileKeys`)
}

function main(): void {
  runCycleSuite('esm', esmCore)
  runCycleSuite('cjs', cjsCore)
  runUpdateCellCycleSuite('esm', esmCore)
  runUpdateCellCycleSuite('cjs', cjsCore)
  runVolatileSuite('esm', esmCore)
  runVolatileSuite('cjs', cjsCore)
  runDynamicRefVolatileSuite('esm', esmCore)
  runDynamicRefVolatileSuite('cjs', cjsCore)
  console.log('test-excel-formula-cycles-and-volatile passed')
}

main()
