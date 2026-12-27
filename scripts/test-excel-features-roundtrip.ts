import assert from 'node:assert/strict'
import ExcelJS from 'exceljs'
import JSZip from 'jszip'
import { defaultContext, execfunction, getComputeMap, setCellValue, validateCellData } from '@fortune-sheet/core'
import type { Cell, Context, Sheet } from '@fortune-sheet/core'
import type { WorkbookInstance } from '@fortune-sheet/react'
import {
  csvBufferToSheets,
  sheetsToCsvBuffer,
  sheetsToXlsxBuffer,
  xlsxBufferToSheets,
} from '../src/lightweight-office/utils/xlsx-convert'
import {
  excelSheetsShareContentReferences,
  fingerprintExcelSheets,
} from '../src/lightweight-office/utils/excel-dirty'
import { utcDateToExcelSerial } from '../src/lightweight-office/utils/xlsx-values'
import { parseThemeColors } from '../src/lightweight-office/utils/xlsx-cell-formats'
import {
  clearWorkbookSheetsCache,
  estimateWorkbookSheetsBytes,
  evictIdleWorkbookSheetsCache,
  getCachedWorkbookEntry,
  getCachedWorkbookSheets,
  getWorkbookSheetsCacheStats,
  hasCachedWorkbookSheets,
  invalidateCachedWorkbookSheets,
  setCachedWorkbookSheets,
} from '../src/lightweight-office/utils/xlsx-workbook-cache'
import { invalidatePreparedFileCache } from '../src/lightweight-office/utils/file-io'
import { measureExcelPickerTextWidth } from '../src/lightweight-office/utils/excel-picker-width'
import {
  applyFortuneDataValidations,
  collectFortuneDataVerification,
  MAX_DATA_VERIFICATION_CELLS,
} from '../src/lightweight-office/utils/xlsx-validation'
import { collectFortuneColumnConfig } from '../src/lightweight-office/utils/xlsx-layout'
import { exportHyperlink, importHyperlink } from '../src/lightweight-office/utils/xlsx-hyperlinks'
import {
  asArrayBuffer,
  checkWorkbookRenderBudget,
  excelColumnWidthToPixels,
  parseCellAddress,
  uniqueSheetName,
} from '../src/lightweight-office/utils/xlsx-coordinates'
import {
  extractFallbackXlsxComments,
  extractXlsxCommentMetadata,
} from '../src/lightweight-office/utils/xlsx-comments'
import {
  applyFortuneConditionalFormats,
  collectFortuneConditionalFormats,
} from '../src/lightweight-office/utils/xlsx-conditional-format'
import {
  setExcelCellValue,
  setExcelCellsBatch,
} from '../src/lightweight-office/agent/excel-document-ops'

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

  // Data validation (including shared frozen entries across ranges and space-separated multi-range import).
  assert.equal(sheet.dataVerification?.['2_0']?.type, 'dropdown')
  assert.equal(sheet.dataVerification?.['2_0']?.value1, 'x,y,z')
  assert.equal(sheet.dataVerification?.['2_1']?.type, 'number_integer')
  assert.equal(sheet.dataVerification?.['2_1']?.type2, 'between')
  assert.equal(sheet.dataVerification?.['2_1']?.value1, '1')
  assert.equal(sheet.dataVerification?.['2_1']?.value2, '10')
  assert.equal(sheet.dataVerification?.['0_3']?.value1, 'yes,no')
  assert.equal(sheet.dataVerification?.['1_3']?.value1, 'yes,no')
  assert.equal(sheet.dataVerification?.['0_3'], sheet.dataVerification?.['1_3'])
  assert.ok(Object.isFrozen(sheet.dataVerification?.['0_3']))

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
  assert.equal(multiRangeDv?.['0_3'], multiRangeDv?.['2_5'])
  assert.ok(Object.isFrozen(multiRangeDv?.['0_3']))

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

  // Quoted delimiters and RFC 4180 escaped quotes must not skew delimiter detection.
  const csvMatrix = (csvText: string) => {
    const [sheet] = csvBufferToSheets(asArrayBuffer(new TextEncoder().encode(csvText)))
    const cells = sheet.celldata ?? []
    let maxRow = -1
    let maxCol = -1
    for (const cell of cells) {
      maxRow = Math.max(maxRow, cell.r)
      maxCol = Math.max(maxCol, cell.c)
    }
    const matrix: Array<Array<unknown>> = Array.from(
      { length: maxRow + 1 },
      () => Array.from({ length: maxCol + 1 }, () => undefined),
    )
    for (const cell of cells) matrix[cell.r][cell.c] = cell.v?.v
    return matrix
  }
  assert.deepEqual(
    csvMatrix('"Tag;A;B",Amount\n"12"" pipe;x;y",100\n"Col1\tCol2\tCol3",200'),
    [
      ['Tag;A;B', 'Amount'],
      ['12" pipe;x;y', 100],
      ['Col1\tCol2\tCol3', 200],
    ],
  )
  assert.deepEqual(
    csvMatrix('"""","a;b;c;d",1\n""""";e;f;g",2,3'),
    [
      ['"', 'a;b;c;d', 1],
      ['"";e;f;g', 2, 3],
    ],
  )
  assert.deepEqual(
    csvMatrix('"line1;a;b\nline2;c;d",10\n"line3;e;f",20'),
    [
      ['line1;a;b\nline2;c;d', 10],
      ['line3;e;f', 20],
    ],
  )
  assert.deepEqual(
    csvMatrix('"Last, First";Role;Score\n"Doe, Jane";Admin;95'),
    [
      ['Last, First', 'Role', 'Score'],
      ['Doe, Jane', 'Admin', 95],
    ],
  )
  assert.deepEqual(
    csvMatrix('"A, B; C"\tCount\tActive\n"D, E; F"\t7\tTRUE'),
    [
      ['A, B; C', 'Count', 'Active'],
      ['D, E; F', 7, true],
    ],
  )
  assert.throws(
    () => csvBufferToSheets(asArrayBuffer(new TextEncoder().encode('"unterminated;a;b,c'))),
    /unterminated quoted field/,
  )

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
  sparse.addWorksheet('Wide layout').getCell('XFD250').value = 'Off-screen note'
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
    assert.equal(firstCell?.v, utcDateToExcelSerial(stamp))
    assert.equal(firstCell?.m, '2025-03-09 02:30:45.001')
    assert.equal(firstCell?.ct?.t, 'd')
    assert.equal(firstCell?.ct?.fa, 'yyyy-mm-dd hh:mm:ss.000')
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

async function assertEmptyWorksheetAndNullColumns(): Promise<void> {
  // Direct unit checks: null, undefined, and sparse worksheet.columns arrays.
  assert.deepEqual(
    collectFortuneColumnConfig({ columns: null } as unknown as ExcelJS.Worksheet),
    {},
  )
  assert.deepEqual(
    collectFortuneColumnConfig({ columns: undefined } as unknown as ExcelJS.Worksheet),
    {},
  )
  const sparseConfig = collectFortuneColumnConfig({
    columns: [undefined, { hidden: true, width: 20 }],
  } as unknown as ExcelJS.Worksheet)
  assert.deepEqual(sparseConfig.colhidden, { '1': 1 })
  assert.equal(sparseConfig.columnlen?.['1'], excelColumnWidthToPixels(20))

  // Blank, image-only, and mixed workbooks where ExcelJS sets worksheet.columns = null.
  const wb = new ExcelJS.Workbook()
  wb.addWorksheet('EmptyTab')
  const imgSheet = wb.addWorksheet('ImageOnly')
  const imgId = wb.addImage({ extension: 'png', base64: PNG_1X1_BASE64 })
  imgSheet.addImage(imgId, { tl: { col: 1, row: 1 }, ext: { width: 64, height: 32 } })
  const dataWs = wb.addWorksheet('Data')
  dataWs.getCell('A1').value = 'ok'
  dataWs.getColumn(1).width = 24
  dataWs.getColumn(2).hidden = true
  const buf = asArrayBuffer((await wb.xlsx.writeBuffer()) as ArrayBuffer | Uint8Array)
  const imported = await xlsxBufferToSheets(buf)
  assert.deepEqual(imported.map((s) => s.name), ['EmptyTab', 'ImageOnly', 'Data'])
  assert.deepEqual(imported[0].celldata, [])
  assert.equal(imported[0].config, undefined)
  assert.deepEqual(imported[1].celldata, [])
  assert.equal(imported[1].config, undefined)
  assert.equal(imported[1].images?.length, 1)
  assert.equal(imported[2].celldata?.find((cell) => cell.r === 0 && cell.c === 0)?.v?.v, 'ok')
  assert.equal(imported[2].config?.columnlen?.['0'], excelColumnWidthToPixels(24))
  assert.equal(imported[2].config?.colhidden?.['1'], 1)
}

async function assertFalsyCachedFormulaResults(): Promise<void> {
  const zip = new JSZip()
  zip.file(
    '[Content_Types].xml',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>
  <Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>
</Types>`,
  )
  zip.file(
    '_rels/.rels',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>
</Relationships>`,
  )
  zip.file(
    'xl/workbook.xml',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <sheets><sheet name="Formulas" sheetId="1" r:id="rId1"/></sheets>
</workbook>`,
  )
  zip.file(
    'xl/_rels/workbook.xml.rels',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>
</Relationships>`,
  )
  zip.file(
    'xl/worksheets/sheet1.xml',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <sheetData>
    <row r="1"><c r="A1"><v>0</v></c><c r="B1"><f>A1*2</f><v>0</v></c></row>
    <row r="2"><c r="A2"><v>40</v></c><c r="B2" t="b"><f>A1&gt;100</f><v>0</v></c></row>
    <row r="3"><c r="B3" t="str"><f>IF(A1=0,"","x")</f><v></v></c></row>
    <row r="4"><c r="B4"><f>A2+2</f><v>42</v></c></row>
    <row r="5"><c r="B5" t="e"><f>1/0</f><v>#DIV/0!</v></c></row>
    <row r="6"><c r="B6"><f>A1+1</f></c></row>
  </sheetData>
</worksheet>`,
  )

  const fixture = await zip.generateAsync({ type: 'arraybuffer' })
  const sheets = await xlsxBufferToSheets(fixture)
  const celldata = sheets[0].celldata ?? []
  const cellAt = (r: number, c: number) => celldata.find((entry) => entry.r === r && entry.c === c)?.v

  assert.equal(cellAt(0, 1)?.f, '=A1*2')
  assert.equal(cellAt(0, 1)?.v, 0)
  assert.equal(cellAt(0, 1)?.m, '0')
  assert.equal(cellAt(0, 1)?.ct?.t, 'n')

  assert.equal(cellAt(1, 1)?.f, '=A1>100')
  assert.equal(cellAt(1, 1)?.v, false)
  assert.equal(cellAt(1, 1)?.m, 'false')
  assert.equal(cellAt(1, 1)?.ct?.t, 'b')

  assert.equal(cellAt(2, 1)?.f, '=IF(A1=0,"","x")')
  assert.equal(cellAt(3, 1)?.v, 42)
  assert.equal(cellAt(4, 1)?.v, '#DIV/0!')
  assert.equal(cellAt(5, 1)?.v, undefined)

  const b3Entry = celldata.find((entry) => entry.r === 2 && entry.c === 1)
  assert.ok(b3Entry?.v)
  b3Entry.v.v = ''
  b3Entry.v.m = ''

  const exported = await sheetsToXlsxBuffer(sheets)
  const exportedZip = await JSZip.loadAsync(exported)
  const sheetXml = await exportedZip.file('xl/worksheets/sheet1.xml')?.async('string')
  assert.ok(sheetXml)
  const cellXml = (ref: string) => {
    const match = new RegExp(`<c\\b[^>]*\\br="${ref}"[^>]*>[\\s\\S]*?<\\/c>`).exec(sheetXml)
    assert.ok(match, `expected cell ${ref}`)
    return match[0]
  }
  assert.match(cellXml('B1'), /<v>0<\/v>/)
  assert.match(cellXml('B2'), /\bt="b"[\s\S]*<v>0<\/v>/)
  assert.match(cellXml('B3'), /\bt="str"[\s\S]*<v(?:\/>|><\/v>)/)
  assert.doesNotMatch(cellXml('B6'), /<v\b/)

  const reimported = await xlsxBufferToSheets(exported)
  const reAt = (r: number, c: number) => reimported[0].celldata?.find((e) => e.r === r && e.c === c)?.v
  assert.equal(reAt(0, 1)?.v, 0)
  assert.equal(reAt(1, 1)?.v, false)
  assert.equal(reAt(3, 1)?.v, 42)
  assert.equal(reAt(4, 1)?.v, '#DIV/0!')
  assert.equal(reAt(5, 1)?.v, undefined)
}

async function assertMailtoAndUnsafeHyperlinks(): Promise<void> {
  const workbook = new ExcelJS.Workbook()
  const ws = workbook.addWorksheet('MailtoLinks')
  ws.getCell('A1').value = { text: 'Email', hyperlink: 'mailto:user@example.com' }
  ws.getCell('A2').value = {
    text: 'Contact Support',
    hyperlink: 'mailto:support@example.com?subject=Hello%20World&body=Test',
  }
  ws.getCell('A3').value = {
    text: 'Team',
    hyperlink: 'MAILTO:alice@example.com,bob@example.org',
  }

  const sourceBuffer = asArrayBuffer((await workbook.xlsx.writeBuffer()) as ArrayBuffer | Uint8Array)
  const importedSheets = await xlsxBufferToSheets(sourceBuffer)
  const imported = importedSheets[0]
  assert.deepEqual(imported.hyperlink?.['0_0'], { linkType: 'webpage', linkAddress: 'mailto:user@example.com' })
  assert.deepEqual(imported.hyperlink?.['1_0'], {
    linkType: 'webpage',
    linkAddress: 'mailto:support@example.com?subject=Hello%20World&body=Test',
  })
  assert.deepEqual(imported.hyperlink?.['2_0'], {
    linkType: 'webpage',
    linkAddress: 'MAILTO:alice@example.com,bob@example.org',
  })

  const exportedBuffer = await sheetsToXlsxBuffer(importedSheets)
  const reloaded = new ExcelJS.Workbook()
  await reloaded.xlsx.load(exportedBuffer as never)
  const roundTrip = reloaded.getWorksheet('MailtoLinks')
  assert.ok(roundTrip)
  assert.deepEqual(roundTrip.getCell('A1').value, { text: 'Email', hyperlink: 'mailto:user@example.com' })
  assert.deepEqual(roundTrip.getCell('A2').value, {
    text: 'Contact Support',
    hyperlink: 'mailto:support@example.com?subject=Hello%20World&body=Test',
  })
  assert.deepEqual(roundTrip.getCell('A3').value, {
    text: 'Team',
    hyperlink: 'MAILTO:alice@example.com,bob@example.org',
  })

  const rejectedAddresses = [
    'javascript:alert(1)',
    'data:text/html,test',
    'file:///etc/passwd',
    'vbscript:msgbox(1)',
    'https://user:pass@example.com',
    'mailto:',
    'mailto:   ',
    'mailto:not-an-email',
    'mailto:user@',
    'mailto:@example.com',
    'mailto:user@example.com\r\nBcc:evil@example.com',
    'mailto:user@example.com\nBcc:evil@example.com',
    'mailto:user@example.com?subject=hi%0d%0aBcc:evil@example.com',
    'mailto:user@example.com?subject=hi%0aBcc:evil@example.com',
    'mailto:alice@example.com,invalid',
    'mailto://alice@example.com',
  ]
  for (const address of rejectedAddresses) {
    assert.equal(importHyperlink(address), undefined, `importHyperlink must reject ${address}`)
    assert.equal(
      exportHyperlink({ linkType: 'webpage', linkAddress: address }, 'Sheet1'),
      undefined,
      `exportHyperlink must reject ${address}`,
    )
  }
}

async function assertRenderBudgetAndSheetNameApostrophes(): Promise<void> {
  const layoutTooLarge = { message: 'The spreadsheet layout is too large to display' }
  assert.doesNotThrow(() => checkWorkbookRenderBudget([[40_049, 60]]))
  assert.doesNotThrow(() => checkWorkbookRenderBudget([[50_049, 60]]))
  assert.doesNotThrow(() => checkWorkbookRenderBudget([[4_000_000, 1]]))
  assert.throws(() => checkWorkbookRenderBudget([[4_000_001, 1]]), layoutTooLarge)
  assert.throws(() => checkWorkbookRenderBudget([[100_000, 100]]), layoutTooLarge)
  assert.doesNotThrow(() => checkWorkbookRenderBudget([[4_000_000, 1], [4_000_000, 1]]))
  assert.throws(() => checkWorkbookRenderBudget([[4_000_000, 1], [4_000_000, 1], [1, 1]]), layoutTooLarge)
  assert.doesNotThrow(() => checkWorkbookRenderBudget([[50_049, 60, 1_000_000]]))
  assert.throws(() => checkWorkbookRenderBudget([[50_049, 60, 1_000_001]]), layoutTooLarge)
  assert.throws(() => checkWorkbookRenderBudget([[20_000, 60, 600_000], [20_000, 60, 400_001]]), layoutTooLarge)

  // Sparse 40k XLSX and 50k CSV open cleanly under the split budget.
  const sparseWb = new ExcelJS.Workbook()
  const sparseWs = sparseWb.addWorksheet('Sparse40k')
  sparseWs.getCell('A1').value = 'Header'
  sparseWs.getCell('A40000').value = 'Footer'
  const sparseSheets = await xlsxBufferToSheets(
    asArrayBuffer((await sparseWb.xlsx.writeBuffer()) as ArrayBuffer | Uint8Array),
  )
  assert.equal(sparseSheets[0].celldata?.find((c) => c.r === 39_999 && c.c === 0)?.v?.v, 'Footer')

  const csvLines = new Array<string>(50_000)
  csvLines[0] = 'id,label,amount'
  for (let i = 1; i < 50_000; i += 1) csvLines[i] = `${i},row-${i},${i * 10}`
  const csvSheets = csvBufferToSheets(asArrayBuffer(new TextEncoder().encode(csvLines.join('\n'))))
  assert.equal(csvSheets[0].row, 50_049)
  assert.equal(csvSheets[0].celldata?.find((c) => c.r === 49_999 && c.c === 2)?.v?.v, 499_990)

  // uniqueSheetName strips leading/trailing apostrophes before and after truncation/suffixing.
  const used = new Set<string>()
  assert.equal(uniqueSheetName("'Q1 Report'", 0, used), 'Q1 Report')
  assert.equal(uniqueSheetName("'''", 1, used), 'Sheet2')
  assert.equal(uniqueSheetName("' '", 2, used), 'Sheet3')
  assert.equal(uniqueSheetName("' 'Report' '", 3, used), 'Report')
  assert.equal(uniqueSheetName("O'Brien", 4, used), "O'Brien")

  const inputNames = [
    "'Q1 Report'",
    "'''",
    "O'Brien",
    `${'a'.repeat(30)}'b`,
    'Q1 Report',
    "' 'Q1 Report' '",
    `${'x'.repeat(28)}'yz`,
    `${'x'.repeat(28)}'yz`,
  ]
  const exportedBuf = await sheetsToXlsxBuffer(
    inputNames.map((name, index) => ({
      name,
      id: `ap_${index}`,
      row: 84,
      column: 60,
      status: index === 0 ? 1 : 0,
      celldata: [{ r: 0, c: 0, v: { v: name, m: name } }],
    })),
  )
  const reloadWb = new ExcelJS.Workbook()
  await reloadWb.xlsx.load(exportedBuf as never)
  assert.deepEqual(
    reloadWb.worksheets.map((ws) => ws.name),
    [
      'Q1 Report',
      'Sheet2',
      "O'Brien",
      'a'.repeat(30),
      'Q1 Report 2',
      'Q1 Report 3',
      `${'x'.repeat(28)}'yz`,
      `${'x'.repeat(28)} 2`,
    ],
  )
}

