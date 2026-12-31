import assert from 'node:assert/strict'
import {
  AGENT_EDIT_META_KEY,
  beginWordBatchTracking,
  collectWordBlocks,
  deleteWordBlockEnhanced,
  editWordTableEnhanced,
  endWordBatchTracking,
  formatWordTextEnhanced,
  insertWordContentEnhanced,
  readWordDocument,
  replaceWordTextEnhanced,
  rollbackWordBatch,
  truncateWordFallbackText,
  WORD_MAX_READ_BYTES,
  WORD_MAX_READ_CHARS,
  wordStructureIndexCache,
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

// 6. Rejected commands returning explicit `false` must return { success: false, changed: false, error }.
{
  // 6a. formatWordTextEnhanced chained run() returning false
  const rejectingChainEditor = {
    state: {
      doc: formatDoc,
      selection: { from: 1, to: 1 },
    },
    commands: {},
    chain() {
      const api = {
        setMeta() { return api },
        setTextSelection() { return api },
        setBold() { return api },
        run() { return false },
      }
      return api
    },
  }
  const fmtChainRes = formatWordTextEnhanced(rejectingChainEditor, {
    action: 'formatText',
    search: 'world',
    bold: true,
  }) as { success: boolean; changed?: boolean; error?: string }
  assert.equal(fmtChainRes.success, false)
  assert.equal(fmtChainRes.changed, false)
  assert.ok(fmtChainRes.error)

  // 6b. formatWordTextEnhanced unchained fallback command returning false
  const rejectingFallbackFmtEditor = {
    state: {
      doc: formatDoc,
      selection: { from: 1, to: 1 },
    },
    commands: {
      setTextSelection() { return true },
      setBold() { return false },
    },
  }
  const fmtFallbackRes = formatWordTextEnhanced(rejectingFallbackFmtEditor, {
    action: 'formatText',
    search: 'world',
    bold: true,
  }) as { success: boolean; changed?: boolean; error?: string }
  assert.equal(fmtFallbackRes.success, false)
  assert.equal(fmtFallbackRes.changed, false)
  assert.match(fmtFallbackRes.error ?? '', /setBold/)

  // 6c. insertWordContentEnhanced insertContentAt / insertContent / chain.run() returning false
  const rejectingInsertEditor = {
    state: {
      doc: formatDoc,
      selection: { from: 2, to: 2 },
    },
    commands: {
      insertContentAt() { return false },
      insertContent() { return false },
    },
  }
  const insAtRes = insertWordContentEnhanced(rejectingInsertEditor, {
    action: 'insertText',
    text: 'Blocked',
    position: 'end',
  }) as { success: boolean; changed?: boolean; error?: string }
  assert.equal(insAtRes.success, false)
  assert.equal(insAtRes.changed, false)
  assert.ok(insAtRes.error)

  const insCursorRes = insertWordContentEnhanced(rejectingInsertEditor, {
    action: 'insertText',
    text: 'Blocked',
    position: 'cursor',
  }) as { success: boolean; changed?: boolean; error?: string }
  assert.equal(insCursorRes.success, false)
  assert.equal(insCursorRes.changed, false)
  assert.ok(insCursorRes.error)

  const rejectingInsertChainEditor = {
    state: {
      doc: formatDoc,
      selection: { from: 2, to: 2 },
    },
    commands: {},
    chain() {
      const api = {
        setMeta() { return api },
        insertContentAt() { return api },
        insertContent() { return api },
        setTextSelection() { return api },
        run() { return false },
      }
      return api
    },
  }
  const insChainRes = insertWordContentEnhanced(rejectingInsertChainEditor, {
    action: 'insertText',
    text: 'Blocked',
    position: 'start',
  }) as { success: boolean; changed?: boolean; error?: string }
  assert.equal(insChainRes.success, false)
  assert.equal(insChainRes.changed, false)
  assert.ok(insChainRes.error)

  // 6d. editWordTableEnhanced insertTable / insertContentAt / insertContent / structural deleteRow returning false
  const rejectingTableEditor = {
    state: {
      doc: formatDoc,
      selection: { from: 1, to: 1 },
    },
    commands: {
      insertTable() { return false },
      insertContentAt() { return false },
      insertContent() { return false },
      setTextSelection() { return true },
      deleteRow() { return false },
    },
  }
  const tblInsertRes = editWordTableEnhanced(rejectingTableEditor, {
    action: 'editTable',
    operation: 'insert',
    rows: 2,
    cols: 2,
  }) as { success: boolean; changed?: boolean; error?: string }
  assert.equal(tblInsertRes.success, false)
  assert.equal(tblInsertRes.changed, false)

  const tblInsertAtRes = editWordTableEnhanced(rejectingTableEditor, {
    action: 'editTable',
    operation: 'insert',
    rows: 2,
    cols: 2,
    position: 'end',
  }) as { success: boolean; changed?: boolean; error?: string }
  assert.equal(tblInsertAtRes.success, false)
  assert.equal(tblInsertAtRes.changed, false)

  const tblInsertDataRes = editWordTableEnhanced(rejectingTableEditor, {
    action: 'editTable',
    operation: 'insert',
    headers: ['H1', 'H2'],
  }) as { success: boolean; changed?: boolean; error?: string }
  assert.equal(tblInsertDataRes.success, false)
  assert.equal(tblInsertDataRes.changed, false)

  const tblDelRowRes = editWordTableEnhanced(rejectingTableEditor, {
    action: 'editTable',
    operation: 'delete_row',
    tableIndex: 1,
    row: 1,
    col: 1,
  }) as { success: boolean; changed?: boolean; error?: string }
  assert.equal(tblDelRowRes.success, false)
  assert.equal(tblDelRowRes.changed, false)
  assert.match(tblDelRowRes.error ?? '', /deleteRow/)
}

// 7. formatWordTextEnhanced inspects marks on target {from, to} instead of stale pre-chain editor.isActive().
{
  const styledPara = makeContainer('paragraph', [
    makeText('Hello', [{ type: { name: 'bold' } } as unknown as { type: string }]),
    makeText(' '),
    makeText('world', []),
  ], {}, true)
  const styledDoc = makeDoc([styledPara])

  let toggleBoldCalls = 0
  let staleIsActiveBold = true
  let isActiveQueryCount = 0

  const toggleOnlyEditor = {
    state: {
      doc: styledDoc,
      selection: { from: 1, to: 6 }, // pre-chain selection is on bold "Hello"
    },
    isActive(markName: string) {
      isActiveQueryCount += 1
      return markName === 'bold' ? staleIsActiveBold : false
    },
    commands: {},
    chain() {
      const api = {
        setMeta() { return api },
        setTextSelection() { return api },
        toggleBold() {
          toggleBoldCalls += 1
          return api
        },
        run() { return true },
      }
      return api
    },
  }

  // Target is non-bold "world" while pre-chain selection is on bold "Hello": must invoke toggleBold.
  toggleBoldCalls = 0
  isActiveQueryCount = 0
  staleIsActiveBold = true
  const resMakeBold = formatWordTextEnhanced(toggleOnlyEditor, {
    action: 'formatText',
    search: 'world',
    bold: true,
  }) as { success: boolean; applied: string[] }
  assert.equal(resMakeBold.success, true)
  assert.equal(toggleBoldCalls, 1, 'expected toggleBold to run for non-bold target range despite stale isActive=true')
  assert.equal(isActiveQueryCount, 0, 'non-collapsed range with text nodes must not consult stale editor.isActive')

  // Target is bold "Hello" while pre-chain selection is on non-bold "world" (stale isActive=false):
  // bold: true must NOT toggle (already bold).
  toggleBoldCalls = 0
  isActiveQueryCount = 0
  staleIsActiveBold = false
  toggleOnlyEditor.state.selection = { from: 7, to: 12 }
  const resKeepBold = formatWordTextEnhanced(toggleOnlyEditor, {
    action: 'formatText',
    search: 'Hello',
    bold: true,
  }) as { success: boolean }
  assert.equal(resKeepBold.success, true)
  assert.equal(toggleBoldCalls, 0, 'expected bold target range not to be toggled off when bold: true')
  assert.equal(isActiveQueryCount, 0)

  // bold: false on bold "Hello" while stale isActive=false: must invoke toggleBold to remove bold.
  toggleBoldCalls = 0
  const resUnsetBold = formatWordTextEnhanced(toggleOnlyEditor, {
    action: 'formatText',
    search: 'Hello',
    bold: false,
  }) as { success: boolean }
  assert.equal(resUnsetBold.success, true)
  assert.equal(toggleBoldCalls, 1, 'expected toggleBold to remove bold on bold target range')

  // Collapsed selection (from === to) falls back to editor.isActive().
  toggleBoldCalls = 0
  isActiveQueryCount = 0
  staleIsActiveBold = true
  toggleOnlyEditor.state.selection = { from: 3, to: 3 }
  const resCollapsed = formatWordTextEnhanced(toggleOnlyEditor, {
    action: 'formatText',
    bold: false,
  }) as { success: boolean }
  assert.equal(resCollapsed.success, true)
  assert.equal(isActiveQueryCount, 1, 'collapsed range must fall back to editor.isActive')
  assert.equal(toggleBoldCalls, 1)
}

// 8. Chained insertWordContentEnhanced & editWordTableEnhanced tag AGENT_EDIT_META_KEY and restore mapped selection via tr.mapping.
{
  class MockTextSelection {
    from: number
    to: number
    constructor(from: number, to: number) {
      this.from = from
      this.to = to
    }
    static create(_doc: unknown, from: number, to: number) {
      return new MockTextSelection(from, to)
    }
  }

  let dispatches = 0
  let lastMeta: Map<string, unknown> = new Map()
  let lastChainSteps: string[] = []
  let shiftAmount = 0
  let docSizeAfterOp = 40

  const mappingEditor = {
    state: {
      doc: { ...formatDoc, content: { size: 30 } },
      selection: new MockTextSelection(12, 15),
    },
    commands: {
      setTextSelection() {
        throw new Error('should not fall back to direct setTextSelection when restored in-chain')
      },
    },
    chain() {
      const steps: Array<(tr: any) => void> = []
      const stepNames: string[] = []
      const api: Record<string, any> = {
        command(fn: (props: { tr: any }) => boolean) {
          stepNames.push('command')
          steps.push((tr) => { fn({ tr }) })
          return api
        },
        setTextSelection(sel: { from: number; to: number }) {
          stepNames.push('setTextSelection')
          steps.push((tr) => {
            tr.setSelection(new MockTextSelection(sel.from, sel.to))
          })
          return api
        },
        insertContentAt(_pos: number, _html: string) {
          stepNames.push('insertContentAt')
          steps.push((tr) => {
            tr.shift += shiftAmount
            tr.doc = { ...tr.doc, content: { size: docSizeAfterOp } }
            tr.setSelection(new MockTextSelection(2, 2))
          })
          return api
        },
        insertContent(_html: string) {
          stepNames.push('insertContent')
          steps.push((tr) => {
            tr.doc = { ...tr.doc, content: { size: docSizeAfterOp } }
            tr.setSelection(new MockTextSelection(22, 22))
          })
          return api
        },
        insertTable() {
          stepNames.push('insertTable')
          steps.push((tr) => {
            tr.setSelection(new MockTextSelection(18, 18))
          })
          return api
        },
        addRowAfter() {
          stepNames.push('addRowAfter')
          steps.push((tr) => {
            tr.shift += shiftAmount
            tr.doc = { ...tr.doc, content: { size: docSizeAfterOp } }
          })
          return api
        },
        run() {
          dispatches += 1
          const meta = new Map<string, unknown>()
          const tr = {
            shift: 0,
            doc: mappingEditor.state.doc,
            selection: mappingEditor.state.selection,
            setMeta(k: string, v: unknown) {
              meta.set(k, v)
              return tr
            },
            setSelection(sel: MockTextSelection) {
              tr.selection = sel
              return tr
            },
            mapping: {
              map(pos: number) {
                return pos + tr.shift
              },
            },
          }
          for (const step of steps) step(tr)
          mappingEditor.state.doc = tr.doc
          mappingEditor.state.selection = tr.selection
          lastMeta = meta
          lastChainSteps = stepNames
          return true
        },
      }
      return api
    },
  }

  // 8a. Positional insertWordContentEnhanced (position: 'start') shifts user selection {12, 15} by +10 -> {22, 25}.
  dispatches = 0
  shiftAmount = 10
  docSizeAfterOp = 40
  mappingEditor.state.selection = new MockTextSelection(12, 15)
  const insStartRes = insertWordContentEnhanced(mappingEditor, {
    action: 'insertText',
    text: 'Header line',
    position: 'start',
  }) as { success: boolean }
  assert.equal(insStartRes.success, true)
  assert.equal(dispatches, 1, 'expected single chained dispatch for positional insert')
  assert.equal(lastMeta.get(AGENT_EDIT_META_KEY), true, 'expected AGENT_EDIT_META_KEY on insert chain')
  assert.deepEqual(
    { from: mappingEditor.state.selection.from, to: mappingEditor.state.selection.to },
    { from: 22, to: 25 },
    'expected user selection mapped through tr.mapping and restored in-chain',
  )

  // 8b. Cursor insertWordContentEnhanced (position: 'cursor') tags AGENT_EDIT_META_KEY and leaves caret at inserted pos {22, 22}.
  dispatches = 0
  mappingEditor.state.selection = new MockTextSelection(5, 5)
  const insCursorRes = insertWordContentEnhanced(mappingEditor, {
    action: 'insertText',
    text: 'At cursor',
    position: 'cursor',
  }) as { success: boolean; offset?: number }
  assert.equal(insCursorRes.success, true)
  assert.equal(dispatches, 1)
  assert.equal(lastMeta.get(AGENT_EDIT_META_KEY), true, 'expected AGENT_EDIT_META_KEY on cursor insert')
  assert.deepEqual(
    { from: mappingEditor.state.selection.from, to: mappingEditor.state.selection.to },
    { from: 22, to: 22 },
    'cursor insert must leave caret at inserted position instead of jumping back',
  )
  assert.equal(insCursorRes.offset, 22)

  // 8c. Chained structural table edit (add_row) runs in a single dispatch with AGENT_EDIT_META_KEY and mapped selection.
  dispatches = 0
  shiftAmount = 8
  docSizeAfterOp = 60
  mappingEditor.state.doc = formatDoc
  mappingEditor.state.selection = new MockTextSelection(40, 42)
  const addRowRes = editWordTableEnhanced(mappingEditor, {
    action: 'editTable',
    operation: 'add_row',
    tableIndex: 1,
    row: 1,
    col: 1,
  }) as { success: boolean }
  assert.equal(addRowRes.success, true)
  assert.equal(dispatches, 1, 'expected single atomic chain dispatch for structural table edit')
  assert.equal(lastMeta.get(AGENT_EDIT_META_KEY), true, 'expected AGENT_EDIT_META_KEY on structural table edit')
  assert.ok(lastChainSteps.includes('setTextSelection') && lastChainSteps.includes('addRowAfter'))
  assert.deepEqual(
    { from: mappingEditor.state.selection.from, to: mappingEditor.state.selection.to },
    { from: 48, to: 50 },
    'expected structural table edit to restore selection mapped via tr.mapping',
  )

  // 8d. Positional table insert tags AGENT_EDIT_META_KEY and restores mapped selection.
  dispatches = 0
  shiftAmount = 12
  docSizeAfterOp = 80
  mappingEditor.state.doc = formatDoc
  mappingEditor.state.selection = new MockTextSelection(5, 8)
  const insertTblPosRes = editWordTableEnhanced(mappingEditor, {
    action: 'editTable',
    operation: 'insert',
    rows: 2,
    cols: 2,
    position: 'start',
  }) as { success: boolean }
  assert.equal(insertTblPosRes.success, true)
  assert.equal(dispatches, 1)
  assert.equal(lastMeta.get(AGENT_EDIT_META_KEY), true)
  assert.deepEqual(
    { from: mappingEditor.state.selection.from, to: mappingEditor.state.selection.to },
    { from: 17, to: 20 },
  )
}

// 9. listItem boundaries in collectWordBlocks, deleteWordBlockEnhanced, and insertWordContentEnhanced.
{
  const item1Para1 = makeContainer('paragraph', [makeText('First item')], {}, true)
  const item1Para2 = makeContainer('paragraph', [makeText('Second para in item 1')], {}, true)
  const nestedItemPara = makeContainer('paragraph', [makeText('Nested item')], {}, true)
  const nestedListItem = makeContainer('listItem', [nestedItemPara])
  const nestedList = makeContainer('bulletList', [nestedListItem])
  const listItem1 = makeContainer('listItem', [item1Para1, item1Para2, nestedList])

  const item2Para = makeContainer('paragraph', [makeText('Second item')], {}, true)
  const listItem2 = makeContainer('listItem', [item2Para])
  const outerList = makeContainer('bulletList', [listItem1, listItem2])
  const trailingPara = makeContainer('paragraph', [makeText('After list')], {}, true)
  const listDoc = makeDoc([outerList, trailingPara])

  const blocks = collectWordBlocks(listDoc)
  assert.equal(blocks.length, 5)

  // Outer listItem1 starts at pos 1 (inside outerList at pos 0).
  const b1 = blocks[0]
  assert.equal(b1.kind, 'listItem')
  assert.equal(b1.text, 'First item')
  assert.equal(b1.nodePos, 1, 'primary listItem block must store enclosing listItem nodePos')
  assert.equal(b1.nodeSize, listItem1.nodeSize, 'primary listItem block must store enclosing listItem nodeSize')
  assert.equal(b1.contentFrom, 3, 'contentFrom must stay anchored to inner paragraph')
  assert.equal(b1.contentTo, 3 + 'First item'.length, 'contentTo must stay anchored to inner paragraph')
  assert.equal(b1.runs[0].from, 3)
  assert.equal(b1.runs[0].to, 3 + 'First item'.length)

  // Second paragraph inside listItem1 must NOT duplicate outer listItem1 span.
  const b2 = blocks[1]
  assert.equal(b2.kind, 'paragraph')
  assert.equal(b2.text, 'Second para in item 1')
  assert.equal(b2.nodePos, 2 + item1Para1.nodeSize)
  assert.equal(b2.nodeSize, item1Para2.nodeSize)

  // Nested listItem gets its own listItem nodePos/nodeSize (not outer listItem1).
  const b3 = blocks[2]
  assert.equal(b3.kind, 'listItem')
  assert.equal(b3.text, 'Nested item')
  const expectedNestedListPos = 2 + item1Para1.nodeSize + item1Para2.nodeSize
  const expectedNestedItemPos = expectedNestedListPos + 1
  assert.equal(b3.nodePos, expectedNestedItemPos)
  assert.equal(b3.nodeSize, nestedListItem.nodeSize)
  assert.equal(b3.contentFrom, expectedNestedItemPos + 2)

  // Second top-level listItem2.
  const b4 = blocks[3]
  assert.equal(b4.kind, 'listItem')
  assert.equal(b4.text, 'Second item')
  const expectedItem2Pos = 1 + listItem1.nodeSize
  assert.equal(b4.nodePos, expectedItem2Pos)
  assert.equal(b4.nodeSize, listItem2.nodeSize)

  // deleteWordBlockEnhanced on P4 (listItem2) deletes the full listItem node span [expectedItem2Pos, expectedItem2Pos + listItem2.nodeSize].
  const deletedRanges: Array<[number, number]> = []
  const deleteListEditor = {
    state: {
      doc: listDoc,
      tr: {
        setMeta() { return this },
        delete(from: number, to: number) {
          deletedRanges.push([from, to])
          return this
        },
      },
    },
    view: { dispatch() {} },
  }
  const delItem2 = deleteWordBlockEnhanced(deleteListEditor, {
    action: 'deleteBlock',
    blockIndex: 4,
  }) as { success: boolean; offset?: number }
  assert.equal(delItem2.success, true)
  assert.deepEqual(deletedRanges, [[expectedItem2Pos, expectedItem2Pos + listItem2.nodeSize]])

  // insertWordContentEnhanced beforeBlock / afterBlock on listItem2 uses enclosing listItem boundaries.
  const insertAtCalls: Array<[number, string]> = []
  const insertListEditor = {
    state: { doc: listDoc, selection: { from: 3, to: 3 } },
    commands: {
      insertContentAt(pos: number, html: string) {
        insertAtCalls.push([pos, html])
      },
      setTextSelection() {},
    },
  }
  const insBefore = insertWordContentEnhanced(insertListEditor, {
    action: 'insertText',
    text: 'Before item 2',
    beforeBlock: 4,
  }) as { success: boolean; offset?: number }
  assert.equal(insBefore.success, true)
  assert.equal(insBefore.offset, expectedItem2Pos)

  const insAfter = insertWordContentEnhanced(insertListEditor, {
    action: 'insertText',
    text: 'After item 2',
    afterBlock: 4,
  }) as { success: boolean; offset?: number }
  assert.equal(insAfter.success, true)
  assert.equal(insAfter.offset, expectedItem2Pos + listItem2.nodeSize)
  assert.deepEqual(
    insertAtCalls.map(([pos]) => pos),
    [expectedItem2Pos, expectedItem2Pos + listItem2.nodeSize],
  )

  // Sole remaining listItem block in document: deleteWordBlockEnhanced clears inner text instead of deleting listItem node.
  const solePara = makeContainer('paragraph', [makeText('Only item')], {}, true)
  const soleItem = makeContainer('listItem', [solePara])
  const soleList = makeContainer('bulletList', [soleItem])
  const soleDoc = makeDoc([soleList])
  const soleDeletedRanges: Array<[number, number]> = []
  const soleEditor = {
    state: {
      doc: soleDoc,
      tr: {
        setMeta() { return this },
        delete(from: number, to: number) {
          soleDeletedRanges.push([from, to])
          return this
        },
      },
    },
    view: { dispatch() {} },
  }
  const soleDelRes = deleteWordBlockEnhanced(soleEditor, {
    action: 'deleteBlock',
    blockIndex: 1,
  }) as { success: boolean }
  assert.equal(soleDelRes.success, true)
  assert.deepEqual(
    soleDeletedRanges,
    [[3, 3 + 'Only item'.length]],
    'sole remaining listItem block must clear inner paragraph content instead of removing listItem node',
  )
}

// 10. CASE-03 3A: editWordTableEnhanced rejects out-of-bounds row/col instead of falling back to table.cells[0].
{
  let deleteRowCalls = 0
  let setSelectionCalls = 0
  const boundsEditor = {
    state: {
      doc: formatDoc,
      selection: { from: 2, to: 4 },
    },
    commands: {
      setTextSelection(sel: { from: number; to: number }) {
        setSelectionCalls += 1
        boundsEditor.state.selection = { from: sel.from, to: sel.to }
        return true
      },
      deleteRow() {
        deleteRowCalls += 1
        return true
      },
    },
  }

  const invalidCoords: Array<{ row?: number; col?: number; label: string }> = [
    { row: 99, label: 'row: 99' },
    { row: 0, label: 'row: 0' },
    { row: -1, label: 'row: -1' },
    { row: Number.NaN, label: 'row: NaN' },
    { col: 99, label: 'col: 99' },
    { col: 0, label: 'col: 0' },
    { col: Number.POSITIVE_INFINITY, label: 'col: Infinity' },
  ]

  for (const coord of invalidCoords) {
    deleteRowCalls = 0
    setSelectionCalls = 0
    boundsEditor.state.selection = { from: 2, to: 4 }
    const res = editWordTableEnhanced(boundsEditor, {
      action: 'editTable',
      operation: 'delete_row',
      tableIndex: 1,
      row: coord.row,
      col: coord.col,
    }) as { success: boolean; changed?: boolean; error?: string }
    assert.equal(res.success, false, `expected ${coord.label} to be rejected`)
    assert.equal(res.changed, false, `expected ${coord.label} to report changed: false`)
    assert.match(res.error ?? '', /CELL_NOT_FOUND/, `expected CELL_NOT_FOUND for ${coord.label}`)
    assert.equal(deleteRowCalls, 0, `deleteRow must not run for ${coord.label}`)
    assert.equal(setSelectionCalls, 0, `selection must not mutate for ${coord.label}`)
    assert.deepEqual(boundsEditor.state.selection, { from: 2, to: 4 })
  }

  // Omitting both row and col still falls back to table.cells[0] and succeeds.
  deleteRowCalls = 0
  setSelectionCalls = 0
  boundsEditor.state.selection = { from: 2, to: 4 }
  const defaultRes = editWordTableEnhanced(boundsEditor, {
    action: 'editTable',
    operation: 'delete_row',
    tableIndex: 1,
  }) as { success: boolean; changed?: boolean }
  assert.equal(defaultRes.success, true)
  assert.equal(defaultRes.changed, true)
  assert.equal(deleteRowCalls, 1)
  assert.deepEqual(boundsEditor.state.selection, { from: 2, to: 4 })
}

// 11. CASE-03 3B: formatWordTextEnhanced non-chain partial failure rolls back or reports changed: true.
{
  // 11a. No undo command available: bold leaks -> must report changed: true and stop further commands.
  let boldApplied = false
  let underlineCalled = false
  const noUndoPartialEditor = {
    state: {
      doc: formatDoc,
      selection: { from: 1, to: 1 },
    },
    commands: {
      setTextSelection(sel: { from: number; to: number }) {
        noUndoPartialEditor.state.selection = { from: sel.from, to: sel.to }
        return true
      },
      setBold() {
        boldApplied = true
        return true
      },
      setItalic() {
        return false
      },
      setUnderline() {
        underlineCalled = true
        return true
      },
    },
  }
  const noUndoRes = formatWordTextEnhanced(noUndoPartialEditor, {
    action: 'formatText',
    search: 'world',
    bold: true,
    italic: true,
    underline: true,
  }) as { success: boolean; changed?: boolean; rolledBack?: boolean; error?: string }
  assert.equal(noUndoRes.success, false)
  assert.equal(noUndoRes.changed, true, 'must not report changed: false when partial non-chain formatting could not roll back')
  assert.equal(noUndoRes.rolledBack, false)
  assert.match(noUndoRes.error ?? '', /setItalic/)
  assert.equal(boldApplied, true)
  assert.equal(underlineCalled, false, 'must stop invoking subsequent format commands after rejection')
  assert.deepEqual(noUndoPartialEditor.state.selection, { from: 1, to: 1 })

  // 11b. Undo command available and succeeds: rolls back setBold and reports changed: false, rolledBack: true.
  const markStack: boolean[] = [false]
  let undoCalls = 0
  const undoPartialEditor = {
    state: {
      doc: formatDoc,
      selection: { from: 1, to: 1 },
    },
    commands: {
      setTextSelection(sel: { from: number; to: number }) {
        undoPartialEditor.state.selection = { from: sel.from, to: sel.to }
        return true
      },
      setBold() {
        markStack.push(true)
        return true
      },
      setItalic() {
        return false
      },
      undo() {
        undoCalls += 1
        if (markStack.length <= 1) return false
        markStack.pop()
        return true
      },
    },
  }
  const undoRes = formatWordTextEnhanced(undoPartialEditor, {
    action: 'formatText',
    search: 'world',
    bold: true,
    italic: true,
  }) as { success: boolean; changed?: boolean; rolledBack?: boolean; error?: string }
  assert.equal(undoRes.success, false)
  assert.equal(undoRes.changed, false)
  assert.equal(undoRes.rolledBack, true)
  assert.match(undoRes.error ?? '', /setItalic/)
  assert.equal(undoCalls, 1)
  assert.equal(markStack[markStack.length - 1], false, 'bold mark must be rolled back via undo()')

  // 11c. Undo command returns false: reports changed: true, rolledBack: false.
  const failingUndoPartialEditor = {
    state: {
      doc: formatDoc,
      selection: { from: 1, to: 1 },
    },
    commands: {
      setTextSelection() { return true },
      setBold() { return true },
      setItalic() { return false },
      undo() { return false },
    },
  }
  const failingUndoRes = formatWordTextEnhanced(failingUndoPartialEditor, {
    action: 'formatText',
    search: 'world',
    bold: true,
    italic: true,
  }) as { success: boolean; changed?: boolean; rolledBack?: boolean; error?: string }
  assert.equal(failingUndoRes.success, false)
  assert.equal(failingUndoRes.changed, true)
  assert.equal(failingUndoRes.rolledBack, false)
}

// 12. CASE-03 3C: rollbackWordBatch prefers inverseStepBatches over undo() to preserve PRIOR_USER_EDIT under merged history.
{
  const makeParagraphDoc = (text: string) => makeDoc([makeContainer('paragraph', [makeText(text)], {}, true)])

  // 12a. Merged history: 2 batch steps merged into 1 history group after PRIOR_USER_EDIT.
  // Calling editor.commands.undo() twice would erase PRIOR_USER_EDIT; inverse steps must be used instead.
  let currentText = 'PRIOR_USER_EDIT alpha beta'
  const mergedHistory: string[] = ['', 'PRIOR_USER_EDIT alpha beta']
  let undoCalls = 0
  let inverseDispatchCount = 0
  let inverseDispatchMeta: Map<string, unknown> = new Map()
  let throwOnInverseDispatch = false
  let selection = { from: 2, to: 6 }

  const mergedHistoryEditor = {
    state: {
      get doc() { return makeParagraphDoc(currentText) },
      get selection() { return selection },
      get tr() {
        const steps: Array<{ invert: (docBefore: string) => () => void }> = []
        const docs: string[] = []
        const pendingForward: Array<() => void> = []
        const pendingInverse: Array<() => void> = []
        const meta = new Map<string, unknown>()
        const trObj = {
          steps,
          docs,
          setMeta(key: string, value: unknown) {
            meta.set(key, value)
            return trObj
          },
          insertText(replacement: string, from: number, to: number) {
            const beforeText = currentText
            docs.push(beforeText)
            steps.push({
              invert: (docBefore: string) => () => {
                currentText = docBefore
              },
            })
            const startIdx = Math.max(0, from - 1)
            const endIdx = Math.max(startIdx, to - 1)
            pendingForward.push(() => {
              currentText = currentText.slice(0, startIdx) + replacement + currentText.slice(endIdx)
            })
            return trObj
          },
          step(invFn: () => void) {
            pendingInverse.push(invFn)
            return trObj
          },
          _commit() {
            if (pendingInverse.length > 0) {
              if (throwOnInverseDispatch) {
                throw new Error('simulated inverse dispatch error')
              }
              inverseDispatchCount += 1
              inverseDispatchMeta = meta
              for (const fn of pendingInverse) fn()
              return
            }
            // Simulate ProseMirror history merging both batch steps into a single history group.
            if (mergedHistory.length === 2) {
              mergedHistory.push(currentText)
            }
            for (const fn of pendingForward) fn()
          },
        }
        return trObj
      },
    },
    view: {
      dispatch(tr: { _commit?: () => void }) {
        tr._commit?.()
      },
    },
    commands: {
      setTextSelection(sel: { from: number; to: number }) {
        selection = { from: sel.from, to: sel.to }
        return true
      },
      undo() {
        undoCalls += 1
        if (mergedHistory.length <= 1) return false
        mergedHistory.pop()
        currentText = mergedHistory[mergedHistory.length - 1]
        return true
      },
      insertContentAt() {
        mergedHistory.push(currentText)
        currentText += ' APPENDED'
        return true
      },
    },
  }

  const tracker = beginWordBatchTracking(mergedHistoryEditor)
  try {
    const step1 = replaceWordTextEnhanced(mergedHistoryEditor, {
      action: 'replaceText',
      search: 'alpha',
      replace: 'ALPHA',
    }) as { success: boolean }
    const step2 = replaceWordTextEnhanced(mergedHistoryEditor, {
      action: 'replaceText',
      search: 'beta',
      replace: 'BETA',
    }) as { success: boolean }
    assert.equal(step1.success, true)
    assert.equal(step2.success, true)
    assert.equal(currentText, 'PRIOR_USER_EDIT ALPHA BETA')
    assert.equal(tracker.appliedSteps, 2)
    assert.equal(tracker.allStepsInvertible, true)
    assert.equal(tracker.inverseStepBatches.length, 2)

    selection = { from: 10, to: 10 }
    const rolledBack = rollbackWordBatch(mergedHistoryEditor, tracker)
    assert.equal(rolledBack, true)
    assert.equal(undoCalls, 0, 'rollbackWordBatch must prefer inverseStepBatches over editor.commands.undo()')
    assert.equal(inverseDispatchCount, 1)
    assert.equal(inverseDispatchMeta.get(AGENT_EDIT_META_KEY), true)
    assert.equal(currentText, 'PRIOR_USER_EDIT alpha beta', 'PRIOR_USER_EDIT must be preserved after inverse rollback')
    assert.deepEqual(selection, { from: 2, to: 6 }, 'initial selection must be restored')
  } finally {
    endWordBatchTracking(tracker)
  }

  // 12b. When inverseStepBatches dispatch throws, return false cleanly without calling undo().
  undoCalls = 0
  throwOnInverseDispatch = true
  const failingInvTracker = beginWordBatchTracking(mergedHistoryEditor)
  try {
    const step = replaceWordTextEnhanced(mergedHistoryEditor, {
      action: 'replaceText',
      search: 'alpha',
      replace: 'ALPHA',
    }) as { success: boolean }
    assert.equal(step.success, true)
    const rolledBack = rollbackWordBatch(mergedHistoryEditor, failingInvTracker)
    assert.equal(rolledBack, true, 'throwing inverseStepBatches dispatch falls back to tryUndo() under #331')
    assert.equal(undoCalls, 1, 'tryUndo() fallback runs once when inverse replay throws under #331')
  } finally {
    throwOnInverseDispatch = false
    endWordBatchTracking(failingInvTracker)
  }

  // 12c. Non-invertible batch step falls back to editor.commands.undo().
  currentText = 'PRIOR_USER_EDIT alpha beta'
  mergedHistory.length = 0
  mergedHistory.push('', 'PRIOR_USER_EDIT alpha beta')
  undoCalls = 0
  const fallbackTracker = beginWordBatchTracking(mergedHistoryEditor)
  try {
    const ins = insertWordContentEnhanced(mergedHistoryEditor, {
      action: 'insertText',
      text: 'extra',
      position: 'end',
    }) as { success: boolean }
    assert.equal(ins.success, true)
    assert.equal(fallbackTracker.allStepsInvertible, false)
    const rolledBack = rollbackWordBatch(mergedHistoryEditor, fallbackTracker)
    assert.equal(rolledBack, true)
    assert.equal(undoCalls, 1, 'non-invertible batch must fall back to editor.commands.undo()')
    assert.equal(currentText, 'PRIOR_USER_EDIT alpha beta')
  } finally {
    endWordBatchTracking(fallbackTracker)
  }
}

const makeLeaf = (name: string, nodeSize = 1): MockBlockNode => ({
  type: { name },
  children: [],
  childCount: 0,
  nodeSize,
  forEach() {},
})

// 10. Non-empty sole table delete: replaceWith empty paragraph when schema supports it,
//     and reverse per-cell clear without crossing cell boundaries in restricted environments.
{
  const soleTable = makeContainer('table', [
    makeContainer('tableRow', [
      makeContainer('tableCell', [makeContainer('paragraph', [makeText('A1')], {}, true)]),
      makeContainer('tableCell', [makeContainer('paragraph', [makeText('B1')], {}, true)]),
    ]),
  ])
  const soleTableDoc = makeDoc([soleTable])
  const blocks = collectWordBlocks(soleTableDoc)
  assert.equal(blocks.length, 1)
  assert.equal(blocks[0].kind, 'table')
  assert.equal(blocks[0].cells?.length, 2)

  // 10a. Schema with paragraph + tr.replaceWith replaces the table with an empty paragraph.
  const emptyParaSentinel = { type: { name: 'paragraph' }, isEmptyParagraphSentinel: true }
  const replaceCalls: Array<[number, number, unknown]> = []
  const deleteCalls: Array<[number, number]> = []
  let dispatchCount = 0
  const schemaTableEditor = {
    state: {
      doc: soleTableDoc,
      schema: {
        nodes: {
          paragraph: {
            createAndFill() {
              return emptyParaSentinel
            },
          },
        },
      },
      tr: {
        setMeta() { return this },
        replaceWith(from: number, to: number, node: unknown) {
          replaceCalls.push([from, to, node])
          return this
        },
        delete(from: number, to: number) {
          deleteCalls.push([from, to])
          return this
        },
      },
    },
    view: {
      dispatch() {
        dispatchCount += 1
      },
    },
  }
  const replaceRes = deleteWordBlockEnhanced(schemaTableEditor, {
    action: 'deleteBlock',
    blockIndex: 1,
  }) as { success: boolean; changed?: boolean; deletedBlock?: number }
  assert.equal(replaceRes.success, true)
  assert.equal(replaceRes.changed, true)
  assert.equal(replaceRes.deletedBlock, 1)
  assert.equal(dispatchCount, 1)
  assert.deepEqual(
    replaceCalls,
    [[0, soleTable.nodeSize, emptyParaSentinel]],
    'sole table delete with paragraph schema must replace entire table with empty paragraph',
  )
  assert.deepEqual(deleteCalls, [], 'sole table replaceWith path must not call tr.delete')

  // 10b. Restricted environment (no schema / no replaceWith) clears cells in reverse order without crossing cells.
  const cellDeleteCalls: Array<[number, number]> = []
  let fallbackDispatches = 0
  const restrictedTableEditor = {
    state: {
      doc: soleTableDoc,
      tr: {
        setMeta() { return this },
        delete(from: number, to: number) {
          cellDeleteCalls.push([from, to])
          return this
        },
      },
    },
    view: {
      dispatch() {
        fallbackDispatches += 1
      },
    },
  }
  const fallbackRes = deleteWordBlockEnhanced(restrictedTableEditor, {
    action: 'deleteBlock',
    blockIndex: 1,
  }) as { success: boolean; changed?: boolean }
  assert.equal(fallbackRes.success, true)
  assert.equal(fallbackRes.changed, true)
  assert.equal(fallbackDispatches, 1)
  const [cell1, cell2] = blocks[0].cells!
  assert.deepEqual(
    cellDeleteCalls,
    [
      [cell2.runs[0].from, cell2.runs[cell2.runs.length - 1].to],
      [cell1.runs[0].from, cell1.runs[cell1.runs.length - 1].to],
    ],
    'restricted sole table delete must clear each cell in reverse position order without crossing cell boundaries',
  )
}

// 11. Empty sole table delete: returns clearedOnly without deleting tableRow in restricted env.
{
  const emptySoleTable = makeContainer('table', [
    makeContainer('tableRow', [
      makeContainer('tableCell', [makeContainer('paragraph', [], {}, true)]),
      makeContainer('tableCell', [makeContainer('paragraph', [], {}, true)]),
    ]),
  ])
  const emptyTableDoc = makeDoc([emptySoleTable])
  const deleteCalls: Array<[number, number]> = []
  let dispatches = 0
  const emptyTableEditor = {
    state: {
      doc: emptyTableDoc,
      tr: {
        setMeta() { return this },
        delete(from: number, to: number) {
          deleteCalls.push([from, to])
          return this
        },
      },
    },
    view: {
      dispatch() {
        dispatches += 1
      },
    },
  }
  const emptyRes = deleteWordBlockEnhanced(emptyTableEditor, {
    action: 'deleteBlock',
    blockIndex: 1,
  }) as { success: boolean; changed?: boolean; deletedBlock?: number; clearedOnly?: boolean }
  assert.equal(emptyRes.success, true)
  assert.equal(emptyRes.changed, false)
  assert.equal(emptyRes.deletedBlock, 1)
  assert.equal(emptyRes.clearedOnly, true)
  assert.equal(dispatches, 0, 'empty sole table in restricted env must not dispatch tr')
  assert.deepEqual(deleteCalls, [], 'empty sole table in restricted env must not delete tableRow nodes')
}

// 12. Single block with hardBreak supports multiline replaceWordTextEnhanced and formatWordTextEnhanced.
{
  const hbPara = makeContainer(
    'paragraph',
    [makeText('Line 1'), makeLeaf('hardBreak', 1), makeText('Line 2')],
    {},
    true,
  )
  const hbDoc = makeDoc([hbPara])
  const insertTextCalls: Array<[string, number, number]> = []
  const hbReplaceEditor = {
    state: {
      doc: hbDoc,
      tr: {
        setMeta() { return this },
        insertText(text: string, from: number, to: number) {
          insertTextCalls.push([text, from, to])
          return this
        },
      },
    },
    view: { dispatch() {} },
  }
  const hbReplaceRes = replaceWordTextEnhanced(hbReplaceEditor, {
    action: 'replaceText',
    search: 'Line 1\nLine 2',
    replace: 'Merged line',
  }) as { success: boolean; replaced?: number }
  assert.equal(hbReplaceRes.success, true, 'multiline replace must match hardBreak inside single block')
  assert.equal(hbReplaceRes.replaced, 1)
  assert.deepEqual(insertTextCalls, [['Merged line', 1, 1 + 'Line 1'.length + 1 + 'Line 2'.length]])

  // formatWordTextEnhanced on the same single block with hardBreak.
  let currentSelection: { from: number; to: number } = { from: 1, to: 1 }
  let formattedRange: { from: number; to: number } | null = null
  const hbFormatEditor = {
    state: {
      doc: hbDoc,
      selection: { from: 1, to: 1 },
    },
    commands: {
      setTextSelection(sel: { from: number; to: number } | number) {
        if (typeof sel === 'number') {
          currentSelection = { from: sel, to: sel }
        } else {
          currentSelection = { from: sel.from, to: sel.to }
        }
      },
      setBold() {
        formattedRange = { ...currentSelection }
      },
    },
  }
  const hbFormatRes = formatWordTextEnhanced(hbFormatEditor, {
    action: 'formatText',
    search: 'Line 1\nLine 2',
    bold: true,
    blockIndex: 1,
  }) as { success: boolean }
  assert.equal(hbFormatRes.success, true, 'multiline format must match hardBreak inside single block')
  assert.deepEqual(formattedRange, { from: 1, to: 1 + 'Line 1'.length + 1 + 'Line 2'.length })
}

// 13. Multi-paragraph table cell supports multiline replaceWordTextEnhanced.
{
  const multiParaTable = makeContainer('table', [
    makeContainer('tableRow', [
      makeContainer('tableCell', [
        makeContainer('paragraph', [makeText('Cell line 1')], {}, true),
        makeContainer('paragraph', [makeText('Cell line 2')], {}, true),
      ]),
    ]),
  ])
  const cellDoc = makeDoc([multiParaTable])
  const blocks = collectWordBlocks(cellDoc)
  const cell = blocks[0].cells![0]
  assert.equal(cell.text, 'Cell line 1\nCell line 2')

  const insertTextCalls: Array<[string, number, number]> = []
  const cellEditor = {
    state: {
      doc: cellDoc,
      tr: {
        setMeta() { return this },
        insertText(text: string, from: number, to: number) {
          insertTextCalls.push([text, from, to])
          return this
        },
      },
    },
    view: { dispatch() {} },
  }
  const cellRes = replaceWordTextEnhanced(cellEditor, {
    action: 'replaceText',
    search: 'Cell line 1\nCell line 2',
    replace: 'Cell merged',
    blockIndex: 1,
  }) as { success: boolean; replaced?: number }
  assert.equal(cellRes.success, true, 'multiline replace must match across paragraphs within a table cell')
  assert.equal(cellRes.replaced, 1)
  assert.deepEqual(
    insertTextCalls,
    [['Cell merged', cell.runs[0].from, cell.runs[cell.runs.length - 1].to]],
  )
}

// 14. Cross-block multiline replace stays intact and contiguous blocks with hardBreak do not duplicate candidates.
{
  const p1 = makeContainer(
    'paragraph',
    [makeText('Alpha'), makeLeaf('hardBreak', 1), makeText('Beta')],
    {},
    true,
  )
  const p2 = makeContainer('paragraph', [makeText('Gamma')], {}, true)
  const crossDoc = makeDoc([p1, p2])
  const blocks = collectWordBlocks(crossDoc)

  // 14a. Intra-block hardBreak query in a multi-block doc must NOT trigger AMBIGUOUS_MATCH from duplicate scans.
  const intraCalls: Array<[string, number, number]> = []
  const intraEditor = {
    state: {
      doc: crossDoc,
      tr: {
        setMeta() { return this },
        insertText(text: string, from: number, to: number) {
          intraCalls.push([text, from, to])
          return this
        },
      },
    },
    view: { dispatch() {} },
  }
  const intraRes = replaceWordTextEnhanced(intraEditor, {
    action: 'replaceText',
    search: 'Alpha\nBeta',
    replace: 'AlphaBeta',
  }) as { success: boolean; replaced?: number; error?: string }
  assert.equal(intraRes.success, true, `expected single deduplicated match, got ${intraRes.error ?? 'ok'}`)
  assert.equal(intraRes.replaced, 1)
  // Prefix run 'Alpha' and suffix run 'Beta' are unchanged, so mark-preserving replace trims to the hardBreak run.
  assert.deepEqual(intraCalls, [['', blocks[0].runs[1].from, blocks[0].runs[1].to]])

  // 14b. Existing cross-block multiline replace (Beta -> Gamma across p1 & p2) still works.
  const crossCalls: Array<[string, number, number]> = []
  const crossEditor = {
    state: {
      doc: crossDoc,
      tr: {
        setMeta() { return this },
        insertText(text: string, from: number, to: number) {
          crossCalls.push([text, from, to])
          return this
        },
      },
    },
    view: { dispatch() {} },
  }
  const crossRes = replaceWordTextEnhanced(crossEditor, {
    action: 'replaceText',
    search: 'Beta\nGamma',
    replace: 'BetaGamma',
  }) as { success: boolean; replaced?: number }
  assert.equal(crossRes.success, true, 'cross-block multiline replace across adjacent paragraphs must still succeed')
  assert.equal(crossRes.replaced, 1)
  assert.deepEqual(crossCalls, [['BetaGamma', blocks[0].runs[2].from, blocks[1].runs[0].to]])
}

// 15. Atom node (crossReference) truncation prevents out-of-bounds runs and cross-paragraph swallowing.
{
  const makeAtomWithInnerText = (name: string, innerText: string, nodeSize = 1) => ({
    type: { name, spec: { atom: true } },
    isAtom: true,
    nodeSize,
    childCount: 1,
    forEach(fn: (child: MockTextNode, offset: number, idx: number) => void) {
      fn(makeText(innerText), 0, 0)
    },
  })

  const refNode = makeAtomWithInnerText('crossReference', 'Target Bookmark Heading', 1)
  const refPara = makeContainer(
    'paragraph',
    [makeText('See '), refNode as unknown as MockBlockNode, makeText(' for details.')],
    {},
    true,
  )
  const nextBookmarkStart = {
    type: { name: 'bookmarkStart' },
    attrs: { id: '1', name: 'sec_target' },
    nodeSize: 2,
    childCount: 0,
    forEach() {},
  }
  const nextBookmarkEnd = {
    type: { name: 'bookmarkEnd', spec: { atom: true } },
    isAtom: true,
    attrs: { id: '1' },
    nodeSize: 1,
    childCount: 0,
    forEach() {},
  }
  const nextPara = makeContainer(
    'paragraph',
    [
      nextBookmarkStart as unknown as MockBlockNode,
      makeText('Next paragraph text'),
      nextBookmarkEnd as unknown as MockBlockNode,
    ],
    {},
    true,
  )
  const refDoc = makeDoc([refPara, nextPara])
  const blocks = collectWordBlocks(refDoc)
  assert.equal(blocks.length, 2)
  assert.equal(blocks[0].text, 'See  for details.')
  assert.equal(blocks[0].runs.length, 2)
  assert.equal(blocks[0].obstacles?.length, 1)
  assert.equal(blocks[0].obstacles?.[0].kind, 'crossReference')
  assert.equal(blocks[0].obstacles?.[0].isAtom, true)
  for (const run of blocks[0].runs) {
    assert.ok(run.from >= blocks[0].contentFrom && run.to <= blocks[0].contentTo, 'run must stay within paragraph bounds')
  }
  assert.equal(blocks[1].text, 'Next paragraph text')

  let dispatchCount = 0
  const refEditor = {
    state: {
      doc: refDoc,
      tr: {
        setMeta() { return this },
        insertText() { return this },
      },
    },
    view: {
      dispatch() {
        dispatchCount += 1
      },
    },
  }
  // Searching the internal REF text must NOT match an out-of-bounds run or swallow nextPara.
  const refSearchRes = replaceWordTextEnhanced(refEditor, {
    action: 'replaceText',
    search: 'Target Bookmark Heading',
    replace: 'CORRUPTED',
  }) as { success: boolean; error?: string; replaced?: number }
  assert.equal(refSearchRes.success, false)
  assert.equal(refSearchRes.error, 'MATCH_NOT_FOUND')
  assert.equal(refSearchRes.replaced, 0)
  assert.equal(dispatchCount, 0)
}

// 16. Inline obstacles (image, bookmarkStart/End, crossReference) reject cross-node edits
//     while preserving single-side trimmed edits and single-run mark-preserving edits.
{
  const makeInlineNode = (name: string, nodeSize: number, isAtom = false) => ({
    type: { name, spec: { atom: isAtom } },
    isAtom,
    isLeaf: !isAtom && nodeSize === 1,
    nodeSize,
    childCount: 0,
    forEach() {},
  })

  const linkMark = { type: { name: 'link' } } as unknown as { type: string }
  const rStyleMark = { type: { name: 'runProperties' } } as unknown as { type: string }
  const compositePara = makeContainer(
    'paragraph',
    [
      makeText('Left ', [rStyleMark]),
      makeInlineNode('image', 1, false) as unknown as MockBlockNode,
      makeText(' Middle '),
      makeInlineNode('bookmarkStart', 2, false) as unknown as MockBlockNode,
      makeText('Bookmarked', [linkMark]),
      makeInlineNode('bookmarkEnd', 1, true) as unknown as MockBlockNode,
      makeText(' Right'),
    ],
    {},
    true,
  )
  const compositeDoc = makeDoc([compositePara])
  const blocks = collectWordBlocks(compositeDoc)
  assert.equal(blocks.length, 1)
  assert.equal(blocks[0].obstacles?.length, 3)

  const replaceWithCalls: Array<[number, number, string, readonly unknown[]]> = []
  const insertTextCalls: Array<[string, number, number]> = []
  let dispatchCount = 0
  const compositeEditor = {
    state: {
      doc: compositeDoc,
      selection: { from: 1, to: 1 },
      schema: {
        text(text: string, marks: readonly unknown[]) {
          return { text, marks }
        },
      },
      tr: {
        setMeta() { return this },
        replaceWith(from: number, to: number, node: { text: string; marks: readonly unknown[] }) {
          replaceWithCalls.push([from, to, node.text, node.marks])
          return this
        },
        insertText(text: string, from: number, to: number) {
          insertTextCalls.push([text, from, to])
          return this
        },
      },
    },
    view: {
      dispatch() {
        dispatchCount += 1
      },
    },
    commands: {
      setTextSelection() { return true },
      setBold() { return true },
    },
  }

  // 16a. Both-side edit crossing inline image must be explicitly rejected without dispatching.
  const crossImageRes = replaceWordTextEnhanced(compositeEditor, {
    action: 'replaceText',
    search: 'Left  Middle',
    replace: 'ChangedLeft  ChangedMiddle',
  }) as { success: boolean; changed?: boolean; replaced?: number; error?: string; obstacles?: Array<{ kind: string }> }
  assert.equal(crossImageRes.success, false)
  assert.equal(crossImageRes.changed, false)
  assert.equal(crossImageRes.replaced, 0)
  assert.match(crossImageRes.error ?? '', /^INLINE_NODE_OBSTACLE:/)
  assert.equal(crossImageRes.obstacles?.[0]?.kind, 'image')
  assert.equal(dispatchCount, 0)

  // 16b. Both-side edit crossing bookmarkStart must be explicitly rejected (no orphan bookmarkEnd).
  const crossBookmarkRes = replaceWordTextEnhanced(compositeEditor, {
    action: 'replaceText',
    search: 'Middle Bookmarked',
    replace: 'NewMiddle ChangedItem',
  }) as { success: boolean; error?: string; obstacles?: Array<{ kind: string }> }
  assert.equal(crossBookmarkRes.success, false)
  assert.match(crossBookmarkRes.error ?? '', /^INLINE_NODE_OBSTACLE:/)
  assert.equal(crossBookmarkRes.obstacles?.[0]?.kind, 'bookmarkStart')
  assert.equal(dispatchCount, 0)

  // 16c. Single-side edit whose search spans the image but only modifies the left side trims and succeeds.
  const singleSideRes = replaceWordTextEnhanced(compositeEditor, {
    action: 'replaceText',
    search: 'Left  Middle',
    replace: 'UpdatedLeft  Middle',
  }) as { success: boolean; replaced?: number }
  assert.equal(singleSideRes.success, true)
  assert.equal(singleSideRes.replaced, 1)
  assert.equal(dispatchCount, 1)
  assert.equal(replaceWithCalls.length, 1)
  assert.equal(replaceWithCalls[0][0], 1)
  assert.equal(replaceWithCalls[0][1], 6)
  assert.equal(replaceWithCalls[0][2], 'UpdatedLeft ')
  assert.deepEqual(replaceWithCalls[0][3], [rStyleMark])

  // 16d. Single-run edit inside bookmark + link mark succeeds and preserves link mark.
  replaceWithCalls.length = 0
  const linkEditRes = replaceWordTextEnhanced(compositeEditor, {
    action: 'replaceText',
    search: 'Bookmarked',
    replace: 'UpdatedBookmark',
  }) as { success: boolean; replaced?: number }
  assert.equal(linkEditRes.success, true)
  assert.equal(linkEditRes.replaced, 1)
  assert.equal(replaceWithCalls.length, 1)
  assert.equal(replaceWithCalls[0][2], 'UpdatedBookmark')
  assert.deepEqual(replaceWithCalls[0][3], [linkMark])

  // 16e. formatWordTextEnhanced spanning inline obstacle must be explicitly rejected.
  const fmtObstacleRes = formatWordTextEnhanced(compositeEditor, {
    action: 'formatText',
    search: 'Left  Middle',
    bold: true,
  }) as { success: boolean; changed?: boolean; error?: string; obstacles?: Array<{ kind: string }> }
  assert.equal(fmtObstacleRes.success, false)
  assert.equal(fmtObstacleRes.changed, false)
  assert.match(fmtObstacleRes.error ?? '', /^INLINE_NODE_OBSTACLE:/)
  assert.equal(fmtObstacleRes.obstacles?.[0]?.kind, 'image')
}

// 17. SuperDoc 1.44.0 paragraphProperties.styleId, numberingProperties, and listRendering.markerText detection.
{
  const sdHeading1 = makeContainer(
    'paragraph',
    [makeText('Chapter 1')],
    { paragraphProperties: { styleId: 'Heading1' }, listRendering: null },
    true,
  )
  const sdHeading3 = makeContainer(
    'paragraph',
    [makeText('Subsection 1.1.1')],
    { paragraphProperties: { styleId: 'heading 3' }, listRendering: null },
    true,
  )
  const sdDirectList = makeContainer(
    'paragraph',
    [makeText('Direct numPr item')],
    {
      paragraphProperties: { numberingProperties: { numId: 1, ilvl: 0 } },
      listRendering: { markerText: '1.', path: [1], numberingType: 'decimal' },
    },
    true,
  )
  const sdDirectListNoRendering = makeContainer(
    'paragraph',
    [makeText('Direct numPr without listRendering')],
    {
      paragraphProperties: { numberingProperties: { numId: '2', ilvl: 0 } },
      listRendering: null,
    },
    true,
  )
  const sdStyleList = makeContainer(
    'paragraph',
    [makeText('Style-inherited list item')],
    {
      paragraphProperties: { styleId: 'ListStyled' },
      listRendering: { markerText: 'a)', path: [1], numberingType: 'lowerLetter' },
    },
    true,
  )
  const sdDisabledNumPr = makeContainer(
    'paragraph',
    [makeText('Explicitly unnumbered paragraph')],
    {
      paragraphProperties: { numberingProperties: { numId: 0, ilvl: 0 } },
      listRendering: null,
    },
    true,
  )

  const sdDoc = makeDoc([
    sdHeading1,
    sdHeading3,
    sdDirectList,
    sdDirectListNoRendering,
    sdStyleList,
    sdDisabledNumPr,
  ])
  const defaultReadRes = readWordDocument({ state: { doc: sdDoc } }) as {
    success: boolean
    content?: string
    outline?: Array<{ blockIndex: number; level: number; text: string }>
    blocks?: unknown
  }
  assert.equal(defaultReadRes.success, true)
  assert.equal(defaultReadRes.blocks, undefined, 'default readWordDocument must omit duplicate blocks payload')

  const readRes = readWordDocument({ state: { doc: sdDoc } }, { includeBlocksMetadata: true }) as {
    success: boolean
    content?: string
    outline?: Array<{ blockIndex: number; level: number; text: string }>
    blocks?: Array<{
      blockIndex: number
      kind: string
      headingLevel?: number
      listMarker?: string
      text?: string
      headingPath?: string[]
      contextHash?: string
      occurrence?: number
    }>
  }
  assert.equal(readRes.success, true)
  assert.deepEqual(readRes.outline, [
    { blockIndex: 1, level: 1, text: 'Chapter 1' },
    { blockIndex: 2, level: 3, text: 'Subsection 1.1.1' },
  ])
  assert.equal(readRes.blocks?.[2]?.kind, 'listItem')
  assert.equal(readRes.blocks?.[2]?.listMarker, '1.')
  assert.equal(readRes.blocks?.[3]?.kind, 'listItem')
  assert.equal(readRes.blocks?.[3]?.listMarker, '-')
  assert.equal(readRes.blocks?.[4]?.kind, 'listItem')
  assert.equal(readRes.blocks?.[4]?.listMarker, 'a)')
  assert.equal(readRes.blocks?.[5]?.kind, 'paragraph')
  assert.equal(readRes.blocks?.[2]?.text, undefined, 'lightweight blocks metadata must not duplicate paragraph text')
  assert.ok((readRes.blocks?.[2]?.contextHash ?? '').length > 0)
  assert.match(readRes.content ?? '', /\[P1 \| H1\] Chapter 1/)
  assert.match(readRes.content ?? '', /\[P3 \| list:1\.\] Direct numPr item/)
  assert.match(readRes.content ?? '', /\[P5 \| list:a\)\] Style-inherited list item/)
}

