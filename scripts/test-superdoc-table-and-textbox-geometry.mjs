import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import path from 'node:path'

const root = path.resolve(import.meta.dirname, '..')
const chunksDir = path.join(root, 'node_modules', 'superdoc', 'dist', 'chunks')

function resolveOne(pattern) {
  const matches = readdirSync(chunksDir).filter((name) => pattern.test(name)).sort()
  if (matches.length !== 1) {
    throw new Error(`Expected exactly one chunks/${pattern} chunk, found ${matches.length}`)
  }
  return matches[0]
}

function extractFunctionSource(source, signaturePrefix) {
  const start = source.indexOf(signaturePrefix)
  assert.notEqual(start, -1, `Could not find "${signaturePrefix}" in SuperDoc chunk`)
  const openParen = source.indexOf('(', start)
  assert.notEqual(openParen, -1, `Could not find opening paren for "${signaturePrefix}"`)
  let parenDepth = 0
  let closeParen = -1
  for (let i = openParen; i < source.length; i++) {
    const ch = source[i]
    if (ch === '(') parenDepth++
    else if (ch === ')') {
      parenDepth--
      if (parenDepth === 0) {
        closeParen = i
        break
      }
    }
  }
  assert.notEqual(closeParen, -1, `Could not find closing paren for "${signaturePrefix}"`)
  const openBrace = source.indexOf('{', closeParen)
  assert.notEqual(openBrace, -1, `Could not find opening brace for "${signaturePrefix}"`)
  let depth = 0
  let inSingle = false
  let inDouble = false
  let inTemplate = false
  let escaped = false
  for (let i = openBrace; i < source.length; i++) {
    const ch = source[i]
    if (escaped) {
      escaped = false
      continue
    }
    if (ch === '\\' && (inSingle || inDouble || inTemplate)) {
      escaped = true
      continue
    }
    if (!inDouble && !inTemplate && ch === "'") {
      inSingle = !inSingle
      continue
    }
    if (!inSingle && !inTemplate && ch === '"') {
      inDouble = !inDouble
      continue
    }
    if (!inSingle && !inDouble && ch === '`') {
      inTemplate = !inTemplate
      continue
    }
    if (inSingle || inDouble || inTemplate) continue
    if (ch === '{') depth++
    else if (ch === '}') {
      depth--
      if (depth === 0) return source.slice(start, i + 1)
    }
  }
  throw new Error(`Unbalanced braces while extracting "${signaturePrefix}"`)
}

const chunkFiles = [
  resolveOne(/^src-.*\.es\.js$/),
  resolveOne(/^src-.*\.cjs$/),
]

