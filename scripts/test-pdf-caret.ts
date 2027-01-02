import assert from 'node:assert/strict'
import { placeCaretAtPoint } from '../src/lightweight-office/pdf/pdf-caret'

type Rotation = 0 | 90 | 180 | 270

interface MockRect {
  left: number
  top: number
  width: number
  height: number
  right: number
  bottom: number
}

interface MockTextNode {
  nodeType: number
  textContent: string
  lineIndex: number
}

interface MockCaretPosition {
  offsetNode: unknown
  offset: number
}

interface MockRangeResult {
  startContainer: unknown
  startOffset: number
}

interface MockEnvOptions {
  lines: string[]
  box: MockRect
  getCaretRect: (node: MockTextNode, offset: number) => MockRect
  caretPositionFromPoint?: (x: number, y: number) => MockCaretPosition | null
  caretRangeFromPoint?: (x: number, y: number) => MockRangeResult | null
}

function makeRect(left: number, top: number, width: number, height: number): MockRect {
  return {
    left,
    top,
    width,
    height,
    right: left + width,
    bottom: top + height,
  }
}

function createMockEnvironment(options: MockEnvOptions) {
  const nodes: MockTextNode[] = options.lines.map((text, lineIndex) => ({
    nodeType: 3,
    textContent: text,
    lineIndex,
  }))

  let collapsed: { node: unknown; offset: number } | null = null
  let collapseCount = 0

  const selection = {
    collapse(node: unknown, offset: number) {
      collapsed = { node, offset }
      collapseCount += 1
    },
  }

  const doc = {
    getSelection() {
      return selection
    },
    caretPositionFromPoint: options.caretPositionFromPoint,
    caretRangeFromPoint: options.caretRangeFromPoint,
    createRange() {
      let currentNode: MockTextNode | null = null
      let currentOffset = 0
      return {
        setStart(node: MockTextNode, offset: number) {
          currentNode = node
          currentOffset = offset
        },
        collapse(_toStart?: boolean) {
          // Collapsed caret probe
        },
        getBoundingClientRect(): MockRect {
          if (!currentNode) {
            return makeRect(0, 0, 0, 0)
          }
          return options.getCaretRect(currentNode, currentOffset)
        },
      }
    },
    createTreeWalker(_root: unknown, whatToShow: number) {
      assert.equal(whatToShow, 4, 'TreeWalker must request NodeFilter.SHOW_TEXT (4)')
      let index = 0
      return {
        nextNode(): MockTextNode | null {
          if (index >= nodes.length) {
            return null
          }
          const node = nodes[index] ?? null
          index += 1
          return node
        },
      }
    },
  }

  const element = {
    ownerDocument: doc,
    getBoundingClientRect(): MockRect {
      return options.box
    },
    contains(target: unknown): boolean {
      return target === element || nodes.includes(target as MockTextNode)
    },
  }

  return {
    element: element as unknown as HTMLElement,
    nodes,
    getCollapsed: () => collapsed,
    getCollapseCount: () => collapseCount,
  }
}

/**
 * Computes screen-space collapsed caret geometry matching
 * `buildRotatedTextViewportStyle` in `PdfAnnotationText.tsx`.
 */
