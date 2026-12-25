import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  documentBridge,
  type CodeEditorAdapter,
  type PdfDocumentBridgeAdapter,
} from '../src/lightweight-office/agent/document-bridge'
import {
  createPdfBridgeAdapter,
  type UsePdfBridgeAdapterOptions,
} from '../src/lightweight-office/editors/use-pdf-bridge-adapter'
import type { MuPdfWorkerClient } from '../src/lightweight-office/pdf/mupdf-client'
import type {
  PdfMutationResult,
  PdfTextAnnotationRecord,
  PdfTextLayer,
  PdfTextParagraph,
} from '../src/lightweight-office/pdf/mupdf-protocol'
import type { SystemFontFace } from '../src/lightweight-office/utils/system-fonts'
import type { DocumentEvent } from '../src/types/document'

async function verifyVisibleWordOperations(): Promise<void> {
  const insertedContent: string[] = []
  const appendedContent: Array<{ position: number; html: string }> = []
  const replacements: Array<{ text: string; from: number; to: number }> = []
  let dispatchCount = 0

  const transaction = {
    insertText(text: string, from: number, to: number) {
      replacements.push({ text, from, to })
      return transaction
    },
  }
  const activeEditor = {
    state: {
      doc: {
        content: { size: 12 },
        textContent: 'Unsaved live Word draft',
        descendants(visitor: (node: { isText: boolean; text: string }, position: number) => void) {
          visitor({ isText: true, text: 'Hello world' }, 1)
        },
      },
      tr: transaction,
    },
    view: {
      dispatch(value: unknown) {
        assert.equal(value, transaction)
        dispatchCount += 1
      },
    },
    commands: {
      insertContent(text: string) {
        insertedContent.push(text)
      },
      insertContentAt(position: number, html: string) {
        appendedContent.push({ position, html })
      },
    },
  }

  const events: DocumentEvent[] = []
  const unsubscribe = documentBridge.subscribeDocumentEvents((event) => events.push(event))
  documentBridge.setWord({ activeEditor } as never, 'visible-word.docx')

  // No matching disk file exists; the onscreen draft is authoritative.
  const liveRead = await documentBridge.execute({ action: 'readDocument' })
  assert.deepEqual(liveRead && typeof liveRead === 'object' && 'content' in liveRead && liveRead.content, 'Unsaved live Word draft')

  const insertResult = await documentBridge.execute({
    action: 'insertText',
    text: 'Visible insert',
    runId: 'word-run',
    operationId: 'word-insert',
    agentId: 'root-agent',
    agentName: 'Root Agent',
    baseRevision: 0,
  })
  assert.equal((insertResult as { success: boolean }).success, true)
  assert.deepEqual(insertedContent, ['<p>Visible insert</p>'])
  assert.ok(events.some((event) => event.type === 'operation-prepared' && event.operationId === 'word-insert'))
  assert.ok(events.some((event) => event.type === 'operation-applied' && event.operationId === 'word-insert'))

  // Model output is untrusted: HTML metacharacters must never reach SuperDoc's
  // HTML parser, and newlines must survive as separate paragraphs.
  const markupResult = await documentBridge.execute({
    action: 'insertText',
    text: 'a <b>bold</b> & <img src=x onerror=alert(1)>\nsecond line',
    runId: 'word-run',
    operationId: 'word-insert-markup',
    agentId: 'root-agent',
    agentName: 'Root Agent',
  })
  assert.equal((markupResult as { success: boolean }).success, true)
  assert.deepEqual(insertedContent.slice(1), [
    '<p>a &lt;b&gt;bold&lt;/b&gt; &amp; &lt;img src=x onerror=alert(1)&gt;</p><p>second line</p>',
  ])

  await new Promise((resolve) => setTimeout(resolve, 275))
  documentBridge.markUserEdit()
  const conflictResult = await documentBridge.execute({
    action: 'appendParagraph',
    text: 'Must not overwrite the user edit',
    runId: 'word-run',
    operationId: 'word-conflict',
    agentId: 'root-agent',
  })
  assert.equal((conflictResult as { success: boolean }).success, false)
  assert.equal(appendedContent.length, 0)
  assert.ok(events.some((event) => event.type === 'conflict' && event.operationId === 'word-conflict'))

  const replaceRevision = documentBridge.getState().revision
  const replaceResult = await documentBridge.execute({
    action: 'replaceText',
    search: 'Hello',
    replace: 'Hi',
    runId: 'word-replace-run',
    operationId: 'word-replace',
    baseRevision: replaceRevision,
  })
  assert.equal((replaceResult as { success: boolean }).success, true)
  assert.deepEqual(replacements, [{ text: 'Hi', from: 1, to: 6 }])
  assert.equal(dispatchCount, 1)

  documentBridge.cancelRun('cancelled-word-run')
  await assert.rejects(
    documentBridge.execute({
      action: 'insertText',
      text: 'Cancelled text',
      runId: 'cancelled-word-run',
      operationId: 'cancelled-word-operation',
    }),
    /AGENT_RUN_CANCELLED/,
  )
  assert.deepEqual(insertedContent, [
    '<p>Visible insert</p>',
    '<p>a &lt;b&gt;bold&lt;/b&gt; &amp; &lt;img src=x onerror=alert(1)&gt;</p><p>second line</p>',
  ])

  unsubscribe()
  documentBridge.clear()
}

