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
  const boundarySrc = extractBetween(
    source,
    'function createSectionBreakBlock(',
    'function activateSectionConverterContext(',
    `${chunkName} createBoundarySectionBreakBlock`,
  )
  assert.match(boundarySrc, /type:\s*nextSection\.type/, `${chunkName}: must emit nextSection.type`)
  assert.match(boundarySrc, /typeIsExplicit:\s*nextSection\.typeIsExplicit/, `${chunkName}: must emit nextSection.typeIsExplicit`)
  assert.doesNotMatch(boundarySrc, /currentSection\.type/, `${chunkName}: must not emit currentSection.type`)

  const createBoundary = new Function(
    `${boundarySrc}\nreturn createBoundarySectionBreakBlock;`,
  )()

  let seq = 0
  const idGen = (prefix) => `${prefix}-${++seq}`

  // 1. Default nextPage section 0 -> explicit continuous section 1
  const continuousBreak = createBoundary(
    { sectionIndex: 0, type: 'nextPage', typeIsExplicit: false },
    { sectionIndex: 1, type: 'continuous', typeIsExplicit: true, columns: { count: 2, space: 36 } },
    idGen,
  )
  assert.equal(continuousBreak.type, 'continuous', `${chunkName}: continuous incoming section must emit type=continuous`)
  assert.equal(continuousBreak.attrs.typeIsExplicit, true, `${chunkName}: explicit continuous section must preserve typeIsExplicit`)
  assert.equal(continuousBreak.attrs.sectionIndex, 1)

  // 2. Continuous section 1 -> explicit landscape oddPage section 2
  const oddLandscapeBreak = createBoundary(
    { sectionIndex: 1, type: 'continuous', typeIsExplicit: true },
    { sectionIndex: 2, type: 'oddPage', typeIsExplicit: true, orientation: 'landscape', numbering: { start: 1 } },
    idGen,
    { requirePageBoundary: true },
  )
  assert.equal(oddLandscapeBreak.type, 'oddPage', `${chunkName}: oddPage incoming section must emit type=oddPage`)
  assert.equal(oddLandscapeBreak.attrs.typeIsExplicit, true)
  assert.equal(oddLandscapeBreak.attrs.requirePageBoundary, true)
  assert.equal(oddLandscapeBreak.numbering.start, 1)

  // 3. Continuous section 0 -> implicit nextPage section 1
  const implicitNextPageBreak = createBoundary(
    { sectionIndex: 0, type: 'continuous', typeIsExplicit: true },
    { sectionIndex: 1, type: 'nextPage', typeIsExplicit: false },
    idGen,
  )
  assert.equal(implicitNextPageBreak.type, 'nextPage')
  assert.equal(implicitNextPageBreak.attrs.typeIsExplicit, undefined)
}

