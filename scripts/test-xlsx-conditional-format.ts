import assert from 'node:assert/strict'
import ExcelJS from 'exceljs'
import type { Sheet } from '@fortune-sheet/core'
import {
  applyFortuneConditionalFormats,
  collectFortuneConditionalFormats,
} from '../src/lightweight-office/utils/xlsx-conditional-format'
import {
  sheetsToXlsxBuffer,
  xlsxBufferToSheets,
} from '../src/lightweight-office/utils/xlsx-convert'

const TEST_THEME_COLORS = [
  'FFFFFF', // 0 lt1
  '000000', // 1 dk1
  'EEECE1', // 2 lt2
  '1F497D', // 3 dk2
  '4F81BD', // 4 accent1
  'C0504D', // 5 accent2
  '9BBB59', // 6 accent3
  '8064A2', // 7 accent4
  '4BACC6', // 8 accent5
  'F79646', // 9 accent6
  '0000FF', // 10 hlink
  '800080', // 11 folHlink
]

function makeMockWorksheet(
  conditionalFormattings: Array<{ ref: string; rules: unknown[] }>,
): ExcelJS.Worksheet {
  return { conditionalFormattings } as unknown as ExcelJS.Worksheet
}

async function assertDxfBgColorFallback(): Promise<void> {
  // 1. Direct mock: DXF fill with bgColor only, and fgColor: { auto: true } + valid bgColor.
  const ws = makeMockWorksheet([
    {
      ref: 'A1:A5',
      rules: [
        {
          type: 'cellIs',
          operator: 'greaterThan',
          formulae: ['10'],
          style: {
            font: { color: { argb: 'FF9C0006' } },
            fill: { bgColor: { argb: 'FFFFC7CE' } },
          },
        },
        {
          type: 'cellIs',
          operator: 'lessThan',
          formulae: ['0'],
          style: {
            fill: {
              fgColor: { auto: true },
              bgColor: { theme: 5 }, // #C0504D
            },
          },
        },
      ],
    },
  ])

  const rules = collectFortuneConditionalFormats(ws, TEST_THEME_COLORS) as Array<{
    conditionName?: string
    format?: { textColor: string | null; cellColor: string | null }
  }> | undefined
  assert.ok(rules && rules.length === 2)
  assert.equal(rules[0].format?.textColor, '#9C0006')
  assert.equal(rules[0].format?.cellColor, '#FFC7CE')
  assert.equal(rules[1].format?.textColor, null)
  assert.equal(rules[1].format?.cellColor, '#C0504D')

  // 2. Real XLSX workbook with bgColor-only DXF fill.
  const workbook = new ExcelJS.Workbook()
  const sheet = workbook.addWorksheet('DxfBg')
  sheet.getCell('B1').value = 10
  sheet.addConditionalFormatting({
    ref: 'B1:B4',
    rules: [{
      type: 'cellIs',
      operator: 'greaterThan',
      priority: 1,
      formulae: [5],
      style: {
        fill: {
          type: 'pattern',
          pattern: 'solid',
          bgColor: { argb: 'FFC6EFCE' },
        },
      },
    }],
  })
  const buf = Uint8Array.from(new Uint8Array(await workbook.xlsx.writeBuffer())).buffer
  const imported = await xlsxBufferToSheets(buf)
  const importedRules = imported[0].luckysheet_conditionformat_save as Array<{
    format?: { textColor: string | null; cellColor: string | null }
  }> | undefined
  assert.ok(importedRules && importedRules.length === 1)
  assert.equal(importedRules[0].format?.cellColor, '#C6EFCE')
}

async function assertThemeAndIndexedCfColors(): Promise<void> {
  // colorScale with mixed ARGB, theme, and indexed colors;
  // dataBar with both ExcelJS single-object color and array-form color.
  const ws = makeMockWorksheet([
    {
      ref: 'C1:C10',
      rules: [{
        type: 'colorScale',
        cfvo: [{ type: 'min' }, { type: 'percentile', value: 50 }, { type: 'max' }],
        color: [
          { argb: 'FFF8696B' }, // rgb(248,105,107)
          { theme: 4 },         // #4F81BD -> rgb(79,129,189)
          { indexed: 3 },       // #00FF00 -> rgb(0,255,0)
        ],
      }],
    },
    {
      ref: 'D1:D10',
      rules: [{
        type: 'dataBar',
        cfvo: [{ type: 'min' }, { type: 'max' }],
        // ExcelJS DatabarXform parses <color> into a single object, not an array.
        color: { theme: 5 }, // #C0504D -> rgb(192,80,77)
      }],
    },
    {
      ref: 'E1:E10',
      rules: [{
        type: 'dataBar',
        cfvo: [{ type: 'min' }, { type: 'max' }],
        // Array-shaped mock fallback with indexed color.
        color: [{ indexed: 2 }], // #FF0000 -> rgb(255,0,0)
      }],
    },
  ])

  const rules = collectFortuneConditionalFormats(ws, TEST_THEME_COLORS) as Array<{
    type?: string
    format?: string[]
  }> | undefined
  assert.ok(rules && rules.length === 3)

  assert.equal(rules[0].type, 'colorGradation')
  assert.deepEqual(rules[0].format, [
    'rgb(248,105,107)',
    'rgb(79,129,189)',
    'rgb(0,255,0)',
  ])

  assert.equal(rules[1].type, 'dataBar')
  assert.deepEqual(rules[1].format, ['rgb(192,80,77)'])

  assert.equal(rules[2].type, 'dataBar')
  assert.deepEqual(rules[2].format, ['rgb(255,0,0)'])
}