async function verifyVisibleCodeRangeOperation(): Promise<void> {
  let value = 'const value = 1'
  let cursor: { lineNumber: number; column: number } | null = null
  let revealed: { lineNumber: number; column: number } | null = null
  const edits: Parameters<CodeEditorAdapter['executeEdits']>[1] = []

  const adapter: CodeEditorAdapter = {
    getValue: () => value,
    getPosition: () => ({ lineNumber: 1, column: 1 }),
    getLineCount: () => 1,
    getLineMaxColumn: () => value.length + 1,
    executeEdits: (_source, nextEdits) => {
      edits.push(...nextEdits)
      const edit = nextEdits[0]
      const start = edit.range.startColumn - 1
      const end = edit.range.endColumn - 1
      value = value.slice(0, start) + edit.text + value.slice(end)
    },
    setPosition: (position) => { cursor = position },
    revealPositionInCenter: (position) => { revealed = position },
  }

  const events: DocumentEvent[] = []
  const unsubscribe = documentBridge.subscribeDocumentEvents((event) => events.push(event))
  documentBridge.setPlainText(value, 'visible-code.ts', 'system')
  documentBridge.setCodeEditor(adapter, 'visible-code.ts')

  const result = await documentBridge.execute({
    action: 'replaceCodeRange',
    replace: 'answer',
    line: 1,
    column: 7,
    endLine: 1,
    endColumn: 12,
    runId: 'code-run',
    operationId: 'code-range',
    agentId: 'worker-agent',
    agentName: 'Worker Agent',
    baseRevision: 0,
  })

  assert.equal((result as { success: boolean }).success, true)
  assert.equal(value, 'const answer = 1')
  assert.deepEqual(cursor, { lineNumber: 1, column: 7 })
  assert.deepEqual(revealed, { lineNumber: 1, column: 7 })
  assert.equal(edits.length, 1)
  assert.ok(events.some((event) => event.type === 'cursor-moved' && event.operationId === 'code-range'))
  assert.ok(events.some((event) => event.type === 'operation-applied' && event.operationId === 'code-range'))

  unsubscribe()
  documentBridge.clear()
}

async function verifyDocumentTargetAcrossTabChanges(): Promise<void> {
  documentBridge.setPlainText('Alpha', 'a.txt', 'system')
  documentBridge.beginRun('target-a', 'a.txt')
  documentBridge.setPlainText('Beta', 'b.txt', 'system')
  const lateFirst = await documentBridge.execute({ action: 'insertText', runId: 'target-a', text: ' change' })
  assert.match(JSON.stringify(lateFirst), /STALE_DOCUMENT_TARGET/)
  assert.equal(documentBridge.getState().plainText, 'Beta')

  documentBridge.setPlainText('Alpha', 'a.txt', 'system')
  const queued = documentBridge.execute({ action: 'insertText', runId: 'target-a', text: ' change' })
  documentBridge.clear()
  documentBridge.setPlainText('Beta', 'b.txt', 'system')
  const afterSwitch = await queued
  assert.match(JSON.stringify(afterSwitch), /STALE_DOCUMENT_TARGET/)
  assert.equal(documentBridge.getState().plainText, 'Beta')
  documentBridge.setPlainText('Alpha', 'a.txt', 'system')
  let selectedPath = 'a.txt'
  const adapterNotYetReplaced = documentBridge.execute(
    { action: 'insertText', runId: 'target-a', text: ' change' },
    (target) => selectedPath === target,
  )
  selectedPath = 'b.txt'
  assert.match(JSON.stringify(await adapterNotYetReplaced), /STALE_DOCUMENT_TARGET/)
  assert.equal(documentBridge.getState().plainText, 'Alpha')
  documentBridge.endRun('target-a')

  documentBridge.setPlainText('Beta', 'b.txt', 'system')
  documentBridge.beginRun('target-b', 'b.txt')
  const result = await documentBridge.execute({
    action: 'replaceText', runId: 'target-b', search: 'Beta', replace: '$& (literal)',
  })
  assert.match(JSON.stringify(result), /"success":true/)
  assert.equal(documentBridge.getState().plainText, '$& (literal)')
  documentBridge.endRun('target-b')
  await assert.rejects(
    documentBridge.execute({ action: 'insertText', runId: 'target-b', text: ' change' }),
    /AGENT_RUN_CANCELLED/,
  )

  // Equivalent Windows paths with different slash/case styles must preserve document identity.
  const prevNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
  try {
    Object.defineProperty(globalThis, 'navigator', { value: { platform: 'Win32' }, configurable: true })
    documentBridge.setPlainText('v1', 'C:\\Workspace\\Doc.txt', 'system')
    assert.equal(documentBridge.getState().revision, 0)
    documentBridge.setPlainText('v2', 'c:/workspace/doc.txt', 'user')
    assert.equal(documentBridge.getState().revision, 1)
  } finally {
    if (prevNavigator) Object.defineProperty(globalThis, 'navigator', prevNavigator)
    else delete (globalThis as Record<string, unknown>).navigator
  }
  documentBridge.clear()
}

