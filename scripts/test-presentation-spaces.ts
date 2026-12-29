import assert from 'node:assert/strict'
import { normalizeRenderedPresentationSpaces } from '../src/lightweight-office/utils/presentation-spaces'

type MockNode = MockText | MockElement | MockDocumentFragment

class MockText {
  readonly nodeType = 3
  data: string
  parentElement: MockElement | null = null

  constructor(data: string) {
    this.data = data
  }

  get textContent(): string {
    return this.data
  }

  replaceWith(...nodes: Array<MockNode | string>): void {
    const parent = this.parentElement
    if (!parent) return
    const index = parent.childNodes.indexOf(this)
    if (index === -1) return

    const expanded: Array<MockText | MockElement> = []
    for (const item of nodes) {
      if (typeof item === 'string') {
        expanded.push(new MockText(item))
      } else if (item instanceof MockDocumentFragment) {
        expanded.push(...item.childNodes)
        item.childNodes.length = 0
      } else {
        expanded.push(item)
      }
    }

    for (const child of expanded) {
      child.parentElement = parent
    }
    this.parentElement = null
    parent.childNodes.splice(index, 1, ...expanded)
  }
}

class MockDocumentFragment {
  readonly nodeType = 11
  readonly childNodes: Array<MockText | MockElement> = []

  append(...nodes: Array<MockText | MockElement | string>): void {
    for (const node of nodes) {
      if (typeof node === 'string') {
        this.childNodes.push(new MockText(node))
      } else {
        this.childNodes.push(node)
      }
    }
  }
}

const HTML_NAMESPACE = 'http://www.w3.org/1999/xhtml'
const SVG_NAMESPACE = 'http://www.w3.org/2000/svg'

class MockElement {
  readonly nodeType = 1
  readonly tagName: string
  readonly namespaceURI: string
  className = ''
  parentElement: MockElement | null = null
  readonly childNodes: Array<MockText | MockElement> = []

  constructor(tagName: string, namespaceURI = HTML_NAMESPACE) {
    this.tagName = tagName.toUpperCase()
    this.namespaceURI = namespaceURI
  }

  closest(selector: string): MockElement | null {
    const targetTag = selector.trim().toUpperCase()
    let current: MockElement | null = this
    while (current) {
      if (current.tagName === targetTag) return current
      current = current.parentElement
    }
    return null
  }

  get classList(): { contains: (token: string) => boolean } {
    return {
      contains: (token: string) => this.className.split(/\s+/).filter(Boolean).includes(token),
    }
  }

  get firstElementChild(): MockElement | null {
    for (const child of this.childNodes) {
      if (child instanceof MockElement) return child
    }
    return null
  }

  get textContent(): string {
    return this.childNodes.map((child) => child.textContent).join('')
  }

  set textContent(value: string) {
    for (const child of this.childNodes) {
      child.parentElement = null
    }
    this.childNodes.length = 0
    if (value.length > 0) {
      this.appendChild(new MockText(value))
    }
  }

  appendChild<T extends MockText | MockElement>(child: T): T {
    child.parentElement = this
    this.childNodes.push(child)
    return child
  }

  querySelectorAllByClass(className: string): MockElement[] {
    const matches: MockElement[] = []
    const visit = (el: MockElement) => {
      for (const child of el.childNodes) {
        if (child instanceof MockElement) {
          if (child.classList.contains(className)) {
            matches.push(child)
          }
          visit(child)
        }
      }
    }
    visit(this)
    return matches
  }
}

function collectTextNodes(root: MockElement): MockText[] {
  const result: MockText[] = []
  const visit = (el: MockElement) => {
    for (const child of el.childNodes) {
      if (child instanceof MockText) {
        result.push(child)
      } else {
        visit(child)
      }
    }
  }
  visit(root)
  return result
}

