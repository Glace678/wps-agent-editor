import assert from 'node:assert/strict'
import type { PdfTextAnnotationRecord } from '../src/lightweight-office/pdf/mupdf-protocol'
import { extractEditedLineSpans, renderLineSpansHtml, samplePageBackgroundColor } from '../src/lightweight-office/pdf/pdf-inline-edit-dom'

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

  // 10. samplePageBackgroundColor supports HTMLCanvasElement & HTMLImageElement and always zeros its temporary canvas in finally.
  const origDoc = Object.getOwnPropertyDescriptor(globalThis, 'document')
  try {
    const tempCanvases: Array<{ width: number; height: number }> = []
    let throwOnGetImageData = false
    Object.defineProperty(globalThis, 'document', {
      configurable: true,
      value: {
        createElement(tag: string) {
          assert.equal(tag, 'canvas')
          const stub = {
            width: 0,
            height: 0,
            getContext() {
              return {
                drawImage() {},
                getImageData(_x: number, _y: number, w: number, h: number) {
                  if (throwOnGetImageData) throw new Error('tainted canvas')
                  const data = new Uint8ClampedArray(w * h * 4)
                  for (let i = 0; i < data.length; i += 4) {
                    data[i] = 0xfe
                    data[i + 1] = 0xf3
                    data[i + 2] = 0xc7
                    data[i + 3] = 255
                  }
                  return { data }
                },
              }
            },
          }
          tempCanvases.push(stub)
          return stub
        },
      },
    })
    const fakeCanvasSource = { width: 400, height: 600, getContext: () => null } as unknown as HTMLCanvasElement
    const sampledFromCanvas = samplePageBackgroundColor(fakeCanvasSource, { x: 0.1, y: 0.1, width: 0.4, height: 0.1 })
    assert.equal(sampledFromCanvas, '#fef3c7')
    assert.equal(tempCanvases.length, 1)
    assert.equal(tempCanvases[0]!.width, 0, 'temporary sampling canvas width must be zeroed in finally')
    assert.equal(tempCanvases[0]!.height, 0, 'temporary sampling canvas height must be zeroed in finally')

    const fakeImgSource = { complete: true, naturalWidth: 400, naturalHeight: 600 } as unknown as HTMLImageElement
    const sampledFromImg = samplePageBackgroundColor(fakeImgSource, { x: 0.1, y: 0.1, width: 0.4, height: 0.1 })
    assert.equal(sampledFromImg, '#fef3c7')
    assert.equal(tempCanvases[1]!.width, 0)
    assert.equal(tempCanvases[1]!.height, 0)

    throwOnGetImageData = true
    const sampledOnError = samplePageBackgroundColor(fakeCanvasSource, { x: 0.1, y: 0.1, width: 0.4, height: 0.1 })
    assert.equal(sampledOnError, '#ffffff')
    assert.equal(tempCanvases[2]!.width, 0, 'temporary sampling canvas width must be zeroed even on error')
    assert.equal(tempCanvases[2]!.height, 0, 'temporary sampling canvas height must be zeroed even on error')
  } finally {
    if (origDoc) Object.defineProperty(globalThis, 'document', origDoc)
    else Reflect.deleteProperty(globalThis, 'document')
  }

  console.log('test-pdf-inline-edit-dom: all assertions passed')
} finally {
  ;(globalThis as unknown as { Node: typeof Node }).Node = originalNode
  ;(globalThis as unknown as { HTMLElement: typeof HTMLElement }).HTMLElement = originalHTMLElement
}
