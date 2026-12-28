import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  FormulaCache,
  defaultContext,
  deleteSelectedCellText,
  genarate,
  groupValuesRefresh,
  handlePaste,
  handleWithCtrlOrMetaKey,
  insertRowCol,
  jfrefreshgrid,
  selectionCache,
  updateCell,
} from '@fortune-sheet/core'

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

test('genarate strips leading apostrophe from both m and v', () => {
  const [m, ct, v] = genarate("'00123")
  assert.equal(m, '00123')
  assert.equal(v, '00123')
  assert.deepEqual(ct, { fa: '@', t: 's' })

  const [mEmpty, ctEmpty, vEmpty] = genarate("'")
  assert.equal(mEmpty, '')
  assert.equal(vEmpty, '')
  assert.deepEqual(ctEmpty, { fa: '@', t: 's' })

  const [mDouble, , vDouble] = genarate("''abc")
  assert.equal(mDouble, "'abc")
  assert.equal(vDouble, "'abc")
})

test('TSV paste parses types consistently across null, cleared {}, styled General, and preserves styles while clearing stale f/inlineStr/qp', () => {
  const ctx = makeContext(10, 12)
  const data = ctx.luckysheetfile[0].data
  const rowPayload = '\t0\tfalse\t#DIV/0!\t2026-01-15\t00123\t\'00123\t=1+1'

  // Row 0: null cells (baseline)
  ctx.luckysheet_select_save = [{ row: [0, 0], column: [0, 0], row_focus: 0, column_focus: 0 }]
  selectionCache.isPasteAction = true
  handlePaste(ctx, makePasteEvent({ plain: rowPayload }))

  // Row 1: pre-populate and clear with deleteSelectedCellText (leaves {} objects)
  for (let c = 0; c < 8; c += 1) {
    data[1][c] = { v: 'old', m: 'old', ct: { fa: 'General', t: 'g' } }
  }
  ctx.luckysheet_select_save = [{ row: [1, 1], column: [0, 7], row_focus: 1, column_focus: 0 }]
  deleteSelectedCellText(ctx)
  ctx.luckysheet_select_save = [{ row: [1, 1], column: [0, 0], row_focus: 1, column_focus: 0 }]
  selectionCache.isPasteAction = true
  handlePaste(ctx, makePasteEvent({ plain: rowPayload }))

  // Row 2: styled General cells with stale f, inlineStr, and qp
  for (let c = 0; c < 8; c += 1) {
    data[2][c] = {
      v: 999,
      m: '999',
      f: '=999',
      qp: 1,
      bg: '#ffeeaa',
      fc: '#112233',
      ff: 'Arial',
      fs: 12,
      bl: 1,
      it: 1,
      ht: 0,
      vt: 0,
      tb: 2,
      ct: { fa: 'General', t: 'inlineStr', s: [{ v: 'rich' }] },
    }
  }
  ctx.luckysheet_select_save = [{ row: [2, 2], column: [0, 0], row_focus: 2, column_focus: 0 }]
  selectionCache.isPasteAction = true
  handlePaste(ctx, makePasteEvent({ plain: rowPayload }))

  for (const r of [0, 1, 2]) {
    assert.equal(data[r][0].v, '', `row ${r} col 0 blank value`)
    assert.equal(data[r][0].m, '', `row ${r} col 0 blank display`)
    assert.equal(data[r][0].ct.t, 'g', `row ${r} col 0 blank type`)

    assert.equal(data[r][1].v, 0, `row ${r} col 1 zero value`)
    assert.equal(data[r][1].ct.t, 'n', `row ${r} col 1 zero type`)

    assert.equal(data[r][2].v, false, `row ${r} col 2 bool value`)
    assert.equal(data[r][2].m, 'FALSE', `row ${r} col 2 bool display`)
    assert.equal(data[r][2].ct.t, 'b', `row ${r} col 2 bool type`)

    assert.equal(data[r][3].v, '#DIV/0!', `row ${r} col 3 error value`)
    assert.equal(data[r][3].ct.t, 'e', `row ${r} col 3 error type`)

    assert.equal(typeof data[r][4].v, 'number', `row ${r} col 4 date serial`)
    assert.equal(data[r][4].m, '2026-01-15', `row ${r} col 4 date display`)
    assert.equal(data[r][4].ct.t, 'd', `row ${r} col 4 date type`)

    assert.equal(data[r][5].v, 123, `row ${r} col 5 numeric leading-zero value`)
    assert.equal(data[r][5].ct.t, 'n', `row ${r} col 5 numeric type`)

    assert.equal(data[r][6].v, '00123', `row ${r} col 6 apostrophe value without quote`)
    assert.equal(data[r][6].m, '00123', `row ${r} col 6 apostrophe display without quote`)
    assert.deepEqual(data[r][6].ct, { fa: '@', t: 's' }, `row ${r} col 6 apostrophe ct`)
    assert.equal(data[r][6].qp, 1, `row ${r} col 6 apostrophe qp`)

    assert.equal(data[r][7].f, '=1+1', `row ${r} col 7 formula`)
    assert.equal(data[r][7].v, 2, `row ${r} col 7 formula value`)
    assert.equal(data[r][7].ct.t, 'n', `row ${r} col 7 formula type`)
  }

  // Row 2 style preservation and stale field cleanup
  for (let c = 0; c < 8; c += 1) {
    assert.equal(data[2][c].bg, '#ffeeaa')
    assert.equal(data[2][c].fc, '#112233')
    assert.equal(data[2][c].ff, 'Arial')
    assert.equal(data[2][c].fs, 12)
    assert.equal(data[2][c].bl, 1)
    assert.equal(data[2][c].it, 1)
    assert.equal(data[2][c].ht, 0)
    assert.equal(data[2][c].vt, 0)
    assert.equal(data[2][c].tb, 2)
    assert.equal(data[2][c].ct.s, undefined)
    if (c !== 7) assert.equal(data[2][c].f, undefined)
    if (c !== 6) assert.equal(data[2][c].qp, undefined)
  }
})

