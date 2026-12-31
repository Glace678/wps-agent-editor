import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import * as coreEsm from '@fortune-sheet/core'

const require = createRequire(import.meta.url)
const coreCjs = require('@fortune-sheet/core')

function makeGrid(rows, cols) {
  return Array.from({ length: rows }, () => Array.from({ length: cols }, () => null))
}

function makeContext(core, rows = 20, cols = 10) {
  const ctx = core.defaultContext()
  ctx.formulaCache = new core.FormulaCache()
  ctx.currentSheetId = 'sheet-1'
  ctx.allowEdit = true
  ctx.luckysheetCellUpdate = []
  ctx.groupValuesRefreshData = []
  ctx.config = {}
  ctx.hooks = {}
  ctx.luckysheetfile = [
    {
      id: 'sheet-1',
      name: 'Sheet1',
      order: 0,
      row: rows,
      column: cols,
      data: makeGrid(rows, cols),
      config: {},
      calcChain: [],
    },
  ]
  ctx.luckysheet_select_save = [{ row: [0, 0], column: [0, 0], row_focus: 0, column_focus: 0 }]
  return ctx
}

function hasCalcChainEntry(ctx, r, c) {
  const chain = ctx.luckysheetfile[0].calcChain || []
  return chain.some((entry) => entry.r === r && entry.c === c && entry.id === ctx.currentSheetId)
}