for (const file of chunkFiles) {
  const source = readFileSync(path.join(chunksDir, file), 'utf8')

  // ---------------------------------------------------------------------------
  // 1. computeCellPmRange: never merge unrendered paragraphs into split cells
  // ---------------------------------------------------------------------------
  const mergePmRangeSrc = extractFunctionSource(source, 'function mergePmRange(')
  const computeCellPmRangeSrc = extractFunctionSource(source, 'function computeCellPmRange(')

  const computeCellPmRange = new Function(
    'computeFragmentPmRange',
    'extractBlockPmRange',
    'getEmbeddedRowLines',
    `${mergePmRangeSrc}\n${computeCellPmRangeSrc}\nreturn computeCellPmRange;`,
  )(
    (_block, lines, localFrom, localTo) => ({
      pmStart: lines[localFrom].pmStart,
      pmEnd: lines[localTo - 1].pmEnd,
    }),
    (block) => ({
      pmStart: block.attrs.pmStart,
      pmEnd: block.attrs.pmEnd,
    }),
    (row) => row.lines ?? [],
  )

  const twoParaCell = {
    blocks: [
      { kind: 'paragraph', attrs: { pmStart: 10, pmEnd: 40 } },
      { kind: 'paragraph', attrs: { pmStart: 42, pmEnd: 72 } },
    ],
  }
  const twoParaMeasure = {
    blocks: [
      {
        kind: 'paragraph',
        lines: [
          { pmStart: 10, pmEnd: 20 },
          { pmStart: 20, pmEnd: 30 },
          { pmStart: 30, pmEnd: 40 },
        ],
      },
      {
        kind: 'paragraph',
        lines: [
          { pmStart: 42, pmEnd: 52 },
          { pmStart: 52, pmEnd: 62 },
          { pmStart: 62, pmEnd: 72 },
        ],
      },
    ],
  }

  // Page 1 renders only lines 0..2 of paragraph 0; paragraph 1 must NOT be merged.
  assert.deepEqual(
    computeCellPmRange(twoParaCell, twoParaMeasure, 0, 2),
    { pmStart: 10, pmEnd: 30 },
    `${file}: split cell page 1 must not merge unrendered paragraph 1`,
  )

  // Page 2 renders line 2 of paragraph 0 and all of paragraph 1.
  assert.deepEqual(
    computeCellPmRange(twoParaCell, twoParaMeasure, 2, 6),
    { pmStart: 30, pmEnd: 72 },
    `${file}: split cell page 2 must include tail of paragraph 0 and paragraph 1`,
  )

  // Boundary split: page 1 has paragraph 0 only, page 2 has paragraph 1 only.
  assert.deepEqual(
    computeCellPmRange(twoParaCell, twoParaMeasure, 0, 3),
    { pmStart: 10, pmEnd: 40 },
    `${file}: boundary split page 1 must not include paragraph 1`,
  )
  assert.deepEqual(
    computeCellPmRange(twoParaCell, twoParaMeasure, 3, 6),
    { pmStart: 42, pmEnd: 72 },
    `${file}: boundary split page 2 must not include paragraph 0`,
  )

  // Shorter column on continuation page (fromLine === toLine === totalLines): empty range.
  assert.deepEqual(
    computeCellPmRange(twoParaCell, twoParaMeasure, 6, 6),
    {},
    `${file}: continuation page for exhausted column must produce empty PM range`,
  )

  // Single-page full cell preserves entire range.
  assert.deepEqual(
    computeCellPmRange(twoParaCell, twoParaMeasure, 0, 6),
    { pmStart: 10, pmEnd: 72 },
    `${file}: unsplit cell must preserve full PM range`,
  )

  // Empty single-page cell (0 lines) preserves its empty paragraph PM range.
  const emptyCell = {
    blocks: [{ kind: 'paragraph', attrs: { pmStart: 5, pmEnd: 6 } }],
  }
  const emptyMeasure = {
    blocks: [{ kind: 'paragraph', lines: [] }],
  }
  assert.deepEqual(
    computeCellPmRange(emptyCell, emptyMeasure, 0, 0),
    { pmStart: 5, pmEnd: 6 },
    `${file}: empty single-page cell must retain its paragraph PM range`,
  )

  // Trailing empty paragraph in a split cell: excluded on page 1, included on page 2.
  const trailingEmptyCell = {
    blocks: [
      { kind: 'paragraph', attrs: { pmStart: 10, pmEnd: 40 } },
      { kind: 'paragraph', attrs: { pmStart: 41, pmEnd: 42 } },
    ],
  }
  const trailingEmptyMeasure = {
    blocks: [
      {
        kind: 'paragraph',
        lines: [
          { pmStart: 10, pmEnd: 20 },
          { pmStart: 20, pmEnd: 30 },
          { pmStart: 30, pmEnd: 40 },
        ],
      },
      { kind: 'paragraph', lines: [] },
    ],
  }
  assert.deepEqual(
    computeCellPmRange(trailingEmptyCell, trailingEmptyMeasure, 0, 2),
    { pmStart: 10, pmEnd: 30 },
    `${file}: split cell page 1 must not include trailing empty paragraph`,
  )
  assert.deepEqual(
    computeCellPmRange(trailingEmptyCell, trailingEmptyMeasure, 2, 3),
    { pmStart: 30, pmEnd: 42 },
    `${file}: split cell last page must include trailing empty paragraph`,
  )

  // ---------------------------------------------------------------------------
  // 2. renderPartialEmbeddedTable & computeVisibleHeight: preserve multiple
  //    partial rows instead of overwriting partialRowInfo
  // ---------------------------------------------------------------------------
  const computeVisibleHeightSrc = extractFunctionSource(source, 'function computeVisibleHeight(')
  const renderPartialEmbeddedTableSrc = extractFunctionSource(source, 'function renderPartialEmbeddedTable(')

  const capturedEmbeddedCalls = []
  const { computeVisibleHeight, renderPartialEmbeddedTable } = new Function(
    'getEmbeddedRowSegmentCount',
    'getCellSegmentCount',
    'computeCellVisibleHeight',
    'narrowSdtBoundaryFlags',
    'renderEmbeddedTable',
    `${computeVisibleHeightSrc}\n${renderPartialEmbeddedTableSrc}\nreturn { computeVisibleHeight, renderPartialEmbeddedTable };`,
  )(
    (row) => Math.max(...row.cells.map((c) => c.lines.length)),
    (cell) => cell.lines.length,
    (cell, cellFrom, cellTo) =>
      cell.lines.slice(cellFrom, cellTo).reduce((sum, l) => sum + l.lineHeight, 0),
    (boundary) => boundary,
    (params) => {
      capturedEmbeddedCalls.push(params)
      return {
        element: { tag: 'embedded-table', params },
        hasSdtContainerChrome: false,
      }
    },
  )

  const makeCell = (heights) => ({ lines: heights.map((lineHeight) => ({ lineHeight })) })
  const embeddedTableMeasure = {
    rows: [
      { height: 80, cells: [makeCell([20, 20, 20, 20])] }, // segments 0..4
      { height: 40, cells: [makeCell([20, 20])] },         // segments 4..6
      { height: 80, cells: [makeCell([20, 20, 20, 20])] }, // segments 6..10
    ],
  }
  const fakeDoc = {
    createElement: () => ({
      style: {},
      children: [],
      appendChild(child) {
        this.children.push(child)
      },
    }),
  }

  // Middle-page slice [2, 8): Row 0 is partial [2, 4) (height 40), Row 1 is full (height 40),
  // Row 2 is partial [0, 2) (height 40). Total height must be 120 (not 160 from overwriting Row 0).
  const partialRes = renderPartialEmbeddedTable({
    doc: fakeDoc,
    block: { id: 'nested-tbl', rows: [{}, {}, {}] },
    blockMeasure: embeddedTableMeasure,
    cumulativeLineCount: 0,
    globalFromLine: 2,
    globalToLine: 8,
    contentWidthPx: 300,
    context: {},
    renderLine: () => {},
  })

  assert.equal(
    partialRes.height,
    120,
    `${file}: embedded table with two partial rows must sum both partial heights (40 + 40 + 40 = 120)`,
  )
  assert.equal(capturedEmbeddedCalls.length, 1)
  const call = capturedEmbeddedCalls[0]
  assert.equal(call.fromRow, 0)
  assert.equal(call.toRow, 3)
  assert.ok(call.partialRows instanceof Map, `${file}: partialRows must be a Map`)
  assert.equal(call.partialRows.size, 2, `${file}: both row 0 and row 2 partial entries must be preserved`)
  assert.deepEqual(call.partialRows.get(0), {
    rowIndex: 0,
    fromLineByCell: [2],
    toLineByCell: [4],
    isFirstPart: false,
    isLastPart: true,
    partialHeight: 40,
  })
  assert.deepEqual(call.partialRows.get(2), {
    rowIndex: 2,
    fromLineByCell: [0],
    toLineByCell: [2],
    isFirstPart: true,
    isLastPart: false,
    partialHeight: 40,
  })
  assert.equal(
    computeVisibleHeight(embeddedTableMeasure.rows, 0, 3, call.partialRow, call.partialRows),
    120,
    `${file}: computeVisibleHeight must honor all entries in partialRows`,
  )
  // Verify renderTableFragment checks fragment.partialRows?.get(...) in all 3 row height/render sites.
  const partialRowsLookupCount = (source.match(/fragment\.partialRows\?\.get\(/g) || []).length
  assert.equal(
    partialRowsLookupCount,
    3,
    `${file}: renderTableFragment must resolve fragment.partialRows?.get(...) at all 3 sites`,
  )

  // ---------------------------------------------------------------------------
  // 3. computeTextboxCaretLayoutRectFromDom: page-relative coordinates, zoom
  //    scaling, missing .superdoc-page fallback, and zoom <= 0 guard
  // ---------------------------------------------------------------------------
  const findTextboxSrc = extractFunctionSource(source, 'function findTextboxFragmentElement(')
  const computeTextboxCaretSrc = extractFunctionSource(source, 'function computeTextboxCaretLayoutRectFromDom(')

  const fakeNode = { TEXT_NODE: 3 }
  let mockRangeRect = { left: 290, top: 360, height: 30 }
  const fakeDocument = {
    createRange() {
      return {
        setStart() {},
        setEnd() {},
        getBoundingClientRect() {
          return mockRangeRect
        },
      }
    },
  }

  const computeTextboxCaretLayoutRectFromDom = new Function(
    'Node',
    'document',
    `${findTextboxSrc}\n${computeTextboxCaretSrc}\nreturn computeTextboxCaretLayoutRectFromDom;`,
  )(fakeNode, fakeDocument)

  function createTextboxHarness({ hasPageEl = true, pageRect, viewportRect, lineRect, spanRect, rangeRect, hasTextNode = true, pageIndexAttr = '1' }) {
    mockRangeRect = rangeRect
    const pageEl = hasPageEl
      ? {
          dataset: { pageIndex: pageIndexAttr },
          getBoundingClientRect: () => pageRect,
          querySelectorAll: (sel) => (sel === '[data-block-id]' ? [fragmentEl] : []),
        }
      : null
    const textNode = hasTextNode ? { nodeType: 3, textContent: 'Hello' } : null
    const spanEl = {
      dataset: { pmStart: '100', pmEnd: '105' },
      firstChild: textNode,
      getBoundingClientRect: () => spanRect,
    }
    const lineEl = {
      dataset: { pmStart: '100', pmEnd: '105' },
      closest: (sel) => (sel === '.superdoc-page' ? pageEl : null),
      querySelectorAll: (sel) => (sel === 'span[data-pm-start][data-pm-end]' ? [spanEl] : []),
      getBoundingClientRect: () => lineRect,
    }
    const fragmentEl = {
      dataset: { blockId: 'tb-1' },
      closest: (sel) => (sel === '.superdoc-page' ? pageEl : null),
      querySelectorAll: (sel) => (sel === '.superdoc-line[data-pm-start][data-pm-end]' ? [lineEl] : []),
    }
    const viewportHost = {
      getBoundingClientRect: () => viewportRect,
      querySelector: (sel) => (hasPageEl && sel === '[data-page-index="1"]' ? pageEl : null),
      querySelectorAll: (sel) => (sel === '[data-block-id]' ? [fragmentEl] : []),
    }
    return { viewportHost }
  }

  // Case A: Scrolled & zoomed (1.5x) textbox inside .superdoc-page
  // pageRect is at (200, 300) in viewport; caret rangeRect.left = 290, lineRect.top = 360, height = 30
  // Expected page-local layout coords: x = (290 - 200) / 1.5 = 60, y = (360 - 300) / 1.5 = 40, height = 30 / 1.5 = 20
  {
    const { viewportHost } = createTextboxHarness({
      hasPageEl: true,
      pageRect: { left: 200, top: 300, right: 1000, bottom: 1500 },
      viewportRect: { left: 50, top: 80 },
      lineRect: { left: 260, top: 360, height: 30 },
      spanRect: { left: 260, top: 360, height: 30 },
      rangeRect: { left: 290, top: 360, height: 30 },
    })
    const rect = computeTextboxCaretLayoutRectFromDom(
      { viewportHost, visibleHost: { scrollLeft: 120, scrollTop: 450 }, zoom: 1.5 },
      102,
      { blockId: 'tb-1' },
      null,
      1,
    )
    assert.deepEqual(
      rect,
      { pageIndex: 1, x: 60, y: 40, height: 20 },
      `${file}: zoomed/scrolled textbox caret must be relative to .superdoc-page`,
    )
  }

  // Case B: Non-text-node span inside .superdoc-page
  {
    const { viewportHost } = createTextboxHarness({
      hasPageEl: true,
      hasTextNode: false,
      pageRect: { left: 100, top: 200 },
      viewportRect: { left: 10, top: 20 },
      lineRect: { left: 140, top: 260, height: 24 },
      spanRect: { left: 150, top: 260, height: 24 },
      rangeRect: { left: 0, top: 0, height: 0 },
    })
    const rect = computeTextboxCaretLayoutRectFromDom(
      { viewportHost, visibleHost: { scrollLeft: 99, scrollTop: 333 }, zoom: 2 },
      100,
      { blockId: 'tb-1' },
      null,
      1,
    )
    assert.deepEqual(
      rect,
      { pageIndex: 1, x: 25, y: 30, height: 12 },
      `${file}: non-text-node textbox span caret must be relative to .superdoc-page`,
    )
  }

  // Case C: Missing .superdoc-page ancestor falls back safely to viewportHost + visibleHost scroll
  {
    const { viewportHost } = createTextboxHarness({
      hasPageEl: false,
      pageRect: { left: 0, top: 0 },
      viewportRect: { left: 50, top: 80 },
      lineRect: { left: 150, top: 200, height: 20 },
      spanRect: { left: 150, top: 200, height: 20 },
      rangeRect: { left: 170, top: 200, height: 20 },
    })
    const rect = computeTextboxCaretLayoutRectFromDom(
      { viewportHost, visibleHost: { scrollLeft: 30, scrollTop: 40 }, zoom: 2 },
      101,
      { blockId: 'tb-1' },
      null,
      1,
    )
    assert.deepEqual(
      rect,
      { pageIndex: 1, x: 75, y: 80, height: 10 },
      `${file}: missing .superdoc-page must fall back to viewportHost + scroll offsets`,
    )
  }

  // Case D: zoom <= 0 or NaN defaults safely to 1 (no Infinity / NaN / negative coords)
  for (const badZoom of [0, -1.5, Number.NaN, undefined]) {
    const { viewportHost } = createTextboxHarness({
      hasPageEl: true,
      pageRect: { left: 100, top: 200 },
      viewportRect: { left: 0, top: 0 },
      lineRect: { left: 130, top: 240, height: 18 },
      spanRect: { left: 130, top: 240, height: 18 },
      rangeRect: { left: 145, top: 240, height: 18 },
    })
    const rect = computeTextboxCaretLayoutRectFromDom(
      { viewportHost, visibleHost: { scrollLeft: 0, scrollTop: 0 }, zoom: badZoom },
      102,
      { blockId: 'tb-1' },
      null,
      1,
    )
    assert.deepEqual(
      rect,
      { pageIndex: 1, x: 45, y: 40, height: 18 },
      `${file}: zoom=${String(badZoom)} must default to 1`,
    )
  }
}

console.log('SuperDoc split table PM range, nested partialRowInfo, and textbox caret offset regression checks passed')
