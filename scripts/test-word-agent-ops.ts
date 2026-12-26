import assert from 'node:assert/strict'
import {
  AGENT_EDIT_META_KEY,
  editWordTableEnhanced,
  formatWordTextEnhanced,
} from '../src/lightweight-office/agent/word-document-ops'

interface MockTextNode {
  isText: true
  text: string
  marks: Array<{ type: string }>
  nodeSize: number
}

interface MockBlockNode {
  type: { name: string }
  attrs?: Record<string, unknown>
  isTextblock?: boolean
  children: Array<MockTextNode | MockBlockNode>
  childCount: number
  nodeSize: number
  forEach: (fn: (child: MockTextNode | MockBlockNode, offset: number, idx: number) => void) => void
}

const makeText = (text: string, marks: Array<{ type: string }> = []): MockTextNode => ({
  isText: true,
  text,
  marks,
  nodeSize: text.length,
})

const makeContainer = (
  name: string,
  children: Array<MockTextNode | MockBlockNode>,
  attrs?: Record<string, unknown>,
  isTextblock = false,
): MockBlockNode => {
  const innerSize = children.reduce((acc, c) => acc + (c.nodeSize ?? 1), 0)
  return {
    type: { name },
    attrs,
    isTextblock,
    children,
    childCount: children.length,
    nodeSize: innerSize + 2,
    forEach(fn) {
      let offset = 0
      for (let i = 0; i < this.children.length; i++) {
        fn(this.children[i], offset, i)
        offset += this.children[i].nodeSize ?? 1
      }
    },
  }
}

const makeDoc = (topBlocks: MockBlockNode[]) => {
  const contentSize = topBlocks.reduce((acc, b) => acc + b.nodeSize, 0)
  return {
    childCount: topBlocks.length,
    content: { size: contentSize },
    textContent: '',
    forEach(fn: (child: MockBlockNode, offset: number, idx: number) => void) {
      let offset = 0
      for (let i = 0; i < topBlocks.length; i++) {
        fn(topBlocks[i], offset, i)
        offset += topBlocks[i].nodeSize
      }
    },
  }
}

const paraForFormat = makeContainer('paragraph', [makeText('Hello world')], {}, true)
const formatTable = makeContainer('table', [
  makeContainer('tableRow', [
    makeContainer('tableCell', [makeContainer('paragraph', [makeText('A1')], {}, true)]),
    makeContainer('tableCell', [makeContainer('paragraph', [makeText('B1')], {}, true)]),
  ]),
  makeContainer('tableRow', [
    makeContainer('tableCell', [makeContainer('paragraph', [makeText('A2')], {}, true)]),
    makeContainer('tableCell', [makeContainer('paragraph', [makeText('B2')], {}, true)]),
  ]),
])
const formatDoc = makeDoc([paraForFormat, formatTable])

let chainDispatchCount = 0
const chainMeta: Array<[string, unknown]> = []
const directCommands: string[] = []
let shouldThrowOnDeleteRow = false
let shrinkDocSizeOnDeleteRow: number | null = null

const chainedEditor = {
  state: {
    doc: formatDoc,
    selection: { from: 1, to: 1 },
  },
  commands: {
    setTextSelection(sel: { from: number; to: number } | number) {
      directCommands.push('setTextSelection')
      if (typeof sel === 'number') {
        chainedEditor.state.selection = { from: sel, to: sel }
      } else {
        chainedEditor.state.selection = { from: sel.from, to: sel.to }
      }
    },
    setBold() { directCommands.push('setBold') },
    setItalic() { directCommands.push('setItalic') },
    setColor() { directCommands.push('setColor') },
    deleteRow() {
      directCommands.push('deleteRow')
      if (shouldThrowOnDeleteRow) {
        throw new Error('simulated deleteRow failure')
      }
      if (shrinkDocSizeOnDeleteRow !== null) {
        chainedEditor.state.doc = {
          ...chainedEditor.state.doc,
          content: { size: shrinkDocSizeOnDeleteRow },
        }
      }
    },
  },
  chain() {
    let pendingSelection = { ...chainedEditor.state.selection }
    const pendingMeta: Array<[string, unknown]> = []
    const api = {
      setMeta(key: string, value: unknown) {
        pendingMeta.push([key, value])
        return api
      },
      setTextSelection(sel: { from: number; to: number }) {
        pendingSelection = { from: sel.from, to: sel.to }
        return api
      },
      setBold() { return api },
      setItalic() { return api },
      setColor() { return api },
      run() {
        chainDispatchCount += 1
        chainMeta.push(...pendingMeta)
        chainedEditor.state.selection = pendingSelection
        return true
      },
    }
    return api
  },
}

