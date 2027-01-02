// Regression test for @fortune-sheet/core compute() / getComputeMap():
// 1. dataBar extremum scan (`!_.isNil(cell.v)`), float/negative/equal-value/NaN safety
// 2. colorGradation 2-color & 3-color array indexing (`format[0]` max, `format[1]` mid/min, `format[2]` min)
// 3. Overlapping conditional format rules (default + colorGradation, dataBar + colorGradation)
// 4. Malformed format arrays safely skipped without throwing
// Verified across both ESM and CJS bundles of @fortune-sheet/core.
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import * as coreEsm from '@fortune-sheet/core'

const require = createRequire(import.meta.url)
const coreCjs = require('@fortune-sheet/core')

function makeNumCell(v) {
  return { v, m: String(v), ct: { fa: 'General', t: 'n' } }
}

function makeStrCell(v) {
  return { v, m: String(v), ct: { fa: '@', t: 's' } }
}

function makeCtxWithRules(data, rules) {
  const sheetId = 'sheet_cf'
  const ctx = {
    currentSheetId: sheetId,
    luckysheetfile: [
      {
        id: sheetId,
        name: 'Sheet1',
        status: 1,
        order: 0,
        row: data.length,
        column: data[0]?.length ?? 0,
        data,
        luckysheet_conditionformat_save: rules,
      },
    ],
  }
  return ctx
}

