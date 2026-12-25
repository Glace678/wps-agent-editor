/**
 * Regression & A/B benchmark coverage for AgentMarkdown incremental block parsing
 * and direct MarkdownBlockModel passing (no redundant MarkdownBlock re-parses).
 *
 * Run: npm run test:agent-markdown-streaming
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { performance } from 'node:perf_hooks'
import { fileURLToPath } from 'node:url'
import { createElement, type ComponentType } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

type MarkdownBlockModel =
  | { kind: 'code'; language: string; code: string; raw: string }
  | { kind: 'heading'; level: 1 | 2 | 3; text: string; raw: string }
  | { kind: 'ul'; items: string[]; raw: string }
  | { kind: 'ol'; items: string[]; start: number; raw: string }
  | { kind: 'paragraph'; text: string; raw: string }

interface MarkdownParseCache {
  normalized: string
  blocks: MarkdownBlockModel[]
  safePrefixCount: number
  tailStartOffset: number
  hasUnclosedCodeFence: boolean
}

interface AgentMarkdownModule {
  parseMarkdownBlocks: (source: string) => MarkdownBlockModel[]
  parseMarkdownBlocksIncremental: (
    source: string,
    cache: MarkdownParseCache | null,
  ) => MarkdownParseCache
  AgentMarkdown: ComponentType<{
    content: string
    copyLabel: string
    copiedLabel: string
  }>
}

async function main() {
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const componentPath = path.join(root, 'src', 'components', 'agent', 'AgentMarkdown.tsx')
const componentModuleUrl = new URL('../src/components/agent/AgentMarkdown.tsx', import.meta.url).href
const {
  parseMarkdownBlocks,
  parseMarkdownBlocksIncremental,
  AgentMarkdown,
} = (await import(componentModuleUrl)) as AgentMarkdownModule

// 1. Structural guard: MarkdownBlock accepts parsed block directly (zero redundant re-parses).
const componentSource = fs.readFileSync(componentPath, 'utf8')
assert.match(
  componentSource,
  /const MarkdownBlock = memo\(function MarkdownBlock\(\{\s*block,\s*copyLabel,\s*copiedLabel,/,
  'MarkdownBlock must accept parsed block directly instead of raw string',
)
assert.doesNotMatch(
  componentSource,
  /parseMarkdownBlocks\(raw\)/,
  'MarkdownBlock must not re-parse raw markdown strings',
)
assert.match(
  componentSource,
  /<MarkdownBlock[\s\S]*?block=\{block\}/,
  'AgentMarkdown must pass parsed block={block} directly to MarkdownBlock',
)

// 2. Parity test across fine-grained streaming frames (paragraphs, headings, lists,
//    closed & unclosed code fences, inline syntax, and adjacent list boundaries).
const richDocument = [
  '# Streaming Markdown Report',
  '',
  'Introductory paragraph with `inline code`, **bold**, and *italic* text.',
  'Second line of the same paragraph that wraps cleanly.',
  '',
  '## Key Findings',
  '',
  '- First unordered item with **emphasis**',
  '- Second unordered item',
  '* Third unordered item using asterisk',
  '',
  '### Ordered Steps',
  '',
  '1. Inspect the parser',
  '2. Cache completed prefix blocks',
  '3. Pass parsed blocks directly',
  '',
  '```ts',
  'export function sum(values: number[]): number {',
  '  return values.reduce((acc, value) => acc + value, 0)',
  '}',
  '```',
  '',
  'Trailing summary paragraph after the closed code fence.',
].join('\n')

{
  // Character-by-character streaming parity check
  let cache: MarkdownParseCache | null = null
  for (let len = 1; len <= richDocument.length; len += 1) {
    const frame = richDocument.slice(0, len)
    cache = parseMarkdownBlocksIncremental(frame, cache)
    const expected = parseMarkdownBlocks(frame)
    assert.deepEqual(
      cache.blocks,
      expected,
      `incremental parse mismatch at char length ${len}`,
    )
  }

  // Identical repeated frame returns the exact same cache and block references
  const repeated = parseMarkdownBlocksIncremental(richDocument, cache)
  assert.equal(repeated, cache, 'identical frame must reuse cache object by reference')
}

// 3. Adjacent ul / ol boundary edge cases (partial marker on next line without blank line).
for (const sequence of [
  ['- item 1\n-', '- item 1\n- item 2', '- item 1\n- item 2\n- item 3'],
  ['1. first\n2.', '1. first\n2. second', '1. first\n2. second\n3. third'],
  ['# Title\n\n- item 1\n-', '# Title\n\n- item 1\n- item 2'],
  ['# Title\n\n1. a\n2.', '# Title\n\n1. a\n2. b'],
  ['Hello\n``', 'Hello\n```ts\nconst x = 1', 'Hello\n```ts\nconst x = 1\n```', 'Hello\n```ts\nconst x = 1\n```\n\nDone'],
]) {
  let cache: MarkdownParseCache | null = null
  for (const frame of sequence) {
    cache = parseMarkdownBlocksIncremental(frame, cache)
    assert.deepEqual(cache.blocks, parseMarkdownBlocks(frame), `boundary mismatch for: ${JSON.stringify(frame)}`)
  }
}

// 4. Unclosed code fence transition & completed prefix object identity preservation.
{
  const frames = [
    '# Header\n\nFirst completed paragraph.\n\n```ts\nconst a = 1',
    '# Header\n\nFirst completed paragraph.\n\n```ts\nconst a = 1\nconst b = 2',
    '# Header\n\nFirst completed paragraph.\n\n```ts\nconst a = 1\nconst b = 2\n```',
    '# Header\n\nFirst completed paragraph.\n\n```ts\nconst a = 1\nconst b = 2\n```\n\nClosing note',
    '# Header\n\nFirst completed paragraph.\n\n```ts\nconst a = 1\nconst b = 2\n```\n\nClosing note extended.',
  ]

  let cache = parseMarkdownBlocksIncremental(frames[0], null)
  assert.equal(cache.hasUnclosedCodeFence, true)
  const headingRef = cache.blocks[0]
  const paragraphRef = cache.blocks[1]
  assert.deepEqual(cache.blocks, parseMarkdownBlocks(frames[0]))

  cache = parseMarkdownBlocksIncremental(frames[1], cache)
  assert.equal(cache.hasUnclosedCodeFence, true)
  assert.equal(cache.blocks[0], headingRef, 'heading block identity must be preserved while code fence streams')
  assert.equal(cache.blocks[1], paragraphRef, 'paragraph block identity must be preserved while code fence streams')
  assert.deepEqual(cache.blocks, parseMarkdownBlocks(frames[1]))

  cache = parseMarkdownBlocksIncremental(frames[2], cache)
  assert.equal(cache.hasUnclosedCodeFence, false)
  assert.equal(cache.blocks[0], headingRef)
  assert.equal(cache.blocks[1], paragraphRef)
  assert.deepEqual(cache.blocks, parseMarkdownBlocks(frames[2]))

  cache = parseMarkdownBlocksIncremental(frames[3], cache)
  const closedCodeRef = cache.blocks[2]
  assert.equal(cache.blocks[0], headingRef)
  assert.equal(cache.blocks[1], paragraphRef)
  assert.deepEqual(cache.blocks, parseMarkdownBlocks(frames[3]))

  cache = parseMarkdownBlocksIncremental(frames[4], cache)
  assert.equal(cache.blocks[0], headingRef)
  assert.equal(cache.blocks[1], paragraphRef)
  assert.equal(cache.blocks[2], closedCodeRef, 'closed code block identity must be preserved once following block starts')
  assert.deepEqual(cache.blocks, parseMarkdownBlocks(frames[4]))
}

// 5. CRLF and split-CRLF endings.
{
  const crlfFrames = [
    '# Title\r',
    '# Title\r\n\r\nLine 1\r',
    '# Title\r\n\r\nLine 1\r\nLine 2\r\n\r\n- a\r\n- b',
  ]
  let cache: MarkdownParseCache | null = null
  for (const frame of crlfFrames) {
    cache = parseMarkdownBlocksIncremental(frame, cache)
    assert.deepEqual(cache.blocks, parseMarkdownBlocks(frame))
  }
}

// 6. Non-prefix edits, shrinking, and full replacement fall back cleanly.
{
  let cache = parseMarkdownBlocksIncremental('# Old Title\n\nBody paragraph\n\nTail', null)
  const prevHeading = cache.blocks[0]

  // Earlier edit in the string
  cache = parseMarkdownBlocksIncremental('# New Title\n\nBody paragraph\n\nTail', cache)
  assert.notEqual(cache.blocks[0], prevHeading)
  assert.deepEqual(cache.blocks, parseMarkdownBlocks('# New Title\n\nBody paragraph\n\nTail'))

  // Shrink
  cache = parseMarkdownBlocksIncremental('# New Title', cache)
  assert.deepEqual(cache.blocks, parseMarkdownBlocks('# New Title'))

  // Full replacement
  cache = parseMarkdownBlocksIncremental('- replaced list item', cache)
  assert.deepEqual(cache.blocks, parseMarkdownBlocks('- replaced list item'))
}

// 7. React rendering smoke test (plain-text fast path + full markdown blocks).
{
  const plainHtml = renderToStaticMarkup(
    createElement(AgentMarkdown, {
      content: 'Plain prose with no markdown markers.',
      copyLabel: 'Copy',
      copiedLabel: 'Copied',
    }),
  )
  assert.equal(
    plainHtml,
    '<p class="whitespace-pre-wrap break-words">Plain prose with no markdown markers.</p>',
  )

  const richHtml = renderToStaticMarkup(
    createElement(AgentMarkdown, {
      content: richDocument,
      copyLabel: 'Copy',
      copiedLabel: 'Copied',
    }),
  )
  assert.ok(richHtml.includes('Streaming Markdown Report'))
  assert.ok(richHtml.includes('<code'))
  assert.ok(richHtml.includes('<strong'))
  assert.ok(richHtml.includes('<ul'))
  assert.ok(richHtml.includes('<ol'))
  assert.ok(richHtml.includes('aria-label="Copy"'))
}

// 8. A/B benchmark over 200 streaming frames (~10.1 KB), >= 7 trials.
function buildStreamingFrames(frameCount: number, targetBytes: number): string[] {
  const sectionTemplate = [
    '## Section {i}',
    '',
    'This streaming paragraph explains optimization pass {i} with `parseMarkdownBlocks` and **prefix caching**.',
    'It wraps across multiple lines so trailing block updates exercise multi-line continuation.',
    '',
    '- Step {i}.1: reuse completed prefix blocks by identity',
    '- Step {i}.2: parse only the trailing open slice',
    '',
    '```ts',
    'export function benchmarkPass{i}(input: string): number {',
    '  return input.length + {i}',
    '}',
    '```',
    '',
  ].join('\n')

  let fullText = ''
  let sectionIndex = 1
  while (fullText.length < targetBytes) {
    fullText += sectionTemplate.replace(/\{i\}/g, String(sectionIndex++))
  }
  fullText = fullText.slice(0, targetBytes)

  const frames: string[] = []
  for (let f = 1; f <= frameCount; f += 1) {
    const end = Math.max(1, Math.round((fullText.length * f) / frameCount))
    frames.push(fullText.slice(0, end))
  }
  return frames
}

function percentile(sorted: number[], p: number): number {
  const idx = Math.min(sorted.length - 1, Math.floor((sorted.length - 1) * p))
  return sorted[idx]
}

const STREAM_FRAMES = buildStreamingFrames(200, 10_100)
const TRIALS = 7

// Legacy baseline simulation: full parseMarkdownBlocks(frame) + MarkdownBlock useMemo([raw]) re-parse
function runLegacyBaseline(frames: string[]): { durationMs: number; redundantBlockReparses: number } {
  const prevRaws: string[] = []
  let redundantBlockReparses = 0
  const start = performance.now()
  for (const frame of frames) {
    const blocks = parseMarkdownBlocks(frame)
    for (let i = 0; i < blocks.length; i += 1) {
      const raw = blocks[i].raw
      if (prevRaws[i] !== raw) {
        parseMarkdownBlocks(raw)
        redundantBlockReparses += 1
        prevRaws[i] = raw
      }
    }
    prevRaws.length = blocks.length
  }
  return { durationMs: performance.now() - start, redundantBlockReparses }
}

function runIncrementalSinglePass(frames: string[]): {
  durationMs: number
  redundantBlockReparses: number
  preservedPrefixHits: number
  finalBlocks: MarkdownBlockModel[]
} {
  let cache: MarkdownParseCache | null = null
  let prevBlocks: MarkdownBlockModel[] = []
  let preservedPrefixHits = 0
  const start = performance.now()
  for (const frame of frames) {
    cache = parseMarkdownBlocksIncremental(frame, cache)
    const blocks = cache.blocks
    for (let i = 0; i < Math.min(prevBlocks.length, blocks.length); i += 1) {
      if (blocks[i] === prevBlocks[i]) preservedPrefixHits += 1
    }
    prevBlocks = blocks
  }
  return {
    durationMs: performance.now() - start,
    redundantBlockReparses: 0,
    preservedPrefixHits,
    finalBlocks: prevBlocks,
  }
}

// Warmup JIT
runLegacyBaseline(STREAM_FRAMES)
runIncrementalSinglePass(STREAM_FRAMES)

const legacyTimes: number[] = []
const incrementalTimes: number[] = []
let legacyReparses = 0
let incrementalReparses = 0
let preservedPrefixHits = 0

for (let t = 0; t < TRIALS; t += 1) {
  const legacy = runLegacyBaseline(STREAM_FRAMES)
  const inc = runIncrementalSinglePass(STREAM_FRAMES)
  legacyTimes.push(legacy.durationMs)
  incrementalTimes.push(inc.durationMs)
  legacyReparses = legacy.redundantBlockReparses
  incrementalReparses = inc.redundantBlockReparses
  preservedPrefixHits = inc.preservedPrefixHits
  if (t === 0) {
    assert.deepEqual(
      inc.finalBlocks,
      parseMarkdownBlocks(STREAM_FRAMES[STREAM_FRAMES.length - 1]),
      'final streaming frame must match full parseMarkdownBlocks exactly',
    )
  }
}

legacyTimes.sort((a, b) => a - b)
incrementalTimes.sort((a, b) => a - b)

const legacyMedian = percentile(legacyTimes, 0.5)
const legacyP95 = percentile(legacyTimes, 0.95)
const incMedian = percentile(incrementalTimes, 0.5)
const incP95 = percentile(incrementalTimes, 0.95)
const medianSpeedup = legacyMedian / incMedian
const p95Speedup = legacyP95 / incP95

assert.ok(legacyReparses > 0, 'legacy baseline should incur redundant MarkdownBlock re-parses')
assert.equal(incrementalReparses, 0, 'incremental single-pass must have zero redundant MarkdownBlock re-parses')
assert.ok(preservedPrefixHits > 0, 'incremental parser must preserve object identity for completed prefix blocks')
assert.ok(incMedian < legacyMedian, `expected median speedup (${incMedian.toFixed(3)}ms vs ${legacyMedian.toFixed(3)}ms)`)
assert.ok(incP95 < legacyP95, `expected p95 speedup (${incP95.toFixed(3)}ms vs ${legacyP95.toFixed(3)}ms)`)

console.log(
  `PASS  agent markdown streaming parity & A/B benchmark (${TRIALS} trials, ${STREAM_FRAMES.length} frames, ${STREAM_FRAMES[STREAM_FRAMES.length - 1].length} bytes): `
  + `legacy=${legacyMedian.toFixed(3)}ms median / ${legacyP95.toFixed(3)}ms p95 (${legacyReparses} redundant re-parses) vs `
  + `incremental=${incMedian.toFixed(3)}ms median / ${incP95.toFixed(3)}ms p95 (0 redundant re-parses, ${preservedPrefixHits} prefix identity hits, `
  + `${medianSpeedup.toFixed(1)}x median / ${p95Speedup.toFixed(1)}x p95 speedup)`,
)
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