async function assertContainsTextRoundTrips(): Promise<void> {
  // 1. Direct import edge cases: legacy quoted literal, OOXML SEARCH formula, and r.text precedence.
  const mockWs = makeMockWorksheet([
    {
      ref: 'A1:A5',
      rules: [
        { type: 'containsText', operator: 'containsText', formulae: ['"hello"'] },
        { type: 'containsText', operator: 'containsText', formulae: ['"say ""hi"""'] },
        { type: 'containsText', operator: 'containsText', formulae: ['NOT(ISERROR(SEARCH("say ""hi""",A1)))'] },
        { type: 'containsText', operator: 'containsText', text: 'literal "plain"', formulae: ['"ignored"'] },
        { type: 'containsText', operator: 'containsText', formulae: ['NOT(ISERROR(SEARCH("",A1)))'] },
      ],
    },
  ])
  const parsed = collectFortuneConditionalFormats(mockWs, TEST_THEME_COLORS) as Array<{
    conditionName?: string
    conditionValue?: string[]
  }> | undefined
  assert.ok(parsed && parsed.length === 5)
  assert.deepEqual(parsed.map((r) => r.conditionValue?.[0]), [
    'hello',
    'say "hi"',
    'say "hi"',
    'literal "plain"',
    '',
  ])

  // 2. Three consecutive full XLSX save -> reopen round-trips must be strictly idempotent.
  const testValues = ['hello', 'say "hi"', '', 'a, b) "c"']
  let sheets: Sheet[] = [{
    name: 'ContainsText',
    id: 'cf-text',
    order: 0,
    status: 1,
    row: 20,
    column: 10,
    celldata: [{ r: 0, c: 0, v: { v: 'hello', m: 'hello' } }],
    luckysheet_conditionformat_save: testValues.map((value, idx) => ({
      type: 'default',
      conditionName: 'textContains',
      conditionValue: [value],
      cellrange: [{ row: [0, 5], column: [idx, idx] }],
      format: { textColor: '#006100', cellColor: '#C6EFCE' },
    })),
  }]

  for (let round = 1; round <= 3; round += 1) {
    const buffer = await sheetsToXlsxBuffer(sheets)
    sheets = await xlsxBufferToSheets(buffer)
    const cfRules = (sheets[0].luckysheet_conditionformat_save ?? []) as Array<{
      conditionName?: string
      conditionValue?: string[]
    }>
    const actual = cfRules
      .filter((rule) => rule.conditionName === 'textContains')
      .map((rule) => rule.conditionValue?.[0])
    assert.deepEqual(
      actual,
      testValues,
      `textContains values drifted on round-trip ${round}: ${JSON.stringify(actual)}`,
    )
  }

  // Verify the exported worksheet formula is a valid OOXML NOT(ISERROR(SEARCH(...))) expression.
  const checkWb = new ExcelJS.Workbook()
  const checkWs = checkWb.addWorksheet('Check')
  applyFortuneConditionalFormats(checkWs, sheets[0])
  const exported = (checkWs as unknown as {
    conditionalFormattings: Array<{ ref: string; rules: Array<{ formulae?: string[] }> }>
  }).conditionalFormattings
  assert.equal(exported[0].rules[0].formulae?.[0], 'NOT(ISERROR(SEARCH("hello",A1)))')
  assert.equal(exported[1].rules[0].formulae?.[0], 'NOT(ISERROR(SEARCH("say ""hi""",B1)))')
}

async function main(): Promise<void> {
  await assertDxfBgColorFallback()
  await assertThemeAndIndexedCfColors()
  await assertContainsTextRoundTrips()
  console.log('XLSX conditional format regressions passed')
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
