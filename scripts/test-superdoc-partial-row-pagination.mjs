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

function loadTablePaginationHarness(source) {
  const fns = [
    extractFunctionSource(source, 'function sumRowHeights('),
    extractFunctionSource(source, 'function computeFragmentHeight('),
    extractFunctionSource(source, 'function getEmbeddedRowLines('),
    extractFunctionSource(source, 'function getCellLines('),
    extractFunctionSource(source, 'function getCellPadding('),
    extractFunctionSource(source, 'function getCellTotalLines('),
    extractFunctionSource(source, 'function getExplicitRowStartHeight('),
    extractFunctionSource(source, 'function computePartialRow('),
    extractFunctionSource(source, 'function findSplitPoint('),
    extractFunctionSource(source, 'function layoutTableBlock('),
  ].join('\n')

  const rescaleColumnWidths = (colWidths) => colWidths ?? [400]

  return new Function(
    'MIN_PARTIAL_ROW_HEIGHT',
    'ROW_HEIGHT_EPSILON',
    'WORD_TABLE_START_CLEARANCE_PX',
    'describeCellRenderBlocks',
    'createCellSliceCursor',
    'hasExplicitRowHeightSlack',
    'isAnchoredTableFullWidth',
    'layoutMonolithicTable',
    'countRepeatableHeaderRows',
    'resolveTableFrame',
    'rescaleColumnWidths',
    'require_SuperConverter',
    'generateFragmentMetadata',
    'applyTableFragmentPmRange',
    `${fns}\nreturn { computePartialRow, findSplitPoint, layoutTableBlock };`,
  )(
    20,
    0.1,
    2,
    (cell) => {
      const lines = cell.blocks
        ? cell.blocks.flatMap((b) => (b.kind === 'paragraph' ? b.lines : [{ lineHeight: b.height || 0 }]))
        : (cell.paragraph?.lines ?? [])
      return lines.map((line, idx) => ({
        kind: 'paragraph',
        globalStartLine: idx,
        globalEndLine: idx + 1,
        lineHeights: [line.lineHeight],
        spacingBefore: 0,
        spacingAfter: 0,
        totalHeight: line.lineHeight,
        visibleHeight: line.lineHeight,
      }))
    },
    (blocks) => ({
      advanceLine(i) {
        return blocks[i]?.lineHeights?.[0] ?? 0
      },
      minSegmentCost(i) {
        return blocks[i]?.lineHeights?.[0] ?? 0
      },
    }),
    () => false,
    () => true,
    () => {},
    (block) => {
      let count = 0
      for (const row of block.rows) {
        if (row.attrs?.tableRowProperties?.tblHeader === true) count++
        else break
      }
      return count
    },
    (x, colW, totalW) => ({ x, width: totalW || colW }),
    rescaleColumnWidths,
    { rescaleColumnWidths },
    () => ({ columnBoundaries: [], rowBoundaries: [], coordinateSystem: 'fragment' }),
    () => {},
  )
}

function makeTable(rowsSpec, { cellPadding = { top: 10, bottom: 10, left: 4, right: 4 } } = {}) {
  const blockRows = []
  const measureRows = []
  for (const spec of rowsSpec) {
    const padding = spec.padding ?? cellPadding
    const lineHeights = spec.lineHeights
    const lines = lineHeights.map((h) => ({ lineHeight: h }))
    const contentHeight = lineHeights.reduce((sum, h) => sum + h, 0)
    const rowHeight = spec.rowHeight ?? (contentHeight + padding.top + padding.bottom)
    blockRows.push({
      attrs: {
        tableRowProperties: {
          cantSplit: Boolean(spec.cantSplit),
          tblHeader: Boolean(spec.tblHeader),
        },
      },
      cells: [{ attrs: { padding } }],
    })
    measureRows.push({
      height: rowHeight,
      cells: [{ blocks: [{ kind: 'paragraph', lines }] }],
    })
  }
  return {
    block: { id: 'tbl-1', attrs: {}, rows: blockRows },
    measure: {
      totalWidth: 400,
      totalHeight: measureRows.reduce((s, r) => s + r.height, 0),
      columnWidths: [400],
      rows: measureRows,
    },
  }
}

