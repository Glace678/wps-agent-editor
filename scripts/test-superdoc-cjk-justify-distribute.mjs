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

function extractBetween(source, startMarker, endMarker, label) {
  const start = source.indexOf(startMarker)
  assert.ok(start !== -1, `${label}: start marker not found (${startMarker})`)
  const end = source.indexOf(endMarker, start)
  assert.ok(end !== -1, `${label}: end marker not found (${endMarker})`)
  return source.slice(start, end)
}

function buildConverterHarness(rawSource) {
  const source = rawSource.replace(/\r\n/g, '\n')
  const justifyBlock = extractBetween(
    source,
    'const SPACE_CHARS = ',
    '\nfunction parseInsetClipPathForScale(',
    'SuperConverter justify helpers',
  )
  const normalizeBlock = extractBetween(
    source,
    'const normalizeAlignment = ',
    '\nconst normalizeParagraphSpacing = ',
    'SuperConverter normalizeAlignment',
  )
  const wrapperBlock = extractBetween(
    source,
    'var resolveWrapperAlignment = ',
    '\nvar resolveInlineAlignmentFromWrapper = ',
    'SuperConverter resolveWrapperAlignment',
  )
  const factory = new Function(
    `${justifyBlock}\n${normalizeBlock}\n${wrapperBlock}\nreturn { SPACE_CHARS, shouldApplyJustify, calculateJustifySpacing, normalizeAlignment, resolveWrapperAlignment };`,
  )
  return factory()
}

function buildLayoutHarness(rawLayoutSource, converterHelpers) {
  const layoutSource = rawLayoutSource.replace(/\r\n/g, '\n')
  const cjkBlock = extractBetween(
    layoutSource,
    'var isCjkCodePoint = ',
    '\nvar isLatinWordChar = ',
    'layout CJK helpers',
  )
  const countBlock = extractBetween(
    layoutSource,
    'var countSpaces$1 = ',
    '\nvar alignNormalTextBesideInlineImage = ',
    'layout countSpaces/countJustifyCodePoints',
  )
  const normalizeRunsBlock = extractBetween(
    layoutSource,
    'var cloneTextRun = ',
    '\nvar isTextRun$6 = ',
    'layout normalizeJustifiedRuns',
  )
  const caretStart = layoutSource.indexOf('var countSpaces = ')
  assert.ok(caretStart !== -1, 'layout caret measurement & hit-testing: start marker not found')
  const lsEndMarker = 'return Math.min(Math.max(precedingChars, 0), maxGaps) * run.letterSpacing;\n};'
  const lsEnd = layoutSource.indexOf(lsEndMarker, caretStart)
  assert.ok(lsEnd !== -1, 'layout caret measurement & hit-testing: computeLetterSpacingWidth end not found')
  const caretBlock = layoutSource.slice(caretStart, lsEnd + lsEndMarker.length)

  // Deterministic mock canvas context: CJK & supplementary plane chars = 16px, ASCII = 8px.
  const mockCtx = {
    font: '',
    measureText(text) {
      let width = 0
      for (const ch of text) {
        const cp = ch.codePointAt(0)
        width += cp > 0x2E7F ? 16 : 8
      }
      return { width }
    },
  }

  const sliceRunsForLine = (block, line) => {
    const out = []
    for (let r = line.fromRun; r <= line.toRun; r += 1) {
      const run = block.runs[r]
      if (!run) continue
      if (run.kind === 'tab' || run.kind === 'lineBreak' || run.kind === 'break') {
        out.push({ ...run })
        continue
      }
      const fullText = run.text ?? ''
      const from = r === line.fromRun ? (line.fromChar ?? 0) : 0
      const to = r === line.toRun ? (line.toChar ?? fullText.length) : fullText.length
      const sliced = fullText.slice(from, to)
      out.push({
        ...run,
        text: sliced,
        pmStart: run.pmStart != null ? run.pmStart + from : void 0,
        pmEnd: run.pmStart != null ? run.pmStart + to : void 0,
      })
    }
    return out
  }

  const require_SuperConverter = {
    SPACE_CHARS: converterHelpers.SPACE_CHARS,
    shouldApplyJustify: converterHelpers.shouldApplyJustify,
    calculateJustifySpacing: converterHelpers.calculateJustifySpacing,
    sliceRunsForLine,
  }

  const factory = new Function(
    'require_SuperConverter',
    'SPACE_CHARS',
    'SPACE_CHARS$1',
    'shouldApplyJustify',
    'calculateJustifySpacing',
    'sliceRunsForLine',
    'getMeasurementContext',
    'getRunCharacterLength',
    'isTabRun$1',
    'TAB_CHAR_LENGTH',
    'applyTextTransform$3',
    'textRunMergeSignature',
    'isVisualOnlyRun',
    `${cjkBlock}\n${countBlock}\n${normalizeRunsBlock}\n${caretBlock}\nreturn { countJustifyCodePoints, getJustifyAdjustment, measureCharacterX, findCharacterAtX };`,
  )

  return factory(
    require_SuperConverter,
    converterHelpers.SPACE_CHARS,
    converterHelpers.SPACE_CHARS,
    converterHelpers.shouldApplyJustify,
    converterHelpers.calculateJustifySpacing,
    sliceRunsForLine,
    () => mockCtx,
    (run) => (run && 'text' in run ? (run.text ?? '').length : 1),
    (run) => run?.kind === 'tab',
    1,
    (text) => text,
    (run) => `${run.fontFamily ?? ''}|${run.fontSize ?? ''}|${run.bold ? 1 : 0}|${run.italic ? 1 : 0}`,
    () => false,
  )
}

