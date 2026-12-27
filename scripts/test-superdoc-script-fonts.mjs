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

function extractSlice(source, startMarker, endMarker, label) {
  const start = source.indexOf(startMarker)
  assert.ok(start !== -1, `${label}: start marker not found (${startMarker})`)
  const end = source.indexOf(endMarker, start)
  assert.ok(end !== -1, `${label}: end marker not found (${endMarker})`)
  return source.slice(start, end)
}

function buildHarness(source, chunkName) {
  const regexBlock = extractSlice(
    source,
    'const EAST_ASIAN_CHARACTER_REGEX =',
    '\nconst cloneMark =',
    `${chunkName}: regex/resolveFontFamily$1`,
  )
  const resolverBlock = extractSlice(
    source,
    'const GENERIC_CSS_FONT_FAMILIES =',
    '\nfunction resolveEffectiveBandSizes(',
    `${chunkName}: font resolvers`,
  )
  const encodeMarksBlock = extractSlice(
    source,
    'function encodeMarksFromRPr(',
    '\nfunction encodeCSSFromPPr(',
    `${chunkName}: encodeMarksFromRPr`,
  )
  const encodeCssBlock = extractSlice(
    source,
    'function encodeCSSFromRPr(',
    '\nfunction decodeRPrFromMarks(',
    `${chunkName}: encodeCSSFromRPr`,
  )
  const decodeAndGetBlock = extractSlice(
    source,
    'function decodeRPrFromMarks(',
    '\nfunction getHighLightValue$1(',
    `${chunkName}: decodeRPrFromMarks + getFontFamilyValue$1`,
  )

  const normalized = [
    regexBlock,
    resolverBlock,
    encodeMarksBlock,
    encodeCssBlock,
    decodeAndGetBlock,
  ]
    .join('\n')
    .replaceAll('require_constants$1.', '')

  const factory = new Function(
    'SuperConverter',
    'getToCssFontFamily',
    'halfPointToPoints',
    'twipsToPt',
    'ptToTwips',
    'getHighLightValue$1',
    'normalizeBaselineShift',
    'normalizeToggleValue',
    'addTextDecorationEntries',
    'parseCssDeclarations',
    'getUnderlineCssString',
    'SUBSCRIPT_SUPERSCRIPT_SCALE',
    `${normalized}
    return {
      EAST_ASIAN_CHARACTER_REGEX,
      containsEastAsianCharacters,
      containsComplexScriptCharacters,
      resolveFontFamily$1,
      resolveThemeFontFamily,
      resolveDocxFontSlots,
      buildOrderedCssFontFamilyStack,
      resolveDocxFontFamilyStack,
      resolveDocxFontFamily,
      encodeMarksFromRPr,
      encodeCSSFromRPr,
      decodeRPrFromMarks,
      getFontFamilyValue$1,
    };`,
  )

  const fontFallbacks = {
    'times new roman': 'serif',
    simsun: 'serif',
    fangsong: 'serif',
    arial: 'sans-serif',
    calibri: 'sans-serif',
    tahoma: 'sans-serif',
    david: 'serif',
    '等线': 'sans-serif',
    'yu mincho': 'serif',
    '맑은 고딕': 'sans-serif',
    '新細明體': 'serif',
  }
  const toCssFontFamily = (fontName) => {
    if (!fontName || fontName.includes(',')) return fontName
    const fallback = fontFallbacks[fontName.trim().toLowerCase()] || 'sans-serif'
    return `${fontName}, ${fallback}`
  }

  return factory(
    { toCssFontFamily },
    () => toCssFontFamily,
    (v) => v / 2,
    (v) => v / 20,
    (v) => v * 20,
    () => null,
    () => undefined,
    (v) => Boolean(v),
    () => {},
    () => ({}),
    () => '',
    0.65,
  )
}

