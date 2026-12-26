import assert from 'node:assert/strict'
import { initializeMuPdf, mupdf, type OpenDocumentState } from '../src/lightweight-office/pdf/mupdf-engine'
import { glyphAdvance, wrapText } from '../src/lightweight-office/pdf/mupdf-appearance'
import { upsertTextAnnotation, withOperation } from '../src/lightweight-office/pdf/mupdf-edits'
import type { PdfTextAnnotationRecord, PdfTextSpan } from '../src/lightweight-office/pdf/mupdf-protocol'
import { withPdfHandles } from '../src/lightweight-office/pdf/worker/handles'

interface StructuredLine {
  bbox: { x: number; y: number; w: number; h: number }
  text: string
}

interface StructuredTextJson {
  blocks?: Array<{
    type?: string
    lines?: StructuredLine[]
  }>
}

function createState(pageWidth = 600, pageHeight = 800): OpenDocumentState {
  const document = new mupdf.PDFDocument()
  const page = document.addPage([0, 0, pageWidth, pageHeight], 0, {}, '')
  document.insertPage(-1, page)
  page.destroy()
  document.enableJournal()
  return {
    documentId: 'test-pdf-appearance-wrap',
    document,
    encrypted: false,
    authenticated: true,
    journalEnabled: true,
    fonts: new Map(),
    fontDescriptors: new Map(),
  }
}

function destroyState(state: OpenDocumentState): void {
  for (const font of state.fonts.values()) font.destroy()
  state.fonts.clear()
  state.fontDescriptors.clear()
  state.document.destroy()
}

function inspectAnnotationLines(state: OpenDocumentState): {
  rect: [number, number, number, number]
  lines: StructuredLine[]
} {
  return withPdfHandles((own) => {
    const page = own(state.document.loadPage(0))
    const annotations = page.getAnnotations()
    try {
      assert.equal(annotations.length, 1, 'expected exactly one annotation on page 0')
      const annotation = annotations[0]!
      const rect = annotation.getRect()
      const displayList = own(annotation.toDisplayList())
      const stext = own(displayList.toStructuredText('preserve-whitespace'))
      const parsed = JSON.parse(stext.asJSON(1)) as StructuredTextJson
      const lines = (parsed.blocks ?? [])
        .filter((b) => !b.type || b.type === 'text')
        .flatMap((b) => b.lines ?? [])
      return { rect, lines }
    } finally {
      for (const a of annotations) a.destroy()
    }
  })
}

function testGlyphAdvanceExactMetrics(): void {
  const font = new mupdf.Font('Helvetica')
  try {
    const fontSize = 12
    // Narrow Latin characters in Helvetica have advances < 0.25em:
    // i/l/j ~0.222em, apostrophe ~0.191em. They must NOT be clamped to 0.25em.
    for (const ch of ['i', 'l', 'j', "'"]) {
      const rawAdv = font.advanceGlyph(font.encodeCharacter(ch))
      assert.ok(rawAdv > 0 && rawAdv < 0.25, `expected Helvetica "${ch}" raw advance < 0.25em, got ${rawAdv}`)
      const measured = glyphAdvance(font, ch, fontSize)
      assert.ok(
        Math.abs(measured - rawAdv * fontSize) < 1e-6,
        `expected exact glyphAdvance for "${ch}": got ${measured}, expected ${rawAdv * fontSize}`,
      )
      assert.ok(
        measured < 0.25 * fontSize,
        `narrow glyph "${ch}" must not be clamped to 0.25em (${0.25 * fontSize}pt), got ${measured}`,
      )
    }

    const narrowString = "ilj'ilj'ilj'ilj'"
    const expectedWidth = Array.from(narrowString).reduce(
      (sum, ch) => sum + font.advanceGlyph(font.encodeCharacter(ch)) * fontSize,
      0,
    )
    const clampedWidth = narrowString.length * 0.25 * fontSize
    const actualWidth = glyphAdvance(font, narrowString, fontSize)
    assert.ok(
      Math.abs(actualWidth - expectedWidth) < 1e-5,
      `expected exact string width ${expectedWidth}, got ${actualWidth}`,
    )
    assert.ok(
      actualWidth < clampedWidth - 4,
      `expected narrow string width (${actualWidth}) to avoid +0.25em clamping drift (${clampedWidth})`,
    )
  } finally {
    font.destroy()
  }

  // Zero-width combining mark (advance === 0) must stay 0, while invalid
  // negative / NaN / Infinity advances fall back to 0.25em.
  const mockFont = {
    encodeCharacter: (ch: string) => {
      if (ch === '\u0301') return 1
      if (ch === 'N') return 2
      if (ch === 'X') return 3
      if (ch === 'I') return 4
      return 5
    },
    advanceGlyph: (glyph: number) => {
      if (glyph === 1) return 0
      if (glyph === 2) return -0.5
      if (glyph === 3) return Number.NaN
      if (glyph === 4) return Number.POSITIVE_INFINITY
      return 0.5
    },
  } as unknown as InstanceType<typeof mupdf.Font>

  assert.equal(glyphAdvance(mockFont, '\u0301', 12), 0, 'zero-width mark must advance 0pt')
  assert.equal(glyphAdvance(mockFont, 'a\u0301', 12), 6, 'base + zero-width mark must equal base advance')
  assert.equal(glyphAdvance(mockFont, 'N', 12), 3, 'negative advance must fall back to 0.25em')
  assert.equal(glyphAdvance(mockFont, 'X', 12), 3, 'NaN advance must fall back to 0.25em')
  assert.equal(glyphAdvance(mockFont, 'I', 12), 3, 'Infinity advance must fall back to 0.25em')
}

