import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import path from 'node:path'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const chunksDir = path.join(root, 'node_modules', 'superdoc', 'dist', 'chunks')

const converterChunks = readdirSync(chunksDir)
  .filter((name) => /^SuperConverter-.*\.(?:es\.js|cjs)$/.test(name))
  .sort()
assert.equal(converterChunks.length, 2, `Expected one ESM and one CJS SuperConverter chunk, found ${converterChunks.length}`)

const layoutChunks = readdirSync(chunksDir)
  .filter((name) => /^src-.*\.(?:es\.js|cjs)$/.test(name))
  .sort()
assert.equal(layoutChunks.length, 2, `Expected one ESM and one CJS layout chunk, found ${layoutChunks.length}`)

function extractBetween(source, startMarker, endMarker, label) {
  const start = source.indexOf(startMarker)
  assert.ok(start !== -1, `${label}: start marker not found`)
  const end = source.indexOf(endMarker, start)
  assert.ok(end !== -1, `${label}: end marker not found`)
  return source.slice(start, end)
}

for (const chunkName of converterChunks) {
  const source = readFileSync(path.join(chunksDir, chunkName), 'utf8')
  const attrsSrc = extractBetween(
    source,
    'const paragraphAttrs = {',
    'const listLevelOrdinal = getListOrdinalFromPath(',
    `${chunkName} computeParagraphAttrs`,
  )
  assert.match(
    attrsSrc,
    /widowControl:\s*resolvedParagraphProperties\.widowControl,/,
    `${chunkName}: computeParagraphAttrs must pass through widowControl`,
  )
}

function buildLayoutHarness(source, chunkName) {
  const fnSrc = extractBetween(
    source,
    'function layoutParagraphBlock(ctx$1, anchors) {',
    'function layoutImageBlock(',
    `${chunkName} layoutParagraphBlock`,
  )
  const factory = new Function(
    'getParagraphAttrs',
    'normalizeLines',
    'calculateFirstLineIndent',
    'asString',
    'asBoolean$1',
    'isEmptyTextParagraph',
    'computeBorderVerticalExpansion',
    'hashBorders',
    'computeParagraphLayoutStartY',
    'shouldSuppressOwnSpacing',
    'asSafeNumber',
    'rewindPreviousParagraphTrailing',
    'collapseSpacingBefore',
    'computeFragmentPmRange',
    `${fnSrc}\nreturn layoutParagraphBlock;`,
  )
  return factory(
    (block) => block?.attrs ?? {},
    (measure) => measure?.lines ?? [],
    () => 0,
    (v) => (typeof v === 'string' ? v : undefined),
    (v) => v === true,
    () => false,
    () => ({ top: 0, bottom: 0 }),
    () => null,
    ({ cursorY }) => cursorY,
    () => false,
    (v) => (typeof v === 'number' && Number.isFinite(v) ? v : 0),
    (cursorY, prev) => cursorY - prev,
    (before, trailing) => Math.max(0, before - (trailing || 0)),
    (_block, lines, from, to) => ({
      pmStart: lines[from]?.pmStart ?? from * 10,
      pmEnd: lines[Math.max(from, to - 1)]?.pmEnd ?? to * 10,
    }),
  )
}