async function verifyEnhancedWordOperations(): Promise<void> {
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
    children: any[]
    childCount: number
    nodeSize: number
    forEach: (fn: (child: any, offset: number, idx: number) => void) => void
  }

  const makeText = (text: string, marks: Array<{ type: string }> = []): MockTextNode => ({
    isText: true,
    text,
    marks,
    nodeSize: text.length,
  })

  const makeContainer = (name: string, children: any[], attrs?: Record<string, unknown>, isTextblock = false): MockBlockNode => {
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
      forEach(fn: (child: any, offset: number, idx: number) => void) {
        let offset = 0
        for (let i = 0; i < topBlocks.length; i++) {
          fn(topBlocks[i], offset, i)
          offset += topBlocks[i].nodeSize
        }
      },
      textBetween() {
        return 'quick brown'
      },
    }
  }

  // Build realistic structured Word doc:
  // P1: H1 "Quarterly Report"
  // P2: Paragraph with split styled runs: "The " + [bold]"quick" + " " + [italic]"brown" + " fox says \u201Chello\u201D\u00A0world"
  // P3: Paragraph with duplicate term: "Review the clause and update the clause."
  // P4: Table T1 (2x2): R1C1="Item", R1C2="Amount", R2C1="Alpha", R2C2="100"
  const heading = makeContainer('heading', [makeText('Quarterly Report')], { level: 1 }, true)
  const splitPara = makeContainer('paragraph', [
    makeText('The '),
    makeText('quick', [{ type: 'bold' }]),
    makeText(' '),
    makeText('brown', [{ type: 'italic' }]),
    makeText(' fox says \u201Chello\u201D\u00A0world'),
  ], {}, true)
  const dupPara = makeContainer('paragraph', [
    makeText('Review the clause and update the clause.'),
  ], {}, true)
  const table = makeContainer('table', [
    makeContainer('tableRow', [
      makeContainer('tableCell', [makeContainer('paragraph', [makeText('Item')], {}, true)]),
      makeContainer('tableCell', [makeContainer('paragraph', [makeText('Amount')], {}, true)]),
    ]),
    makeContainer('tableRow', [
      makeContainer('tableCell', [makeContainer('paragraph', [makeText('Alpha')], {}, true)]),
      makeContainer('tableCell', [makeContainer('paragraph', [makeText('100')], {}, true)]),
    ]),
  ])

  const doc = makeDoc([heading, splitPara, dupPara, table])
  const recordedOps: Array<{ kind: string; args: unknown[] }> = []
  const recordedMeta: Array<[string, unknown]> = []

  const makeTr = () => {
    const tr = {
      setMeta(k: string, v: unknown) {
        recordedMeta.push([k, v])
        return tr
      },
      insertText(text: string, from: number, to: number) {
        recordedOps.push({ kind: 'insertText', args: [text, from, to] })
        return tr
      },
      replaceWith(from: number, to: number, node: unknown) {
        recordedOps.push({ kind: 'replaceWith', args: [from, to, node] })
        return tr
      },
      delete(from: number, to: number) {
        recordedOps.push({ kind: 'delete', args: [from, to] })
        return tr
      },
    }
    return tr
  }

  const commandCalls: Array<{ cmd: string; args: unknown[] }> = []
  const activeEditor = {
    state: {
      doc,
      selection: { from: heading.nodeSize + 5, to: heading.nodeSize + 16 },
      schema: {
        text(value: string, marks: unknown[]) {
          return { text: value, marks }
        },
      },
      get tr() {
        return makeTr()
      },
    },
    view: {
      dispatch() {
        recordedOps.push({ kind: 'dispatch', args: [] })
      },
    },
    commands: {
      insertContent(html: string) { commandCalls.push({ cmd: 'insertContent', args: [html] }) },
      insertContentAt(pos: number, html: string) { commandCalls.push({ cmd: 'insertContentAt', args: [pos, html] }) },
      setTextSelection(sel: unknown) { commandCalls.push({ cmd: 'setTextSelection', args: [sel] }) },
      setBold() { commandCalls.push({ cmd: 'setBold', args: [] }) },
      setTextAlign(align: string) { commandCalls.push({ cmd: 'setTextAlign', args: [align] }) },
      insertTable(opts: unknown) { commandCalls.push({ cmd: 'insertTable', args: [opts] }) },
    },
  }

  documentBridge.setWord({ activeEditor } as never, 'structured-word.docx')

  // 1. Structured read_document
  const readRes = await documentBridge.execute({ action: 'readDocument' }) as {
    success: boolean
    content: string
    totalBlocks: number
    tableCount: number
  }
  assert.equal(readRes.success, true)
  assert.equal(readRes.totalBlocks, 4)
  assert.equal(readRes.tableCount, 1)
  assert.match(readRes.content, /\[P1 \| H1\] Quarterly Report/)
  assert.match(readRes.content, /\[P2\] The quick brown fox/)
  assert.match(readRes.content, /\[T1 R1C1\] Item \| \[T1 R1C2\] Amount/)
  assert.match(readRes.content, /\[Selection: P2 "quick brown"\]/)

  // Paginated & filtered read_document
  const rangeRead = await documentBridge.execute({ action: 'readDocument', startBlock: 1, endBlock: 2 }) as { content: string }
  assert.match(rangeRead.content, /\[P1 \| H1\]/)
  assert.doesNotMatch(rangeRead.content, /\[T1 R1C1\]/)

  // 2. Cross-run mark-preserving replace ("quick brown" spans bold + normal + italic runs)
  recordedOps.length = 0
  recordedMeta.length = 0
  const crossRunRes = await documentBridge.execute({
    action: 'replaceText',
    search: 'quick brown',
    replace: 'quick golden',
  }) as { success: boolean; replaced: number; matchMode: string }
  assert.equal(crossRunRes.success, true)
  assert.equal(crossRunRes.replaced, 1)
  assert.equal(crossRunRes.matchMode, 'exact')
  assert.ok(recordedMeta.some(([k, v]) => k === 'waeAgentEdit' && v === true))
  // Minimal diff leaves "quick " untouched and replaces only "brown" preserving italic mark!
  const replaceWithOp = recordedOps.find((o) => o.kind === 'replaceWith')
  assert.ok(replaceWithOp, 'expected mark-preserving replaceWith for styled run')
  assert.deepEqual(replaceWithOp!.args[2], { text: 'golden', marks: [{ type: 'italic' }] })

  // 3. Smart-quote & NBSP normalized fallback
  recordedOps.length = 0
  const smartRes = await documentBridge.execute({
    action: 'replaceText',
    search: 'says "hello" world',
    replace: 'says "hi" world',
  }) as { success: boolean; matchMode: string; replaced: number }
  assert.equal(smartRes.success, true)
  assert.equal(smartRes.matchMode, 'normalized')
  assert.equal(smartRes.replaced, 1)

  // 4. Ambiguous match returns structured candidates instead of blindly editing #1
  const ambigRes = await documentBridge.execute({
    action: 'replaceText',
    search: 'the clause',
    replace: 'this section',
  }) as { success: boolean; error: string; matchCount: number; candidates: unknown[] }
  assert.equal(ambigRes.success, false)
  assert.equal(ambigRes.error, 'AMBIGUOUS_MATCH')
  assert.equal(ambigRes.matchCount, 2)
  assert.equal(ambigRes.candidates.length, 2)

  // Disambiguating with `before` anchor succeeds
  const anchoredRes = await documentBridge.execute({
    action: 'replaceText',
    search: 'the clause',
    replace: 'this section',
    before: 'update ',
  }) as { success: boolean; replaced: number }
  assert.equal(anchoredRes.success, true)
  assert.equal(anchoredRes.replaced, 1)

  // 5. Honest miss returns success:false + nearestMatches
  const missRes = await documentBridge.execute({
    action: 'replaceText',
    search: 'Quarterly Repotr',
    replace: 'Annual Report',
  }) as { success: boolean; changed: boolean; error: string; nearestMatches: Array<{ blockIndex: number }> }
  assert.equal(missRes.success, false)
  assert.equal(missRes.changed, false)
  assert.equal(missRes.error, 'MATCH_NOT_FOUND')
  assert.ok(missRes.nearestMatches.length >= 1)
  assert.equal(missRes.nearestMatches[0].blockIndex, 1)

  // 6. insert_text honors position:'start', afterBlock, and format:'markdown' (with XSS escape)
  commandCalls.length = 0
  const startIns = await documentBridge.execute({
    action: 'insertText',
    text: '## Intro\n- **Safe** <script>bad()</script>',
    position: 'start',
    format: 'markdown',
  }) as { success: boolean; position: string }
  assert.equal(startIns.success, true)
  assert.equal(startIns.position, 'start')
  assert.equal(commandCalls[0].cmd, 'insertContentAt')
  assert.equal(commandCalls[0].args[0], 0)
  assert.equal(
    commandCalls[0].args[1],
    '<h2>Intro</h2><ul><li><p><strong>Safe</strong> &lt;script&gt;bad()&lt;/script&gt;</p></li></ul>',
  )

  commandCalls.length = 0
  const afterRes = await documentBridge.execute({
    action: 'insertText',
    text: 'After P1',
    afterBlock: 1,
  }) as { success: boolean; position: string }
  assert.equal(afterRes.success, true)
  assert.equal(afterRes.position, 'after:P1')
  assert.equal(commandCalls[0].cmd, 'insertContentAt')
  assert.equal(commandCalls[0].args[0], heading.nodeSize)

  // 7. format_text, edit_table, delete_block, batch_edits
  commandCalls.length = 0
  const fmtRes = await documentBridge.execute({
    action: 'formatText',
    blockIndex: 1,
    bold: true,
    align: 'center',
  }) as { success: boolean; applied: string[] }
  assert.equal(fmtRes.success, true)
  assert.deepEqual(fmtRes.applied, ['bold', 'align:center'])

  recordedOps.length = 0
  const cellRes = await documentBridge.execute({
    action: 'editTable',
    operation: 'set_cell',
    tableIndex: 1,
    row: 2,
    col: 2,
    text: '250',
  }) as { success: boolean; before: string; after: string }
  assert.equal(cellRes.success, true)
  assert.equal(cellRes.before, '100')
  assert.equal(cellRes.after, '250')

  recordedOps.length = 0
  const delRes = await documentBridge.execute({
    action: 'deleteBlock',
    blockIndex: 3,
  }) as { success: boolean; deletedBlock: number }
  assert.equal(delRes.success, true)
  assert.equal(delRes.deletedBlock, 3)
  assert.ok(recordedOps.some((o) => o.kind === 'delete'))

  const batchRes = await documentBridge.execute({
    action: 'batchEdits',
    edits: [
      { tool: 'insert_text', args: { text: 'Batch Line', position: 'end' } },
      { action: 'formatText', blockIndex: 1, align: 'left' },
    ],
  }) as { success: boolean; appliedCount: number }
  assert.equal(batchRes.success, true)
  assert.equal(batchRes.appliedCount, 2)

  // 8. Regression checks (#125/#131):
  // (a) Inline code spans preserve literal `*` and `~` in Markdown insert
  commandCalls.length = 0
  const codeMdRes = await documentBridge.execute({
    action: 'insertText',
    text: 'Use `*foo*` and `~~bar~~` with **bold**',
    format: 'markdown',
  }) as { success: boolean }
  assert.equal(codeMdRes.success, true)
  assert.equal(
    commandCalls[0].args[0],
    '<p>Use <code>*foo*</code> and <code>~~bar~~</code> with <strong>bold</strong></p>',
  )

  // (b) Cross-block replace_text must NOT bridge across an intervening table
  const afterTablePara = makeContainer('paragraph', [makeText('Conclusion paragraph.')], {}, true)
  const docWithTableGap = makeDoc([heading, dupPara, table, afterTablePara])
  activeEditor.state.doc = docWithTableGap
  const blockedCrossTable = await documentBridge.execute({
    action: 'replaceText',
    search: 'update the clause.\nConclusion paragraph.',
    replace: 'merged',
  }) as { success: boolean; error: string }
  assert.equal(blockedCrossTable.success, false)
  assert.equal(blockedCrossTable.error, 'MATCH_NOT_FOUND')

  // Contiguous non-table paragraphs DO still match across newline
  recordedOps.length = 0
  const validCrossBlock = await documentBridge.execute({
    action: 'replaceText',
    search: 'Quarterly Report\nReview the clause',
    replace: 'Annual Report\nReview the clause',
  }) as { success: boolean; replaced: number }
  assert.equal(validCrossBlock.success, true)
  assert.equal(validCrossBlock.replaced, 1)

  // (c) Partial batch_edits failure after mutating step advances revision & absorbs echo
  documentBridge.beginRun('partial-batch-run', 'structured-word.docx')
  const revBeforePartial = documentBridge.getState().revision
  const partialBatch = await documentBridge.execute({
    action: 'batchEdits',
    runId: 'partial-batch-run',
    edits: [
      { tool: 'insert_text', args: { text: 'Mutated before miss', position: 'end' } },
      { tool: 'replace_text', args: { search: 'NON_EXISTENT_NEEDLE', replace: 'X' } },
    ],
  }) as { success: boolean; changed: boolean; revision: number }
  assert.equal(partialBatch.success, false)
  assert.equal(partialBatch.changed, true)
  assert.equal(partialBatch.revision, revBeforePartial + 1)
  // Immediate echo from Edit #1 must be absorbed so the next tool call does NOT conflict
  documentBridge.markUserEdit()
  const followUp = await documentBridge.execute({
    action: 'insertText',
    runId: 'partial-batch-run',
    text: 'After echo',
    position: 'end',
  }) as { success: boolean }
  assert.equal(followUp.success, true)
  documentBridge.endRun('partial-batch-run')

  // (d) Empty table cell (nodeSize <= 2) clamps insert position safely
  const emptyCellTable = makeContainer('table', [
    makeContainer('tableRow', [
      makeContainer('tableCell', []),
    ]),
  ])
  activeEditor.state.doc = makeDoc([emptyCellTable])
  recordedOps.length = 0
  const emptyCellRes = await documentBridge.execute({
    action: 'editTable',
    operation: 'set_cell',
    tableIndex: 1,
    row: 1,
    col: 1,
    text: 'Filled',
  }) as { success: boolean; offset: number }
  assert.equal(emptyCellRes.success, true)
  const insertOp = recordedOps.find((o) => o.kind === 'insertText')
  assert.ok(insertOp, 'expected insertText for empty cell')
  assert.equal(insertOp!.args[1], insertOp!.args[2])
  assert.ok((insertOp!.args[1] as number) <= activeEditor.state.doc.content.size)

  documentBridge.clear()
}

