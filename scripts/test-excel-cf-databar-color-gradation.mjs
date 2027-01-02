// Regression tests for @fortune-sheet/core compute() / getComputeMap() fixes:
// 1. dataBar min/max scan condition (!_.isNil(cell.v)) & safe numeric parsing
// 2. colorGradation array indexing (2-color and 3-color) & overlapping rules
// 3. Edge cases: equal values (max === min), negative/mixed values, floats,
//    empty/text/NaN cells, and invalid/short format arrays (< 2 colors).
// Runs against both ESM and CJS dist bundles.
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import * as coreEsm from '@fortune-sheet/core'

const require = createRequire(import.meta.url)
const coreCjs = require('@fortune-sheet/core')

function numCell(v) {
  return { v, m: String(v), ct: { fa: 'General', t: 'n' } }
}

function textCell(v) {
  return { v, m: String(v), ct: { fa: '@', t: 's' } }
}

function buildCtx(core, data, rules) {
  const ctx = core.defaultContext()
  ctx.currentSheetId = 'sheet_cf'
  ctx.luckysheetfile = [
    {
      id: 'sheet_cf',
      name: 'CF',
      status: 1,
      order: 0,
      data,
      luckysheet_conditionformat_save: rules,
      config: {},
    },
  ]
  return ctx
}

