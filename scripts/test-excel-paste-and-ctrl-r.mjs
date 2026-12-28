import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import * as coreEsm from '@fortune-sheet/core'

const {
  FormulaCache,
  defaultContext,
  groupValuesRefresh,
  handlePaste,
  handleWithCtrlOrMetaKey,
  insertRowCol,
  jfrefreshgrid,
  selectionCache,
  updateCell,
} = coreEsm

const require = createRequire(import.meta.url)
const coreCjs = require('@fortune-sheet/core')

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

function makeGrid(rows, cols) {
  return Array.from({ length: rows }, () => Array.from({ length: cols }, () => null))
}

function makeContext(rows = 20, cols = 35, extraSheets = []) {
  const ctx = defaultContext()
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
      data: makeGrid(rows, cols),
      config: {},
      calcChain: [],
    },
    ...extraSheets,
  ]
  ctx.luckysheet_select_save = [{ row: [0, 0], column: [0, 0], row_focus: 0, column_focus: 0 }]
  return ctx
}

function makePasteEvent({ plain = '', html = '' }) {
  return {
    clipboardData: {
      files: [],
      getData(type) {
        if (type === 'text/html') return html
        if (type === 'text/plain') return plain
        return ''
      },
    },
    preventDefault() {},
    stopPropagation() {},
  }
}

let passed = 0
function test(name, fn) {
  try {
    fn()
    console.log(`PASS  ${name}`)
    passed += 1
  } catch (err) {
    console.error(`FAIL  ${name}`)
    console.error(err)
    process.exitCode = 1
  }
}

test('ragged TSV preserves rows shorter and longer than row 0 without writing undefined', () => {
  const ctx = makeContext(10, 10)
  const data = ctx.luckysheetfile[0].data
  data[1][1] = { v: 'keep', m: 'keep' }
  selectionCache.isPasteAction = true
  handlePaste(ctx, makePasteEvent({ plain: 'A\tB\tC\n1\n2\t3\t4\t5\n' }))

  assert.equal(data[0][0].v, 'A')
  assert.equal(data[0][1].v, 'B')
  assert.equal(data[0][2].v, 'C')
  assert.equal(data[1][0].v, 1)
  assert.equal(data[1][1].v, 'keep')
  assert.equal(data[2][0].v, 2)
  assert.equal(data[2][1].v, 3)
  assert.equal(data[2][2].v, 4)
  assert.equal(data[2][3].v, 5)
  assert.deepEqual(ctx.luckysheet_select_save[0].row, [0, 2])
  assert.deepEqual(ctx.luckysheet_select_save[0].column, [0, 3])
})

test('trailing empty lines in clipboard TSV do not add phantom rows', () => {
  const ctx = makeContext(10, 10)
  const data = ctx.luckysheetfile[0].data
  data[2][0] = { v: 'untouched', m: 'untouched' }
  selectionCache.isPasteAction = true
  handlePaste(ctx, makePasteEvent({ plain: 'X\tY\n10\t20\n\n\r\n' }))

  assert.equal(data[0][0].v, 'X')
  assert.equal(data[1][1].v, 20)
  assert.equal(data[2][0].v, 'untouched')
  assert.deepEqual(ctx.luckysheet_select_save[0].row, [0, 1])
})

test('RFC 4180 quoted TSV fields preserve embedded newlines, tabs, and escaped quotes', () => {
  const ctx = makeContext(10, 10)
  const data = ctx.luckysheetfile[0].data
  const payload = '"line1\r\nline2"\t"a""b"\t"tab\there"\nplain\t123\t""'
  selectionCache.isPasteAction = true
  handlePaste(ctx, makePasteEvent({ plain: payload }))

  assert.equal(data[0][0].v, 'line1\nline2')
  assert.equal(data[0][1].v, 'a"b')
  assert.equal(data[0][2].v, 'tab\there')
  assert.equal(data[1][0].v, 'plain')
  assert.equal(data[1][1].v, 123)
  assert.equal(data[1][2].v, '')
})

