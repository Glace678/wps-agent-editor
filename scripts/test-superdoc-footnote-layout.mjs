import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import path from 'node:path'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const chunksDir = path.join(root, 'node_modules', 'superdoc', 'dist', 'chunks')

const layoutChunks = readdirSync(chunksDir)
  .filter((name) => /^src-.*\.(?:es\.js|cjs)$/.test(name))
  .sort()
assert.equal(layoutChunks.length, 2, `Expected one ESM and one CJS layout chunk, found ${layoutChunks.length}`)

function extractHelpers(source) {
  const start = source.indexOf('var normalizeFootnoteWidthKey = ')
  assert.ok(start !== -1, 'normalizeFootnoteWidthKey not found in layout chunk')
  const end = source.indexOf('var computeMaxFootnoteReserve = ', start)
  assert.ok(end !== -1, 'computeMaxFootnoteReserve marker not found after footnote helpers')
  const snippet = source
    .slice(start, end)
    .replaceAll('require_SuperConverter.cloneColumnLayout', 'cloneColumnLayout')
  const factory = new Function(
    'DEFAULT_PAGE_SIZE$1',
    'DEFAULT_MARGINS$1',
    'normalizeMargin',
    'cloneColumnLayout',
    'ooXmlSectionColumns',
    'normalizeColumnsForFootnotes',
    'sumLineHeights$1',
    'getParagraphSpacingAfter',
    `${snippet}
    return {
      normalizeFootnoteWidthKey,
      resolveFootnoteWidthForPage,
      buildFootnoteRefPageById,
      resolveFootnoteMeasurementWidth,
      remapFootnoteRangesToWidth,
      MAX_FOOTNOTE_CONTINUATION_PAGES,
    };`,
  )
  return factory(
    { w: 816, h: 1056 },
    { top: 96, right: 96, bottom: 96, left: 96 },
    (v, fallback) => (typeof v === 'number' && Number.isFinite(v) ? v : fallback),
    (cols) => (cols ? { ...cols } : { count: 1, space: 0 }),
    (cols) => (cols ? { ...cols } : { count: 1, space: 0 }),
    (cols, contentWidth) => {
      const count = Math.max(1, cols?.count ?? 1)
      const space = Math.max(0, cols?.space ?? 0)
      return { count, width: (contentWidth - space * (count - 1)) / count }
    },
    (lines, from, to) => lines.slice(from, to).reduce((acc, l) => acc + (l?.lineHeight ?? 0), 0),
    (block) => block?.attrs?.spacing?.after ?? 0,
  )
}