function testWrapTextEdgeCases(): void {
  // Surrogate pairs must be indexed by Unicode code points (matching Array.from(para)).
  const surrogateText = '😀a😀b'
  const seenIndices: number[] = []
  const wrappedSurrogates = wrapText(
    (_ch, idx) => {
      seenIndices.push(idx)
      return idx % 2 === 0 ? 12 : 6
    },
    surrogateText,
    20,
    0,
    false,
  )
  assert.deepEqual(seenIndices, [0, 1, 2, 3], 'wrapText must pass code-point indices for surrogate pairs')
  assert.deepEqual(wrappedSurrogates, ['😀a', '😀b'])

  // A single spaceWidthPt token exceeding availableWidth must make progress without infinite looping.
  const wideSpaceWordWrap = wrapText(
    (ch, idx) => (ch === ' ' && idx === 0 ? 500 : 10),
    ' A B',
    50,
    0,
    true,
  )
  assert.deepEqual(wideSpaceWordWrap, [' ', 'A B'])

  const wideSpaceCharWrap = wrapText(
    (ch, idx) => (ch === ' ' && idx === 1 ? 500 : 10),
    'A B',
    50,
    0,
    false,
  )
  assert.deepEqual(wideSpaceCharWrap, ['A', ' ', 'B'])
}

function testInlineBoldSpanWrapsWithoutOverflow(): void {
  const state = createState(600, 800)
  try {
    const regularFont = new mupdf.Font('Helvetica')
    const boldFont = new mupdf.Font('Helvetica-Bold')
    const fontSize = 12
    let regularTenM = 0
    let boldTenM = 0
    try {
      regularTenM = glyphAdvance(regularFont, 'mmmmmmmmmm', fontSize)
      boldTenM = glyphAdvance(boldFont, 'mmmmmmmmmm', fontSize)
    } finally {
      regularFont.destroy()
      boldFont.destroy()
    }
    assert.ok(boldTenM > regularTenM + 5, `expected bold 10x'm' (${boldTenM}) > regular (${regularTenM})`)

    // Choose a box width strictly between regularTenM and boldTenM (with baseline set so padding = 0).
    // With base font metrics, 10 bold 'm's would falsely fit on 1 line and clip at the right edge.
    const boxWidth = (regularTenM + boldTenM) / 2
    const record: PdfTextAnnotationRecord = {
      id: '11111111-1111-4111-8111-111111111111',
      type: 'text',
      pageIndex: 0,
      rect: { x: 0.1, y: 0.1, width: boxWidth / 600, height: 60 / 800 },
      text: 'mmmmmmmmmm',
      font: {
        fontId: 'builtin:Helvetica',
        familyName: 'Helvetica',
        faceIndex: 0,
        weight: 400,
        style: 'normal',
      },
      fontSize,
      underline: false,
      color: '#111111',
      align: 'left',
      baseline: 14,
      paragraph: true,
      lineSpans: [[{ text: 'mmmmmmmmmm', color: '#111111', bold: true, italic: false }]],
    }

    withOperation(state, 'Insert inline bold text', () => {
      upsertTextAnnotation(state, record)
    })

    const { rect, lines } = inspectAnnotationLines(state)
    assert.ok(lines.length >= 2, `expected inline bold span to wrap into >=2 lines, got ${lines.length}: ${JSON.stringify(lines)}`)
    const combinedText = lines.map((l) => l.text.trim()).join('')
    assert.equal(combinedText, 'mmmmmmmmmm', `expected all 10 'm' characters to be preserved without clipping, got ${JSON.stringify(combinedText)}`)
    for (const line of lines) {
      assert.ok(
        line.bbox.x + line.bbox.w <= rect[2] + 1.5,
        `wrapped bold line "${line.text}" overflows annotation right edge (${line.bbox.x + line.bbox.w} > ${rect[2]})`,
      )
    }
  } finally {
    destroyState(state)
  }
}

