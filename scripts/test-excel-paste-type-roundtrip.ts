import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import ExcelJS from 'exceljs'
import { JSDOM } from 'jsdom'
import * as coreEsm from '@fortune-sheet/core'
import {
  FormulaCache,
  defaultContext,
  deleteSelectedCellText,
  handlePaste,
  selectionCache,
  type Sheet,
} from '@fortune-sheet/core'
import { showPasteHint } from '../src/lib/clipboard-paste'
import {
  EXCEL_IMAGE_PASTE_UNSUPPORTED_HINT,
  isImageOnlyClipboardData,
  readExcelClipboardForPaste,
} from '../src/lightweight-office/utils/excel-clipboard-paste'
import { sheetsToXlsxBuffer, xlsxBufferToSheets } from '../src/lightweight-office/utils/xlsx-convert'

const require = createRequire(import.meta.url)
const coreCjs = require('@fortune-sheet/core') as typeof coreEsm
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

function makeGrid(rows: number, cols: number) {
  return Array.from({ length: rows }, () => Array.from({ length: cols }, () => null as unknown))
}

function makeContext(rows = 12, cols = 12) {
  const ctx = defaultContext(undefined as never)
  ctx.formulaCache = new FormulaCache()
  ctx.currentSheetId = 'sheet-1'
  ctx.allowEdit = true
  ctx.luckysheetCellUpdate = []
  ctx.groupValuesRefreshData = []
  ctx.config = {}
  ctx.luckysheetfile = [
    {
      id: 'sheet-1',
      name: 'Sheet1',
      order: 0,
      row: rows,
      column: cols,
      data: makeGrid(rows, cols) as Sheet['data'],
      config: {},
      calcChain: [],
    },
  ]
  ctx.luckysheet_select_save = [{ row: [0, 0], column: [0, 0], row_focus: 0, column_focus: 0 }]
  return ctx
}

function makePasteEvent(plain: string) {
  return {
    clipboardData: {
      files: [],
      getData(type: string) {
        return type === 'text/plain' ? plain : ''
      },
    },
    preventDefault() {},
    stopPropagation() {},
  } as unknown as ClipboardEvent
}