test('TSV paste preserves @ text format verbatim and preserves compatible custom number/date formats', () => {
  const ctx = makeContext(6, 10)
  const data = ctx.luckysheetfile[0].data

  // Row 0: @ text format cells
  for (let c = 0; c < 8; c += 1) {
    data[0][c] = { ct: { fa: '@', t: 's' }, bg: '#eef' }
  }
  ctx.luckysheet_select_save = [{ row: [0, 0], column: [0, 0], row_focus: 0, column_focus: 0 }]
  selectionCache.isPasteAction = true
  handlePaste(ctx, makePasteEvent({ plain: '\t0\tfalse\t#DIV/0!\t2026-01-15\t00123\t\'00123\t=1+1' }))

  const expectedText = ['', '0', 'false', '#DIV/0!', '2026-01-15', '00123', "'00123", '=1+1']
  for (let c = 0; c < expectedText.length; c += 1) {
    assert.equal(data[0][c].v, expectedText[c])
    assert.equal(data[0][c].m, expectedText[c])
    assert.equal(data[0][c].ct.fa, '@')
    assert.equal(data[0][c].f, undefined)
    assert.equal(data[0][c].bg, '#eef')
  }

  // Row 1: custom number/date formats
  data[1][0] = { v: 1, m: '1.00', ct: { fa: '0.00', t: 'n' } }
  data[1][1] = { v: 1, m: '1.00', ct: { fa: '0.00', t: 'n' } }
  data[1][2] = { v: 46000, m: '2025/12/09', ct: { fa: 'yyyy/mm/dd', t: 'd' } }
  data[1][3] = { v: 46000, m: '2025/12/09', ct: { fa: 'yyyy/mm/dd', t: 'd' } }
  ctx.luckysheet_select_save = [{ row: [1, 1], column: [0, 0], row_focus: 1, column_focus: 0 }]
  selectionCache.isPasteAction = true
  handlePaste(ctx, makePasteEvent({ plain: '42\tfalse\t2026-01-15\t#DIV/0!' }))

  // Same type keeps custom format
  assert.equal(data[1][0].v, 42)
  assert.equal(data[1][0].ct.fa, '0.00')
  assert.equal(data[1][0].m, '42.00')
  assert.equal(typeof data[1][2].v, 'number')
  assert.equal(data[1][2].ct.fa, 'yyyy/mm/dd')
  assert.equal(data[1][2].m, '2026/01/15')

  // Type change updates ct
  assert.equal(data[1][1].v, false)
  assert.equal(data[1][1].ct.t, 'b')
  assert.equal(data[1][3].v, '#DIV/0!')
  assert.equal(data[1][3].ct.t, 'e')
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

if (process.exitCode) {
  console.error(`\n${passed} passed before failure`)
  process.exit(1)
}
console.log(`\n${passed} passed`)
