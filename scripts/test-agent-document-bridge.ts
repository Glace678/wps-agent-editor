import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import {
  documentBridge,
  type CodeEditorAdapter,
  type PdfDocumentBridgeAdapter,
  type PdfReplaceTextOptions,
} from '../src/lightweight-office/agent/document-bridge'
import { LiveOperationQueue } from '../src/lightweight-office/agent/live-operation-queue'
import { createAgentCommandHandler } from '../src/lightweight-office/agent/useAgentBridge'
import {
  computeNonOverlappingInsertRect,
  createPdfBridgeAdapter,
  remapPdfLineSpans,
  type UsePdfBridgeAdapterOptions,
} from '../src/lightweight-office/editors/use-pdf-bridge-adapter'
import type { MuPdfWorkerClient } from '../src/lightweight-office/pdf/mupdf-client'
import type {
  PdfMutationResult,
  PdfNormalizedRect,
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

async function verifyReadOnlyPresentationAdapter(): Promise<void> {
  const slideSummaryText = [
    '[Presentation: 2 slides]',
    '--- Slide 1: Q4 Roadmap ---',
    'Ship read-only presentation bridge',
    '',
    '--- Slide 2: Milestones ---',
    'Verify read_document and mutation guard',
  ].join('\n')

  documentBridge.setPresentation(slideSummaryText, 'deck.pptx')
  assert.equal(documentBridge.getState().kind, 'presentation')
  assert.equal(documentBridge.getState().filePath, 'deck.pptx')

  documentBridge.beginRun('pptx-run', 'deck.pptx')

  const readRes = await documentBridge.execute({
    action: 'readDocument',
    runId: 'pptx-run',
    operationId: 'pptx-read',
  }) as { success: boolean; content?: string; error?: string }
  assert.equal(readRes.success, true)
  assert.equal(readRes.content, slideSummaryText)

  const insertRes = await documentBridge.execute({
    action: 'insertText',
    runId: 'pptx-run',
    operationId: 'pptx-insert',
    text: 'Should not mutate deck',
  }) as { success: boolean; changed?: boolean; stale?: boolean; error?: string }
  assert.equal(insertRes.success, false)
  assert.equal(insertRes.changed, false)
  assert.notEqual(insertRes.stale, true)
  assert.equal(insertRes.error, 'READ_ONLY_PRESENTATION')
  assert.equal(documentBridge.getState().revision, 0)

  const replaceRes = await documentBridge.execute({
    action: 'replaceText',
    runId: 'pptx-run',
    search: 'Roadmap',
    replace: 'Plan',
  }) as { success: boolean; changed?: boolean; error?: string }
  assert.equal(replaceRes.success, false)
  assert.equal(replaceRes.changed, false)
  assert.equal(replaceRes.error, 'READ_ONLY_PRESENTATION')

  const batchRes = await documentBridge.execute({
    action: 'batchEdits',
    runId: 'pptx-run',
    edits: [{ tool: 'insert_text', args: { text: 'Blocked' } }],
  }) as { success: boolean; changed?: boolean; error?: string }
  assert.equal(batchRes.success, false)
  assert.equal(batchRes.changed, false)
  assert.equal(batchRes.error, 'READ_ONLY_PRESENTATION')

  documentBridge.clear()
  assert.equal(documentBridge.getState().kind, 'none')
  assert.equal(documentBridge.getState().filePath, null)
  assert.equal(documentBridge.getState().presentationText, '')

  const staleAfterClose = await documentBridge.execute({
    action: 'readDocument',
    runId: 'pptx-run',
  }) as { success: boolean; stale?: boolean; error?: string }
  assert.equal(staleAfterClose.success, false)
  assert.equal(staleAfterClose.stale, true)
  assert.equal(staleAfterClose.error, 'STALE_DOCUMENT_TARGET')

  documentBridge.endRun('pptx-run')
}

async function verifyPlainTextSystemSourceAndRevisionConflicts(): Promise<void> {
  const events: DocumentEvent[] = []
  const unsubscribeEvents = documentBridge.subscribeDocumentEvents((event) => events.push(event))

  try {
    documentBridge.setPlainText('Hello world', 'notes.txt', 'system')
    assert.equal(documentBridge.getState().revision, 0)

    documentBridge.beginRun('text-system-run', 'notes.txt')
    const firstEdit = await documentBridge.execute({
      action: 'insertText',
      text: '!',
      runId: 'text-system-run',
      operationId: 'text-op-1',
      baseRevision: 0,
    }) as { success: boolean; revision: number }
    assert.equal(firstEdit.success, true)
    assert.equal(documentBridge.getState().plainText, 'Hello world!')
    assert.equal(documentBridge.getState().revision, 1)

    const eventsBeforeSave = events.length
    documentBridge.setPlainText('Hello world!', 'notes.txt', 'system')
    assert.equal(documentBridge.getState().revision, 1)
    assert.equal(
      events.slice(eventsBeforeSave).some((e) => e.type === 'revision-changed'),
      false,
    )

    const secondEdit = await documentBridge.execute({
      action: 'replaceText',
      search: 'world',
      replace: 'agent',
      runId: 'text-system-run',
      operationId: 'text-op-2',
    }) as { success: boolean; revision: number }
    assert.equal(secondEdit.success, true)
    assert.equal(documentBridge.getState().plainText, 'Hello agent!')
    assert.equal(documentBridge.getState().revision, 2)

    documentBridge.setPlainText('Hello agent! (user typed)', 'notes.txt', 'user')
    assert.equal(documentBridge.getState().revision, 3)

    const conflictEdit = await documentBridge.execute({
      action: 'insertText',
      text: ' more',
      runId: 'text-system-run',
      operationId: 'text-op-conflict',
    }) as { success: boolean; error?: string }
    assert.equal(conflictEdit.success, false)
    assert.match(conflictEdit.error ?? '', /Document revision conflict/)
    assert.ok(events.some((e) => e.type === 'conflict' && e.operationId === 'text-op-conflict'))

    documentBridge.endRun('text-system-run')

    documentBridge.setPlainText('Hello agent! (user typed)', 'notes-copy.txt', 'system')
    assert.equal(documentBridge.getState().filePath, 'notes-copy.txt')
    assert.equal(documentBridge.getState().revision, 0)

    const textEditorSource = readFileSync(
      resolve(process.cwd(), 'src/lightweight-office/editors/TextEditor.tsx'),
      'utf8',
    )
    assert.match(
      textEditorSource,
      /documentBridge\.setPlainText\(tab\.text,\s*tab\.path \|\| tab\.name,\s*'system'\)/,
      'restoreTab must pass system source to documentBridge.setPlainText',
    )
    assert.match(
      textEditorSource,
      /documentBridge\.setPlainText\(value,\s*path \|\| 'Untitled\.txt',\s*'system'\)/,
      'resetDocument must pass system source to documentBridge.setPlainText',
    )
    assert.match(
      textEditorSource,
      /documentBridge\.setPlainText\(textRef\.current,\s*target,\s*'system'\)/,
      'saveDocument must pass system source to documentBridge.setPlainText',
    )
    assert.match(
      textEditorSource,
      /documentBridge\.setPlainText\(textRef\.current,\s*filePath,\s*'system'\)/,
      'file-load reuse must pass system source to documentBridge.setPlainText',
    )
    assert.match(
      textEditorSource,
      /subscribePlainText\(\(value\)\s*=>\s*\{[\s\S]*?applyText\(value,\s*cursor,\s*cursor,\s*true,\s*false\)/,
      'subscribePlainText callback must not echo back into documentBridge.setPlainText',
    )
  } finally {
    unsubscribeEvents()
    documentBridge.clear()
  }
}

async function verifyOperationAndRequestIdDeduplication(): Promise<void> {
  const queue = new LiveOperationQueue()
  let appliedCount = 0
  let releaseFirst!: () => void
  const firstGate = new Promise<void>((resolve) => { releaseFirst = resolve })

  const firstPromise = queue.enqueue({ operationId: 'op-same-123' }, async () => {
    appliedCount += 1
    await firstGate
    return { appliedCount }
  })
  const concurrentDupPromise = queue.enqueue({ operationId: 'op-same-123' }, async () => {
    appliedCount += 1
    return { appliedCount }
  })
  assert.strictEqual(concurrentDupPromise, firstPromise)
  releaseFirst()
  const [firstResult, concurrentDupResult] = await Promise.all([firstPromise, concurrentDupPromise])
  assert.deepEqual(firstResult, { appliedCount: 1 })
  assert.deepEqual(concurrentDupResult, { appliedCount: 1 })
  assert.equal(appliedCount, 1)

  const settledDupResult = await queue.enqueue({ operationId: 'op-same-123' }, () => {
    appliedCount += 1
    return { appliedCount }
  })
  assert.deepEqual(settledDupResult, { appliedCount: 1 })
  assert.equal(appliedCount, 1)

  const distinctResult = await queue.enqueue({ operationId: 'op-distinct-456' }, () => {
    appliedCount += 1
    return { appliedCount }
  })
  assert.deepEqual(distinctResult, { appliedCount: 2 })

  for (const ctx of [{ operationId: '' }, { operationId: '   ' }, {}]) {
    await queue.enqueue(ctx, () => {
      appliedCount += 1
      return { appliedCount }
    })
  }
  assert.equal(appliedCount, 5)

  let flakyAttempts = 0
  await assert.rejects(
    queue.enqueue({ operationId: 'op-flaky' }, () => {
      flakyAttempts += 1
      throw new Error('TRANSIENT_FAILURE')
    }),
    /TRANSIENT_FAILURE/,
  )
  const retriedSameId = await queue.enqueue({ operationId: 'op-flaky' }, () => {
    flakyAttempts += 1
    return { ok: true, attempt: flakyAttempts }
  })
  assert.deepEqual(retriedSameId, { ok: true, attempt: 2 })

  const terminalQueue = new LiveOperationQueue({ cacheRejections: true })
  let terminalAttempts = 0
  await assert.rejects(
    terminalQueue.enqueue({ operationId: 'op-terminal-err' }, () => {
      terminalAttempts += 1
      throw new Error('TERMINAL_FAILURE')
    }),
    /TERMINAL_FAILURE/,
  )
  await assert.rejects(
    terminalQueue.enqueue({ operationId: 'op-terminal-err' }, () => {
      terminalAttempts += 1
      return 'should-not-run'
    }),
    /TERMINAL_FAILURE/,
  )
  assert.equal(terminalAttempts, 1)

  const lruQueue = new LiveOperationQueue()
  let lruExecutions = 0
  for (let i = 0; i < 128; i++) {
    await lruQueue.enqueue({ operationId: `op-lru-${i}` }, () => {
      lruExecutions += 1
      return i
    })
  }
  assert.equal(await lruQueue.enqueue({ operationId: 'op-lru-0' }, () => 999), 0)
  await lruQueue.enqueue({ operationId: 'op-lru-128' }, () => {
    lruExecutions += 1
    return 128
  })
  assert.equal(await lruQueue.enqueue({ operationId: 'op-lru-0' }, () => 999), 0)
  assert.equal(await lruQueue.enqueue({ operationId: 'op-lru-1' }, () => 1001), 1001)

  documentBridge.setPlainText('Initial', 'dedupe.txt', 'system')
  const firstBridgeInsert = await documentBridge.execute({
    action: 'insertText',
    text: ' +once',
    operationId: 'bridge-dedupe-op-1',
  }) as { success: boolean; revision: number }
  const dupBridgeInsert = await documentBridge.execute({
    action: 'insertText',
    text: ' +once',
    operationId: 'bridge-dedupe-op-1',
  }) as { success: boolean; revision: number }
  assert.equal(firstBridgeInsert.success, true)
  assert.deepEqual(dupBridgeInsert, firstBridgeInsert)
  assert.equal(documentBridge.getState().plainText, 'Initial +once')

  const readEmpty1 = await documentBridge.execute({ action: 'readDocument', operationId: '' }) as { content: string }
  assert.equal(readEmpty1.content, 'Initial +once')
  documentBridge.setPlainText('Updated', 'dedupe.txt', 'user')
  const readEmpty2 = await documentBridge.execute({ action: 'readDocument', operationId: '' }) as { content: string }
  assert.equal(readEmpty2.content, 'Updated')
  documentBridge.clear()

  let bridgeExecCount = 0
  const sentAnswers: Array<{ requestId: string; result: unknown }> = []
  let releaseBridgeExec!: () => void
  const bridgeExecGate = new Promise<void>((resolve) => { releaseBridgeExec = resolve })

  const handleCommand = createAgentCommandHandler({
    maxCachedRequests: 2,
    execute: async (command) => {
      bridgeExecCount += 1
      if (command.operationId === 'req-gate-op') {
        await bridgeExecGate
      }
      return { success: true, count: bridgeExecCount, action: command.action }
    },
    sendDocumentResult: async (requestId, result) => {
      sentAnswers.push({ requestId, result })
    },
  })

  const p1 = handleCommand({ requestId: 'req-1', command: { action: 'insertText', text: 'A', operationId: 'req-gate-op' } })
  const p2 = handleCommand({ requestId: 'req-1', command: { action: 'insertText', text: 'A', operationId: 'req-gate-op' } })
  releaseBridgeExec()
  await Promise.all([p1, p2])
  assert.equal(bridgeExecCount, 1)
  assert.equal(sentAnswers.length, 1)

  await handleCommand({ requestId: 'req-1', command: { action: 'insertText', text: 'A', operationId: 'req-gate-op' } })
  assert.equal(bridgeExecCount, 1)
  assert.equal(sentAnswers.length, 2)

  await handleCommand({ requestId: 'req-2', command: { action: 'insertText', text: 'B' } })
  await handleCommand({ requestId: 'req-3', command: { action: 'insertText', text: 'C' } })
  assert.equal(bridgeExecCount, 3)
  await handleCommand({ requestId: 'req-1', command: { action: 'insertText', text: 'A' } })
  assert.equal(bridgeExecCount, 4)
}

async function verifyRunGenerationAcrossTabBounceAndLazyLatch(): Promise<void> {
  // R1a: Tab A -> Tab B -> reloaded Tab A invalidates runs bound to prior generation of Tab A.
  documentBridge.setPlainText('Original Tab A', 'tab-a.txt', 'system')
  documentBridge.beginRun('bounce-run', 'tab-a.txt')

  const first = await documentBridge.execute({
    action: 'replaceText',
    runId: 'bounce-run',
    search: 'Original',
    replace: 'Edited',
  }) as { success: boolean }
  assert.equal(first.success, true)
  assert.equal(documentBridge.getState().plainText, 'Edited Tab A')

  documentBridge.setPlainText('Tab B content', 'tab-b.txt', 'system')
  documentBridge.setPlainText('Reloaded Tab A', 'tab-a.txt', 'system')

  const second = await documentBridge.execute({
    action: 'replaceText',
    runId: 'bounce-run',
    search: 'Reloaded',
    replace: 'StaleOverwrite',
  }) as { success: boolean; stale?: boolean; error?: string }
  assert.equal(second.success, false)
  assert.equal(second.stale, true)
  assert.equal(second.error, 'STALE_DOCUMENT_TARGET')
  assert.equal(documentBridge.getState().plainText, 'Reloaded Tab A')
  documentBridge.endRun('bounce-run')
  documentBridge.clear()

  // R1b: beginRun before the target tab finishes mounting must lazy-latch its generation
  // once the target tab mounts, then still block subsequent bounce-reloads.
  documentBridge.beginRun('early-mount-run', 'late-tab.txt')
  documentBridge.setPlainText('Mounted content', 'late-tab.txt', 'system')
  const latchedRead = await documentBridge.execute({
    action: 'readDocument',
    runId: 'early-mount-run',
  }) as { success: boolean; content?: string }
  assert.equal(latchedRead.success, true)
  assert.equal(latchedRead.content, 'Mounted content')

  documentBridge.setPlainText('Other tab', 'other.txt', 'system')
  documentBridge.setPlainText('Reloaded late tab', 'late-tab.txt', 'system')
  const bouncedAfterLatch = await documentBridge.execute({
    action: 'readDocument',
    runId: 'early-mount-run',
  }) as { success: boolean; stale?: boolean; error?: string }
  assert.equal(bouncedAfterLatch.success, false)
  assert.equal(bouncedAfterLatch.stale, true)
  assert.equal(bouncedAfterLatch.error, 'STALE_DOCUMENT_TARGET')

  documentBridge.endRun('early-mount-run')
  documentBridge.clear()
}

function createMultilineCodeAdapter(initial: string): {
  adapter: CodeEditorAdapter
  getValue: () => string
  getEditCount: () => number
  getCursor: () => { lineNumber: number; column: number }
} {
  let value = initial
  let editCount = 0
  let cursor = { lineNumber: 1, column: 1 }

  const positionToOffset = (text: string, lineNumber: number, column: number): number => {
    const lines = text.split('\n')
    let offset = 0
    for (let i = 0; i < lineNumber - 1 && i < lines.length; i++) {
      offset += lines[i].length + 1
    }
    return offset + (column - 1)
  }

  const adapter: CodeEditorAdapter = {
    getValue: () => value,
    getPosition: () => ({ ...cursor }),
    getLineCount: () => value.split('\n').length,
    getLineMaxColumn: (lineNumber: number) => {
      const lines = value.split('\n')
      return (lines[lineNumber - 1]?.length ?? 0) + 1
    },
    executeEdits: (_source, nextEdits) => {
      editCount += 1
      const ordered = [...nextEdits].sort((a, b) => {
        if (b.range.startLineNumber !== a.range.startLineNumber) {
          return b.range.startLineNumber - a.range.startLineNumber
        }
        return b.range.startColumn - a.range.startColumn
      })
      for (const edit of ordered) {
        const start = positionToOffset(value, edit.range.startLineNumber, edit.range.startColumn)
        const end = positionToOffset(value, edit.range.endLineNumber, edit.range.endColumn)
        value = value.slice(0, start) + edit.text + value.slice(end)
      }
    },
    setPosition: (position) => { cursor = { ...position } },
    revealPositionInCenter: () => {},
  }

  return {
    adapter,
    getValue: () => value,
    getEditCount: () => editCount,
    getCursor: () => ({ ...cursor }),
  }
}

async function verifyCodeRangeValidationAndBatchRollback(): Promise<void> {
  const initial = 'line one\nline two'
  const mock = createMultilineCodeAdapter(initial)
  documentBridge.setPlainText(initial, 'ranges.ts', 'system')
  documentBridge.setCodeEditor(mock.adapter, 'ranges.ts')

  for (const invalidCmd of [
    { action: 'insertCodeText' as const, line: 9999, column: 1, text: 'oops' },
    { action: 'insertCodeText' as const, line: 0, column: 1, text: 'oops' },
    { action: 'insertCodeText' as const, line: 1, column: 99, text: 'oops' },
    { action: 'deleteCodeRange' as const, line: 2, column: 3, endLine: 1, endColumn: 2 },
    { action: 'replaceCodeRange' as const, line: 1, column: 6, endLine: 1, endColumn: 2, replace: 'X' },
  ]) {
    const res = await documentBridge.execute(invalidCmd) as { success: boolean; error?: string }
    assert.equal(res.success, false)
    assert.equal(res.error, 'INVALID_RANGE')
  }

  const unmatchedReplace = await documentBridge.execute({
    action: 'replaceText',
    search: 'DOES_NOT_EXIST',
    replace: 'NEW',
  }) as { success: boolean; changed?: boolean; error?: string }
  assert.equal(unmatchedReplace.success, false)
  assert.equal(unmatchedReplace.changed, false)
  assert.equal(unmatchedReplace.error, 'MATCH_NOT_FOUND')
  assert.equal(mock.getValue(), initial)
  assert.equal(mock.getEditCount(), 0)
  documentBridge.clear()

  // Batch pre-validation rejects malformed batch before executing step 1.
  documentBridge.setPlainText('Alpha Beta Gamma', 'batch.txt', 'system')
  const invalidToolBatch = await documentBridge.execute({
    action: 'batchEdits',
    edits: [
      { tool: 'replace_text', args: { search: 'Alpha', replace: 'MUTATED_ALPHA' } },
      { tool: 'not_a_real_tool', args: {} },
    ],
  }) as { success: boolean; changed?: boolean; failedIndex?: number; results?: unknown[] }
  assert.equal(invalidToolBatch.success, false)
  assert.equal(invalidToolBatch.changed, false)
  assert.equal(invalidToolBatch.failedIndex, 1)
  assert.deepEqual(invalidToolBatch.results, [])
  assert.equal(documentBridge.getState().plainText, 'Alpha Beta Gamma')

  // Plain-text batch rolls back step 1 when step 2 fails at runtime.
  const plainRollback = await documentBridge.execute({
    action: 'batchEdits',
    edits: [
      { tool: 'replace_text', args: { search: 'Alpha', replace: 'MUTATED_ALPHA' } },
      { tool: 'replace_text', args: { search: 'NON_EXISTENT', replace: 'X' } },
    ],
  }) as { success: boolean; changed?: boolean; failedIndex?: number; error?: string }
  assert.equal(plainRollback.success, false)
  assert.equal(plainRollback.changed, false)
  assert.equal(plainRollback.failedIndex, 1)
  assert.equal(plainRollback.error, 'MATCH_NOT_FOUND')
  assert.equal(documentBridge.getState().plainText, 'Alpha Beta Gamma')
  assert.equal(documentBridge.getState().revision, 0)

  // Code editor batch rolls back step 1 and restores cursor when step 2 fails.
  const initialCode = 'const a = 1\nconst b = 2'
  const codeMock = createMultilineCodeAdapter(initialCode)
  codeMock.adapter.setPosition({ lineNumber: 2, column: 3 })
  documentBridge.setPlainText(initialCode, 'batch-code.ts', 'system')
  documentBridge.setCodeEditor(codeMock.adapter, 'batch-code.ts')

  const codeRollback = await documentBridge.execute({
    action: 'batchEdits',
    edits: [
      { tool: 'replace_text', args: { search: 'const a = 1', replace: 'const a = 999' } },
      { tool: 'replace_text', args: { search: 'NO_SUCH_SYMBOL', replace: 'nope' } },
    ],
  }) as { success: boolean; changed?: boolean; failedIndex?: number; error?: string }
  assert.equal(codeRollback.success, false)
  assert.equal(codeRollback.changed, false)
  assert.equal(codeRollback.failedIndex, 1)
  assert.equal(codeRollback.error, 'MATCH_NOT_FOUND')
  assert.equal(codeMock.getValue(), initialCode)
  assert.equal(documentBridge.getState().plainText, initialCode)
  assert.deepEqual(codeMock.getCursor(), { lineNumber: 2, column: 3 })
  assert.equal(documentBridge.getState().revision, 0)

  documentBridge.clear()
}

async function verifyPdfBridgeReplaceParityAndDraftSafety(): Promise<void> {
  // 1. documentBridge forwards occurrence, before, after, and blockIndex to pdfAdapter.replaceText
  const forwardedCalls: Array<{
    search: string
    replace: string
    all?: boolean
    options?: PdfReplaceTextOptions
  }> = []
  const forwardingAdapter: PdfDocumentBridgeAdapter = {
    async readDocument() {
      return 'Total 100\nNet Total 200 USD'
    },
    async replaceText(search, replace, all, options) {
      forwardedCalls.push({ search, replace, all, options })
      return { success: true, changed: true, replaced: 1 }
    },
  }
  documentBridge.setPdfAdapter(forwardingAdapter, 'forward.pdf')
  const fwdRes = await documentBridge.execute({
    action: 'replaceText',
    search: 'Total',
    replace: 'Subtotal',
    occurrence: 2,
    before: 'Net ',
    after: ' 200',
    blockIndex: 2,
  }) as { success: boolean }
  assert.equal(fwdRes.success, true)
  assert.equal(forwardedCalls.length, 1)
  assert.deepEqual(forwardedCalls[0], {
    search: 'Total',
    replace: 'Subtotal',
    all: undefined,
    options: { occurrence: 2, before: 'Net ', after: ' 200', blockIndex: 2 },
  })

  // Stale AI write fails with revision conflict after manual body draft markUserEdit()
  await new Promise((resolve) => setTimeout(resolve, 275))
  documentBridge.beginRun('pdf-draft-conflict-run', 'forward.pdf')
  const revBeforeDraft = documentBridge.getState().revision
  documentBridge.markUserEdit()
  assert.equal(documentBridge.getState().revision, revBeforeDraft + 1)
  const staleRes = await documentBridge.execute({
    action: 'replaceText',
    runId: 'pdf-draft-conflict-run',
    baseRevision: revBeforeDraft,
    search: 'Total',
    replace: 'Stale',
  }) as { success: boolean; error?: string }
  assert.equal(staleRes.success, false)
  assert.match(staleRes.error ?? '', /Document revision conflict/)
  documentBridge.endRun('pdf-draft-conflict-run')
  documentBridge.clear()

  // 2. Source guard: PdfViewer.tsx marks user edits on body drafts and wires bodyDraftsRef
  const pdfViewerSource = readFileSync(
    resolve(process.cwd(), 'src/lightweight-office/editors/PdfViewer.tsx'),
    'utf8',
  )
  const startBodyMatch = pdfViewerSource.match(/const startBodyParagraphEdit = useCallback\([\s\S]*?\n  \}, \[/)
  assert.ok(startBodyMatch, 'expected startBodyParagraphEdit in PdfViewer.tsx')
  assert.match(
    startBodyMatch[0],
    /if\s*\(\s*!documentBridge\.isAgentMutating\(\)\s*\)\s*\{\s*documentBridge\.markUserEdit\(\)\s*\}/,
    'startBodyParagraphEdit must call documentBridge.markUserEdit() when not agent-mutating',
  )
  const updateSelectedMatch = pdfViewerSource.match(/const updateSelectedText = useCallback\([\s\S]*?if\s*\(!client\)\s*return/)
  assert.ok(updateSelectedMatch, 'expected updateSelectedText body-draft branch in PdfViewer.tsx')
  assert.match(
    updateSelectedMatch[0],
    /if\s*\(\s*!documentBridge\.isAgentMutating\(\)\s*\)\s*\{\s*documentBridge\.markUserEdit\(\)\s*\}/,
    'updateSelectedText body-draft branch must call documentBridge.markUserEdit()',
  )
  const finishEditMatch = pdfViewerSource.match(/if\s*\(!cancel && movingToToolbar\)\s*\{[\s\S]*?return true\s*\}/)
  assert.ok(finishEditMatch, 'expected finishTextAnnotationEdit toolbar-blur branch in PdfViewer.tsx')
  assert.match(
    finishEditMatch[0],
    /if\s*\(\s*!documentBridge\.isAgentMutating\(\)\s*\)\s*\{\s*documentBridge\.markUserEdit\(\)\s*\}/,
    'finishTextAnnotationEdit toolbar-blur branch must call documentBridge.markUserEdit()',
  )
  assert.match(
    pdfViewerSource,
    /onInput=\{\(id\)\s*=>\s*\{[\s\S]*?documentBridge\.markUserEdit\(\)[\s\S]*?\}\}/,
    'PdfAnnotationText onInput must call documentBridge.markUserEdit()',
  )
  assert.match(
    pdfViewerSource,
    /usePdfBridgeAdapter\(\{[\s\S]*?\bbodyDraftsRef\b[\s\S]*?\}\)/,
    'PdfViewer.tsx must pass bodyDraftsRef to usePdfBridgeAdapter',
  )

  // Helper harness for real createPdfBridgeAdapter tests
  const fallbackFace: SystemFontFace = {
    fontId: 'builtin:Helvetica',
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
  const makeParagraph = (
    text: string,
    opts?: { y?: number; lineSpans?: PdfTextAnnotationRecord['lineSpans']; width?: number },
  ): PdfTextParagraph => ({
    x: 0.1,
    y: opts?.y ?? 0.1,
    width: opts?.width ?? 0.5,
    height: 0.05,
    text,
    fontSize: 12,
    baseline: 10,
    lineHeight: 14,
    firstLineIndent: 0,
    align: 'left',
    fontMono: false,
    color: '#000000',
    ...(opts?.lineSpans ? { lineSpans: opts.lineSpans } : {}),
    lines: [{
      x: 0.1,
      y: opts?.y ?? 0.1,
      width: opts?.width ?? 0.5,
      height: 0.05,
      text,
      spans: opts?.lineSpans?.[0] ?? [],
    }],
  })
  const makeAnnot = (
    id: string,
    pageIndex: number,
    text: string,
    extra?: Partial<PdfTextAnnotationRecord>,
  ): PdfTextAnnotationRecord => ({
    id,
    type: 'text',
    pageIndex,
    rect: { x: 0.1, y: 0.2, width: 0.5, height: 0.05 },
    text,
    font: { fontId: 'builtin:Helvetica', familyName: 'Helvetica', faceIndex: 0, weight: 400, style: 'normal' },
    fontSize: 12,
    underline: false,
    color: '#000000',
    ...extra,
  })
  const makeLayer = (pageIndex: number, paragraphs: PdfTextParagraph[]): PdfTextLayer => ({
    pageIndex,
    lines: paragraphs.flatMap((p) => p.lines),
    paragraphs,
    images: [],
  })

  const createPdfHarness = (config: {
    layers: PdfTextLayer[]
    annotations?: PdfTextAnnotationRecord[]
    bodyDraftIds?: string[]
    failBodyOnCall?: number
  }) => {
    const upsertCalls: PdfTextAnnotationRecord[] = []
    const deleteCalls: string[] = []
    const bodyCalls: Array<{ pageIndex: number; record: PdfTextAnnotationRecord }> = []
    let undoCalls = 0
    let annotations = [...(config.annotations ?? [])]
    const bodyDraftsRef = {
      current: new Map<string, unknown>((config.bodyDraftIds ?? []).map((id) => [id, { id }])),
    }
    const makeRes = (): PdfMutationResult => ({
      annotations: [...annotations],
      canUndo: true,
      canRedo: false,
      dirty: true,
    })
    const client = {
      async extractText() { return '' },
      async loadTextLayer(pageIndex: number) {
        return config.layers[pageIndex] ?? makeLayer(pageIndex, [])
      },
      invalidateTextLayer() {},
      async deleteAnnotation(id: string) {
        deleteCalls.push(id)
        annotations = annotations.filter((a) => a.id !== id)
        return makeRes()
      },
      async replaceBodyText(pageIndex: number, _rect: unknown, record: PdfTextAnnotationRecord) {
        bodyCalls.push({ pageIndex, record })
        if (config.failBodyOnCall === bodyCalls.length) {
          throw new Error('simulated body failure')
        }
        annotations.push(record)
        return makeRes()
      },
      async undo() {
        undoCalls += 1
        return makeRes()
      },
    } as unknown as MuPdfWorkerClient

    const options: UsePdfBridgeAdapterOptions = {
      filePath: 'parity.pdf',
      pages: config.layers.map((l) => ({ index: l.pageIndex, width: 612, height: 792 })),
      canAnnotate: true,
      clientRef: { current: client },
      pagesRef: { current: config.layers.map((l) => ({ index: l.pageIndex, width: 612, height: 792 })) },
      currentPageRef: { current: 1 },
      annotationsRef: { current: annotations },
      bodyDraftsRef,
      editEpochRef: { current: 1 },
      queuedEditsRef: { current: 0 },
      mutationQueueRef: { current: Promise.resolve() },
      bodyEditedPagesRef: { current: new Set() },
      forcedRerenderRef: { current: new Set() },
      textLayersRef: { current: new Map() },
      setTextLayerVersion: () => {},
      setRenderDispatchTick: () => {},
      applyMutationResult: (res) => {
        annotations = res.annotations.filter((r): r is PdfTextAnnotationRecord => r.type === 'text')
        options.annotationsRef.current = annotations
      },
      eligibleFontFaces: [fallbackFace],
      selectFontFace: () => fallbackFace,
      upsertText: async (_c, record) => {
        upsertCalls.push(record)
        const exists = annotations.some((a) => a.id === record.id)
        annotations = exists
          ? annotations.map((a) => (a.id === record.id ? record : a))
          : [...annotations, record]
        return makeRes()
      },
      withWorkerTextFonts: async (_o, _r, apply) => apply(undefined, undefined),
    }

    return {
      adapter: createPdfBridgeAdapter(() => options),
      upsertCalls,
      deleteCalls,
      bodyCalls,
      getUndoCalls: () => undoCalls,
      getAnnotations: () => options.annotationsRef.current,
    }
  }

  // 3. Body draft exclusion prevents false AMBIGUOUS_MATCH and duplicate all:true replacement
  const draftHarness = createPdfHarness({
    annotations: [makeAnnot('draft-1', 0, 'Total due: $100')],
    bodyDraftIds: ['draft-1'],
    layers: [makeLayer(0, [makeParagraph('Total due: $100')])],
  })
  const singleRes = await draftHarness.adapter.replaceText!('Total due', 'Amount due', false)
  assert.equal(singleRes.success, true)
  assert.equal(singleRes.replaced, 1)
  assert.equal(draftHarness.upsertCalls.length, 0, 'uncommitted body draft must not be mutated')
  assert.equal(draftHarness.bodyCalls.length, 1)
  assert.equal(draftHarness.bodyCalls[0].record.text, 'Amount due: $100')

  const draftAllHarness = createPdfHarness({
    annotations: [makeAnnot('draft-2', 0, 'Total due: $100')],
    bodyDraftIds: ['draft-2'],
    layers: [makeLayer(0, [makeParagraph('Total due: $100')])],
  })
  const allDraftRes = await draftAllHarness.adapter.replaceText!('Total due', 'Amount due', true)
  assert.equal(allDraftRes.success, true)
  assert.equal(allDraftRes.replaced, 1)
  assert.equal(draftAllHarness.upsertCalls.length, 0)
  assert.equal(draftAllHarness.bodyCalls.length, 1)

  // 4. Candidate-level disambiguation through documentBridge.execute
  const disambigHarness = createPdfHarness({
    annotations: [makeAnnot('ann-1', 0, 'Gross Total: $100')],
    layers: [makeLayer(0, [makeParagraph('Net Total: $200 and Final Total: $300')])],
  })
  documentBridge.setPdfAdapter(disambigHarness.adapter, 'disambig.pdf')

  const ambigPdf = await documentBridge.execute({
    action: 'replaceText',
    search: 'Total',
    replace: 'Subtotal',
  }) as {
    success: boolean
    error: string
    matchCount: number
    candidates: Array<{ occurrence: number; blockIndex: number; source: string }>
  }
  assert.equal(ambigPdf.success, false)
  assert.equal(ambigPdf.error, 'AMBIGUOUS_MATCH')
  assert.equal(ambigPdf.matchCount, 3)
  assert.deepEqual(
    ambigPdf.candidates.map((c) => ({ occ: c.occurrence, block: c.blockIndex, source: c.source })),
    [
      { occ: 1, block: 1, source: 'annotation' },
      { occ: 2, block: 2, source: 'body' },
      { occ: 3, block: 2, source: 'body' },
    ],
  )

  const outOfRange = await documentBridge.execute({
    action: 'replaceText',
    search: 'Total',
    replace: 'Subtotal',
    occurrence: 5,
  }) as { success: boolean; error: string; matchCount: number; requestedOccurrence: number }
  assert.equal(outOfRange.success, false)
  assert.equal(outOfRange.error, 'OCCURRENCE_OUT_OF_RANGE')
  assert.equal(outOfRange.matchCount, 3)
  assert.equal(outOfRange.requestedOccurrence, 5)

  // Select occurrence 2 (first match in block 2) -> replaces ONLY "Net Total"
  const occ2 = await documentBridge.execute({
    action: 'replaceText',
    search: 'Total',
    replace: 'Subtotal',
    occurrence: 2,
  }) as { success: boolean; replaced: number }
  assert.equal(occ2.success, true)
  assert.equal(occ2.replaced, 1)
  assert.equal(disambigHarness.bodyCalls.length, 1)
  assert.equal(disambigHarness.bodyCalls[0].record.text, 'Net Subtotal: $200 and Final Total: $300')

  // Disambiguate with before/after anchors and blockIndex
  const beforeAfterHarness = createPdfHarness({
    annotations: [makeAnnot('ann-1', 0, 'Gross Total: $100')],
    layers: [makeLayer(0, [makeParagraph('Net Total: $200 and Final Total: $300')])],
  })
  documentBridge.setPdfAdapter(beforeAfterHarness.adapter, 'anchors.pdf')
  const byBefore = await documentBridge.execute({
    action: 'replaceText',
    search: 'Total',
    replace: 'Sum',
    before: 'Final ',
    after: ': $300',
  }) as { success: boolean; replaced: number }
  assert.equal(byBefore.success, true)
  assert.equal(byBefore.replaced, 1)
  assert.equal(beforeAfterHarness.bodyCalls[0].record.text, 'Net Total: $200 and Final Sum: $300')

  const byBlock = await documentBridge.execute({
    action: 'replaceText',
    search: 'Total',
    replace: 'Sum',
    blockIndex: 1,
  }) as { success: boolean; replaced: number }
  assert.equal(byBlock.success, true)
  assert.equal(byBlock.replaced, 1)
  assert.equal(beforeAfterHarness.upsertCalls[0].text, 'Gross Sum: $100')
  documentBridge.clear()

  // 5. lineSpans and letterSpacingPt preservation on annotation & body replacements
  const styledSpans = [[
    { text: 'Total: ', bold: true, color: '#111111' },
    { text: '$100', color: '#cc0000' },
  ]]
  const remappedUnit = remapPdfLineSpans('Total: $100', styledSpans, [{ start: 7, end: 11 }], '$250')
  assert.deepEqual(remappedUnit, [[
    { text: 'Total: ', bold: true, color: '#111111' },
    { text: '$250', color: '#cc0000' },
  ]])

  const styledHarness = createPdfHarness({
    annotations: [makeAnnot('styled-1', 0, 'Total: $100', {
      lineSpans: styledSpans,
      letterSpacingPt: -0.15,
    })],
    layers: [makeLayer(0, [makeParagraph('Body: $500', {
      lineSpans: [[
        { text: 'Body: ', bold: true },
        { text: '$500', color: '#0055aa' },
      ]],
    })])],
  })
  const styledAnnotRes = await styledHarness.adapter.replaceText!('$100', '$200', false)
  assert.equal(styledAnnotRes.success, true)
  assert.equal(styledHarness.upsertCalls.length, 1)
  assert.equal(styledHarness.upsertCalls[0].letterSpacingPt, -0.15)
  assert.deepEqual(styledHarness.upsertCalls[0].lineSpans, [[
    { text: 'Total: ', bold: true, color: '#111111' },
    { text: '$200', color: '#cc0000' },
  ]])

  const styledBodyRes = await styledHarness.adapter.replaceText!('$500', '$750', false)
  assert.equal(styledBodyRes.success, true)
  assert.equal(styledHarness.bodyCalls.length, 1)
  assert.deepEqual(styledHarness.bodyCalls[0].record.lineSpans, [[
    { text: 'Body: ', bold: true },
    { text: '$750', color: '#0055aa' },
  ]])

  // 6. Emptied annotation calls deleteAnnotation instead of upsertText, and rolls back on failure
  const emptyDelHarness = createPdfHarness({
    annotations: [makeAnnot('empty-me', 0, 'RemoveMe')],
    layers: [makeLayer(0, [])],
  })
  const emptyDelRes = await emptyDelHarness.adapter.replaceText!('RemoveMe', '', false)
  assert.equal(emptyDelRes.success, true)
  assert.equal(emptyDelRes.replaced, 1)
  assert.deepEqual(emptyDelHarness.deleteCalls, ['empty-me'])
  assert.equal(emptyDelHarness.upsertCalls.length, 0)

  const rollbackDelHarness = createPdfHarness({
    annotations: [makeAnnot('del-rb', 0, 'Token')],
    layers: [makeLayer(0, [makeParagraph('Token')])],
    failBodyOnCall: 1,
  })
  const rbDelRes = await rollbackDelHarness.adapter.replaceText!('Token', '', true)
  assert.equal(rbDelRes.success, false)
  assert.equal(rbDelRes.rolledBack, true)
  assert.deepEqual(rollbackDelHarness.deleteCalls, ['del-rb'])
  assert.equal(rollbackDelHarness.getUndoCalls(), 1, 'deleteAnnotation step must be rolled back via undo()')

  // 7. Repeated insertText calls produce non-overlapping normalized rectangles
  const overlaps = (a: PdfNormalizedRect, b: PdfNormalizedRect) => (
    a.x < b.x + b.width
    && a.x + a.width > b.x
    && a.y < b.y + b.height
    && a.y + a.height > b.y
  )
  const insertHarness = createPdfHarness({
    layers: [makeLayer(0, [])],
  })
  const ins1 = await insertHarness.adapter.insertText!('First note', 'cursor')
  const ins2 = await insertHarness.adapter.insertText!('Second note', 'cursor')
  assert.equal(ins1.success, true)
  assert.equal(ins2.success, true)
  assert.equal(insertHarness.upsertCalls.length, 2)
  const r1 = insertHarness.upsertCalls[0].rect
  const r2 = insertHarness.upsertCalls[1].rect
  assert.equal(overlaps(r1, r2), false, 'repeated cursor inserts must not overlap')
  assert.ok(r2.y >= r1.y + r1.height, 'second cursor insert should shift below first')

  const endHarness = createPdfHarness({
    layers: [makeLayer(0, [])],
  })
  await endHarness.adapter.insertText!('Bottom note 1', 'end')
  await endHarness.adapter.insertText!('Bottom note 2', 'end')
  const e1 = endHarness.upsertCalls[0].rect
  const e2 = endHarness.upsertCalls[1].rect
  assert.equal(overlaps(e1, e2), false, 'repeated end inserts must not overlap')
  assert.ok(e2.y + e2.height <= e1.y, 'second end insert should shift above first')

  // Column shift when vertical space fills up
  const colRects: PdfNormalizedRect[] = []
  for (let i = 0; i < 3; i += 1) {
    const nextRect = computeNonOverlappingInsertRect(colRects, {
      position: 'start',
      width: 0.35,
      height: 0.4,
    })
    for (const prev of colRects) {
      assert.equal(overlaps(prev, nextRect), false, `insert ${i + 1} must not overlap previous boxes`)
    }
    colRects.push(nextRect)
  }
  assert.ok(colRects[2].x > colRects[0].x, 'third tall box should shift x to a new column')
}

async function main(): Promise<void> {
  await verifyVisibleWordOperations()
  await verifyEnhancedWordOperations()
  await verifyExcelAndPdfAdapters()
  await verifyPdfBridgeReplaceParityAndDraftSafety()
  await verifyReadOnlyPresentationAdapter()
  await verifyVisibleCodeRangeOperation()
  await verifyDocumentTargetAcrossTabChanges()
  await verifyPlainTextSystemSourceAndRevisionConflicts()
  await verifyOperationAndRequestIdDeduplication()
  await verifyRunGenerationAcrossTabBounceAndLazyLatch()
  await verifyCodeRangeValidationAndBatchRollback()
  console.log('PASS visible Word, Excel, PDF, presentation, and code Agent document operations')
}

void main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
