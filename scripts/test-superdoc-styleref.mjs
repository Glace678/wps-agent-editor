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

function extractConverterHelpers(source) {
  const start = source.indexOf('function stripFieldTypeAndTarget(instruction)')
  assert.ok(start !== -1, 'stripFieldTypeAndTarget not found in SuperConverter chunk')
  const end = source.indexOf('\nfunction parseDisplay(', start)
  assert.ok(end !== -1, 'end of parseTarget helpers not found in SuperConverter chunk')
  return source.slice(start, end)
}

function createConverterHelperHarness(helperSource) {
  const factory = new Function(
    `${helperSource}\nreturn { stripFieldTypeAndTarget, parseStyleRefSwitches, parseTarget };`,
  )
  return factory()
}

function extractLayoutHelpers(source) {
  const start = source.indexOf('function forEachParagraphBlock(blocks, visit)')
  assert.ok(start !== -1, 'forEachParagraphBlock not found in layout chunk')
  const end = source.indexOf('\nfunction resolveHeaderFooterTokens(', start)
  assert.ok(end !== -1, 'end of STYLEREF layout helpers not found in layout chunk')
  return source.slice(start, end)
}

function createLayoutHelperHarness(helperSource) {
  const buildBlockById = (blocks) => {
    const map = new Map()
    for (const block of blocks) map.set(block.id, block)
    return map
  }
  const getFragmentBlockId = (fragment) => (
    typeof fragment === 'object' && fragment !== null && typeof fragment.blockId === 'string'
      ? fragment.blockId
      : ''
  )
  const factory = new Function(
    'buildBlockById',
    'getFragmentBlockId',
    `${helperSource}\nreturn { normalizeStyleRefKey, getBlockStyleRefKeys, extractStyleRefParagraphText, extractStyleRefParagraphNumber, hasStyleRefTokensInBlocks, hasStyleRefTokensInSections, buildStyleRefIndexByPage, resolveStyleRefValue };`,
  )
  return factory(buildBlockById, getFragmentBlockId)
}

// 1. Verify both ESM and CJS SuperConverter chunks
for (const chunkName of converterChunks) {
  const source = readFileSync(path.join(chunksDir, chunkName), 'utf8')

  assert.match(
    source,
    /case "STYLEREF": return preProcessStylerefInstruction;/,
    `${chunkName}: getHeaderFooterFieldPreprocessor must handle STYLEREF`,
  )
  assert.match(
    source,
    /run\$1\.token = "styleRef";/,
    `${chunkName}: crossReferenceNodeToRun must set run.token = "styleRef"`,
  )
  assert.match(
    source,
    /run\$1\.styleRefTarget = parseTarget\(instruction\) \|\| target;/,
    `${chunkName}: crossReferenceNodeToRun must attach styleRefTarget`,
  )
  assert.match(
    source,
    /run\$1\.styleRefSwitches = parseStyleRefSwitches\(instruction\);/,
    `${chunkName}: crossReferenceNodeToRun must attach styleRefSwitches`,
  )
  assert.match(
    source,
    /styleName: typeof styleDefinition\?\.name === "string" \? styleDefinition\.name : void 0,/,
    `${chunkName}: computeParagraphAttrs must propagate styleName`,
  )

  const { parseTarget, parseStyleRefSwitches } = createConverterHelperHarness(extractConverterHelpers(source))

  // Quoted style names with spaces (English & Chinese)
  assert.equal(parseTarget('STYLEREF "Heading 1"'), 'Heading 1', `${chunkName}: quoted Heading 1`)
  assert.equal(parseTarget(' STYLEREF  "Heading 1"  \\* MERGEFORMAT '), 'Heading 1', `${chunkName}: quoted Heading 1 with MERGEFORMAT`)
  assert.equal(parseTarget('STYLEREF "标题 1" \\l'), '标题 1', `${chunkName}: quoted Chinese 标题 1 with \\l`)
  assert.equal(parseTarget('STYLEREF "My \\"Quoted\\" Style" \\n'), 'My "Quoted" Style', `${chunkName}: escaped quote in style name`)

  // Unquoted targets & numeric heading shortcuts & non-STYLEREF REF preservation
  assert.equal(parseTarget('STYLEREF Heading1'), 'Heading1', `${chunkName}: unquoted Heading1`)
  assert.equal(parseTarget('STYLEREF 1 \\n \\t'), '1', `${chunkName}: numeric heading level 1`)
  assert.equal(parseTarget('REF _Ref12345 \\h'), '_Ref12345', `${chunkName}: REF bookmark target unchanged`)
  assert.equal(parseTarget('STYLEREF'), '', `${chunkName}: missing target returns empty string`)
  assert.equal(parseTarget(''), '', `${chunkName}: empty instruction returns empty string`)

  // Switches parsing
  assert.deepEqual(
    parseStyleRefSwitches('STYLEREF "Heading 1"'),
    { lastOnPage: false, numberOnly: false, suppressNonDelimiters: false },
    `${chunkName}: no switches`,
  )
  assert.deepEqual(
    parseStyleRefSwitches('STYLEREF "Heading 1" \\l'),
    { lastOnPage: true, numberOnly: false, suppressNonDelimiters: false },
    `${chunkName}: \\l switch`,
  )
  assert.deepEqual(
    parseStyleRefSwitches('STYLEREF "标题 1"\\l'),
    { lastOnPage: true, numberOnly: false, suppressNonDelimiters: false },
    `${chunkName}: adjacent \\l switch after quote`,
  )
  assert.deepEqual(
    parseStyleRefSwitches('STYLEREF "Heading 1" \\n \\t'),
    { lastOnPage: false, numberOnly: true, suppressNonDelimiters: true },
    `${chunkName}: \\n and \\t switches`,
  )
  assert.deepEqual(
    parseStyleRefSwitches('STYLEREF "Heading 1" \\* MERGEFORMAT'),
    { lastOnPage: false, numberOnly: false, suppressNonDelimiters: false },
    `${chunkName}: MERGEFORMAT should not trigger \\l/\\n/\\t`,
  )
}