function runLayout(layoutTableBlock, table, { fullPageHeight = 792, initialCursorY = 0, initialFragments = [], maxAdvances = 25 } = {}) {
  const pages = [{ fragments: [...initialFragments] }]
  let state = {
    page: pages[0],
    columnIndex: 0,
    cursorY: initialCursorY,
    maxCursorY: initialCursorY,
    contentBottom: fullPageHeight,
    topMargin: 0,
  }
  let advanceCount = 0
  let hitAdvanceLimit = false

  layoutTableBlock({
    block: table.block,
    measure: table.measure,
    columnWidth: 400,
    ensurePage: () => state,
    advanceColumn: (prevState) => {
      advanceCount += 1
      if (advanceCount > maxAdvances) {
        hitAdvanceLimit = true
        throw new Error(`INFINITE_ADVANCE_GUARD: advanceColumn exceeded ${maxAdvances} calls`)
      }
      const nextPage = { fragments: [] }
      pages.push(nextPage)
      state = {
        ...prevState,
        page: nextPage,
        cursorY: 0,
        maxCursorY: 0,
      }
      return state
    },
    columnX: () => 0,
  })

  const blankPages = pages.filter((p) => p.fragments.length === 0).length
  const allFragments = pages.flatMap((p) => p.fragments)
  return { pages, blankPages, advanceCount, hitAdvanceLimit, allFragments }
}

const chunkFiles = [
  resolveOne(/^src-.*\.es\.js$/),
  resolveOne(/^src-.*\.cjs$/),
]

