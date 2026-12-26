import assert from 'node:assert/strict'
import { initializeMuPdf, mupdf, type OpenDocumentState } from '../src/lightweight-office/pdf/mupdf-engine'
import { readWaeRecord } from '../src/lightweight-office/pdf/mupdf-annotations'
import { upsertTextAnnotation, withOperation } from '../src/lightweight-office/pdf/mupdf-edits'
import { withPdfHandles } from '../src/lightweight-office/pdf/worker/handles'
import type { PdfTextAnnotationRecord } from '../src/lightweight-office/pdf/mupdf-protocol'
import { extractEditedLineSpans, renderLineSpansHtml } from '../src/lightweight-office/pdf/pdf-inline-edit-dom'

class StubNode {
  static readonly ELEMENT_NODE = 1
  static readonly TEXT_NODE = 3

  readonly nodeType: number
  textContent: string | null
  childNodes: StubNode[] = []
  parentNode: StubNode | null = null
  nextSibling: StubNode | null = null

  constructor(nodeType: number, textContent: string | null = null) {
    this.nodeType = nodeType
    this.textContent = textContent
  }

  appendChild<T extends StubNode>(child: T): T {
    const prev = this.childNodes[this.childNodes.length - 1]
    if (prev) prev.nextSibling = child
    child.parentNode = this
    child.nextSibling = null
    this.childNodes.push(child)
    return child
  }
}

interface StubStyle {
  color: string
  fontWeight: string
  fontStyle: string
  wordSpacing: string
}

class StubHTMLElement extends StubNode {
  readonly tagName: string
  readonly style: StubStyle = {
    color: '',
    fontWeight: '',
    fontStyle: '',
    wordSpacing: '',
  }
  readonly dataset: Record<string, string | undefined> = {}

  constructor(tagName: string) {
    super(StubNode.ELEMENT_NODE, null)
    this.tagName = tagName.toUpperCase()
  }
}

function textNode(value: string): StubNode {
  return new StubNode(StubNode.TEXT_NODE, value)
}

function el(
  tag: string,
  attrs?: { style?: Partial<StubStyle>; dataset?: Record<string, string> },
  ...children: Array<StubNode | string>
): StubHTMLElement {
  const node = new StubHTMLElement(tag)
  if (attrs?.style) Object.assign(node.style, attrs.style)
  if (attrs?.dataset) Object.assign(node.dataset, attrs.dataset)
  for (const child of children) {
    node.appendChild(typeof child === 'string' ? textNode(child) : child)
  }
  return node
}

function decodeEntities(raw: string): string {
  return raw
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&quot;', '"')
    .replaceAll('&#39;', "'")
    .replaceAll('&amp;', '&')
}

function parseRenderedSpansIntoRoot(html: string): StubHTMLElement {
  const root = el('div')
  const lines = html.split('\n')
  const spanPattern = /<span\s+([^>]*)>([\s\S]*?)<\/span>/g
  lines.forEach((line, lineIdx) => {
    if (lineIdx > 0) root.appendChild(textNode('\n'))
    let match: RegExpExecArray | null
    spanPattern.lastIndex = 0
    while ((match = spanPattern.exec(line)) !== null) {
      const attrStr = match[1]
      const inner = decodeEntities(match[2])
      const span = new StubHTMLElement('span')
      const styleMatch = /style="([^"]*)"/.exec(attrStr)
      if (styleMatch) {
        for (const decl of styleMatch[1].split(';')) {
          const [rawKey, rawVal] = decl.split(':')
          if (!rawKey || !rawVal) continue
          const key = rawKey.trim()
          const val = rawVal.trim()
          if (key === 'color') span.style.color = val
          else if (key === 'font-weight') span.style.fontWeight = val
          else if (key === 'font-style') span.style.fontStyle = val
          else if (key === 'word-spacing') span.style.wordSpacing = val
        }
      }
      const spaceMatch = /data-space-pt="([^"]*)"/.exec(attrStr)
      if (spaceMatch) span.dataset.spacePt = spaceMatch[1]
      span.appendChild(textNode(inner))
      root.appendChild(span)
    }
  })
  return root
}

