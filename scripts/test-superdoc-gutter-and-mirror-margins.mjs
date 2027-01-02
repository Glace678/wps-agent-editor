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
  assert.ok(start !== -1, `${label}: start marker not found (${startMarker})`)
  const end = source.indexOf(endMarker, start)
  assert.ok(end !== -1, `${label}: end marker not found (${endMarker})`)
  return source.slice(start, end)
}

function assertClose(actual, expected, label, eps = 1e-4) {
  assert.ok(
    Math.abs(actual - expected) <= eps,
    `${label}: expected ${expected}, got ${actual}`,
  )
}

// 1. SuperConverter chunks: settings parsing & section gutter extraction
for (const chunkName of converterChunks) {
  const source = readFileSync(path.join(chunksDir, chunkName), 'utf8')

  const settingsSrc = extractBetween(
    source,
    'var ST_ON_OFF_TRUE_VALUES =',
    'const isAlternatingHeadersOddEven =',
    `${chunkName} settings helpers`,
  )
  const {
    resolveEvenAndOddHeadersFromSettingsPart,
    resolveMirrorMarginsFromSettingsPart,
    resolveGutterAtTopFromSettingsPart,
  } = new Function(
    `${settingsSrc}\nreturn { resolveEvenAndOddHeadersFromSettingsPart, resolveMirrorMarginsFromSettingsPart, resolveGutterAtTopFromSettingsPart };`,
  )()

  assert.equal(resolveMirrorMarginsFromSettingsPart(null), null, `${chunkName}: null settings -> null`)
  assert.equal(resolveGutterAtTopFromSettingsPart(undefined), null, `${chunkName}: undefined settings -> null`)

  const emptySettings = { elements: [{ name: 'w:settings', elements: [] }] }
  assert.equal(resolveMirrorMarginsFromSettingsPart(emptySettings), null)
  assert.equal(resolveGutterAtTopFromSettingsPart(emptySettings), null)

  const enabledSettings = {
    elements: [{
      name: 'w:settings',
      elements: [
        { name: 'w:mirrorMargins' },
        { name: 'w:gutterAtTop', attributes: { 'w:val': 'true' } },
        { name: 'w:evenAndOddHeaders', attributes: { 'w:val': '1' } },
      ],
    }],
  }
  assert.equal(resolveMirrorMarginsFromSettingsPart(enabledSettings), true, `${chunkName}: bare <w:mirrorMargins/> -> true`)
  assert.equal(resolveGutterAtTopFromSettingsPart(enabledSettings), true, `${chunkName}: w:val="true" -> true`)
  assert.equal(resolveEvenAndOddHeadersFromSettingsPart(enabledSettings), true, `${chunkName}: evenAndOddHeaders preserved`)

  const disabledSettings = {
    name: 'w:settings',
    elements: [
      { name: 'w:mirrorMargins', attributes: { 'w:val': '0' } },
      { name: 'w:gutterAtTop', attributes: { 'w:val': 'false' } },
    ],
  }
  assert.equal(resolveMirrorMarginsFromSettingsPart(disabledSettings), false, `${chunkName}: w:val="0" -> false`)
  assert.equal(resolveGutterAtTopFromSettingsPart(disabledSettings), false, `${chunkName}: w:val="false" -> false`)

  // Verify extractFallbackMargins parses w:gutter
  const fallbackSrc = extractBetween(
    source,
    'function extractFallbackMargins(',
    'function extractHeaderFooterRefs(',
    `${chunkName} extractFallbackMargins`,
  )
  const extractFallbackMargins = new Function(
    'twipsToPixels$1',
    `${fallbackSrc}\nreturn extractFallbackMargins;`,
  )((twips) => Number(twips) / 15)

  const withGutter = extractFallbackMargins([
    {
      name: 'w:pgMar',
      attributes: {
        'w:top': '1440',
        'w:right': '720',
        'w:bottom': '1440',
        'w:left': '1440',
        'w:gutter': '1440',
      },
    },
  ])
  assert.equal(withGutter.leftPx, 96, `${chunkName}: leftPx`)
  assert.equal(withGutter.rightPx, 48, `${chunkName}: rightPx`)
  assert.equal(withGutter.gutterPx, 96, `${chunkName}: gutterPx`)

  const withoutGutter = extractFallbackMargins([
    { name: 'w:pgMar', attributes: { 'w:left': '1440', 'w:right': '1440' } },
  ])
  assert.equal(withoutGutter.gutterPx, undefined, `${chunkName}: omitted w:gutter -> undefined`)

  // Verify section range builders preserve gutter and rtlGutter
  assert.match(source, /sectionData\.gutterPx != null \? \{ gutter: sectionData\.gutterPx \}/, `${chunkName}: buildSectionRangesFromParagraphs must pass gutter`)
  assert.match(source, /bodySectionData\.gutterPx != null \? \{ gutter: bodySectionData\.gutterPx \}/, `${chunkName}: createFinalSectionFromBodySectPr must pass gutter`)
  assert.match(source, /rtlGutter: sectionDirection\.rtlGutter/, `${chunkName}: extractSectionData must preserve rtlGutter`)
  assert.match(source, /rtlGutter: sectionData\.rtlGutter/, `${chunkName}: buildSectionRangesFromParagraphs must preserve rtlGutter`)
  assert.match(source, /rtlGutter: bodySectionData\.rtlGutter/, `${chunkName}: createFinalSectionFromBodySectPr must preserve rtlGutter`)
  assert.match(source, /\.\.\.section\.rtlGutter && \{ rtlGutter: true \}/, `${chunkName}: createSectionBreakBlock and publishSectionMetadata must propagate rtlGutter`)

  // Verify resolveSectionDirection + createSectionBreakBlock handle w:rtlGutter toggle values
  const directionSrc = extractBetween(
    source,
    'var DEFAULT_PAGE_DIRECTION =',
    'const TWIPS_PER_INCH$1 =',
    `${chunkName} resolveSectionDirection`,
  )
  const createBreakSrc = extractBetween(
    source,
    'function createSectionBreakBlock(',
    'function createBoundarySectionBreakBlock(',
    `${chunkName} createSectionBreakBlock`,
  )
  const { resolveSectionDirection, createSectionBreakBlock } = new Function(
    `${directionSrc}\n${createBreakSrc}\nreturn { resolveSectionDirection, createSectionBreakBlock };`,
  )()
  assert.equal(resolveSectionDirection({ elements: [{ name: 'w:rtlGutter' }] }).rtlGutter, true, `${chunkName}: bare <w:rtlGutter/> -> true`)
  assert.equal(resolveSectionDirection({ elements: [{ name: 'w:rtlGutter', attributes: { 'w:val': '1' } }] }).rtlGutter, true, `${chunkName}: w:val="1" -> true`)
  assert.equal(resolveSectionDirection({ elements: [{ name: 'w:rtlGutter', attributes: { 'w:val': '0' } }] }).rtlGutter, false, `${chunkName}: w:val="0" -> false`)
  assert.equal(resolveSectionDirection({ elements: [{ name: 'w:rtlGutter', attributes: { 'w:val': 'false' } }] }).rtlGutter, false, `${chunkName}: w:val="false" -> false`)
  const rtlBreakBlock = createSectionBreakBlock({ sectionIndex: 0, type: 'nextPage', margins: { left: 96, right: 96, gutter: 96 }, rtlGutter: true }, (p) => `${p}-1`, { isFirstSection: true })
  assert.equal(rtlBreakBlock.rtlGutter, true, `${chunkName}: createSectionBreakBlock keeps rtlGutter: true`)
  const ltrBreakBlock = createSectionBreakBlock({ sectionIndex: 1, type: 'nextPage', margins: { left: 96, right: 96, gutter: 96 }, rtlGutter: false }, (p) => `${p}-2`)
  assert.equal(ltrBreakBlock.rtlGutter, undefined, `${chunkName}: createSectionBreakBlock omits rtlGutter when false`)
}

