import assert from 'node:assert/strict'
import ExcelJS from 'exceljs'
import JSZip from 'jszip'
import type { Sheet } from '@fortune-sheet/core'
import {
  sheetsToXlsxBuffer,
  xlsxBufferToSheets,
} from '../../src/lightweight-office/utils/xlsx-convert'
import {
  applyFortuneConditionalFormats,
  collectFortuneConditionalFormats,
  patchDuplicateValueRulesInXlsxBuffer,
} from '../../src/lightweight-office/utils/xlsx-conditional-format'

type CfBorderEdge = {
  style?: string
  color?: string
}

type CfFormat = {
  textColor: string | null
  cellColor: string | null
  _dxfFont?: {
    bold?: boolean
    italic?: boolean
    underline?: boolean | string
    strike?: boolean
  }
  _dxfBorder?: {
    top?: CfBorderEdge
    bottom?: CfBorderEdge
    left?: CfBorderEdge
    right?: CfBorderEdge
    diagonal?: CfBorderEdge & { up?: boolean; down?: boolean }
  }
  _dxfNumFmt?: string
}

type CfRule = {
  type?: string
  conditionName?: string
  conditionValue?: string[]
  _xlsxRuleType?: string
  _xlsxOperator?: string
  _xlsxText?: string
  _xlsxTimePeriod?: string
  _xlsxIconSet?: string
  _xlsxCfvo?: Array<{ type: string; value?: number | string; gte?: boolean }>
  _xlsxReverse?: boolean
  _xlsxShowValue?: boolean
  cellrange?: Array<{ row: number[]; column: number[] }>
  format?: CfFormat | unknown[]
}