const baseRecord: PdfTextAnnotationRecord = {
  id: 'pdf-inline-edit-dom-test',
  type: 'text',
  pageIndex: 0,
  rect: { x: 0.1, y: 0.1, width: 0.8, height: 0.2 },
  text: '',
  font: {
    fontId: 'builtin:Helvetica-BoldOblique',
    familyName: 'Helvetica',
    faceIndex: 0,
    weight: 700,
    style: 'italic',
  },
  fontSize: 12,
  underline: false,
  color: '#112233',
}

function createPdfState(pdfBytes?: Uint8Array): OpenDocumentState {
  const document = pdfBytes ? new mupdf.PDFDocument(pdfBytes) : new mupdf.PDFDocument()
  if (!pdfBytes) {
    const page = document.addPage([0, 0, 400, 500], 0, {}, '')
    document.insertPage(-1, page)
    page.destroy()
  }
  document.enableJournal()
  return {
    documentId: 'test-pdf-inline-edit-dom-mupdf',
    document,
    encrypted: false,
    authenticated: true,
    journalEnabled: true,
    fonts: new Map(),
    fontDescriptors: new Map(),
  }
}

function destroyPdfState(state: OpenDocumentState): void {
  for (const font of state.fonts.values()) font.destroy()
  state.fonts.clear()
  state.fontDescriptors.clear()
  state.document.destroy()
}

function savePdfBytes(state: OpenDocumentState): Uint8Array {
  return withPdfHandles((own) => {
    const buffer = own(state.document.saveToBuffer(''))
    return Uint8Array.from(buffer.asUint8Array())
  })
}

function readFirstTextRecordAndApFonts(state: OpenDocumentState): {
  record: PdfTextAnnotationRecord
  apFontNames: string[]
  stextFontNames: string[]
} {
  return withPdfHandles((own) => {
    const page = own(state.document.loadPage(0))
    const annotations = page.getAnnotations()
    try {
      assert.equal(annotations.length, 1, 'expected exactly one annotation on page 0')
      const annotation = annotations[0]!
      const record = readWaeRecord(page, 0, annotation, false)
      assert.ok(record && record.type === 'text', 'expected WAE text annotation record')

      const annotObj = own(annotation.getObject())
      const ap = own(annotObj.get('AP'))
      assert.ok(ap.isDictionary(), 'expected annotation /AP dictionary')
      const normal = own(ap.get('N'))
      assert.ok(normal.isStream(), 'expected /AP/N stream')

      const apFontNames: string[] = []
      const resources = own(normal.get('Resources'))
      if (resources.isDictionary()) {
        const fontDict = own(resources.get('Font'))
        if (fontDict.isDictionary()) {
          fontDict.forEach((_val, key) => {
            const keyStr = String(key)
            const entry = own(fontDict.get(keyStr))
            const baseFont = entry.isDictionary() ? own(entry.get('BaseFont')) : null
            const name = baseFont && baseFont.isName() ? baseFont.asName() : keyStr
            apFontNames.push(name)
          })
        }
      }

      const displayList = own(annotation.toDisplayList())
      const stext = own(displayList.toStructuredText({}))
      const parsed = JSON.parse(stext.asJSON()) as {
        blocks?: Array<{
          lines?: Array<{
            font?: { name?: string }
          }>
        }>
      }
      const stextFontNames: string[] = []
      for (const block of parsed.blocks ?? []) {
        for (const line of block.lines ?? []) {
          if (line.font?.name) stextFontNames.push(line.font.name)
        }
      }

      return { record, apFontNames, stextFontNames }
    } finally {
      for (const a of annotations) a.destroy()
    }
  })
}