// 19. 732-block corpus: WordStructureIndexCache hit, >85% payload reduction on Chapter 9 & Table T18, zero blocks text duplication.
{
  const corpusNodes: MockBlockNode[] = []
  let tableCounter = 0
  const chapterCount = 12
  const blocksPerChapter = 61 // 12 * 61 = 732 blocks
  for (let ch = 1; ch <= chapterCount; ch += 1) {
    corpusNodes.push(
      makeContainer('heading', [makeText(`第 ${ch} 章 业务规范与架构设计`)], { level: 1 }, true),
    )
    for (let i = 1; i < blocksPerChapter; i += 1) {
      if (i === 25 || (ch <= 8 && i === 45)) {
        tableCounter += 1
        corpusNodes.push(
          makeContainer('table', [
            makeContainer('tableRow', [
              makeContainer('tableCell', [makeContainer('paragraph', [makeText(`指标项-T${tableCounter}`)], {}, true)]),
              makeContainer('tableCell', [makeContainer('paragraph', [makeText(`目标值-T${tableCounter}`)], {}, true)]),
            ]),
            makeContainer('tableRow', [
              makeContainer('tableCell', [makeContainer('paragraph', [makeText(`延迟 P99 (T${tableCounter})`)], {}, true)]),
              makeContainer('tableCell', [makeContainer('paragraph', [makeText(`${tableCounter * 10}ms`)], {}, true)]),
            ]),
          ]),
        )
      } else {
        corpusNodes.push(
          makeContainer(
            'paragraph',
            [
              makeText(
                `第 ${ch} 章第 ${i} 段详细说明内容：包含系统 SLA 指标、缓存失效边界、以及长文档读取性能验证数据。`.repeat(3),
              ),
            ],
            {},
            true,
          ),
        )
      }
    }
  }
  assert.equal(corpusNodes.length, 732, 'expected 732-block corpus')
  assert.ok(tableCounter >= 18, `expected at least 18 tables, got ${tableCounter}`)

  const corpusDoc = makeDoc(corpusNodes)
  const corpusEditor = { state: { doc: corpusDoc, selection: { from: 1, to: 1 } } }
  const cacheKey = { filePath: '/mock/long-732.docx', documentGeneration: 1, revision: 0 }

  wordStructureIndexCache.clear()
  wordStructureIndexCache.resetStats()

  const defaultRead = readWordDocument(corpusEditor, { cacheKey })
  assert.equal(defaultRead.success, true)
  assert.equal(defaultRead.totalBlocks, 732)
  assert.equal(defaultRead.blocks, undefined, 'default read must not include duplicate blocks payload')
  const defaultPayloadSize = JSON.stringify(defaultRead).length

  const statsAfterFirst = wordStructureIndexCache.getStats()
  assert.equal(statsAfterFirst.misses, 1)
  assert.equal(statsAfterFirst.hits, 0)

  const ch9Read = readWordDocument(corpusEditor, {
    mode: 'slice',
    sectionHeading: '第 9 章 业务规范与架构设计',
    cacheKey,
  })
  assert.equal(ch9Read.success, true)
  assert.match(ch9Read.content ?? '', /第 9 章 业务规范与架构设计/)
  assert.equal(ch9Read.blocks, undefined)
  const ch9PayloadSize = JSON.stringify(ch9Read).length

  const t18Read = readWordDocument(corpusEditor, {
    mode: 'slice',
    tableIndex: 18,
    cacheKey,
  })
  assert.equal(t18Read.success, true)
  assert.match(t18Read.content ?? '', /Table T18/)
  assert.match(t18Read.content ?? '', /指标项-T18/)
  assert.equal(t18Read.blocks, undefined)
  const t18PayloadSize = JSON.stringify(t18Read).length

  const outlineRead = readWordDocument(corpusEditor, { mode: 'outline', cacheKey })
  assert.equal(outlineRead.success, true)
  assert.equal(Array.isArray(outlineRead.sections), true)
  assert.equal(Array.isArray(outlineRead.tables), true)
  assert.equal((outlineRead.sections as unknown[]).length, 12)
  assert.equal((outlineRead.tables as unknown[]).length, tableCounter)

  const statsAfterSlices = wordStructureIndexCache.getStats()
  assert.equal(statsAfterSlices.misses, 1, 'repeated section/table/outline reads must reuse structure cache')
  assert.equal(statsAfterSlices.hits, 3)

  const t18ReductionRatio = 1 - (t18PayloadSize / defaultPayloadSize)
  assert.ok(
    t18ReductionRatio > 0.85,
    `expected Table T18 payload reduction > 85%, got ${(t18ReductionRatio * 100).toFixed(1)}%`,
  )
  assert.ok(
    ch9PayloadSize < defaultPayloadSize * 0.35,
    `expected Chapter 9 slice payload to be much smaller than default read (${ch9PayloadSize} vs ${defaultPayloadSize})`,
  )

  // Cache invalidation on revision change
  wordStructureIndexCache.invalidate(cacheKey.filePath)
  const afterInvalidate = readWordDocument(corpusEditor, {
    mode: 'slice',
    tableIndex: 18,
    cacheKey: { ...cacheKey, revision: 1 },
  })
  assert.equal(afterInvalidate.success, true)
  assert.equal(wordStructureIndexCache.getStats().misses, 2)
}

