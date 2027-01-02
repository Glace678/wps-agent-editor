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

const converterChunks = readdirSync(chunksDir)
  .filter((name) => /^SuperConverter-.*\.(?:es\.js|cjs)$/.test(name))
  .sort()
assert.equal(converterChunks.length, 2, `Expected one ESM and one CJS SuperConverter chunk, found ${converterChunks.length}`)

function extractFunctionRange(source, startMarker, endMarker, label) {
  const start = source.indexOf(startMarker)
  assert.ok(start !== -1, `${label}: start marker not found (${startMarker})`)
  const end = source.indexOf(endMarker, start)
  assert.ok(end !== -1, `${label}: end marker not found (${endMarker})`)
  return source.slice(start, end)
}

// 1. Verify SuperConverter ESM & CJS chunks: parseTarget, parseStyleRefSwitches, header/footer preprocessor, crossReferenceNodeToRun
for (const chunkName of converterChunks) {
  const source = readFileSync(path.join(chunksDir, chunkName), 'utf8')

  assert.ok(
    source.includes('case "STYLEREF": return preProcessStylerefInstruction;'),
    `${chunkName}: getHeaderFooterFieldPreprocessor must register STYLEREF`,
  )
  assert.ok(
    source.includes('run$1.token = "styleRef";'),
    `${chunkName}: crossReferenceNodeToRun must emit token: "styleRef" for STYLEREF`,
  )
  assert.ok(
    source.includes('styleName: typeof resolvedStyleDefinition?.name === "string" ? resolvedStyleDefinition.name : void 0,'),
    `${chunkName}: computeParagraphAttrs must propagate styleName`,
  )

  const parserHelpersSrc = extractFunctionRange(
    source,
    'function parseTarget(instruction) {',
    '\nfunction parseDisplay(instruction) {',
    `${chunkName}: parseTarget/parseStyleRefSwitches`,
  )
  const { parseTarget, parseStyleRefSwitches } = new Function(
    `${parserHelpersSrc}\nreturn { parseTarget, parseStyleRefSwitches };`,
  )()

  assert.equal(parseTarget(' STYLEREF "Heading 1" '), 'Heading 1', `${chunkName}: quoted English style name`)
  assert.equal(parseTarget(' STYLEREF "标题 1" \\l '), '标题 1', `${chunkName}: quoted Chinese style name with switch`)
  assert.equal(parseTarget(' STYLEREF Heading1 \\* MERGEFORMAT '), 'Heading1', `${chunkName}: unquoted style name`)
  assert.equal(parseTarget(' STYLEREF 1 '), '1', `${chunkName}: numeric heading level target`)
  assert.equal(parseTarget(' STYLEREF "Chapter Title"\\l '), 'Chapter Title', `${chunkName}: quoted target without space before switch`)
  assert.equal(parseTarget(' STYLEREF "My \\"Special\\" Style" '), 'My "Special" Style', `${chunkName}: escaped quotes in target`)
  assert.equal(parseTarget(' REF _Ref12345 \\h '), '_Ref12345', `${chunkName}: non-STYLEREF REF target preserved`)
  assert.equal(parseTarget(' STYLEREF '), '', `${chunkName}: empty target`)
  assert.equal(parseTarget(' STYLEREF \\l '), '', `${chunkName}: switch-only instruction returns empty target`)

  assert.deepEqual(
    parseStyleRefSwitches(' STYLEREF "Heading 1" '),
    { searchBottomUp: false, numberOnly: false, suppressNonDelimiters: false },
    `${chunkName}: default switches`,
  )
  assert.deepEqual(
    parseStyleRefSwitches(' STYLEREF "Heading 1" \\l '),
    { searchBottomUp: true, numberOnly: false, suppressNonDelimiters: false },
    `${chunkName}: \\l switch`,
  )
  assert.deepEqual(
    parseStyleRefSwitches(' STYLEREF "标题 1" \\n \\t '),
    { searchBottomUp: false, numberOnly: true, suppressNonDelimiters: true },
    `${chunkName}: \\n and \\t switches`,
  )
  assert.deepEqual(
    parseStyleRefSwitches(' STYLEREF "Heading 1"\\l\\n\\t '),
    { searchBottomUp: true, numberOnly: true, suppressNonDelimiters: true },
    `${chunkName}: chained switches without spaces`,
  )
  assert.deepEqual(
    parseStyleRefSwitches(' STYLEREF "Heading 1" \\* MERGEFORMAT '),
    { searchBottomUp: false, numberOnly: false, suppressNonDelimiters: false },
    `${chunkName}: MERGEFORMAT ignored`,
  )
}