function runSuite(label, core) {
  // 1. Overwriting formula cells with literal values equal to their cached display text (m) or value (v)
  //    must clear `f`, remove them from `calcChain` and `formulaCellInfoMap`, and keep the literal value.
  {
    const ctx = makeContext(core)
    const data = ctx.luckysheetfile[0].data

    const cases = [
      { row: 0, formula: '=1+1', literal: '2', expectedV: 2, expectedM: '2' },
      { row: 1, formula: '=1-1', literal: '0', expectedV: 0, expectedM: '0' },
      { row: 2, formula: '=1>2', literal: 'FALSE', expectedV: false, expectedM: 'FALSE' },
      { row: 3, formula: '=TEXT(123,"00000")', literal: '00123', expectedV: 123, expectedM: '123' },
    ]

    for (const tc of cases) {
      core.updateCell(ctx, tc.row, 0, null, tc.formula)
      const before = data[tc.row][0]
      assert.equal(before.f, tc.formula, `[${label}] setup formula for row ${tc.row}`)
      assert.equal(
        hasCalcChainEntry(ctx, tc.row, 0),
        true,
        `[${label}] setup calcChain entry for row ${tc.row}`,
      )

      // Overwrite with literal matching current displayed text
      core.updateCell(ctx, tc.row, 0, null, tc.literal)
      const after = data[tc.row][0]
      assert.equal(
        after.f,
        undefined,
        `[${label}] overwriting ${tc.formula} with "${tc.literal}" must remove f`,
      )
      assert.equal(
        after.v,
        tc.expectedV,
        `[${label}] overwriting ${tc.formula} with "${tc.literal}" must store literal value`,
      )
      assert.equal(
        after.m,
        tc.expectedM,
        `[${label}] overwriting ${tc.formula} with "${tc.literal}" must preserve display text`,
      )
      assert.equal(
        hasCalcChainEntry(ctx, tc.row, 0),
        false,
        `[${label}] overwriting ${tc.formula} with "${tc.literal}" must remove calcChain entry`,
      )
      const mapKey = `r${tc.row}c0i${ctx.currentSheetId}`
      assert.equal(
        ctx.formulaCache.formulaCellInfoMap?.[mapKey],
        undefined,
        `[${label}] overwriting ${tc.formula} with "${tc.literal}" must clear formulaCellInfoMap`,
      )
    }

    // Also verify hydrated TEXT formula cell whose cached v & m are both "00123" (e.g. from XLSX import)
    data[4][0] = {
      f: '=TEXT(123,"00000")',
      v: '00123',
      m: '00123',
      ct: { fa: 'General', t: 'g' },
    }
    ctx.luckysheetfile[0].calcChain.push({
      r: 4,
      c: 0,
      id: ctx.currentSheetId,
      func: [true, '00123', '=TEXT(123,"00000")'],
    })
    core.setFormulaCellInfoMap(ctx, ctx.luckysheetfile[0].calcChain, data)
    core.updateCell(ctx, 4, 0, null, '00123')
    assert.equal(
      data[4][0].f,
      undefined,
      `[${label}] overwriting hydrated =TEXT(123,"00000") with "00123" must remove f`,
    )
    assert.equal(
      hasCalcChainEntry(ctx, 4, 0),
      false,
      `[${label}] overwriting hydrated =TEXT(123,"00000") with "00123" must remove calcChain entry`,
    )
  }

  // 2. Submitting the exact same formula string on a formula cell remains a no-op
  //    (keeps `f`, `calcChain`, and does not trigger afterUpdateCell).
  {
    const ctx = makeContext(core)
    const data = ctx.luckysheetfile[0].data
    core.updateCell(ctx, 0, 0, null, '=1+1')
    assert.equal(data[0][0].f, '=1+1')
    assert.equal(data[0][0].v, 2)

    let afterUpdateScheduled = false
    const origSetTimeout = globalThis.setTimeout
    globalThis.setTimeout = (fn, ...args) => {
      afterUpdateScheduled = true
      return origSetTimeout(fn, ...args)
    }
    try {
      ctx.hooks.afterUpdateCell = () => {}
      core.updateCell(ctx, 0, 0, null, '=1+1')
    } finally {
      globalThis.setTimeout = origSetTimeout
    }

    assert.equal(
      afterUpdateScheduled,
      false,
      `[${label}] re-submitting "=1+1" must early-return without scheduling afterUpdateCell`,
    )
    assert.equal(data[0][0].f, '=1+1', `[${label}] re-submitting "=1+1" keeps formula`)
    assert.equal(data[0][0].v, 2, `[${label}] re-submitting "=1+1" keeps value`)
    assert.equal(hasCalcChainEntry(ctx, 0, 0), true, `[${label}] re-submitting "=1+1" keeps calcChain`)
  }

  // 3. Non-formula cells (including cells with empty f: "") still short-circuit on matching v or m.
  {
    const ctx = makeContext(core)
    const data = ctx.luckysheetfile[0].data
    data[0][0] = { v: 42, m: '42', ct: { fa: 'General', t: 'n' } }
    data[1][0] = { v: 7, m: '7', f: '', ct: { fa: 'General', t: 'n' } }

    let afterUpdateScheduled = false
    const origSetTimeout = globalThis.setTimeout
    globalThis.setTimeout = (fn, ...args) => {
      afterUpdateScheduled = true
      return origSetTimeout(fn, ...args)
    }
    try {
      ctx.hooks.afterUpdateCell = () => {}
      core.updateCell(ctx, 0, 0, null, '42')
      core.updateCell(ctx, 0, 0, null, 42)
      core.updateCell(ctx, 1, 0, null, '7')
    } finally {
      globalThis.setTimeout = origSetTimeout
    }

    assert.equal(
      afterUpdateScheduled,
      false,
      `[${label}] non-formula cell with unchanged v/m must still early-return`,
    )
  }

  // 4. Clearing a formula cell with empty string "" removes f and calcChain entry,
  //    and downstream dependent formulas recalculate cleanly.
  {
    const ctx = makeContext(core)
    const data = ctx.luckysheetfile[0].data
    core.updateCell(ctx, 0, 0, null, '=1+1')
    core.updateCell(ctx, 0, 1, null, '=A1*10')
    core.updateCell(ctx, 0, 2, null, '=SUM(A1, 10)')
    assert.equal(data[0][0].v, 2)
    assert.equal(data[0][1].v, 20)
    assert.equal(data[0][2].v, 12)

    // Overwrite A1 with literal "2" (equal to cached display) and verify downstream B1/C1 stay valid
    // and A1 is removed from calcChain while B1/C1 remain in calcChain.
    core.updateCell(ctx, 0, 0, null, '2')
    core.groupValuesRefresh(ctx)
    assert.equal(data[0][0].f, undefined, `[${label}] A1 formula cleared after literal overwrite`)
    assert.equal(data[0][0].v, 2, `[${label}] A1 literal value is 2`)
    assert.equal(data[0][0].m, '2', `[${label}] A1 display text is "2"`)
    assert.equal(hasCalcChainEntry(ctx, 0, 0), false, `[${label}] A1 removed from calcChain`)
    assert.equal(hasCalcChainEntry(ctx, 0, 1), true, `[${label}] B1 stays in calcChain`)
    assert.equal(hasCalcChainEntry(ctx, 0, 2), true, `[${label}] C1 stays in calcChain`)
    assert.equal(data[0][1].v, 20, `[${label}] B1 evaluates to 20`)
    assert.equal(data[0][2].v, 12, `[${label}] C1 evaluates to 12`)

    // Now set A1 back to a formula and clear it with "" -> downstream formulas recalculate.
    core.updateCell(ctx, 0, 0, null, '=3+4')
    core.groupValuesRefresh(ctx)
    assert.equal(data[0][0].f, '=3+4')
    assert.equal(data[0][1].v, 70)
    assert.equal(data[0][2].v, 17)

    core.updateCell(ctx, 0, 0, null, '')
    core.groupValuesRefresh(ctx)
    assert.equal(data[0][0].f, undefined, `[${label}] clearing formula with "" removes f`)
    assert.equal(hasCalcChainEntry(ctx, 0, 0), false, `[${label}] clearing formula with "" removes calcChain`)
    assert.equal(data[0][2].v, 10, `[${label}] downstream C1 = SUM(A1, 10) recalculates to 10 after A1 cleared`)
  }

  // 5. Overwriting a formula cell formatted as text ("@") with same display string also removes f.
  {
    const ctx = makeContext(core)
    const data = ctx.luckysheetfile[0].data
    data[0][0] = {
      f: '=TEXT(123,"00000")',
      v: '00123',
      m: '00123',
      ct: { fa: '@', t: 's' },
    }
    ctx.luckysheetfile[0].calcChain.push({
      r: 0,
      c: 0,
      id: ctx.currentSheetId,
      func: [true, '00123', '=TEXT(123,"00000")'],
    })
    core.setFormulaCellInfoMap(ctx, ctx.luckysheetfile[0].calcChain, data)

    core.updateCell(ctx, 0, 0, null, '00123')
    assert.equal(data[0][0].f, undefined, `[${label}] text-formatted formula cell removes f on equal literal`)
    assert.equal(data[0][0].v, '00123', `[${label}] text-formatted formula cell preserves "00123" string`)
    assert.equal(hasCalcChainEntry(ctx, 0, 0), false, `[${label}] text-formatted formula cell removed from calcChain`)
  }

  // 6. Direct edit (`updateCell`) of "=1+1" on an "@" text-formatted cell stores literal text
  //    without executing formula or adding to calcChain, while General cells still evaluate "=1+1".
  {
    const ctx = makeContext(core)
    const data = ctx.luckysheetfile[0].data
    data[0][0] = { ct: { fa: '@', t: 's' } }
    data[0][1] = { ct: { fa: 'General', t: 'g' } }

    core.updateCell(ctx, 0, 0, null, '=1+1')
    assert.equal(data[0][0].v, '=1+1', `[${label}] @ text cell stores "=1+1" literally in v`)
    assert.equal(data[0][0].m, '=1+1', `[${label}] @ text cell stores "=1+1" literally in m`)
    assert.equal(data[0][0].f, undefined, `[${label}] @ text cell does not store f`)
    assert.equal(data[0][0].ct?.fa, '@', `[${label}] @ text cell preserves @ format`)
    assert.equal(hasCalcChainEntry(ctx, 0, 0), false, `[${label}] @ text cell is not added to calcChain`)
    assert.equal(
      ctx.formulaCache.formulaCellInfoMap?.[`r0c0i${ctx.currentSheetId}`],
      undefined,
      `[${label}] @ text cell is not added to formulaCellInfoMap`,
    )

    // Re-submitting "=1+1" on an already-literal @ text cell remains a no-op
    let afterUpdateScheduled = false
    const origSetTimeout = globalThis.setTimeout
    globalThis.setTimeout = (fn, ...args) => {
      afterUpdateScheduled = true
      return origSetTimeout(fn, ...args)
    }
    try {
      ctx.hooks.afterUpdateCell = () => {}
      core.updateCell(ctx, 0, 0, null, '=1+1')
    } finally {
      globalThis.setTimeout = origSetTimeout
    }
    assert.equal(
      afterUpdateScheduled,
      false,
      `[${label}] re-submitting "=1+1" on literal @ text cell early-returns as no-op`,
    )

    // Ordinary General cell still evaluates "=1+1"
    core.updateCell(ctx, 0, 1, null, '=1+1')
    assert.equal(data[0][1].v, 2, `[${label}] General cell evaluates "=1+1" to 2`)
    assert.equal(data[0][1].f, '=1+1', `[${label}] General cell stores formula "=1+1"`)
    assert.equal(hasCalcChainEntry(ctx, 0, 1), true, `[${label}] General cell enters calcChain`)
  }

  // 7. Formula cell reformatted to "@" then re-committed with the same "=1+1" string
  //    must convert to literal text, clear old f, remove calcChain, and recalc dependents.
  {
    const ctx = makeContext(core)
    const data = ctx.luckysheetfile[0].data
    core.updateCell(ctx, 0, 0, null, '=1+1')
    core.updateCell(ctx, 0, 1, null, '=ISNUMBER(A1)')
    assert.equal(data[0][0].f, '=1+1')
    assert.equal(data[0][0].v, 2)
    assert.equal(data[0][1].v, true)
    assert.equal(hasCalcChainEntry(ctx, 0, 0), true)

    // User changes A1 format to Text ("@") and re-commits "=1+1"
    data[0][0].ct = { fa: '@', t: 's' }
    core.updateCell(ctx, 0, 0, null, '=1+1')
    core.groupValuesRefresh(ctx)

    assert.equal(data[0][0].v, '=1+1', `[${label}] reformatted @ formula cell stores literal "=1+1"`)
    assert.equal(data[0][0].m, '=1+1', `[${label}] reformatted @ formula cell displays "=1+1"`)
    assert.equal(data[0][0].f, undefined, `[${label}] reformatted @ formula cell clears old f`)
    assert.equal(hasCalcChainEntry(ctx, 0, 0), false, `[${label}] reformatted @ formula cell removed from calcChain`)
    assert.equal(
      ctx.formulaCache.formulaCellInfoMap?.[`r0c0i${ctx.currentSheetId}`],
      undefined,
      `[${label}] reformatted @ formula cell cleared from formulaCellInfoMap`,
    )
    assert.equal(data[0][1].v, false, `[${label}] dependent B1 = ISNUMBER(A1) updates to false`)
  }
}

runSuite('ESM', coreEsm)
runSuite('CJS', coreCjs)
console.log('test-excel-update-cell-formula-literal: all assertions passed')