function assertClose(actual, expected, eps, msg) {
  assert.ok(
    Math.abs(actual - expected) <= eps,
    `${msg}: expected ${expected} (+/- ${eps}), got ${actual}`,
  )
}

let converterHelpersForLayout = null

for (const chunkName of converterChunks) {
  const source = readFileSync(path.join(chunksDir, chunkName), 'utf8')
  const helpers = buildConverterHarness(source)
  if (!converterHelpersForLayout) converterHelpersForLayout = helpers
  const { normalizeAlignment, shouldApplyJustify, calculateJustifySpacing, resolveWrapperAlignment } = helpers

  // 1. normalizeAlignment preserves distribute & thaiDistribute -> distribute, both -> justify.
  assert.equal(normalizeAlignment('distribute'), 'distribute', `${chunkName}: distribute must stay distribute`)
  assert.equal(normalizeAlignment('thaiDistribute'), 'distribute', `${chunkName}: thaiDistribute must map to distribute`)
  assert.equal(normalizeAlignment('both'), 'justify', `${chunkName}: both must map to justify`)
  assert.equal(normalizeAlignment('justify'), 'justify', `${chunkName}: justify must stay justify`)
  assert.equal(normalizeAlignment('left'), 'left')
  assert.equal(normalizeAlignment('right'), 'right')
  assert.equal(normalizeAlignment('center'), 'center')
  assert.equal(normalizeAlignment('start', false), 'left')
  assert.equal(normalizeAlignment('start', true), 'right')
  assert.equal(normalizeAlignment('end', false), 'right')
  assert.equal(normalizeAlignment('end', true), 'left')

  // Inline shape-group wrapper alignment consistency.
  assert.equal(resolveWrapperAlignment('distribute'), 'center', `${chunkName}: distribute wrapper aligns center`)
  assert.equal(resolveWrapperAlignment('thaiDistribute'), 'center', `${chunkName}: thaiDistribute wrapper aligns center`)
  assert.ok(
    source.includes('resolvedParagraphProperties.justification === "distribute" || paragraphAttrs.alignment === "distribute"'),
    `${chunkName}: attachInlineShapeGroupAlignment must handle distribute consistently`,
  )

  // 2. shouldApplyJustify: distribute applies on last/single lines; justify skips last lines unless lineBreak.
  assert.equal(shouldApplyJustify({
    alignment: 'distribute',
    isLastLineOfParagraph: true,
    paragraphEndsWithLineBreak: false,
  }), true, `${chunkName}: distribute must apply on single/last line`)
  assert.equal(shouldApplyJustify({
    alignment: 'thaiDistribute',
    isLastLineOfParagraph: true,
    paragraphEndsWithLineBreak: false,
  }), true, `${chunkName}: thaiDistribute must apply on single/last line`)
  assert.equal(shouldApplyJustify({
    alignment: 'justify',
    isLastLineOfParagraph: true,
    paragraphEndsWithLineBreak: false,
  }), false, `${chunkName}: justify must skip final line without lineBreak`)
  assert.equal(shouldApplyJustify({
    alignment: 'justify',
    isLastLineOfParagraph: true,
    paragraphEndsWithLineBreak: true,
  }), true, `${chunkName}: justify must apply on final line ending with lineBreak`)
  assert.equal(shouldApplyJustify({
    alignment: 'distribute',
    hasExplicitTabStops: true,
    isLastLineOfParagraph: false,
  }), false, `${chunkName}: distribute must not expand lines with explicit tab stops`)
  assert.equal(shouldApplyJustify({
    alignment: 'justify',
    skipJustifyOverride: true,
    isLastLineOfParagraph: false,
  }), false, `${chunkName}: skipJustifyOverride must suppress justify`)

  // 3. Dual-channel calculateJustifySpacing.
  // Pure CJK justified line (space-less):
  {
    const res = calculateJustifySpacing({
      lineWidth: 480,
      availableWidth: 489.72,
      spaceCount: 0,
      shouldJustify: true,
      alignment: 'justify',
      charCount: 30,
      hasCjk: true,
    })
    assert.equal(res.wordSpacing, 0, `${chunkName}: pure CJK wordSpacing should be 0`)
    assertClose(res.letterSpacing, 9.72 / 29, 1e-6, `${chunkName}: pure CJK letterSpacing`)
  }
  // Mixed CJK-English justified line:
  {
    const res = calculateJustifySpacing({
      lineWidth: 470,
      availableWidth: 485.55,
      spaceCount: 2,
      shouldJustify: true,
      alignment: 'justify',
      charCount: 35,
      hasCjk: true,
    })
    const expectedUnit = 15.55 / (34 + 2)
    assertClose(res.wordSpacing, expectedUnit, 1e-6, `${chunkName}: mixed CJK-English wordSpacing`)
    assertClose(res.letterSpacing, expectedUnit, 1e-6, `${chunkName}: mixed CJK-English letterSpacing`)
    assertClose(34 * res.letterSpacing + 2 * res.wordSpacing, 15.55, 1e-6, `${chunkName}: mixed total slack consumed`)
  }
  // Latin-only justified line (unchanged behavior):
  {
    const res = calculateJustifySpacing({
      lineWidth: 400,
      availableWidth: 420,
      spaceCount: 4,
      shouldJustify: true,
      alignment: 'justify',
      charCount: 25,
      hasCjk: false,
    })
    assert.equal(res.wordSpacing, 5, `${chunkName}: Latin-only wordSpacing`)
    assert.equal(res.letterSpacing, 0, `${chunkName}: Latin-only letterSpacing must remain 0`)

    const compressed = calculateJustifySpacing({
      lineWidth: 422,
      availableWidth: 420,
      spaceCount: 4,
      shouldJustify: true,
      alignment: 'justify',
      charCount: 25,
      hasCjk: false,
    })
    assert.equal(compressed.wordSpacing, -0.5, `${chunkName}: Latin-only negative compression preserved`)
    assert.equal(compressed.letterSpacing, 0)
  }
  // Single-line distribute ("姓名"):
  {
    const res = calculateJustifySpacing({
      lineWidth: 32,
      availableWidth: 400,
      spaceCount: 0,
      shouldJustify: true,
      alignment: 'distribute',
      charCount: 2,
      hasCjk: true,
    })
    assert.equal(res.wordSpacing, 0)
    assert.equal(res.letterSpacing, 368)
  }
  // Single-char distribute: no division by zero.
  {
    const res = calculateJustifySpacing({
      lineWidth: 16,
      availableWidth: 400,
      spaceCount: 0,
      shouldJustify: true,
      alignment: 'distribute',
      charCount: 1,
      hasCjk: true,
    })
    assert.deepEqual(res, { wordSpacing: 0, letterSpacing: 0 })
  }
}

