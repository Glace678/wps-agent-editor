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

function assertClose(actual, expected, eps, label) {
  assert.ok(
    typeof actual === 'number' && Math.abs(actual - expected) <= eps,
    `${label}: expected ${expected} (+/- ${eps}), got ${actual}`,
  )
}

// 1. Test SuperConverter ESM & CJS chunks: extractDocumentGrid, normalizeParagraphSpacing, applyDocumentGridCharSpaceToRuns
for (const chunkName of converterChunks) {
  const source = readFileSync(path.join(chunksDir, chunkName), 'utf8').replace(/\r\n/g, '\n')

  const extractDocGridSrc = extractBetween(
    source,
    'function extractDocumentGrid(',
    '\nfunction extractSectionData(',
    `${chunkName} extractDocumentGrid`,
  )
  const normalizeSpacingSrc = extractBetween(
    source,
    'const normalizeParagraphSpacing = ',
    '\nvar PX_TO_TWIPS =',
    `${chunkName} normalizeParagraphSpacing`,
  )
  const charSpaceRunsSrc = extractBetween(
    source,
    'function isEastAsianGridCodePoint(',
    '\nfunction mergeAdjacentRuns(',
    `${chunkName} applyDocumentGridCharSpaceToRuns`,
  )

  const {
    extractDocumentGrid,
    normalizeParagraphSpacing,
    isEastAsianGridCodePoint,
    applyDocumentGridCharSpaceToRuns,
  } = new Function(
    'twipsToPixels$1',
    'twipsToPx',
    'pickNumber',
    'AUTO_SPACING_LINE_DEFAULT',
    'AUTO_SPACING_DEFAULT_MULTIPLIER',
    'isEmptySdtPlaceholderRun',
    `${extractDocGridSrc}\n${normalizeSpacingSrc}\n${charSpaceRunsSrc}\nreturn { extractDocumentGrid, normalizeParagraphSpacing, isEastAsianGridCodePoint, applyDocumentGridCharSpaceToRuns };`,
  )(
    (twips) => Number(twips) / 15,
    (twips) => Number(twips) / 15,
    (v) => (typeof v === 'number' && Number.isFinite(v) ? v : undefined),
    240,
    1.15,
    (run) => Boolean(run?.visualPlaceholder),
  )

  // 1a. extractDocumentGrid: standard linesAndChars with positive charSpace
  const gridLinesAndChars = extractDocumentGrid([
    {
      name: 'w:docGrid',
      attributes: {
        'w:type': 'linesAndChars',
        'w:linePitch': '560',
        'w:charSpace': '4096',
      },
    },
  ])
  assert.equal(gridLinesAndChars?.type, 'linesAndChars', `${chunkName}: type linesAndChars`)
  assertClose(gridLinesAndChars?.linePitchPx, 560 / 15, 1e-6, `${chunkName}: linePitchPx`)
  assertClose(gridLinesAndChars?.charSpacePx, (4096 / 4096) * (96 / 72), 1e-6, `${chunkName}: charSpacePx 1pt -> 1.3333px`)

  // 1b. extractDocumentGrid: snapToChars WITHOUT linePitch must not early-return
  const gridSnapToChars = extractDocumentGrid([
    {
      name: 'w:docGrid',
      attributes: {
        'w:type': 'snapToChars',
        'w:charSpace': '8192',
      },
    },
  ])
  assert.equal(gridSnapToChars?.type, 'snapToChars', `${chunkName}: snapToChars without linePitch`)
  assert.equal(gridSnapToChars?.linePitchPx, undefined, `${chunkName}: snapToChars omits linePitchPx`)
  assertClose(gridSnapToChars?.charSpacePx, (8192 / 4096) * (96 / 72), 1e-6, `${chunkName}: snapToChars charSpacePx`)

  // 1c. extractDocumentGrid: negative charSpace and zero charSpace
  const gridNegativeCharSpace = extractDocumentGrid([
    {
      name: 'w:docGrid',
      attributes: {
        'w:type': 'linesAndChars',
        'w:linePitch': '312',
        'w:charSpace': '-2048',
      },
    },
  ])
  assertClose(gridNegativeCharSpace?.charSpacePx, (-2048 / 4096) * (96 / 72), 1e-6, `${chunkName}: negative charSpacePx`)

  const gridZeroCharSpace = extractDocumentGrid([
    {
      name: 'w:docGrid',
      attributes: {
        'w:type': 'linesAndChars',
        'w:linePitch': '312',
        'w:charSpace': '0',
      },
    },
  ])
  assert.equal(gridZeroCharSpace?.charSpacePx, undefined, `${chunkName}: charSpace=0 omitted`)
  assertClose(gridZeroCharSpace?.linePitchPx, 312 / 15, 1e-6, `${chunkName}: charSpace=0 preserves linePitchPx`)

  const gridSnapToCharsZero = extractDocumentGrid([
    {
      name: 'w:docGrid',
      attributes: {
        'w:type': 'snapToChars',
        'w:charSpace': '0',
      },
    },
  ])
  assert.equal(gridSnapToCharsZero, undefined, `${chunkName}: snapToChars with charSpace=0 and no linePitch returns undefined`)

  // 1d. normalizeParagraphSpacing: explicit w:line="240" w:lineRule="auto" MUST set documentGridLinePitch
  const explicitAuto = normalizeParagraphSpacing(
    { line: 240, lineRule: 'auto' },
    false,
    undefined,
    gridLinesAndChars,
  )
  assertClose(explicitAuto?.line, 560 / 15, 1e-6, `${chunkName}: explicit auto 240 line`)
  assert.equal(explicitAuto?.lineUnit, 'px', `${chunkName}: explicit auto 240 lineUnit`)
  assertClose(explicitAuto?.documentGridLinePitch, 560 / 15, 1e-6, `${chunkName}: explicit auto 240 sets documentGridLinePitch`)
  assertClose(explicitAuto?.documentGridCharSpace, 4 / 3, 1e-6, `${chunkName}: explicit auto 240 sets documentGridCharSpace`)

  // 1e. normalizeParagraphSpacing: explicit w:line="360" (1.5x) keeps 1.5*linePitchPx as line and linePitchPx as snap unit
  const explicitAuto15 = normalizeParagraphSpacing(
    { line: 360, lineRule: 'auto' },
    false,
    true,
    gridLinesAndChars,
  )
  assertClose(explicitAuto15?.line, (560 / 15) * 1.5, 1e-6, `${chunkName}: explicit auto 360 preserves 1.5x grid line`)
  assertClose(explicitAuto15?.documentGridLinePitch, 560 / 15, 1e-6, `${chunkName}: explicit auto 360 snaps in linePitchPx units`)

  // 1f. normalizeParagraphSpacing: snapToGrid=false disables both line grid and char grid
  const snapDisabled = normalizeParagraphSpacing(
    { line: 240, lineRule: 'auto' },
    false,
    false,
    gridLinesAndChars,
  )
  assert.equal(snapDisabled?.documentGridLinePitch, undefined, `${chunkName}: snapToGrid=false disables documentGridLinePitch`)
  assert.equal(snapDisabled?.documentGridCharSpace, undefined, `${chunkName}: snapToGrid=false disables documentGridCharSpace`)
  assert.equal(snapDisabled?.lineUnit, 'multiplier', `${chunkName}: snapToGrid=false keeps multiplier lineUnit`)

  // 1g. normalizeParagraphSpacing: lineRule="exact" and "atLeast" do NOT snap line height
  const exactSpacing = normalizeParagraphSpacing(
    { line: 400, lineRule: 'exact' },
    false,
    true,
    gridLinesAndChars,
  )
  assert.equal(exactSpacing?.documentGridLinePitch, undefined, `${chunkName}: exact does not set documentGridLinePitch`)
  assertClose(exactSpacing?.line, 400 / 15, 1e-6, `${chunkName}: exact preserves exact line height`)

  const atLeastSpacing = normalizeParagraphSpacing(
    { line: 400, lineRule: 'atLeast' },
    false,
    true,
    gridLinesAndChars,
  )
  assert.equal(atLeastSpacing?.documentGridLinePitch, undefined, `${chunkName}: atLeast does not set documentGridLinePitch`)

  // 1h. normalizeParagraphSpacing: type="default" disables both line grid and char grid
  const defaultGridSpacing = normalizeParagraphSpacing(
    { line: 240, lineRule: 'auto' },
    false,
    true,
    { type: 'default', linePitchPx: 560 / 15, charSpacePx: 4 / 3 },
  )
  assert.equal(defaultGridSpacing?.documentGridLinePitch, undefined, `${chunkName}: type=default disables linePitch`)
  assert.equal(defaultGridSpacing?.documentGridCharSpace, undefined, `${chunkName}: type=default disables charSpace`)

  // 1i. normalizeParagraphSpacing: type="snapToChars" sets charSpace but NOT linePitch
  const snapToCharsSpacing = normalizeParagraphSpacing(
    { line: 240, lineRule: 'auto' },
    false,
    true,
    gridSnapToChars,
  )
  assert.equal(snapToCharsSpacing?.documentGridLinePitch, undefined, `${chunkName}: snapToChars does not set linePitch`)
  assertClose(snapToCharsSpacing?.documentGridCharSpace, 8 / 3, 1e-6, `${chunkName}: snapToChars sets documentGridCharSpace`)

  // 1j. applyDocumentGridCharSpaceToRuns: CJK, Latin, mixed, negative, explicit letterSpacing, run snapToGrid=false
  const pureCjkRuns = applyDocumentGridCharSpaceToRuns(
    [{ text: '中文排版测试', fontSize: 16, pmStart: 1, pmEnd: 7 }],
    2.5,
  )
  assert.equal(pureCjkRuns.length, 1, `${chunkName}: pure CJK stays single run`)
  assert.equal(pureCjkRuns[0].letterSpacing, 2.5, `${chunkName}: pure CJK receives charSpacePx`)

  const pureLatinNegRuns = applyDocumentGridCharSpaceToRuns(
    [{ text: 'Hello World 123', fontSize: 16, pmStart: 1, pmEnd: 16 }],
    -2.5,
  )
  assert.equal(pureLatinNegRuns.length, 1, `${chunkName}: pure Latin stays single run`)
  assert.equal(pureLatinNegRuns[0].letterSpacing, undefined, `${chunkName}: negative charSpace does not affect Latin`)

  const mixedRuns = applyDocumentGridCharSpaceToRuns(
    [{ text: '第1章Overview概述', fontSize: 16, pmStart: 10, pmEnd: 24 }],
    2.0,
  )
  assert.deepEqual(
    mixedRuns.map((r) => ({ text: r.text, ls: r.letterSpacing, pmStart: r.pmStart, pmEnd: r.pmEnd })),
    [
      { text: '第', ls: 2.0, pmStart: 10, pmEnd: 11 },
      { text: '1', ls: undefined, pmStart: 11, pmEnd: 12 },
      { text: '章', ls: 2.0, pmStart: 12, pmEnd: 13 },
      { text: 'Overview', ls: undefined, pmStart: 13, pmEnd: 21 },
      { text: '概述', ls: 2.0, pmStart: 21, pmEnd: 23 },
    ],
    `${chunkName}: mixed CJK+Latin splits cleanly with pmStart/pmEnd and only spaces CJK`,
  )

  const explicitLsRuns = applyDocumentGridCharSpaceToRuns(
    [{ text: '显式字距', fontSize: 16, letterSpacing: 4.0 }],
    2.0,
  )
  assert.equal(explicitLsRuns[0].letterSpacing, 4.0, `${chunkName}: explicit w:spacing letterSpacing is not double-stacked`)

  const runSnapDisabled = applyDocumentGridCharSpaceToRuns(
    [{ text: '禁用网格', fontSize: 16, snapToGrid: false }],
    2.0,
  )
  assert.equal(runSnapDisabled[0].letterSpacing, undefined, `${chunkName}: run-level snapToGrid=false skips charSpace`)

  assert.equal(isEastAsianGridCodePoint('汉'.codePointAt(0)), true, `${chunkName}: Han ideograph is East Asian`)
  assert.equal(isEastAsianGridCodePoint('A'.codePointAt(0)), false, `${chunkName}: Latin A is not East Asian`)
}