function makeThemeDocx({
  majorLatin = 'Calibri Light',
  majorEa = '',
  majorCs = '',
  minorLatin = 'Calibri',
  minorEa = '',
  minorCs = '',
  minorScripts = {
    Hans: '等线',
    Hant: '新細明體',
    Jpan: 'Yu Mincho',
    Hang: '맑은 고딕',
    Arab: 'Tahoma',
    Hebr: 'David',
  },
  themeFontLang = null,
} = {}) {
  const scriptNodes = Object.entries(minorScripts).map(([script, typeface]) => ({
    name: 'a:font',
    attributes: { script, typeface },
  }))
  const docx = {
    'word/theme/theme1.xml': {
      elements: [
        {
          name: 'a:theme',
          elements: [
            {
              name: 'a:themeElements',
              elements: [
                {
                  name: 'a:fontScheme',
                  elements: [
                    {
                      name: 'a:majorFont',
                      elements: [
                        { name: 'a:latin', attributes: { typeface: majorLatin } },
                        { name: 'a:ea', attributes: { typeface: majorEa } },
                        { name: 'a:cs', attributes: { typeface: majorCs } },
                        { name: 'a:font', attributes: { script: 'Hans', typeface: 'FangSong' } },
                        { name: 'a:font', attributes: { script: 'Arab', typeface: 'Arial' } },
                      ],
                    },
                    {
                      name: 'a:minorFont',
                      elements: [
                        { name: 'a:latin', attributes: { typeface: minorLatin } },
                        { name: 'a:ea', attributes: { typeface: minorEa } },
                        { name: 'a:cs', attributes: { typeface: minorCs } },
                        ...scriptNodes,
                      ],
                    },
                  ],
                },
              ],
            },
          ],
        },
      ],
    },
  }
  if (themeFontLang) {
    docx['word/settings.xml'] = {
      elements: [
        {
          name: 'w:settings',
          elements: [{ name: 'w:themeFontLang', attributes: themeFontLang }],
        },
      ],
    }
  }
  return docx
}