async function verifyExcelAndPdfAdapters(): Promise<void> {
  // Excel mock WorkbookInstance with formulas, inlineStr, merges, frozen row, batchCallApis
  const sheet1Data: any[][] = [
    [{ v: 'Product', m: 'Product' }, { v: 'Price', m: 'Price' }],
    [{ ct: { s: [{ v: 'Widget' }, { v: ' Pro' }] } }, { v: 120, m: '120' }],
    [{ v: 'Total', m: 'Total' }, { v: 120, m: '120', f: '=SUM(B2:B2)' }],
  ]
  const sheet2Data: any[][] = [[{ v: 'Notes', m: 'Notes' }]]
  const sheets = [
    {
      id: 's1',
      name: 'Sales',
      status: 1,
      data: sheet1Data,
      frozen: { type: 'row', range: { row_focus: 0, column_focus: 0 } },
      config: { merge: { '0_0': { r: 0, c: 0, rs: 1, cs: 1 } } },
    },
    { id: 's2', name: 'Summary', status: 0, data: sheet2Data },
  ]
  const batchCalls: Array<{ name: string; args: unknown[] }> = []
  let recalcCount = 0
  const mockWorkbook = {
    getAllSheets: () => sheets,
    getSheet: () => sheets[0],
    getCellValue: (r: number, c: number, opts?: { id?: string; type?: string }) => {
      const target = opts?.id === 's2' ? sheet2Data : sheet1Data
      const cell = target[r]?.[c]
      if (!cell) return null
      if (opts?.type === 'f') return cell.f ?? null
      if (opts?.type === 'm') return cell.m ?? cell.v ?? null
      return cell.v ?? null
    },
    setCellValue: (r: number, c: number, v: unknown, opts?: { id?: string }) => {
      const target = opts?.id === 's2' ? sheet2Data : sheet1Data
      while (target.length <= r) target.push([])
      target[r][c] = typeof v === 'string' && v.startsWith('=')
        ? { f: v, v: 999, m: '999' }
        : { v, m: String(v) }
    },
    batchCallApis: (calls: Array<{ name: string; args: any[] }>) => {
      batchCalls.push(...calls)
      for (const call of calls) {
        if (call.name === 'setCellValue') {
          mockWorkbook.setCellValue(call.args[0], call.args[1], call.args[2], call.args[3])
        }
      }
    },
    calculateFormula: () => { recalcCount += 1 },
  }

  documentBridge.setExcel(mockWorkbook as never, 'budget.xlsx')
  const excelRead = await documentBridge.execute({ action: 'readDocument' }) as {
    success: boolean
    content: string
    activeSheet: string
  }
  assert.equal(excelRead.success, true)
  assert.equal(excelRead.activeSheet, 'Sales')
  assert.match(excelRead.content, /\[Workbook: 2 sheets\]/)
  assert.match(excelRead.content, /- Sales \[active\] \| used: A1:B3/)
  assert.match(excelRead.content, /Widget Pro/)
  assert.match(excelRead.content, /120 \[=SUM\(B2:B2\)\]/)

  // Formula overwrite guard blocks overwriting B3 (=SUM) without allowOverwriteFormula
  const blocked = await documentBridge.execute({
    action: 'setCellValue',
    ref: 'B3',
    value: '999',
  }) as { success: boolean; error: string }
  assert.equal(blocked.success, false)
  assert.match(blocked.error, /FORMULA_OVERWRITE_BLOCKED/)

  // Explicit allowOverwriteFormula succeeds
  const allowed = await documentBridge.execute({
    action: 'setCellValue',
    ref: 'B3',
    value: '500',
    allowOverwriteFormula: true,
  }) as { success: boolean; ref: string; display: string }
  assert.equal(allowed.success, true)
  assert.equal(allowed.ref, 'B3')
  assert.equal(allowed.display, '500')

  // Batch set_cells supports cross-sheet A1 refs and uses batchCallApis
  const batchExcel = await documentBridge.execute({
    action: 'setCells',
    cells: [
      { ref: 'B2', value: 250 },
      { ref: 'Summary!A2', value: 'Updated' },
    ],
  }) as { success: boolean; count: number; updated: Array<{ sheet: string; ref: string }> }
  assert.equal(batchExcel.success, true)
  assert.equal(batchExcel.count, 2)
  assert.equal(batchCalls.length, 2)
  assert.equal(batchExcel.updated[1].sheet, 'Summary')
  assert.equal(batchExcel.updated[1].ref, 'A2')
  assert.ok(recalcCount >= 2)

  // Calling Word-only action on Excel returns helpful error (not "Word editor not ready")
  const wrongAction = await documentBridge.execute({ action: 'replaceText', search: 'x', replace: 'y' }) as {
    success: boolean
    error: string
  }
  assert.equal(wrongAction.success, false)
  assert.match(wrongAction.error, /set_cell_value/)

  // PDF adapter routing
  const pdfReadOpts: unknown[] = []
  const pdfAdapter: PdfDocumentBridgeAdapter = {
    async readDocument(options) {
      pdfReadOpts.push(options)
      return '[PDF: 2 pages]\n--- Page 1 / 2 ---\nContract Alpha'
    },
    async replaceText(search, replace) {
      return { success: true, changed: true, replaced: 1, content: `${search}->${replace}` }
    },
  }
  documentBridge.setPdfAdapter(pdfAdapter, 'contract.pdf')
  const pdfRead = await documentBridge.execute({
    action: 'readDocument',
    startPage: 1,
    endPage: 1,
  }) as { success: boolean; content: string }
  assert.equal(pdfRead.success, true)
  assert.match(pdfRead.content, /Contract Alpha/)
  assert.deepEqual(pdfReadOpts[0], { startPage: 1, endPage: 1, search: undefined })

  const pdfReplace = await documentBridge.execute({
    action: 'replaceText',
    search: 'Alpha',
    replace: 'Beta',
  }) as { success: boolean; replaced: number }
  assert.equal(pdfReplace.success, true)
  assert.equal(pdfReplace.replaced, 1)

  // Missing optional insertText returns clear PDF message (never "Word editor not ready")
  const pdfInsert = await documentBridge.execute({
    action: 'insertText',
    text: 'Note',
  }) as { success: boolean; error: string }
  assert.equal(pdfInsert.success, false)
  assert.match(pdfInsert.error, /PDF text insertion/)

  documentBridge.clear()
}

