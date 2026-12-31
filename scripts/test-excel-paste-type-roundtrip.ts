import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import ExcelJS from 'exceljs'
import JSZip from 'jszip'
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

function setFormulaCell(
  core: typeof coreEsm,
  ctx: ReturnType<typeof makeContext>,
  sheetId: string,
  r: number,
  c: number,
  formula: string,
) {
  const prevSheet = ctx.currentSheetId
  ctx.currentSheetId = sheetId
  core.updateCell(ctx, r, c, null, formula)
  core.jfrefreshgrid(ctx, null, undefined)
  if (ctx.groupValuesRefreshData && ctx.groupValuesRefreshData.length > 0) {
    core.groupValuesRefresh(ctx)
  }
  ctx.currentSheetId = prevSheet
}

function performInternalCopyPaste(
  core: typeof coreEsm,
  ctx: ReturnType<typeof makeContext>,
  sourceSheetId: string,
  copyRanges: Array<{ row: [number, number]; column: [number, number] }>,
  targetSheetId: string,
  dstRow: number,
  dstCol: number,
) {
  const srcIdx = core.getSheetIndex(ctx, sourceSheetId)
  assert.notEqual(srcIdx, null, `source sheet ${sourceSheetId} should exist`)
  const srcData = ctx.luckysheetfile[srcIdx!].data!
  const firstRange = copyRanges[0]
  const trs: string[] = []
  const lines: string[] = []
  for (let r = firstRange.row[0]; r <= firstRange.row[1]; r += 1) {
    const tds: string[] = []
    const cols: string[] = []
    for (let c = firstRange.column[0]; c <= firstRange.column[1]; c += 1) {
      const cell = srcData[r]?.[c]
      const val = cell ? (cell.m != null ? cell.m : cell.v != null ? cell.v : '') : ''
      const str = String(val)
      tds.push(`<td>${str}</td>`)
      cols.push(str)
    }
    trs.push(`<tr>${tds.join('')}</tr>`)
    lines.push(cols.join('\t'))
  }
  const html = `<table data-type="fortune-copy-action-table">${trs.join('')}</table>`
  const plain = lines.join('\n')

  ctx.luckysheet_copy_save = {
    dataSheetId: sourceSheetId,
    copyRange: copyRanges,
    RowlChange: false,
    HasMC: false,
  }
  ctx.luckysheet_paste_iscut = false
  ctx.currentSheetId = targetSheetId
  const targetIdx = core.getSheetIndex(ctx, targetSheetId)
  assert.notEqual(targetIdx, null, `target sheet ${targetSheetId} should exist`)
  ctx.config = ctx.luckysheetfile[targetIdx!].config || {}
  ctx.luckysheet_select_save = [
    {
      row: [dstRow, dstRow],
      column: [dstCol, dstCol],
      row_focus: dstRow,
      column_focus: dstCol,
    },
  ]
  core.selectionCache.isPasteAction = true
  core.handlePaste(ctx, makeHtmlPasteEvent(html, plain))
}

