import test from 'node:test'
import assert from 'node:assert/strict'
import { JSDOM } from 'jsdom'
import {
  applyExcelFontColorToEditorTextSelection,
  captureExcelCellEditorTextRange,
} from '../../src/lightweight-office/utils/excel-cell-editor'

interface EditorFixture {
  dom: JSDOM
  shell: HTMLElement
  editor: HTMLElement
  cleanup: () => void
}

function createEditorFixture(innerHTML: string): EditorFixture {
  const dom = new JSDOM(
    `<!doctype html><html><body>
      <div id="shell">
        <div class="luckysheet-input-box" style="display: block; visibility: visible; z-index: 100;">
          <div class="luckysheet-input-box-inner">
            <div class="luckysheet-cell-input" contenteditable="true">${innerHTML}</div>
          </div>
        </div>
      </div>
    </body></html>`,
    { url: 'http://localhost/' },
  )

  const { window } = dom
  const prevGlobals = {
    window: globalThis.window,
    document: globalThis.document,
    NodeFilter: globalThis.NodeFilter,
    HTMLElement: globalThis.HTMLElement,
    Element: globalThis.Element,
    Node: globalThis.Node,
    getComputedStyle: globalThis.getComputedStyle,
  }

  Object.defineProperty(globalThis, 'window', { value: window, configurable: true, writable: true })
  Object.defineProperty(globalThis, 'document', { value: window.document, configurable: true, writable: true })
  Object.defineProperty(globalThis, 'NodeFilter', { value: window.NodeFilter, configurable: true, writable: true })
  Object.defineProperty(globalThis, 'HTMLElement', { value: window.HTMLElement, configurable: true, writable: true })
  Object.defineProperty(globalThis, 'Element', { value: window.Element, configurable: true, writable: true })
  Object.defineProperty(globalThis, 'Node', { value: window.Node, configurable: true, writable: true })
  Object.defineProperty(globalThis, 'getComputedStyle', {
    value: window.getComputedStyle.bind(window),
    configurable: true,
    writable: true,
  })

  const shell = window.document.getElementById('shell') as HTMLElement
  const box = shell.querySelector<HTMLElement>('.luckysheet-input-box')!
  const editor = shell.querySelector<HTMLElement>('.luckysheet-cell-input')!

  box.getClientRects = () => ([
    { left: 0, top: 0, width: 120, height: 24, right: 120, bottom: 24, x: 0, y: 0, toJSON: () => ({}) },
  ] as unknown as DOMRectList)

  const cleanup = () => {
    Object.defineProperty(globalThis, 'window', { value: prevGlobals.window, configurable: true, writable: true })
    Object.defineProperty(globalThis, 'document', { value: prevGlobals.document, configurable: true, writable: true })
    Object.defineProperty(globalThis, 'NodeFilter', { value: prevGlobals.NodeFilter, configurable: true, writable: true })
    Object.defineProperty(globalThis, 'HTMLElement', { value: prevGlobals.HTMLElement, configurable: true, writable: true })
    Object.defineProperty(globalThis, 'Element', { value: prevGlobals.Element, configurable: true, writable: true })
    Object.defineProperty(globalThis, 'Node', { value: prevGlobals.Node, configurable: true, writable: true })
    Object.defineProperty(globalThis, 'getComputedStyle', {
      value: prevGlobals.getComputedStyle,
      configurable: true,
      writable: true,
    })
    dom.window.close()
  }

  return { dom, shell, editor, cleanup }
}

function getEffectiveInlineColor(textNode: Text, editor: HTMLElement): string {
  let el = textNode.parentElement
  while (el && el !== editor) {
    if (el.style.color) return el.style.color
    el = el.parentElement
  }
  return ''
}

function collectTextSlices(editor: HTMLElement): Array<{ text: string; color: string }> {
  const walker = document.createTreeWalker(editor, NodeFilter.SHOW_TEXT)
  const slices: Array<{ text: string; color: string }> = []
  let node: Node | null
  while ((node = walker.nextNode())) {
    const textNode = node as Text
    if (!textNode.data) continue
    slices.push({
      text: textNode.data,
      color: getEffectiveInlineColor(textNode, editor),
    })
  }
  return slices
}