// 20. Mammoth fallback text truncation respects WORD_MAX_READ_CHARS and 256 KiB IPC byte cap.
{
  const hugeCjk = '中文超长文档降级读取安全测试段落内容。'.repeat(6000) // ~108k chars, ~324 KiB UTF-8
  const capped = truncateWordFallbackText(hugeCjk)
  assert.equal(capped.truncated, true)
  assert.ok(capped.content.length <= WORD_MAX_READ_CHARS + 300)
  assert.ok(capped.shownBytes <= WORD_MAX_READ_BYTES, `expected shownBytes <= ${WORD_MAX_READ_BYTES}, got ${capped.shownBytes}`)
  assert.ok(capped.shownBytes < 256 * 1024, 'must remain strictly below 256 KiB IPC cap')
  assert.match(capped.content, /Truncated fallback Word text/)
}

// Helper classes modeling ProseMirror HistoryState/Branch for history-stack & rollback regression tests.
class MockHistoryBranch {
  static empty = new MockHistoryBranch([])
  items: string[]
  constructor(items: string[]) {
    this.items = items
  }
  get eventCount(): number {
    return this.items.length
  }
}

class MockHistoryState {
  done: MockHistoryBranch
  undone: MockHistoryBranch
  prevRanges: unknown
  prevTime: number
  prevComposition: number
  constructor(
    done: MockHistoryBranch,
    undone: MockHistoryBranch,
    prevRanges: unknown = null,
    prevTime = 0,
    prevComposition = -1,
  ) {
    this.done = done
    this.undone = undone
    this.prevRanges = prevRanges
    this.prevTime = prevTime
    this.prevComposition = prevComposition
  }
}