for (const chunkName of converterChunks) {
  const source = readFileSync(path.join(chunksDir, chunkName), 'utf8')
  const api = buildHarness(source, chunkName)

  // 1. EAST_ASIAN_CHARACTER_REGEX includes CJK punctuation U+3000-U+303F
  for (const ch of ['\u3000', '、', '。', '《', '》', '「', '」', '【', '】']) {
    assert.equal(
      api.containsEastAsianCharacters(ch),
      true,
      `${chunkName}: expected U+${ch.codePointAt(0).toString(16).toUpperCase()} to match EAST_ASIAN_CHARACTER_REGEX`,
    )
  }
  assert.equal(api.containsEastAsianCharacters('Hello, world!'), false)

  // 2. resolveFontFamily$1 preserves eastAsiaFontFamily and csFontFamily and does not overwrite fontFamily on mixed runs
  {
    const mixedAttrs = {
      fontFamily: 'Times New Roman, serif',
      eastAsiaFontFamily: 'SimSun, serif',
      csFontFamily: 'Arial, sans-serif',
    }
    const resolved = api.resolveFontFamily$1(mixedAttrs, 'Hello 中文，测试。')
    assert.equal(resolved.fontFamily, 'Times New Roman, serif', `${chunkName}: mixed run must keep Latin fontFamily`)
    assert.equal(resolved.eastAsiaFontFamily, 'SimSun, serif', `${chunkName}: must preserve eastAsiaFontFamily`)
    assert.equal(resolved.csFontFamily, 'Arial, sans-serif', `${chunkName}: must preserve csFontFamily`)

    // Pure CJK punctuation without Latin fontFamily falls back to eastAsiaFontFamily while keeping attrs
    const cjkOnly = api.resolveFontFamily$1({ eastAsiaFontFamily: 'SimSun, serif', csFontFamily: 'Arial, sans-serif' }, '。')
    assert.equal(cjkOnly.fontFamily, 'SimSun, serif')
    assert.equal(cjkOnly.eastAsiaFontFamily, 'SimSun, serif')
    assert.equal(cjkOnly.csFontFamily, 'Arial, sans-serif')
  }

  // 3. Theme font resolution: w:eastAsiaTheme, w:cstheme, a:ea, and <a:font script="Hans|Hant|Jpan|Hang|Arab|Hebr">
  {
    const docxScriptFallback = makeThemeDocx()
    assert.equal(
      api.resolveDocxFontFamily({ 'w:eastAsiaTheme': 'minorEastAsia' }, docxScriptFallback),
      '等线',
      `${chunkName}: minorEastAsia should fall back to <a:font script="Hans"> when <a:ea typeface=""> is empty`,
    )
    assert.equal(
      api.resolveDocxFontFamily({ 'w:cstheme': 'minorBidi' }, docxScriptFallback),
      'Tahoma',
      `${chunkName}: minorBidi should fall back to <a:font script="Arab"> when <a:cs typeface=""> is empty`,
    )
    assert.equal(
      api.getFontFamilyValue$1({ 'w:eastAsiaTheme': 'minorEastAsia' }, docxScriptFallback),
      '等线, sans-serif',
      `${chunkName}: getFontFamilyValue$1 must resolve w:eastAsiaTheme`,
    )
    assert.equal(
      api.getFontFamilyValue$1({ 'w:cstheme': 'minorBidi' }, docxScriptFallback),
      'Tahoma, sans-serif',
      `${chunkName}: getFontFamilyValue$1 must resolve w:cstheme`,
    )

    // Direct a:ea and a:cs take precedence over <a:font script="...">
    const docxDirectEa = makeThemeDocx({ minorEa: 'SimSun', minorCs: 'Arial' })
    assert.equal(api.resolveDocxFontFamily({ eastAsiaTheme: 'minorEastAsia' }, docxDirectEa), 'SimSun')
    assert.equal(api.resolveDocxFontFamily({ cstheme: 'minorBidi' }, docxDirectEa), 'Arial')

    // themeFontLang selects Jpan / Hant / Hang / Hebr when a:ea / a:cs are empty
    const docxJa = makeThemeDocx({ themeFontLang: { 'w:eastAsia': 'ja-JP', 'w:bidi': 'he-IL' } })
    assert.equal(api.resolveDocxFontFamily({ eastAsiaTheme: 'minorEastAsia' }, docxJa), 'Yu Mincho')
    assert.equal(api.resolveDocxFontFamily({ cstheme: 'minorBidi' }, docxJa), 'David')

    const docxKo = makeThemeDocx({ themeFontLang: { 'w:eastAsia': 'ko-KR' } })
    assert.equal(api.resolveDocxFontFamily({ eastAsiaTheme: 'minorEastAsia' }, docxKo), '맑은 고딕')

    const docxHant = makeThemeDocx({ themeFontLang: { 'w:eastAsia': 'zh-TW' } })
    assert.equal(api.resolveDocxFontFamily({ eastAsiaTheme: 'minorEastAsia' }, docxHant), '新細明體')
  }

  // 4. encodeMarksFromRPr resolves theme-based eastAsiaTheme and cstheme into mark attrs
  {
    const docx = makeThemeDocx()
    const [mark] = api.encodeMarksFromRPr(
      {
        fontFamily: {
          asciiTheme: 'minorHAnsi',
          eastAsiaTheme: 'minorEastAsia',
          cstheme: 'minorBidi',
        },
      },
      docx,
    )
    assert.equal(mark.type, 'textStyle')
    assert.equal(mark.attrs.fontFamily, 'Calibri, sans-serif')
    assert.equal(mark.attrs.eastAsiaFontFamily, '等线, sans-serif')
    assert.equal(mark.attrs.csFontFamily, 'Tahoma, sans-serif')
  }

  // 5. encodeCSSFromRPr emits ordered, deduplicated fallback stacks with generics at the end
  {
    const docx = makeThemeDocx()
    const css = api.encodeCSSFromRPr(
      {
        fontFamily: {
          ascii: 'Times New Roman',
          eastAsia: 'SimSun',
          cs: 'Arial',
        },
      },
      docx,
    )
    assert.equal(
      css['font-family'],
      'Times New Roman, SimSun, Arial, serif, sans-serif',
      `${chunkName}: encodeCSSFromRPr must combine Latin, East Asian, and CS fonts before generic fallbacks`,
    )

    const themeCss = api.encodeCSSFromRPr(
      {
        fontFamily: {
          asciiTheme: 'minorHAnsi',
          eastAsiaTheme: 'minorEastAsia',
          cstheme: 'minorBidi',
        },
      },
      docx,
    )
    assert.equal(
      themeCss['font-family'],
      'Calibri, 等线, Tahoma, sans-serif',
      `${chunkName}: encodeCSSFromRPr must deduplicate generic fallbacks and resolve theme script fonts`,
    )

    const dedupCss = api.encodeCSSFromRPr(
      {
        fontFamily: {
          ascii: 'Arial',
          eastAsia: 'Arial',
          cs: 'Arial',
        },
      },
      docx,
    )
    assert.equal(dedupCss['font-family'], 'Arial, sans-serif')
  }

  // 6. decodeRPrFromMarks preserves distinct ascii, hAnsi, eastAsia, cs regardless of key order
  {
    const forward = api.decodeRPrFromMarks([
      {
        type: 'textStyle',
        attrs: {
          fontFamily: '"Times New Roman", serif',
          eastAsiaFontFamily: 'SimSun, serif',
          csFontFamily: 'Arial, sans-serif',
        },
      },
    ])
    const reversed = api.decodeRPrFromMarks([
      {
        type: 'textStyle',
        attrs: {
          csFontFamily: 'Arial, sans-serif',
          eastAsiaFontFamily: 'SimSun, serif',
          fontFamily: '"Times New Roman", serif',
        },
      },
    ])
    const expected = {
      ascii: 'Times New Roman',
      hAnsi: 'Times New Roman',
      eastAsia: 'SimSun',
      cs: 'Arial',
    }
    assert.deepEqual(forward.fontFamily, expected, `${chunkName}: forward key order`)
    assert.deepEqual(reversed.fontFamily, expected, `${chunkName}: reversed key order`)

    // Single fontFamily (e.g. user changed font via toolbar) still populates all 4 slots
    const single = api.decodeRPrFromMarks([
      {
        type: 'textStyle',
        attrs: { fontFamily: 'Georgia, serif', eastAsiaFontFamily: null, csFontFamily: null },
      },
    ])
    assert.deepEqual(single.fontFamily, {
      ascii: 'Georgia',
      hAnsi: 'Georgia',
      eastAsia: 'Georgia',
      cs: 'Georgia',
    })
  }

  // 7. resolveDocxFontFamilyStack orders script fonts appropriately for mixed, CJK, and RTL runs
  {
    const docx = makeThemeDocx()
    const rFonts = { ascii: 'Times New Roman', eastAsia: 'SimSun', cs: 'Arial' }
    const toCss = (name) => api.getFontFamilyValue$1({ 'w:ascii': name }, docx)

    const mixedStack = api.resolveDocxFontFamilyStack(rFonts, docx, {}, 'Hello 中文，测试', toCss)
    assert.equal(mixedStack, 'Times New Roman, SimSun, Arial, serif, sans-serif')

    const cjkStack = api.resolveDocxFontFamilyStack(rFonts, docx, {}, '中文，测试。', toCss)
    assert.equal(cjkStack, 'SimSun, Times New Roman, Arial, serif, sans-serif')

    const rtlStack = api.resolveDocxFontFamilyStack(rFonts, docx, { rtl: true }, 'مرحبا', toCss)
    assert.equal(rtlStack, 'Arial, Times New Roman, SimSun, sans-serif, serif')
  }
}

console.log('SuperDoc script-specific font preservation regression checks passed')