function selectByOffsets(editor: HTMLElement, start: number, end: number) {
  const walker = document.createTreeWalker(editor, NodeFilter.SHOW_TEXT)
  let consumed = 0
  let startNode: Text | null = null
  let startOffset = 0
  let endNode: Text | null = null
  let endOffset = 0
  let node: Node | null
  while ((node = walker.nextNode())) {
    const textNode = node as Text
    const next = consumed + textNode.data.length
    if (!startNode && start <= next) {
      startNode = textNode
      startOffset = start - consumed
    }
    if (!endNode && end <= next) {
      endNode = textNode
      endOffset = end - consumed
    }
    consumed = next
  }
  assert.ok(startNode && endNode, `Could not locate offsets [${start}, ${end}]`)
  const range = document.createRange()
  range.setStart(startNode, startOffset)
  range.setEnd(endNode, endOffset)
  const selection = window.getSelection()!
  selection.removeAllRanges()
  selection.addRange(range)
  return range
}

test('preserves <br> tags and only colors selected slice in Line1<br>Line2', () => {
  const fixture = createEditorFixture('Line1<br>Line2')
  try {
    selectByOffsets(fixture.editor, 1, 4) // "ine" in Line1
    const snapshot = captureExcelCellEditorTextRange(fixture.shell)
    assert.ok(snapshot)
    assert.equal(snapshot.start, 1)
    assert.equal(snapshot.end, 4)

    const applied = applyExcelFontColorToEditorTextSelection(fixture.shell, snapshot, '#ff0000')
    assert.equal(applied, true)
    assert.equal(fixture.editor.querySelectorAll('br').length, 1)

    const slices = collectTextSlices(fixture.editor)
    assert.deepEqual(slices, [
      { text: 'L', color: '' },
      { text: 'ine', color: 'rgb(255, 0, 0)' },
      { text: '1', color: '' },
      { text: 'Line2', color: '' },
    ])

    const restored = captureExcelCellEditorTextRange(fixture.shell)
    assert.ok(restored)
    assert.equal(restored.start, 1)
    assert.equal(restored.end, 4)
    assert.equal(restored.range.toString(), 'ine')
  } finally {
    fixture.cleanup()
  }
})

test('preserves <div> line wrappers and only colors selected slice in <div>Line1</div><div>Line2</div>', () => {
  const fixture = createEditorFixture('<div>Line1</div><div>Line2</div>')
  try {
    selectByOffsets(fixture.editor, 5, 9) // "Line" in second div
    const snapshot = captureExcelCellEditorTextRange(fixture.shell)
    assert.ok(snapshot)

    const applied = applyExcelFontColorToEditorTextSelection(fixture.shell, snapshot, '#008000')
    assert.equal(applied, true)
    assert.equal(fixture.editor.querySelectorAll('div').length, 2)

    const slices = collectTextSlices(fixture.editor)
    assert.deepEqual(slices, [
      { text: 'Line1', color: '' },
      { text: 'Line', color: 'rgb(0, 128, 0)' },
      { text: '2', color: '' },
    ])

    const restored = captureExcelCellEditorTextRange(fixture.shell)
    assert.ok(restored)
    assert.equal(restored.start, 5)
    assert.equal(restored.end, 9)
    assert.equal(restored.range.toString(), 'Line')
  } finally {
    fixture.cleanup()
  }
})

