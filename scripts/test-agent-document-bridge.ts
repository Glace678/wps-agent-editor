import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import {
  documentBridge,
  setDocumentBridgeModuleLoadersForTesting,
  type CodeEditorAdapter,
  type PdfDocumentBridgeAdapter,
  type PdfReplaceTextOptions,
} from '../src/lightweight-office/agent/document-bridge'
import {
  classifyExcelWriteValue,
  clearExcelWorkbookIndexCache,
  EXCEL_SLICE_SAFE_BYTES,
  excelWorkbookIndexCache,
  isExcelWorkbookEditingCell,
  parseRangeRef,
  setExcelCellsBatch,
  setExcelCellValue,
} from '../src/lightweight-office/agent/excel-document-ops'
import {
  AGENT_EDIT_META_KEY,
  buildWordStructureIndex,
  wordStructureIndexCache,
} from '../src/lightweight-office/agent/word-document-ops'
import {
  applyProseMirrorLocateDecoration,
  clearProseMirrorLocateDecoration,
} from '../src/lightweight-office/editors/word-locate-highlight'
import { createWordDirtyState } from '../src/lightweight-office/editors/word-dirty-state'
import { estimatePayloadBytes, LiveOperationQueue } from '../src/lightweight-office/agent/live-operation-queue'
import {
  createAgentCommandHandler,
  createExecutionLedger,
  recordLedgerEntry,
  rollbackLedgerFile,
} from '../src/lightweight-office/agent/useAgentBridge'
import {
  createReadonlyDocumentLocator,
  readonlyDocumentLocator,
} from '../src/lightweight-office/agent/readonly-locator'
import { forgetFileGrant, registerFileGrant } from '../src/platform/grants'
import { useFileSessionStore } from '../src/stores/file-session.store'
import { registerDocumentProposalWaiter, useAgentStore } from '../src/stores/agent.store'
import { classifyProposalLocateFeedback } from '../src/components/agent/DocumentProposalCard'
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
  PDF_SLICE_SAFE_BYTES,
  remapPdfLineSpans,
  utf8ByteLength,
  type PdfBodyDraftGuardEntry,
  type PdfCachedExtractEntry,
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

  // (c) Partial batch_edits failure after mutating step advances revision without
  // advancing runRevisions, forcing the agent to re-read before subsequent writes.
  documentBridge.beginRun('partial-batch-run', 'structured-word.docx')
  const revBeforePartial = documentBridge.getState().revision
  const partialBatch = await documentBridge.execute({
    action: 'batchEdits',
    runId: 'partial-batch-run',
    edits: [
      { tool: 'insert_text', args: { text: 'Mutated before miss', position: 'end' } },
      { tool: 'replace_text', args: { search: 'NON_EXISTENT_NEEDLE', replace: 'X' } },
    ],
  }) as { success: boolean; changed: boolean; rolledBack?: boolean; revision: number }
  assert.equal(partialBatch.success, false)
  assert.equal(partialBatch.changed, true)
  assert.notEqual(partialBatch.rolledBack, true)
  assert.equal(partialBatch.revision, revBeforePartial + 1)
  // Subsequent tool call without re-reading must hit Document revision conflict.
  const blockedAfterPartial = await documentBridge.execute({
    action: 'insertText',
    runId: 'partial-batch-run',
    text: 'Should conflict after unrolled-back failure',
    position: 'end',
  }) as { success: boolean; error?: string }
  assert.equal(blockedAfterPartial.success, false)
  assert.match(blockedAfterPartial.error ?? '', /Document revision conflict/)
  // Re-reading the document resyncs runRevisions so a follow-up write can proceed.
  const resyncRead = await documentBridge.execute({
    action: 'readDocument',
    runId: 'partial-batch-run',
  }) as { success: boolean }
  assert.equal(resyncRead.success, true)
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

  // Lazy presentation text provider: must not resolve until readDocument is executed.
  let lazyResolveCount = 0
  documentBridge.setPresentationProvider(() => {
    lazyResolveCount += 1
    return slideSummaryText
  }, 'lazy-deck.pptx')
  assert.equal(documentBridge.getState().kind, 'presentation')
  assert.equal(documentBridge.getState().filePath, 'lazy-deck.pptx')
  assert.equal(documentBridge.getState().presentationText, '')
  assert.equal(lazyResolveCount, 0)

  documentBridge.beginRun('pptx-lazy-run', 'lazy-deck.pptx')
  const lazyMutation = await documentBridge.execute({
    action: 'insertText',
    runId: 'pptx-lazy-run',
    text: 'Must stay read-only',
  }) as { success: boolean; changed?: boolean; error?: string }
  assert.equal(lazyMutation.success, false)
  assert.equal(lazyMutation.error, 'READ_ONLY_PRESENTATION')
  assert.equal(lazyResolveCount, 0)

  const lazyRead = await documentBridge.execute({
    action: 'readDocument',
    runId: 'pptx-lazy-run',
  }) as { success: boolean; content?: string }
  assert.equal(lazyRead.success, true)
  assert.equal(lazyRead.content, slideSummaryText)
  assert.equal(lazyResolveCount, 1)

  // Async provider that resolves after clear() must be discarded as stale.
  let releasePendingRead!: (value: string) => void
  const pendingReadPromise = new Promise<string>((resolve) => {
    releasePendingRead = resolve
  })
  documentBridge.setPresentationProvider(() => pendingReadPromise, 'async-lazy-deck.pptx')
  documentBridge.beginRun('pptx-async-stale', 'async-lazy-deck.pptx')
  const inFlightRead = documentBridge.execute({
    action: 'readDocument',
    runId: 'pptx-async-stale',
  })
  documentBridge.clear()
  releasePendingRead('Late stale outline')
  const staleLazyRead = await inFlightRead as { success: boolean; stale?: boolean; error?: string }
  assert.equal(staleLazyRead.success, false)
  assert.equal(staleLazyRead.stale, true)

  documentBridge.endRun('pptx-lazy-run')
  documentBridge.endRun('pptx-async-stale')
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
      /documentBridge\.setPlainText\(tab\.text,\s*resolveTextEditorBridgePath\(tab\.path,\s*tab\.name\),\s*'system'\)/,
      'restoreTab must pass system source to documentBridge.setPlainText',
    )
    assert.match(
      textEditorSource,
      /bridgeSource:\s*'system'\s*\|\s*'user'\s*=\s*'system'[\s\S]*?documentBridge\.setPlainText\(value,\s*resolveTextEditorBridgePath\(path,\s*name\),\s*bridgeSource\)/,
      'resetDocument must default bridgeSource to system when calling documentBridge.setPlainText',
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

  // Medium-tier default when navigator.deviceMemory is unavailable (max 64 settled operations).
  const defaultCap = AGENT_BRIDGE_SETTLED_CACHE_BUDGETS.medium.maxEntries
  const lruQueue = new LiveOperationQueue()
  let lruExecutions = 0
  for (let i = 0; i < defaultCap; i++) {
    await lruQueue.enqueue({ operationId: `op-lru-${i}` }, () => {
      lruExecutions += 1
      return i
    })
  }
  assert.equal(await lruQueue.enqueue({ operationId: 'op-lru-0' }, () => 999), 0)
  await lruQueue.enqueue({ operationId: `op-lru-${defaultCap}` }, () => {
    lruExecutions += 1
    return defaultCap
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
    /const handleWorkbookRef = useCallback\(\(api: WorkbookInstance \| null\) => \{\s*workbookRef\.current = api\s*if \(!api\) return\s*(?:if \(!isLoadedExcelWorkbookCurrent\(loadedWorkbookRef\.current, filePath, reloadToken\)\) \{\s*workbookRef\.current = null\s*return\s*\}\s*)?documentBridge\.setExcel\(api, filePath\)/,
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
    /(?:if\s*\(\s*!documentBridge\.isAgentMutating\(\)\s*\)\s*\{\s*documentBridge\.markUserEdit\(\)\s*\}|deferredUserEditTrackerRef\.current\?\.recordUserEdit\(\))/,
    'startBodyParagraphEdit must record a user edit when not agent-mutating',
  )
  const updateSelectedMatch = pdfViewerSource.match(/const updateSelectedText = useCallback\([\s\S]*?if\s*\(!client\)\s*return/)
  assert.ok(updateSelectedMatch, 'expected updateSelectedText body-draft branch in PdfViewer.tsx')
  assert.match(
    updateSelectedMatch[0],
    /(?:if\s*\(\s*!documentBridge\.isAgentMutating\(\)\s*\)\s*\{\s*documentBridge\.markUserEdit\(\)\s*\}|deferredUserEditTrackerRef\.current\?\.recordUserEdit\(\))/,
    'updateSelectedText body-draft branch must record a user edit',
  )
  const finishEditMatch = pdfViewerSource.match(/if\s*\(!cancel && movingToToolbar\)\s*\{[\s\S]*?return true\s*\}/)
  assert.ok(finishEditMatch, 'expected finishTextAnnotationEdit toolbar-blur branch in PdfViewer.tsx')
  assert.match(
    finishEditMatch[0],
    /(?:if\s*\(\s*!documentBridge\.isAgentMutating\(\)\s*\)\s*\{\s*documentBridge\.markUserEdit\(\)\s*\}|deferredUserEditTrackerRef\.current\?\.recordUserEdit\(\))/,
    'finishTextAnnotationEdit toolbar-blur branch must record a user edit',
  )
  assert.match(
    pdfViewerSource,
    /onInput=\{\(id\)\s*=>\s*\{[\s\S]*?(?:documentBridge\.markUserEdit\(\)|deferredUserEditTrackerRef\.current\?\.recordUserEdit\(\))[\s\S]*?\}\}/,
    'PdfAnnotationText onInput must record a user edit',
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
    bodyDraftEntries?: Array<[string, PdfBodyDraftGuardEntry]>
    failBodyOnCall?: number
  }) => {
    const upsertCalls: PdfTextAnnotationRecord[] = []
    const deleteCalls: string[] = []
    const bodyCalls: Array<{ pageIndex: number; record: PdfTextAnnotationRecord }> = []
    let undoCalls = 0
    let annotations = [...(config.annotations ?? [])]
    const bodyDraftsRef = {
      current: new Map<string, PdfBodyDraftGuardEntry>([
        ...(config.bodyDraftIds ?? []).map((id): [string, PdfBodyDraftGuardEntry] => [id, {}]),
        ...(config.bodyDraftEntries ?? []),
      ]),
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

  // 3b. Active body draft overlap guard skips underlying paragraphs covered by bodyDraftsRef
  const coveredParagraph = makeParagraph('Total due: $100', { y: 0.1 })
  const untouchedParagraph = makeParagraph('Total due: $200', { y: 0.35 })
  const activeDraftEntry: PdfBodyDraftGuardEntry = {
    pageIndex: 0,
    annotation: makeAnnot('active-body-draft-1', 0, 'User typing...', {
      rect: { x: 0.1, y: 0.1, width: 0.5, height: 0.05 },
    }),
    redactionRect: { x: 0.1, y: 0.1, width: 0.5, height: 0.05 },
    redactionRects: [{ x: 0.1, y: 0.1, width: 0.5, height: 0.05 }],
  }
  const allCoveredHarness = createPdfHarness({
    annotations: [activeDraftEntry.annotation as PdfTextAnnotationRecord],
    bodyDraftEntries: [['active-body-draft-1', activeDraftEntry]],
    layers: [makeLayer(0, [coveredParagraph])],
  })
  const conflictRes = await allCoveredHarness.adapter.replaceText!('Total due', 'Amount due', false)
  assert.equal(conflictRes.success, false)
  assert.equal(conflictRes.changed, false)
  assert.equal(conflictRes.error, 'ACTIVE_DRAFT_CONFLICT')
  assert.equal(allCoveredHarness.bodyCalls.length, 0, 'must not create a FreeText annotation over an active user body draft')
  assert.equal(allCoveredHarness.upsertCalls.length, 0)

  // When another paragraph on the same page is NOT covered by a draft, only the uncovered paragraph is replaced
  const partialCoveredHarness = createPdfHarness({
    annotations: [activeDraftEntry.annotation as PdfTextAnnotationRecord],
    bodyDraftEntries: [['active-body-draft-1', activeDraftEntry]],
    layers: [makeLayer(0, [coveredParagraph, untouchedParagraph])],
  })
  const partialRes = await partialCoveredHarness.adapter.replaceText!('Total due', 'Amount due', true)
  assert.equal(partialRes.success, true)
  assert.equal(partialRes.replaced, 1)
  assert.equal(partialCoveredHarness.bodyCalls.length, 1)
  assert.equal(partialCoveredHarness.bodyCalls[0].record.text, 'Amount due: $200')
  assert.equal(partialCoveredHarness.bodyCalls[0].record.rect.y, 0.35)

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
        if (failOnRollbackWrite && v === 'orig-A1') {
          throw new Error('SIMULATED_ROLLBACK_ERROR')
        }
        while (sheetData.length <= r) sheetData.push([])
        if (v === null) {
          sheetData[r][c] = null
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

    // (d) Chained formula-overwrite guard: step 1 writes formula to A1, step 2 tries to overwrite A1
    // without allowOverwriteFormula -> rejected during virtual-state pre-validation before mutating A1.
    setCalls = 0
    recalcCalls = 0
    const excelChainedFormulaReject = await documentBridge.execute({
      action: 'batchEdits',
      edits: [
        { tool: 'set_cell_value', args: { ref: 'A1', value: '=1+1' } },
        { tool: 'set_cell_value', args: { ref: 'A1', value: 'plain-overwrite' } },
      ],
    }) as { success: boolean; changed?: boolean; rolledBack?: boolean; appliedCount?: number; failedIndex?: number; error?: string }
    assert.equal(excelChainedFormulaReject.success, false)
    assert.equal(excelChainedFormulaReject.changed, false)
    assert.equal(excelChainedFormulaReject.appliedCount, 0)
    assert.equal(excelChainedFormulaReject.failedIndex, 1)
    assert.match(excelChainedFormulaReject.error ?? '', /FORMULA_OVERWRITE_BLOCKED/)
    assert.equal(setCalls, 0, 'pre-validation must reject chained formula overwrite before mutating A1')
    assert.equal(recalcCalls, 0)
    assert.equal(sheetData[0][0].v, 'orig-A1')
    assert.equal(sheetData[0][0].f, undefined)
    assert.equal(documentBridge.getState().revision, 0)

    // (e) Mid-batch runtime throw on step 2 rolls back step 1 cleanly and recalculates formulas.
    setCalls = 0
    recalcCalls = 0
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
    assert.ok(recalcCalls >= 2, 'rollback must trigger formula recalculation')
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
      failReplaceOnCall?: number
    } = {}) => {
      let annotations: PdfTextAnnotationRecord[] = []
      let bodyText = config.bodyText ?? 'Original PDF body text'
      const undoStack: Array<{ annotations: PdfTextAnnotationRecord[]; bodyText: string }> = []
      let undoCalls = 0
      let replaceBodyCalls = 0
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
          replaceBodyCalls += 1
          if (config.failReplaceOnCall !== undefined && replaceBodyCalls === config.failReplaceOnCall) {
            throw new Error('SIMULATED_WORKER_STEP_FAILURE')
          }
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

    // (b) R4 scenario on PDF: step 1 insert_text('STEP1_NOTE'), step 2 runtime worker failure -> rolled back cleanly.
    const pdfR4 = createPdfHarness({ failReplaceOnCall: 1 })
    documentBridge.setPdfAdapter(pdfR4.adapter, 'r4.pdf')
    const pdfR4Res = await documentBridge.execute({
      action: 'batchEdits',
      edits: [
        { tool: 'insert_text', args: { text: 'STEP1_NOTE', position: 'end' } },
        { tool: 'replace_text', args: { search: 'Original PDF body text', replace: 'X' } },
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
    const pdfBody = createPdfHarness({ bodyText: 'Contract Alpha clause', failReplaceOnCall: 2 })
    documentBridge.setPdfAdapter(pdfBody.adapter, 'body.pdf')
    const pdfBodyRes = await documentBridge.execute({
      action: 'batchEdits',
      edits: [
        { tool: 'replace_text', args: { search: 'Alpha', replace: 'Beta' } },
        { tool: 'replace_text', args: { search: 'clause', replace: 'section' } },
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
    const pdfDegraded = createPdfHarness({ failUndo: true, failReplaceOnCall: 1 })
    documentBridge.setPdfAdapter(pdfDegraded.adapter, 'degraded.pdf')
    const pdfDegradedRes = await documentBridge.execute({
      action: 'batchEdits',
      edits: [
        { tool: 'insert_text', args: { text: 'STUCK_PDF_NOTE', position: 'end' } },
        { tool: 'replace_text', args: { search: 'Original PDF body text', replace: 'X' } },
      ],
    }) as { success: boolean; changed?: boolean; rolledBack?: boolean; appliedCount?: number }
    assert.equal(pdfDegradedRes.success, false)
    assert.equal(pdfDegradedRes.changed, true)
    assert.equal(pdfDegradedRes.rolledBack, false)
    assert.equal(pdfDegradedRes.appliedCount, 1)
    assert.equal(documentBridge.getState().revision, 1)

    // (e) Batch lifecycle calls beginBatch/endBatch around steps and rollback, and empty-stack undo reports rolledBack: false & changed: true.
    const lifecycleEvents: string[] = []
    let remainingUndoable = 0
    const lifecycleFace: SystemFontFace = {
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
    const emptyUndoClient = {
      async extractText() { return '' },
      async loadTextLayer() { return { pageIndex: 0, lines: [], paragraphs: [], images: [] } },
      invalidateTextLayer() {},
      async beginBatch() {
        lifecycleEvents.push('beginBatch')
        return { active: true }
      },
      async endBatch() {
        lifecycleEvents.push('endBatch')
        return { annotations: [], canUndo: false, canRedo: false, dirty: true }
      },
      async undo() {
        lifecycleEvents.push('undo')
        if (remainingUndoable <= 0) {
          const err = new Error('There are no edits to undo') as Error & { code: string }
          err.code = 'nothing-to-undo'
          throw err
        }
        remainingUndoable -= 1
        return { annotations: [], canUndo: remainingUndoable > 0, canRedo: true, dirty: true }
      },
    } as unknown as MuPdfWorkerClient
    let lifecycleUpsertCount = 0
    const lifecycleAdapter = createPdfBridgeAdapter(() => ({
      filePath: 'empty-undo.pdf',
      pages: [{ index: 0, width: 612, height: 792 }],
      canAnnotate: true,
      clientRef: { current: emptyUndoClient },
      pagesRef: { current: [{ index: 0, width: 612, height: 792 }] },
      currentPageRef: { current: 1 },
      annotationsRef: { current: [] },
      editEpochRef: { current: 1 },
      queuedEditsRef: { current: 0 },
      mutationQueueRef: { current: Promise.resolve() },
      bodyEditedPagesRef: { current: new Set() },
      forcedRerenderRef: { current: new Set() },
      textLayersRef: { current: new Map() },
      setTextLayerVersion: () => {},
      setRenderDispatchTick: () => {},
      applyMutationResult: () => {},
      eligibleFontFaces: [lifecycleFace],
      selectFontFace: () => lifecycleFace,
      upsertText: async () => {
        lifecycleUpsertCount += 1
        if (lifecycleUpsertCount === 2) {
          throw new Error('SIMULATED_SECOND_STEP_FAILURE')
        }
        lifecycleEvents.push('upsertText')
        return { annotations: [], canUndo: false, canRedo: false, dirty: true }
      },
      withWorkerTextFonts: async (_o, _r, apply) => apply(undefined, undefined),
    }))
    documentBridge.setPdfAdapter(lifecycleAdapter, 'empty-undo.pdf')
    const emptyUndoRes = await documentBridge.execute({
      action: 'batchEdits',
      edits: [
        { tool: 'insert_text', args: { text: 'NOTE_A', position: 'end' } },
        { tool: 'insert_text', args: { text: 'NOTE_B', position: 'end' } },
      ],
    }) as { success: boolean; changed?: boolean; rolledBack?: boolean; appliedCount?: number }
    assert.equal(emptyUndoRes.success, false)
    assert.equal(emptyUndoRes.rolledBack, false)
    assert.equal(emptyUndoRes.changed, true)
    assert.equal(emptyUndoRes.appliedCount, 1)
    assert.deepEqual(lifecycleEvents, ['beginBatch', 'upsertText', 'undo', 'endBatch'])
    assert.equal(await lifecycleAdapter.undoSteps!(1), false, 'undoSteps must return false when worker rejects with nothing-to-undo')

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

    let blockV2Step2Once = true
    const handleV2 = {
      ...makeHandle(v2Writes),
      isEditingCell: () => {
        if (blockV2Step2Once) {
          blockV2Step2Once = false
          return true
        }
        return false
      },
    }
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
        { tool: 'set_cell_value', args: { ref: 'B1', value: 'blocked-by-inline-edit' } },
      ],
    }) as { success: boolean; changed?: boolean; rolledBack?: boolean; appliedCount?: number; error?: string }

    assert.equal(res.success, false)
    assert.equal(res.changed, false)
    assert.equal(res.rolledBack, true, 'handle refresh on same file must still roll back via new handle')
    assert.equal(res.appliedCount, 0)
    assert.match(res.error ?? '', /EXCEL_CELL_EDIT_IN_PROGRESS/)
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
        if (v === 'trigger-midbatch-fail') {
          throw new Error('simulated mid-batch write failure')
        }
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
        { tool: 'set_cell_value', args: { ref: 'B1', value: 'trigger-midbatch-fail' } },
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
        { tool: 'set_cell_value', args: { ref: 'B1', value: 'post-switch' } },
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
      isEditingCell: () => {
        if (batchCallsLog.length === 2 && !blockedStep3Once) {
          blockedStep3Once = true
          return true
        }
        return false
      },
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
    let blockedStep3Once = false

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
        // Step 3 fails mid-batch via isEditingCell to exercise batched rich-text rollback
        { tool: 'set_cell_value', args: { ref: 'Sales!C1', value: 'blocked-by-inline-edit' } },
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
      ['setCellValue', 'clearCell', 'clearCell', 'setCellValue', 'calculateFormula', 'calculateFormula'],
      'rollback batch must contain reverse-order restores (with clearCell before rich-text cell restore) followed by per-sheet calculateFormula calls',
    )
    // Verify reverse order targets: Sales!B1 (0,1), Summary!A1 (0,0), Sales!A1 clear+set (0,0)
    assert.deepEqual(rollbackBatch[0].args.slice(0, 2), [0, 1])
    assert.deepEqual(rollbackBatch[1].args, [0, 0, { id: 's2' }])
    assert.deepEqual(rollbackBatch[2].args, [0, 0, { id: 's1' }])
    assert.deepEqual(rollbackBatch[3].args.slice(0, 2), [0, 0])
    assert.deepEqual(rollbackBatch[4].args, ['s1'])
    assert.deepEqual(rollbackBatch[5].args, ['s2'])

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

async function verifyWordBatchHistoryIsolationAndFormatRollback(): Promise<void> {
  const makeWordDoc = (paragraphs: Array<Array<{ text: string; marks?: Array<{ type: string }> }>>) => {
    const blocks = paragraphs.map((runs) => {
      const textNodes = runs.map((run) => ({
        isText: true,
        text: run.text,
        marks: run.marks ?? [],
        nodeSize: run.text.length,
      }))
      const innerSize = textNodes.reduce((acc, node) => acc + node.nodeSize, 0)
      return {
        type: { name: 'paragraph' },
        attrs: {},
        isTextblock: true,
        nodeSize: innerSize + 2,
        childCount: textNodes.length,
        forEach(fn: (child: any, offset: number, idx: number) => void) {
          let offset = 0
          for (let i = 0; i < textNodes.length; i++) {
            fn(textNodes[i], offset, i)
            offset += textNodes[i].nodeSize
          }
        },
      }
    })
    const contentSize = blocks.reduce((acc, b) => acc + b.nodeSize, 0)
    return {
      childCount: blocks.length,
      content: { size: contentSize },
      textContent: paragraphs.map((runs) => runs.map((r) => r.text).join('')).join('\n'),
      forEach(fn: (child: any, offset: number, idx: number) => void) {
        let offset = 0
        for (let i = 0; i < blocks.length; i++) {
          fn(blocks[i], offset, i)
          offset += blocks[i].nodeSize
        }
      },
    }
  }

  // 1. bug2_word_over_undo: 500ms ProseMirror merge window with a prior user edit.
  // Batch step 1 & step 2 merge into one undo group after closeHistory$, and step 3 fails.
  // Rollback must restore "user-edited: alpha beta" and never revert to "original-before-user-edit".
  {
    let currentTime = 1_000
    const MERGE_WINDOW_MS = 500
    let text = 'original-before-user-edit'
    let selection = { from: 1, to: 1 }
    const undoGroups: string[] = []
    let prevGroupTime = 0
    let undoCalls = 0
    const dispatchedMetas: Array<Record<string, unknown>> = []

    const pushHistoryEdit = (beforeText: string, addToHistory = true) => {
      if (!addToHistory) return
      const shouldCreateNewGroup = prevGroupTime === 0 || currentTime - prevGroupTime > MERGE_WINDOW_MS
      if (shouldCreateNewGroup) {
        undoGroups.push(beforeText)
      }
      prevGroupTime = currentTime
    }

    // Simulate a manual user edit just before the AI batch starts.
    pushHistoryEdit(text, true)
    text = 'user-edited: alpha beta'
    assert.equal(undoGroups.length, 1)

    const historyPlugin = {
      key: 'history$',
      getState: () => ({
        done: { eventCount: undoGroups.length },
      }),
    }

    const editor = {
      state: {
        get doc() { return makeWordDoc([[{ text }]]) },
        get selection() { return selection },
        plugins: [historyPlugin],
        get ['history$']() {
          return { done: { eventCount: undoGroups.length } }
        },
        get tr() {
          const meta: Record<string, unknown> = {}
          return {
            _meta: meta,
            setMeta(key: string, value: unknown) {
              meta[key] = value
              return this
            },
            insertText() { return this },
            delete() { return this },
          }
        },
      },
      view: {
        dispatch(tr: { _meta?: Record<string, unknown> }) {
          const meta = tr?._meta ?? {}
          dispatchedMetas.push({ ...meta })
          if (meta['closeHistory$'] === true) {
            prevGroupTime = 0
          }
        },
      },
      commands: {
        insertContentAt(_pos: number, html: string) {
          const before = text
          const plain = html.replace(/<[^>]+>/g, '')
          pushHistoryEdit(before, true)
          text = `${text} ${plain}`
        },
        setTextSelection(sel: { from: number; to: number }) {
          selection = { ...sel }
        },
        undo() {
          undoCalls += 1
          if (undoGroups.length === 0) return false
          text = undoGroups.pop()!
          prevGroupTime = 0
          return true
        },
      },
    }

    documentBridge.setWord({ activeEditor: editor } as never, 'bug2-over-undo.docx')

    // Within 500ms of the user edit, run 2 non-invertible edits + 1 failing edit.
    currentTime += 50
    const batchRes = await documentBridge.execute({
      action: 'batchEdits',
      edits: [
        { tool: 'insert_text', args: { text: 'ai-step-1', position: 'end' } },
        { tool: 'insert_text', args: { text: 'ai-step-2', position: 'end' } },
        { tool: 'replace_text', args: { search: 'NON_EXISTENT_NEEDLE', replace: 'X' } },
      ],
    }) as { success: boolean; changed?: boolean; rolledBack?: boolean; appliedCount?: number; failedIndex?: number }

    assert.equal(batchRes.success, false)
    assert.equal(batchRes.changed, false)
    assert.equal(batchRes.rolledBack, true)
    assert.equal(batchRes.appliedCount, 0)
    assert.equal(batchRes.failedIndex, 2)
    assert.ok(
      dispatchedMetas.some((m) => m['closeHistory$'] === true && m[AGENT_EDIT_META_KEY] === true),
      'beginWordBatchTracking must dispatch closeHistory$ with AGENT_EDIT_META_KEY',
    )
    assert.equal(undoCalls, 1, 'must undo only the single merged AI undo group')
    assert.equal(text, 'user-edited: alpha beta', 'must never revert prior user edit')
    assert.equal(undoGroups.length, 1, 'user edit must remain on the undo stack')

    // Pressing Ctrl+Z after rollback cleanly undoes the user edit.
    assert.equal(editor.commands.undo(), true)
    assert.equal(text, 'original-before-user-edit')
    documentBridge.clear()
  }

  // 2a. Clean undo-stack restoration when commands.undo + history$ are present:
  // rollbackWordBatch pops the failed AI undo groups via commands.undo() without leaving phantom entries.
  {
    let text = 'user-edited: alpha beta'
    let undoCalls = 0
    const userUndoStack: Array<{ prevText: string }> = [{ prevText: 'original-before-user-edit' }]
    const dispatchedTransactions: Array<{ meta: Record<string, unknown>; stepCount: number }> = []
    const dirtyState = createWordDirtyState()

    const makeEditor = (withUndo: boolean) => ({
      state: {
        get doc() { return makeWordDoc([[{ text }]]) },
        selection: { from: 2, to: 5 },
        ...(withUndo ? {
          plugins: [{
            key: 'history$',
            getState: () => ({ done: { eventCount: userUndoStack.length } }),
          }],
        } : {}),
        get tr() {
          const meta: Record<string, unknown> = {}
          const steps: any[] = []
          const docs: any[] = []
          const pendingOps: Array<() => void> = []
          return {
            _meta: meta,
            steps,
            docs,
            setMeta(key: string, value: unknown) {
              meta[key] = value
              return this
            },
            insertText(replacement: string, from: number, to: number) {
              const prev = text
              docs.push(makeWordDoc([[{ text: prev }]]))
              steps.push({ invert: () => ({ restore: prev }) })
              pendingOps.push(() => {
                const start = Math.max(0, from - 1)
                const end = Math.max(start, to - 1)
                text = text.slice(0, start) + replacement + text.slice(end)
              })
              return this
            },
            step(invStep: { restore: string }) {
              steps.push(invStep)
              pendingOps.push(() => {
                text = invStep.restore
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
        dispatch(tr: { _meta?: Record<string, unknown>; steps?: unknown[]; _commit?: () => void }) {
          const meta = { ...(tr._meta ?? {}) }
          const stepCount = tr.steps?.length ?? 0
          dispatchedTransactions.push({ meta, stepCount })
          const prevText = text
          tr._commit?.()
          if (stepCount > 0) {
            const outcome = dirtyState.recordTransaction(
              {
                docChanged: true,
                isAgent: Boolean(meta[AGENT_EDIT_META_KEY]),
                addToHistory: meta['addToHistory'],
              },
              { isReady: true, isArmed: true },
            )
            assert.equal(outcome.batch?.hasUserDocChange, false)
            if (meta['addToHistory'] !== false) {
              userUndoStack.push({ prevText })
            }
          }
        },
      },
      commands: {
        setTextSelection() {},
        ...(withUndo ? {
          undo() {
            undoCalls += 1
            const top = userUndoStack.pop()
            if (!top) return false
            text = top.prevText
            return true
          },
        } : {}),
      },
    })

    documentBridge.setWord({ activeEditor: makeEditor(true) } as never, 'undo-clean-stack.docx')
    const stackDepthBeforeRollback = userUndoStack.length

    const res = await documentBridge.execute({
      action: 'batchEdits',
      edits: [
        { tool: 'replace_text', args: { search: 'alpha', replace: 'ALPHA' } },
        { tool: 'replace_text', args: { search: 'beta', replace: 'BETA' } },
        { tool: 'replace_text', args: { search: 'MISSING_NEEDLE', replace: 'X' } },
      ],
    }) as { success: boolean; changed?: boolean; rolledBack?: boolean; appliedCount?: number }

    assert.equal(res.success, false)
    assert.equal(res.changed, false)
    assert.equal(res.rolledBack, true)
    assert.equal(res.appliedCount, 0)
    assert.equal(undoCalls, 2, 'must pop the 2 AI undo groups cleanly via commands.undo()')
    assert.equal(text, 'user-edited: alpha beta')
    assert.equal(
      userUndoStack.length,
      stackDepthBeforeRollback,
      'history$.done must return to pre-batch depth without phantom AI entries',
    )
    assert.equal(userUndoStack[0]?.prevText, 'original-before-user-edit')
    documentBridge.clear()

    // 2b. Inverse-step fallback when commands.undo / history$ are unavailable.
    text = 'user-edited: alpha beta'
    undoCalls = 0
    dispatchedTransactions.length = 0
    documentBridge.setWord({ activeEditor: makeEditor(false) } as never, 'inverse-fallback.docx')
    const fallbackRes = await documentBridge.execute({
      action: 'batchEdits',
      edits: [
        { tool: 'replace_text', args: { search: 'alpha', replace: 'ALPHA' } },
        { tool: 'replace_text', args: { search: 'beta', replace: 'BETA' } },
        { tool: 'replace_text', args: { search: 'MISSING_NEEDLE', replace: 'X' } },
      ],
    }) as { success: boolean; changed?: boolean; rolledBack?: boolean; appliedCount?: number }
    assert.equal(fallbackRes.success, false)
    assert.equal(fallbackRes.rolledBack, true)
    assert.equal(undoCalls, 0)
    assert.equal(text, 'user-edited: alpha beta')
    const rollbackTx = dispatchedTransactions[dispatchedTransactions.length - 1]
    assert.ok(rollbackTx && rollbackTx.stepCount === 2, 'fallback rollback should replay both inverse steps')
    assert.equal(rollbackTx.meta['addToHistory'], false)
    assert.equal(rollbackTx.meta[AGENT_EDIT_META_KEY], true)
    documentBridge.clear()
  }

  // 2c. DEPTH_OVERFLOW (120 -> 100): ProseMirror trims history$.done when depth crosses 120.
  {
    let text = 'seed'
    const undoStack: string[] = Array.from({ length: 119 }, (_, i) => `u-${i}`)
    let undoCalls = 0
    const editor = {
      state: {
        get doc() { return makeWordDoc([[{ text }]]) },
        selection: { from: 1, to: 1 },
        get ['history$']() {
          return { done: { eventCount: undoStack.length } }
        },
        get tr() {
          return { setMeta() { return this } }
        },
      },
      view: { dispatch() {} },
      commands: {
        insertContentAt(_pos: number, html: string) {
          const plain = html.replace(/<[^>]+>/g, '')
          undoStack.push(text)
          if (undoStack.length >= 120) {
            undoStack.splice(0, undoStack.length - 100)
          }
          text = `${text} ${plain}`
        },
        setTextSelection() {},
        undo() {
          undoCalls += 1
          const prev = undoStack.pop()
          if (prev === undefined) return false
          text = prev
          return true
        },
      },
    }
    documentBridge.setWord({ activeEditor: editor } as never, 'depth-overflow.docx')
    const overflowRes = await documentBridge.execute({
      action: 'batchEdits',
      edits: [
        { tool: 'insert_text', args: { text: 'step1', position: 'end' } },
        { tool: 'insert_text', args: { text: 'step2', position: 'end' } },
        { tool: 'replace_text', args: { search: 'MISSING_NEEDLE', replace: 'X' } },
      ],
    }) as { success: boolean; rolledBack?: boolean }
    assert.equal(overflowRes.success, false)
    assert.equal(overflowRes.rolledBack, true)
    assert.equal(undoCalls, 2, 'incremental createdUndoGroups must undo both AI steps despite 120->100 overflow drop')
    assert.equal(text, 'seed')
    documentBridge.clear()
  }

  // 3. bug4_format_partial_no_rollback: direct-command formatText where setBold succeeds and setItalic fails.
  {
    let isBold = false
    const undoStack: boolean[] = []
    let undoCalls = 0

    const editor = {
      state: {
        get doc() {
          return makeWordDoc([[{ text: 'Target text', marks: isBold ? [{ type: 'bold' }] : [] }]])
        },
        selection: { from: 1, to: 12 },
        get tr() {
          return {
            setMeta() { return this },
          }
        },
      },
      view: {
        dispatch() {},
      },
      commands: {
        setTextSelection() { return true },
        setBold() {
          undoStack.push(isBold)
          isBold = true
          return true
        },
        setItalic() {
          return false
        },
        undo() {
          undoCalls += 1
          if (undoStack.length === 0) return false
          isBold = undoStack.pop()!
          return true
        },
      },
    }

    documentBridge.setWord({ activeEditor: editor } as never, 'bug4-format-partial.docx')

    // Standalone formatText atomically rolls back setBold when undo() is available and setItalic fails.
    const directRes = await documentBridge.execute({
      action: 'formatText',
      blockIndex: 1,
      bold: true,
      italic: true,
    }) as { success: boolean; changed?: boolean; rolledBack?: boolean; appliedSteps?: number; error?: string }
    assert.equal(directRes.success, false)
    assert.equal(directRes.changed, false)
    assert.equal(directRes.rolledBack, true)
    assert.match(directRes.error ?? '', /setItalic/)
    assert.equal(isBold, false)
    assert.equal(undoCalls, 1)

    // Reset and verify executeBatchEdits rolls back setBold with rolledBack: true.
    isBold = false
    undoStack.length = 0
    undoCalls = 0

    const batchRes = await documentBridge.execute({
      action: 'batchEdits',
      edits: [
        { tool: 'format_text', args: { blockIndex: 1, bold: true, italic: true } },
      ],
    }) as { success: boolean; changed?: boolean; rolledBack?: boolean; appliedCount?: number }
    assert.equal(batchRes.success, false)
    assert.equal(batchRes.changed, false)
    assert.equal(batchRes.rolledBack, true)
    assert.equal(batchRes.appliedCount, 0)
    assert.equal(undoCalls, 1)
    assert.equal(isBold, false, 'partial setBold mutation must be rolled back')
    documentBridge.clear()
  }

  // 4. Mixed-format unset mark via toggleBold when only part of the range is bold.
  {
    let runs: Array<{ text: string; marks: Array<{ type: string }> }> = [
      { text: 'Bold ', marks: [{ type: 'bold' }] },
      { text: 'plain', marks: [] },
    ]
    let toggleBoldCalls = 0

    const editor = {
      state: {
        get doc() { return makeWordDoc([runs]) },
        selection: { from: 1, to: 11 },
      },
      commands: {
        setTextSelection() { return true },
        toggleBold() {
          toggleBoldCalls += 1
          const anyBold = runs.some((r) => r.marks.some((m) => m.type === 'bold'))
          runs = runs.map((r) => ({
            ...r,
            marks: anyBold ? r.marks.filter((m) => m.type !== 'bold') : [...r.marks, { type: 'bold' }],
          }))
          return true
        },
      },
    }

    documentBridge.setWord({ activeEditor: editor } as never, 'mixed-format-toggle.docx')

    // Unsetting bold on mixed-format range must invoke toggleBold and clear bold from all runs.
    const unsetMixed = await documentBridge.execute({
      action: 'formatText',
      blockIndex: 1,
      bold: false,
    }) as { success: boolean; applied?: string[] }
    assert.equal(unsetMixed.success, true)
    assert.deepEqual(unsetMixed.applied, ['unset:bold'])
    assert.equal(toggleBoldCalls, 1)
    assert.equal(runs.some((r) => r.marks.some((m) => m.type === 'bold')), false)

    // Unsetting bold when NO runs are bold skips toggleBold cleanly.
    const unsetAlreadyClear = await documentBridge.execute({
      action: 'formatText',
      blockIndex: 1,
      bold: false,
    }) as { success: boolean; applied?: string[] }
    assert.equal(unsetAlreadyClear.success, true)
    assert.deepEqual(unsetAlreadyClear.applied, ['unset:bold'])
    assert.equal(toggleBoldCalls, 1)

    documentBridge.clear()
  }
}

async function verifyBatchEditsStaleTabAndCancellationGuards(): Promise<void> {
  // 1. Cross-tab switch during async PDF batchEdits (bug1_cross_tab_batch_corruption):
  // switching from PDF tab A to plain-text tab B while step 1 is suspended must
  // stop before step 2, leave tab B untouched, skip undo on the unmounted PDF
  // adapter, and return STALE_DOCUMENT_TARGET.
  {
    let releaseStep1!: () => void
    const step1Gate = new Promise<void>((resolve) => {
      releaseStep1 = resolve
    })
    const pdfCalls: Array<{ search: string; replace: string }> = []
    let pdfUndoCalls = 0
    const pdfAdapter: PdfDocumentBridgeAdapter = {
      async readDocument() {
        return 'PDF tab A content'
      },
      async replaceText(search, replace) {
        pdfCalls.push({ search, replace })
        if (pdfCalls.length === 1) {
          await step1Gate
        }
        return { success: true, changed: true, replaced: 1, appliedSteps: 1, mutatedBodyPages: [0] }
      },
      async undoSteps() {
        pdfUndoCalls += 1
        return true
      },
    }

    documentBridge.setPdfAdapter(pdfAdapter, 'tab-a.pdf')
    documentBridge.beginRun('cross-tab-batch-run', 'tab-a.pdf')

    const plainTextNotifications: string[] = []
    const docEvents: DocumentEvent[] = []
    const unsubPlain = documentBridge.subscribePlainText((text) => plainTextNotifications.push(text))
    const unsubEvents = documentBridge.subscribeDocumentEvents((event) => docEvents.push(event))

    try {
      const pendingBatch = documentBridge.execute({
        action: 'batchEdits',
        runId: 'cross-tab-batch-run',
        operationId: 'batch-cross-tab-1',
        edits: [
          { tool: 'replace_text', args: { search: 'A1', replace: 'A1_UPDATED' } },
          { tool: 'replace_text', args: { search: 'content', replace: 'CORRUPTED_BY_TABA content' } },
        ],
      })

      // Wait until step 1 is in flight on tab A, then switch to tab B.
      await Promise.resolve()
      await Promise.resolve()
      assert.equal(pdfCalls.length, 1, 'step 1 should be in flight on PDF tab A')

      documentBridge.setPlainText('important content in tab B', 'tab-b.txt', 'system')
      const notificationsAfterSwitch = plainTextNotifications.length
      const eventsAfterSwitch = docEvents.length

      releaseStep1()
      const res = await pendingBatch as {
        success: boolean
        stale?: boolean
        operationId?: string
        error?: string
      }

      assert.deepEqual(res, {
        success: false,
        stale: true,
        operationId: 'batch-cross-tab-1',
        error: 'STALE_DOCUMENT_TARGET',
      })
      assert.equal(pdfCalls.length, 1, 'step 2 must never execute after switching tabs')
      assert.equal(pdfUndoCalls, 0, 'unmounted PDF adapter must not receive undoSteps after tab switch')
      assert.equal(documentBridge.getState().filePath, 'tab-b.txt')
      assert.equal(documentBridge.getState().plainText, 'important content in tab B')
      assert.equal(documentBridge.getState().revision, 0)
      assert.equal(plainTextNotifications.length, notificationsAfterSwitch, 'tab B must not receive extra plain-text notifications')
      assert.equal(docEvents.length, eventsAfterSwitch, 'tab B must not receive document events from stale tab A batch')
    } finally {
      unsubPlain()
      unsubEvents()
      documentBridge.endRun('cross-tab-batch-run')
      documentBridge.clear()
    }
  }

  // 2. Mid-batch cancelRun(runId) stops remaining steps and rolls back step 1
  // without incrementing revision or writing runRevisions.
  {
    let releaseStep1!: () => void
    const step1Gate = new Promise<void>((resolve) => {
      releaseStep1 = resolve
    })
    let pdfContent = 'Alpha Beta'
    const pdfCalls: Array<{ search: string; replace: string }> = []
    const undoLog: Array<{ count: number; pages?: number[] }> = []
    const pdfAdapter: PdfDocumentBridgeAdapter = {
      async readDocument() {
        return pdfContent
      },
      async replaceText(search, replace) {
        pdfCalls.push({ search, replace })
        if (pdfCalls.length === 1) {
          await step1Gate
        }
        pdfContent = pdfContent.replace(search, replace)
        return { success: true, changed: true, replaced: 1, appliedSteps: 1, mutatedBodyPages: [0] }
      },
      async undoSteps(count, mutatedBodyPages) {
        undoLog.push({ count, pages: mutatedBodyPages })
        pdfContent = 'Alpha Beta'
        return true
      },
    }

    documentBridge.setPdfAdapter(pdfAdapter, 'cancel-run.pdf')
    documentBridge.beginRun('cancel-batch-run', 'cancel-run.pdf')

    try {
      const pendingBatch = documentBridge.execute({
        action: 'batchEdits',
        runId: 'cancel-batch-run',
        operationId: 'cancel-batch-run-op',
        edits: [
          { tool: 'replace_text', args: { search: 'Alpha', replace: 'Alpha1' } },
          { tool: 'replace_text', args: { search: 'Beta', replace: 'Beta2' } },
        ],
      })

      await Promise.resolve()
      await Promise.resolve()
      assert.equal(pdfCalls.length, 1)

      documentBridge.cancelRun('cancel-batch-run')
      releaseStep1()

      const res = await pendingBatch as {
        success: boolean
        cancelled?: boolean
        rolledBack?: boolean
        changed?: boolean
        appliedCount?: number
        error?: string
        revision?: number
      }
      assert.equal(res.success, false)
      assert.equal(res.cancelled, true)
      assert.equal(res.rolledBack, true)
      assert.equal(res.changed, false)
      assert.equal(res.appliedCount, 0)
      assert.equal(res.error, 'AGENT_RUN_CANCELLED')
      assert.equal(res.revision, 0)
      assert.equal(pdfCalls.length, 1, 'step 2 must not execute after cancelRun')
      assert.deepEqual(undoLog, [{ count: 1, pages: [0] }])
      assert.equal(pdfContent, 'Alpha Beta')
      assert.equal(documentBridge.getState().revision, 0)

      await assert.rejects(
        documentBridge.execute({
          action: 'replaceText',
          runId: 'cancel-batch-run',
          operationId: 'cancel-batch-run-followup',
          search: 'Alpha',
          replace: 'ShouldNotRun',
        }),
        /AGENT_RUN_CANCELLED/,
      )
    } finally {
      documentBridge.endRun('cancel-batch-run')
      documentBridge.clear()
    }
  }

  // 3. Mid-batch cancelOperation(operationId) stops remaining steps, rolls back
  // step 1, clears the cancelledOperations marker, and keeps the run healthy.
  {
    let releaseStep1!: () => void
    const step1Gate = new Promise<void>((resolve) => {
      releaseStep1 = resolve
    })
    let pdfContent = 'Gamma Delta'
    const pdfCalls: Array<{ search: string; replace: string }> = []
    const undoLog: Array<{ count: number; pages?: number[] }> = []
    const pdfAdapter: PdfDocumentBridgeAdapter = {
      async readDocument() {
        return pdfContent
      },
      async replaceText(search, replace) {
        pdfCalls.push({ search, replace })
        if (pdfCalls.length === 1) {
          await step1Gate
        }
        pdfContent = pdfContent.replace(search, replace)
        return { success: true, changed: true, replaced: 1, appliedSteps: 1, mutatedBodyPages: [0] }
      },
      async undoSteps(count, mutatedBodyPages) {
        undoLog.push({ count, pages: mutatedBodyPages })
        pdfContent = 'Gamma Delta'
        return true
      },
    }

    documentBridge.setPdfAdapter(pdfAdapter, 'cancel-op.pdf')
    documentBridge.beginRun('cancel-op-run', 'cancel-op.pdf')

    try {
      const pendingBatch = documentBridge.execute({
        action: 'batchEdits',
        runId: 'cancel-op-run',
        operationId: 'cancel-batch-op-1',
        edits: [
          { tool: 'replace_text', args: { search: 'Gamma', replace: 'Gamma1' } },
          { tool: 'replace_text', args: { search: 'Delta', replace: 'Delta2' } },
        ],
      })

      await Promise.resolve()
      await Promise.resolve()
      assert.equal(pdfCalls.length, 1)

      documentBridge.cancelOperation('cancel-batch-op-1')
      releaseStep1()

      const res = await pendingBatch as {
        success: boolean
        cancelled?: boolean
        rolledBack?: boolean
        changed?: boolean
        appliedCount?: number
        error?: string
        revision?: number
      }
      assert.equal(res.success, false)
      assert.equal(res.cancelled, true)
      assert.equal(res.rolledBack, true)
      assert.equal(res.changed, false)
      assert.equal(res.appliedCount, 0)
      assert.equal(res.error, 'AGENT_OPERATION_CANCELLED')
      assert.equal(res.revision, 0)
      assert.equal(pdfCalls.length, 1, 'step 2 must not execute after cancelOperation')
      assert.deepEqual(undoLog, [{ count: 1, pages: [0] }])
      assert.equal(pdfContent, 'Gamma Delta')
      assert.equal(documentBridge.getState().revision, 0)

      // Subsequent operation under the same runId must succeed cleanly.
      const followUp = await documentBridge.execute({
        action: 'replaceText',
        runId: 'cancel-op-run',
        operationId: 'cancel-batch-op-recovery',
        search: 'Gamma',
        replace: 'GammaRecovered',
      }) as { success: boolean; revision?: number }
      assert.equal(followUp.success, true)
      assert.equal(followUp.revision, 1)
      assert.equal(pdfContent, 'GammaRecovered Delta')
    } finally {
      documentBridge.endRun('cancel-op-run')
      documentBridge.clear()
    }

    // Direct LiveOperationQueue check: clearOperation removes the marker.
    const queue = new LiveOperationQueue()
    queue.cancelOperation('op-clear-check')
    assert.equal(queue.isOperationCancelled('op-clear-check'), true)
    queue.clearOperation('op-clear-check')
    assert.equal(queue.isOperationCancelled('op-clear-check'), false)
  }

  // 4. Exception / failure rollback protection across tab switch:
  // (a) Async PDF batch step 1 throws after switching to plain-text tab B.
  {
    let rejectStep1!: (err: Error) => void
    const step1Gate = new Promise<never>((_resolve, reject) => {
      rejectStep1 = reject
    })
    let undoCalls = 0
    const pdfAdapter: PdfDocumentBridgeAdapter = {
      async readDocument() {
        return 'PDF error tab'
      },
      async replaceText() {
        return await step1Gate
      },
      async undoSteps() {
        undoCalls += 1
        return true
      },
    }
    documentBridge.setPdfAdapter(pdfAdapter, 'fail-switch.pdf')
    documentBridge.beginRun('fail-switch-run', 'fail-switch.pdf')
    try {
      const pending = documentBridge.execute({
        action: 'batchEdits',
        runId: 'fail-switch-run',
        operationId: 'fail-switch-op',
        edits: [
          { tool: 'replace_text', args: { search: 'A', replace: 'B' } },
          { tool: 'replace_text', args: { search: 'C', replace: 'D' } },
        ],
      })
      await Promise.resolve()
      await Promise.resolve()
      documentBridge.setPlainText('Tab B pristine text', 'tab-b-after-throw.txt', 'system')
      rejectStep1(new Error('PDF_WORKER_CRASH'))

      const res = await pending as { success: boolean; stale?: boolean; error?: string }
      assert.equal(res.success, false)
      assert.equal(res.stale, true)
      assert.equal(res.error, 'STALE_DOCUMENT_TARGET')
      assert.equal(undoCalls, 0)
      assert.equal(documentBridge.getState().filePath, 'tab-b-after-throw.txt')
      assert.equal(documentBridge.getState().plainText, 'Tab B pristine text')
      assert.equal(documentBridge.getState().revision, 0)
    } finally {
      documentBridge.endRun('fail-switch-run')
      documentBridge.clear()
    }
  }

  // (b) Text/codeEditor batch step 1 switches tabs to plain-text tab B and throws:
  // restoreSnapshot must NOT overwrite tab B's state.plainText, and finally must
  // NOT clobber notification state for tab B.
  {
    let codeValue = 'original tab A code'
    const codeAdapter: CodeEditorAdapter = {
      getValue: () => codeValue,
      getPosition: () => ({ lineNumber: 1, column: 1 }),
      getLineCount: () => 1,
      getLineMaxColumn: () => codeValue.length + 1,
      executeEdits: (_source, nextEdits) => {
        codeValue = nextEdits[0]?.text ?? codeValue
        // Simulate tab switch occurring mid-step before step throws.
        documentBridge.setPlainText('Tab B safe text', 'tab-b-code-guard.txt', 'system')
        throw new Error('SIMULATED_CODE_STEP_FAILURE')
      },
      setPosition: () => {},
      revealPositionInCenter: () => {},
    }

    documentBridge.setCodeEditor(codeAdapter, 'tab-a-code.ts')
    documentBridge.beginRun('code-switch-throw-run', 'tab-a-code.ts')
    const plainNotifications: string[] = []
    const unsub = documentBridge.subscribePlainText((text) => plainNotifications.push(text))
    try {
      const res = await documentBridge.execute({
        action: 'batchEdits',
        runId: 'code-switch-throw-run',
        operationId: 'code-switch-throw-op',
        edits: [
          {
            tool: 'replace_code_range',
            args: { line: 1, column: 1, endLine: 1, endColumn: 9, replace: 'modified' },
          },
          { tool: 'insert_text', args: { text: ' NEVER_RUN' } },
        ],
      }) as { success: boolean; stale?: boolean; error?: string }

      assert.equal(res.success, false)
      assert.equal(res.stale, true)
      assert.equal(res.error, 'STALE_DOCUMENT_TARGET')
      assert.equal(documentBridge.getState().filePath, 'tab-b-code-guard.txt')
      assert.equal(documentBridge.getState().plainText, 'Tab B safe text')
      assert.equal(documentBridge.getState().revision, 0)

      // Tab B notifications remain intact and working.
      documentBridge.setPlainText('Tab B user edit', 'tab-b-code-guard.txt', 'user')
      assert.equal(plainNotifications[plainNotifications.length - 1], 'Tab B user edit')
      assert.equal(documentBridge.getState().revision, 1)
    } finally {
      unsub()
      documentBridge.endRun('code-switch-throw-run')
      documentBridge.clear()
    }
  }
}

async function verifyExcelCellEditGuardAndFormulaPrefixAlignment(): Promise<void> {
  // 1. Helper safety on mocks omitting isEditingCell or throwing.
  assert.equal(isExcelWorkbookEditingCell(null), false)
  assert.equal(isExcelWorkbookEditingCell(undefined), false)
  assert.equal(isExcelWorkbookEditingCell({} as never), false)
  assert.equal(
    isExcelWorkbookEditingCell({
      isEditingCell: () => {
        throw new Error('detached workbook')
      },
    } as never),
    false,
  )

  // 2. Active inline cell edit blocks setCellValue, setCells, and batchEdits while allowing readDocument.
  let editingCell = true
  const sheetData: any[][] = [
    [{ v: 'Item', m: 'Item' }, { v: 'Amount', m: 'Amount' }],
    [{ v: 'Alpha', m: 'Alpha' }, { v: 10, m: '10' }],
    [{ v: 'Total', m: 'Total' }, { v: 10, m: '10', f: '=SUM(B2:B2)' }],
  ]
  const sheets = [{ id: 's1', name: 'Sheet1', status: 1, data: sheetData }]
  const recordedBatchCalls: Array<Array<{ name: string; args: unknown[] }>> = []
  let directWriteCount = 0

  const workbook = {
    getAllSheets: () => sheets,
    getSheet: () => sheets[0],
    isEditingCell: () => editingCell,
    getCellValue: (r: number, c: number, opts?: { id?: string; type?: string }) => {
      const cell = sheetData[r]?.[c]
      if (!cell) return null
      if (opts?.type === 'f') return cell.f ?? null
      if (opts?.type === 'm') return cell.m ?? cell.v ?? null
      return cell.v ?? null
    },
    setCellValue: (r: number, c: number, v: unknown) => {
      directWriteCount += 1
      while (sheetData.length <= r) sheetData.push([])
      sheetData[r][c] = typeof v === 'string' && v.startsWith('=') && v.length > 1
        ? { f: v, v: 99, m: '99' }
        : { v, m: String(v) }
    },
    batchCallApis: (calls: Array<{ name: string; args: any[] }>) => {
      recordedBatchCalls.push(calls)
      for (const call of calls) {
        if (call.name === 'setCellValue') {
          workbook.setCellValue(call.args[0], call.args[1], call.args[2])
        }
      }
    },
    calculateFormula: () => {},
  }

  const events: DocumentEvent[] = []
  const unsubscribe = documentBridge.subscribeDocumentEvents((event) => events.push(event))
  try {
    documentBridge.setExcel(workbook as never, 'inline-edit-guard.xlsx')
    documentBridge.beginRun('excel-edit-guard-run', 'inline-edit-guard.xlsx')
    assert.equal(documentBridge.getState().revision, 0)

    // readDocument remains available while the user is typing in a cell.
    const readWhileEditing = await documentBridge.execute({
      action: 'readDocument',
      runId: 'excel-edit-guard-run',
      operationId: 'excel-read-while-editing',
    }) as { success: boolean; content: string }
    assert.equal(readWhileEditing.success, true)
    assert.match(readWhileEditing.content, /Alpha/)
    assert.equal(events.some((e) => e.type === 'conflict'), false)
    assert.equal(documentBridge.getState().revision, 0)

    // setCellValue rejected with conflict event and unchanged revision.
    events.length = 0
    const blockedSingle = await documentBridge.execute({
      action: 'setCellValue',
      ref: 'B2',
      value: 999,
      runId: 'excel-edit-guard-run',
      operationId: 'excel-single-while-editing',
    }) as { success: boolean; changed: boolean; error?: string; revision: number }
    assert.equal(blockedSingle.success, false)
    assert.equal(blockedSingle.changed, false)
    assert.match(blockedSingle.error ?? '', /^EXCEL_CELL_EDIT_IN_PROGRESS:/)
    assert.equal(blockedSingle.revision, 0)
    assert.equal(documentBridge.getState().revision, 0)
    assert.equal(directWriteCount, 0)
    assert.equal(recordedBatchCalls.length, 0)
    assert.ok(events.some((e) => e.type === 'conflict' && e.operationId === 'excel-single-while-editing'))
    assert.equal(events.some((e) => e.type === 'operation-prepared'), false)

    // setCells rejected with conflict event and unchanged revision.
    events.length = 0
    const blockedSetCells = await documentBridge.execute({
      action: 'setCells',
      cells: [{ ref: 'B2', value: 888 }],
      runId: 'excel-edit-guard-run',
      operationId: 'excel-cells-while-editing',
    }) as { success: boolean; changed: boolean; error?: string; revision: number }
    assert.equal(blockedSetCells.success, false)
    assert.equal(blockedSetCells.changed, false)
    assert.match(blockedSetCells.error ?? '', /^EXCEL_CELL_EDIT_IN_PROGRESS:/)
    assert.equal(blockedSetCells.revision, 0)
    assert.equal(documentBridge.getState().revision, 0)
    assert.equal(directWriteCount, 0)
    assert.ok(events.some((e) => e.type === 'conflict' && e.operationId === 'excel-cells-while-editing'))

    // batchEdits rejected with conflict event and unchanged revision.
    events.length = 0
    const blockedBatchEdits = await documentBridge.execute({
      action: 'batchEdits',
      edits: [{ tool: 'set_cell_value', args: { ref: 'B2', value: 777 } }],
      runId: 'excel-edit-guard-run',
      operationId: 'excel-batch-while-editing',
    }) as { success: boolean; changed: boolean; error?: string; revision: number }
    assert.equal(blockedBatchEdits.success, false)
    assert.equal(blockedBatchEdits.changed, false)
    assert.match(blockedBatchEdits.error ?? '', /^EXCEL_CELL_EDIT_IN_PROGRESS:/)
    assert.equal(blockedBatchEdits.revision, 0)
    assert.equal(documentBridge.getState().revision, 0)
    assert.equal(directWriteCount, 0)
    assert.ok(events.some((e) => e.type === 'conflict' && e.operationId === 'excel-batch-while-editing'))

    // Direct callers of setExcelCellValue / setExcelCellsBatch are also protected.
    const directSingle = setExcelCellValue(workbook as never, { action: 'setCellValue', ref: 'B2', value: 123 })
    assert.equal(directSingle.success, false)
    assert.equal(directSingle.changed, false)
    assert.match(directSingle.error ?? '', /^EXCEL_CELL_EDIT_IN_PROGRESS:/)

    const directBatch = setExcelCellsBatch(workbook as never, {
      action: 'setCells',
      cells: [{ ref: 'B2', value: 123 }],
    })
    assert.equal(directBatch.success, false)
    assert.equal(directBatch.changed, false)
    assert.match(directBatch.error ?? '', /^EXCEL_CELL_EDIT_IN_PROGRESS:/)
    assert.equal(directWriteCount, 0)

    // Once editing finishes, writes proceed normally.
    editingCell = false
    const allowedAfterEdit = await documentBridge.execute({
      action: 'setCellValue',
      ref: 'B2',
      value: 25,
      runId: 'excel-edit-guard-run',
      operationId: 'excel-write-after-edit',
    }) as { success: boolean; changed: boolean; revision: number; display: unknown }
    assert.equal(allowedAfterEdit.success, true)
    assert.equal(allowedAfterEdit.changed, true)
    assert.equal(allowedAfterEdit.revision, 1)
    assert.equal(allowedAfterEdit.display, '25')

    // 3. Formula prefix alignment: leading whitespace is a literal string, trailing whitespace is a valid formula.
    assert.deepEqual(classifyExcelWriteValue(' =SUM(B2:B2)'), {
      isFormula: false,
      writeValue: ' =SUM(B2:B2)',
    })
    assert.deepEqual(classifyExcelWriteValue('=SUM(B2:B2)  '), {
      isFormula: true,
      normalizedFormula: '=SUM(B2:B2)',
      writeValue: '=SUM(B2:B2)',
    })
    assert.deepEqual(classifyExcelWriteValue('=   '), {
      isFormula: false,
      writeValue: '=   ',
    })

    // Leading-space string must NOT bypass FORMULA_OVERWRITE_BLOCKED on B3 (=SUM(B2:B2)).
    const leadingSpaceBlocked = await documentBridge.execute({
      action: 'setCellValue',
      ref: 'B3',
      value: ' =SUM(B2:B2)',
      runId: 'excel-edit-guard-run',
    }) as { success: boolean; changed: boolean; error?: string }
    assert.equal(leadingSpaceBlocked.success, false)
    assert.equal(leadingSpaceBlocked.changed, false)
    assert.match(leadingSpaceBlocked.error ?? '', /FORMULA_OVERWRITE_BLOCKED/)

    // Same check in setCells batch.
    const leadingSpaceBatchBlocked = await documentBridge.execute({
      action: 'setCells',
      cells: [{ ref: 'B3', value: ' =SUM(B2:B2)' }],
      runId: 'excel-edit-guard-run',
    }) as { success: boolean; changed: boolean; error?: string }
    assert.equal(leadingSpaceBatchBlocked.success, false)
    assert.equal(leadingSpaceBatchBlocked.changed, false)
    assert.match(leadingSpaceBatchBlocked.error ?? '', /FORMULA_OVERWRITE_BLOCKED/)

    // Valid formula with trailing spaces overwrites existing formula cell, writes normalized formula, and returns formula receipt.
    recordedBatchCalls.length = 0
    const trailingSpaceFormula = await documentBridge.execute({
      action: 'setCellValue',
      ref: 'B3',
      value: '=SUM(B2:B2)  ',
      runId: 'excel-edit-guard-run',
    }) as { success: boolean; value: unknown; formula?: string }
    assert.equal(trailingSpaceFormula.success, true)
    assert.equal(trailingSpaceFormula.value, '=SUM(B2:B2)')
    assert.equal(trailingSpaceFormula.formula, '=SUM(B2:B2)')
    assert.equal(recordedBatchCalls[0]?.[0]?.args?.[2], '=SUM(B2:B2)')

    // With allowOverwriteFormula: true, leading-space string writes verbatim literal and never emits a false formula field.
    recordedBatchCalls.length = 0
    const leadingSpaceLiteral = await documentBridge.execute({
      action: 'setCellValue',
      ref: 'B3',
      value: ' =SUM(B2:B2)',
      allowOverwriteFormula: true,
      runId: 'excel-edit-guard-run',
    }) as { success: boolean; value: unknown; display: unknown; formula?: string; updated?: Array<Record<string, unknown>> }
    assert.equal(leadingSpaceLiteral.success, true)
    assert.equal(leadingSpaceLiteral.value, ' =SUM(B2:B2)')
    assert.equal(leadingSpaceLiteral.display, ' =SUM(B2:B2)')
    assert.equal('formula' in leadingSpaceLiteral, false)
    assert.equal('formula' in (leadingSpaceLiteral.updated?.[0] ?? {}), false)
    assert.equal(recordedBatchCalls[0]?.[0]?.args?.[2], ' =SUM(B2:B2)')

    // Async FortuneSheet-style handle (getCellValue still returns stale pre-render formula):
    // writing " =SUM(B2:B2)" with allowOverwriteFormula: true must still omit `formula` in receipt.
    const asyncData: any[][] = [[{ v: 10, m: '10', f: '=SUM(B2:B2)' }]]
    const asyncSheets = [{ id: 's1', name: 'Sheet1', status: 1, data: asyncData }]
    const asyncWorkbook = {
      getAllSheets: () => asyncSheets,
      getSheet: () => asyncSheets[0],
      getCellValue: (r: number, c: number, opts?: { type?: string }) => {
        const cell = asyncData[r]?.[c]
        if (!cell) return null
        if (opts?.type === 'f') return cell.f ?? null
        return opts?.type === 'm' ? cell.m : cell.v
      },
      setCellValue: () => {},
      batchCallApis: () => {},
    }
    const asyncLiteralReceipt = setExcelCellValue(asyncWorkbook as never, {
      action: 'setCellValue',
      ref: 'A1',
      value: ' =SUM(B2:B2)',
      allowOverwriteFormula: true,
    }) as { success: boolean; value: unknown; display: unknown; formula?: string }
    assert.equal(asyncLiteralReceipt.success, true)
    assert.equal(asyncLiteralReceipt.value, ' =SUM(B2:B2)')
    assert.equal(asyncLiteralReceipt.display, ' =SUM(B2:B2)')
    assert.equal('formula' in asyncLiteralReceipt, false)

    documentBridge.endRun('excel-edit-guard-run')

    // 4. ExcelEditor auto-locate wiring check: skips navigation & deferred rAF scroll during active inline edits.
    const excelEditorSource = readFileSync(
      resolve(process.cwd(), 'src/lightweight-office/editors/ExcelEditor.tsx'),
      'utf8',
    )
    const editGuardIndex = excelEditorSource.indexOf('if (isExcelWorkbookEditingCell(workbook))')
    const activateIndex = excelEditorSource.indexOf('workbook.activateSheet(')
    const selectionIndex = excelEditorSource.indexOf('workbook.setSelection(')
    const scrollIndex = excelEditorSource.indexOf('workbook.scroll(scrollOptions)')
    assert.ok(editGuardIndex > 0, 'ExcelEditor must guard auto-locate with isExcelWorkbookEditingCell(workbook)')
    assert.ok(
      editGuardIndex < activateIndex && editGuardIndex < selectionIndex && editGuardIndex < scrollIndex,
      'ExcelEditor must check isExcelWorkbookEditingCell before activateSheet, setSelection, and scroll',
    )
    assert.match(
      excelEditorSource,
      /window\.requestAnimationFrame\(\(\) => \{[\s\S]*?isExcelWorkbookEditingCell\(liveWorkbook\)[\s\S]*?liveWorkbook\.scroll\?\.\(scrollOptions\)/,
      'ExcelEditor must re-check isExcelWorkbookEditingCell inside requestAnimationFrame before deferred scroll',
    )
  } finally {
    unsubscribe()
    documentBridge.clear()
  }
}

async function verifyPreviewLocateAndConfirmGate(): Promise<void> {
  // 1. Plain text / Notepad preview + locate (non-destructive)
  documentBridge.clear()
  documentBridge.setPlainText('alpha line\nbeta target line\ngamma line', '/mock/notes.txt', 'system')
  const revBeforeText = documentBridge.getState().revision
  const textPreview = await documentBridge.preview({
    action: 'replaceText',
    search: 'beta target',
    replace: 'beta updated',
  })
  assert.equal(textPreview.canApply, true, 'plain text preview should be applicable')
  assert.equal(textPreview.filePath, '/mock/notes.txt')
  assert.equal(textPreview.baseRevision, revBeforeText)
  assert.ok(textPreview.hunks.length >= 1, 'plain text preview should include diff hunk')
  assert.ok(textPreview.hunks[0]!.before.includes('beta target'))
  assert.ok(textPreview.hunks[0]!.after.includes('beta updated'))
  assert.equal(documentBridge.getState().revision, revBeforeText, 'preview must not bump revision')
  assert.equal(
    documentBridge.getState().plainText,
    'alpha line\nbeta target line\ngamma line',
    'preview must not mutate plain text',
  )

  let locatedPlainText: { line?: number; column?: number; offset?: number; searchText?: string } | null = null
  documentBridge.setPlainTextLocateHandler((target) => {
    locatedPlainText = target
    return true
  })
  const locatedTextOk = await documentBridge.locate(textPreview.target!)
  assert.equal(locatedTextOk, true, 'plain text locate should succeed')
  assert.ok(locatedPlainText !== null, 'plain text locate handler should be invoked')
  assert.equal(documentBridge.getState().revision, revBeforeText, 'locate must not bump revision')
  const wrongFileLocate = await documentBridge.locate({
    filePath: '/mock/other.txt',
    position: { line: 1, column: 1 },
  })
  assert.equal(wrongFileLocate, false, 'locate must reject mismatched filePath')
  documentBridge.setPlainTextLocateHandler(null)

  // 2. Code / Monaco preview + locate (non-destructive)
  let codePos = { lineNumber: 1, column: 1 }
  let revealedPos: { lineNumber: number; column: number } | null = null
  const codeLines = ['const a = 1;', 'const b = 2;', 'const c = 3;']
  documentBridge.setCodeEditor({
    getValue: () => codeLines.join('\n'),
    getPosition: () => codePos,
    getLineCount: () => codeLines.length,
    getLineMaxColumn: (line) => (codeLines[line - 1]?.length ?? 0) + 1,
    executeEdits: () => {
      throw new Error('preview/locate must never call executeEdits')
    },
    setPosition: (p) => { codePos = p },
    revealPositionInCenter: (p) => { revealedPos = p },
  }, '/mock/app.ts')
  const revBeforeCode = documentBridge.getState().revision
  const codePreview = await documentBridge.preview({
    action: 'replaceCodeRange',
    line: 2,
    column: 1,
    endLine: 2,
    endColumn: 13,
    text: 'const b = 42;',
  })
  assert.equal(codePreview.canApply, true)
  assert.equal(codePreview.hunks[0]?.before, 'const b = 2;')
  assert.equal(codePreview.hunks[0]?.after, 'const b = 42;')
  assert.equal(documentBridge.getState().revision, revBeforeCode)
  const locatedCodeOk = await documentBridge.locate(codePreview.target!)
  assert.equal(locatedCodeOk, true)
  assert.equal(codePos.lineNumber, 2)
  assert.deepEqual(revealedPos, { lineNumber: 2, column: 1 })
  assert.equal(documentBridge.getState().revision, revBeforeCode)

  // 3. Excel preview + locate (non-destructive, including batchEdits)
  const excelSheets = [{
    id: 'sheet-1',
    name: 'Sheet1',
    status: 1,
    data: [
      [{ v: 'Item', m: 'Item' }, { v: 'Price', m: 'Price' }],
      [{ v: 'Apple', m: 'Apple' }, { v: 10, m: '10' }],
    ],
  }]
  let selectedRanges: unknown = null
  let scrolledTo: unknown = null
  documentBridge.setExcel({
    getAllSheets: () => excelSheets,
    getCellValue: (r: number, c: number) => excelSheets[0].data[r]?.[c]?.v,
    setCellValue: () => {
      throw new Error('preview/locate must never mutate Excel')
    },
    setSelection: (ranges: unknown) => { selectedRanges = ranges },
    scroll: (opts: unknown) => { scrolledTo = opts },
  } as unknown as Parameters<typeof documentBridge.setExcel>[0], '/mock/budget.xlsx')
  const revBeforeExcel = documentBridge.getState().revision
  const excelPreview = await documentBridge.preview({
    action: 'setCellValue',
    sheet: 'Sheet1',
    ref: 'B2',
    value: '25',
  })
  assert.equal(excelPreview.canApply, true)
  assert.equal(excelPreview.hunks[0]?.before, '10')
  assert.equal(excelPreview.hunks[0]?.after, '25')
  assert.equal(documentBridge.getState().revision, revBeforeExcel)
  const locatedExcelOk = await documentBridge.locate(excelPreview.target!)
  assert.equal(locatedExcelOk, true)
  assert.ok(selectedRanges !== null, 'Excel locate should select target cell')
  assert.ok(scrolledTo !== null, 'Excel locate should scroll to target cell')
  assert.equal(documentBridge.getState().revision, revBeforeExcel)

  // 4. PDF preview + locate (non-destructive)
  let pdfWentToPage = 0
  documentBridge.setPdfAdapter({
    readDocument: async () => '[Page 1]\nCover\n\n[Page 2]\nOld Contract Clause',
    canEdit: () => true,
    isReady: () => true,
    goToPage: (page: number) => { pdfWentToPage = page },
  }, '/mock/contract.pdf')
  const revBeforePdf = documentBridge.getState().revision
  const pdfPreview = await documentBridge.preview({
    action: 'replaceText',
    search: 'Old Contract Clause',
    replace: 'Updated Contract Clause',
  })
  assert.equal(pdfPreview.canApply, true)
  assert.equal(pdfPreview.target?.position?.page, 2)
  assert.equal(documentBridge.getState().revision, revBeforePdf)
  const locatedPdfOk = await documentBridge.locate(pdfPreview.target!)
  assert.equal(locatedPdfOk, true)
  assert.equal(pdfWentToPage, 2, 'PDF locate must call adapter.goToPage(2)')
  assert.equal(documentBridge.getState().revision, revBeforePdf)

  // 5. Word preview + locate (non-destructive)
  const wordEvents: DocumentEvent[] = []
  const unsubWord = documentBridge.subscribeDocumentEvents((ev) => wordEvents.push(ev))
  try {
    const fakeWordDoc = {
      textContent: 'First paragraph\nSecond target paragraph',
      content: { size: 40 },
      descendants: (cb: (node: { isText: boolean; text: string }, pos: number) => void) => {
        cb({ isText: true, text: 'First paragraph' }, 1)
        cb({ isText: true, text: 'Second target paragraph' }, 18)
      },
    }
    documentBridge.setWord({
      activeEditor: {
        state: { doc: fakeWordDoc, selection: { from: 1, to: 1 } },
        view: { dispatch: () => { throw new Error('preview/locate must not dispatch') } },
        commands: {},
      },
    } as unknown as Parameters<typeof documentBridge.setWord>[0], '/mock/report.docx')
    const revBeforeWord = documentBridge.getState().revision
    const wordPreview = await documentBridge.preview({
      action: 'replaceText',
      search: 'Second target',
      replace: 'Second revised',
    })
    assert.equal(wordPreview.canApply, true)
    assert.ok(wordPreview.hunks[0]?.before.includes('Second target'))
    assert.ok(wordPreview.hunks[0]?.after.includes('Second revised'))
    assert.equal(documentBridge.getState().revision, revBeforeWord)
    const locatedWordOk = await documentBridge.locate(wordPreview.target!)
    assert.equal(locatedWordOk, true)
    assert.ok(wordEvents.some((ev) => ev.type === 'cursor-moved' && ev.engine === 'superdoc'))
    assert.equal(documentBridge.getState().revision, revBeforeWord)
  } finally {
    unsubWord()
  }

  // 6. Confirmation gate tests via createAgentCommandHandler
  documentBridge.clear()
  documentBridge.setPlainText('Hello World', '/mock/gate.txt', 'system')
  documentBridge.beginRun('run-gate', '/mock/gate.txt')

  // 6a. Auto-apply default: executes immediately and records compact summary proposal
  const recordedProposals: Array<{ operationId: string; status: string; policy: string }> = []
  const sentResults: Array<{ requestId: string; result: unknown }> = []
  const autoHandler = createAgentCommandHandler({
    execute: (cmd) => documentBridge.execute(cmd),
    sendDocumentResult: async (requestId, result) => { sentResults.push({ requestId, result }) },
    getEditPolicy: () => 'auto-apply',
    preview: (cmd) => documentBridge.preview(cmd),
    onProposalUpsert: (p) => recordedProposals.push({ operationId: p.operationId, status: p.status, policy: p.policy }),
  })
  await autoHandler({
    requestId: 'req-auto-1',
    command: { action: 'replaceText', search: 'World', replace: 'Auto', runId: 'run-gate', operationId: 'op-auto-1' },
  })
  assert.equal(documentBridge.getState().plainText, 'Hello Auto')
  assert.equal(recordedProposals.length, 1)
  assert.equal(recordedProposals[0]!.status, 'applied')
  assert.equal(recordedProposals[0]!.policy, 'auto-apply')

  // 6b. Confirm mode: readDocument is ALWAYS exempt; mutating command pauses until Approve/Reject
  const gateEvents: Array<{ type: string; phase?: string }> = []
  const proposalStatuses = new Map<string, string>()
  const pendingWaiters = new Map<string, (decision: 'approved' | 'rejected' | 'cancelled' | 'stale') => void>()
  const confirmResults = new Map<string, unknown>()
  const confirmHandler = createAgentCommandHandler({
    execute: (cmd) => documentBridge.execute(cmd),
    sendDocumentResult: async (requestId, result) => { confirmResults.set(requestId, result) },
    getEditPolicy: () => 'confirm',
    preview: (cmd) => documentBridge.preview(cmd),
    onProposalUpsert: (p) => { proposalStatuses.set(p.operationId, p.status) },
    onProposalStatusChange: (id, status) => { proposalStatuses.set(id, status) },
    waitForProposalDecision: (id) => new Promise((resolve) => { pendingWaiters.set(id, resolve) }),
    emitDocumentEvent: (type, _cmd, extra) => { gateEvents.push({ type, phase: extra?.phase }) },
    getDocumentRevision: () => documentBridge.getState().revision,
    getCurrentFilePath: () => documentBridge.getState().filePath,
    isTargetSelected: () => true,
  })

  // readDocument must bypass confirmation gate
  await confirmHandler({
    requestId: 'req-read-1',
    command: { action: 'readDocument', runId: 'run-gate', operationId: 'op-read-1' },
  })
  assert.equal((confirmResults.get('req-read-1') as { success?: boolean })?.success, true)
  assert.equal(pendingWaiters.size, 0, 'readDocument must never pause for confirmation')

  // Reject path returns { success: false, changed: false, rejectedByUser: true }
  const rejectPromise = confirmHandler({
    requestId: 'req-reject-1',
    command: { action: 'replaceText', search: 'Auto', replace: 'Rejected', runId: 'run-gate', operationId: 'op-reject-1' },
  })
  await new Promise((r) => setTimeout(r, 10))
  assert.equal(proposalStatuses.get('op-reject-1'), 'pending')
  assert.ok(gateEvents.some((e) => e.type === 'approval-required'))
  assert.ok(gateEvents.some((e) => e.type === 'run-paused' && e.phase === 'paused'))
  pendingWaiters.get('op-reject-1')!('rejected')
  await rejectPromise
  assert.equal(documentBridge.getState().plainText, 'Hello Auto', 'rejected edit must not mutate document')
  assert.equal(proposalStatuses.get('op-reject-1'), 'rejected')
  assert.deepEqual(confirmResults.get('req-reject-1'), {
    success: false,
    changed: false,
    rejectedByUser: true,
    operationId: 'op-reject-1',
  })
  assert.ok(gateEvents.some((e) => e.type === 'run-paused' && e.phase === 'resumed'))

  // Approve path applies the edit and marks proposal applied
  const approvePromise = confirmHandler({
    requestId: 'req-approve-1',
    command: { action: 'replaceText', search: 'Auto', replace: 'Approved', runId: 'run-gate', operationId: 'op-approve-1' },
  })
  await new Promise((r) => setTimeout(r, 10))
  assert.equal(proposalStatuses.get('op-approve-1'), 'pending')
  pendingWaiters.get('op-approve-1')!('approved')
  await approvePromise
  assert.equal(documentBridge.getState().plainText, 'Hello Approved', 'approved edit must apply')
  assert.equal(proposalStatuses.get('op-approve-1'), 'applied')

  // Revision conflict while pending prevents mutation
  const conflictPromise = confirmHandler({
    requestId: 'req-conflict-1',
    command: { action: 'replaceText', search: 'Approved', replace: 'Conflict', runId: 'run-gate', operationId: 'op-conflict-1' },
  })
  await new Promise((r) => setTimeout(r, 10))
  documentBridge.markUserEdit()
  pendingWaiters.get('op-conflict-1')!('approved')
  await conflictPromise
  assert.equal(documentBridge.getState().plainText, 'Hello Approved', 'conflicted edit must not mutate')
  assert.equal(proposalStatuses.get('op-conflict-1'), 'conflict')
  assert.equal((confirmResults.get('req-conflict-1') as { success?: boolean })?.success, false)

  documentBridge.endRun('run-gate')
  documentBridge.clear()
}

async function verifyCase01RevisionAndRollbackGuards(): Promise<void> {
  // 1A: Excel step-0 partial write then throw rolls back.
  {
    const sheetData: any[][] = [[{ v: 'orig-A1', m: 'orig-A1' }, { v: 'orig-B1', m: 'orig-B1' }]]
    const sheets = [{ id: 's1', name: 'Sheet1', status: 1, data: sheetData }]
    let writeCount = 0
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
        writeCount += 1
        if (writeCount === 2) throw new Error('STEP0_PARTIAL_THROW')
        while (sheetData.length <= r) sheetData.push([])
        const val = v && typeof v === 'object' && 'value' in v ? (v as { value: unknown }).value : v
        sheetData[r][c] = val === null ? null : { v: val, m: String(val) }
      },
      batchCallApis: (calls: Array<{ name: string; args: any[] }>) => {
        for (const call of calls) if (call.name === 'setCellValue') workbook.setCellValue(call.args[0], call.args[1], call.args[2])
      },
      calculateFormula: () => {},
    }
    documentBridge.setExcel(workbook as never, 'case-01a-excel.xlsx')
    const res = await documentBridge.execute({
      action: 'batchEdits',
      edits: [{ tool: 'set_cells', args: { cells: [{ ref: 'A1', value: 'MUTATED_A1' }, { ref: 'B1', value: 'THROWS_B1' }] } }],
    }) as { success: boolean; rolledBack?: boolean; changed?: boolean }
    assert.equal(res.success, false)
    assert.equal(res.rolledBack, true)
    assert.equal(res.changed, false)
    assert.equal(sheetData[0][0].v, 'orig-A1')
    documentBridge.clear()
  }
  // 1B: Tab switch during failing code batch must not overwrite new tab.
  {
    const initialA = 'tab A line 1\ntab A line 2'
    const codeA = createMultilineCodeAdapter(initialA)
    let switched = false
    const switchingAdapter: CodeEditorAdapter = {
      ...codeA.adapter,
      executeEdits: (source, edits) => {
        codeA.adapter.executeEdits(source, edits)
        if (!switched) {
          switched = true
          documentBridge.setPlainText('tab B pristine', 'case-01b-tab-b.txt', 'system')
        }
      },
    }
    documentBridge.setPlainText(initialA, 'case-01b-tab-a.ts', 'system')
    documentBridge.setCodeEditor(switchingAdapter, 'case-01b-tab-a.ts')
    const res = await documentBridge.execute({
      action: 'batchEdits',
      edits: [
        { tool: 'replace_text', args: { search: 'tab A line 1', replace: 'MUTATED' } },
        { tool: 'replace_text', args: { search: 'NO_MATCH', replace: 'X' } },
      ],
    }) as { success: boolean }
    assert.equal(res.success, false)
    assert.equal(documentBridge.getState().filePath, 'case-01b-tab-b.txt')
    assert.equal(documentBridge.getState().plainText, 'tab B pristine')
    assert.equal(codeA.getEditCount(), 1)
    documentBridge.clear()
  }
  // 1C: Async readDocument revision staleness.
  {
    let releaseRead!: () => void
    const readGate = new Promise<void>((resolve) => { releaseRead = resolve })
    const pdfAdapter: PdfDocumentBridgeAdapter = {
      async readDocument() { await readGate; return 'PDF before edit' },
      async replaceText(search, replace) { return { success: true, changed: true, replaced: 1, content: `${search}->${replace}` } },
    }
    documentBridge.setPdfAdapter(pdfAdapter, 'case-01c.pdf')
    documentBridge.beginRun('case-01c-run', 'case-01c.pdf')
    const readPromise = documentBridge.execute({ action: 'readDocument', runId: 'case-01c-run', operationId: 'case-01c-read' })
    await Promise.resolve()
    documentBridge.markUserEdit()
    releaseRead()
    const readRes = await readPromise as { success: boolean; stale?: boolean; error?: string }
    assert.equal(readRes.success, false)
    assert.equal(readRes.stale, true)
    assert.equal(readRes.error, 'STALE_READ_DOCUMENT')
    const writeAfter = await documentBridge.execute({ action: 'replaceText', runId: 'case-01c-run', operationId: 'case-01c-w', search: 'a', replace: 'b' }) as { success: boolean; error?: string }
    assert.equal(writeAfter.success, false)
    assert.match(writeAfter.error ?? '', /Document revision conflict: expected 0, current 1/)
    documentBridge.endRun('case-01c-run')
    documentBridge.clear()
  }
  // 1D: Explicit caller baseRevision overrides runRevisions.
  {
    documentBridge.setPlainText('v0 text', 'case-01d.txt', 'system')
    documentBridge.beginRun('case-01d-run', 'case-01d.txt')
    const w1 = await documentBridge.execute({ action: 'replaceText', runId: 'case-01d-run', operationId: 'case-01d-w1', search: 'v0', replace: 'v1' }) as { success: boolean; revision?: number }
    assert.equal(w1.success, true)
    assert.equal(w1.revision, 1)
    const stale = await documentBridge.execute({ action: 'replaceText', runId: 'case-01d-run', operationId: 'case-01d-w2', baseRevision: 0, search: 'v1', replace: 'BAD' }) as { success: boolean; error?: string }
    assert.equal(stale.success, false)
    assert.match(stale.error ?? '', /Document revision conflict: expected 0, current 1/)
    assert.equal(documentBridge.getState().plainText, 'v1 text')
    documentBridge.endRun('case-01d-run')
    documentBridge.clear()
  }
  // 1E: Code appendParagraph & CRLF offsetToCodePosition.
  {
    let val = 'alpha\r\nbeta'
    const ranges: Array<{ endLineNumber: number; endColumn: number }> = []
    const lines = () => val.split('\n').map((l) => l.replace(/\r$/, ''))
    const posToOff = (t: string, ln: number, col: number) => t.split('\n').slice(0, ln - 1).reduce((s, l) => s + l.length + 1, 0) + (col - 1)
    const adapter: CodeEditorAdapter = {
      getValue: () => val,
      getPosition: () => ({ lineNumber: 1, column: 1 }),
      getLineCount: () => lines().length,
      getLineMaxColumn: (ln) => (lines()[ln - 1]?.length ?? 0) + 1,
      executeEdits: (_src, edits) => {
        for (const e of edits) {
          assert.ok(e.range.endColumn <= adapter.getLineMaxColumn(e.range.endLineNumber), 'column overflow')
          ranges.push(e.range)
          val = val.slice(0, posToOff(val, e.range.startLineNumber, e.range.startColumn)) + e.text + val.slice(posToOff(val, e.range.endLineNumber, e.range.endColumn))
        }
      },
      setPosition: () => {},
      revealPositionInCenter: () => {},
    }
    documentBridge.setPlainText(val, 'case-01e.ts', 'system')
    documentBridge.setCodeEditor(adapter, 'case-01e.ts')
    const appRes = await documentBridge.execute({ action: 'appendParagraph', text: 'gamma' }) as { success: boolean }
    assert.equal(appRes.success, true)
    assert.equal(val, 'alpha\r\nbeta\ngamma')
    val = 'alpha\r\nbeta\r\n'
    const repRes = await documentBridge.execute({ action: 'replaceText', search: 'alpha\r', replace: 'ALPHA' }) as { success: boolean }
    assert.equal(repRes.success, true)
    assert.equal(ranges[ranges.length - 1].endLineNumber, 1)
    assert.equal(ranges[ranges.length - 1].endColumn, 6)
    documentBridge.clear()
  }
}

async function verifyCase02SharedVirtualBatchState(): Promise<void> {
  // Helper: mutable mock Word editor supporting deleteBlock, replaceText, appendParagraph, insertText, and formatText
  const createMutableWordEditor = (initialParagraphs: string[]) => {
    let paragraphs = [...initialParagraphs]
    let selection = { from: 1, to: 1 }
    let dispatchCount = 0
    const formattedRanges: Array<{ from: number; to: number; bold?: boolean }> = []

    const buildDoc = () => {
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

    const editor = {
      state: {
        get doc() { return buildDoc() },
        get selection() { return selection },
        get tr() {
          const ops: Array<{ kind: 'delete'; from: number; to: number } | { kind: 'insertText'; text: string; from: number; to: number }> = []
          return {
            ops,
            setMeta() { return this },
            delete(from: number, to: number) {
              ops.push({ kind: 'delete', from, to })
              return this
            },
            insertText(text: string, from: number, to: number) {
              ops.push({ kind: 'insertText', text, from, to })
              return this
            },
          }
        },
      },
      view: {
        dispatch(tr: { ops?: Array<{ kind: 'delete'; from: number; to: number } | { kind: 'insertText'; text: string; from: number; to: number }> }) {
          dispatchCount += 1
          for (const op of tr.ops ?? []) {
            if (op.kind === 'delete') {
              let offset = 0
              for (let i = 0; i < paragraphs.length; i++) {
                const size = paragraphs[i].length + 2
                if (op.from === offset && op.to === offset + size) {
                  paragraphs = [...paragraphs.slice(0, i), ...paragraphs.slice(i + 1)]
                  break
                }
                offset += size
              }
            } else if (op.kind === 'insertText') {
              let offset = 0
              for (let i = 0; i < paragraphs.length; i++) {
                const size = paragraphs[i].length + 2
                const contentFrom = offset + 1
                const contentTo = offset + 1 + paragraphs[i].length
                if (op.from >= contentFrom && op.to <= contentTo) {
                  const localStart = op.from - contentFrom
                  const localEnd = op.to - contentFrom
                  paragraphs = [
                    ...paragraphs.slice(0, i),
                    paragraphs[i].slice(0, localStart) + op.text + paragraphs[i].slice(localEnd),
                    ...paragraphs.slice(i + 1),
                  ]
                  break
                }
                offset += size
              }
            }
          }
        },
      },
      commands: {
        insertContentAt(pos: number, html: string) {
          dispatchCount += 1
          const matches = [...html.matchAll(/<p>([\s\S]*?)<\/p>/gi)].map((m) => m[1])
          const newParas = matches.length > 0 ? matches : [html.replace(/<[^>]+>/g, '')]
          const doc = buildDoc()
          if (pos <= 0) {
            paragraphs = [...newParas, ...paragraphs]
          } else if (pos >= doc.content.size) {
            paragraphs = [...paragraphs, ...newParas]
          } else {
            let offset = 0
            let inserted = false
            for (let i = 0; i < paragraphs.length; i++) {
              offset += paragraphs[i].length + 2
              if (pos <= offset) {
                paragraphs = [...paragraphs.slice(0, i + 1), ...newParas, ...paragraphs.slice(i + 1)]
                inserted = true
                break
              }
            }
            if (!inserted) paragraphs = [...paragraphs, ...newParas]
          }
          return true
        },
        setTextSelection(sel: { from: number; to: number }) {
          selection = { ...sel }
          return true
        },
        setBold() {
          dispatchCount += 1
          formattedRanges.push({ from: selection.from, to: selection.to, bold: true })
          return true
        },
      },
    }

    return {
      editor,
      getParagraphs: () => [...paragraphs],
      getDispatchCount: () => dispatchCount,
      getFormattedRanges: () => [...formattedRanges],
    }
  }

  // CASE-02 Subcase 1: Word [deleteBlock(1), replaceText(blockIndex: 2, search: 'SHARED', replace: 'MODIFIED')]
  // Preview must target shifted P3 ('P3-SHARED' -> 'P3-MODIFIED'), matching execution ['P2-SHARED', 'P3-MODIFIED'].
  {
    const mock = createMutableWordEditor(['P1-drop', 'P2-SHARED', 'P3-SHARED'])
    documentBridge.setWord({ activeEditor: mock.editor } as never, 'case-02-word-shift.docx')
    const revBefore = documentBridge.getState().revision

    const batchCmd = {
      action: 'batchEdits' as const,
      edits: [
        { tool: 'delete_block', args: { blockIndex: 1 } },
        { tool: 'replace_text', args: { blockIndex: 2, search: 'SHARED', replace: 'MODIFIED' } },
      ],
    }

    const preview = await documentBridge.preview(batchCmd)
    assert.equal(preview.canApply, true, 'CASE-02.1 preview must be applicable')
    assert.equal(preview.hunks.length, 2)
    assert.equal(preview.hunks[0]?.before, 'P1-drop')
    assert.equal(preview.hunks[0]?.after, '')
    assert.equal(preview.hunks[1]?.before, 'P3-SHARED', 'CASE-02.1 preview hunk #2 must reflect shifted P3-SHARED, not P2-SHARED')
    assert.equal(preview.hunks[1]?.after, 'P3-MODIFIED', 'CASE-02.1 preview hunk #2 after must be P3-MODIFIED')
    assert.equal(mock.getDispatchCount(), 0, 'preview must be pure and never dispatch to Word editor')
    assert.deepEqual(mock.getParagraphs(), ['P1-drop', 'P2-SHARED', 'P3-SHARED'])
    assert.equal(documentBridge.getState().revision, revBefore)

    const execRes = await documentBridge.execute(batchCmd) as { success: boolean; appliedCount?: number }
    assert.equal(execRes.success, true)
    assert.equal(execRes.appliedCount, 2)
    assert.deepEqual(mock.getParagraphs(), ['P2-SHARED', 'P3-MODIFIED'])
    documentBridge.clear()
  }

  // CASE-02 Subcase 2: Word [appendParagraph('P3-NEW'), formatText(blockIndex: 3, bold: true)]
  // Preview and pre-validation must both recognize the newly appended Block #3.
  {
    const mock = createMutableWordEditor(['P1', 'P2'])
    documentBridge.setWord({ activeEditor: mock.editor } as never, 'case-02-word-append-format.docx')

    const batchCmd = {
      action: 'batchEdits' as const,
      edits: [
        { tool: 'append_paragraph', args: { text: 'P3-NEW' } },
        { tool: 'format_text', args: { blockIndex: 3, bold: true } },
      ],
    }

    const preview = await documentBridge.preview(batchCmd)
    assert.equal(preview.canApply, true, 'CASE-02.2 preview must allow formatting newly appended Block #3')
    assert.equal(preview.hunks.length, 2)
    assert.equal(preview.hunks[0]?.after, 'P3-NEW')
    assert.equal(preview.hunks[1]?.before, 'P3-NEW')
    assert.equal(preview.hunks[1]?.after, 'P3-NEW [bold]')
    assert.equal(mock.getDispatchCount(), 0, 'preview must not mutate Word document')

    const execRes = await documentBridge.execute(batchCmd) as { success: boolean; appliedCount?: number }
    assert.equal(execRes.success, true, 'CASE-02.2 execution must pass pre-validation and succeed')
    assert.equal(execRes.appliedCount, 2)
    assert.deepEqual(mock.getParagraphs(), ['P1', 'P2', 'P3-NEW'])
    assert.equal(mock.getFormattedRanges().length, 1)
    assert.equal(mock.getFormattedRanges()[0]?.bold, true)

    // Multi-line insert advances block count by 2; out-of-range block #6 must still be rejected.
    const multiInsertValid = await documentBridge.preview({
      action: 'batchEdits',
      edits: [
        { tool: 'insert_text', args: { afterBlock: 1, text: 'LineA\nLineB' } },
        { tool: 'format_text', args: { blockIndex: 5, bold: true } },
      ],
    })
    assert.equal(multiInsertValid.canApply, true)
    const multiInsertOob = await documentBridge.preview({
      action: 'batchEdits',
      edits: [
        { tool: 'insert_text', args: { afterBlock: 1, text: 'LineA\nLineB' } },
        { tool: 'format_text', args: { blockIndex: 6, bold: true } },
      ],
    })
    assert.equal(multiInsertOob.canApply, false)
    assert.match(multiInsertOob.error ?? '', /BLOCK_NOT_FOUND/)

    // Double deletion shrinks 3-block doc to 1 block; targeting blockIndex: 2 must be rejected.
    const doubleDeleteOob = await documentBridge.preview({
      action: 'batchEdits',
      edits: [
        { tool: 'delete_block', args: { blockIndex: 1 } },
        { tool: 'delete_block', args: { blockIndex: 2 } },
        { tool: 'replace_text', args: { blockIndex: 2, search: 'P', replace: 'Q' } },
      ],
    })
    assert.equal(doubleDeleteOob.canApply, false)
    assert.match(doubleDeleteOob.error ?? '', /BLOCK_NOT_FOUND/)

    documentBridge.clear()
  }

  // CASE-02 Subcase 3: Excel [setCellValue(A1, 5, allowOverwriteFormula: true), setCellValue(A1, 10)]
  // Clearing formula on step 1 must allow step 2 to write to A1 without allowOverwriteFormula.
  {
    const sheetData: Array<Array<{ v?: unknown; m?: string; f?: string } | null>> = [
      [{ v: 3, m: '3', f: '=SUM(B1:B2)' }, { v: 1, m: '1' }],
      [null, { v: 2, m: '2' }],
    ]
    const sheets = [{ id: 'sheet-1', name: 'Sheet1', status: 1, data: sheetData }]
    let writeCalls = 0
    const workbook = {
      getAllSheets: () => sheets,
      getSheet: () => sheets[0],
      getCellValue: (r: number, c: number, opts?: { type?: string }) => {
        const cell = sheetData[r]?.[c]
        if (!cell) return undefined
        if (opts?.type === 'f') return cell.f
        if (opts?.type === 'm') return cell.m
        return cell.v
      },
      setCellValue: (r: number, c: number, val: unknown) => {
        writeCalls += 1
        while (sheetData.length <= r) sheetData.push([])
        if (val === null) {
          sheetData[r][c] = null
        } else if (typeof val === 'string' && val.startsWith('=') && val.trimEnd().length > 1) {
          sheetData[r][c] = { v: 0, m: '0', f: val.trimEnd() }
        } else {
          sheetData[r][c] = { v: val, m: String(val) }
        }
      },
      calculateFormula: () => {},
    }
    documentBridge.setExcel(workbook as never, 'case-02-excel-chain.xlsx')
    const revBefore = documentBridge.getState().revision

    const batchCmd = {
      action: 'batchEdits' as const,
      edits: [
        { tool: 'set_cell_value', args: { ref: 'A1', value: 5, allowOverwriteFormula: true } },
        { tool: 'set_cell_value', args: { ref: 'A1', value: 10 } },
      ],
    }

    const preview = await documentBridge.preview(batchCmd)
    assert.equal(preview.canApply, true, 'CASE-02.3 preview must allow chained write after formula cleared')
    assert.equal(preview.hunks.length, 2)
    assert.equal(preview.hunks[0]?.before, '=SUM(B1:B2)')
    assert.equal(preview.hunks[0]?.after, '5')
    assert.equal(preview.hunks[1]?.before, '5', 'CASE-02.3 preview hunk #2 must reflect virtual value 5')
    assert.equal(preview.hunks[1]?.after, '10')
    assert.equal(writeCalls, 0, 'Excel preview must not mutate workbook')
    assert.equal(documentBridge.getState().revision, revBefore)

    // Also verify negative case: writing a NEW formula in step 1 blocks plain overwrite in step 2.
    const formulaReintroduced = await documentBridge.preview({
      action: 'batchEdits',
      edits: [
        { tool: 'set_cell_value', args: { ref: 'B1', value: '=SUM(B2:B3)' } },
        { tool: 'set_cell_value', args: { ref: 'B1', value: 99 } },
      ],
    })
    assert.equal(formulaReintroduced.canApply, false)
    assert.match(formulaReintroduced.error ?? '', /FORMULA_OVERWRITE_BLOCKED/)

    const execRes = await documentBridge.execute(batchCmd) as { success: boolean; appliedCount?: number }
    assert.equal(execRes.success, true, 'CASE-02.3 execution must succeed')
    assert.equal(execRes.appliedCount, 2)
    assert.equal(sheetData[0][0]?.v, 10)
    assert.equal(sheetData[0][0]?.f, undefined)
    documentBridge.clear()
  }

  // Requirement 4: PDF batch preview detects same-page / chained-target dependencies and warns explicitly.
  {
    documentBridge.setPdfAdapter({
      readDocument: async () => '[Page 1]\nIntro clause\n\n[Page 2]\nAlpha term and Beta term',
      canEdit: () => true,
      isReady: () => true,
    }, '/mock/chained-pdf.pdf')

    const chainedPdfPreview = await documentBridge.preview({
      action: 'batchEdits',
      edits: [
        { tool: 'replace_text', args: { search: 'Alpha term', replace: 'Gamma term' } },
        { tool: 'replace_text', args: { search: 'Beta term', replace: 'Delta term' } },
      ],
    })
    assert.equal(chainedPdfPreview.canApply, true)
    assert.ok(Array.isArray(chainedPdfPreview.warnings) && chainedPdfPreview.warnings.length === 1, 'same-page PDF batch must emit chained dependency warning')
    assert.match(chainedPdfPreview.hunks[1]?.label ?? '', /depends on #1/)
    assert.match(chainedPdfPreview.summary, /chained dependency warning/i)

    // Independent edits on different pages should not trigger false warnings.
    const independentPdfPreview = await documentBridge.preview({
      action: 'batchEdits',
      edits: [
        { tool: 'replace_text', args: { search: 'Intro clause', replace: 'Updated intro' } },
        { tool: 'replace_text', args: { search: 'Beta term', replace: 'Delta term' } },
      ],
    })
    assert.equal(independentPdfPreview.canApply, true)
    assert.equal(independentPdfPreview.warnings, undefined)
    documentBridge.clear()
  }
}

async function verifyPreviewCancelBarrierAndEndRunCleanup(): Promise<void> {
  const makeDeferredPreview = (filePath: string) => {
    let resolvePreview!: (value: {
      action: 'replaceText'
      engine: 'text'
      filePath: string
      locationLabel: string
      summary: string
      hunks: []
      baseRevision: number
      canApply: boolean
    }) => void
    const promise = new Promise<{
      action: 'replaceText'
      engine: 'text'
      filePath: string
      locationLabel: string
      summary: string
      hunks: []
      baseRevision: number
      canApply: boolean
    }>((resolve) => {
      resolvePreview = resolve
    })
    return {
      promise,
      resolve: () => resolvePreview({
        action: 'replaceText',
        engine: 'text',
        filePath,
        locationLabel: 'Line 1',
        summary: 'Replace text',
        hunks: [],
        baseRevision: documentBridge.getState().revision,
        canApply: true,
      }),
    }
  }

  // CASE-01a: cancelRun arrives while confirm-mode preview is in flight.
  {
    documentBridge.clear()
    documentBridge.setPlainText('Hello Preview Cancel', '/mock/cancel-run.txt', 'system')
    documentBridge.beginRun('run-preview-cancel', '/mock/cancel-run.txt')

    const deferred = makeDeferredPreview('/mock/cancel-run.txt')
    const upsertedStatuses: string[] = []
    const emittedEvents: string[] = []
    let waiterCalls = 0
    const sentResults = new Map<string, unknown>()

    const handler = createAgentCommandHandler({
      execute: (cmd) => documentBridge.execute(cmd),
      sendDocumentResult: async (requestId, result) => { sentResults.set(requestId, result) },
      getEditPolicy: () => 'confirm',
      preview: () => deferred.promise,
      onProposalUpsert: (proposal) => { upsertedStatuses.push(proposal.status) },
      waitForProposalDecision: () => {
        waiterCalls += 1
        return new Promise(() => {})
      },
      emitDocumentEvent: (type) => { emittedEvents.push(type) },
      getDocumentRevision: () => documentBridge.getState().revision,
      getCurrentFilePath: () => documentBridge.getState().filePath,
      isTargetSelected: () => true,
    })

    const handlePromise = handler({
      requestId: 'req-preview-cancel-run',
      command: {
        action: 'replaceText',
        search: 'Hello',
        replace: 'Hi',
        runId: 'run-preview-cancel',
        operationId: 'op-preview-cancel-run',
      },
    })

    // Cancel the run while preview is still pending.
    documentBridge.cancelRun('run-preview-cancel')
    deferred.resolve()

    await handlePromise
    assert.equal(upsertedStatuses.includes('pending'), false, 'cancelled preview must not upsert a pending proposal')
    assert.equal(waiterCalls, 0, 'cancelled preview must not register a proposal decision waiter')
    assert.equal(emittedEvents.includes('approval-required'), false)
    assert.equal(emittedEvents.includes('run-paused'), false)
    assert.deepEqual(sentResults.get('req-preview-cancel-run'), {
      success: false,
      changed: false,
      cancelled: true,
      operationId: 'op-preview-cancel-run',
      error: 'AGENT_RUN_CANCELLED',
    })
    documentBridge.endRun('run-preview-cancel')
    documentBridge.clear()
  }

  // CASE-01b: cancelOperation arrives while Batch 1 preview is in flight; Batch 2 still succeeds.
  {
    documentBridge.clear()
    documentBridge.setPlainText('Batch One And Two', '/mock/cancel-op.txt', 'system')
    documentBridge.beginRun('run-preview-cancel-op', '/mock/cancel-op.txt')

    const deferredBatch1 = makeDeferredPreview('/mock/cancel-op.txt')
    const upserted: Array<{ operationId: string; status: string }> = []
    const emittedEvents: Array<{ type: string; operationId?: string }> = []
    const pendingWaiters = new Map<string, (decision: 'approved' | 'rejected' | 'cancelled' | 'stale') => void>()
    const sentResults = new Map<string, unknown>()

    let resolveBatch2WaiterRegistered!: () => void
    const batch2WaiterRegistered = new Promise<void>((resolve) => {
      resolveBatch2WaiterRegistered = resolve
    })

    const handler = createAgentCommandHandler({
      execute: (cmd) => documentBridge.execute(cmd),
      sendDocumentResult: async (requestId, result) => { sentResults.set(requestId, result) },
      getEditPolicy: () => 'confirm',
      preview: (cmd) => (cmd.operationId === 'op-batch-1' ? deferredBatch1.promise : documentBridge.preview(cmd)),
      onProposalUpsert: (proposal) => { upserted.push({ operationId: proposal.operationId, status: proposal.status }) },
      waitForProposalDecision: (id) => new Promise((resolve) => {
        pendingWaiters.set(id, resolve)
        if (id === 'op-batch-2') resolveBatch2WaiterRegistered()
      }),
      emitDocumentEvent: (type, cmd) => { emittedEvents.push({ type, operationId: cmd.operationId }) },
      getDocumentRevision: () => documentBridge.getState().revision,
      getCurrentFilePath: () => documentBridge.getState().filePath,
      isTargetSelected: () => true,
    })

    const batch1Promise = handler({
      requestId: 'req-batch-1',
      command: {
        action: 'replaceText',
        search: 'One',
        replace: '1',
        runId: 'run-preview-cancel-op',
        operationId: 'op-batch-1',
      },
    })

    documentBridge.cancelOperation('op-batch-1')
    deferredBatch1.resolve()
    await batch1Promise

    assert.equal(
      upserted.some((p) => p.operationId === 'op-batch-1' && p.status === 'pending'),
      false,
      'cancelled operation must not upsert a pending proposal',
    )
    assert.equal(pendingWaiters.has('op-batch-1'), false)
    assert.equal(emittedEvents.some((e) => e.operationId === 'op-batch-1'), false)
    assert.deepEqual(sentResults.get('req-batch-1'), {
      success: false,
      changed: false,
      cancelled: true,
      operationId: 'op-batch-1',
      error: 'AGENT_OPERATION_CANCELLED',
    })

    // Subsequent Batch 2 on the same run must still work normally.
    const batch2Promise = handler({
      requestId: 'req-batch-2',
      command: {
        action: 'replaceText',
        search: 'Two',
        replace: '2',
        runId: 'run-preview-cancel-op',
        operationId: 'op-batch-2',
      },
    })
    await batch2WaiterRegistered
    assert.ok(pendingWaiters.has('op-batch-2'), 'Batch 2 should enter confirmation gate normally')
    pendingWaiters.get('op-batch-2')!('approved')
    await batch2Promise
    assert.equal(documentBridge.getState().plainText, 'Batch One And 2')
    documentBridge.endRun('run-preview-cancel-op')
    documentBridge.clear()
  }

  // CASE-01c: Tab switch, tab bounce (generation change), and isTargetSelected=false during preview.
  for (const mode of ['switch-tab', 'tab-bounce', 'deselect-target'] as const) {
    documentBridge.clear()
    documentBridge.setPlainText('Tab A content', '/mock/tab-a.txt', 'system')
    documentBridge.beginRun(`run-stale-${mode}`, '/mock/tab-a.txt')

    const deferred = makeDeferredPreview('/mock/tab-a.txt')
    let selectedPath = '/mock/tab-a.txt'
    const upsertedStatuses: string[] = []
    const emittedEvents: string[] = []
    let waiterCalls = 0
    const sentResults = new Map<string, unknown>()

    const handler = createAgentCommandHandler({
      execute: (cmd) => documentBridge.execute(cmd),
      sendDocumentResult: async (requestId, result) => { sentResults.set(requestId, result) },
      getEditPolicy: () => 'confirm',
      preview: () => deferred.promise,
      onProposalUpsert: (proposal) => { upsertedStatuses.push(proposal.status) },
      waitForProposalDecision: () => {
        waiterCalls += 1
        return new Promise(() => {})
      },
      emitDocumentEvent: (type) => { emittedEvents.push(type) },
      getDocumentRevision: () => documentBridge.getState().revision,
      getCurrentFilePath: () => documentBridge.getState().filePath,
      isTargetSelected: (target) => selectedPath === target,
    })

    const handlePromise = handler({
      requestId: `req-stale-${mode}`,
      command: {
        action: 'replaceText',
        search: 'Tab A',
        replace: 'Tab X',
        runId: `run-stale-${mode}`,
        operationId: `op-stale-${mode}`,
      },
    })

    if (mode === 'switch-tab') {
      selectedPath = '/mock/tab-b.txt'
      documentBridge.setPlainText('Tab B content', '/mock/tab-b.txt', 'system')
    } else if (mode === 'tab-bounce') {
      documentBridge.setPlainText('Tab B content', '/mock/tab-b.txt', 'system')
      documentBridge.setPlainText('Tab A reloaded', '/mock/tab-a.txt', 'system')
    } else {
      selectedPath = '/mock/tab-b.txt'
    }
    deferred.resolve()
    await handlePromise

    assert.equal(upsertedStatuses.includes('pending'), false, `stale preview (${mode}) must not upsert pending`)
    assert.equal(waiterCalls, 0, `stale preview (${mode}) must not register decision waiter`)
    assert.equal(emittedEvents.includes('approval-required'), false)
    assert.equal(emittedEvents.includes('run-paused'), false)
    assert.deepEqual(sentResults.get(`req-stale-${mode}`), {
      success: false,
      changed: false,
      stale: true,
      operationId: `op-stale-${mode}`,
      error: 'STALE_DOCUMENT_TARGET',
    })
    documentBridge.endRun(`run-stale-${mode}`)
    documentBridge.clear()
  }

  // endRun + AgentSidebar finally cleanup: no pending proposals remain for the ended runId.
  {
    useAgentStore.getState().clearDocumentProposals()
    documentBridge.clear()
    documentBridge.setPlainText('EndRun target', '/mock/end-run.txt', 'system')
    documentBridge.beginRun('run-end-cleanup', '/mock/end-run.txt')

    const unsubscribeRunEnd = documentBridge.subscribeRunEnd((runId) => {
      useAgentStore.getState().cancelDocumentProposalsForRun(runId)
    })

    try {
      const sentResults = new Map<string, unknown>()
      let resolveProposalInserted!: () => void
      const proposalInserted = new Promise<void>((resolve) => {
        resolveProposalInserted = resolve
      })
      const handler = createAgentCommandHandler({
        execute: (cmd) => documentBridge.execute(cmd),
        sendDocumentResult: async (requestId, result) => { sentResults.set(requestId, result) },
        getEditPolicy: () => 'confirm',
        preview: (cmd) => documentBridge.preview(cmd),
        onProposalUpsert: (proposal) => {
          useAgentStore.getState().upsertDocumentProposal(proposal)
          if (proposal.operationId === 'op-end-cleanup') resolveProposalInserted()
        },
        onProposalStatusChange: (id, status, extra) =>
          useAgentStore.getState().updateDocumentProposalStatus(id, status, extra),
        waitForProposalDecision: (id) => registerDocumentProposalWaiter(id),
        getDocumentRevision: () => documentBridge.getState().revision,
        getCurrentFilePath: () => documentBridge.getState().filePath,
        isTargetSelected: () => true,
      })

      // Seed an unrelated run's pending proposal to ensure run-scoped cleanup only touches target runId.
      useAgentStore.getState().upsertDocumentProposal({
        operationId: 'op-other-run',
        runId: 'run-other',
        action: 'replaceText',
        policy: 'confirm',
        status: 'pending',
        preview: {
          action: 'replaceText',
          engine: 'text',
          filePath: '/mock/end-run.txt',
          locationLabel: '',
          summary: 'other',
          hunks: [],
          baseRevision: 0,
          canApply: true,
        },
        createdAt: Date.now(),
        updatedAt: Date.now(),
      })

      const confirmPromise = handler({
        requestId: 'req-end-cleanup',
        command: {
          action: 'replaceText',
          search: 'EndRun',
          replace: 'Mutated',
          runId: 'run-end-cleanup',
          operationId: 'op-end-cleanup',
        },
      })
      await proposalInserted
      assert.equal(
        useAgentStore.getState().documentProposals.some(
          (p) => p.runId === 'run-end-cleanup' && p.status === 'pending',
        ),
        true,
      )

      // Simulate AgentSidebar finally calling documentBridge.endRun(runId).
      documentBridge.endRun('run-end-cleanup')
      await confirmPromise

      const remainingForRun = useAgentStore.getState().documentProposals.filter(
        (p) => p.runId === 'run-end-cleanup' && p.status === 'pending',
      )
      assert.equal(remainingForRun.length, 0, 'endRun must leave zero pending proposals for the ended runId')
      assert.equal(
        useAgentStore.getState().documentProposals.find((p) => p.operationId === 'op-end-cleanup')?.status,
        'cancelled',
      )
      assert.equal(
        useAgentStore.getState().documentProposals.find((p) => p.operationId === 'op-other-run')?.status,
        'pending',
        'unrelated run proposals must remain untouched',
      )
      assert.deepEqual(sentResults.get('req-end-cleanup'), {
        success: false,
        changed: false,
        cancelled: true,
        operationId: 'op-end-cleanup',
        error: 'AGENT_RUN_CANCELLED',
      })
    } finally {
      unsubscribeRunEnd()
      useAgentStore.getState().clearDocumentProposals()
      documentBridge.clear()
    }

    // Structural check: AgentSidebar.tsx finally blocks must invoke cancelDocumentProposalsForRun alongside endRun.
    const sidebarSource = readFileSync(
      resolve(import.meta.dirname, '../src/components/agent/AgentSidebar.tsx'),
      'utf8',
    )
    const endRunCleanupMatches = sidebarSource.match(
      /documentBridge\.endRun\([^)]+\)\s*\n\s*useAgentStore\.getState\(\)\.cancelDocumentProposalsForRun\([^)]+\)/g,
    )
    assert.ok(
      endRunCleanupMatches && endRunCleanupMatches.length >= 3,
      'AgentSidebar.tsx must call cancelDocumentProposalsForRun alongside documentBridge.endRun in finally/unmount cleanup',
    )
  }
}

async function verifyCase03Case04AndPdfAsyncRevisionGuards(): Promise<void> {
  // CASE-03a: Batch 2 fails with unrolled-back mutation (AGENT_OPERATION_CANCELLED + undoSteps fails).
  // runRevisions must NOT advance; Batch 3 in the same run must be rejected with Document revision conflict.
  {
    let releaseStep1!: () => void
    const step1Gate = new Promise<void>((resolve) => {
      releaseStep1 = resolve
    })
    let pdfContent = 'Original'
    let replaceCalls = 0
    const pdfAdapter: PdfDocumentBridgeAdapter = {
      async readDocument() {
        return pdfContent
      },
      async replaceText(search, replace) {
        replaceCalls += 1
        if (replaceCalls === 2) {
          await step1Gate
        }
        pdfContent = pdfContent.replace(search, replace)
        return { success: true, changed: true, replaced: 1, appliedSteps: 1, mutatedBodyPages: [0] }
      },
      async undoSteps() {
        // Rollback fails -> changed: true, rolledBack: false
        return false
      },
    }

    documentBridge.setPdfAdapter(pdfAdapter, 'case-03a.pdf')
    documentBridge.beginRun('case-03a-run', 'case-03a.pdf')

    const batch1 = await documentBridge.execute({
      action: 'batchEdits',
      runId: 'case-03a-run',
      operationId: 'case-03a-b1',
      edits: [{ tool: 'replace_text', args: { search: 'Original', replace: 'Batch1' } }],
    }) as { success: boolean; revision?: number }
    assert.equal(batch1.success, true)
    assert.equal(batch1.revision, 1)
    assert.equal(pdfContent, 'Batch1')

    const batch2Promise = documentBridge.execute({
      action: 'batchEdits',
      runId: 'case-03a-run',
      operationId: 'case-03a-b2',
      edits: [
        { tool: 'replace_text', args: { search: 'Batch1', replace: 'Batch2Partial' } },
        { tool: 'replace_text', args: { search: 'Batch2Partial', replace: 'Batch2Full' } },
      ],
    })
    await Promise.resolve()
    await Promise.resolve()
    documentBridge.cancelOperation('case-03a-b2')
    releaseStep1()
    const batch2 = await batch2Promise as {
      success: boolean
      changed?: boolean
      rolledBack?: boolean
      error?: string
      revision?: number
    }
    assert.equal(batch2.success, false)
    assert.equal(batch2.error, 'AGENT_OPERATION_CANCELLED')
    assert.equal(batch2.changed, true)
    assert.equal(batch2.rolledBack, false)
    assert.equal(batch2.revision, 2)
    assert.equal(pdfContent, 'Batch2Partial')

    // Batch 3 must be rejected with Document revision conflict and must not mutate document.
    const batch3 = await documentBridge.execute({
      action: 'batchEdits',
      runId: 'case-03a-run',
      operationId: 'case-03a-b3',
      edits: [{ tool: 'replace_text', args: { search: 'Batch2Partial', replace: 'Batch3Corrupted' } }],
    }) as { success: boolean; error?: string; revision?: number }
    assert.equal(batch3.success, false)
    assert.match(batch3.error ?? '', /Document revision conflict: expected 1, current 2/)
    assert.equal(batch3.revision, 2)
    assert.equal(pdfContent, 'Batch2Partial')
    assert.equal(replaceCalls, 2)

    documentBridge.endRun('case-03a-run')
    documentBridge.clear()
  }

  // CASE-03b: Normal sub-step failure with unrolled-back mutation on Excel also blocks Batch 3.
  {
    const sheetData: any[][] = [[{ v: 'init', m: 'init' }]]
    const sheets = [{ id: 's1', name: 'Sheet1', status: 1, data: sheetData }]
    const brokenHandle = {
      getAllSheets: () => sheets,
      getSheet: () => sheets[0],
    }
    const workbook = {
      getAllSheets: () => sheets,
      getSheet: () => sheets[0],
      getCellValue: (r: number, c: number, opts?: { type?: string }) => {
        const cell = sheetData[r]?.[c]
        if (!cell) return null
        if (opts?.type === 'f') return cell.f ?? null
        return opts?.type === 'm' ? (cell.m ?? cell.v ?? null) : (cell.v ?? null)
      },
      setCellValue: (r: number, c: number, v: unknown) => {
        while (sheetData.length <= r) sheetData.push([])
        sheetData[r][c] = { v, m: String(v) }
        if (v === 'partial-mut') {
          documentBridge.setExcel(brokenHandle as never, 'case-03b.xlsx')
        }
      },
    }
    documentBridge.setExcel(workbook as never, 'case-03b.xlsx')
    documentBridge.beginRun('case-03b-run', 'case-03b.xlsx')

    const b1 = await documentBridge.execute({
      action: 'setCellValue',
      runId: 'case-03b-run',
      ref: 'A1',
      value: 'b1-ok',
    }) as { success: boolean; revision?: number }
    assert.equal(b1.success, true)
    assert.equal(b1.revision, 1)

    const b2 = await documentBridge.execute({
      action: 'batchEdits',
      runId: 'case-03b-run',
      edits: [
        { tool: 'set_cell_value', args: { ref: 'A1', value: 'partial-mut' } },
        { tool: 'set_cell_value', args: { ref: 'A1', value: 'fails-on-broken-handle' } },
      ],
    }) as { success: boolean; changed?: boolean; rolledBack?: boolean; revision?: number }
    assert.equal(b2.success, false)
    assert.equal(b2.changed, true)
    assert.equal(b2.rolledBack, false)
    assert.equal(b2.revision, 2)
    assert.equal(sheetData[0][0].v, 'partial-mut')

    // Restore working handle on same file; Batch 3 must still hit Document revision conflict.
    documentBridge.setExcel(workbook as never, 'case-03b.xlsx')
    const b3 = await documentBridge.execute({
      action: 'setCellValue',
      runId: 'case-03b-run',
      ref: 'A1',
      value: 'b3-overwrite',
    }) as { success: boolean; error?: string }
    assert.equal(b3.success, false)
    assert.match(b3.error ?? '', /Document revision conflict: expected 1, current 2/)
    assert.equal(sheetData[0][0].v, 'partial-mut')

    documentBridge.endRun('case-03b-run')
    documentBridge.clear()
  }

  // CASE-04: Immediate user edit or Undo within 150ms after Excel Batch 1 changes workbook
  // fingerprint -> state.revision increments 1 -> 2, Batch 2 hits Document revision conflict
  // and preserves the user's edit.
  for (const mode of ['edit', 'undo'] as const) {
    const sheetData: any[][] = [[{ v: 'orig', m: 'orig' }]]
    const sheets = [{ id: 's1', name: 'Sheet1', status: 1, data: sheetData }]
    const workbook = {
      getAllSheets: () => sheets,
      getSheet: () => sheets[0],
      getCellValue: (r: number, c: number, opts?: { type?: string }) => {
        const cell = sheetData[r]?.[c]
        if (!cell) return null
        if (opts?.type === 'f') return cell.f ?? null
        return opts?.type === 'm' ? (cell.m ?? cell.v ?? null) : (cell.v ?? null)
      },
      setCellValue: (r: number, c: number, v: unknown) => {
        while (sheetData.length <= r) sheetData.push([])
        sheetData[r][c] = { v, m: String(v) }
      },
    }

    documentBridge.setExcel(workbook as never, `case-04-${mode}.xlsx`)
    documentBridge.beginRun(`case-04-${mode}-run`, `case-04-${mode}.xlsx`)

    const batch1 = await documentBridge.execute({
      action: 'batchEdits',
      runId: `case-04-${mode}-run`,
      edits: [{ tool: 'set_cell_value', args: { ref: 'A1', value: 'agent-b1' } }],
    }) as { success: boolean; revision?: number }
    assert.equal(batch1.success, true)
    assert.equal(batch1.revision, 1)
    assert.equal(sheetData[0][0].v, 'agent-b1')

    // User immediately edits or presses Ctrl+Z (0ms after Batch 1, well inside old 150ms window).
    const expectedValue = mode === 'undo' ? 'orig' : 'user-fix'
    sheetData[0][0] = { v: expectedValue, m: expectedValue }
    documentBridge.markUserEdit()
    assert.equal(documentBridge.getState().revision, 2)

    const batch2 = await documentBridge.execute({
      action: 'batchEdits',
      runId: `case-04-${mode}-run`,
      edits: [{ tool: 'set_cell_value', args: { ref: 'A1', value: 'agent-b2-overwrite' } }],
    }) as { success: boolean; error?: string; revision?: number }
    assert.equal(batch2.success, false)
    assert.match(batch2.error ?? '', /Document revision conflict: expected 1, current 2/)
    assert.equal(batch2.revision, 2)
    assert.equal(sheetData[0][0].v, expectedValue)

    documentBridge.endRun(`case-04-${mode}-run`)
    documentBridge.clear()
  }

  // Control group: Same-fingerprint FortuneSheet echo after Excel Batch 1 keeps revision at 1
  // and lets Batch 2 succeed; back-to-back batches clear stale expected fingerprint on entry.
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
        return opts?.type === 'm' ? (cell.m ?? cell.v ?? null) : (cell.v ?? null)
      },
      setCellValue: (r: number, c: number, v: unknown) => {
        while (sheetData.length <= r) sheetData.push([])
        sheetData[r][c] = { v, m: String(v) }
      },
    }

    documentBridge.setExcel(workbook as never, 'case-04-control.xlsx')
    documentBridge.beginRun('case-04-control-run', 'case-04-control.xlsx')

    const b1 = await documentBridge.execute({
      action: 'batchEdits',
      runId: 'case-04-control-run',
      edits: [{ tool: 'set_cell_value', args: { ref: 'A1', value: 'agent-1' } }],
    }) as { success: boolean; revision?: number }
    assert.equal(b1.success, true)
    assert.equal(b1.revision, 1)

    // Same-fingerprint FortuneSheet echo (even with volatile UI selection change) is absorbed.
    ;(sheets[0] as Record<string, unknown>).luckysheet_select_save = [{ row: [0, 0], column: [0, 0] }]
    documentBridge.markUserEdit()
    assert.equal(documentBridge.getState().revision, 1)

    // Batch 2 succeeds cleanly.
    const b2 = await documentBridge.execute({
      action: 'batchEdits',
      runId: 'case-04-control-run',
      edits: [{ tool: 'set_cell_value', args: { ref: 'A1', value: 'agent-2' } }],
    }) as { success: boolean; revision?: number }
    assert.equal(b2.success, true)
    assert.equal(b2.revision, 2)

    // Back-to-back Batch 3 without echo from Batch 2: stale fingerprint is cleared on Batch 3 entry.
    const b3 = await documentBridge.execute({
      action: 'batchEdits',
      runId: 'case-04-control-run',
      edits: [{ tool: 'set_cell_value', args: { ref: 'A1', value: 'agent-3' } }],
    }) as { success: boolean; revision?: number }
    assert.equal(b3.success, true)
    assert.equal(b3.revision, 3)

    // Genuine user edit immediately after Batch 3 still bumps revision to 4.
    sheetData[0][0] = { v: 'user-after-b3', m: 'user-after-b3' }
    documentBridge.markUserEdit()
    assert.equal(documentBridge.getState().revision, 4)

    documentBridge.endRun('case-04-control-run')
    documentBridge.clear()
  }

  // Requirement 3: During async PDF executeBatchEdits await, direct markUserEdit() is NOT
  // swallowed by suppressUserRevision; it increments state.revision immediately and blocks Batch 2.
  {
    let releaseStep1!: () => void
    const step1Gate = new Promise<void>((resolve) => {
      releaseStep1 = resolve
    })
    let syncEchoObservedRevision = -1
    let pdfContent = 'PDF alpha beta'
    const pdfAdapter: PdfDocumentBridgeAdapter = {
      async readDocument() {
        return pdfContent
      },
      replaceText(search, replace) {
        // Synchronous callback frame inside adapter invocation still suppresses echo.
        documentBridge.markUserEdit()
        syncEchoObservedRevision = documentBridge.getState().revision
        return (async () => {
          await step1Gate
          pdfContent = pdfContent.replace(search, replace)
          return { success: true, changed: true, replaced: 1, appliedSteps: 1, mutatedBodyPages: [0] }
        })()
      },
    }

    documentBridge.setPdfAdapter(pdfAdapter, 'case-pdf-async.pdf')
    documentBridge.beginRun('case-pdf-async-run', 'case-pdf-async.pdf')

    const batch1Promise = documentBridge.execute({
      action: 'batchEdits',
      runId: 'case-pdf-async-run',
      operationId: 'case-pdf-async-b1',
      edits: [{ tool: 'replace_text', args: { search: 'alpha', replace: 'ALPHA' } }],
    })
    await Promise.resolve()
    await Promise.resolve()

    // Sync echo inside replaceText invocation was suppressed (revision stayed 0).
    assert.equal(syncEchoObservedRevision, 0)

    // User edit arriving during the async await MUST immediately bump state.revision (0 -> 1).
    documentBridge.markUserEdit()
    assert.equal(documentBridge.getState().revision, 1)

    releaseStep1()
    const batch1 = await batch1Promise as { success: boolean; revision?: number }
    assert.equal(batch1.success, true)
    assert.equal(batch1.revision, 2)

    // Because user edited during Batch 1, runRevisions was not fast-forwarded -> Batch 2 conflicts.
    const batch2 = await documentBridge.execute({
      action: 'batchEdits',
      runId: 'case-pdf-async-run',
      operationId: 'case-pdf-async-b2',
      edits: [{ tool: 'replace_text', args: { search: 'beta', replace: 'BETA' } }],
    }) as { success: boolean; error?: string; revision?: number }
    assert.equal(batch2.success, false)
    assert.match(batch2.error ?? '', /Document revision conflict: expected 0, current 2/)
    assert.equal(batch2.revision, 2)

    documentBridge.endRun('case-pdf-async-run')
    documentBridge.clear()
  }
}

async function verifyCase05And06RollbackHistoryIsolation(): Promise<void> {
  // 1. CASE-05 (CodeEditor): Batch 1 -> failed Batch 2 rollback via native undo + redo truncation.
  // Pressing Ctrl+Z once after Batch 2 rollback must undo Batch 1 directly (never revive B2_FAILED_PARTIAL),
  // and Redo must not replay B2_FAILED_PARTIAL.
  {
    type StackEntry = { id: number; before: string; after: string; beforeVer: number; afterVer: number }
    let nextId = 1
    let versionId = 1
    let value = 'INITIAL_CODE'
    let cursor = { lineNumber: 1, column: 1 }
    let past: StackEntry[] = []
    let future: StackEntry[] = []
    let openElement = false
    const sources: string[] = []

    const lines = () => value.split('\n')
    const offsetOf = (line: number, col: number) => {
      const arr = lines()
      let off = 0
      for (let i = 0; i < line - 1; i++) off += arr[i].length + 1
      return off + (col - 1)
    }

    const monacoAdapter: CodeEditorAdapter & { redo: () => void; getStacks: () => { past: number; future: number } } = {
      getValue: () => value,
      getPosition: () => cursor,
      getLineCount: () => lines().length,
      getLineMaxColumn: (ln) => (lines()[ln - 1]?.length ?? 0) + 1,
      pushUndoStop: () => {
        openElement = false
      },
      getAlternativeVersionId: () => versionId,
      captureHistorySnapshot: () => ({
        ids: [...past.map((e) => e.id), ...future.slice().reverse().map((e) => e.id)],
      }),
      truncateRedoToSnapshot: (snapshot) => {
        const snap = snapshot as { ids?: number[] } | null
        if (!snap || !Array.isArray(snap.ids)) return false
        const allowed = new Set(snap.ids)
        future = future.filter((entry) => allowed.has(entry.id))
        return true
      },
      executeEdits: (source, edits) => {
        sources.push(source)
        const before = value
        const beforeVer = versionId
        let next = value
        for (const e of edits) {
          const start = offsetOf(e.range.startLineNumber, e.range.startColumn)
          const end = offsetOf(e.range.endLineNumber, e.range.endColumn)
          next = next.slice(0, start) + e.text + next.slice(end)
        }
        value = next
        versionId += 1
        future = []
        if (openElement && past.length > 0) {
          past[past.length - 1].after = value
          past[past.length - 1].afterVer = versionId
        } else {
          past.push({ id: nextId++, before, after: value, beforeVer, afterVer: versionId })
          openElement = true
        }
      },
      undo: () => {
        openElement = false
        const entry = past.pop()
        if (!entry) return
        value = entry.before
        versionId = entry.beforeVer
        future.push(entry)
      },
      redo: () => {
        openElement = false
        const entry = future.pop()
        if (!entry) return
        value = entry.after
        versionId = entry.afterVer
        past.push(entry)
      },
      setPosition: (pos) => { cursor = { ...pos } },
      revealPositionInCenter: () => {},
      getStacks: () => ({ past: past.length, future: future.length }),
    }

    documentBridge.setPlainText(value, 'case-05-code.ts', 'system')
    documentBridge.setCodeEditor(monacoAdapter, 'case-05-code.ts')

    // Batch 1 succeeds
    const b1 = await documentBridge.execute({
      action: 'batchEdits',
      edits: [
        { tool: 'replace_text', args: { search: 'INITIAL_CODE', replace: 'B1_COMMITTED' } },
      ],
    }) as { success: boolean }
    assert.equal(b1.success, true)
    assert.equal(monacoAdapter.getValue(), 'B1_COMMITTED')

    // Batch 2 partially mutates then fails -> rolled back via native undo + redo truncation
    const b2 = await documentBridge.execute({
      action: 'batchEdits',
      edits: [
        { tool: 'replace_text', args: { search: 'B1_COMMITTED', replace: 'B2_FAILED_PARTIAL' } },
        { tool: 'replace_text', args: { search: 'NON_EXISTENT_SYMBOL', replace: 'X' } },
      ],
    }) as { success: boolean; rolledBack?: boolean; changed?: boolean }
    assert.equal(b2.success, false)
    assert.equal(b2.rolledBack, true)
    assert.equal(b2.changed, false)
    assert.equal(monacoAdapter.getValue(), 'B1_COMMITTED')
    assert.equal(sources.includes('agent-rollback'), false, 'CodeEditor rollback must not push forward agent-rollback edit')
    assert.deepEqual(monacoAdapter.getStacks(), { past: 1, future: 0 }, 'failed Batch 2 must not remain on Redo stack')

    // Redo must be a no-op (must never replay B2_FAILED_PARTIAL)
    monacoAdapter.redo()
    assert.equal(monacoAdapter.getValue(), 'B1_COMMITTED')

    // Single Ctrl+Z must directly undo Batch 1 back to INITIAL_CODE (never revive B2_FAILED_PARTIAL)
    monacoAdapter.undo!()
    assert.equal(monacoAdapter.getValue(), 'INITIAL_CODE')
    documentBridge.clear()
  }

  // 2. CASE-05 (Excel): Batch 1 -> failed Batch 2 rollback via native handleUndo + clearRedoHistory.
  // Pressing Ctrl+Z once after Batch 2 rollback must undo Batch 1 directly (never revive B2_FAILED_PARTIAL).
  {
    const sheetData: any[][] = [[{ v: 'INITIAL_CELL', m: 'INITIAL_CELL' }]]
    const sheets = [{ id: 'sheet-1', name: 'Sheet1', status: 1, data: sheetData }]
    const undoList: Array<{ prev: unknown; next: unknown }> = []
    let redoList: Array<{ prev: unknown; next: unknown }> = []
    let forwardRollbackWrites = 0
    let blockStep2Once = false

    const workbook = {
      isEditingCell: () => {
        if (blockStep2Once) {
          blockStep2Once = false
          return true
        }
        return false
      },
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
        const prev = sheetData[r]?.[c] ? { ...sheetData[r][c] } : null
        const nextCell = typeof v === 'string' && v.startsWith('=')
          ? { f: v, v: 2, m: '2' }
          : { v, m: String(v) }
        undoList.push({ prev, next: nextCell })
        redoList = []
        if (v === 'B1_COMMITTED' && prev?.f === '=1+1') {
          forwardRollbackWrites += 1
        }
        if (v === '=1+1') blockStep2Once = true
        sheetData[r][c] = nextCell
      },
      handleUndo: () => {
        const entry = undoList.pop()
        if (!entry) return
        redoList.push(entry)
        sheetData[0][0] = entry.prev ? { ...(entry.prev as Record<string, unknown>) } : null
      },
      handleRedo: () => {
        const entry = redoList.pop()
        if (!entry) return
        undoList.push(entry)
        sheetData[0][0] = entry.next ? { ...(entry.next as Record<string, unknown>) } : null
      },
      getHistoryDepth: () => ({ undo: undoList.length, redo: redoList.length }),
      clearRedoHistory: () => { redoList = [] },
      trimUndoHistory: (target: number) => { if (undoList.length > target) undoList.length = target },
      calculateFormula: () => {},
    }

    documentBridge.setExcel(workbook as never, 'case-05-excel.xlsx')

    // Batch 1 succeeds
    const b1 = await documentBridge.execute({
      action: 'batchEdits',
      edits: [{ tool: 'set_cell_value', args: { ref: 'A1', value: 'B1_COMMITTED' } }],
    }) as { success: boolean }
    assert.equal(b1.success, true)
    assert.equal(sheetData[0][0].v, 'B1_COMMITTED')

    // Batch 2 writes formula then fails formula guard on step 2 -> rolled back via handleUndo + clearRedoHistory
    const b2 = await documentBridge.execute({
      action: 'batchEdits',
      edits: [
        { tool: 'set_cell_value', args: { ref: 'A1', value: '=1+1' } },
        { tool: 'set_cell_value', args: { ref: 'B1', value: 'BLOCKED_BY_INLINE_EDIT' } },
      ],
    }) as { success: boolean; rolledBack?: boolean; changed?: boolean }
    assert.equal(b2.success, false)
    assert.equal(b2.rolledBack, true)
    assert.equal(b2.changed, false)
    assert.equal(sheetData[0][0].v, 'B1_COMMITTED')
    assert.equal(forwardRollbackWrites, 0, 'Excel rollback must use native handleUndo rather than forward write-back')
    assert.deepEqual(workbook.getHistoryDepth(), { undo: 1, redo: 0 })

    // Redo must be a no-op
    workbook.handleRedo()
    assert.equal(sheetData[0][0].v, 'B1_COMMITTED')

    // Single Ctrl+Z must directly undo Batch 1 back to INITIAL_CELL
    workbook.handleUndo()
    assert.equal(sheetData[0][0].v, 'INITIAL_CELL')
    documentBridge.clear()
  }

  // 3. CASE-06 (Word): Preserve Batch 1 protection boundary (CASE-06-CONTROL) AND clear ProseMirror history$.undone
  // so editor.commands.redo() never replays P2-B2-FAILED (CASE-06-DEFECT).
  {
    class MockBranch {
      static empty = new MockBranch([])
      readonly events: string[][]
      constructor(events: string[][]) {
        this.events = events
      }
      get eventCount(): number {
        return this.events.length
      }
      push(snapshot: string[]): MockBranch {
        return new MockBranch([...this.events, snapshot])
      }
      pop(): { snapshot: string[]; remaining: MockBranch } | null {
        if (this.events.length === 0) return null
        return {
          snapshot: this.events[this.events.length - 1],
          remaining: new MockBranch(this.events.slice(0, -1)),
        }
      }
    }

    class MockHistoryState {
      constructor(
        public done: MockBranch,
        public undone: MockBranch,
        public prevRanges: unknown,
        public prevTime: number,
        public prevComposition: number,
      ) {}
    }

    const makeWordDoc = (paras: string[]) => {
      const blocks = paras.map((text) => ({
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
        textContent: paras.join('\n'),
        forEach(fn: (child: any, offset: number, idx: number) => void) {
          let offset = 0
          for (let i = 0; i < blocks.length; i++) {
            fn(blocks[i], offset, i)
            offset += blocks[i].nodeSize
          }
        },
      }
    }

    let paragraphs = ['P1-B1']
    let historyState = new MockHistoryState(MockBranch.empty.push([]), MockBranch.empty, null, 0, -1)

    const wordEditor = {
      state: {
        get doc() { return makeWordDoc(paragraphs) },
        selection: { from: 1, to: 1 },
        get history$() { return historyState },
        get tr() {
          const metas = new Map<string, any>()
          return {
            setMeta(key: string, val: any) {
              metas.set(key, val)
              return this
            },
            getMeta(key: string) {
              return metas.get(key)
            },
          }
        },
      },
      view: {
        dispatch(tr: { getMeta: (k: string) => any }) {
          const histMeta = tr.getMeta('history$')
          if (histMeta?.historyState) {
            historyState = histMeta.historyState
          } else if (tr.getMeta('closeHistory$')) {
            historyState = new MockHistoryState(historyState.done, historyState.undone, null, 0, -1)
          }
        },
      },
      commands: {
        insertContentAt(_pos: number, html: string) {
          const plain = html.replace(/<[^>]+>/g, '')
          historyState = new MockHistoryState(historyState.done.push([...paragraphs]), MockBranch.empty, null, Date.now(), -1)
          paragraphs = [...paragraphs, plain]
        },
        insertContent(html: string) {
          const plain = html.replace(/<[^>]+>/g, '')
          historyState = new MockHistoryState(historyState.done.push([...paragraphs]), MockBranch.empty, null, Date.now(), -1)
          paragraphs = [...paragraphs, plain]
        },
        setTextSelection() {},
        undo() {
          const popped = historyState.done.pop()
          if (!popped) return false
          const current = [...paragraphs]
          paragraphs = popped.snapshot
          historyState = new MockHistoryState(popped.remaining, historyState.undone.push(current), null, 0, -1)
          return true
        },
        redo() {
          const popped = historyState.undone.pop()
          if (!popped) return false
          const current = [...paragraphs]
          paragraphs = popped.snapshot
          historyState = new MockHistoryState(historyState.done.push(current), popped.remaining, null, 0, -1)
          return true
        },
      },
    }

    documentBridge.setWord({ activeEditor: wordEditor } as never, 'case-06-word.docx')

    // Batch 2 inserts P2-B2-FAILED then fails on step 2
    const b2 = await documentBridge.execute({
      action: 'batchEdits',
      edits: [
        { tool: 'insert_text', args: { text: 'P2-B2-FAILED', position: 'end' } },
        { tool: 'replace_text', args: { search: 'NON_EXISTENT_PHRASE', replace: 'X' } },
      ],
    }) as { success: boolean; rolledBack?: boolean; changed?: boolean }
    assert.equal(b2.success, false)
    assert.equal(b2.rolledBack, true)
    assert.equal(b2.changed, false)
    // CASE-06-CONTROL: Batch 1 ('P1-B1') is preserved and undo depth for Batch 1 stays 1.
    assert.deepEqual(paragraphs, ['P1-B1'])
    assert.equal(historyState.done.eventCount, 1)
    // CASE-06-DEFECT fixed: Redo stack is empty, so redo() does NOT replay P2-B2-FAILED.
    assert.equal(historyState.undone.eventCount, 0)
    assert.equal(wordEditor.commands.redo(), false)
    assert.deepEqual(paragraphs, ['P1-B1'])

    documentBridge.clear()
  }

  // 4. PDF adapter undoSteps passes { discardRedo: true, rollbackActiveBatch: true } and stops after 1 call when batchRolledBack === true.
  {
    const undoArgs: Array<{ discardRedo?: boolean; rollbackActiveBatch?: boolean } | undefined> = []
    const compoundClient = {
      async undo(opts?: { discardRedo?: boolean; rollbackActiveBatch?: boolean }) {
        undoArgs.push(opts)
        return { annotations: [], canUndo: true, canRedo: false, dirty: true, batchRolledBack: true }
      },
    } as unknown as MuPdfWorkerClient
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
    const adapter = createPdfBridgeAdapter(() => ({
      filePath: 'compound-rollback.pdf',
      pages: [{ index: 0, width: 612, height: 792 }],
      canAnnotate: true,
      clientRef: { current: compoundClient },
      pagesRef: { current: [{ index: 0, width: 612, height: 792 }] },
      currentPageRef: { current: 1 },
      annotationsRef: { current: [] },
      editEpochRef: { current: 1 },
      queuedEditsRef: { current: 0 },
      mutationQueueRef: { current: Promise.resolve() },
      bodyEditedPagesRef: { current: new Set() },
      forcedRerenderRef: { current: new Set() },
      textLayersRef: { current: new Map() },
      setTextLayerVersion: () => {},
      setRenderDispatchTick: () => {},
      applyMutationResult: () => {},
      eligibleFontFaces: [fallbackFace],
      selectFontFace: () => fallbackFace,
      upsertText: async () => ({ annotations: [], canUndo: true, canRedo: false, dirty: true }),
      withWorkerTextFonts: async (_o, _r, apply) => apply(undefined, undefined),
    }))

    const undone = await adapter.undoSteps!(3, [])
    assert.equal(undone, true)
    assert.equal(undoArgs.length, 1, 'compound batch rollback must undo once instead of over-undoing into Batch 1')
    assert.deepEqual(undoArgs[0], { discardRedo: true, rollbackActiveBatch: true })
  }
}

async function verifyPdfPageCacheBudgetOutlineAndLocate(): Promise<void> {
  const totalPages = 120
  const pages = Array.from({ length: totalPages }, (_, index) => ({
    index,
    width: 612,
    height: 792,
  }))
  const perPageBody = (pageNum: number): string => {
    const repeated = `Section ${pageNum} analysis paragraph with deterministic content for budget testing. `.repeat(60)
    return `Page ${pageNum} Heading\n${repeated}\nMARKER_PAGE_${pageNum}_END`
  }

  const extractCalls: Array<{ startPage?: number; endPage?: number; search?: string }> = []
  let outlineCalls = 0
  const searchCalls: Array<{ query: string; startPage?: number; endPage?: number }> = []
  const locatedRegions: Array<{ page: number; bbox?: PdfNormalizedRect; rects?: PdfNormalizedRect[] }> = []

  const mockOutline = [
    {
      title: 'Chapter 1: Overview',
      pageIndex: 0,
      children: [{ title: '1.1 Executive Summary', pageIndex: 1, children: [] }],
    },
    {
      title: 'Chapter 9: Deep Dive',
      pageIndex: 90,
      children: [{ title: '9.7 Critical Clause', pageIndex: 96, children: [] }],
    },
  ]

  const mockClient = {
    async extractText(options?: { startPage?: number; endPage?: number; search?: string }): Promise<string> {
      extractCalls.push({ ...options })
      const start = Math.max(1, options?.startPage ?? 1)
      const end = Math.min(totalPages, options?.endPage ?? totalPages)
      const sections: string[] = []
      for (let p = start; p <= end; p += 1) {
        sections.push(`--- Page ${p} / ${totalPages} ---\n${perPageBody(p)}`)
      }
      return `[PDF Document: pages ${start}-${end} of ${totalPages}]\n\n${sections.join('\n\n')}`
    },
    async loadOutline() {
      outlineCalls += 1
      return mockOutline
    },
    async searchText(query: string, options?: { startPage?: number; endPage?: number; maxHits?: number }) {
      searchCalls.push({ query, startPage: options?.startPage, endPage: options?.endPage })
      if (query === 'MARKER_PAGE_97_END' && (!options?.startPage || (options.startPage <= 97 && (options.endPage ?? totalPages) >= 97))) {
        return {
          query,
          matches: [
            {
              pageIndex: 96,
              rects: [{ x: 0.12, y: 0.64, width: 0.31, height: 0.03 }],
            },
          ],
          truncated: false,
          hasSelectableText: true,
        }
      }
      return {
        query,
        matches: [],
        truncated: false,
        hasSelectableText: true,
      }
    },
  } as unknown as MuPdfWorkerClient

  const editEpochRef = { current: 1 }
  const cachedExtractRef: { current: PdfCachedExtractEntry | null } = { current: null }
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

  const adapter = createPdfBridgeAdapter(
    () => ({
      filePath: 'large-120-pages.pdf',
      pages,
      canAnnotate: true,
      clientRef: { current: mockClient },
      pagesRef: { current: pages },
      currentPageRef: { current: 1 },
      annotationsRef: { current: [] },
      editEpochRef,
      queuedEditsRef: { current: 0 },
      mutationQueueRef: { current: Promise.resolve() },
      bodyEditedPagesRef: { current: new Set() },
      forcedRerenderRef: { current: new Set() },
      textLayersRef: { current: new Map() },
      setTextLayerVersion: () => {},
      setRenderDispatchTick: () => {},
      applyMutationResult: () => {},
      eligibleFontFaces: [fallbackFace],
      selectFontFace: () => fallbackFace,
      upsertText: async () => ({ annotations: [], canUndo: true, canRedo: false, dirty: true }),
      withWorkerTextFonts: async (_o, _r, apply) => apply(undefined, undefined),
      locateRegion: (target) => {
        locatedRegions.push(target)
      },
    }),
    cachedExtractRef,
  )

  documentBridge.setPdfAdapter(adapter, 'large-120-pages.pdf')

  // 1. Default read of 120-page PDF stays strictly <= 160 KiB, returns outline summary,
  //    complete pages (no mid-page silent slicing), and explicit nextSuggestedRange + docVersion.
  const defaultRead = await documentBridge.execute({ action: 'readDocument' }) as {
    success: boolean
    content: string
    truncated: boolean
    returnedPageRange: [number, number]
    totalPages: number
    nextSuggestedRange: [number, number]
    outline: Array<{ title: string; page: number | null }>
    docVersion: string
  }
  assert.equal(defaultRead.success, true)
  assert.equal(defaultRead.truncated, true)
  assert.equal(defaultRead.totalPages, 120)
  assert.equal(defaultRead.returnedPageRange[0], 1)
  assert.ok(defaultRead.returnedPageRange[1] >= 1 && defaultRead.returnedPageRange[1] <= 10)
  const returnedEnd = defaultRead.returnedPageRange[1]
  assert.deepEqual(defaultRead.nextSuggestedRange, [returnedEnd + 1, Math.min(120, returnedEnd + 10)])
  assert.ok(Array.isArray(defaultRead.outline) && defaultRead.outline.length === 2)
  assert.equal(defaultRead.outline[0].page, 1)
  assert.equal(defaultRead.outline[1].page, 91)
  assert.ok(defaultRead.content.includes('[PDF Outline]'))
  assert.ok(defaultRead.content.includes(`MARKER_PAGE_${returnedEnd}_END`), 'returned pages must not be sliced mid-page')
  assert.ok(utf8ByteLength(JSON.stringify(defaultRead)) <= PDF_SLICE_SAFE_BYTES, 'serialized JSON payload must stay within 160 KiB safe budget')
  assert.ok(outlineCalls >= 1)
  const initialDocVersion = defaultRead.docVersion
  assert.ok(initialDocVersion.length > 0)

  // 2. Ranged query startPage=91, endPage=100 populates page-level cache; second query hits cache
  //    with 0 additional extractText calls; incrementing editEpochRef immediately invalidates cache.
  const callsBeforeRange = extractCalls.length
  const rangeFirst = await documentBridge.execute({
    action: 'readDocument',
    startPage: 91,
    endPage: 100,
  }) as {
    success: boolean
    content: string
    returnedPageRange: [number, number]
    truncated: boolean
    docVersion: string
  }
  assert.equal(rangeFirst.success, true)
  assert.deepEqual(rangeFirst.returnedPageRange, [91, 100])
  assert.equal(rangeFirst.truncated, false)
  assert.ok(rangeFirst.content.includes('MARKER_PAGE_97_END'))
  assert.equal(extractCalls.length, callsBeforeRange + 1)

  const rangeSecond = await documentBridge.execute({
    action: 'readDocument',
    startPage: 91,
    endPage: 100,
  }) as { success: boolean; content: string }
  assert.equal(rangeSecond.success, true)
  assert.equal(extractCalls.length, callsBeforeRange + 1, 'second query for pages 91-100 must hit page-level cache')

  editEpochRef.current += 1
  const rangeAfterEdit = await documentBridge.execute({
    action: 'readDocument',
    startPage: 91,
    endPage: 100,
  }) as { success: boolean; docVersion: string }
  assert.equal(rangeAfterEdit.success, true)
  assert.equal(extractCalls.length, callsBeforeRange + 2, 'incrementing editEpochRef must invalidate page-level cache')
  assert.notEqual(rangeAfterEdit.docVersion, initialDocVersion)
  const updatedDocVersion = rangeAfterEdit.docVersion

  // Out-of-bounds page and 0-hit search return structured NOT_FOUND without fabricating success.
  const outOfBoundsRead = await documentBridge.execute({
    action: 'readDocument',
    startPage: 121,
    endPage: 125,
  }) as { success: boolean; code?: string }
  assert.equal(outOfBoundsRead.success, false)
  assert.equal(outOfBoundsRead.code, 'NOT_FOUND')

  const zeroHitSearch = await documentBridge.execute({
    action: 'readDocument',
    startPage: 91,
    endPage: 100,
    search: 'NON_EXISTENT_PHRASE_XYZ',
  }) as { success: boolean; code?: string }
  assert.equal(zeroHitSearch.success, false)
  assert.equal(zeroHitSearch.code, 'NOT_FOUND')

  // 3. getOutline, searchMatches, and locateDetailed/locate on page 97 with bbox/searchText + boundary checks.
  const outlineNodes = await adapter.getOutline!()
  assert.equal(outlineNodes.length, 2)
  assert.equal(outlineNodes[1].children[0].page, 97)

  const matches = await adapter.searchMatches!('MARKER_PAGE_97_END', { startPage: 91, endPage: 100 })
  assert.equal(matches.length, 1)
  assert.equal(matches[0].page, 97)
  assert.deepEqual(matches[0].bbox, { x: 0.12, y: 0.64, width: 0.31, height: 0.03 })
  assert.ok(matches[0].snippet.includes('MARKER_PAGE_97_END'))

  const cursorEvents: DocumentEvent[] = []
  const unsubscribe = documentBridge.subscribeDocumentEvents((event) => {
    if (event.type === 'cursor-moved') {
      cursorEvents.push(event)
    }
  })

  const bboxLocate = await documentBridge.locateDetailed({
    filePath: 'large-120-pages.pdf',
    engine: 'pdf',
    position: { page: 97 },
    bbox: { x: 0.12, y: 0.64, width: 0.31, height: 0.03 },
    docVersion: updatedDocVersion,
  })
  assert.equal(bboxLocate.ok, true)
  assert.equal(bboxLocate.page, 97)
  assert.deepEqual(bboxLocate.bbox, { x: 0.12, y: 0.64, width: 0.31, height: 0.03 })
  assert.equal(locatedRegions.length, 1)
  assert.equal(locatedRegions[0].page, 97)
  assert.deepEqual(locatedRegions[0].bbox, { x: 0.12, y: 0.64, width: 0.31, height: 0.03 })
  assert.equal(cursorEvents.length, 1)
  assert.deepEqual(cursorEvents[0].bbox, { x: 0.12, y: 0.64, width: 0.31, height: 0.03 })

  const searchLocate = await documentBridge.locateDetailed({
    filePath: 'large-120-pages.pdf',
    engine: 'pdf',
    position: { page: 97 },
    searchText: 'MARKER_PAGE_97_END',
    docVersion: updatedDocVersion,
  })
  assert.equal(searchLocate.ok, true)
  assert.equal(searchLocate.page, 97)
  assert.deepEqual(searchLocate.bbox, { x: 0.12, y: 0.64, width: 0.31, height: 0.03 })
  assert.equal(locatedRegions.length, 2)
  assert.ok(searchCalls.some((c) => c.query === 'MARKER_PAGE_97_END' && c.startPage === 97 && c.endPage === 97))

  const outOfBoundsLocate = await documentBridge.locateDetailed({
    filePath: 'large-120-pages.pdf',
    engine: 'pdf',
    position: { page: 121 },
    docVersion: updatedDocVersion,
  })
  assert.equal(outOfBoundsLocate.ok, false)
  assert.equal(outOfBoundsLocate.code, 'NOT_FOUND')

  const staleVersionLocate = await documentBridge.locateDetailed({
    filePath: 'large-120-pages.pdf',
    engine: 'pdf',
    position: { page: 97 },
    bbox: { x: 0.12, y: 0.64, width: 0.31, height: 0.03 },
    docVersion: initialDocVersion,
  })
  assert.equal(staleVersionLocate.ok, false)
  assert.equal(staleVersionLocate.code, 'STALE_VERSION')
  assert.equal(locatedRegions.length, 2, 'stale locate must not trigger region scroll/highlight')

  unsubscribe()
  documentBridge.clear()
}

async function verifyWordStructureCacheAndDuplicateParagraphLocate(): Promise<void> {
  interface TestTextNode {
    isText: true
    text: string
    marks: Array<{ type: string }>
    nodeSize: number
  }
  interface TestBlockNode {
    type: { name: string }
    attrs?: Record<string, unknown>
    isTextblock?: boolean
    children: Array<TestTextNode | TestBlockNode>
    childCount: number
    nodeSize: number
    forEach: (fn: (child: TestTextNode | TestBlockNode, offset: number, idx: number) => void) => void
  }
  const mkText = (text: string): TestTextNode => ({
    isText: true,
    text,
    marks: [],
    nodeSize: text.length,
  })
  const mkNode = (
    name: string,
    children: Array<TestTextNode | TestBlockNode>,
    attrs?: Record<string, unknown>,
    isTextblock = false,
  ): TestBlockNode => {
    const inner = children.reduce((acc, c) => acc + c.nodeSize, 0)
    return {
      type: { name },
      attrs,
      isTextblock,
      children,
      childCount: children.length,
      nodeSize: inner + 2,
      forEach(fn) {
        let offset = 0
        for (let i = 0; i < this.children.length; i += 1) {
          fn(this.children[i]!, offset, i)
          offset += this.children[i]!.nodeSize
        }
      },
    }
  }
  const mkDoc = (nodes: TestBlockNode[]) => {
    const size = nodes.reduce((acc, n) => acc + n.nodeSize, 0)
    return {
      childCount: nodes.length,
      content: { size },
      textContent: '',
      forEach(fn: (child: TestBlockNode, offset: number, idx: number) => void) {
        let offset = 0
        for (let i = 0; i < nodes.length; i += 1) {
          fn(nodes[i]!, offset, i)
          offset += nodes[i]!.nodeSize
        }
      },
    }
  }

  // Build a 732-block Word document with 6 identical duplicate paragraphs,
  // including the 1st at P96 and the 5th at P584 (split across multiple runs).
  const duplicateSlots = new Set([96, 196, 312, 448, 584, 690])
  const duplicateText = '本条款适用于所有受监管的数据处理节点，变更前须经安全架构委员会复核。'
  const buildNodes = (extraIntroParagraphs: number): TestBlockNode[] => {
    const nodes: TestBlockNode[] = []
    nodes.push(mkNode('heading', [mkText('第 1 章 总则')], { level: 1 }, true))
    for (let k = 0; k < extraIntroParagraphs; k += 1) {
      nodes.push(mkNode('paragraph', [mkText(`新增引言段落 #${k + 1}`)], {}, true))
    }
    for (let blockIdx = 2; blockIdx <= 732; blockIdx += 1) {
      if (blockIdx % 100 === 1) {
        const ch = Math.floor(blockIdx / 100) + 1
        nodes.push(mkNode('heading', [mkText(`第 ${ch} 章 专项规范`)], { level: 1 }, true))
      } else if (duplicateSlots.has(blockIdx)) {
        // Split across 2 text runs (cross-<span> scenario)
        nodes.push(
          mkNode(
            'paragraph',
            [
              mkText('本条款适用于所有受监管的数据处理节点，'),
              mkText('变更前须经安全架构委员会复核。'),
            ],
            {},
            true,
          ),
        )
      } else {
        nodes.push(mkNode('paragraph', [mkText(`唯一业务正文块 #${blockIdx}`)], {}, true))
      }
    }
    return nodes
  }

  const baseDoc = mkDoc(buildNodes(0))
  const baseIndex = buildWordStructureIndex(baseDoc)
  const p96 = baseIndex.blocks[95]!
  const p584 = baseIndex.blocks[583]!
  assert.equal(p96.blockIndex, 96)
  assert.equal(p584.blockIndex, 584)
  assert.equal(p96.text, duplicateText)
  assert.equal(p584.text, duplicateText)
  assert.equal(p96.occurrence, 1)
  assert.equal(p584.occurrence, 5)
  assert.notEqual(p96.contextHash, p584.contextHash)
  assert.notEqual(p96.from, p584.from)

  const editor = {
    state: { doc: baseDoc, selection: { from: 1, to: 1 } },
    view: {
      dispatch: () => {
        throw new Error('locate must never dispatch a ProseMirror transaction')
      },
    },
    commands: {},
  }

  documentBridge.clear()
  wordStructureIndexCache.clear()
  wordStructureIndexCache.resetStats()
  documentBridge.setWord(
    { activeEditor: editor } as unknown as Parameters<typeof documentBridge.setWord>[0],
    '/mock/dup-732.docx',
  )

  const locateEvents: DocumentEvent[] = []
  const unsub = documentBridge.subscribeDocumentEvents((ev) => {
    if (ev.type === 'cursor-moved') {
      locateEvents.push(ev)
    }
  })

  try {
    const initialRev = documentBridge.getState().revision
    const initialGen = documentBridge.getDocumentGeneration()

    // 1. Locate 5th duplicate P584 by stableRef -> must hit P584 exact (from, to), NOT P96.
    const byStableRef = await documentBridge.locate({
      filePath: '/mock/dup-732.docx',
      engine: 'superdoc',
      docVersion: { filePath: '/mock/dup-732.docx', documentGeneration: initialGen, revision: initialRev },
      stableRef: {
        headingPath: p584.headingPath,
        occurrence: p584.occurrence,
        contextHash: p584.contextHash,
      },
      searchText: '安全架构委员会复核',
    })
    assert.equal(byStableRef, true)
    assert.equal(locateEvents.length, 1)
    const ev1 = locateEvents[0]!
    assert.equal(ev1.position?.blockIndex, 584)
    assert.ok(
      (ev1.position?.offset ?? 0) >= p584.from && (ev1.position?.offset ?? 0) < p584.to,
      `expected offset inside P584 [${p584.from}, ${p584.to}], got ${ev1.position?.offset}`,
    )
    assert.notEqual(ev1.position?.offset, p96.from, 'must not mis-locate to first duplicate P96')
    assert.equal(documentBridge.getState().revision, initialRev, 'locate must not bump revision')

    // 2. Locate P584 by blockIndex -> must also hit P584 exact (from, to).
    const byBlockIndex = await documentBridge.locate({
      filePath: '/mock/dup-732.docx',
      engine: 'superdoc',
      blockIndex: 584,
      searchText: duplicateText,
    })
    assert.equal(byBlockIndex, true)
    assert.equal(locateEvents.length, 2)
    assert.equal(locateEvents[1]!.position?.offset, p584.from)
    assert.equal(locateEvents[1]!.position?.endOffset, p584.to)

    // 3. Insert 2 paragraphs in Chapter 1, bump revision via markUserEdit().
    editor.state.doc = mkDoc(buildNodes(2))
    documentBridge.markUserEdit()
    assert.equal(documentBridge.getState().revision, initialRev + 1)

    // 3a. Calling locate with old docVersion MUST return STALE_VERSION and emit no event.
    const staleByVersion = await documentBridge.locate({
      filePath: '/mock/dup-732.docx',
      engine: 'superdoc',
      docVersion: { filePath: '/mock/dup-732.docx', documentGeneration: initialGen, revision: initialRev },
      blockIndex: 584,
      searchText: duplicateText,
    })
    assert.equal(staleByVersion, 'STALE_VERSION')
    assert.equal(locateEvents.length, 2)

    // 3b. Calling locate with drifted blockIndex 584 (now shifted to 586) MUST return STALE_VERSION.
    const staleByDrift = await documentBridge.locate({
      filePath: '/mock/dup-732.docx',
      engine: 'superdoc',
      blockIndex: 584,
      searchText: duplicateText,
    })
    assert.equal(staleByDrift, 'STALE_VERSION')
    assert.equal(locateEvents.length, 2)

    // 3c. Calling locate with nonexistent blockIndex returns NOT_FOUND.
    const missing = await documentBridge.locate({
      filePath: '/mock/dup-732.docx',
      engine: 'superdoc',
      blockIndex: 9999,
    })
    assert.equal(missing, 'NOT_FOUND')

    // 4. Read-only ProseMirror decoration helper must use setProps without dispatch.
    let dispatchCount = 0
    let activeDecorationsProp: ((state: unknown) => unknown) | undefined
    const createdDecorations: Array<{ kind: string; from: number; to: number }> = []
    const fakeDecorationApi = {
      Decoration: {
        inline: (from: number, to: number, attrs: Record<string, string>) => {
          createdDecorations.push({ kind: 'inline', from, to })
          return { kind: 'inline', from, to, attrs }
        },
        node: (from: number, to: number, attrs: Record<string, string>) => {
          createdDecorations.push({ kind: 'node', from, to })
          return { kind: 'node', from, to, attrs }
        },
      },
      DecorationSet: {
        empty: { empty: true },
        create: (_doc: unknown, decos: unknown[]) => ({ decos }),
      },
    }
    const fakeView = {
      state: { doc: { content: { size: baseDoc.content.size } } },
      props: { decorations: undefined as ((state: unknown) => unknown) | undefined },
      dispatch: () => {
        dispatchCount += 1
      },
      setProps: (props: { decorations?: (state: unknown) => unknown }) => {
        activeDecorationsProp = props.decorations
        fakeView.props.decorations = props.decorations
      },
    }
    const appliedInline = applyProseMirrorLocateDecoration(
      fakeView,
      { from: p584.from, to: p584.to, blockKind: 'paragraph' },
      fakeDecorationApi,
    )
    assert.equal(appliedInline, true)
    assert.equal(dispatchCount, 0, 'read-only highlight must never dispatch a ProseMirror transaction')
    assert.ok(typeof activeDecorationsProp === 'function')
    activeDecorationsProp!(fakeView.state)
    assert.deepEqual(createdDecorations[0], { kind: 'inline', from: p584.from, to: p584.to })

    const appliedTable = applyProseMirrorLocateDecoration(
      fakeView,
      { from: 100, to: 220, blockKind: 'table' },
      fakeDecorationApi,
    )
    assert.equal(appliedTable, true)
    activeDecorationsProp!(fakeView.state)
    assert.deepEqual(createdDecorations[1], { kind: 'node', from: 100, to: 220 })

    clearProseMirrorLocateDecoration(fakeView)
    assert.equal(activeDecorationsProp, undefined)
    assert.equal(dispatchCount, 0)
  } finally {
    unsub()
    documentBridge.clear()
  }
}

async function verifyExcelWorkbookCacheRangeSlicingAndByteBudget(): Promise<void> {
  clearExcelWorkbookIndexCache()
  assert.ok(
    getRegisteredCacheParticipantIds().includes('excelWorkbookIndexCache'),
    'excelWorkbookIndexCache must register with cache-lifecycle eviction',
  )

  // Unit-check parseRangeRef
  const parsedStandard = parseRangeRef('A1845:T1860')
  assert.deepEqual(parsedStandard, {
    sheet: undefined,
    startRow: 1844,
    endRow: 1859,
    startCol: 0,
    endCol: 19,
    ref: 'A1845:T1860',
  })
  const parsedQualified = parseRangeRef("'Q3_Ledger'!$T$1860:$A$1845")
  assert.deepEqual(parsedQualified, {
    sheet: 'Q3_Ledger',
    startRow: 1844,
    endRow: 1859,
    startCol: 0,
    endCol: 19,
    ref: 'A1845:T1860',
  })
  assert.equal(parseRangeRef('not-a-range'), null)

  // 1 & 2. 5-sheet x 2500-row workbook: second read hits ExcelWorkbookIndexCache
  // without scanning the other 4 sheets; range A1845:T1860 reaches row 1850.
  const sheetNames = ['Overview', 'Q1_Ledger', 'Q2_Ledger', 'Q3_Ledger', 'Q4_Ledger']
  const rowCounts = 2500
  const colCounts = 20
  const dataReadCounts = new Map<string, number>()

  const backingMatrices = new Map<string, Array<Array<{ v: string | number; m: string }>>>()
  for (const name of sheetNames) {
    dataReadCounts.set(name, 0)
    const rows: Array<Array<{ v: string | number; m: string }>> = []
    const headerRow: Array<{ v: string | number; m: string }> = []
    for (let c = 0; c < colCounts; c += 1) {
      headerRow.push({ v: `Col_${c + 1}`, m: `Col_${c + 1}` })
    }
    rows.push(headerRow)
    for (let r = 1; r < rowCounts; r += 1) {
      const row: Array<{ v: string | number; m: string }> = []
      for (let c = 0; c < colCounts; c += 1) {
        if (name === 'Q3_Ledger' && r === 1849 && c === 0) {
          row.push({ v: 'TARGET-ROW-1850-Q3', m: 'TARGET-ROW-1850-Q3' })
        } else {
          const val = `${name}_R${r + 1}_C${c + 1}`
          row.push({ v: val, m: val })
        }
      }
      rows.push(row)
    }
    backingMatrices.set(name, rows)
  }

  const instrumentedSheets = sheetNames.map((name, idx) => {
    const sheetObj: Record<string, unknown> = {
      id: `s_${idx}`,
      name,
      status: idx === 0 ? 1 : 0,
    }
    Object.defineProperty(sheetObj, 'data', {
      enumerable: true,
      get() {
        dataReadCounts.set(name, (dataReadCounts.get(name) ?? 0) + 1)
        return backingMatrices.get(name)
      },
    })
    return sheetObj
  })

  const fiveSheetWorkbook = {
    getAllSheets: () => instrumentedSheets,
    getSheet: () => instrumentedSheets[0],
    getCellValue: (r: number, c: number, opts?: { id?: string; type?: string }) => {
      const idx = opts?.id ? Number.parseInt(opts.id.replace('s_', ''), 10) : 0
      const matrix = backingMatrices.get(sheetNames[idx] ?? 'Overview')
      const cell = matrix?.[r]?.[c]
      if (!cell) {
        return null
      }
      if (opts?.type === 'm') {
        return cell.m
      }
      return cell.v
    },
    setCellValue: (r: number, c: number, value: unknown, opts?: { id?: string }) => {
      const idx = opts?.id ? Number.parseInt(opts.id.replace('s_', ''), 10) : 0
      const matrix = backingMatrices.get(sheetNames[idx] ?? 'Overview')
      if (!matrix) {
        return
      }
      while (matrix.length <= r) {
        matrix.push([])
      }
      matrix[r][c] = { v: String(value), m: String(value) }
    },
  }

  documentBridge.setExcel(fiveSheetWorkbook as never, 'multi-sheet-ledger.xlsx')
  documentBridge.beginRun('excel-cache-run', 'multi-sheet-ledger.xlsx')

  // First read builds workbook metadata cache across all 5 sheets.
  const firstRead = await documentBridge.execute({
    action: 'readDocument',
    runId: 'excel-cache-run',
    sheet: 'Overview',
    startRow: 1,
    endRow: 5,
  }) as {
    success: boolean
    activeSheet: string
    returnedRange: string
    totalUsedRange: string
    docVersion: string
    sheets: Array<{ name: string; index: number; rowCount: number; colCount: number; headerRowPreview: string[] }>
  }
  assert.equal(firstRead.success, true)
  assert.equal(firstRead.activeSheet, 'Overview')
  assert.equal(firstRead.returnedRange, 'A1:T5')
  assert.equal(firstRead.totalUsedRange, 'A1:T2500')
  assert.equal(firstRead.sheets.length, 5)
  assert.equal(firstRead.sheets[3].name, 'Q3_Ledger')
  assert.equal(firstRead.sheets[3].index, 3)
  assert.equal(firstRead.sheets[3].rowCount, 2500)
  assert.equal(firstRead.sheets[3].colCount, 20)
  assert.equal(firstRead.sheets[3].headerRowPreview[0], 'Col_1')
  assert.ok(excelWorkbookIndexCache.size >= 1)

  // Reset scan counters and read Q3_Ledger A1845:T1860 — must hit cache and NEVER scan the other 4 sheets.
  for (const name of sheetNames) {
    dataReadCounts.set(name, 0)
  }
  const secondRead = await documentBridge.execute({
    action: 'readDocument',
    runId: 'excel-cache-run',
    sheet: 'Q3_Ledger',
    range: 'A1845:T1860',
  }) as {
    success: boolean
    activeSheet: string
    content: string
    returnedRange: string
    totalUsedRange: string
    docVersion: string
    truncated: boolean
  }
  assert.equal(secondRead.success, true)
  assert.equal(secondRead.activeSheet, 'Q3_Ledger')
  assert.equal(secondRead.returnedRange, 'A1845:T1860')
  assert.equal(secondRead.totalUsedRange, 'A1:T2500')
  assert.equal(secondRead.truncated, false)
  assert.match(secondRead.content, /TARGET-ROW-1850-Q3/)
  assert.equal(dataReadCounts.get('Overview'), 0, 'cached read must not scan Overview')
  assert.equal(dataReadCounts.get('Q1_Ledger'), 0, 'cached read must not scan Q1_Ledger')
  assert.equal(dataReadCounts.get('Q2_Ledger'), 0, 'cached read must not scan Q2_Ledger')
  assert.equal(dataReadCounts.get('Q4_Ledger'), 0, 'cached read must not scan Q4_Ledger')
  assert.ok((dataReadCounts.get('Q3_Ledger') ?? 0) > 0, 'target sheet Q3_Ledger should be read')

  // Nonexistent sheet and out-of-bounds range must return structured NOT_FOUND (never silent fallback).
  const missingSheet = await documentBridge.execute({
    action: 'readDocument',
    runId: 'excel-cache-run',
    sheet: 'NonExistentSheet',
  }) as { success: boolean; code?: string; error?: string }
  assert.equal(missingSheet.success, false)
  assert.equal(missingSheet.code, 'NOT_FOUND')
  assert.match(missingSheet.error ?? '', /NOT_FOUND/)
  assert.match(missingSheet.error ?? '', /SHEET_NOT_FOUND/)

  const outOfBoundsRange = await documentBridge.execute({
    action: 'readDocument',
    runId: 'excel-cache-run',
    sheet: 'Q3_Ledger',
    range: 'A3000:T3010',
  }) as { success: boolean; code?: string; error?: string; totalUsedRange?: string }
  assert.equal(outOfBoundsRange.success, false)
  assert.equal(outOfBoundsRange.code, 'NOT_FOUND')
  assert.match(outOfBoundsRange.error ?? '', /NOT_FOUND/)
  assert.equal(outOfBoundsRange.totalUsedRange, 'A1:T2500')

  // 4. Mutating a cell increments revision and immediately invalidates old cache version.
  const revBeforeMutation = documentBridge.getState().revision
  const cellWrite = await documentBridge.execute({
    action: 'setCellValue',
    runId: 'excel-cache-run',
    sheet: 'Q3_Ledger',
    ref: 'A2501',
    value: 'NEW-ROW-2501',
  }) as { success: boolean; revision: number }
  assert.equal(cellWrite.success, true)
  assert.equal(cellWrite.revision, revBeforeMutation + 1)

  for (const name of sheetNames) {
    dataReadCounts.set(name, 0)
  }
  const postEditRead = await documentBridge.execute({
    action: 'readDocument',
    runId: 'excel-cache-run',
    sheet: 'Q3_Ledger',
    range: 'A2500:B2501',
  }) as {
    success: boolean
    content: string
    totalUsedRange: string
    docVersion: string
  }
  assert.equal(postEditRead.success, true)
  assert.equal(postEditRead.totalUsedRange, 'A1:T2501')
  assert.notEqual(postEditRead.docVersion, secondRead.docVersion)
  assert.match(postEditRead.content, /NEW-ROW-2501/)
  // Rebuild occurred after revision bump, so Overview was scanned once to refresh index.
  assert.ok((dataReadCounts.get('Overview') ?? 0) > 0, 'revision increment must invalidate old cached metadata')

  documentBridge.endRun('excel-cache-run')

  // 3. 40-column x 1000-row wide sheet: protected by 160 KiB byte budget and column window (< 256 KiB JSON).
  const wideRows = 1000
  const wideCols = 40
  const wideData: Array<Array<{ v: string; m: string }>> = []
  for (let r = 0; r < wideRows; r += 1) {
    const row: Array<{ v: string; m: string }> = []
    for (let c = 0; c < wideCols; c += 1) {
      const payload = `W_R${r + 1}_C${c + 1}_PAYLOAD_SEGMENT_1234567890_ABCDEFGH`
      row.push({ v: payload, m: payload })
    }
    wideData.push(row)
  }
  const wideSheet = { id: 'w1', name: 'WideLedger', status: 1, data: wideData }
  const wideWorkbook = {
    getAllSheets: () => [wideSheet],
    getSheet: () => wideSheet,
  }

  documentBridge.setExcel(wideWorkbook as never, 'wide-40x1000.xlsx')
  documentBridge.beginRun('excel-wide-run', 'wide-40x1000.xlsx')

  const wideRead = await documentBridge.execute({
    action: 'readDocument',
    runId: 'excel-wide-run',
    sheet: 'WideLedger',
    maxRows: 1000,
  }) as {
    success: boolean
    content: string
    returnedRange: string
    totalUsedRange: string
    truncated: boolean
    nextRowRange?: string
    nextColRange?: string
    docVersion: string
  }
  assert.equal(wideRead.success, true)
  assert.equal(wideRead.totalUsedRange, 'A1:AN1000')
  assert.equal(wideRead.truncated, true)
  assert.ok(wideRead.nextRowRange, 'wide sheet read must provide nextRowRange')
  assert.ok(wideRead.nextColRange, 'wide sheet read must provide nextColRange for columns beyond Z')
  assert.match(wideRead.returnedRange, /^A1:Z\d+$/)
  assert.match(wideRead.nextColRange ?? '', /^AA1:AN\d+$/)

  const serializedWideJson = JSON.stringify(wideRead)
  const serializedWideBytes = Buffer.byteLength(serializedWideJson, 'utf8')
  assert.ok(
    serializedWideBytes <= EXCEL_SLICE_SAFE_BYTES + 2048,
    `wide sheet JSON (${serializedWideBytes} bytes) must stay near EXCEL_SLICE_SAFE_BYTES (${EXCEL_SLICE_SAFE_BYTES})`,
  )
  assert.ok(
    serializedWideBytes < 256 * 1024,
    `wide sheet JSON (${serializedWideBytes} bytes) must be strictly below 256 KiB IPC limit`,
  )
  // Verify complete row boundary: every table data row starts with "| <rowNum> |" and ends with " |".
  const tableDataLines = wideRead.content
    .split('\n')
    .filter((line) => /^\|\s*\d+\s*\|/.test(line))
  assert.ok(tableDataLines.length > 0 && tableDataLines.length < 1000)
  for (const line of tableDataLines) {
    assert.ok(line.endsWith(' |'), 'truncated output must end at complete row boundaries')
    assert.equal(line.split(' | ').length, 27, 'each row must contain Row + 26 complete columns (A..Z)')
  }

  // Follow nextColRange to read columns AA..AN cleanly.
  const nextColsRead = await documentBridge.execute({
    action: 'readDocument',
    runId: 'excel-wide-run',
    sheet: 'WideLedger',
    range: wideRead.nextColRange,
  }) as {
    success: boolean
    content: string
    returnedRange: string
  }
  assert.equal(nextColsRead.success, true)
  assert.match(nextColsRead.returnedRange, /^AA1:AN\d+$/)
  assert.match(nextColsRead.content, /W_R1_C40_PAYLOAD/)

  documentBridge.endRun('excel-wide-run')
  documentBridge.clear()
  clearExcelWorkbookIndexCache()
}

async function verifyReadOutlineSliceVersionAndReadonlyLocator(): Promise<void> {
  // 1. Word outline + sectionHeading + tableIndex + expectedVersion STALE_VERSION guard
  const makeTextNode = (text: string) => ({ isText: true, text, nodeSize: text.length, marks: [] })
  const makeLeafForEach = (text: string) => (cb: (n: unknown, offset: number) => void) => {
    cb(makeTextNode(text), 0)
  }
  const makeTableCell = (text: string) => ({
    type: { name: 'tableCell' },
    textContent: text,
    nodeSize: text.length + 4,
    forEach(cb: (n: unknown, offset: number) => void) {
      cb(
        {
          type: { name: 'paragraph' },
          textContent: text,
          nodeSize: text.length + 2,
          forEach: makeLeafForEach(text),
          descendants: makeLeafForEach(text),
        },
        0,
      )
    },
    descendants: makeLeafForEach(text),
  })
  const wordNodes = [
    {
      type: { name: 'heading' },
      attrs: { level: 1 },
      nodeSize: 'Introduction'.length + 2,
      textContent: 'Introduction',
      isText: false,
      forEach: makeLeafForEach('Introduction'),
      descendants: makeLeafForEach('Introduction'),
    },
    {
      type: { name: 'paragraph' },
      attrs: {},
      nodeSize: 'Duplicate notice'.length + 2,
      textContent: 'Duplicate notice',
      isText: false,
      forEach: makeLeafForEach('Duplicate notice'),
      descendants: makeLeafForEach('Duplicate notice'),
    },
    {
      type: { name: 'heading' },
      attrs: { level: 1 },
      nodeSize: 'Financials'.length + 2,
      textContent: 'Financials',
      isText: false,
      forEach: makeLeafForEach('Financials'),
      descendants: makeLeafForEach('Financials'),
    },
    {
      type: { name: 'paragraph' },
      attrs: {},
      nodeSize: 'Q4 revenue reached 120M.'.length + 2,
      textContent: 'Q4 revenue reached 120M.',
      isText: false,
      forEach: makeLeafForEach('Q4 revenue reached 120M.'),
      descendants: makeLeafForEach('Q4 revenue reached 120M.'),
    },
    {
      type: { name: 'table' },
      attrs: {},
      nodeSize: 60,
      textContent: 'Metric Value Revenue 120M',
      childCount: 2,
      forEach(cb: (row: unknown, offset: number) => void) {
        cb(
          {
            type: { name: 'tableRow' },
            nodeSize: 20,
            childCount: 2,
            forEach(cellCb: (cell: unknown, cOff: number) => void) {
              cellCb(makeTableCell('Metric'), 0)
              cellCb(makeTableCell('Value'), 8)
            },
          },
          0,
        )
        cb(
          {
            type: { name: 'tableRow' },
            nodeSize: 22,
            childCount: 2,
            forEach(cellCb: (cell: unknown, cOff: number) => void) {
              cellCb(makeTableCell('Revenue'), 0)
              cellCb(makeTableCell('120M'), 10)
            },
          },
          20,
        )
      },
    },
  ]
  const structuredWordDoc = {
    childCount: wordNodes.length,
    forEach(cb: (node: unknown, offset: number) => void) {
      let offset = 0
      for (const node of wordNodes) {
        cb(node, offset)
        offset += node.nodeSize
      }
    },
  }
  const wordPath = 'pr3-report.docx'
  documentBridge.setWord({ activeEditor: { state: { doc: structuredWordDoc } } } as never, wordPath)
  documentBridge.setDocumentFileMeta({ fileLen: 4096, modifiedNanos: '1735000000000000000' })
  const wordVersion = documentBridge.getDocVersion()

  const outlineRes = (await documentBridge.execute({
    action: 'readDocument',
    mode: 'outline',
  })) as Record<string, unknown>
  assert.equal(outlineRes.success, true)
  assert.equal(outlineRes.mode, 'outline')
  assert.ok(String(outlineRes.content).includes('[Word Outline:'))
  assert.ok(String(outlineRes.content).includes('Financials'))
  assert.ok(!String(outlineRes.content).includes('Q4 revenue reached 120M.'))
  assert.deepEqual(outlineRes.docVersion, wordVersion)

  const sectionRes = (await documentBridge.execute({
    action: 'readDocument',
    mode: 'slice',
    sectionHeading: 'Financials',
    expectedVersion: wordVersion,
  })) as Record<string, unknown>
  assert.equal(sectionRes.success, true)
  assert.ok(String(sectionRes.content).includes('Q4 revenue reached 120M.'))
  assert.ok(!String(sectionRes.content).includes('Duplicate notice'))

  const tableRes = (await documentBridge.execute({
    action: 'readDocument',
    tableIndex: 1,
  })) as Record<string, unknown>
  assert.equal(tableRes.success, true)
  assert.ok(String(tableRes.content).includes('Revenue'))

  const staleReadRes = (await documentBridge.execute({
    action: 'readDocument',
    expectedVersion: { ...wordVersion, revision: wordVersion.revision + 99 },
  })) as Record<string, unknown>
  assert.equal(staleReadRes.success, false)
  assert.equal(staleReadRes.errorCode, 'STALE_VERSION')
  assert.deepEqual(staleReadRes.currentVersion, wordVersion)

  // 2. Excel outline + range + startRow/endRow slicing
  const excelPath = 'pr3-budget.xlsx'
  const excelWorkbook = {
    getAllSheets: () => [
      {
        id: 's1',
        name: 'Summary',
        status: 1,
        celldata: [
          { r: 0, c: 0, v: { v: 'Item', m: 'Item' } },
          { r: 0, c: 1, v: { v: 'Amount', m: 'Amount' } },
          { r: 1, c: 0, v: { v: 'Cloud', m: 'Cloud' } },
          { r: 1, c: 1, v: { v: 100, m: '100' } },
          { r: 2, c: 0, v: { v: 'AI', m: 'AI' } },
          { r: 2, c: 1, v: { v: 250, m: '250' } },
          { r: 3, c: 0, v: { v: 'Ops', m: 'Ops' } },
          { r: 3, c: 1, v: { v: 50, m: '50' } },
        ],
      },
    ],
    getSheet: () => ({ id: 's1', name: 'Summary', status: 1 }),
    setSelection: () => {},
    scroll: () => {},
  }
  documentBridge.setExcel(excelWorkbook as never, excelPath)
  const excelOutline = (await documentBridge.execute({
    action: 'readDocument',
    mode: 'outline',
  })) as Record<string, unknown>
  assert.equal(excelOutline.success, true)
  assert.equal(excelOutline.mode, 'outline')
  assert.ok(String(excelOutline.content).includes('Summary'))
  assert.ok(!String(excelOutline.content).includes('Cloud'))

  const excelRange = (await documentBridge.execute({
    action: 'readDocument',
    mode: 'slice',
    sheet: 'Summary',
    range: 'A2:B3',
  })) as Record<string, unknown>
  assert.equal(excelRange.success, true)
  assert.ok(String(excelRange.content).includes('Cloud'))
  assert.ok(String(excelRange.content).includes('AI'))
  assert.ok(!String(excelRange.content).includes('Ops'))

  // 3. useAgentBridge exempts locateDocument under confirm policy
  let approvalWaiterCalled = false
  let sentResult: unknown = null
  const confirmHandler = createAgentCommandHandler({
    execute: async (cmd) => ({ success: true, action: cmd.action }),
    sendDocumentResult: async (_reqId, res) => {
      sentResult = res
    },
    getEditPolicy: () => 'confirm',
    waitForProposalDecision: async () => {
      approvalWaiterCalled = true
      return 'rejected'
    },
  })
  await confirmHandler({
    requestId: 'req-locate-1',
    command: { action: 'locateDocument', filePath: wordPath, blockIndex: 1 },
  })
  assert.equal(approvalWaiterCalled, false, 'locateDocument must bypass write approval under confirm policy')
  assert.deepEqual(sentResult, { success: true, action: 'locateDocument' })

  // 4. ReadonlyDocumentLocator strict error boundaries: UNAUTHORIZED, STALE_VERSION, NOT_FOUND, cross-tab
  documentBridge.setWord({ activeEditor: { state: { doc: structuredWordDoc } } } as never, wordPath)
  documentBridge.setDocumentFileMeta({ fileLen: 4096, modifiedNanos: '1735000000000000000' })
  const activeWordVersion = documentBridge.getDocVersion()
  forgetFileGrant(wordPath)
  useFileSessionStore.getState().setDocuments([wordPath, excelPath], wordPath)

  // 4a. UNAUTHORIZED when grant is missing
  const unauthNoGrant = await readonlyDocumentLocator.locate({
    filePath: wordPath,
    fallback: { blockIndex: 1 },
  })
  assert.equal(unauthNoGrant.ok, false)
  assert.equal(unauthNoGrant.errorCode, 'UNAUTHORIZED')

  // Register grant for wordPath, test mismatched grantId
  registerFileGrant({ path: wordPath, grantId: 'grant-word-1' }, 'document')
  const unauthWrongGrant = await readonlyDocumentLocator.locate({
    filePath: wordPath,
    grantId: 'grant-wrong',
    fallback: { blockIndex: 1 },
  })
  assert.equal(unauthWrongGrant.ok, false)
  assert.equal(unauthWrongGrant.errorCode, 'UNAUTHORIZED')

  // 4b. STALE_VERSION when expectedVersion mismatches
  const staleLocate = await readonlyDocumentLocator.locate({
    filePath: wordPath,
    grantId: 'grant-word-1',
    expectedVersion: { ...activeWordVersion, fileLen: 9999 },
    fallback: { blockIndex: 1 },
  })
  assert.equal(staleLocate.ok, false)
  assert.equal(staleLocate.errorCode, 'STALE_VERSION')
  assert.deepEqual(staleLocate.resolvedVersion, activeWordVersion)

  // 4c. NOT_FOUND for missing blockIndex / missing duplicate occurrence / missing heading
  const notFoundBlock = await readonlyDocumentLocator.locate({
    filePath: wordPath,
    grantId: 'grant-word-1',
    expectedVersion: activeWordVersion,
    fallback: { blockIndex: 999 },
  })
  assert.equal(notFoundBlock.ok, false)
  assert.equal(notFoundBlock.errorCode, 'NOT_FOUND')

  const notFoundOccurrence = await readonlyDocumentLocator.locate({
    filePath: wordPath,
    grantId: 'grant-word-1',
    expectedVersion: activeWordVersion,
    stableRef: { kind: 'word-block', occurrence: 2 },
    fallback: { searchText: 'Duplicate notice' },
  })
  assert.equal(notFoundOccurrence.ok, false)
  assert.equal(notFoundOccurrence.errorCode, 'NOT_FOUND')

  // Valid locate succeeds and returns resolvedAnchor
  const okLocate = await readonlyDocumentLocator.locate({
    filePath: wordPath,
    grantId: 'grant-word-1',
    expectedVersion: activeWordVersion,
    stableRef: { kind: 'word-heading', sectionHeading: 'Financials' },
  })
  assert.equal(okLocate.ok, true)
  assert.equal(okLocate.resolvedAnchor?.blockIndex, 3)

  // 4d. Cross-tab activateTabIfOpen (only for already-open & authorized tab)
  let switchedTo: string | null = null
  let activeTabPath = wordPath
  const crossTabLocator = createReadonlyDocumentLocator({
    getGrantId: (p) => (p === wordPath || p === excelPath ? `grant:${p}` : undefined),
    getOpenFiles: () => [wordPath, excelPath],
    getActiveState: () => {
      if (activeTabPath === excelPath) {
        return {
          kind: 'excel',
          filePath: excelPath,
          superdoc: null,
          workbook: excelWorkbook as never,
          pdfAdapter: null,
          pdfText: '',
          plainText: '',
        }
      }
      return {
        kind: 'word',
        filePath: wordPath,
        superdoc: { activeEditor: { state: { doc: structuredWordDoc } } } as never,
        workbook: null,
        pdfAdapter: null,
        pdfText: '',
        plainText: '',
      }
    },
    getDocVersion: () => ({ documentGeneration: 5, revision: 0 }),
    activateOpenTab: (p) => {
      switchedTo = p
      activeTabPath = p
    },
    locateActive: async () => true,
  })

  // Without activateTabIfOpen, inactive open tab returns UNSUPPORTED_TARGET
  const inactiveDenied = await crossTabLocator.locate({
    filePath: excelPath,
    fallback: { sheet: 'Summary', range: 'A2:B3' },
  })
  assert.equal(inactiveDenied.ok, false)
  assert.equal(inactiveDenied.errorCode, 'UNSUPPORTED_TARGET')
  assert.equal(switchedTo, null)

  // With activateTabIfOpen: true, switches to already-open authorized tab and locates
  const crossTabOk = await crossTabLocator.locate({
    filePath: excelPath,
    activateTabIfOpen: true,
    fallback: { sheet: 'Summary', range: 'A2:B3' },
  })
  assert.equal(crossTabOk.ok, true)
  assert.equal(switchedTo, excelPath)
  assert.equal(crossTabOk.resolvedAnchor?.sheet, 'Summary')
  assert.equal(crossTabOk.resolvedAnchor?.range, 'A2:B3')

  // Unopened / unauthorized disk path is strictly rejected even with activateTabIfOpen: true
  const unauthDisk = await crossTabLocator.locate({
    filePath: 'secret-unopened.xlsx',
    activateTabIfOpen: true,
    fallback: { sheet: 'Sheet1', range: 'A1' },
  })
  assert.equal(unauthDisk.ok, false)
  assert.equal(unauthDisk.errorCode, 'UNAUTHORIZED')

  // 5. PDF outline + locateDocument out-of-range vs valid page
  const pdfPath = 'pr3-deck.pdf'
  const pdfContent = '--- Page 1 ---\nExecutive Summary\nKey takeaways\n\n--- Page 2 ---\nRisk Factors\nDetailed analysis'
  let locatedPdfPage: number | null = null
  documentBridge.setPdf(pdfContent, pdfPath)
  documentBridge.setPdfAdapter(
    {
      readDocument: () => pdfContent,
      getPageCount: () => 2,
      goToPage: (page: number) => {
        locatedPdfPage = page
      },
    } as never,
    pdfPath,
  )
  registerFileGrant({ path: pdfPath, grantId: 'grant-pdf-1' }, 'document')
  useFileSessionStore.getState().setDocuments([wordPath, excelPath, pdfPath], pdfPath)

  const pdfOutline = (await documentBridge.execute({
    action: 'readDocument',
    mode: 'outline',
  })) as Record<string, unknown>
  assert.equal(pdfOutline.success, true)
  assert.equal(pdfOutline.mode, 'outline')
  assert.ok(String(pdfOutline.content).includes('Executive Summary'))
  assert.ok(String(pdfOutline.content).includes('Risk Factors'))

  const pdfOutOfRange = await readonlyDocumentLocator.locate({
    filePath: pdfPath,
    grantId: 'grant-pdf-1',
    fallback: { page: 9 },
  })
  assert.equal(pdfOutOfRange.ok, false)
  assert.equal(pdfOutOfRange.errorCode, 'NOT_FOUND')

  const pdfValidLocate = await readonlyDocumentLocator.locate({
    filePath: pdfPath,
    grantId: 'grant-pdf-1',
    fallback: { page: 2 },
  })
  assert.equal(pdfValidLocate.ok, true)
  assert.equal(pdfValidLocate.resolvedAnchor?.page, 2)
  assert.equal(locatedPdfPage, 2)

  // Cleanup
  forgetFileGrant(wordPath)
  forgetFileGrant(pdfPath)
  useFileSessionStore.getState().setDocuments([], null)
  documentBridge.clear()
}

async function verifyMultiTargetRunBindingsExecutionLedgerAndRollback(): Promise<void> {
  const runId = 'multi-target-ledger-run'
  const fileA = '/tmp/wae-multi/doc-a.md'
  const fileB = '/tmp/wae-multi/doc-b.md'
  const fileC = '/tmp/wae-multi/doc-c.md'
  const deckPath = '/tmp/wae-multi/slides.pptx'

  // 1. Mount Tab A, begin run on A, and bind additional target B for the same run.
  documentBridge.setPlainText('Initial A content', fileA)
  documentBridge.beginRun(runId, fileA)
  documentBridge.bindRunTarget(runId, fileB)

  const editA = await documentBridge.execute({
    action: 'replaceText',
    search: 'Initial A',
    replace: 'Updated A',
    runId,
    targetPath: fileA,
    operationId: 'multi-op-a1',
  }) as { success: boolean; revision?: number; rollbackToken?: string }
  assert.equal(editA.success, true)
  assert.equal(documentBridge.getState().plainText, 'Updated A content')
  assert.ok(
    typeof editA.rollbackToken === 'string' && editA.rollbackToken.startsWith('bridge-rb-'),
    'applied active-tab text write must return a rollbackToken',
  )

  // 2. Active-tab per-file rollback restores exact pre-edit content.
  const ledger = createExecutionLedger(runId)
  recordLedgerEntry(ledger, {
    path: fileA,
    role: 'write_target',
    status: 'applied',
    baseRevision: '0',
    newRevision: String(editA.revision ?? 1),
    rollbackToken: editA.rollbackToken,
  })
  recordLedgerEntry(ledger, {
    path: fileB,
    role: 'write_target',
    status: 'failed',
    errorCode: 'REVISION_CONFLICT',
    errorMessage: 'Document revision conflict',
  })
  recordLedgerEntry(ledger, {
    path: fileC,
    role: 'write_target',
    status: 'skipped',
  })
  assert.equal(ledger.partialSuccess, true, 'applied + failed/skipped must set partialSuccess=true')

  const rolledBackA = await rollbackLedgerFile(ledger, fileA)
  assert.equal(rolledBackA.success, true)
  assert.equal(documentBridge.getState().plainText, 'Initial A content')
  assert.equal(ledger.entries[0].status, 'rolled_back')

  // 3. Switch active tab to B: targeting A returns STALE_DOCUMENT_TARGET while
  // targeting B succeeds with its own independent generation and revision!
  documentBridge.setPlainText('Initial B content', fileB)
  const staleA = await documentBridge.execute({
    action: 'replaceText',
    search: 'Initial A',
    replace: 'Should Fail',
    runId,
    targetPath: fileA,
    operationId: 'multi-op-a-stale',
  }) as { success: boolean; stale?: boolean; error?: string }
  assert.equal(staleA.success, false)
  assert.equal(staleA.stale, true)
  assert.equal(staleA.error, 'STALE_DOCUMENT_TARGET')

  const editB = await documentBridge.execute({
    action: 'replaceText',
    search: 'Initial B',
    replace: 'Updated B',
    runId,
    targetPath: fileB,
    operationId: 'multi-op-b1',
  }) as { success: boolean; revision?: number; rollbackToken?: string }
  assert.equal(editB.success, true)
  assert.equal(documentBridge.getState().plainText, 'Updated B content')

  // 4. Revision drift on B returns structured errorCode: 'REVISION_CONFLICT'.
  documentBridge.markUserEdit()
  const conflictB = await documentBridge.execute({
    action: 'replaceText',
    search: 'Updated B',
    replace: 'Drift Overwrite',
    runId,
    targetPath: fileB,
    baseRevision: editB.revision,
    operationId: 'multi-op-b-conflict',
  }) as { success: boolean; errorCode?: string; error?: string }
  assert.equal(conflictB.success, false)
  assert.equal(conflictB.errorCode, 'REVISION_CONFLICT')
  assert.match(conflictB.error ?? '', /revision conflict/i)

  // 5. Inactive file rollback routes through restoreInactiveFile callback.
  const inactiveLedger = createExecutionLedger('inactive-rb-run')
  recordLedgerEntry(inactiveLedger, {
    path: fileC,
    role: 'write_target',
    status: 'applied',
    rollbackToken: 'hist-snap-v1',
  })
  const restoredCalls: Array<{ filePath: string; versionId: string }> = []
  const rbInactive = await rollbackLedgerFile(inactiveLedger, fileC, {
    restoreInactiveFile: async (filePath, versionId) => {
      restoredCalls.push({ filePath, versionId })
      return { success: true }
    },
  })
  assert.equal(rbInactive.success, true)
  assert.deepEqual(restoredCalls, [{ filePath: fileC, versionId: 'hist-snap-v1' }])
  assert.equal(inactiveLedger.entries[0].status, 'rolled_back')

  // 6. Presentation (.pptx) write explicitly returns READ_ONLY_PRESENTATION + errorCode.
  documentBridge.setPresentation('Slide 1', deckPath)
  documentBridge.bindRunTarget(runId, deckPath)
  const pptWrite = await documentBridge.execute({
    action: 'replaceText',
    search: 'Slide 1',
    replace: 'Hacked',
    runId,
    targetPath: deckPath,
    operationId: 'multi-op-ppt',
  }) as { success: boolean; errorCode?: string; error?: string }
  assert.equal(pptWrite.success, false)
  assert.equal(pptWrite.errorCode, 'READ_ONLY_PRESENTATION')
  assert.equal(pptWrite.error, 'READ_ONLY_PRESENTATION')

  documentBridge.endRun(runId)
  documentBridge.clear()
}

async function verifyLazyModuleLoadingAndRetryContracts(): Promise<void> {
  const counts = {
    documentPreview: 0,
    wordDocumentOps: 0,
    excelDocumentOps: 0,
    virtualBatchState: 0,
    excelDirty: 0,
  }
  const failOnce = {
    documentPreview: false,
    wordDocumentOps: false,
    excelDocumentOps: false,
    virtualBatchState: false,
    excelDirty: false,
  }

  const installInstrumentedLoaders = (): void => {
    setDocumentBridgeModuleLoadersForTesting({
      documentPreview: async () => {
        counts.documentPreview += 1
        if (failOnce.documentPreview) {
          failOnce.documentPreview = false
          throw new Error('SIMULATED_PREVIEW_LOAD_FAILURE')
        }
        return import('../src/lightweight-office/agent/document-preview')
      },
      wordDocumentOps: async () => {
        counts.wordDocumentOps += 1
        if (failOnce.wordDocumentOps) {
          failOnce.wordDocumentOps = false
          throw new Error('SIMULATED_WORD_OPS_LOAD_FAILURE')
        }
        return import('../src/lightweight-office/agent/word-document-ops')
      },
      excelDocumentOps: async () => {
        counts.excelDocumentOps += 1
        if (failOnce.excelDocumentOps) {
          failOnce.excelDocumentOps = false
          throw new Error('SIMULATED_EXCEL_OPS_LOAD_FAILURE')
        }
        return import('../src/lightweight-office/agent/excel-document-ops')
      },
      virtualBatchState: async () => {
        counts.virtualBatchState += 1
        if (failOnce.virtualBatchState) {
          failOnce.virtualBatchState = false
          throw new Error('SIMULATED_VIRTUAL_BATCH_LOAD_FAILURE')
        }
        return import('../src/lightweight-office/agent/virtual-batch-state')
      },
      excelDirty: async () => {
        counts.excelDirty += 1
        if (failOnce.excelDirty) {
          failOnce.excelDirty = false
          throw new Error('SIMULATED_EXCEL_DIRTY_LOAD_FAILURE')
        }
        return import('../src/lightweight-office/utils/excel-dirty')
      },
    })
  }

  try {
    // 1. Plain-text operations must not load any Word/Excel/preview/batch/dirty modules.
    installInstrumentedLoaders()
    documentBridge.setPlainText('hello world', 'lazy-plain.txt', 'system')
    documentBridge.beginRun('lazy-plain-run', 'lazy-plain.txt')
    const plainRes = await documentBridge.execute({
      action: 'replaceText',
      search: 'world',
      replace: 'lazy',
      runId: 'lazy-plain-run',
    })
    assert.equal((plainRes as { success: boolean }).success, true)
    assert.deepEqual(counts, {
      documentPreview: 0,
      wordDocumentOps: 0,
      excelDocumentOps: 0,
      virtualBatchState: 0,
      excelDirty: 0,
    })
    documentBridge.endRun('lazy-plain-run')

    // 2. Preview load failure clears cache and succeeds on retry; second call hits cache.
    failOnce.documentPreview = true
    await assert.rejects(
      documentBridge.preview({ action: 'replaceText', search: 'lazy', replace: 'cached' }),
      /SIMULATED_PREVIEW_LOAD_FAILURE/,
    )
    assert.equal(counts.documentPreview, 1)
    const previewOk = await documentBridge.preview({
      action: 'replaceText',
      search: 'lazy',
      replace: 'cached',
    })
    assert.equal(previewOk.canApply, true)
    assert.equal(counts.documentPreview, 2)
    await documentBridge.preview({
      action: 'replaceText',
      search: 'lazy',
      replace: 'cached-again',
    })
    assert.equal(counts.documentPreview, 2, 'document-preview module promise must be cached after load')

    // 3. Word ops load failure clears cache and retries cleanly; Word batch loads virtual-batch-state on demand.
    const insertedHtml: string[] = []
    const wordEditor = {
      state: {
        doc: {
          content: { size: 10 },
          textContent: 'Initial Word content',
          descendants() {},
        },
        tr: {
          insertText() {
            return wordEditor.state.tr
          },
        },
      },
      view: {
        dispatch() {},
      },
      commands: {
        insertContent(html: string) {
          insertedHtml.push(html)
        },
        insertContentAt(_pos: number, html: string) {
          insertedHtml.push(html)
        },
      },
    }
    documentBridge.setWord({ activeEditor: wordEditor } as never, 'lazy-word.docx')
    documentBridge.beginRun('lazy-word-run', 'lazy-word.docx')
    failOnce.wordDocumentOps = true
    const wordFail = await documentBridge.execute({
      action: 'insertText',
      text: 'First attempt',
      runId: 'lazy-word-run',
    })
    assert.equal((wordFail as { success: boolean }).success, false)
    assert.match(String((wordFail as { error?: string }).error), /SIMULATED_WORD_OPS_LOAD_FAILURE/)
    assert.equal(counts.wordDocumentOps, 1)

    const wordRetry = await documentBridge.execute({
      action: 'insertText',
      text: 'Retry attempt',
      runId: 'lazy-word-run',
    })
    assert.equal((wordRetry as { success: boolean }).success, true)
    assert.equal(counts.wordDocumentOps, 2)
    assert.equal(counts.virtualBatchState, 0)
    assert.deepEqual(insertedHtml, ['<p>Retry attempt</p>'])

    // Cached word-document-ops reused on subsequent Word read.
    const wordRead = await documentBridge.execute({
      action: 'readDocument',
      runId: 'lazy-word-run',
    })
    assert.equal((wordRead as { success: boolean }).success, true)
    assert.equal(counts.wordDocumentOps, 2)
    documentBridge.endRun('lazy-word-run')

    // 4. Excel locate() A1 parsing + failure/retry + execute() positionForCommand + markUserEdit() echo absorption.
    const sheetData: Array<Array<{ v?: unknown; m?: string } | null>> = [
      [{ v: 'Header', m: 'Header' }, { v: 10, m: '10' }],
      [{ v: 'Row1', m: 'Row1' }, { v: 20, m: '20' }],
    ]
    const selections: Array<Array<{ row: [number, number]; column: [number, number] }>> = []
    const workbook = {
      getAllSheets() {
        return [{ id: 'sheet-1', name: 'Summary', status: 1, data: sheetData }]
      },
      setCellValue(row: number, col: number, value: unknown) {
        while (sheetData.length <= row) {
          sheetData.push([])
        }
        sheetData[row][col] = { v: value, m: String(value ?? '') }
      },
      setSelection(ranges: Array<{ row: [number, number]; column: [number, number] }>) {
        selections.push(ranges)
      },
      scroll() {},
    }

    documentBridge.setExcel(workbook as never, 'lazy-excel.xlsx')
    documentBridge.beginRun('lazy-excel-run', 'lazy-excel.xlsx')

    const excelEvents: DocumentEvent[] = []
    const unsubscribeExcel = documentBridge.subscribeDocumentEvents((event) => {
      excelEvents.push(event)
    })

    // 4a. Excel locate() failure clears cache and succeeds on retry with A1 parsing.
    failOnce.excelDocumentOps = true
    await assert.rejects(
      documentBridge.locate({ position: { ref: 'Summary!B2' } }),
      /SIMULATED_EXCEL_OPS_LOAD_FAILURE/,
    )
    assert.equal(counts.excelDocumentOps, 1)

    const located = await documentBridge.locate({ position: { ref: 'Summary!B2' } })
    assert.equal(located, true)
    assert.equal(counts.excelDocumentOps, 2)
    assert.deepEqual(selections[selections.length - 1], [{ row: [1, 1], column: [1, 1] }])
    const locateEvent = excelEvents.find((event) => event.type === 'cursor-moved')
    assert.deepEqual(locateEvent?.position, { sheet: 'Summary', row: 1, col: 1, ref: 'Summary!B2' })

    // 4b. excel-dirty failure clears cache and retries cleanly; write preloads fingerprintExcelSheets for markUserEdit echo absorption.
    failOnce.excelDirty = true
    await assert.rejects(
      documentBridge.execute({
        action: 'setCellValue',
        ref: 'Summary!B2',
        value: 99,
        runId: 'lazy-excel-run',
        operationId: 'lazy-excel-dirty-fail',
      }),
      /SIMULATED_EXCEL_DIRTY_LOAD_FAILURE/,
    )
    assert.equal(counts.excelDirty, 1)
    assert.equal(sheetData[1][1]?.v, 20, 'workbook must not be mutated when excel-dirty fails to load')

    const writeRes = await documentBridge.execute({
      action: 'setCellValue',
      ref: 'Summary!B2',
      value: 99,
      runId: 'lazy-excel-run',
      operationId: 'lazy-excel-write',
    })
    assert.equal((writeRes as { success: boolean }).success, true)
    assert.equal(counts.excelDirty, 2)
    assert.equal(counts.excelDocumentOps, 2, 'excel-document-ops must remain cached')
    assert.equal(sheetData[1][1]?.v, 99)

    const preparedEvent = excelEvents.find(
      (event) => event.type === 'operation-prepared' && event.operationId === 'lazy-excel-write',
    )
    assert.deepEqual(preparedEvent?.position, { sheet: 'Summary', row: 1, col: 1, ref: 'B2' })

    const revisionAfterWrite = documentBridge.getState().revision
    // FortuneSheet async echo with unchanged content must be absorbed synchronously by markUserEdit().
    documentBridge.markUserEdit()
    assert.equal(
      documentBridge.getState().revision,
      revisionAfterWrite,
      'markUserEdit() must absorb FortuneSheet async echo via preloaded fingerprintExcelSheets',
    )

    // Subsequent real user edit mutates sheet content and bumps revision.
    sheetData[1][1] = { v: 100, m: '100' }
    documentBridge.markUserEdit()
    assert.equal(documentBridge.getState().revision, revisionAfterWrite + 1)

    // 4c. Batch edits load virtual-batch-state on demand and recover after load failure.
    documentBridge.endRun('lazy-excel-run')
    documentBridge.beginRun('lazy-excel-batch-run', 'lazy-excel.xlsx')
    failOnce.virtualBatchState = true
    const batchFail = await documentBridge.execute({
      action: 'batchEdits',
      edits: [{ action: 'setCellValue', ref: 'Summary!B1', value: 42 }],
      runId: 'lazy-excel-batch-run',
    })
    assert.equal((batchFail as { success: boolean }).success, false)
    assert.match(String((batchFail as { error?: string }).error), /SIMULATED_VIRTUAL_BATCH_LOAD_FAILURE/)
    assert.equal(counts.virtualBatchState, 1)

    const batchRetry = await documentBridge.execute({
      action: 'batchEdits',
      edits: [{ action: 'setCellValue', ref: 'Summary!B1', value: 42 }],
      runId: 'lazy-excel-batch-run',
    })
    assert.equal((batchRetry as { success: boolean }).success, true)
    assert.equal(counts.virtualBatchState, 2)
    assert.equal(sheetData[0][1]?.v, 42)

    unsubscribeExcel()
    documentBridge.endRun('lazy-excel-batch-run')
    documentBridge.clear()
  } finally {
    setDocumentBridgeModuleLoadersForTesting(null)
    documentBridge.clear()
  }
}

async function verifyPdfVirtualBatchStateAndRevisionGuards(): Promise<void> {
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

  interface HarnessPageParagraph {
    text: string
    rect?: PdfNormalizedRect
  }

  const createRealPdfBatchHarness = (config: {
    pageParagraphs: HarnessPageParagraph[][]
    initialAnnotations?: Array<{ id: string; pageIndex: number; text: string }>
    currentPage?: number
    canAnnotate?: boolean
    bodyDrafts?: Map<string, PdfBodyDraftGuardEntry>
    onBeforeStepReplace?: (callIndex: number) => void
  }) => {
    let annotations: PdfTextAnnotationRecord[] = (config.initialAnnotations ?? []).map((item, idx) => ({
      id: item.id,
      type: 'text',
      pageIndex: item.pageIndex,
      rect: { x: 0.1, y: 0.1 + idx * 0.08, width: 0.5, height: 0.05 },
      text: item.text,
      font: {
        fontId: fallbackFace.fontId,
        familyName: fallbackFace.familyName,
        faceIndex: fallbackFace.faceIndex,
        weight: fallbackFace.weight,
        style: fallbackFace.style,
      },
      fontSize: 12,
      underline: false,
      color: '#000000',
    }))
    let pagesBody: HarnessPageParagraph[][] = config.pageParagraphs.map((page) =>
      page.map((p) => ({ text: p.text, rect: p.rect ? { ...p.rect } : undefined })),
    )
    const undoStack: Array<{
      annotations: PdfTextAnnotationRecord[]
      pagesBody: HarnessPageParagraph[][]
    }> = []
    let mutationCalls = 0
    let replaceCallIndex = 0
    let undoCalls = 0

    const annotationsRef = { current: annotations as Array<PdfTextAnnotationRecord> }
    const pagesRef = {
      current: pagesBody.map((_, index) => ({ index, width: 612, height: 792 })),
    }
    const currentPageRef = { current: config.currentPage ?? 1 }
    const editEpochRef = { current: 1 }
    const queuedEditsRef = { current: 0 }
    const mutationQueueRef = { current: Promise.resolve() }
    const bodyEditedPagesRef = { current: new Set<number>() }
    const forcedRerenderRef = { current: new Set<number>() }
    const textLayersRef = { current: new Map<number, PdfTextLayer>() }

    const makeResult = (): PdfMutationResult => ({
      annotations: annotations.map((a) => ({ ...a })),
      canUndo: undoStack.length > 0,
      canRedo: false,
      dirty: undoStack.length > 0,
    })

    const client = {
      async extractText() {
        return pagesBody
          .map((page, idx) => `--- Page ${idx + 1} / ${pagesBody.length} ---\n${page.map((p) => p.text).join('\n')}`)
          .join('\n\n')
      },
      async loadTextLayer(pageIndex: number): Promise<PdfTextLayer> {
        const list = pagesBody[pageIndex] ?? []
        const paragraphs: PdfTextParagraph[] = list.map((item, idx) => {
          const rect = item.rect ?? { x: 0.1, y: 0.2 + idx * 0.1, width: 0.6, height: 0.05 }
          return {
            x: rect.x,
            y: rect.y,
            width: rect.width,
            height: rect.height,
            text: item.text,
            fontSize: 12,
            lines: [{ x: rect.x, y: rect.y, width: rect.width, height: rect.height, text: item.text, fontSize: 12 }],
          }
        })
        return {
          pageIndex,
          lines: paragraphs.flatMap((p) => p.lines),
          paragraphs,
          images: [],
        }
      },
      invalidateTextLayer() {},
      async replaceBodyText(pageIndex: number, redactionRect: PdfNormalizedRect, record: PdfTextAnnotationRecord) {
        mutationCalls += 1
        replaceCallIndex += 1
        if (config.onBeforeStepReplace) {
          config.onBeforeStepReplace(replaceCallIndex)
        }
        undoStack.push({
          annotations: annotations.map((a) => ({ ...a })),
          pagesBody: pagesBody.map((p) => p.map((item) => ({ ...item }))),
        })
        pagesBody[pageIndex] = (pagesBody[pageIndex] ?? []).filter((item, idx) => {
          const rect = item.rect ?? { x: 0.1, y: 0.2 + idx * 0.1, width: 0.6, height: 0.05 }
          return !(Math.abs(rect.x - redactionRect.x) < 1e-6 && Math.abs(rect.y - redactionRect.y) < 1e-6)
        })
        annotations = [...annotations, record]
        return makeResult()
      },
      async undo() {
        undoCalls += 1
        const prev = undoStack.pop()
        if (prev) {
          annotations = prev.annotations
          pagesBody = prev.pagesBody
        }
        return makeResult()
      },
    } as unknown as MuPdfWorkerClient

    const clientRef = { current: client as MuPdfWorkerClient | null }
    const adapter = createPdfBridgeAdapter(() => ({
      filePath: 'virtual-pdf-test.pdf',
      pages: pagesRef.current,
      canAnnotate: config.canAnnotate ?? true,
      clientRef,
      pagesRef,
      currentPageRef,
      annotationsRef: annotationsRef as UsePdfBridgeAdapterOptions['annotationsRef'],
      bodyDraftsRef: config.bodyDrafts ? { current: config.bodyDrafts } : undefined,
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
        mutationCalls += 1
        undoStack.push({
          annotations: annotations.map((a) => ({ ...a })),
          pagesBody: pagesBody.map((p) => p.map((item) => ({ ...item }))),
        })
        const existingIdx = annotations.findIndex((a) => a.id === record.id)
        if (existingIdx >= 0) {
          annotations[existingIdx] = record
        } else {
          annotations = [...annotations, record]
        }
        return makeResult()
      },
      withWorkerTextFonts: async (_o, _r, apply) => apply(undefined, undefined),
    }))

    return {
      adapter,
      clientRef,
      getMutationCalls: () => mutationCalls,
      getUndoCalls: () => undoCalls,
      getAnnotations: () => annotations,
      getPagesBody: () => pagesBody,
    }
  }

  // 1. Chained replacement A -> B -> C: preview matches execution, zero "not virtually simulated" warnings.
  {
    const h = createRealPdfBatchHarness({
      pageParagraphs: [[{ text: 'Header Page 1' }], [{ text: 'Clause A applies' }]],
    })
    documentBridge.setPdfAdapter(h.adapter, '/virtual/chain-abc.pdf')
    const cmd = {
      action: 'batchEdits' as const,
      edits: [
        { tool: 'replace_text', args: { search: 'Clause A', replace: 'Clause B' } },
        { tool: 'replace_text', args: { search: 'Clause B', replace: 'Clause C' } },
      ],
    }
    const preview = await documentBridge.preview(cmd)
    assert.equal(preview.canApply, true)
    assert.equal(preview.warnings, undefined)
    assert.equal(preview.hunks.length, 2)
    assert.equal(preview.hunks[0]?.before, 'Clause A applies')
    assert.equal(preview.hunks[0]?.after, 'Clause B applies')
    assert.equal(preview.hunks[0]?.target?.position?.page, 2)
    assert.equal(preview.hunks[1]?.before, 'Clause B applies')
    assert.equal(preview.hunks[1]?.after, 'Clause C applies')
    assert.equal(preview.hunks[1]?.target?.position?.page, 2)

    const exec = await documentBridge.execute(cmd) as { success: boolean; appliedCount?: number }
    assert.equal(exec.success, true)
    assert.equal(exec.appliedCount, 2)
    assert.equal(h.getAnnotations()[0]?.text, 'Clause C applies')
    documentBridge.clear()
  }

  // 2. Two consecutive replacements in the same paragraph.
  {
    const h = createRealPdfBatchHarness({
      pageParagraphs: [[{ text: 'Amount: 100 USD, Status: Draft' }]],
    })
    documentBridge.setPdfAdapter(h.adapter, '/virtual/same-para.pdf')
    const cmd = {
      action: 'batchEdits' as const,
      edits: [
        { tool: 'replace_text', args: { search: '100 USD', replace: '250 USD' } },
        { tool: 'replace_text', args: { search: 'Draft', replace: 'Final' } },
      ],
    }
    const preview = await documentBridge.preview(cmd)
    assert.equal(preview.canApply, true)
    assert.equal(preview.hunks[1]?.before, 'Amount: 250 USD, Status: Draft')
    assert.equal(preview.hunks[1]?.after, 'Amount: 250 USD, Status: Final')
    const exec = await documentBridge.execute(cmd) as { success: boolean }
    assert.equal(exec.success, true)
    assert.equal(h.getAnnotations()[0]?.text, 'Amount: 250 USD, Status: Final')
    documentBridge.clear()
  }

  // 3. Step 1 creates a new anchor for Step 2 before/after disambiguation.
  {
    const h = createRealPdfBatchHarness({
      pageParagraphs: [[{ text: 'Alpha item' }, { text: 'Beta item' }]],
    })
    documentBridge.setPdfAdapter(h.adapter, '/virtual/new-anchor.pdf')
    const cmd = {
      action: 'batchEdits' as const,
      edits: [
        { tool: 'replace_text', args: { search: 'Alpha', replace: 'Primary' } },
        { tool: 'replace_text', args: { search: 'item', replace: 'entry', before: 'Primary' } },
      ],
    }
    const preview = await documentBridge.preview(cmd)
    assert.equal(preview.canApply, true)
    assert.equal(preview.hunks[1]?.after, 'Primary entry')
    const exec = await documentBridge.execute(cmd) as { success: boolean }
    assert.equal(exec.success, true)
    assert.equal(h.getAnnotations()[0]?.text, 'Primary entry')
    documentBridge.clear()
  }

  // 4. appendParagraph lands on last page (Page 3), then Step 2 replaces text inside it.
  {
    const h = createRealPdfBatchHarness({
      pageParagraphs: [[{ text: 'P1' }], [{ text: 'P2' }], [{ text: 'P3' }]],
      currentPage: 1,
    })
    documentBridge.setPdfAdapter(h.adapter, '/virtual/append-last-page.pdf')
    const cmd = {
      action: 'batchEdits' as const,
      edits: [
        { tool: 'append_paragraph', args: { text: 'Closing note v1' } },
        { tool: 'replace_text', args: { search: 'v1', replace: 'v2' } },
      ],
    }
    const preview = await documentBridge.preview(cmd)
    assert.equal(preview.canApply, true)
    assert.equal(preview.hunks[0]?.target?.position?.page, 3)
    assert.equal(preview.hunks[1]?.target?.position?.page, 3)
    assert.equal(preview.hunks[1]?.before, 'Closing note v1')
    assert.equal(preview.hunks[1]?.after, 'Closing note v2')
    const exec = await documentBridge.execute(cmd) as { success: boolean }
    assert.equal(exec.success, true)
    assert.equal(h.getAnnotations()[0]?.pageIndex, 2)
    assert.equal(h.getAnnotations()[0]?.text, 'Closing note v2')
    documentBridge.clear()
  }

  // 5. Fuzzy matching (curly quotes, em-dash, collapsed spaces).
  {
    const h = createRealPdfBatchHarness({
      pageParagraphs: [[{ text: 'Section \u201CAlpha\u201D \u2014   ready' }]],
    })
    documentBridge.setPdfAdapter(h.adapter, '/virtual/fuzzy.pdf')
    const cmd = {
      action: 'replaceText' as const,
      search: '"Alpha" - ready',
      replace: '"Beta" - done',
    }
    const preview = await documentBridge.preview(cmd)
    assert.equal(preview.canApply, true)
    assert.equal(preview.hunks[0]?.after, 'Section "Beta" - done')
    const exec = await documentBridge.execute(cmd) as { success: boolean }
    assert.equal(exec.success, true)
    assert.equal(h.getAnnotations()[0]?.text, 'Section "Beta" - done')
    documentBridge.clear()
  }

  // 6. Non-existent target (MATCH_NOT_FOUND) intercepted pre-write with zero mutations and zero undos.
  {
    const h = createRealPdfBatchHarness({
      pageParagraphs: [[{ text: 'Valid clause' }]],
    })
    documentBridge.setPdfAdapter(h.adapter, '/virtual/not-found.pdf')
    const cmd = {
      action: 'batchEdits' as const,
      edits: [
        { tool: 'replace_text', args: { search: 'Valid', replace: 'Updated' } },
        { tool: 'replace_text', args: { search: 'NON_EXISTENT', replace: 'X' } },
      ],
    }
    const preview = await documentBridge.preview(cmd)
    assert.equal(preview.canApply, false)
    assert.equal(preview.error, 'MATCH_NOT_FOUND')
    const exec = await documentBridge.execute(cmd) as {
      success: boolean
      changed?: boolean
      appliedCount?: number
      failedIndex?: number
      error?: string
    }
    assert.equal(exec.success, false)
    assert.equal(exec.changed, false)
    assert.equal(exec.appliedCount, 0)
    assert.equal(exec.failedIndex, 1)
    assert.equal(exec.error, 'MATCH_NOT_FOUND')
    assert.equal(h.getMutationCalls(), 0)
    assert.equal(h.getUndoCalls(), 0)
    documentBridge.clear()
  }

  // 7. Ambiguous match without disambiguation (AMBIGUOUS_MATCH) intercepted pre-write.
  {
    const h = createRealPdfBatchHarness({
      pageParagraphs: [[{ text: 'Token one' }, { text: 'Token two' }]],
    })
    documentBridge.setPdfAdapter(h.adapter, '/virtual/ambiguous.pdf')
    const cmd = {
      action: 'batchEdits' as const,
      edits: [
        { tool: 'insert_text', args: { text: 'Header note', position: 'start' } },
        { tool: 'replace_text', args: { search: 'Token', replace: 'Item' } },
      ],
    }
    const preview = await documentBridge.preview(cmd)
    assert.equal(preview.canApply, false)
    assert.equal(preview.error, 'AMBIGUOUS_MATCH')
    const exec = await documentBridge.execute(cmd) as {
      success: boolean
      changed?: boolean
      failedIndex?: number
      error?: string
    }
    assert.equal(exec.success, false)
    assert.equal(exec.changed, false)
    assert.equal(exec.failedIndex, 1)
    assert.equal(exec.error, 'AMBIGUOUS_MATCH')
    assert.equal(h.getMutationCalls(), 0)
    assert.equal(h.getUndoCalls(), 0)
    documentBridge.clear()
  }

  // 8. occurrence out of range after Step 1 consumes one occurrence (OCCURRENCE_OUT_OF_RANGE).
  {
    const h = createRealPdfBatchHarness({
      pageParagraphs: [[{ text: 'Tag first' }, { text: 'Tag second' }]],
    })
    documentBridge.setPdfAdapter(h.adapter, '/virtual/occ-oor.pdf')
    const cmd = {
      action: 'batchEdits' as const,
      edits: [
        { tool: 'replace_text', args: { search: 'Tag', replace: 'Label', occurrence: 1 } },
        { tool: 'replace_text', args: { search: 'Tag', replace: 'Label2', occurrence: 2 } },
      ],
    }
    const preview = await documentBridge.preview(cmd)
    assert.equal(preview.canApply, false)
    assert.equal(preview.error, 'OCCURRENCE_OUT_OF_RANGE')
    const exec = await documentBridge.execute(cmd) as {
      success: boolean
      changed?: boolean
      failedIndex?: number
      error?: string
    }
    assert.equal(exec.success, false)
    assert.equal(exec.changed, false)
    assert.equal(exec.failedIndex, 1)
    assert.equal(exec.error, 'OCCURRENCE_OUT_OF_RANGE')
    assert.equal(h.getMutationCalls(), 0)
    assert.equal(h.getUndoCalls(), 0)
    documentBridge.clear()
  }

  // 9. Double-consumption conflict: Step 1 consumes only occurrence, Step 2 fails MATCH_NOT_FOUND pre-write.
  {
    const h = createRealPdfBatchHarness({
      pageParagraphs: [[{ text: 'Unique phrase' }]],
    })
    documentBridge.setPdfAdapter(h.adapter, '/virtual/double-consume.pdf')
    const cmd = {
      action: 'batchEdits' as const,
      edits: [
        { tool: 'replace_text', args: { search: 'Unique', replace: 'Used' } },
        { tool: 'replace_text', args: { search: 'Unique', replace: 'Again' } },
      ],
    }
    const preview = await documentBridge.preview(cmd)
    assert.equal(preview.canApply, false)
    assert.equal(preview.error, 'MATCH_NOT_FOUND')
    const exec = await documentBridge.execute(cmd) as {
      success: boolean
      changed?: boolean
      failedIndex?: number
      error?: string
    }
    assert.equal(exec.success, false)
    assert.equal(exec.changed, false)
    assert.equal(exec.failedIndex, 1)
    assert.equal(exec.error, 'MATCH_NOT_FOUND')
    assert.equal(h.getMutationCalls(), 0)
    documentBridge.clear()
  }

  // 10. Step 1 insertText shifts annotation-first blockIndex by +1.
  {
    const h = createRealPdfBatchHarness({
      initialAnnotations: [{ id: 'a1', pageIndex: 0, text: 'Existing note' }],
      pageParagraphs: [[{ text: 'Target body line' }]],
    })
    documentBridge.setPdfAdapter(h.adapter, '/virtual/block-shift.pdf')
    // Before insertText: a1 = block 1, body = block 2. After insertText: a1 = 1, inserted = 2, body = 3.
    const staleIndexCmd = {
      action: 'batchEdits' as const,
      edits: [
        { tool: 'insert_text', args: { text: 'New note', position: 'start' } },
        { tool: 'replace_text', args: { search: 'Target', replace: 'Shifted', blockIndex: 2 } },
      ],
    }
    const stalePreview = await documentBridge.preview(staleIndexCmd)
    assert.equal(stalePreview.canApply, false)
    assert.equal(stalePreview.error, 'MATCH_NOT_FOUND')
    const staleExec = await documentBridge.execute(staleIndexCmd) as {
      success: boolean
      failedIndex?: number
      error?: string
    }
    assert.equal(staleExec.success, false)
    assert.equal(staleExec.failedIndex, 1)
    assert.equal(staleExec.error, 'MATCH_NOT_FOUND')
    assert.equal(h.getMutationCalls(), 0)

    const shiftedIndexCmd = {
      action: 'batchEdits' as const,
      edits: [
        { tool: 'insert_text', args: { text: 'New note', position: 'start' } },
        { tool: 'replace_text', args: { search: 'Target', replace: 'Shifted', blockIndex: 3 } },
      ],
    }
    const okPreview = await documentBridge.preview(shiftedIndexCmd)
    assert.equal(okPreview.canApply, true)
    assert.equal(okPreview.hunks[1]?.after, 'Shifted body line')
    const okExec = await documentBridge.execute(shiftedIndexCmd) as { success: boolean; appliedCount?: number }
    assert.equal(okExec.success, true)
    assert.equal(okExec.appliedCount, 2)
    documentBridge.clear()
  }

  // 11. Step 1 destroys before/after anchor needed by Step 2 (MATCH_NOT_FOUND pre-write).
  {
    const h = createRealPdfBatchHarness({
      pageParagraphs: [[{ text: 'Prefix: Target value' }]],
    })
    documentBridge.setPdfAdapter(h.adapter, '/virtual/anchor-broken.pdf')
    const cmd = {
      action: 'batchEdits' as const,
      edits: [
        { tool: 'replace_text', args: { search: 'Prefix:', replace: 'Header:' } },
        { tool: 'replace_text', args: { search: 'Target', replace: 'Result', before: 'Prefix:' } },
      ],
    }
    const preview = await documentBridge.preview(cmd)
    assert.equal(preview.canApply, false)
    assert.equal(preview.error, 'MATCH_NOT_FOUND')
    const exec = await documentBridge.execute(cmd) as {
      success: boolean
      failedIndex?: number
      error?: string
    }
    assert.equal(exec.success, false)
    assert.equal(exec.failedIndex, 1)
    assert.equal(exec.error, 'MATCH_NOT_FOUND')
    assert.equal(h.getMutationCalls(), 0)
    documentBridge.clear()
  }

  // 12. Active bodyDrafts overlap intercepted pre-write as ACTIVE_DRAFT_CONFLICT.
  {
    const drafts = new Map<string, PdfBodyDraftGuardEntry>([
      [
        'draft-1',
        {
          pageIndex: 0,
          redactionRect: { x: 0.08, y: 0.18, width: 0.65, height: 0.08 },
        },
      ],
    ])
    const h = createRealPdfBatchHarness({
      initialAnnotations: [{ id: 'draft-1', pageIndex: 0, text: 'Draft overlay text' }],
      pageParagraphs: [[{ text: 'Protected draft body', rect: { x: 0.1, y: 0.2, width: 0.6, height: 0.05 } }]],
      bodyDrafts: drafts,
    })
    documentBridge.setPdfAdapter(h.adapter, '/virtual/draft-conflict.pdf')
    const cmd = {
      action: 'batchEdits' as const,
      edits: [
        { tool: 'replace_text', args: { search: 'Protected draft body', replace: 'Overwrite' } },
      ],
    }
    const preview = await documentBridge.preview(cmd)
    assert.equal(preview.canApply, false)
    assert.equal(preview.error, 'ACTIVE_DRAFT_CONFLICT')
    const exec = await documentBridge.execute(cmd) as {
      success: boolean
      failedIndex?: number
      error?: string
    }
    assert.equal(exec.success, false)
    assert.equal(exec.failedIndex, 0)
    assert.equal(exec.error, 'ACTIVE_DRAFT_CONFLICT')
    assert.equal(h.getMutationCalls(), 0)
    documentBridge.clear()
  }

  // 13. Read-only PDF intercepted pre-write in both preview and execute.
  {
    const h = createRealPdfBatchHarness({
      pageParagraphs: [[{ text: 'Immutable clause' }]],
      canAnnotate: false,
    })
    documentBridge.setPdfAdapter(h.adapter, '/virtual/readonly.pdf')
    const cmd = {
      action: 'batchEdits' as const,
      edits: [{ tool: 'replace_text', args: { search: 'Immutable', replace: 'Mutable' } }],
    }
    const preview = await documentBridge.preview(cmd)
    assert.equal(preview.canApply, false)
    assert.match(preview.error ?? '', /read-only/)
    const exec = await documentBridge.execute(cmd) as { success: boolean; error?: string }
    assert.equal(exec.success, false)
    assert.match(exec.error ?? '', /read-only/)
    assert.equal(h.getMutationCalls(), 0)
    documentBridge.clear()
  }

  // 14. Fallback text path (no captureVirtualSnapshot): strips MuPDF search header and parses "--- Page N / M ---".
  {
    documentBridge.setPdfAdapter({
      readDocument: async (opts) => {
        if (opts?.search === 'ABSENT_NEEDLE') {
          return '[PDF Search "ABSENT_NEEDLE": 0 matching page(s) in pages 1-3 of 3]'
        }
        return [
          '[PDF Search "Section Two": 1 matching page(s) in pages 1-3 of 3]',
          '',
          '--- Page 2 / 3 ---',
          'Section Two details here',
        ].join('\n')
      },
      canEdit: () => true,
      isReady: () => true,
    }, '/mock/mupdf-fallback.pdf')

    const missPreview = await documentBridge.preview({
      action: 'replaceText',
      search: 'ABSENT_NEEDLE',
      replace: 'REPLACED',
    })
    assert.equal(missPreview.canApply, false, 'MuPDF search header must never self-match')
    assert.equal(missPreview.error, 'MATCH_NOT_FOUND')

    const hitPreview = await documentBridge.preview({
      action: 'replaceText',
      search: 'Section Two',
      replace: 'Section II',
    })
    assert.equal(hitPreview.canApply, true)
    assert.equal(hitPreview.target?.position?.page, 2)
    assert.equal(hitPreview.locationLabel, 'Page 2')
    assert.equal(hitPreview.hunks[0]?.before, 'Section Two details here')
    assert.equal(hitPreview.hunks[0]?.after, 'Section II details here')
    documentBridge.clear()
  }

  // 15. Stale baseRevision on documentBridge.preview() returns Document revision conflict.
  {
    const h = createRealPdfBatchHarness({
      pageParagraphs: [[{ text: 'Rev target' }]],
    })
    documentBridge.setPdfAdapter(h.adapter, '/virtual/preview-rev.pdf')
    documentBridge.markUserEdit()
    assert.equal(documentBridge.getState().revision, 1)

    const staleSingle = await documentBridge.preview({
      action: 'replaceText',
      baseRevision: 0,
      search: 'Rev target',
      replace: 'Updated',
    })
    assert.equal(staleSingle.canApply, false)
    assert.equal(staleSingle.baseRevision, 1)
    assert.equal(staleSingle.error, 'Document revision conflict: expected 0, current 1')

    const staleBatch = await documentBridge.preview({
      action: 'batchEdits',
      baseRevision: 0,
      edits: [{ tool: 'replace_text', args: { search: 'Rev target', replace: 'Updated' } }],
    })
    assert.equal(staleBatch.canApply, false)
    assert.equal(staleBatch.error, 'Document revision conflict: expected 0, current 1')
    documentBridge.clear()
  }

  // 16. Concurrent markUserEdit() between Step 1 and Step 2 aborts Step 2 and rolls back Step 1 via undoSteps.
  {
    let step1Done = false
    const h = createRealPdfBatchHarness({
      pageParagraphs: [[{ text: 'First item' }, { text: 'Second item' }]],
    })
    const baseReplace = h.adapter.replaceText!
    let replaceCount = 0
    const wrappedAdapter: PdfDocumentBridgeAdapter = {
      ...h.adapter,
      replaceText: async (search, replace, all, options) => {
        replaceCount += 1
        const res = await baseReplace(search, replace, all, options)
        if (replaceCount === 1) {
          step1Done = true
          // Simulate user editing the PDF right after Step 1 finishes, before Step 2 starts.
          documentBridge.markUserEdit()
        }
        return res
      },
    }
    documentBridge.setPdfAdapter(wrappedAdapter, '/virtual/concurrent-rev.pdf')
    const res = await documentBridge.execute({
      action: 'batchEdits',
      edits: [
        { tool: 'replace_text', args: { search: 'First item', replace: 'First updated' } },
        { tool: 'replace_text', args: { search: 'Second item', replace: 'Second updated' } },
      ],
    }) as {
      success: boolean
      changed?: boolean
      rolledBack?: boolean
      appliedCount?: number
      failedIndex?: number
      error?: string
    }
    assert.equal(step1Done, true)
    assert.equal(replaceCount, 1, 'Step 2 must not execute after concurrent user edit')
    assert.equal(res.success, false)
    assert.equal(res.rolledBack, true)
    assert.equal(res.changed, false)
    assert.equal(res.appliedCount, 0)
    assert.equal(res.failedIndex, 1)
    assert.match(res.error ?? '', /Document revision conflict: expected 0, current 1/)
    assert.equal(h.getUndoCalls(), 1)
    assert.equal(h.getAnnotations().length, 0)
    documentBridge.clear()
  }

  // 17. captureVirtualSnapshot throws if PDF client changes during snapshot capture (no error swallowing).
  {
    const h = createRealPdfBatchHarness({
      pageParagraphs: [[{ text: 'Page 1' }], [{ text: 'Page 2' }]],
    })
    const origClient = h.clientRef.current!
    const origLoad = origClient.loadTextLayer.bind(origClient)
    let loadCount = 0
    origClient.loadTextLayer = async (pageIndex: number) => {
      loadCount += 1
      const layer = await origLoad(pageIndex)
      if (loadCount === 1) {
        h.clientRef.current = null
      }
      return layer
    }
    await assert.rejects(
      () => Promise.resolve(h.adapter.captureVirtualSnapshot!()),
      /PDF changed during snapshot capture/,
    )
    documentBridge.clear()
  }
}

async function verifyWordProposalLocateRefreshAfterApply(): Promise<void> {
  interface MutableTextNode {
    isText: true
    text: string
    marks: Array<{ type: string }>
    nodeSize: number
  }
  interface MutableContainerNode {
    type: { name: string }
    attrs?: Record<string, unknown>
    isTextblock?: boolean
    children: Array<MutableTextNode | MutableContainerNode>
    childCount: number
    nodeSize: number
    forEach: (fn: (child: MutableTextNode | MutableContainerNode, offset: number, idx: number) => void) => void
  }

  const makeText = (text: string, marks: Array<{ type: string }> = []): MutableTextNode => ({
    isText: true,
    text,
    marks,
    nodeSize: text.length,
  })

  const makeContainer = (
    name: string,
    children: Array<MutableTextNode | MutableContainerNode>,
    attrs?: Record<string, unknown>,
    isTextblock = false,
  ): MutableContainerNode => {
    const innerSize = children.reduce((acc, c) => acc + c.nodeSize, 0)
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
          const child = this.children[i]!
          fn(child, offset, i)
          offset += child.nodeSize
        }
      },
    }
  }

  const makeParagraph = (text: string): MutableContainerNode =>
    makeContainer('paragraph', text.length > 0 ? [makeText(text)] : [], {}, true)

  const makeHeading = (text: string, level = 1): MutableContainerNode =>
    makeContainer('heading', text.length > 0 ? [makeText(text)] : [], { level }, true)

  const makeTable = (rows: string[][]): MutableContainerNode =>
    makeContainer(
      'table',
      rows.map((row) =>
        makeContainer(
          'tableRow',
          row.map((cell) => makeContainer('tableCell', [makeParagraph(cell)])),
        ),
      ),
    )

  const makeDoc = (topBlocks: MutableContainerNode[]) => {
    const contentSize = topBlocks.reduce((acc, b) => acc + b.nodeSize, 0)
    return {
      childCount: topBlocks.length,
      content: { size: contentSize },
      textContent: '',
      forEach(fn: (child: MutableContainerNode, offset: number, idx: number) => void) {
        let offset = 0
        for (let i = 0; i < topBlocks.length; i++) {
          const block = topBlocks[i]!
          fn(block, offset, i)
          offset += block.nodeSize
        }
      },
    }
  }

  const createMutableWordEditor = (initialBlocks: MutableContainerNode[]) => {
    let blocks: MutableContainerNode[] = [...initialBlocks]

    const replaceTextRangeInNode = (
      node: MutableContainerNode,
      nodeStart: number,
      from: number,
      to: number,
      replacement: string,
    ): MutableContainerNode => {
      if (node.isTextblock) {
        const contentStart = nodeStart + 1
        const currentText = node.children
          .map((c) => ('isText' in c ? c.text : ''))
          .join('')
        const relFrom = Math.max(0, Math.min(currentText.length, from - contentStart))
        const relTo = Math.max(relFrom, Math.min(currentText.length, to - contentStart))
        const nextText = `${currentText.slice(0, relFrom)}${replacement}${currentText.slice(relTo)}`
        return makeContainer(
          node.type.name,
          nextText.length > 0 ? [makeText(nextText)] : [],
          node.attrs,
          true,
        )
      }
      let cursor = nodeStart + 1
      let changed = false
      const nextChildren = node.children.map((child) => {
        const childStart = cursor
        const childEnd = childStart + child.nodeSize
        cursor = childEnd
        if (!('isText' in child) && from >= childStart && to <= childEnd) {
          changed = true
          return replaceTextRangeInNode(child, childStart, from, to, replacement)
        }
        return child
      })
      return changed ? makeContainer(node.type.name, nextChildren, node.attrs, false) : node
    }

    const activeEditor = {
      state: {
        doc: makeDoc(blocks),
        selection: { from: 1, to: 1 },
        schema: {
          text(value: string, marks: unknown[]) {
            return { text: value, marks }
          },
        },
        get tr() {
          const ops: Array<
            | { kind: 'insertText'; text: string; from: number; to: number }
            | { kind: 'delete'; from: number; to: number }
          > = []
          const tr = {
            setMeta() {
              return tr
            },
            insertText(text: string, from: number, to: number) {
              ops.push({ kind: 'insertText', text, from, to })
              return tr
            },
            delete(from: number, to: number) {
              ops.push({ kind: 'delete', from, to })
              return tr
            },
            __ops: ops,
          }
          return tr
        },
      },
      view: {
        dispatch(tr: {
          __ops?: Array<
            | { kind: 'insertText'; text: string; from: number; to: number }
            | { kind: 'delete'; from: number; to: number }
          >
        }) {
          for (const op of tr.__ops ?? []) {
            if (op.kind === 'insertText') {
              let cursor = 0
              blocks = blocks.map((block) => {
                const start = cursor
                const end = start + block.nodeSize
                cursor = end
                if (op.from >= start && op.to <= end) {
                  return replaceTextRangeInNode(block, start, op.from, op.to, op.text)
                }
                return block
              })
            } else if (op.kind === 'delete') {
              let cursor = 0
              const nextBlocks: MutableContainerNode[] = []
              for (const block of blocks) {
                const start = cursor
                const end = start + block.nodeSize
                cursor = end
                if (op.from <= start && op.to >= end) {
                  continue
                }
                if (op.from >= start && op.to <= end) {
                  nextBlocks.push(replaceTextRangeInNode(block, start, op.from, op.to, ''))
                } else {
                  nextBlocks.push(block)
                }
              }
              blocks = nextBlocks
            }
          }
          activeEditor.state.doc = makeDoc(blocks)
        },
      },
      commands: {
        setTextSelection(sel: { from: number; to: number }) {
          activeEditor.state.selection = sel
          return true
        },
        setBold() {
          return true
        },
        insertContentAt(pos: number, _html: string) {
          const newTable = makeTable([
            ['ColA', 'ColB'],
            ['Val1', 'Val2'],
          ])
          let cursor = 0
          let insertIdx = blocks.length
          for (let i = 0; i < blocks.length; i++) {
            const end = cursor + blocks[i]!.nodeSize
            if (pos <= end) {
              insertIdx = i + 1
              break
            }
            cursor = end
          }
          blocks = [...blocks.slice(0, insertIdx), newTable, ...blocks.slice(insertIdx)]
          activeEditor.state.doc = makeDoc(blocks)
          return true
        },
        insertContent(_html: string) {
          blocks = [
            ...blocks,
            makeTable([
              ['ColA', 'ColB'],
              ['Val1', 'Val2'],
            ]),
          ]
          activeEditor.state.doc = makeDoc(blocks)
          return true
        },
      },
      setBlocks(nextBlocks: MutableContainerNode[]) {
        blocks = [...nextBlocks]
        activeEditor.state.doc = makeDoc(blocks)
      },
    }
    return activeEditor
  }

  // Case 1: confirm mode replaceText refreshes proposal.target & hunks[].target after approval.
  {
    const filePath = '/mock/post-apply-confirm.docx'
    const editor = createMutableWordEditor([
      makeHeading('Q1 Plan', 1),
      makeParagraph('Status: Draft Alpha for review.'),
      makeParagraph('Closing notes.'),
    ])
    useAgentStore.getState().clearDocumentProposals()
    documentBridge.clear()
    wordStructureIndexCache.clear()
    documentBridge.setWord(
      { activeEditor: editor } as unknown as Parameters<typeof documentBridge.setWord>[0],
      filePath,
    )
    documentBridge.beginRun('run-confirm-locate', filePath)

    const locateEvents: DocumentEvent[] = []
    const unsub = documentBridge.subscribeDocumentEvents((ev) => {
      if (ev.type === 'cursor-moved') {
        locateEvents.push(ev)
      }
    })

    try {
      let resolvePendingInserted!: () => void
      const pendingInserted = new Promise<void>((resolve) => {
        resolvePendingInserted = resolve
      })

      const handler = createAgentCommandHandler({
        execute: (cmd) => documentBridge.execute(cmd),
        sendDocumentResult: async () => {},
        getEditPolicy: () => 'confirm',
        preview: (cmd) => documentBridge.preview(cmd),
        refreshAppliedPreview: (preview, cmd, result) =>
          documentBridge.refreshAppliedWordPreview(preview, cmd, result),
        onProposalUpsert: (proposal) => {
          useAgentStore.getState().upsertDocumentProposal(proposal)
          if (proposal.operationId === 'op-confirm-replace') {
            resolvePendingInserted()
          }
        },
        onProposalStatusChange: (id, status, extra) =>
          useAgentStore.getState().updateDocumentProposalStatus(id, status, extra),
        waitForProposalDecision: (id) => registerDocumentProposalWaiter(id),
        emitDocumentEvent: (type, cmd, extra) => documentBridge.emitEvent(type, cmd, extra),
        getDocumentRevision: () => documentBridge.getState().revision,
        getDocumentGeneration: () => documentBridge.getDocumentGeneration(),
        getCurrentFilePath: () => documentBridge.getState().filePath,
        isTargetSelected: (targetPath) => targetPath === filePath,
      })

      const handlePromise = handler({
        requestId: 'req-confirm-replace',
        command: {
          action: 'replaceText',
          search: 'Draft Alpha',
          replace: 'Final Beta',
          blockIndex: 2,
          runId: 'run-confirm-locate',
          operationId: 'op-confirm-replace',
        },
      })

      await pendingInserted
      const pendingProposal = useAgentStore
        .getState()
        .documentProposals.find((p) => p.operationId === 'op-confirm-replace')
      assert.ok(pendingProposal, 'pending proposal must exist')
      assert.equal(pendingProposal.status, 'pending')
      assert.ok(pendingProposal.target, 'pending proposal target must exist')
      assert.equal(pendingProposal.target.searchText, 'Draft Alpha')
      const preApplyHash = pendingProposal.target.stableRef?.contextHash
      assert.ok(preApplyHash, 'pre-apply contextHash must be present')

      // Locate before approval succeeds at revision 0.
      assert.equal(await documentBridge.locate(pendingProposal.target), true)
      assert.equal(locateEvents.length, 1)

      // Approve and apply.
      useAgentStore.getState().approveDocumentProposal('op-confirm-replace')
      await handlePromise

      assert.equal(documentBridge.getState().revision, 1)
      const appliedProposal = useAgentStore
        .getState()
        .documentProposals.find((p) => p.operationId === 'op-confirm-replace')
      assert.ok(appliedProposal, 'applied proposal must exist')
      assert.equal(appliedProposal.status, 'applied')
      assert.ok(appliedProposal.target, 'applied proposal target must exist')
      const docVer = appliedProposal.target.docVersion
      assert.ok(docVer && typeof docVer === 'object', 'refreshed docVersion must be an object')
      assert.equal(docVer.revision, 1)
      assert.equal(docVer.documentGeneration, documentBridge.getDocumentGeneration())
      assert.equal(appliedProposal.target.searchText, 'Final Beta')
      assert.notEqual(appliedProposal.target.stableRef?.contextHash, preApplyHash)

      // Locate primary target & hunk target immediately after approval -> both return true and emit cursor-moved.
      assert.equal(await documentBridge.locate(appliedProposal.target), true)
      assert.equal(locateEvents.length, 2)
      assert.equal(locateEvents[1]!.position?.blockIndex, 2)
      assert.equal(locateEvents[1]!.text, 'Final Beta')
      assert.ok(
        (locateEvents[1]!.position?.endOffset ?? 0) - (locateEvents[1]!.position?.offset ?? 0) === 'Final Beta'.length,
        'located range must match replaced text length',
      )

      const hunkTarget = appliedProposal.preview.hunks[0]?.target
      assert.ok(hunkTarget, 'hunk target must exist')
      assert.equal(await documentBridge.locate(hunkTarget), true)
      assert.equal(locateEvents.length, 3)

      // Case 3: Subsequent user edit bumps revision to 2 -> locating historical proposal MUST return STALE_VERSION.
      documentBridge.markUserEdit()
      assert.equal(documentBridge.getState().revision, 2)
      assert.equal(await documentBridge.locate(appliedProposal.target), 'STALE_VERSION')
      assert.equal(locateEvents.length, 3, 'STALE_VERSION locate must not emit cursor-moved')
    } finally {
      unsub()
      documentBridge.endRun('run-confirm-locate')
      documentBridge.clear()
      useAgentStore.getState().clearDocumentProposals()
    }
  }

  // Case 2: auto-apply mode across replaceText, formatText, editTable (set_cell & insert), deleteBlock, and batchEdits.
  {
    const filePath = '/mock/post-apply-auto.docx'
    const editor = createMutableWordEditor([
      makeHeading('Auto Apply Doc', 1),
      makeParagraph('Replace old token here.'),
      makeParagraph('Format this target paragraph.'),
      makeTable([
        ['Name', 'Score'],
        ['Alice', '90'],
      ]),
      makeParagraph('Delete me soon.'),
      makeParagraph('Surviving neighbor paragraph.'),
    ])
    useAgentStore.getState().clearDocumentProposals()
    documentBridge.clear()
    wordStructureIndexCache.clear()
    documentBridge.setWord(
      { activeEditor: editor } as unknown as Parameters<typeof documentBridge.setWord>[0],
      filePath,
    )
    documentBridge.beginRun('run-auto-locate', filePath)

    const locateEvents: DocumentEvent[] = []
    const unsub = documentBridge.subscribeDocumentEvents((ev) => {
      if (ev.type === 'cursor-moved') {
        locateEvents.push(ev)
      }
    })

    try {
      const handler = createAgentCommandHandler({
        execute: (cmd) => documentBridge.execute(cmd),
        sendDocumentResult: async () => {},
        getEditPolicy: () => 'auto-apply',
        preview: (cmd) => documentBridge.preview(cmd),
        refreshAppliedPreview: (preview, cmd, result) =>
          documentBridge.refreshAppliedWordPreview(preview, cmd, result),
        onProposalUpsert: (proposal) => useAgentStore.getState().upsertDocumentProposal(proposal),
        onProposalStatusChange: (id, status, extra) =>
          useAgentStore.getState().updateDocumentProposalStatus(id, status, extra),
        getDocumentRevision: () => documentBridge.getState().revision,
        getDocumentGeneration: () => documentBridge.getDocumentGeneration(),
        getCurrentFilePath: () => documentBridge.getState().filePath,
        isTargetSelected: (targetPath) => targetPath === filePath,
      })

      const runAuto = async (
        opId: string,
        command: Parameters<typeof documentBridge.execute>[0],
      ) => {
        await handler({
          requestId: `req-${opId}`,
          command: {
            ...command,
            runId: 'run-auto-locate',
            operationId: opId,
          },
        })
        const proposal = useAgentStore
          .getState()
          .documentProposals.find((p) => p.operationId === opId)
        assert.ok(proposal, `proposal ${opId} must be upserted`)
        assert.equal(proposal.status, 'applied', `proposal ${opId} must be applied`)
        return proposal
      }

      // 2a. replaceText
      const pReplace = await runAuto('op-auto-replace', {
        action: 'replaceText',
        search: 'old token',
        replace: 'fresh token',
        blockIndex: 2,
      })
      assert.equal(await documentBridge.locate(pReplace.target!), true)
      assert.equal(locateEvents[locateEvents.length - 1]!.position?.blockIndex, 2)

      // 2b. formatText
      const pFormat = await runAuto('op-auto-format', {
        action: 'formatText',
        blockIndex: 3,
        bold: true,
      })
      assert.equal(await documentBridge.locate(pFormat.target!), true)
      assert.equal(locateEvents[locateEvents.length - 1]!.position?.blockIndex, 3)

      // 2c. editTable set_cell
      const pTableCell = await runAuto('op-auto-table-cell', {
        action: 'editTable',
        operation: 'set_cell',
        tableIndex: 1,
        row: 2,
        col: 2,
        text: '98',
      })
      assert.equal(await documentBridge.locate(pTableCell.target!), true)
      assert.equal(locateEvents[locateEvents.length - 1]!.position?.blockKind, 'table')

      // 2d. editTable insert
      const pTableInsert = await runAuto('op-auto-table-insert', {
        action: 'editTable',
        operation: 'insert',
        afterBlock: 4,
        rows: 2,
        cols: 2,
      })
      assert.equal(await documentBridge.locate(pTableInsert.target!), true)
      assert.equal(locateEvents[locateEvents.length - 1]!.position?.blockKind, 'table')

      // 2e. deleteBlock (deletes block 6 "Delete me soon.", clamps to surviving neighbor block 6)
      const pDelete = await runAuto('op-auto-delete', {
        action: 'deleteBlock',
        blockIndex: 6,
      })
      assert.equal(pDelete.target?.stableRef, undefined, 'deleted block stale stableRef must be cleared')
      assert.equal(await documentBridge.locate(pDelete.target!), true)
      assert.equal(locateEvents[locateEvents.length - 1]!.position?.blockIndex, 6)

      // 2f. batchEdits (replaceText + formatText + editTable)
      const pBatch = await runAuto('op-auto-batch', {
        action: 'batchEdits',
        edits: [
          { action: 'replaceText', search: 'fresh token', replace: 'batched token', blockIndex: 2 },
          { action: 'formatText', blockIndex: 3, bold: true },
          { action: 'editTable', operation: 'set_cell', tableIndex: 1, row: 2, col: 2, text: '100' },
        ],
      })
      assert.equal(pBatch.preview.hunks.length, 3)
      assert.ok(pBatch.preview.hunks[0]!.before.includes('fresh token'), 'hunk before diff text must be preserved')
      assert.ok(pBatch.preview.hunks[0]!.after.includes('batched token'), 'hunk after diff text must be preserved')
      assert.equal(await documentBridge.locate(pBatch.target!), true)
      for (const hunk of pBatch.preview.hunks) {
        assert.ok(hunk.target, 'each batch hunk must have refreshed target')
        assert.equal(await documentBridge.locate(hunk.target), true)
      }

      // 2g. deleteBlock with clearedOnly: true & empty document returning NOT_FOUND
      editor.setBlocks([makeParagraph('')])
      const clearedPreview = await documentBridge.preview({ action: 'deleteBlock', blockIndex: 1 })
      const clearedRefreshed = await documentBridge.refreshAppliedWordPreview(
        clearedPreview,
        { action: 'deleteBlock', blockIndex: 1 },
        { success: true, changed: false, deletedBlock: 1, clearedOnly: true },
      )
      assert.ok(clearedRefreshed.target?.stableRef, 'clearedOnly block must rebind stableRef')
      assert.equal(await documentBridge.locate(clearedRefreshed.target!), true)

      editor.setBlocks([])
      const emptyRefreshed = await documentBridge.refreshAppliedWordPreview(
        clearedPreview,
        { action: 'deleteBlock', blockIndex: 1 },
        { success: true, changed: true, deletedBlock: 1 },
      )
      assert.equal(emptyRefreshed.target?.stableRef, undefined)
      assert.equal(emptyRefreshed.target?.position, undefined)
      assert.equal(await documentBridge.locate(emptyRefreshed.target!), 'NOT_FOUND')
    } finally {
      unsub()
      documentBridge.endRun('run-auto-locate')
      documentBridge.clear()
      useAgentStore.getState().clearDocumentProposals()
    }
  }

  // Case 4: DocumentProposalCard locate feedback classification and non-silent wiring contract.
  {
    assert.equal(classifyProposalLocateFeedback(true), null)
    assert.equal(classifyProposalLocateFeedback('STALE_VERSION'), 'STALE_VERSION')
    assert.equal(classifyProposalLocateFeedback('NOT_FOUND'), 'NOT_FOUND')
    assert.equal(classifyProposalLocateFeedback(false), 'FAILED')

    const cardSource = readFileSync(
      resolve(process.cwd(), 'src/components/agent/DocumentProposalCard.tsx'),
      'utf8',
    )
    assert.equal(
      cardSource.includes('void documentBridge.locate('),
      false,
      'DocumentProposalCard must not silently discard documentBridge.locate return values',
    )
    assert.ok(
      cardSource.includes('data-testid="proposal-locate-feedback"'),
      'DocumentProposalCard must render locate feedback test id',
    )
    assert.ok(
      cardSource.includes('data-locate-outcome={locateFeedback}'),
      'DocumentProposalCard must expose locate feedback outcome attribute',
    )
  }
}

async function main(): Promise<void> {
  await verifyVisibleWordOperations()
  await verifyEnhancedWordOperations()
  await verifyExcelAndPdfAdapters()
  await verifyExcelWorkbookCacheRangeSlicingAndByteBudget()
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
  await verifyStrictRunBindingRejectsUnregisteredRunId()
  await verifyAutoLocateBridgeEvents()
  await verifyExcelRollbackGenerationEchoAndRichText()
  await verifyWordBatchHistoryIsolationAndFormatRollback()
  await verifyBatchEditsStaleTabAndCancellationGuards()
  await verifyExcelCellEditGuardAndFormulaPrefixAlignment()
  await verifyPreviewLocateAndConfirmGate()
  await verifyCase01RevisionAndRollbackGuards()
  await verifyCase02SharedVirtualBatchState()
  await verifyPreviewCancelBarrierAndEndRunCleanup()
  await verifyCase03Case04AndPdfAsyncRevisionGuards()
  await verifyCase05And06RollbackHistoryIsolation()
  await verifyPdfPageCacheBudgetOutlineAndLocate()
  await verifyWordStructureCacheAndDuplicateParagraphLocate()
  await verifyReadOutlineSliceVersionAndReadonlyLocator()
  await verifyMultiTargetRunBindingsExecutionLedgerAndRollback()
  await verifyLazyModuleLoadingAndRetryContracts()
  await verifyPdfVirtualBatchStateAndRevisionGuards()
  await verifyWordProposalLocateRefreshAfterApply()
  console.log('PASS visible Word, Excel, PDF, presentation, and code Agent document operations')
}

void main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
