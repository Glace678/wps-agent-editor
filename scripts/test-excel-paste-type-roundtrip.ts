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
import { sheetsToXlsxBuffer } from '../src/lightweight-office/utils/xlsx-convert'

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

async function runHtmlMsoTextFormatRoundtripRegression() {
  const inlineHtml = [
    '<table><tr>',
    `<td style="mso-number-format:'\\@';">00123</td>`,
    `<td style="mso-number-format:'\\@';">0</td>`,
    `<td style="mso-number-format:'\\@';">FALSE</td>`,
    '</tr></table>',
  ].join('')

  const excelStyleClassHtml = [
    '<style><!--',
    '.xl65',
    '\t{mso-style-parent:style0;',
    '\tmso-number-format:"\\@";}',
    '--></style>',
    '<table><tr>',
    '<td class="xl65">00123</td>',
    '<td class="xl65">0</td>',
    '<td class="xl65">FALSE</td>',
    '</tr></table>',
  ].join('\n')

  const standardCssClassHtml = [
    '<style>.text-cell { mso-number-format: \'\\@\'; }</style>',
    '<table><tr>',
    '<td class="text-cell">00123</td>',
    '<td class="text-cell">0</td>',
    '<td class="text-cell">FALSE</td>',
    '</tr></table>',
  ].join('')

  await withDom(async () => {
    for (const [label, core] of [
      ['ESM', coreEsm],
      ['CJS', coreCjs],
    ] as const) {
      const ctx = makeContext(8, 6)
      ctx.formulaCache = new core.FormulaCache()

      // Row 0: external inline style mso-number-format:'\@'
      ctx.luckysheet_select_save = [{ row: [0, 0], column: [0, 0], row_focus: 0, column_focus: 0 }]
      core.selectionCache.isPasteAction = true
      core.handlePaste(ctx, makeHtmlPasteEvent(inlineHtml))

      // Row 1: external <style> .xl65 rule
      ctx.luckysheet_select_save = [{ row: [1, 1], column: [0, 0], row_focus: 1, column_focus: 0 }]
      core.selectionCache.isPasteAction = true
      core.handlePaste(ctx, makeHtmlPasteEvent(excelStyleClassHtml))

      // Row 2: standard CSS <style> class rule
      ctx.luckysheet_select_save = [{ row: [2, 2], column: [0, 0], row_focus: 2, column_focus: 0 }]
      core.selectionCache.isPasteAction = true
      core.handlePaste(ctx, makeHtmlPasteEvent(standardCssClassHtml))

      // Row 3: cross-tab copy via rangeValueToHtml -> paste into fresh context
      const sourceCtx = makeContext(4, 4)
      sourceCtx.formulaCache = new core.FormulaCache()
      const sourceData = sourceCtx.luckysheetfile[0].data!
      sourceData[0][0] = { v: '00123', m: '00123', ct: { fa: '@', t: 's' } }
      sourceData[0][1] = { v: '0', m: '0', ct: { fa: '@', t: 's' } }
      sourceData[0][2] = { v: 'FALSE', m: 'FALSE', ct: { fa: 'General', t: 's' }, qp: 1 }
      const copiedHtml = core.rangeValueToHtml(sourceCtx, 'sheet-1', [
        { row: [0, 0], column: [0, 2] },
      ])
      assert.ok(typeof copiedHtml === 'string', `${label}: rangeValueToHtml returns HTML string`)
      assert.match(
        copiedHtml,
        /mso-number-format:'\\@';/,
        `${label}: rangeValueToHtml emits mso-number-format:'\\@'; for text/qp cells`,
      )

      ctx.luckysheet_select_save = [{ row: [3, 3], column: [0, 0], row_focus: 3, column_focus: 0 }]
      core.selectionCache.isPasteAction = true
      core.handlePaste(ctx, makeHtmlPasteEvent(copiedHtml))

      const expected = ['00123', '0', 'FALSE']
      const sheetData = ctx.luckysheetfile[0].data!
      for (let r = 0; r < 4; r += 1) {
        for (let c = 0; c < expected.length; c += 1) {
          const cell = sheetData[r]?.[c]
          assert.ok(cell, `${label}: row ${r} col ${c} should exist`)
          assert.equal(cell.v, expected[c], `${label}: row ${r} col ${c} v should remain string ${expected[c]}`)
          assert.equal(cell.m, expected[c], `${label}: row ${r} col ${c} m should remain string ${expected[c]}`)
          assert.equal(cell.ct?.fa, '@', `${label}: row ${r} col ${c} ct.fa should be @`)
          assert.equal(cell.ct?.t, 's', `${label}: row ${r} col ${c} ct.t should be s`)
          assert.equal(cell.qp, 1, `${label}: row ${r} col ${c} qp should be 1`)
        }
      }

      // Verify XLSX export roundtrip preserves String type for all 4 rows
      const buffer = await sheetsToXlsxBuffer(ctx.luckysheetfile as unknown as Sheet[])
      const workbook = new ExcelJS.Workbook()
      await workbook.xlsx.load(Buffer.from(buffer) as unknown as ArrayBuffer)
      const ws = workbook.getWorksheet('Sheet1')
      assert.ok(ws, `${label}: Sheet1 exists in exported XLSX`)
      for (let excelRow = 1; excelRow <= 4; excelRow += 1) {
        for (let c = 0; c < expected.length; c += 1) {
          const xCell: ExcelJS.Cell = ws.getCell(excelRow, c + 1)
          assert.equal(
            xCell.type,
            ExcelJS.ValueType.String,
            `${label}: XLSX row ${excelRow} col ${c + 1} should be String`,
          )
          assert.equal(
            xCell.value,
            expected[c],
            `${label}: XLSX row ${excelRow} col ${c + 1} should equal ${expected[c]}`,
          )
        }
      }
    }
  })
  console.log('PASS  HTML mso-number-format (inline, <style> class, and cross-tab rangeValueToHtml) preserves string types through XLSX')
}

