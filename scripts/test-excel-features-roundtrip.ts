import assert from 'node:assert/strict'
import ExcelJS from 'exceljs'
import JSZip from 'jszip'
import type { Sheet } from '@fortune-sheet/core'
import {
  csvBufferToSheets,
  sheetsToCsvBuffer,
  sheetsToXlsxBuffer,
  xlsxBufferToSheets,
} from '../src/lightweight-office/utils/xlsx-convert'
import { extractFallbackXlsxComments } from '../src/lightweight-office/utils/xlsx-comments'
import { parseThemeColors } from '../src/lightweight-office/utils/xlsx-cell-formats'
import {
  clearWorkbookSheetsCache,
  getCachedWorkbookEntry,
  getCachedWorkbookSheets,
  getWorkbookSheetsCacheStats,
  hasCachedWorkbookSheets,
  invalidateCachedWorkbookSheets,
  setCachedWorkbookSheets,
} from '../src/lightweight-office/utils/xlsx-workbook-cache'
import { measureExcelPickerTextWidth } from '../src/lightweight-office/utils/excel-picker-width'
import { collectFortuneDataVerification } from '../src/lightweight-office/utils/xlsx-validation'

// 1x1 transparent PNG, enough to exercise image media round-tripping.
const PNG_1X1_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='