async function buildWorkbookWithPatchedSqref(sqref: string): Promise<ArrayBuffer> {
  const wb = new ExcelJS.Workbook()
  const ws = wb.addWorksheet('ValidationRange')
  ws.getCell('A1').value = 'Header'
  ;(ws as unknown as {
    dataValidations: { add(address: string, validation: unknown): void }
  }).dataValidations.add('A2:A5', {
    type: 'list',
    allowBlank: true,
    formulae: ['"Red,Green,Blue"'],
  })
  const baseBuf = await wb.xlsx.writeBuffer()
  const zip = await JSZip.loadAsync(baseBuf)
  const sheetXmlPath = 'xl/worksheets/sheet1.xml'
  const xml = await zip.file(sheetXmlPath)!.async('string')
  const patched = xml.replace(/sqref="[^"]*"/, `sqref="${sqref}"`)
  assert.notEqual(patched, xml, `expected sqref attribute to be patched to ${sqref}`)
  zip.file(sheetXmlPath, patched)
  return Uint8Array.from(await zip.generateAsync({ type: 'uint8array' })).buffer
}

async function readSheetDataValidationsXml(buffer: ArrayBuffer): Promise<string> {
  const zip = await JSZip.loadAsync(buffer)
  const xml = await zip.file('xl/worksheets/sheet1.xml')!.async('string')
  const match = /<dataValidations\b[\s\S]*?<\/dataValidations>/.exec(xml)
  return match ? match[0] : ''
}

async function assertBoundedValidationAndRangeCoalescing(): Promise<void> {
  // 1. parseCellAddress stays strict for callers expecting explicit cell coordinates.
  assert.equal(parseCellAddress('A:A'), null)
  assert.equal(parseCellAddress('A:C'), null)
  assert.equal(parseCellAddress('1:1'), null)
  assert.equal(parseCellAddress('2:10'), null)

  // 2. Direct collectFortuneDataVerification handles column-only & row-only ranges bounded to grid.
  const colRowDv = collectFortuneDataVerification({
    rowCount: 10,
    columnCount: 5,
    dataValidations: {
      model: {
        'A:A': { type: 'list', formulae: ['"alpha,beta"'] },
        '2:3': { type: 'whole', operator: 'between', formulae: [1, 100] },
        'ZZ500:ZZ600': { type: 'list', formulae: ['"Out"'] },
      },
    },
  } as unknown as ExcelJS.Worksheet)
  assert.ok(colRowDv)
  assert.equal(colRowDv['0_0']?.value1, 'alpha,beta')
  assert.equal(colRowDv['83_0']?.value1, 'alpha,beta')
  assert.equal(colRowDv['84_0'], undefined)
  assert.equal(colRowDv['0_0'], colRowDv['83_0'])
  assert.ok(Object.isFrozen(colRowDv['0_0']))
  assert.equal(colRowDv['1_59']?.type, 'number_integer')
  assert.equal(colRowDv['1_60'], undefined)

  // 3. OOXML round-trip for sqref="A:A" and A2:A1048576: bounded to visible rows + coalesced export.
  const [wholeColSheet] = await xlsxBufferToSheets(await buildWorkbookWithPatchedSqref('A:A'))
  assert.equal(Object.keys(wholeColSheet.dataVerification ?? {}).length, 84)
  const wholeColXml = await readSheetDataValidationsXml(await sheetsToXlsxBuffer([wholeColSheet]))
  assert.match(wholeColXml, /<dataValidations count="1">/)
  assert.match(wholeColXml, /sqref="A1:A84"/)

  const [maxRowSheet] = await xlsxBufferToSheets(await buildWorkbookWithPatchedSqref('A2:A1048576'))
  assert.equal(Object.keys(maxRowSheet.dataVerification ?? {}).length, 83)
  assert.equal(maxRowSheet.dataVerification?.['0_0'], undefined)
  assert.equal(maxRowSheet.dataVerification?.['83_0']?.value1, 'Red,Green,Blue')
  const maxRowXml = await readSheetDataValidationsXml(await sheetsToXlsxBuffer([maxRowSheet]))
  assert.match(maxRowXml, /<dataValidations count="1">/)
  assert.match(maxRowXml, /sqref="A2:A84"/)

  // 4. Hard per-sheet entry budget caps multi-rule sheets at MAX_DATA_VERIFICATION_CELLS (50,000) with one warn.
  const warnings: unknown[][] = []
  const origWarn = console.warn
  console.warn = (...args: unknown[]) => {
    warnings.push(args)
  }
  try {
    const hugeDv = collectFortuneDataVerification({
      name: 'HugeSheet',
      rowCount: 60_000,
      columnCount: 10,
      dataValidations: {
        model: {
          'A1:A60000': { type: 'list', formulae: ['"A,B"'] },
          'B1:B60000': { type: 'list', formulae: ['"C,D"'] },
        },
      },
    } as unknown as ExcelJS.Worksheet)
    assert.ok(hugeDv)
    assert.equal(Object.keys(hugeDv).length, MAX_DATA_VERIFICATION_CELLS)
    assert.equal(hugeDv['49999_0']?.value1, 'A,B')
    assert.equal(hugeDv['50000_0'], undefined)
    assert.equal(hugeDv['0_1'], undefined)
    assert.equal(warnings.length, 1, 'expected exactly one console.warn on per-sheet truncation')
  } finally {
    console.warn = origWarn
  }

  // 5. applyFortuneDataValidations coalesces A2:A50000 and 2D rectangles into maximal rectangles.
  const sharedRule = Object.freeze({
    type: 'dropdown',
    type2: 0,
    value1: 'Red,Green,Blue',
    value2: '',
    prohibitInput: true,
    hintShow: false,
  })
  const blockRule = Object.freeze({
    type: 'number_integer',
    type2: 'between',
    value1: '1',
    value2: '10',
    prohibitInput: true,
    hintShow: false,
  })
  const bigDv: Record<string, Record<string, unknown>> = {}
  for (let r = 1; r <= 49999; r += 1) bigDv[`${r}_0`] = sharedRule
  for (let r = 0; r <= 2; r += 1) {
    for (let c = 2; c <= 4; c += 1) bigDv[`${r}_${c}`] = blockRule
  }
  const addedAddresses: string[] = []
  applyFortuneDataValidations(
    {
      dataValidations: {
        add(address: string) {
          addedAddresses.push(address)
        },
      },
    } as unknown as ExcelJS.Worksheet,
    { name: 'Coalesce', id: 'coalesce', dataVerification: bigDv } as Sheet,
  )
  assert.deepEqual(addedAddresses.sort(), ['A2:A50000', 'C1:E3'])
}