function extractNoteRenumberingAndEndnoteHelpers(source) {
  const numberingStart = source.indexOf('function computeNoteNumbering(')
  assert.ok(numberingStart !== -1, 'computeNoteNumbering not found in layout chunk')
  const numberingEnd = source.indexOf('var FOOTNOTE_MARKER_DATA_ATTR = ', numberingStart)
  assert.ok(numberingEnd !== -1, 'FOOTNOTE_MARKER_DATA_ATTR marker not found after computeNoteNumbering')

  const updaterStart = source.indexOf('function measureNoteMarkerWidth(')
  assert.ok(updaterStart !== -1, 'measureNoteMarkerWidth not found in layout chunk')
  const updaterEnd = source.indexOf('function safeCleanup(', updaterStart)
  assert.ok(updaterEnd !== -1, 'safeCleanup marker not found after footnote marker updaters')

  const endnoteStart = source.indexOf('var ENDNOTE_SEPARATOR_WIDTH_FACTOR = ')
  assert.ok(endnoteStart !== -1, 'ENDNOTE_SEPARATOR_WIDTH_FACTOR not found in layout chunk')
  const endnoteEnd = source.indexOf('function buildEndnoteBlocks(', endnoteStart)
  assert.ok(endnoteEnd !== -1, 'buildEndnoteBlocks marker not found after createEndnoteSeparatorBlock')

  const assembleStart = source.indexOf('function resolveEndnoteSeparatorWidth(')
  assert.ok(assembleStart !== -1, 'resolveEndnoteSeparatorWidth not found in layout chunk')
  const assembleEnd = source.indexOf('function isTextRun$1(', assembleStart)
  assert.ok(assembleEnd !== -1, 'isTextRun$1 marker not found after assembleBlocksWithEndnotes')

  const snippet = [
    source.slice(numberingStart, numberingEnd),
    source.slice(updaterStart, updaterEnd),
    source.slice(endnoteStart, endnoteEnd),
    source.slice(assembleStart, assembleEnd),
  ].join('\n')

  const factory = new Function(
    'DEFAULT_PAGE_SIZE$1',
    'DEFAULT_MARGINS$1',
    'normalizeMargin',
    'normalizeColumnsForFootnotes',
    'DEFAULT_MARKER_FONT_FAMILY$1',
    'DEFAULT_MARKER_FONT_SIZE$1',
    'SUBSCRIPT_SUPERSCRIPT_SCALE',
    'DEFAULT_FONT_MEASURE_CONTEXT',
    'getCanvasContext',
    'buildFontString',
    'measureText',
    'isFootnoteMarker',
    `${snippet}
    return {
      computeNoteNumbering,
      measureNoteMarkerWidth,
      updateFootnoteMarkerRunsInBlocks,
      updateFootnoteBodyMarkers,
      createEndnoteSeparatorBlock,
      resolveEndnoteSeparatorWidth,
      assembleBlocksWithEndnotes,
    };`,
  )

  return factory(
    { w: 816, h: 1056 },
    { top: 96, right: 96, bottom: 96, left: 96 },
    (v, fallback) => (typeof v === 'number' && Number.isFinite(v) ? v : fallback),
    (cols, contentWidth) => {
      const count = Math.max(1, cols?.count ?? 1)
      const space = Math.max(0, cols?.space ?? 0)
      return { count, width: (contentWidth - space * (count - 1)) / count }
    },
    'Arial',
    12,
    0.65,
    {},
    () => ({}),
    () => ({ font: '10px Arial' }),
    (text) => text.length * 6,
    (run) => Boolean(run?.dataAttrs?.['data-sd-footnote-number']),
  )
}