function buildRotatedLayout(
  rotation: Rotation,
  lines: string[],
  caretCrossSize = 0,
) {
  const lineHeight = 20
  const charAdvance = 10
  const boxLeft = 100
  const boxTop = 200
  const maxChars = Math.max(1, ...lines.map((line) => line.length))
  const localWidth = (maxChars + 4) * charAdvance
  const localHeight = lines.length * lineHeight
  const swapped = rotation === 90 || rotation === 270
  const boxWidth = swapped ? localHeight : localWidth
  const boxHeight = swapped ? localWidth : localHeight
  const box = makeRect(boxLeft, boxTop, boxWidth, boxHeight)

  function caretRectFor(lineIndex: number, offset: number): MockRect {
    const lx = offset * charAdvance
    const ly0 = lineIndex * lineHeight
    const ly1 = (lineIndex + 1) * lineHeight

    if (rotation === 0) {
      return makeRect(boxLeft + lx, boxTop + ly0, caretCrossSize, lineHeight)
    }
    if (rotation === 180) {
      return makeRect(
        boxLeft + localWidth - lx,
        boxTop + localHeight - ly1,
        caretCrossSize,
        lineHeight,
      )
    }
    if (rotation === 90) {
      return makeRect(
        boxLeft + boxWidth - ly1,
        boxTop + lx,
        lineHeight,
        caretCrossSize,
      )
    }
    // 270°
    return makeRect(
      boxLeft + ly0,
      boxTop + boxHeight - lx,
      lineHeight,
      caretCrossSize,
    )
  }

  function pointFor(lineIndex: number, offset: number, lineBiasPx = 0, charBiasPx = 0): { x: number; y: number } {
    const rect = caretRectFor(lineIndex, offset)
    if (swapped) {
      return {
        x: rect.left + rect.width / 2 + lineBiasPx,
        y: rect.top + rect.height / 2 + charBiasPx,
      }
    }
    return {
      x: rect.left + charBiasPx,
      y: rect.top + rect.height / 2 + lineBiasPx,
    }
  }

  return { box, caretRectFor, pointFor }
}

function runWithNodeFilter(fn: () => void): void {
  const target = globalThis as { NodeFilter?: { SHOW_TEXT: number } }
  const hadNodeFilter = Object.prototype.hasOwnProperty.call(target, 'NodeFilter')
  const previousNodeFilter = target.NodeFilter
  target.NodeFilter = { SHOW_TEXT: 4 }
  try {
    fn()
  } finally {
    if (hadNodeFilter) {
      target.NodeFilter = previousNodeFilter
    } else {
      delete target.NodeFilter
    }
  }
}