function runSuite(core, label) {
  const { getComputeMap, getColorGradation } = core

  // 1. dataBar: positive values + empty/text/NaN cells ignored
  {
    const data = [
      [makeNumCell(25)],
      [makeNumCell(50)],
      [makeNumCell(100)],
      [null],
      [makeStrCell('text')],
      [{ v: 'not-a-num', m: 'not-a-num', ct: { fa: 'General', t: 'n' } }],
      [{ v: '', m: '', ct: { fa: 'General', t: 'n' } }],
    ]
    const rules = [
      {
        type: 'dataBar',
        cellrange: [{ row: [0, 6], column: [0, 0] }],
        format: ['#638ec6', '#ffffff'],
      },
    ]
    const map = getComputeMap(makeCtxWithRules(data, rules))
    assert.ok(map['0_0']?.dataBar, `[${label}] dataBar should populate 0_0`)
    assert.equal(map['0_0'].dataBar.valueType, 'plus', `[${label}] 0_0 valueType`)
    assert.equal(map['0_0'].dataBar.plusLen, 1, `[${label}] 0_0 plusLen`)
    assert.equal(map['0_0'].dataBar.valueLen, 0.25, `[${label}] 0_0 valueLen`)
    assert.equal(map['1_0'].dataBar.valueLen, 0.5, `[${label}] 1_0 valueLen`)
    assert.equal(map['2_0'].dataBar.valueLen, 1, `[${label}] 2_0 valueLen`)
    assert.equal(map['3_0'], undefined, `[${label}] null cell should not have dataBar`)
    assert.equal(map['4_0'], undefined, `[${label}] text cell should not have dataBar`)
    assert.equal(map['5_0'], undefined, `[${label}] NaN numeric cell should not have dataBar`)
    assert.equal(map['6_0'], undefined, `[${label}] empty-string numeric cell should not have dataBar`)
  }

  // 2. dataBar: mixed negative and positive values + zero
  {
    const data = [
      [makeNumCell(-50)],
      [makeNumCell(-25)],
      [makeNumCell(0)],
      [makeNumCell(50)],
    ]
    const rules = [
      {
        type: 'dataBar',
        cellrange: [{ row: [0, 3], column: [0, 0] }],
        format: ['#638ec6', '#ffffff'],
      },
    ]
    const map = getComputeMap(makeCtxWithRules(data, rules))
    assert.equal(map['0_0'].dataBar.valueType, 'minus', `[${label}] -50 valueType`)
    assert.equal(map['0_0'].dataBar.minusLen, 0.5, `[${label}] -50 minusLen`)
    assert.equal(map['0_0'].dataBar.valueLen, 1, `[${label}] -50 valueLen`)
    assert.equal(map['1_0'].dataBar.valueLen, 0.5, `[${label}] -25 valueLen`)
    assert.equal(map['2_0'], undefined, `[${label}] 0 in mixed range has no bar`)
    assert.equal(map['3_0'].dataBar.valueType, 'plus', `[${label}] 50 valueType`)
    assert.equal(map['3_0'].dataBar.plusLen, 0.5, `[${label}] 50 plusLen`)
    assert.equal(map['3_0'].dataBar.minusLen, 0.5, `[${label}] 50 minusLen`)
    assert.equal(map['3_0'].dataBar.valueLen, 1, `[${label}] 50 valueLen`)
  }

  // 3. dataBar: all-equal negative values (min === max < 0) must not divide by zero
  {
    const data = [
      [makeNumCell(-10)],
      [makeNumCell(-10)],
    ]
    const rules = [
      {
        type: 'dataBar',
        cellrange: [{ row: [0, 1], column: [0, 0] }],
        format: ['#638ec6'],
      },
    ]
    const map = getComputeMap(makeCtxWithRules(data, rules))
    assert.equal(map['0_0'].dataBar.valueType, 'minus', `[${label}] equal neg valueType`)
    assert.equal(map['0_0'].dataBar.minusLen, 1, `[${label}] equal neg minusLen must be 1`)
    assert.equal(map['0_0'].dataBar.valueLen, 1, `[${label}] equal neg valueLen must be 1`)
    assert.ok(Number.isFinite(map['0_0'].dataBar.minusLen), `[${label}] minusLen finite`)
    assert.ok(Number.isFinite(map['0_0'].dataBar.valueLen), `[${label}] valueLen finite`)
  }

  // 4. dataBar: all-equal positive values & all-zero values & floats
  {
    const equalPos = getComputeMap(makeCtxWithRules(
      [[makeNumCell(42)], [makeNumCell(42)]],
      [{ type: 'dataBar', cellrange: [{ row: [0, 1], column: [0, 0] }], format: ['#638ec6'] }],
    ))
    assert.equal(equalPos['0_0'].dataBar.valueLen, 1, `[${label}] equal positive valueLen`)
    assert.equal(equalPos['1_0'].dataBar.valueLen, 1, `[${label}] equal positive valueLen 2`)

    const allZero = getComputeMap(makeCtxWithRules(
      [[makeNumCell(0)], [makeNumCell(0)]],
      [{ type: 'dataBar', cellrange: [{ row: [0, 1], column: [0, 0] }], format: ['#638ec6'] }],
    ))
    assert.equal(allZero['0_0'].dataBar.valueLen, 1, `[${label}] all-zero valueLen`)

    const floats = getComputeMap(makeCtxWithRules(
      [[makeNumCell(0.25)], [makeNumCell(0.5)], [makeNumCell(1.0)]],
      [{ type: 'dataBar', cellrange: [{ row: [0, 2], column: [0, 0] }], format: ['#638ec6'] }],
    ))
    assert.equal(floats['0_0'].dataBar.valueLen, 0.25, `[${label}] float 0.25 valueLen`)
    assert.equal(floats['1_0'].dataBar.valueLen, 0.5, `[${label}] float 0.5 valueLen`)
    assert.equal(floats['2_0'].dataBar.valueLen, 1, `[${label}] float 1.0 valueLen`)
  }

  // 5. colorGradation: 3-color scale (min, between min & avg, avg, between avg & max, max)
  {
    const maxColor = 'rgb(99, 190, 123)'
    const midColor = 'rgb(255, 235, 132)'
    const minColor = 'rgb(248, 105, 107)'
    // Values: 0, 25, 50, 75, 100 -> min=0, avg=50, max=100
    const data = [
      [makeNumCell(0)],
      [makeNumCell(25)],
      [makeNumCell(50)],
      [makeNumCell(75)],
      [makeNumCell(100)],
    ]
    const rules = [
      {
        type: 'colorGradation',
        cellrange: [{ row: [0, 4], column: [0, 0] }],
        format: [maxColor, midColor, minColor],
      },
    ]
    const map = getComputeMap(makeCtxWithRules(data, rules))
    assert.equal(map['0_0']?.cellColor, minColor, `[${label}] 3-color min cell must use format[2]`)
    assert.equal(
      map['1_0']?.cellColor,
      getColorGradation(minColor, midColor, 0, 50, 25),
      `[${label}] 3-color lower interpolation`,
    )
    assert.equal(map['2_0']?.cellColor, midColor, `[${label}] 3-color avg cell must use format[1]`)
    assert.equal(
      map['3_0']?.cellColor,
      getColorGradation(midColor, maxColor, 50, 100, 75),
      `[${label}] 3-color upper interpolation`,
    )
    assert.equal(map['4_0']?.cellColor, maxColor, `[${label}] 3-color max cell must use format[0]`)
  }

  // 6. colorGradation: 2-color scale (min, mid, max)
  {
    const maxColor = 'rgb(99, 190, 123)'
    const minColor = 'rgb(255, 255, 255)'
    const data = [
      [makeNumCell(10)],
      [makeNumCell(20)],
      [makeNumCell(30)],
    ]
    const rules = [
      {
        type: 'colorGradation',
        cellrange: [{ row: [0, 2], column: [0, 0] }],
        format: [maxColor, minColor],
      },
    ]
    const map = getComputeMap(makeCtxWithRules(data, rules))
    assert.equal(map['0_0']?.cellColor, minColor, `[${label}] 2-color min cell must use format[1]`)
    assert.equal(
      map['1_0']?.cellColor,
      getColorGradation(minColor, maxColor, 10, 30, 20),
      `[${label}] 2-color interpolated cell`,
    )
    assert.equal(map['2_0']?.cellColor, maxColor, `[${label}] 2-color max cell must use format[0]`)
  }

  // 7. colorGradation: overlapping with default rule & dataBar rule (3-color + 2-color)
  {
    const maxColor = 'rgb(99, 190, 123)'
    const midColor = 'rgb(255, 235, 132)'
    const minColor = 'rgb(248, 105, 107)'
    // Values: 0, 25, 50, 75, 100 -> covers every branch in overlap path
    const data = [
      [makeNumCell(0)],
      [makeNumCell(25)],
      [makeNumCell(50)],
      [makeNumCell(75)],
      [makeNumCell(100)],
    ]
    const rules3 = [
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
        format: ['#638ec6', '#ffffff'],
      },
      {
        type: 'colorGradation',
        cellrange: [{ row: [0, 4], column: [0, 0] }],
        format: [maxColor, midColor, minColor],
      },
    ]
    const map3 = getComputeMap(makeCtxWithRules(data, rules3))
    assert.equal(map3['0_0']?.cellColor, minColor, `[${label}] overlap 3-color min cellColor`)
    assert.equal(map3['0_0']?.textColor, '#112233', `[${label}] overlap 3-color preserves textColor`)
    assert.ok(map3['0_0']?.dataBar, `[${label}] overlap 3-color preserves dataBar`)
    assert.equal(
      map3['1_0']?.cellColor,
      getColorGradation(minColor, midColor, 0, 50, 25),
      `[${label}] overlap 3-color (min, avg) interpolation must not throw`,
    )
    assert.equal(map3['1_0']?.textColor, '#112233', `[${label}] overlap 3-color preserves textColor on 1_0`)
    assert.equal(map3['2_0']?.cellColor, midColor, `[${label}] overlap 3-color avg cellColor`)
    assert.equal(
      map3['3_0']?.cellColor,
      getColorGradation(midColor, maxColor, 50, 100, 75),
      `[${label}] overlap 3-color (avg, max) interpolation`,
    )
    assert.equal(map3['4_0']?.cellColor, maxColor, `[${label}] overlap 3-color max cellColor`)

    // 2-color overlap
    const rules2 = [
      {
        type: 'default',
        conditionName: 'greaterThan',
        conditionValue: [-1],
        cellrange: [{ row: [0, 2], column: [0, 0] }],
        format: { textColor: '#445566', cellColor: '#dddddd' },
      },
      {
        type: 'colorGradation',
        cellrange: [{ row: [0, 2], column: [0, 0] }],
        format: [maxColor, minColor],
      },
    ]
    const map2 = getComputeMap(makeCtxWithRules(
      [[makeNumCell(0)], [makeNumCell(50)], [makeNumCell(100)]],
      rules2,
    ))
    assert.equal(map2['0_0']?.cellColor, minColor, `[${label}] overlap 2-color min cellColor`)
    assert.equal(map2['0_0']?.textColor, '#445566', `[${label}] overlap 2-color preserves textColor on min`)
    assert.equal(
      map2['1_0']?.cellColor,
      getColorGradation(minColor, maxColor, 0, 100, 50),
      `[${label}] overlap 2-color mid interpolation`,
    )
    assert.equal(map2['2_0']?.cellColor, maxColor, `[${label}] overlap 2-color max cellColor`)
    assert.equal(map2['2_0']?.textColor, '#445566', `[${label}] overlap 2-color preserves textColor on max`)
  }

  // 8. colorGradation: equal values (max === min), getColorGradation zero span, and malformed format skipped
  {
    const maxColor = 'rgb(99, 190, 123)'
    const midColor = 'rgb(255, 235, 132)'
    const minColor = 'rgb(248, 105, 107)'

    const equalMap = getComputeMap(makeCtxWithRules(
      [[makeNumCell(7)], [makeNumCell(7)]],
      [{ type: 'colorGradation', cellrange: [{ row: [0, 1], column: [0, 0] }], format: [maxColor, midColor, minColor] }],
    ))
    assert.equal(equalMap['0_0']?.cellColor, minColor, `[${label}] equal values 3-color no NaN`)
    assert.equal(equalMap['1_0']?.cellColor, minColor, `[${label}] equal values 3-color cell 2`)

    assert.equal(
      getColorGradation(minColor, maxColor, 5, 5, 5),
      minColor,
      `[${label}] getColorGradation with value1 === value2 must not return NaN`,
    )

    const malformedMap = getComputeMap(makeCtxWithRules(
      [[makeNumCell(1)], [makeNumCell(2)]],
      [
        { type: 'colorGradation', cellrange: [{ row: [0, 1], column: [0, 0] }], format: [] },
        { type: 'colorGradation', cellrange: [{ row: [0, 1], column: [0, 0] }], format: [maxColor] },
        { type: 'colorGradation', cellrange: [{ row: [0, 1], column: [0, 0] }], format: null },
      ],
    ))
    assert.deepEqual(malformedMap, {}, `[${label}] malformed colorGradation format should be safely skipped`)
  }
}

runSuite(coreEsm, 'ESM')
runSuite(coreCjs, 'CJS')
console.log('test-excel-cf-databar-color-gradation passed (ESM + CJS)')