test('preserves <b> and <i> tags and only colors selected slice in <b>BoldText</b> <i>ItalicText</i>', () => {
  const fixture = createEditorFixture('<b>BoldText</b> <i>ItalicText</i>')
  try {
    selectByOffsets(fixture.editor, 4, 15) // "Text Italic"
    const snapshot = captureExcelCellEditorTextRange(fixture.shell)
    assert.ok(snapshot)

    const applied = applyExcelFontColorToEditorTextSelection(fixture.shell, snapshot, '#0000ff')
    assert.equal(applied, true)
    assert.equal(fixture.editor.querySelectorAll('b').length, 1)
    assert.equal(fixture.editor.querySelectorAll('i').length, 1)

    const slices = collectTextSlices(fixture.editor)
    assert.deepEqual(slices, [
      { text: 'Bold', color: '' },
      { text: 'Text', color: 'rgb(0, 0, 255)' },
      { text: ' ', color: 'rgb(0, 0, 255)' },
      { text: 'Italic', color: 'rgb(0, 0, 255)' },
      { text: 'Text', color: '' },
    ])

    const restored = captureExcelCellEditorTextRange(fixture.shell)
    assert.ok(restored)
    assert.equal(restored.start, 4)
    assert.equal(restored.end, 15)
    assert.equal(restored.range.toString(), 'Text Italic')
  } finally {
    fixture.cleanup()
  }
})

test('handles cross-line selections spanning <br> and <div> boundaries', () => {
  const brFixture = createEditorFixture('Line1<br>Line2')
  try {
    selectByOffsets(brFixture.editor, 2, 8) // "ne1Lin"
    const snapshot = captureExcelCellEditorTextRange(brFixture.shell)!
    assert.equal(applyExcelFontColorToEditorTextSelection(brFixture.shell, snapshot, '#aa3300'), true)
    assert.equal(brFixture.editor.querySelectorAll('br').length, 1)
    assert.deepEqual(collectTextSlices(brFixture.editor), [
      { text: 'Li', color: '' },
      { text: 'ne1', color: 'rgb(170, 51, 0)' },
      { text: 'Lin', color: 'rgb(170, 51, 0)' },
      { text: 'e2', color: '' },
    ])
    const restored = captureExcelCellEditorTextRange(brFixture.shell)!
    assert.equal(restored.start, 2)
    assert.equal(restored.end, 8)
    assert.equal(restored.range.toString(), 'ne1Lin')
  } finally {
    brFixture.cleanup()
  }

  const divFixture = createEditorFixture('<div>Line1</div><div>Line2</div>')
  try {
    selectByOffsets(divFixture.editor, 3, 7) // "e1Li"
    const snapshot = captureExcelCellEditorTextRange(divFixture.shell)!
    assert.equal(applyExcelFontColorToEditorTextSelection(divFixture.shell, snapshot, '#336699'), true)
    assert.equal(divFixture.editor.querySelectorAll('div').length, 2)
    assert.deepEqual(collectTextSlices(divFixture.editor), [
      { text: 'Lin', color: '' },
      { text: 'e1', color: 'rgb(51, 102, 153)' },
      { text: 'Li', color: 'rgb(51, 102, 153)' },
      { text: 'ne2', color: '' },
    ])
    const restored = captureExcelCellEditorTextRange(divFixture.shell)!
    assert.equal(restored.start, 3)
    assert.equal(restored.end, 7)
    assert.equal(restored.range.toString(), 'e1Li')
  } finally {
    divFixture.cleanup()
  }
})

test('handles mid-node selection across nested <b><i> tags without duplicating ancestors or breaking empty text nodes', () => {
  const fixture = createEditorFixture('<b><i>BoldItalic</i></b>')
  try {
    // Insert empty text nodes around the formatted content to verify they do not break splitting.
    fixture.editor.insertBefore(document.createTextNode(''), fixture.editor.firstChild)
    fixture.editor.appendChild(document.createTextNode(''))

    selectByOffsets(fixture.editor, 2, 6) // "ldIt"
    const snapshot = captureExcelCellEditorTextRange(fixture.shell)!
    assert.equal(applyExcelFontColorToEditorTextSelection(fixture.shell, snapshot, '#cc00cc'), true)

    assert.equal(fixture.editor.querySelectorAll('b').length, 1)
    assert.equal(fixture.editor.querySelectorAll('i').length, 1)
    assert.deepEqual(collectTextSlices(fixture.editor), [
      { text: 'Bo', color: '' },
      { text: 'ldIt', color: 'rgb(204, 0, 204)' },
      { text: 'alic', color: '' },
    ])

    // Repeated edit on the restored selection updates color without losing tags.
    const restored = captureExcelCellEditorTextRange(fixture.shell)!
    assert.equal(restored.start, 2)
    assert.equal(restored.end, 6)
    assert.equal(applyExcelFontColorToEditorTextSelection(fixture.shell, restored, '#009999'), true)
    assert.equal(fixture.editor.querySelectorAll('b').length, 1)
    assert.equal(fixture.editor.querySelectorAll('i').length, 1)
    assert.deepEqual(collectTextSlices(fixture.editor), [
      { text: 'Bo', color: '' },
      { text: 'ldIt', color: 'rgb(0, 153, 153)' },
      { text: 'alic', color: '' },
    ])
  } finally {
    fixture.cleanup()
  }
})