for (const chunkName of layoutChunks) {
  const source = readFileSync(path.join(chunksDir, chunkName), 'utf8')
  const { countJustifyCodePoints, getJustifyAdjustment, measureCharacterX, findCharacterAtX } =
    buildLayoutHarness(source, converterHelpersForLayout)

  // Surrogate-pair code-point counting.
  assert.equal(countJustifyCodePoints('姓名'), 2, `${chunkName}: BMP code point count`)
  assert.equal(countJustifyCodePoints('测𠀀试'), 3, `${chunkName}: surrogate pair counts as 1 code point`)

  // 4. Pure CJK non-last justified line caret & hit-test.
  {
    const block = {
      kind: 'paragraph',
      attrs: { alignment: 'justify' },
      runs: [
        { kind: 'text', text: '这是一段中文测试', pmStart: 1, pmEnd: 9 },
        { kind: 'text', text: '下一行', pmStart: 9, pmEnd: 12 },
      ],
    }
    // 8 CJK chars * 16px = 128px; availableWidth = 156px -> slack = 28px -> 28 / 7 = 4px per gap.
    const line = { fromRun: 0, toRun: 0, fromChar: 0, toChar: 8, width: 128, naturalWidth: 128, maxWidth: 156 }
    const adj = getJustifyAdjustment({ block, line })
    assert.equal(adj.extraPerSpace, 0, `${chunkName}: pure CJK extraPerSpace`)
    assert.equal(adj.extraPerChar, 4, `${chunkName}: pure CJK extraPerChar`)
    assert.equal(adj.totalChars, 8)

    for (let i = 0; i <= 8; i += 1) {
      const expectedX = i * 16 + Math.min(i, 7) * 4
      const measuredX = measureCharacterX(block, line, i, 156)
      assertClose(measuredX, expectedX, 1e-6, `${chunkName}: pure CJK measureCharacterX(${i})`)
      const hit = findCharacterAtX(block, line, expectedX, 1, 156)
      assert.equal(hit.charOffset, i, `${chunkName}: pure CJK findCharacterAtX at exact boundary ${i}`)
      assert.equal(hit.pmPosition, 1 + i)
    }
    // End of line equals availableWidth (156px).
    assert.equal(measureCharacterX(block, line, 8, 156), 156)
  }

  // 5. Mixed CJK-English justified line caret & hit-test.
  {
    const text = '中文 test 文本'
    // 4 CJK (64px) + 6 ASCII (48px) = 112px; 2 spaces, 10 chars (9 char gaps) -> 11 slots.
    // availableWidth = 134px -> slack = 22px -> unit = 2px (wordSpacing=2, letterSpacing=2).
    const block = {
      kind: 'paragraph',
      attrs: { alignment: 'justify' },
      runs: [
        { kind: 'text', text, pmStart: 1, pmEnd: 11 },
        { kind: 'text', text: '末行', pmStart: 11, pmEnd: 13 },
      ],
    }
    const line = { fromRun: 0, toRun: 0, fromChar: 0, toChar: 10, width: 112, naturalWidth: 112, maxWidth: 134 }
    const adj = getJustifyAdjustment({ block, line })
    assertClose(adj.extraPerSpace, 2, 1e-6, `${chunkName}: mixed extraPerSpace`)
    assertClose(adj.extraPerChar, 2, 1e-6, `${chunkName}: mixed extraPerChar`)
    assertClose(measureCharacterX(block, line, 10, 134), 134, 1e-6, `${chunkName}: mixed end of line = availableWidth`)

    for (let i = 0; i <= 10; i += 1) {
      const x = measureCharacterX(block, line, i, 134)
      const hit = findCharacterAtX(block, line, x, 1, 134)
      assert.equal(hit.charOffset, i, `${chunkName}: mixed round-trip hit-test at offset ${i}`)
    }
  }

  // 6. Latin-only justified line (no CJK inter-character expansion).
  {
    const text = 'hello world test'
    // 16 ASCII chars * 8px = 128px, 2 spaces; availableWidth = 148px -> extraPerSpace = 10, extraPerChar = 0.
    const block = {
      kind: 'paragraph',
      attrs: { alignment: 'justify' },
      runs: [
        { kind: 'text', text, pmStart: 1, pmEnd: 17 },
        { kind: 'text', text: 'tail', pmStart: 17, pmEnd: 21 },
      ],
    }
    const line = { fromRun: 0, toRun: 0, fromChar: 0, toChar: 16, width: 128, naturalWidth: 128, maxWidth: 148 }
    const adj = getJustifyAdjustment({ block, line })
    assert.equal(adj.extraPerSpace, 10, `${chunkName}: Latin-only extraPerSpace`)
    assert.equal(adj.extraPerChar, 0, `${chunkName}: Latin-only extraPerChar must be 0`)
    assert.equal(measureCharacterX(block, line, 16, 148), 148)
    assert.equal(findCharacterAtX(block, line, measureCharacterX(block, line, 6, 148), 1, 148).charOffset, 6)
  }

  // 7. Single-line distribute ("姓名") caret & hit-test.
  {
    const block = {
      kind: 'paragraph',
      attrs: { alignment: 'distribute' },
      runs: [{ kind: 'text', text: '姓名', pmStart: 1, pmEnd: 3 }],
    }
    const line = { fromRun: 0, toRun: 0, fromChar: 0, toChar: 2, width: 32, naturalWidth: 32, maxWidth: 400 }
    const adj = getJustifyAdjustment({ block, line })
    assert.equal(adj.extraPerSpace, 0, `${chunkName}: distribute extraPerSpace`)
    assert.equal(adj.extraPerChar, 368, `${chunkName}: distribute extraPerChar`)
    assert.equal(measureCharacterX(block, line, 0, 400), 0)
    assert.equal(measureCharacterX(block, line, 1, 400), 384)
    assert.equal(measureCharacterX(block, line, 2, 400), 400)
    assert.equal(findCharacterAtX(block, line, 4, 1, 400).charOffset, 0)
    assert.equal(findCharacterAtX(block, line, 388, 1, 400).charOffset, 1)
    assert.equal(findCharacterAtX(block, line, 396, 1, 400).charOffset, 2)
  }

  // 8. Multi-run line must not double-count spaceTally or charTally across runs.
  {
    const block = {
      kind: 'paragraph',
      attrs: { alignment: 'distribute' },
      runs: [
        { kind: 'text', text: '部门', pmStart: 1, pmEnd: 3 },
        { kind: 'text', text: '名称', pmStart: 3, pmEnd: 5 },
      ],
    }
    // 4 CJK chars = 64px; availableWidth = 124px -> slack = 60px -> 3 gaps * 20px = 60px.
    const line = { fromRun: 0, toRun: 1, fromChar: 0, toChar: 2, width: 64, naturalWidth: 64, maxWidth: 124 }
    assert.equal(measureCharacterX(block, line, 0, 124), 0)
    assert.equal(measureCharacterX(block, line, 1, 124), 36)
    assert.equal(measureCharacterX(block, line, 2, 124), 72)
    assert.equal(measureCharacterX(block, line, 3, 124), 108)
    assert.equal(measureCharacterX(block, line, 4, 124), 124)
    for (let i = 0; i <= 4; i += 1) {
      const x = measureCharacterX(block, line, i, 124)
      assert.equal(findCharacterAtX(block, line, x, 1, 124).charOffset, i, `${chunkName}: multi-run hit-test ${i}`)
    }
  }

  // 9. Explicit tab stops & multiple positioned segments must NOT expand.
  {
    const block = {
      kind: 'paragraph',
      attrs: { alignment: 'distribute' },
      runs: [{ kind: 'text', text: '姓名', pmStart: 1, pmEnd: 3 }],
    }
    const tabLine = {
      fromRun: 0, toRun: 0, fromChar: 0, toChar: 2, width: 32, naturalWidth: 32, maxWidth: 400,
      hasExplicitTabStops: true,
    }
    assert.deepEqual(getJustifyAdjustment({ block, line: tabLine }), {
      extraPerSpace: 0, extraPerChar: 0, totalSpaces: 0, totalChars: 0,
    })

    const multiSegLine = {
      fromRun: 0, toRun: 0, fromChar: 0, toChar: 2, width: 32, naturalWidth: 32, maxWidth: 400,
      segments: [
        { runIndex: 0, fromChar: 0, toChar: 1, width: 16, x: 0 },
        { runIndex: 0, fromChar: 1, toChar: 2, width: 16, x: 200 },
      ],
    }
    assert.deepEqual(getJustifyAdjustment({ block, line: multiSegLine }), {
      extraPerSpace: 0, extraPerChar: 0, totalSpaces: 0, totalChars: 0,
    })
  }
}

console.log('SuperDoc CJK justify, distribute alignment, and caret hit-testing unit checks passed (ESM + CJS)')
