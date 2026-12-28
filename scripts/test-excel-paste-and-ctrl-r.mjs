import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { applyPatches, enablePatches, produceWithPatches } from 'immer'
import { JSDOM } from 'jsdom'
import {
  FormulaCache,
  defaultContext,
  filterPatch,
  groupValuesRefresh,
  handlePaste,
  handleWithCtrlOrMetaKey,
  insertRowCol,
  jfrefreshgrid,
  selectionCache,
  updateCell,
} from '@fortune-sheet/core'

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

test('@fortune-sheet/react Workbook.onPaste parses HTML once and expands both rows and columns in a single setContextWithProduce transaction', () => {
  for (const file of ['index.esm.js', 'index.js']) {
    const src = readFileSync(
      path.join(root, 'node_modules', '@fortune-sheet', 'react', 'dist', file),
      'utf8',
    )
    assert.match(src, /var colToBeAdded = pasteCols \+ range\[0\]\.column\[0\] - curCols;/)
    assert.match(src, /type:\s*"column"/)
    assert.match(src, /handlePaste\(draftCtx,\s*e,\s*parsedEle\)/)
    const onPasteMatch = src.match(/var onPaste = (?:React\.)?useCallback\(function \(e\) \{\s*var _document\$activeEleme;[\s\S]*?\}, \[context, setContextWithProduce\]\);/)
    assert.ok(onPasteMatch, `expected Workbook.onPaste in ${file}`)
    const produceCalls = onPasteMatch[0].match(/setContextWithProduce\(/g) || []
    assert.equal(produceCalls.length, 1, `expected single setContextWithProduce transaction in ${file}, found ${produceCalls.length}`)
  }
})

test('menu paste without prior Ctrl+V succeeds on single selection while preserving read-only, empty-selection, and cell-edit guards', () => {
  // 1. Menu paste with selectionCache.isPasteAction === false
  const ctx = makeContext(5, 5)
  selectionCache.isPasteAction = false
  handlePaste(ctx, makePasteEvent({ plain: 'MenuA\tMenuB\n10\t20' }))
  assert.equal(ctx.luckysheetfile[0].data[0][0].v, 'MenuA')
  assert.equal(ctx.luckysheetfile[0].data[0][1].v, 'MenuB')
  assert.equal(ctx.luckysheetfile[0].data[1][0].v, 10)
  assert.equal(ctx.luckysheetfile[0].data[1][1].v, 20)

  // 2. Read-only sheet guard (allowEdit = false)
  const roCtx = makeContext(5, 5)
  roCtx.allowEdit = false
  selectionCache.isPasteAction = false
  handlePaste(roCtx, makePasteEvent({ plain: 'Blocked' }))
  assert.equal(roCtx.luckysheetfile[0].data[0][0], null)

  // 3. Empty selection guard
  const noSelCtx = makeContext(5, 5)
  noSelCtx.luckysheet_select_save = []
  selectionCache.isPasteAction = false
  handlePaste(noSelCtx, makePasteEvent({ plain: 'Blocked' }))
  assert.equal(noSelCtx.luckysheetfile[0].data[0][0], null)

  // 4. Multi-range selection guard (matches Ctrl+V behavior)
  const multiSelCtx = makeContext(5, 5)
  multiSelCtx.luckysheet_select_save = [
    { row: [0, 0], column: [0, 0], row_focus: 0, column_focus: 0 },
    { row: [2, 2], column: [2, 2], row_focus: 2, column_focus: 2 },
  ]
  selectionCache.isPasteAction = false
  handlePaste(multiSelCtx, makePasteEvent({ plain: 'Blocked' }))
  assert.equal(multiSelCtx.luckysheetfile[0].data[0][0], null)

  // 5. In-cell editing guard routes to document.execCommand('insertText') instead of sheet paste
  const editCtx = makeContext(5, 5)
  editCtx.luckysheetCellUpdate = [0, 0]
  selectionCache.isPasteAction = false
  const inserted = []
  const prevDoc = globalThis.document
  globalThis.document = {
    execCommand(cmd, _ui, val) {
      inserted.push([cmd, val])
      return true
    },
  }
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
    const html = [
      '<table>',
      '  <thead><tr><th>Item</th><th>Qty</th></tr></thead>',
      '  <tbody>',
      '    <tr><th rowspan="2">Group</th><td>Apple</td><td>5</td></tr>',
      '    <tr><td colspan="2">Total</td></tr>',
      '  </tbody>',
      '</table>',
    ].join('')
    selectionCache.isPasteAction = false
    handlePaste(ctx, makePasteEvent({ html, plain: 'Item\tQty\nGroup\tApple\t5\nTotal' }))

    const data = ctx.luckysheetfile[0].data
    assert.equal(data[0][0].v, 'Item')
    assert.equal(data[0][1].v, 'Qty')
    assert.equal(data[1][0].v, 'Group')
    assert.equal(data[1][0].mc.rs, 2)
    assert.equal(data[1][1].v, 'Apple')
    assert.equal(data[1][2].v, 5)
    assert.equal(data[2][0].mc.r, 1)
    assert.equal(data[2][1].v, 'Total')
    assert.equal(data[2][1].mc.cs, 2)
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
    handlePaste(ctx2, makePasteEvent({
      html: '<p>See table 1 for details</p>',
      plain: 'See table 1 for details',
    }))
    assert.equal(ctx2.luckysheetfile[0].data[0][0].v, 'See table 1 for details')

    const ctx3 = makeContext(5, 5)
    selectionCache.isPasteAction = false
    handlePaste(ctx3, makePasteEvent({
      html: '<table></table>',
      plain: 'fallback-empty-table',
    }))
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
    const curRows = sheetData.length
    const curCols = sheetData[0].length
    insertRowCol(draftCtx, {
      type: 'row',
      index: curRows - 1,
      count: 4 - curRows,
      direction: 'rightbottom',
      id: draftCtx.currentSheetId,
    })
    draftCtx.luckysheet_select_save = range
    insertRowCol(draftCtx, {
      type: 'column',
      index: curCols - 1,
      count: 4 - curCols,
      direction: 'rightbottom',
      id: draftCtx.currentSheetId,
    })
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

  // Single undo step restores both sheet dimensions and original cell contents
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

if (process.exitCode) {
  console.error(`\n${passed} passed before failure`)
  process.exit(1)
}
console.log(`\n${passed} passed`)
