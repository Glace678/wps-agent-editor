import assert from 'node:assert/strict'
import { matchPdfBodyFont } from '../src/lightweight-office/pdf/pdf-body-font'
import type { PdfTextParagraph } from '../src/lightweight-office/pdf/mupdf-protocol'
import { parsePdfFontName } from '../src/lightweight-office/pdf/pdf-text-normalize'
import type { SystemFontFace } from '../src/lightweight-office/utils/system-fonts'

function makeFontFace(overrides: Partial<SystemFontFace> & Pick<SystemFontFace, 'fontId' | 'familyName'>): SystemFontFace {
  return {
    displayName: overrides.familyName,
    faceName: 'Regular',
    faceIndex: 0,
    weight: 400,
    style: 'normal',
    stretch: 5,
    embedding: 'installable',
    subsetAllowed: true,
    outlineEmbeddingAllowed: true,
    ...overrides,
  }
}

function makeParagraph(overrides: Partial<PdfTextParagraph> & Pick<PdfTextParagraph, 'text'>): PdfTextParagraph {
  const line = {
    text: overrides.text,
    x: 0.1,
    y: 0.1,
    width: 0.5,
    height: 0.04,
    fontFamily: overrides.fontFamily,
    fontSize: overrides.fontSize ?? 12,
    fontBold: overrides.fontBold,
    fontItalic: overrides.fontItalic,
    fontMono: overrides.fontMono,
    fontWeight: overrides.fontWeight,
  }
  return {
    ...line,
    lines: [line],
    ...overrides,
  }
}