// 21. Non-default history plugin key ('history$1') clears Redo branch after rollbackWordBatch (PROBE-1B).
{
  const makeParagraphDoc = (text: string) => makeDoc([makeContainer('paragraph', [makeText(text)], {}, true)])
  let currentText = 'PRIOR_USER_EDIT alpha'
  let historyState = new MockHistoryState(
    new MockHistoryBranch(['initial-before-user']),
    MockHistoryBranch.empty,
  )
  const dispatchedMetaKeys: string[] = []
  let undoCalls = 0

  const history1Editor = {
    state: {
      get doc() { return makeParagraphDoc(currentText) },
      selection: { from: 1, to: 1 },
      plugins: [
        {
          key: 'history$1',
          getState: () => historyState,
        },
      ],
      get tr() {
        const meta = new Map<string, unknown>()
        const steps: Array<{ invert: (docBefore: string) => () => void }> = []
        const docs: string[] = []
        const pending: Array<() => void> = []
        const trObj = {
          steps,
          docs,
          setMeta(key: string, value: unknown) {
            meta.set(key, value)
            return trObj
          },
          insertText(replacement: string, from: number, to: number) {
            const before = currentText
            docs.push(before)
            steps.push({ invert: (docBefore: string) => () => { currentText = docBefore } })
            const startIdx = Math.max(0, from - 1)
            const endIdx = Math.max(startIdx, to - 1)
            pending.push(() => {
              currentText = currentText.slice(0, startIdx) + replacement + currentText.slice(endIdx)
            })
            return trObj
          },
          _commit() {
            for (const key of meta.keys()) dispatchedMetaKeys.push(key)
            const history1Meta = meta.get('history$1') as { historyState?: MockHistoryState } | undefined
            if (history1Meta?.historyState) {
              historyState = history1Meta.historyState
              return
            }
            if (pending.length > 0) {
              const prev = currentText
              for (const fn of pending) fn()
              historyState = new MockHistoryState(
                new MockHistoryBranch([...historyState.done.items, prev]),
                MockHistoryBranch.empty,
              )
            }
          },
        }
        return trObj
      },
    },
    view: {
      dispatch(tr: { _commit?: () => void }) {
        tr._commit?.()
      },
    },
    commands: {
      setTextSelection() { return true },
      undo() {
        undoCalls += 1
        if (historyState.done.items.length === 0) return false
        const doneItems = [...historyState.done.items]
        const popped = doneItems.pop()!
        const undoneItems = [...historyState.undone.items, currentText]
        currentText = popped
        historyState = new MockHistoryState(
          new MockHistoryBranch(doneItems),
          new MockHistoryBranch(undoneItems),
        )
        return true
      },
    },
  }

  const tracker = beginWordBatchTracking(history1Editor)
  try {
    const step = replaceWordTextEnhanced(history1Editor, {
      action: 'replaceText',
      search: 'alpha',
      replace: 'ALPHA',
    }) as { success: boolean }
    assert.equal(step.success, true)
    assert.equal(historyState.done.eventCount, 2)

    const rolledBack = rollbackWordBatch(history1Editor, tracker)
    assert.equal(rolledBack, true)
    assert.equal(undoCalls, 1)
    assert.equal(currentText, 'PRIOR_USER_EDIT alpha')
    assert.equal(historyState.done.eventCount, 1, 'prior user edit must remain on history$1.done')
    assert.equal(historyState.undone.eventCount, 0, 'clearWordRedoBranch must clear redo under history$1')
    assert.ok(dispatchedMetaKeys.includes('history$1'), 'must dispatch redo trim meta with resolved history$1 key')
    assert.ok(!dispatchedMetaKeys.includes('history$'), 'must not hardcode history$ when plugin key is history$1')
  } finally {
    endWordBatchTracking(tracker)
  }
}