function buildDiffHelpers(source, chunkName) {
  const hashFnStart = source.indexOf('var computeBlockKey = ') !== -1
    ? 'var computeBlockKey = '
    : 'const computeBlockKey = '
  const cacheKeySnippet = extractBetween(
    source,
    'let paragraphAttrsKey = "";',
    'return `${trackedMode}:',
    `${chunkName} paragraphAttrsKey`,
  ).replaceAll('require_SuperConverter.', '')

  const computeParagraphAttrsKey = new Function(
    'block',
    'getParagraphInlineDirection',
    'hashParagraphBorders',
    'hashParagraphFrame',
    `${cacheKeySnippet}\nreturn paragraphAttrsKey;`,
  )

  const attrsEqualSnippet = extractBetween(
    source,
    'var paragraphAttrsEqual = (a, b$1) => {',
    'var paragraphBlocksEqual = (a, b$1) => {',
    `${chunkName} paragraphAttrsEqual`,
  ).replaceAll('require_SuperConverter.', '')

  const paragraphAttrsEqual = new Function(
    'getParagraphInlineDirection',
    'paragraphSpacingEqual',
    'paragraphIndentEqual',
    'paragraphBordersEqual',
    'paragraphShadingEqual',
    'tabStopsEqual',
    'paragraphFrameEqual',
    'dropCapDescriptorEqual',
    `${attrsEqualSnippet}\nreturn paragraphAttrsEqual;`,
  )(
    (a) => a?.direction ?? null,
    () => true,
    () => true,
    () => true,
    () => true,
    () => true,
    () => true,
    () => true,
  )

  assert.ok(hashFnStart.length > 0)
  return {
    computeKey: (attrs) => computeParagraphAttrsKey({ attrs }, (a) => a?.direction ?? null, () => '', () => ''),
    paragraphAttrsEqual,
  }
}

function runParagraphLayout(layoutParagraphBlock, {
  lineCount,
  lineHeight = 20,
  topMargin = 0,
  contentBottom = 100,
  initialCursorY = 0,
  initialFragments = 0,
  attrs = {},
  footnoteOnLine = null,
  footnoteHeight = 30,
  maxPages = 20,
}) {
  const pages = []
  let currentPageIndex = -1
  const makePageState = (number, cursorY, prefilledFragments) => {
    const page = {
      number,
      fragments: Array.from({ length: prefilledFragments }, (_, idx) => ({
        kind: 'para',
        blockId: `prior-${idx}`,
        fromLine: 0,
        toLine: 1,
      })),
    }
    const state = {
      page,
      columnIndex: 0,
      topMargin,
      contentBottom,
      cursorY,
      maxCursorY: cursorY,
      trailingSpacing: 0,
      pageFootnoteReserve: 0,
      footnoteDemandThisPage: 0,
      footnoteRefsThisPage: 0,
      footnoteAnchorsThisPage: [],
      lastParagraphStyleId: undefined,
      lastParagraphContextualSpacing: false,
      lastParagraphBorderHash: null,
    }
    pages.push(state)
    return state
  }

  let currentState = makePageState(1, initialCursorY, initialFragments)
  currentPageIndex = 0

  const lines = Array.from({ length: lineCount }, (_, idx) => ({
    lineHeight,
    width: 300,
    maxWidth: 400,
    pmStart: idx * 10,
    pmEnd: (idx + 1) * 10,
  }))

  const block = {
    id: 'test-para',
    kind: 'paragraph',
    attrs,
    runs: [{ text: 'sample' }],
  }

  const getFootnoteAnchorsForBlockId = footnoteOnLine == null
    ? undefined
    : (_blockId, pmStart, pmEnd) => {
      const targetStart = footnoteOnLine * 10
      const targetEnd = (footnoteOnLine + 1) * 10
      if (pmStart <= targetStart && pmEnd >= targetEnd) {
        return [{ refId: `fn-line-${footnoteOnLine}`, fullHeight: footnoteHeight }]
      }
      return []
    }

  const getFootnoteRefCountForBlockId = footnoteOnLine == null
    ? undefined
    : (_blockId, pmStart, pmEnd) => (getFootnoteAnchorsForBlockId(_blockId, pmStart, pmEnd).length)

  layoutParagraphBlock({
    block,
    measure: { lines },
    columnWidth: 400,
    ensurePage: () => currentState,
    advanceColumn: () => {
      assert.ok(pages.length < maxPages, `Infinite pagination loop detected (exceeded ${maxPages} pages)`)
      currentPageIndex += 1
      currentState = makePageState(currentPageIndex + 1, topMargin, 0)
      return currentState
    },
    columnX: () => 0,
    floatManager: { computeAvailableWidth: () => ({ width: 400, offsetX: 0 }) },
    getFootnoteAnchorsForBlockId,
    getFootnoteRefCountForBlockId,
    getFootnoteBandOverhead: (refs) => (refs > 0 ? 10 : 0),
  })

  return pages.map((state) => ({
    pageNumber: state.page.number,
    paraFragments: state.page.fragments
      .filter((f) => f.blockId === 'test-para')
      .map((f) => ({
        fromLine: f.fromLine,
        toLine: f.toLine,
        lineCount: f.toLine - f.fromLine,
        continuesFromPrev: Boolean(f.continuesFromPrev),
        continuesOnNext: Boolean(f.continuesOnNext),
      })),
    footnoteDemandThisPage: state.footnoteDemandThisPage,
    footnoteRefsThisPage: state.footnoteRefsThisPage,
    footnoteAnchorIds: state.footnoteAnchorsThisPage.map((a) => a.refId),
  }))
}