for (const chunkName of layoutChunks) {
  const source = readFileSync(path.join(chunksDir, chunkName), 'utf8')

  // 1. Test scheduleSectionBreak executable behavior
  const scheduleSrc = extractBetween(
    source,
    'const SINGLE_COLUMN_DEFAULT = {',
    'function applyPendingToActive(',
    `${chunkName} scheduleSectionBreak`,
  ).replaceAll('require_SuperConverter.', '')

  const scheduleSectionBreak = new Function(
    'cloneColumnLayout',
    'resolveColumnCount',
    'columnRenderLayoutsEqual',
    `${scheduleSrc}\nreturn scheduleSectionBreak;`,
  )(
    (cols) => (cols ? { ...cols } : { count: 1 }),
    (cols) => cols?.count ?? 1,
    (a, b) => (a?.count ?? 1) === (b?.count ?? 1),
  )

  const baseState = {
    activeTopMargin: 96,
    activeBottomMargin: 96,
    activeLeftMargin: 96,
    activeRightMargin: 96,
    pendingTopMargin: null,
    pendingBottomMargin: null,
    pendingLeftMargin: null,
    pendingRightMargin: null,
    activeHeaderDistance: 48,
    activeFooterDistance: 48,
    pendingHeaderDistance: null,
    pendingFooterDistance: null,
    activePageSize: { w: 816, h: 1056 },
    pendingPageSize: null,
    activeColumns: { count: 1 },
    pendingColumns: null,
    activeOrientation: 'portrait',
    pendingOrientation: null,
    hasAnyPages: true,
  }
  const baseMargins = { top: 96, bottom: 96, left: 96, right: 96 }

  // Geometry change + oddPage must keep requiredParity: 'odd'
  const oddGeom = scheduleSectionBreak(
    {
      kind: 'sectionBreak',
      type: 'oddPage',
      orientation: 'landscape',
      pageSize: { w: 1056, h: 816 },
      attrs: { requirePageBoundary: true },
    },
    baseState,
    baseMargins,
  )
  assert.equal(oddGeom.decision.forcePageBreak, true, `${chunkName}: oddPage geometry change must force page break`)
  assert.equal(oddGeom.decision.requiredParity, 'odd', `${chunkName}: oddPage geometry change must preserve requiredParity=odd`)

  // Geometry change + evenPage must keep requiredParity: 'even'
  const evenGeom = scheduleSectionBreak(
    {
      kind: 'sectionBreak',
      type: 'evenPage',
      orientation: 'landscape',
      pageSize: { w: 1056, h: 816 },
      attrs: { requirePageBoundary: true },
    },
    baseState,
    baseMargins,
  )
  assert.equal(evenGeom.decision.forcePageBreak, true)
  assert.equal(evenGeom.decision.requiredParity, 'even', `${chunkName}: evenPage geometry change must preserve requiredParity=even`)

  // Geometry change + continuous must force page break without parity
  const contGeom = scheduleSectionBreak(
    {
      kind: 'sectionBreak',
      type: 'continuous',
      orientation: 'landscape',
      attrs: { requirePageBoundary: true },
    },
    baseState,
    baseMargins,
  )
  assert.equal(contGeom.decision.forcePageBreak, true)
  assert.equal(contGeom.decision.requiredParity, undefined)

  // Continuous + column change (no geometry change) must stay on same page with mid-page region
  const contCols = scheduleSectionBreak(
    {
      kind: 'sectionBreak',
      type: 'continuous',
      columns: { count: 2, space: 36 },
      attrs: {},
    },
    baseState,
    baseMargins,
  )
  assert.equal(contCols.decision.forcePageBreak, false)
  assert.equal(contCols.decision.forceMidPageRegion, true)

  // 2. Verify scheduleSectionBreakCompat mirrors requiredParity preservation on requirePageBoundary
  const compatSrc = extractBetween(
    source,
    'const scheduleSectionBreakCompat = (block, state, baseMargins) => {',
    'const createPage = (',
    `${chunkName} scheduleSectionBreakCompat`,
  )
  assert.match(
    compatSrc,
    /const requiredParity = sectionType === "evenPage" \? "even" : sectionType === "oddPage" \? "odd" : void 0;[\s\S]{0,220}if \(block\.attrs\?\.requirePageBoundary\)[\s\S]{0,220}\.\.\.requiredParity && \{ requiredParity \}/,
    `${chunkName}: scheduleSectionBreakCompat must preserve requiredParity on requirePageBoundary`,
  )

  // 3. Verify blank parity sheet suppresses pending section consumption and checks displayNumber parity
  const onNewPageSrc = extractBetween(
    source,
    'onNewPage: (state) => {',
    'const pages = paginator.pages;',
    `${chunkName} onNewPage`,
  )
  assert.match(
    onNewPageSrc,
    /if \(suppressPendingSectionForBlankParityPage\) \{\s*pageCount \+= 1;\s*return;\s*\}/,
    `${chunkName}: onNewPage must skip pending section consumption for blank parity pages`,
  )

  const forcePageBreakSrc = extractBetween(
    source,
    'if (breakInfo.forcePageBreak) {',
    'if (block.kind === "paragraph") {',
    `${chunkName} forcePageBreak`,
  )
  assert.doesNotMatch(
    forcePageBreakSrc,
    /state\.page\.number % 2 === 0/,
    `${chunkName}: parity check must use effective displayNumber rather than physical state.page.number`,
  )
  assert.match(
    forcePageBreakSrc,
    /const nextDisplayNumber = Number\.isFinite\(state\.page\.displayNumber\) \? state\.page\.displayNumber \+ 1 : activePageCounter;/,
    `${chunkName}: parity check must compute nextDisplayNumber from displayNumber/activePageCounter`,
  )
  assert.match(
    forcePageBreakSrc,
    /suppressPendingSectionForBlankParityPage = true;[\s\S]{0,160}state = paginator\.startNewPage\(\);[\s\S]{0,160}suppressPendingSectionForBlankParityPage = false;/,
    `${chunkName}: blank parity sheet must toggle suppressPendingSectionForBlankParityPage around startNewPage`,
  )
}

console.log('SuperDoc section break emission and parity handling checks passed')