// 22. Direct formatWordTextEnhanced (useChain = false) partial failure pops only created undo groups,
//     preserves Batch 1, clears Redo, and syncs activeWordBatchTracker (PROBE-3A).
{
  const makeParagraphDoc = (text: string) => makeDoc([makeContainer('paragraph', [makeText(text)], {}, true)])
  let currentTime = 1000
  let stateLabel = 'batch1-committed'
  let historyState = new MockHistoryState(
    new MockHistoryBranch(['before-batch1']),
    MockHistoryBranch.empty,
    null,
    0,
    -1,
  )
  let undoCalls = 0

  const applyDirectMutation = (nextLabel: string) => {
    const canMerge = historyState.prevTime > 0 && (currentTime - historyState.prevTime) < 500
    if (canMerge) {
      historyState = new MockHistoryState(
        historyState.done,
        MockHistoryBranch.empty,
        null,
        currentTime,
        -1,
      )
    } else {
      historyState = new MockHistoryState(
        new MockHistoryBranch([...historyState.done.items, stateLabel]),
        MockHistoryBranch.empty,
        null,
        currentTime,
        -1,
      )
    }
    stateLabel = nextLabel
  }

  const directFormatEditor = {
    state: {
      get doc() { return makeParagraphDoc('Hello world') },
      selection: { from: 1, to: 1 },
      get ['history$']() { return historyState },
      get tr() {
        const meta = new Map<string, unknown>()
        const trObj = {
          setMeta(key: string, value: unknown) {
            meta.set(key, value)
            return trObj
          },
          _commit() {
            if (meta.get('closeHistory$') === true) {
              historyState = new MockHistoryState(historyState.done, historyState.undone, null, 0, -1)
              return
            }
            const historyMeta = meta.get('history$') as { historyState?: MockHistoryState } | undefined
            if (historyMeta?.historyState) {
              historyState = historyMeta.historyState
            }
          },
        }
        return trObj
      },
    },
    view: {
      dispatch(tr: { _commit?: () => void }) {
        tr._commit?.()
      },
    },
    commands: {
      setTextSelection() { return true },
      setBold() {
        currentTime += 10
        applyDirectMutation('batch1+bold')
        return true
      },
      setItalic() {
        // Within 500ms: merges into the same ProseMirror undo group as setBold.
        currentTime += 10
        applyDirectMutation('batch1+bold+italic')
        return true
      },
      setColor() {
        return false
      },
      undo() {
        undoCalls += 1
        if (historyState.done.items.length === 0) return false
        const doneItems = [...historyState.done.items]
        const popped = doneItems.pop()!
        const undoneItems = [...historyState.undone.items, stateLabel]
        stateLabel = popped
        historyState = new MockHistoryState(
          new MockHistoryBranch(doneItems),
          new MockHistoryBranch(undoneItems),
          null,
          0,
          -1,
        )
        return true
      },
    },
  }

  const tracker2 = beginWordBatchTracking(directFormatEditor)
  try {
    const res = formatWordTextEnhanced(directFormatEditor, {
      action: 'formatText',
      search: 'world',
      bold: true,
      italic: true,
      color: '#ff0000',
    }) as { success: boolean; changed?: boolean; rolledBack?: boolean; error?: string }

    assert.equal(res.success, false)
    assert.equal(res.changed, false)
    assert.equal(res.rolledBack, true)
    assert.match(res.error ?? '', /setColor/)
    assert.equal(undoCalls, 1, 'must undo only the 1 merged format undo group, never over-undo Batch 1')
    assert.equal(stateLabel, 'batch1-committed', 'Batch 1 committed state must remain intact')
    assert.equal(historyState.done.eventCount, 1, 'Batch 1 must remain on history$.done')
    assert.equal(historyState.undone.eventCount, 0, 'failed direct format rollback must clear Redo branch')
    assert.equal(tracker2.appliedSteps, 0, 'tracker.appliedSteps must be restored after local rollback')
    assert.equal(tracker2.createdUndoGroups, 0, 'tracker.createdUndoGroups must be restored after local rollback')
    assert.equal(tracker2.lastObservedUndoDepth, 1, 'tracker.lastObservedUndoDepth must reflect post-rollback depth')
    assert.equal(tracker2.allStepsInvertible, true, 'tracker.allStepsInvertible must be restored')

    // Outer rollbackWordBatch must be a clean no-op with 0 additional undo calls.
    assert.equal(rollbackWordBatch(directFormatEditor, tracker2), true)
    assert.equal(undoCalls, 1)
    assert.equal(historyState.done.eventCount, 1)
  } finally {
    endWordBatchTracking(tracker2)
  }
}