// 1. Multi-attribute formatWordTextEnhanced chains atomically with AGENT_EDIT_META_KEY and restores selection.
{
  const res = formatWordTextEnhanced(chainedEditor, {
    action: 'formatText',
    search: 'world',
    bold: true,
    italic: true,
    color: '#ff0000',
  }) as { success: boolean; applied: string[] }
  assert.equal(res.success, true)
  assert.deepEqual(res.applied, ['bold', 'italic', 'color:#ff0000'])
  assert.equal(chainDispatchCount, 1, 'expected single chained dispatch for multi-attribute formatting')
  assert.equal(directCommands.length, 0, 'expected chained execution without direct unchained command calls')
  assert.ok(chainMeta.some(([k, v]) => k === AGENT_EDIT_META_KEY && v === true), 'expected AGENT_EDIT_META_KEY on chained transaction')
  assert.deepEqual(chainedEditor.state.selection, { from: 1, to: 1 }, 'expected user selection {1,1} to be restored')
}

// 2. Fallback without editor.chain still restores selection.
{
  const fallbackEditor = {
    state: {
      doc: formatDoc,
      selection: { from: 1, to: 1 },
    },
    commands: {
      setTextSelection(sel: { from: number; to: number }) {
        fallbackEditor.state.selection = { from: sel.from, to: sel.to }
      },
      setBold() {},
      setItalic() {},
    },
  }
  const res = formatWordTextEnhanced(fallbackEditor, {
    action: 'formatText',
    search: 'world',
    bold: true,
    italic: true,
  }) as { success: boolean; applied: string[] }
  assert.equal(res.success, true)
  assert.deepEqual(res.applied, ['bold', 'italic'])
  assert.deepEqual(fallbackEditor.state.selection, { from: 1, to: 1 })
}

// 3. Unsupported table op must NOT mutate selection.
{
  directCommands.length = 0
  chainedEditor.state.selection = { from: 1, to: 1 }
  const res = editWordTableEnhanced(chainedEditor, {
    action: 'editTable',
    operation: 'unsupported_table_op',
    tableIndex: 1,
  }) as { success: boolean; error: string }
  assert.equal(res.success, false)
  assert.equal(directCommands.length, 0, 'unsupported table op must not mutate selection')
  assert.deepEqual(chainedEditor.state.selection, { from: 1, to: 1 })
}

// 4. Error thrown by deleteRow still restores prior selection {1,1}.
{
  shouldThrowOnDeleteRow = true
  directCommands.length = 0
  chainedEditor.state.selection = { from: 1, to: 1 }
  assert.throws(
    () =>
      editWordTableEnhanced(chainedEditor, {
        action: 'editTable',
        operation: 'delete_row',
        tableIndex: 1,
        row: 2,
        col: 1,
      }),
    /simulated deleteRow failure/,
  )
  assert.deepEqual(chainedEditor.state.selection, { from: 1, to: 1 }, 'expected selection restored after deleteRow error')
}

// 5. Document shrinkage during deleteRow clamps restored selection to [1, doc.content.size].
{
  shouldThrowOnDeleteRow = false
  shrinkDocSizeOnDeleteRow = 10
  chainedEditor.state.selection = { from: 25, to: 30 }
  const res = editWordTableEnhanced(chainedEditor, {
    action: 'editTable',
    operation: 'delete_row',
    tableIndex: 1,
    row: 2,
    col: 1,
  }) as { success: boolean }
  assert.equal(res.success, true)
  assert.deepEqual(chainedEditor.state.selection, { from: 10, to: 10 }, 'expected restored selection clamped to new doc size')
}

console.log('word agent ops atomic chain & selection restore: ok')