function buildSourceWorkbook(): Promise<ExcelJS.Buffer> {
  const workbook = new ExcelJS.Workbook()
  const worksheet = workbook.addWorksheet('Features')

  worksheet.getCell('A1').value = 'BORDER'
  worksheet.getCell('A1').border = {
    top: { style: 'thin', color: { argb: 'FFFF0000' } },
    left: { style: 'medium', color: { argb: 'FF00FF00' } },
    bottom: { style: 'double', color: { argb: 'FF0000FF' } },
    right: { style: 'thick', color: { argb: 'FF000000' } },
  }

  worksheet.getCell('A2').value = 'NOTE'
  worksheet.getCell('A2').note = 'a plain comment'

  const imageId = workbook.addImage({
    extension: 'png',
    base64: PNG_1X1_BASE64,
  })
  worksheet.addImage(imageId, {
    tl: { col: 1.5, row: 2.5 },
    br: { col: 4, row: 6 },
  } as unknown as { tl: ExcelJS.Anchor; br: ExcelJS.Anchor })

  worksheet.addImage(imageId, { tl: { col: 2, row: 3 }, ext: { width: 46, height: 23 } })
  ;(worksheet as unknown as {
    dataValidations: { add(address: string, validation: unknown): void }
  }).dataValidations.add('A3:A5', {
    type: 'list',
    allowBlank: true,
    formulae: ['"x,y,z"'],
  })
  ;(worksheet as unknown as {
    dataValidations: { add(address: string, validation: unknown): void }
  }).dataValidations.add('B3:B5', {
    type: 'whole',
    operator: 'between',
    allowBlank: true,
    formulae: [1, 10],
  })

  // Merged cells, autoFilter, data validation, and CF operators.
  worksheet.mergeCells('F1:H2')
  worksheet.getCell('F1').value = 'MERGED'
  worksheet.autoFilter = 'A1:C5'
  ;(worksheet as unknown as {
    dataValidations: { add(address: string, validation: unknown): void }
  }).dataValidations.add('D1:D2', {
    type: 'list',
    allowBlank: true,
    formulae: ['"yes,no"'],
  })
  worksheet.addConditionalFormatting({
    ref: 'C3:C10',
    rules: [{
      type: 'cellIs',
      operator: 'greaterThan',
      priority: 1,
      formulae: [5],
      style: {
        font: { color: { argb: 'FFAA0000' } },
        fill: {
          type: 'pattern',
          pattern: 'solid',
          fgColor: { argb: 'FFFFC7CE' },
        },
      },
    }],
  })
  worksheet.addConditionalFormatting({
    ref: 'C11:C12',
    rules: [{
      type: 'cellIs',
      operator: 'notEqual',
      priority: 4,
      formulae: [0],
      style: { font: { color: { argb: 'FF112233' } } },
    } as unknown as ExcelJS.ConditionalFormattingRule, {
      type: 'expression',
      priority: 5,
      formulae: ['C11>10'],
      style: { fill: { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFEEFFEE' } } },
    }],
  })
  worksheet.addConditionalFormatting({
    ref: 'D3:D10',
    rules: [{
      type: 'colorScale',
      priority: 2,
      cfvo: [{ type: 'min' }, { type: 'percentile', value: 50 }, { type: 'max' }],
      color: [{ argb: 'FFF8696B' }, { argb: 'FFFFEB84' }, { argb: 'FF63BE7B' }],
    }],
  })
  worksheet.addConditionalFormatting({
    ref: 'E3:E10',
    rules: [{
      type: 'containsText',
      operator: 'containsText',
      priority: 3,
      text: 'hello',
      formulae: ['"hello"'],
      style: { font: { color: { argb: 'FF006100' } } },
    } as unknown as ExcelJS.ConditionalFormattingRule],
  })

  return workbook.xlsx.writeBuffer()
}

async function assertImported(buffer: ArrayBuffer): Promise<Sheet[]> {
  const sheets = await xlsxBufferToSheets(buffer)
  assert.equal(sheets.length, 1)
  const sheet = sheets[0]

  // Borders: one per-cell entry for A1 carrying all four sides.
  const borderInfo = sheet.config?.borderInfo
  assert.ok(borderInfo && borderInfo.length === 1)
  const entry = borderInfo[0] as {
    rangeType: string
    value: {
      row_index: number
      col_index: number
      t: { style: number; color: string }
      l: { style: number; color: string }
      b: { style: number; color: string }
      r: { style: number; color: string }
    }
  }
  assert.equal(entry.rangeType, 'cell')
  assert.deepEqual([entry.value.row_index, entry.value.col_index], [0, 0])
  assert.equal(entry.value.t.style, 1)
  assert.equal(entry.value.t.color, '#FF0000')
  assert.equal(entry.value.l.style, 8)
  assert.equal(entry.value.l.color, '#00FF00')
  assert.equal(entry.value.b.style, 7)
  assert.equal(entry.value.b.color, '#0000FF')
  assert.equal(entry.value.r.style, 13)
  assert.equal(entry.value.r.color, '#000000')

  // Comment: ps descriptor on A2.
  const a2 = sheet.celldata?.find((cell) => cell.r === 1 && cell.c === 0)
  assert.equal(a2?.v?.ps?.value, 'a plain comment')
  assert.equal(a2?.v?.ps?.isShow, false)

  // Image: present with a data URL and positive size.
  assert.equal(sheet.images?.length, 2)
  assert.equal(sheet.images[1].width, 46)
  assert.equal(sheet.images[1].height, 23)
  const image = sheet.images[0]
  assert.match(image.src, /^data:image\/png;base64,/)
  assert.ok(image.width > 0 && image.height > 0)

  // Merged cells: config.merge + v.mc on anchor and covered cells.
  assert.deepEqual(sheet.config?.merge?.['0_5'], { r: 0, c: 5, rs: 2, cs: 3 })
  const mergeAnchor = sheet.celldata?.find((cell) => cell.r === 0 && cell.c === 5)
  assert.deepEqual(mergeAnchor?.v?.mc, { r: 0, c: 5, rs: 2, cs: 3 })
  const mergeCovered = sheet.celldata?.find((cell) => cell.r === 1 && cell.c === 7)
  assert.deepEqual(mergeCovered?.v?.mc, { r: 0, c: 5 })

  // AutoFilter imported into filter_select.
  assert.deepEqual(sheet.filter_select, { row: [0, 4], column: [0, 2] })

  // Data validation (including non-aliased entries across ranges and space-separated multi-range import).
  assert.equal(sheet.dataVerification?.['2_0']?.type, 'dropdown')
  assert.equal(sheet.dataVerification?.['2_0']?.value1, 'x,y,z')
  assert.equal(sheet.dataVerification?.['2_1']?.type, 'number_integer')
  assert.equal(sheet.dataVerification?.['2_1']?.type2, 'between')
  assert.equal(sheet.dataVerification?.['2_1']?.value1, '1')
  assert.equal(sheet.dataVerification?.['2_1']?.value2, '10')
  assert.equal(sheet.dataVerification?.['0_3']?.value1, 'yes,no')
  assert.equal(sheet.dataVerification?.['1_3']?.value1, 'yes,no')
  assert.notEqual(sheet.dataVerification?.['0_3'], sheet.dataVerification?.['1_3'])

  const multiRangeDv = collectFortuneDataVerification({
    dataValidations: {
      model: {
        'D1:D2 F3': { type: 'list', formulae: ['"yes,no"'] },
      },
    },
  } as unknown as ExcelJS.Worksheet)
  assert.equal(multiRangeDv?.['0_3']?.value1, 'yes,no')
  assert.equal(multiRangeDv?.['1_3']?.value1, 'yes,no')
  assert.equal(multiRangeDv?.['2_5']?.value1, 'yes,no')
  assert.notEqual(multiRangeDv?.['0_3'], multiRangeDv?.['2_5'])

  // Conditional formatting uses Fortune's live schema (`type: 'default'` + plain string/null format).
  const rules = sheet.luckysheet_conditionformat_save
  assert.ok(rules && rules.length >= 5)
  const generic = rules.find(
    (rule) => (rule as { conditionName?: string }).conditionName === 'greaterThan',
  ) as {
    type?: string
    conditionValue: string[]
    format: {
      textColor: string | null
      cellColor: string | null
    }
  } | undefined
  assert.ok(generic)
  assert.equal(generic.type, 'default')
  assert.deepEqual(generic.conditionValue, ['5'])
  assert.equal(generic.format.textColor, '#AA0000')
  assert.equal(generic.format.cellColor, '#FFC7CE')

  const notEqRule = rules.find(
    (rule) => (rule as { conditionName?: string }).conditionName === 'notEqual',
  ) as { type?: string; format?: { textColor: string | null; cellColor: string | null } } | undefined
  assert.ok(notEqRule)
  assert.equal(notEqRule.type, 'default')
  assert.equal(notEqRule.format?.textColor, '#112233')
  assert.equal(notEqRule.format?.cellColor, null)

  const formulaRule = rules.find(
    (rule) => (rule as { conditionName?: string }).conditionName === 'formula',
  ) as { type?: string; conditionValue?: string[] } | undefined
  assert.ok(formulaRule)
  assert.equal(formulaRule.type, 'default')
  assert.deepEqual(formulaRule.conditionValue, ['C11>10'])

  const gradation = rules.find(
    (rule) => (rule as { type?: string }).type === 'colorGradation',
  ) as { format: string[] } | undefined
  assert.ok(gradation)
  assert.equal(gradation.format.length, 3)

  const textRule = rules.find(
    (rule) => (rule as { conditionName?: string }).conditionName === 'textContains',
  )
  assert.ok(textRule)

  return sheets
}

async function assertExported(): Promise<void> {
  const sheets: Sheet[] = [{
    name: 'Back',
    id: 'back-sheet',
    order: 0,
    status: 1,
    row: 30,
    column: 12,
    config: {
      columnlen: { 0: 100 },
      rowlen: { 0: 25 },
      borderInfo: [
        {
          rangeType: 'cell',
          value: {
            row_index: 0,
            col_index: 0,
            l: { style: 1, color: '#FF0000' },
            r: { style: 8, color: '#00FF00' },
            t: { style: 13, color: '#000000' },
            b: { style: 7, color: '#0000FF' },
          },
        },
        {
          rangeType: 'range',
          borderType: 'border-all',
          color: '#808080',
          style: 1,
          range: [{ row: [2, 3], column: [2, 3] }],
        },
        // Partial border types must NOT bleed into border-all.
        {
          rangeType: 'range',
          borderType: 'border-top',
          color: '#FF0000',
          style: 1,
          range: [{ row: [5, 6], column: [0, 1] }],
        },
        {
          rangeType: 'range',
          borderType: 'border-outside',
          color: '#0000FF',
          style: 8,
          range: [{ row: [8, 9], column: [0, 1] }],
        },
        // border-inside must preserve pre-existing outer borders on the range.
        {
          rangeType: 'range',
          borderType: 'border-inside',
          color: '#00AA00',
          style: 1,
          range: [{ row: [8, 9], column: [0, 1] }],
        },
        // border-none with missing/0 style must still clear borders.
        {
          rangeType: 'range',
          borderType: 'border-all',
          color: '#111111',
          style: 1,
          range: [{ row: [11, 11], column: [0, 0] }],
        },
        {
          rangeType: 'range',
          borderType: 'border-none',
          range: [{ row: [11, 11], column: [0, 0] }],
        },
        // Cell-form explicit null clears only that side.
        {
          rangeType: 'cell',
          value: {
            row_index: 2,
            col_index: 2,
            b: null,
          },
        },
      ],
      // Native Fortune UI hideSelected writes `0` (not `1`) for hidden rows/columns;
      // also exercise hiding a bare empty row (row 12) with no custom height or cell value.
      rowhidden: { '11': 0 },
      colhidden: { '8': 0 },
    },
    filter_select: { row: [0, 5], column: [0, 3] },
    frozen: { type: 'row' } as Sheet['frozen'],
    hyperlink: {
      '4_0': { linkType: 'webpage', linkAddress: 'https://example.test/inline' },
      '4_1': { linkType: 'webpage', linkAddress: 'https://example.test/linkonly' },
    },
    celldata: [
      { r: 0, c: 0, v: { v: 'BORDER', m: 'BORDER' } },
      {
        r: 1,
        c: 0,
        v: { v: 'NOTE', m: 'NOTE', ps: {
          left: null,
          top: null,
          width: null,
          height: null,
          value: 'fortune comment',
          isShow: false,
        } },
      },
      {
        r: 4,
        c: 0,
        v: { ct: { fa: 'General', t: 'inlineStr', s: [{ v: 'RichLink' }] } },
      },
    ],
    images: [{
      id: 'pic_1',
      left: 180,
      top: 39,
      width: 40,
      height: 20,
      src: `data:image/png;base64,${PNG_1X1_BASE64}`,
    }],
    dataVerification: {
      // Key MUST be quoted: the bare token 2_0 is a numeric-separator
      // literal equal to 20.
      '2_0': {
        type: 'dropdown',
        type2: 0,
        value1: 'a,b,c',
        value2: '',
        prohibitInput: true,
        hintShow: false,
      },
      '2_1': {
        type: 'dropdown',
        type2: 0,
        value1: 'Q1',
        value2: '',
      },
      '2_2': {
        type: 'dropdown',
        type2: 0,
        value1: 'Sheet2!$A$1:$A$5',
        value2: '',
      },
      '2_3': {
        type: 'number_decimal',
        type2: 'moreThanThe',
        value1: '1.5',
        value2: '',
      },
    },
    luckysheet_conditionformat_save: [
      {
        type: 'default',
        conditionName: 'greaterThan',
        conditionValue: ['9'],
        cellrange: [{ row: [1, 4], column: [1, 2] }],
        format: {
          textColor: '#AA0000',
          cellColor: '#FFC7CE',
        },
      },
      {
        type: 'default',
        conditionName: 'notEqual',
        conditionValue: ['0'],
        cellrange: [{ row: [1, 2], column: [4, 4] }],
        format: {
          textColor: { check: true, color: '#224466' },
          cellColor: { check: false, color: '#FFC7CE' },
        },
      },
      {
        type: 'default',
        conditionName: 'formula',
        conditionValue: ['E1>100'],
        cellrange: [{ row: [3, 4], column: [4, 4] }],
        format: {
          textColor: null,
          cellColor: '#EEFFEE',
        },
      },
      {
        type: 'dataBar',
        cellrange: [{ row: [5, 8], column: [3, 3] }],
        format: ['rgb(99,142,198)'],
      },
    ],
  }]

  const buffer = await sheetsToXlsxBuffer(sheets)
  const workbook = new ExcelJS.Workbook()
  await workbook.xlsx.load(buffer as never)
  const worksheet = workbook.getWorksheet('Back')
  assert.ok(worksheet)

  const a1 = worksheet.getCell('A1')
  assert.equal(a1.border?.top?.style, 'thick')
  assert.equal(a1.border?.left?.style, 'thin')
  assert.equal(a1.border?.bottom?.style, 'double')
  assert.equal(a1.border?.right?.style, 'medium')

  // Range entry materialized per cell with the gray thin line, and C3 bottom cleared.
  const c3 = worksheet.getCell('C3')
  assert.equal(c3.border?.top?.style, 'thin')
  assert.equal(c3.border?.top?.color?.argb, 'FF808080')
  assert.equal(c3.border?.bottom, undefined)
  const d4 = worksheet.getCell('D4')
  assert.equal(d4.border?.right?.style, 'thin')

  // Partial border types: border-top only on top edge of A6:B7.
  assert.equal(worksheet.getCell('A6').border?.top?.style, 'thin')
  assert.equal(worksheet.getCell('A6').border?.bottom, undefined)
  // Native Fortune UI hideSelected (`0`) must export hidden rows (including bare empty rows) & columns.
  assert.equal(worksheet.getRow(12).hidden, true)
  assert.equal(worksheet.getColumn(9).hidden, true)
  assert.equal(worksheet.getCell('A6').border?.left, undefined)
  assert.equal(worksheet.getCell('A7').border?.top, undefined)
  // border-outside + border-inside keep BOTH outer medium blue and inner thin green.
  assert.equal(worksheet.getCell('A9').border?.top?.style, 'medium')
  assert.equal(worksheet.getCell('A9').border?.top?.color?.argb, 'FF0000FF')
  assert.equal(worksheet.getCell('A9').border?.bottom?.style, 'thin')
  assert.equal(worksheet.getCell('A9').border?.bottom?.color?.argb, 'FF00AA00')
  // border-none without style cleared A12 completely.
  assert.equal(worksheet.getCell('A12').border?.top, undefined)
  assert.equal(worksheet.getCell('A12').border?.left, undefined)

  // AutoFilter, freeze without range, and inlineStr/link-only hyperlinks.
  assert.equal(worksheet.autoFilter, 'A1:D6')
  const frozenNoRange = worksheet.views.find((v) => v.state === 'frozen')
  assert.ok(frozenNoRange && 'ySplit' in frozenNoRange && 'xSplit' in frozenNoRange)
  assert.equal(frozenNoRange.ySplit, 1)
  assert.equal(frozenNoRange.xSplit, 0)
  assert.deepEqual(worksheet.getCell('A5').value, { text: 'RichLink', hyperlink: 'https://example.test/inline' })
  assert.deepEqual(worksheet.getCell('B5').value, { text: 'https://example.test/linkonly', hyperlink: 'https://example.test/linkonly' })

  // Comment, image and data validation.
  const a2 = worksheet.getCell('A2')
  assert.equal(typeof a2.note === 'string' ? a2.note : '', 'fortune comment')
  assert.equal(worksheet.getImages().length, 1)
  const { tl, br } = worksheet.getImages()[0].range
  assert.deepEqual([tl.nativeCol, tl.nativeColOff, tl.nativeRow, tl.nativeRowOff], [2, 7 * 9525, 1, 14 * 9525])
  assert.deepEqual([br.nativeCol, br.nativeColOff, br.nativeRow, br.nativeRowOff], [2, 47 * 9525, 2, 15 * 9525])
  const [reopened] = await xlsxBufferToSheets(buffer)
  assert.deepEqual(reopened.images?.map(({ left, top, width, height }) => [left, top, width, height]),
    [[180, 39, 40, 20]])

  const dvModel = (worksheet as unknown as {
    dataValidations: { model: Record<string, { type: string; operator?: string; formulae: unknown[] }> }
  }).dataValidations.model
  const dv = dvModel.A3
  assert.equal(dv?.type, 'list')
  assert.deepEqual(dv.formulae, ['"a,b,c"'])
  // Literal single item "Q1" must stay quoted; cross-sheet ref passes through unquoted.
  assert.deepEqual(dvModel.B3?.formulae, ['"Q1"'])
  assert.deepEqual(dvModel.C3?.formulae, ['Sheet2!$A$1:$A$5'])
  // number_decimal exports as decimal; single-operand omits trailing empty formula2.
  assert.equal(dvModel.D3?.type, 'decimal')
  assert.equal(dvModel.D3?.operator, 'greaterThan')
  assert.equal(dvModel.D3?.formulae.length, 1)

  // Conditional formatting (live string format, legacy format, notEqual, expression, dataBar).
  const cfEntries = (worksheet as unknown as {
    conditionalFormattings: Array<{
      ref: string
      rules: Array<{ type: string; operator?: string; style?: { font?: { color?: { argb?: string } } } }>
    }>
  }).conditionalFormattings
  const allRules = cfEntries.flatMap((cf) => cf.rules)
  const gtRule = allRules.find((rule) => rule.type === 'cellIs' && rule.operator === 'greaterThan')
  assert.equal(gtRule?.style?.font?.color?.argb, 'FFAA0000')
  const neRule = allRules.find((rule) => rule.type === 'cellIs' && rule.operator === 'notEqual')
  assert.equal(neRule?.style?.font?.color?.argb, 'FF224466')
  assert.ok(allRules.some((rule) => rule.type === 'expression'))
  assert.ok(allRules.some((rule) => rule.type === 'dataBar'))
}

async function assertStrictFormatAndCellValues() {
  const bytes = new TextEncoder().encode('PK Label,value\nWork,42\n12" pipe,TRUE\nflag,FALSE').buffer
  await assert.rejects(xlsxBufferToSheets(bytes))
  const csv = csvBufferToSheets(bytes)
  assert.equal(csv[0].celldata?.find(({ r, c }) => r === 1 && c === 1)?.v?.v, 42)
  assert.equal(csv[0].celldata?.find(({ r, c }) => r === 2 && c === 0)?.v?.v, '12" pipe')
  assert.equal(csv[0].celldata?.find(({ r, c }) => r === 2 && c === 1)?.v?.v, true)
  assert.equal(csv[0].celldata?.find(({ r, c }) => r === 3 && c === 1)?.v?.v, false)

  // inlineStr cells without m/v must still serialize to CSV.
  const richCsv = new TextDecoder().decode(sheetsToCsvBuffer([{
    name: 'S1',
    id: 's1',
    celldata: [{ r: 0, c: 0, v: { ct: { fa: 'General', t: 'inlineStr', s: [{ v: 'Hello ' }, { v: 'CSV' }] } } }],
  }]))
  assert.equal(richCsv, 'Hello CSV')

  // Sparse sheet with data at A120 must size from rowCount (120 + 49), not actualRowCount (1).
  const sparseOk = new ExcelJS.Workbook()
  sparseOk.addWorksheet('Sparse').getCell('A120').value = 'far down'
  const [sparseSheet] = await xlsxBufferToSheets(
    Uint8Array.from(new Uint8Array(await sparseOk.xlsx.writeBuffer())).buffer,
  )
  assert.ok((sparseSheet.row ?? 0) >= 169)

  // A normal workbook with a single off-screen value can have very few
  // stored cells but still exceed the editor's dense layout budget.
  const sparse = new ExcelJS.Workbook()
  sparse.addWorksheet('Wide layout').getCell('XFD80').value = 'Off-screen note'
  await assert.rejects(xlsxBufferToSheets(new Uint8Array(await sparse.xlsx.writeBuffer()).buffer),
    /spreadsheet layout is too large/)
  const previousTimeZone = process.env.TZ
  try {
    // UTC fields represent the literal Excel time, even though 02:30 on this
    // date does not exist in the America/Los_Angeles local time zone.
    process.env.TZ = 'America/Los_Angeles'
    const workbook = new ExcelJS.Workbook()
    const source = workbook.addWorksheet('Native values', {
      views: [{ state: 'frozen', xSplit: 2, ySplit: 3 }],
    })
    source.getColumn(2).hidden = true
    source.getColumn(2).width = 20
    source.getRow(4).hidden = true
    source.getRow(4).height = 24
    const stamp = new Date('2025-03-09T02:30:45.001Z')
    source.getCell('A1').value = stamp
    source.getCell('A1').numFmt = 'yyyy-mm-dd hh:mm:ss.000'
    source.getCell('A2').value = { formula: 'A1', result: stamp }
    source.getCell('A2').numFmt = source.getCell('A1').numFmt
    source.getCell('A3').value = { error: '#REF!' }
    source.getCell('A4').value = { formula: '1/0', result: { error: '#DIV/0!' } }
    source.getCell('A5').value = { formula: '1+2' }
    source.getCell('A6').value = '#REF!'
    source.getCell('A7').value = { text: 'Web note', hyperlink: 'https://example.test/help?q=x' }
    source.getCell('A8').value = { text: 'Go to date', hyperlink: "#'Native values'!A1" }

    const sourceBuffer = Uint8Array.from(new Uint8Array(await workbook.xlsx.writeBuffer())).buffer
    const sheets = await xlsxBufferToSheets(sourceBuffer)
    const firstCell = sheets[0].celldata?.find(({ r, c }) => r === 0 && c === 0)?.v
    assert.equal(firstCell?.v, '2025-03-09T02:30:45.001')
    const dateFormula = sheets[0].celldata?.find(({ r, c }) => r === 1 && c === 0)?.v
    assert.equal(dateFormula?.f, '=A1')
    assert.equal(dateFormula?.ct?.t, 'd')
    // Formula error cells must display the error code, never "[object Object]".
    const divZeroCell = sheets[0].celldata?.find(({ r, c }) => r === 3 && c === 0)?.v
    assert.equal(divZeroCell?.v, '#DIV/0!')
    assert.equal(divZeroCell?.m, '#DIV/0!')

    // Saving in another time zone must write the exact same Excel wall time.
    process.env.TZ = 'Asia/Shanghai'
    const saved = new ExcelJS.Workbook()
    await saved.xlsx.load(await sheetsToXlsxBuffer(sheets))
    const roundTrip = saved.getWorksheet('Native values')
    assert.ok(roundTrip)
    assert.deepEqual(roundTrip.getCell('A1').value, stamp)
    assert.deepEqual(roundTrip.getCell('A2').value, { formula: 'A1', result: stamp })
    assert.deepEqual(roundTrip.getCell('A3').value, { error: '#REF!' })
    assert.deepEqual(roundTrip.getCell('A4').value, { formula: '1/0', result: { error: '#DIV/0!' } })
    assert.deepEqual(roundTrip.getCell('A5').value, { formula: '1+2' })
    assert.equal(roundTrip.getCell('A6').value, '#REF!')
    assert.deepEqual(roundTrip.getCell('A7').value,
      { text: 'Web note', hyperlink: 'https://example.test/help?q=x' })
    assert.deepEqual(roundTrip.getCell('A8').value,
      { text: 'Go to date', hyperlink: "#'Native values'!A1" })
    assert.equal(roundTrip.getColumn(2).hidden, true)
    assert.equal(roundTrip.getColumn(2).width, 20)
    assert.equal(roundTrip.getRow(4).hidden, true)
    assert.equal(roundTrip.getRow(4).height, 24)
    const frozen = roundTrip.views.find((view) => view.state === 'frozen')
    assert.ok(frozen && 'xSplit' in frozen && 'ySplit' in frozen)
    assert.equal(frozen.xSplit, 2)
    assert.equal(frozen.ySplit, 3)
  } finally {
    if (previousTimeZone === undefined) delete process.env.TZ
    else process.env.TZ = previousTimeZone
  }
}

async function assertSinglePassMemoizationAndCaches(): Promise<void> {
  // 1. Worker/Node-safe regex XML theme color parser (no DOMParser required).
  const themeXml = `<?xml version="1.0" encoding="UTF-8"?>
    <a:theme xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">
      <a:themeElements>
        <a:clrScheme name="Custom">
          <a:dk1><a:sysClr val="windowText" lastClr="101010"/></a:dk1>
          <a:lt1><a:sysClr val="window" lastClr="FEFEFE"/></a:lt1>
          <a:dk2><a:srgbClr val="223344"/></a:dk2>
          <a:lt2><a:srgbClr val="DDEEFF"/></a:lt2>
          <a:accent1><a:srgbClr val="4472C4"/></a:accent1>
          <a:accent2><a:srgbClr val="ED7D31"/></a:accent2>
        </a:clrScheme>
      </a:themeElements>
    </a:theme>`
  const parsedTheme = parseThemeColors({ theme1: themeXml })
  assert.equal(parsedTheme[0], 'FEFEFE')
  assert.equal(parsedTheme[1], '101010')
  assert.equal(parsedTheme[2], 'DDEEFF')
  assert.equal(parsedTheme[3], '223344')
  assert.equal(parsedTheme[4], '4472C4')
  assert.equal(parsedTheme[5], 'ED7D31')

  // 2. Single-pass import: blank-only comments, styled blank comments, and
  // non-aliased memoized styles/borders across repeated cells.
  const workbook = new ExcelJS.Workbook()
  const ws = workbook.addWorksheet('SinglePass')
  const sharedBorder: Partial<ExcelJS.Borders> = {
    top: { style: 'thin', color: { argb: 'FF336699' } },
    bottom: { style: 'thin', color: { argb: 'FF336699' } },
  }
  const sharedFill: ExcelJS.Fill = {
    type: 'pattern',
    pattern: 'solid',
    fgColor: { argb: 'FFFFF2CC' },
  }
  for (let row = 1; row <= 4; row += 1) {
    const cell = ws.getCell(row, 1)
    cell.value = `Item ${row}`
    cell.fill = sharedFill
    cell.border = sharedBorder
  }
  // Blank cell with explicit default (non-visible) font carrying ONLY a note.
  ws.getCell('C3').font = { name: 'Segoe UI', size: 11 }
  ws.getCell('C3').note = 'note on empty cell'
  // Blank cell carrying BOTH visible fill and a note.
  ws.getCell('D3').fill = sharedFill
  ws.getCell('D3').note = 'note on styled blank cell'

  const buf = Uint8Array.from(new Uint8Array(await workbook.xlsx.writeBuffer())).buffer
  const imported = await xlsxBufferToSheets(buf)
  const sheet = imported[0]
  assert.equal(sheet.config?.borderInfo?.length, 4)

  // Verify non-aliasing of memoized style & border side objects.
  const c0 = sheet.celldata?.find((cell) => cell.r === 0 && cell.c === 0)
  const c1 = sheet.celldata?.find((cell) => cell.r === 1 && cell.c === 0)
  assert.ok(c0?.v && c1?.v)
  assert.notEqual(c0.v, c1.v)
  c0.v.bg = '#000000'
  assert.equal(c1.v.bg, '#FFF2CC')
  const b0 = sheet.config?.borderInfo?.[0] as { value?: { t?: { color?: string } } } | undefined
  const b1 = sheet.config?.borderInfo?.[1] as { value?: { t?: { color?: string } } } | undefined
  assert.ok(b0?.value?.t && b1?.value?.t)
  assert.notEqual(b0.value.t, b1.value.t)
  b0.value.t.color = '#123456'
  assert.equal(b1.value.t.color, '#336699')

  const noteOnly = sheet.celldata?.find((cell) => cell.r === 2 && cell.c === 2)
  assert.equal(noteOnly?.v?.ps?.value, 'note on empty cell')
  const styledNote = sheet.celldata?.find((cell) => cell.r === 2 && cell.c === 3)
  assert.equal(styledNote?.v?.bg, '#FFF2CC')
  assert.equal(styledNote?.v?.ps?.value, 'note on styled blank cell')

  // 3. Stat-validated LRU workbook cache returns isolated clones, caches
  // provisional fingerprints, and evicts cleanly.
  clearWorkbookSheetsCache()
  const statV1 = { size: 1024, modifiedAt: 1700000000000 }
  assert.equal(hasCachedWorkbookSheets('D:\\Work\\Book.xlsx'), false)
  setCachedWorkbookSheets('D:\\Work\\Book.xlsx', statV1, imported, 'h64:deadbeef:cafebabe')
  // Separator normalization applies on every OS.
  assert.equal(hasCachedWorkbookSheets('D:/Work/Book.xlsx'), true)
  const hitEntry = getCachedWorkbookEntry('D:/Work/Book.xlsx', statV1)
  assert.ok(hitEntry && hitEntry.sheets.length === 1)
  assert.equal(hitEntry.fingerprint, 'h64:deadbeef:cafebabe')
  // Case-folding applies only on Windows; POSIX platforms keep paths case-sensitive.
  if (process.platform === 'win32') {
    assert.equal(hasCachedWorkbookSheets('d:/work/book.xlsx'), true)
    assert.equal(getCachedWorkbookEntry('d:/work/book.xlsx', statV1)?.fingerprint, 'h64:deadbeef:cafebabe')
  } else {
    assert.equal(hasCachedWorkbookSheets('d:/work/book.xlsx'), false)
    assert.equal(getCachedWorkbookEntry('d:/work/book.xlsx', statV1), null)
  }
  // Mutating the returned clone must not corrupt the cached clean snapshot.
  hitEntry.sheets[0].name = 'MUTATED_IN_MEMORY'
  const hit2 = getCachedWorkbookSheets('D:\\Work\\Book.xlsx', statV1)
  assert.equal(hit2?.[0]?.name, 'SinglePass')
  // Different mtime or size must miss and drop stale entry.
  assert.equal(getCachedWorkbookSheets('D:\\Work\\Book.xlsx', { size: 1024, modifiedAt: 1700000005000 }), null)
  assert.equal(getWorkbookSheetsCacheStats().entries, 0)

  // LRU capacity cap (max 8 workbooks).
  for (let i = 0; i < 10; i += 1) {
    setCachedWorkbookSheets(`D:\\Work\\Sheet${i}.xlsx`, statV1, imported)
  }
  assert.equal(getWorkbookSheetsCacheStats().entries, 8)
  assert.equal(getCachedWorkbookSheets('D:\\Work\\Sheet0.xlsx', statV1), null)
  assert.ok(getCachedWorkbookSheets('D:\\Work\\Sheet9.xlsx', statV1))
  invalidateCachedWorkbookSheets('D:\\Work\\Sheet9.xlsx')
  assert.equal(getCachedWorkbookSheets('D:\\Work\\Sheet9.xlsx', statV1), null)
  clearWorkbookSheetsCache()

  // 5. Canvas-backed measureExcelPickerTextWidth caches measurements with zero DOM reflows.
  const prevDocument = (globalThis as Record<string, unknown>).document
  const prevWindow = (globalThis as Record<string, unknown>).window
  try {
    let measureCalls = 0
    let bodyAppends = 0
    const fakeCtx = {
      font: '',
      measureText(text: string) {
        measureCalls += 1
        return { width: text.length * 7.2 }
      },
    }
    ;(globalThis as Record<string, unknown>).document = {
      createElement(tag: string) {
        assert.equal(tag, 'canvas', 'must create offscreen canvas, never a DOM span probe')
        return { getContext: () => fakeCtx }
      },
      body: {
        appendChild() {
          bodyAppends += 1
        },
      },
    }
    ;(globalThis as Record<string, unknown>).window = {
      getComputedStyle() {
        return {
          fontStyle: 'normal',
          fontWeight: '400',
          fontFamily: 'Segoe UI',
          letterSpacing: '0.5px',
        }
      },
    }
    const fakeInput = {} as HTMLElement
    const w1 = measureExcelPickerTextWidth('Microsoft YaHei UI', fakeInput, '12px')
    const w2 = measureExcelPickerTextWidth('Microsoft YaHei UI', fakeInput, '12px')
    assert.equal(w1, w2)
    // 18 chars * 7.2 + 17 * 0.5 = 129.6 + 8.5 = 138.1 -> ceil 139
    assert.equal(w1, 139)
    assert.equal(measureCalls, 1, 'second call must hit text-width cache')
    assert.equal(bodyAppends, 0, 'must never append DOM probe nodes to document.body')
  } finally {
    if (prevDocument === undefined) delete (globalThis as Record<string, unknown>).document
    else (globalThis as Record<string, unknown>).document = prevDocument
    if (prevWindow === undefined) delete (globalThis as Record<string, unknown>).window
    else (globalThis as Record<string, unknown>).window = prevWindow
  }
}

async function assertBlankCellCommentsFallback(): Promise<void> {
  // 1. Build an XLSX archive with text + note in A1 and xl/comments1.xml notes
  // on empty cells B2 and D5 that have NO <c> elements in <sheetData>.
  const baseWorkbook = new ExcelJS.Workbook()
  const ws = baseWorkbook.addWorksheet('BlankComments')
  ws.getCell('A1').value = 'Only populated cell'
  ws.getCell('A1').note = 'Populated A1 note'
  const baseBuffer = Uint8Array.from(new Uint8Array(await baseWorkbook.xlsx.writeBuffer())).buffer

  const zip = await JSZip.loadAsync(baseBuffer)
  const sheetXml = await zip.file('xl/worksheets/sheet1.xml')?.async('string')
  assert.ok(sheetXml, 'expected xl/worksheets/sheet1.xml in base archive')
  assert.equal(sheetXml.includes('r="B2"'), false, 'sheetData must omit <c> for B2')
  assert.equal(sheetXml.includes('r="D5"'), false, 'sheetData must omit <c> for D5')

  const commentsXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<comments xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <authors><author>Reviewer</author></authors>
  <commentList>
    <comment ref="A1" authorId="0">
      <text><t>Populated A1 note</t></text>
    </comment>
    <comment ref="B2" authorId="0">
      <text><t>Blank B2 &amp; &lt;entities&gt; &quot;quoted&quot; &apos;ok&apos; &#x2605;</t></text>
    </comment>
    <comment ref="D5" authorId="0">
      <text>
        <r><rPr><b/></rPr><t xml:space="preserve">Blank D5 </t></r>
        <r><t>rich-text&#10;line 2</t></r>
      </text>
    </comment>
    <comment ref="INVALID" authorId="0">
      <text><t>Ignored malformed ref</t></text>
    </comment>
    <comment ref="XFE1" authorId="0">
      <text><t>Ignored out-of-bounds ref</t></text>
    </comment>
  </commentList>
</comments>`
  zip.file('xl/comments1.xml', commentsXml)

  const sheetRelsPath = 'xl/worksheets/_rels/sheet1.xml.rels'
  const existingRels = await zip.file(sheetRelsPath)?.async('string')
  if (existingRels && existingRels.includes('comments1.xml')) {
    // Already wired by ExcelJS for A1's note.
  } else {
    zip.file(
      sheetRelsPath,
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rIdComments1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/comments" Target="../comments1.xml"/>
</Relationships>`,
    )
  }

  const blankCommentBuffer = Uint8Array.from(await zip.generateAsync({ type: 'uint8array' })).buffer

  // Verify ExcelJS alone drops B2 and D5 while xlsxBufferToSheets restores them.
  const importedSheets = await xlsxBufferToSheets(blankCommentBuffer)
  assert.equal(importedSheets.length, 1)
  const importedSheet = importedSheets[0]
  const a1Entries = importedSheet.celldata?.filter((cell) => cell.r === 0 && cell.c === 0) ?? []
  assert.equal(a1Entries.length, 1, 'populated cell A1 must not be duplicated')
  assert.equal(a1Entries[0].v?.v, 'Only populated cell')
  assert.equal(a1Entries[0].v?.ps?.value, 'Populated A1 note')

  const b2 = importedSheet.celldata?.find((cell) => cell.r === 1 && cell.c === 1)
  assert.ok(b2?.v?.ps, 'blank cell B2 comment must be imported')
  assert.equal(b2.v.ps.value, 'Blank B2 & <entities> "quoted" \'ok\' \u2605')
  assert.equal(b2.v.ps.isShow, false)

  const d5 = importedSheet.celldata?.find((cell) => cell.r === 4 && cell.c === 3)
  assert.ok(d5?.v?.ps, 'blank cell D5 rich-text comment must be imported')
  assert.equal(d5.v.ps.value, 'Blank D5 rich-text\nline 2')

  // Only A1, B2, and D5 should be present (malformed/out-of-bounds ignored).
  assert.equal(importedSheet.celldata?.length, 3)

  // 2. Export via sheetsToXlsxBuffer and re-import; verify all comments survive.
  const exportedBuffer = await sheetsToXlsxBuffer(importedSheets)
  const reimportedSheets = await xlsxBufferToSheets(exportedBuffer)
  const reimportedSheet = reimportedSheets[0]
  const reA1Entries = reimportedSheet.celldata?.filter((cell) => cell.r === 0 && cell.c === 0) ?? []
  assert.equal(reA1Entries.length, 1)
  assert.equal(reA1Entries[0].v?.v, 'Only populated cell')
  assert.equal(reA1Entries[0].v?.ps?.value, 'Populated A1 note')
  assert.equal(
    reimportedSheet.celldata?.find((cell) => cell.r === 1 && cell.c === 1)?.v?.ps?.value,
    'Blank B2 & <entities> "quoted" \'ok\' \u2605',
  )
  assert.equal(
    reimportedSheet.celldata?.find((cell) => cell.r === 4 && cell.c === 3)?.v?.ps?.value,
    'Blank D5 rich-text\nline 2',
  )

  // 3. Workbooks without comments must bypass JSZip.loadAsync in the fallback reader.
  const noCommentWb = new ExcelJS.Workbook()
  noCommentWb.addWorksheet('Plain').getCell('A1').value = 'Plain text'
  const noCommentBuf = Uint8Array.from(new Uint8Array(await noCommentWb.xlsx.writeBuffer())).buffer
  const originalLoadAsync = JSZip.loadAsync
  let loadAsyncCalls = 0
  JSZip.loadAsync = ((...args: Parameters<typeof JSZip.loadAsync>) => {
    loadAsyncCalls += 1
    return originalLoadAsync.apply(JSZip, args)
  }) as typeof JSZip.loadAsync
  try {
    const fallbackResult = await extractFallbackXlsxComments(noCommentBuf)
    assert.equal(fallbackResult.size, 0)
    assert.equal(loadAsyncCalls, 0, 'extractFallbackXlsxComments must not invoke JSZip.loadAsync when no comment parts exist')

    const plainSheets = await xlsxBufferToSheets(noCommentBuf)
    assert.equal(plainSheets[0].celldata?.find((cell) => cell.r === 0 && cell.c === 0)?.v?.v, 'Plain text')
    // ExcelJS calls JSZip.loadAsync once internally; the fallback reader must add 0 extra calls.
    assert.equal(loadAsyncCalls, 1, 'xlsxBufferToSheets must not invoke a second JSZip.loadAsync without comments')
  } finally {
    JSZip.loadAsync = originalLoadAsync
  }

  // 4. Corrupt comment XML or corrupt ZIP bytes must be swallowed gracefully without crashing.
  const corruptWb = new ExcelJS.Workbook()
  corruptWb.addWorksheet('Corrupt').getCell('A1').value = 'Safe cell'
  const corruptBase = Uint8Array.from(new Uint8Array(await corruptWb.xlsx.writeBuffer())).buffer
  const corruptZip = await JSZip.loadAsync(corruptBase)
  corruptZip.file('xl/comments1.xml', '<comments><comment ref="B2"><text><t>unclosed')
  corruptZip.file(
    'xl/worksheets/_rels/sheet1.xml.rels',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/comments" Target="../comments1.xml"/>
</Relationships>`,
  )
  const corruptBuf = Uint8Array.from(await corruptZip.generateAsync({ type: 'uint8array' })).buffer
  const corruptFallback = await extractFallbackXlsxComments(corruptBuf)
  assert.equal(corruptFallback.size, 0)
  const corruptBytes = new TextEncoder().encode('not-a-zip-but-has-comments-marker').buffer
  assert.equal((await extractFallbackXlsxComments(corruptBytes)).size, 0)
}

async function main() {
  const sourceBuffer = (await buildSourceWorkbook()) as unknown as ArrayBuffer
  await assertImported(sourceBuffer)
  await assertExported()
  await assertStrictFormatAndCellValues()
  await assertSinglePassMemoizationAndCaches()
  await assertBlankCellCommentsFallback()
  console.log('Excel features round-trip passed')
}

main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