test('multi-cell TSV paste parses formulas, registers calcChain, and recalculates dependents', () => {
  const ctx = makeContext(10, 10)
  const sheet = ctx.luckysheetfile[0]
  const data = sheet.data
  // Pre-existing dependent cell D1 = C1 * 10
  updateCell(ctx, 0, 3, null, '=C1*10')
  jfrefreshgrid(ctx, null, undefined)
  groupValuesRefresh(ctx)

  ctx.luckysheet_select_save = [{ row: [0, 0], column: [0, 0], row_focus: 0, column_focus: 0 }]
  selectionCache.isPasteAction = true
  handlePaste(ctx, makePasteEvent({ plain: '10\t20\t=A1+B1\n30\t40\t=A2+B2' }))

  assert.equal(data[0][2].f, '=A1+B1')
  assert.equal(data[0][2].v, 30)
  assert.equal(data[1][2].f, '=A2+B2')
  assert.equal(data[1][2].v, 70)
  assert.equal(data[0][3].v, 300)
  assert.ok(sheet.calcChain.some((entry) => entry.r === 0 && entry.c === 2))
  assert.ok(sheet.calcChain.some((entry) => entry.r === 1 && entry.c === 2))

  // Updating A1 must propagate through pasted formula C1 to D1
  updateCell(ctx, 0, 0, null, 100)
  jfrefreshgrid(ctx, null, [{ row: [0, 0], column: [0, 0] }])
  groupValuesRefresh(ctx)
  assert.equal(data[0][2].v, 120)
  assert.equal(data[0][3].v, 1200)
})

test('multi-cell TSV starting with "=" routes to pasteHandler instead of single-cell formula paste', () => {
  const ctx = makeContext(10, 10)
  const data = ctx.luckysheetfile[0].data
  data[0][0] = { v: 10, m: '10' }
  ctx.luckysheet_select_save = [{ row: [0, 0], column: [1, 1], row_focus: 0, column_focus: 1 }]
  selectionCache.isPasteAction = true
  handlePaste(ctx, makePasteEvent({ plain: '=A1+1\t=A1+2' }))

  assert.equal(data[0][1].f, '=A1+1')
  assert.equal(data[0][1].v, 11)
  assert.equal(data[0][2].f, '=A1+2')
  assert.equal(data[0][2].v, 12)
})

test('single-cell formula paste registers calcChain and triggers dependent recalc', () => {
  const ctx = makeContext(10, 10)
  const sheet = ctx.luckysheetfile[0]
  const data = sheet.data
  data[0][0] = { v: 5, m: '5' }
  data[0][1] = { v: 7, m: '7' }
  updateCell(ctx, 0, 3, null, '=C1+1')
  jfrefreshgrid(ctx, null, undefined)
  groupValuesRefresh(ctx)

  ctx.luckysheet_select_save = [{ row: [0, 0], column: [2, 2], row_focus: 0, column_focus: 2 }]
  selectionCache.isPasteAction = true
  handlePaste(ctx, makePasteEvent({ plain: '=A1+B1' }))

  assert.equal(data[0][2].f, '=A1+B1')
  assert.equal(data[0][2].v, 12)
  assert.equal(data[0][3].v, 13)
  assert.ok(sheet.calcChain.some((entry) => entry.r === 0 && entry.c === 2))

  updateCell(ctx, 0, 0, null, 50)
  jfrefreshgrid(ctx, null, [{ row: [0, 0], column: [0, 0] }])
  groupValuesRefresh(ctx)
  assert.equal(data[0][2].v, 57)
  assert.equal(data[0][3].v, 58)
})

test('HTML table paste reads borderRight (not borderLeft) and reuses preParsedEle', () => {
  const ctx = makeContext(5, 5)
  let removed = false
  const mockTd = {
    className: '',
    innerText: 'bordered',
    innerHTML: 'bordered',
    colSpan: 1,
    rowSpan: 1,
    getAttribute() {
      return null
    },
    style: {
      backgroundColor: '',
      fontWeight: '400',
      fontStyle: 'normal',
      fontFamily: '',
      fontSize: '',
      color: '',
      textAlign: '',
      verticalAlign: '',
      borderTop: '',
      borderBottom: '',
      borderLeft: '',
      borderRight: '1px solid rgb(255, 0, 0)',
      borderRightWidth: '1px',
      borderRightStyle: 'solid',
      borderRightColor: 'rgb(255, 0, 0)',
    },
  }
  const mockTr = {
    getAttribute() {
      return null
    },
    querySelectorAll(sel) {
      return sel === 'td' ? [mockTd] : []
    },
  }
  const mockEle = {
    querySelectorAll(sel) {
      if (sel === 'table tr') return [mockTr]
      return []
    },
    remove() {
      removed = true
    },
  }

  selectionCache.isPasteAction = true
  handlePaste(ctx, makePasteEvent({ html: '<table><tr><td>bordered</td></tr></table>' }), mockEle)

  assert.equal(removed, true)
  assert.equal(ctx.luckysheetfile[0].data[0][0].v, 'bordered')
  const borders = ctx.luckysheetfile[0].config.borderInfo || []
  assert.ok(borders.length > 0, 'expected right border entry in borderInfo')
  assert.ok(borders[0].value.r, 'expected right border (.r) to be populated from td.style.borderRight')
  assert.equal(borders[0].value.l, undefined)
})