for (const chunkName of layoutChunks) {
  const source = readFileSync(path.join(chunksDir, chunkName), 'utf8')
  const layoutParagraphBlock = buildLayoutHarness(source, chunkName)
  const { computeKey, paragraphAttrsEqual } = buildDiffHelpers(source, chunkName)

  // 1. 5-line paragraph bottom orphan (default undefined & explicit true): fits only 1 line on non-empty page 1 -> 0 + 5
  for (const widowControl of [undefined, true]) {
    const pages = runParagraphLayout(layoutParagraphBlock, {
      lineCount: 5,
      lineHeight: 20,
      contentBottom: 200,
      initialCursorY: 180,
      initialFragments: 1,
      attrs: widowControl === undefined ? {} : { widowControl },
    })
    assert.equal(pages.length, 2, `${chunkName}: bottom orphan must move paragraph to page 2 (widowControl=${widowControl})`)
    assert.equal(pages[0].paraFragments.length, 0, `${chunkName}: page 1 must have 0 lines of 5-line paragraph`)
    assert.deepEqual(pages[1].paraFragments.map((f) => [f.fromLine, f.toLine]), [[0, 5]], `${chunkName}: page 2 must hold all 5 lines`)
  }

  // 2. 5-line paragraph top widow (default undefined & explicit true): fits 4 lines on non-empty page 1 -> 3 + 2
  for (const widowControl of [undefined, true]) {
    const pages = runParagraphLayout(layoutParagraphBlock, {
      lineCount: 5,
      lineHeight: 20,
      contentBottom: 200,
      initialCursorY: 120,
      initialFragments: 1,
      attrs: widowControl === undefined ? {} : { widowControl },
    })
    assert.equal(pages.length, 2, `${chunkName}: top widow must split across 2 pages (widowControl=${widowControl})`)
    assert.deepEqual(pages[0].paraFragments.map((f) => [f.fromLine, f.toLine]), [[0, 3]], `${chunkName}: page 1 must hold 3 lines`)
    assert.deepEqual(pages[1].paraFragments.map((f) => [f.fromLine, f.toLine]), [[3, 5]], `${chunkName}: page 2 must hold 2 lines`)
  }

  // 3. 1/2/3/4-line paragraph boundaries
  {
    // 1-line paragraph fits on page 1 without moving
    const p1 = runParagraphLayout(layoutParagraphBlock, {
      lineCount: 1,
      lineHeight: 20,
      contentBottom: 200,
      initialCursorY: 180,
      initialFragments: 1,
    })
    assert.equal(p1.length, 1, `${chunkName}: 1-line paragraph must stay on page 1`)
    assert.deepEqual(p1[0].paraFragments.map((f) => [f.fromLine, f.toLine]), [[0, 1]])

    // 2-line paragraph with space for 1 line on non-empty page 1 -> 0 + 2
    const p2 = runParagraphLayout(layoutParagraphBlock, {
      lineCount: 2,
      lineHeight: 20,
      contentBottom: 200,
      initialCursorY: 180,
      initialFragments: 1,
    })
    assert.equal(p2.length, 2, `${chunkName}: 2-line paragraph must move whole to page 2`)
    assert.equal(p2[0].paraFragments.length, 0)
    assert.deepEqual(p2[1].paraFragments.map((f) => [f.fromLine, f.toLine]), [[0, 2]])

    // 3-line paragraph with space for 2 lines on non-empty page 1 -> 0 + 3 (avoid 2+1 widow or 1+2 orphan)
    const p3 = runParagraphLayout(layoutParagraphBlock, {
      lineCount: 3,
      lineHeight: 20,
      contentBottom: 200,
      initialCursorY: 160,
      initialFragments: 1,
    })
    assert.equal(p3.length, 2, `${chunkName}: 3-line paragraph that only fits 2 lines must move whole to page 2`)
    assert.equal(p3[0].paraFragments.length, 0)
    assert.deepEqual(p3[1].paraFragments.map((f) => [f.fromLine, f.toLine]), [[0, 3]])

    // 4-line paragraph with space for 3 lines on non-empty page 1 -> 2 + 2
    const p4 = runParagraphLayout(layoutParagraphBlock, {
      lineCount: 4,
      lineHeight: 20,
      contentBottom: 200,
      initialCursorY: 140,
      initialFragments: 1,
    })
    assert.equal(p4.length, 2, `${chunkName}: 4-line paragraph with 3-line space must split 2+2`)
    assert.deepEqual(p4[0].paraFragments.map((f) => [f.fromLine, f.toLine]), [[0, 2]])
    assert.deepEqual(p4[1].paraFragments.map((f) => [f.fromLine, f.toLine]), [[2, 4]])
  }

  // 4. Explicit widowControl: false preserves greedy 1+4 and 4+1 splits
  {
    const orphanAllowed = runParagraphLayout(layoutParagraphBlock, {
      lineCount: 5,
      lineHeight: 20,
      contentBottom: 200,
      initialCursorY: 180,
      initialFragments: 1,
      attrs: { widowControl: false },
    })
    assert.deepEqual(orphanAllowed[0].paraFragments.map((f) => [f.fromLine, f.toLine]), [[0, 1]], `${chunkName}: widowControl=false must allow 1+4 split`)
    assert.deepEqual(orphanAllowed[1].paraFragments.map((f) => [f.fromLine, f.toLine]), [[1, 5]])

    const widowAllowed = runParagraphLayout(layoutParagraphBlock, {
      lineCount: 5,
      lineHeight: 20,
      contentBottom: 200,
      initialCursorY: 120,
      initialFragments: 1,
      attrs: { widowControl: false },
    })
    assert.deepEqual(widowAllowed[0].paraFragments.map((f) => [f.fromLine, f.toLine]), [[0, 4]], `${chunkName}: widowControl=false must allow 4+1 split`)
    assert.deepEqual(widowAllowed[1].paraFragments.map((f) => [f.fromLine, f.toLine]), [[4, 5]])
  }

  // 5. Ultra-short blank page anti-infinite-loop protection (fits only 1 line per page)
  for (const lineCount of [2, 3, 5]) {
    const pages = runParagraphLayout(layoutParagraphBlock, {
      lineCount,
      lineHeight: 20,
      contentBottom: 25,
      initialCursorY: 0,
      initialFragments: 0,
      attrs: { widowControl: true },
    })
    assert.equal(pages.length, lineCount, `${chunkName}: blank 1-line page must place 1 line/page without looping (lines=${lineCount})`)
    for (let i = 0; i < lineCount; i++) {
      assert.deepEqual(pages[i].paraFragments.map((f) => [f.fromLine, f.toLine]), [[i, i + 1]])
    }
  }

  // 6. keepLines: true on a paragraph taller than a full page still gets widow/orphan protection
  {
    const pages = runParagraphLayout(layoutParagraphBlock, {
      lineCount: 6,
      lineHeight: 20,
      contentBottom: 100, // full page fits 5 lines, so 6-line keepLines paragraph cannot fit on blank page
      initialCursorY: 80, // only 1 line fits on non-empty page 1
      initialFragments: 1,
      attrs: { keepLines: true, widowControl: true },
    })
    assert.equal(pages.length, 3, `${chunkName}: tall keepLines paragraph must move off 1-line tail and split 4+2 across pages 2-3`)
    assert.equal(pages[0].paraFragments.length, 0)
    assert.deepEqual(pages[1].paraFragments.map((f) => [f.fromLine, f.toLine]), [[0, 4]])
    assert.deepEqual(pages[2].paraFragments.map((f) => [f.fromLine, f.toLine]), [[4, 6]])
  }

  // 7. Footnote recalculation when widow pullback moves line 3 (0-indexed) to page 2
  {
    const pages = runParagraphLayout(layoutParagraphBlock, {
      lineCount: 5,
      lineHeight: 20,
      contentBottom: 200,
      initialCursorY: 70, // 130px remaining: 4 lines (80px) + footnote (30px + 10px + 1px = 41px) = 121px <= 130px, 5 lines = 141px > 130px
      initialFragments: 1,
      attrs: { widowControl: true },
      footnoteOnLine: 3, // 4th line (index 3) carries the footnote; widow pullback moves it to page 2
      footnoteHeight: 30,
    })
    assert.equal(pages.length, 2, `${chunkName}: footnote widow pullback must split 3+2`)
    assert.deepEqual(pages[0].paraFragments.map((f) => [f.fromLine, f.toLine]), [[0, 3]])
    assert.equal(pages[0].footnoteDemandThisPage, 0, `${chunkName}: page 1 must not reserve footnote demand for pulled-back line`)
    assert.equal(pages[0].footnoteRefsThisPage, 0, `${chunkName}: page 1 must not count footnote ref for pulled-back line`)
    assert.deepEqual(pages[0].footnoteAnchorIds, [], `${chunkName}: page 1 must not commit pulled-back line footnote anchor`)

    assert.deepEqual(pages[1].paraFragments.map((f) => [f.fromLine, f.toLine]), [[3, 5]])
    assert.equal(pages[1].footnoteDemandThisPage, 30, `${chunkName}: page 2 must reserve footnote demand for moved line`)
    assert.equal(pages[1].footnoteRefsThisPage, 1, `${chunkName}: page 2 must count footnote ref for moved line`)
    assert.deepEqual(pages[1].footnoteAnchorIds, ['fn-line-3'], `${chunkName}: page 2 must commit moved line footnote anchor`)
  }

  // 8. Cache key & paragraphAttrsEqual react to widowControl changes
  {
    const keyDefault = computeKey({})
    const keyTrue = computeKey({ widowControl: true })
    const keyFalse = computeKey({ widowControl: false })
    assert.ok(keyFalse.includes('nwc'), `${chunkName}: widowControl=false must append nwc to cache key`)
    assert.ok(!keyDefault.includes('nwc'), `${chunkName}: default widowControl must not append nwc`)
    assert.ok(!keyTrue.includes('nwc'), `${chunkName}: widowControl=true must not append nwc`)
    assert.notEqual(keyFalse, keyDefault, `${chunkName}: cache key must differ when widowControl is disabled`)

    assert.equal(paragraphAttrsEqual({ widowControl: true }, { widowControl: false }), false)
    assert.equal(paragraphAttrsEqual({ widowControl: undefined }, { widowControl: false }), false)
    assert.equal(paragraphAttrsEqual({ widowControl: false }, { widowControl: false }), true)
    assert.equal(paragraphAttrsEqual({ widowControl: true }, { widowControl: true }), true)
  }
}

console.log('SuperDoc widow/orphan control regression checks passed')
