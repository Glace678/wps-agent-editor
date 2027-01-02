import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import ExcelJS from 'exceljs'
import { JSDOM } from 'jsdom'
import type { Sheet } from '@fortune-sheet/core'
import {
  LANDSCAPE_PRINTABLE_WIDTH_PX,
  MIN_PRINT_FIT_SCALE,
  PORTRAIT_PRINTABLE_WIDTH_PX,
  buildExcelPrintHtml,
  buildExcelPrintModel,
  buildExcelPrintPageRuleCss,
  createExcelPrintController,
  createExcelPrintElement,
  escapeHtml,
  sanitizeCssColor,
  sanitizeCssFontFamily,
  sanitizeRasterImageDataUri,
} from '../src/lightweight-office/excel-print'
import { xlsxBufferToSheets } from '../src/lightweight-office/utils/xlsx-convert'

const PNG_1X1_DATA_URI =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

async function main() {
  // 1. Unit tests for normal cells, display text (`m`), inline strings, styles, alignments, and borders.
  {
    const sheet: Sheet = {
      name: 'Q4 Summary',
      showGridLines: 1,
      data: [
        [
          { v: 'Metric', m: 'Metric', bl: 1, ht: 0, vt: 0, bg: '#E2E8F0', fc: '#1E293B', fs: 12 },
          { v: 1234.5, m: '$1,234.50', it: 1, un: 1, cl: 1, ht: 2, vt: 2, ff: 'Calibri' },
          { v: 'ignored', ct: { t: 'inlineStr', s: [{ v: 'Rich ' }, { v: 'Text' }] }, ht: 1, vt: 1 },
        ],
        [
          { v: 'Growth', m: 'Growth' },
          { v: 0.15, m: '15.0%' },
          null,
        ],
      ],
      config: {
        columnlen: { '0': 140, '1': 110 },
        rowlen: { '0': 28 },
        borderInfo: [
          {
            rangeType: 'cell',
            value: {
              row_index: 0,
              col_index: 0,
              t: { style: 8, color: '#000000' },
              b: { style: 1, color: '#334155' },
              l: null,
              r: null,
            },
          },
          {
            rangeType: 'range',
            borderType: 'border-outside',
            style: 13,
            color: '#111827',
            range: [{ row: [1, 1], column: [0, 1] }],
          },
        ],
      },
    }

    const { html, model } = buildExcelPrintHtml(sheet)
    assert.equal(model.renderedRows, 2)
    assert.equal(model.renderedCols, 3)
    assert.equal(model.truncated, false)
    assert.equal(model.showGridLines, true)
    assert.ok(html.includes('class="excel-print-document"'))
    assert.ok(html.includes('class="excel-print-table excel-print-gridlines"'))
    assert.ok(html.includes('<div class="excel-print-title">Q4 Summary</div>'))
    assert.ok(html.includes('$1,234.50'), 'must prefer formatted display text `m` over raw `v`')
    assert.ok(html.includes('Rich Text'), 'must render inlineStr runs when `m` is absent')
    assert.ok(html.includes('font-weight:700'))
    assert.ok(html.includes('font-style:italic'))
    assert.ok(html.includes('text-decoration:underline line-through'))
    assert.ok(html.includes('text-align:center'))
    assert.ok(html.includes('text-align:right'))
    assert.ok(html.includes('text-align:left'))
    assert.ok(html.includes('vertical-align:middle'))
    assert.ok(html.includes('vertical-align:bottom'))
    assert.ok(html.includes('vertical-align:top'))
    assert.ok(html.includes('background-color:#E2E8F0'))
    assert.ok(html.includes('color:#1E293B'))
    assert.ok(html.includes('font-size:12pt'))
    assert.ok(html.includes('font-family:Calibri'))
    assert.ok(html.includes('border-top:2px solid #000000'))
    assert.ok(html.includes('border-bottom:1px solid #334155'))
    assert.ok(html.includes('border-left:3px solid #111827'))
    assert.ok(html.includes('<col style="width:140px">'))
  }

  // 2. Merged cells (`rowSpan`/`colSpan`), covered cell omission, and hidden rows/columns.
  {
    const sheet: Sheet = {
      name: 'MergedAndHidden',
      showGridLines: false,
      celldata: [
        { r: 0, c: 0, v: { v: 'Title', m: 'Title', mc: { r: 0, c: 0, rs: 2, cs: 3 } } },
        { r: 0, c: 3, v: { v: 'HiddenCol', m: 'HiddenCol' } },
        { r: 1, c: 3, v: { v: 'HiddenCol2', m: 'HiddenCol2' } },
        { r: 2, c: 0, v: { v: 'HiddenRow', m: 'HiddenRow' } },
        { r: 3, c: 0, v: { v: 'A4', m: 'A4' } },
        { r: 3, c: 1, v: { v: 'B4', m: 'B4' } },
        { r: 3, c: 2, v: { v: 'C4', m: 'C4' } },
      ],
      config: {
        merge: {
          '0_0': { r: 0, c: 0, rs: 2, cs: 3 },
        },
        rowhidden: { '2': 1 },
        colhidden: { '1': 1, '3': 1 },
        borderInfo: [
          {
            rangeType: 'range',
            borderType: 'border-outside',
            style: 8,
            color: '#0F172A',
            range: [{ row: [0, 1], column: [0, 2] }],
          },
        ],
      },
    }

    const { html, model } = buildExcelPrintHtml(sheet)
    assert.equal(model.showGridLines, false)
    assert.ok(!html.includes('excel-print-gridlines'), 'gridlines class must be omitted when showGridLines is false')
    assert.equal(model.renderedRows, 3, 'row 2 is hidden so 3 of 4 rows render')
    assert.equal(model.renderedCols, 2, 'cols 1 and 3 are hidden so 2 of 4 cols render')
    // Merge 0..1 x 0..2 with col 1 hidden spans 2 visible rows and 2 visible cols.
    assert.equal(model.rows[0].cells.length, 1, 'merged anchor covers all visible cols in row 0')
    assert.equal(model.rows[0].cells[0].rowSpan, 2)
    assert.equal(model.rows[0].cells[0].colSpan, 2)
    assert.equal(model.rows[0].cells[0].text, 'Title')
    assert.equal(model.rows[0].cells[0].style.borders?.right?.color, '#0F172A', 'merged cell must inherit right border from rightmost visible cell')
    assert.equal(model.rows[0].cells[0].style.borders?.bottom?.color, '#0F172A', 'merged cell must inherit bottom border from bottommost visible cell')
    assert.equal(model.rows[1].cells.length, 0, 'row 1 cells are fully covered by the 2-row merge')
    assert.deepEqual(
      model.rows[2].cells.map((cell) => cell.text),
      ['A4', 'C4'],
      'hidden row 2 and hidden cols 1 & 3 must be excluded',
    )
    assert.ok(html.includes('rowspan="2" colspan="2"'))
    assert.ok(!html.includes('HiddenRow'))
    assert.ok(!html.includes('HiddenCol'))
    assert.ok(!html.includes('B4'))

    // Fortune's live filter/hide convention uses `{ [index]: 0 }` (presence means hidden).
    const zeroFlagSheet: Sheet = {
      name: 'FortuneZeroHidden',
      celldata: [
        { r: 0, c: 0, v: { v: 'Header', m: 'Header' } },
        { r: 1, c: 0, v: { v: 'FilteredOutRow', m: 'FilteredOutRow' } },
        { r: 2, c: 0, v: { v: 'VisibleRow', m: 'VisibleRow' } },
        { r: 0, c: 1, v: { v: 'HiddenColZero', m: 'HiddenColZero' } },
      ],
      config: {
        rowhidden: { '1': 0 },
        colhidden: { '1': 0 },
      },
    }
    const zeroResult = buildExcelPrintHtml(zeroFlagSheet)
    assert.equal(zeroResult.model.renderedRows, 2, 'row hidden with Fortune 0 flag must be excluded')
    assert.equal(zeroResult.model.renderedCols, 1, 'col hidden with Fortune 0 flag must be excluded')
    assert.ok(!zeroResult.html.includes('FilteredOutRow'))
    assert.ok(!zeroResult.html.includes('HiddenColZero'))
    assert.ok(zeroResult.html.includes('VisibleRow'))
  }

  // 3. XSS-safe escaping in both HTML output and DOM container + CSS sanitization.
  {
    assert.equal(escapeHtml('<script>alert("x")</script>&\''), '&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt;&amp;&#39;')
    assert.equal(sanitizeCssColor('#ff00aa'), '#ff00aa')
    assert.equal(sanitizeCssColor('rgb(10, 20, 30)'), 'rgb(10, 20, 30)')
    assert.equal(sanitizeCssColor('red; background:url(javascript:alert(1))'), undefined)
    assert.equal(sanitizeCssFontFamily('Arial; } body { display:none'), 'Arial  body  display:none')
    assert.equal(sanitizeCssFontFamily(';;;'), undefined)

    const xssPayload = '<script>window.__pwned=1</script><img src=x onerror=alert(1)>'
    const sheet: Sheet = {
      name: '<b>Sheet & "1"</b>',
      data: [
        [
          {
            v: xssPayload,
            m: xssPayload,
            fc: 'red; background-image: url(javascript:alert(1))',
            bg: '#fff; position:fixed',
          },
        ],
      ],
    }

    const { html } = buildExcelPrintHtml(sheet)
    assert.ok(!html.includes('<script>'), 'raw <script> tag must never appear in print HTML')
    assert.ok(!html.includes('<img '), 'raw <img> tag must never appear in print HTML')
    assert.ok(!html.includes('javascript:'), 'malicious CSS color values must be stripped')
    assert.ok(html.includes('&lt;script&gt;window.__pwned=1&lt;/script&gt;'))
    assert.ok(html.includes('&lt;b&gt;Sheet &amp; &quot;1&quot;&lt;/b&gt;'))

    const dom = new JSDOM('<!doctype html><html><body></body></html>')
    const { element } = createExcelPrintElement(sheet, dom.window.document)
    assert.equal(element.querySelectorAll('script').length, 0)
    assert.equal(element.querySelectorAll('img').length, 0)
    assert.equal(element.querySelector('td')?.textContent, xssPayload)
    assert.equal(element.querySelector('.excel-print-title')?.textContent, '<b>Sheet & "1"</b>')
    dom.window.close()
  }

  // 4. Huge sheet safety cap truncates gracefully and emits notice.
  {
    const rows = Array.from({ length: 10 }, (_, r) =>
      Array.from({ length: 5 }, (_, c) => ({ v: `R${r}C${c}`, m: `R${r}C${c}` })),
    )
    const sheet: Sheet = { name: 'HugeSheet', data: rows }
    const model = buildExcelPrintModel(sheet, { maxCells: 12 })
    assert.equal(model.totalCells, 50)
    assert.equal(model.renderedRows, 2, 'floor(12 / 5) = 2 rows')
    assert.equal(model.renderedCols, 5)
    assert.equal(model.renderedCells, 10)
    assert.equal(model.truncated, true)

    const { html } = buildExcelPrintHtml(sheet, { maxCells: 12 })
    assert.ok(html.includes('excel-print-truncation-notice'))
    assert.ok(html.includes('showing 2 of 10 rows'))
  }

  // 5. Print controller lifecycle: beforeprint, afterprint, triggerPrint fallback timer, and dispose.
  {
    const dom = new JSDOM('<!doctype html><html><body><div id="root">app</div></body></html>')
    let printCalls = 0
    const rafCallbacks: Array<() => void> = []
    let nextRafId = 1

    Object.assign(globalThis, {
      window: dom.window,
      document: dom.window.document,
      HTMLElement: dom.window.HTMLElement,
      Event: dom.window.Event,
    })
    Object.assign(dom.window, {
      print: () => {
        printCalls += 1
      },
      requestAnimationFrame: (cb: () => void) => {
        rafCallbacks.push(cb)
        return nextRafId++
      },
      cancelAnimationFrame: () => {},
    })

    const sheet: Sheet = {
      name: 'Budget',
      data: [[{ v: 'Item', m: 'Item' }, { v: 42, m: '42' }]],
    }

    const controller = createExcelPrintController({
      getActiveSheet: () => sheet,
      fallbackRestoreMs: 25,
    })

    try {
      // beforeprint mounts .excel-print-document, afterprint removes it
      dom.window.dispatchEvent(new dom.window.Event('beforeprint'))
      const mounted = dom.window.document.querySelector('.excel-print-document')
      assert.ok(mounted, 'beforeprint must mount .excel-print-document')
      assert.equal(mounted.querySelectorAll('td').length, 2)

      dom.window.dispatchEvent(new dom.window.Event('afterprint'))
      assert.equal(
        dom.window.document.querySelector('.excel-print-document'),
        null,
        'afterprint must remove temporary .excel-print-document',
      )

      // triggerPrint mounts container, calls window.print(), and fallback timer cleans up if afterprint never fires
      controller.triggerPrint()
      assert.ok(dom.window.document.querySelector('.excel-print-document'))
      assert.equal(rafCallbacks.length, 1)
      rafCallbacks.shift()?.()
      assert.equal(printCalls, 1)

      await new Promise((resolve) => setTimeout(resolve, 60))
      assert.equal(
        dom.window.document.querySelector('.excel-print-document'),
        null,
        'fallback timer must clean up .excel-print-document when afterprint does not fire',
      )
    } finally {
      controller.dispose()
      dom.window.close()
    }
  }

  // 5b. Async WebView window.print() keeps print DOM alive past 2000ms, ignores early focus jitter,
  //     cleans up immediately on afterprint, and restores on post-grace focus/visibility return.
  {
    const dom = new JSDOM('<!doctype html><html><body><div id="root">app</div></body></html>')
    const prior = ['window', 'document', 'HTMLElement', 'Event'].map((k) => [
      k,
      Object.getOwnPropertyDescriptor(globalThis, k),
    ] as const)
    let printCalls = 0
    const rafCallbacks: Array<() => void> = []
    let nextRafId = 1
    let printMediaMatches = false
    let visibilityState: DocumentVisibilityState = 'hidden'

    Object.defineProperty(dom.window.document, 'visibilityState', {
      configurable: true,
      get: () => visibilityState,
    })

    Object.assign(globalThis, {
      window: dom.window,
      document: dom.window.document,
      HTMLElement: dom.window.HTMLElement,
      Event: dom.window.Event,
    })
    Object.assign(dom.window, {
      print: () => {
        printCalls += 1
      },
      requestAnimationFrame: (cb: () => void) => {
        rafCallbacks.push(cb)
        return nextRafId++
      },
      cancelAnimationFrame: () => {},
      matchMedia: (query: string) => ({
        matches: query === 'print' ? printMediaMatches : false,
        media: query,
        addEventListener: () => {},
        removeEventListener: () => {},
      }),
    })

    const sheet: Sheet = {
      name: 'AsyncBudget',
      data: [[{ v: 'Revenue', m: 'Revenue' }, { v: 99, m: '99' }]],
    }

    const defaultController = createExcelPrintController({
      getActiveSheet: () => sheet,
    })
    const focusController = createExcelPrintController({
      getActiveSheet: () => sheet,
      focusGraceMs: 40,
    })

    try {
      // Default timeout must keep .excel-print-document mounted for >= 2000ms during async print preview.
      defaultController.triggerPrint()
      rafCallbacks.shift()?.()
      assert.equal(printCalls, 1)

      await new Promise((resolve) => setTimeout(resolve, 100))
      dom.window.dispatchEvent(new dom.window.Event('focus'))
      assert.ok(
        dom.window.document.querySelector('.excel-print-document'),
        'early focus event within grace window must not remove .excel-print-document',
      )

      await new Promise((resolve) => setTimeout(resolve, 1950))
      assert.ok(
        dom.window.document.querySelector('.excel-print-document'),
        'async window.print() must preserve .excel-print-document after 2000ms',
      )

      dom.window.dispatchEvent(new dom.window.Event('afterprint'))
      assert.equal(
        dom.window.document.querySelector('.excel-print-document'),
        null,
        'afterprint must immediately remove .excel-print-document',
      )
      defaultController.dispose()

      // Post-grace visibilitychange / focus recovery cleans up only when visible and not in print media.
      focusController.triggerPrint()
      rafCallbacks.shift()?.()
      assert.equal(printCalls, 2)
      dom.window.dispatchEvent(new dom.window.Event('focus'))
      assert.ok(dom.window.document.querySelector('.excel-print-document'))

      await new Promise((resolve) => setTimeout(resolve, 70))
      visibilityState = 'hidden'
      dom.window.document.dispatchEvent(new dom.window.Event('visibilitychange'))
      assert.ok(
        dom.window.document.querySelector('.excel-print-document'),
        'hidden visibilitychange must not remove .excel-print-document',
      )

      printMediaMatches = true
      dom.window.dispatchEvent(new dom.window.Event('focus'))
      assert.ok(
        dom.window.document.querySelector('.excel-print-document'),
        'focus while matchMedia("print") is active must not remove .excel-print-document',
      )

      printMediaMatches = false
      visibilityState = 'visible'
      dom.window.document.dispatchEvent(new dom.window.Event('visibilitychange'))
      assert.equal(
        dom.window.document.querySelector('.excel-print-document'),
        null,
        'visible visibilitychange after grace period must clean up .excel-print-document',
      )
    } finally {
      defaultController.dispose()
      focusController.dispose()
      for (const [k, desc] of prior) {
        if (desc) {
          Object.defineProperty(globalThis, k, desc)
        } else {
          delete (globalThis as Record<string, unknown>)[k]
        }
      }
      dom.window.close()
    }
  }

  // 6. Structural PRT-01 guards: wiring in LightweightDocumentEditor, ExcelEditor, and src/index.css.
  {
    const docEditorSrc = fs.readFileSync(
      path.join(root, 'src/lightweight-office/LightweightDocumentEditor.tsx'),
      'utf8',
    )
    const excelEditorSrc = fs.readFileSync(
      path.join(root, 'src/lightweight-office/editors/ExcelEditor.tsx'),
      'utf8',
    )
    const indexCss = fs.readFileSync(path.join(root, 'src/index.css'), 'utf8')

    assert.match(
      docEditorSrc,
      /<ExcelEditor[\s\S]*?onRegisterPrint=\{handleRegisterPrint\}/,
      'LightweightDocumentEditor must pass onRegisterPrint to ExcelEditor',
    )
    assert.match(
      excelEditorSrc,
      /createExcelPrintController/,
      'ExcelEditor must use createExcelPrintController',
    )
    assert.match(
      excelEditorSrc,
      /onRegisterPrint\?\.\(controller\.triggerPrint\)/,
      'ExcelEditor must register controller.triggerPrint via onRegisterPrint',
    )

    const mediaPrintStart = indexCss.indexOf('@media print')
    assert.ok(mediaPrintStart >= 0, 'src/index.css must contain @media print')
    const mediaPrintBlock = indexCss.slice(mediaPrintStart)
    assert.ok(
      mediaPrintBlock.includes('.notepad-print-document'),
      'src/index.css must preserve .notepad-print-document print rules',
    )
    assert.ok(
      mediaPrintBlock.includes('.excel-print-document'),
      'src/index.css @media print must expose .excel-print-document',
    )
    assert.match(
      mediaPrintBlock,
      /\.excel-print-document[\s\S]*?visibility:\s*visible\s*!important/,
      '.excel-print-document must explicitly override body * visibility: hidden',
    )
    assert.match(
      mediaPrintBlock,
      /\.excel-print-table\s+thead[\s\S]*?display:\s*table-header-group/,
      '@media print must repeat .excel-print-table thead across pages',
    )
    assert.match(
      mediaPrintBlock,
      /\.excel-print-sheet-stage\s*\{[^}]*display:\s*block\s*;[^}]*width:\s*100%/,
      '.excel-print-sheet-stage must use display: block and width: 100% to prevent Chromium LayoutNG page-1 push',
    )
    assert.doesNotMatch(
      mediaPrintBlock,
      /\.excel-print-sheet-stage\s*\{[^}]*display:\s*inline-block/,
      '.excel-print-sheet-stage must not use display: inline-block',
    )
    assert.ok(
      mediaPrintBlock.includes('.excel-print-images'),
      '@media print must style .excel-print-images overlay layer',
    )
    assert.ok(
      mediaPrintBlock.includes('.excel-print-image'),
      '@media print must style .excel-print-image elements',
    )
  }

  // 7. Filter-only hidden rows (`sheet.filter[*].rowhidden`) and cell-level null border clearing.
  {
    const sheet: Sheet = {
      name: 'FilterAndBorders',
      celldata: [
        { r: 0, c: 0, v: { v: 'Dept', m: 'Dept' } },
        { r: 1, c: 0, v: { v: 'HiddenByActiveFilter', m: 'HiddenByActiveFilter' } },
        { r: 2, c: 0, v: { v: 'VisibleRowClearedBorder', m: 'VisibleRowClearedBorder' } },
        { r: 3, c: 0, v: { v: 'VisibleBecauseInactiveFilter', m: 'VisibleBecauseInactiveFilter' } },
      ],
      filter: {
        '0': {
          optionstate: true,
          rowhidden: { '1': 0 },
        },
        '1': {
          optionstate: false,
          rowhidden: { '3': 0 },
        },
      } as unknown as Sheet['filter'],
      config: {
        borderInfo: [
          {
            rangeType: 'range',
            borderType: 'border-all',
            style: 1,
            color: '#111827',
            range: [{ row: [0, 3], column: [0, 0] }],
          },
          // Full 4-side null clear on (2, 0) must erase all borders from the range entry.
          {
            rangeType: 'cell',
            value: {
              row_index: 2,
              col_index: 0,
              t: null,
              r: null,
              b: null,
              l: null,
            },
          },
          // Partial null clear on (3, 0) must erase only bottom border while keeping top/left/right.
          {
            rangeType: 'cell',
            value: {
              row_index: 3,
              col_index: 0,
              b: null,
            },
          },
        ],
      },
    }

    const { html, model } = buildExcelPrintHtml(sheet)
    assert.equal(model.renderedRows, 3, 'row 1 hidden only in active sheet.filter must be excluded')
    assert.ok(!html.includes('HiddenByActiveFilter'))
    assert.ok(html.includes('VisibleRowClearedBorder'))
    assert.ok(html.includes('VisibleBecauseInactiveFilter'), 'inactive filter (optionstate: false) must not hide rows')

    const clearedCell = model.rows[1].cells[0]
    assert.equal(clearedCell.row, 2)
    assert.equal(clearedCell.style.borders, undefined, 'all-null cell border entry must clear prior range borders')

    const partialCell = model.rows[2].cells[0]
    assert.equal(partialCell.row, 3)
    assert.equal(partialCell.style.borders?.bottom, undefined, 'explicit null side must clear bottom border')
    assert.ok(partialCell.style.borders?.top, 'non-null sides must remain intact')

    const dom = new JSDOM('<!doctype html><html><body></body></html>')
    const { element } = createExcelPrintElement(sheet, dom.window.document)
    const tds = Array.from(element.querySelectorAll('td'))
    assert.equal(tds.length, 3)
    assert.equal(tds[1].textContent, 'VisibleRowClearedBorder')
    assert.equal(tds[1].style.borderTop, '')
    assert.equal(tds[1].style.borderRight, '')
    assert.equal(tds[1].style.borderBottom, '')
    assert.equal(tds[1].style.borderLeft, '')
    assert.equal(tds[2].style.borderBottom, '')
    assert.ok(tds[2].style.borderTop.length > 0)
    dom.window.close()
  }

  // 8. Rich text inline spans (`cell.ct.s`), frozen header `<thead>`, floating raster `<img>`, merges & number formats.
  {
    assert.equal(sanitizeRasterImageDataUri(PNG_1X1_DATA_URI), PNG_1X1_DATA_URI)
    assert.equal(sanitizeRasterImageDataUri('data:image/svg+xml;base64,PHN2Zz48L3N2Zz4='), undefined)
    assert.equal(sanitizeRasterImageDataUri('javascript:alert(1)'), undefined)

    const sheet: Sheet = {
      name: 'ExecutiveReport',
      frozen: { type: 'both', range: { row_focus: 0, column_focus: 0 } },
      celldata: [
        { r: 0, c: 0, v: { v: 'Region', m: 'Region', bl: 1, bg: '#F1F5F9' } },
        { r: 0, c: 1, v: { v: 'Highlights', m: 'Highlights', bl: 1, bg: '#F1F5F9' } },
        { r: 0, c: 2, v: { v: 'Total', m: 'Total', bl: 1, bg: '#F1F5F9' } },
        { r: 1, c: 0, v: { v: 'APAC', m: 'APAC', mc: { r: 1, c: 0, rs: 2, cs: 1 } } },
        {
          r: 1,
          c: 1,
          v: {
            v: 'Q1 <Alert> OK',
            m: 'Q1 <Alert> OK',
            ct: {
              fa: 'General',
              t: 'inlineStr',
              s: [
                { v: 'Q1 ', bl: 1, fc: '#1D4ED8', fs: 11, ff: 'Calibri' },
                { v: '<Alert>', it: 1, un: 1, fc: '#DC2626' },
                { v: ' OK', fc: 'red; background:url(javascript:alert(1))' },
              ],
            },
          },
        },
        { r: 1, c: 2, v: { v: 1234.5, m: '$1,234.50', ct: { fa: '$#,##0.00', t: 'n' } } },
        { r: 2, c: 1, v: { v: 'Follow-up', m: 'Follow-up' } },
        { r: 2, c: 2, v: { v: 980, m: '$980.00', ct: { fa: '$#,##0.00', t: 'n' } } },
      ],
      config: {
        merge: { '1_0': { r: 1, c: 0, rs: 2, cs: 1 } },
        columnlen: { '0': 100, '1': 160, '2': 100 },
        rowlen: { '0': 28, '1': 24, '2': 24 },
      },
      images: [
        {
          id: 'logo_ok',
          left: 100,
          top: 28,
          width: 80,
          height: 24,
          src: PNG_1X1_DATA_URI,
        },
        {
          id: 'svg_blocked',
          left: 10,
          top: 10,
          width: 40,
          height: 40,
          src: 'data:image/svg+xml;base64,PHN2Zy8+',
        },
      ],
    }

    const { html, model } = buildExcelPrintHtml(sheet)
    assert.equal(model.frozenHeaderRowCount, 1, 'frozen row 0 must be placed in <thead>')
    assert.equal(model.images.length, 1, 'only valid raster data:image/ URI should be rendered')
    assert.deepEqual(
      {
        leftPx: model.images[0].leftPx,
        topPx: model.images[0].topPx,
        widthPx: model.images[0].widthPx,
        heightPx: model.images[0].heightPx,
      },
      { leftPx: 100, topPx: 28, widthPx: 80, heightPx: 24 },
    )
    assert.ok(html.includes('<thead><tr style="height:28px">'), 'HTML must emit <thead> for frozen header row')
    assert.ok(html.includes('<tbody><tr style="height:24px">'), 'HTML must emit <tbody> for body rows')
    assert.ok(html.includes('rowspan="2"'), 'merged cells must be preserved alongside <thead>')
    assert.ok(html.includes('$1,234.50'), 'formatted numbers must be preserved')
    assert.ok(html.includes('color:#1D4ED8'), 'rich text run color must be rendered on <span>')
    assert.ok(html.includes('color:#DC2626'), 'second rich text run color must be rendered on <span>')
    assert.ok(html.includes('&lt;Alert&gt;'), 'rich text run content must be HTML-escaped')
    assert.ok(!html.includes('javascript:'), 'malicious rich text color must be stripped')
    assert.ok(html.includes('<img class="excel-print-image"'), 'HTML must render safe <img> element')
    assert.ok(!html.includes('image/svg+xml'), 'SVG data URIs must be rejected')

    const dom = new JSDOM('<!doctype html><html><body></body></html>')
    const { element } = createExcelPrintElement(sheet, dom.window.document)
    assert.equal(element.querySelectorAll('thead tr').length, 1)
    assert.equal(element.querySelectorAll('tbody tr').length, 2)
    const richSpans = element.querySelectorAll('tbody tr:first-child td:nth-child(2) span')
    assert.equal(richSpans.length, 3)
    assert.equal(richSpans[0].textContent, 'Q1 ')
    assert.equal(richSpans[1].textContent, '<Alert>')
    assert.equal(richSpans[2].textContent, ' OK')
    assert.equal((richSpans[2] as HTMLElement).style.color, '', 'invalid CSS color must not be applied on DOM span')
    const imgs = element.querySelectorAll('img.excel-print-image')
    assert.equal(imgs.length, 1)
    assert.equal(imgs[0].getAttribute('src'), PNG_1X1_DATA_URI)
    assert.equal((imgs[0] as HTMLElement).style.left, '100px')
    assert.equal((imgs[0] as HTMLElement).style.top, '28px')
    dom.window.close()

    // Cross-boundary merge guard: a rowspan crossing the frozen boundary falls back to <tbody>.
    const crossMergeModel = buildExcelPrintModel({
      name: 'CrossBoundaryMerge',
      frozen: { type: 'row', range: { row_focus: 0, column_focus: 0 } },
      celldata: [
        { r: 0, c: 0, v: { v: 'SpanningHeader', m: 'SpanningHeader', mc: { r: 0, c: 0, rs: 2, cs: 1 } } },
        { r: 0, c: 1, v: { v: 'ColB', m: 'ColB' } },
        { r: 1, c: 1, v: { v: 'ValB', m: 'ValB' } },
      ],
      config: {
        merge: { '0_0': { r: 0, c: 0, rs: 2, cs: 1 } },
      },
    })
    assert.equal(crossMergeModel.frozenHeaderRowCount, 0, 'cross-boundary rowspan must not split into <thead>')

    // Truncation safety: images completely beyond truncated bounds are skipped cleanly.
    const truncatedModel = buildExcelPrintModel(
      {
        name: 'TruncatedImages',
        data: Array.from({ length: 10 }, (_, r) =>
          Array.from({ length: 4 }, (_, c) => ({ v: `R${r}C${c}`, m: `R${r}C${c}` })),
        ),
        images: [
          { id: 'in_range', left: 0, top: 0, width: 50, height: 19, src: PNG_1X1_DATA_URI },
          { id: 'out_of_range', left: 0, top: 150, width: 50, height: 20, src: PNG_1X1_DATA_URI },
        ],
      },
      { maxCells: 8 },
    )
    assert.equal(truncatedModel.truncated, true)
    assert.equal(truncatedModel.renderedRows, 2)
    assert.equal(truncatedModel.images.length, 1)
    assert.equal(truncatedModel.images[0].id, 'in_range')

    // Hidden leading rows/columns & custom sheet defaults: visible-track image coordinates must map onto visible cells.
    const hiddenLeadModel = buildExcelPrintModel({
      name: 'HiddenLeadImage',
      defaultColWidth: 100,
      defaultRowHeight: 30,
      config: {
        rowhidden: { '0': 0 },
        colhidden: { '0': 1 },
      },
      data: [
        [{ v: 'H0' }, { v: 'H1' }],
        [{ v: 'H2' }, { v: 'Visible', m: 'Visible' }],
      ],
      images: [
        { id: 'after_hidden', left: 0, top: 0, width: 50, height: 15, src: PNG_1X1_DATA_URI },
      ],
    })
    assert.equal(hiddenLeadModel.renderedRows, 1)
    assert.equal(hiddenLeadModel.renderedCols, 1)
    assert.equal(hiddenLeadModel.images.length, 1)
    assert.equal(hiddenLeadModel.images[0].id, 'after_hidden')
    assert.equal(hiddenLeadModel.images[0].leftPx, 0)
    assert.equal(hiddenLeadModel.images[0].topPx, 0)
    assert.equal(hiddenLeadModel.images[0].widthPx, 50)
    assert.equal(hiddenLeadModel.images[0].heightPx, 15)
  }

  // 9. Wide-sheet auto-landscape @page injection, explicit portrait lock, and unified fitScale scaling.
  {
    const colCount = 18
    const colWidth = 80
    const columnlen: Record<string, number> = {}
    for (let c = 0; c < colCount; c += 1) {
      columnlen[String(c)] = colWidth
    }

    const wideSheet: Sheet = {
      name: 'Wide18Cols',
      data: [
        Array.from({ length: colCount }, (_, c) => ({
          v: `Col${c + 1}`,
          m: `Col${c + 1}`,
          fs: 12,
        })),
        Array.from({ length: colCount }, (_, c) => ({
          v: `Val${c + 1}`,
          m: `Val${c + 1}`,
          fs: 10,
        })),
        Array.from({ length: colCount }, (_, c) => ({
          v: `Row3_${c + 1}`,
          m: `Row3_${c + 1}`,
        })),
      ],
      config: {
        columnlen,
        rowlen: { '0': 28, '1': 24, '2': 24 },
      },
      images: [
        {
          id: 'col10_img',
          left: 10 * colWidth,
          top: 28,
          width: 120,
          height: 48,
          src: PNG_1X1_DATA_URI,
        },
      ],
    }

    const { html, model } = buildExcelPrintHtml(wideSheet)
    const expectedTotalWidth = colCount * colWidth
    const expectedFitScale = LANDSCAPE_PRINTABLE_WIDTH_PX / expectedTotalWidth

    assert.equal(model.pageOrientation, 'landscape', 'wide sheet without explicit orientation must switch to landscape')
    assert.equal(model.totalTableWidthPx, expectedTotalWidth)
    assert.ok(
      Math.abs(model.fitScale - expectedFitScale) < 1e-6,
      `fitScale (${model.fitScale}) must match landscape printable width / totalTableWidthPx (${expectedFitScale})`,
    )
    assert.equal(
      buildExcelPrintPageRuleCss(model),
      '@page { size: landscape; margin: 0.4in; }',
      'landscape model must emit landscape @page CSS rule',
    )
    assert.equal(model.columnWidthsPx.length, colCount)
    assert.ok(
      model.scaledTableWidthPx <= LANDSCAPE_PRINTABLE_WIDTH_PX + 1,
      `scaled table width (${model.scaledTableWidthPx}) must fit within landscape printable width`,
    )

    const expectedColWidth = Math.round(colWidth * expectedFitScale * 100) / 100
    assert.equal(model.columnWidthsPx[0], expectedColWidth)
    assert.equal(model.rows[0].heightPx, Math.round(28 * expectedFitScale * 100) / 100)
    assert.equal(model.rows[0].cells[0].style.fontSize, `${Math.round(12 * expectedFitScale * 100) / 100}pt`)
    assert.ok(html.includes('table-layout:fixed'), 'scaled wide table must use table-layout:fixed')
    assert.ok(html.includes(`width:${model.scaledTableWidthPx}px`), 'scaled wide table must declare explicit width')

    assert.equal(model.images.length, 1)
    const scaledCol10Start = model.columnWidthsPx
      .slice(0, 10)
      .reduce<number>((sum, w) => sum + (w ?? 0), 0)
    assert.ok(
      Math.abs(model.images[0].leftPx - scaledCol10Start) < 0.5,
      `col-10 image leftPx (${model.images[0].leftPx}) must align with scaled col 10 start (${scaledCol10Start})`,
    )
    assert.ok(
      Math.abs(model.images[0].topPx - (model.rows[0].heightPx ?? 0)) < 0.5,
      `image topPx (${model.images[0].topPx}) must align with scaled row 0 height (${model.rows[0].heightPx})`,
    )
    assert.ok(
      Math.abs(model.images[0].widthPx - 120 * expectedFitScale) < 1,
      `image widthPx (${model.images[0].widthPx}) must scale by fitScale`,
    )
    assert.ok(
      Math.abs(model.images[0].heightPx - 48 * expectedFitScale) < 1,
      `image heightPx (${model.images[0].heightPx}) must scale by fitScale`,
    )
    assert.ok(
      model.images[0].leftPx + model.images[0].widthPx <= model.scaledTableWidthPx + 0.5,
      'scaled col-10 image must remain inside scaled table width',
    )

    // Controller must inject <style data-excel-print-page-rules="true"> on beforeprint and remove it on afterprint.
    const dom = new JSDOM('<!doctype html><html><head></head><body><div id="root">app</div></body></html>')
    Object.assign(globalThis, {
      window: dom.window,
      document: dom.window.document,
      HTMLElement: dom.window.HTMLElement,
      Event: dom.window.Event,
    })
    const controller = createExcelPrintController({
      getActiveSheet: () => wideSheet,
      fallbackRestoreMs: 25,
    })
    try {
      dom.window.dispatchEvent(new dom.window.Event('beforeprint'))
      const injectedStyle = dom.window.document.querySelector('style[data-excel-print-page-rules="true"]')
      assert.ok(injectedStyle, 'wide sheet beforeprint must inject @page landscape style element')
      assert.equal(injectedStyle.textContent, '@page { size: landscape; margin: 0.4in; }')

      dom.window.dispatchEvent(new dom.window.Event('afterprint'))
      assert.equal(
        dom.window.document.querySelector('style[data-excel-print-page-rules="true"]'),
        null,
        'afterprint must unload injected @page style element',
      )
    } finally {
      controller.dispose()
      dom.window.close()
    }

    // Explicit portrait lock must be respected and ultra-wide tables must clamp fitScale at MIN_PRINT_FIT_SCALE (0.45).
    const ultraWidePortraitSheet: Sheet & { pageSetup: { orientation: 'portrait' } } = {
      name: 'LockedPortraitUltraWide',
      pageSetup: { orientation: 'portrait' },
      data: [
        Array.from({ length: 25 }, (_, c) => ({ v: `C${c}`, m: `C${c}` })),
      ],
      config: {
        columnlen: Object.fromEntries(Array.from({ length: 25 }, (_, c) => [String(c), 80])),
      },
    }
    const lockedModel = buildExcelPrintModel(ultraWidePortraitSheet)
    assert.equal(lockedModel.pageOrientation, 'portrait', 'explicit pageSetup.orientation=portrait must not switch to landscape')
    assert.equal(buildExcelPrintPageRuleCss(lockedModel), null, 'portrait sheet must not emit landscape @page rule')
    assert.equal(lockedModel.totalTableWidthPx, 2000)
    assert.ok(PORTRAIT_PRINTABLE_WIDTH_PX / 2000 < MIN_PRINT_FIT_SCALE)
    assert.equal(lockedModel.fitScale, MIN_PRINT_FIT_SCALE, 'fitScale must clamp at minimum readable floor 0.45')

    const portraitDom = new JSDOM('<!doctype html><html><head></head><body><div id="root">app</div></body></html>')
    Object.assign(globalThis, {
      window: portraitDom.window,
      document: portraitDom.window.document,
      HTMLElement: portraitDom.window.HTMLElement,
      Event: portraitDom.window.Event,
    })
    const portraitController = createExcelPrintController({
      getActiveSheet: () => ultraWidePortraitSheet,
      fallbackRestoreMs: 25,
    })
    try {
      portraitDom.window.dispatchEvent(new portraitDom.window.Event('beforeprint'))
      assert.equal(
        portraitDom.window.document.querySelector('style[data-excel-print-page-rules="true"]'),
        null,
        'explicit portrait sheet must not inject landscape @page style element',
      )
    } finally {
      portraitController.dispose()
      portraitDom.window.close()
    }
  }

  // 10. pageSetup.printArea & pageSetup.printTitlesRow cropping, repeating <thead>, fallbacks, and XLSX import E2E.
  {
    type SheetWithPageSetup = Sheet & {
      pageSetup?: {
        orientation?: 'portrait' | 'landscape'
        printArea?: unknown
        printTitlesRow?: unknown
      }
    }

    // 10a. printArea="A1:B3" excludes out-of-range cells and out-of-range floating images while keeping in-range ones.
    const croppedSheet: SheetWithPageSetup = {
      name: 'PrintAreaCrop',
      pageSetup: {
        printArea: 'A1:B3',
      },
      data: Array.from({ length: 10 }, (_, r) =>
        Array.from({ length: 5 }, (_, c) => ({
          v: `R${r + 1}C${c + 1}`,
          m: `R${r + 1}C${c + 1}`,
        })),
      ),
      config: {
        columnlen: { '0': 80, '1': 80, '2': 80, '3': 80, '4': 80 },
        rowlen: { '0': 20, '1': 20, '2': 20, '3': 20, '4': 20 },
      },
      images: [
        { id: 'img_inside', left: 10, top: 5, width: 40, height: 15, src: PNG_1X1_DATA_URI },
        { id: 'img_outside_right', left: 260, top: 5, width: 40, height: 15, src: PNG_1X1_DATA_URI },
        { id: 'img_outside_bottom', left: 10, top: 120, width: 40, height: 20, src: PNG_1X1_DATA_URI },
      ],
    }
    const croppedResult = buildExcelPrintHtml(croppedSheet)
    assert.equal(croppedResult.model.renderedRows, 3, 'printArea="A1:B3" must crop to 3 rows')
    assert.equal(croppedResult.model.renderedCols, 2, 'printArea="A1:B3" must crop to 2 cols')
    assert.equal(croppedResult.model.totalCells, 6)
    assert.ok(croppedResult.html.includes('R1C1'))
    assert.ok(croppedResult.html.includes('R3C2'))
    assert.ok(!croppedResult.html.includes('R1C3'), 'cells to the right of printArea must be excluded')
    assert.ok(!croppedResult.html.includes('R4C1'), 'cells below printArea must be excluded')
    assert.deepEqual(
      croppedResult.model.images.map((img) => img.id),
      ['img_inside'],
      'floating images outside printArea must be excluded and must not expand print bounds',
    )

    // 10b. Multi-area printArea (comma & ExcelJS `&&` delimiters, quoted sheet prefix with comma, `$` refs).
    const multiAreaComma: SheetWithPageSetup = {
      name: 'Q1, Q2',
      pageSetup: {
        printArea: "'Q1, Q2'!$A$1:$B$2,'Q1, Q2'!$D$2:$E$4",
      },
      data: Array.from({ length: 6 }, (_, r) =>
        Array.from({ length: 6 }, (_, c) => ({ v: `M${r}_${c}`, m: `M${r}_${c}` })),
      ),
    }
    const multiCommaModel = buildExcelPrintModel(multiAreaComma)
    assert.equal(multiCommaModel.renderedRows, 4, 'union bounding box rows 0..3 => 4 rows')
    assert.equal(multiCommaModel.renderedCols, 5, 'union bounding box cols 0..4 => 5 cols')
    assert.equal(multiCommaModel.rows[0].rowIndex, 0)
    assert.equal(multiCommaModel.rows[3].rowIndex, 3)

    const multiAreaAmp: SheetWithPageSetup = {
      name: 'AmpersandAreas',
      pageSetup: {
        printArea: '$B$2:$C$3&&$D$1:$E$4',
      },
      data: Array.from({ length: 6 }, (_, r) =>
        Array.from({ length: 6 }, (_, c) => ({ v: `A${r}_${c}`, m: `A${r}_${c}` })),
      ),
    }
    const multiAmpModel = buildExcelPrintModel(multiAreaAmp)
    assert.equal(multiAmpModel.renderedRows, 4, 'union rows 0..3 => 4 rows')
    assert.equal(multiAmpModel.renderedCols, 4, 'union cols 1..4 => 4 cols')
    assert.equal(multiAmpModel.rows[0].cells[0].text, 'A0_1')
    assert.equal(multiAmpModel.rows[3].cells[3].text, 'A3_4')

    // 10c. printTitlesRow ("1:1" and "$1:$2") generates <thead> without sheet.frozen, preserving rowSpan guard.
    const titlesOnlySheet: SheetWithPageSetup = {
      name: 'TitlesNoFrozen',
      pageSetup: {
        printTitlesRow: "'Titles No Frozen'!$1:$2",
      },
      data: [
        [{ v: 'Title1', m: 'Title1' }, { v: 'ColB', m: 'ColB' }],
        [{ v: 'SubTitle', m: 'SubTitle' }, { v: 'Units', m: 'Units' }],
        [{ v: 'Row3', m: 'Row3' }, { v: '100', m: '100' }],
        [{ v: 'Row4', m: 'Row4' }, { v: '200', m: '200' }],
      ],
    }
    const titlesOnlyResult = buildExcelPrintHtml(titlesOnlySheet)
    assert.equal(titlesOnlyResult.model.frozenHeaderRowCount, 2, 'printTitlesRow="$1:$2" must emit 2 <thead> rows')
    assert.ok(titlesOnlyResult.html.includes('<thead><tr><td>Title1</td><td>ColB</td></tr><tr><td>SubTitle</td><td>Units</td></tr></thead>'))
    assert.ok(titlesOnlyResult.html.includes('<tbody><tr><td>Row3</td><td>100</td></tr><tr><td>Row4</td><td>200</td></tr></tbody>'))

    // Cross-boundary rowSpan guard still protects <thead> when using printTitlesRow.
    const titlesCrossMergeSheet: SheetWithPageSetup = {
      name: 'TitlesCrossMerge',
      pageSetup: {
        printTitlesRow: '1:1',
      },
      celldata: [
        { r: 0, c: 0, v: { v: 'SpanTitle', m: 'SpanTitle', mc: { r: 0, c: 0, rs: 2, cs: 1 } } },
        { r: 0, c: 1, v: { v: 'H2', m: 'H2' } },
        { r: 1, c: 1, v: { v: 'V2', m: 'V2' } },
      ],
      config: {
        merge: { '0_0': { r: 0, c: 0, rs: 2, cs: 1 } },
      },
    }
    const titlesCrossMergeModel = buildExcelPrintModel(titlesCrossMergeSheet)
    assert.equal(titlesCrossMergeModel.frozenHeaderRowCount, 0, 'cross-boundary merge must prevent splitting printTitlesRow into <thead>')

    // 10d. printTitlesRow above printArea ("1:2" + "A5:B7") prepends visible title rows into <thead> and respects rowhidden & maxCells.
    const titlesAboveAreaSheet: SheetWithPageSetup = {
      name: 'TitlesAboveArea',
      pageSetup: {
        printArea: 'A5:B7',
        printTitlesRow: '1:2',
      },
      data: Array.from({ length: 10 }, (_, r) => [
        { v: `R${r + 1}A`, m: `R${r + 1}A` },
        { v: `R${r + 1}B`, m: `R${r + 1}B` },
        { v: `R${r + 1}C_OUT`, m: `R${r + 1}C_OUT` },
      ]),
      config: {
        rowhidden: { '1': 1 }, // Hide row 2 (index 1) inside printTitlesRow="1:2"
      },
    }
    const titlesAboveResult = buildExcelPrintHtml(titlesAboveAreaSheet)
    assert.equal(titlesAboveResult.model.frozenHeaderRowCount, 1, 'only visible title row 0 should be in <thead>')
    assert.deepEqual(
      titlesAboveResult.model.rows.map((row) => row.rowIndex),
      [0, 4, 5, 6],
      'visible title row 0 must prepend body rows 4..6 without hidden row 1 or skipped rows 2..3',
    )
    assert.equal(titlesAboveResult.model.renderedCols, 2)
    assert.ok(titlesAboveResult.html.includes('<thead><tr><td>R1A</td><td>R1B</td></tr></thead>'))
    assert.ok(titlesAboveResult.html.includes('<tbody><tr><td>R5A</td><td>R5B</td></tr>'))
    assert.ok(!titlesAboveResult.html.includes('R2A'), 'hidden title row must be excluded')
    assert.ok(!titlesAboveResult.html.includes('R3A'), 'rows between title and printArea must be excluded')
    assert.ok(!titlesAboveResult.html.includes('R5C_OUT'), 'columns outside printArea must be excluded')

    // Respect maxCells when prepending title rows above printArea.
    const titlesTruncatedModel = buildExcelPrintModel(titlesAboveAreaSheet, { maxCells: 4 })
    assert.equal(titlesTruncatedModel.truncated, true)
    assert.equal(titlesTruncatedModel.renderedRows, 2, 'floor(4 / 2 cols) = 2 rows')
    assert.deepEqual(titlesTruncatedModel.rows.map((row) => row.rowIndex), [0, 4])
    assert.equal(titlesTruncatedModel.frozenHeaderRowCount, 1)

    // 10e. Malformed printArea / printTitlesRow safely fall back to used range and sheet.frozen;
    //      all-hidden printArea returns empty model; printTitlesRow after printArea does not force all rows into <thead>.
    const invalidPageSetupSheet: SheetWithPageSetup = {
      name: 'InvalidPageSetupFallback',
      frozen: { type: 'row', range: { row_focus: 0, column_focus: 0 } },
      pageSetup: {
        printArea: 'NOT_A_RANGE:???',
        printTitlesRow: 'A:B',
      },
      data: [
        [{ v: 'Header', m: 'Header' }, { v: 'Val', m: 'Val' }],
        [{ v: 'Body1', m: 'Body1' }, { v: '10', m: '10' }],
        [{ v: 'Body2', m: 'Body2' }, { v: '20', m: '20' }],
      ],
    }
    const fallbackModel = buildExcelPrintModel(invalidPageSetupSheet)
    assert.equal(fallbackModel.renderedRows, 3, 'invalid printArea must fall back to full used range')
    assert.equal(fallbackModel.renderedCols, 2)
    assert.equal(fallbackModel.frozenHeaderRowCount, 1, 'invalid printTitlesRow must fall back to sheet.frozen')

    const allHiddenPrintAreaSheet: SheetWithPageSetup = {
      name: 'AllHiddenPrintArea',
      pageSetup: {
        printArea: 'A2:B3',
        printTitlesRow: '1:1',
      },
      data: [
        [{ v: 'H1', m: 'H1' }, { v: 'H2', m: 'H2' }],
        [{ v: 'D1', m: 'D1' }, { v: 'D2', m: 'D2' }],
        [{ v: 'D3', m: 'D3' }, { v: 'D4', m: 'D4' }],
      ],
      config: {
        rowhidden: { '1': 1, '2': 1 },
      },
    }
    const allHiddenModel = buildExcelPrintModel(allHiddenPrintAreaSheet)
    assert.equal(allHiddenModel.totalCells, 0, 'all-hidden printArea must yield empty print model')
    assert.equal(allHiddenModel.rows.length, 0)

    const titlesAfterAreaSheet: SheetWithPageSetup = {
      name: 'TitlesAfterArea',
      pageSetup: {
        printArea: 'A1:B2',
        printTitlesRow: '10:10',
      },
      data: [
        [{ v: 'A1', m: 'A1' }, { v: 'B1', m: 'B1' }],
        [{ v: 'A2', m: 'A2' }, { v: 'B2', m: 'B2' }],
      ],
    }
    const titlesAfterAreaModel = buildExcelPrintModel(titlesAfterAreaSheet)
    assert.equal(titlesAfterAreaModel.frozenHeaderRowCount, 0, 'printTitlesRow after printArea must not put body rows into <thead>')

    // 10f. End-to-end XLSX import via ExcelJS -> xlsxBufferToSheets -> buildExcelPrintHtml.
    const wb = new ExcelJS.Workbook()
    const ws = wb.addWorksheet('Sales Report', {
      pageSetup: {
        printArea: 'A1:B3',
        printTitlesRow: '1:1',
      },
    })
    ws.addRow(['Item', 'Amount', 'DraftNote'])
    ws.addRow(['Widget', 120, 'Internal scratchpad'])
    ws.addRow(['Gadget', 250, 'Do not print'])
    ws.addRow(['ExcludedRow', 999, 'Outside print area'])

    const rawBuf = await wb.xlsx.writeBuffer()
    const bytes = new Uint8Array(rawBuf)
    const arrayBuf = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength)
    const importedSheets = await xlsxBufferToSheets(arrayBuf)
    assert.equal(importedSheets.length, 1)

    const e2eResult = buildExcelPrintHtml(importedSheets[0])
    assert.equal(e2eResult.model.renderedRows, 3, 'imported printArea A1:B3 must limit output to 3 rows')
    assert.equal(e2eResult.model.renderedCols, 2, 'imported printArea A1:B3 must limit output to 2 cols')
    assert.equal(e2eResult.model.frozenHeaderRowCount, 1, 'imported printTitlesRow 1:1 must populate <thead>')
    assert.ok(e2eResult.html.includes('<thead>'), 'E2E HTML must emit <thead> for imported printTitlesRow')
    assert.ok(e2eResult.html.includes('Item') && e2eResult.html.includes('Gadget'))
    assert.ok(!e2eResult.html.includes('DraftNote'), 'E2E print output must not leak columns outside printArea')
    assert.ok(!e2eResult.html.includes('ExcludedRow'), 'E2E print output must not leak rows outside printArea')
  }

  console.log('excel print controller & table generator: ok')
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