async function verifyPdfBridgeConcurrencyAmbiguityAndRollback(): Promise<void> {
  // 1. Source guard: PdfViewer.tsx queueMutation must wire documentBridge.markUserEdit()
  //    guarded by !documentBridge.isAgentMutating().
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
  const pdfViewerSource = fs.readFileSync(
    path.join(repoRoot, 'src/lightweight-office/editors/PdfViewer.tsx'),
    'utf8',
  )
  assert.match(pdfViewerSource, /import\s+\{\s*documentBridge\s*\}\s+from\s+['"]\.\.\/agent\/document-bridge['"]/)
  const queueMutationMatch = pdfViewerSource.match(/const queueMutation = useCallback\([\s\S]*?\n  \}, \[/)
  assert.ok(queueMutationMatch, 'expected queueMutation callback in PdfViewer.tsx')
  assert.match(
    queueMutationMatch[0],
    /if\s*\(\s*!documentBridge\.isAgentMutating\(\)\s*\)\s*\{\s*documentBridge\.markUserEdit\(\)\s*\}/,
    'queueMutation must call documentBridge.markUserEdit() when not agent-mutating',
  )

  const makeParagraph = (text: string, y = 0.1): PdfTextParagraph => ({
    x: 0.1,
    y,
    width: 0.8,
    height: 0.05,
    text,
    fontSize: 12,
    baseline: y + 0.04,
    lineHeight: 14,
    firstLineIndent: 0,
    align: 'left',
    fontMono: false,
    color: '#000000',
    lines: [{ x: 0.1, y, width: 0.8, height: 0.05, text, spans: [] }],
  })

  const makeLayer = (pageIndex: number, paragraphs: PdfTextParagraph[]): PdfTextLayer => ({
    pageIndex,
    lines: paragraphs.flatMap((p) => p.lines),
    paragraphs,
    images: [],
  })

  const makeAnnotation = (id: string, pageIndex: number, text: string): PdfTextAnnotationRecord => ({
    id,
    type: 'text',
    pageIndex,
    rect: { x: 0.1, y: 0.2, width: 0.5, height: 0.05 },
    text,
    font: { fontId: 'helv', familyName: 'Helvetica', faceIndex: 0, weight: 400, style: 'normal' },
    fontSize: 12,
    underline: false,
    color: '#000000',
  })

  const fallbackFace: SystemFontFace = {
    fontId: 'helv',
    familyName: 'Helvetica',
    displayName: 'Helvetica',
    faceName: 'Regular',
    faceIndex: 0,
    weight: 400,
    style: 'normal',
    stretch: 100,
    embedding: 'installable',
    subsetAllowed: true,
    outlineEmbeddingAllowed: true,
  }

  interface HarnessConfig {
    layers: PdfTextLayer[]
    annotations?: PdfTextAnnotationRecord[]
    onUpsertText?: (record: PdfTextAnnotationRecord) => Promise<PdfMutationResult>
    onReplaceBodyText?: (pageIndex: number, record: PdfTextAnnotationRecord) => Promise<PdfMutationResult>
    onUndo?: () => Promise<PdfMutationResult>
  }

  const createHarness = (config: HarnessConfig) => {
    const upsertCalls: PdfTextAnnotationRecord[] = []
    const bodyReplaceCalls: Array<{ pageIndex: number; record: PdfTextAnnotationRecord }> = []
    const appliedResults: PdfMutationResult[] = []
    const invalidatedPages: number[] = []
    let undoCalls = 0
    let annotations: PdfTextAnnotationRecord[] = [...(config.annotations ?? [])]

    const makeResult = (dirty = true): PdfMutationResult => ({
      annotations: [...annotations],
      canUndo: dirty,
      canRedo: false,
      dirty,
    })

    const mockClient = {
      async extractText() {
        return config.layers.map((l, idx) => `--- Page ${idx + 1} ---\n${l.paragraphs.map((p) => p.text).join('\n')}`).join('\n')
      },
      async loadTextLayer(pageIndex: number) {
        return config.layers[pageIndex] ?? makeLayer(pageIndex, [])
      },
      invalidateTextLayer(pageIndex: number) {
        invalidatedPages.push(pageIndex)
      },
      async replaceBodyText(pageIndex: number, _rect: unknown, record: PdfTextAnnotationRecord) {
        bodyReplaceCalls.push({ pageIndex, record })
        if (config.onReplaceBodyText) return config.onReplaceBodyText(pageIndex, record)
        annotations = [...annotations, record]
        return makeResult(true)
      },
      async undo() {
        undoCalls += 1
        if (config.onUndo) return config.onUndo()
        return makeResult(false)
      },
    } as unknown as MuPdfWorkerClient

    const clientRef: { current: MuPdfWorkerClient | null } = { current: mockClient }
    const pages = config.layers.map((_, index) => ({ index, width: 612, height: 792 }))
    const options: UsePdfBridgeAdapterOptions = {
      filePath: 'contract-live.pdf',
      pages,
      canAnnotate: true,
      clientRef,
      pagesRef: { current: pages },
      currentPageRef: { current: 1 },
      annotationsRef: { current: annotations },
      editEpochRef: { current: 0 },
      queuedEditsRef: { current: 0 },
      mutationQueueRef: { current: Promise.resolve() },
      bodyEditedPagesRef: { current: new Set<number>() },
      forcedRerenderRef: { current: new Set<number>() },
      textLayersRef: { current: new Map<number, PdfTextLayer>() },
      setTextLayerVersion: () => undefined,
      setRenderDispatchTick: () => undefined,
      applyMutationResult: (result) => {
        appliedResults.push(result)
        options.annotationsRef.current = result.annotations
      },
      eligibleFontFaces: [fallbackFace],
      selectFontFace: () => fallbackFace,
      upsertText: async (_client, record) => {
        upsertCalls.push(record)
        if (config.onUpsertText) return config.onUpsertText(record)
        annotations = annotations.map((a) => (a.id === record.id ? record : a))
        return makeResult(true)
      },
      withWorkerTextFonts: async (_owner, _record, apply) => apply(undefined, undefined),
    }

    const adapter = createPdfBridgeAdapter(() => options)
    return {
      adapter,
      options,
      clientRef,
      mockClient,
      upsertCalls,
      bodyReplaceCalls,
      appliedResults,
      invalidatedPages,
      getUndoCalls: () => undoCalls,
    }
  }

  // 2. markUserEdit() during an active PDF agent run bumps revision and triggers revision conflict.
  const conflictHarness = createHarness({
    layers: [makeLayer(0, [makeParagraph('Confidential Draft')])],
  })
  const events: DocumentEvent[] = []
  const unsub = documentBridge.subscribeDocumentEvents((event) => events.push(event))
  documentBridge.setPdfAdapter(conflictHarness.adapter, 'contract-live.pdf')
  documentBridge.beginRun('pdf-run-1', 'contract-live.pdf')
  const initialRead = await documentBridge.execute({ action: 'readDocument', runId: 'pdf-run-1' }) as {
    success: boolean
    revision: number
  }
  assert.equal(initialRead.success, true)
  assert.equal(initialRead.revision, 0)

  // User edits the PDF (mirrors PdfViewer.tsx queueMutation)
  if (!documentBridge.isAgentMutating()) {
    documentBridge.markUserEdit()
  }
  assert.equal(documentBridge.getState().revision, 1)

  const staleReplace = await documentBridge.execute({
    action: 'replaceText',
    runId: 'pdf-run-1',
    operationId: 'pdf-stale-replace',
    search: 'Confidential',
    replace: 'Public',
  }) as { success: boolean; error: string }
  assert.equal(staleReplace.success, false)
  assert.match(staleReplace.error, /Document revision conflict/)
  assert.equal(conflictHarness.bodyReplaceCalls.length, 0)
  assert.ok(events.some((e) => e.type === 'conflict' && e.operationId === 'pdf-stale-replace'))
  documentBridge.endRun('pdf-run-1')
  unsub()

  // Unique match with all:false succeeds cleanly.
  const uniqueRes = await documentBridge.execute({
    action: 'replaceText',
    search: 'Confidential',
    replace: 'Public',
    all: false,
  }) as { success: boolean; changed: boolean; replaced: number; updatedPages: number[] }
  assert.equal(uniqueRes.success, true)
  assert.equal(uniqueRes.changed, true)
  assert.equal(uniqueRes.replaced, 1)
  assert.deepEqual(uniqueRes.updatedPages, [1])
  assert.equal(conflictHarness.bodyReplaceCalls.length, 1)

  // 3. AMBIGUOUS_MATCH blocks multi-page, cross-source (annotation + body), and intra-paragraph all:false edits with zero mutations.
  const multiPageHarness = createHarness({
    layers: [
      makeLayer(0, [makeParagraph('Acme Corp Agreement')]),
      makeLayer(1, [makeParagraph('Signed by Acme Corp')]),
    ],
  })
  documentBridge.setPdfAdapter(multiPageHarness.adapter, 'multi-page.pdf')
  const multiPageAmbig = await documentBridge.execute({
    action: 'replaceText',
    search: 'Acme Corp',
    replace: 'Beta LLC',
    all: false,
  }) as { success: boolean; changed: boolean; replaced: number; error: string; matchCount: number; candidates: unknown[] }
  assert.equal(multiPageAmbig.success, false)
  assert.equal(multiPageAmbig.changed, false)
  assert.equal(multiPageAmbig.replaced, 0)
  assert.equal(multiPageAmbig.error, 'AMBIGUOUS_MATCH')
  assert.equal(multiPageAmbig.matchCount, 2)
  assert.equal(multiPageAmbig.candidates.length, 2)
  assert.equal(multiPageHarness.bodyReplaceCalls.length, 0)
  assert.equal(multiPageHarness.upsertCalls.length, 0)

  const crossSourceHarness = createHarness({
    annotations: [makeAnnotation('a1', 0, 'Section Alpha note')],
    layers: [makeLayer(0, [makeParagraph('Section Alpha body')])],
  })
  documentBridge.setPdfAdapter(crossSourceHarness.adapter, 'cross-source.pdf')
  const crossSourceAmbig = await documentBridge.execute({
    action: 'replaceText',
    search: 'Section Alpha',
    replace: 'Section Beta',
    all: false,
  }) as { success: boolean; changed: boolean; error: string; matchCount: number }
  assert.equal(crossSourceAmbig.success, false)
  assert.equal(crossSourceAmbig.changed, false)
  assert.equal(crossSourceAmbig.error, 'AMBIGUOUS_MATCH')
  assert.equal(crossSourceAmbig.matchCount, 2)
  assert.equal(crossSourceHarness.upsertCalls.length, 0)
  assert.equal(crossSourceHarness.bodyReplaceCalls.length, 0)

  const repeatedInBlockHarness = createHarness({
    layers: [makeLayer(0, [makeParagraph('repeat and repeat again')])],
  })
  documentBridge.setPdfAdapter(repeatedInBlockHarness.adapter, 'repeat-block.pdf')
  const repeatBlockAmbig = await documentBridge.execute({
    action: 'replaceText',
    search: 'repeat',
    replace: 'once',
    all: false,
  }) as { success: boolean; changed: boolean; error: string; matchCount: number }
  assert.equal(repeatBlockAmbig.success, false)
  assert.equal(repeatBlockAmbig.changed, false)
  assert.equal(repeatBlockAmbig.error, 'AMBIGUOUS_MATCH')
  assert.equal(repeatBlockAmbig.matchCount, 2)
  assert.equal(repeatedInBlockHarness.bodyReplaceCalls.length, 0)

  // 4. Mid-loop error triggers worker undo rollback and restores state (changed: false when rollback succeeds).
  const restoredResult: PdfMutationResult = { annotations: [], canUndo: false, canRedo: false, dirty: false }
  const rollbackSuccessHarness = createHarness({
    layers: [
      makeLayer(0, [makeParagraph('Widget on page 1')]),
      makeLayer(1, [makeParagraph('Widget on page 2')]),
    ],
    onReplaceBodyText: async (pageIndex, record) => {
      if (pageIndex === 1) throw new Error('font embedding failed')
      return { annotations: [record], canUndo: true, canRedo: false, dirty: true }
    },
    onUndo: async () => restoredResult,
  })
  documentBridge.setPdfAdapter(rollbackSuccessHarness.adapter, 'rollback-ok.pdf')
  const revBeforeRollback = documentBridge.getState().revision
  const rollbackRes = await documentBridge.execute({
    action: 'replaceText',
    search: 'Widget',
    replace: 'Gadget',
    all: true,
  }) as { success: boolean; changed: boolean; rolledBack: boolean; error: string; revision: number }
  assert.equal(rollbackRes.success, false)
  assert.equal(rollbackRes.changed, false)
  assert.equal(rollbackRes.rolledBack, true)
  assert.match(rollbackRes.error, /font embedding failed/)
  assert.equal(rollbackSuccessHarness.getUndoCalls(), 1)
  assert.equal(rollbackSuccessHarness.appliedResults.at(-1), restoredResult)
  assert.ok(rollbackSuccessHarness.invalidatedPages.filter((p) => p === 0).length >= 2)
  assert.equal(rollbackRes.revision, revBeforeRollback)

  // 5. Mid-loop error where worker undo fails MUST report changed: true (never changed: false).
  const rollbackFailHarness = createHarness({
    layers: [
      makeLayer(0, [makeParagraph('Widget on page 1')]),
      makeLayer(1, [makeParagraph('Widget on page 2')]),
    ],
    onReplaceBodyText: async (pageIndex, record) => {
      if (pageIndex === 1) throw new Error('page 2 mutation failed')
      return { annotations: [record], canUndo: true, canRedo: false, dirty: true }
    },
    onUndo: async () => {
      throw new Error('worker degraded')
    },
  })
  documentBridge.setPdfAdapter(rollbackFailHarness.adapter, 'rollback-fail.pdf')
  const revBeforeFailedRollback = documentBridge.getState().revision
  const failedRollbackRes = await documentBridge.execute({
    action: 'replaceText',
    search: 'Widget',
    replace: 'Gadget',
    all: true,
  }) as { success: boolean; changed: boolean; rolledBack: boolean; revision: number }
  assert.equal(failedRollbackRes.success, false)
  assert.equal(failedRollbackRes.changed, true)
  assert.equal(failedRollbackRes.rolledBack, false)
  assert.equal(rollbackFailHarness.getUndoCalls(), 1)
  assert.equal(failedRollbackRes.revision, revBeforeFailedRollback + 1)

  // 6. Mid-loop client swap after step 1 succeeded invokes rollback and reports changed: true if undo fails,
  //    or changed: false if undo succeeds on the original client.
  const swapFailUndoHarness = createHarness({
    annotations: [makeAnnotation('a1', 0, 'Token in note')],
    layers: [makeLayer(0, [makeParagraph('Token in body')])],
    onUpsertText: async (record) => {
      swapFailUndoHarness.clientRef.current = {} as MuPdfWorkerClient
      return { annotations: [record], canUndo: true, canRedo: false, dirty: true }
    },
    onUndo: async () => {
      throw new Error('pdf-worker-closed')
    },
  })
  documentBridge.setPdfAdapter(swapFailUndoHarness.adapter, 'swap-mid-loop-fail.pdf')
  const swapFailRes = await documentBridge.execute({
    action: 'replaceText',
    search: 'Token',
    replace: 'Value',
    all: true,
  }) as { success: boolean; changed: boolean; rolledBack: boolean; error: string }
  assert.equal(swapFailRes.success, false)
  assert.equal(swapFailRes.changed, true)
  assert.equal(swapFailRes.rolledBack, false)
  assert.match(swapFailRes.error, /PDF changed during edit/)
  assert.equal(swapFailUndoHarness.getUndoCalls(), 1)
  assert.equal(swapFailUndoHarness.appliedResults.length, 0, 'must not apply stale client result after client swap')

  const swapOkUndoHarness = createHarness({
    annotations: [makeAnnotation('a1', 0, 'Token in note')],
    layers: [makeLayer(0, [makeParagraph('Token in body')])],
    onUpsertText: async (record) => {
      swapOkUndoHarness.clientRef.current = {} as MuPdfWorkerClient
      return { annotations: [record], canUndo: true, canRedo: false, dirty: true }
    },
    onUndo: async () => restoredResult,
  })
  documentBridge.setPdfAdapter(swapOkUndoHarness.adapter, 'swap-mid-loop-ok.pdf')
  const swapOkRes = await documentBridge.execute({
    action: 'replaceText',
    search: 'Token',
    replace: 'Value',
    all: true,
  }) as { success: boolean; changed: boolean; rolledBack: boolean; error: string }
  assert.equal(swapOkRes.success, false)
  assert.equal(swapOkRes.changed, false)
  assert.equal(swapOkRes.rolledBack, true)
  assert.match(swapOkRes.error, /PDF changed during edit/)
  assert.equal(swapOkUndoHarness.getUndoCalls(), 1)
  assert.equal(swapOkUndoHarness.appliedResults.length, 0, 'must not apply old client undo result after client swap')

  documentBridge.clear()
}

async function main(): Promise<void> {
  await verifyVisibleWordOperations()
  await verifyEnhancedWordOperations()
  await verifyExcelAndPdfAdapters()
  await verifyPdfBridgeConcurrencyAmbiguityAndRollback()
  await verifyVisibleCodeRangeOperation()
  await verifyDocumentTargetAcrossTabChanges()
  console.log('PASS visible Word, Excel, PDF, and code Agent document operations')
}

void main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