for (const file of chunkFiles) {
  const source = readFileSync(path.join(chunksDir, file), 'utf8')
  const { computePartialRow, layoutTableBlock } = loadTablePaginationHarness(source)

  // Scenario 1A: Normal fitting row
  {
    const table = makeTable([{ lineHeights: [20, 20, 20] }])
    const res = runLayout(layoutTableBlock, table, { fullPageHeight: 792 })
    assert.equal(res.blankPages, 0, `${file} [1A]: expected 0 blank pages`)
    assert.equal(res.pages.length, 1, `${file} [1A]: expected 1 page`)
    assert.equal(res.allFragments.length, 1, `${file} [1A]: expected 1 fragment`)
    assert.equal(res.allFragments[0].fromRow, 0, `${file} [1A]: fromRow`)
    assert.equal(res.allFragments[0].toRow, 1, `${file} [1A]: toRow`)
    assert.equal(res.allFragments[0].partialRow, undefined, `${file} [1A]: no partialRow needed`)
  }

  // Scenario 1B: Multi-segment cell with segment in (fullPageHeight - padding, fullPageHeight]
  // Page height = 792, padding = 20 (top 10 + bottom 10) => fullPageForLines = 772.
  // Segment 0 = 780 (in (772, 792]), Segment 1 = 40.
  // Also test continuation where segment 0 fits on page 1 and segment 1 is 780px.
  {
    const table1B = makeTable([{ lineHeights: [780, 40] }])
    const partial = computePartialRow(0, table1B.block.rows[0], table1B.measure, 792, [0], 792)
    assert.deepEqual(partial.toLineByCell, [1], `${file} [1B direct]: must force progress past 780px segment`)
    assert.equal(partial.partialHeight, 792, `${file} [1B direct]: partialHeight clamped to full page`)

    const res = runLayout(layoutTableBlock, table1B, { fullPageHeight: 792 })
    assert.equal(res.blankPages, 0, `${file} [1B layout]: expected 0 blank pages`)
    assert.equal(res.allFragments.length, 2, `${file} [1B layout]: expected 2 partial fragments for 2 segments`)
    assert.deepEqual(res.allFragments[0].partialRow.toLineByCell, [1], `${file} [1B layout]: first fragment renders seg 0`)
    assert.deepEqual(res.allFragments[1].partialRow.toLineByCell, [2], `${file} [1B layout]: second fragment renders seg 1`)

    // Continuation path: page 1 has 100px remaining, seg 0 = 50px fits, seg 1 = 780px is in (772, 792].
    // Baseline loops advanceColumn forever in pendingPartialRow continuation!
    const table1BCont = makeTable([{ lineHeights: [50, 780, 40] }])
    const contRes = runLayout(layoutTableBlock, table1BCont, {
      fullPageHeight: 792,
      initialCursorY: 692,
      initialFragments: [{ kind: 'paragraph' }],
    })
    assert.equal(contRes.blankPages, 0, `${file} [1B continuation]: expected 0 blank pages`)
    assert.ok(contRes.allFragments.some((f) => f.partialRow?.toLineByCell?.[0] === 2), `${file} [1B continuation]: must advance past 780px segment`)
    assert.ok(contRes.allFragments.some((f) => f.partialRow?.toLineByCell?.[0] === 3), `${file} [1B continuation]: must render trailing 40px segment`)
  }

  // Scenario 1C: Single-segment tall image in (fullPageHeight - padding, fullPageHeight]
  // Baseline returns toLineByCell = [0] with partialHeight = 20 (drops the 780px segment).
  {
    const table1C = makeTable([{ lineHeights: [780] }])
    const partial = computePartialRow(0, table1C.block.rows[0], table1C.measure, 792, [0], 792)
    assert.deepEqual(partial.toLineByCell, [1], `${file} [1C]: single 780px segment must be preserved (toLineByCell=[1])`)
    assert.equal(partial.partialHeight, 792, `${file} [1C]: partialHeight must be 792, not 20px empty slice`)
    assert.equal(partial.isLastPart, true, `${file} [1C]: single segment is last part`)

    const res = runLayout(layoutTableBlock, table1C, { fullPageHeight: 792 })
    assert.equal(res.blankPages, 0, `${file} [1C layout]: expected 0 blank pages`)
    assert.equal(res.pages.length, 1, `${file} [1C layout]: converges in 1 page`)
    assert.equal(res.allFragments.length, 1, `${file} [1C layout]: emits 1 fragment`)
    assert.deepEqual(res.allFragments[0].partialRow.toLineByCell, [1], `${file} [1C layout]: fragment preserves segment`)
  }

  // Scenario 1D: Partially filled page deferral (avail = 200, full = 792, seg = 300)
  // Must NOT force progress on the partial page because 300 <= fullPageForLines (772).
  {
    const table1D = makeTable([{ lineHeights: [300] }])
    const partial = computePartialRow(0, table1D.block.rows[0], table1D.measure, 200, [0], 792)
    assert.deepEqual(partial.toLineByCell, [0], `${file} [1D]: must defer 300px segment from 200px partial page`)

    const res = runLayout(layoutTableBlock, table1D, {
      fullPageHeight: 792,
      initialCursorY: 592,
      initialFragments: [{ kind: 'paragraph' }],
    })
    assert.equal(res.blankPages, 0, `${file} [1D layout]: expected 0 blank pages`)
    assert.equal(res.pages.length, 2, `${file} [1D layout]: defers to page 2`)
    assert.equal(res.pages[1].fragments.length, 1, `${file} [1D layout]: renders whole row on page 2`)
    assert.equal(res.pages[1].fragments[0].partialRow, undefined, `${file} [1D layout]: full row fits on page 2 without splitting`)
  }

  // Edge case 1E: padding >= fullPageHeight (availableForLines === 0, fullPageForLines === 0)
  // Zero-progress advance guard in layoutTableBlock must terminate cleanly without infinite loop,
  // and must still retry without repeated headers before counting blank-page advances.
  {
    const tableHugePadding = makeTable(
      [
        { lineHeights: [20], tblHeader: true, padding: { top: 5, bottom: 5, left: 4, right: 4 } },
        { lineHeights: [40], padding: { top: 400, bottom: 400, left: 4, right: 4 } },
        { lineHeights: [20], padding: { top: 5, bottom: 5, left: 4, right: 4 } },
      ],
    )
    const res = runLayout(layoutTableBlock, tableHugePadding, { fullPageHeight: 792, maxAdvances: 10 })
    assert.ok(res.advanceCount <= 4, `${file} [1E]: zero-progress advances must be bounded, got ${res.advanceCount}`)
    assert.ok(
      res.allFragments.some((f) => f.fromRow <= 2 && f.toRow >= 3),
      `${file} [1E]: subsequent normal row 2 must still be laid out after skipping unplaceable row 1`,
    )
  }
}

console.log('SuperDoc table partial-row forced progress and zero-progress guard regression checks passed')