function withMockDom<T>(fn: () => T): T {
  const prevDocument = globalThis.document
  const prevNodeFilter = globalThis.NodeFilter

  const mockDocument = {
    createTreeWalker(root: MockElement, whatToShow: number) {
      const nodes = whatToShow === 4 ? collectTextNodes(root) : []
      let index = 0
      return {
        nextNode() {
          if (index >= nodes.length) return null
          return nodes[index++]
        },
      }
    },
    createDocumentFragment() {
      return new MockDocumentFragment()
    },
    createElement(tagName: string) {
      return new MockElement(tagName)
    },
  }

  Object.defineProperty(globalThis, 'document', {
    value: mockDocument,
    configurable: true,
    writable: true,
  })
  Object.defineProperty(globalThis, 'NodeFilter', {
    value: { SHOW_TEXT: 4 },
    configurable: true,
    writable: true,
  })

  try {
    return fn()
  } finally {
    if (prevDocument === undefined) {
      Reflect.deleteProperty(globalThis, 'document')
    } else {
      Object.defineProperty(globalThis, 'document', {
        value: prevDocument,
        configurable: true,
        writable: true,
      })
    }
    if (prevNodeFilter === undefined) {
      Reflect.deleteProperty(globalThis, 'NodeFilter')
    } else {
      Object.defineProperty(globalThis, 'NodeFilter', {
        value: prevNodeFilter,
        configurable: true,
        writable: true,
      })
    }
  }
}

function renderRun(text: string): { root: MockElement; run: MockElement } {
  const root = new MockElement('div')
  const paragraph = root.appendChild(new MockElement('p'))
  const run = paragraph.appendChild(new MockElement('span'))
  run.appendChild(new MockText(text))
  return { root, run }
}

function testConsecutiveSpacePairs() {
  const cases = [
    { label: '2 spaces', rendered: 'A \u00a0B', expectedSpaces: '  ', expectedText: 'A  B' },
    { label: '3 spaces', rendered: 'A \u00a0 B', expectedSpaces: '   ', expectedText: 'A   B' },
    { label: '4 spaces', rendered: 'A \u00a0 \u00a0B', expectedSpaces: '    ', expectedText: 'A    B' },
  ]

  withMockDom(() => {
    for (const testCase of cases) {
      const { root } = renderRun(testCase.rendered)
      normalizeRenderedPresentationSpaces(root as unknown as HTMLElement)

      const spans = root.querySelectorAllByClass('presentation-preserved-spaces')
      assert.equal(spans.length, 1, `${testCase.label}: expected 1 preserved-spaces span`)
      assert.equal(spans[0].textContent, testCase.expectedSpaces, `${testCase.label}: expected exact ASCII space count`)
      assert.equal(root.textContent, testCase.expectedText, `${testCase.label}: expected normalized text`)
      assert.equal(root.textContent.includes('\u00a0'), false, `${testCase.label}: expected no unintended NBSP`)
    }
  })
}

function testLeadingAndTrailingSpaces() {
  withMockDom(() => {
    const { root: leadingRoot } = renderRun(' \u00a0hello')
    normalizeRenderedPresentationSpaces(leadingRoot as unknown as HTMLElement)
    const leadingSpans = leadingRoot.querySelectorAllByClass('presentation-preserved-spaces')
    assert.equal(leadingSpans.length, 1)
    assert.equal(leadingSpans[0].textContent, '  ')
    assert.equal(leadingRoot.textContent, '  hello')
    assert.equal(leadingRoot.textContent.includes('\u00a0'), false)

    const { root: trailingRoot } = renderRun('hello \u00a0')
    normalizeRenderedPresentationSpaces(trailingRoot as unknown as HTMLElement)
    const trailingSpans = trailingRoot.querySelectorAllByClass('presentation-preserved-spaces')
    assert.equal(trailingSpans.length, 1)
    assert.equal(trailingSpans[0].textContent, '  ')
    assert.equal(trailingRoot.textContent, 'hello  ')
    assert.equal(trailingRoot.textContent.includes('\u00a0'), false)

    const { root: bothRoot } = renderRun(' \u00a0 hello \u00a0 ')
    normalizeRenderedPresentationSpaces(bothRoot as unknown as HTMLElement)
    const bothSpans = bothRoot.querySelectorAllByClass('presentation-preserved-spaces')
    assert.equal(bothSpans.length, 2)
    assert.equal(bothSpans[0].textContent, '   ')
    assert.equal(bothSpans[1].textContent, '   ')
    assert.equal(bothRoot.textContent, '   hello   ')
    assert.equal(bothRoot.textContent.includes('\u00a0'), false)
  })
}