test('large 5,000-row paste and wide-column paste expand sheet dimensions cleanly', () => {
  const ctx = makeContext(10, 5)
  const lines = []
  for (let i = 0; i < 5000; i += 1) {
    lines.push(`r${i}\t${i}\t${i * 2}`)
  }
  const payload = lines.join('\n') + '\n'

  // Simulate Workbook.onPaste row/column expansion via insertRowCol before handlePaste
  insertRowCol(ctx, {
    type: 'row',
    index: 9,
    count: 4990,
    direction: 'rightbottom',
    id: 'sheet-1',
  })
  ctx.luckysheet_select_save = [{ row: [0, 0], column: [0, 0], row_focus: 0, column_focus: 0 }]
  selectionCache.isPasteAction = true
  handlePaste(ctx, makePasteEvent({ plain: payload }))

  const data = ctx.luckysheetfile[0].data
  assert.equal(data.length, 5000)
  assert.equal(data[0][0].v, 'r0')
  assert.equal(data[4999][0].v, 'r4999')
  assert.equal(data[4999][2].v, 9998)

  // Wide column expansion (> 5 initial columns)
  const wideRow = Array.from({ length: 40 }, (_, i) => `c${i}`).join('\t')
  insertRowCol(ctx, {
    type: 'column',
    index: 4,
    count: 35,
    direction: 'rightbottom',
    id: 'sheet-1',
  })
  ctx.luckysheet_select_save = [{ row: [0, 0], column: [0, 0], row_focus: 0, column_focus: 0 }]
  selectionCache.isPasteAction = true
  handlePaste(ctx, makePasteEvent({ plain: wideRow }))
  assert.equal(data[0].length, 40)
  assert.equal(data[0][39].v, 'c39')
})

test('Ctrl+R shifts Z1->AA1, AA1->AB1, A$1->B$1, Sheet2!A1->Sheet2!B1 and preserves $A1, $A$1, string literals, and function names', () => {
  const sheet2 = {
    id: 'sheet-2',
    name: 'Sheet2',
    order: 1,
    row: 10,
    column: 10,
    data: makeGrid(10, 10),
    config: {},
    calcChain: [],
  }
  sheet2.data[0][0] = { v: 11, m: '11' }
  sheet2.data[0][1] = { v: 22, m: '22' }

  const ctx = makeContext(12, 35, [sheet2])
  const data = ctx.luckysheetfile[0].data
  data[0][0] = { v: 1, m: '1' }
  data[0][25] = { v: 100, m: '100' } // Z1
  data[0][26] = { v: 200, m: '200' } // AA1
  data[0][27] = { v: 300, m: '300' } // AB1

  const cases = [
    { row: 1, src: '=Z1', expectedCol1: '=AA1', expectedCol2: '=AB1' },
    { row: 2, src: '=AA1', expectedCol1: '=AB1', expectedCol2: '=AC1' },
    { row: 3, src: '=$A1', expectedCol1: '=$A1', expectedCol2: '=$A1' },
    { row: 4, src: '=A$1', expectedCol1: '=B$1', expectedCol2: '=C$1' },
    { row: 5, src: '=$A$1', expectedCol1: '=$A$1', expectedCol2: '=$A$1' },
    { row: 6, src: '=Sheet2!A1', expectedCol1: '=Sheet2!B1', expectedCol2: '=Sheet2!C1' },
    { row: 7, src: '="Z1"', expectedCol1: '="Z1"', expectedCol2: '="Z1"' },
    { row: 8, src: '=LOG10(Z1)', expectedCol1: '=LOG10(AA1)', expectedCol2: '=LOG10(AB1)' },
  ]

  for (const item of cases) {
    updateCell(ctx, item.row, 0, null, item.src)
  }

  ctx.luckysheet_select_save = [{ row: [1, 8], column: [0, 2], row_focus: 1, column_focus: 0 }]
  handleWithCtrlOrMetaKey(
    ctx,
    {},
    { code: 'KeyR', shiftKey: false, preventDefault() {}, stopPropagation() {} },
    null,
    null,
    () => {},
    () => {},
  )

  for (const item of cases) {
    assert.equal(data[item.row][1].f, item.expectedCol1, `col+1 failed for ${item.src}`)
    assert.equal(data[item.row][2].f, item.expectedCol2, `col+2 failed for ${item.src}`)
  }
})

