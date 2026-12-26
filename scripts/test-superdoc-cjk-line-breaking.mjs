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

function hasLoneSurrogate(text) {
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i)
    if (code >= 0xD800 && code <= 0xDBFF) {
      const next = i + 1 < text.length ? text.charCodeAt(i + 1) : 0
      if (next < 0xDC00 || next > 0xDFFF) return true
      i += 1
    } else if (code >= 0xDC00 && code <= 0xDFFF) {
      return true
    }
  }
  return false
}

function extractCjkBreakHelpers(source) {
  const start = source.indexOf('var isCjkCodePoint = ')
  assert.ok(start !== -1, 'isCjkCodePoint helper not found in layout chunk')
  const end = source.indexOf('\nvar appendSegment = ', start)
  assert.ok(end !== -1, 'breakWordIntoChunks end marker not found in layout chunk')
  return source.slice(start, end)
}

function createHarness(helperSource) {
  // Deterministic mock width: CJK & supplementary plane chars = 16px, ASCII/Latin = 8px.
  const measureRunWidth = (text) => {
    let width = 0
    for (const ch of text) {
      const cp = ch.codePointAt(0)
      width += cp > 0x2E7F ? 16 : 8
    }
    return width
  }
  const factory = new Function(
    'measureRunWidth',
    `${helperSource}\nreturn { isCjkCodePoint, hasCjkChar, isLatinWordChar, KINSOKU_NO_START, KINSOKU_NO_END, buildCodePointOffsets, breakWordIntoChunks };`,
  )
  return factory(measureRunWidth)
}

for (const chunkName of converterChunks) {
  const source = readFileSync(path.join(chunksDir, chunkName), 'utf8')
  assert.ok(
    source.includes('kinsoku: resolvedParagraphProperties.kinsoku,'),
    `${chunkName}: SuperConverter must propagate resolvedParagraphProperties.kinsoku onto paragraphAttrs`,
  )
}