// 2. Layout chunks: resolveEffectivePageMargins, measurement constraints, header/footer & footnote width
for (const chunkName of layoutChunks) {
  const source = readFileSync(path.join(chunksDir, chunkName), 'utf8')

  const effectiveSrc = extractBetween(
    source,
    'function normalizeNonNegativeMargin(',
    'function layoutDocument(',
    `${chunkName} resolveEffectivePageMargins`,
  )
  const { resolveEffectivePageMargins } = new Function(
    `${effectiveSrc}\nreturn { resolveEffectivePageMargins };`,
  )()

  const a4 = { w: 793.7, h: 1122.5 }

  // 2a. Zero regression: no gutter, no mirror, no gutterAtTop
  const plain1 = resolveEffectivePageMargins({ top: 96, right: 48, bottom: 96, left: 96 }, 1, {}, a4)
  const plain2 = resolveEffectivePageMargins({ top: 96, right: 48, bottom: 96, left: 96 }, 2, {}, a4)
  assert.equal(plain1.left, 96)
  assert.equal(plain1.right, 48)
  assert.equal(plain1.top, 96)
  assert.equal(plain2.left, 96)
  assert.equal(plain2.right, 48)

  // 2b. Standard left gutter (no mirrorMargins)
  const leftGutter1 = resolveEffectivePageMargins({ top: 96, right: 48, bottom: 96, left: 96, gutter: 96 }, 1, {}, a4)
  const leftGutter2 = resolveEffectivePageMargins({ top: 96, right: 48, bottom: 96, left: 96, gutter: 96 }, 2, {}, a4)
  assert.equal(leftGutter1.left, 192, `${chunkName}: left gutter page 1`)
  assert.equal(leftGutter1.right, 48)
  assert.equal(leftGutter2.left, 192, `${chunkName}: left gutter page 2`)
  assert.equal(leftGutter2.right, 48)
  assertClose(a4.w - leftGutter1.left - leftGutter1.right, 553.7, `${chunkName}: left gutter content width`)

  // 2c. Top gutter (gutterAtTop=true)
  const topGutter1 = resolveEffectivePageMargins({ top: 96, right: 48, bottom: 96, left: 96, gutter: 96 }, 1, { gutterAtTop: true }, a4)
  assert.equal(topGutter1.top, 192, `${chunkName}: top gutter adds to top`)
  assert.equal(topGutter1.left, 96, `${chunkName}: top gutter does not add to left`)
  assert.equal(topGutter1.right, 48)
  assert.equal(topGutter1.horizontalGutter, 0)
  assert.equal(topGutter1.verticalGutter, 96)

  // 2d. Mirror margins + left gutter (A4 repro: left=96, right=48, gutter=96, mirrorMargins=true)
  const mirrorOdd = resolveEffectivePageMargins({ top: 96, right: 48, bottom: 96, left: 96, gutter: 96 }, 1, { mirrorMargins: true }, a4)
  const mirrorEven = resolveEffectivePageMargins({ top: 96, right: 48, bottom: 96, left: 96, gutter: 96 }, 2, { mirrorMargins: true }, a4)
  const mirrorPage3 = resolveEffectivePageMargins({ top: 96, right: 48, bottom: 96, left: 96, gutter: 96 }, 3, { mirrorMargins: true }, a4)
  assert.equal(mirrorOdd.left, 192, `${chunkName}: mirror odd page left=192`)
  assert.equal(mirrorOdd.right, 48, `${chunkName}: mirror odd page right=48`)
  assert.equal(mirrorEven.left, 48, `${chunkName}: mirror even page left=48`)
  assert.equal(mirrorEven.right, 192, `${chunkName}: mirror even page right=192`)
  assert.equal(mirrorPage3.left, 192, `${chunkName}: mirror page 3 left=192`)
  assert.equal(mirrorPage3.right, 48, `${chunkName}: mirror page 3 right=48`)
  assertClose(a4.w - mirrorOdd.left - mirrorOdd.right, 553.7, `${chunkName}: mirror odd contentWidth=553.7`)
  assertClose(a4.w - mirrorEven.left - mirrorEven.right, 553.7, `${chunkName}: mirror even contentWidth=553.7`)

  // 2e. Mirror margins + top gutter
  const mirrorTopEven = resolveEffectivePageMargins({ top: 96, right: 48, bottom: 96, left: 96, gutter: 96 }, 2, { mirrorMargins: true, gutterAtTop: true }, a4)
  assert.equal(mirrorTopEven.left, 48, `${chunkName}: mirror+top even swaps left/right`)
  assert.equal(mirrorTopEven.right, 96)
  assert.equal(mirrorTopEven.top, 192, `${chunkName}: mirror+top keeps gutter on top`)

  // 2e-bis. RTL gutter (right gutter in non-mirror mode, odd=right / even=left in mirror mode, overridden by gutterAtTop)
  const rtlGutterOdd = resolveEffectivePageMargins({ top: 96, right: 96, bottom: 96, left: 96, gutter: 96 }, 1, { rtlGutter: true }, a4)
  const rtlGutterEven = resolveEffectivePageMargins({ top: 96, right: 96, bottom: 96, left: 96, gutter: 96 }, 2, { rtlGutter: true }, a4)
  assert.equal(rtlGutterOdd.left, 96, `${chunkName}: rtlGutter non-mirror page 1 keeps left=96`)
  assert.equal(rtlGutterOdd.right, 192, `${chunkName}: rtlGutter non-mirror page 1 adds gutter to right=192`)
  assert.equal(rtlGutterEven.left, 96, `${chunkName}: rtlGutter non-mirror page 2 keeps left=96`)
  assert.equal(rtlGutterEven.right, 192, `${chunkName}: rtlGutter non-mirror page 2 adds gutter to right=192`)

  const rtlMirrorOdd = resolveEffectivePageMargins({ top: 96, right: 96, bottom: 96, left: 96, gutter: 96 }, 1, { rtlGutter: true, mirrorMargins: true }, a4)
  const rtlMirrorEven = resolveEffectivePageMargins({ top: 96, right: 96, bottom: 96, left: 96, gutter: 96 }, 2, { rtlGutter: true, mirrorMargins: true }, a4)
  const rtlMirrorPage3 = resolveEffectivePageMargins({ top: 96, right: 96, bottom: 96, left: 96, gutter: 96 }, 3, { rtlGutter: true, mirrorMargins: true }, a4)
  assert.equal(rtlMirrorOdd.left, 96, `${chunkName}: rtlGutter+mirror odd page left=96`)
  assert.equal(rtlMirrorOdd.right, 192, `${chunkName}: rtlGutter+mirror odd page right=192`)
  assert.equal(rtlMirrorEven.left, 192, `${chunkName}: rtlGutter+mirror even page left=192`)
  assert.equal(rtlMirrorEven.right, 96, `${chunkName}: rtlGutter+mirror even page right=96`)
  assert.equal(rtlMirrorPage3.left, 96, `${chunkName}: rtlGutter+mirror page 3 left=96`)
  assert.equal(rtlMirrorPage3.right, 192, `${chunkName}: rtlGutter+mirror page 3 right=192`)

  const rtlTopGutter = resolveEffectivePageMargins({ top: 96, right: 96, bottom: 96, left: 96, gutter: 96 }, 1, { rtlGutter: true, gutterAtTop: true }, a4)
  assert.equal(rtlTopGutter.top, 192, `${chunkName}: gutterAtTop takes precedence over rtlGutter`)
  assert.equal(rtlTopGutter.left, 96, `${chunkName}: rtlGutter+gutterAtTop keeps left=96`)
  assert.equal(rtlTopGutter.right, 96, `${chunkName}: rtlGutter+gutterAtTop keeps right=96`)

  // 2f. Defensive clamping for excessively wide gutter (non-positive content area guard)
  const clampedH = resolveEffectivePageMargins({ top: 96, right: 150, bottom: 96, left: 150, gutter: 300 }, 1, {}, { w: 400, h: 600 })
  assert.ok(400 - clampedH.left - clampedH.right >= 1, `${chunkName}: wide horizontal gutter clamped to keep >=1px content width`)
  const clampedV = resolveEffectivePageMargins({ top: 250, right: 48, bottom: 250, left: 48, gutter: 300 }, 1, { gutterAtTop: true }, { w: 400, h: 600 })
  assert.ok(600 - clampedV.top - clampedV.bottom >= 1, `${chunkName}: wide vertical gutter clamped to keep >=1px content height`)

  // 2g. Measurement constraints, header/footer constraints, and footnote width consistency
  const hfHelpersSrc = extractBetween(
    source,
    'function buildSectionContentWidth(',
    'function buildEffectiveHeaderFooterRefsBySection(',
    `${chunkName} buildSectionContentWidth`,
  ) + '\n' + extractBetween(
    source,
    'function buildConstraintsForSection(',
    'function getTableWidthSpec(',
    `${chunkName} buildConstraintsForSection`,
  )
  const footnoteWidthSrc = extractBetween(
    source,
    'var resolveFootnoteMeasurementWidth =',
    'var compareFootnoteRunPos =',
    `${chunkName} resolveFootnoteMeasurementWidth`,
  ).replaceAll('require_SuperConverter.', '')
  const measureConstraintsSrc = extractBetween(
    source,
    'function computePerSectionConstraints(',
    'var serializeHeaderFooterResults =',
    `${chunkName} measurement constraints`,
  )

  const {
    buildSectionContentWidth,
    buildConstraintsForSection,
    resolveFootnoteMeasurementWidth,
    computePerSectionConstraints,
    resolveMeasurementConstraints,
  } = new Function(
    'DEFAULT_PAGE_SIZE$1',
    'DEFAULT_MARGINS$1',
    'SEMANTIC_PAGE_HEIGHT_PX',
    'normalizeMargin',
    'normalizeFootnoteWidthKey',
    'normalizeColumnsForFootnotes',
    'cloneColumnLayout',
    'ooXmlSectionColumns',
    'resolveMaxColumnWidth',
    `${effectiveSrc}\n${hfHelpersSrc}\n${footnoteWidthSrc}\n${measureConstraintsSrc}\nreturn { buildSectionContentWidth, buildConstraintsForSection, resolveFootnoteMeasurementWidth, computePerSectionConstraints, resolveMeasurementConstraints };`,
  )(
    { w: 816, h: 1056 },
    { top: 96, right: 96, bottom: 96, left: 96 },
    10000,
    (v, fb) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : fb),
    (w) => (Number.isFinite(w) && w > 0 ? Math.round(w * 100) / 100 : 0),
    (_cols, w) => ({ count: 1, width: w, gap: 0 }),
    (c) => c ?? { count: 1, gap: 0 },
    (c) => c ?? { count: 1, gap: 0 },
    (w) => w,
  )

  const baseOpts = {
    pageSize: a4,
    margins: { top: 96, right: 48, bottom: 96, left: 96, gutter: 96 },
    mirrorMargins: true,
    gutterAtTop: false,
  }
  const mc = resolveMeasurementConstraints(baseOpts, [])
  assertClose(mc.measurementWidth, 553.7, `${chunkName}: resolveMeasurementConstraints horizontal gutter width`)
  assertClose(mc.measurementHeight, 930.5, `${chunkName}: resolveMeasurementConstraints horizontal gutter height`)

  const fnWidth = resolveFootnoteMeasurementWidth(baseOpts, [])
  assertClose(fnWidth, 553.7, `${chunkName}: resolveFootnoteMeasurementWidth horizontal gutter`)

  const hfFallback = {
    pageWidth: a4.w,
    pageHeight: a4.h,
    height: 930.5,
    gutterAtTop: false,
    margins: { top: 96, right: 48, bottom: 96, left: 96, gutter: 96 },
    overflowBaseHeight: 48,
  }
  const section0 = { sectionIndex: 0, pageSize: a4, margins: { top: 96, right: 48, bottom: 96, left: 96, gutter: 96 } }
  assertClose(buildSectionContentWidth(section0, hfFallback), 553.7, `${chunkName}: buildSectionContentWidth horizontal gutter`)
  assertClose(buildConstraintsForSection(section0, hfFallback).width, 553.7, `${chunkName}: buildConstraintsForSection horizontal gutter`)

  // Top gutter consistency across body, footnote, and header/footer
  const topGutterOpts = { ...baseOpts, gutterAtTop: true }
  const mcTop = resolveMeasurementConstraints(topGutterOpts, [])
  assertClose(mcTop.measurementWidth, 649.7, `${chunkName}: resolveMeasurementConstraints top gutter width`)
  assertClose(mcTop.measurementHeight, 834.5, `${chunkName}: resolveMeasurementConstraints top gutter height`)
  assertClose(resolveFootnoteMeasurementWidth(topGutterOpts, []), 649.7, `${chunkName}: footnote width unaffected by top gutter`)
  const hfTopFallback = { ...hfFallback, gutterAtTop: true }
  const hfTopConstraints = buildConstraintsForSection(section0, hfTopFallback)
  assertClose(hfTopConstraints.width, 649.7, `${chunkName}: header/footer width unaffected by top gutter`)
  assertClose(hfTopConstraints.height, 834.5, `${chunkName}: header/footer height deducts top gutter`)

  // Multi-section different gutters
  const multiSectionBlocks = [
    { kind: 'sectionBreak', attrs: { isFirstSection: true }, pageSize: a4, margins: { top: 96, right: 48, bottom: 96, left: 96, gutter: 96 } },
    { kind: 'paragraph', id: 'p1' },
    { kind: 'sectionBreak', pageSize: a4, margins: { top: 96, right: 48, bottom: 96, left: 96, gutter: 0 } },
    { kind: 'paragraph', id: 'p2' },
    { kind: 'sectionBreak', pageSize: a4, margins: { top: 96, right: 72, bottom: 96, left: 72 } },
    { kind: 'paragraph', id: 'p3' },
  ]
  const perSection = computePerSectionConstraints(baseOpts, multiSectionBlocks)
  assertClose(perSection[1].maxWidth, 553.7, `${chunkName}: section 1 width deducts 96px gutter`)
  assertClose(perSection[3].maxWidth, 649.7, `${chunkName}: section 2 width with gutter=0`)
  assertClose(perSection[5].maxWidth, 649.7, `${chunkName}: section 3 explicit margins without gutter resets gutter to 0`)

  // Semantic flow mode must ignore gutter
  const semanticOpts = {
    flowMode: 'semantic',
    pageSize: a4,
    margins: { top: 96, right: 48, bottom: 96, left: 96, gutter: 96 },
    semantic: { contentWidth: 700, marginTop: 24, marginBottom: 24 },
  }
  const semanticMc = resolveMeasurementConstraints(semanticOpts, [])
  assert.equal(semanticMc.measurementWidth, 700, `${chunkName}: semantic mode ignores gutter`)

  // 2h. Wiring checks inside layoutDocument & PresentationEditor
  assert.match(source, /#resolveMirrorMarginsFlag\(\)/, `${chunkName}: must define #resolveMirrorMarginsFlag`)
  assert.match(source, /#resolveGutterAtTopFlag\(\)/, `${chunkName}: must define #resolveGutterAtTopFlag`)
  assert.match(source, /activeSectionBaseLeftMargin/, `${chunkName}: layoutDocument must track activeSectionBaseLeftMargin`)
  assert.match(source, /activeSectionBaseRightMargin/, `${chunkName}: layoutDocument must track activeSectionBaseRightMargin`)
  assert.match(source, /activeSectionGutter/, `${chunkName}: layoutDocument must track activeSectionGutter`)
  assert.match(source, /activeSectionRtlGutter/, `${chunkName}: layoutDocument must track activeSectionRtlGutter`)
  assert.match(source, /pendingSectionRtlGutter/, `${chunkName}: layoutDocument must track pendingSectionRtlGutter`)
  assert.match(source, /inchesToPx\(pageMargins\.gutter\)/, `${chunkName}: #computeDefaultLayoutDefaults must convert pageMargins.gutter`)
}

console.log('SuperDoc gutter, gutterAtTop, and mirrorMargins checks passed')