function testParsePdfFontName(): void {
  const compoundCases: Array<{
    input: string
    canonicalKey: string
    aliases: string[]
    weightHint?: number
    italicHint: boolean
  }> = [
    {
      input: 'TimesNewRomanPS-BoldItalicMT',
      canonicalKey: 'timesnewroman',
      aliases: ['timesnewroman'],
      weightHint: 700,
      italicHint: true,
    },
    {
      input: 'Arial-BoldItalicMT',
      canonicalKey: 'arial',
      aliases: ['arial'],
      weightHint: 700,
      italicHint: true,
    },
    {
      input: 'Helvetica-BoldOblique',
      canonicalKey: 'helvetica',
      aliases: ['helvetica'],
      weightHint: 700,
      italicHint: true,
    },
    {
      input: 'Inter-Black',
      canonicalKey: 'inter',
      aliases: ['inter'],
      weightHint: 800,
      italicHint: false,
    },
    {
      input: 'Roboto-DemiBoldItalic',
      canonicalKey: 'roboto',
      aliases: ['roboto'],
      weightHint: 600,
      italicHint: true,
    },
    {
      input: 'SourceHanSansSC-ExtraLight',
      canonicalKey: 'sourcehansanssc',
      aliases: ['sourcehansanssc'],
      weightHint: 200,
      italicHint: false,
    },
    {
      input: 'NotoSans-UltraLight',
      canonicalKey: 'notosans',
      aliases: ['notosans'],
      weightHint: 200,
      italicHint: false,
    },
  ]

  for (const tc of compoundCases) {
    const parsed = parsePdfFontName(tc.input)
    assert.equal(parsed.canonicalKey, tc.canonicalKey, `${tc.input}: canonicalKey`)
    assert.deepEqual(parsed.aliases, tc.aliases, `${tc.input}: aliases`)
    assert.equal(parsed.weightHint, tc.weightHint, `${tc.input}: weightHint`)
    assert.equal(parsed.italicHint, tc.italicHint, `${tc.input}: italicHint`)
  }

  // Edge cases: subset prefix, Light vs ExtraLight/Thin, Heavy/UltraBold, delimiter-separated tokens
  const subset = parsePdfFontName('ABCDEF+Arial-BoldItalicMT')
  assert.equal(subset.canonicalKey, 'arial')
  assert.equal(subset.weightHint, 700)
  assert.equal(subset.italicHint, true)

  const light = parsePdfFontName('Roboto-Light')
  assert.equal(light.canonicalKey, 'roboto')
  assert.equal(light.weightHint, 300)

  const thin = parsePdfFontName('Roboto-Thin')
  assert.equal(thin.canonicalKey, 'roboto')
  assert.equal(thin.weightHint, 200)

  const heavy = parsePdfFontName('Inter-Heavy')
  assert.equal(heavy.canonicalKey, 'inter')
  assert.equal(heavy.weightHint, 800)

  const ultraBold = parsePdfFontName('Inter-UltraBoldItalic')
  assert.equal(ultraBold.canonicalKey, 'inter')
  assert.equal(ultraBold.weightHint, 800)
  assert.equal(ultraBold.italicHint, true)

  const commaSeparated = parsePdfFontName('Arial,Bold,Italic')
  assert.equal(commaSeparated.canonicalKey, 'arial')
  assert.equal(commaSeparated.weightHint, 700)
  assert.equal(commaSeparated.italicHint, true)

  const psMtOnly = parsePdfFontName('TimesNewRomanPSMT')
  assert.equal(psMtOnly.canonicalKey, 'timesnewroman')
  assert.deepEqual(psMtOnly.aliases, ['timesnewroman'])

  // Do not strip style words that belong to the base family name without a delimiter
  const noDelimiter = parsePdfFontName('DengXianLight')
  assert.equal(noDelimiter.canonicalKey, 'dengxianlight')
  assert.deepEqual(noDelimiter.aliases, ['dengxianlight', 'dengxian', '等线'])
  assert.equal(noDelimiter.weightHint, 300)
  const romanInFamily = parsePdfFontName('TimesNewRoman')
  assert.equal(romanInFamily.canonicalKey, 'timesnewroman')
  assert.deepEqual(romanInFamily.aliases, ['timesnewroman'])

  // No-delimiter weight suffix fallback should expand aliases only when fallbackKey is in PDF_FONT_ALIAS_MAP
  const yaheiBold = parsePdfFontName('MicrosoftYaHeiBold')
  assert.equal(yaheiBold.canonicalKey, 'microsoftyaheibold')
  assert.deepEqual(yaheiBold.aliases, ['microsoftyaheibold', 'microsoftyahei', '微软雅黑'])
  assert.equal(yaheiBold.weightHint, 700)
  assert.equal(yaheiBold.italicHint, false)

  const simSunBold = parsePdfFontName('SimSunBold')
  assert.equal(simSunBold.canonicalKey, 'simsunbold')
  assert.deepEqual(simSunBold.aliases, ['simsunbold', 'simsun', '宋体'])
  assert.equal(simSunBold.weightHint, 700)
  assert.equal(simSunBold.italicHint, false)

  const unknownBlack = parsePdfFontName('CustomBrandBlack')
  assert.equal(unknownBlack.canonicalKey, 'custombrandblack')
  assert.deepEqual(unknownBlack.aliases, ['custombrandblack'])

  // CID encoding suffixes (-Identity-H, -Identity-V, -UniGB-UCS2-H, etc.) should be stripped before style suffixes
  const simSunIdentity = parsePdfFontName('SimSun-Identity-H')
  assert.equal(simSunIdentity.canonicalKey, 'simsun')
  assert.deepEqual(simSunIdentity.aliases, ['simsun', '宋体'])
  assert.equal(simSunIdentity.weightHint, undefined)
  assert.equal(simSunIdentity.italicHint, false)

  const stSongUniGb = parsePdfFontName('STSong-UniGB-UCS2-H')
  assert.equal(stSongUniGb.canonicalKey, 'stsong')
  assert.deepEqual(stSongUniGb.aliases, ['stsong', '华文宋体', 'simsun', '宋体'])
  assert.equal(stSongUniGb.weightHint, undefined)
  assert.equal(stSongUniGb.italicHint, false)

  const simSunBoldIdentity = parsePdfFontName('SimSun-Bold-Identity-H')
  assert.equal(simSunBoldIdentity.canonicalKey, 'simsun')
  assert.deepEqual(simSunBoldIdentity.aliases, ['simsun', '宋体'])
  assert.equal(simSunBoldIdentity.weightHint, 700)
  assert.equal(simSunBoldIdentity.italicHint, false)

  // Empty / undefined input
  assert.deepEqual(parsePdfFontName(undefined), { canonicalKey: '', aliases: [], monoHint: false })
  assert.deepEqual(parsePdfFontName(''), { canonicalKey: '', aliases: [], monoHint: false })
}

