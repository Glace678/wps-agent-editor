import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { applyPatches, enablePatches, produceWithPatches } from 'immer'
import { JSDOM } from 'jsdom'
import * as coreEsm from '@fortune-sheet/core'

const {
  FormulaCache,
  defaultContext,
  deleteSelectedCellText,
  filterPatch,
  genarate,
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

enablePatches()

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
      return sel === 'td, th' || sel === 'td' ? [mockTd] : []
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

  ctx.luckysheet_select_save = [{ row: [0, 0], column: [0, 0], row_focus: 0, column_focus: 0 }]
  selectionCache.isPasteAction = true
  handlePaste(ctx, makePasteEvent({ plain: rowPayload }))

  for (let c = 0; c < 8; c += 1) {
    data[1][c] = { v: 'old', m: 'old', ct: { fa: 'General', t: 'g' } }
  }
  ctx.luckysheet_select_save = [{ row: [1, 1], column: [0, 7], row_focus: 1, column_focus: 0 }]
  deleteSelectedCellText(ctx)
  ctx.luckysheet_select_save = [{ row: [1, 1], column: [0, 0], row_focus: 1, column_focus: 0 }]
  selectionCache.isPasteAction = true
  handlePaste(ctx, makePasteEvent({ plain: rowPayload }))

  for (let c = 0; c < 8; c += 1) {
    data[2][c] = {
      v: 999, m: '999', f: '=999', qp: 1, bg: '#ffeeaa', fc: '#112233',
      ff: 'Arial', fs: 12, bl: 1, it: 1, ht: 0, vt: 0, tb: 2,
      ct: { fa: 'General', t: 'inlineStr', s: [{ v: 'rich' }] },
    }
  }
  ctx.luckysheet_select_save = [{ row: [2, 2], column: [0, 0], row_focus: 2, column_focus: 0 }]
  selectionCache.isPasteAction = true
  handlePaste(ctx, makePasteEvent({ plain: rowPayload }))

  for (const r of [0, 1, 2]) {
    assert.equal(data[r][0].v, ''); assert.equal(data[r][0].m, ''); assert.equal(data[r][0].ct.t, 'g')
    assert.equal(data[r][1].v, 0); assert.equal(data[r][1].ct.t, 'n')
    assert.equal(data[r][2].v, false); assert.equal(data[r][2].m, 'FALSE'); assert.equal(data[r][2].ct.t, 'b')
    assert.equal(data[r][3].v, '#DIV/0!'); assert.equal(data[r][3].ct.t, 'e')
    assert.equal(typeof data[r][4].v, 'number'); assert.equal(data[r][4].m, '2026-01-15'); assert.equal(data[r][4].ct.t, 'd')
    assert.equal(data[r][5].v, 123); assert.equal(data[r][5].ct.t, 'n')
    assert.equal(data[r][6].v, '00123'); assert.equal(data[r][6].m, '00123')
    assert.deepEqual(data[r][6].ct, { fa: '@', t: 's' }); assert.equal(data[r][6].qp, 1)
    assert.equal(data[r][7].f, '=1+1'); assert.equal(data[r][7].v, 2); assert.equal(data[r][7].ct.t, 'n')
  }
  for (let c = 0; c < 8; c += 1) {
    assert.equal(data[2][c].bg, '#ffeeaa'); assert.equal(data[2][c].fc, '#112233')
    assert.equal(data[2][c].ff, 'Arial'); assert.equal(data[2][c].fs, 12)
    assert.equal(data[2][c].bl, 1); assert.equal(data[2][c].it, 1)
    assert.equal(data[2][c].ht, 0); assert.equal(data[2][c].vt, 0); assert.equal(data[2][c].tb, 2)
    assert.equal(data[2][c].ct.s, undefined)
    if (c !== 7) assert.equal(data[2][c].f, undefined)
    if (c !== 6) assert.equal(data[2][c].qp, undefined)
  }
})

test('TSV paste preserves @ text format verbatim and preserves compatible custom number/date formats', () => {
  const ctx = makeContext(6, 10)
  const data = ctx.luckysheetfile[0].data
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

  data[1][0] = { v: 1, m: '1.00', ct: { fa: '0.00', t: 'n' } }
  data[1][1] = { v: 1, m: '1.00', ct: { fa: '0.00', t: 'n' } }
  data[1][2] = { v: 46000, m: '2025/12/09', ct: { fa: 'yyyy/mm/dd', t: 'd' } }
  data[1][3] = { v: 46000, m: '2025/12/09', ct: { fa: 'yyyy/mm/dd', t: 'd' } }
  ctx.luckysheet_select_save = [{ row: [1, 1], column: [0, 0], row_focus: 1, column_focus: 0 }]
  selectionCache.isPasteAction = true
  handlePaste(ctx, makePasteEvent({ plain: '42\tfalse\t2026-01-15\t#DIV/0!' }))

  assert.equal(data[1][0].v, 42); assert.equal(data[1][0].ct.fa, '0.00'); assert.equal(data[1][0].m, '42.00')
  assert.equal(typeof data[1][2].v, 'number'); assert.equal(data[1][2].ct.fa, 'yyyy/mm/dd'); assert.equal(data[1][2].m, '2026/01/15')
  assert.equal(data[1][1].v, false); assert.equal(data[1][1].ct.t, 'b')
  assert.equal(data[1][3].v, '#DIV/0!'); assert.equal(data[1][3].ct.t, 'e')
})