// 2. Test layout ESM & CJS chunks: snapLineHeightToDocumentGrid, resolveLineHeight, paragraphSpacingEqual
for (const chunkName of layoutChunks) {
  const source = readFileSync(path.join(chunksDir, chunkName), 'utf8').replace(/\r\n/g, '\n')

  const snapSrc = extractBetween(
    source,
    'var snapLineHeightToDocumentGrid = ',
    '\nvar sanitizePositive = ',
    `${chunkName} snapLineHeightToDocumentGrid/resolveLineHeight`,
  )
  const spacingEqualSrc = extractBetween(
    source,
    'var paragraphSpacingEqual = ',
    '\nvar paragraphIndentEqual = ',
    `${chunkName} paragraphSpacingEqual`,
  )

  const { snapLineHeightToDocumentGrid, resolveLineHeight, paragraphSpacingEqual } = new Function(
    'ROW_HEIGHT_EPSILON',
    'WORD_SINGLE_LINE_SPACING_MULTIPLIER',
    `${snapSrc}\n${spacingEqualSrc}\nreturn { snapLineHeightToDocumentGrid, resolveLineHeight, paragraphSpacingEqual };`,
  )(0.01, 1.15)

  const pitch = 560 / 15 // 37.3333px

  // 2a. Explicit w:line="240" w:lineRule="auto" with 28pt (37.333px) text snaps to 2 * linePitch = 74.6667px
  const spacingWithGrid = {
    line: pitch,
    lineUnit: 'px',
    lineRule: 'auto',
    documentGridLinePitch: pitch,
  }
  const h28pt = resolveLineHeight(spacingWithGrid, 28 * (96 / 72), 42.93)
  assertClose(h28pt, pitch * 2, 1e-4, `${chunkName}: 28pt text with explicit auto 240 snaps to 2 * linePitch (74.67px)`)

  // 2b. Without documentGridLinePitch (e.g. snapToGrid=0), 28pt text stays at ~42.93px
  const spacingNoGrid = {
    line: 1.15,
    lineUnit: 'multiplier',
    lineRule: 'auto',
  }
  const h28ptNoGrid = resolveLineHeight(spacingNoGrid, 28 * (96 / 72), 42.93)
  assertClose(h28ptNoGrid, 42.9333, 0.05, `${chunkName}: 28pt text without grid stays ~42.93px`)

  // 2c. 1.5x line spacing (w:line="360") with 12pt text snaps in linePitch units -> 2 * linePitch
  const spacing15 = {
    line: pitch * 1.5,
    lineUnit: 'px',
    lineRule: 'auto',
    documentGridLinePitch: pitch,
  }
  const h15 = resolveLineHeight(spacing15, 16, 18.4)
  assertClose(h15, pitch * 2, 1e-4, `${chunkName}: 1.5x auto line spacing snaps up to 2 * linePitch`)

  // 2d. ROW_HEIGHT_EPSILON boundary precision: height within epsilon of 1*pitch does not jump to 2*pitch
  const hNearBoundary = snapLineHeightToDocumentGrid(pitch + 0.005, spacingWithGrid)
  assertClose(hNearBoundary, pitch, 1e-4, `${chunkName}: ROW_HEIGHT_EPSILON avoids spurious 2x jump`)

  // 2e. Inline image taller than 2*pitch snaps to 3*pitch
  const hTallImage = snapLineHeightToDocumentGrid(pitch * 2 + 10, spacingWithGrid)
  assertClose(hTallImage, pitch * 3, 1e-4, `${chunkName}: tall inline image snaps to 3 * linePitch`)

  // 2f. paragraphSpacingEqual detects documentGridLinePitch and documentGridCharSpace changes
  assert.equal(
    paragraphSpacingEqual(
      { line: pitch, lineRule: 'auto', documentGridLinePitch: pitch, documentGridCharSpace: 2 },
      { line: pitch, lineRule: 'auto', documentGridLinePitch: pitch, documentGridCharSpace: 2 },
    ),
    true,
    `${chunkName}: identical grid spacing compares equal`,
  )
  assert.equal(
    paragraphSpacingEqual(
      { line: pitch, lineRule: 'auto', documentGridLinePitch: pitch },
      { line: pitch, lineRule: 'auto' },
    ),
    false,
    `${chunkName}: documentGridLinePitch diff invalidates cache`,
  )
  assert.equal(
    paragraphSpacingEqual(
      { line: pitch, lineRule: 'auto', documentGridCharSpace: 2 },
      { line: pitch, lineRule: 'auto', documentGridCharSpace: 4 },
    ),
    false,
    `${chunkName}: documentGridCharSpace diff invalidates cache`,
  )
}

console.log('superdoc document grid charSpace & explicit auto line snapping tests passed (ESM + CJS)')