// 23. Partial tryUndo() failure in rollbackWordBatch must NOT fall back to full tryInverseReplay() (PROBE-3B).
{
  const makeParagraphDoc = (text: string) => makeDoc([makeContainer('paragraph', [makeText(text)], {}, true)])
  let currentText = 'seed alpha beta'
  let historyState = new MockHistoryState(
    new MockHistoryBranch(['before-seed']),
    MockHistoryBranch.empty,
  )
  let undoCalls = 0
  let inverseReplayDispatches = 0

  const partialUndoFailEditor = {
    state: {
      get doc() { return makeParagraphDoc(currentText) },
      selection: { from: 1, to: 1 },
      get ['history$']() { return historyState },
      get tr() {
        const meta = new Map<string, unknown>()
        const steps: Array<{ invert: (docBefore: string) => () => void }> = []
        const docs: string[] = []
        const pendingForward: Array<() => void> = []
        const pendingInverse: Array<() => void> = []
        const trObj = {
          steps,
          docs,
          setMeta(key: string, value: unknown) {
            meta.set(key, value)
            return trObj
          },
          insertText(replacement: string, from: number, to: number) {
            const before = currentText
            docs.push(before)
            steps.push({ invert: (docBefore: string) => () => { currentText = docBefore } })
            const startIdx = Math.max(0, from - 1)
            const endIdx = Math.max(startIdx, to - 1)
            pendingForward.push(() => {
              currentText = currentText.slice(0, startIdx) + replacement + currentText.slice(endIdx)
            })
            return trObj
          },
          step(invFn: () => void) {
            pendingInverse.push(invFn)
            return trObj
          },
          _commit() {
            const historyMeta = meta.get('history$') as { historyState?: MockHistoryState } | undefined
            if (historyMeta?.historyState) {
              historyState = historyMeta.historyState
              return
            }
            if (pendingInverse.length > 0) {
              inverseReplayDispatches += 1
              for (const fn of pendingInverse) fn()
              return
            }
            if (pendingForward.length > 0) {
              const prev = currentText
              for (const fn of pendingForward) fn()
              historyState = new MockHistoryState(
                new MockHistoryBranch([...historyState.done.items, prev]),
                MockHistoryBranch.empty,
              )
            }
          },
        }
        return trObj
      },
    },
    view: {
      dispatch(tr: { _commit?: () => void }) {
        tr._commit?.()
      },
    },
    commands: {
      setTextSelection() { return true },
      undo() {
        undoCalls += 1
        // 1st undo succeeds; 2nd undo fails mid-rollback.
        if (undoCalls === 2) return false
        if (historyState.done.items.length === 0) return false
        const doneItems = [...historyState.done.items]
        const popped = doneItems.pop()!
        const undoneItems = [...historyState.undone.items, currentText]
        currentText = popped
        historyState = new MockHistoryState(
          new MockHistoryBranch(doneItems),
          new MockHistoryBranch(undoneItems),
        )
        return true
      },
    },
  }

  const tracker = beginWordBatchTracking(partialUndoFailEditor)
  try {
    const step1 = replaceWordTextEnhanced(partialUndoFailEditor, {
      action: 'replaceText',
      search: 'alpha',
      replace: 'ALPHA',
    }) as { success: boolean }
    const step2 = replaceWordTextEnhanced(partialUndoFailEditor, {
      action: 'replaceText',
      search: 'beta',
      replace: 'BETA',
    }) as { success: boolean }
    assert.equal(step1.success, true)
    assert.equal(step2.success, true)
    assert.equal(historyState.done.eventCount, 3)

    const rolledBack = rollbackWordBatch(partialUndoFailEditor, tracker)
    assert.equal(rolledBack, false, 'partial tryUndo() failure must return false')
    assert.equal(undoCalls, 2)
    assert.equal(inverseReplayDispatches, 0, 'partial tryUndo() failure must NOT trigger full tryInverseReplay()')
    assert.equal(historyState.done.eventCount, 2)
    assert.equal(historyState.undone.eventCount, 0, 'dirty redo branch from partial undo must be cleared')
    assert.equal(currentText, 'seed ALPHA beta')
  } finally {
    endWordBatchTracking(tracker)
  }
}

