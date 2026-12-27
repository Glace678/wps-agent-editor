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
}

console.log('SuperDoc footnote per-page width and overflow continuation regression checks passed')