test('@fortune-sheet/react Workbook.onPaste parses HTML once and delegates expansion to core handlePaste in a single setContextWithProduce transaction', () => {
  for (const file of ['index.esm.js', 'index.js']) {
    const src = readFileSync(
      path.join(root, 'node_modules', '@fortune-sheet', 'react', 'dist', file),
      'utf8',
    )
    const onPasteMatch = src.match(/var onPaste = (?:React\.)?useCallback\(function \(e\) \{\s*var _document\$activeEleme;[\s\S]*?\}, \[context, setContextWithProduce\]\);/)
    assert.ok(onPasteMatch, `expected Workbook.onPaste in ${file}`)
    const onPasteBody = onPasteMatch[0]
    assert.match(onPasteBody, /(?:core\.)?handlePaste\(draftCtx,\s*e,\s*parsedEle\)/)
    assert.doesNotMatch(onPasteBody, /\binsertRowCol\(/)
    assert.doesNotMatch(onPasteBody, /\bcanExpandForPaste\b/)
    assert.doesNotMatch(onPasteBody, /\bcolToBeAdded\b/)
    const produceCalls = onPasteBody.match(/setContextWithProduce\(/g) || []
    assert.equal(produceCalls.length, 1, `expected single setContextWithProduce transaction in ${file}, found ${produceCalls.length}`)
  }
})

test('menu paste without prior Ctrl+V succeeds on single selection while preserving read-only, empty-selection, and cell-edit guards', () => {
  const ctx = makeContext(5, 5)
  selectionCache.isPasteAction = false
  handlePaste(ctx, makePasteEvent({ plain: 'MenuA\tMenuB\n10\t20' }))
  assert.equal(ctx.luckysheetfile[0].data[0][0].v, 'MenuA')
  assert.equal(ctx.luckysheetfile[0].data[0][1].v, 'MenuB')
  assert.equal(ctx.luckysheetfile[0].data[1][0].v, 10)
  assert.equal(ctx.luckysheetfile[0].data[1][1].v, 20)

  const roCtx = makeContext(5, 5)
  roCtx.allowEdit = false
  selectionCache.isPasteAction = false
  handlePaste(roCtx, makePasteEvent({ plain: 'Blocked' }))
  assert.equal(roCtx.luckysheetfile[0].data[0][0], null)

  const noSelCtx = makeContext(5, 5)
  noSelCtx.luckysheet_select_save = []
  selectionCache.isPasteAction = false
  handlePaste(noSelCtx, makePasteEvent({ plain: 'Blocked' }))
  assert.equal(noSelCtx.luckysheetfile[0].data[0][0], null)

  const multiSelCtx = makeContext(5, 5)
  multiSelCtx.luckysheet_select_save = [
    { row: [0, 0], column: [0, 0], row_focus: 0, column_focus: 0 },
    { row: [2, 2], column: [2, 2], row_focus: 2, column_focus: 2 },
  ]
  selectionCache.isPasteAction = false
  handlePaste(multiSelCtx, makePasteEvent({ plain: 'Blocked' }))
  assert.equal(multiSelCtx.luckysheetfile[0].data[0][0], null)

  const editCtx = makeContext(5, 5)
  editCtx.luckysheetCellUpdate = [0, 0]
  selectionCache.isPasteAction = false
  const inserted = []
  const prevDoc = globalThis.document
  globalThis.document = { execCommand(cmd, _ui, val) { inserted.push([cmd, val]); return true } }
  try {
    handlePaste(editCtx, makePasteEvent({ plain: 'inline text' }))
  } finally {
    if (prevDoc === undefined) delete globalThis.document
    else globalThis.document = prevDoc
  }
  assert.deepEqual(inserted, [['insertText', 'inline text']])
  assert.equal(editCtx.luckysheetfile[0].data[0][0], null)
})

test('HTML table with <thead><th> headers, mixed th/td, and colspan/rowspan wider in later rows parses all cells cleanly', () => {
  const dom = new JSDOM('<!doctype html><html><body></body></html>')
  const prevDoc = globalThis.document
  globalThis.document = dom.window.document
  try {
    const ctx = makeContext(10, 10)
    const html = '<table><thead><tr><th>Item</th><th>Qty</th></tr></thead><tbody><tr><th rowspan="2">Group</th><td>Apple</td><td>5</td></tr><tr><td colspan="2">Total</td></tr></tbody></table>'
    selectionCache.isPasteAction = false
    handlePaste(ctx, makePasteEvent({ html, plain: 'Item\tQty\nGroup\tApple\t5\nTotal' }))
    const data = ctx.luckysheetfile[0].data
    assert.equal(data[0][0].v, 'Item'); assert.equal(data[0][1].v, 'Qty')
    assert.equal(data[1][0].v, 'Group'); assert.equal(data[1][0].mc.rs, 2)
    assert.equal(data[1][1].v, 'Apple'); assert.equal(data[1][2].v, 5)
    assert.equal(data[2][0].mc.r, 1); assert.equal(data[2][1].v, 'Total'); assert.equal(data[2][1].mc.cs, 2)
  } finally {
    if (prevDoc === undefined) delete globalThis.document
    else globalThis.document = prevDoc
    dom.window.close()
  }
})

test('plain text and non-table HTML containing "table" substring fall back to plain-text paste instead of being dropped', () => {
  const dom = new JSDOM('<!doctype html><html><body></body></html>')
  const prevDoc = globalThis.document
  globalThis.document = dom.window.document
  try {
    const ctx1 = makeContext(5, 5)
    selectionCache.isPasteAction = false
    handlePaste(ctx1, makePasteEvent({ plain: 'portable' }))
    assert.equal(ctx1.luckysheetfile[0].data[0][0].v, 'portable')

    const ctx2 = makeContext(5, 5)
    selectionCache.isPasteAction = false
    handlePaste(ctx2, makePasteEvent({ html: '<p>See table 1 for details</p>', plain: 'See table 1 for details' }))
    assert.equal(ctx2.luckysheetfile[0].data[0][0].v, 'See table 1 for details')

    const ctx3 = makeContext(5, 5)
    selectionCache.isPasteAction = false
    handlePaste(ctx3, makePasteEvent({ html: '<table></table>', plain: 'fallback-empty-table' }))
    assert.equal(ctx3.luckysheetfile[0].data[0][0].v, 'fallback-empty-table')
  } finally {
    if (prevDoc === undefined) delete globalThis.document
    else globalThis.document = prevDoc
    dom.window.close()
  }
})

test('expanding row+column paste in a single produceWithPatches transaction rolls back atomically in one Ctrl+Z undo step', () => {
  const initialCtx = makeContext(3, 2)
  initialCtx.luckysheetfile[0].data[0][0] = { v: 'orig', m: 'orig' }
  const range = initialCtx.luckysheet_select_save
  const payload = 'A\tB\tC\tD\n1\t2\t3\t4\n5\t6\t7\t8\n9\t10\t11\t12'
  const [afterPaste, patches, inversePatches] = produceWithPatches(initialCtx, (draftCtx) => {
    const sheetData = draftCtx.luckysheetfile[0].data
    insertRowCol(draftCtx, { type: 'row', index: sheetData.length - 1, count: 4 - sheetData.length, direction: 'rightbottom', id: draftCtx.currentSheetId })
    draftCtx.luckysheet_select_save = range
    insertRowCol(draftCtx, { type: 'column', index: sheetData[0].length - 1, count: 4 - sheetData[0].length, direction: 'rightbottom', id: draftCtx.currentSheetId })
    draftCtx.luckysheet_select_save = range
    handlePaste(draftCtx, makePasteEvent({ plain: payload }))
  })
  assert.ok(patches.length > 0)
  const filteredInverse = filterPatch(inversePatches)
  assert.ok(filteredInverse.length > 0)
  assert.equal(afterPaste.luckysheetfile[0].data.length, 4)
  assert.equal(afterPaste.luckysheetfile[0].data[0].length, 4)
  assert.equal(afterPaste.luckysheetfile[0].data[0][0].v, 'A')
  assert.equal(afterPaste.luckysheetfile[0].data[3][3].v, 12)
  const afterUndo = applyPatches(afterPaste, filteredInverse)
  assert.equal(afterUndo.luckysheetfile[0].data.length, 3)
  assert.equal(afterUndo.luckysheetfile[0].data[0].length, 2)
  assert.equal(afterUndo.luckysheetfile[0].data[0][0].v, 'orig')
  assert.equal(afterUndo.luckysheetfile[0].data[1][1], null)
})

test('document-shortcuts.tsx and ExcelEditor.tsx wire menu paste gate and Ctrl+Shift+V pasteTextOnly plain-text bypass', () => {
  const shortcutsSrc = readFileSync(
    path.join(root, 'src', 'lightweight-office', 'document-shortcuts.tsx'),
    'utf8',
  )
  assert.match(shortcutsSrc, /'pasteTextOnly'/)
  assert.match(shortcutsSrc, /pasteTextOnly:\s*\(invocation\)\s*=>\s*\{[\s\S]*?executeActiveEditorEditAction\('pasteTextOnly',\s*invocation\)/)

  const excelSrc = readFileSync(
    path.join(root, 'src', 'lightweight-office', 'editors', 'ExcelEditor.tsx'),
    'utf8',
  )
  assert.match(excelSrc, /selectionCache\.isPasteAction\s*=\s*true/)
  assert.match(excelSrc, /pasteTextOnly:\s*\(invocation\)\s*=>/)
  assert.match(excelSrc, /readExcelClipboardForPaste\(\{\s*textOnly:\s*true\s*\}\)/)
  assert.match(excelSrc, /if\s*\(!textOnly && payload\.html\)\s*dataTransfer\.setData\('text\/html', payload\.html\)/)
  assert.match(excelSrc, /showPasteHint\(invocation\?\.pasteHint \?\? 'Press Ctrl\+V to paste'\)/)
})

function makeMockHtmlTableEle(rows) {
  const trs = rows.map((cells) => ({
    getAttribute() { return null },
    querySelectorAll(sel) {
      if (sel !== 'td' && sel !== 'td, th') return []
      return cells.map((text) => ({
        className: '',
        innerText: text,
        innerHTML: text,
        colSpan: 1,
        rowSpan: 1,
        getAttribute() { return null },
        style: {
          backgroundColor: '', fontWeight: '400', fontStyle: 'normal',
          fontFamily: '', fontSize: '', color: '', textAlign: '', verticalAlign: '',
          borderTop: '', borderBottom: '', borderLeft: '', borderRight: '',
        },
      }))
    },
  }))
  return {
    removed: false,
    querySelectorAll(sel) { return sel === 'table tr' ? trs : [] },
    remove() { this.removed = true },
  }
}

for (const [label, core] of [
  ['ESM', coreEsm],
  ['CJS', coreCjs],
]) {
  test(`${label}: internal copy-paste preserves formulas, @ leading zeros, HTML special chars, missing-m 0/false, newlines, inlineStr, and empty cells`, () => {
    const ctx = makeContext(12, 12)
    ctx.formulaCache = new core.FormulaCache()
    const data = ctx.luckysheetfile[0].data

    core.updateCell(ctx, 0, 0, null, '=1+1')
    core.jfrefreshgrid(ctx, null, undefined)
    core.groupValuesRefresh(ctx)
    data[0][1] = { v: '00123', m: '00123', ct: { fa: '@', t: 's' } }
    data[0][2] = { v: 'a < b & c > d', m: 'a < b & c > d', ct: { fa: 'General', t: 'g' } }
    data[0][3] = { v: 0 }
    data[1][0] = { v: false }
    data[1][1] = { v: 'line1\nline2', m: 'line1\nline2', ct: { fa: 'General', t: 'g' } }
    data[1][2] = { ct: { fa: 'General', t: 'inlineStr', s: [{ v: 'Rich <' }, { v: 'Text>' }] } }
    data[1][3] = {}
    data[1][4] = null

    const copyRange = [{ row: [0, 1], column: [0, 4] }]
    const generatedHtml = core.rangeValueToHtml(ctx, 'sheet-1', copyRange)
    assert.ok(generatedHtml.includes('fortune-copy-action-table'))
    assert.ok(generatedHtml.includes('a &lt; b & c &gt; d'))

    ctx.luckysheet_copy_save = { dataSheetId: 'sheet-1', copyRange, RowlChange: false, HasMC: false }
    ctx.luckysheet_select_save = [{ row: [4, 4], column: [0, 0], row_focus: 4, column_focus: 0 }]
    core.selectionCache.isPasteAction = true
    core.handlePaste(ctx, makePasteEvent({ html: generatedHtml }))

    assert.equal(data[4][0].f, '=1+1')
    assert.equal(data[4][0].v, 2)
    assert.equal(data[4][1].v, '00123')
    assert.equal(data[4][1].m, '00123')
    assert.equal(data[4][1].ct.fa, '@')
    assert.equal(data[4][2].v, 'a < b & c > d')
    assert.equal(data[4][3].v, 0)
    assert.equal(data[5][0].v, false)
    assert.equal(data[5][1].v, 'line1\nline2')
    assert.equal(data[5][2].ct.t, 'inlineStr')
    assert.equal(data[5][2].ct.s.map((run) => run.v).join(''), 'Rich <Text>')
    assert.equal(data[5][4], null)

    const browserSerializedHtml = generatedHtml
      .replace('a &lt; b & c &gt; d', 'a &lt; b &amp; c &gt; d')
      .replace('line1\nline2', 'line1<br>line2')
    ctx.luckysheet_copy_save = { dataSheetId: 'sheet-1', copyRange, RowlChange: false, HasMC: false }
    ctx.luckysheet_select_save = [{ row: [7, 7], column: [0, 0], row_focus: 7, column_focus: 0 }]
    core.selectionCache.isPasteAction = true
    core.handlePaste(ctx, makePasteEvent({ html: browserSerializedHtml }))

    assert.equal(data[7][0].f, '=1+1')
    assert.equal(data[7][1].v, '00123')
    assert.equal(data[7][2].v, 'a < b & c > d')
    assert.equal(data[8][1].v, 'line1\nline2')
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

    ctx.luckysheet_copy_save = { dataSheetId: 'sheet-1', copyRange, RowlChange: false, HasMC: false }
    ctx.luckysheet_select_save = [{ row: [3, 3], column: [0, 0], row_focus: 3, column_focus: 0 }]
    const mockEle = makeMockHtmlTableEle([['2', '00123', 'externally modified']])
    core.selectionCache.isPasteAction = true
    core.handlePaste(ctx, makePasteEvent({ html: tamperedHtml }), mockEle)

    assert.equal(mockEle.removed, true, `${label}: external HTML parser consumed preParsedEle`)
    assert.equal(data[3][0].f, undefined, `${label}: external paste does not copy internal formula`)
    assert.equal(data[3][0].v, 2, `${label}: external paste writes parsed value`)
    assert.equal(data[3][2].v, 'externally modified', `${label}: external paste writes modified text`)
  })

  test(`${label}: tiled copy-paste (timesH > 1, timesC > 1) isolates inlineStr, ps comments, custom ct, and merged cells without reference aliasing`, () => {
    const ctx = makeContext(12, 12)
    ctx.formulaCache = new core.FormulaCache()
    const data = ctx.luckysheetfile[0].data
    ctx.config = ctx.luckysheetfile[0].config
    ctx.config.merge = { '0_2': { r: 0, c: 2, rs: 2, cs: 1 } }

    data[0][0] = {
      ct: {
        fa: 'General',
        t: 'inlineStr',
        s: [{ v: 'Bold', bl: 1 }, { v: 'Plain', fc: '#123456' }],
      },
      ps: { value: 'note-0', left: 10, top: 20, width: 100, height: 60, isshow: false },
    }
    data[0][1] = { v: 12.5, m: '12.50', ct: { fa: '0.00', t: 'n' } }
    data[0][2] = { v: 'Merged', m: 'Merged', mc: { r: 0, c: 2, rs: 2, cs: 1 } }
    data[1][0] = { v: 'row2', m: 'row2', ct: { fa: '@', t: 's' } }
    data[1][1] = { v: 7, m: '7', ct: { fa: 'General', t: 'n' } }
    data[1][2] = { mc: { r: 0, c: 2 } }

    const copyRange = [{ row: [0, 1], column: [0, 2] }]
    const html = core.rangeValueToHtml(ctx, 'sheet-1', copyRange)
    ctx.luckysheet_copy_save = { dataSheetId: 'sheet-1', copyRange, RowlChange: false, HasMC: true }
    ctx.luckysheet_paste_iscut = false
    // Paste 2x3 block into a 4x6 target (timesH = 2, timesC = 2 => 4 tiled copies)
    ctx.luckysheet_select_save = [{ row: [4, 7], column: [0, 5], row_focus: 4, column_focus: 0 }]
    core.selectionCache.isPasteAction = true
    core.handlePaste(ctx, makePasteEvent({ html }))

    // Verify all 4 tiles received values and proper merged cell anchors
    for (const [rBase, cBase] of [[4, 0], [4, 3], [6, 0], [6, 3]]) {
      assert.equal(data[rBase][cBase].ct.s[0].v, 'Bold', `${label}: tile (${rBase},${cBase}) inlineStr`)
      assert.equal(data[rBase][cBase].ps.value, 'note-0', `${label}: tile (${rBase},${cBase}) ps comment`)
      assert.equal(data[rBase][cBase + 1].ct.fa, '0.00', `${label}: tile (${rBase},${cBase}) custom ct`)
      assert.deepEqual(
        data[rBase][cBase + 2].mc,
        { r: rBase, c: cBase + 2, rs: 2, cs: 1 },
        `${label}: tile (${rBase},${cBase}) merge anchor`,
      )
      assert.deepEqual(
        data[rBase + 1][cBase + 2].mc,
        { r: rBase, c: cBase + 2 },
        `${label}: tile (${rBase},${cBase}) merge slave`,
      )
      assert.deepEqual(
        ctx.config.merge[`${rBase}_${cBase + 2}`],
        { r: rBase, c: cBase + 2, rs: 2, cs: 1 },
        `${label}: tile (${rBase},${cBase}) registered in cfg.merge`,
      )
    }

    // Mutate tile (4,0) deeply and confirm source and all other tiles remain completely untouched
    data[4][0].ct.s[0].v = 'MUTATED_RUN'
    data[4][0].ps.value = 'MUTATED_NOTE'
    data[4][1].ct.fa = '0.0000'
    data[4][2].mc.rs = 99

    assert.equal(data[0][0].ct.s[0].v, 'Bold', `${label}: source inlineStr unaffected`)
    assert.equal(data[0][0].ps.value, 'note-0', `${label}: source ps unaffected`)
    assert.equal(data[0][1].ct.fa, '0.00', `${label}: source ct unaffected`)
    assert.equal(data[0][2].mc.rs, 2, `${label}: source mc unaffected`)
    for (const [rBase, cBase] of [[4, 3], [6, 0], [6, 3]]) {
      assert.equal(data[rBase][cBase].ct.s[0].v, 'Bold', `${label}: sibling tile (${rBase},${cBase}) inlineStr unaffected`)
      assert.equal(data[rBase][cBase].ps.value, 'note-0', `${label}: sibling tile (${rBase},${cBase}) ps unaffected`)
      assert.equal(data[rBase][cBase + 1].ct.fa, '0.00', `${label}: sibling tile (${rBase},${cBase}) ct unaffected`)
      assert.equal(data[rBase][cBase + 2].mc.rs, 2, `${label}: sibling tile (${rBase},${cBase}) mc unaffected`)
    }
  })

  test(`${label}: out-of-bounds paste rejected by hasPartMC causes zero expansion and empty inversePatches`, () => {
    const initialCtx = makeContext(4, 3)
    initialCtx.formulaCache = new core.FormulaCache()
    initialCtx.config = initialCtx.luckysheetfile[0].config
    initialCtx.config.merge = { '2_1': { r: 2, c: 1, rs: 2, cs: 2 } }
    initialCtx.luckysheetfile[0].data[2][1] = { v: 'M', m: 'M', mc: { r: 2, c: 1, rs: 2, cs: 2 } }
    initialCtx.luckysheetfile[0].data[2][2] = { mc: { r: 2, c: 1 } }
    initialCtx.luckysheetfile[0].data[3][1] = { mc: { r: 2, c: 1 } }
    initialCtx.luckysheetfile[0].data[3][2] = { mc: { r: 2, c: 1 } }
    // Paste 3x3 starting at (3, 2): overlaps merge (2..3, 1..2) partially and would expand to 6x5
    initialCtx.luckysheet_select_save = [{ row: [3, 3], column: [2, 2], row_focus: 3, column_focus: 2 }]

    const [afterPlain, , inversePlain] = produceWithPatches(initialCtx, (draftCtx) => {
      core.selectionCache.isPasteAction = true
      core.handlePaste(draftCtx, makePasteEvent({ plain: 'A\tB\tC\nD\tE\tF\nG\tH\tI' }))
    })
    assert.equal(afterPlain.luckysheetfile[0].data.length, 4, `${label}: rows unchanged after hasPartMC plain reject`)
    assert.equal(afterPlain.luckysheetfile[0].data[0].length, 3, `${label}: cols unchanged after hasPartMC plain reject`)
    assert.equal(afterPlain.luckysheetfile[0].row, 4)
    assert.equal(afterPlain.luckysheetfile[0].column, 3)
    assert.equal(core.filterPatch(inversePlain).length, 0, `${label}: inversePatches empty on hasPartMC plain reject`)

    const mockEle = makeMockHtmlTableEle([
      ['A', 'B', 'C'],
      ['D', 'E', 'F'],
      ['G', 'H', 'I'],
    ])
    const [afterHtml, , inverseHtml] = produceWithPatches(initialCtx, (draftCtx) => {
      core.selectionCache.isPasteAction = true
      core.handlePaste(draftCtx, makePasteEvent({ html: '<table><tr><td>A</td></tr></table>' }), mockEle)
    })
    assert.equal(afterHtml.luckysheetfile[0].data.length, 4, `${label}: rows unchanged after hasPartMC html reject`)
    assert.equal(afterHtml.luckysheetfile[0].data[0].length, 3, `${label}: cols unchanged after hasPartMC html reject`)
    assert.equal(core.filterPatch(inverseHtml).length, 0, `${label}: inversePatches empty on hasPartMC html reject`)
  })

  test(`${label}: out-of-bounds paste rejected by hooks.beforePaste causes zero expansion and empty inversePatches`, () => {
    const initialCtx = makeContext(3, 2)
    initialCtx.formulaCache = new core.FormulaCache()
    let hookCalled = 0
    initialCtx.hooks = {
      beforePaste() {
        hookCalled += 1
        return false
      },
    }
    initialCtx.luckysheet_select_save = [{ row: [2, 2], column: [1, 1], row_focus: 2, column_focus: 1 }]

    const [afterPaste, , inversePatches] = produceWithPatches(initialCtx, (draftCtx) => {
      core.selectionCache.isPasteAction = true
      core.handlePaste(draftCtx, makePasteEvent({ plain: '1\t2\t3\n4\t5\t6\n7\t8\t9' }))
    })
    assert.equal(hookCalled, 1)
    assert.equal(afterPaste.luckysheetfile[0].data.length, 3)
    assert.equal(afterPaste.luckysheetfile[0].data[0].length, 2)
    assert.equal(afterPaste.luckysheetfile[0].row, 3)
    assert.equal(afterPaste.luckysheetfile[0].column, 2)
    assert.equal(core.filterPatch(inversePatches).length, 0)
  })

  test(`${label}: dual-axis max-limit rejection does not leave partial row or column expansion`, () => {
    const initialCtx = makeContext(4, 3)
    initialCtx.formulaCache = new core.FormulaCache()
    // Target row 3 + 3 rows = 6 (within 1048576), but col 16383 + 2 cols = 16385 (> 16384)
    initialCtx.luckysheet_select_save = [{ row: [3, 3], column: [16383, 16383], row_focus: 3, column_focus: 16383 }]

    const [afterPaste, , inversePatches] = produceWithPatches(initialCtx, (draftCtx) => {
      core.selectionCache.isPasteAction = true
      core.handlePaste(draftCtx, makePasteEvent({ plain: 'A\tB\nC\tD\nE\tF' }))
    })
    assert.equal(afterPaste.luckysheetfile[0].data.length, 4, `${label}: row expansion aborted when col exceeds max`)
    assert.equal(afterPaste.luckysheetfile[0].data[0].length, 3, `${label}: col expansion aborted when col exceeds max`)
    assert.equal(core.filterPatch(inversePatches).length, 0, `${label}: no partial patches on max-limit reject`)
  })

  test(`${label}: out-of-bounds paste succeeds when tail row/column has rowReadOnly/colReadOnly`, () => {
    const ctx = makeContext(3, 2)
    ctx.formulaCache = new core.FormulaCache()
    ctx.config = ctx.luckysheetfile[0].config
    ctx.config.rowReadOnly = { 2: 1 }
    ctx.config.colReadOnly = { 1: 1 }
    // Paste from editable (0, 0) extending past read-only tail row (2) and tail col (1)
    ctx.luckysheet_select_save = [{ row: [0, 0], column: [0, 0], row_focus: 0, column_focus: 0 }]

    core.selectionCache.isPasteAction = true
    core.handlePaste(ctx, makePasteEvent({ plain: 'A1\tB1\tC1\tD1\nA2\tB2\tC2\tD2\nA3\tB3\tC3\tD3\nA4\tB4\tC4\tD4' }))

    const sheet = ctx.luckysheetfile[0]
    assert.equal(sheet.data.length, 4)
    assert.equal(sheet.data[0].length, 4)
    assert.equal(sheet.row, 4)
    assert.equal(sheet.column, 4)
    assert.equal(sheet.data[0][0].v, 'A1')
    assert.equal(sheet.data[0][3].v, 'D1')
    assert.equal(sheet.data[3][0].v, 'A4')
    assert.equal(sheet.data[3][3].v, 'D4')
  })

  test(`${label}: core handlePaste expands rows+columns and rolls back atomically in one undo step`, () => {
    const initialCtx = makeContext(3, 2)
    initialCtx.formulaCache = new core.FormulaCache()
    initialCtx.luckysheetfile[0].data[0][0] = { v: 'orig', m: 'orig' }
    initialCtx.luckysheet_select_save = [{ row: [1, 1], column: [1, 1], row_focus: 1, column_focus: 1 }]

    const [afterPaste, patches, inversePatches] = produceWithPatches(initialCtx, (draftCtx) => {
      core.selectionCache.isPasteAction = true
      core.handlePaste(draftCtx, makePasteEvent({ plain: 'P1\tP2\tP3\nP4\tP5\tP6\nP7\tP8\tP9' }))
    })
    assert.ok(patches.length > 0)
    const filteredInverse = core.filterPatch(inversePatches)
    assert.ok(filteredInverse.length > 0)
    assert.equal(afterPaste.luckysheetfile[0].data.length, 4)
    assert.equal(afterPaste.luckysheetfile[0].data[0].length, 4)
    assert.equal(afterPaste.luckysheetfile[0].row, 4)
    assert.equal(afterPaste.luckysheetfile[0].column, 4)
    assert.equal(afterPaste.luckysheetfile[0].data[3][3].v, 'P9')

    const afterUndo = applyPatches(afterPaste, filteredInverse)
    assert.equal(afterUndo.luckysheetfile[0].data.length, 3)
    assert.equal(afterUndo.luckysheetfile[0].data[0].length, 2)
    assert.equal(afterUndo.luckysheetfile[0].row, 3)
    assert.equal(afterUndo.luckysheetfile[0].column, 2)
    assert.equal(afterUndo.luckysheetfile[0].data[0][0].v, 'orig')
    assert.equal(afterUndo.luckysheetfile[0].data[1][1], null)
  })

  test(`${label}: handlePasteByClick expands out-of-bounds paste and clears luckysheet_selection_range after cut-paste`, () => {
    const dom = new JSDOM('<!doctype html><html><body><div id="fortune-copy-content"></div></body></html>')
    dom.window.document.execCommand = () => true
    const prevDoc = globalThis.document
    const prevSessionStorage = globalThis.sessionStorage
    globalThis.document = dom.window.document
    globalThis.sessionStorage = { setItem() {}, getItem() { return null } }
    try {
      // 1) Out-of-bounds plain-text right-click paste expands rows & columns
      const ctxPlain = makeContext(2, 2)
      ctxPlain.formulaCache = new core.FormulaCache()
      ctxPlain.luckysheet_select_save = [{ row: [1, 1], column: [1, 1], row_focus: 1, column_focus: 1 }]
      const copyEl = dom.window.document.querySelector('#fortune-copy-content')
      copyEl.innerHTML = 'R1C1\tR1C2\tR1C3\nR2C1\tR2C2\tR2C3'
      core.handlePasteByClick(ctxPlain, 'R1C1\tR1C2\tR1C3\nR2C1\tR2C2\tR2C3')

      assert.equal(ctxPlain.luckysheetfile[0].data.length, 3)
      assert.equal(ctxPlain.luckysheetfile[0].data[0].length, 4)
      assert.equal(ctxPlain.luckysheetfile[0].row, 3)
      assert.equal(ctxPlain.luckysheetfile[0].column, 4)
      assert.equal(ctxPlain.luckysheetfile[0].data[1][1].v, 'R1C1')
      assert.equal(ctxPlain.luckysheetfile[0].data[2][3].v, 'R2C3')

      // 2) Out-of-bounds internal cut-paste via right-click expands sheet and clears luckysheet_selection_range
      const ctxCut = makeContext(3, 3)
      ctxCut.formulaCache = new core.FormulaCache()
      ctxCut.config = ctxCut.luckysheetfile[0].config
      ctxCut.luckysheetfile[0].data[0][0] = { v: 'cutA', m: 'cutA' }
      ctxCut.luckysheetfile[0].data[0][1] = { v: 'cutB', m: 'cutB' }
      ctxCut.luckysheetfile[0].data[1][0] = { v: 'cutC', m: 'cutC' }
      ctxCut.luckysheetfile[0].data[1][1] = { v: 'cutD', m: 'cutD' }
      const cutRange = [{ row: [0, 1], column: [0, 1] }]
      const cutHtml = core.rangeValueToHtml(ctxCut, 'sheet-1', cutRange)
      copyEl.innerHTML = cutHtml

      ctxCut.luckysheet_copy_save = { dataSheetId: 'sheet-1', copyRange: cutRange, RowlChange: false, HasMC: false }
      ctxCut.luckysheet_paste_iscut = true
      ctxCut.luckysheet_selection_range = [{ row: [0, 1], column: [0, 1] }]
      ctxCut.luckysheet_select_save = [{ row: [2, 2], column: [2, 2], row_focus: 2, column_focus: 2 }]

      core.handlePasteByClick(ctxCut, '')

      assert.equal(ctxCut.luckysheet_paste_iscut, false)
      assert.deepEqual(ctxCut.luckysheet_selection_range, [])
      assert.equal(ctxCut.luckysheetfile[0].data.length, 4)
      assert.equal(ctxCut.luckysheetfile[0].data[0].length, 4)
      assert.equal(ctxCut.luckysheetfile[0].row, 4)
      assert.equal(ctxCut.luckysheetfile[0].column, 4)
      assert.equal(ctxCut.luckysheetfile[0].data[2][2].v, 'cutA')
      assert.equal(ctxCut.luckysheetfile[0].data[2][3].v, 'cutB')
      assert.equal(ctxCut.luckysheetfile[0].data[3][2].v, 'cutC')
      assert.equal(ctxCut.luckysheetfile[0].data[3][3].v, 'cutD')
      assert.equal(ctxCut.luckysheetfile[0].data[0][0], null)
      assert.equal(ctxCut.luckysheetfile[0].data[1][1], null)
    } finally {
      if (prevDoc === undefined) delete globalThis.document
      else globalThis.document = prevDoc
      if (prevSessionStorage === undefined) delete globalThis.sessionStorage
      else globalThis.sessionStorage = prevSessionStorage
      dom.window.close()
    }
  })
}

if (process.exitCode) {
  console.error(`\n${passed} passed before failure`)
  process.exit(1)
}
console.log(`\n${passed} passed`)