function testStandaloneNbspPreserved() {
  withMockDom(() => {
    const standaloneSamples = ['Bonjour\u00a0!', '\u00a0leading', '100\u00a0%']
    for (const sample of standaloneSamples) {
      const { root } = renderRun(sample)
      normalizeRenderedPresentationSpaces(root as unknown as HTMLElement)

      const spans = root.querySelectorAllByClass('presentation-preserved-spaces')
      assert.equal(spans.length, 0, `expected no preserved-spaces span for "${sample}"`)
      assert.equal(root.textContent, sample)
    }

    const { root: mixedRoot } = renderRun('Bonjour\u00a0! \u00a0suite')
    normalizeRenderedPresentationSpaces(mixedRoot as unknown as HTMLElement)
    const mixedSpans = mixedRoot.querySelectorAllByClass('presentation-preserved-spaces')
    assert.equal(mixedSpans.length, 1)
    assert.equal(mixedSpans[0].textContent, '  ')
    assert.equal(mixedRoot.textContent, 'Bonjour\u00a0!  suite')
  })
}

function testSingleSpacesAndLeadingCjk() {
  withMockDom(() => {
    const { root: singleSpaceRoot } = renderRun('hello world')
    normalizeRenderedPresentationSpaces(singleSpaceRoot as unknown as HTMLElement)
    assert.equal(singleSpaceRoot.querySelectorAllByClass('presentation-preserved-spaces').length, 0)
    assert.equal(singleSpaceRoot.textContent, 'hello world')

    const { root: cjkRoot } = renderRun(' 你好')
    normalizeRenderedPresentationSpaces(cjkRoot as unknown as HTMLElement)
    const cjkSpans = cjkRoot.querySelectorAllByClass('presentation-preserved-spaces')
    assert.equal(cjkSpans.length, 1)
    assert.equal(cjkSpans[0].textContent, ' ')
    assert.equal(cjkRoot.textContent, ' 你好')

    const splitRoot = new MockElement('div')
    const paragraph = splitRoot.appendChild(new MockElement('p'))
    const leadingRun = paragraph.appendChild(new MockElement('span'))
    leadingRun.appendChild(new MockText(' '))
    const textRun = paragraph.appendChild(new MockElement('span'))
    textRun.appendChild(new MockText('你好'))
    normalizeRenderedPresentationSpaces(splitRoot as unknown as HTMLElement)
    const splitSpans = splitRoot.querySelectorAllByClass('presentation-preserved-spaces')
    assert.equal(splitSpans.length, 1)
    assert.equal(splitSpans[0].textContent, ' ')
    assert.equal(splitRoot.textContent, ' 你好')
    const directParagraphRoot = new MockElement('div')
    const directParagraph = directParagraphRoot.appendChild(new MockElement('p'))
    directParagraph.appendChild(new MockText(' 你好'))
    normalizeRenderedPresentationSpaces(directParagraphRoot as unknown as HTMLElement)
    const directSpans = directParagraphRoot.querySelectorAllByClass('presentation-preserved-spaces')
    assert.equal(directSpans.length, 1)
    assert.equal(directSpans[0].textContent, ' ')
    assert.equal(directParagraphRoot.textContent, ' 你好')

    // Idempotency: re-running on already normalized DOM should not double-wrap.
    normalizeRenderedPresentationSpaces(cjkRoot as unknown as HTMLElement)
    assert.equal(cjkRoot.querySelectorAllByClass('presentation-preserved-spaces').length, 1)
    assert.equal(cjkRoot.textContent, ' 你好')
  })
}