async function runMuPdfRoundtripChecks(): Promise<void> {
  await initializeMuPdf()

  // A. Compacted bold paragraph with a red colored span survives writeMetadata -> reopen -> render -> edit -> re-save.
  const boldInitial: PdfTextAnnotationRecord = {
    id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
    type: 'text',
    pageIndex: 0,
    rect: { x: 0.1, y: 0.1, width: 0.7, height: 0.15 },
    text: 'Bold Red',
    font: {
      fontId: 'builtin:Helvetica-Bold',
      familyName: 'Helvetica',
      faceIndex: 0,
      weight: 700,
      style: 'normal',
    },
    fontSize: 14,
    underline: false,
    color: '#112233',
    lineSpans: [[
      { text: 'Bold ', color: '#112233', bold: true, italic: false },
      { text: 'Red', color: '#cc0000', bold: true, italic: false },
    ]],
  }

  let state = createPdfState()
  let savedBytes: Uint8Array
  try {
    withOperation(state, 'upsertBold', () => upsertTextAnnotation(state, boldInitial))
    savedBytes = savePdfBytes(state)
  } finally {
    destroyPdfState(state)
  }

  let reopened = createPdfState(savedBytes)
  let resavedBytes: Uint8Array
  try {
    const firstRead = readFirstTextRecordAndApFonts(reopened)
    assert.ok(firstRead.record.lineSpans, 'expected compacted lineSpans after reopen')
    assert.equal(firstRead.record.lineSpans[0]?.[0]?.bold, undefined, 'compactLineSpans should omit bold matching baseBold')
    assert.equal(firstRead.record.lineSpans[0]?.[1]?.bold, undefined, 'compactLineSpans should omit bold on colored span')

    const renderedHtml = renderLineSpansHtml(firstRead.record, 1, 3)
    assert.match(renderedHtml, /style="color:#112233;font-weight:700;font-style:normal">Bold <\/span>/)
    assert.match(renderedHtml, /style="color:#cc0000;font-weight:700;font-style:normal">Red<\/span>/)

    const editedRoot = parseRenderedSpansIntoRoot(renderedHtml)
    const extracted = extractEditedLineSpans(editedRoot as unknown as HTMLElement, firstRead.record.color, true, false)
    assert.deepEqual(extracted.lineSpans, [[
      { text: 'Bold ', color: '#112233', bold: true, italic: false },
      { text: 'Red', color: '#cc0000', bold: true, italic: false },
    ]])

    withOperation(reopened, 'reupsertBold', () => upsertTextAnnotation(reopened, {
      ...firstRead.record,
      text: extracted.text,
      lineSpans: extracted.lineSpans,
    }))
    resavedBytes = savePdfBytes(reopened)
  } finally {
    destroyPdfState(reopened)
  }

  const finalBoldState = createPdfState(resavedBytes)
  try {
    const finalRead = readFirstTextRecordAndApFonts(finalBoldState)
    assert.ok(finalRead.apFontNames.length > 0, 'expected font resources in bold /AP/N stream')
    assert.ok(
      finalRead.apFontNames.every((name) => /bold/i.test(name)),
      `expected bold appearance fonts after re-save, got: ${finalRead.apFontNames.join(', ')}`,
    )
    assert.ok(
      finalRead.stextFontNames.length > 0 && finalRead.stextFontNames.every((name) => /bold/i.test(name)),
      `expected bold structured text fonts after re-save, got: ${finalRead.stextFontNames.join(', ')}`,
    )
  } finally {
    destroyPdfState(finalBoldState)
  }

  // B. Compacted italic paragraph with a red colored span survives writeMetadata -> reopen -> render -> edit -> re-save.
  const italicInitial: PdfTextAnnotationRecord = {
    id: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
    type: 'text',
    pageIndex: 0,
    rect: { x: 0.1, y: 0.3, width: 0.7, height: 0.15 },
    text: 'Italic Red',
    font: {
      fontId: 'builtin:Helvetica-Oblique',
      familyName: 'Helvetica',
      faceIndex: 0,
      weight: 400,
      style: 'italic',
    },
    fontSize: 14,
    underline: false,
    color: '#112233',
    lineSpans: [[
      { text: 'Italic ', color: '#112233', bold: false, italic: true },
      { text: 'Red', color: '#cc0000', bold: false, italic: true },
    ]],
  }

  state = createPdfState()
  try {
    withOperation(state, 'upsertItalic', () => upsertTextAnnotation(state, italicInitial))
    savedBytes = savePdfBytes(state)
  } finally {
    destroyPdfState(state)
  }

  reopened = createPdfState(savedBytes)
  try {
    const firstRead = readFirstTextRecordAndApFonts(reopened)
    assert.ok(firstRead.record.lineSpans, 'expected compacted lineSpans after reopen')
    assert.equal(firstRead.record.lineSpans[0]?.[0]?.italic, undefined, 'compactLineSpans should omit italic matching baseItalic')
    assert.equal(firstRead.record.lineSpans[0]?.[1]?.italic, undefined, 'compactLineSpans should omit italic on colored span')

    const renderedHtml = renderLineSpansHtml(firstRead.record, 1, 3)
    assert.match(renderedHtml, /style="color:#112233;font-weight:400;font-style:italic">Italic <\/span>/)
    assert.match(renderedHtml, /style="color:#cc0000;font-weight:400;font-style:italic">Red<\/span>/)

    const editedRoot = parseRenderedSpansIntoRoot(renderedHtml)
    const extracted = extractEditedLineSpans(editedRoot as unknown as HTMLElement, firstRead.record.color, false, true)
    assert.deepEqual(extracted.lineSpans, [[
      { text: 'Italic ', color: '#112233', bold: false, italic: true },
      { text: 'Red', color: '#cc0000', bold: false, italic: true },
    ]])

    withOperation(reopened, 'reupsertItalic', () => upsertTextAnnotation(reopened, {
      ...firstRead.record,
      text: extracted.text,
      lineSpans: extracted.lineSpans,
    }))
    resavedBytes = savePdfBytes(reopened)
  } finally {
    destroyPdfState(reopened)
  }

  const finalItalicState = createPdfState(resavedBytes)
  try {
    const finalRead = readFirstTextRecordAndApFonts(finalItalicState)
    assert.ok(finalRead.apFontNames.length > 0, 'expected font resources in italic /AP/N stream')
    assert.ok(
      finalRead.apFontNames.every((name) => /italic|oblique/i.test(name)),
      `expected italic/oblique appearance fonts after re-save, got: ${finalRead.apFontNames.join(', ')}`,
    )
    assert.ok(
      finalRead.stextFontNames.length > 0 && finalRead.stextFontNames.every((name) => /italic|oblique/i.test(name)),
      `expected italic/oblique structured text fonts after re-save, got: ${finalRead.stextFontNames.join(', ')}`,
    )
  } finally {
    destroyPdfState(finalItalicState)
  }
}