function testMatchPdfBodyFontCrossPlatformCjk(): void {
  const cjkParagraph = makeParagraph({
    text: '跨平台中文段落测试',
    fontFamily: 'UnknownCustomCJK-Bold',
  })

  // macOS-only CJK font (PingFang SC with localized CJK display name)
  const macFonts = [
    makeFontFace({ fontId: 'sys:pingfang-reg', familyName: 'PingFang SC', displayName: '苹方-简', weight: 400 }),
    makeFontFace({ fontId: 'sys:pingfang-bold', familyName: 'PingFang SC', displayName: '苹方-简', faceName: 'Semibold', weight: 600 }),
    makeFontFace({ fontId: 'sys:helvetica-neue', familyName: 'Helvetica Neue', weight: 400 }),
  ]
  const macMatch = matchPdfBodyFont(macFonts, cjkParagraph)
  assert.equal(macMatch.fontId, 'sys:pingfang-bold', 'macOS CJK fallback should select PingFang SC matching weight')

  // Linux-only Noto Sans CJK SC
  const notoFonts = [
    makeFontFace({ fontId: 'sys:noto-cjk-reg', familyName: 'Noto Sans CJK SC', weight: 400 }),
    makeFontFace({ fontId: 'sys:noto-cjk-bold', familyName: 'Noto Sans CJK SC', faceName: 'Bold', weight: 700 }),
    makeFontFace({ fontId: 'sys:dejavu', familyName: 'DejaVu Sans', weight: 400 }),
  ]
  const notoMatch = matchPdfBodyFont(notoFonts, cjkParagraph)
  assert.equal(notoMatch.fontId, 'sys:noto-cjk-bold', 'Linux CJK fallback should select Noto Sans CJK SC matching weight')

  // Linux-only Source Han Sans SC
  const sourceHanFonts = [
    makeFontFace({ fontId: 'sys:sourcehan-reg', familyName: 'Source Han Sans SC', weight: 400 }),
    makeFontFace({ fontId: 'sys:liberation', familyName: 'Liberation Sans', weight: 400 }),
  ]
  const sourceHanMatch = matchPdfBodyFont(sourceHanFonts, cjkParagraph)
  assert.equal(sourceHanMatch.fontId, 'sys:sourcehan-reg', 'Linux CJK fallback should select Source Han Sans SC')

  // Latin-only text with no matching family still falls back to PDF_BASE_FONTS (never picks CJK font)
  const latinParagraph = makeParagraph({
    text: 'Pure Latin paragraph text',
    fontFamily: 'UnknownLatin-BoldOblique',
  })
  const latinFallback = matchPdfBodyFont(notoFonts, latinParagraph)
  assert.equal(latinFallback.fontId, 'builtin:Helvetica-BoldOblique', 'Latin-only text should fall back to PDF_BASE_FONTS')

  // CJK text when no CJK system fonts exist at all safely falls back to PDF_BASE_FONTS
  const latinOnlySystemFonts = [
    makeFontFace({ fontId: 'sys:dejavu', familyName: 'DejaVu Sans', weight: 400 }),
  ]
  const noCjkFallback = matchPdfBodyFont(latinOnlySystemFonts, cjkParagraph)
  assert.equal(noCjkFallback.fontId, 'builtin:Helvetica-Bold', 'Missing CJK system fonts should fall back to PDF_BASE_FONTS')

  // Source alias match and monospace preference stay ahead of CJK fallback
  const timesFonts = [
    makeFontFace({ fontId: 'sys:times-reg', familyName: 'Times New Roman', weight: 400, style: 'normal' }),
    makeFontFace({ fontId: 'sys:times-bi', familyName: 'Times New Roman', faceName: 'Bold Italic', weight: 700, style: 'italic' }),
    makeFontFace({ fontId: 'sys:noto-cjk', familyName: 'Noto Sans CJK SC', weight: 400 }),
  ]
  const aliasMatch = matchPdfBodyFont(timesFonts, makeParagraph({
    text: 'Mixed 中文 with TimesNewRomanPS-BoldItalicMT',
    fontFamily: 'TimesNewRomanPS-BoldItalicMT',
  }))
  assert.equal(aliasMatch.fontId, 'sys:times-bi', 'Source alias match should stay ahead of CJK fallback')

  const monoFonts = [
    makeFontFace({ fontId: 'sys:courier', familyName: 'Courier New', weight: 400 }),
    makeFontFace({ fontId: 'sys:noto-cjk', familyName: 'Noto Sans CJK SC', weight: 400 }),
  ]
  const monoMatch = matchPdfBodyFont(monoFonts, makeParagraph({
    text: 'const msg = "中文"',
    fontFamily: 'UnknownMono',
    fontMono: true,
  }))
  assert.equal(monoMatch.fontId, 'sys:courier', 'Monospace preference should stay ahead of CJK fallback')

  // Windows CJK priority (DengXian > Microsoft YaHei > SimSun) remains unchanged
  const windowsCjkFonts = [
    makeFontFace({ fontId: 'sys:simsun', familyName: 'SimSun', displayName: '宋体', weight: 400 }),
    makeFontFace({ fontId: 'sys:simsun-bold', familyName: 'SimSun', displayName: '宋体', faceName: 'Bold', weight: 700 }),
    makeFontFace({ fontId: 'sys:yahei', familyName: 'Microsoft YaHei', displayName: '微软雅黑', weight: 400 }),
    makeFontFace({ fontId: 'sys:yahei-bold', familyName: 'Microsoft YaHei', displayName: '微软雅黑', faceName: 'Bold', weight: 700 }),
    makeFontFace({ fontId: 'sys:dengxian', familyName: 'DengXian', displayName: '等线', weight: 400 }),
    makeFontFace({ fontId: 'sys:noto-cjk', familyName: 'Noto Sans CJK SC', weight: 400 }),
  ]
  const winMatch = matchPdfBodyFont(windowsCjkFonts, makeParagraph({
    text: 'Windows 优先级测试',
    fontFamily: 'UnknownCJK',
  }))
  assert.equal(winMatch.fontId, 'sys:dengxian', 'Windows CJK priority should still prefer DengXian first')

  // No-delimiter weight alias fallback and CID suffix stripping should resolve exact system fonts
  const yaheiBoldMatch = matchPdfBodyFont(windowsCjkFonts, makeParagraph({
    text: '微软雅黑粗体标题',
    fontFamily: 'MicrosoftYaHeiBold',
  }))
  assert.equal(yaheiBoldMatch.fontId, 'sys:yahei-bold', 'MicrosoftYaHeiBold should match Microsoft YaHei Bold')

  const simSunCidMatch = matchPdfBodyFont(windowsCjkFonts, makeParagraph({
    text: '宋体正文段落',
    fontFamily: 'SimSun-Identity-H',
  }))
  assert.equal(simSunCidMatch.fontId, 'sys:simsun', 'SimSun-Identity-H should match SimSun Regular')

  const simSunBoldCidMatch = matchPdfBodyFont(windowsCjkFonts, makeParagraph({
    text: '宋体粗体段落',
    fontFamily: 'SimSun-Bold-Identity-H',
  }))
  assert.equal(simSunBoldCidMatch.fontId, 'sys:simsun-bold', 'SimSun-Bold-Identity-H should match SimSun Bold')
}

testParsePdfFontName()
testMatchPdfBodyFontCrossPlatformCjk()
console.log('PDF font normalization and CJK fallback tests passed')