runWithNodeFilter(() => {
  // 1. 0° and 180° horizontal text controls
  for (const rotation of [0, 180] as const) {
    const lines = ['HelloWorld', 'Hi', 'Testing123']
    const layout = buildRotatedLayout(rotation, lines, 0)
    const env = createMockEnvironment({
      lines,
      box: layout.box,
      getCaretRect: (node, offset) => layout.caretRectFor(node.lineIndex, offset),
    })

    const p0 = layout.pointFor(0, 5, 1, 2)
    placeCaretAtPoint(env.element, p0.x, p0.y)
    assert.deepEqual(
      env.getCollapsed(),
      { node: env.nodes[0], offset: 5 },
      `${rotation}° control: click on line 0 offset 5`,
    )

    const p2 = layout.pointFor(2, 7, -2, 1)
    placeCaretAtPoint(env.element, p2.x, p2.y)
    assert.deepEqual(
      env.getCollapsed(),
      { node: env.nodes[2], offset: 7 },
      `${rotation}° control: click on line 2 offset 7`,
    )

    // Trailing whitespace click on shorter line 1 ('Hi', length 2) at offset 8 position
    const pTrailing = layout.pointFor(1, 8, 0, 0)
    placeCaretAtPoint(env.element, pTrailing.x, pTrailing.y)
    assert.deepEqual(
      env.getCollapsed(),
      { node: env.nodes[1], offset: 2 },
      `${rotation}° control: trailing whitespace on short line must stay on line 1 end`,
    )
  }

  // 2. 90° and 270° rotated text with exact height = 0
  for (const rotation of [90, 270] as const) {
    const lines = ['AlphaBeta', 'Gamma', 'DeltaEpsilon']
    const layout = buildRotatedLayout(rotation, lines, 0)
    const env = createMockEnvironment({
      lines,
      box: layout.box,
      getCaretRect: (node, offset) => layout.caretRectFor(node.lineIndex, offset),
    })

    const p0 = layout.pointFor(0, 4, 2, 1)
    placeCaretAtPoint(env.element, p0.x, p0.y)
    assert.deepEqual(
      env.getCollapsed(),
      { node: env.nodes[0], offset: 4 },
      `${rotation}° exact height=0: click on line 0 offset 4 must not return null`,
    )

    const p1 = layout.pointFor(1, 3, -3, -2)
    placeCaretAtPoint(env.element, p1.x, p1.y)
    assert.deepEqual(
      env.getCollapsed(),
      { node: env.nodes[1], offset: 3 },
      `${rotation}° exact height=0: click on line 1 offset 3`,
    )

    const p2 = layout.pointFor(2, 9, 1, 2)
    placeCaretAtPoint(env.element, p2.x, p2.y)
    assert.deepEqual(
      env.getCollapsed(),
      { node: env.nodes[2], offset: 9 },
      `${rotation}° exact height=0: click on line 2 offset 9`,
    )
  }

  // 3. 90° and 270° rotated text with sub-pixel height = 0.01 (no cross-line jump)
  for (const rotation of [90, 270] as const) {
    const lines = ['FirstLineText', 'SecondLine', 'ThirdLineText']
    const layout = buildRotatedLayout(rotation, lines, 0.01)
    const env = createMockEnvironment({
      lines,
      box: layout.box,
      getCaretRect: (node, offset) => layout.caretRectFor(node.lineIndex, offset),
    })

    for (const [lineIndex, offset] of [[0, 6], [1, 5], [2, 8]] as const) {
      const pt = layout.pointFor(lineIndex, offset, 3, 2)
      placeCaretAtPoint(env.element, pt.x, pt.y)
      assert.deepEqual(
        env.getCollapsed(),
        { node: env.nodes[lineIndex], offset },
        `${rotation}° sub-pixel height=0.01: click on line ${lineIndex} offset ${offset} must not jump lines`,
      )
    }
  }

  // 4. Long/short line trailing whitespace click in 90° and 270° (both height=0 and height=0.01)
  for (const rotation of [90, 270] as const) {
    for (const caretHeight of [0, 0.01]) {
      const lines = ['LongFirstLineText', 'Hi', 'LongThirdLineText']
      const layout = buildRotatedLayout(rotation, lines, caretHeight)
      const env = createMockEnvironment({
        lines,
        box: layout.box,
        getCaretRect: (node, offset) => layout.caretRectFor(node.lineIndex, offset),
      })

      // Click in line 1's column, far past 'Hi' (at offset 12's character-axis position)
      const trailing = layout.pointFor(1, 12, 0, 0)
      placeCaretAtPoint(env.element, trailing.x, trailing.y)
      assert.deepEqual(
        env.getCollapsed(),
        { node: env.nodes[1], offset: 2 },
        `${rotation}° (h=${caretHeight}): trailing click past short line must stay at line 1 end instead of jumping to adjacent long line`,
      )
    }
  }

  // 5. clientY === undefined fallback in 0°, 90°, and 270°
  {
    const lines = ['ABCDEFG']
    const layout0 = buildRotatedLayout(0, lines, 0)
    const env0 = createMockEnvironment({
      lines,
      box: layout0.box,
      getCaretRect: (node, offset) => layout0.caretRectFor(node.lineIndex, offset),
    })
    const pt0 = layout0.pointFor(0, 4)
    placeCaretAtPoint(env0.element, pt0.x, undefined)
    assert.deepEqual(
      env0.getCollapsed(),
      { node: env0.nodes[0], offset: 4 },
      '0° with clientY=undefined must still match nearest X offset',
    )

    for (const rotation of [90, 270] as const) {
      const multiLines = ['LineZero', 'LineOne', 'LineTwo']
      const layout = buildRotatedLayout(rotation, multiLines, 0)
      const env = createMockEnvironment({
        lines: multiLines,
        box: layout.box,
        getCaretRect: (node, offset) => layout.caretRectFor(node.lineIndex, offset),
      })

      for (const lineIndex of [0, 1, 2]) {
        const pt = layout.pointFor(lineIndex, 0)
        placeCaretAtPoint(env.element, pt.x, undefined)
        const result = env.getCollapsed()
        assert.ok(result !== null, `${rotation}° with clientY=undefined must select a caret (no NaN)`)
        assert.equal(
          result.node,
          env.nodes[lineIndex],
          `${rotation}° with clientY=undefined must preserve X line-axis weighting for line ${lineIndex}`,
        )
      }
    }
  }

  // 6. caretPositionFromPoint / caretRangeFromPoint external node rejection & fast paths
  {
    const lines = ['RotatedA', 'RotatedB']
    const layout = buildRotatedLayout(90, lines, 0)
    const externalNode = { nodeType: 3, textContent: 'PDF Chrome' }

    // External caretPositionFromPoint + external caretRangeFromPoint -> falls back to Range loop
    const envExternal = createMockEnvironment({
      lines,
      box: layout.box,
      getCaretRect: (node, offset) => layout.caretRectFor(node.lineIndex, offset),
      caretPositionFromPoint: () => ({ offsetNode: externalNode, offset: 3 }),
      caretRangeFromPoint: () => ({ startContainer: externalNode, startOffset: 2 }),
    })
    const pt = layout.pointFor(1, 5)
    placeCaretAtPoint(envExternal.element, pt.x, pt.y)
    assert.deepEqual(
      envExternal.getCollapsed(),
      { node: envExternal.nodes[1], offset: 5 },
      'external caretPositionFromPoint/caretRangeFromPoint must fall back to rotated Range search',
    )

    // Internal caretPositionFromPoint -> fast path preserved
    let internalNodeRef: MockTextNode | null = null
    const envFast = createMockEnvironment({
      lines,
      box: layout.box,
      getCaretRect: () => makeRect(0, 0, 0, 0),
      caretPositionFromPoint: () => (internalNodeRef ? { offsetNode: internalNodeRef, offset: 2 } : null),
    })
    internalNodeRef = envFast.nodes[0]!
    placeCaretAtPoint(envFast.element, pt.x, pt.y)
    assert.deepEqual(
      envFast.getCollapsed(),
      { node: envFast.nodes[0], offset: 2 },
      'internal caretPositionFromPoint fast path must remain unchanged',
    )

    // External caretPositionFromPoint + internal caretRangeFromPoint -> legacy fast path preserved
    let legacyNodeRef: MockTextNode | null = null
    const envLegacy = createMockEnvironment({
      lines,
      box: layout.box,
      getCaretRect: () => makeRect(0, 0, 0, 0),
      caretPositionFromPoint: () => ({ offsetNode: externalNode, offset: 0 }),
      caretRangeFromPoint: () => (legacyNodeRef ? { startContainer: legacyNodeRef, startOffset: 4 } : null),
    })
    legacyNodeRef = envLegacy.nodes[1]!
    placeCaretAtPoint(envLegacy.element, pt.x, pt.y)
    assert.deepEqual(
      envLegacy.getCollapsed(),
      { node: envLegacy.nodes[1], offset: 4 },
      'internal caretRangeFromPoint legacy fast path must remain unchanged',
    )
  }

  // 7. Empty / hidden text nodes returning all-zero rects (width=0, height=0) are safely skipped
  {
    const lines = ['', 'VisibleLine']
    const layout = buildRotatedLayout(270, lines, 0)
    const envMixed = createMockEnvironment({
      lines,
      box: layout.box,
      getCaretRect: (node, offset) => {
        if (node.lineIndex === 0) {
          return makeRect(0, 0, 0, 0)
        }
        return layout.caretRectFor(node.lineIndex, offset)
      },
    })
    const pt = layout.pointFor(1, 3)
    placeCaretAtPoint(envMixed.element, pt.x, pt.y)
    assert.deepEqual(
      envMixed.getCollapsed(),
      { node: envMixed.nodes[1], offset: 3 },
      'all-zero rect from hidden/empty node must be skipped while valid rotated node is selected',
    )

    const envAllZero = createMockEnvironment({
      lines: ['Hidden'],
      box: layout.box,
      getCaretRect: () => makeRect(0, 0, 0, 0),
    })
    placeCaretAtPoint(envAllZero.element, pt.x, pt.y)
    assert.equal(
      envAllZero.getCollapseCount(),
      0,
      'when all candidate rects are 0x0, selection.collapse must not be called',
    )
  }
})

console.log('test-pdf-caret: all rotated and horizontal caret fallback checks passed')