// 2. Verify both ESM and CJS layout chunks
for (const chunkName of layoutChunks) {
  const source = readFileSync(path.join(chunksDir, chunkName), 'utf8')

  assert.match(
    source,
    /part\.fieldType === "STYLEREF"/,
    `${chunkName}: hasPageContextTokenInShapeText must include STYLEREF`,
  )
  assert.match(
    source,
    /run\.token === "styleRef"/,
    `${chunkName}: layout chunk must recognize run.token === "styleRef"`,
  )
  assert.match(
    source,
    /function paragraphRequiresPerPageLayout\(para\) \{\s*for \(const run of para\.runs\) if \("token" in run && \(run\.token === "styleRef"/,
    `${chunkName}: paragraphRequiresPerPageLayout must force per-page layout for styleRef`,
  )
  assert.match(
    source,
    /else if \(run\.token === "styleRef" && typeof styleRefResolver === "function"\)/,
    `${chunkName}: resolveHeaderFooterTokens must resolve styleRef tokens`,
  )

  const {
    normalizeStyleRefKey,
    hasStyleRefTokensInBlocks,
    buildStyleRefIndexByPage,
    resolveStyleRefValue,
  } = createLayoutHelperHarness(extractLayoutHelpers(source))

  // Built-in heading alias normalization
  assert.equal(normalizeStyleRefKey('Heading 1'), '__heading_1', `${chunkName}: Heading 1 -> __heading_1`)
  assert.equal(normalizeStyleRefKey('Heading1'), '__heading_1', `${chunkName}: Heading1 -> __heading_1`)
  assert.equal(normalizeStyleRefKey('标题 1'), '__heading_1', `${chunkName}: 标题 1 -> __heading_1`)
  assert.equal(normalizeStyleRefKey('標題 2'), '__heading_2', `${chunkName}: 標題 2 -> __heading_2`)
  assert.equal(normalizeStyleRefKey('1'), '__heading_1', `${chunkName}: 1 -> __heading_1`)
  assert.equal(normalizeStyleRefKey('Chapter Title'), 'chaptertitle', `${chunkName}: custom style normalization`)

  // Multi-page document with:
  // Page 1: Cover page (no Heading 1 -> forward lookup should find first Heading 1)
  // Page 2: Chapter 1 (Heading1) + Section 1.1 (Heading2)
  // Page 3: Body only (no Heading 1 -> backward lookup should return Chapter 1)
  // Page 4: Chapter 2 + Chapter 3 on same page (default returns Chapter 2, \l returns Chapter 3)
  // Page 5: Empty Heading 1 + Body (empty heading skipped -> backward lookup returns Chapter 3)
  const blocks = [
    { id: 'b0', kind: 'paragraph', attrs: { styleId: 'Normal' }, runs: [{ text: 'Cover page' }] },
    {
      id: 'b1',
      kind: 'paragraph',
      attrs: {
        styleId: 'Heading1',
        styleName: 'heading 1',
        headingLevel: 1,
        wordLayout: { marker: { markerText: '第1章' } },
      },
      runs: [{ text: '第一章 绪论' }],
    },
    {
      id: 'b2',
      kind: 'paragraph',
      attrs: { styleId: 'Heading2', styleName: 'heading 2', headingLevel: 2 },
      runs: [{ text: '1.1 研究背景' }],
    },
    { id: 'b3', kind: 'paragraph', attrs: { styleId: 'Normal' }, runs: [{ text: 'Page 3 body' }] },
    {
      id: 'b4',
      kind: 'paragraph',
      attrs: {
        styleId: 'Heading1',
        styleName: 'heading 1',
        headingLevel: 1,
        wordLayout: { marker: { markerText: 'Chapter 2.' } },
      },
      runs: [{ text: '第二章 方法' }],
    },
    {
      id: 'b5',
      kind: 'paragraph',
      attrs: { styleId: 'Heading1', styleName: 'heading 1', headingLevel: 1 },
      runs: [{ text: '第三章 实验' }],
    },
    {
      id: 'b6',
      kind: 'paragraph',
      attrs: { styleId: 'Heading1', styleName: 'heading 1', headingLevel: 1 },
      runs: [{ text: '   ' }],
    },
    {
      id: 'b7',
      kind: 'paragraph',
      attrs: { styleId: 'CustomStyleId', styleName: 'Custom Banner' },
      runs: [{ text: 'Appendix A' }],
    },
  ]

  const layout = {
    pages: [
      { number: 1, fragments: [{ blockId: 'b0' }] },
      { number: 2, fragments: [{ blockId: 'b1' }, { blockId: 'b2' }] },
      { number: 3, fragments: [{ blockId: 'b3' }] },
      { number: 4, fragments: [{ blockId: 'b4' }, { blockId: 'b5' }] },
      { number: 5, fragments: [{ blockId: 'b6' }, { blockId: 'b7' }] },
    ],
  }

  const index = buildStyleRefIndexByPage(layout, blocks)

  // Page 1: forward fallback to first Heading 1 in document
  assert.equal(resolveStyleRefValue(index, 1, 'Heading 1', {}), '第一章 绪论', `${chunkName}: page 1 forward fallback`)
  // Page 2: direct match (both English and Chinese style names)
  assert.equal(resolveStyleRefValue(index, 2, 'Heading 1', {}), '第一章 绪论', `${chunkName}: page 2 Heading 1`)
  assert.equal(resolveStyleRefValue(index, 2, '标题 1', {}), '第一章 绪论', `${chunkName}: page 2 Chinese 标题 1`)
  assert.equal(resolveStyleRefValue(index, 2, 'Heading 2', {}), '1.1 研究背景', `${chunkName}: page 2 Heading 2`)
  // Page 3: backward fallback to page 2's last Heading 1
  assert.equal(resolveStyleRefValue(index, 3, 'Heading 1', {}), '第一章 绪论', `${chunkName}: page 3 backward fallback`)
  // Page 4: first match vs \l last match
  assert.equal(resolveStyleRefValue(index, 4, 'Heading 1', { lastOnPage: false }), '第二章 方法', `${chunkName}: page 4 first match`)
  assert.equal(resolveStyleRefValue(index, 4, 'Heading 1', { lastOnPage: true }), '第三章 实验', `${chunkName}: page 4 \\l last match`)
  // Page 5: empty Heading 1 skipped -> backward fallback to page 4's last Heading 1 (Chapter 3)
  assert.equal(resolveStyleRefValue(index, 5, 'Heading 1', {}), '第三章 实验', `${chunkName}: page 5 skips empty heading and falls back`)
  // Custom style matched by styleName
  assert.equal(resolveStyleRefValue(index, 5, 'Custom Banner', {}), 'Appendix A', `${chunkName}: custom style matched by styleName`)
  // Unmatched style returns null (so caller keeps fallback text)
  assert.equal(resolveStyleRefValue(index, 2, 'NonExistentStyle', {}), null, `${chunkName}: unmatched style returns null`)

  // \n and \t switches
  assert.equal(resolveStyleRefValue(index, 2, 'Heading 1', { numberOnly: true }), '第1章', `${chunkName}: \\n returns markerText`)
  assert.equal(resolveStyleRefValue(index, 2, 'Heading 1', { numberOnly: true, suppressNonDelimiters: true }), '1', `${chunkName}: \\n \\t strips non-delimiters`)
  assert.equal(resolveStyleRefValue(index, 4, 'Heading 1', { numberOnly: true, suppressNonDelimiters: true }), '2.', `${chunkName}: \\n \\t keeps numeric + delimiter`)

  // hasStyleRefTokensInBlocks
  assert.equal(
    hasStyleRefTokensInBlocks([{ kind: 'paragraph', runs: [{ text: 'static' }] }]),
    false,
    `${chunkName}: static header has no styleRef tokens`,
  )
  assert.equal(
    hasStyleRefTokensInBlocks([{ kind: 'paragraph', runs: [{ text: '', token: 'styleRef', styleRefTarget: 'Heading 1' }] }]),
    true,
    `${chunkName}: styleRef header detected`,
  )
}

console.log('superdoc STYLEREF parsing and per-page resolution checks passed')