// 2. Verify layout engine ESM & CJS chunks: styleRef page indexing, backtracking, switches, and cache/context token detection
for (const chunkName of layoutChunks) {
  const source = readFileSync(path.join(chunksDir, chunkName), 'utf8')

  assert.ok(
    source.includes('part.fieldType === "STYLEREF"'),
    `${chunkName}: hasPageContextTokenInShapeText must recognize STYLEREF`,
  )
  assert.ok(
    source.includes('run.token === "styleRef"'),
    `${chunkName}: hasPageContextTokenInBlock / paragraphHasPageToken must recognize styleRef`,
  )
  assert.ok(
    source.includes('run.token === "styleRef" || run.token === "pageNumber"'),
    `${chunkName}: paragraphRequiresPerPageLayout must disable digit bucketing for styleRef`,
  )

  const styleRefHelpersSrc = extractFunctionRange(
    source,
    'function normalizeStyleRefKey(value) {',
    '\nfunction resolveHeaderFooterTokens(',
    `${chunkName}: styleRef helpers`,
  )
  const {
    buildStyleRefPageIndex,
    resolveStyleRefFromIndex,
  } = new Function(
    `${styleRefHelpersSrc}\nreturn { buildStyleRefPageIndex, resolveStyleRefFromIndex };`,
  )()

  const blocks = [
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
      attrs: {
        styleId: 'Heading1',
        styleName: 'heading 1',
        headingLevel: 1,
        wordLayout: { marker: { markerText: '1.2' } },
      },
      runs: [{ text: '第一章 补充' }],
    },
    {
      id: 'b3',
      kind: 'paragraph',
      attrs: { styleId: 'Normal', styleName: 'Normal' },
      runs: [{ text: '第二页正文内容' }],
    },
    {
      id: 'b4',
      kind: 'paragraph',
      attrs: {
        styleId: 'Heading1',
        styleName: 'heading 1',
        headingLevel: 1,
        wordLayout: { marker: { markerText: '第2章' } },
      },
      runs: [{ text: '第二章 方法' }],
    },
    {
      id: 'b5',
      kind: 'paragraph',
      attrs: {
        styleId: 'CustomCh',
        styleName: 'Chapter Title',
      },
      runs: [{ text: 'Appendix A' }],
    },
  ]
  const blockById = new Map(blocks.map((b) => [b.id, b]))
  const layout = {
    pages: [
      { number: 1, fragments: [{ kind: 'para', blockId: 'b1' }, { kind: 'para', blockId: 'b2' }] },
      { number: 2, fragments: [{ kind: 'para', blockId: 'b3' }] },
      { number: 3, fragments: [{ kind: 'para', blockId: 'b4' }] },
      { number: 4, fragments: [{ kind: 'para', blockId: 'b5' }] },
    ],
  }

  const index = buildStyleRefPageIndex(layout, blockById)

  // Page 1: first vs \l last, Chinese alias, \n and \n \t switches
  assert.equal(resolveStyleRefFromIndex(index, 1, 'Heading 1', {}), '第一章 绪论', `${chunkName}: page 1 default first Heading 1`)
  assert.equal(resolveStyleRefFromIndex(index, 1, 'Heading 1', { searchBottomUp: true }), '第一章 补充', `${chunkName}: page 1 \\l last Heading 1`)
  assert.equal(resolveStyleRefFromIndex(index, 1, '标题 1', {}), '第一章 绪论', `${chunkName}: page 1 Chinese heading alias`)
  assert.equal(resolveStyleRefFromIndex(index, 1, '1', {}), '第一章 绪论', `${chunkName}: page 1 numeric heading level`)
  assert.equal(resolveStyleRefFromIndex(index, 1, 'Heading 1', { numberOnly: true }), '第1章', `${chunkName}: page 1 \\n number only`)
  assert.equal(resolveStyleRefFromIndex(index, 1, 'Heading 1', { numberOnly: true, suppressNonDelimiters: true }), '1', `${chunkName}: page 1 \\n \\t suppress non-delimiters`)

  // Page 2: no Heading 1 on page -> backtracks to last Heading 1 on page 1
  assert.equal(resolveStyleRefFromIndex(index, 2, 'Heading 1', {}), '第一章 补充', `${chunkName}: page 2 backtracks to page 1 last Heading 1`)

  // Page 3: new Heading 1
  assert.equal(resolveStyleRefFromIndex(index, 3, 'Heading 1', {}), '第二章 方法', `${chunkName}: page 3 Heading 1`)

  // Page 4: backtracks Heading 1 to page 3, matches custom style by styleName and styleId
  assert.equal(resolveStyleRefFromIndex(index, 4, 'Heading 1', {}), '第二章 方法', `${chunkName}: page 4 backtracks Heading 1 to page 3`)
  assert.equal(resolveStyleRefFromIndex(index, 4, 'Chapter Title', {}), 'Appendix A', `${chunkName}: page 4 custom styleName`)
  assert.equal(resolveStyleRefFromIndex(index, 4, 'CustomCh', {}), 'Appendix A', `${chunkName}: page 4 custom styleId`)

  // Unmatched style returns undefined (caller preserves fallback resolvedText)
  assert.equal(resolveStyleRefFromIndex(index, 1, 'Heading 2', {}), undefined, `${chunkName}: unmatched style returns undefined`)
}

console.log('superdoc STYLEREF unit tests passed')
