import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import type { PdfTextAnnotationRecord } from '../src/lightweight-office/pdf/mupdf-protocol'
import {
  extractClipboardPlainText,
  extractEditedLineSpans,
  normalizeClipboardLineEndings,
  renderLineSpansHtml,
} from '../src/lightweight-office/pdf/pdf-inline-edit-dom'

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

const originalNode = globalThis.Node
const originalHTMLElement = globalThis.HTMLElement
;(globalThis as unknown as { Node: typeof StubNode }).Node = StubNode
;(globalThis as unknown as { HTMLElement: typeof StubHTMLElement }).HTMLElement = StubHTMLElement

try {
  // 1. renderLineSpansHtml emits explicit font-weight:400 and font-style:normal for regular and unflagged spans,
  //    while preserving bold/italic, custom colors, and data-space-pt / word-spacing.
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
  assert.match(html, /style="color:#112233;font-weight:400;font-style:normal">Unflagged<\/span>/)
  assert.match(html, /style="color:#0055aa;font-weight:400;font-style:italic">Italic<\/span>/)

  // 2. Round-trip inside a bold+italic parent container preserves bold:false and italic:false on regular/unflagged spans.
  const roundTripRoot = parseRenderedSpansIntoRoot(html)
  const roundTrip = extractEditedLineSpans(roundTripRoot as unknown as HTMLElement, '#112233', true, true)
  assert.equal(roundTrip.text, 'Bold RegularUnflaggedItalic')
  assert.deepEqual(roundTrip.lineSpans, [[
    { text: 'Bold', color: '#aa0000', bold: true, italic: false },
    { text: ' ', color: '#112233', bold: false, italic: false, spaceWidthPt: 9.5 },
    { text: 'RegularUnflagged', color: '#112233', bold: false, italic: false },
    { text: 'Italic', color: '#0055aa', bold: false, italic: true },
  ]])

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

  // 10. 2x2 HTML table preserves tab separators between cells and newlines between rows.
  const table2x2Root = el(
    'div',
    undefined,
    el(
      'table',
      undefined,
      '\n  ',
      el(
        'tbody',
        undefined,
        '\n    ',
        el('tr', undefined, '\n      ', el('td', undefined, 'A'), '\n      ', el('td', undefined, 'B'), '\n    '),
        '\n    ',
        el('tr', undefined, '\n      ', el('td', undefined, 'C'), '\n      ', el('td', undefined, 'D'), '\n    '),
        '\n  ',
      ),
      '\n',
    ),
  )
  const table2x2 = extractEditedLineSpans(table2x2Root as unknown as HTMLElement, '#000000', false, false)
  assert.equal(table2x2.text, 'A\tB\nC\tD')
  assert.equal(table2x2.lineSpans.length, 2)

  // 11. Table with THEAD/TH + TBODY/TD and inline styled spans preserves styles and delimiters.
  const styledTableRoot = el(
    'div',
    undefined,
    el(
      'table',
      undefined,
      el('thead', undefined, el('tr', undefined, el('th', undefined, el('b', undefined, 'Col1')), el('th', undefined, 'Col2'))),
      el(
        'tbody',
        undefined,
        el(
          'tr',
          undefined,
          el('td', undefined, el('span', { style: { color: '#cc0000', fontStyle: 'italic' } }, 'RedItalic')),
          el('td', undefined, el('span', { style: { color: '#006600', fontWeight: '700' } }, 'GreenBold')),
        ),
      ),
    ),
  )
  const styledTable = extractEditedLineSpans(styledTableRoot as unknown as HTMLElement, '#111111', false, false)
  assert.equal(styledTable.text, 'Col1\tCol2\nRedItalic\tGreenBold')
  assert.deepEqual(styledTable.lineSpans, [
    [
      { text: 'Col1', color: '#111111', bold: true, italic: false },
      { text: '\tCol2', color: '#111111', bold: false, italic: false },
    ],
    [
      { text: 'RedItalic', color: '#cc0000', bold: false, italic: true },
      { text: '\t', color: '#111111', bold: false, italic: false },
      { text: 'GreenBold', color: '#006600', bold: true, italic: false },
    ],
  ])

  // 12. Unordered, ordered, and nested lists keep list items separated by newlines.
  const ulRoot = el(
    'div',
    undefined,
    el('ul', undefined, '\n  ', el('li', undefined, 'One'), '\n  ', el('li', undefined, 'Two'), '\n'),
  )
  const ulResult = extractEditedLineSpans(ulRoot as unknown as HTMLElement, '#000000', false, false)
  assert.equal(ulResult.text, 'One\nTwo')
  assert.equal(ulResult.lineSpans.length, 2)

  const olRoot = el(
    'div',
    undefined,
    el(
      'ol',
      undefined,
      el('li', undefined, 'First', el('ul', undefined, el('li', undefined, 'Nested'))),
      el('li', undefined, 'Second'),
    ),
  )
  const olResult = extractEditedLineSpans(olRoot as unknown as HTMLElement, '#000000', false, false)
  assert.equal(olResult.text, 'First\nNested\nSecond')
  assert.equal(olResult.lineSpans.length, 3)

  // 13. Headings (H1-H6), BLOCKQUOTE, and PRE act as block boundaries.
  const blocksRoot = el(
    'div',
    undefined,
    el('h1', undefined, 'Heading 1'),
    el('h2', undefined, 'Heading 2'),
    el('h6', undefined, 'Heading 6'),
    el('blockquote', undefined, 'Quoted'),
    el('pre', undefined, 'lineA\nlineB'),
  )
  const blocksResult = extractEditedLineSpans(blocksRoot as unknown as HTMLElement, '#000000', false, false)
  assert.equal(blocksResult.text, 'Heading 1\nHeading 2\nHeading 6\nQuoted\nlineA\nlineB')
  assert.equal(blocksResult.lineSpans.length, 6)

  // 14. SCRIPT and STYLE elements are skipped so non-visible markup never leaks.
  const scriptStyleRoot = el(
    'div',
    undefined,
    el('style', undefined, '.pdf { color: red; }'),
    el('script', undefined, 'window.evil = 1'),
    el('p', undefined, 'Visible'),
  )
  const scriptStyleResult = extractEditedLineSpans(scriptStyleRoot as unknown as HTMLElement, '#000000', false, false)
  assert.equal(scriptStyleResult.text, 'Visible')
  assert.equal(scriptStyleResult.lineSpans.length, 1)

  // 15. Empty TD cells and nested tables avoid trailing empty lines and duplicate consecutive newlines.
  const emptyCellsRoot = el(
    'div',
    undefined,
    el(
      'table',
      undefined,
      el('tr', undefined, el('td', undefined, 'A'), el('td', undefined), el('td', undefined, 'C')),
      el('tr', undefined, el('td', undefined)),
    ),
  )
  const emptyCellsResult = extractEditedLineSpans(emptyCellsRoot as unknown as HTMLElement, '#000000', false, false)
  assert.equal(emptyCellsResult.text, 'A\t\tC')
  assert.equal(emptyCellsResult.lineSpans.length, 1)

  const nestedTableRoot = el(
    'div',
    undefined,
    el(
      'table',
      undefined,
      el(
        'tr',
        undefined,
        el(
          'td',
          undefined,
          el(
            'table',
            undefined,
            el('tr', undefined, el('td', undefined, 'N1'), el('td', undefined, 'N2')),
            el('tr', undefined, el('td', undefined)),
          ),
        ),
      ),
      el('tr', undefined, el('td', undefined, 'After')),
    ),
  )
  const nestedTableResult = extractEditedLineSpans(nestedTableRoot as unknown as HTMLElement, '#000000', false, false)
  assert.equal(nestedTableResult.text, 'N1\tN2\nAfter')
  assert.equal(nestedTableResult.lineSpans.length, 2)

  // 16. Clipboard normalization handles CRLF/CR and falls back to text/html when text/plain is empty.
  assert.equal(normalizeClipboardLineEndings('a\r\nb\rc\nd'), 'a\nb\nc\nd')
  assert.equal(
    extractClipboardPlainText({
      getData(type: string) {
        if (type === 'text/plain') return 'Row1\r\nRow2\rRow3'
        return '<p>ignored</p>'
      },
    }),
    'Row1\nRow2\nRow3',
  )

  const originalDOMParser = globalThis.DOMParser
  class StubDOMParser {
    parseFromString(_html: string, _type: string) {
      return {
        body: el(
          'body',
          undefined,
          el('style', undefined, 'td { padding: 4px }'),
          el(
            'table',
            undefined,
            el('tr', undefined, el('td', undefined, 'A'), el('td', undefined, 'B')),
            el('tr', undefined, el('td', undefined, 'C'), el('td', undefined, 'D')),
          ),
        ),
      }
    }
  }
  ;(globalThis as unknown as { DOMParser: typeof StubDOMParser }).DOMParser = StubDOMParser
  try {
    const htmlFallback = extractClipboardPlainText({
      getData(type: string) {
        if (type === 'text/plain') return ''
        if (type === 'text/html') return '<table><tr><td>A</td><td>B</td></tr><tr><td>C</td><td>D</td></tr></table>'
        return ''
      },
    })
    assert.equal(htmlFallback, 'A\tB\nC\tD')
  } finally {
    ;(globalThis as unknown as { DOMParser: typeof DOMParser }).DOMParser = originalDOMParser
  }

  // 17. PdfAnnotationText binds onPaste with preventDefault, plain-text insertion, fallback, and onInput notification.
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
  const annotationTextSrc = fs.readFileSync(
    path.join(repoRoot, 'src', 'lightweight-office', 'editors', 'PdfAnnotationText.tsx'),
    'utf8',
  )
  assert.match(annotationTextSrc, /onPaste=\{\(event\)\s*=>\s*\{/)
  assert.match(annotationTextSrc, /event\.preventDefault\(\)/)
  assert.match(annotationTextSrc, /extractClipboardPlainText\(/)
  assert.match(annotationTextSrc, /execCommand\('insertText',\s*false,\s*text\)/)
  assert.match(annotationTextSrc, /window\.getSelection\(\)/)
  assert.match(annotationTextSrc, /onInput\(annotation\.id\)/)

  console.log('test-pdf-inline-edit-dom: all assertions passed')
} finally {
  ;(globalThis as unknown as { Node: typeof Node }).Node = originalNode
  ;(globalThis as unknown as { HTMLElement: typeof HTMLElement }).HTMLElement = originalHTMLElement
}