test('@fortune-sheet/react Workbook.onPaste parses HTML once and expands both rows and columns for HTML and plain-text TSV', () => {
  for (const file of ['index.esm.js', 'index.js']) {
    const src = readFileSync(
      path.join(root, 'node_modules', '@fortune-sheet', 'react', 'dist', file),
      'utf8',
    )
    assert.match(src, /var colToBeAdded = pasteCols \+ range\[0\]\.column\[0\] - curCols;/)
    assert.match(src, /type:\s*"column"/)
    assert.match(src, /handlePaste\(draftCtx,\s*e,\s*parsedEle\)/)
  }
})

function makeMockHtmlTableEle(rows) {
  const trs = rows.map((cells) => ({
    getAttribute() {
      return null
    },
    querySelectorAll(sel) {
      if (sel !== 'td') return []
      return cells.map((text) => ({
        className: '',
        innerText: text,
        innerHTML: text,
        colSpan: 1,
        rowSpan: 1,
        getAttribute() {
          return null
        },
        style: {
          backgroundColor: '',
          fontWeight: '400',
          fontStyle: 'normal',
          fontFamily: '',
          fontSize: '',
          color: '',
          textAlign: '',
          verticalAlign: '',
          borderTop: '',
          borderBottom: '',
          borderLeft: '',
          borderRight: '',
        },
      }))
    },
  }))
  return {
    removed: false,
    querySelectorAll(sel) {
      if (sel === 'table tr') return trs
      return []
    },
    remove() {
      this.removed = true
    },
  }
}