// 24. endWordBatchTracking symmetrically closes ProseMirror history group so user input within 500ms
//     forms an independent undo group (PROBE-4A/4B).
{
  const makeParagraphDoc = (text: string) => makeDoc([makeContainer('paragraph', [makeText(text)], {}, true)])
  let currentTime = 2000
  let currentText = 'initial text'
  let historyState = new MockHistoryState(MockHistoryBranch.empty, MockHistoryBranch.empty, null, 0, -1)
  let closeHistoryDispatches = 0

  const applyTimedEdit = (nextText: string) => {
    const canMerge = historyState.prevTime > 0 && (currentTime - historyState.prevTime) < 500
    if (canMerge) {
      historyState = new MockHistoryState(historyState.done, MockHistoryBranch.empty, null, currentTime, -1)
    } else {
      historyState = new MockHistoryState(
        new MockHistoryBranch([...historyState.done.items, currentText]),
        MockHistoryBranch.empty,
        null,
        currentTime,
        -1,
      )
    }
    currentText = nextText
  }

  const boundaryEditor = {
    state: {
      get doc() { return makeParagraphDoc(currentText) },
      selection: { from: 1, to: 1 },
      get ['history$']() { return historyState },
      get tr() {
        const meta = new Map<string, unknown>()
        const pending: Array<() => void> = []
        const trObj = {
          steps: [] as unknown[],
          docs: [] as unknown[],
          setMeta(key: string, value: unknown) {
            meta.set(key, value)
            return trObj
          },
          insertText(replacement: string, from: number, to: number) {
            const startIdx = Math.max(0, from - 1)
            const endIdx = Math.max(startIdx, to - 1)
            pending.push(() => {
              currentTime += 10
              applyTimedEdit(currentText.slice(0, startIdx) + replacement + currentText.slice(endIdx))
            })
            return trObj
          },
          _commit() {
            if (meta.get('closeHistory$') === true) {
              assert.equal(meta.get(AGENT_EDIT_META_KEY), true)
              closeHistoryDispatches += 1
              historyState = new MockHistoryState(historyState.done, historyState.undone, null, 0, -1)
              return
            }
            for (const fn of pending) fn()
          },
        }
        return trObj
      },
    },
    view: {
      dispatch(tr: { _commit?: () => void }) {
        tr._commit?.()
      },
    },
    commands: {
      setTextSelection() { return true },
      undo() {
        if (historyState.done.items.length === 0) return false
        const doneItems = [...historyState.done.items]
        const popped = doneItems.pop()!
        currentText = popped
        historyState = new MockHistoryState(
          new MockHistoryBranch(doneItems),
          MockHistoryBranch.empty,
          null,
          0,
          -1,
        )
        return true
      },
    },
  }

  const tracker = beginWordBatchTracking(boundaryEditor)
  assert.equal(closeHistoryDispatches, 1, 'beginWordBatchTracking must close history group')
  const aiRes = replaceWordTextEnhanced(boundaryEditor, {
    action: 'replaceText',
    search: 'initial',
    replace: 'AI_BATCH_1',
  }) as { success: boolean }
  assert.equal(aiRes.success, true)
  assert.equal(currentText, 'AI_BATCH_1 text')
  assert.equal(historyState.done.eventCount, 1)

  endWordBatchTracking(tracker)
  assert.equal(closeHistoryDispatches, 2, 'endWordBatchTracking must symmetrically close history group')

  // Simulate user typing within 50ms (< 500ms ProseMirror merge window) after batch completion.
  currentTime += 50
  applyTimedEdit('AI_BATCH_1 text + USER_TYPING')
  assert.equal(historyState.done.eventCount, 2, 'user edit within 500ms after AI batch must form a new undo group')

  // Single Ctrl+Z must revert ONLY user typing and preserve AI Batch 1.
  assert.equal(boundaryEditor.commands.undo(), true)
  assert.equal(currentText, 'AI_BATCH_1 text', 'single undo must preserve AI Batch 1 and only undo user typing')
  assert.equal(historyState.done.eventCount, 1)
}

console.log('word agent ops atomic chain & selection restore: ok')