for (const chunkName of layoutChunks) {
  const source = readFileSync(path.join(chunksDir, chunkName), 'utf8')
  const helperSource = extractCjkBreakHelpers(source)
  const {
    hasCjkChar,
    buildCodePointOffsets,
    breakWordIntoChunks,
    KINSOKU_NO_START,
    KINSOKU_NO_END,
  } = createHarness(helperSource)

  // 1. Source guards for measureParagraphBlock integration & preservation of existing behavior.
  assert.ok(
    source.includes('const isKinsokuEnabled = block.attrs?.kinsoku !== false;')
      && source.includes('const tokenHasCjk = hasCjkChar(word$1);')
      && source.includes('if (tokenHasCjk && word$1.length > 1) {'),
    `${chunkName}: measureParagraphBlock must enable CJK remaining-width breaking`,
  )
  assert.ok(
    source.includes('let shouldBreak = !inActiveTabGroup && currentLine.width + boundarySpacing + wordOnlyWidth > availableWidth && currentLine.width > 0 && !isTocEntry;'),
    `${chunkName}: measureParagraphBlock must preserve inActiveTabGroup and isTocEntry guards`,
  )
  assert.ok(
    source.includes('if (shouldBreak && justifyAlignment) {')
      && source.includes('if (overflow / candidateSpaces <= baseSpaceWidth * .25) {'),
    `${chunkName}: measureParagraphBlock must preserve justified space compression`,
  )

  // 2. CJK detection across BMP, Hiragana/Katakana, Hangul, Fullwidth, and Extension B.
  assert.equal(hasCjkChar('hello'), false)
  assert.equal(hasCjkChar('中文'), true)
  assert.equal(hasCjkChar('日本語'), true)
  assert.equal(hasCjkChar('한국어'), true)
  assert.equal(hasCjkChar('hello世界'), true)
  assert.equal(hasCjkChar('𠀀'), true, 'CJK Extension B surrogate pair must be detected as CJK')

  // 3. Code-point offsets never split surrogate pairs (emoji + CJK Extension B).
  {
    const text = '测😀𠀀🚀试'
    const offsets = buildCodePointOffsets(text)
    assert.deepEqual(offsets, [0, 1, 3, 5, 7, 8], `${chunkName}: unexpected code-point offsets`)

    for (const width of [0, 8, 16, 24, 32, 48, 64]) {
      const chunks = breakWordIntoChunks(text, width, '16px sans-serif', null, {}, 0, false, { kinsoku: true })
      assert.equal(chunks.map((c) => c.text).join(''), text, `${chunkName}: chunks must reconstruct exact input at width=${width}`)
      for (const chunk of chunks) {
        assert.equal(hasLoneSurrogate(chunk.text), false, `${chunkName}: lone surrogate produced at width=${width}: ${JSON.stringify(chunk.text)}`)
      }
    }
  }

  // 4. Kinsoku line-start prohibition (closing punctuation such as 。, ，, ）, ”).
  {
    const text = '一二三四。五六'
    // 4 chars fit in 64px ("一二三四" | "。五六"), kinsoku pulls back 1 -> "一二三" | "四。五六".
    const chunks = breakWordIntoChunks(text, 64, '16px sans-serif', null, {}, 0, false, { kinsoku: true })
    assert.deepEqual(
      chunks.map((c) => c.text),
      ['一二三', '四。五六'],
      `${chunkName}: kinsoku must prevent line-start period`,
    )
    assert.equal(KINSOKU_NO_START.has(chunks[1].text[0]), false)
  }

  // 5. Consecutive closing punctuation (e.g. 。”) stays together with preceding character.
  {
    const text = '一二三四。”五六'
    // 5 chars fit in 80px ("一二三四。" | "”五六"), kinsoku pulls back past ” and 。 -> "一二三" | "四。”五六".
    const chunks = breakWordIntoChunks(text, 80, '16px sans-serif', null, {}, 0, false, { kinsoku: true })
    assert.deepEqual(
      chunks.map((c) => c.text),
      ['一二三', '四。”五六'],
      `${chunkName}: consecutive closing punctuation 。” must not split or start a line`,
    )
  }

  // 6. Kinsoku line-end prohibition (opening brackets such as （, “, 《).
  {
    const text = '一二三（四五六）'
    // 4 chars fit in 64px ("一二三（" | "四五六）"), kinsoku pulls back 1 -> "一二三" | "（四五六" | "）" -> Wait: 64px fits 4 chars so "（四五六" is 64px and "）" would start next line -> pulls back to "（四五" | "六）".
    const chunks = breakWordIntoChunks(text, 64, '16px sans-serif', null, {}, 0, false, { kinsoku: true })
    assert.deepEqual(
      chunks.map((c) => c.text),
      ['一二三', '（四五', '六）'],
      `${chunkName}: kinsoku must prevent line-end opening bracket and line-start closing bracket`,
    )
    assert.equal(KINSOKU_NO_END.has(chunks[0].text.at(-1)), false)
  }

  // 7. w:kinsoku disabled (kinsoku: false) allows raw fit without pullback.
  {
    const text = '一二三四。五六'
    const chunks = breakWordIntoChunks(text, 64, '16px sans-serif', null, {}, 0, false, { kinsoku: false })
    assert.deepEqual(
      chunks.map((c) => c.text),
      ['一二三四', '。五六'],
      `${chunkName}: kinsoku=false must disable punctuation pullback`,
    )
  }

  // 8. Narrow column guard: prevents infinite loop when pullback would empty the prefix.
  {
    const text = '（。”'
    const chunks = breakWordIntoChunks(text, 16, '16px sans-serif', null, {}, 0, false, { kinsoku: true })
    assert.equal(chunks.map((c) => c.text).join(''), text, `${chunkName}: narrow column must terminate and preserve all characters`)
    assert.ok(chunks.every((c) => c.text.length > 0), `${chunkName}: narrow column must never emit empty chunks`)

    // When allowEmptyFirst=true (remaining space on non-empty line), returns [] instead of overflowing.
    const emptyOnTightRemaining = breakWordIntoChunks('一。二', 16, '16px sans-serif', null, {}, 0, true, {
      kinsoku: true,
      allowEmptyFirst: true,
    })
    assert.deepEqual(emptyOnTightRemaining, [], `${chunkName}: allowEmptyFirst must return [] when kinsoku pullback empties prefix`)
  }

  // 9. Mixed Latin-plus-CJK tokens never split ASCII words mid-word unless word exceeds full line width.
  {
    const text = '中文hello世界'
    // "中文"=32px, "hello"=40px, "世界"=32px. At 56px: "中文hel" fits (56px) but must pull back to "中文" | "hello世界".
    const first = breakWordIntoChunks(text, 56, '16px sans-serif', null, {}, 0, true, {
      kinsoku: true,
      allowEmptyFirst: true,
      preserveLatinWords: true,
    })
    assert.deepEqual(
      first.map((c) => c.text),
      ['中文'],
      `${chunkName}: mixed token must break before ASCII word instead of splitting 'hello' mid-word`,
    )

    // When remaining width cannot fit leading Latin word 'hello' (40px > 24px), allowEmptyFirst returns [].
    const latinLead = breakWordIntoChunks('hello世界', 24, '16px sans-serif', null, {}, 0, true, {
      kinsoku: true,
      allowEmptyFirst: true,
      preserveLatinWords: true,
    })
    assert.deepEqual(latinLead, [], `${chunkName}: leading ASCII word that does not fit remaining width must wrap whole`)

    // On a fresh line (allowEmptyFirst=false), an ASCII word exceeding full line width still breaks to avoid overflow.
    const overlongLatin = breakWordIntoChunks('supercalifragilistic中文', 48, '16px sans-serif', null, {}, 0, false, {
      kinsoku: true,
      allowEmptyFirst: false,
      preserveLatinWords: true,
    })
    assert.equal(overlongLatin.map((c) => c.text).join(''), 'supercalifragilistic中文')
    assert.ok(overlongLatin[0].text.length === 6, `${chunkName}: overlong ASCII word exceeding full line width must still break`)
  }

  // 10. nextMaxWidth supports first-line-indent line 0 narrower than subsequent lines.
  {
    const text = '一二三四五六七八九十'
    const chunks = breakWordIntoChunks(text, 48, '16px sans-serif', null, {}, 0, false, {
      kinsoku: true,
      nextMaxWidth: 80,
    })
    assert.deepEqual(
      chunks.map((c) => c.text),
      ['一二三', '四五六七八', '九十'],
      `${chunkName}: nextMaxWidth must apply to subsequent lines`,
    )
  }
}

console.log('SuperDoc CJK line breaking, kinsoku, and code-point slicing checks passed')
