import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import {
  documentBridge,
  type CodeEditorAdapter,
  type PdfDocumentBridgeAdapter,
  type PdfReplaceTextOptions,
} from '../src/lightweight-office/agent/document-bridge'
import { estimatePayloadBytes, LiveOperationQueue } from '../src/lightweight-office/agent/live-operation-queue'
import { createAgentCommandHandler } from '../src/lightweight-office/agent/useAgentBridge'
import {
  clearAllRegisteredCaches,
  evictIdleCaches,
  getRegisteredCacheParticipantIds,
  registerCacheEvictionParticipant,
} from '../src/lib/cache-lifecycle'
import { AGENT_BRIDGE_SETTLED_CACHE_BUDGETS } from '../src/lib/memory-tier'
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
  documentBridge.beginRun('word-run', 'visible-word.docx')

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
  documentBridge.beginRun('word-replace-run', 'visible-word.docx')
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
  documentBridge.endRun('word-run')
  documentBridge.endRun('word-replace-run')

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
  documentBridge.beginRun('code-run', 'visible-code.ts')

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

  documentBridge.endRun('code-run')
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

  // (c) Partial batch_edits failure after mutating step advances revision & syncs runRevisions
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
  // Subsequent tool call succeeds because runRevisions synced to the mutated revision.
  const followUp = await documentBridge.execute({
    action: 'insertText',
    runId: 'partial-batch-run',
    text: 'After partial mutation',
    position: 'end',
  }) as { success: boolean }
  assert.equal(followUp.success, true)
  // On Word, an immediate markUserEdit is a genuine user edit (not absorbed as an echo)
  // and must block stale subsequent writes.
  documentBridge.markUserEdit()
  const blockedAfterUserEdit = await documentBridge.execute({
    action: 'insertText',
    runId: 'partial-batch-run',
    text: 'Should conflict after user edit',
    position: 'end',
  }) as { success: boolean; error?: string }
  assert.equal(blockedAfterUserEdit.success, false)
  assert.match(blockedAfterUserEdit.error ?? '', /Document revision conflict/)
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
  const batchTransactions: Array<Array<{ name: string; args: unknown[] }>> = []
  let batchedRecalcCount = 0
  let separateRecalcCount = 0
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
      batchTransactions.push(calls)
      for (const call of calls) {
        if (call.name === 'setCellValue') {
          mockWorkbook.setCellValue(call.args[0], call.args[1], call.args[2], call.args[3])
        } else if (call.name === 'calculateFormula') {
          batchedRecalcCount += 1
        }
      }
    },
    calculateFormula: () => { separateRecalcCount += 1 },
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
  assert.equal(batchTransactions.length, 1)
  assert.deepEqual(
    batchTransactions[0].map((c) => c.name),
    ['setCellValue', 'calculateFormula'],
  )
  assert.equal(separateRecalcCount, 0)

  // Batch set_cells supports cross-sheet A1 refs and folds calculateFormula into one batchCallApis transaction
  const batchExcel = await documentBridge.execute({
    action: 'setCells',
    cells: [
      { ref: 'B2', value: 250 },
      { ref: 'Summary!A2', value: 'Updated' },
    ],
  }) as { success: boolean; count: number; updated: Array<{ sheet: string; ref: string }> }
  assert.equal(batchExcel.success, true)
  assert.equal(batchExcel.count, 2)
  assert.equal(batchTransactions.length, 2)
  assert.deepEqual(
    batchTransactions[1].map((c) => c.name),
    ['setCellValue', 'setCellValue', 'calculateFormula', 'calculateFormula'],
  )
  assert.equal(batchExcel.updated[1].sheet, 'Summary')
  assert.equal(batchExcel.updated[1].ref, 'A2')
  assert.equal(batchedRecalcCount, 3)
  assert.equal(separateRecalcCount, 0)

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


async function verifyOperationScopedCancellation(): Promise<void> {
  const events: DocumentEvent[] = []
  const unsubscribe = documentBridge.subscribeDocumentEvents((event) => events.push(event))

  documentBridge.setPlainText('Original text', 'timeout-recovery.txt', 'system')
  documentBridge.beginRun('timeout-recovery-run', 'timeout-recovery.txt')

  // 1. Pre-cancelled operation is rejected with AGENT_OPERATION_CANCELLED
  // without mutating the document or emitting run-cancelled.
  documentBridge.cancelOperation('op-timed-out-1')
  await assert.rejects(
    documentBridge.execute({
      action: 'insertText',
      text: ' stale mutation',
      runId: 'timeout-recovery-run',
      operationId: 'op-timed-out-1',
    }),
    /AGENT_OPERATION_CANCELLED/,
  )
  assert.equal(documentBridge.getState().plainText, 'Original text')
  assert.equal(events.some((event) => event.type === 'run-cancelled'), false)

  // 2. Subsequent recovery readDocument and edit under the SAME runId succeed
  // (the run must NOT be poisoned in LiveOperationQueue.cancelledRuns).
  const recoveryRead = await documentBridge.execute({
    action: 'readDocument',
    runId: 'timeout-recovery-run',
    operationId: 'op-recovery-read',
  }) as { success?: boolean; content?: string }
  assert.equal(recoveryRead.content, 'Original text')

  const recoveryEdit = await documentBridge.execute({
    action: 'insertText',
    text: ' + recovered',
    runId: 'timeout-recovery-run',
    operationId: 'op-recovery-edit',
  }) as { success: boolean }
  assert.equal(recoveryEdit.success, true)
  assert.equal(documentBridge.getState().plainText, 'Original text + recovered')

  // 3. A queued operation fenced before execution is rejected while a later
  // queued operation for the same runId still executes.
  let releaseBlocker!: () => void
  const blockerPromise = new Promise<void>((resolve) => {
    releaseBlocker = resolve
  })
  const blockingPdfAdapter: PdfDocumentBridgeAdapter = {
    async readDocument() {
      await blockerPromise
      return 'PDF content'
    },
    async replaceText(search, replace) {
      return { success: true, changed: true, replaced: 1, content: `${search}->${replace}` }
    },
  }
  documentBridge.setPdfAdapter(blockingPdfAdapter, 'queued-timeout.pdf')
  documentBridge.beginRun('queued-timeout-run', 'queued-timeout.pdf')

  const first = documentBridge.execute({
    action: 'readDocument',
    runId: 'queued-timeout-run',
    operationId: 'op-blocker',
  })
  const second = documentBridge.execute({
    action: 'replaceText',
    search: 'A',
    replace: 'B',
    runId: 'queued-timeout-run',
    operationId: 'op-queued-timed-out',
  })
  const third = documentBridge.execute({
    action: 'replaceText',
    search: 'C',
    replace: 'D',
    runId: 'queued-timeout-run',
    operationId: 'op-queued-recovery',
  })

  documentBridge.cancelOperation('op-queued-timed-out')
  releaseBlocker()

  const firstRes = await first as { success: boolean; content: string }
  assert.equal(firstRes.success, true)
  await assert.rejects(second, /AGENT_OPERATION_CANCELLED/)
  const thirdRes = await third as { success: boolean; content: string }
  assert.equal(thirdRes.success, true)
  assert.equal(thirdRes.content, 'C->D')

  documentBridge.endRun('timeout-recovery-run')
  documentBridge.endRun('queued-timeout-run')
  unsubscribe()
  documentBridge.clear()
}

