const SVG_NAMESPACE = 'http://www.w3.org/2000/svg'
const RENDERER_PRESERVED_SPACE_PAIR = /  /g
const LEADING_CJK_SPACE = /^ +(?=[㐀-鿿豈-﫿])/
const PRESENTATION_SPACE_SEQUENCE = / {2,}|^ (?=[㐀-鿿豈-﫿])/g
const CONSECUTIVE_SPACES = / {2,}/g

function isInsideSvg(element: Element | null): boolean {
  if (!element) return false
  if (element.namespaceURI === SVG_NAMESPACE) return true
  return typeof element.closest === 'function' && element.closest('svg') !== null
}

function isParagraphInitialTextNode(textNode: Text): boolean {
  const parent = textNode.parentElement
  if (!parent || parent.classList.contains('presentation-preserved-spaces')) {
    return false
  }
  if (parent.childNodes[0] !== textNode) {
    return false
  }
  return (
    parent.tagName === 'P'
    || Boolean(parent.parentElement && parent.parentElement.firstElementChild === parent)
  )
}

export function normalizeRenderedPresentationSpaces(root: HTMLElement): void {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
  const textNodes: Array<{ node: Text; normalizedText: string; isParagraphStart: boolean }> = []
  let node = walker.nextNode()

  while (node) {
    const textNode = node as Text
    const parent = textNode.parentElement
    if (!isInsideSvg(parent) && !parent?.classList.contains('presentation-preserved-spaces')) {
      const normalizedText = textNode.data.replace(RENDERER_PRESERVED_SPACE_PAIR, '  ')
      const isParagraphStart = isParagraphInitialTextNode(textNode)
      if (normalizedText !== textNode.data || (isParagraphStart && LEADING_CJK_SPACE.test(normalizedText))) {
        textNodes.push({ node: textNode, normalizedText, isParagraphStart })
      }
    }
    node = walker.nextNode()
  }

  for (const { node: textNode, normalizedText, isParagraphStart } of textNodes) {
    const fragment = document.createDocumentFragment()
    const spaceSequence = isParagraphStart ? PRESENTATION_SPACE_SEQUENCE : CONSECUTIVE_SPACES
    let cursor = 0

    for (const match of normalizedText.matchAll(spaceSequence)) {
      const index = match.index ?? 0
      if (index > cursor) fragment.append(normalizedText.slice(cursor, index))
      const spaces = document.createElement('span')
      spaces.className = 'presentation-preserved-spaces'
      spaces.textContent = ' '.repeat(match[0].length)
      fragment.append(spaces)
      cursor = index + match[0].length
    }

    if (cursor < normalizedText.length) fragment.append(normalizedText.slice(cursor))
    textNode.replaceWith(fragment)
  }

  // Some producers write a paragraph's indentation as a run containing only a
  // single space, split from the CJK text. A lone space run collapses to zero
  // width under white-space: normal (the renderer preserves runs of two or
  // more spaces), so wrap space-only runs at the start of a paragraph line
  // just like the other preserved space above.
  const leadingSpaceOnlyNode = /^ +$/
  const spaceWalker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
  const leadingSpaceNodes: Text[] = []
  let spaceNode = spaceWalker.nextNode()
  while (spaceNode) {
    const spaceTextNode = spaceNode as Text
    const parent = spaceTextNode.parentElement
    if (
      leadingSpaceOnlyNode.test(spaceTextNode.data)
      && parent
      && !isInsideSvg(parent)
      && !parent.classList.contains('presentation-preserved-spaces')
      && parent.childNodes.length === 1
      && parent.parentElement
      && parent.parentElement.firstElementChild === parent
    ) {
      leadingSpaceNodes.push(spaceTextNode)
    }
    spaceNode = spaceWalker.nextNode()
  }
  for (const spaceTextNode of leadingSpaceNodes) {
    const spaces = document.createElement('span')
    spaces.className = 'presentation-preserved-spaces'
    spaces.textContent = spaceTextNode.data
    spaceTextNode.replaceWith(spaces)
  }
}