async function runInternalCopyPasteFormulaTypeAndCalcChainRegression() {
  for (const [label, core] of [
    ['ESM', coreEsm],
    ['CJS', coreCjs],
  ] as const) {
    // 1. Formula ct.t synchronization on internal copy-paste (n -> e -> n, b, g, and date d preservation)
    {
      const ctx = makeContext(12, 12)
      ctx.formulaCache = new core.FormulaCache()
      const sheet = ctx.luckysheetfile[0]
      const sheetData = sheet.data!

      // Row 0: A1=10, B1=2 -> C1: =A1/B1 (5, ct.t='n')
      // Row 1: A2=10, B2=0 -> paste C1 into C2 -> =A2/B2 (#DIV/0!, ct.t='e')
      // Row 2: A3=20, B3=4 -> paste C2 (error cell with custom fa) into C3 -> =A3/B3 (5, ct.t='n', fa preserved)
      sheetData[0][0] = { v: 10, m: '10', ct: { fa: 'General', t: 'n' } }
      sheetData[0][1] = { v: 2, m: '2', ct: { fa: 'General', t: 'n' } }
      sheetData[1][0] = { v: 10, m: '10', ct: { fa: 'General', t: 'n' } }
      sheetData[1][1] = { v: 0, m: '0', ct: { fa: 'General', t: 'n' } }
      sheetData[2][0] = { v: 20, m: '20', ct: { fa: 'General', t: 'n' } }
      sheetData[2][1] = { v: 4, m: '4', ct: { fa: 'General', t: 'n' } }

      setFormulaCell(core, ctx, 'sheet-1', 0, 2, '=A1/B1')
      assert.equal(sheetData[0][2]?.v, 5, `${label}: initial C1 = 5`)
      assert.equal(sheetData[0][2]?.ct?.t, 'n', `${label}: initial C1 ct.t is n`)

      performInternalCopyPaste(core, ctx, 'sheet-1', [{ row: [0, 0], column: [2, 2] }], 'sheet-1', 1, 2)
      const c2 = sheetData[1][2]
      assert.ok(c2, `${label}: C2 should exist`)
      assert.equal(c2.f, '=A2/B2', `${label}: C2 shifted formula`)
      assert.equal(c2.v, '#DIV/0!', `${label}: C2 evaluates to #DIV/0!`)
      assert.equal(c2.m, '#DIV/0!', `${label}: C2 display text is #DIV/0!`)
      assert.equal(c2.ct?.t, 'e', `${label}: C2 ct.t synchronized to e`)

      // Give C2 a custom numeric format before copying to C3 to verify e -> n restores 'n' and preserves fa
      c2.ct = { fa: '0.00', t: 'e' }
      performInternalCopyPaste(core, ctx, 'sheet-1', [{ row: [1, 1], column: [2, 2] }], 'sheet-1', 2, 2)
      const c3 = sheetData[2][2]
      assert.equal(c3?.v, 5, `${label}: C3 evaluates to 5`)
      assert.equal(c3?.ct?.t, 'n', `${label}: C3 ct.t restored from e to n`)
      assert.equal(c3?.ct?.fa, '0.00', `${label}: C3 custom number format preserved`)

      // Boolean & string formula results via internal copy-paste
      // D1 = IF(B1=0, TRUE, A1/B1) -> numeric 5 (t='n'); copy to D2 where B2=0 -> TRUE (t='b')
      setFormulaCell(core, ctx, 'sheet-1', 0, 3, '=IF(B1=0,TRUE,A1/B1)')
      assert.equal(sheetData[0][3]?.ct?.t, 'n', `${label}: D1 initially numeric`)
      performInternalCopyPaste(core, ctx, 'sheet-1', [{ row: [0, 0], column: [3, 3] }], 'sheet-1', 1, 3)
      assert.equal(sheetData[1][3]?.v, true, `${label}: D2 evaluates to true`)
      assert.equal(sheetData[1][3]?.ct?.t, 'b', `${label}: D2 ct.t synchronized to b`)

      // E1 = IF(B1=0, "zero", A1/B1) -> numeric 5 (t='n'); copy to E2 where B2=0 -> "zero" (t='g')
      setFormulaCell(core, ctx, 'sheet-1', 0, 4, '=IF(B1=0,"zero",A1/B1)')
      assert.equal(sheetData[0][4]?.ct?.t, 'n', `${label}: E1 initially numeric`)
      performInternalCopyPaste(core, ctx, 'sheet-1', [{ row: [0, 0], column: [4, 4] }], 'sheet-1', 1, 4)
      assert.equal(sheetData[1][4]?.v, 'zero', `${label}: E2 evaluates to "zero"`)
      assert.equal(sheetData[1][4]?.ct?.t, 'g', `${label}: E2 ct.t synchronized to g`)

      // Date-formatted formula cell preserves ct.t === 'd' and ct.fa when returning date serial
      sheetData[4][0] = { v: 46037, m: '2026-01-15', ct: { fa: 'yyyy-mm-dd', t: 'd' } }
      sheetData[5][0] = { v: 46038, m: '2026-01-16', ct: { fa: 'yyyy-mm-dd', t: 'd' } }
      setFormulaCell(core, ctx, 'sheet-1', 4, 1, '=A5+1')
      sheetData[4][1]!.ct = { fa: 'yyyy-mm-dd', t: 'd' }
      performInternalCopyPaste(core, ctx, 'sheet-1', [{ row: [4, 4], column: [1, 1] }], 'sheet-1', 5, 1)
      assert.equal(sheetData[5][1]?.v, 46039, `${label}: B6 date serial`)
      assert.equal(sheetData[5][1]?.ct?.t, 'd', `${label}: B6 preserves ct.t === d`)
      assert.equal(sheetData[5][1]?.ct?.fa, 'yyyy-mm-dd', `${label}: B6 preserves date ct.fa`)

      // Verify XLSX XML emits t="e" for C2 and round-trips cleanly
      const xlsxBuf = await sheetsToXlsxBuffer(ctx.luckysheetfile as unknown as Sheet[])
      const zip = await JSZip.loadAsync(xlsxBuf)
      const sheetXml = await zip.file('xl/worksheets/sheet1.xml')?.async('string')
      assert.ok(sheetXml, `${label}: sheet1.xml should exist in exported XLSX`)
      assert.match(
        sheetXml!,
        /<c r="C2"[^>]*\bt="e"[^>]*>/,
        `${label}: exported XML must write t="e" for C2 #DIV/0! formula cell`,
      )
      assert.doesNotMatch(
        sheetXml!,
        /<c r="C2"[^>]*\bt="str"[^>]*>/,
        `${label}: exported XML must not write t="str" for C2 #DIV/0! formula cell`,
      )

      const reopenedWb = new ExcelJS.Workbook()
      await reopenedWb.xlsx.load(Buffer.from(xlsxBuf) as unknown as ArrayBuffer)
      const reopenedWs = reopenedWb.getWorksheet('Sheet1')!
      const reopenedC2 = reopenedWs.getCell('C2')
      assert.equal(reopenedC2.type, ExcelJS.ValueType.Formula, `${label}: reopened C2 is Formula`)
      assert.deepEqual(
        reopenedC2.value,
        { formula: 'A2/B2', result: { error: '#DIV/0!' } },
        `${label}: reopened C2 preserves error result`,
      )

      const reopenedSheets = await xlsxBufferToSheets(xlsxBuf)
      const reopenedCellC2 = reopenedSheets[0]?.celldata?.find((item) => item.r === 1 && item.c === 2)?.v
      assert.equal(reopenedCellC2?.ct?.t, 'e', `${label}: xlsxBufferToSheets keeps C2 ct.t === e`)
      assert.equal(reopenedCellC2?.v, '#DIV/0!', `${label}: xlsxBufferToSheets keeps C2 v === #DIV/0!`)
    }

    // 2. Overwriting a formula cell via internal copy-paste cleans calcChain & updates downstream dependents
    {
      const ctx = makeContext(10, 10)
      ctx.formulaCache = new core.FormulaCache()
      const sheet = ctx.luckysheetfile[0]
      const sheetData = sheet.data!

      sheetData[0][0] = { v: 10, m: '10', ct: { fa: 'General', t: 'n' } } // A1
      sheetData[0][1] = { v: 2, m: '2', ct: { fa: 'General', t: 'n' } } // B1
      sheetData[0][4] = { v: 7, m: '7', ct: { fa: 'General', t: 'n' } } // E1 (plain value)
      setFormulaCell(core, ctx, 'sheet-1', 0, 2, '=A1/B1') // C1 = 5
      setFormulaCell(core, ctx, 'sheet-1', 0, 3, '=C1*2') // D1 = 10
      assert.equal(sheetData[0][2]?.v, 5, `${label}: C1 initial = 5`)
      assert.equal(sheetData[0][3]?.v, 10, `${label}: D1 initial = 10`)
      assert.equal(
        sheet.calcChain!.filter((item) => item.r === 0 && item.c === 2).length,
        1,
        `${label}: C1 in calcChain before overwrite`,
      )

      // Copy plain E1 (7) over formula C1
      performInternalCopyPaste(core, ctx, 'sheet-1', [{ row: [0, 0], column: [4, 4] }], 'sheet-1', 0, 2)
      assert.equal(sheetData[0][2]?.v, 7, `${label}: C1 overwritten with 7`)
      assert.equal(sheetData[0][2]?.f, undefined, `${label}: C1 formula cleared`)
      assert.equal(
        sheet.calcChain!.filter((item) => item.r === 0 && item.c === 2).length,
        0,
        `${label}: C1 removed from calcChain after plain-value overwrite`,
      )
      assert.equal(
        ctx.formulaCache.formulaCellInfoMap?.['r0c2isheet-1'],
        undefined,
        `${label}: C1 removed from formulaCellInfoMap`,
      )
      assert.equal(sheetData[0][3]?.v, 14, `${label}: downstream D1 immediately refreshed to 14`)

      // Multi-range copy (stripFormulaOnMultiRange === true) overwriting a formula cell
      setFormulaCell(core, ctx, 'sheet-1', 2, 0, '=A1+1') // A3 = 11 (formula)
      setFormulaCell(core, ctx, 'sheet-1', 2, 1, '=A3*3') // B3 = 33 (downstream)
      sheetData[4][0] = { v: 100, m: '100', ct: { fa: 'General', t: 'n' } } // A5
      setFormulaCell(core, ctx, 'sheet-1', 4, 2, '=A5+5') // C5 = 105 (formula, will be stripped on multi-range copy)
      performInternalCopyPaste(
        core,
        ctx,
        'sheet-1',
        [
          { row: [4, 4], column: [0, 0] },
          { row: [4, 4], column: [2, 2] },
        ],
        'sheet-1',
        2,
        0,
      )
      // A3 gets A5 (100), B3 gets C5 stripped to plain 105 -> both A3 and B3 formulas removed from calcChain
      assert.equal(sheetData[2][0]?.v, 100, `${label}: multi-range paste wrote 100 to A3`)
      assert.equal(sheetData[2][0]?.f, undefined, `${label}: A3 formula cleared`)
      assert.equal(sheetData[2][1]?.v, 105, `${label}: multi-range paste stripped C5 formula to plain 105 in B3`)
      assert.equal(sheetData[2][1]?.f, undefined, `${label}: B3 formula stripped`)
      assert.equal(
        sheet.calcChain!.filter((item) => item.r === 2 && (item.c === 0 || item.c === 1)).length,
        0,
        `${label}: multi-range value overwrite cleaned calcChain for A3 and B3`,
      )
    }

    // 3. Cross-sheet internal copy-paste uses target sheetId for calcChain cleanup & downstream refresh
    {
      const ctx = makeContext(10, 10)
      ctx.formulaCache = new core.FormulaCache()
      ctx.luckysheetfile.push({
        id: 'sheet-2',
        name: 'Sheet2',
        order: 1,
        row: 10,
        column: 10,
        data: makeGrid(10, 10) as Sheet['data'],
        config: {},
        calcChain: [],
      })
      const s1 = ctx.luckysheetfile[0]
      const s2 = ctx.luckysheetfile[1]
      s1.data![0][0] = { v: 25, m: '25', ct: { fa: 'General', t: 'n' } } // Sheet1!A1 = 25
      s2.data![0][0] = { v: 4, m: '4', ct: { fa: 'General', t: 'n' } } // Sheet2!A1 = 4
      setFormulaCell(core, ctx, 'sheet-2', 0, 1, '=A1+1') // Sheet2!B1 = 5
      setFormulaCell(core, ctx, 'sheet-2', 0, 2, '=B1*10') // Sheet2!C1 = 50

      // Copy plain Sheet1!A1 (25) onto Sheet2!B1 (formula)
      performInternalCopyPaste(core, ctx, 'sheet-1', [{ row: [0, 0], column: [0, 0] }], 'sheet-2', 0, 1)
      assert.equal(s2.data![0][1]?.v, 25, `${label}: cross-sheet target Sheet2!B1 = 25`)
      assert.equal(s2.data![0][1]?.f, undefined, `${label}: cross-sheet target Sheet2!B1 formula removed`)
      assert.equal(
        s2.calcChain!.filter((item) => item.r === 0 && item.c === 1).length,
        0,
        `${label}: Sheet2!B1 removed from Sheet2 calcChain`,
      )
      assert.equal(s2.data![0][2]?.v, 250, `${label}: Sheet2 downstream C1 refreshed to 250`)
    }
  }
  console.log('PASS  internal copy-paste syncs formula ct.t (e/b/g/n/d), cleans calcChain, and refreshes dependents (ESM + CJS)')
}

  console.log('PASS  TSV paste type parsing & apostrophe stripping round-trip cleanly through XLSX')

  await runHtmlStyleTrailingNewlineRegression()
  await runTdRuleWithoutVerticalAlignRegression()
  await runRowspanOverflowRegression()
  await runPureImageClipboardFeedbackRegression()
  await runInternalCopyPasteFormulaTypeAndCalcChainRegression()
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