async function testDxfStyleRoundTrip(): Promise<void> {
  const wb = new ExcelJS.Workbook()
  const ws = wb.addWorksheet('DxfStyles')
  ws.getCell('A1').value = 100
  ws.getCell('B1').value = 200
  ws.getCell('C1').value = 0.75

  // 1. Bold + italic + underline + strike without font/fill color (previously degraded to <dxf/>)
  ws.addConditionalFormatting({
    ref: 'A1:A5',
    rules: [{
      type: 'cellIs',
      operator: 'greaterThan',
      priority: 1,
      formulae: [50],
      style: {
        font: {
          bold: true,
          italic: true,
          underline: true,
          strike: true,
        },
      },
    }],
  })

  // 2. Border-only dxf rule without font/fill color
  ws.addConditionalFormatting({
    ref: 'B1:B5',
    rules: [{
      type: 'cellIs',
      operator: 'greaterThan',
      priority: 2,
      formulae: [100],
      style: {
        border: {
          top: { style: 'thin', color: { argb: 'FF1F497D' } },
          bottom: { style: 'double', color: { argb: 'FFC0504D' } },
          left: { style: 'medium', color: { argb: 'FF00AA00' } },
          right: { style: 'dashed', color: { argb: 'FF333333' } },
        },
      },
    }],
  })

  // 3. numFmt + bold + color dxf rule
  ws.addConditionalFormatting({
    ref: 'C1:C5',
    rules: [{
      type: 'cellIs',
      operator: 'lessThan',
      priority: 3,
      formulae: [1],
      style: {
        font: { bold: true, color: { argb: 'FF006100' } },
        numFmt: '0.00%',
      },
    }],
  })

  const sourceBuf = await wb.xlsx.writeBuffer()
  const importedSheets = await xlsxBufferToSheets(sourceBuf as ArrayBuffer)
  const importedRules = (importedSheets[0].luckysheet_conditionformat_save ?? []) as CfRule[]
  assert.equal(importedRules.length, 3, 'Expected all 3 dxf-styled rules to be imported')

  const fontRule = importedRules[0].format as CfFormat
  assert.equal(fontRule.textColor, null)
  assert.equal(fontRule.cellColor, null)
  assert.equal(fontRule._dxfFont?.bold, true)
  assert.equal(fontRule._dxfFont?.italic, true)
  assert.equal(fontRule._dxfFont?.underline, true)
  assert.equal(fontRule._dxfFont?.strike, true)

  const borderRule = importedRules[1].format as CfFormat
  assert.equal(borderRule._dxfBorder?.top?.style, 'thin')
  assert.equal(borderRule._dxfBorder?.top?.color, '#1F497D')
  assert.equal(borderRule._dxfBorder?.bottom?.style, 'double')
  assert.equal(borderRule._dxfBorder?.bottom?.color, '#C0504D')
  assert.equal(borderRule._dxfBorder?.left?.style, 'medium')
  assert.equal(borderRule._dxfBorder?.left?.color, '#00AA00')
  assert.equal(borderRule._dxfBorder?.right?.style, 'dashed')
  assert.equal(borderRule._dxfBorder?.right?.color, '#333333')

  const numFmtRule = importedRules[2].format as CfFormat
  assert.equal(numFmtRule._dxfFont?.bold, true)
  assert.equal(numFmtRule.textColor, '#006100')
  assert.equal(numFmtRule._dxfNumFmt, '0.00%')

  // Export and verify xl/styles.xml contains no empty <dxf/> and preserves font/border/numFmt
  const exportedBuf = await sheetsToXlsxBuffer(importedSheets)
  const stylesXml = await (await JSZip.loadAsync(exportedBuf)).file('xl/styles.xml')!.async('string')
  assert.ok(!stylesXml.includes('<dxf/>'), `Exported styles.xml must not emit empty <dxf/>: ${stylesXml}`)
  assert.ok(stylesXml.includes('<b/>'), 'Exported dxf must include <b/>')
  assert.ok(stylesXml.includes('<i/>'), 'Exported dxf must include <i/>')
  assert.ok(stylesXml.includes('<u/>'), 'Exported dxf must include <u/>')
  assert.ok(stylesXml.includes('<strike/>'), 'Exported dxf must include <strike/>')
  assert.ok(stylesXml.includes('<border>'), 'Exported dxf must include <border>')
  assert.ok(stylesXml.includes('formatCode="0.00%"'), 'Exported dxf must include numFmt formatCode="0.00%"')

  // Re-import exported workbook and verify styles survive round-trip
  const reimportedSheets = await xlsxBufferToSheets(exportedBuf)
  const reimportedRules = (reimportedSheets[0].luckysheet_conditionformat_save ?? []) as CfRule[]
  assert.equal(reimportedRules.length, 3)

  const rtFont = reimportedRules[0].format as CfFormat
  assert.equal(rtFont._dxfFont?.bold, true)
  assert.equal(rtFont._dxfFont?.italic, true)
  assert.equal(rtFont._dxfFont?.underline, true)
  assert.equal(rtFont._dxfFont?.strike, true)

  const rtBorder = reimportedRules[1].format as CfFormat
  assert.equal(rtBorder._dxfBorder?.top?.style, 'thin')
  assert.equal(rtBorder._dxfBorder?.top?.color, '#1F497D')
  assert.equal(rtBorder._dxfBorder?.bottom?.style, 'double')
  assert.equal(rtBorder._dxfBorder?.bottom?.color, '#C0504D')

  const rtNumFmt = reimportedRules[2].format as CfFormat
  assert.equal(rtNumFmt._dxfFont?.bold, true)
  assert.equal(rtNumFmt.textColor, '#006100')
  assert.equal(rtNumFmt._dxfNumFmt, '0.00%')
}