function testSvgSubtreeSkipped() {
  withMockDom(() => {
    const root = new MockElement('div')
    const svg = root.appendChild(new MockElement('svg', SVG_NAMESPACE))

    const textConsecutive = svg.appendChild(new MockElement('text', SVG_NAMESPACE))
    textConsecutive.appendChild(new MockText('A \u00a0B'))

    const textLeadingCjk = svg.appendChild(new MockElement('text', SVG_NAMESPACE))
    textLeadingCjk.appendChild(new MockText(' 你好'))

    const curvedText = svg.appendChild(new MockElement('text', SVG_NAMESPACE))
    const textPath = curvedText.appendChild(new MockElement('textPath', SVG_NAMESPACE))
    textPath.appendChild(new MockText(' 曲线 \u00a0文字'))

    const splitSvgText = svg.appendChild(new MockElement('text', SVG_NAMESPACE))
    const leadingTspan = splitSvgText.appendChild(new MockElement('tspan', SVG_NAMESPACE))
    leadingTspan.appendChild(new MockText(' '))
    const bodyTspan = splitSvgText.appendChild(new MockElement('tspan', SVG_NAMESPACE))
    bodyTspan.appendChild(new MockText('图表'))

    normalizeRenderedPresentationSpaces(root as unknown as HTMLElement)

    assert.equal(
      root.querySelectorAllByClass('presentation-preserved-spaces').length,
      0,
      'SVG subtree should never receive .presentation-preserved-spaces spans',
    )
    assert.equal(textConsecutive.childNodes.length, 1)
    assert.equal(textConsecutive.childNodes[0] instanceof MockText, true)
    assert.equal(textConsecutive.textContent, 'A \u00a0B')

    assert.equal(textLeadingCjk.childNodes.length, 1)
    assert.equal(textLeadingCjk.childNodes[0] instanceof MockText, true)
    assert.equal(textLeadingCjk.textContent, ' 你好')

    assert.equal(textPath.childNodes.length, 1)
    assert.equal(textPath.childNodes[0] instanceof MockText, true)
    assert.equal(textPath.textContent, ' 曲线 \u00a0文字')

    assert.equal(leadingTspan.childNodes.length, 1)
    assert.equal(leadingTspan.childNodes[0] instanceof MockText, true)
    assert.equal(leadingTspan.textContent, ' ')
  })
}

function testNonInitialCjkRunDoesNotWrapSingleSpace() {
  withMockDom(() => {
    const root = new MockElement('div')
    const paragraph = root.appendChild(new MockElement('p'))
    const firstRun = paragraph.appendChild(new MockElement('span'))
    firstRun.appendChild(new MockText('Hello'))
    const secondRun = paragraph.appendChild(new MockElement('span'))
    secondRun.appendChild(new MockText(' 世界'))

    normalizeRenderedPresentationSpaces(root as unknown as HTMLElement)

    assert.equal(
      root.querySelectorAllByClass('presentation-preserved-spaces').length,
      0,
      'non-initial run leading single space before CJK should not be wrapped',
    )
    assert.equal(secondRun.childNodes.length, 1)
    assert.equal(secondRun.childNodes[0] instanceof MockText, true)
    assert.equal(root.textContent, 'Hello 世界')
  })
}

function testNonInitialCjkRunWrapsOnlyConsecutiveSpaces() {
  withMockDom(() => {
    const root = new MockElement('div')
    const paragraph = root.appendChild(new MockElement('p'))
    const firstRun = paragraph.appendChild(new MockElement('span'))
    firstRun.appendChild(new MockText('Hello'))
    const secondRun = paragraph.appendChild(new MockElement('span'))
    secondRun.appendChild(new MockText(' 世界 \u00a0测试'))

    normalizeRenderedPresentationSpaces(root as unknown as HTMLElement)

    const spans = root.querySelectorAllByClass('presentation-preserved-spaces')
    assert.equal(
      spans.length,
      1,
      'non-initial run should wrap only consecutive spaces, not the leading single space',
    )
    assert.equal(spans[0].textContent, '  ')
    assert.equal(secondRun.childNodes[0] instanceof MockText, true)
    assert.equal(secondRun.childNodes[0].textContent, ' 世界')
    assert.equal(root.textContent, 'Hello 世界  测试')
    assert.equal(root.textContent.includes('\u00a0'), false)
  })
}

testConsecutiveSpacePairs()
testLeadingAndTrailingSpaces()
testStandaloneNbspPreserved()
testSingleSpacesAndLeadingCjk()
testSvgSubtreeSkipped()
testNonInitialCjkRunDoesNotWrapSingleSpace()
testNonInitialCjkRunWrapsOnlyConsecutiveSpaces()
console.log('normalizeRenderedPresentationSpaces: all assertions passed')