async function runHtmlEmptyTagsAndEntitiesRegression() {
  const html = '<table><tr><td><span></span></td><td><br></td><td>A &amp; B</td></tr></table>'

  await withDom(() => {
    for (const [label, core] of [
      ['ESM', coreEsm],
      ['CJS', coreCjs],
    ] as const) {
      const ctx = makeContext(6, 6)
      ctx.formulaCache = new core.FormulaCache()
      core.selectionCache.isPasteAction = true
      core.handlePaste(ctx, makeHtmlPasteEvent(html))

      const row0 = ctx.luckysheetfile[0].data?.[0]
      assert.ok(row0, `${label}: row 0 exists`)
      const spanCell = row0[0]
      const brCell = row0[1]
      const entityCell = row0[2]

      assert.equal(spanCell?.v, undefined, `${label}: <td><span></span></td> v must be undefined`)
      assert.equal(spanCell?.m, '', `${label}: <td><span></span></td> m must be empty string`)
      assert.equal(brCell?.v, undefined, `${label}: <td><br></td> v must be undefined`)
      assert.equal(brCell?.m, '', `${label}: <td><br></td> m must be empty string`)
      assert.equal(entityCell?.v, 'A & B', `${label}: <td>A &amp; B</td> v must be decoded`)
      assert.equal(entityCell?.m, 'A & B', `${label}: <td>A &amp; B</td> m must be decoded`)
    }
  })
  console.log('PASS  HTML empty inline tags paste as blank cells and HTML entities decode cleanly')
}

async function runHtmlPasteFormulaOverwriteCalcChainRegression() {
  const html = '<table><tr><td>100</td></tr></table>'

  await withDom(() => {
    for (const [label, core] of [
      ['ESM', coreEsm],
      ['CJS', coreCjs],
    ] as const) {
      const ctx = makeContext(6, 6)
      ctx.formulaCache = new core.FormulaCache()
      const sheet = ctx.luckysheetfile[0]
      const sheetData = sheet.data!
      sheetData[0][0] = { f: '=10+5', v: 15, m: '15', ct: { fa: 'General', t: 'n' } }
      sheetData[0][1] = { f: '=A1*2', v: 30, m: '30', ct: { fa: 'General', t: 'n' } }
      sheet.calcChain = [
        { r: 0, c: 0, id: 'sheet-1', func: [true, 15, '=10+5'] },
        { r: 0, c: 1, id: 'sheet-1', func: [true, 30, '=A1*2'] },
      ]

      ctx.luckysheet_select_save = [{ row: [0, 0], column: [0, 0], row_focus: 0, column_focus: 0 }]
      core.selectionCache.isPasteAction = true
      core.handlePaste(ctx, makeHtmlPasteEvent(html))

      const a1 = sheet.data?.[0]?.[0]
      const b1 = sheet.data?.[0]?.[1]
      assert.ok(a1, `${label}: A1 exists after HTML paste`)
      assert.equal(a1.v, 100, `${label}: A1.v should be 100`)
      assert.equal(a1.f, undefined, `${label}: A1.f should be undefined after overwrite`)
      const hasA1InCalcChain = (sheet.calcChain || []).some(
        (entry) => entry.r === 0 && entry.c === 0 && entry.id === 'sheet-1',
      )
      assert.equal(hasA1InCalcChain, false, `${label}: calcChain must no longer contain A1`)
      assert.ok(b1, `${label}: B1 exists after HTML paste`)
      assert.equal(b1.v, 200, `${label}: downstream formula B1 (=A1*2) should refresh to 200`)
    }
  })
  console.log('PASS  HTML paste overwriting formula cell cleans calcChain and recalculates downstream dependents')
}

  console.log('PASS  TSV paste type parsing & apostrophe stripping round-trip cleanly through XLSX')

  await runHtmlStyleTrailingNewlineRegression()
  await runTdRuleWithoutVerticalAlignRegression()
  await runRowspanOverflowRegression()
  await runPureImageClipboardFeedbackRegression()
  await runHtmlMsoTextFormatRoundtripRegression()
  await runHtmlEmptyTagsAndEntitiesRegression()
  await runHtmlPasteFormulaOverwriteCalcChainRegression()
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