async function testFiveMissingOoxmlRulesRoundTrip(): Promise<void> {
  // Build a real OOXML workbook containing all 5 previously dropped rule types:
  // notContainsText, beginsWith, endsWith, timePeriod, iconSet
  const baseWb = new ExcelJS.Workbook()
  const baseWs = baseWb.addWorksheet('FiveRules')
  baseWs.getCell('A1').value = 'alpha'
  baseWs.getCell('B1').value = 'prefix_item'
  baseWs.getCell('C1').value = 'item_suffix'
  baseWs.getCell('D1').value = new Date('2026-01-15T00:00:00Z')
  baseWs.getCell('E1').value = 50
  // Add a seed CF rule so ExcelJS emits a dxf entry (dxfId="0")
  baseWs.addConditionalFormatting({
    ref: 'F1:F5',
    rules: [{
      type: 'cellIs',
      operator: 'greaterThan',
      priority: 6,
      formulae: [0],
      style: {
        font: { bold: true, color: { argb: 'FF9C0006' } },
        fill: { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFFFC7CE' } },
      },
    }],
  })
  const baseBuf = await baseWb.xlsx.writeBuffer()
  const zip = await JSZip.loadAsync(baseBuf)
  const sheetXml = await zip.file('xl/worksheets/sheet1.xml')!.async('string')
  const injectedRulesXml = [
    '<conditionalFormatting sqref="A1:A5"><cfRule type="notContainsText" dxfId="0" priority="1" operator="notContains" text="err"><formula>ISERROR(SEARCH("err",A1))</formula></cfRule></conditionalFormatting>',
    '<conditionalFormatting sqref="B1:B5"><cfRule type="beginsWith" dxfId="0" priority="2" operator="beginsWith" text="pre"><formula>LEFT(B1,3)="pre"</formula></cfRule></conditionalFormatting>',
    '<conditionalFormatting sqref="C1:C5"><cfRule type="endsWith" dxfId="0" priority="3" operator="endsWith" text="fix"><formula>RIGHT(C1,3)="fix"</formula></cfRule></conditionalFormatting>',
    '<conditionalFormatting sqref="D1:D5"><cfRule type="timePeriod" dxfId="0" priority="4" timePeriod="thisMonth"><formula>AND(MONTH(D1)=MONTH(TODAY()),YEAR(D1)=YEAR(TODAY()))</formula></cfRule></conditionalFormatting>',
    '<conditionalFormatting sqref="E1:E5"><cfRule type="iconSet" priority="5"><iconSet iconSet="3Arrows" reverse="1" showValue="0"><cfvo type="percent" val="0"/><cfvo type="percent" val="33"/><cfvo type="percent" val="67"/></iconSet></cfRule></conditionalFormatting>',
  ].join('')
  zip.file(
    'xl/worksheets/sheet1.xml',
    sheetXml.replace('</worksheet>', `${injectedRulesXml}</worksheet>`),
  )

  const importedSheets = await xlsxBufferToSheets(await zip.generateAsync({ type: 'arraybuffer' }))
  const rules = (importedSheets[0].luckysheet_conditionformat_save ?? []) as CfRule[]
  assert.equal(rules.length, 6, `Expected 6 rules (5 new + 1 seed), got ${rules.length}`)

  const notContains = rules.find((r) => r._xlsxRuleType === 'notContainsText')
  assert.ok(notContains, 'notContainsText rule must be imported')
  assert.equal(notContains._xlsxText, 'err')

  const beginsWith = rules.find((r) => r._xlsxRuleType === 'beginsWith')
  assert.ok(beginsWith, 'beginsWith rule must be imported')
  assert.equal(beginsWith._xlsxText, 'pre')

  const endsWith = rules.find((r) => r._xlsxRuleType === 'endsWith')
  assert.ok(endsWith, 'endsWith rule must be imported')
  assert.equal(endsWith._xlsxText, 'fix')

  const timePeriod = rules.find((r) => r._xlsxTimePeriod === 'thisMonth')
  assert.ok(timePeriod, 'timePeriod rule must be imported')
  assert.equal(timePeriod._xlsxTimePeriod, 'thisMonth')

  const iconSet = rules.find((r) => r.type === 'icons')
  assert.ok(iconSet, 'iconSet rule must be imported')
  assert.equal(iconSet._xlsxIconSet, '3Arrows')
  assert.equal(iconSet._xlsxReverse, true)
  assert.equal(iconSet._xlsxShowValue, false)
  assert.deepEqual(iconSet._xlsxCfvo, [
    { type: 'percent', value: 0 },
    { type: 'percent', value: 33 },
    { type: 'percent', value: 67 },
  ])

  // Export back to XLSX and inspect XML
  const exportedBuf = await sheetsToXlsxBuffer(importedSheets)
  const exportedXml = await (await JSZip.loadAsync(exportedBuf)).file('xl/worksheets/sheet1.xml')!.async('string')
  assert.ok(exportedXml.includes('type="notContainsText"'), 'Exported XML must contain notContainsText')
  assert.ok(exportedXml.includes('operator="notContains"'), 'notContainsText must emit OOXML operator="notContains"')
  assert.ok(exportedXml.includes('text="err"'), 'notContainsText must include text="err"')
  assert.ok(exportedXml.includes('type="beginsWith"'), 'Exported XML must contain beginsWith')
  assert.ok(exportedXml.includes('text="pre"'), 'beginsWith must include text="pre"')
  assert.ok(exportedXml.includes('type="endsWith"'), 'Exported XML must contain endsWith')
  assert.ok(exportedXml.includes('text="fix"'), 'endsWith must include text="fix"')
  assert.ok(exportedXml.includes('type="timePeriod"'), 'Exported XML must contain timePeriod')
  assert.ok(exportedXml.includes('timePeriod="thisMonth"'), 'timePeriod must preserve timePeriod="thisMonth"')
  assert.ok(exportedXml.includes('type="iconSet"'), 'Exported XML must contain iconSet')
  assert.ok(exportedXml.includes('iconSet="3Arrows"'), 'iconSet must preserve iconSet="3Arrows"')
  assert.ok(exportedXml.includes('reverse="1"'), 'iconSet must preserve reverse="1"')
  assert.ok(exportedXml.includes('showValue="0"'), 'iconSet must preserve showValue="0"')

  // Re-import exported workbook and verify all 6 rules survive
  const reimportedSheets = await xlsxBufferToSheets(exportedBuf)
  const reimportedRules = (reimportedSheets[0].luckysheet_conditionformat_save ?? []) as CfRule[]
  assert.equal(reimportedRules.length, 6)
  assert.equal(reimportedRules.find((r) => r._xlsxRuleType === 'notContainsText')?._xlsxText, 'err')
  assert.equal(reimportedRules.find((r) => r._xlsxRuleType === 'beginsWith')?._xlsxText, 'pre')
  assert.equal(reimportedRules.find((r) => r._xlsxRuleType === 'endsWith')?._xlsxText, 'fix')
  assert.equal(reimportedRules.find((r) => r._xlsxTimePeriod === 'thisMonth')?._xlsxTimePeriod, 'thisMonth')
  const rtIconSet = reimportedRules.find((r) => r.type === 'icons')
  assert.equal(rtIconSet?._xlsxIconSet, '3Arrows')
  assert.equal(rtIconSet?._xlsxReverse, true)
  assert.equal(rtIconSet?._xlsxShowValue, false)
  assert.equal(rtIconSet?._xlsxCfvo?.length, 3)

  // Also verify direct in-memory import when only r.text is provided (no formulae)
  const textOnlyRules = collectFortuneConditionalFormats({
    conditionalFormattings: [{
      ref: 'A1:A3',
      rules: [
        { type: 'notContainsText', text: 'skip', style: { font: { bold: true } } },
        { type: 'beginsWith', text: 'start', style: { font: { italic: true } } },
        { type: 'endsWith', text: 'done', style: { font: { strike: true } } },
      ],
    }],
  } as unknown as ExcelJS.Worksheet, []) as CfRule[] | undefined
  assert.equal(textOnlyRules?.length, 3)
  assert.equal(textOnlyRules?.[0]._xlsxText, 'skip')
  assert.equal(textOnlyRules?.[1]._xlsxText, 'start')
  assert.equal(textOnlyRules?.[2]._xlsxText, 'done')
}

async function testContainsTextAttributePatchingAndXmlEscaping(): Promise<void> {
  const specialText = 'A & "B" <C> >D'
  const sheets: Sheet[] = [{
    name: 'TextPatch',
    id: 'text-patch',
    order: 0,
    status: 1,
    row: 10,
    column: 5,
    celldata: [{ r: 0, c: 0, v: { v: specialText, m: specialText } }],
    luckysheet_conditionformat_save: [
      {
        type: 'default',
        conditionName: 'textContains',
        conditionValue: [specialText],
        cellrange: [{ row: [0, 4], column: [0, 0] }],
        format: { textColor: '#006100', cellColor: '#C6EFCE' },
      },
      {
        type: 'default',
        conditionName: 'textContains',
        conditionValue: [''],
        cellrange: [{ row: [0, 4], column: [1, 1] }],
        format: { textColor: '#9C0006', cellColor: null },
      },
    ],
  }]

  const exportedBuf = await sheetsToXlsxBuffer(sheets)
  const sheetXml = await (await JSZip.loadAsync(exportedBuf)).file('xl/worksheets/sheet1.xml')!.async('string')
  const expectedEscaped = 'text="A &amp; &quot;B&quot; &lt;C&gt; &gt;D"'
  assert.ok(
    sheetXml.includes(expectedEscaped),
    `Expected XML-escaped text attribute (${expectedEscaped}) in sheet1.xml: ${sheetXml}`,
  )
  assert.ok(
    sheetXml.includes('text=""'),
    `Expected empty text="" attribute on second containsText rule in sheet1.xml: ${sheetXml}`,
  )

  // Verify round-trip still recovers the exact unescaped text
  const reimported = await xlsxBufferToSheets(exportedBuf)
  const reRules = (reimported[0].luckysheet_conditionformat_save ?? []) as CfRule[]
  assert.equal(reRules.length, 2)
  assert.deepEqual(reRules[0].conditionValue, [specialText])
  assert.deepEqual(reRules[1].conditionValue, [''])

  // Verify patchDuplicateValueRulesInXlsxBuffer does NOT overwrite an existing text="..." attribute
  const wb = new ExcelJS.Workbook()
  const ws = wb.addWorksheet('NoOverwrite')
  ws.getCell('A1').value = 'foo'
  applyFortuneConditionalFormats(ws, {
    name: 'NoOverwrite',
    id: 'no-overwrite',
    order: 0,
    status: 1,
    row: 5,
    column: 5,
    celldata: [],
    luckysheet_conditionformat_save: [{
      type: 'default',
      conditionName: 'textContains',
      conditionValue: ['newText'],
      cellrange: [{ row: [0, 2], column: [0, 0] }],
      format: { textColor: '#111111', cellColor: null },
    }],
  })
  const rawBuf = await wb.xlsx.writeBuffer()
  const preZip = await JSZip.loadAsync(rawBuf)
  const preXml = await preZip.file('xl/worksheets/sheet1.xml')!.async('string')
  preZip.file(
    'xl/worksheets/sheet1.xml',
    preXml.replace('<cfRule type="containsText"', '<cfRule type="containsText" text="existingText"'),
  )
  const patchedBuf = await patchDuplicateValueRulesInXlsxBuffer(
    wb,
    await preZip.generateAsync({ type: 'arraybuffer' }),
  )
  const patchedXml = await (await JSZip.loadAsync(patchedBuf)).file('xl/worksheets/sheet1.xml')!.async('string')
  assert.ok(patchedXml.includes('text="existingText"'), 'Existing text attribute must be preserved')
  assert.ok(!patchedXml.includes('text="newText"'), 'Existing text attribute must not be overwritten')
}

async function main(): Promise<void> {
  await testDxfStyleRoundTrip()
  await testFiveMissingOoxmlRulesRoundTrip()
  await testContainsTextAttributePatchingAndXmlEscaping()
  console.log('XLSX conditional format fidelity tests passed')
}

main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
