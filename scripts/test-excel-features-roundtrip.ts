import assert from 'node:assert/strict'
import ExcelJS from 'exceljs'
import JSZip from 'jszip'
import { defaultContext, execfunction, getComputeMap, setCellValue, validateCellData } from '@fortune-sheet/core'
import type { Cell, Context, Sheet } from '@fortune-sheet/core'
import type { WorkbookInstance } from '@fortune-sheet/react'
import {
  csvBufferToSheets,
  evaluatePreservedPartsForExport,
  sheetsToCsvBuffer,
  sheetsToXlsxBuffer,
  sheetsToXlsxBufferWithReport,
  xlsxBufferToSheets,
  xlsxBufferToSheetsWithMetadata,
} from '../src/lightweight-office/utils/xlsx-convert'
import {
  decodeXlsxImportPayload,
  encodeXlsxImportPayload,
} from '../src/lightweight-office/utils/xlsx-import-protocol'
import {
  excelSheetsShareContentReferences,
  fingerprintExcelSheets,
} from '../src/lightweight-office/utils/excel-dirty'
import { utcDateToExcelSerial } from '../src/lightweight-office/utils/xlsx-values'
import { parseThemeColors } from '../src/lightweight-office/utils/xlsx-cell-formats'
import {
  canWorkbookCellCountFitInCache,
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
  extractXlsxCommentMetadata,
  type FortuneCommentBox,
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
  const richCsvBuffer = sheetsToCsvBuffer([{
    name: 'S1',
    id: 's1',
    celldata: [{ r: 0, c: 0, v: { ct: { fa: 'General', t: 'inlineStr', s: [{ v: 'Hello ' }, { v: 'CSV' }] } } }],
  }])
  const richCsvBytes = new Uint8Array(richCsvBuffer)
  assert.deepEqual([...richCsvBytes.subarray(0, 3)], [0xef, 0xbb, 0xbf])
  const richCsv = new TextDecoder().decode(richCsvBuffer)
  assert.equal(richCsv, 'Hello CSV')

  // CSV export must select the active visible sheet (status === 1 && hide !== 1)
  // and prepend a UTF-8 BOM so Excel opens non-ASCII text cleanly.
  const activeSheetCsvBuffer = sheetsToCsvBuffer([
    { name: 'First', id: 's1', status: 0, celldata: [{ r: 0, c: 0, v: { v: 'FirstSheet', m: 'FirstSheet' } }] },
    {
      name: 'Active',
      id: 's2',
      status: 1,
      celldata: [
        { r: 0, c: 0, v: { v: '姓名', m: '姓名' } },
        { r: 0, c: 1, v: { v: '成绩', m: '成绩' } },
        { r: 1, c: 0, v: { v: '张三', m: '张三' } },
        { r: 1, c: 1, v: { v: 95, m: '95' } },
      ],
    },
  ])
  const activeSheetCsvBytes = new Uint8Array(activeSheetCsvBuffer)
  assert.deepEqual([...activeSheetCsvBytes.subarray(0, 3)], [0xef, 0xbb, 0xbf])
  assert.equal(new TextDecoder().decode(activeSheetCsvBuffer), '姓名,成绩\r\n张三,95')

  // Fallbacks when no sheet is active+visible: prefer visible sheet, then sheets[0].
  const visibleFallbackCsv = new TextDecoder().decode(sheetsToCsvBuffer([
    { name: 'Hidden', id: 'h1', status: 0, hide: 1, celldata: [{ r: 0, c: 0, v: { v: 'HiddenVal', m: 'HiddenVal' } }] },
    { name: 'Visible', id: 'v1', status: 0, celldata: [{ r: 0, c: 0, v: { v: 'VisibleVal', m: 'VisibleVal' } }] },
  ]))
  assert.equal(visibleFallbackCsv, 'VisibleVal')

  const allHiddenFallbackCsv = new TextDecoder().decode(sheetsToCsvBuffer([
    { name: 'Hidden1', id: 'h1', status: 0, hide: 1, celldata: [{ r: 0, c: 0, v: { v: 'FirstHidden', m: 'FirstHidden' } }] },
    { name: 'Hidden2', id: 'h2', status: 0, hide: 1, celldata: [{ r: 0, c: 0, v: { v: 'SecondHidden', m: 'SecondHidden' } }] },
  ]))
  assert.equal(allHiddenFallbackCsv, 'FirstHidden')

  assert.equal(sheetsToCsvBuffer([{ name: 'Empty', id: 'empty', celldata: [] }]).byteLength, 0)
  assert.equal(sheetsToCsvBuffer([]).byteLength, 0)

  const gbkCsvBytes = Uint8Array.from([
    0xd0, 0xd5, 0xc3, 0xfb, 0x2c, 0xb3, 0xc9, 0xbc, 0xa8, 0x0d, 0x0a,
    0xd5, 0xc5, 0xc8, 0xfd, 0x2c, 0x39, 0x35,
  ])
  const [gbkSheet] = csvBufferToSheets(asArrayBuffer(gbkCsvBytes))
  const gbkMatrix: Array<Array<unknown>> = []
  for (const cell of gbkSheet.celldata ?? []) {
    gbkMatrix[cell.r] ??= []
    gbkMatrix[cell.r][cell.c] = cell.v?.v
  }
  assert.deepEqual(gbkMatrix, [['姓名', '成绩'], ['张三', 95]])
  assert.deepEqual(csvMatrix('姓名,成绩\r\n张三,95'), [['姓名', '成绩'], ['张三', 95]])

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
    const savedBuffer = await sheetsToXlsxBuffer(sheets)
    const saved = new ExcelJS.Workbook()
    await saved.xlsx.load(savedBuffer)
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
    assert.equal(roundTrip.getCell('A8').value, 'Go to date')
    const savedZip = await JSZip.loadAsync(savedBuffer)
    const savedSheetXml = await savedZip.file('xl/worksheets/sheet1.xml')?.async('string')
    assert.ok(savedSheetXml)
    assert.match(savedSheetXml, /<hyperlink\s+ref="A8"\s+location="&apos;Native values&apos;!A1"\/>/)
    const reimportedNative = await xlsxBufferToSheets(savedBuffer)
    assert.deepEqual(reimportedNative[0].hyperlink?.['7_0'], {
      linkType: 'cellrange',
      linkAddress: "'Native values'!A1",
    })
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
  const b0 = sheet.config?.borderInfo?.[0] as { value?: { t?: { style?: number; color?: string } } } | undefined
  const b1 = sheet.config?.borderInfo?.[1] as { value?: { t?: { style?: number; color?: string } } } | undefined
  assert.ok(b0?.value?.t && b1?.value?.t)
  assert.notEqual(b0, b1)
  assert.notEqual(b0.value, b1.value)
  assert.equal(b0.value.t, b1.value.t)
  b0.value.t = { style: 1, color: '#123456' }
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

  // LRU capacity cap (medium tier default when navigator.deviceMemory is unavailable: max 4 workbooks).
  for (let i = 0; i < 10; i += 1) {
    setCachedWorkbookSheets(`D:\\Work\\Sheet${i}.xlsx`, statV1, imported)
  }
  assert.equal(getWorkbookSheetsCacheStats().entries, 4)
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
    <comment ref="Z1000" authorId="0"><text><t>Within-budget high-row comment</t></text></comment>
    <comment ref="XFD1048576" authorId="0"><text><t>Over-budget extreme comment</t></text></comment>
    <comment ref="INVALID" authorId="0"><text><t>Ignored malformed ref</t></text></comment>
    <comment ref="XFE1" authorId="0"><text><t>Ignored out-of-bounds ref</t></text></comment>
  </commentList>
</comments>`
  zip.file('xl/comments1.xml', commentsXml)
  const blankCommentBuffer = Uint8Array.from(await zip.generateAsync({ type: 'uint8array' })).buffer

  const importedSheets = await xlsxBufferToSheets(blankCommentBuffer)
  const importedSheet = importedSheets[0]
  assert.equal(importedSheet.celldata?.length, 4, 'A1, B2, D5, and within-budget Z1000 should be imported while XFD1048576 is bounded')
  assert.ok((importedSheet.row ?? 0) >= 1000, 'sheet.row should expand to include within-budget Z1000 comment')
  assert.equal(importedSheet.celldata?.find((c) => c.r === 1 && c.c === 1)?.v?.ps?.value, 'Blank B2 & <entities> "quoted" \'ok\' \u2605')
  assert.equal(importedSheet.celldata?.find((c) => c.r === 4 && c.c === 3)?.v?.ps?.value, 'Blank D5 rich-text\nline 2')
  assert.equal(importedSheet.celldata?.find((c) => c.r === 999 && c.c === 25)?.v?.ps?.value, 'Within-budget high-row comment')
  assert.equal(importedSheet.celldata?.find((c) => c.r === 1048575 && c.c === 16383), undefined, 'over-budget XFD1048576 comment must be bounded')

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
    assert.equal((await extractXlsxCommentMetadata(noCommentBuf)).fallbackCommentsBySheet.size, 0)
    assert.equal(loadAsyncCalls, 0)
    await xlsxBufferToSheets(noCommentBuf)
    assert.equal(loadAsyncCalls, 1)
  } finally {
    JSZip.loadAsync = originalLoadAsync
  }

  // Non-ZIP bytes containing "comments" marker are swallowed gracefully.
  assert.equal((await extractXlsxCommentMetadata(asArrayBuffer(new TextEncoder().encode('not-a-zip-comments')))).fallbackCommentsBySheet.size, 0)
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

  // High-tier (> 8 GiB) 30 MiB total cap evicts oldest ~11.75 MiB entry.
  const nav = globalThis.navigator as Navigator & { deviceMemory?: number }
  const prevDeviceMemoryDesc = Object.getOwnPropertyDescriptor(nav, 'deviceMemory')
  Object.defineProperty(nav, 'deviceMemory', { configurable: true, writable: true, value: 16 })
  try {
    setCachedWorkbookSheets('/work/heavy1.xlsx', stat, [makeStringHeavySheet(1000, 2000)])
    setCachedWorkbookSheets('/work/heavy2.xlsx', stat, [makeStringHeavySheet(1000, 2000)])
    setCachedWorkbookSheets('/work/heavy3.xlsx', stat, [makeStringHeavySheet(1000, 2000)])
    assert.equal(getWorkbookSheetsCacheStats().entries, 2)
    assert.equal(hasCachedWorkbookSheets('/work/heavy1.xlsx'), false)
    assert.equal(hasCachedWorkbookSheets('/work/heavy2.xlsx'), true)
    assert.equal(hasCachedWorkbookSheets('/work/heavy3.xlsx'), true)
  } finally {
    if (prevDeviceMemoryDesc) {
      Object.defineProperty(nav, 'deviceMemory', prevDeviceMemoryDesc)
    } else {
      delete nav.deviceMemory
    }
    clearWorkbookSheetsCache()
  }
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
  assert.deepEqual(reopened[2].frozen, { type: 'rangeBoth', range: { row_focus: 1, column_focus: 0 } })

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

async function assertChartsheetOffsetAndCommentMetadataRoundtrip(): Promise<void> {
  // 1. Leading xl/chartsheets/sheet1.xml must NOT shift worksheet side-channel indices
  //    (comments visibility, fallback comments like A100, and unbounded data validations).
  const baseWb = new ExcelJS.Workbook()
  const dataWs = baseWb.addWorksheet('DataSheet')
  dataWs.getCell('A1').value = 'Header'
  dataWs.getCell('A1').note = 'Pinned note on A1'
  ;(dataWs as unknown as {
    dataValidations: { add(address: string, validation: unknown): void }
  }).dataValidations.add('A1', {
    type: 'list',
    allowBlank: true,
    formulae: ['"yes,no"'],
  })
  const baseBuf = asArrayBuffer((await baseWb.xlsx.writeBuffer()) as ArrayBuffer | Uint8Array)

  for (const omitRelType of [false, true]) {
    const zip = await JSZip.loadAsync(baseBuf)
    zip.file(
      'xl/chartsheets/sheet1.xml',
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><chartsheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"/>',
    )
    const wbXml = await zip.file('xl/workbook.xml')!.async('string')
    zip.file(
      'xl/workbook.xml',
      wbXml.replace('<sheets>', '<sheets><sheet name="ChartTab" sheetId="99" r:id="rIdChart1"/>'),
    )
    const relsXml = await zip.file('xl/_rels/workbook.xml.rels')!.async('string')
    const patchedRelsXml = omitRelType
      ? relsXml
          .replace(
            /<Relationship\b([^>]*\bId="[^"]+")[^>]*\bTarget="worksheets\/sheet1\.xml"[^>]*\/>/i,
            '<Relationship$1 Target="/xl/worksheets/sheet1.xml"/>',
          )
          .replace(
            '</Relationships>',
            '<Relationship Id="rIdChart1" Target="/xl/chartsheets/sheet1.xml"/></Relationships>',
          )
      : relsXml.replace(
          '</Relationships>',
          '<Relationship Id="rIdChart1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/chartsheet" Target="chartsheets/sheet1.xml"/></Relationships>',
        )
    zip.file('xl/_rels/workbook.xml.rels', patchedRelsXml)

    // Make A1:A1 validation whole-column A:A in raw XML so extractRawWorksheetDataValidations exercises index mapping.
    const sheetXml = await zip.file('xl/worksheets/sheet1.xml')!.async('string')
    zip.file(
      'xl/worksheets/sheet1.xml',
      sheetXml.replace('sqref="A1"', 'sqref="A:A"'),
    )

    // Add custom authors + high-row blank cell comment A100.
    zip.file(
      'xl/comments1.xml',
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<comments xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <authors>
    <author>Alice &amp; Co</author>
    <author>Bob</author>
  </authors>
  <commentList>
    <comment ref="A1" authorId="0"><text><t>Pinned note on A1</t></text></comment>
    <comment ref="A100" authorId="1"><text><t>High row blank note</t></text></comment>
  </commentList>
</comments>`,
    )

    // Pin A1 with custom VML box size + anchor, and add anchor-only VML for A100.
    const vmlXml = await zip.file('xl/drawings/vmlDrawing1.vml')!.async('string')
    const patchedVml = vmlXml
      .replace(
        /width:[^;"]+pt;height:[^;"]+pt;z-index:1;visibility:hidden/i,
        'width:180pt;height:120pt;z-index:1;visibility:visible',
      )
      .replace(
        /<x:Anchor>[^<]*<\/x:Anchor>/i,
        '<x:Anchor>1, 6, 0, 14, 4, 10, 8, 10</x:Anchor>',
      )
      .replace(
        /(<x:Row>0<\/x:Row><x:Column>0<\/x:Column>)(<\/x:ClientData>)/i,
        '$1<x:Visible/>$2',
      )
      .replace(
        '</xml>',
        '<v:shape id="_x0000_s1026" type="#_x0000_t202" style="position:absolute;visibility:hidden">'
          + '<x:ClientData ObjectType="Note"><x:Anchor>1, 0, 99, 0, 4, 0, 104, 0</x:Anchor>'
          + '<x:Row>99</x:Row><x:Column>0</x:Column></x:ClientData></v:shape></xml>',
      )
    zip.file('xl/drawings/vmlDrawing1.vml', patchedVml)

    const buf = Uint8Array.from(await zip.generateAsync({ type: 'uint8array' })).buffer
    const sheets = await xlsxBufferToSheets(buf)
    assert.equal(sheets.length, 1, 'ExcelJS excludes chartsheets so only DataSheet is imported')
    const sheet = sheets[0]
    assert.equal(sheet.name, 'DataSheet')
    assert.ok((sheet.row ?? 0) >= 100, 'sheet.row must expand to include A100 comment')

    // Unbounded whole-column validation A:A must align with DataSheet (index 0).
    assert.equal(sheet.dataVerification?.['0_0']?.value1, 'yes,no')
    assert.equal(sheet.dataVerification?.['50_0']?.value1, 'yes,no')

    // A1 comment keeps visibility, author, width/height (180pt=240px, 120pt=160px), and anchor.
    const a1Ps = sheet.celldata?.find((c) => c.r === 0 && c.c === 0)?.v?.ps as FortuneCommentBox | undefined
    assert.ok(a1Ps)
    assert.equal(a1Ps.value, 'Pinned note on A1')
    assert.equal(a1Ps.isShow, true)
    assert.equal(a1Ps.author, 'Alice & Co')
    assert.equal(a1Ps.width, 240)
    assert.equal(a1Ps.height, 160)
    assert.equal(a1Ps.anchor, '1, 6, 0, 14, 4, 10, 8, 10')

    // A100 blank-cell comment is preserved with author and anchor-derived dimensions (3*64=192, 5*20=100).
    const a100Ps = sheet.celldata?.find((c) => c.r === 99 && c.c === 0)?.v?.ps as FortuneCommentBox | undefined
    assert.ok(a100Ps, 'A100 blank-cell comment must not be truncated')
    assert.equal(a100Ps.value, 'High row blank note')
    assert.equal(a100Ps.isShow, false)
    assert.equal(a100Ps.author, 'Bob')
    assert.equal(a100Ps.width, 192)
    assert.equal(a100Ps.height, 100)
    assert.equal(a100Ps.anchor, '1, 0, 99, 0, 4, 0, 104, 0')

    if (!omitRelType) {
      // Round-trip export -> inspect raw XML/VML -> re-import.
      const exportedBuf = await sheetsToXlsxBuffer(sheets)
      const exportedZip = await JSZip.loadAsync(exportedBuf)
      const exportedCommentsXml = await exportedZip.file('xl/comments1.xml')!.async('string')
      assert.match(exportedCommentsXml, /<author>Alice &amp; Co<\/author>/)
      assert.match(exportedCommentsXml, /<author>Bob<\/author>/)
      assert.match(exportedCommentsXml, /<comment\b[^>]*ref="A1"[^>]*authorId="0"/)
      assert.match(exportedCommentsXml, /<comment\b[^>]*ref="A100"[^>]*authorId="1"/)

      const exportedVmlXml = await exportedZip.file('xl/drawings/vmlDrawing1.vml')!.async('string')
      assert.match(exportedVmlXml, /width:180pt/i)
      assert.match(exportedVmlXml, /height:120pt/i)
      assert.match(exportedVmlXml, /<x:Anchor>1, 6, 0, 14, 4, 10, 8, 10<\/x:Anchor>/)
      assert.match(exportedVmlXml, /<x:Anchor>1, 0, 99, 0, 4, 0, 104, 0<\/x:Anchor>/)

      const [reimported] = await xlsxBufferToSheets(exportedBuf)
      const reA1 = reimported.celldata?.find((c) => c.r === 0 && c.c === 0)?.v?.ps as FortuneCommentBox | undefined
      const reA100 = reimported.celldata?.find((c) => c.r === 99 && c.c === 0)?.v?.ps as FortuneCommentBox | undefined
      assert.equal(reA1?.author, 'Alice & Co')
      assert.equal(reA1?.width, 240)
      assert.equal(reA1?.height, 160)
      assert.equal(reA1?.isShow, true)
      assert.equal(reA100?.author, 'Bob')
      assert.equal(reA100?.value, 'High row blank note')
      assert.equal(reA100?.width, 192)
      assert.equal(reA100?.height, 100)
    }
  }

  // 2. Newly authored Fortune comment with custom size/author (no anchor) and default comment fallback.
  const authoredSheets: Sheet[] = [{
    name: 'AuthoredComments',
    id: 'authored-comments',
    order: 0,
    status: 1,
    row: 84,
    column: 60,
    celldata: [
      {
        r: 0,
        c: 0,
        v: {
          v: 'Custom',
          m: 'Custom',
          ps: {
            left: null,
            top: null,
            width: 300,
            height: 150,
            value: 'Sized note',
            isShow: false,
            author: 'Carol',
          } as FortuneCommentBox,
        },
      },
      {
        r: 1,
        c: 0,
        v: {
          v: 'Default',
          m: 'Default',
          ps: {
            left: null,
            top: null,
            width: null,
            height: null,
            value: 'Default note',
            isShow: false,
          },
        },
      },
    ],
  }]
  const authoredBuf = await sheetsToXlsxBuffer(authoredSheets)
  const authoredZip = await JSZip.loadAsync(authoredBuf)
  const authoredCommentsXml = await authoredZip.file('xl/comments1.xml')!.async('string')
  assert.match(authoredCommentsXml, /<authors><author>Carol<\/author><author>Author<\/author><\/authors>/)
  const authoredVmlXml = await authoredZip.file('xl/drawings/vmlDrawing1.vml')!.async('string')
  assert.match(authoredVmlXml, /width:225pt/i)
  assert.match(authoredVmlXml, /height:112\.5pt/i)

  const [reAuthored] = await xlsxBufferToSheets(authoredBuf)
  const reCustom = reAuthored.celldata?.find((c) => c.r === 0 && c.c === 0)?.v?.ps as FortuneCommentBox | undefined
  assert.equal(reCustom?.author, 'Carol')
  assert.equal(reCustom?.width, 300)
  assert.equal(reCustom?.height, 150)

  // 3. Missing <x:Anchor> and empty <authors/> fall back safely without crashing.
  const missingMetaZip = await JSZip.loadAsync(baseBuf)
  missingMetaZip.file(
    'xl/comments1.xml',
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><comments xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><authors/><commentList><comment ref="A1" authorId="0"><text><t>No author note</t></text></comment></commentList></comments>',
  )
  const rawVml = await missingMetaZip.file('xl/drawings/vmlDrawing1.vml')!.async('string')
  missingMetaZip.file(
    'xl/drawings/vmlDrawing1.vml',
    rawVml
      .replace(/<x:Anchor>[\s\S]*?<\/x:Anchor>/gi, '')
      .replace(/width:[^;"]+;?/gi, '')
      .replace(/height:[^;"]+;?/gi, ''),
  )
  const [fallbackImported] = await xlsxBufferToSheets(
    Uint8Array.from(await missingMetaZip.generateAsync({ type: 'uint8array' })).buffer,
  )
  const fallbackPs = fallbackImported.celldata?.find((c) => c.r === 0 && c.c === 0)?.v?.ps as FortuneCommentBox | undefined
  assert.equal(fallbackPs?.value, 'No author note')
  assert.equal(fallbackPs?.author, undefined)
  assert.equal(fallbackPs?.width, null)
  assert.equal(fallbackPs?.height, null)
  assert.equal(fallbackPs?.anchor, undefined)
}

async function assertDataValidationConstraintsListFormulasAndCustomTime(): Promise<void> {
  const workbook = new ExcelJS.Workbook()
  const ws = workbook.addWorksheet('DvConstraints')
  const dvApi = (ws as unknown as {
    dataValidations: { add(address: string, validation: unknown): void }
  }).dataValidations

  // 1. allowBlank: false vs true (identical rule otherwise; must not coalesce).
  dvApi.add('A1', {
    type: 'whole',
    operator: 'between',
    allowBlank: false,
    formulae: [1, 10],
    showErrorMessage: true,
    errorStyle: 'stop',
  })
  dvApi.add('A2', {
    type: 'whole',
    operator: 'between',
    allowBlank: true,
    formulae: [1, 10],
    showErrorMessage: true,
    errorStyle: 'stop',
  })

  // 2. errorStyle: warning & information (must not hard-block in Fortune, must keep showErrorMessage & errorStyle).
  dvApi.add('B1', {
    type: 'whole',
    operator: 'greaterThan',
    allowBlank: true,
    formulae: [0],
    showErrorMessage: true,
    errorStyle: 'warning',
    errorTitle: 'Warn Title',
    error: 'Value should be positive',
  })
  dvApi.add('B2', {
    type: 'whole',
    operator: 'greaterThan',
    allowBlank: true,
    formulae: [0],
    showErrorMessage: true,
    errorStyle: 'information',
    errorTitle: 'Info Title',
    error: 'Positive value recommended',
  })

  // 3. promptTitle-only input message (no prompt body).
  dvApi.add('C1', {
    type: 'whole',
    operator: 'between',
    allowBlank: true,
    formulae: [1, 100],
    showInputMessage: true,
    promptTitle: 'Required ID',
  })
  // 4. Formula / reference dropdown lists vs quoted literal dropdown lists.
  dvApi.add('D1', { type: 'list', allowBlank: true, formulae: ['=Sheet2!$A:$A'] })
  dvApi.add('D2', { type: 'list', allowBlank: true, formulae: ['=Sheet2!$1:$5'] })
  dvApi.add('D3', { type: 'list', allowBlank: true, formulae: ['=MyNamedList'] })
  dvApi.add('D4', { type: 'list', allowBlank: true, formulae: ['=INDIRECT(A1)'] })
  dvApi.add('D5', { type: 'list', allowBlank: true, formulae: ['"Item1"'] })
  dvApi.add('D6', { type: 'list', allowBlank: true, formulae: ['"MyNamedList"'] })
  dvApi.add('D7', { type: 'list', allowBlank: true, formulae: ['"x,y,z"'] })

  // 5. custom and time validations.
  dvApi.add('E1', {
    type: 'custom',
    allowBlank: false,
    formulae: ['=AND(C1>0,C1<100)'],
    showErrorMessage: true,
    errorStyle: 'stop',
    errorTitle: 'Custom Invalid',
    error: 'C1 must be between 1 and 99',
  })
  dvApi.add('E2', {
    type: 'custom',
    allowBlank: true,
    formulae: ['"foo"="bar"'],
  })
  dvApi.add('F1', {
    type: 'time',
    operator: 'between',
    allowBlank: true,
    formulae: ['0.375', '0.75'],
    showErrorMessage: true,
    errorStyle: 'warning',
  })
  dvApi.add('F2', {
    type: 'time',
    operator: 'greaterThanOrEqual',
    allowBlank: false,
    formulae: ['0.5'],
  })

  const sourceBuffer = Uint8Array.from(new Uint8Array(await workbook.xlsx.writeBuffer())).buffer
  const [imported] = await xlsxBufferToSheets(sourceBuffer)
  const dv = imported.dataVerification as Record<string, Record<string, unknown>> | undefined
  assert.ok(dv)

  // Verify imported Fortune entries.
  assert.equal(dv['0_0']?.allowBlank, false)
  assert.equal(dv['1_0']?.allowBlank, true)
  assert.equal(dv['0_0']?.prohibitInput, true)
  assert.equal(dv['1_0']?.prohibitInput, true)

  assert.equal(dv['0_1']?.prohibitInput, false)
  assert.equal(dv['0_1']?.showErrorMessage, true)
  assert.equal(dv['0_1']?.errorStyle, 'warning')
  assert.equal(dv['1_1']?.prohibitInput, false)
  assert.equal(dv['1_1']?.showErrorMessage, true)
  assert.equal(dv['1_1']?.errorStyle, 'information')

  assert.equal(dv['0_2']?.hintShow, true)
  assert.equal(dv['0_2']?.hintText, undefined)
  assert.equal(dv['0_2']?.promptTitle, 'Required ID')

  assert.equal(dv['0_3']?.value1, 'Sheet2!$A:$A')
  assert.equal(dv['0_3']?.listFormula, true)
  assert.equal(dv['1_3']?.value1, 'Sheet2!$1:$5')
  assert.equal(dv['1_3']?.listFormula, true)
  assert.equal(dv['2_3']?.value1, 'MyNamedList')
  assert.equal(dv['2_3']?.listFormula, true)
  assert.equal(dv['3_3']?.value1, 'INDIRECT(A1)')
  assert.equal(dv['3_3']?.listFormula, true)
  assert.equal(dv['4_3']?.value1, 'Item1')
  assert.equal(dv['4_3']?.listFormula, false)
  assert.equal(dv['5_3']?.value1, 'MyNamedList')
  assert.equal(dv['5_3']?.listFormula, false)
  assert.equal(dv['6_3']?.value1, 'x,y,z')
  assert.equal(dv['6_3']?.listFormula, false)

  assert.equal(dv['0_4']?.type, 'custom')
  assert.equal(dv['0_4']?.type2, '')
  assert.equal(dv['0_4']?.value1, 'AND(C1>0,C1<100)')
  assert.equal(dv['0_4']?.value2, '')
  assert.equal(dv['0_4']?.allowBlank, false)
  assert.equal(dv['1_4']?.type, 'custom')
  assert.equal(dv['1_4']?.value1, '"foo"="bar"')

  assert.equal(dv['0_5']?.type, 'time')
  assert.equal(dv['0_5']?.type2, 'between')
  assert.equal(dv['0_5']?.value1, '0.375')
  assert.equal(dv['0_5']?.value2, '0.75')
  assert.equal(dv['0_5']?.prohibitInput, false)
  assert.equal(dv['1_5']?.type, 'time')
  assert.equal(dv['1_5']?.type2, 'greaterOrEqualTo')
  assert.equal(dv['1_5']?.value1, '0.5')
  assert.equal(dv['1_5']?.allowBlank, false)

  // Fortune Sheet validateCellData must safely return true for custom and time rules.
  const ctx = { lang: 'en' } as unknown as Context
  assert.equal(validateCellData(ctx, dv['0_4'], 'anything'), true)
  assert.equal(validateCellData(ctx, dv['0_5'], '0.5'), true)

  // Export and verify both ExcelJS model and raw XML.
  const exportedBuffer = await sheetsToXlsxBuffer([imported])
  const exportedXml = await readSheetDataValidationsXml(exportedBuffer)
  assert.ok(exportedXml.includes('sqref="A1"'), 'A1 (allowBlank=false) must not coalesce with A2 (allowBlank=true)')
  assert.ok(exportedXml.includes('sqref="A2"'), 'A2 (allowBlank=true) must remain separate from A1')
  assert.ok(!/<dataValidation\b[^>]*allowBlank="1"[^>]*sqref="A1"/.test(exportedXml))
  assert.ok(/<dataValidation\b[^>]*allowBlank="1"[^>]*sqref="A2"/.test(exportedXml))
  assert.ok(exportedXml.includes('<formula1>AND(C1&gt;0,C1&lt;100)</formula1>'))

  const reloaded = new ExcelJS.Workbook()
  await reloaded.xlsx.load(exportedBuffer as never)
  const reloadedWs = reloaded.getWorksheet('DvConstraints')
  assert.ok(reloadedWs)
  const model = (reloadedWs as unknown as {
    dataValidations: {
      model: Record<string, {
        type: string
        operator?: string
        allowBlank?: boolean
        showErrorMessage?: boolean
        showInputMessage?: boolean
        errorStyle?: string
        errorTitle?: string
        error?: string
        promptTitle?: string
        prompt?: string
        formulae: unknown[]
      }>
    }
  }).dataValidations.model

  assert.notEqual(model.A1?.allowBlank, true)
  assert.equal(model.A2?.allowBlank, true)
  assert.equal(model.B1?.showErrorMessage, true)
  assert.equal(model.B1?.errorStyle, 'warning')
  assert.equal(model.B1?.errorTitle, 'Warn Title')
  assert.equal(model.B1?.error, 'Value should be positive')
  assert.equal(model.B2?.showErrorMessage, true)
  assert.equal(model.B2?.errorStyle, 'information')
  assert.equal(model.B2?.errorTitle, 'Info Title')
  assert.equal(model.B2?.error, 'Positive value recommended')

  assert.equal(model.C1?.showInputMessage, true)
  assert.equal(model.C1?.promptTitle, 'Required ID')
  assert.equal(model.C1?.prompt, undefined)

  assert.deepEqual(model.D1?.formulae, ['Sheet2!$A:$A'])
  assert.deepEqual(model.D2?.formulae, ['Sheet2!$1:$5'])
  assert.deepEqual(model.D3?.formulae, ['MyNamedList'])
  assert.deepEqual(model.D4?.formulae, ['INDIRECT(A1)'])
  assert.deepEqual(model.D5?.formulae, ['"Item1"'])
  assert.deepEqual(model.D6?.formulae, ['"MyNamedList"'])
  assert.deepEqual(model.D7?.formulae, ['"x,y,z"'])

  assert.equal(model.E1?.type, 'custom')
  assert.notEqual(model.E1?.allowBlank, true)
  assert.deepEqual(model.E1?.formulae, ['AND(C1>0,C1<100)'])
  assert.equal(model.E2?.type, 'custom')
  assert.equal(model.E2?.allowBlank, true)
  assert.deepEqual(model.E2?.formulae, ['"foo"="bar"'])

  assert.equal(model.F1?.type, 'time')
  assert.equal(model.F1?.operator, 'between')
  assert.equal(model.F1?.allowBlank, true)
  assert.equal(model.F1?.showErrorMessage, true)
  assert.equal(model.F1?.errorStyle, 'warning')
  assert.deepEqual(model.F1?.formulae, ['0.375', '0.75'])
  assert.equal(model.F2?.type, 'time')
  assert.equal(model.F2?.operator, 'greaterThanOrEqual')
  assert.notEqual(model.F2?.allowBlank, true)
  assert.deepEqual(model.F2?.formulae, ['0.5'])

  const authoredSheets: Sheet[] = [{
    name: 'Authored',
    id: 'authored-dv',
    order: 0,
    status: 1,
    row: 20,
    column: 10,
    celldata: [],
    dataVerification: {
      '0_0': { type: 'dropdown', type2: 0, value1: 'Sheet2!$A:$A', value2: '' },
      '1_0': { type: 'dropdown', type2: 0, value1: '$A:$A', value2: '' },
      '2_0': { type: 'dropdown', type2: 0, value1: 'Sheet2!$1:$5', value2: '' },
      '3_0': { type: 'dropdown', type2: 0, value1: 'INDIRECT(A1)', value2: '' },
      '4_0': { type: 'dropdown', type2: 0, value1: 'OFFSET($A$1,0,0,COUNTA($A:$A),1)', value2: '' },
      '5_0': { type: 'dropdown', type2: 0, value1: 'INDEX(Sheet2!$A:$C,0,1)', value2: '' },
      '6_0': { type: 'dropdown', type2: 0, value1: '=MyNamedList', value2: '' },
      '7_0': { type: 'dropdown', type2: 0, value1: 'Option(1),Option(2)', value2: '' },
      '8_0': { type: 'dropdown', type2: 0, value1: 'Item1', value2: '' },
      '9_0': { type: 'custom', type2: '', value1: '=A1>0', value2: '' },
    },
  }]
  const authoredWb = new ExcelJS.Workbook()
  await authoredWb.xlsx.load((await sheetsToXlsxBuffer(authoredSheets)) as never)
  const authoredModel = (authoredWb.getWorksheet('Authored') as unknown as {
    dataValidations: { model: Record<string, { type: string; formulae: unknown[] }> }
  }).dataValidations.model
  assert.deepEqual(authoredModel.A1?.formulae, ['Sheet2!$A:$A'])
  assert.deepEqual(authoredModel.A2?.formulae, ['$A:$A'])
  assert.deepEqual(authoredModel.A3?.formulae, ['Sheet2!$1:$5'])
  assert.deepEqual(authoredModel.A4?.formulae, ['INDIRECT(A1)'])
  assert.deepEqual(authoredModel.A5?.formulae, ['OFFSET($A$1,0,0,COUNTA($A:$A),1)'])
  assert.deepEqual(authoredModel.A6?.formulae, ['INDEX(Sheet2!$A:$C,0,1)'])
  assert.deepEqual(authoredModel.A7?.formulae, ['MyNamedList'])
  assert.deepEqual(authoredModel.A8?.formulae, ['"Option(1),Option(2)"'])
  assert.deepEqual(authoredModel.A9?.formulae, ['"Item1"'])
  assert.equal(authoredModel.A10?.type, 'custom')
  assert.deepEqual(authoredModel.A10?.formulae, ['A1>0'])

  const directErrDv = collectFortuneDataVerification({
    rowCount: 10,
    columnCount: 5,
    dataValidations: {
      model: {
        A1: { type: 'whole', operator: 'between', formulae: [1, 5], showErrorMessage: false, errorStyle: 'stop' },
      },
    },
  } as unknown as ExcelJS.Worksheet) as Record<string, Record<string, unknown>> | undefined
  assert.equal(directErrDv?.['0_0']?.prohibitInput, false)
  assert.equal(directErrDv?.['0_0']?.showErrorMessage, false)
}

async function assertImageAnchorGeometryHiddenTracksAndSheetDefaults() {
  const hiddenWb = new ExcelJS.Workbook()
  const hiddenWs = hiddenWb.addWorksheet('HiddenAnchors')
  hiddenWs.getColumn(1).width = 20
  hiddenWs.getColumn(1).hidden = true
  hiddenWs.getColumn(2).width = 20
  hiddenWs.getColumn(2).hidden = true
  for (let r = 1; r <= 5; r += 1) {
    hiddenWs.getRow(r).height = 30
    hiddenWs.getRow(r).hidden = true
  }
  for (let r = 7; r <= 11; r += 1) {
    hiddenWs.getRow(r).height = 30
    hiddenWs.getRow(r).hidden = true
  }
  hiddenWs.getCell('C6').value = 'Visible origin'

  const hiddenImgId = hiddenWb.addImage({ extension: 'png', base64: PNG_1X1_BASE64 })
  hiddenWs.addImage(hiddenImgId, { tl: { col: 2, row: 5 }, ext: { width: 100, height: 50 } })
  hiddenWs.addImage(hiddenImgId, { tl: { col: 2, row: 5 }, br: { col: 3, row: 6 } } as unknown as { tl: ExcelJS.Anchor; br: ExcelJS.Anchor })
  hiddenWs.addImage(hiddenImgId, { tl: { col: 2, row: 5 }, br: { col: 3, row: 12 } } as unknown as { tl: ExcelJS.Anchor; br: ExcelJS.Anchor })
  hiddenWs.addImage(hiddenImgId, {
    tl: { nativeCol: 2, nativeColOff: 0, nativeRow: 6, nativeRowOff: 5 * 9525 },
    br: { nativeCol: 3, nativeColOff: 0, nativeRow: 8, nativeRowOff: 15 * 9525 },
  } as unknown as { tl: ExcelJS.Anchor; br: ExcelJS.Anchor })
  const hiddenBuf = Uint8Array.from(new Uint8Array(await hiddenWb.xlsx.writeBuffer())).buffer
  const [hiddenSheet] = await xlsxBufferToSheets(hiddenBuf)
  assert.equal(hiddenSheet.defaultRowHeight, undefined)
  assert.equal(hiddenSheet.defaultColWidth, undefined)
  assert.deepEqual(
    hiddenSheet.images?.map(({ left, top, width, height }) => [left, top, width, height]),
    [
      [0, 0, 100, 50],
      [0, 0, 73, 19],
      [0, 0, 73, 38],
    ],
  )

  const exportHiddenSheet: Sheet = {
    name: 'ExportHidden',
    id: 'export_hidden',
    status: 1,
    row: 84,
    column: 60,
    celldata: [{ r: 5, c: 2, v: { v: 'C6', m: 'C6' } }],
    config: {
      columnlen: { '0': 145, '1': 145 },
      colhidden: { '0': 1, '1': 0 },
      rowlen: { '0': 40, '1': 40, '2': 40, '3': 40, '4': 40, '6': 40, '7': 40, '8': 40, '9': 40, '10': 40 },
      rowhidden: { '0': 1, '1': 1, '2': 1, '3': 1, '4': 0, '6': 0, '7': 1, '8': 1, '9': 1, '10': 1 },
    },
    images: [{
      id: 'img_c6',
      left: 0,
      top: 0,
      width: 100,
      height: 50,
      src: `data:image/png;base64,${PNG_1X1_BASE64}`,
    }],
  }
  const exportedHiddenBuf = await sheetsToXlsxBuffer([exportHiddenSheet])
  const exportedHiddenWb = new ExcelJS.Workbook()
  await exportedHiddenWb.xlsx.load(exportedHiddenBuf as never)
  const exportedHiddenWs = exportedHiddenWb.getWorksheet('ExportHidden')
  assert.ok(exportedHiddenWs)
  assert.equal(exportedHiddenWs.getImages().length, 1)
  const exportedHiddenRange = exportedHiddenWs.getImages()[0].range
  assert.deepEqual(
    [
      exportedHiddenRange.tl.nativeCol,
      exportedHiddenRange.tl.nativeColOff,
      exportedHiddenRange.tl.nativeRow,
      exportedHiddenRange.tl.nativeRowOff,
    ],
    [2, 0, 5, 0],
  )
  assert.deepEqual(
    [
      exportedHiddenRange.br.nativeCol,
      exportedHiddenRange.br.nativeColOff,
      exportedHiddenRange.br.nativeRow,
      exportedHiddenRange.br.nativeRowOff,
    ],
    [3, 27 * 9525, 12, 12 * 9525],
  )
  const [reopenedHidden] = await xlsxBufferToSheets(exportedHiddenBuf)
  assert.deepEqual(
    reopenedHidden.images?.map(({ left, top, width, height }) => [left, top, width, height]),
    [[0, 0, 100, 50]],
  )
  const customDefaultsWb = new ExcelJS.Workbook()
  const customDefaultsWs = customDefaultsWb.addWorksheet('CustomDefaults', {
    properties: { defaultRowHeight: 30, defaultColWidth: 20 },
  })
  customDefaultsWs.getCell('B3').value = 'Anchor'
  const customImgId = customDefaultsWb.addImage({ extension: 'png', base64: PNG_1X1_BASE64 })
  customDefaultsWs.addImage(customImgId, { tl: { col: 1, row: 2 }, ext: { width: 60, height: 30 } })
  customDefaultsWs.addImage(customImgId, {
    tl: { col: 1, row: 2 },
    br: { col: 2, row: 4 },
  } as unknown as { tl: ExcelJS.Anchor; br: ExcelJS.Anchor })

  const customDefaultsBuf = Uint8Array.from(new Uint8Array(await customDefaultsWb.xlsx.writeBuffer())).buffer
  const [customDefaultsSheet] = await xlsxBufferToSheets(customDefaultsBuf)
  assert.equal(customDefaultsSheet.defaultRowHeight, 40)
  assert.equal(customDefaultsSheet.defaultColWidth, 145)
  assert.deepEqual(
    customDefaultsSheet.images?.map(({ left, top, width, height }) => [left, top, width, height]),
    [[145, 80, 60, 30], [145, 80, 145, 80]],
  )

  const exportedCustomBuf = await sheetsToXlsxBuffer([customDefaultsSheet])
  const exportedCustomWb = new ExcelJS.Workbook()
  await exportedCustomWb.xlsx.load(exportedCustomBuf as never)
  const exportedCustomWs = exportedCustomWb.getWorksheet('CustomDefaults')
  assert.ok(exportedCustomWs)
  assert.equal(exportedCustomWs.properties.defaultRowHeight, 30)
  assert.equal(exportedCustomWs.properties.defaultColWidth, 20)
  assert.equal(exportedCustomWs.getImages().length, 2)
  const [customImg0, customImg1] = exportedCustomWs.getImages()
  assert.deepEqual(
    [customImg0.range.tl.nativeCol, customImg0.range.tl.nativeColOff, customImg0.range.tl.nativeRow, customImg0.range.tl.nativeRowOff],
    [1, 0, 2, 0],
  )
  assert.deepEqual(
    [customImg1.range.tl.nativeCol, customImg1.range.tl.nativeColOff, customImg1.range.tl.nativeRow, customImg1.range.tl.nativeRowOff],
    [1, 0, 2, 0],
  )
  assert.deepEqual(
    [customImg1.range.br.nativeCol, customImg1.range.br.nativeColOff, customImg1.range.br.nativeRow, customImg1.range.br.nativeRowOff],
    [2, 0, 4, 0],
  )

  const [reopenedCustom] = await xlsxBufferToSheets(exportedCustomBuf)
  assert.equal(reopenedCustom.defaultRowHeight, 40)
  assert.equal(reopenedCustom.defaultColWidth, 145)
  assert.deepEqual(
    reopenedCustom.images?.map(({ left, top, width, height }) => [left, top, width, height]),
    [[145, 80, 60, 30], [145, 80, 145, 80]],
  )
}

async function assertConditionalFormatColorScaleRulesAndStylesRoundtrip(): Promise<void> {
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
  assert.equal(computeMap['0_0']?.cellColor, 'rgb(255,0,0)')
  assert.equal(computeMap['2_0']?.cellColor, 'rgb(0,255,0)')
  assert.equal(computeMap['1_1']?.cellColor, 'rgb(255,255,0)')
  assert.equal(computeMap['2_1']?.cellColor, 'rgb(0,255,0)')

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
  assert.deepEqual(csReCf[0].rules?.[0]?.color?.map((c) => c.argb), ['FFFF0000', 'FF00FF00'])
  assert.deepEqual(csReCf[0].rules?.[0]?.cfvo, [{ type: 'num', value: 10 }, { type: 'num', value: 100 }])
  assert.deepEqual(csReCf[1].rules?.[0]?.color?.map((c) => c.argb), ['FFFF0000', 'FFFFFF00', 'FF00FF00'])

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
            border: { top: { style: 'thin', color: { argb: 'FF112233' } }, bottom: { style: 'medium', color: { argb: 'FF445566' } } },
          },
        }],
      },
      {
        ref: 'B1:B5',
        rules: [{ type: 'beginsWith', text: 'pre', style: { fill: { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFE2EFDA' } } } }],
      },
      {
        ref: 'C1:C5',
        rules: [{ type: 'endsWith', text: 'end', style: { fill: { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFD9E1F2' } } } }],
      },
      {
        ref: 'G1:G5',
        rules: [{ type: 'containsText', operator: 'containsBlanks', style: { fill: { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFFFEB9C' } } } }],
      },
      {
        ref: 'D1:D3',
        rules: [{ type: 'dataBar', gradient: false, showValue: false, cfvo: [{ type: 'num', value: 0 }, { type: 'num', value: 100 }], color: { argb: 'FF4472C4' } }],
      },
      {
        ref: 'E1:E3',
        rules: [{
          type: 'iconSet',
          iconSet: '3Arrows',
          reverse: true,
          showValue: false,
          cfvo: [{ type: 'percent', value: 0 }, { type: 'percent', value: 33 }, { type: 'percent', value: 67 }],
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
      { type: 'icons', cellrange: [{ row: [0, 2], column: [9, 9] }], format: [] },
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
  assert.ok(stylesXml.includes('<dxfs'), 'missing dxfs section in styles.xml')
  assert.ok(stylesXml.includes('<b/>') && stylesXml.includes('<i/>') && stylesXml.includes('<strike/>'), 'dxf font styles missing in styles.xml')
  assert.ok(stylesXml.includes('112233') && stylesXml.includes('445566'), 'dxf border colors missing in styles.xml')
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

async function assertHyperlinkTooltipsNativeLinksFormulasAndRichText(): Promise<void> {
  assert.deepEqual(
    importHyperlink('#销售#1!C3', '  Jump to CJK & # sheet \u0007 '),
    { linkType: 'cellrange', linkAddress: "'销售#1'!C3", linkTooltip: 'Jump to CJK & # sheet' },
  )
  assert.equal(
    exportHyperlink({ linkType: 'cellrange', linkAddress: 'Q1#Summary!E5' }, 'Main'),
    "#'Q1#Summary'!E5",
  )
  assert.equal(
    exportHyperlink({ linkType: 'cellrange', linkAddress: "O'Brien!D4" }, 'Main'),
    "#'O''Brien'!D4",
  )

  const extWb = new ExcelJS.Workbook()
  const extWs = extWb.addWorksheet('Links')
  extWs.getCell('A1').value = {
    text: 'Portal',
    hyperlink: 'https://example.org/docs?a=1&b=2',
    tooltip: 'Open "Docs" & <Guide> \'v2\'',
  }
  const extSourceBuf = asArrayBuffer((await extWb.xlsx.writeBuffer()) as ArrayBuffer | Uint8Array)
  const extImported = await xlsxBufferToSheets(extSourceBuf)
  assert.deepEqual(extImported[0].hyperlink?.['0_0'], {
    linkType: 'webpage',
    linkAddress: 'https://example.org/docs?a=1&b=2',
    linkTooltip: 'Open "Docs" & <Guide> \'v2\'',
  })
  const extExportedBuf = await sheetsToXlsxBuffer(extImported)
  const extReimported = await xlsxBufferToSheets(extExportedBuf)
  assert.deepEqual(extReimported[0].hyperlink?.['0_0'], {
    linkType: 'webpage',
    linkAddress: 'https://example.org/docs?a=1&b=2',
    linkTooltip: 'Open "Docs" & <Guide> \'v2\'',
  })
  const nativeWb = new ExcelJS.Workbook()
  const nativeWs = nativeWb.addWorksheet('Index')
  nativeWb.addWorksheet('Sales Q1')
  nativeWb.addWorksheet('销售#1')
  nativeWb.addWorksheet("O'Brien")
  nativeWb.addWorksheet('Q1#Summary')
  nativeWs.getCell('A1').value = 'Go Sales'
  nativeWs.getCell('A2').value = 'Go CJK'
  nativeWs.getCell('A3').value = 'Go Quote'
  nativeWs.getCell('A4').value = 'Go Hash'
  nativeWs.mergeCells('C1:D1')
  nativeWs.getCell('C1').value = 'Merged'
  const nativeRawBuf = asArrayBuffer((await nativeWb.xlsx.writeBuffer()) as ArrayBuffer | Uint8Array)
  const nativeZip = await JSZip.loadAsync(nativeRawBuf)
  const nativeSheetXml = await nativeZip.file('xl/worksheets/sheet1.xml')?.async('string')
  assert.ok(nativeSheetXml)
  const nativeHyperlinksXml = [
    '<hyperlinks>',
    '<hyperlink ref="A1" location="&apos;Sales Q1&apos;!B2" tooltip="Sales Q1 &amp; Details"/>',
    '<hyperlink ref="A2" location="&apos;销售#1&apos;!C3" tooltip="跳转到销售#1"/>',
    '<hyperlink ref="A3" location="&apos;O&apos;&apos;Brien&apos;!D4" tooltip="O&apos;Brien&apos;s tab"/>',
    '<hyperlink ref="A4" location="&apos;Q1#Summary&apos;!E5" tooltip="Hash target"/>',
    '</hyperlinks>',
  ].join('')
  const injectedNativeXml = nativeSheetXml.replace(/<pageMargins\b/i, `${nativeHyperlinksXml}<pageMargins`)
  nativeZip.file('xl/worksheets/sheet1.xml', injectedNativeXml)
  const nativeInputBuf = await nativeZip.generateAsync({ type: 'arraybuffer' })

  const nativeImported = await xlsxBufferToSheets(nativeInputBuf)
  assert.deepEqual(nativeImported[0].hyperlink?.['0_0'], { linkType: 'cellrange', linkAddress: "'Sales Q1'!B2", linkTooltip: 'Sales Q1 & Details' })
  assert.deepEqual(nativeImported[0].hyperlink?.['1_0'], { linkType: 'cellrange', linkAddress: "'销售#1'!C3", linkTooltip: '跳转到销售#1' })
  assert.deepEqual(nativeImported[0].hyperlink?.['2_0'], { linkType: 'cellrange', linkAddress: "'O''Brien'!D4", linkTooltip: "O'Brien's tab" })
  assert.deepEqual(nativeImported[0].hyperlink?.['3_0'], { linkType: 'cellrange', linkAddress: "'Q1#Summary'!E5", linkTooltip: 'Hash target' })

  const nativeExportedBuf = await sheetsToXlsxBuffer(nativeImported)
  const nativeExportedZip = await JSZip.loadAsync(nativeExportedBuf)
  const nativeExportedXml = await nativeExportedZip.file('xl/worksheets/sheet1.xml')?.async('string')
  assert.ok(nativeExportedXml)
  assert.match(nativeExportedXml, /<hyperlink ref="A1" location="&apos;Sales Q1&apos;!B2" tooltip="Sales Q1 &amp; Details"\/>/)
  assert.doesNotMatch(nativeExportedXml, /<hyperlink ref="A1"[^>]*r:id=/)
  assert.equal((nativeExportedXml.match(/<hyperlink\b[^>]*\bref="A1"/gi) ?? []).length, 1)
  const mergeIdx = nativeExportedXml.indexOf('<mergeCells')
  const linksIdx = nativeExportedXml.indexOf('<hyperlinks>')
  const marginsIdx = nativeExportedXml.indexOf('<pageMargins')
  assert.ok(mergeIdx !== -1 && linksIdx > mergeIdx && (marginsIdx === -1 || linksIdx < marginsIdx))

  const nativeReimported = await xlsxBufferToSheets(nativeExportedBuf)
  assert.deepEqual(nativeReimported[0].hyperlink?.['0_0'], nativeImported[0].hyperlink?.['0_0'])
  assert.deepEqual(nativeReimported[0].hyperlink?.['1_0'], nativeImported[0].hyperlink?.['1_0'])
  assert.deepEqual(nativeReimported[0].hyperlink?.['2_0'], nativeImported[0].hyperlink?.['2_0'])
  assert.deepEqual(nativeReimported[0].hyperlink?.['3_0'], nativeImported[0].hyperlink?.['3_0'])
  const formulaSheets: Sheet[] = [
    {
      name: 'Calc',
      id: 'calc_0',
      order: 0,
      status: 1,
      row: 84,
      column: 60,
      celldata: [
        { r: 0, c: 0, v: { f: '=1+2', v: 3, m: '3', ct: { fa: 'General', t: 'n' } } },
        { r: 1, c: 0, v: { f: '=1+2', v: 3, m: '3', ct: { fa: 'General', t: 'n' } } },
      ],
      hyperlink: {
        '0_0': { linkType: 'webpage', linkAddress: 'https://example.org/sum?x=1&y=2', linkTooltip: 'External sum tip' } as NonNullable<Sheet['hyperlink']>[string],
        '1_0': { linkType: 'cellrange', linkAddress: "'Sales Q1'!B2", linkTooltip: 'Internal sum tip' } as NonNullable<Sheet['hyperlink']>[string],
      },
    },
    {
      name: 'Sales Q1',
      id: 'calc_1',
      order: 1,
      status: 0,
      row: 84,
      column: 60,
      celldata: [{ r: 1, c: 1, v: { v: 'Target', m: 'Target' } }],
    },
  ]
  const formulaExportedBuf = await sheetsToXlsxBuffer(formulaSheets)
  const formulaZip = await JSZip.loadAsync(formulaExportedBuf)
  const formulaSheetXml = await formulaZip.file('xl/worksheets/sheet1.xml')?.async('string')
  const formulaRelsXml = await formulaZip.file('xl/worksheets/_rels/sheet1.xml.rels')?.async('string')
  assert.ok(formulaSheetXml && formulaRelsXml)
  assert.match(formulaSheetXml, /<c r="A1"[^>]*><f>1\+2<\/f><v>3<\/v><\/c>/)
  assert.match(formulaSheetXml, /<c r="A2"[^>]*><f>1\+2<\/f><v>3<\/v><\/c>/)
  assert.match(formulaSheetXml, /<hyperlink ref="A1" r:id="rId\d+" tooltip="External sum tip"\/>/)
  assert.match(formulaSheetXml, /<hyperlink ref="A2" location="&apos;Sales Q1&apos;!B2" tooltip="Internal sum tip"\/>/)
  assert.match(formulaRelsXml, /Target="https:\/\/example\.org\/sum\?x=1&amp;y=2"[^>]*TargetMode="External"/)

  const formulaReimported = await xlsxBufferToSheets(formulaExportedBuf)
  const fA1 = formulaReimported[0].celldata?.find((cell) => cell.r === 0 && cell.c === 0)?.v
  const fA2 = formulaReimported[0].celldata?.find((cell) => cell.r === 1 && cell.c === 0)?.v
  assert.equal(fA1?.f, '=1+2')
  assert.equal(fA1?.v, 3)
  assert.equal(fA1?.m, '3')
  assert.deepEqual(formulaReimported[0].hyperlink?.['0_0'], { linkType: 'webpage', linkAddress: 'https://example.org/sum?x=1&y=2', linkTooltip: 'External sum tip' })
  assert.equal(fA2?.f, '=1+2')
  assert.equal(fA2?.v, 3)
  assert.equal(fA2?.m, '3')
  assert.deepEqual(formulaReimported[0].hyperlink?.['1_0'], { linkType: 'cellrange', linkAddress: "'Sales Q1'!B2", linkTooltip: 'Internal sum tip' })
  const richWb = new ExcelJS.Workbook()
  const richWs = richWb.addWorksheet('RichLinks')
  richWs.getCell('A1').value = {
    richText: [
      { text: 'Visit ', font: { bold: true } },
      { text: 'Docs', font: { color: { argb: 'FF0000FF' } } },
    ],
  }
  const richBaseBuf = asArrayBuffer((await richWb.xlsx.writeBuffer()) as ArrayBuffer | Uint8Array)
  const richZip = await JSZip.loadAsync(richBaseBuf)
  const richSheetXml = await richZip.file('xl/worksheets/sheet1.xml')?.async('string')
  assert.ok(richSheetXml)
  const richPatchedXml = richSheetXml.replace(
    /<pageMargins\b/i,
    '<hyperlinks><hyperlink ref="A1" r:id="rId1" tooltip="Open docs"/></hyperlinks><pageMargins',
  )
  richZip.file('xl/worksheets/sheet1.xml', richPatchedXml)
  richZip.file(
    'xl/worksheets/_rels/sheet1.xml.rels',
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
      + '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
      + '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink" Target="https://example.org/docs" TargetMode="External"/>'
      + '</Relationships>',
  )
  const richInputBuf = await richZip.generateAsync({ type: 'arraybuffer' })
  const richImported = await xlsxBufferToSheets(richInputBuf)
  const richCell = richImported[0].celldata?.find((cell) => cell.r === 0 && cell.c === 0)?.v
  assert.equal(richCell?.v, 'Visit Docs')
  assert.equal(typeof richCell?.m, 'string')
  assert.equal(richCell?.m, 'Visit Docs')
  assert.equal(richCell?.ct?.t, 'inlineStr')
  assert.equal(richCell?.ct?.s?.length, 2)
  assert.equal(richCell?.ct?.s?.[0]?.v, 'Visit ')
  assert.equal(richCell?.ct?.s?.[0]?.bl, 1)
  assert.equal(richCell?.ct?.s?.[1]?.v, 'Docs')
  assert.equal(richCell?.ct?.s?.[1]?.fc, '#0000FF')
  assert.deepEqual(richImported[0].hyperlink?.['0_0'], {
    linkType: 'webpage',
    linkAddress: 'https://example.org/docs',
    linkTooltip: 'Open docs',
  })

  // Re-export rich-text external hyperlink and verify runs + hyperlink + tooltip survive round-trip.
  const richExportedBuf = await sheetsToXlsxBuffer(richImported)
  const richReimported = await xlsxBufferToSheets(richExportedBuf)
  const richReCell = richReimported[0].celldata?.find((cell) => cell.r === 0 && cell.c === 0)?.v
  assert.equal(richReCell?.v, 'Visit Docs')
  assert.equal(richReCell?.ct?.t, 'inlineStr')
  assert.equal(richReCell?.ct?.s?.length, 2)
  assert.equal(richReCell?.ct?.s?.[0]?.v, 'Visit ')
  assert.equal(richReCell?.ct?.s?.[0]?.bl, 1)
  assert.equal(richReCell?.ct?.s?.[1]?.v, 'Docs')
  assert.equal(richReCell?.ct?.s?.[1]?.fc, '#0000FF')
  assert.deepEqual(richReimported[0].hyperlink?.['0_0'], {
    linkType: 'webpage',
    linkAddress: 'https://example.org/docs',
    linkTooltip: 'Open docs',
  })
}

async function assertPageSetupAndHeaderFooterRoundtrip(): Promise<void> {
  const wb = new ExcelJS.Workbook()
  const ws = wb.addWorksheet('PrintReport')
  ws.getCell('A1').value = 'Quarter'
  ws.getCell('B1').value = 'Revenue'
  ws.getCell('C1').value = 'Margin'
  ws.getCell('A2').value = 'Q1'
  ws.getCell('B2').value = 125000
  ws.getCell('C2').value = 0.24

  ws.pageSetup = {
    orientation: 'landscape',
    paperSize: 9,
    fitToPage: true,
    fitToWidth: 1,
    fitToHeight: 2,
    scale: 85,
    margins: { left: 0.5, right: 0.5, top: 0.75, bottom: 0.75, header: 0.3, footer: 0.3 },
    printArea: 'A1:C5',
    printTitlesRow: '1:1',
    printTitlesColumn: 'A:A',
    pageOrder: 'overThenDown',
    blackAndWhite: true,
    horizontalCentered: true,
    verticalCentered: false,
    showGridLines: true,
    showRowColHeaders: true,
  }
  ws.headerFooter = {
    differentFirst: true,
    differentOddEven: true,
    oddHeader: '&CQuarterly Financial Summary',
    oddFooter: '&LConfidential&RPage &P of &N',
    evenHeader: '&CEven Page Header',
    evenFooter: '&REven Footer',
    firstHeader: '&CCover Header',
    firstFooter: '&LFirst Page Footer',
  }

  const initialBuf = Uint8Array.from(new Uint8Array(await wb.xlsx.writeBuffer())).buffer
  const imported = await xlsxBufferToSheets(initialBuf)
  assert.equal(imported.length, 1)

  const sheetMeta = imported[0] as Sheet & {
    pageSetup?: Record<string, unknown>
    headerFooter?: Record<string, unknown>
  }
  assert.equal(sheetMeta.pageSetup?.orientation, 'landscape')
  assert.equal(sheetMeta.pageSetup?.paperSize, 9)
  assert.equal(sheetMeta.pageSetup?.fitToPage, true)
  assert.equal(sheetMeta.pageSetup?.fitToWidth, 1)
  assert.equal(sheetMeta.pageSetup?.fitToHeight, 2)
  assert.equal(sheetMeta.pageSetup?.printArea, 'A1:C5')
  assert.equal(sheetMeta.pageSetup?.printTitlesRow, '1:1')
  assert.equal(sheetMeta.pageSetup?.printTitlesColumn, 'A:A')
  assert.equal(sheetMeta.pageSetup?.useFirstPageNumber, undefined, 'plain sheet must not persist useFirstPageNumber')
  assert.equal(sheetMeta.pageSetup?.firstPageNumber, undefined, 'plain sheet must not persist firstPageNumber')
  assert.equal(sheetMeta.pageSetup?.copies, undefined, 'default copies=1 must not persist')
  assert.equal(sheetMeta.headerFooter?.oddHeader, '&CQuarterly Financial Summary')
  assert.equal(sheetMeta.headerFooter?.oddFooter, '&LConfidential&RPage &P of &N')
  assert.equal(sheetMeta.headerFooter?.differentFirst, true)
  assert.equal(sheetMeta.headerFooter?.differentOddEven, true)
  const exportedBuf = await sheetsToXlsxBuffer(imported)
  const exportedXml = await (await JSZip.loadAsync(exportedBuf)).file('xl/worksheets/sheet1.xml')!.async('string')
  assert.doesNotMatch(exportedXml, /\buseFirstPageNumber="1"/, 'must not emit spurious useFirstPageNumber="1"')
  const reopenedWb = new ExcelJS.Workbook()
  await reopenedWb.xlsx.load(exportedBuf)
  const reopenedWs = reopenedWb.getWorksheet('PrintReport')
  assert.ok(reopenedWs)

  assert.equal(reopenedWs.pageSetup.orientation, 'landscape')
  assert.equal(reopenedWs.pageSetup.paperSize, 9)
  assert.equal(reopenedWs.pageSetup.fitToPage, true)
  assert.equal(reopenedWs.pageSetup.fitToWidth, 1)
  assert.equal(reopenedWs.pageSetup.fitToHeight, 2)
  assert.equal(reopenedWs.pageSetup.scale, 85)
  assert.deepEqual(reopenedWs.pageSetup.margins, {
    left: 0.5, right: 0.5, top: 0.75, bottom: 0.75, header: 0.3, footer: 0.3,
  })
  assert.equal(reopenedWs.pageSetup.printArea, 'A1:C5')
  assert.equal(reopenedWs.pageSetup.printTitlesRow, '1:1')
  assert.equal(reopenedWs.pageSetup.printTitlesColumn, 'A:A')
  assert.equal(reopenedWs.pageSetup.pageOrder, 'overThenDown')
  assert.equal(reopenedWs.pageSetup.blackAndWhite, true)
  assert.equal(reopenedWs.pageSetup.horizontalCentered, true)
  assert.equal(reopenedWs.pageSetup.verticalCentered, false)
  assert.equal(reopenedWs.pageSetup.showGridLines, true)
  assert.equal(reopenedWs.pageSetup.showRowColHeaders, true)

  assert.equal(reopenedWs.headerFooter.differentFirst, true)
  assert.equal(reopenedWs.headerFooter.differentOddEven, true)
  assert.equal(reopenedWs.headerFooter.oddHeader, '&CQuarterly Financial Summary')
  assert.equal(reopenedWs.headerFooter.oddFooter, '&LConfidential&RPage &P of &N')
  assert.equal(reopenedWs.headerFooter.evenHeader, '&CEven Page Header')
  assert.equal(reopenedWs.headerFooter.evenFooter, '&REven Footer')
  assert.equal(reopenedWs.headerFooter.firstHeader, '&CCover Header')
  assert.equal(reopenedWs.headerFooter.firstFooter, '&LFirst Page Footer')
}

async function assertHighOrderCfAndX14CrossSheetRoundtrip(): Promise<void> {
  // Cases 1-3: iconSet formula cfvo + gte, aboveAverage equalAverage/stdDev + controls, stopIfTrue + non-increasing priority.
  const baseWb = new ExcelJS.Workbook()
  const baseWs = baseWb.addWorksheet('HighOrderCF')
  for (let row = 2; row <= 6; row += 1) {
    baseWs.getCell(`A${row}`).value = row * 10
    baseWs.getCell(`B${row}`).value = row * 20
    baseWs.getCell(`C${row}`).value = row * 5
    baseWs.getCell(`D${row}`).value = row * 15
    baseWs.getCell(`E${row}`).value = row * 30
  }
  baseWs.getCell('D2').value = 35
  // Seed a dummy rule so ExcelJS generates valid dxfs in styles.xml.
  baseWs.addConditionalFormatting({
    ref: 'A2:A6',
    rules: [{
      type: 'cellIs',
      operator: 'greaterThan',
      priority: 1,
      formulae: ['0'],
      style: {
        font: { color: { argb: 'FF9C0006' } },
        fill: { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFFFC7CE' }, bgColor: { argb: 'FFFFC7CE' } },
      },
    }],
  })
  const baseZip = await JSZip.loadAsync((await baseWb.xlsx.writeBuffer()) as ArrayBuffer)
  const baseSheetXml = await baseZip.file('xl/worksheets/sheet1.xml')!.async('string')
  baseZip.file(
    'xl/worksheets/sheet1.xml',
    baseSheetXml.replace(
      /<conditionalFormatting\b[^>]*>[\s\S]*?<\/conditionalFormatting>/,
      '<conditionalFormatting sqref="A2:A6">'
        + '<cfRule type="iconSet" priority="1">'
        + '<iconSet iconSet="3TrafficLights1">'
        + '<cfvo type="percent" val="0"/>'
        + '<cfvo type="formula" val="=$D$2" gte="0"/>'
        + '<cfvo type="percent" val="67"/>'
        + '</iconSet>'
        + '</cfRule>'
        + '</conditionalFormatting>'
        + '<conditionalFormatting sqref="B2:B6">'
        + '<cfRule type="aboveAverage" dxfId="0" priority="2" aboveAverage="1" equalAverage="1" stdDev="1"/>'
        + '</conditionalFormatting>'
        + '<conditionalFormatting sqref="C2:C6">'
        + '<cfRule type="aboveAverage" dxfId="0" priority="3" aboveAverage="0"/>'
        + '</conditionalFormatting>'
        + '<conditionalFormatting sqref="D2:D6">'
        + '<cfRule type="aboveAverage" dxfId="0" priority="5"/>'
        + '</conditionalFormatting>'
        + '<conditionalFormatting sqref="E2:E6">'
        + '<cfRule type="cellIs" dxfId="0" priority="10" stopIfTrue="1" operator="greaterThan"><formula>100</formula></cfRule>'
        + '<cfRule type="cellIs" dxfId="0" priority="4" stopIfTrue="1" operator="greaterThan"><formula>50</formula></cfRule>'
        + '</conditionalFormatting>',
    ),
  )

  const importedHighOrder = await xlsxBufferToSheets(await baseZip.generateAsync({ type: 'arraybuffer' }))
  // Edit an unrelated cell before saving.
  importedHighOrder[0].celldata = [
    ...(importedHighOrder[0].celldata ?? []),
    { r: 0, c: 25, v: { v: 'unrelated-edit', m: 'unrelated-edit' } },
  ]
  const exportedHighOrderBuf = await sheetsToXlsxBuffer(importedHighOrder)
  const exportedHighOrderXml = await (await JSZip.loadAsync(exportedHighOrderBuf))
    .file('xl/worksheets/sheet1.xml')!
    .async('string')

  // Case 1 assertions: formula cfvo val and gte="0" preserved, never empty <cfvo type="formula"/>.
  assert.ok(
    exportedHighOrderXml.includes('<cfvo type="formula" val="=$D$2" gte="0"/>'),
    `expected formula cfvo with val and gte="0", got: ${exportedHighOrderXml}`,
  )
  assert.ok(
    !exportedHighOrderXml.includes('<cfvo type="formula"/>'),
    'exported XML must never emit empty <cfvo type="formula"/>',
  )

  // Case 2 assertions: aboveAverage equalAverage="1" and stdDev="1" preserved, controls intact.
  const b2BlockMatch = /<conditionalFormatting sqref="B2:B6">([\s\S]*?)<\/conditionalFormatting>/.exec(exportedHighOrderXml)
  assert.ok(b2BlockMatch, 'missing B2:B6 aboveAverage block')
  assert.ok(b2BlockMatch[1].includes('equalAverage="1"'), 'missing equalAverage="1" on B2:B6')
  assert.ok(b2BlockMatch[1].includes('stdDev="1"'), 'missing stdDev="1" on B2:B6')

  const c2BlockMatch = /<conditionalFormatting sqref="C2:C6">([\s\S]*?)<\/conditionalFormatting>/.exec(exportedHighOrderXml)
  assert.ok(c2BlockMatch, 'missing C2:C6 belowAverage block')
  assert.ok(c2BlockMatch[1].includes('aboveAverage="0"'), 'missing aboveAverage="0" on C2:C6')
  assert.ok(!c2BlockMatch[1].includes('equalAverage='), 'unexpected equalAverage on C2:C6')
  assert.ok(!c2BlockMatch[1].includes('stdDev='), 'unexpected stdDev on C2:C6')

  const d2BlockMatch = /<conditionalFormatting sqref="D2:D6">([\s\S]*?)<\/conditionalFormatting>/.exec(exportedHighOrderXml)
  assert.ok(d2BlockMatch, 'missing D2:D6 default aboveAverage block')
  assert.ok(!d2BlockMatch[1].includes('aboveAverage="0"'), 'unexpected aboveAverage="0" on D2:D6')
  assert.ok(!d2BlockMatch[1].includes('equalAverage='), 'unexpected equalAverage on D2:D6')
  assert.ok(!d2BlockMatch[1].includes('stdDev='), 'unexpected stdDev on D2:D6')

  // Case 3 assertions: both E2:E6 cellIs rules preserve stopIfTrue="1" and relative priority order (4 < 10).
  const e2Matches = Array.from(
    exportedHighOrderXml.matchAll(/<conditionalFormatting sqref="E2:E6">([\s\S]*?)<\/conditionalFormatting>/g),
  ).map((match) => match[1])
  assert.ok(e2Matches.length >= 1, 'missing E2:E6 conditionalFormatting blocks')
  const e2RulesXml = e2Matches.join('')
  const rule100Match = /<cfRule\b([^>]*?)><formula>100<\/formula><\/cfRule>/.exec(e2RulesXml)
  const rule50Match = /<cfRule\b([^>]*?)><formula>50<\/formula><\/cfRule>/.exec(e2RulesXml)
  assert.ok(rule100Match, 'missing E2:E6 rule for >100')
  assert.ok(rule50Match, 'missing E2:E6 rule for >50')
  assert.ok(rule100Match[1].includes('stopIfTrue="1"'), 'missing stopIfTrue="1" on >100 rule')
  assert.ok(rule50Match[1].includes('stopIfTrue="1"'), 'missing stopIfTrue="1" on >50 rule')
  const prio100Match = /\bpriority="(\d+)"/.exec(rule100Match[1])
  const prio50Match = /\bpriority="(\d+)"/.exec(rule50Match[1])
  assert.ok(prio100Match && prio50Match, 'missing priority attributes on E2:E6 rules')
  assert.ok(
    Number(prio50Match[1]) < Number(prio100Match[1]),
    `expected priority of >50 (${prio50Match[1]}) < priority of >100 (${prio100Match[1]})`,
  )

  // Case 4: x14:conditionalFormattings cross-sheet formula rule + inline x14:dxf alongside x14:iconSet 3Triangles & top10.
  const x14Wb = new ExcelJS.Workbook()
  const dataWs = x14Wb.addWorksheet('Data')
  const refWs = x14Wb.addWorksheet('Ref')
  refWs.getCell('B2').value = 50
  for (let row = 2; row <= 6; row += 1) {
    dataWs.getCell(`B${row}`).value = row * 15
    dataWs.getCell(`F${row}`).value = row * 10
    dataWs.getCell(`G${row}`).value = row * 20
  }
  dataWs.addConditionalFormatting({
    ref: 'F2:F6',
    rules: [{
      type: 'top10',
      priority: 2,
      rank: 3,
      percent: false,
      bottom: false,
      style: {
        font: { color: { argb: 'FF006100' } },
        fill: { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFC6EFCE' }, bgColor: { argb: 'FFC6EFCE' } },
      },
    }],
  })
  dataWs.addConditionalFormatting({
    ref: 'G2:G6',
    rules: [{
      type: 'iconSet',
      priority: 3,
      iconSet: '3Triangles',
      cfvo: [
        { type: 'percent', value: 0 },
        { type: 'percent', value: 33 },
        { type: 'percent', value: 67 },
      ],
    }],
  })
  const x14Zip = await JSZip.loadAsync((await x14Wb.xlsx.writeBuffer()) as ArrayBuffer)
  const x14SheetXml = await x14Zip.file('xl/worksheets/sheet1.xml')!.async('string')
  const crossSheetX14Xml = '<x14:conditionalFormatting xmlns:xm="http://schemas.microsoft.com/office/excel/2006/main">'
    + '<x14:cfRule type="expression" priority="1" stopIfTrue="1" id="{11111111-2222-3333-4444-555555555555}">'
    + '<xm:f>B2&gt;Ref!$B$2</xm:f>'
    + '<x14:dxf>'
    + '<font><color rgb="FF9C0006"/></font>'
    + '<fill><patternFill patternType="solid"><bgColor rgb="FFFFC7CE"/></patternFill></fill>'
    + '</x14:dxf>'
    + '</x14:cfRule>'
    + '<xm:sqref>B2:B6</xm:sqref>'
    + '</x14:conditionalFormatting>'
  assert.ok(x14SheetXml.includes('</x14:conditionalFormattings>'), 'expected 3Triangles x14 block in fixture')
  x14Zip.file(
    'xl/worksheets/sheet1.xml',
    x14SheetXml.replace('</x14:conditionalFormattings>', () => `${crossSheetX14Xml}</x14:conditionalFormattings>`),
  )

  const importedX14Sheets = await xlsxBufferToSheets(await x14Zip.generateAsync({ type: 'arraybuffer' }))
  const dataRules = (importedX14Sheets[0].luckysheet_conditionformat_save ?? []) as Array<{
    type?: string
    conditionName?: string
    conditionValue?: string[]
    format?: { textColor: string | null; cellColor: string | null }
    _xlsxIconSet?: string
  }>
  assert.equal(dataRules.length, 3, `expected 3 rules (top10, 3Triangles, x14 cross-sheet), got ${dataRules.length}`)
  const crossSheetRule = dataRules.find((rule) => rule.conditionValue?.[0]?.includes('B2>Ref!$B$2'))
  assert.ok(crossSheetRule, 'missing imported x14 cross-sheet formula rule')
  assert.equal(crossSheetRule.format?.textColor, '#9C0006')
  assert.equal(crossSheetRule.format?.cellColor, '#FFC7CE')

  // Edit an unrelated cell on Data and export.
  importedX14Sheets[0].celldata = [
    ...(importedX14Sheets[0].celldata ?? []),
    { r: 0, c: 10, v: { v: 'edited', m: 'edited' } },
  ]
  const exportedX14Buf = await sheetsToXlsxBuffer(importedX14Sheets)
  const exportedX14Xml = await (await JSZip.loadAsync(exportedX14Buf))
    .file('xl/worksheets/sheet1.xml')!
    .async('string')
  assert.ok(exportedX14Xml.includes('<x14:conditionalFormattings>'), 'missing <x14:conditionalFormattings> in export')
  assert.ok(exportedX14Xml.includes('<xm:f>B2&gt;Ref!$B$2</xm:f>'), 'missing cross-sheet <xm:f> in export')
  assert.ok(exportedX14Xml.includes('<x14:dxf>'), 'missing inline <x14:dxf> in export')
  assert.ok(exportedX14Xml.includes('iconSet="3Triangles"'), '3Triangles x14:iconSet regressed')
  assert.ok(exportedX14Xml.includes('type="top10"') && exportedX14Xml.includes('rank="3"'), 'top10 control regressed')

  // Second round-trip verifies idempotency.
  const reimportedX14Sheets = await xlsxBufferToSheets(exportedX14Buf)
  const reDataRules = (reimportedX14Sheets[0].luckysheet_conditionformat_save ?? []) as Array<{
    conditionValue?: string[]
    format?: { textColor: string | null; cellColor: string | null }
    _xlsxIconSet?: string
  }>
  assert.equal(reDataRules.length, 3)
  const reCrossSheetRule = reDataRules.find((rule) => rule.conditionValue?.[0]?.includes('B2>Ref!$B$2'))
  assert.ok(reCrossSheetRule, 'x14 cross-sheet rule lost on second round-trip')
  assert.equal(reCrossSheetRule.format?.textColor, '#9C0006')
  assert.equal(reCrossSheetRule.format?.cellColor, '#FFC7CE')
  assert.ok(reDataRules.some((rule) => rule._xlsxIconSet === '3Triangles'), '3Triangles lost on second round-trip')

  // Standalone x14-only sheet (no pre-existing <extLst> or main <conditionalFormatting>).
  const soloWb = new ExcelJS.Workbook()
  const soloDataWs = soloWb.addWorksheet('SoloData')
  const soloRefWs = soloWb.addWorksheet('SoloRef')
  soloDataWs.getCell('B2').value = 80
  soloRefWs.getCell('B2').value = 50
  const soloZip = await JSZip.loadAsync((await soloWb.xlsx.writeBuffer()) as ArrayBuffer)
  const soloXml = await soloZip.file('xl/worksheets/sheet1.xml')!.async('string')
  const soloExtLst = '<extLst><ext uri="{78C0D931-6437-407d-A8EE-F0AAD7539E65}" xmlns:x14="http://schemas.microsoft.com/office/spreadsheetml/2009/9/main">'
    + '<x14:conditionalFormattings>'
    + crossSheetX14Xml
    + '</x14:conditionalFormattings></ext></extLst>'
  soloZip.file('xl/worksheets/sheet1.xml', soloXml.replace('</worksheet>', () => `${soloExtLst}</worksheet>`))
  const soloImported = await xlsxBufferToSheets(await soloZip.generateAsync({ type: 'arraybuffer' }))
  const soloExportedBuf = await sheetsToXlsxBuffer(soloImported)
  const soloExportedXml = await (await JSZip.loadAsync(soloExportedBuf))
    .file('xl/worksheets/sheet1.xml')!
    .async('string')
  assert.ok(soloExportedXml.includes('xmlns:x14='), 'missing xmlns:x14 on standalone x14 worksheet')
  assert.ok(soloExportedXml.includes('xmlns:xm='), 'missing xmlns:xm on standalone x14 worksheet')
  assert.ok(soloExportedXml.includes('<x14:conditionalFormattings>'), 'missing <x14:conditionalFormattings> on standalone sheet')
  assert.ok(soloExportedXml.includes('<xm:f>B2&gt;Ref!$B$2</xm:f>'), 'missing <xm:f> on standalone sheet')
}

async function assertUnmodeledOoxmlPartsPreservationRoundtrip() {
  const wb = new ExcelJS.Workbook()
  const salesSheet = wb.addWorksheet('Sales')
  salesSheet.getCell('A1').value = 'Product'
  salesSheet.getCell('B1').value = 'Amount'
  salesSheet.getCell('A2').value = 'Widget'
  salesSheet.getCell('B2').value = 150
  salesSheet.getCell('A3').value = 'Gadget'
  salesSheet.getCell('B3').value = 250
  salesSheet.getCell('C1').value = 'Total'
  salesSheet.getCell('C2').value = { formula: 'SUM(SalesTable[Amount])', result: 400 }
  salesSheet.getCell('D2').value = { formula: '_xlfn.SORT(B2:B3)', result: 150 }
  salesSheet.getCell('F1').value = 'InitialNote'

  const summarySheet = wb.addWorksheet('PivotSummary')
  summarySheet.getCell('A1').value = 'Pivot Host'

  const rawBuf = await wb.xlsx.writeBuffer()
  const zip = await JSZip.loadAsync(rawBuf)

  // Inject 12 unmodeled OOXML parts across workbook, Sales sheet, PivotSummary sheet, and standalone chartsheet.
  const injectedParts: Record<string, string> = {
    'xl/tables/table1.xml':
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
      + '<table xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" id="1" name="SalesTable" displayName="SalesTable" ref="A1:B3" totalsRowShown="0">'
      + '<autoFilter ref="A1:B3"/>'
      + '<tableColumns count="2"><tableColumn id="1" name="Product"/><tableColumn id="2" name="Amount"/></tableColumns>'
      + '</table>',
    'xl/metadata.xml':
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
      + '<metadata xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:xda="http://schemas.microsoft.com/office/spreadsheetml/2017/dynamicarray">'
      + '<metadataTypes count="1"><metadataType name="XLDAPR" minSupportedVersion="120000" copy="1" pasteAll="1" pasteValues="1" merge="1" splitFirst="1" rowColShift="1" clearFormats="1" clearComments="1" assign="1" coerce="1" cellMeta="1"/></metadataTypes>'
      + '<futureMetadata name="XLDAPR" count="1"><bk><extLst><ext uri="{bdbb8cdc-fa1e-496e-a857-3c3f30c029c3}"><xda:dynamicArrayProperties fDynamic="1" fCollapsed="0"/></ext></extLst></bk></futureMetadata>'
      + '<cellMetadata count="1"><bk><rc t="1" v="0"/></bk></cellMetadata>'
      + '</metadata>',
    'xl/pivotCache/pivotCacheDefinition1.xml':
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
      + '<pivotCacheDefinition xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" r:id="rId1" recordCount="2">'
      + '<cacheSource type="worksheet"><worksheetSource ref="A1:B3" sheet="Sales"/></cacheSource>'
      + '<cacheFields count="2"><cacheField name="Product" numFmtId="0"/><cacheField name="Amount" numFmtId="0"/></cacheFields>'
      + '</pivotCacheDefinition>',
    'xl/pivotCache/_rels/pivotCacheDefinition1.xml.rels':
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
      + '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
      + '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/pivotCacheRecords" Target="pivotCacheRecords1.xml"/>'
      + '</Relationships>',
    'xl/pivotCache/pivotCacheRecords1.xml':
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
      + '<pivotCacheRecords xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" count="2">'
      + '<r><s v="Widget"/><n v="150"/></r><r><s v="Gadget"/><n v="250"/></r>'
      + '</pivotCacheRecords>',
    'xl/pivotTables/pivotTable1.xml':
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
      + '<pivotTableDefinition xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" name="PivotTable1" cacheId="10" dataCaption="Values">'
      + '<location ref="A3:B6" firstHeaderRow="1" firstDataRow="1" firstDataCol="1"/>'
      + '</pivotTableDefinition>',
    'xl/pivotTables/_rels/pivotTable1.xml.rels':
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
      + '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
      + '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/pivotCacheDefinition" Target="../pivotCache/pivotCacheDefinition1.xml"/>'
      + '</Relationships>',
    'xl/drawings/drawing1.xml':
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
      + '<xdr:wsDr xmlns:xdr="http://schemas.openxmlformats.org/drawingml/2006/spreadsheetDrawing" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">'
      + '<xdr:twoCellAnchor><xdr:graphicFrame><a:graphic xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><a:graphicData><c:chart xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart" r:id="rId1"/></a:graphicData></a:graphic></xdr:graphicFrame></xdr:twoCellAnchor>'
      + '</xdr:wsDr>',
    'xl/drawings/_rels/drawing1.xml.rels':
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
      + '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
      + '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/chart" Target="../charts/chart1.xml"/>'
      + '</Relationships>',
    'xl/charts/chart1.xml':
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
      + '<c:chartSpace xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart"><c:chart/></c:chartSpace>',
    'xl/chartsheets/sheet1.xml':
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
      + '<chartsheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">'
      + '<sheetViews><sheetView workbookViewId="0"/></sheetViews><drawing r:id="rId1"/>'
      + '</chartsheet>',
    'xl/chartsheets/_rels/sheet1.xml.rels':
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
      + '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
      + '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/drawing" Target="../drawings/drawing1.xml"/>'
      + '</Relationships>',
  }
  for (const [partPath, xml] of Object.entries(injectedParts)) {
    zip.file(partPath, xml)
  }

  // Wire workbook.xml.rels and workbook.xml with metadata, pivotCache, and standalone chartsheet.
  let workbookRelsXml = await zip.file('xl/_rels/workbook.xml.rels')!.async('string')
  workbookRelsXml = workbookRelsXml.replace(
    '</Relationships>',
    '<Relationship Id="rId90" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/sheetMetadata" Target="metadata.xml"/>'
    + '<Relationship Id="rId91" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/pivotCacheDefinition" Target="pivotCache/pivotCacheDefinition1.xml"/>'
    + '<Relationship Id="rId92" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/chartsheet" Target="chartsheets/sheet1.xml"/>'
    + '</Relationships>',
  )
  zip.file('xl/_rels/workbook.xml.rels', workbookRelsXml)

  let workbookXml = await zip.file('xl/workbook.xml')!.async('string')
  workbookXml = workbookXml.replace(
    '</sheets>',
    '<sheet name="ChartSummary" sheetId="99" r:id="rId92"/></sheets>',
  )
  workbookXml = workbookXml.replace(
    '</workbook>',
    '<pivotCaches><pivotCache cacheId="10" r:id="rId91"/></pivotCaches></workbook>',
  )
  zip.file('xl/workbook.xml', workbookXml)

  // Wire Sales (sheet1.xml): cm="1" on D2, <drawing r:id="rId2"/>, <tableParts count="1"><tablePart r:id="rId1"/></tableParts>.
  let sheet1Xml = await zip.file('xl/worksheets/sheet1.xml')!.async('string')
  sheet1Xml = sheet1Xml.replace('<c r="D2"', '<c r="D2" cm="1"')
  if (!sheet1Xml.includes('xmlns:r=')) {
    sheet1Xml = sheet1Xml.replace('<worksheet ', '<worksheet xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" ')
  }
  sheet1Xml = sheet1Xml.replace(
    '</worksheet>',
    '<drawing r:id="rId2"/><tableParts count="1"><tablePart r:id="rId1"/></tableParts></worksheet>',
  )
  zip.file('xl/worksheets/sheet1.xml', sheet1Xml)
  zip.file(
    'xl/worksheets/_rels/sheet1.xml.rels',
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
    + '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
    + '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/table" Target="../tables/table1.xml"/>'
    + '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/drawing" Target="../drawings/drawing1.xml"/>'
    + '</Relationships>',
  )

  // Wire PivotSummary (sheet2.xml) to pivotTable1.xml.
  zip.file(
    'xl/worksheets/_rels/sheet2.xml.rels',
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
    + '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
    + '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/pivotTable" Target="../pivotTables/pivotTable1.xml"/>'
    + '</Relationships>',
  )

  // Wire [Content_Types].xml Overrides.
  let contentTypesXml = await zip.file('[Content_Types].xml')!.async('string')
  contentTypesXml = contentTypesXml.replace(
    '</Types>',
    '<Override PartName="/xl/tables/table1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.table+xml"/>'
    + '<Override PartName="/xl/metadata.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheetMetadata+xml"/>'
    + '<Override PartName="/xl/pivotCache/pivotCacheDefinition1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.pivotCacheDefinition+xml"/>'
    + '<Override PartName="/xl/pivotCache/pivotCacheRecords1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.pivotCacheRecords+xml"/>'
    + '<Override PartName="/xl/pivotTables/pivotTable1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.pivotTable+xml"/>'
    + '<Override PartName="/xl/drawings/drawing1.xml" ContentType="application/vnd.openxmlformats-officedocument.drawing+xml"/>'
    + '<Override PartName="/xl/charts/chart1.xml" ContentType="application/vnd.openxmlformats-officedocument.drawingml.chart+xml"/>'
    + '<Override PartName="/xl/chartsheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.chartsheet+xml"/>'
    + '</Types>',
  )
  zip.file('[Content_Types].xml', contentTypesXml)

  const fixtureBuffer = await zip.generateAsync({ type: 'arraybuffer' })

  // 1. Import and verify unified detection + lossless snapshot capture.
  const imported = await xlsxBufferToSheetsWithMetadata(fixtureBuffer)
  assert.equal(imported.hasUnmodeledParts, true)
  assert.equal(imported.counts.pivotTables, 1)
  assert.equal(imported.counts.tables, 1)
  assert.equal(imported.counts.dynamicArrayMetadata, 1)
  assert.equal(imported.counts.embeddedCharts, 1)
  assert.equal(imported.counts.drawings, 1)
  assert.equal(imported.counts.chartSheets, 1)
  assert.ok(imported.workbookMetadata?.preservedParts)
  assert.equal(imported.workbookMetadata.preservedParts.preservationTruncated, false)

  // 2. Edit an unrelated cell (F1 on Sales) and export.
  const salesFortune = imported.sheets.find((sheet) => sheet.name === 'Sales')
  assert.ok(salesFortune)
  const f1Cell = salesFortune.celldata?.find((cell) => cell.r === 0 && cell.c === 5)
  assert.ok(f1Cell?.v)
  f1Cell.v.v = 'EditedNote'
  f1Cell.v.m = 'EditedNote'

  const { buffer: exportedBuf, preservationReport } = await sheetsToXlsxBufferWithReport(
    imported.sheets,
    { workbookMetadata: imported.workbookMetadata },
  )
  assert.equal(preservationReport.hasUnmodeledParts, true)
  assert.equal(preservationReport.canPreserveLosslessly, true)
  assert.equal(preservationReport.degradedReasons.length, 0)

  // 3. Verify all 12 unmodeled OOXML parts, rels, workbook.xml, sheet XMLs, and [Content_Types].xml survived intact.
  const exportedZip = await JSZip.loadAsync(exportedBuf)
  for (const partPath of Object.keys(injectedParts)) {
    assert.ok(exportedZip.file(partPath), `Exported XLSX must preserve ${partPath}`)
  }

  const exportedWbXml = await exportedZip.file('xl/workbook.xml')!.async('string')
  const exportedWbRelsXml = await exportedZip.file('xl/_rels/workbook.xml.rels')!.async('string')
  const exportedContentTypes = await exportedZip.file('[Content_Types].xml')!.async('string')
  const exportedSheet1Xml = await exportedZip.file('xl/worksheets/sheet1.xml')!.async('string')
  const exportedSheet1Rels = await exportedZip.file('xl/worksheets/_rels/sheet1.xml.rels')!.async('string')
  const exportedSheet2Rels = await exportedZip.file('xl/worksheets/_rels/sheet2.xml.rels')!.async('string')

  assert.match(exportedWbXml, /<pivotCaches>[\s\S]*<pivotCache\b[^>]*cacheId="10"[^>]*r:id="rId\d+"/)
  assert.match(exportedWbXml, /<sheet\b[^>]*name="ChartSummary"[^>]*r:id="rId\d+"/)
  assert.match(exportedWbRelsXml, /Target="metadata\.xml"/)
  assert.match(exportedWbRelsXml, /Target="pivotCache\/pivotCacheDefinition1\.xml"/)
  assert.match(exportedWbRelsXml, /Target="chartsheets\/sheet1\.xml"/)
  assert.match(exportedSheet1Xml, /<tableParts\b[^>]*>[\s\S]*<tablePart\b[^>]*r:id="rId\d+"/)
  assert.match(exportedSheet1Xml, /<drawing\b[^>]*r:id="rId\d+"/)
  assert.match(exportedSheet1Xml, /<c\b[^>]*r="D2"[^>]*cm="1"/)
  assert.match(exportedSheet1Rels, /Target="\.\.\/tables\/table1\.xml"/)
  assert.match(exportedSheet1Rels, /Target="\.\.\/drawings\/drawing1\.xml"/)
  assert.match(exportedSheet2Rels, /Target="\.\.\/pivotTables\/pivotTable1\.xml"/)
  assert.match(exportedContentTypes, /PartName="\/xl\/tables\/table1\.xml"/)
  assert.match(exportedContentTypes, /PartName="\/xl\/metadata\.xml"/)
  assert.match(exportedContentTypes, /PartName="\/xl\/pivotTables\/pivotTable1\.xml"/)
  assert.match(exportedContentTypes, /PartName="\/xl\/pivotCache\/pivotCacheDefinition1\.xml"/)
  assert.match(exportedContentTypes, /PartName="\/xl\/charts\/chart1\.xml"/)
  assert.match(exportedContentTypes, /PartName="\/xl\/chartsheets\/sheet1\.xml"/)

  // 4. Re-import exported workbook and confirm edited cell + structured table formula + all unmodeled parts survive.
  const reimported = await xlsxBufferToSheetsWithMetadata(exportedBuf)
  const reimportedSales = reimported.sheets.find((sheet) => sheet.name === 'Sales')
  assert.ok(reimportedSales)
  const reimportedF1 = reimportedSales.celldata?.find((cell) => cell.r === 0 && cell.c === 5)?.v?.v
  assert.equal(reimportedF1, 'EditedNote')
  const reimportedC2 = reimportedSales.celldata?.find((cell) => cell.r === 1 && cell.c === 2)?.v?.f
  assert.equal(reimportedC2, '=SUM(SalesTable[Amount])')
  assert.equal(reimported.counts.pivotTables, 1)
  assert.equal(reimported.counts.tables, 1)
  assert.equal(reimported.counts.dynamicArrayMetadata, 1)
  assert.equal(reimported.counts.embeddedCharts, 1)
  assert.equal(reimported.counts.chartSheets, 1)

  // 5. Deleting a host sheet reports explicit degraded status (deleted-host-sheet) instead of silent stripping.
  const sheetsAfterDelete = imported.sheets.filter((sheet) => sheet.name !== 'PivotSummary')
  const deleteAssessment = evaluatePreservedPartsForExport(sheetsAfterDelete, imported.workbookMetadata)
  assert.equal(deleteAssessment.hasUnmodeledParts, true)
  assert.equal(deleteAssessment.canPreserveLosslessly, false)
  assert.ok(deleteAssessment.degradedReasons.includes('deleted-host-sheet'))
  assert.deepEqual(deleteAssessment.deletedHostSheetNames, ['PivotSummary'])
  assert.equal(deleteAssessment.atRiskCounts.pivotTables, 1)

  const deleteExport = await sheetsToXlsxBufferWithReport(sheetsAfterDelete, {
    workbookMetadata: imported.workbookMetadata,
  })
  assert.equal(deleteExport.preservationReport.canPreserveLosslessly, false)
  assert.ok(deleteExport.preservationReport.degradedReasons.includes('deleted-host-sheet'))

  // 5b. Degraded export with allowDegradedPreservation: true must prune all orphan pivot parts,
  // orphan workbook relationships, <pivotCaches>, and dangling [Content_Types].xml Overrides
  // while keeping surviving table1.xml and metadata.xml intact.
  const degradedDeleteExport = await sheetsToXlsxBufferWithReport(sheetsAfterDelete, {
    workbookMetadata: imported.workbookMetadata,
    allowDegradedPreservation: true,
  })
  assert.equal(degradedDeleteExport.preservationReport.canPreserveLosslessly, false)
  assert.ok(degradedDeleteExport.preservationReport.degradedReasons.includes('deleted-host-sheet'))
  const degradedZip = await JSZip.loadAsync(degradedDeleteExport.buffer)
  assert.equal(degradedZip.file('xl/pivotTables/pivotTable1.xml'), null)
  assert.equal(degradedZip.file('xl/pivotTables/_rels/pivotTable1.xml.rels'), null)
  assert.equal(degradedZip.file('xl/pivotCache/pivotCacheDefinition1.xml'), null)
  assert.equal(degradedZip.file('xl/pivotCache/_rels/pivotCacheDefinition1.xml.rels'), null)
  assert.equal(degradedZip.file('xl/pivotCache/pivotCacheRecords1.xml'), null)
  assert.ok(degradedZip.file('xl/tables/table1.xml'), 'Surviving table1.xml must be preserved')
  assert.ok(degradedZip.file('xl/metadata.xml'), 'Surviving metadata.xml must be preserved')

  const degradedWbXml = await degradedZip.file('xl/workbook.xml')!.async('string')
  const degradedWbRelsXml = await degradedZip.file('xl/_rels/workbook.xml.rels')!.async('string')
  const degradedContentTypes = await degradedZip.file('[Content_Types].xml')!.async('string')
  assert.doesNotMatch(degradedWbXml, /<pivotCaches\b/i)
  assert.doesNotMatch(degradedWbRelsXml, /pivotCache/i)
  assert.doesNotMatch(degradedContentTypes, /pivotTable1\.xml/i)
  assert.doesNotMatch(degradedContentTypes, /pivotCacheDefinition1\.xml/i)
  assert.doesNotMatch(degradedContentTypes, /pivotCacheRecords1\.xml/i)
  const overrideRe = /<Override\b[^>]*PartName="([^"]+)"/gi
  let overrideMatch: RegExpExecArray | null
  while ((overrideMatch = overrideRe.exec(degradedContentTypes)) !== null) {
    const partPath = overrideMatch[1].replace(/^\/+/, '')
    assert.ok(
      degradedZip.file(partPath),
      `[Content_Types].xml Override ${overrideMatch[1]} must resolve to an existing ZIP entry`,
    )
  }

  // 6. Exceeding preserved-parts byte budget marks preservationTruncated and reports budget-exceeded.
  const truncatedImport = await xlsxBufferToSheetsWithMetadata(fixtureBuffer, {
    maxPreservedPartsBytes: 128,
  })
  assert.ok(truncatedImport.workbookMetadata?.preservedParts)
  assert.equal(truncatedImport.workbookMetadata.preservedParts.preservationTruncated, true)
  const budgetAssessment = evaluatePreservedPartsForExport(
    truncatedImport.sheets,
    truncatedImport.workbookMetadata,
  )
  assert.equal(budgetAssessment.hasUnmodeledParts, true)
  assert.equal(budgetAssessment.canPreserveLosslessly, false)
  assert.ok(budgetAssessment.degradedReasons.includes('budget-exceeded'))
  assert.equal(budgetAssessment.atRiskCounts.pivotTables, 1)
  assert.equal(budgetAssessment.atRiskCounts.tables, 1)
}

async function assertPreservedPartsOrphanPruningAndRenameSync(): Promise<void> {
  // Scenario A: Shared pivot cache boundary (PivotA & PivotB share pivotCacheDefinition1.xml).
  const sharedWb = new ExcelJS.Workbook()
  const dataWs = sharedWb.addWorksheet('Data')
  dataWs.getCell('A1').value = 'Category'
  dataWs.getCell('B1').value = 'Value'
  dataWs.getCell('A2').value = 'Alpha'
  dataWs.getCell('B2').value = 10
  dataWs.getCell('A3').value = 'Beta'
  dataWs.getCell('B3').value = 20
  const pivotAWs = sharedWb.addWorksheet('PivotA')
  pivotAWs.getCell('A1').value = 'Pivot A'
  const pivotBWs = sharedWb.addWorksheet('PivotB')
  pivotBWs.getCell('A1').value = 'Pivot B'

  const sharedRawBuf = asArrayBuffer((await sharedWb.xlsx.writeBuffer()) as ArrayBuffer | Uint8Array)
  const sharedZip = await JSZip.loadAsync(sharedRawBuf)

  sharedZip.file(
    'xl/pivotCache/pivotCacheDefinition1.xml',
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
    + '<pivotCacheDefinition xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" r:id="rId1" recordCount="2">'
    + '<cacheSource type="worksheet"><worksheetSource ref="A1:B3" sheet="Data"/></cacheSource>'
    + '<cacheFields count="2"><cacheField name="Category" numFmtId="0"/><cacheField name="Value" numFmtId="0"/></cacheFields>'
    + '</pivotCacheDefinition>',
  )
  sharedZip.file(
    'xl/pivotCache/_rels/pivotCacheDefinition1.xml.rels',
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
    + '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
    + '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/pivotCacheRecords" Target="pivotCacheRecords1.xml"/>'
    + '</Relationships>',
  )
  sharedZip.file(
    'xl/pivotCache/pivotCacheRecords1.xml',
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
    + '<pivotCacheRecords xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" count="2">'
    + '<r><s v="Alpha"/><n v="10"/></r><r><s v="Beta"/><n v="20"/></r>'
    + '</pivotCacheRecords>',
  )
  sharedZip.file(
    'xl/pivotCache/pivotCacheDefinition2.xml',
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
    + '<pivotCacheDefinition xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" recordCount="0">'
    + '<cacheSource type="worksheet"><worksheetSource name="ExternalTable1"/></cacheSource>'
    + '<cacheFields count="0"/>'
    + '</pivotCacheDefinition>',
  )
  sharedZip.file(
    'xl/pivotTables/pivotTable1.xml',
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
    + '<pivotTableDefinition xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" name="PivotTable1" cacheId="1" dataCaption="Values">'
    + '<location ref="A3:B5" firstHeaderRow="1" firstDataRow="1" firstDataCol="1"/>'
    + '</pivotTableDefinition>',
  )
  sharedZip.file(
    'xl/pivotTables/_rels/pivotTable1.xml.rels',
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
    + '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
    + '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/pivotCacheDefinition" Target="../pivotCache/pivotCacheDefinition1.xml"/>'
    + '</Relationships>',
  )
  sharedZip.file(
    'xl/pivotTables/pivotTable2.xml',
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
    + '<pivotTableDefinition xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" name="PivotTable2" cacheId="1" dataCaption="Values">'
    + '<location ref="A3:B5" firstHeaderRow="1" firstDataRow="1" firstDataCol="1"/>'
    + '</pivotTableDefinition>',
  )
  sharedZip.file(
    'xl/pivotTables/_rels/pivotTable2.xml.rels',
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
    + '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
    + '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/pivotCacheDefinition" Target="../pivotCache/pivotCacheDefinition1.xml"/>'
    + '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/pivotCacheDefinition" Target="../pivotCache/pivotCacheDefinition2.xml"/>'
    + '</Relationships>',
  )
  sharedZip.file(
    'xl/drawings/drawing1.xml',
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
    + '<xdr:wsDr xmlns:xdr="http://schemas.openxmlformats.org/drawingml/2006/spreadsheetDrawing" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">'
    + '<xdr:twoCellAnchor><xdr:graphicFrame><a:graphic xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><a:graphicData><c:chart xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart" r:id="rId1"/></a:graphicData></a:graphic></xdr:graphicFrame></xdr:twoCellAnchor>'
    + '</xdr:wsDr>',
  )
  sharedZip.file(
    'xl/drawings/_rels/drawing1.xml.rels',
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
    + '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
    + '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/chart" Target="../charts/chart1.xml"/>'
    + '</Relationships>',
  )
  sharedZip.file(
    'xl/charts/chart1.xml',
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
    + '<c:chartSpace xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">'
    + '<c:chart><c:title><c:tx><c:rich><a:p><a:r><a:t>Data Summary</a:t></a:r></a:p></c:rich></c:tx></c:title>'
    + '<c:plotArea><c:barChart><c:ser>'
    + '<c:cat><c:strRef><c:f>Data!$A$2:$A$3</c:f><c:strCache><c:pt idx="0"><c:v>Data</c:v></c:pt></c:strCache></c:strRef></c:cat>'
    + '<c:val><c:numRef><c:f>Data!$B$2:$B$3</c:f><c:numCache><c:pt idx="0"><c:v>10</c:v></c:pt></c:numCache></c:numRef></c:val>'
    + '</c:ser></c:barChart></c:plotArea></c:chart></c:chartSpace>',
  )

  let sharedWbRels = await sharedZip.file('xl/_rels/workbook.xml.rels')!.async('string')
  sharedWbRels = sharedWbRels.replace(
    '</Relationships>',
    '<Relationship Id="rId91" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/pivotCacheDefinition" Target="pivotCache/pivotCacheDefinition1.xml"/>'
    + '<Relationship Id="rId92" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/pivotCacheDefinition" Target="pivotCache/pivotCacheDefinition2.xml"/>'
    + '</Relationships>',
  )
  sharedZip.file('xl/_rels/workbook.xml.rels', sharedWbRels)

  let sharedWbXml = await sharedZip.file('xl/workbook.xml')!.async('string')
  sharedWbXml = sharedWbXml.replace(
    '</workbook>',
    '<pivotCaches><pivotCache cacheId="1" r:id="rId91"/><pivotCache cacheId="2" r:id="rId92"/></pivotCaches></workbook>',
  )
  sharedZip.file('xl/workbook.xml', sharedWbXml)

  sharedZip.file(
    'xl/worksheets/_rels/sheet2.xml.rels',
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
    + '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
    + '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/pivotTable" Target="../pivotTables/pivotTable1.xml"/>'
    + '</Relationships>',
  )

  let sheet3Xml = await sharedZip.file('xl/worksheets/sheet3.xml')!.async('string')
  if (!sheet3Xml.includes('xmlns:r=')) {
    sheet3Xml = sheet3Xml.replace(
      '<worksheet ',
      '<worksheet xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" ',
    )
  }
  sheet3Xml = sheet3Xml.replace('</worksheet>', '<drawing r:id="rId2"/></worksheet>')
  sharedZip.file('xl/worksheets/sheet3.xml', sheet3Xml)
  sharedZip.file(
    'xl/worksheets/_rels/sheet3.xml.rels',
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
    + '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
    + '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/pivotTable" Target="../pivotTables/pivotTable2.xml"/>'
    + '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/drawing" Target="../drawings/drawing1.xml"/>'
    + '</Relationships>',
  )

  let sharedCt = await sharedZip.file('[Content_Types].xml')!.async('string')
  sharedCt = sharedCt.replace(
    '</Types>',
    '<Override PartName="/xl/pivotCache/pivotCacheDefinition1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.pivotCacheDefinition+xml"/>'
    + '<Override PartName="/xl/pivotCache/pivotCacheDefinition2.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.pivotCacheDefinition+xml"/>'
    + '<Override PartName="/xl/pivotCache/pivotCacheRecords1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.pivotCacheRecords+xml"/>'
    + '<Override PartName="/xl/pivotTables/pivotTable1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.pivotTable+xml"/>'
    + '<Override PartName="/xl/pivotTables/pivotTable2.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.pivotTable+xml"/>'
    + '<Override PartName="/xl/drawings/drawing1.xml" ContentType="application/vnd.openxmlformats-officedocument.drawing+xml"/>'
    + '<Override PartName="/xl/charts/chart1.xml" ContentType="application/vnd.openxmlformats-officedocument.drawingml.chart+xml"/>'
    + '</Types>',
  )
  sharedZip.file('[Content_Types].xml', sharedCt)

  const sharedFixtureBuf = await sharedZip.generateAsync({ type: 'arraybuffer' })
  const importedShared = await xlsxBufferToSheetsWithMetadata(sharedFixtureBuf)

  // A1: Delete only PivotA -> pivotTable1.xml pruned, PivotB + shared pivotCacheDefinition1.xml preserved.
  const withoutPivotA = importedShared.sheets.filter((sheet) => sheet.name !== 'PivotA')
  const partialDeleteExport = await sheetsToXlsxBufferWithReport(withoutPivotA, {
    workbookMetadata: importedShared.workbookMetadata,
    allowDegradedPreservation: true,
  })
  const partialZip = await JSZip.loadAsync(partialDeleteExport.buffer)
  assert.equal(partialZip.file('xl/pivotTables/pivotTable1.xml'), null)
  assert.equal(partialZip.file('xl/pivotTables/_rels/pivotTable1.xml.rels'), null)
  assert.ok(partialZip.file('xl/pivotTables/pivotTable2.xml'))
  assert.ok(partialZip.file('xl/pivotTables/_rels/pivotTable2.xml.rels'))
  assert.ok(partialZip.file('xl/pivotCache/pivotCacheDefinition1.xml'))
  assert.ok(partialZip.file('xl/pivotCache/_rels/pivotCacheDefinition1.xml.rels'))
  assert.ok(partialZip.file('xl/pivotCache/pivotCacheRecords1.xml'))
  const partialWbXml = await partialZip.file('xl/workbook.xml')!.async('string')
  assert.match(partialWbXml, /<pivotCaches>[\s\S]*<pivotCache\b[^>]*cacheId="1"/)

  // Scenario B: Rename data source sheet ("Data" -> "Sales Data" with space, and "Data" -> "SalesData").
  const renamedSpaceSheets = importedShared.sheets.map((sheet) => (
    sheet.name === 'Data' ? { ...sheet, name: 'Sales Data' } : sheet
  ))
  const renameSpaceAssessment = evaluatePreservedPartsForExport(
    renamedSpaceSheets,
    importedShared.workbookMetadata,
  )
  assert.equal(renameSpaceAssessment.canPreserveLosslessly, true)
  assert.equal(renameSpaceAssessment.degradedReasons.length, 0)

  const renamedSpaceExport = await sheetsToXlsxBufferWithReport(renamedSpaceSheets, {
    workbookMetadata: importedShared.workbookMetadata,
  })
  assert.equal(renamedSpaceExport.preservationReport.canPreserveLosslessly, true)
  const renamedSpaceZip = await JSZip.loadAsync(renamedSpaceExport.buffer)
  const renamedSpaceCache1 = await renamedSpaceZip.file('xl/pivotCache/pivotCacheDefinition1.xml')!.async('string')
  const renamedSpaceCache2 = await renamedSpaceZip.file('xl/pivotCache/pivotCacheDefinition2.xml')!.async('string')
  const renamedSpaceChart1 = await renamedSpaceZip.file('xl/charts/chart1.xml')!.async('string')
  assert.match(renamedSpaceCache1, /<worksheetSource\b[^>]*sheet="Sales Data"/)
  assert.match(renamedSpaceCache2, /<worksheetSource\s+name="ExternalTable1"\/>/)
  assert.match(renamedSpaceChart1, /<c:f>'Sales Data'!\$A\$2:\$A\$3<\/c:f>/)
  assert.match(renamedSpaceChart1, /<c:f>'Sales Data'!\$B\$2:\$B\$3<\/c:f>/)
  assert.match(renamedSpaceChart1, /<c:pt idx="0"><c:v>Data<\/c:v><\/c:pt>/)
  assert.match(renamedSpaceChart1, /<a:t>Data Summary<\/a:t>/)

  const reimportedRenamed = await xlsxBufferToSheetsWithMetadata(renamedSpaceExport.buffer)
  assert.ok(reimportedRenamed.sheets.some((sheet) => sheet.name === 'Sales Data'))
  assert.equal(reimportedRenamed.counts.pivotTables, 2)
  assert.equal(reimportedRenamed.counts.embeddedCharts, 1)

  const renamedPlainSheets = importedShared.sheets.map((sheet) => (
    sheet.name === 'Data' ? { ...sheet, name: 'SalesData' } : sheet
  ))
  const renamedPlainExport = await sheetsToXlsxBufferWithReport(renamedPlainSheets, {
    workbookMetadata: importedShared.workbookMetadata,
  })
  assert.equal(renamedPlainExport.preservationReport.canPreserveLosslessly, true)
  const renamedPlainZip = await JSZip.loadAsync(renamedPlainExport.buffer)
  const renamedPlainCache1 = await renamedPlainZip.file('xl/pivotCache/pivotCacheDefinition1.xml')!.async('string')
  const renamedPlainChart1 = await renamedPlainZip.file('xl/charts/chart1.xml')!.async('string')
  assert.match(renamedPlainCache1, /<worksheetSource\b[^>]*sheet="SalesData"/)
  assert.match(renamedPlainChart1, /<c:f>SalesData!\$B\$2:\$B\$3<\/c:f>/)

  // Scenario C: Deleting data source sheet ("Data") while PivotB and Chart1 survive reports deleted-source-sheet.
  const withoutDataSheet = importedShared.sheets.filter((sheet) => sheet.name !== 'Data')
  const deletedSourceAssessment = evaluatePreservedPartsForExport(
    withoutDataSheet,
    importedShared.workbookMetadata,
  )
  assert.equal(deletedSourceAssessment.hasUnmodeledParts, true)
  assert.equal(deletedSourceAssessment.canPreserveLosslessly, false)
  assert.ok(deletedSourceAssessment.degradedReasons.includes('deleted-source-sheet'))
  assert.ok(deletedSourceAssessment.atRiskCounts.pivotTables >= 1)
  assert.ok(deletedSourceAssessment.atRiskCounts.embeddedCharts >= 1)
}

async function assertWorkerUtf8TransferAndDeferredCacheRoundtrip(
  sourceBuffer: ArrayBuffer,
): Promise<void> {
  const imported = await xlsxBufferToSheetsWithMetadata(sourceBuffer)
  const baselineFingerprint = fingerprintExcelSheets(imported.sheets)
  const payloadBuffer = encodeXlsxImportPayload({
    sheets: imported.sheets,
    definedNames: imported.definedNames,
    workbookMetadata: imported.workbookMetadata,
  })
  const decoded = decodeXlsxImportPayload(payloadBuffer)
  assert.equal(fingerprintExcelSheets(decoded.sheets), baselineFingerprint)

  const reexported = await sheetsToXlsxBuffer(decoded.sheets, {
    workbookMetadata: decoded.workbookMetadata,
  })
  const reopened = await xlsxBufferToSheetsWithMetadata(reexported)
  assert.equal(reopened.sheets.length, imported.sheets.length)

  assert.equal(canWorkbookCellCountFitInCache(10), true)
  assert.equal(canWorkbookCellCountFitInCache(240_100), false)

  clearWorkbookSheetsCache()
  const stat = { size: sourceBuffer.byteLength, modifiedAt: 1_788_825_600_000 }
  setCachedWorkbookSheets(
    '/work/deferred-skip-clone.xlsx',
    stat,
    decoded.sheets,
    baselineFingerprint,
    {
      hasUnsupportedCharts: imported.hasUnsupportedCharts,
      unsupportedChartCount: imported.unsupportedChartCount,
      workbookMetadata: decoded.workbookMetadata,
    },
    { skipClone: true },
  )
  const hit = getCachedWorkbookEntry('/work/deferred-skip-clone.xlsx', stat)
  assert.ok(hit !== null)
  assert.equal(hit.fingerprint, baselineFingerprint)
  assert.equal(fingerprintExcelSheets(hit.sheets), baselineFingerprint)
  // Returned hit must still be a fresh clone so caller mutation never corrupts cache.
  hit.sheets[0].name = 'MutatedByCaller'
  const secondHit = getCachedWorkbookEntry('/work/deferred-skip-clone.xlsx', stat)
  assert.ok(secondHit !== null)
  assert.equal(secondHit.sheets[0].name, imported.sheets[0].name)
  clearWorkbookSheetsCache()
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
  await assertChartsheetOffsetAndCommentMetadataRoundtrip()
  await assertConditionalFormatDxfAndRulesRoundtrip()
  await assertTop10AverageAndUniqueCfRoundtrip()
  await assertConditionalFormatColorScaleRulesAndStylesRoundtrip()
  await assertHighOrderCfAndX14CrossSheetRoundtrip()
  await assertMergedCellEdgeBordersAndBorderNone()
  await assertWorkbookCacheEvictionAndByteAccounting()
  assertAgentExcelMergedCellsAndBatchRollback()
  await assertWorksheetMetadataRoundtrip()
  await assertAutoFilterHardeningAndUnsupportedFilters()
  await assertDateFormulaSerialsEdateAndXlsxRoundtrip()
  await assertDataValidationConstraintsListFormulasAndCustomTime()
  await assertImageAnchorGeometryHiddenTracksAndSheetDefaults()
  await assertHyperlinkTooltipsNativeLinksFormulasAndRichText()
  await assertPageSetupAndHeaderFooterRoundtrip()
  await assertUnmodeledOoxmlPartsPreservationRoundtrip()
  await assertPreservedPartsOrphanPruningAndRenameSync()
  await assertWorkerUtf8TransferAndDeferredCacheRoundtrip(sourceBuffer)
  console.log('Excel features round-trip passed')
}

main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