for (const [label, core] of [
  ['ESM', coreEsm],
  ['CJS', coreCjs],
]) {
  test(`${label}: internal copy-paste preserves formulas, @ leading zeros, HTML special chars, missing-m 0/false, newlines, inlineStr, and empty cells`, () => {
    const ctx = makeContext(12, 12)
    ctx.formulaCache = new core.FormulaCache()
    const sheet = ctx.luckysheetfile[0]
    const data = sheet.data

    // Row 0: formula =1+1, @ leading zero "00123", HTML special chars "a < b & c > d", missing-m { v: 0 }
    core.updateCell(ctx, 0, 0, null, '=1+1')
    core.jfrefreshgrid(ctx, null, undefined)
    core.groupValuesRefresh(ctx)
    data[0][1] = { v: '00123', m: '00123', ct: { fa: '@', t: 's' } }
    data[0][2] = { v: 'a < b & c > d', m: 'a < b & c > d', ct: { fa: 'General', t: 'g' } }
    data[0][3] = { v: 0 }

    // Row 1: missing-m { v: false }, multiline text, rich text inlineStr, empty {} and null
    data[1][0] = { v: false }
    data[1][1] = { v: 'line1\nline2', m: 'line1\nline2', ct: { fa: 'General', t: 'g' } }
    data[1][2] = {
      ct: {
        fa: 'General',
        t: 'inlineStr',
        s: [
          { v: 'Rich <' },
          { v: 'Text>' },
        ],
      },
    }
    data[1][3] = {}
    data[1][4] = null

    const copyRange = [{ row: [0, 1], column: [0, 4] }]
    const generatedHtml = core.rangeValueToHtml(ctx, 'sheet-1', copyRange)
    assert.ok(generatedHtml.includes('fortune-copy-action-table'))
    assert.ok(generatedHtml.includes('a &lt; b & c &gt; d'))

    // 1. Direct rangeValueToHtml output pasted to Row 4
    ctx.luckysheet_copy_save = {
      dataSheetId: 'sheet-1',
      copyRange,
      RowlChange: false,
      HasMC: false,
    }
    ctx.luckysheet_select_save = [{ row: [4, 4], column: [0, 0], row_focus: 4, column_focus: 0 }]
    core.selectionCache.isPasteAction = true
    core.handlePaste(ctx, makePasteEvent({ html: generatedHtml }))

    assert.equal(data[4][0].f, '=1+1', `${label}: formula preserved on internal paste`)
    assert.equal(data[4][0].v, 2, `${label}: formula value preserved`)
    assert.equal(data[4][1].v, '00123', `${label}: @ leading-zero string preserved`)
    assert.equal(data[4][1].m, '00123', `${label}: @ leading-zero display preserved`)
    assert.equal(data[4][1].ct.fa, '@', `${label}: @ format preserved`)
    assert.equal(data[4][2].v, 'a < b & c > d', `${label}: special HTML chars preserved`)
    assert.equal(data[4][3].v, 0, `${label}: missing-m numeric 0 preserved`)
    assert.equal(data[5][0].v, false, `${label}: missing-m boolean false preserved`)
    assert.equal(data[5][1].v, 'line1\nline2', `${label}: multiline text preserved`)
    assert.equal(data[5][2].ct.t, 'inlineStr', `${label}: inlineStr rich text preserved`)
    assert.equal(data[5][2].ct.s.map((run) => run.v).join(''), 'Rich <Text>')
    assert.equal(data[5][4], null, `${label}: null empty cell preserved`)

    // 2. Browser-serialized clipboard HTML (& -> &amp;, \n -> <br>) pasted to Row 7
    const browserSerializedHtml = generatedHtml
      .replace('a &lt; b & c &gt; d', 'a &lt; b &amp; c &gt; d')
      .replace('line1\nline2', 'line1<br>line2')
    ctx.luckysheet_copy_save = {
      dataSheetId: 'sheet-1',
      copyRange,
      RowlChange: false,
      HasMC: false,
    }
    ctx.luckysheet_select_save = [{ row: [7, 7], column: [0, 0], row_focus: 7, column_focus: 0 }]
    core.selectionCache.isPasteAction = true
    core.handlePaste(ctx, makePasteEvent({ html: browserSerializedHtml }))

    assert.equal(data[7][0].f, '=1+1', `${label}: formula preserved with browser-serialized HTML`)
    assert.equal(data[7][1].v, '00123', `${label}: leading zeros preserved with browser-serialized HTML`)
    assert.equal(data[7][2].v, 'a < b & c > d', `${label}: browser-escaped &amp; matched lossless path`)
    assert.equal(data[8][1].v, 'line1\nline2', `${label}: <br> matched lossless path`)
  })

  test(`${label}: externally modified clipboard HTML still falls back to external HTML parsing`, () => {
    const ctx = makeContext(10, 10)
    ctx.formulaCache = new core.FormulaCache()
    const data = ctx.luckysheetfile[0].data

    core.updateCell(ctx, 0, 0, null, '=1+1')
    core.jfrefreshgrid(ctx, null, undefined)
    core.groupValuesRefresh(ctx)
    data[0][1] = { v: '00123', m: '00123', ct: { fa: '@', t: 's' } }
    data[0][2] = { v: 'a < b & c > d', m: 'a < b & c > d', ct: { fa: 'General', t: 'g' } }

    const copyRange = [{ row: [0, 0], column: [0, 2] }]
    const tamperedHtml = core
      .rangeValueToHtml(ctx, 'sheet-1', copyRange)
      .replace('a &lt; b & c &gt; d', 'externally modified')

    ctx.luckysheet_copy_save = {
      dataSheetId: 'sheet-1',
      copyRange,
      RowlChange: false,
      HasMC: false,
    }
    ctx.luckysheet_select_save = [{ row: [3, 3], column: [0, 0], row_focus: 3, column_focus: 0 }]
    const mockEle = makeMockHtmlTableEle([['2', '00123', 'externally modified']])
    core.selectionCache.isPasteAction = true
    core.handlePaste(ctx, makePasteEvent({ html: tamperedHtml }), mockEle)

    assert.equal(mockEle.removed, true, `${label}: external HTML parser consumed preParsedEle`)
    assert.equal(data[3][0].f, undefined, `${label}: external paste does not copy internal formula`)
    assert.equal(data[3][0].v, 2, `${label}: external paste writes parsed value`)
    assert.equal(data[3][2].v, 'externally modified', `${label}: external paste writes modified text`)
  })
}

if (process.exitCode) {
  console.error(`\n${passed} passed before failure`)
  process.exit(1)
}
console.log(`\n${passed} passed`)