async function verifyRevisionLatchingRebasingAndEchoScoping(): Promise<void> {
  // R1: readDocument succeeds after a revision conflict and rebases runRevisions.
  documentBridge.setPlainText('Draft alpha', 'r1-rebase.txt', 'system')
  documentBridge.beginRun('r1-run', 'r1-rebase.txt')
  const initialRead = await documentBridge.execute({
    action: 'readDocument',
    runId: 'r1-run',
    operationId: 'r1-read-1',
  }) as { success: boolean; content?: string; revision?: number }
  assert.equal(initialRead.success, true)
  assert.equal(initialRead.content, 'Draft alpha')
  assert.equal(initialRead.revision, 0)

  documentBridge.markUserEdit()
  assert.equal(documentBridge.getState().revision, 1)

  const conflictedReplace = await documentBridge.execute({
    action: 'replaceText',
    runId: 'r1-run',
    operationId: 'r1-replace-conflict',
    search: 'alpha',
    replace: 'beta',
  }) as { success: boolean; revision?: number; error?: string }
  assert.equal(conflictedReplace.success, false)
  assert.equal(conflictedReplace.revision, 1)
  assert.match(conflictedReplace.error ?? '', /Document revision conflict: expected 0, current 1/)
  assert.equal(documentBridge.getState().plainText, 'Draft alpha')

  const rebasedRead = await documentBridge.execute({
    action: 'readDocument',
    runId: 'r1-run',
    operationId: 'r1-read-rebase',
  }) as { success: boolean; content?: string; revision?: number }
  assert.equal(rebasedRead.success, true)
  assert.equal(rebasedRead.content, 'Draft alpha')
  assert.equal(rebasedRead.revision, 1)

  const recoveredReplace = await documentBridge.execute({
    action: 'replaceText',
    runId: 'r1-run',
    operationId: 'r1-replace-recovered',
    search: 'alpha',
    replace: 'beta',
  }) as { success: boolean; revision?: number }
  assert.equal(recoveredReplace.success, true)
  assert.equal(recoveredReplace.revision, 2)
  assert.equal(documentBridge.getState().plainText, 'Draft beta')
  documentBridge.endRun('r1-run')
  documentBridge.clear()

  // R2: Manual edit between beginRun and the first write triggers a revision conflict
  // instead of silently overwriting the user's change.
  documentBridge.setPlainText('Original typo', 'r2-latch.txt', 'system')
  documentBridge.beginRun('r2-run', 'r2-latch.txt')
  documentBridge.setPlainText('Original fixed', 'r2-latch.txt', 'user')
  assert.equal(documentBridge.getState().revision, 1)

  const firstWriteConflict = await documentBridge.execute({
    action: 'replaceText',
    runId: 'r2-run',
    operationId: 'r2-first-write',
    search: 'Original',
    replace: 'Overwritten',
  }) as { success: boolean; revision?: number; error?: string }
  assert.equal(firstWriteConflict.success, false)
  assert.equal(firstWriteConflict.revision, 1)
  assert.match(firstWriteConflict.error ?? '', /Document revision conflict: expected 0, current 1/)
  assert.equal(documentBridge.getState().plainText, 'Original fixed')
  documentBridge.endRun('r2-run')
  documentBridge.clear()

  // R3 (Word): Immediate (0ms) markUserEdit after a Word mutation increments revision
  // and blocks stale subsequent agent writes.
  const wordInserts: string[] = []
  const wordEditor = {
    state: {
      doc: {
        content: { size: 10 },
        textContent: 'Word body',
        descendants() {},
      },
      tr: {},
    },
    view: { dispatch() {} },
    commands: {
      insertContent(html: string) { wordInserts.push(html) },
      insertContentAt(_pos: number, html: string) { wordInserts.push(html) },
    },
  }
  documentBridge.setWord({ activeEditor: wordEditor } as never, 'r3-word.docx')
  documentBridge.beginRun('r3-word-run', 'r3-word.docx')
  const wordWrite1 = await documentBridge.execute({
    action: 'insertText',
    runId: 'r3-word-run',
    operationId: 'r3-word-op-1',
    text: 'Agent line',
  }) as { success: boolean; revision?: number }
  assert.equal(wordWrite1.success, true)
  assert.equal(wordWrite1.revision, 1)
  documentBridge.markUserEdit()
  assert.equal(documentBridge.getState().revision, 2)
  const wordWrite2 = await documentBridge.execute({
    action: 'insertText',
    runId: 'r3-word-run',
    operationId: 'r3-word-op-2',
    text: 'Stale write',
  }) as { success: boolean; revision?: number; error?: string }
  assert.equal(wordWrite2.success, false)
  assert.equal(wordWrite2.revision, 2)
  assert.match(wordWrite2.error ?? '', /Document revision conflict: expected 1, current 2/)
  assert.equal(wordInserts.length, 1)
  documentBridge.endRun('r3-word-run')
  documentBridge.clear()

  // R3 (PDF): Immediate (0ms) markUserEdit after a PDF mutation increments revision
  // and blocks stale subsequent agent writes.
  let pdfReplaceCount = 0
  const pdfAdapter: PdfDocumentBridgeAdapter = {
    async readDocument() {
      return 'PDF content'
    },
    async replaceText(search, replace) {
      pdfReplaceCount += 1
      return { success: true, changed: true, replaced: 1, content: `${search}->${replace}` }
    },
  }
  documentBridge.setPdfAdapter(pdfAdapter, 'r3-doc.pdf')
  documentBridge.beginRun('r3-pdf-run', 'r3-doc.pdf')
  const pdfWrite1 = await documentBridge.execute({
    action: 'replaceText',
    runId: 'r3-pdf-run',
    operationId: 'r3-pdf-op-1',
    search: 'old',
    replace: 'new',
  }) as { success: boolean; revision?: number }
  assert.equal(pdfWrite1.success, true)
  assert.equal(pdfWrite1.revision, 1)
  documentBridge.markUserEdit()
  assert.equal(documentBridge.getState().revision, 2)
  const pdfWrite2 = await documentBridge.execute({
    action: 'replaceText',
    runId: 'r3-pdf-run',
    operationId: 'r3-pdf-op-2',
    search: 'new',
    replace: 'stale',
  }) as { success: boolean; revision?: number; error?: string }
  assert.equal(pdfWrite2.success, false)
  assert.equal(pdfWrite2.revision, 2)
  assert.match(pdfWrite2.error ?? '', /Document revision conflict: expected 1, current 2/)
  assert.equal(pdfReplaceCount, 1)
  documentBridge.endRun('r3-pdf-run')
  documentBridge.clear()

  // Excel regression check: Consecutive Excel agent writes with a simulated async
  // FortuneSheet markUserEdit() echo within 150ms succeed without false conflict,
  // while a subsequent genuine markUserEdit() still triggers a conflict.
  const excelData: any[][] = [[{ v: 'Header', m: 'Header' }], [{ v: 10, m: '10' }]]
  const excelSheets = [{ id: 's1', name: 'Sheet1', status: 1, data: excelData }]
  const mockWorkbook = {
    getAllSheets: () => excelSheets,
    getSheet: () => excelSheets[0],
    getCellValue: (r: number, c: number, opts?: { type?: string }) => {
      const cell = excelData[r]?.[c]
      if (!cell) return null
      if (opts?.type === 'f') return cell.f ?? null
      if (opts?.type === 'm') return cell.m ?? cell.v ?? null
      return cell.v ?? null
    },
    setCellValue: (r: number, c: number, v: unknown) => {
      while (excelData.length <= r) excelData.push([])
      excelData[r][c] = { v, m: String(v) }
    },
    calculateFormula: () => {},
  }
  documentBridge.setExcel(mockWorkbook as never, 'r3-excel.xlsx')
  documentBridge.beginRun('r3-excel-run', 'r3-excel.xlsx')
  const excelWrite1 = await documentBridge.execute({
    action: 'setCellValue',
    runId: 'r3-excel-run',
    operationId: 'r3-excel-op-1',
    ref: 'A2',
    value: '20',
  }) as { success: boolean; revision?: number }
  assert.equal(excelWrite1.success, true)
  assert.equal(excelWrite1.revision, 1)

  // Simulated async FortuneSheet echo within 150ms is absorbed once.
  await new Promise((resolve) => setTimeout(resolve, 20))
  documentBridge.markUserEdit()
  assert.equal(documentBridge.getState().revision, 1)

  const excelWrite2 = await documentBridge.execute({
    action: 'setCellValue',
    runId: 'r3-excel-run',
    operationId: 'r3-excel-op-2',
    ref: 'A2',
    value: '30',
  }) as { success: boolean; revision?: number }
  assert.equal(excelWrite2.success, true)
  assert.equal(excelWrite2.revision, 2)

  // First markUserEdit absorbs echo; second markUserEdit is a genuine user edit.
  documentBridge.markUserEdit()
  assert.equal(documentBridge.getState().revision, 2)
  documentBridge.markUserEdit()
  assert.equal(documentBridge.getState().revision, 3)

  const excelWriteConflict = await documentBridge.execute({
    action: 'setCellValue',
    runId: 'r3-excel-run',
    operationId: 'r3-excel-op-3',
    ref: 'A2',
    value: '40',
  }) as { success: boolean; revision?: number; error?: string }
  assert.equal(excelWriteConflict.success, false)
  assert.equal(excelWriteConflict.revision, 3)
  assert.match(excelWriteConflict.error ?? '', /Document revision conflict: expected 2, current 3/)
  documentBridge.endRun('r3-excel-run')
  documentBridge.clear()

  const excelEditorSource = readFileSync(
    resolve(process.cwd(), 'src/lightweight-office/editors/ExcelEditor.tsx'),
    'utf8',
  )
  assert.match(
    excelEditorSource,
    /if \(!contentReferencesUnchanged && !documentBridge\.isAgentMutating\(\)\) \{[\s\S]*?documentBridge\.markUserEdit\(\)/,
    'ExcelEditor handleChange must guard markUserEdit behind !documentBridge.isAgentMutating()',
  )
  assert.match(
    excelEditorSource,
    /if \(!documentBridge\.isAgentMutating\(\)\) \{\s*documentBridge\.markUserEdit\(\)\s*\}/,
    'ExcelEditor handleInitialOperations must guard markUserEdit behind !documentBridge.isAgentMutating()',
  )
}

async function verifyExcelHandleReceiptsAndSettleWindowEdits(): Promise<void> {
  // 1. Workbook handle replacement preserves revision and active run targeting while reading from the new handle.
  const makeStaticWorkbook = (label: string) => {
    const data = [[{ v: label, m: label }]]
    const sheets = [{ id: 's1', name: 'Sheet1', status: 1, data }]
    return {
      getAllSheets: () => sheets,
      getSheet: () => sheets[0],
      getCellValue: (r: number, c: number, opts?: { type?: string }) => {
        const cell = data[r]?.[c]
        if (!cell) return null
        if (opts?.type === 'f') return null
        return opts?.type === 'm' ? cell.m : cell.v
      },
      setCellValue: (r: number, c: number, v: unknown) => {
        while (data.length <= r) data.push([])
        data[r][c] = { v: String(v), m: String(v) }
      },
    }
  }

  const handleV1 = makeStaticWorkbook('V1_STALE')
  const handleV2 = makeStaticWorkbook('V2_FRESH')
  documentBridge.setExcel(handleV1 as never, 'refresh.xlsx')
  documentBridge.beginRun('excel-refresh-run', 'refresh.xlsx')
  documentBridge.markUserEdit()
  assert.equal(documentBridge.getState().revision, 1)

  // Recreating FortuneSheet's imperative handle for the same filePath must swap workbook without resetting revision.
  documentBridge.setExcel(handleV2 as never, 'refresh.xlsx')
  assert.equal(documentBridge.getState().workbook, handleV2)
  assert.equal(documentBridge.getState().revision, 1)

  const readAfterSwap = await documentBridge.execute({
    action: 'readDocument',
    runId: 'excel-refresh-run',
  }) as { success: boolean; content: string }
  assert.equal(readAfterSwap.success, true)
  assert.match(readAfterSwap.content, /V2_FRESH/)
  assert.doesNotMatch(readAfterSwap.content, /V1_STALE/)

  const writeAfterSwap = await documentBridge.execute({
    action: 'setCellValue',
    runId: 'excel-refresh-run',
    ref: 'A1',
    value: 'V2_UPDATED',
  }) as { success: boolean; display: unknown; revision: number }
  assert.equal(writeAfterSwap.success, true)
  assert.equal(writeAfterSwap.display, 'V2_UPDATED')
  assert.equal(writeAfterSwap.revision, 2)
  documentBridge.endRun('excel-refresh-run')

  // 2. Async FortuneSheet-style workbook: getCellValue reads pre-render closure synchronously after batchCallApis.
  // Reproduces case R5 (writing "=SUM(B1:B2)" over "100") plus literal overwrite, null clear, and batch writes.
  const preRenderData: any[][] = [
    [{ v: 100, m: '100' }, { v: 20, m: '20' }, { v: 50, m: '50', f: '=B1+30' }],
    [null, { v: 22, m: '22' }, null],
  ]
  const asyncSheets = [{ id: 's1', name: 'Sheet1', status: 1, data: preRenderData }]
  const asyncBatchTransactions: Array<Array<{ name: string; args: unknown[] }>> = []
  let asyncSeparateCalculateFormulaCalls = 0
  const asyncWorkbook = {
    getAllSheets: () => asyncSheets,
    getSheet: () => asyncSheets[0],
    getCellValue: (r: number, c: number, opts?: { id?: string; type?: string }) => {
      // Intentionally returns pre-render snapshot without mutating it synchronously.
      const cell = preRenderData[r]?.[c]
      if (!cell) return null
      if (opts?.type === 'f') return cell.f ?? null
      if (opts?.type === 'm') return cell.m ?? cell.v ?? null
      return cell.v ?? null
    },
    setCellValue: () => {},
    clearCell: () => {},
    batchCallApis: (calls: Array<{ name: string; args: unknown[] }>) => {
      asyncBatchTransactions.push(calls)
    },
    calculateFormula: () => {
      asyncSeparateCalculateFormulaCalls += 1
    },
  }

  documentBridge.setExcel(asyncWorkbook as never, 'async-r5.xlsx')

  // Case R5: writing a formula over "100" must not leak stale display "100" or omit formula.
  const r5Formula = await documentBridge.execute({
    action: 'setCellValue',
    ref: 'A1',
    value: '=SUM(B1:B2)',
  }) as { success: boolean; display: unknown; formula?: string }
  assert.equal(r5Formula.success, true)
  assert.equal(r5Formula.formula, '=SUM(B1:B2)')
  assert.equal(r5Formula.display, '=SUM(B1:B2)')
  assert.equal(asyncBatchTransactions.length, 1)
  assert.deepEqual(
    asyncBatchTransactions[0].map((c) => c.name),
    ['setCellValue', 'calculateFormula'],
  )
  assert.equal(asyncSeparateCalculateFormulaCalls, 0)

  // Overwriting an existing formula cell with a literal on an async workbook must not leak stale formula or value.
  const asyncLiteral = await documentBridge.execute({
    action: 'setCellValue',
    ref: 'C1',
    value: 75,
    allowOverwriteFormula: true,
  }) as { success: boolean; display: unknown; formula?: string }
  assert.equal(asyncLiteral.success, true)
  assert.equal(asyncLiteral.display, 75)
  assert.equal(asyncLiteral.formula, undefined)
  assert.equal(asyncSeparateCalculateFormulaCalls, 0)

  // Clearing a cell with null must return empty display "" and fold clearCell + calculateFormula into one batchCallApis.
  const asyncClear = await documentBridge.execute({
    action: 'setCellValue',
    ref: 'A1',
    value: null,
  }) as { success: boolean; display: unknown; formula?: string }
  assert.equal(asyncClear.success, true)
  assert.equal(asyncClear.display, '')
  assert.equal(asyncClear.formula, undefined)
  assert.deepEqual(
    asyncBatchTransactions[2].map((c) => c.name),
    ['clearCell', 'calculateFormula'],
  )
  assert.equal(asyncSeparateCalculateFormulaCalls, 0)

  // Batch setCells on an async workbook returns accurate receipts for formulas, literals, and nulls in one transaction.
  const asyncBatch = await documentBridge.execute({
    action: 'setCells',
    cells: [
      { ref: 'A1', value: '=SUM(B1:B2)' },
      { ref: 'B1', value: 250 },
      { ref: 'C1', value: null, allowOverwriteFormula: true },
    ],
  }) as {
    success: boolean
    count: number
    updated: Array<{ ref: string; display: unknown; formula?: string }>
  }
  assert.equal(asyncBatch.success, true)
  assert.equal(asyncBatch.count, 3)
  assert.equal(asyncBatch.updated[0].display, '=SUM(B1:B2)')
  assert.equal(asyncBatch.updated[0].formula, '=SUM(B1:B2)')
  assert.equal(asyncBatch.updated[1].display, 250)
  assert.equal(asyncBatch.updated[1].formula, undefined)
  assert.equal(asyncBatch.updated[2].display, '')
  assert.equal(asyncBatch.updated[2].formula, undefined)
  assert.equal(asyncBatchTransactions.length, 4)
  assert.deepEqual(
    asyncBatchTransactions[3].map((c) => c.name),
    ['setCellValue', 'setCellValue', 'clearCell', 'calculateFormula'],
  )
  assert.equal(asyncSeparateCalculateFormulaCalls, 0)

  // 3. Synchronous workbook without batchCallApis still runs fallback calculateFormula and returns computed display.
  const syncData: any[][] = [[{ v: 100, m: '100' }]]
  const syncSheets = [{ id: 's1', name: 'Sheet1', status: 1, data: syncData }]
  let fallbackRecalcCalls = 0
  const fallbackWorkbook = {
    getAllSheets: () => syncSheets,
    getSheet: () => syncSheets[0],
    getCellValue: (r: number, c: number, opts?: { type?: string }) => {
      const cell = syncData[r]?.[c]
      if (!cell) return null
      if (opts?.type === 'f') return cell.f ?? null
      return opts?.type === 'm' ? (cell.m ?? cell.v ?? null) : (cell.v ?? null)
    },
    setCellValue: (r: number, c: number, v: unknown) => {
      while (syncData.length <= r) syncData.push([])
      syncData[r][c] = typeof v === 'string' && v.startsWith('=')
        ? { f: v, v: 42, m: '42' }
        : { v, m: String(v) }
    },
    calculateFormula: () => {
      fallbackRecalcCalls += 1
    },
  }
  documentBridge.setExcel(fallbackWorkbook as never, 'sync-fallback.xlsx')
  const syncFormula = await documentBridge.execute({
    action: 'setCellValue',
    ref: 'A1',
    value: '=SUM(B1:B2)',
  }) as { success: boolean; display: unknown; formula?: string }
  assert.equal(syncFormula.success, true)
  assert.equal(syncFormula.display, '42')
  assert.equal(syncFormula.formula, '=SUM(B1:B2)')
  assert.equal(fallbackRecalcCalls, 1)

  // 4. Repeat manual edits during the 500ms settle window bump revision every time and trigger agent conflict detection.
  documentBridge.setExcel(fallbackWorkbook as never, 'settle-edits.xlsx')
  assert.equal(documentBridge.getState().revision, 0)
  // First manual edit during settle window
  documentBridge.markUserEdit()
  assert.equal(documentBridge.getState().revision, 1)
  // Second manual edit during settle window (must not be dropped after dirtyReportedRef becomes true)
  documentBridge.markUserEdit()
  assert.equal(documentBridge.getState().revision, 2)
  // Agent begins run at revision 2 and advances 2 -> 3
  documentBridge.beginRun('settle-run', 'settle-edits.xlsx')
  const agentEdit = await documentBridge.execute({
    action: 'setCellValue',
    runId: 'settle-run',
    ref: 'A1',
    value: 'AgentVal',
    allowOverwriteFormula: true,
  }) as { success: boolean; revision: number }
  assert.equal(agentEdit.success, true)
  assert.equal(agentEdit.revision, 3)
  // Echo from agent edit is absorbed (revision stays 3), then a repeat user edit bumps revision to 4.
  documentBridge.markUserEdit()
  assert.equal(documentBridge.getState().revision, 3)
  documentBridge.markUserEdit()
  assert.equal(documentBridge.getState().revision, 4)
  const conflictAfterSettleEdit = await documentBridge.execute({
    action: 'setCellValue',
    runId: 'settle-run',
    ref: 'A1',
    value: 'ConflictingVal',
  }) as { success: boolean; error?: string }
  assert.equal(conflictAfterSettleEdit.success, false)
  assert.match(conflictAfterSettleEdit.error ?? '', /revision conflict/i)
  documentBridge.endRun('settle-run')

  // 5. ExcelEditor.tsx structural contract: handleWorkbookRef always refreshes setExcel on non-null api,
  // and handleInitialOperations calls markUserEdit on every settle-window content op.
  const excelEditorSrc = readFileSync(
    resolve(process.cwd(), 'src/lightweight-office/editors/ExcelEditor.tsx'),
    'utf8',
  )
  assert.doesNotMatch(excelEditorSrc, /mountedWorkbookRef/)
  assert.match(
    excelEditorSrc,
    /const handleWorkbookRef = useCallback\(\(api: WorkbookInstance \| null\) => \{\s*workbookRef\.current = api\s*if \(!api\) return\s*documentBridge\.setExcel\(api, filePath\)/,
  )
  assert.match(
    excelEditorSrc,
    /const handleInitialOperations = useCallback\(\(operations: Op\[\]\) => \{\s*if \((?:!watchInitialEditsRef\.current \|\| )?!suppressDirtyRef\.current\) return[\s\S]*?documentBridge\.markUserEdit\(\)[\s\S]*?if \(!dirtyReportedRef\.current\) \{/,
  )

  documentBridge.clear()
}

async function verifyByteBoundedCachesCloseEvictionAndCrossKindClears(): Promise<void> {
  // 1. Fast byte estimator handles strings, typed arrays, and JSON objects accurately.
  assert.equal(estimatePayloadBytes('abcd'), 8)
  assert.equal(estimatePayloadBytes(new Uint8Array(1024)), 1024)
  assert.ok(estimatePayloadBytes({ ok: true, content: 'x'.repeat(500) }) >= 1000)

  // 2. LiveOperationQueue byte budget, maxEntryBytes skip with inFlight dedupe, evictIdle, and clear.
  const byteQueue = new LiveOperationQueue({
    maxSettledOperations: 10,
    maxSettledBytes: 500,
    maxEntryBytes: 260,
  })
  let execCount = 0
  await byteQueue.enqueue({ operationId: 'b1' }, () => {
    execCount += 1
    return 'a'.repeat(100) // 200 bytes
  })
  await byteQueue.enqueue({ operationId: 'b2' }, () => {
    execCount += 1
    return 'b'.repeat(100) // 200 bytes -> total 400 bytes <= 500
  })
  assert.equal(byteQueue.getSettledStats().entries, 2)
  assert.equal(byteQueue.getSettledStats().bytes, 400)

  // Refresh b1 recency so b2 becomes the LRU victim when b3 arrives.
  assert.equal(await byteQueue.enqueue({ operationId: 'b1' }, () => 'should-not-run'), 'a'.repeat(100))
  await byteQueue.enqueue({ operationId: 'b3' }, () => {
    execCount += 1
    return 'c'.repeat(100) // 200 bytes -> evicts b2, leaves b1 + b3 (400 bytes)
  })
  assert.equal(byteQueue.getSettledStats().entries, 2)
  assert.equal(byteQueue.getSettledStats().bytes, 400)
  assert.equal(await byteQueue.enqueue({ operationId: 'b1' }, () => 're-run'), 'a'.repeat(100))
  assert.equal(await byteQueue.enqueue({ operationId: 'b2' }, () => 'b2-re-run'), 'b2-re-run')

  // Oversized payload (> maxEntryBytes) skips settled cache while keeping inFlight deduplication active.
  let oversizedCalls = 0
  let releaseOversized!: () => void
  const oversizedGate = new Promise<void>((resolve) => { releaseOversized = resolve })
  const oversizedPayload = 'Z'.repeat(200) // 400 bytes > 260 maxEntryBytes
  const pBig1 = byteQueue.enqueue({ operationId: 'big-op' }, async () => {
    oversizedCalls += 1
    await oversizedGate
    return oversizedPayload
  })
  const pBig2 = byteQueue.enqueue({ operationId: 'big-op' }, async () => {
    oversizedCalls += 1
    return 'duplicate-should-not-run'
  })
  assert.strictEqual(pBig1, pBig2)
  releaseOversized()
  const [rBig1, rBig2] = await Promise.all([pBig1, pBig2])
  assert.equal(rBig1, oversizedPayload)
  assert.equal(rBig2, oversizedPayload)
  assert.equal(oversizedCalls, 1)

  // Re-running big-op after settlement executes again because it was not cached.
  const rBig3 = await byteQueue.enqueue({ operationId: 'big-op' }, () => {
    oversizedCalls += 1
    return oversizedPayload
  })
  assert.equal(rBig3, oversizedPayload)
  assert.equal(oversizedCalls, 2)

  // evictIdle removes aged entries and clear() preserves cancelledRuns.
  byteQueue.cancelRun('keep-cancelled-run')
  assert.equal(byteQueue.getSettledStats().entries, 3)
  assert.equal(byteQueue.evictIdle(1_000, Date.now() + 2_000), 3)
  assert.equal(byteQueue.getSettledStats().entries, 0)
  assert.equal(byteQueue.getSettledStats().bytes, 0)
  assert.equal(byteQueue.isCancelled('keep-cancelled-run'), true)

  await byteQueue.enqueue({ operationId: 'clear-me' }, () => 'small')
  assert.equal(byteQueue.getSettledStats().entries, 1)
  byteQueue.clear()
  assert.equal(byteQueue.getSettledStats().entries, 0)
  assert.equal(byteQueue.getSettledStats().bytes, 0)
  assert.equal(byteQueue.isCancelled('keep-cancelled-run'), true)

  // 3. createAgentCommandHandler byte caps, oversized inFlight dedupe, evictIdle, clear, and cache-lifecycle.
  let cmdExecCount = 0
  let releaseCmdGate!: () => void
  const cmdGate = new Promise<void>((resolve) => { releaseCmdGate = resolve })
  const sentCmdResults: Array<{ requestId: string; result: unknown }> = []
  const cmdHandler = createAgentCommandHandler({
    maxCachedRequests: 10,
    maxCachedBytes: 600,
    maxEntryBytes: 350,
    execute: async (command) => {
      cmdExecCount += 1
      if (command.operationId === 'cmd-big') {
        await cmdGate
        return { success: true, content: 'X'.repeat(300) } // > 600 bytes > 350 maxEntryBytes
      }
      return { success: true, content: 'Y'.repeat(80), count: cmdExecCount } // ~250 bytes
    },
    sendDocumentResult: async (requestId, result) => {
      sentCmdResults.push({ requestId, result })
    },
  })

  // Concurrent duplicate oversized request deduplicates via inFlight, then skips settled cache.
  const cBig1 = cmdHandler({ requestId: 'req-big', command: { action: 'readDocument', operationId: 'cmd-big' } })
  const cBig2 = cmdHandler({ requestId: 'req-big', command: { action: 'readDocument', operationId: 'cmd-big' } })
  releaseCmdGate()
  await Promise.all([cBig1, cBig2])
  assert.equal(cmdExecCount, 1)
  assert.equal(cmdHandler.getSettledStats().entries, 0)
  assert.equal(cmdHandler.getSettledStats().bytes, 0)

  // Normal-sized payloads are cached and evicted by byte budget.
  await cmdHandler({ requestId: 'req-s1', command: { action: 'readDocument' } })
  await cmdHandler({ requestId: 'req-s2', command: { action: 'readDocument' } })
  assert.equal(cmdHandler.getSettledStats().entries, 2)
  assert.ok(cmdHandler.getSettledStats().bytes <= 600)
  await cmdHandler({ requestId: 'req-s3', command: { action: 'readDocument' } })
  assert.ok(cmdHandler.getSettledStats().bytes <= 600)
  assert.ok(cmdHandler.getSettledStats().entries <= 2)

  // Register handler with cache-lifecycle and verify clearAllRegisteredCaches + evictIdleCaches.
  const unregisterTestHandler = registerCacheEvictionParticipant({
    id: 'testAgentBridgeCommandHandler',
    evictIdle: (maxAgeMs, now) => cmdHandler.evictIdle(maxAgeMs, now),
    clear: () => cmdHandler.clear(),
  })
  try {
    assert.ok(getRegisteredCacheParticipantIds().includes('agentDocumentBridgeOperationQueue'))
    assert.ok(evictIdleCaches(1_000, Date.now() + 2_000) >= 1)
    assert.equal(cmdHandler.getSettledStats().entries, 0)

    await cmdHandler({ requestId: 'req-s4', command: { action: 'readDocument' } })
    documentBridge.setPlainText('Cache lifecycle doc', 'lifecycle.txt', 'system')
    await documentBridge.execute({ action: 'readDocument', operationId: 'lifecycle-op-1' })
    assert.equal(documentBridge.getOperationQueueStats().entries, 1)
    assert.equal(cmdHandler.getSettledStats().entries, 1)

    clearAllRegisteredCaches()
    assert.equal(documentBridge.getOperationQueueStats().entries, 0)
    assert.equal(documentBridge.getOperationQueueStats().bytes, 0)
    assert.equal(cmdHandler.getSettledStats().entries, 0)
    assert.equal(cmdHandler.getSettledStats().bytes, 0)
  } finally {
    unregisterTestHandler()
    documentBridge.clear()
  }

  // 4. documentBridge.clear() and changeIdentity() evict settled queue entries while preserving run cancellation.
  documentBridge.setPlainText('Close eviction test', 'close-a.txt', 'system')
  documentBridge.beginRun('close-run', 'close-a.txt')
  await documentBridge.execute({ action: 'readDocument', runId: 'close-run', operationId: 'close-op-1' })
  assert.equal(documentBridge.getOperationQueueStats().entries, 1)
  documentBridge.cancelRun('cancelled-across-clear')

  // Switching document identity evicts settled queue entries.
  documentBridge.setPlainText('Second doc', 'close-b.txt', 'system')
  assert.equal(documentBridge.getOperationQueueStats().entries, 0)
  assert.equal(documentBridge.getOperationQueueStats().bytes, 0)

  await documentBridge.execute({ action: 'readDocument', operationId: 'close-op-2' })
  assert.equal(documentBridge.getOperationQueueStats().entries, 1)

  // Closing document evicts settled queue entries but preserves runTargets & cancelledRuns.
  documentBridge.clear()
  assert.equal(documentBridge.getOperationQueueStats().entries, 0)
  assert.equal(documentBridge.getOperationQueueStats().bytes, 0)
  const staleRes = await documentBridge.execute({ action: 'readDocument', runId: 'close-run' }) as {
    success: boolean
    stale?: boolean
    error?: string
  }
  assert.equal(staleRes.success, false)
  assert.equal(staleRes.stale, true)
  assert.equal(staleRes.error, 'STALE_DOCUMENT_TARGET')
  await assert.rejects(
    documentBridge.execute({ action: 'readDocument', runId: 'cancelled-across-clear' }),
    /AGENT_RUN_CANCELLED/,
  )
  documentBridge.endRun('close-run')
  documentBridge.clear()

  // 5. Cross-kind setters clear inactive sibling text buffers (presentationText, pdfText, plainText).
  const bigSlideText = 'S'.repeat(1024)
  documentBridge.setPresentation(bigSlideText, 'slides.pptx')
  assert.equal(documentBridge.getState().presentationText, bigSlideText)
  assert.equal(documentBridge.getState().pdfText, '')
  assert.equal(documentBridge.getState().plainText, '')

  documentBridge.setWord(null, 'report.docx')
  assert.equal(documentBridge.getState().presentationText, '')
  assert.equal(documentBridge.getState().pdfText, '')
  assert.equal(documentBridge.getState().plainText, '')

  documentBridge.setPdf('PDF content', 'doc.pdf')
  assert.equal(documentBridge.getState().pdfText, 'PDF content')
  assert.equal(documentBridge.getState().presentationText, '')
  assert.equal(documentBridge.getState().plainText, '')

  documentBridge.setExcel(null, 'sheet.xlsx')
  assert.equal(documentBridge.getState().pdfText, '')
  assert.equal(documentBridge.getState().presentationText, '')
  assert.equal(documentBridge.getState().plainText, '')

  documentBridge.setPlainText('Plain text buffer', 'notes.txt', 'system')
  assert.equal(documentBridge.getState().plainText, 'Plain text buffer')
  documentBridge.setPdfAdapter({ readDocument: async () => 'Page 1' }, 'other.pdf')
  assert.equal(documentBridge.getState().plainText, '')
  assert.equal(documentBridge.getState().presentationText, '')
  assert.equal(documentBridge.getState().pdfText, '')

  documentBridge.setPresentation('Deck 2', 'deck2.pptx')
  const codeMock = createMultilineCodeAdapter('const x = 1')
  documentBridge.setCodeEditor(codeMock.adapter, 'app.ts')
  assert.equal(documentBridge.getState().presentationText, '')
  assert.equal(documentBridge.getState().pdfText, '')
  assert.equal(documentBridge.getState().plainText, 'const x = 1')
  documentBridge.clear()

  // 6. Tier-scaled budget sanity & useAgentBridge lifecycle source guard.
  assert.ok(AGENT_BRIDGE_SETTLED_CACHE_BUDGETS.low.maxBytes < AGENT_BRIDGE_SETTLED_CACHE_BUDGETS.medium.maxBytes)
  assert.ok(AGENT_BRIDGE_SETTLED_CACHE_BUDGETS.medium.maxBytes < AGENT_BRIDGE_SETTLED_CACHE_BUDGETS.high.maxBytes)
  const useAgentBridgeSrc = readFileSync(
    resolve(process.cwd(), 'src/lightweight-office/agent/useAgentBridge.ts'),
    'utf8',
  )
  assert.match(useAgentBridgeSrc, /registerCacheEvictionParticipant/)
  assert.match(useAgentBridgeSrc, /unregisterCache\(\)/)
  assert.match(useAgentBridgeSrc, /subscribeIdentityReset/)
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

async function verifyBatchPrevalidationAndPerFormatRollback(): Promise<void> {
  // 1. Plain-text batch: silent rollback emits zero subscribePlainText notifications,
  // and multi-step success emits exactly one atomic notification.
  {
    const notifications: string[] = []
    documentBridge.setPlainText('alpha beta', 'silent-batch.txt', 'system')
    const unsub = documentBridge.subscribePlainText((text) => notifications.push(text))
    try {
      const failedPlain = await documentBridge.execute({
        action: 'batchEdits',
        edits: [
          { tool: 'replace_text', args: { search: 'alpha', replace: 'ALPHA' } },
          { tool: 'replace_text', args: { search: 'NON_EXISTENT', replace: 'X' } },
        ],
      }) as { success: boolean; changed?: boolean; rolledBack?: boolean; appliedCount?: number; failedIndex?: number }
      assert.equal(failedPlain.success, false)
      assert.equal(failedPlain.changed, false)
      assert.equal(failedPlain.rolledBack, true)
      assert.equal(failedPlain.appliedCount, 0)
      assert.equal(failedPlain.failedIndex, 1)
      assert.equal(documentBridge.getState().plainText, 'alpha beta')
      assert.equal(documentBridge.getState().revision, 0)
      assert.deepEqual(notifications, [], 'rolled-back plain-text batch must emit zero listener notifications')

      const okPlain = await documentBridge.execute({
        action: 'batchEdits',
        edits: [
          { tool: 'replace_text', args: { search: 'alpha', replace: 'ALPHA' } },
          { tool: 'replace_text', args: { search: 'beta', replace: 'BETA' } },
        ],
      }) as { success: boolean; changed?: boolean; appliedCount?: number }
      assert.equal(okPlain.success, true)
      assert.equal(okPlain.changed, true)
      assert.equal(okPlain.appliedCount, 2)
      assert.equal(documentBridge.getState().plainText, 'ALPHA BETA')
      assert.equal(documentBridge.getState().revision, 1)
      assert.deepEqual(notifications, ['ALPHA BETA'], 'successful plain-text batch must emit a single atomic notification')
    } finally {
      unsub()
      documentBridge.clear()
    }
  }

  // 2. Excel: semantic pre-validation before step 1, mid-batch rollback with formula recalc,
  // and partial-rollback fallback when inverse write fails.
  {
    const sheetData: any[][] = [
      [{ v: 'orig-A1', m: 'orig-A1' }, { v: 10, m: '10', f: '=SUM(C1:C1)' }, { v: 10, m: '10' }],
      [{ v: 'anchor', m: 'anchor' }, null, { v: 'C2', m: 'C2' }],
    ]
    const sheets = [
      {
        id: 'sheet-1',
        name: 'Sheet1',
        status: 1,
        data: sheetData,
        config: {
          merge: { '1_0': { r: 1, c: 0, rs: 1, cs: 2 } }, // A2:B2 merged, B2 is covered
        },
      },
    ]
    let setCalls = 0
    let recalcCalls = 0
    let failOnWriteCall: number | null = null
    let failOnRollbackWrite = false

    const workbook = {
      getAllSheets: () => sheets,
      getSheet: () => sheets[0],
      getCellValue: (r: number, c: number, opts?: { type?: string }) => {
        const cell = sheetData[r]?.[c]
        if (!cell) return null
        if (opts?.type === 'f') return cell.f ?? null
        if (opts?.type === 'm') return cell.m ?? cell.v ?? null
        return cell.v ?? null
      },
      setCellValue: (r: number, c: number, v: unknown) => {
        setCalls += 1
        if (failOnWriteCall !== null && setCalls === failOnWriteCall) {
          throw new Error('SIMULATED_WRITE_ERROR')
        }
        if (
          failOnRollbackWrite
          && (v === 'orig-A1' || (typeof v === 'object' && v !== null && (v as { v?: unknown }).v === 'orig-A1'))
        ) {
          throw new Error('SIMULATED_ROLLBACK_ERROR')
        }
        while (sheetData.length <= r) sheetData.push([])
        if (v === null) {
          sheetData[r][c] = null
        } else if (typeof v === 'object') {
          sheetData[r][c] = { ...(v as Record<string, unknown>) }
        } else if (typeof v === 'string' && v.startsWith('=')) {
          sheetData[r][c] = { f: v, v: 42, m: '42' }
        } else {
          sheetData[r][c] = { v, m: String(v) }
        }
      },
      calculateFormula: () => { recalcCalls += 1 },
    }

    documentBridge.setExcel(workbook as never, 'prevalidate-rollback.xlsx')

    // (a) Formula guard in step 2 fails during pre-validation before step 1 mutates A1.
    const formulaPreFail = await documentBridge.execute({
      action: 'batchEdits',
      edits: [
        { tool: 'set_cell_value', args: { ref: 'A1', value: 'SHOULD_NOT_WRITE' } },
        { tool: 'set_cell_value', args: { ref: 'B1', value: 'OVERWRITE_FORMULA' } },
      ],
    }) as { success: boolean; changed?: boolean; appliedCount?: number; failedIndex?: number; error?: string; results?: unknown[] }
    assert.equal(formulaPreFail.success, false)
    assert.equal(formulaPreFail.changed, false)
    assert.equal(formulaPreFail.appliedCount, 0)
    assert.equal(formulaPreFail.failedIndex, 1)
    assert.match(formulaPreFail.error ?? '', /FORMULA_OVERWRITE_BLOCKED/)
    assert.deepEqual(formulaPreFail.results, [])
    assert.equal(setCalls, 0)
    assert.equal(sheetData[0][0].v, 'orig-A1')

    // (b) Merged-cell violation in step 2 fails during pre-validation before step 1 mutates A1.
    const mergePreFail = await documentBridge.execute({
      action: 'batchEdits',
      edits: [
        { tool: 'set_cell_value', args: { ref: 'A1', value: 'SHOULD_NOT_WRITE' } },
        { tool: 'set_cells', args: { cells: [{ ref: 'B2', value: 'COVERED' }] } },
      ],
    }) as { success: boolean; changed?: boolean; failedIndex?: number; error?: string; results?: unknown[] }
    assert.equal(mergePreFail.success, false)
    assert.equal(mergePreFail.changed, false)
    assert.equal(mergePreFail.failedIndex, 1)
    assert.match(mergePreFail.error ?? '', /MERGED_CELL_COVERED/)
    assert.deepEqual(mergePreFail.results, [])
    assert.equal(setCalls, 0)

    // (c) Invalid ref and missing sheet fail during pre-validation.
    const badRefFail = await documentBridge.execute({
      action: 'batchEdits',
      edits: [
        { tool: 'set_cell_value', args: { ref: 'A1', value: 'NO' } },
        { tool: 'set_cell_value', args: { ref: 'NOT_A_CELL', value: 'BAD' } },
      ],
    }) as { success: boolean; error?: string; failedIndex?: number }
    assert.equal(badRefFail.success, false)
    assert.equal(badRefFail.failedIndex, 1)
    assert.match(badRefFail.error ?? '', /INVALID_CELL_REF/)
    assert.equal(setCalls, 0)

    const badSheetFail = await documentBridge.execute({
      action: 'batchEdits',
      edits: [
        { tool: 'set_cell_value', args: { ref: 'A1', value: 'NO' } },
        { tool: 'set_cell_value', args: { ref: 'MissingSheet!A1', value: 'BAD' } },
      ],
    }) as { success: boolean; error?: string; failedIndex?: number }
    assert.equal(badSheetFail.success, false)
    assert.equal(badSheetFail.failedIndex, 1)
    assert.match(badSheetFail.error ?? '', /SHEET_NOT_FOUND/)
    assert.equal(setCalls, 0)

    // (d) Mid-batch failure (step 1 writes formula to A1, step 2 tries to overwrite A1 without allowOverwriteFormula)
    // rolls back A1 to 'orig-A1' and recalculates formulas without advancing revision.
    recalcCalls = 0
    const excelRollback = await documentBridge.execute({
      action: 'batchEdits',
      edits: [
        { tool: 'set_cell_value', args: { ref: 'A1', value: '=1+1' } },
        { tool: 'set_cell_value', args: { ref: 'A1', value: 'plain-overwrite' } },
      ],
    }) as { success: boolean; changed?: boolean; rolledBack?: boolean; appliedCount?: number; failedIndex?: number; error?: string }
    assert.equal(excelRollback.success, false)
    assert.equal(excelRollback.changed, false)
    assert.equal(excelRollback.rolledBack, true)
    assert.equal(excelRollback.appliedCount, 0)
    assert.equal(excelRollback.failedIndex, 1)
    assert.match(excelRollback.error ?? '', /FORMULA_OVERWRITE_BLOCKED/)
    assert.equal(sheetData[0][0].v, 'orig-A1')
    assert.equal(sheetData[0][0].f, undefined)
    assert.ok(recalcCalls >= 2, 'rollback must trigger formula recalculation')
    assert.equal(documentBridge.getState().revision, 0)

    // (e) Mid-batch runtime throw on step 2 rolls back step 1 cleanly.
    setCalls = 0
    failOnWriteCall = 2
    const excelThrowRollback = await documentBridge.execute({
      action: 'batchEdits',
      edits: [
        { tool: 'set_cell_value', args: { ref: 'A1', value: 'MUTATED_A1' } },
        { tool: 'set_cell_value', args: { ref: 'C1', value: 999 } },
      ],
    }) as { success: boolean; changed?: boolean; rolledBack?: boolean; appliedCount?: number }
    failOnWriteCall = null
    assert.equal(excelThrowRollback.success, false)
    assert.equal(excelThrowRollback.changed, false)
    assert.equal(excelThrowRollback.rolledBack, true)
    assert.equal(excelThrowRollback.appliedCount, 0)
    assert.equal(sheetData[0][0].v, 'orig-A1')
    assert.equal(sheetData[0][2].v, 10)
    assert.equal(documentBridge.getState().revision, 0)

    // (f) Partial-rollback fallback: if inverse write fails, report rolledBack: false, changed: true, advance revision.
    setCalls = 0
    failOnWriteCall = 2
    failOnRollbackWrite = true
    const excelPartialFallback = await documentBridge.execute({
      action: 'batchEdits',
      edits: [
        { tool: 'set_cell_value', args: { ref: 'A1', value: 'DIVERGED_A1' } },
        { tool: 'set_cell_value', args: { ref: 'C1', value: 999 } },
      ],
    }) as { success: boolean; changed?: boolean; rolledBack?: boolean; appliedCount?: number; revision?: number }
    failOnWriteCall = null
    failOnRollbackWrite = false
    assert.equal(excelPartialFallback.success, false)
    assert.equal(excelPartialFallback.changed, true)
    assert.equal(excelPartialFallback.rolledBack, false)
    assert.equal(excelPartialFallback.appliedCount, 1)
    assert.equal(excelPartialFallback.revision, 1)
    assert.equal(documentBridge.getState().revision, 1)

    documentBridge.clear()
  }

  // 3. Word: semantic pre-validation, mid-batch rollback via editor.commands.undo() + selection restore,
  // and inverse ProseMirror steps fallback.
  {
    const makeWordDoc = (paragraphs: string[]) => {
      const blocks = paragraphs.map((text) => ({
        type: { name: 'paragraph' },
        attrs: {},
        isTextblock: true,
        nodeSize: text.length + 2,
        childCount: 1,
        forEach(fn: (child: any, offset: number, idx: number) => void) {
          fn({ isText: true, text, marks: [], nodeSize: text.length }, 0, 0)
        },
      }))
      const contentSize = blocks.reduce((acc, b) => acc + b.nodeSize, 0)
      return {
        childCount: blocks.length,
        content: { size: contentSize },
        textContent: paragraphs.join('\n'),
        forEach(fn: (child: any, offset: number, idx: number) => void) {
          let offset = 0
          for (let i = 0; i < blocks.length; i++) {
            fn(blocks[i], offset, i)
            offset += blocks[i].nodeSize
          }
        },
      }
    }

    const historyStack: string[][] = []
    let paragraphs = ['First paragraph', 'Second paragraph']
    let selection = { from: 2, to: 7 }
    const restoredSelections: Array<{ from: number; to: number }> = []
    let undoCalls = 0
    let undoShouldFail = false

    const wordEditor = {
      state: {
        get doc() { return makeWordDoc(paragraphs) },
        get selection() { return selection },
        get tr() {
          return {
            setMeta() { return this },
            insertText() { return this },
            delete() { return this },
          }
        },
      },
      view: {
        dispatch() {},
      },
      commands: {
        insertContentAt(_pos: number, html: string) {
          historyStack.push([...paragraphs])
          const plain = html.replace(/<[^>]+>/g, '')
          paragraphs = [...paragraphs, plain]
          selection = { from: 1, to: 1 }
        },
        insertContent(html: string) {
          historyStack.push([...paragraphs])
          const plain = html.replace(/<[^>]+>/g, '')
          paragraphs = [...paragraphs, plain]
          selection = { from: 1, to: 1 }
        },
        setTextSelection(sel: { from: number; to: number }) {
          selection = { ...sel }
          restoredSelections.push({ ...sel })
        },
        undo() {
          undoCalls += 1
          if (undoShouldFail || historyStack.length === 0) return false
          paragraphs = historyStack.pop()!
          return true
        },
      },
    }

    documentBridge.setWord({ activeEditor: wordEditor } as never, 'word-rollback.docx')

    // (a) Word pre-validation rejects out-of-bounds blockIndex / afterBlock / tableIndex before step 1 runs.
    const wordPreFail = await documentBridge.execute({
      action: 'batchEdits',
      edits: [
        { tool: 'insert_text', args: { text: 'SHOULD_NOT_INSERT', position: 'end' } },
        { tool: 'delete_block', args: { blockIndex: 99 } },
      ],
    }) as { success: boolean; changed?: boolean; appliedCount?: number; failedIndex?: number; error?: string; results?: unknown[] }
    assert.equal(wordPreFail.success, false)
    assert.equal(wordPreFail.changed, false)
    assert.equal(wordPreFail.appliedCount, 0)
    assert.equal(wordPreFail.failedIndex, 1)
    assert.match(wordPreFail.error ?? '', /BLOCK_NOT_FOUND/)
    assert.deepEqual(wordPreFail.results, [])
    assert.deepEqual(paragraphs, ['First paragraph', 'Second paragraph'])

    const wordTablePreFail = await documentBridge.execute({
      action: 'batchEdits',
      edits: [
        { tool: 'insert_text', args: { text: 'SHOULD_NOT_INSERT', position: 'end' } },
        { tool: 'edit_table', args: { operation: 'set_cell', tableIndex: 1, row: 1, col: 1, text: 'X' } },
      ],
    }) as { success: boolean; changed?: boolean; failedIndex?: number; error?: string }
    assert.equal(wordTablePreFail.success, false)
    assert.equal(wordTablePreFail.changed, false)
    assert.equal(wordTablePreFail.failedIndex, 1)
    assert.match(wordTablePreFail.error ?? '', /TABLE_NOT_FOUND/)
    assert.deepEqual(paragraphs, ['First paragraph', 'Second paragraph'])

    // (b) Word R4 mid-batch rollback removes STEP1_NOTE via editor.commands.undo() and restores selection.
    restoredSelections.length = 0
    undoCalls = 0
    const wordRollback = await documentBridge.execute({
      action: 'batchEdits',
      edits: [
        { tool: 'insert_text', args: { text: 'STEP1_NOTE', position: 'end' } },
        { tool: 'replace_text', args: { search: 'NON_EXISTENT_PHRASE', replace: 'X' } },
      ],
    }) as { success: boolean; changed?: boolean; rolledBack?: boolean; appliedCount?: number; failedIndex?: number }
    assert.equal(wordRollback.success, false)
    assert.equal(wordRollback.changed, false)
    assert.equal(wordRollback.rolledBack, true)
    assert.equal(wordRollback.appliedCount, 0)
    assert.equal(wordRollback.failedIndex, 1)
    assert.equal(undoCalls, 1)
    assert.deepEqual(paragraphs, ['First paragraph', 'Second paragraph'])
    assert.deepEqual(selection, { from: 2, to: 7 })
    assert.ok(restoredSelections.length >= 1)
    assert.equal(documentBridge.getState().revision, 0)

    // (c) Partial-rollback fallback when editor.commands.undo() returns false.
    undoShouldFail = true
    const wordUndoFail = await documentBridge.execute({
      action: 'batchEdits',
      edits: [
        { tool: 'insert_text', args: { text: 'STUCK_NOTE', position: 'end' } },
        { tool: 'replace_text', args: { search: 'NON_EXISTENT_PHRASE', replace: 'X' } },
      ],
    }) as { success: boolean; changed?: boolean; rolledBack?: boolean; appliedCount?: number }
    undoShouldFail = false
    assert.equal(wordUndoFail.success, false)
    assert.equal(wordUndoFail.changed, true)
    assert.equal(wordUndoFail.rolledBack, false)
    assert.equal(wordUndoFail.appliedCount, 1)
    assert.equal(documentBridge.getState().revision, 1)

    // (d) Inverse ProseMirror steps fallback when editor.commands.undo is unavailable.
    let invParagraphs = ['Hello world']
    const appliedInverseSteps: unknown[] = []
    const pmOnlyEditor = {
      state: {
        get doc() { return makeWordDoc(invParagraphs) },
        selection: { from: 1, to: 1 },
        get tr() {
          const steps: any[] = []
          const docs: any[] = []
          const pendingOps: Array<() => void> = []
          return {
            steps,
            docs,
            setMeta() { return this },
            insertText(text: string) {
              const prev = [...invParagraphs]
              docs.push(makeWordDoc(prev))
              steps.push({
                invert: () => ({ restore: prev }),
              })
              pendingOps.push(() => {
                invParagraphs = [invParagraphs[0].replace('Hello', text)]
              })
              return this
            },
            step(invStep: { restore: string[] }) {
              appliedInverseSteps.push(invStep)
              pendingOps.push(() => {
                invParagraphs = [...invStep.restore]
              })
              return this
            },
            _commit() {
              for (const fn of pendingOps) fn()
            },
          }
        },
      },
      view: {
        dispatch(tr: { _commit?: () => void }) {
          tr._commit?.()
        },
      },
      commands: {
        setTextSelection() {},
      },
    }
    documentBridge.setWord({ activeEditor: pmOnlyEditor } as never, 'word-pm-inverse.docx')
    const pmRollback = await documentBridge.execute({
      action: 'batchEdits',
      edits: [
        { tool: 'replace_text', args: { search: 'Hello', replace: 'Hi' } },
        { tool: 'replace_text', args: { search: 'MISSING_NEEDLE', replace: 'X' } },
      ],
    }) as { success: boolean; changed?: boolean; rolledBack?: boolean; appliedCount?: number }
    assert.equal(pmRollback.success, false)
    assert.equal(pmRollback.changed, false)
    assert.equal(pmRollback.rolledBack, true)
    assert.equal(pmRollback.appliedCount, 0)
    assert.equal(appliedInverseSteps.length, 1)
    assert.deepEqual(invParagraphs, ['Hello world'])
    assert.equal(documentBridge.getState().revision, 0)

    documentBridge.clear()
  }

  // 4. PDF: semantic pre-validation, mid-batch rollback via real createPdfBridgeAdapter (annotation + body),
  // and degraded-worker fallback.
  {
    const createPdfHarness = (config: {
      canAnnotate?: boolean
      ready?: boolean
      bodyText?: string
      failUndo?: boolean
    } = {}) => {
      let annotations: PdfTextAnnotationRecord[] = []
      let bodyText = config.bodyText ?? 'Original PDF body text'
      const undoStack: Array<{ annotations: PdfTextAnnotationRecord[]; bodyText: string }> = []
      let undoCalls = 0
      const forcedRerenderRef = { current: new Set<number>() }
      const bodyEditedPagesRef = { current: new Set<number>() }
      const textLayersRef = { current: new Map<number, PdfTextLayer>() }
      const editEpochRef = { current: 0 }
      const queuedEditsRef = { current: 0 }
      const mutationQueueRef = { current: Promise.resolve() }
      const annotationsRef = { current: annotations as Array<PdfTextAnnotationRecord> }

      const makeMutationResult = (): PdfMutationResult => ({
        annotations: [...annotations],
        canUndo: undoStack.length > 0,
        canRedo: false,
        dirty: undoStack.length > 0,
      })

      const client = {
        extractText: async () => [bodyText, ...annotations.map((a) => a.text)].join('\n'),
        loadTextLayer: async (pageIndex: number): Promise<PdfTextLayer> => ({
          pageIndex,
          lines: [{ x: 0.1, y: 0.1, width: 0.5, height: 0.05, text: bodyText, fontSize: 12 }],
          paragraphs: [{
            x: 0.1,
            y: 0.1,
            width: 0.5,
            height: 0.05,
            text: bodyText,
            fontSize: 12,
            lines: [{ x: 0.1, y: 0.1, width: 0.5, height: 0.05, text: bodyText, fontSize: 12 }],
          }],
          images: [],
        }),
        invalidateTextLayer: () => {},
        replaceBodyText: async (_pageIndex: number, _rect: unknown, record: PdfTextAnnotationRecord) => {
          undoStack.push({ annotations: [...annotations], bodyText })
          bodyText = record.text
          return makeMutationResult()
        },
        undo: async () => {
          undoCalls += 1
          if (config.failUndo) throw new Error('DEGRADED_PDF_WORKER')
          const prev = undoStack.pop()
          if (prev) {
            annotations = prev.annotations
            bodyText = prev.bodyText
          }
          return makeMutationResult()
        },
      } as unknown as MuPdfWorkerClient

      const clientRef = { current: config.ready === false ? null : client }
      const fallbackFace = {
        fontId: 'builtin:Helvetica',
        familyName: 'Helvetica',
        displayName: 'Helvetica',
        faceName: 'Regular',
        faceIndex: 0,
        weight: 400,
        style: 'normal' as const,
        stretch: 100,
        embedding: 'installable' as const,
        subsetAllowed: true,
        outlineEmbeddingAllowed: true,
      }
      const options: UsePdfBridgeAdapterOptions = {
        filePath: 'batch-rollback.pdf',
        pages: [{ index: 0, width: 612, height: 792 }],
        canAnnotate: config.canAnnotate ?? true,
        clientRef,
        pagesRef: { current: [{ index: 0, width: 612, height: 792 }] },
        currentPageRef: { current: 1 },
        annotationsRef: annotationsRef as UsePdfBridgeAdapterOptions['annotationsRef'],
        editEpochRef,
        queuedEditsRef,
        mutationQueueRef,
        bodyEditedPagesRef,
        forcedRerenderRef,
        textLayersRef,
        setTextLayerVersion: () => {},
        setRenderDispatchTick: () => {},
        applyMutationResult: (res) => {
          annotations = res.annotations.filter((a): a is PdfTextAnnotationRecord => a.type === 'text')
          annotationsRef.current = annotations
        },
        eligibleFontFaces: [fallbackFace],
        selectFontFace: () => fallbackFace,
        upsertText: async (_c, record) => {
          undoStack.push({ annotations: [...annotations], bodyText })
          const idx = annotations.findIndex((a) => a.id === record.id)
          if (idx >= 0) annotations[idx] = record
          else annotations = [...annotations, record]
          return makeMutationResult()
        },
        withWorkerTextFonts: async (_o, _r, apply) => apply(undefined, undefined),
      }
      return {
        adapter: createPdfBridgeAdapter(() => options),
        getAnnotations: () => annotations,
        getBodyText: () => bodyText,
        getUndoCalls: () => undoCalls,
        forcedRerenderRef,
      }
    }

    // (a) Pre-validation blocks read-only and unready PDF before step 1 runs.
    const roPdf = createPdfHarness({ canAnnotate: false })
    documentBridge.setPdfAdapter(roPdf.adapter, 'readonly.pdf')
    const roRes = await documentBridge.execute({
      action: 'batchEdits',
      edits: [{ tool: 'insert_text', args: { text: 'STEP1_NOTE' } }],
    }) as { success: boolean; changed?: boolean; appliedCount?: number; error?: string; results?: unknown[] }
    assert.equal(roRes.success, false)
    assert.equal(roRes.changed, false)
    assert.equal(roRes.appliedCount, 0)
    assert.match(roRes.error ?? '', /read-only/)
    assert.deepEqual(roRes.results, [])
    assert.equal(roPdf.getAnnotations().length, 0)

    const unreadyPdf = createPdfHarness({ ready: false })
    documentBridge.setPdfAdapter(unreadyPdf.adapter, 'unready.pdf')
    const unreadyRes = await documentBridge.execute({
      action: 'batchEdits',
      edits: [{ tool: 'insert_text', args: { text: 'STEP1_NOTE' } }],
    }) as { success: boolean; changed?: boolean; error?: string; results?: unknown[] }
    assert.equal(unreadyRes.success, false)
    assert.equal(unreadyRes.changed, false)
    assert.match(unreadyRes.error ?? '', /not ready/)
    assert.deepEqual(unreadyRes.results, [])

    // (b) R4 scenario on PDF: step 1 insert_text('STEP1_NOTE'), step 2 replace_text misses -> rolled back cleanly.
    const pdfR4 = createPdfHarness()
    documentBridge.setPdfAdapter(pdfR4.adapter, 'r4.pdf')
    const pdfR4Res = await documentBridge.execute({
      action: 'batchEdits',
      edits: [
        { tool: 'insert_text', args: { text: 'STEP1_NOTE', position: 'end' } },
        { tool: 'replace_text', args: { search: 'NON_EXISTENT_PDF_TEXT', replace: 'X' } },
      ],
    }) as { success: boolean; changed?: boolean; rolledBack?: boolean; appliedCount?: number; failedIndex?: number }
    assert.equal(pdfR4Res.success, false)
    assert.equal(pdfR4Res.changed, false)
    assert.equal(pdfR4Res.rolledBack, true)
    assert.equal(pdfR4Res.appliedCount, 0)
    assert.equal(pdfR4Res.failedIndex, 1)
    assert.equal(pdfR4.getUndoCalls(), 1)
    assert.equal(pdfR4.getAnnotations().length, 0, 'STEP1_NOTE must be removed on PDF rollback')
    assert.equal(documentBridge.getState().revision, 0)

    // (c) Body-page PDF rollback refreshes mutated body page 0.
    const pdfBody = createPdfHarness({ bodyText: 'Contract Alpha clause' })
    documentBridge.setPdfAdapter(pdfBody.adapter, 'body.pdf')
    const pdfBodyRes = await documentBridge.execute({
      action: 'batchEdits',
      edits: [
        { tool: 'replace_text', args: { search: 'Alpha', replace: 'Beta' } },
        { tool: 'replace_text', args: { search: 'MISSING_CLAUSE', replace: 'X' } },
      ],
    }) as { success: boolean; changed?: boolean; rolledBack?: boolean; appliedCount?: number }
    assert.equal(pdfBodyRes.success, false)
    assert.equal(pdfBodyRes.changed, false)
    assert.equal(pdfBodyRes.rolledBack, true)
    assert.equal(pdfBodyRes.appliedCount, 0)
    assert.equal(pdfBody.getBodyText(), 'Contract Alpha clause')
    assert.ok(pdfBody.forcedRerenderRef.current.has(0), 'body page 0 must be refreshed on rollback')
    assert.equal(documentBridge.getState().revision, 0)

    // (d) Degraded PDF worker fallback when client.undo() throws.
    const pdfDegraded = createPdfHarness({ failUndo: true })
    documentBridge.setPdfAdapter(pdfDegraded.adapter, 'degraded.pdf')
    const pdfDegradedRes = await documentBridge.execute({
      action: 'batchEdits',
      edits: [
        { tool: 'insert_text', args: { text: 'STUCK_PDF_NOTE', position: 'end' } },
        { tool: 'replace_text', args: { search: 'NON_EXISTENT_PDF_TEXT', replace: 'X' } },
      ],
    }) as { success: boolean; changed?: boolean; rolledBack?: boolean; appliedCount?: number }
    assert.equal(pdfDegradedRes.success, false)
    assert.equal(pdfDegradedRes.changed, true)
    assert.equal(pdfDegradedRes.rolledBack, false)
    assert.equal(pdfDegradedRes.appliedCount, 1)
    assert.equal(documentBridge.getState().revision, 1)

    documentBridge.clear()
  }
}

async function verifyStrictRunBindingRejectsUnregisteredRunId(): Promise<void> {
  // Simulate post-reload state where a different document is open and
  // runTargets has no entry for a late pre-reload runId.
  documentBridge.setPlainText('Newly opened document', 'post-reload.txt', 'system')

  const staleResult = await documentBridge.execute({
    action: 'insertText',
    runId: 'pre-reload-unregistered-run',
    text: ' STRAY EDIT',
    operationId: 'late-post-reload-op',
  }) as { success: boolean; stale?: boolean; error?: string; operationId?: string }

  assert.equal(staleResult.success, false)
  assert.equal(staleResult.stale, true)
  assert.equal(staleResult.error, 'STALE_DOCUMENT_TARGET')
  assert.equal(staleResult.operationId, 'late-post-reload-op')
  assert.equal(documentBridge.getState().filePath, 'post-reload.txt')
  assert.equal(documentBridge.getState().plainText, 'Newly opened document')
  assert.equal(documentBridge.getState().revision, 0)

  // Commands without runId still fall back to state.filePath.
  const fallbackResult = await documentBridge.execute({
    action: 'insertText',
    text: ' +ok',
  }) as { success: boolean }
  assert.equal(fallbackResult.success, true)
  assert.equal(documentBridge.getState().plainText, 'Newly opened document +ok')

  documentBridge.clear()
}

async function verifyAutoLocateBridgeEvents(): Promise<void> {
  const events: DocumentEvent[] = []
  const unsubscribe = documentBridge.subscribeDocumentEvents((event) => events.push(event))

  try {
    // 1. Word: operation-prepared omits position when command has no offset; operation-applied carries offset.
    const wordActiveEditor = {
      state: {
        doc: {
          content: { size: 42 },
          textContent: 'Page 12 target paragraph',
          descendants(visitor: (node: { isText: boolean; text: string }, position: number) => void) {
            visitor({ isText: true, text: 'Page 12 target paragraph' }, 15)
          },
        },
        selection: { from: 10, to: 10 },
        tr: {
          insertText() {
            return this
          },
        },
      },
      view: {
        dispatch() {},
      },
      commands: {
        insertContent() {},
        insertContentAt() {},
      },
    }
    documentBridge.setWord({ activeEditor: wordActiveEditor } as never, 'report.docx')
    events.length = 0
    await documentBridge.execute({
      action: 'insertText',
      text: 'Added note',
      position: 'end',
      operationId: 'word-locate-insert',
    })
    const wordPrepared = events.find((e) => e.type === 'operation-prepared' && e.operationId === 'word-locate-insert')
    const wordApplied = events.find((e) => e.type === 'operation-applied' && e.operationId === 'word-locate-insert')
    assert.equal(wordPrepared?.engine, 'superdoc')
    assert.equal(wordPrepared?.position, undefined)
    assert.equal(wordApplied?.engine, 'superdoc')
    assert.deepEqual(wordApplied?.position, { offset: 42 })

    events.length = 0
    await documentBridge.execute({
      action: 'replaceText',
      search: 'target',
      replace: 'updated',
      operationId: 'word-locate-replace',
    })
    const wordReplaceApplied = events.find((e) => e.type === 'operation-applied' && e.operationId === 'word-locate-replace')
    assert.equal(wordReplaceApplied?.engine, 'superdoc')
    assert.deepEqual(wordReplaceApplied?.position, { offset: 23 })

    events.length = 0
    await documentBridge.execute({ action: 'readDocument', operationId: 'word-locate-read' })
    const wordReadApplied = events.find((e) => e.type === 'operation-applied' && e.operationId === 'word-locate-read')
    assert.equal(wordReadApplied?.position, undefined)

    // 2. Excel: setCellValue and setCells emit engine='excel' with sheet/row/col/ref and batch range.
    const sheet1Data: any[][] = [[{ v: 'A1', m: 'A1' }]]
    const sheet2Data: any[][] = [[{ v: 'S2', m: 'S2' }]]
    const sheets = [
      { id: 's1', name: 'Sheet1', status: 1, data: sheet1Data },
      { id: 's2', name: 'Sheet2', status: 0, data: sheet2Data },
    ]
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
        target[r][c] = { v, m: String(v) }
      },
    }
    documentBridge.setExcel(mockWorkbook as never, 'multi-sheet.xlsx')

    events.length = 0
    await documentBridge.execute({
      action: 'readDocument',
      sheet: 'Sheet2',
      operationId: 'excel-locate-read',
    })
    const excelReadPrepared = events.find((e) => e.type === 'operation-prepared' && e.operationId === 'excel-locate-read')
    const excelReadApplied = events.find((e) => e.type === 'operation-applied' && e.operationId === 'excel-locate-read')
    assert.equal(excelReadPrepared?.position, undefined)
    assert.equal(excelReadApplied?.position, undefined)

    events.length = 0
    await documentBridge.execute({
      action: 'setCellValue',
      ref: 'Sheet2!D240',
      value: 42,
      operationId: 'excel-locate-single',
    })
    const excelSinglePrepared = events.find((e) => e.type === 'operation-prepared' && e.operationId === 'excel-locate-single')
    const excelSingleApplied = events.find((e) => e.type === 'operation-applied' && e.operationId === 'excel-locate-single')
    assert.equal(excelSinglePrepared?.engine, 'excel')
    assert.deepEqual(excelSinglePrepared?.position, { sheet: 'Sheet2', row: 239, col: 3, ref: 'D240' })
    assert.equal(excelSingleApplied?.engine, 'excel')
    assert.deepEqual(excelSingleApplied?.position, { sheet: 'Sheet2', row: 239, col: 3, ref: 'D240' })

    events.length = 0
    await documentBridge.execute({
      action: 'setCells',
      cells: [
        { ref: 'Sheet2!B2', value: 'First' },
        { ref: 'Sheet2!D5', value: 'Last' },
      ],
      operationId: 'excel-locate-batch',
    })
    const excelBatchApplied = events.find((e) => e.type === 'operation-applied' && e.operationId === 'excel-locate-batch')
    assert.equal(excelBatchApplied?.engine, 'excel')
    assert.deepEqual(excelBatchApplied?.position, { sheet: 'Sheet2', row: 1, col: 1, ref: 'B2' })
    assert.deepEqual(excelBatchApplied?.range, {
      start: { sheet: 'Sheet2', row: 1, col: 1, ref: 'B2' },
      end: { sheet: 'Sheet2', row: 4, col: 3, ref: 'D5' },
    })

    // 3. PDF: engine='pdf' emitted on prepared/applied; page extracted from updatedPages[0] and page.
    const pdfAdapter: PdfDocumentBridgeAdapter = {
      async readDocument() {
        return '[PDF: 10 pages]'
      },
      async replaceText() {
        return { success: true, changed: true, replaced: 2, updatedPages: [8, 9] }
      },
      async insertText() {
        return { success: true, changed: true, page: 10 }
      },
    }
    documentBridge.setPdfAdapter(pdfAdapter, 'manual.pdf')

    events.length = 0
    await documentBridge.execute({
      action: 'readDocument',
      startPage: 3,
      endPage: 4,
      operationId: 'pdf-locate-read',
    })
    const pdfReadApplied = events.find((e) => e.type === 'operation-applied' && e.operationId === 'pdf-locate-read')
    assert.equal(pdfReadApplied?.engine, 'pdf')
    assert.equal(pdfReadApplied?.position, undefined)

    events.length = 0
    await documentBridge.execute({
      action: 'replaceText',
      search: 'Old',
      replace: 'New',
      operationId: 'pdf-locate-replace',
    })
    const pdfReplacePrepared = events.find((e) => e.type === 'operation-prepared' && e.operationId === 'pdf-locate-replace')
    const pdfReplaceApplied = events.find((e) => e.type === 'operation-applied' && e.operationId === 'pdf-locate-replace')
    assert.equal(pdfReplacePrepared?.engine, 'pdf')
    assert.equal(pdfReplaceApplied?.engine, 'pdf')
    assert.deepEqual(pdfReplaceApplied?.position, { page: 8 })

    events.length = 0
    await documentBridge.execute({
      action: 'insertText',
      text: 'Appendix note',
      position: 'end',
      operationId: 'pdf-locate-insert',
    })
    const pdfInsertApplied = events.find((e) => e.type === 'operation-applied' && e.operationId === 'pdf-locate-insert')
    assert.equal(pdfInsertApplied?.engine, 'pdf')
    assert.deepEqual(pdfInsertApplied?.position, { page: 10 })

    // 4. Throwing listener must not block or reject documentBridge.execute.
    const unsubThrow = documentBridge.subscribeDocumentEvents(() => {
      throw new Error('simulated viewport helper failure')
    })
    try {
      const res = await documentBridge.execute({
        action: 'insertText',
        text: 'Resilient insert',
        position: 'end',
        operationId: 'pdf-locate-throw-guard',
      }) as { success: boolean }
      assert.equal(res.success, true)
    } finally {
      unsubThrow()
    }

    // 5. Editor wiring checks for WordEditor, ExcelEditor, and PdfViewer.
    const wordEditorSource = readFileSync(
      resolve(process.cwd(), 'src/lightweight-office/editors/WordEditor.tsx'),
      'utf8',
    )
    assert.match(
      wordEditorSource,
      /await presentation\.scrollToPositionAsync\(clamped/,
      'WordEditor locateAgentOffset must await presentation.scrollToPositionAsync before coordsAtPos',
    )
    assert.match(
      wordEditorSource,
      /event\.type === 'operation-prepared' && !hasOffset/,
      'WordEditor must skip center-viewport pointer fallback on operation-prepared without position',
    )

    const excelEditorSource = readFileSync(
      resolve(process.cwd(), 'src/lightweight-office/editors/ExcelEditor.tsx'),
      'utf8',
    )
    assert.match(
      excelEditorSource,
      /documentBridge\.subscribeDocumentEvents\(/,
      'ExcelEditor must subscribe to documentBridge.subscribeDocumentEvents',
    )
    assert.match(
      excelEditorSource,
      /workbook\.activateSheet\(/,
      'ExcelEditor must activate the target sheet on Excel operation-applied events',
    )
    assert.match(
      excelEditorSource,
      /workbook\.setSelection\(/,
      'ExcelEditor must select the edited cell or range on Excel operation-applied events',
    )

    const pdfViewerSource = readFileSync(
      resolve(process.cwd(), 'src/lightweight-office/editors/PdfViewer.tsx'),
      'utf8',
    )
    assert.match(
      pdfViewerSource,
      /documentBridge\.subscribeDocumentEvents\(/,
      'PdfViewer must subscribe to documentBridge.subscribeDocumentEvents',
    )
    assert.match(
      pdfViewerSource,
      /event\.engine !== 'pdf' \|\| event\.type !== 'operation-applied'/,
      'PdfViewer must filter for pdf operation-applied events',
    )
    assert.match(
      pdfViewerSource,
      /goToPage\(page\)/,
      'PdfViewer must jump to event.position.page via goToPage',
    )
  } finally {
    unsubscribe()
    documentBridge.clear()
  }
}
async function verifyExcelRollbackGenerationEchoAndRichText(): Promise<void> {
  // 1. Mid-batch handle refresh (same filePath) preserves documentGeneration,
  // rolls back Edit 1 through the new handle, and absorbs the post-rollback async echo.
  {
    const sheetData: any[][] = [
      [{ v: 'orig-A1', m: 'orig-A1' }, { v: 10, m: '10' }],
    ]
    const sheets = [{ id: 's1', name: 'Sheet1', status: 1, data: sheetData }]
    const v1Writes: Array<{ r: number; c: number; v: unknown }> = []
    const v2Writes: Array<{ r: number; c: number; v: unknown }> = []

    const makeHandle = (log: Array<{ r: number; c: number; v: unknown }>, onWrite?: (r: number, c: number, v: unknown) => void) => ({
      getAllSheets: () => sheets,
      getSheet: () => sheets[0],
      getCellValue: (r: number, c: number, opts?: { type?: string }) => {
        const cell = sheetData[r]?.[c]
        if (!cell) return null
        if (opts?.type === 'f') return cell.f ?? null
        if (opts?.type === 'm') return cell.m ?? cell.v ?? null
        return cell.v ?? null
      },
      setCellValue: (r: number, c: number, v: unknown) => {
        log.push({ r, c, v })
        onWrite?.(r, c, v)
        while (sheetData.length <= r) sheetData.push([])
        if (v === null) {
          sheetData[r][c] = null
        } else if (typeof v === 'object') {
          sheetData[r][c] = structuredClone(v)
        } else if (typeof v === 'string' && v.startsWith('=')) {
          sheetData[r][c] = { f: v, v: 99, m: '99' }
        } else {
          sheetData[r][c] = { v, m: String(v) }
        }
      },
      calculateFormula: () => {},
    })

    const handleV2 = makeHandle(v2Writes)
    const handleV1 = makeHandle(v1Writes, (r, c, v) => {
      // Simulate FortuneSheet refreshing its imperative handle on React commit right after Edit 1.
      if (r === 0 && c === 0 && v === '=1+1') {
        documentBridge.setExcel(handleV2 as never, 'refresh-rollback.xlsx')
      }
    })

    documentBridge.setExcel(handleV1 as never, 'refresh-rollback.xlsx')
    documentBridge.beginRun('excel-refresh-rollback-run', 'refresh-rollback.xlsx')

    const res = await documentBridge.execute({
      action: 'batchEdits',
      runId: 'excel-refresh-rollback-run',
      edits: [
        { tool: 'set_cell_value', args: { ref: 'A1', value: '=1+1' } },
        { tool: 'set_cell_value', args: { ref: 'A1', value: 'blocked-overwrite' } },
      ],
    }) as { success: boolean; changed?: boolean; rolledBack?: boolean; appliedCount?: number; error?: string }

    assert.equal(res.success, false)
    assert.equal(res.changed, false)
    assert.equal(res.rolledBack, true, 'handle refresh on same file must still roll back via new handle')
    assert.equal(res.appliedCount, 0)
    assert.match(res.error ?? '', /FORMULA_OVERWRITE_BLOCKED/)
    assert.equal(v1Writes.length, 1, 'old handle must only see Edit 1, not rollback')
    assert.equal(v2Writes.length, 1, 'new handle must receive the rollback write')
    assert.equal(sheetData[0][0].v, 'orig-A1')
    assert.equal(sheetData[0][0].f, undefined)
    assert.equal(documentBridge.getState().revision, 0)

    // Simulated async FortuneSheet onChange echo after rollback is absorbed (revision stays 0).
    documentBridge.markUserEdit()
    assert.equal(documentBridge.getState().revision, 0, 'post-rollback async echo must be absorbed')

    // Next write in the same run succeeds without a false revision conflict.
    const followUp = await documentBridge.execute({
      action: 'setCellValue',
      runId: 'excel-refresh-rollback-run',
      ref: 'B1',
      value: 20,
    }) as { success: boolean; revision?: number }
    assert.equal(followUp.success, true)
    assert.equal(followUp.revision, 1)
    assert.equal(sheetData[0][1].v, 20)

    documentBridge.endRun('excel-refresh-rollback-run')
    documentBridge.clear()
  }

  // 2. Second genuine markUserEdit() after the single absorbed post-rollback echo
  // increments state.revision and triggers a revision conflict on stale writes.
  {
    const sheetData: any[][] = [[{ v: 'init', m: 'init' }]]
    const sheets = [{ id: 's1', name: 'Sheet1', status: 1, data: sheetData }]
    const workbook = {
      getAllSheets: () => sheets,
      getSheet: () => sheets[0],
      getCellValue: (r: number, c: number, opts?: { type?: string }) => {
        const cell = sheetData[r]?.[c]
        if (!cell) return null
        if (opts?.type === 'f') return cell.f ?? null
        if (opts?.type === 'm') return cell.m ?? cell.v ?? null
        return cell.v ?? null
      },
      setCellValue: (r: number, c: number, v: unknown) => {
        while (sheetData.length <= r) sheetData.push([])
        if (v === null) sheetData[r][c] = null
        else if (typeof v === 'object') sheetData[r][c] = structuredClone(v)
        else if (typeof v === 'string' && v.startsWith('=')) sheetData[r][c] = { f: v, v: 2, m: '2' }
        else sheetData[r][c] = { v, m: String(v) }
      },
    }

    documentBridge.setExcel(workbook as never, 'echo-then-user.xlsx')
    documentBridge.beginRun('echo-then-user-run', 'echo-then-user.xlsx')

    const rb = await documentBridge.execute({
      action: 'batchEdits',
      runId: 'echo-then-user-run',
      edits: [
        { tool: 'set_cell_value', args: { ref: 'A1', value: '=1+1' } },
        { tool: 'set_cell_value', args: { ref: 'A1', value: 'blocked' } },
      ],
    }) as { success: boolean; rolledBack?: boolean }
    assert.equal(rb.success, false)
    assert.equal(rb.rolledBack, true)
    assert.equal(documentBridge.getState().revision, 0)

    // 1st markUserEdit: absorbed echo
    documentBridge.markUserEdit()
    assert.equal(documentBridge.getState().revision, 0)

    // 2nd markUserEdit: genuine user edit -> bumps revision to 1
    documentBridge.markUserEdit()
    assert.equal(documentBridge.getState().revision, 1)

    const staleWrite = await documentBridge.execute({
      action: 'setCellValue',
      runId: 'echo-then-user-run',
      ref: 'A1',
      value: 'stale',
    }) as { success: boolean; error?: string }
    assert.equal(staleWrite.success, false)
    assert.match(staleWrite.error ?? '', /Document revision conflict: expected 0, current 1/)

    documentBridge.endRun('echo-then-user-run')
    documentBridge.clear()
  }

  // 3. Tab switch to another file before rollback increments documentGeneration,
  // aborts rollback (never writes to the new workbook), and rejects stale execution.
  {
    const sheetAData: any[][] = [[{ v: 'orig-A', m: 'orig-A' }]]
    const sheetsA = [{ id: 'sA', name: 'SheetA', status: 1, data: sheetAData }]
    const sheetBData: any[][] = [[{ v: 'orig-B', m: 'orig-B' }]]
    const sheetsB = [{ id: 'sB', name: 'SheetB', status: 1, data: sheetBData }]
    let workbookBWrites = 0

    const workbookB = {
      getAllSheets: () => sheetsB,
      getSheet: () => sheetsB[0],
      getCellValue: (r: number, c: number) => sheetBData[r]?.[c]?.v ?? null,
      setCellValue: () => { workbookBWrites += 1 },
    }
    const workbookA = {
      getAllSheets: () => sheetsA,
      getSheet: () => sheetsA[0],
      getCellValue: (r: number, c: number, opts?: { type?: string }) => {
        const cell = sheetAData[r]?.[c]
        if (!cell) return null
        if (opts?.type === 'f') return cell.f ?? null
        return cell.v ?? null
      },
      setCellValue: (r: number, c: number, v: unknown) => {
        sheetAData[r][c] = typeof v === 'string' && v.startsWith('=')
          ? { f: v, v: 2, m: '2' }
          : { v, m: String(v) }
        // Switch tabs to another file mid-batch right after Edit 1!
        documentBridge.setExcel(workbookB as never, 'other-tab.xlsx')
      },
    }

    documentBridge.setExcel(workbookA as never, 'tab-a.xlsx')
    const switchedRes = await documentBridge.execute({
      action: 'batchEdits',
      edits: [
        { tool: 'set_cell_value', args: { ref: 'A1', value: '=1+1' } },
        { tool: 'set_cell_value', args: { ref: 'A1', value: 'blocked' } },
      ],
    }) as { success: boolean; stale?: boolean; rolledBack?: boolean }

    assert.equal(switchedRes.success, false)
    assert.equal(switchedRes.stale, true)
    assert.notEqual(switchedRes.rolledBack, true)
    assert.equal(workbookBWrites, 0, 'rollback must never write to the newly switched workbook')
    assert.equal(sheetBData[0][0].v, 'orig-B')
    assert.equal(sheetAData[0][0].f, '=1+1', 'aborted rollback must not touch old workbook either')

    // Same-file handle replaced with one lacking setCellValue returns rolledBack: false directly.
    const brokenHandle = {
      getAllSheets: () => sheetsA,
      getSheet: () => sheetsA[0],
    }
    const sheetCData: any[][] = [[{ v: 'orig-C', m: 'orig-C' }]]
    const sheetsC = [{ id: 'sC', name: 'SheetC', status: 1, data: sheetCData }]
    const workbookC = {
      getAllSheets: () => sheetsC,
      getSheet: () => sheetsC[0],
      getCellValue: (r: number, c: number, opts?: { type?: string }) => {
        const cell = sheetCData[r]?.[c]
        if (!cell) return null
        if (opts?.type === 'f') return cell.f ?? null
        return cell.v ?? null
      },
      setCellValue: (r: number, c: number, v: unknown) => {
        sheetCData[r][c] = { v, m: String(v) }
        documentBridge.setExcel(brokenHandle as never, 'tab-c.xlsx')
      },
    }
    documentBridge.setExcel(workbookC as never, 'tab-c.xlsx')
    const noSetterRes = await documentBridge.execute({
      action: 'batchEdits',
      edits: [
        { tool: 'set_cell_value', args: { ref: 'A1', value: 'mutated' } },
        { tool: 'set_cell_value', args: { ref: 'A1', value: 'step2-fails-on-missing-setter' } },
      ],
    }) as { success: boolean; rolledBack?: boolean; changed?: boolean }
    assert.equal(noSetterRes.success, false)
    assert.equal(noSetterRes.rolledBack, false)
    assert.equal(noSetterRes.changed, true)

    documentBridge.clear()
  }

  // 4. Single batchCallApis rollback invocation with reverse-order clearCell/setCellValue,
  // per-sheet calculateFormula, and Immer-frozen inline rich-text (ct.s) preservation.
  {
    const frozenRichCell = Object.freeze({
      ct: Object.freeze({
        fa: 'General',
        t: 'inlineStr',
        s: Object.freeze([
          Object.freeze({ v: 'Bold', bl: 1, fc: '#d93025' }),
          Object.freeze({ v: ' plain', it: 1 }),
        ]),
      }),
      bg: '#fff3cd',
    })
    const sheet1Data: any[][] = [
      [frozenRichCell, { v: 120, m: '120' }],
    ]
    const sheet2Data: any[][] = [
      [null],
    ]
    const sheets = [
      { id: 's1', name: 'Sales', status: 1, data: sheet1Data },
      { id: 's2', name: 'Summary', status: 0, data: sheet2Data },
    ]
    const batchCallsLog: Array<Array<{ name: string; args: unknown[] }>> = []
    let separateRecalcCalls = 0
    let throwOnNextBatch = false

    const workbook = {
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
        if (v === null) target[r][c] = null
        else if (typeof v === 'object') target[r][c] = structuredClone(v)
        else if (typeof v === 'string' && v.startsWith('=')) target[r][c] = { f: v, v: 99, m: '99' }
        else target[r][c] = { v, m: String(v) }
      },
      clearCell: (r: number, c: number, opts?: { id?: string }) => {
        const target = opts?.id === 's2' ? sheet2Data : sheet1Data
        if (target[r]) target[r][c] = null
      },
      calculateFormula: () => { separateRecalcCalls += 1 },
      batchCallApis: (calls: Array<{ name: string; args: any[] }>) => {
        if (throwOnNextBatch) {
          throwOnNextBatch = false
          throw new Error('SIMULATED_BATCH_API_ERROR')
        }
        batchCallsLog.push(calls)
        for (const call of calls) {
          if (call.name === 'setCellValue') {
            workbook.setCellValue(call.args[0], call.args[1], call.args[2], call.args[3])
          } else if (call.name === 'clearCell') {
            workbook.clearCell(call.args[0], call.args[1], call.args[2])
          }
        }
      },
    }

    documentBridge.setExcel(workbook as never, 'rich-batch-rollback.xlsx')
    const rbRes = await documentBridge.execute({
      action: 'batchEdits',
      edits: [
        // Step 1 overwrites rich-text Sales!A1 with a formula
        { tool: 'set_cell_value', args: { ref: 'Sales!A1', value: '=1+1' } },
        // Step 2 writes Summary!A1 (was null) and Sales!B1 (was 120)
        {
          tool: 'set_cells',
          args: {
            cells: [
              { ref: 'Summary!A1', value: 'temp-summary' },
              { ref: 'Sales!B1', value: 999 },
            ],
          },
        },
        // Step 3 fails FORMULA_OVERWRITE_BLOCKED on Sales!A1
        { tool: 'set_cell_value', args: { ref: 'Sales!A1', value: 'blocked-plain' } },
      ],
    }) as { success: boolean; changed?: boolean; rolledBack?: boolean; appliedCount?: number }

    assert.equal(rbRes.success, false)
    assert.equal(rbRes.changed, false)
    assert.equal(rbRes.rolledBack, true)
    assert.equal(rbRes.appliedCount, 0)
    assert.equal(separateRecalcCalls, 0, 'batched rollback must fold calculateFormula into batchCallApis')

    // 2 forward batchCallApis (Step 1 + Step 2) + 1 single rollback batchCallApis = 3 total
    assert.equal(batchCallsLog.length, 3, 'rollback must execute in exactly one batchCallApis call')
    const rollbackBatch = batchCallsLog[2]
    assert.deepEqual(
      rollbackBatch.map((c) => c.name),
      ['setCellValue', 'clearCell', 'setCellValue', 'calculateFormula', 'calculateFormula'],
      'rollback batch must contain reverse-order restores followed by per-sheet calculateFormula calls',
    )
    // Verify reverse order targets: Sales!B1 (0,1), Summary!A1 (0,0), Sales!A1 (0,0)
    assert.deepEqual(rollbackBatch[0].args.slice(0, 2), [0, 1])
    assert.deepEqual(rollbackBatch[1].args, [0, 0, { id: 's2' }])
    assert.deepEqual(rollbackBatch[2].args.slice(0, 2), [0, 0])
    assert.deepEqual(rollbackBatch[3].args, ['s1'])
    assert.deepEqual(rollbackBatch[4].args, ['s2'])

    // Rich-text cell object restored intact (not flattened to plain string) and unfrozen clone
    assert.deepEqual(sheet1Data[0][0], frozenRichCell)
    assert.notEqual(sheet1Data[0][0], frozenRichCell, 'restored cell must be a deep clone, not the frozen reference')
    assert.deepEqual(sheet1Data[0][0].ct.s, [
      { v: 'Bold', bl: 1, fc: '#d93025' },
      { v: ' plain', it: 1 },
    ])
    assert.equal(sheet1Data[0][1].v, 120)
    assert.equal(sheet2Data[0][0], null)

    // 5. Thrown write error on a single Excel command also arms pendingAgentEcho.
    documentBridge.beginRun('throw-echo-run', 'rich-batch-rollback.xlsx')
    // Clear any pending echo from the prior batch first
    documentBridge.markUserEdit()
    assert.equal(documentBridge.getState().revision, 0)
    throwOnNextBatch = true
    const thrownRes = await documentBridge.execute({
      action: 'setCellValue',
      runId: 'throw-echo-run',
      ref: 'Sales!B1',
      value: 555,
    }) as { success: boolean; error?: string }
    assert.equal(thrownRes.success, false)
    assert.match(thrownRes.error ?? '', /SIMULATED_BATCH_API_ERROR/)
    // Async echo after thrown write is absorbed
    documentBridge.markUserEdit()
    assert.equal(documentBridge.getState().revision, 0)
    const afterThrowWrite = await documentBridge.execute({
      action: 'setCellValue',
      runId: 'throw-echo-run',
      ref: 'Sales!B1',
      value: 321,
    }) as { success: boolean }
    assert.equal(afterThrowWrite.success, true)
    assert.equal(sheet1Data[0][1].v, 321)

    documentBridge.endRun('throw-echo-run')
    documentBridge.clear()
  }
}

async function main(): Promise<void> {
  await verifyVisibleWordOperations()
  await verifyEnhancedWordOperations()
  await verifyExcelAndPdfAdapters()
  await verifyReadOnlyPresentationAdapter()
  await verifyVisibleCodeRangeOperation()
  await verifyDocumentTargetAcrossTabChanges()
  await verifyPlainTextSystemSourceAndRevisionConflicts()
  await verifyOperationAndRequestIdDeduplication()
  await verifyRunGenerationAcrossTabBounceAndLazyLatch()
  await verifyCodeRangeValidationAndBatchRollback()
  await verifyOperationScopedCancellation()
  await verifyRevisionLatchingRebasingAndEchoScoping()
  await verifyExcelHandleReceiptsAndSettleWindowEdits()
  await verifyByteBoundedCachesCloseEvictionAndCrossKindClears()
  await verifyPdfBridgeReplaceParityAndDraftSafety()
  await verifyBatchPrevalidationAndPerFormatRollback()
  await verifyExcelRollbackGenerationEchoAndRichText()
  await verifyStrictRunBindingRejectsUnregisteredRunId()
  await verifyAutoLocateBridgeEvents()
  console.log('PASS visible Word, Excel, PDF, presentation, and code Agent document operations')
}

void main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