async function assertBlankCellCommentsFallback(): Promise<void> {
  const baseWorkbook = new ExcelJS.Workbook()
  const ws = baseWorkbook.addWorksheet('BlankComments')
  ws.getCell('A1').value = 'Only populated cell'
  ws.getCell('A1').note = 'Populated A1 note'
  const baseBuffer = asArrayBuffer((await baseWorkbook.xlsx.writeBuffer()) as ArrayBuffer | Uint8Array)

  const zip = await JSZip.loadAsync(baseBuffer)
  const commentsXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<comments xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <authors><author>Reviewer</author></authors>
  <commentList>
    <comment ref="A1" authorId="0"><text><t>Populated A1 note</t></text></comment>
    <comment ref="B2" authorId="0"><text><t>Blank B2 &amp; &lt;entities&gt; &quot;quoted&quot; &apos;ok&apos; &#x2605;</t></text></comment>
    <comment ref="D5" authorId="0"><text><r><rPr><b/></rPr><t xml:space="preserve">Blank D5 </t></r><r><t>rich-text&#10;line 2</t></r></text></comment>
    <comment ref="Z1000" authorId="0"><text><t>Out-of-rendered-grid comment</t></text></comment>
    <comment ref="INVALID" authorId="0"><text><t>Ignored malformed ref</t></text></comment>
    <comment ref="XFE1" authorId="0"><text><t>Ignored out-of-bounds ref</t></text></comment>
  </commentList>
</comments>`
  zip.file('xl/comments1.xml', commentsXml)
  const blankCommentBuffer = Uint8Array.from(await zip.generateAsync({ type: 'uint8array' })).buffer

  const importedSheets = await xlsxBufferToSheets(blankCommentBuffer)
  const importedSheet = importedSheets[0]
  assert.equal(importedSheet.celldata?.length, 3, 'only A1, B2, D5 within sheet bounds should be imported')
  assert.equal(importedSheet.celldata?.find((c) => c.r === 1 && c.c === 1)?.v?.ps?.value, 'Blank B2 & <entities> "quoted" \'ok\' \u2605')
  assert.equal(importedSheet.celldata?.find((c) => c.r === 4 && c.c === 3)?.v?.ps?.value, 'Blank D5 rich-text\nline 2')
  assert.equal(importedSheet.celldata?.find((c) => c.r === 999 && c.c === 25), undefined, 'out-of-rendered-grid Z1000 comment must be bounded')

  // Round-trip preserves fallback comments.
  const reimportedSheets = await xlsxBufferToSheets(await sheetsToXlsxBuffer(importedSheets))
  assert.equal(reimportedSheets[0].celldata?.find((c) => c.r === 1 && c.c === 1)?.v?.ps?.value, 'Blank B2 & <entities> "quoted" \'ok\' \u2605')
  assert.equal(reimportedSheets[0].celldata?.find((c) => c.r === 4 && c.c === 3)?.v?.ps?.value, 'Blank D5 rich-text\nline 2')

  // Comment-free workbooks must bypass JSZip.loadAsync in fallback reader.
  const noCommentWb = new ExcelJS.Workbook()
  noCommentWb.addWorksheet('Plain').getCell('A1').value = 'Plain text'
  const noCommentBuf = asArrayBuffer((await noCommentWb.xlsx.writeBuffer()) as ArrayBuffer | Uint8Array)
  const originalLoadAsync = JSZip.loadAsync
  let loadAsyncCalls = 0
  JSZip.loadAsync = ((...args: Parameters<typeof JSZip.loadAsync>) => {
    loadAsyncCalls += 1
    return originalLoadAsync.apply(JSZip, args)
  }) as typeof JSZip.loadAsync
  try {
    assert.equal((await extractFallbackXlsxComments(noCommentBuf)).size, 0)
    assert.equal(loadAsyncCalls, 0)
    await xlsxBufferToSheets(noCommentBuf)
    assert.equal(loadAsyncCalls, 1)
  } finally {
    JSZip.loadAsync = originalLoadAsync
  }

  // Non-ZIP bytes containing "comments" marker are swallowed gracefully.
  assert.equal((await extractFallbackXlsxComments(asArrayBuffer(new TextEncoder().encode('not-a-zip-comments')))).size, 0)
}

async function assertCommentVisibilityRoundtripAndDirtyTracking(): Promise<void> {
  // 1. Export + reopen preserves pinned visibility (`isShow: true`) while keeping hidden comments (`isShow: false`) hidden,
  //    including blank-only comment cells and multi-sheet workbooks where earlier sheets have no comments.
  const sheets: Sheet[] = [
    {
      name: 'NoComments',
      id: 'no-comments',
      order: 0,
      status: 1,
      row: 84,
      column: 60,
      celldata: [{ r: 0, c: 0, v: { v: 'Plain', m: 'Plain' } }],
    },
    {
      name: 'CommentVis',
      id: 'comment-vis',
      order: 1,
      status: 0,
      row: 84,
      column: 60,
      celldata: [
        {
          r: 0,
          c: 0,
          v: {
            v: 'Pinned',
            m: 'Pinned',
            ps: { left: null, top: null, width: null, height: null, value: 'Visible note', isShow: true },
          },
        },
        {
          r: 1,
          c: 0,
          v: {
            v: 'Hidden',
            m: 'Hidden',
            ps: { left: null, top: null, width: null, height: null, value: 'Hidden note', isShow: false },
          },
        },
        {
          r: 2,
          c: 2,
          v: {
            ps: { left: null, top: null, width: null, height: null, value: 'Blank pinned note', isShow: true },
          },
        },
      ],
    },
  ]

  const exportedBuf = await sheetsToXlsxBuffer(sheets)
  const exportedZip = await JSZip.loadAsync(exportedBuf)
  const vmlXml = await exportedZip.file('xl/drawings/vmlDrawing2.vml')!.async('string')
  assert.match(vmlXml, /visibility:visible/i)
  assert.match(vmlXml, /<x:Visible\/>/i)

  const reopened = await xlsxBufferToSheets(exportedBuf)
  const visSheet = reopened[1]
  assert.equal(visSheet.celldata?.find((cell) => cell.r === 0 && cell.c === 0)?.v?.ps?.value, 'Visible note')
  assert.equal(visSheet.celldata?.find((cell) => cell.r === 0 && cell.c === 0)?.v?.ps?.isShow, true)
  assert.equal(visSheet.celldata?.find((cell) => cell.r === 1 && cell.c === 0)?.v?.ps?.value, 'Hidden note')
  assert.equal(visSheet.celldata?.find((cell) => cell.r === 1 && cell.c === 0)?.v?.ps?.isShow, false)
  assert.equal(visSheet.celldata?.find((cell) => cell.r === 2 && cell.c === 2)?.v?.ps?.value, 'Blank pinned note')
  assert.equal(visSheet.celldata?.find((cell) => cell.r === 2 && cell.c === 2)?.v?.ps?.isShow, true)

  // 2. Import VML edge cases: <x:Visible/> only, CSS visibility:visible only, <x:Visible>False</x:Visible>, and missing VML.
  const vmlWb = new ExcelJS.Workbook()
  const vmlWs = vmlWb.addWorksheet('VmlEdge')
  vmlWs.getCell('A1').value = 'TagOnly'
  vmlWs.getCell('A1').note = 'visible via x:Visible'
  vmlWs.getCell('A2').value = 'StyleOnly'
  vmlWs.getCell('A2').note = 'visible via style'
  vmlWs.getCell('A3').value = 'ExplicitFalse'
  vmlWs.getCell('A3').note = 'explicitly hidden'
  const vmlBuf = asArrayBuffer((await vmlWb.xlsx.writeBuffer()) as ArrayBuffer | Uint8Array)

  const customVmlZip = await JSZip.loadAsync(vmlBuf)
  const origVml = await customVmlZip.file('xl/drawings/vmlDrawing1.vml')!.async('string')
  const patchedVml = origVml
    // A1 (row 0, col 0): keep visibility:hidden in style, add <x:Visible/>
    .replace(
      /(<x:Row>0<\/x:Row><x:Column>0<\/x:Column>)(<\/x:ClientData>)/,
      '$1<x:Visible/>$2',
    )
    // A2 (row 1, col 0): change style to visibility:visible without <x:Visible/>
    .replace(
      /(<v:shape\b[^>]*?visibility:)hidden([^>]*>(?:(?!<\/v:shape>)[\s\S])*?<x:Row>1<\/x:Row><x:Column>0<\/x:Column>)/,
      '$1visible$2',
    )
    // A3 (row 2, col 0): explicit <x:Visible>False</x:Visible>
    .replace(
      /(<x:Row>2<\/x:Row><x:Column>0<\/x:Column>)(<\/x:ClientData>)/,
      '$1<x:Visible>False</x:Visible>$2',
    )
  customVmlZip.file('xl/drawings/vmlDrawing1.vml', patchedVml)
  const [vmlImported] = await xlsxBufferToSheets(
    Uint8Array.from(await customVmlZip.generateAsync({ type: 'uint8array' })).buffer,
  )
  assert.equal(vmlImported.celldata?.find((c) => c.r === 0 && c.c === 0)?.v?.ps?.isShow, true)
  assert.equal(vmlImported.celldata?.find((c) => c.r === 1 && c.c === 0)?.v?.ps?.isShow, true)
  assert.equal(vmlImported.celldata?.find((c) => c.r === 2 && c.c === 0)?.v?.ps?.isShow, false)

  // Missing VML drawing defaults gracefully to isShow: false (both valid no-VML XLSX and dangling VML rel).
  const danglingVmlZip = await JSZip.loadAsync(vmlBuf)
  danglingVmlZip.remove('xl/drawings/vmlDrawing1.vml')
  const danglingVmlBuf = Uint8Array.from(await danglingVmlZip.generateAsync({ type: 'uint8array' })).buffer
  const danglingMeta = await extractXlsxCommentMetadata(danglingVmlBuf)
  assert.equal(danglingMeta.visibleCommentsBySheet.size, 0)
  assert.equal(danglingMeta.fallbackCommentsBySheet.get(0)?.[0]?.isShow, false)

  const noVmlZip = await JSZip.loadAsync(vmlBuf)
  noVmlZip.remove('xl/drawings/vmlDrawing1.vml')
  const sheet1Rels = await noVmlZip.file('xl/worksheets/_rels/sheet1.xml.rels')!.async('string')
  noVmlZip.file(
    'xl/worksheets/_rels/sheet1.xml.rels',
    sheet1Rels.replace(/<Relationship\b[^>]*vmlDrawing[^>]*\/>/i, ''),
  )
  const sheet1Xml = await noVmlZip.file('xl/worksheets/sheet1.xml')!.async('string')
  noVmlZip.file(
    'xl/worksheets/sheet1.xml',
    sheet1Xml.replace(/<legacyDrawing\b[^>]*\/>/i, ''),
  )
  const [noVmlImported] = await xlsxBufferToSheets(
    Uint8Array.from(await noVmlZip.generateAsync({ type: 'uint8array' })).buffer,
  )
  assert.equal(noVmlImported.celldata?.find((c) => c.r === 0 && c.c === 0)?.v?.ps?.value, 'visible via x:Visible')
  assert.equal(noVmlImported.celldata?.find((c) => c.r === 0 && c.c === 0)?.v?.ps?.isShow, false)

  // 3. Toggling ps.isShow must change fingerprintExcelSheets.
  const fpPinned = fingerprintExcelSheets(reopened)
  const toggled = reopened.map((s, idx) => (idx !== 1
    ? s
    : {
        ...s,
        celldata: s.celldata?.map((cell) => (cell.r === 0 && cell.c === 0 && cell.v?.ps
          ? { ...cell, v: { ...cell.v, ps: { ...cell.v.ps, isShow: false } } }
          : cell)),
      }))
  const fpUnpinned = fingerprintExcelSheets(toggled)
  assert.notEqual(fpPinned, fpUnpinned)
}

async function assertConditionalFormatDxfAndRulesRoundtrip(): Promise<void> {
  const workbook = new ExcelJS.Workbook()
  const ws = workbook.addWorksheet('CfEdgeCases')
  ws.getCell('A1').value = 10
  ws.getCell('E3').value = 'say "hi" there'
  ws.getCell('G1').value = 'dup'
  ws.getCell('G2').value = 'dup'
  ws.addConditionalFormatting({
    ref: 'A1:A5',
    rules: [{
      type: 'cellIs',
      operator: 'greaterThan',
      priority: 1,
      formulae: [5],
      style: {
        font: { color: { argb: 'FF9C0006' } },
        fill: { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFFFC7CE' } },
      },
    }],
  })
  const zip = await JSZip.loadAsync(await workbook.xlsx.writeBuffer())
  const stylesXml = await zip.file('xl/styles.xml')!.async('string')
  zip.file(
    'xl/styles.xml',
    stylesXml.replace(
      /<dxfs\b[^>]*>[\s\S]*?<\/dxfs>/,
      '<dxfs count="3">'
        + '<dxf><font><color rgb="FF9C0006"/></font><fill><patternFill patternType="solid"><bgColor rgb="FFFFC7CE"/></patternFill></fill></dxf>'
        + '<dxf><fill><patternFill patternType="solid"><fgColor auto="1"/><bgColor rgb="FFE2EFDA"/></patternFill></fill></dxf>'
        + '<dxf><font><color rgb="FF006100"/></font><fill><patternFill><bgColor rgb="FFC6EFCE"/></patternFill></fill></dxf>'
        + '</dxfs>',
    ),
  )
  const sheetXml = await zip.file('xl/worksheets/sheet1.xml')!.async('string')
  zip.file(
    'xl/worksheets/sheet1.xml',
    sheetXml.replace(
      /<conditionalFormatting\b[^>]*>[\s\S]*?<\/conditionalFormatting>/,
      '<conditionalFormatting sqref="A1:A5"><cfRule type="cellIs" dxfId="0" priority="1" operator="greaterThan"><formula>5</formula></cfRule></conditionalFormatting>'
        + '<conditionalFormatting sqref="B1:B5"><cfRule type="cellIs" dxfId="1" priority="2" operator="greaterThan"><formula>20</formula></cfRule></conditionalFormatting>'
        + '<conditionalFormatting sqref="E3:E10"><cfRule type="containsText" dxfId="2" priority="3" operator="containsText" text="say &quot;hi&quot;"><formula>NOT(ISERROR(SEARCH("say ""hi""",E3)))</formula></cfRule></conditionalFormatting>'
        + '<conditionalFormatting sqref="F3:F10"><cfRule type="containsText" dxfId="1" priority="4" operator="containsText"><formula>LEFT(F3,2)="ok"</formula></cfRule></conditionalFormatting>'
        + '<conditionalFormatting sqref="G1:G5"><cfRule type="duplicateValues" dxfId="0" priority="5"/></conditionalFormatting>',
    ),
  )

  const importedSheets = await xlsxBufferToSheets(await zip.generateAsync({ type: 'arraybuffer' }))
  const cfRules = (importedSheets[0].luckysheet_conditionformat_save ?? []) as Array<{
    type?: string
    conditionName?: string
    conditionValue?: string[]
    format?: { textColor: string | null; cellColor: string | null }
  }>
  assert.equal(cfRules.length, 5)
  assert.equal(cfRules.find((r) => r.conditionName === 'greaterThan' && r.conditionValue?.[0] === '5')?.format?.cellColor, '#FFC7CE')
  assert.equal(cfRules.find((r) => r.conditionName === 'greaterThan' && r.conditionValue?.[0] === '20')?.format?.cellColor, '#E2EFDA')
  assert.deepEqual(cfRules.find((r) => r.conditionName === 'textContains')?.conditionValue, ['say "hi"'])
  assert.deepEqual(cfRules.find((r) => r.conditionName === 'formula')?.conditionValue, ['LEFT(F3,2)="ok"'])
  assert.deepEqual(cfRules.find((r) => r.conditionName === 'duplicateValue')?.conditionValue, ['0'])

  const exportedBuf = await sheetsToXlsxBuffer(importedSheets)
  const exportedSheetXml = await (await JSZip.loadAsync(exportedBuf)).file('xl/worksheets/sheet1.xml')!.async('string')
  assert.ok(exportedSheetXml.includes('type="duplicateValues"'))
  const reimported = await xlsxBufferToSheets(exportedBuf)
  const reRules = (reimported[0].luckysheet_conditionformat_save ?? []) as Array<{
    conditionName?: string
    conditionValue?: string[]
    format?: { textColor: string | null; cellColor: string | null }
  }>
  assert.equal(reRules.length, 5)
  assert.deepEqual(reRules.find((r) => r.conditionName === 'textContains')?.conditionValue, ['say "hi"'])
  assert.equal(reRules.find((r) => r.conditionName === 'duplicateValue')?.format?.cellColor, '#FFC7CE')

  // Theme & indexed colors on colorScale and single-object/array dataBar rules (#147).
  const themeColors = [
    'FFFFFF', '000000', 'EEECE1', '1F497D', '4F81BD', 'C0504D',
    '9BBB59', '8064A2', '4BACC6', 'F79646', '0000FF', '800080',
  ]
  const themeRules = collectFortuneConditionalFormats({
    conditionalFormattings: [
      {
        ref: 'C1:C10',
        rules: [{
          type: 'colorScale',
          cfvo: [{ type: 'min' }, { type: 'percentile', value: 50 }, { type: 'max' }],
          color: [{ argb: 'FFF8696B' }, { theme: 4 }, { indexed: 3 }],
        }],
      },
      {
        ref: 'D1:D10',
        rules: [{
          type: 'dataBar',
          cfvo: [{ type: 'min' }, { type: 'max' }],
          color: { theme: 5 },
        }],
      },
      {
        ref: 'E1:E10',
        rules: [{
          type: 'dataBar',
          cfvo: [{ type: 'min' }, { type: 'max' }],
          color: [{ indexed: 2 }],
        }],
      },
    ],
  } as unknown as ExcelJS.Worksheet, themeColors) as Array<{ type?: string; format?: string[] }> | undefined
  assert.equal(themeRules?.length, 3)
  assert.deepEqual(themeRules?.[0].format, ['rgb(0,255,0)', 'rgb(79,129,189)', 'rgb(248,105,107)'])
  assert.deepEqual(themeRules?.[1].format, ['rgb(192,80,77)'])
  assert.deepEqual(themeRules?.[2].format, ['rgb(255,0,0)'])

  // 3 consecutive round-trips of containsText with quotes/parens/empty must remain strictly idempotent.
  const testValues = ['hello', 'say "hi"', '', 'a, b) "c"']
  let rtSheets: Sheet[] = [{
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
    rtSheets = await xlsxBufferToSheets(await sheetsToXlsxBuffer(rtSheets))
    const actual = ((rtSheets[0].luckysheet_conditionformat_save ?? []) as Array<{
      conditionName?: string
      conditionValue?: string[]
    }>)
      .filter((r) => r.conditionName === 'textContains')
      .map((r) => r.conditionValue?.[0])
    assert.deepEqual(actual, testValues, `containsText drifted on round ${round}`)
  }
  const checkWb = new ExcelJS.Workbook()
  const checkWs = checkWb.addWorksheet('Check')
  applyFortuneConditionalFormats(checkWs, rtSheets[0])
  const exportedCf = (checkWs as unknown as {
    conditionalFormattings: Array<{ rules: Array<{ formulae?: string[] }> }>
  }).conditionalFormattings
  assert.equal(exportedCf[0].rules[0].formulae?.[0], 'NOT(ISERROR(SEARCH("hello",A1)))')
  assert.equal(exportedCf[1].rules[0].formulae?.[0], 'NOT(ISERROR(SEARCH("say ""hi""",B1)))')
}

async function assertTop10AverageAndUniqueCfRoundtrip(): Promise<void> {
  type CfRuleShape = {
    type?: string
    conditionName?: string
    conditionValue?: string[]
    cellrange?: Array<{ row: number[]; column: number[] }>
    format?: { textColor: string | null; cellColor: string | null }
  }

  const expectedRules: CfRuleShape[] = [
    {
      type: 'default',
      conditionName: 'top10',
      conditionValue: ['5'],
      cellrange: [{ row: [0, 9], column: [0, 0] }],
      format: { textColor: '#9C0006', cellColor: '#FFC7CE' },
    },
    {
      type: 'default',
      conditionName: 'top10_percent',
      conditionValue: ['15'],
      cellrange: [{ row: [0, 9], column: [1, 1] }],
      format: { textColor: '#006100', cellColor: '#C6EFCE' },
    },
    {
      type: 'default',
      conditionName: 'last10',
      conditionValue: ['8'],
      cellrange: [{ row: [0, 9], column: [2, 2] }],
      format: { textColor: '#9C6500', cellColor: '#FFEB9C' },
    },
    {
      type: 'default',
      conditionName: 'last10_percent',
      conditionValue: ['20'],
      cellrange: [{ row: [0, 9], column: [3, 3] }],
      format: { textColor: '#1F497D', cellColor: '#D9E1F2' },
    },
    {
      type: 'default',
      conditionName: 'aboveAverage',
      conditionValue: ['aboveAverage'],
      cellrange: [{ row: [0, 9], column: [4, 4] }],
      format: { textColor: '#006100', cellColor: '#E2EFDA' },
    },
    {
      type: 'default',
      conditionName: 'belowAverage',
      conditionValue: ['belowAverage'],
      cellrange: [{ row: [0, 9], column: [5, 5] }],
      format: { textColor: '#9C0006', cellColor: '#FCE4D6' },
    },
    {
      type: 'default',
      conditionName: 'duplicateValue',
      conditionValue: ['0'],
      cellrange: [{ row: [0, 9], column: [6, 6] }],
      format: { textColor: '#9C0006', cellColor: '#FFC7CE' },
    },
    {
      type: 'default',
      conditionName: 'duplicateValue',
      conditionValue: ['1'],
      cellrange: [{ row: [0, 9], column: [6, 6] }],
      format: { textColor: '#006100', cellColor: '#C6EFCE' },
    },
  ]

  const sourceSheets: Sheet[] = [{
    name: 'ItemSelectionCF',
    id: 'cf-item-selection',
    order: 0,
    status: 1,
    row: 20,
    column: 10,
    celldata: Array.from({ length: 10 }, (_, r) => ({ r, c: 0, v: { v: (r + 1) * 10, m: String((r + 1) * 10) } })),
    luckysheet_conditionformat_save: expectedRules,
  }]

  const exportedBuf = await sheetsToXlsxBuffer(sourceSheets)
  const sheetXml = await (await JSZip.loadAsync(exportedBuf)).file('xl/worksheets/sheet1.xml')!.async('string')
  assert.ok(sheetXml.includes('type="top10"'))
  assert.ok(sheetXml.includes('rank="5"'))
  assert.ok(sheetXml.includes('percent="1"'))
  assert.ok(sheetXml.includes('bottom="1"'))
  assert.ok(sheetXml.includes('type="aboveAverage"'))
  assert.ok(sheetXml.includes('aboveAverage="0"'))
  assert.ok(sheetXml.includes('type="duplicateValues"'))
  assert.ok(sheetXml.includes('type="uniqueValues"'))

  const reimportedSheets = await xlsxBufferToSheets(exportedBuf)
  const actualRules = (reimportedSheets[0].luckysheet_conditionformat_save ?? []) as CfRuleShape[]
  assert.equal(actualRules.length, expectedRules.length)
  assert.deepEqual(actualRules, expectedRules)

  // Edge cases: invalid/missing rank clamps to 10; omitted aboveAverage defaults to true; synthetic above:false maps to belowAverage.
  const edgeRules = collectFortuneConditionalFormats({
    conditionalFormattings: [
      {
        ref: 'A1:A5',
        rules: [
          { type: 'top10', rank: undefined, style: { font: { color: { argb: 'FF112233' } } } },
          { type: 'top10', rank: 0, bottom: true, style: {} },
          { type: 'top10', rank: -5, percent: true, style: {} },
          { type: 'top10', rank: Number.NaN, bottom: true, percent: true, style: {} },
          { type: 'aboveAverage', style: {} },
          { type: 'aboveAverage', above: false, style: {} },
          { type: 'uniqueValues', style: { fill: { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFC6EFCE' } } } },
        ],
      },
    ],
  } as unknown as ExcelJS.Worksheet, []) as CfRuleShape[] | undefined
  assert.equal(edgeRules?.length, 7)
  assert.equal(edgeRules?.[0].conditionName, 'top10')
  assert.deepEqual(edgeRules?.[0].conditionValue, ['10'])
  assert.equal(edgeRules?.[0].format?.textColor, '#112233')
  assert.equal(edgeRules?.[1].conditionName, 'last10')
  assert.deepEqual(edgeRules?.[1].conditionValue, ['10'])
  assert.equal(edgeRules?.[2].conditionName, 'top10_percent')
  assert.deepEqual(edgeRules?.[2].conditionValue, ['10'])
  assert.equal(edgeRules?.[3].conditionName, 'last10_percent')
  assert.deepEqual(edgeRules?.[3].conditionValue, ['10'])
  assert.equal(edgeRules?.[4].conditionName, 'aboveAverage')
  assert.deepEqual(edgeRules?.[4].conditionValue, ['aboveAverage'])
  assert.equal(edgeRules?.[5].conditionName, 'belowAverage')
  assert.deepEqual(edgeRules?.[5].conditionValue, ['belowAverage'])
  assert.equal(edgeRules?.[6].conditionName, 'duplicateValue')
  assert.deepEqual(edgeRules?.[6].conditionValue, ['1'])
  assert.equal(edgeRules?.[6].format?.cellColor, '#C6EFCE')

  // Export with invalid rank clamps to 10.
  const invalidRankBuf = await sheetsToXlsxBuffer([{
    name: 'InvalidRank',
    id: 'cf-invalid-rank',
    order: 0,
    status: 1,
    row: 10,
    column: 5,
    celldata: [{ r: 0, c: 0, v: { v: 1, m: '1' } }],
    luckysheet_conditionformat_save: [{
      type: 'default',
      conditionName: 'top10',
      conditionValue: ['not-a-number'],
      cellrange: [{ row: [0, 4], column: [0, 0] }],
      format: { textColor: '#AA0000', cellColor: null },
    }],
  }])
  const [invalidRankReimported] = await xlsxBufferToSheets(invalidRankBuf)
  const invalidRankRules = (invalidRankReimported.luckysheet_conditionformat_save ?? []) as CfRuleShape[]
  assert.equal(invalidRankRules.length, 1)
  assert.equal(invalidRankRules[0].conditionName, 'top10')
  assert.deepEqual(invalidRankRules[0].conditionValue, ['10'])
}

async function assertMergedCellEdgeBordersAndBorderNone(): Promise<void> {
  const sheets: Sheet[] = [{
    name: 'MergedBorders',
    id: 'merged-borders',
    order: 0,
    status: 1,
    row: 20,
    column: 10,
    celldata: [
      { r: 0, c: 0, v: { v: 'Header A1:C2', m: 'Header A1:C2', bg: '#FFF2CC' } },
      { r: 0, c: 4, v: { v: 'RowMerge', m: 'RowMerge' } },
      { r: 4, c: 0, v: { v: 'ColMerge', m: 'ColMerge' } },
      { r: 3, c: 4, v: { v: 'Box3x3', m: 'Box3x3', bg: '#DDEEFF' } },
    ],
    config: {
      merge: {
        '0_0': { r: 0, c: 0, rs: 2, cs: 3 },
        '0_4': { r: 0, c: 4, rs: 1, cs: 3 },
        '4_0': { r: 4, c: 0, rs: 3, cs: 1 },
        '3_4': { r: 3, c: 4, rs: 3, cs: 3 },
      },
      borderInfo: [
        { rangeType: 'range', borderType: 'border-outside', color: '#112233', style: 1, range: [{ row: [0, 1], column: [0, 2] }] },
        { rangeType: 'range', borderType: 'border-outside', color: '#224466', style: 8, range: [{ row: [0, 0], column: [4, 6] }] },
        { rangeType: 'range', borderType: 'border-outside', color: '#336699', style: 1, range: [{ row: [4, 6], column: [0, 0] }] },
        { rangeType: 'range', borderType: 'border-outside', color: '#445566', style: 1, range: [{ row: [3, 5], column: [4, 6] }] },
        { rangeType: 'range', borderType: 'border-all', color: '#000000', style: 1, range: [{ row: [9, 11], column: [0, 2] }] },
        { rangeType: 'range', borderType: 'border-none', range: [{ row: [10, 10], column: [1, 1] }] },
      ],
    },
  }]

  const buffer = await sheetsToXlsxBuffer(sheets)
  const workbook = new ExcelJS.Workbook()
  await workbook.xlsx.load(buffer as never)
  const ws = workbook.getWorksheet('MergedBorders')
  assert.ok(ws)

  assert.equal(ws.getCell('A1').border?.top?.style, 'thin')
  assert.equal(ws.getCell('A1').border?.left?.style, 'thin')
  assert.equal(ws.getCell('A1').border?.right, undefined)
  assert.equal(ws.getCell('A1').border?.bottom, undefined)
  assert.equal(ws.getCell('C2').border?.right?.style, 'thin')
  assert.equal(ws.getCell('C2').border?.bottom?.style, 'thin')
  assert.equal(ws.getCell('C2').border?.top, undefined)
  assert.equal((ws.getCell('A1').fill as { fgColor?: { argb?: string } })?.fgColor?.argb, 'FFFFF2CC')
  assert.equal((ws.getCell('C2').fill as { fgColor?: { argb?: string } })?.fgColor?.argb, 'FFFFF2CC')
  assert.equal(ws.getCell('E1').border?.bottom?.style, 'medium')
  assert.equal(ws.getCell('E1').border?.right, undefined)
  assert.equal(ws.getCell('A5').border?.right?.style, 'thin')
  assert.equal(ws.getCell('A5').border?.bottom, undefined)
  assert.equal(ws.getCell('F5').border?.top, undefined)
  assert.equal((ws.getCell('F5').fill as { fgColor?: { argb?: string } })?.fgColor?.argb, 'FFDDEEFF')
  assert.equal(ws.getCell('B11').border?.top, undefined)
  assert.equal(ws.getCell('B10').border?.bottom, undefined)
  assert.equal(ws.getCell('B12').border?.top, undefined)
  assert.equal(ws.getCell('A11').border?.right, undefined)
  assert.equal(ws.getCell('C11').border?.left, undefined)

  // Deterministic large border-all range export correctness (500 x 20 = 10,000 cells).
  const largeBuf = await sheetsToXlsxBuffer([{
    name: 'Borders10k',
    id: 'borders-10k',
    order: 0,
    status: 1,
    row: 500,
    column: 20,
    celldata: [],
    config: {
      borderInfo: [{
        rangeType: 'range',
        borderType: 'border-all',
        color: '#333333',
        style: 1,
        range: [{ row: [0, 499], column: [0, 19] }],
      }],
    },
  }])
  const largeWb = new ExcelJS.Workbook()
  await largeWb.xlsx.load(largeBuf as never)
  const largeWs = largeWb.getWorksheet('Borders10k')
  assert.ok(largeWs)
  for (const ref of ['A1', 'J250', 'T500']) {
    const cell = largeWs.getCell(ref)
    assert.equal(cell.border?.top?.style, 'thin')
    assert.equal(cell.border?.bottom?.style, 'thin')
    assert.equal(cell.border?.left?.style, 'thin')
    assert.equal(cell.border?.right?.style, 'thin')
  }
}

async function assertWorkbookCacheEvictionAndByteAccounting(): Promise<void> {
  clearWorkbookSheetsCache()
  const MIB = 1024 * 1024
  const stat = { size: 4096, modifiedAt: 1700000001000 }
  const smallSheets: Sheet[] = [{
    name: 'TabA',
    id: 'tab_a',
    row: 84,
    column: 60,
    status: 1,
    celldata: [{ r: 0, c: 0, v: { v: 'hello', m: 'hello' } }],
  }]
  const otherSheets: Sheet[] = [{
    name: 'TabB',
    id: 'tab_b',
    row: 84,
    column: 60,
    status: 1,
    celldata: [{ r: 0, c: 0, v: { v: 'world', m: 'world' } }],
  }]

  // 1. Tab-close invalidation via invalidatePreparedFileCache(path) and clear-all (POSIX-safe case).
  setCachedWorkbookSheets('/work/Docs/TabA.xlsx', stat, smallSheets, 'fp-a')
  setCachedWorkbookSheets('/work/Docs/TabB.xlsx', stat, otherSheets, 'fp-b')
  assert.equal(getWorkbookSheetsCacheStats().entries, 2)
  invalidatePreparedFileCache('/work/Docs/TabA.xlsx')
  assert.equal(hasCachedWorkbookSheets('/work/Docs/TabA.xlsx'), false)
  assert.equal(hasCachedWorkbookSheets('/work/Docs/TabB.xlsx'), true)
  invalidatePreparedFileCache()
  assert.deepEqual(getWorkbookSheetsCacheStats(), { entries: 0, estimatedBytes: 0 })

  // 2. Idle TTL eviction (#73).
  setCachedWorkbookSheets('/work/IdleA.xlsx', stat, smallSheets)
  const evictedNone = evictIdleWorkbookSheetsCache(60_000, Date.now() + 1_000)
  assert.equal(evictedNone, 0)
  assert.equal(getWorkbookSheetsCacheStats().entries, 1)
  const evictedOne = evictIdleWorkbookSheetsCache(60_000, Date.now() + 120_000)
  assert.equal(evictedOne, 1)
  assert.deepEqual(getWorkbookSheetsCacheStats(), { entries: 0, estimatedBytes: 0 })

  // 3. Accurate UTF-16 byte accounting for strings, rich text, formulas, dense matrices, and metadata.
  const makeStringHeavySheet = (cellCount: number, charsPerField: number): Sheet => {
    const text = 'x'.repeat(charsPerField)
    return {
      name: 'StringHeavy',
      id: 'sheet_string_heavy',
      row: 200,
      column: 20,
      status: 1,
      celldata: Array.from({ length: cellCount }, (_, i) => ({
        r: Math.floor(i / 10),
        c: i % 10,
        v: {
          v: text,
          m: text,
          ps: { left: null, top: null, width: null, height: null, value: text, isShow: false },
        },
      })),
    }
  }
  const heavyBytes = estimateWorkbookSheetsBytes([makeStringHeavySheet(1000, 2000)])
  assert.ok(heavyBytes >= 11.44 * MIB && heavyBytes <= 1000 * 3 * 2000 * 2 * 1.5)

  const denseText = 'd'.repeat(2000)
  const denseMatrix: Array<Array<Cell | null>> = Array.from({ length: 100 }, () =>
    Array.from({ length: 60 }, () => null),
  )
  for (let i = 0; i < 500; i += 1) denseMatrix[Math.floor(i / 10)][i % 10] = { v: denseText, m: denseText }
  const denseSheet: Sheet = { name: 'Dense', id: 'dense', row: 100, column: 60, status: 1, data: denseMatrix }
  const denseBytes = estimateWorkbookSheetsBytes([denseSheet])
  const bothBytes = estimateWorkbookSheetsBytes([{
    ...denseSheet,
    celldata: Array.from({ length: 500 }, (_, i) => ({ r: Math.floor(i / 10), c: i % 10, v: { v: denseText, m: denseText } })),
  }])
  assert.equal(bothBytes, denseBytes, 'must not double-count celldata when sheet.data is populated')

  // Metadata maps contribute to estimated bytes and enforce the 15 MiB single cap (#15 + #51).
  const baseBytes = estimateWorkbookSheetsBytes([{ name: 'Empty', celldata: [] }])
  assert.ok(estimateWorkbookSheetsBytes([{ name: 'M', celldata: [], config: { merge: { '0_0': { r: 0, c: 0, rs: 2, cs: 2 } } } }]) > baseBytes)
  assert.ok(estimateWorkbookSheetsBytes([{ name: 'CF', celldata: [], luckysheet_conditionformat_save: [{ type: 'default' }] }]) > baseBytes)
  assert.ok(estimateWorkbookSheetsBytes([{ name: 'F', celldata: [], filter: { '0': {} } }]) > baseBytes)
  assert.ok(estimateWorkbookSheetsBytes([{ name: 'C', celldata: [], calcChain: [{ r: 0, c: 0, id: 's1' }] }]) > baseBytes)
  const hugeDvMap: Record<string, { type: string; value1: string }> = {}
  for (let i = 0; i < 50_000; i += 1) hugeDvMap[`${i}_0`] = { type: 'dropdown', value1: 'Yes,No' }
  assert.ok(estimateWorkbookSheetsBytes([{ name: 'HugeDV', celldata: [], dataVerification: hugeDvMap }]) > 15 * MIB)

  // Oversized put must evict any stale cached entry for the same path.
  setCachedWorkbookSheets('/work/huge.xlsx', stat, smallSheets)
  assert.equal(hasCachedWorkbookSheets('/work/huge.xlsx'), true)
  setCachedWorkbookSheets('/work/huge.xlsx', stat, [makeStringHeavySheet(1400, 2000)])
  assert.equal(hasCachedWorkbookSheets('/work/huge.xlsx'), false)
  assert.deepEqual(getWorkbookSheetsCacheStats(), { entries: 0, estimatedBytes: 0 })

  // 30 MiB total cap evicts oldest ~11.75 MiB entry.
  setCachedWorkbookSheets('/work/heavy1.xlsx', stat, [makeStringHeavySheet(1000, 2000)])
  setCachedWorkbookSheets('/work/heavy2.xlsx', stat, [makeStringHeavySheet(1000, 2000)])
  setCachedWorkbookSheets('/work/heavy3.xlsx', stat, [makeStringHeavySheet(1000, 2000)])
  assert.equal(getWorkbookSheetsCacheStats().entries, 2)
  assert.equal(hasCachedWorkbookSheets('/work/heavy1.xlsx'), false)
  assert.equal(hasCachedWorkbookSheets('/work/heavy2.xlsx'), true)
  assert.equal(hasCachedWorkbookSheets('/work/heavy3.xlsx'), true)
  clearWorkbookSheetsCache()
}

function assertAgentExcelMergedCellsAndBatchRollback(): void {
  const sheet1Data: any[][] = [
    [{ v: 'Header', m: 'Header' }, null],
    [null, null],
    [null, { v: 42, m: '42' }, { v: 10, m: '10', f: '=SUM(A1:A1)' }],
  ]
  const sheet2Data: any[][] = [[{ v: 'EmptyMerge', m: 'EmptyMerge' }]]
  const sheet3Data: any[][] = [[{ v: 'NoConfig', m: 'NoConfig' }]]
  const sheets = [
    { id: 'm1', name: 'MergedSheet', status: 1, data: sheet1Data, config: { merge: { '0_0': { r: 0, c: 0, rs: 2, cs: 2 } } } },
    { id: 'm2', name: 'EmptyMergeSheet', status: 0, data: sheet2Data, config: { merge: {} } },
    { id: 'm3', name: 'NoConfigSheet', status: 0, data: sheet3Data },
  ]
  const clearCellCalls: Array<{ r: number; c: number; id?: string }> = []
  const mutationLog: string[] = []
  let shouldThrowAtD3 = false
  const getSheetData = (id?: string) => (id === 'm2' ? sheet2Data : id === 'm3' ? sheet3Data : sheet1Data)

  const fallbackWorkbook = {
    getAllSheets: () => sheets,
    getSheet: () => sheets[0],
    getCellValue: (r: number, c: number, opts?: { id?: string; type?: string }) => {
      const cell = getSheetData(opts?.id)[r]?.[c]
      if (!cell) return null
      if (opts?.type === 'f') return cell.f ?? null
      if (opts?.type === 'm') return cell.m ?? cell.v ?? null
      return cell.v ?? null
    },
    setCellValue: (r: number, c: number, v: unknown, opts?: { id?: string }) => {
      if (shouldThrowAtD3 && r === 2 && c === 3) throw new Error('Simulated write failure at D3')
      mutationLog.push(`set:${r},${c}=${String(v)}`)
      const target = getSheetData(opts?.id)
      while (target.length <= r) target.push([])
      target[r][c] = typeof v === 'string' && v.startsWith('=') ? { f: v, v: 10, m: '10' } : { v, m: String(v) }
    },
    clearCell: (r: number, c: number, opts?: { id?: string }) => {
      clearCellCalls.push({ r, c, id: opts?.id })
      mutationLog.push(`clear:${r},${c}`)
      const target = getSheetData(opts?.id)
      if (target[r]) target[r][c] = null
    },
    calculateFormula: () => {},
  } as unknown as WorkbookInstance

  // Covered cells inside A1:B2 must fail with MERGED_CELL_COVERED naming anchor A1.
  const coveredB2 = setExcelCellValue(fallbackWorkbook, { action: 'setCellValue', ref: 'B2', value: 'BAD' }) as {
    success: boolean; changed?: boolean; error?: string; anchorRef?: string
  }
  assert.equal(coveredB2.success, false)
  assert.equal(coveredB2.changed, false)
  assert.match(coveredB2.error ?? '', /MERGED_CELL_COVERED/)
  assert.equal(coveredB2.anchorRef, 'MergedSheet!A1')
  assert.equal(sheet1Data[1][1], null)

  // Batch with covered cell fails atomically before mutating A3.
  const coveredBatch = setExcelCellsBatch(fallbackWorkbook, {
    action: 'setCells',
    cells: [{ ref: 'A3', value: 'NOPE' }, { ref: 'B1', value: 'BAD' }],
  }) as { success: boolean; failedIndex?: number; error?: string }
  assert.equal(coveredBatch.success, false)
  assert.equal(coveredBatch.failedIndex, 1)
  assert.match(coveredBatch.error ?? '', /MERGED_CELL_COVERED/)
  assert.equal(sheet1Data[2][0], null)

  // Anchor write and sheets with empty/absent merge config succeed.
  assert.equal(setExcelCellValue(fallbackWorkbook, { action: 'setCellValue', ref: 'A1', value: 'Updated Anchor' }).success, true)
  assert.equal(sheet1Data[0][0].v, 'Updated Anchor')
  assert.equal(setExcelCellValue(fallbackWorkbook, { action: 'setCellValue', ref: 'EmptyMergeSheet!B2', value: 'OK1' }).success, true)
  assert.equal(setExcelCellValue(fallbackWorkbook, { action: 'setCellValue', ref: 'NoConfigSheet!B2', value: 'OK2' }).success, true)

  // Mid-batch throw rolls back previously written cells in reverse order (restoring formula, value, and empty via clearCell).
  clearCellCalls.length = 0
  mutationLog.length = 0
  shouldThrowAtD3 = true
  const failedBatch = setExcelCellsBatch(fallbackWorkbook, {
    action: 'setCells',
    cells: [
      { ref: 'A3', value: 'PARTIAL_A3' },
      { ref: 'B3', value: 999 },
      { ref: 'C3', value: '100', allowOverwriteFormula: true },
      { ref: 'D3', value: 'TRIGGER_THROW' },
    ],
  }) as { success: boolean; changed?: boolean; failedIndex?: number; error?: string }
  shouldThrowAtD3 = false
  assert.equal(failedBatch.success, false)
  assert.equal(failedBatch.changed, false)
  assert.equal(failedBatch.failedIndex, 3)
  assert.match(failedBatch.error ?? '', /Simulated write failure at D3/)
  assert.equal(sheet1Data[2][0], null)
  assert.equal(sheet1Data[2][1].v, 42)
  assert.equal(sheet1Data[2][2].f, '=SUM(A1:A1)')
  assert.deepEqual(clearCellCalls, [{ r: 2, c: 0, id: 'm1' }])
  assert.deepEqual(mutationLog, [
    'set:2,0=PARTIAL_A3',
    'set:2,1=999',
    'set:2,2=100',
    'set:2,2==SUM(A1:A1)',
    'set:2,1=42',
    'clear:2,0',
  ])
}

async function assertDateValidationOperatorsAndErrorMessages(): Promise<void> {
  const previousTimeZone = process.env.TZ
  try {
    // Exercise non-UTC timezone to verify UTC calendar date normalization never shifts by a day.
    process.env.TZ = 'America/Los_Angeles'

    const workbook = new ExcelJS.Workbook()
    const ws = workbook.addWorksheet('DateValidation')
    const dvApi = (ws as unknown as {
      dataValidations: { add(address: string, validation: unknown): void }
    }).dataValidations

    const bound1 = new Date(Date.UTC(2025, 5, 1)) // 2025-06-01
    const bound2 = new Date(Date.UTC(2025, 5, 30)) // 2025-06-30

    dvApi.add('A1', {
      type: 'date',
      operator: 'lessThan',
      allowBlank: true,
      formulae: [bound1],
      showErrorMessage: true,
      errorStyle: 'stop',
      errorTitle: 'Date Too Late',
      error: 'Must be earlier than 2025-06-01',
      showInputMessage: true,
      promptTitle: 'Deadline',
      prompt: 'Enter a date before June 1',
    })
    dvApi.add('A2', {
      type: 'date',
      operator: 'lessThanOrEqual',
      allowBlank: true,
      formulae: [bound1],
      showErrorMessage: true,
      errorTitle: 'Cutoff',
      error: 'Must be on or before 2025-06-01',
    })
    dvApi.add('A3', {
      type: 'date',
      operator: 'greaterThan',
      allowBlank: true,
      formulae: [bound1],
      showErrorMessage: true,
      errorTitle: 'Date Too Early',
      error: 'Must be later than 2025-06-01',
    })
    dvApi.add('A4', {
      type: 'date',
      operator: 'greaterThanOrEqual',
      allowBlank: true,
      formulae: [bound1],
      showErrorMessage: true,
      errorTitle: 'Start Date',
      error: 'Must be on or after 2025-06-01',
    })
    dvApi.add('A5', {
      type: 'date',
      operator: 'between',
      allowBlank: true,
      formulae: [bound1, bound2],
    })
    dvApi.add('A6', {
      type: 'date',
      operator: 'notBetween',
      allowBlank: true,
      formulae: [bound1, bound2],
    })
    dvApi.add('A7', {
      type: 'date',
      operator: 'equal',
      allowBlank: true,
      formulae: [bound1],
    })
    dvApi.add('A8', {
      type: 'date',
      operator: 'notEqual',
      allowBlank: true,
      formulae: [bound1],
    })
    dvApi.add('B1', {
      type: 'date',
      operator: 'lessThan',
      allowBlank: true,
      formulae: [bound1],
      showErrorMessage: true,
      errorTitle: 'Error B1',
      error: 'Message B1',
    })
    dvApi.add('B2', {
      type: 'date',
      operator: 'lessThan',
      allowBlank: true,
      formulae: [bound1],
      showErrorMessage: true,
      errorTitle: 'Error B2',
      error: 'Message B2',
    })
    dvApi.add('C1', {
      type: 'whole',
      operator: 'lessThan',
      allowBlank: true,
      formulae: [10],
    })
    dvApi.add('C2', {
      type: 'textLength',
      operator: 'greaterThanOrEqual',
      allowBlank: true,
      formulae: [3],
    })

    const sourceBuffer = Uint8Array.from(new Uint8Array(await workbook.xlsx.writeBuffer())).buffer
    const [imported] = await xlsxBufferToSheets(sourceBuffer)
    const dv = imported.dataVerification as Record<string, Record<string, unknown>> | undefined
    assert.ok(dv)

    assert.equal(dv['0_0']?.type, 'date')
    assert.equal(dv['0_0']?.type2, 'earlierThan')
    assert.equal(dv['0_0']?.value1, '2025-06-01')
    assert.equal(dv['0_0']?.errorTitle, 'Date Too Late')
    assert.equal(dv['0_0']?.error, 'Must be earlier than 2025-06-01')
    assert.equal(dv['0_0']?.errorStyle, 'stop')
    assert.equal(dv['0_0']?.promptTitle, 'Deadline')
    assert.equal(dv['0_0']?.hintText, 'Enter a date before June 1')

    assert.equal(dv['1_0']?.type2, 'noLaterThan')
    assert.equal(dv['1_0']?.value1, '2025-06-01')
    assert.equal(dv['2_0']?.type2, 'laterThan')
    assert.equal(dv['2_0']?.value1, '2025-06-01')
    assert.equal(dv['3_0']?.type2, 'noEarlierThan')
    assert.equal(dv['3_0']?.value1, '2025-06-01')

    assert.equal(dv['4_0']?.type2, 'between')
    assert.equal(dv['4_0']?.value1, '2025-06-01')
    assert.equal(dv['4_0']?.value2, '2025-06-30')
    assert.equal(dv['5_0']?.type2, 'notBetween')
    assert.equal(dv['6_0']?.type2, 'equal')
    assert.equal(dv['7_0']?.type2, 'notEqualTo')

    assert.equal(dv['0_2']?.type, 'number_integer')
    assert.equal(dv['0_2']?.type2, 'lessThan')
    assert.equal(dv['1_2']?.type, 'text_length')
    assert.equal(dv['1_2']?.type2, 'greaterOrEqualTo')

    const ctx = { lang: 'en' } as unknown as Context
    assert.equal(validateCellData(ctx, dv['0_0'], '2025-05-31'), true)
    assert.equal(validateCellData(ctx, dv['0_0'], '2025-06-01'), false)
    assert.equal(validateCellData(ctx, dv['0_0'], '2025-06-15'), false)
    assert.equal(validateCellData(ctx, dv['1_0'], '2025-06-01'), true)
    assert.equal(validateCellData(ctx, dv['1_0'], '2025-06-02'), false)
    assert.equal(validateCellData(ctx, dv['2_0'], '2025-06-02'), true)
    assert.equal(validateCellData(ctx, dv['2_0'], '2025-06-01'), false)
    assert.equal(validateCellData(ctx, dv['3_0'], '2025-06-01'), true)
    assert.equal(validateCellData(ctx, dv['3_0'], '2025-05-31'), false)
    assert.equal(validateCellData(ctx, dv['4_0'], '2025-06-15'), true)
    assert.equal(validateCellData(ctx, dv['4_0'], '2025-07-01'), false)

    const exportedBuffer = await sheetsToXlsxBuffer([imported])
    const reloaded = new ExcelJS.Workbook()
    await reloaded.xlsx.load(exportedBuffer as never)
    const reloadedWs = reloaded.getWorksheet('DateValidation')
    assert.ok(reloadedWs)
    const model = (reloadedWs as unknown as {
      dataValidations: {
        model: Record<string, {
          type: string
          operator?: string
          formulae: unknown[]
          errorTitle?: string
          error?: string
          errorStyle?: string
          promptTitle?: string
          prompt?: string
        }>
      }
    }).dataValidations.model

    assert.equal(model.A1?.type, 'date')
    assert.equal(model.A1?.operator, 'lessThan')
    assert.equal(model.A1?.errorTitle, 'Date Too Late')
    assert.equal(model.A1?.error, 'Must be earlier than 2025-06-01')
    assert.equal(model.A1?.errorStyle, 'stop')
    assert.equal(model.A1?.promptTitle, 'Deadline')
    assert.equal(model.A1?.prompt, 'Enter a date before June 1')
    assert.ok(model.A1?.formulae[0] instanceof Date)
    assert.equal((model.A1?.formulae[0] as Date).toISOString().slice(0, 10), '2025-06-01')

    assert.equal(model.A2?.operator, 'lessThanOrEqual')
    assert.equal(model.A2?.errorTitle, 'Cutoff')
    assert.equal(model.A2?.error, 'Must be on or before 2025-06-01')
    assert.equal(model.A3?.operator, 'greaterThan')
    assert.equal(model.A3?.errorTitle, 'Date Too Early')
    assert.equal(model.A3?.error, 'Must be later than 2025-06-01')
    assert.equal(model.A4?.operator, 'greaterThanOrEqual')
    assert.equal(model.A4?.errorTitle, 'Start Date')
    assert.equal(model.A4?.error, 'Must be on or after 2025-06-01')
    assert.equal(model.A5?.operator, 'between')
    assert.equal(model.A6?.operator, 'notBetween')
    assert.equal(model.A7?.operator, 'equal')
    assert.equal(model.A8?.operator, 'notEqual')

    assert.equal(model.B1?.errorTitle, 'Error B1')
    assert.equal(model.B1?.error, 'Message B1')
    assert.equal(model.B2?.errorTitle, 'Error B2')
    assert.equal(model.B2?.error, 'Message B2')

    const directDv = collectFortuneDataVerification({
      rowCount: 10,
      columnCount: 5,
      dataValidations: {
        model: {
          A1: { type: 'date', operator: 'lessThan', formulae: [45672] },
          A2: { type: 'date', operator: 'greaterThanOrEqual', formulae: ['45672'] },
          A3: { type: 'date', operator: 'greaterThan', formulae: ['=TODAY()'] },
          A4: { type: 'date', operator: 'lessThanOrEqual', formulae: ['TODAY()'] },
        },
      },
    } as unknown as ExcelJS.Worksheet) as Record<string, Record<string, unknown>> | undefined
    assert.ok(directDv)
    assert.equal(directDv['0_0']?.type2, 'earlierThan')
    assert.equal(directDv['0_0']?.value1, '2025-01-15')
    assert.equal(directDv['1_0']?.type2, 'noEarlierThan')
    assert.equal(directDv['1_0']?.value1, '2025-01-15')
    assert.equal(directDv['2_0']?.type2, 'laterThan')
    assert.equal(directDv['2_0']?.value1, '=TODAY()')
    assert.equal(directDv['3_0']?.type2, 'noLaterThan')
    assert.equal(directDv['3_0']?.value1, 'TODAY()')
  } finally {
    if (previousTimeZone === undefined) delete process.env.TZ
    else process.env.TZ = previousTimeZone
  }
}

async function assertWorksheetMetadataRoundtrip(): Promise<void> {
  const sourceSheets: Sheet[] = [
    {
      name: 'ThirdByOrder',
      id: 's_third',
      order: 2,
      status: 0,
      color: '#FF3366',
      showGridLines: 0,
      frozen: { type: 'both', range: { row_focus: 1, column_focus: 0 } },
      celldata: [{ r: 0, c: 0, v: { v: 'third', m: 'third' } }],
    },
    {
      name: 'FirstByOrder',
      id: 's_first',
      order: 0,
      status: 0,
      color: 'not-a-color',
      celldata: [{ r: 0, c: 0, v: { v: 'first', m: 'first' } }],
    },
    {
      name: 'SecondActive',
      id: 's_second',
      order: 1,
      status: 1,
      color: 'rgb(16, 128, 255)',
      showGridLines: false,
      celldata: [{ r: 0, c: 0, v: { v: 'second', m: 'second' } }],
    },
  ]

  const exportedBuf = await sheetsToXlsxBuffer(sourceSheets)
  assert.deepEqual(sourceSheets.map((s) => s.name), ['ThirdByOrder', 'FirstByOrder', 'SecondActive'])

  const inspectedWb = new ExcelJS.Workbook()
  await inspectedWb.xlsx.load(exportedBuf as never)
  assert.deepEqual(inspectedWb.worksheets.map((ws) => ws.name), ['FirstByOrder', 'SecondActive', 'ThirdByOrder'])
  assert.equal(inspectedWb.views?.[0]?.activeTab, 1)
  assert.equal(inspectedWb.getWorksheet('FirstByOrder')?.properties?.tabColor, undefined)
  assert.equal(inspectedWb.getWorksheet('SecondActive')?.properties?.tabColor?.argb, 'FF1080FF')
  assert.equal(inspectedWb.getWorksheet('ThirdByOrder')?.properties?.tabColor?.argb, 'FFFF3366')
  assert.notEqual(inspectedWb.getWorksheet('FirstByOrder')?.views?.[0]?.showGridLines, false)
  assert.equal(inspectedWb.getWorksheet('SecondActive')?.views?.[0]?.showGridLines, false)
  const thirdView = inspectedWb.getWorksheet('ThirdByOrder')?.views?.[0]
  assert.equal(thirdView?.showGridLines, false)
  assert.equal(thirdView?.state, 'frozen')
  assert.equal((thirdView as ExcelJS.WorksheetViewFrozen).xSplit, 1)
  assert.equal((thirdView as ExcelJS.WorksheetViewFrozen).ySplit, 2)

  const reopened = await xlsxBufferToSheets(exportedBuf)
  assert.deepEqual(reopened.map((s) => s.name), ['FirstByOrder', 'SecondActive', 'ThirdByOrder'])
  assert.deepEqual(reopened.map((s) => s.order), [0, 1, 2])
  assert.deepEqual(reopened.map((s) => s.status), [0, 1, 0])
  assert.equal(reopened[0].color, undefined)
  assert.equal(reopened[1].color, '#1080FF')
  assert.equal(reopened[2].color, '#FF3366')
  assert.equal(reopened[0].showGridLines, undefined)
  assert.equal(reopened[1].showGridLines, 0)
  assert.equal(reopened[2].showGridLines, 0)
  assert.deepEqual(reopened[2].frozen, { type: 'both', range: { row_focus: 1, column_focus: 0 } })

  const hiddenFirstWb = new ExcelJS.Workbook()
  const hiddenWs = hiddenFirstWb.addWorksheet('HiddenFirst')
  hiddenWs.state = 'hidden'
  hiddenWs.getCell('A1').value = 'secret'
  const visibleWs = hiddenFirstWb.addWorksheet('VisibleSecond', {
    properties: { tabColor: { theme: 4 } },
    views: [{ showGridLines: false }],
  })
  visibleWs.getCell('A1').value = 'shown'
  hiddenFirstWb.views = [{
    x: 0,
    y: 0,
    width: 12000,
    height: 24000,
    firstSheet: 0,
    activeTab: 0,
    visibility: 'visible',
  }]
  const hiddenFirstBuf = asArrayBuffer(await hiddenFirstWb.xlsx.writeBuffer() as ArrayBuffer | Uint8Array)
  const hiddenFirstSheets = await xlsxBufferToSheets(hiddenFirstBuf)
  assert.deepEqual(hiddenFirstSheets.map((s) => s.hide), [1, 0])
  assert.deepEqual(hiddenFirstSheets.map((s) => s.status), [0, 1])
  assert.equal(hiddenFirstSheets[1].color, '#4F81BD')
  assert.equal(hiddenFirstSheets[1].showGridLines, 0)

  const exportedHiddenActiveBuf = await sheetsToXlsxBuffer([
    { name: 'Hidden', id: 'h1', order: 0, hide: 1, status: 1, celldata: [] },
    { name: 'Visible', id: 'v1', order: 1, hide: 0, status: 0, celldata: [] },
  ])
  const reloadedHiddenActive = new ExcelJS.Workbook()
  await reloadedHiddenActive.xlsx.load(exportedHiddenActiveBuf as never)
  assert.equal(reloadedHiddenActive.views?.[0]?.activeTab, 1)

  const allHiddenBuf = await sheetsToXlsxBuffer([
    { name: 'H1', id: 'all_h1', order: 0, hide: 1, status: 0, celldata: [] },
    { name: 'H2', id: 'all_h2', order: 1, hide: 1, status: 0, celldata: [] },
  ])
  const allHiddenSheets = await xlsxBufferToSheets(allHiddenBuf)
  assert.deepEqual(allHiddenSheets.map((s) => s.hide), [1, 1])
  assert.deepEqual(allHiddenSheets.map((s) => s.status), [1, 0])

  const base = [{ ...reopened[0] }]
  const colored = [{ ...reopened[0], color: '#22AA44' }]
  const gridHidden = [{ ...reopened[0], showGridLines: 0 }]
  assert.equal(excelSheetsShareContentReferences(base, colored), false)
  assert.notEqual(fingerprintExcelSheets(base), fingerprintExcelSheets(colored))
  assert.equal(excelSheetsShareContentReferences(base, gridHidden), false)
  assert.notEqual(fingerprintExcelSheets(base), fingerprintExcelSheets(gridHidden))
}

async function assertAutoFilterHardeningAndUnsupportedFilters(): Promise<void> {
  // Verify XML control-char stripping, attribute escaping, filter-only hidden rows export,
  // and graceful skipping of unsupported <customFilters>/<dynamicFilter>/<colorFilter>.
  const sourceSheets: Sheet[] = [{
    name: 'Staff',
    id: 'staff-sheet',
    order: 0,
    status: 1,
    row: 20,
    column: 8,
    filter_select: { row: [0, 5], column: [0, 2] },
    filter: {
      '1': {
        caljs: {},
        rowhidden: { '2': 0, '4': 0 },
        optionstate: true,
        str: 0,
        edr: 5,
        cindex: 1,
        stc: 0,
        edc: 2,
      },
      '2': {
        caljs: {},
        rowhidden: { '3': 0 },
        optionstate: true,
        str: 0,
        edr: 5,
        cindex: 2,
        stc: 0,
        edc: 2,
      },
    },
    celldata: [
      { r: 0, c: 0, v: { v: 'Name', m: 'Name' } },
      { r: 0, c: 1, v: { v: 'Department', m: 'Department' } },
      { r: 0, c: 2, v: { v: 'Team', m: 'Team' } },
      { r: 1, c: 0, v: { v: 'Alice', m: 'Alice' } },
      { r: 1, c: 1, v: { v: 'Eng', m: 'Eng' } },
      { r: 1, c: 2, v: { v: 'R&D <"Core"> & \'Ops\'\u0007', m: 'R&D <"Core"> & \'Ops\'\u0007' } },
      { r: 2, c: 0, v: { v: 'Bob', m: 'Bob' } },
      { r: 2, c: 1, v: { v: 'Sales', m: 'Sales' } },
      { r: 2, c: 2, v: { v: 'EMEA', m: 'EMEA' } },
      { r: 3, c: 0, v: { v: 'Carol', m: 'Carol' } },
      { r: 3, c: 1, v: { v: 'Eng', m: 'Eng' } },
      { r: 3, c: 2, v: { v: 'Legacy', m: 'Legacy' } },
      { r: 4, c: 0, v: { v: 'Dave', m: 'Dave' } },
      { r: 4, c: 1, v: { v: 'HR', m: 'HR' } },
      { r: 4, c: 2, v: { v: 'People', m: 'People' } },
      { r: 5, c: 0, v: { v: 'Eve', m: 'Eve' } },
      { r: 5, c: 1, v: { v: 'Eng', m: 'Eng' } },
    ],
  }]

  const exportedBuffer = await sheetsToXlsxBuffer(sourceSheets)
  const zip = await JSZip.loadAsync(exportedBuffer)
  const sheetXml = await zip.file('xl/worksheets/sheet1.xml')?.async('string')
  assert.ok(sheetXml)
  assert.ok(sheetXml.includes('<autoFilter ref="A1:C6">'))
  assert.ok(sheetXml.includes('<filterColumn colId="1"><filters><filter val="Eng"/></filters></filterColumn>'))
  assert.ok(sheetXml.includes('val="R&amp;D &lt;&quot;Core&quot;&gt; &amp; &apos;Ops&apos;"'))
  assert.equal(sheetXml.includes('\u0007'), false, 'illegal XML 1.0 control chars must be stripped')

  // Even without config.rowhidden on sourceSheet, exportSheetLayout must mark filtered rows hidden.
  const reloadedWb = new ExcelJS.Workbook()
  await reloadedWb.xlsx.load(exportedBuffer as never)
  const reloadedWs = reloadedWb.getWorksheet('Staff')!
  assert.equal(reloadedWs.getRow(2).hidden, false)
  assert.equal(reloadedWs.getRow(3).hidden, true)
  assert.equal(reloadedWs.getRow(4).hidden, true)
  assert.equal(reloadedWs.getRow(5).hidden, true)
  assert.equal(reloadedWs.getRow(6).hidden, false)

  // Unsupported custom/dynamic/color filter XML elements must be skipped without fabricating bogus entries.
  const mixedXml = sheetXml.replace(
    '</autoFilter>',
    '<filterColumn colId="0">'
      + '<customFilters><customFilter operator="greaterThan" val="A"/></customFilters>'
      + '<dynamicFilter type="aboveAverage"/>'
      + '<colorFilter dxfId="0"/>'
      + '</filterColumn></autoFilter>',
  )
  zip.file('xl/worksheets/sheet1.xml', mixedXml)
  const mixedBuffer = await zip.generateAsync({ type: 'arraybuffer', compression: 'DEFLATE' })
  const [reopenedMixed] = await xlsxBufferToSheets(mixedBuffer)
  assert.deepEqual(reopenedMixed.filter_select, { row: [0, 5], column: [0, 2] })
  assert.equal(reopenedMixed.filter?.['0'], undefined)
  assert.equal(reopenedMixed.filter?.['1']?.optionstate, true)
  assert.deepEqual(reopenedMixed.filter?.['1']?.rowhidden, { '2': 0, '4': 0 })
}

async function assertDateFormulaSerialsEdateAndXlsxRoundtrip(): Promise<void> {
  const ctx = defaultContext(null as never)
  ctx.currentSheetId = 'date-sheet'
  const grid: Array<Array<Cell | null>> = Array.from({ length: 6 }, () => Array.from({ length: 6 }, () => null))
  ctx.luckysheetfile = [{
    id: 'date-sheet',
    name: 'Dates',
    data: grid,
  }]

  const evalOnly = (formula: string) =>
    execfunction(ctx, formula, undefined as unknown as number, undefined as unknown as number)

  const evalToCell = (formula: string, r: number, c: number): Cell => {
    const [, value, normalizedFormula] = execfunction(ctx, formula, r, c, 'date-sheet')
    setCellValue(ctx, r, c, grid, { v: value, f: normalizedFormula })
    const cell = grid[r][c]
    assert.ok(cell, `expected cell at (${r},${c}) after evaluating ${formula}`)
    return cell
  }

  const a1 = evalToCell('=DATE(2025,1,15)', 0, 0)
  assert.equal(a1.v, 45672)
  assert.deepEqual(a1.ct, { fa: 'yyyy-mm-dd', t: 'd' })
  assert.equal(a1.m, '2025-01-15')

  assert.equal(evalOnly('=DATE(2025,1,15)+1')[1], 45673)
  const a2 = evalToCell('=DATE(2025,1,15)+7', 1, 0)
  assert.equal(a2.v, 45679)

  const c1 = evalToCell('=EDATE("2020-01-31", 1)', 0, 2)
  assert.equal(c1.v, 43890)
  assert.deepEqual(c1.ct, { fa: 'yyyy-mm-dd', t: 'd' })
  assert.equal(c1.m, '2020-02-29')
  assert.equal(evalOnly('=EDATE("2021-01-31", 1)')[1], 44255)
  assert.equal(evalOnly('=EDATE("2020-03-31", -1)')[1], 43890)

  const b1 = evalToCell('=EDATE(A1, 1)', 0, 1)
  assert.equal(b1.v, 45703)
  assert.equal(b1.m, '2025-02-15')

  const d1 = evalToCell('=B1-A1', 0, 3)
  assert.equal(d1.v, 31)
  assert.equal(d1.ct?.t, 'n')
  assert.equal(d1.m, '31')

  grid[2][0] = { ct: { fa: 'yyyy/mm/dd', t: 'd' } }
  const a3 = evalToCell('=DATE(2025,1,15)', 2, 0)
  assert.equal(a3.v, 45672)
  assert.deepEqual(a3.ct, { fa: 'yyyy/mm/dd', t: 'd' })
  assert.equal(a3.m, '2025/01/15')

  assert.equal(evalOnly('=DATE(1900,1,1)')[1], 1)
  assert.equal(evalOnly('=DATE(1900,2,28)')[1], 59)
  assert.equal(evalOnly('=DATE(1900,3,1)')[1], 61)

  const previousTz = process.env.TZ
  try {
    for (const tz of ['America/Los_Angeles', 'Asia/Shanghai']) {
      process.env.TZ = tz
      const wb = new ExcelJS.Workbook()
      const ws = wb.addWorksheet('Report')
      const jan15 = new Date(Date.UTC(2025, 0, 15))
      const feb15 = new Date(Date.UTC(2025, 1, 15))
      ws.getCell('A1').value = jan15
      ws.getCell('A1').numFmt = 'yyyy-mm-dd'
      ws.getCell('B1').value = feb15
      ws.getCell('B1').numFmt = 'yyyy/mm/dd'
      ws.getCell('C1').value = jan15
      ws.getCell('C1').numFmt = 'm/d/yyyy'
      ws.getCell('D1').value = { formula: 'B1-A1', result: 31 }
      ws.getCell('E1').value = { formula: 'DATE(2025,1,15)+7', result: new Date(Date.UTC(2025, 0, 22)) }
      ws.getCell('E1').numFmt = 'yyyy-mm-dd'

      const buf = Uint8Array.from(new Uint8Array(await wb.xlsx.writeBuffer())).buffer
      const imported = await xlsxBufferToSheets(buf)
      const find = (r: number, c: number) => imported[0].celldata?.find((cell) => cell.r === r && cell.c === c)?.v

      const impA1 = find(0, 0)
      assert.equal(impA1?.v, 45672, `expected serial 45672 in ${tz}`)
      assert.equal(impA1?.m, '2025-01-15', `expected yyyy-mm-dd display text in ${tz}`)
      assert.deepEqual(impA1?.ct, { fa: 'yyyy-mm-dd', t: 'd' })

      const impB1 = find(0, 1)
      assert.equal(impB1?.v, 45703)
      assert.equal(impB1?.m, '2025/02/15')
      assert.deepEqual(impB1?.ct, { fa: 'yyyy/mm/dd', t: 'd' })

      const impC1 = find(0, 2)
      assert.equal(impC1?.v, 45672)
      assert.equal(impC1?.m, '1/15/2025')
      assert.deepEqual(impC1?.ct, { fa: 'm/d/yyyy', t: 'd' })

      const impD1 = find(0, 3)
      assert.equal(impD1?.v, 31)
      assert.equal(impD1?.f, '=B1-A1')

      const impE1 = find(0, 4)
      assert.equal(impE1?.v, 45679)
      assert.equal(impE1?.m, '2025-01-22')
      assert.equal(impE1?.f, '=DATE(2025,1,15)+7')

      const exportedBuf = await sheetsToXlsxBuffer(imported)
      const reopenedWb = new ExcelJS.Workbook()
      await reopenedWb.xlsx.load(exportedBuf)
      const reopenedWs = reopenedWb.getWorksheet('Report')
      assert.ok(reopenedWs)
      assert.deepEqual(reopenedWs.getCell('A1').value, jan15)
      assert.equal(reopenedWs.getCell('A1').numFmt, 'yyyy-mm-dd')
      assert.deepEqual(reopenedWs.getCell('B1').value, feb15)
      assert.equal(reopenedWs.getCell('B1').numFmt, 'yyyy/mm/dd')
      assert.deepEqual(reopenedWs.getCell('D1').value, { formula: 'B1-A1', result: 31 })
      assert.deepEqual(reopenedWs.getCell('E1').value, {
        formula: 'DATE(2025,1,15)+7',
        result: new Date(Date.UTC(2025, 0, 22)),
      })
    }
  } finally {
    if (previousTz === undefined) delete process.env.TZ
    else process.env.TZ = previousTz
  }
}

async function assertConditionalFormatColorScaleRulesAndStylesRoundtrip(): Promise<void> {
  // 1. 2-color and 3-color scale min/max rendering orientation via Fortune Sheet getComputeMap() + custom cfvo round-trip.
  const csWb = new ExcelJS.Workbook()
  const csWs = csWb.addWorksheet('ColorScale')
  csWs.getCell('A1').value = 10
  csWs.getCell('A2').value = 55
  csWs.getCell('A3').value = 100
  csWs.getCell('B1').value = 10
  csWs.getCell('B2').value = 50
  csWs.getCell('B3').value = 90
  csWs.addConditionalFormatting({
    ref: 'A1:A3',
    rules: [{
      type: 'colorScale',
      priority: 1,
      cfvo: [{ type: 'num', value: 10 }, { type: 'num', value: 100 }],
      color: [{ argb: 'FFFF0000' }, { argb: 'FF00FF00' }],
    }],
  })
  csWs.addConditionalFormatting({
    ref: 'B1:B3',
    rules: [{
      type: 'colorScale',
      priority: 2,
      cfvo: [{ type: 'min' }, { type: 'percentile', value: 50 }, { type: 'max' }],
      color: [{ argb: 'FFFF0000' }, { argb: 'FFFFFF00' }, { argb: 'FF00FF00' }],
    }],
  })
  const csBuf = (await csWb.xlsx.writeBuffer()) as unknown as ArrayBuffer
  const csSheets = await xlsxBufferToSheets(csBuf)
  const csSheet = csSheets[0]
  const csRules = (csSheet.luckysheet_conditionformat_save ?? []) as Array<{
    type?: string
    format?: string[]
    _xlsxCfvo?: Array<{ type: string; value?: number }>
  }>
  assert.equal(csRules.length, 2)
  assert.deepEqual(csRules[0].format, ['rgb(0,255,0)', 'rgb(255,0,0)'])
  assert.deepEqual(csRules[0]._xlsxCfvo, [{ type: 'num', value: 10 }, { type: 'num', value: 100 }])
  assert.deepEqual(csRules[1].format, ['rgb(0,255,0)', 'rgb(255,255,0)', 'rgb(255,0,0)'])

  // Verify Fortune Sheet's getComputeMap() assigns min=red and max=green.
  const grid: Array<Array<Cell | null>> = Array.from({ length: 5 }, () => Array.from({ length: 5 }, () => null))
  for (const cd of csSheet.celldata ?? []) {
    if (cd.r < 5 && cd.c < 5) grid[cd.r][cd.c] = cd.v ?? null
  }
  const ctx = {
    ...defaultContext(null as never),
    currentSheetId: csSheet.id!,
    luckysheetfile: [{ ...csSheet, data: grid }],
  } as unknown as Context
  const computeMap = getComputeMap(ctx) as Record<string, { cellColor?: string }> | null
  assert.ok(computeMap)
  // 2-color scale on A1:A3: A1=10 (min) -> red, A3=100 (max) -> green.
  assert.equal(computeMap['0_0']?.cellColor, 'rgb(255,0,0)')
  assert.equal(computeMap['2_0']?.cellColor, 'rgb(0,255,0)')
  // 3-color scale on B1:B3: B2=50 (mid) -> yellow, B3=90 (max) -> green.
  assert.equal(computeMap['1_1']?.cellColor, 'rgb(255,255,0)')
  assert.equal(computeMap['2_1']?.cellColor, 'rgb(0,255,0)')

  // Re-export colorScale and confirm OOXML order is [min, ..., max] with custom cfvo preserved.
  const csExported = await sheetsToXlsxBuffer(csSheets)
  const csReopened = new ExcelJS.Workbook()
  await csReopened.xlsx.load(csExported)
  const csReCf = (csReopened.worksheets[0] as unknown as {
    conditionalFormattings?: Array<{
      ref?: string
      rules?: Array<{ type?: string; color?: Array<{ argb?: string }>; cfvo?: Array<{ type?: string; value?: number }> }>
    }>
  }).conditionalFormattings ?? []
  assert.equal(csReCf.length, 2)
  assert.deepEqual(
    csReCf[0].rules?.[0]?.color?.map((c) => c.argb),
    ['FFFF0000', 'FF00FF00'],
  )
  assert.deepEqual(
    csReCf[0].rules?.[0]?.cfvo,
    [{ type: 'num', value: 10 }, { type: 'num', value: 100 }],
  )
  assert.deepEqual(
    csReCf[1].rules?.[0]?.color?.map((c) => c.argb),
    ['FFFF0000', 'FFFFFF00', 'FF00FF00'],
  )

  // 2. Specialized text rules (notContains/notContainsText, beginsWith, endsWith, blanks/errors),
  //    iconSet/icons, timePeriod/occurrenceDate, formula leading '=', dataBar options, and dxf styles.
  const richWb = new ExcelJS.Workbook()
  const richWs = richWb.addWorksheet('RichCF')
  richWs.getCell('A1').value = 'alpha'
  richWs.getCell('B1').value = 'prefix_1'
  richWs.getCell('C1').value = 'item_end'
  richWs.getCell('D1').value = 10
  richWs.getCell('D2').value = 50
  richWs.getCell('D3').value = 90
  richWs.getCell('E1').value = 1
  richWs.getCell('E2').value = 2
  richWs.getCell('E3').value = 3
  richWs.getCell('F1').value = new Date(Date.UTC(2025, 4, 1))
  richWs.getCell('G1').value = ''

  // Direct import unit checks for ExcelJS in-memory rules (including top-level notContains/beginsWith/endsWith).
  const directRules = collectFortuneConditionalFormats({
    conditionalFormattings: [
      {
        ref: 'A1:A5',
        rules: [{
          type: 'notContains',
          text: 'err',
          style: {
            font: { color: { argb: 'FF9C0006' }, bold: true, italic: true, underline: true, strike: true },
            fill: { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFFFC7CE' } },
            border: {
              top: { style: 'thin', color: { argb: 'FF112233' } },
              bottom: { style: 'medium', color: { argb: 'FF445566' } },
            },
          },
        }],
      },
      {
        ref: 'B1:B5',
        rules: [{
          type: 'beginsWith',
          text: 'pre',
          style: { fill: { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFE2EFDA' } } },
        }],
      },
      {
        ref: 'C1:C5',
        rules: [{
          type: 'endsWith',
          text: 'end',
          style: { fill: { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFD9E1F2' } } },
        }],
      },
      {
        ref: 'G1:G5',
        rules: [{
          type: 'containsText',
          operator: 'containsBlanks',
          style: { fill: { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFFFEB9C' } } },
        }],
      },
      {
        ref: 'D1:D3',
        rules: [{
          type: 'dataBar',
          gradient: false,
          showValue: false,
          cfvo: [{ type: 'num', value: 0 }, { type: 'num', value: 100 }],
          color: { argb: 'FF4472C4' },
        }],
      },
      {
        ref: 'E1:E3',
        rules: [{
          type: 'iconSet',
          iconSet: '3Arrows',
          reverse: true,
          showValue: false,
          cfvo: [
            { type: 'percent', value: 0 },
            { type: 'percent', value: 33 },
            { type: 'percent', value: 67 },
          ],
        }],
      },
      {
        ref: 'F1:F5',
        rules: [{
          type: 'timePeriod',
          timePeriod: 'today',
          formulae: ['FLOOR(F1,1)=TODAY()'],
          style: { fill: { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFC6EFCE' } } },
        }],
      },
    ],
  } as unknown as ExcelJS.Worksheet, []) as Array<Record<string, unknown>> | undefined
  assert.equal(directRules?.length, 7)

  // Add Fortune-UI-originated rules: leading '=' formula, empty formula (skipped), UI icons, UI occurrenceDate,
  // and extended iconSet (3Stars) to verify no empty <conditionalFormatting/> is emitted.
  const roundtripSheet: Sheet = {
    name: 'RichCF',
    id: 'rich-cf',
    order: 0,
    status: 1,
    row: 20,
    column: 12,
    celldata: [
      { r: 0, c: 0, v: { v: 'alpha', m: 'alpha' } },
      { r: 0, c: 3, v: { v: 10, m: '10', ct: { fa: 'General', t: 'n' } } },
      { r: 1, c: 3, v: { v: 50, m: '50', ct: { fa: 'General', t: 'n' } } },
      { r: 2, c: 3, v: { v: 90, m: '90', ct: { fa: 'General', t: 'n' } } },
    ],
    luckysheet_conditionformat_save: [
      ...(directRules as NonNullable<Sheet['luckysheet_conditionformat_save']>),
      {
        type: 'default',
        conditionName: 'formula',
        conditionValue: ['=A1>5'],
        cellrange: [{ row: [0, 4], column: [7, 7] }],
        format: { textColor: '#006100', cellColor: '#C6EFCE' },
      },
      {
        type: 'default',
        conditionName: 'formula',
        conditionValue: ['   =   '],
        cellrange: [{ row: [0, 4], column: [8, 8] }],
        format: { textColor: '#9C0006', cellColor: '#FFC7CE' },
      },
      {
        type: 'icons',
        cellrange: [{ row: [0, 2], column: [9, 9] }],
        format: [],
      },
      {
        type: 'icons',
        cellrange: [{ row: [0, 2], column: [10, 10] }],
        format: [],
        _xlsxIconSet: '3Stars',
      } as unknown as NonNullable<Sheet['luckysheet_conditionformat_save']>[number],
      {
        type: 'default',
        conditionName: 'occurrenceDate',
        conditionValue: ['2025-05-01'],
        cellrange: [{ row: [0, 4], column: [11, 11] }],
        format: { textColor: '#1F497D', cellColor: '#D9E1F2' },
      },
    ],
  }

  const exportedRichBuf = await sheetsToXlsxBuffer([roundtripSheet])
  const richXml = await (await JSZip.loadAsync(exportedRichBuf)).file('xl/worksheets/sheet1.xml')!.async('string')
  const stylesXml = await (await JSZip.loadAsync(exportedRichBuf)).file('xl/styles.xml')!.async('string')

  // Verify XML outputs directly:
  assert.ok(richXml.includes('type="notContainsText"'), 'missing notContainsText rule in XML')
  assert.ok(richXml.includes('type="beginsWith"'), 'missing beginsWith rule in XML')
  assert.ok(richXml.includes('type="endsWith"'), 'missing endsWith rule in XML')
  assert.ok(richXml.includes('type="containsBlanks"'), 'missing containsBlanks rule in XML')
  assert.ok(richXml.includes('<dataBar showValue="0">'), 'missing dataBar showValue="0" in XML')
  assert.ok(richXml.includes('gradient="0"'), 'missing dataBar gradient="0" in x14 extLst XML')
  assert.ok(richXml.includes('iconSet="3Arrows"'), 'missing 3Arrows iconSet in XML')
  assert.ok(richXml.includes('iconSet="3Stars"'), 'missing 3Stars extended iconSet in XML')
  assert.ok(!richXml.includes('<conditionalFormatting sqref="K1:K3"/>'), 'extended iconSet must not emit empty <conditionalFormatting/>')
  assert.ok(richXml.includes('type="timePeriod"'), 'missing timePeriod rule in XML')
  assert.ok(richXml.includes('<formula>A1&gt;5</formula>'), 'leading = was not stripped from expression formula')
  assert.ok(!richXml.includes('<formula>=A1&gt;5</formula>'), 'invalid leading = formula written to XML')
  assert.ok(!richXml.includes('sqref="I1:I5"'), 'empty formula rule should have been skipped')
  assert.ok(richXml.includes('FLOOR(L1,1)=DATE(2025,5,1)'), 'occurrenceDate rule was not exported as valid formula')
  // Verify dxf font bold/italic/underline/strike and border written to styles.xml.
  assert.ok(stylesXml.includes('<dxfs'), 'missing dxfs section in styles.xml')
  assert.ok(stylesXml.includes('<b/>') && stylesXml.includes('<i/>') && stylesXml.includes('<strike/>'), 'dxf font styles missing in styles.xml')
  assert.ok(stylesXml.includes('112233') && stylesXml.includes('445566'), 'dxf border colors missing in styles.xml')

  // Full round-trip back through xlsxBufferToSheets and verify preservation.
  const reimportedRich = await xlsxBufferToSheets(exportedRichBuf)
  const reRichRules = (reimportedRich[0].luckysheet_conditionformat_save ?? []) as Array<Record<string, unknown>>

  const reNotContains = reRichRules.find((r) => r._xlsxRuleType === 'notContainsText')
  assert.ok(reNotContains, 'notContainsText lost on re-import')
  assert.deepEqual(reNotContains.conditionValue, ['ISERROR(SEARCH("err",A1))'])
  const reNotContainsFmt = reNotContains.format as {
    textColor: string | null
    cellColor: string | null
    _dxfFont?: { bold?: boolean; italic?: boolean; underline?: boolean | string; strike?: boolean }
    _dxfBorder?: { top?: { style?: string; color?: string }; bottom?: { style?: string; color?: string } }
  }
  assert.equal(reNotContainsFmt.textColor, '#9C0006')
  assert.equal(reNotContainsFmt.cellColor, '#FFC7CE')
  assert.equal(reNotContainsFmt._dxfFont?.bold, true)
  assert.equal(reNotContainsFmt._dxfFont?.italic, true)
  assert.equal(reNotContainsFmt._dxfFont?.strike, true)
  assert.equal(reNotContainsFmt._dxfBorder?.top?.style, 'thin')
  assert.equal(reNotContainsFmt._dxfBorder?.top?.color, '#112233')
  assert.equal(reNotContainsFmt._dxfBorder?.bottom?.style, 'medium')
  assert.equal(reNotContainsFmt._dxfBorder?.bottom?.color, '#445566')

  assert.ok(reRichRules.some((r) => r._xlsxRuleType === 'beginsWith'), 'beginsWith lost on re-import')
  assert.ok(reRichRules.some((r) => r._xlsxRuleType === 'endsWith'), 'endsWith lost on re-import')
  assert.ok(reRichRules.some((r) => r._xlsxOperator === 'containsBlanks'), 'containsBlanks lost on re-import')

  const reDataBar = reRichRules.find((r) => r.type === 'dataBar')
  assert.ok(reDataBar, 'dataBar lost on re-import')
  assert.equal(reDataBar._xlsxGradient, false, 'dataBar gradient=false lost on re-import')
  assert.equal(reDataBar._xlsxShowValue, false, 'dataBar showValue=false lost on re-import')
  assert.deepEqual(reDataBar._xlsxCfvo, [{ type: 'num', value: 0 }, { type: 'num', value: 100 }])

  const reIconSets = reRichRules.filter((r) => r.type === 'icons')
  assert.ok(reIconSets.length >= 2, 'iconSet rules lost on re-import')
  const reReversedIcon = reIconSets.find((r) => r._xlsxReverse === true)
  assert.ok(reReversedIcon, 'reversed iconSet lost on re-import')
  assert.equal(reReversedIcon._xlsxIconSet, '3Arrows')
  assert.equal(reReversedIcon._xlsxShowValue, false)

  const reTimePeriod = reRichRules.find((r) => r._xlsxTimePeriod === 'today')
  assert.ok(reTimePeriod, 'timePeriod rule lost on re-import')

  const reExpr = reRichRules.find((r) => r.conditionName === 'formula' && (r.conditionValue as string[])?.[0] === 'A1>5')
  assert.ok(reExpr, 'stripped expression formula lost on re-import')

  const reOccDate = reRichRules.find(
    (r) => r.conditionName === 'formula' && (r.conditionValue as string[])?.[0] === 'FLOOR(L1,1)=DATE(2025,5,1)',
  )
  assert.ok(reOccDate, 'occurrenceDate rule lost on re-import')
}

async function main() {
  const sourceBuffer = (await buildSourceWorkbook()) as unknown as ArrayBuffer
  await assertImported(sourceBuffer)
  await assertExported()
  await assertStrictFormatAndCellValues()
  await assertSinglePassMemoizationAndCaches()
  await assertEmptyWorksheetAndNullColumns()
  await assertFalsyCachedFormulaResults()
  await assertMailtoAndUnsafeHyperlinks()
  await assertRenderBudgetAndSheetNameApostrophes()
  await assertBoundedValidationAndRangeCoalescing()
  await assertDateValidationOperatorsAndErrorMessages()
  await assertBlankCellCommentsFallback()
  await assertCommentVisibilityRoundtripAndDirtyTracking()
  await assertConditionalFormatDxfAndRulesRoundtrip()
  await assertTop10AverageAndUniqueCfRoundtrip()
  await assertConditionalFormatColorScaleRulesAndStylesRoundtrip()
  await assertMergedCellEdgeBordersAndBorderNone()
  await assertWorkbookCacheEvictionAndByteAccounting()
  assertAgentExcelMergedCellsAndBatchRollback()
  await assertWorksheetMetadataRoundtrip()
  await assertAutoFilterHardeningAndUnsupportedFilters()
  await assertDateFormulaSerialsEdateAndXlsxRoundtrip()
  console.log('Excel features round-trip passed')
}

main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