async function main() {
  const ctx = makeContext(10, 10)
  const sheet = ctx.luckysheetfile[0]
  const data = sheet.data!
  const tsvRow = '\t0\tfalse\t#DIV/0!\t2026-01-15\t00123\t\'00123\t=1+1'

  // Row 0 (Excel row 1): null cells
  ctx.luckysheet_select_save = [{ row: [0, 0], column: [0, 0], row_focus: 0, column_focus: 0 }]
  selectionCache.isPasteAction = true
  handlePaste(ctx, makePasteEvent(tsvRow))

  // Row 1 (Excel row 2): cleared {} cells produced by deleteSelectedCellText
  for (let c = 0; c < 8; c += 1) {
    data[1][c] = { v: 'stale', m: 'stale', ct: { fa: 'General', t: 'g' } }
  }
  ctx.luckysheet_select_save = [{ row: [1, 1], column: [0, 7], row_focus: 1, column_focus: 0 }]
  deleteSelectedCellText(ctx)
  ctx.luckysheet_select_save = [{ row: [1, 1], column: [0, 0], row_focus: 1, column_focus: 0 }]
  selectionCache.isPasteAction = true
  handlePaste(ctx, makePasteEvent(tsvRow))

  // Row 2 (Excel row 3): existing numeric cells with style attributes
  for (let c = 0; c < 8; c += 1) {
    data[2][c] = {
      v: 777,
      m: '777',
      ct: { fa: 'General', t: 'n' },
      bg: '#fff3cd',
      bl: 1,
    }
  }
  ctx.luckysheet_select_save = [{ row: [2, 2], column: [0, 0], row_focus: 2, column_focus: 0 }]
  selectionCache.isPasteAction = true
  handlePaste(ctx, makePasteEvent(tsvRow))

  // Row 3 (Excel row 4): @ text-formatted cells (must remain literal text)
  for (let c = 0; c < 8; c += 1) {
    data[3][c] = { ct: { fa: '@', t: 's' } }
  }
  ctx.luckysheet_select_save = [{ row: [3, 3], column: [0, 0], row_focus: 3, column_focus: 0 }]
  selectionCache.isPasteAction = true
  handlePaste(ctx, makePasteEvent(tsvRow))

  const buffer = await sheetsToXlsxBuffer(ctx.luckysheetfile as unknown as Sheet[])
  const workbook = new ExcelJS.Workbook()
  await workbook.xlsx.load(Buffer.from(buffer) as unknown as ArrayBuffer)
  const ws = workbook.getWorksheet('Sheet1')
  assert.ok(ws, 'Sheet1 should exist in exported XLSX')
  if (!ws) throw new Error('Sheet1 missing')

  // Verify rows 1, 2, 3 (null, {}, existing numeric/styled General) produce identical XLSX types & values
  for (const excelRow of [1, 2, 3]) {
    // Col 1 (A): blank ""
    const blankCell = ws.getCell(excelRow, 1)
    assert.ok(
      blankCell.value === '' || blankCell.value === null || blankCell.value === undefined,
      `row ${excelRow} col A should be blank, got ${JSON.stringify(blankCell.value)}`,
    )
    assert.notEqual(blankCell.type, ExcelJS.ValueType.Number, `row ${excelRow} col A must not become number 0`)

    // Col 2 (B): 0 (Number)
    const zeroCell = ws.getCell(excelRow, 2)
    assert.equal(zeroCell.type, ExcelJS.ValueType.Number, `row ${excelRow} col B should be Number`)
    assert.equal(zeroCell.value, 0, `row ${excelRow} col B should equal 0`)

    // Col 3 (C): false (Boolean)
    const boolCell = ws.getCell(excelRow, 3)
    assert.equal(boolCell.type, ExcelJS.ValueType.Boolean, `row ${excelRow} col C should be Boolean`)
    assert.equal(boolCell.value, false, `row ${excelRow} col C should equal false`)

    // Col 4 (D): #DIV/0! (Error)
    const errCell = ws.getCell(excelRow, 4)
    assert.equal(errCell.type, ExcelJS.ValueType.Error, `row ${excelRow} col D should be Error`)
    assert.deepEqual(errCell.value, { error: '#DIV/0!' }, `row ${excelRow} col D should equal #DIV/0!`)

    // Col 5 (E): 2026-01-15 (Date)
    const dateCell = ws.getCell(excelRow, 5)
    assert.equal(dateCell.type, ExcelJS.ValueType.Date, `row ${excelRow} col E should be Date`)
    assert.ok(dateCell.value instanceof Date, `row ${excelRow} col E value should be Date`)
    assert.equal(dateCell.value.toISOString().slice(0, 10), '2026-01-15')

    // Col 6 (F): 00123 -> 123 (Number)
    const numCell = ws.getCell(excelRow, 6)
    assert.equal(numCell.type, ExcelJS.ValueType.Number, `row ${excelRow} col F should be Number`)
    assert.equal(numCell.value, 123)

    // Col 7 (G): '00123 -> "00123" (String without leading apostrophe)
    const quoteCell = ws.getCell(excelRow, 7)
    assert.equal(quoteCell.type, ExcelJS.ValueType.String, `row ${excelRow} col G should be String`)
    assert.equal(quoteCell.value, '00123')

    // Col 8 (H): =1+1 (Formula with numeric result 2)
    const formulaCell = ws.getCell(excelRow, 8)
    assert.equal(formulaCell.type, ExcelJS.ValueType.Formula, `row ${excelRow} col H should be Formula`)
    assert.deepEqual(formulaCell.value, { formula: '1+1', result: 2 })
  }

  // Verify row 4 (@ text-formatted cells) preserves every token as literal text
  const expectedLiteral = ['', '0', 'false', '#DIV/0!', '2026-01-15', '00123', "'00123", '=1+1']
  for (let i = 0; i < expectedLiteral.length; i += 1) {
    const literalCell: ExcelJS.Cell = ws.getCell(4, i + 1)
    if (expectedLiteral[i] === '') {
      assert.ok(literalCell.value === '' || literalCell.value === null || literalCell.value === undefined)
    } else {
      assert.equal(literalCell.type, ExcelJS.ValueType.String, `row 4 col ${i + 1} should remain String`)
      assert.equal(literalCell.value, expectedLiteral[i])
    }
  }

function makeHtmlPasteEvent(html: string, plain = '') {
  return {
    clipboardData: {
      files: [],
      getData(type: string) {
        if (type === 'text/html') {
          return html
        }
        if (type === 'text/plain') {
          return plain
        }
        return ''
      },
    },
    preventDefault() {},
    stopPropagation() {},
  } as unknown as ClipboardEvent
}

async function withDom<T>(fn: (dom: InstanceType<typeof JSDOM>) => Promise<T> | T): Promise<T> {
  const dom = new JSDOM('<!doctype html><html><body></body></html>')
  const prevDoc = globalThis.document
  globalThis.document = dom.window.document
  try {
    return await fn(dom)
  } finally {
    if (prevDoc === undefined) {
      Reflect.deleteProperty(globalThis, 'document')
    } else {
      globalThis.document = prevDoc
    }
    dom.window.close()
  }
}

async function runHtmlStyleTrailingNewlineRegression() {
  const html = [
    '<style>.xl65',
    '\t{mso-style-parent:style0;',
    '\tcolor:#ff0000;',
    '\tfont-weight:700;',
    '\tcolonless-line',
    '\t}',
    '--></style>',
    '<table><tr><td class="xl65">StyledCell</td></tr></table>',
  ].join('\n')

  await withDom(() => {
    for (const [label, core] of [
      ['ESM', coreEsm],
      ['CJS', coreCjs],
    ] as const) {
      const ctx = makeContext(6, 6)
      ctx.formulaCache = new core.FormulaCache()
      core.selectionCache.isPasteAction = true
      core.handlePaste(ctx, makeHtmlPasteEvent(html))
      const cell = ctx.luckysheetfile[0].data?.[0]?.[0]
      assert.ok(cell, `${label}: .xl65 cell should be written`)
      assert.equal(cell.v, 'StyledCell', `${label}: .xl65 cell value`)
      assert.equal(cell.fc, '#ff0000', `${label}: .xl65 trimmed color`)
      assert.equal(cell.bl, 1, `${label}: .xl65 bold weight`)
    }
  })
  console.log('PASS  .xl65 CSS rule with trailing newline and colonless line pastes without TypeError')
}

async function runTdRuleWithoutVerticalAlignRegression() {
  const htmlWithoutVt = [
    '<style>td',
    '\t{color:#112233;',
    '\tfont-size:11pt;}',
    '--></style>',
    '<table><tr><td>NoVerticalAlign</td></tr></table>',
  ].join('\n')
  const htmlWithVt = [
    '<style>td',
    '\t{color:#112233;',
    '\tvertical-align:middle;}',
    '--></style>',
    '<table><tr><td>MiddleAligned</td></tr></table>',
  ].join('\n')

  await withDom(() => {
    for (const [label, core] of [
      ['ESM', coreEsm],
      ['CJS', coreCjs],
    ] as const) {
      const ctx1 = makeContext(6, 6)
      ctx1.formulaCache = new core.FormulaCache()
      core.selectionCache.isPasteAction = true
      core.handlePaste(ctx1, makeHtmlPasteEvent(htmlWithoutVt))
      const cell1 = ctx1.luckysheetfile[0].data?.[0]?.[0]
      assert.ok(cell1, `${label}: td without vertical-align should paste`)
      assert.equal(cell1.v, 'NoVerticalAlign', `${label}: td without vertical-align value`)
      assert.equal(cell1.vt, 1, `${label}: td without vertical-align defaults to top (1)`)

      const ctx2 = makeContext(6, 6)
      ctx2.formulaCache = new core.FormulaCache()
      core.selectionCache.isPasteAction = true
      core.handlePaste(ctx2, makeHtmlPasteEvent(htmlWithVt))
      const cell2 = ctx2.luckysheetfile[0].data?.[0]?.[0]
      assert.ok(cell2, `${label}: td with vertical-align:middle should paste`)
      assert.equal(cell2.v, 'MiddleAligned', `${label}: td with vertical-align value`)
      assert.equal(cell2.vt, 0, `${label}: td with vertical-align:middle maps to middle (0)`)
    }
  })
  console.log('PASS  td CSS rule without vertical-align pastes cleanly without null.length crash')
}

async function runRowspanOverflowRegression() {
  const html = [
    '<table>',
    '<tr><td rowspan="5">MergedOverrun</td><td>R0C1</td></tr>',
    '<tr><td rowspan="3">R1C1Overrun</td></tr>',
    '</table>',
  ].join('')

  await withDom(() => {
    for (const [label, core] of [
      ['ESM', coreEsm],
      ['CJS', coreCjs],
    ] as const) {
      const ctx = makeContext(8, 6)
      ctx.formulaCache = new core.FormulaCache()
      core.selectionCache.isPasteAction = true
      core.handlePaste(ctx, makeHtmlPasteEvent(html))
      const sheetData = ctx.luckysheetfile[0].data
      assert.ok(sheetData, `${label}: sheet data exists`)
      const topMerged = sheetData[0]?.[0]
      const bottomMerged = sheetData[1]?.[0]
      const rightRow0 = sheetData[0]?.[1]
      const rightRow1 = sheetData[1]?.[1]
      assert.ok(topMerged, `${label}: row 0 col 0 written`)
      assert.equal(topMerged.v, 'MergedOverrun', `${label}: merged cell text`)
      assert.deepEqual(topMerged.mc, { rs: 2, cs: 1, r: 0, c: 0 }, `${label}: mc.rs clamped to 2`)
      assert.deepEqual(bottomMerged?.mc, { r: 0, c: 0 }, `${label}: row 1 col 0 backfilled`)
      assert.equal(rightRow0?.v, 'R0C1', `${label}: row 0 col 1 written`)
      assert.equal(rightRow1?.v, 'R1C1Overrun', `${label}: row 1 col 1 written`)
      assert.equal(rightRow1?.mc, undefined, `${label}: single-row clamped rowspan omits mc`)
    }
  })
  console.log('PASS  rowspan exceeding HTML table row count clamps mc.rs without out-of-bounds crash')
}

async function runPureImageClipboardFeedbackRegression() {
  await withDom(async (dom) => {
    // Seed a stale Fortune internal copy table to confirm image-only clipboard
    // does NOT silently paste stale internal table content.
    const staleCopy = dom.window.document.createElement('div')
    staleCopy.id = 'fortune-copy-content'
    staleCopy.innerHTML = '<table data-type="fortune-copy-action-table"><tr><td>Stale</td></tr></table>'
    dom.window.document.body.appendChild(staleCopy)

    const prevNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
    const mockClipboard = {
      async read() {
        return [
          {
            types: ['image/png'],
            async getType() {
              return new Blob(['fake-png'], { type: 'image/png' })
            },
          },
        ]
      },
      async readText() {
        return ''
      },
    }
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: { clipboard: mockClipboard },
    })

    try {
      const payload = await readExcelClipboardForPaste()
      assert.deepEqual(payload, { html: '', text: '', hasImage: true })

      const textOnlyPayload = await readExcelClipboardForPaste({ textOnly: true })
      assert.deepEqual(textOnlyPayload, { html: '', text: '', hasImage: true })
    } finally {
      if (prevNavigator) {
        Object.defineProperty(globalThis, 'navigator', prevNavigator)
      } else {
        Reflect.deleteProperty(globalThis, 'navigator')
      }
    }

    assert.equal(
      isImageOnlyClipboardData({
        getData() {
          return ''
        },
        files: [{ type: 'image/png' }],
      }),
      true,
      'pure image/png file clipboard should be detected as image-only',
    )
    assert.equal(
      isImageOnlyClipboardData({
        getData() {
          return ''
        },
        files: [],
        items: [{ type: 'image/png' }],
      }),
      true,
      'pure image/png item clipboard should be detected as image-only',
    )
    assert.equal(
      isImageOnlyClipboardData({
        getData(type: string) {
          if (type === 'text/html') {
            return '<table><tr><td>ExcelCell</td></tr></table>'
          }
          return ''
        },
        files: [{ type: 'image/png' }],
      }),
      false,
      'mixed text/html + image/png clipboard must not be treated as image-only',
    )

    const scheduledTimers: ReturnType<typeof setTimeout>[] = []
    const origSetTimeout = globalThis.setTimeout
    globalThis.setTimeout = ((...args: Parameters<typeof setTimeout>) => {
      const handle = origSetTimeout(...args)
      scheduledTimers.push(handle)
      return handle
    }) as typeof setTimeout
    try {
      showPasteHint(EXCEL_IMAGE_PASTE_UNSUPPORTED_HINT)
      const hintEl = dom.window.document.getElementById('officeagentic-paste-hint')
      assert.ok(hintEl, 'status hint element should be rendered')
      assert.equal(hintEl.getAttribute('role'), 'status')
      assert.equal(
        hintEl.textContent,
        '当前电子表格暂不支持直接粘贴剪贴板图片，请使用插入图片功能',
      )
    } finally {
      for (const handle of scheduledTimers) {
        clearTimeout(handle)
      }
      globalThis.setTimeout = origSetTimeout
    }
  })

  const excelSrc = readFileSync(
    path.join(root, 'src', 'lightweight-office', 'editors', 'ExcelEditor.tsx'),
    'utf8',
  )
  assert.match(excelSrc, /if\s*\(payload\.hasImage\)\s*\{\s*showPasteHint\(EXCEL_IMAGE_PASTE_UNSUPPORTED_HINT\)/)
  assert.match(excelSrc, /if\s*\(isImageOnlyClipboardData\(event\.clipboardData\)\)\s*\{\s*event\.preventDefault\(\)\s*showPasteHint\(EXCEL_IMAGE_PASTE_UNSUPPORTED_HINT\)/)
  console.log('PASS  pure image/png clipboard emits explicit status feedback without falling back to stale copy')
}

async function runThousandsDecimalParsingRegression() {
  const numericCases = [
    { raw: '1,234.56', v: 1234.56, m: '1,234.56', fa: '#,##0.00' },
    { raw: '-1,234.56', v: -1234.56, m: '-1,234.56', fa: '#,##0.00' },
    { raw: '1,234.5', v: 1234.5, m: '1,234.5', fa: '#,##0.0' },
    { raw: '0,000.50', v: 0.5, m: '0,000.50', fa: '#,##0.00' },
    { raw: '1,234,567.89', v: 1234567.89, m: '1,234,567.89', fa: '#,##0.00' },
    { raw: '1,234', v: 1234, m: '1,234', fa: '#,##0' },
    { raw: '1,234,567', v: 1234567, m: '1,234,567', fa: '#,##0' },
    { raw: '1,234.567', v: 1234.567, m: '1,234.567', fa: '#,##0.000' },
  ] as const

  const nonNumericCases = [
    '1,234-56',
    '1,234/56',
    '1,234x56',
    '12,34',
    '12,34.56',
  ] as const

  const expectedSum = 1234.56 + -1234.56 + 1234.5 + 0.5 + 1234567.89

  // 1. Direct genarate() & setCellValue() + SUM formula checks across both ESM and CJS
  for (const [label, core] of [
    ['ESM', coreEsm],
    ['CJS', coreCjs],
  ] as const) {
    for (const item of numericCases) {
      const parsed = core.genarate(item.raw)
      assert.ok(parsed, `${label}: genarate(${item.raw}) should return tuple`)
      assert.equal(parsed[0], item.m, `${label}: genarate(${item.raw}) m`)
      assert.deepEqual(parsed[1], { fa: item.fa, t: 'n' }, `${label}: genarate(${item.raw}) ct`)
      assert.equal(parsed[2], item.v, `${label}: genarate(${item.raw}) v`)
    }

    for (const literal of nonNumericCases) {
      const parsed = core.genarate(literal)
      assert.ok(parsed, `${label}: genarate(${literal}) should return tuple`)
      assert.equal(parsed[0], literal, `${label}: genarate(${literal}) m stays literal`)
      assert.equal(typeof parsed[2], 'string', `${label}: genarate(${literal}) v stays string`)
      assert.equal(parsed[2], literal, `${label}: genarate(${literal}) v equals literal`)
      assert.equal(Number.isNaN(parsed[2]), false, `${label}: genarate(${literal}) v must not be NaN`)
      assert.notEqual(parsed[1].t, 'n', `${label}: genarate(${literal}) ct.t must not be numeric`)
    }

    const editCtx = makeContext(12, 8)
    editCtx.formulaCache = new core.FormulaCache()
    const editData = editCtx.luckysheetfile[0].data!
    const editInputs = ['1,234.56', '-1,234.56', '1,234.5', '0,000.50', '1,234,567.89']
    for (let r = 0; r < editInputs.length; r += 1) {
      core.setCellValue(editCtx, r, 0, editData, editInputs[r])
      const cell = editData[r]?.[0]
      assert.ok(cell, `${label}: setCellValue(${editInputs[r]}) should populate cell`)
      assert.equal(cell.v, numericCases[r].v, `${label}: setCellValue(${editInputs[r]}) v`)
      assert.equal(cell.m, numericCases[r].m, `${label}: setCellValue(${editInputs[r]}) m`)
      assert.deepEqual(cell.ct, { fa: numericCases[r].fa, t: 'n' }, `${label}: setCellValue(${editInputs[r]}) ct`)
    }

    core.updateCell(editCtx, 5, 0, null as never, '=SUM(A1:A5)')
    const sumCell = editData[5]?.[0]
    assert.ok(sumCell, `${label}: SUM cell should exist`)
    assert.equal(typeof sumCell.v, 'number', `${label}: SUM result should be numeric`)
    assert.ok(
      Math.abs(Number(sumCell.v) - expectedSum) < 1e-6,
      `${label}: SUM(A1:A5) expected ${expectedSum}, got ${String(sumCell.v)}`,
    )

    for (let r = 0; r < nonNumericCases.length; r += 1) {
      const literal = nonNumericCases[r]
      core.setCellValue(editCtx, r, 1, editData, literal)
      const cell = editData[r]?.[1]
      assert.ok(cell, `${label}: setCellValue(${literal}) should populate cell`)
      assert.equal(cell.v, literal, `${label}: setCellValue(${literal}) v stays literal`)
      assert.equal(Number.isNaN(cell.v), false, `${label}: setCellValue(${literal}) v must not be NaN`)
      assert.notEqual(cell.ct?.t, 'n', `${label}: setCellValue(${literal}) ct.t must not be numeric`)
    }
  }

  // 2. TSV paste -> XLSX export -> XLSX reopen roundtrip
  const pasteCtx = makeContext(8, 16)
  const tsvTokens = [
    ...numericCases.map((item) => item.raw),
    ...nonNumericCases,
    '=SUM(A1:E1)',
  ]
  pasteCtx.luckysheet_select_save = [{ row: [0, 0], column: [0, 0], row_focus: 0, column_focus: 0 }]
  selectionCache.isPasteAction = true
  handlePaste(pasteCtx, makePasteEvent(tsvTokens.join('\t')))

  const pasteRow = pasteCtx.luckysheetfile[0].data?.[0]
  assert.ok(pasteRow, 'pasted row should exist')
  for (let i = 0; i < numericCases.length; i += 1) {
    assert.equal(pasteRow[i]?.v, numericCases[i].v, `TSV paste numeric col ${i} v`)
    assert.deepEqual(pasteRow[i]?.ct, { fa: numericCases[i].fa, t: 'n' }, `TSV paste numeric col ${i} ct`)
  }
  for (let i = 0; i < nonNumericCases.length; i += 1) {
    const col = numericCases.length + i
    const literal = nonNumericCases[i]
    assert.equal(pasteRow[col]?.v, literal, `TSV paste non-numeric col ${col} v`)
    assert.equal(Number.isNaN(pasteRow[col]?.v), false, `TSV paste non-numeric col ${col} not NaN`)
    assert.notEqual(pasteRow[col]?.ct?.t, 'n', `TSV paste non-numeric col ${col} not numeric`)
  }
  const pasteSumCol = numericCases.length + nonNumericCases.length
  assert.ok(
    Math.abs(Number(pasteRow[pasteSumCol]?.v) - expectedSum) < 1e-6,
    `TSV paste SUM expected ${expectedSum}, got ${String(pasteRow[pasteSumCol]?.v)}`,
  )

  const xlsxBuf = await sheetsToXlsxBuffer(pasteCtx.luckysheetfile as unknown as Sheet[])
  const wb = new ExcelJS.Workbook()
  await wb.xlsx.load(Buffer.from(xlsxBuf) as unknown as ArrayBuffer)
  const exportedSheet = wb.getWorksheet('Sheet1')
  assert.ok(exportedSheet, 'exported Sheet1 should exist')
  if (!exportedSheet) {
    throw new Error('exported Sheet1 missing')
  }

  for (let i = 0; i < numericCases.length; i += 1) {
    const cell: ExcelJS.Cell = exportedSheet.getCell(1, i + 1)
    assert.equal(cell.type, ExcelJS.ValueType.Number, `XLSX col ${i + 1} should be Number`)
    assert.equal(cell.value, numericCases[i].v, `XLSX col ${i + 1} value`)
  }
  for (let i = 0; i < nonNumericCases.length; i += 1) {
    const col = numericCases.length + i + 1
    const cell: ExcelJS.Cell = exportedSheet.getCell(1, col)
    assert.equal(cell.type, ExcelJS.ValueType.String, `XLSX col ${col} should be String`)
    assert.equal(cell.value, nonNumericCases[i], `XLSX col ${col} literal value`)
  }
  const exportedSumCell: ExcelJS.Cell = exportedSheet.getCell(1, pasteSumCol + 1)
  assert.equal(exportedSumCell.type, ExcelJS.ValueType.Formula, 'XLSX SUM cell should be Formula')
  const sumFormulaVal = exportedSumCell.value as { formula?: string; result?: unknown }
  assert.equal(sumFormulaVal.formula, 'SUM(A1:E1)')
  assert.ok(
    Math.abs(Number(sumFormulaVal.result) - expectedSum) < 1e-6,
    `XLSX SUM result expected ${expectedSum}, got ${String(sumFormulaVal.result)}`,
  )

  const reopenedSheets = await xlsxBufferToSheets(xlsxBuf)
  const reopenedSheet = reopenedSheets[0]
  assert.ok(reopenedSheet?.celldata, 'reopened sheet should contain celldata')
  const getReopened = (c: number) => reopenedSheet.celldata?.find((item) => item.r === 0 && item.c === c)?.v
  for (let i = 0; i < numericCases.length; i += 1) {
    const cell = getReopened(i)
    assert.ok(cell, `reopened col ${i} should exist`)
    assert.equal(cell.v, numericCases[i].v, `reopened col ${i} numeric value`)
    assert.equal(cell.ct?.t, 'n', `reopened col ${i} numeric type`)
  }
  for (let i = 0; i < nonNumericCases.length; i += 1) {
    const col = numericCases.length + i
    const cell = getReopened(col)
    assert.ok(cell, `reopened col ${col} should exist`)
    assert.equal(cell.v, nonNumericCases[i], `reopened col ${col} literal value`)
    assert.equal(Number.isNaN(cell.v), false, `reopened col ${col} must not be NaN`)
  }
  const reopenedSum = getReopened(pasteSumCol)
  assert.ok(reopenedSum, 'reopened SUM cell should exist')
  assert.ok(
    Math.abs(Number(reopenedSum.v) - expectedSum) < 1e-6,
    `reopened SUM result expected ${expectedSum}, got ${String(reopenedSum.v)}`,
  )

  console.log('PASS  genarate() thousands/decimal parsing, SUM formula, TSV paste, and XLSX roundtrip preserve full precision without NaN')
}

  console.log('PASS  TSV paste type parsing & apostrophe stripping round-trip cleanly through XLSX')

  await runHtmlStyleTrailingNewlineRegression()
  await runTdRuleWithoutVerticalAlignRegression()
  await runRowspanOverflowRegression()
  await runPureImageClipboardFeedbackRegression()
  await runThousandsDecimalParsingRegression()
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