function runSuite(core, label) {
  // 1. dataBar: positive integers + decimals + empty/text/NaN cells ignored
  {
    const data = [
      [numCell(10)],
      [numCell(25.5)],
      [numCell(50)],
      [null],
      [textCell('ignored')],
      [{ v: 'not-a-number', m: 'not-a-number', ct: { fa: 'General', t: 'n' } }],
      [{ v: '', m: '', ct: { fa: 'General', t: 'n' } }],
    ]
    const rules = [
      {
        type: 'dataBar',
        cellrange: [{ row: [0, 6], column: [0, 0] }],
        format: ['rgb(99, 142, 198)'],
      },
    ]
    const map = core.getComputeMap(buildCtx(core, data, rules))
    assert.ok(map && Object.keys(map).length === 3, `[${label}] dataBar must populate all 3 valid numeric cells`)
    assert.equal(map['0_0'].dataBar.valueType, 'plus', `[${label}] row 0 dataBar valueType`)
    assert.equal(map['0_0'].dataBar.plusLen, 1, `[${label}] row 0 dataBar plusLen`)
    assert.equal(map['0_0'].dataBar.valueLen, 0.2, `[${label}] row 0 dataBar valueLen`)
    assert.equal(map['1_0'].dataBar.valueLen, 0.51, `[${label}] row 1 float dataBar valueLen`)
    assert.equal(map['2_0'].dataBar.valueLen, 1, `[${label}] row 2 max dataBar valueLen`)
    assert.equal(map['3_0'], undefined, `[${label}] null cell skipped`)
    assert.equal(map['4_0'], undefined, `[${label}] text cell skipped`)
    assert.equal(map['5_0'], undefined, `[${label}] NaN numeric cell skipped`)
    assert.equal(map['6_0'], undefined, `[${label}] empty-string numeric cell skipped`)
  }

  // 2. dataBar: mixed negative & positive values
  {
    const data = [[numCell(-20)], [numCell(0)], [numCell(80)]]
    const rules = [
      {
        type: 'dataBar',
        cellrange: [{ row: [0, 2], column: [0, 0] }],
        format: ['rgb(99, 142, 198)'],
      },
    ]
    const map = core.getComputeMap(buildCtx(core, data, rules))
    assert.equal(map['0_0'].dataBar.valueType, 'minus', `[${label}] negative cell valueType`)
    assert.equal(map['0_0'].dataBar.minusLen, 0.2, `[${label}] mixed range minusLen`)
    assert.equal(map['0_0'].dataBar.valueLen, 1, `[${label}] min negative valueLen`)
    assert.equal(map['1_0'], undefined, `[${label}] zero value has no bar in mixed range`)
    assert.equal(map['2_0'].dataBar.valueType, 'plus', `[${label}] positive cell valueType`)
    assert.equal(map['2_0'].dataBar.plusLen, 0.8, `[${label}] mixed range plusLen`)
    assert.equal(map['2_0'].dataBar.minusLen, 0.2, `[${label}] positive cell carries minusLen`)
    assert.equal(map['2_0'].dataBar.valueLen, 1, `[${label}] max positive valueLen`)
  }

  // 3. dataBar: all-negative and all-equal edge cases (no NaN / Infinity)
  {
    const cases = [
      { name: 'all-equal-positive', values: [42, 42], expectedType: 'plus', expectedLen: 1 },
      { name: 'all-zero', values: [0, 0], expectedType: 'plus', expectedLen: 1 },
      { name: 'all-equal-negative', values: [-15, -15], expectedType: 'minus', expectedLen: 1 },
      { name: 'all-negative-distinct', values: [-20, -10], expectedType: 'minus', expectedLen: 1 },
    ]
    for (const tc of cases) {
      const data = tc.values.map((v) => [numCell(v)])
      const rules = [
        {
          type: 'dataBar',
          cellrange: [{ row: [0, data.length - 1], column: [0, 0] }],
          format: ['rgb(99, 142, 198)'],
        },
      ]
      const map = core.getComputeMap(buildCtx(core, data, rules))
      assert.ok(map['0_0']?.dataBar, `[${label}] ${tc.name}: row 0 must have dataBar`)
      assert.equal(map['0_0'].dataBar.valueType, tc.expectedType, `[${label}] ${tc.name}: valueType`)
      assert.equal(map['0_0'].dataBar.valueLen, tc.expectedLen, `[${label}] ${tc.name}: valueLen`)
      assert.ok(Number.isFinite(map['0_0'].dataBar.valueLen), `[${label}] ${tc.name}: finite valueLen`)
      if (tc.expectedType === 'minus') {
        assert.equal(map['0_0'].dataBar.minusLen, 1, `[${label}] ${tc.name}: all-negative minusLen must be 1`)
      }
      assert.ok(Number.isFinite(map['1_0'].dataBar.valueLen), `[${label}] ${tc.name}: row 1 finite valueLen`)
    }
  }

  // 4. colorGradation (3-color): min, low-mid, avg, high-mid, max
  const format3 = ['rgb(99, 190, 123)', 'rgb(255, 235, 132)', 'rgb(248, 105, 107)']
  {
    const data = [
      [numCell(0)],
      [numCell(25)],
      [numCell(50)],
      [numCell(75)],
      [numCell(100)],
      [null],
      [textCell('txt')],
    ]
    const rules = [
      {
        type: 'colorGradation',
        cellrange: [{ row: [0, 6], column: [0, 0] }],
        format: format3,
      },
    ]
    const map = core.getComputeMap(buildCtx(core, data, rules))
    assert.equal(map['0_0']?.cellColor, format3[2], `[${label}] 3-color min must use format[2]`)
    assert.equal(map['1_0']?.cellColor, 'rgb(252, 170, 120)', `[${label}] 3-color low-mid interpolation`)
    assert.equal(map['2_0']?.cellColor, format3[1], `[${label}] 3-color avg must use format[1]`)
    assert.equal(map['3_0']?.cellColor, 'rgb(177, 213, 128)', `[${label}] 3-color high-mid interpolation`)
    assert.equal(map['4_0']?.cellColor, format3[0], `[${label}] 3-color max must use format[0]`)
    assert.equal(map['5_0'], undefined, `[${label}] 3-color null cell skipped`)
    assert.equal(map['6_0'], undefined, `[${label}] 3-color text cell skipped`)
  }

  // 5. colorGradation (2-color): min, mid, max
  const format2 = ['rgb(99, 190, 123)', 'rgb(255, 255, 255)']
  {
    const data = [[numCell(0)], [numCell(50)], [numCell(100)]]
    const rules = [
      {
        type: 'colorGradation',
        cellrange: [{ row: [0, 2], column: [0, 0] }],
        format: format2,
      },
    ]
    const map = core.getComputeMap(buildCtx(core, data, rules))
    assert.equal(map['0_0']?.cellColor, format2[1], `[${label}] 2-color min must use format[1]`)
    assert.equal(map['1_0']?.cellColor, 'rgb(177, 223, 189)', `[${label}] 2-color mid interpolation`)
    assert.equal(map['2_0']?.cellColor, format2[0], `[${label}] 2-color max must use format[0]`)
  }

  // 6. Overlapping rules: default + 3-color colorGradation + dataBar (must NOT throw TypeError and must merge cleanly)
  {
    const data = [
      [numCell(0)],
      [numCell(25)],
      [numCell(50)],
      [numCell(75)],
      [numCell(100)],
    ]
    const rules = [
      {
        type: 'default',
        conditionName: 'greaterThan',
        conditionValue: [-1],
        cellrange: [{ row: [0, 4], column: [0, 0] }],
        format: { textColor: '#112233', cellColor: '#eeeeee' },
      },
      {
        type: 'dataBar',
        cellrange: [{ row: [0, 4], column: [0, 0] }],
        format: ['rgb(99, 142, 198)'],
      },
      {
        type: 'colorGradation',
        cellrange: [{ row: [0, 4], column: [0, 0] }],
        format: format3,
      },
    ]
    const map = core.getComputeMap(buildCtx(core, data, rules))
    assert.equal(map['0_0'].cellColor, format3[2], `[${label}] overlap 3-color min`)
    assert.equal(map['1_0'].cellColor, 'rgb(252, 170, 120)', `[${label}] overlap 3-color low-mid`)
    assert.equal(map['2_0'].cellColor, format3[1], `[${label}] overlap 3-color avg`)
    assert.equal(map['3_0'].cellColor, 'rgb(177, 213, 128)', `[${label}] overlap 3-color high-mid`)
    assert.equal(map['4_0'].cellColor, format3[0], `[${label}] overlap 3-color max`)
    for (let r = 0; r <= 4; r += 1) {
      assert.equal(map[`${r}_0`].textColor, '#112233', `[${label}] overlap preserves textColor on row ${r}`)
      assert.ok(map[`${r}_0`].dataBar, `[${label}] overlap preserves dataBar on row ${r}`)
    }
  }

  // 7. Overlapping rules: default + 2-color colorGradation (min, mid, max)
  {
    const data = [[numCell(-10)], [numCell(0)], [numCell(10)]]
    const rules = [
      {
        type: 'default',
        conditionName: 'between',
        conditionValue: [-10, 10],
        cellrange: [{ row: [0, 2], column: [0, 0] }],
        format: { textColor: '#445566', cellColor: '#dddddd' },
      },
      {
        type: 'colorGradation',
        cellrange: [{ row: [0, 2], column: [0, 0] }],
        format: format2,
      },
    ]
    const map = core.getComputeMap(buildCtx(core, data, rules))
    assert.equal(map['0_0'].cellColor, format2[1], `[${label}] overlap 2-color min`)
    assert.equal(map['1_0'].cellColor, 'rgb(177, 223, 189)', `[${label}] overlap 2-color mid`)
    assert.equal(map['2_0'].cellColor, format2[0], `[${label}] overlap 2-color max`)
    assert.equal(map['0_0'].textColor, '#445566', `[${label}] overlap 2-color preserves textColor`)
    assert.equal(map['2_0'].textColor, '#445566', `[${label}] overlap 2-color max preserves textColor`)
  }

  // 8. colorGradation edge cases: all-equal values & short/invalid format arrays (< 2)
  {
    const equalData = [[numCell(7)], [numCell(7)], [numCell(7)]]
    const map3 = core.getComputeMap(
      buildCtx(core, equalData, [
        { type: 'colorGradation', cellrange: [{ row: [0, 2], column: [0, 0] }], format: format3 },
      ]),
    )
    assert.equal(map3['0_0'].cellColor, format3[2], `[${label}] 3-color equal values use minColor without NaN`)
    assert.equal(map3['2_0'].cellColor, format3[2], `[${label}] 3-color equal values consistent`)

    const map2 = core.getComputeMap(
      buildCtx(core, equalData, [
        { type: 'colorGradation', cellrange: [{ row: [0, 2], column: [0, 0] }], format: format2 },
      ]),
    )
    assert.equal(map2['0_0'].cellColor, format2[1], `[${label}] 2-color equal values use minColor without NaN`)

    for (const badFormat of [[], ['rgb(0, 0, 0)'], null, undefined]) {
      const badMap = core.getComputeMap(
        buildCtx(core, equalData, [
          { type: 'colorGradation', cellrange: [{ row: [0, 2], column: [0, 0] }], format: badFormat },
        ]),
      )
      assert.deepEqual(badMap, {}, `[${label}] short/invalid colorGradation format safely skipped`)
    }
  }
}

runSuite(coreEsm, 'ESM')
runSuite(coreCjs, 'CJS')

console.log('test-excel-cf-databar-color-gradation passed (ESM + CJS)')