function testWideSpaceWidthPtWrapsInsteadOfClipping(): void {
  const state = createState(600, 800)
  try {
    const fontSize = 12
    const boxWidth = 210
    const spans: PdfTextSpan[] = [
      { text: 'ColA', color: '#111111', bold: false, italic: false },
      { text: ' ', color: '#111111', bold: false, italic: false, spaceWidthPt: 80 },
      { text: 'ColB', color: '#111111', bold: false, italic: false },
      { text: ' ', color: '#111111', bold: false, italic: false, spaceWidthPt: 80 },
      { text: 'ColC', color: '#111111', bold: false, italic: false },
    ]
    const record: PdfTextAnnotationRecord = {
      id: '22222222-2222-4222-8222-222222222222',
      type: 'text',
      pageIndex: 0,
      rect: { x: 0.1, y: 0.1, width: boxWidth / 600, height: 60 / 800 },
      text: 'ColA ColB ColC',
      font: {
        fontId: 'builtin:Helvetica',
        familyName: 'Helvetica',
        faceIndex: 0,
        weight: 400,
        style: 'normal',
      },
      fontSize,
      underline: false,
      color: '#111111',
      align: 'left',
      baseline: 14,
      paragraph: true,
      lineSpans: [spans],
    }

    withOperation(state, 'Insert wide spaceWidthPt text', () => {
      upsertTextAnnotation(state, record)
    })

    const { rect, lines } = inspectAnnotationLines(state)
    assert.ok(lines.length >= 2, `expected wide spaceWidthPt text to wrap into >=2 lines, got ${lines.length}: ${JSON.stringify(lines)}`)
    const fullText = lines.map((l) => l.text).join('\n')
    assert.ok(fullText.includes('ColA'), `expected ColA in rendered text, got ${JSON.stringify(fullText)}`)
    assert.ok(fullText.includes('ColB'), `expected ColB in rendered text, got ${JSON.stringify(fullText)}`)
    assert.ok(fullText.includes('ColC'), `expected ColC to wrap cleanly without clipping, got ${JSON.stringify(fullText)}`)
    for (const line of lines) {
      assert.ok(
        line.bbox.x + line.bbox.w <= rect[2] + 1.5,
        `wrapped line "${line.text}" overflows clip box right edge (${line.bbox.x + line.bbox.w} > ${rect[2]})`,
      )
    }
  } finally {
    destroyState(state)
  }
}

function testShortLineSpansFallback(): void {
  const state = createState(600, 800)
  try {
    const record: PdfTextAnnotationRecord = {
      id: '33333333-3333-4333-8333-333333333333',
      type: 'text',
      pageIndex: 0,
      rect: { x: 0.1, y: 0.1, width: 120 / 600, height: 80 / 800 },
      text: 'Bold prefix followed by regular fallback text',
      font: {
        fontId: 'builtin:Helvetica',
        familyName: 'Helvetica',
        faceIndex: 0,
        weight: 400,
        style: 'normal',
      },
      fontSize: 12,
      underline: false,
      color: '#111111',
      align: 'left',
      baseline: 14,
      paragraph: true,
      // Deliberately shorter than record.text to verify clean fallback to baseBold/baseItalic.
      lineSpans: [[{ text: 'Bold', color: '#111111', bold: true, italic: false }]],
    }

    withOperation(state, 'Insert short lineSpans text', () => {
      upsertTextAnnotation(state, record)
    })

    const { lines } = inspectAnnotationLines(state)
    assert.ok(lines.length >= 2, `expected multi-line wrap with short lineSpans, got ${lines.length}`)
    const combined = lines.map((l) => l.text.trim()).join(' ')
    assert.ok(combined.includes('Bold'), 'expected prefix preserved')
    assert.ok(combined.includes('fallback text'), 'expected trailing fallback text preserved')
  } finally {
    destroyState(state)
  }
}

async function main(): Promise<void> {
  await initializeMuPdf()
  testGlyphAdvanceExactMetrics()
  testWrapTextEdgeCases()
  testInlineBoldSpanWrapsWithoutOverflow()
  testWideSpaceWidthPtWrapsInsteadOfClipping()
  testShortLineSpansFallback()
  console.log('test-pdf-appearance-wrap: all glyph advance and span-aware wrap assertions passed')
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