for (const chunkName of layoutChunks) {
  const source = readFileSync(path.join(chunksDir, chunkName), 'utf8')

  // Verify source invariants: no global-minimum clamp in injectFragments, no silent drop warning.
  assert.doesNotMatch(
    source,
    /const contentWidth = Math\.min\(columns\.width, footnoteWidth\);/,
    `${chunkName}: injectFragments must not clamp footnote contentWidth to global footnoteWidth`,
  )
  assert.match(
    source,
    /const contentWidth = columns\.width;/,
    `${chunkName}: injectFragments must use per-page columns.width`,
  )
  assert.doesNotMatch(
    source,
    /\[layout\] Footnote content truncated: extends beyond document pages/,
    `${chunkName}: computeFootnoteLayoutPlan must allocate continuation pages instead of dropping overflow`,
  )
  assert.match(
    source,
    /isFootnoteContinuationPage: true/,
    `${chunkName}: continuation pages must be tagged with isFootnoteContinuationPage`,
  )
  assert.match(
    source,
    /Footnote continuation aborted: zero usable height on continuation page/,
    `${chunkName}: zero-height continuation pages must abort with console.error`,
  )
  assert.match(
    source,
    /Footnote continuation page limit reached: remaining footnote content truncated/,
    `${chunkName}: continuation page loop must enforce MAX_FOOTNOTE_CONTINUATION_PAGES cap`,
  )

  const helpers = extractHelpers(source)
  assert.ok(helpers.MAX_FOOTNOTE_CONTINUATION_PAGES >= 16, `${chunkName}: continuation page cap should be reasonable`)

  // 1. Mixed-section document: Section 0 is 1-col (624px), Section 1 is 3-col (184px).
  const options = {
    pageSize: { w: 816, h: 1056 },
    margins: { left: 96, right: 96, top: 96, bottom: 96 },
    columns: { count: 1, space: 0 },
  }
  const blocks = [
    { kind: 'paragraph', id: 'p-1' },
    { kind: 'sectionBreak', columns: { count: 3, space: 36 } },
    { kind: 'paragraph', id: 'p-2' },
  ]
  const fallbackWidth = helpers.resolveFootnoteMeasurementWidth(options, blocks)
  assert.equal(fallbackWidth, 624, `${chunkName}: fallback width must stay 624px, not shrink to 3-col 184px`)

  const pageColumns = new Map([
    [0, { count: 1, width: 624 }],
    [1, { count: 3, width: 184 }],
  ])
  assert.equal(helpers.resolveFootnoteWidthForPage(pageColumns, 0, fallbackWidth), 624)
  assert.equal(helpers.resolveFootnoteWidthForPage(pageColumns, 1, fallbackWidth), 184)
  assert.equal(helpers.resolveFootnoteWidthForPage(pageColumns, 2, fallbackWidth), 624)

  // 2. Cross-width continuation remapping: paragraph split at line 1 (fromRun=0, fromChar=50)
  //    on a wide 624px page continues onto a narrow 294px page where char 50 falls on line 2.
  const oldMeasures = new Map([
    ['fn-1-p0', {
      kind: 'paragraph',
      lines: [
        { fromRun: 0, fromChar: 0, toRun: 0, toChar: 50, lineHeight: 16 },
        { fromRun: 0, fromChar: 50, toRun: 0, toChar: 100, lineHeight: 16 },
      ],
    }],
  ])
  const newMeasures = new Map([
    ['fn-1-p0', {
      kind: 'paragraph',
      lines: [
        { fromRun: 0, fromChar: 0, toRun: 0, toChar: 25, lineHeight: 16 },
        { fromRun: 0, fromChar: 25, toRun: 0, toChar: 50, lineHeight: 16 },
        { fromRun: 0, fromChar: 50, toRun: 0, toChar: 75, lineHeight: 16 },
        { fromRun: 0, fromChar: 75, toRun: 0, toChar: 100, lineHeight: 16 },
      ],
    }],
  ])
  const remapped = helpers.remapFootnoteRangesToWidth(
    [{ kind: 'paragraph', id: 'fn-1-p0', attrs: { spacing: { after: 4 } } }],
    [{ kind: 'paragraph', blockId: 'fn-1-p0', fromLine: 1, toLine: 2, totalLines: 2, height: 16, spacingAfter: 4, widthKey: 624 }],
    oldMeasures,
    newMeasures,
    294,
  )
  assert.equal(remapped.length, 1)
  assert.equal(remapped[0].fromLine, 2)
  assert.equal(remapped[0].toLine, 4)
  assert.equal(remapped[0].totalLines, 4)
  assert.equal(remapped[0].height, 32)
  assert.equal(remapped[0].widthKey, 294)

  // 3. Source invariants for eachPage footnote support & endnote guard.
  assert.doesNotMatch(
    source,
    /this\.#warnUnsupportedNumberingRestart\("footnote"\)/,
    `${chunkName}: footnote eachPage must not call #warnUnsupportedNumberingRestart("footnote")`,
  )
  assert.match(
    source,
    /this\.#warnUnsupportedNumberingRestart\("endnote"\)/,
    `${chunkName}: endnote eachPage must remain explicitly guarded`,
  )
  assert.match(
    source,
    /if \(kind === "footnote"\) return;/,
    `${chunkName}: #warnUnsupportedNumberingRestart must ignore footnote kind`,
  )
  assert.match(
    source,
    /hasEachPageFootnoteRestart/,
    `${chunkName}: PresentationEditor must implement bounded two-pass eachPage footnote handshake`,
  )

  // 4. buildFootnoteRefPageById maps multi-page footnote assignments accurately.
  const idsByColumn = new Map([
    [0, new Map([[0, ['1', '2']]])],
    [1, new Map([[0, ['3']], [1, ['4']]])],
  ])
  const refPageById = helpers.buildFootnoteRefPageById(idsByColumn)
  assert.equal(refPageById.get('1'), 0)
  assert.equal(refPageById.get('2'), 0)
  assert.equal(refPageById.get('3'), 1)
  assert.equal(refPageById.get('4'), 1)

  const noteHelpers = extractNoteRenumberingAndEndnoteHelpers(source)

  // 5. computeNoteNumbering with refPageById restarts per page and respects numStart, numFmt, customMarkFollows.
  const mockState = {
    doc: {
      descendants(cb) {
        cb({ type: { name: 'footnoteReference' }, attrs: { id: '1' } })
        cb({ type: { name: 'footnoteReference' }, attrs: { id: '2' } })
        cb({ type: { name: 'footnoteReference' }, attrs: { id: 'custom', customMarkFollows: '1' } })
        cb({ type: { name: 'footnoteReference' }, attrs: { id: '3' } })
        cb({ type: { name: 'footnoteReference' }, attrs: { id: '4' } })
      },
    },
  }
  const eachPageNumbering = noteHelpers.computeNoteNumbering(mockState, 'footnoteReference', {
    startCounter: 1,
    defaultNumFmt: 'decimal',
    defaultRestart: 'eachPage',
    refPageById,
  })
  assert.deepEqual(eachPageNumbering.numberById, { '1': 1, '2': 2, '3': 1, '4': 2 })
  assert.equal('custom' in eachPageNumbering.numberById, false)

  // Section-level numStart + numFmt override with eachPage.
  const customStartNumbering = noteHelpers.computeNoteNumbering(mockState, 'footnoteReference', {
    startCounter: 5,
    defaultNumFmt: 'lowerRoman',
    defaultRestart: 'eachPage',
    refPageById,
  })
  assert.deepEqual(customStartNumbering.numberById, { '1': 5, '2': 6, '3': 5, '4': 6 })

  // 6. updateFootnoteMarkerRunsInBlocks and updateFootnoteBodyMarkers update numerals & detect width changes.
  const unchangedPara = { kind: 'paragraph', id: 'p-unchanged', runs: [{ kind: 'text', text: 'plain' }] }
  const refPara = {
    kind: 'paragraph',
    id: 'p-ref',
    runs: [
      { kind: 'text', text: 'Body ' },
      { kind: 'text', text: '10', fontSize: 8, fontFamily: 'Arial', dataAttrs: { 'data-note-reference': 'footnote', 'data-note-id': '10' } },
      { kind: 'text', text: ' after' },
    ],
  }
  const sameWidthPara = {
    kind: 'paragraph',
    id: 'p-same',
    runs: [
      { kind: 'text', text: '2', fontSize: 8, fontFamily: 'Arial', dataAttrs: { 'data-note-reference': 'footnote', 'data-note-id': '2' } },
    ],
  }
  const widthChangeUpdate = noteHelpers.updateFootnoteMarkerRunsInBlocks([unchangedPara, refPara], new Map([['10', '1']]), {})
  assert.equal(widthChangeUpdate.changed, true)
  assert.equal(widthChangeUpdate.widthChanged, true)
  assert.equal(widthChangeUpdate.blocks[0], unchangedPara, `${chunkName}: unchanged blocks must keep reference identity`)
  assert.notEqual(widthChangeUpdate.blocks[1], refPara, `${chunkName}: modified blocks must be cloned`)
  assert.equal(widthChangeUpdate.blocks[1].runs[1].text, '1')
  assert.equal(refPara.runs[1].text, '10', `${chunkName}: original cached block must not be mutated`)

  const sameWidthUpdate = noteHelpers.updateFootnoteMarkerRunsInBlocks([sameWidthPara], new Map([['2', '1']]), {})
  assert.equal(sameWidthUpdate.changed, true)
  assert.equal(sameWidthUpdate.widthChanged, false)
  assert.equal(sameWidthUpdate.blocks[0].runs[0].text, '1')

  const fnBodyBlock = {
    kind: 'paragraph',
    id: 'footnote-10-p0',
    runs: [
      { kind: 'text', text: '10\u00A0', fontSize: 8, fontFamily: 'Arial', dataAttrs: { 'data-sd-footnote-number': 'true' } },
      { kind: 'text', text: 'Footnote body text' },
    ],
  }
  const bodyMarkerUpdate = noteHelpers.updateFootnoteBodyMarkers(
    { refs: [{ id: '10', pos: 1 }], blocksById: new Map([['10', [fnBodyBlock]]]) },
    new Map([['10', '1']]),
    {},
  )
  assert.equal(bodyMarkerUpdate.changed, true)
  assert.equal(bodyMarkerUpdate.widthChanged, true)
  assert.equal(bodyMarkerUpdate.footnotesInput.blocksById.get('10')[0].runs[0].text, '1\u00A0')
  assert.equal(bodyMarkerUpdate.updatedBlockById.get('footnote-10-p0')?.runs[0].text, '1\u00A0')

  // 7. assembleBlocksWithEndnotes: sectEnd inserts section endnotes + vectorShape separator before closing sectionBreak,
  //    skips leading isFirstSection break, and places final section endnotes at document end.
  const bodyBlocks = [
    { kind: 'sectionBreak', id: 'sb-0', attrs: { isFirstSection: true, sectionIndex: 0 } },
    { kind: 'paragraph', id: 's0-p1' },
    { kind: 'sectionBreak', id: 'sb-1', attrs: { sectionIndex: 1 } },
    { kind: 'paragraph', id: 's1-p1' },
  ]
  const enSect0 = [{ kind: 'paragraph', id: 'endnote-1-p0' }]
  const enSect1 = [{ kind: 'paragraph', id: 'endnote-2-p0' }]
  const sectEndAssembled = noteHelpers.assembleBlocksWithEndnotes(
    bodyBlocks,
    [],
    {
      mode: 'sectEnd',
      blocksBySection: new Map([[0, enSect0], [1, enSect1]]),
      blocks: [...enSect0, ...enSect1],
    },
    options,
  )
  assert.deepEqual(
    sectEndAssembled.map((b) => b.id),
    ['sb-0', 's0-p1', 'endnote-separator-section-0', 'endnote-1-p0', 'sb-1', 's1-p1', 'endnote-separator-section-1', 'endnote-2-p0'],
    `${chunkName}: sectEnd must insert section 0 endnotes+separator before sb-1 and section 1 endnotes+separator at doc end`,
  )
  const sect0Sep = sectEndAssembled[2]
  assert.equal(sect0Sep.kind, 'drawing')
  assert.equal(sect0Sep.drawingKind, 'vectorShape')
  assert.equal(sect0Sep.shapeKind, 'rect')
  assert.equal(sect0Sep.geometry.width, 312)
  assert.equal(sect0Sep.geometry.height, 1)

  // 8. assembleBlocksWithEndnotes: docEnd appends all endnotes at document end with separator.
  const docEndAssembled = noteHelpers.assembleBlocksWithEndnotes(
    bodyBlocks,
    [],
    {
      mode: 'docEnd',
      blocksBySection: new Map(),
      blocks: [...enSect0, ...enSect1],
    },
    options,
  )
  assert.deepEqual(
    docEndAssembled.map((b) => b.id),
    ['sb-0', 's0-p1', 'sb-1', 's1-p1', 'endnote-separator-doc', 'endnote-1-p0', 'endnote-2-p0'],
    `${chunkName}: docEnd must keep all endnotes at document end preceded by a separator`,
  )
}

console.log('SuperDoc footnote per-page width, overflow continuation, eachPage renumbering, and sectEnd endnote regression checks passed')