test('clears color with undefined on fully and partially selected colored spans while keeping rich tags untouched', () => {
  // Fully selected colored span inside semantic tags
  const fullFixture = createEditorFixture(
    '<strong><span dir="auto" style="color: rgb(255, 0, 0);">Bold</span></strong><br><em><u><s>Keep</s></u></em>',
  )
  try {
    selectByOffsets(fullFixture.editor, 0, 4) // "Bold"
    const snapshot = captureExcelCellEditorTextRange(fullFixture.shell)!
    assert.equal(applyExcelFontColorToEditorTextSelection(fullFixture.shell, snapshot, undefined), true)

    assert.equal(fullFixture.editor.querySelectorAll('strong').length, 1)
    assert.equal(fullFixture.editor.querySelectorAll('br').length, 1)
    assert.equal(fullFixture.editor.querySelectorAll('em').length, 1)
    assert.equal(fullFixture.editor.querySelectorAll('u').length, 1)
    assert.equal(fullFixture.editor.querySelectorAll('s').length, 1)
    assert.deepEqual(collectTextSlices(fullFixture.editor), [
      { text: 'Bold', color: '' },
      { text: 'Keep', color: '' },
    ])
  } finally {
    fullFixture.cleanup()
  }

  // Partially selected colored parent span must not leave outer color overriding the cleared slice
  const partialFixture = createEditorFixture(
    '<span dir="auto" style="color: rgb(255, 0, 0);"><b>Hello</b> <i>World</i></span>',
  )
  try {
    selectByOffsets(partialFixture.editor, 2, 8) // "llo Wo"
    const snapshot = captureExcelCellEditorTextRange(partialFixture.shell)!
    assert.equal(applyExcelFontColorToEditorTextSelection(partialFixture.shell, snapshot, undefined), true)

    assert.equal(partialFixture.editor.querySelectorAll('b').length, 1)
    assert.equal(partialFixture.editor.querySelectorAll('i').length, 1)
    assert.deepEqual(collectTextSlices(partialFixture.editor), [
      { text: 'He', color: 'rgb(255, 0, 0)' },
      { text: 'llo', color: '' },
      { text: ' ', color: '' },
      { text: 'Wo', color: '' },
      { text: 'rld', color: 'rgb(255, 0, 0)' },
    ])

    const restored = captureExcelCellEditorTextRange(partialFixture.shell)!
    assert.equal(restored.start, 2)
    assert.equal(restored.end, 8)
    assert.equal(restored.range.toString(), 'llo Wo')
  } finally {
    partialFixture.cleanup()
  }
})

test('returns false without mutating DOM when snapshot bounds are invalid', () => {
  const fixture = createEditorFixture('<b>Abc</b><br><i>Def</i>')
  try {
    const initialHtml = fixture.editor.innerHTML
    const dummyRange = document.createRange()
    assert.equal(
      applyExcelFontColorToEditorTextSelection(fixture.shell, { range: dummyRange, start: 2, end: 2 }, '#ff0000'),
      false,
    )
    assert.equal(
      applyExcelFontColorToEditorTextSelection(fixture.shell, { range: dummyRange, start: 0, end: 99 }, '#ff0000'),
      false,
    )
    assert.equal(fixture.editor.innerHTML, initialHtml)
  } finally {
    fixture.cleanup()
  }
})