async function main(): Promise<void> {
  const originalNode = globalThis.Node
  const originalHTMLElement = globalThis.HTMLElement
  ;(globalThis as unknown as { Node: typeof StubNode }).Node = StubNode
  ;(globalThis as unknown as { HTMLElement: typeof StubHTMLElement }).HTMLElement = StubHTMLElement

  try {
    // 1. renderLineSpansHtml falls back to baseRecord.font for unflagged spans while honoring explicit
    //    bold/italic overrides, custom colors, and data-space-pt / word-spacing.
    const html = renderLineSpansHtml(
      {
        ...baseRecord,
        text: 'Bold Regular Unflagged Italic',
        lineSpans: [[
          { text: 'Bold', color: '#aa0000', bold: true, italic: false },
          { text: ' ', color: '#112233', bold: false, italic: false, spaceWidthPt: 9.5 },
          { text: 'Regular', color: '#112233', bold: false, italic: false },
          { text: 'Unflagged' },
          { text: 'Italic', color: '#0055aa', bold: false, italic: true },
        ]],
      },
      1,
      3,
    )

    assert.match(html, /style="color:#aa0000;font-weight:700;font-style:normal">Bold<\/span>/)
    assert.match(html, /data-space-pt="9\.50" style="color:#112233;font-weight:400;font-style:normal;word-spacing:6\.50px"> <\/span>/)
    assert.match(html, /style="color:#112233;font-weight:400;font-style:normal">Regular<\/span>/)
    assert.match(html, /style="color:#112233;font-weight:700;font-style:italic">Unflagged<\/span>/)
    assert.match(html, /style="color:#0055aa;font-weight:400;font-style:italic">Italic<\/span>/)

    // 2. Round-trip inside a bold+italic parent container preserves explicit bold:false/italic:false
    //    while keeping base bold:true/italic:true on compacted unflagged spans.
    const roundTripRoot = parseRenderedSpansIntoRoot(html)
    const roundTrip = extractEditedLineSpans(roundTripRoot as unknown as HTMLElement, '#112233', true, true)
    assert.equal(roundTrip.text, 'Bold RegularUnflaggedItalic')
    assert.deepEqual(roundTrip.lineSpans, [[
      { text: 'Bold', color: '#aa0000', bold: true, italic: false },
      { text: ' ', color: '#112233', bold: false, italic: false, spaceWidthPt: 9.5 },
      { text: 'Regular', color: '#112233', bold: false, italic: false },
      { text: 'Unflagged', color: '#112233', bold: true, italic: true },
      { text: 'Italic', color: '#0055aa', bold: false, italic: true },
    ]])

    // 2b. Compacted bold paragraph (weight: 700, span.bold: undefined) with a colored span
    //     and an explicit span.bold: false override.
    const compactedBoldHtml = renderLineSpansHtml(
      {
        ...baseRecord,
        font: {
          fontId: 'builtin:Helvetica-Bold',
          familyName: 'Helvetica',
          faceIndex: 0,
          weight: 700,
          style: 'normal',
        },
        text: 'Lead Accent Normal',
        lineSpans: [[
          { text: 'Lead ' },
          { text: 'Accent', color: '#cc0000' },
          { text: ' Normal', bold: false },
        ]],
      },
      1,
      3,
    )
    assert.match(compactedBoldHtml, /style="color:#112233;font-weight:700;font-style:normal">Lead <\/span>/)
    assert.match(compactedBoldHtml, /style="color:#cc0000;font-weight:700;font-style:normal">Accent<\/span>/)
    assert.match(compactedBoldHtml, /style="color:#112233;font-weight:400;font-style:normal"> Normal<\/span>/)
    const compactedBoldExtracted = extractEditedLineSpans(
      parseRenderedSpansIntoRoot(compactedBoldHtml) as unknown as HTMLElement,
      '#112233',
      true,
      false,
    )
    assert.deepEqual(compactedBoldExtracted.lineSpans, [[
      { text: 'Lead ', color: '#112233', bold: true, italic: false },
      { text: 'Accent', color: '#cc0000', bold: true, italic: false },
      { text: ' Normal', color: '#112233', bold: false, italic: false },
    ]])

    // 2c. Compacted italic and oblique paragraphs (span.italic: undefined) with a colored span
    //     and an explicit span.italic: false override.
    for (const style of ['italic', 'oblique'] as const) {
      const compactedItalicHtml = renderLineSpansHtml(
        {
          ...baseRecord,
          font: {
            fontId: 'builtin:Helvetica-Oblique',
            familyName: 'Helvetica',
            faceIndex: 0,
            weight: 400,
            style,
          },
          text: 'Lead Accent Upright',
          lineSpans: [[
            { text: 'Lead ' },
            { text: 'Accent', color: '#cc0000' },
            { text: ' Upright', italic: false },
          ]],
        },
        1,
        3,
      )
      assert.match(compactedItalicHtml, /style="color:#112233;font-weight:400;font-style:italic">Lead <\/span>/)
      assert.match(compactedItalicHtml, /style="color:#cc0000;font-weight:400;font-style:italic">Accent<\/span>/)
      assert.match(compactedItalicHtml, /style="color:#112233;font-weight:400;font-style:normal"> Upright<\/span>/)
      const compactedItalicExtracted = extractEditedLineSpans(
        parseRenderedSpansIntoRoot(compactedItalicHtml) as unknown as HTMLElement,
        '#112233',
        false,
        true,
      )
      assert.deepEqual(compactedItalicExtracted.lineSpans, [[
        { text: 'Lead ', color: '#112233', bold: false, italic: true },
        { text: 'Accent', color: '#cc0000', bold: false, italic: true },
        { text: ' Upright', color: '#112233', bold: false, italic: false },
      ]])
    }

    // 3. Explicit B, STRONG, I, EM formatting continues to work unchanged.
    const semanticRoot = el(
      'div',
      undefined,
      el('b', undefined, 'B'),
      el('strong', undefined, 'Strong'),
      el('i', undefined, 'I'),
      el('em', undefined, 'Em'),
    )
    const semantic = extractEditedLineSpans(semanticRoot as unknown as HTMLElement, '#000000', false, false)
    assert.equal(semantic.text, 'BStrongIEm')
    assert.deepEqual(semantic.lineSpans, [[
      { text: 'BStrong', color: '#000000', bold: true, italic: false },
      { text: 'IEm', color: '#000000', bold: false, italic: true },
    ]])

    // 4. Chromium empty DIV block between two text blocks produces exactly one blank line.
    const emptyDivBlockRoot = el(
      'div',
      undefined,
      el('div', undefined, 'line1'),
      el('div', undefined, el('br')),
      el('div', undefined, 'line2'),
    )
    const emptyDivBlock = extractEditedLineSpans(emptyDivBlockRoot as unknown as HTMLElement, '#000000', false, false)
    assert.equal(emptyDivBlock.text, 'line1\n\nline2')
    assert.equal(emptyDivBlock.lineSpans.length, 3)
    assert.deepEqual(emptyDivBlock.lineSpans[1], [])

    // 5. Chromium empty P block between two text blocks produces exactly one blank line.
    const emptyPBlockRoot = el(
      'div',
      undefined,
      el('p', undefined, 'first'),
      el('p', undefined, el('br')),
      el('p', undefined, 'second'),
    )
    const emptyPBlock = extractEditedLineSpans(emptyPBlockRoot as unknown as HTMLElement, '#000000', false, false)
    assert.equal(emptyPBlock.text, 'first\n\nsecond')
    assert.equal(emptyPBlock.lineSpans.length, 3)

    // 6. Trailing-break DIV block before next block produces no phantom blank line.
    const trailingBrBlockRoot = el(
      'div',
      undefined,
      el('div', undefined, 'text', el('br')),
      el('div', undefined, 'next'),
    )
    const trailingBrBlock = extractEditedLineSpans(trailingBrBlockRoot as unknown as HTMLElement, '#000000', false, false)
    assert.equal(trailingBrBlock.text, 'text\nnext')
    assert.equal(trailingBrBlock.lineSpans.length, 2)

    // 7. Multiple consecutive BR elements inside a DIV skip only the final trailing BR.
    const multiBrInDivRoot = el(
      'div',
      undefined,
      el('div', undefined, 'line1', el('br'), el('br')),
      el('div', undefined, 'line2'),
    )
    const multiBrInDiv = extractEditedLineSpans(multiBrInDivRoot as unknown as HTMLElement, '#000000', false, false)
    assert.equal(multiBrInDiv.text, 'line1\n\nline2')
    assert.equal(multiBrInDiv.lineSpans.length, 3)

    // 8. Direct root BR sequences preserve every line break.
    const rootBrRoot = el('div', undefined, 'a', el('br'), el('br'), 'b')
    const rootBr = extractEditedLineSpans(rootBrRoot as unknown as HTMLElement, '#000000', false, false)
    assert.equal(rootBr.text, 'a\n\nb')
    assert.equal(rootBr.lineSpans.length, 3)

    // 9. Mid-block BR elements with following siblings preserve the line break.
    const midBlockBrRoot = el('div', undefined, el('div', undefined, 'a', el('br'), 'b'))
    const midBlockBr = extractEditedLineSpans(midBlockBrRoot as unknown as HTMLElement, '#000000', false, false)
    assert.equal(midBlockBr.text, 'a\nb')
    assert.equal(midBlockBr.lineSpans.length, 2)

    // 10. Full MuPDF roundtrip: writeMetadata -> save -> reopen -> renderLineSpansHtml -> extractEditedLineSpans -> re-save.
    await runMuPdfRoundtripChecks()

    console.log('test-pdf-inline-edit-dom: all assertions passed')
  } finally {
    ;(globalThis as unknown as { Node: typeof Node }).Node = originalNode
    ;(globalThis as unknown as { HTMLElement: typeof HTMLElement }).HTMLElement = originalHTMLElement
  }
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
