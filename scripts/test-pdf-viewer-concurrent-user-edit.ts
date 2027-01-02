import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import {
  documentBridge,
  type DocumentEditResult,
  type PdfDocumentBridgeAdapter,
} from '../src/lightweight-office/agent/document-bridge'
import { createDeferredPdfUserEditTracker } from '../src/lightweight-office/editors/PdfViewer'
import {
  createPdfBatchMutationGate,
  createPdfBridgeAdapter,
  type UsePdfBridgeAdapterOptions,
} from '../src/lightweight-office/editors/use-pdf-bridge-adapter'
import type { MuPdfWorkerClient } from '../src/lightweight-office/pdf/mupdf-client'
import type {
  PdfMutationResult,
  PdfPageInfo,
  PdfTextAnnotationRecord,
  PdfTextLayer,
} from '../src/lightweight-office/pdf/mupdf-protocol'
import type { SystemFontFace } from '../src/lightweight-office/utils/system-fonts'
import type { DocumentEvent } from '../src/types/document'

function createDeferred<T>() {
  let resolvePromise!: (value: T) => void
  let rejectPromise!: (reason?: unknown) => void
  const promise = new Promise<T>((resolveFn, rejectFn) => {
    resolvePromise = resolveFn
    rejectPromise = rejectFn
  })
  return { promise, resolve: resolvePromise, reject: rejectPromise }
}

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve()
  await Promise.resolve()
}

async function testCase07ConcurrentUserEditTriggersConflictOnSecondWrite(): Promise<void> {
  documentBridge.clear()
  const tracker = createDeferredPdfUserEditTracker(documentBridge)
  const detach = tracker.attach()
  const events: DocumentEvent[] = []
  const unsubEvents = documentBridge.subscribeDocumentEvents((event) => events.push(event))

  let replaceCalls = 0
  const firstWriteEntered = createDeferred<void>()
  const firstWriteGate = createDeferred<DocumentEditResult>()
  let liveText = 'Original PDF paragraph'

  const adapter: PdfDocumentBridgeAdapter = {
    readDocument: () => liveText,
    replaceText: async (search, replace) => {
      replaceCalls += 1
      if (replaceCalls === 1) {
        firstWriteEntered.resolve()
        const result = await firstWriteGate.promise
        liveText = liveText.replace(search, replace)
        return result
      }
      liveText = liveText.replace(search, replace)
      return { success: true, changed: true }
    },
  }

  documentBridge.setPdfAdapter(adapter, 'case-07.pdf')
  documentBridge.beginRun('case-07-run', 'case-07.pdf')

  const firstPromise = documentBridge.execute({
    action: 'replaceText',
    search: 'Original',
    replace: 'AgentFirst',
    runId: 'case-07-run',
    operationId: 'case-07-op-1',
    baseRevision: 0,
  })

  await firstWriteEntered.promise
  assert.equal(documentBridge.isAgentMutating(), true)
  assert.equal(documentBridge.getState().revision, 0)
  tracker.recordUserEdit()
  liveText = `${liveText} [user edit]`
  assert.equal(tracker.hasPendingUserEdit(), true)
  assert.equal(documentBridge.getState().revision, 0)

  firstWriteGate.resolve({ success: true, changed: true })
  const firstResult = await firstPromise as DocumentEditResult
  assert.equal(firstResult.success, true)
  assert.equal(firstResult.revision, 1)
  await flushMicrotasks()
  assert.equal(documentBridge.isAgentMutating(), false)
  assert.equal(tracker.hasPendingUserEdit(), false)
  assert.equal(documentBridge.getState().revision, 2)

  const secondResult = await documentBridge.execute({
    action: 'replaceText',
    search: 'AgentFirst',
    replace: 'AgentOverwrite',
    runId: 'case-07-run',
    operationId: 'case-07-op-2',
  }) as DocumentEditResult

  assert.equal(secondResult.success, false)
  assert.match(String(secondResult.error ?? ''), /Document revision conflict: expected 1, current 2/)
  assert.equal(replaceCalls, 1)
  assert.ok(events.some((event) => event.type === 'conflict' && event.operationId === 'case-07-op-2'))

  documentBridge.endRun('case-07-run')
  unsubEvents()
  detach()
  documentBridge.clear()
}

async function testConcurrentUserEditFlushesAfterRejectedOperation(): Promise<void> {
  documentBridge.clear()
  const tracker = createDeferredPdfUserEditTracker(documentBridge)
  const detach = tracker.attach()
  const entered = createDeferred<void>()
  const gate = createDeferred<DocumentEditResult>()

  documentBridge.setPdfAdapter({
    readDocument: () => 'Sample PDF text',
    replaceText: async () => {
      entered.resolve()
      return gate.promise
    },
  }, 'rejected-op.pdf')
  documentBridge.beginRun('rejected-run', 'rejected-op.pdf')

  const opPromise = documentBridge.execute({
    action: 'replaceText',
    search: 'Missing',
    replace: 'Updated',
    runId: 'rejected-run',
    operationId: 'rejected-op-1',
    baseRevision: 0,
  })
  await entered.promise
  assert.equal(documentBridge.isAgentMutating(), true)
  tracker.recordUserEdit()
  assert.equal(tracker.hasPendingUserEdit(), true)

  gate.resolve({ success: false, changed: false, error: 'Text not found' })
  const opResult = await opPromise as DocumentEditResult
  assert.equal(opResult.success, false)

  await flushMicrotasks()
  assert.equal(documentBridge.isAgentMutating(), false)
  assert.equal(tracker.hasPendingUserEdit(), false)
  assert.equal(documentBridge.getState().revision, 1)

  documentBridge.endRun('rejected-run')
  detach()
  documentBridge.clear()
}

async function testMultipleConcurrentUserEditsCoalesceToSingleBump(): Promise<void> {
  documentBridge.clear()
  const tracker = createDeferredPdfUserEditTracker(documentBridge)
  const detach = tracker.attach()
  const entered = createDeferred<void>()
  const gate = createDeferred<DocumentEditResult>()

  documentBridge.setPdfAdapter({
    readDocument: () => 'Coalesce test PDF',
    replaceText: async () => { entered.resolve(); return gate.promise },
  }, 'coalesce.pdf')
  documentBridge.beginRun('coalesce-run', 'coalesce.pdf')

  const opPromise = documentBridge.execute({
    action: 'replaceText', search: 'Coalesce', replace: 'Merged',
    runId: 'coalesce-run', operationId: 'coalesce-op-1', baseRevision: 0,
  })
  await entered.promise
  tracker.recordUserEdit()
  tracker.recordUserEdit()
  tracker.recordUserEdit()
  assert.equal(tracker.hasPendingUserEdit(), true)

  gate.resolve({ success: true, changed: true })
  const opResult = await opPromise as DocumentEditResult
  assert.equal(opResult.success, true)
  assert.equal(opResult.revision, 1)

  await flushMicrotasks()
  assert.equal(documentBridge.getState().revision, 2)
  assert.equal(tracker.hasPendingUserEdit(), false)
  tracker.flush()
  assert.equal(documentBridge.getState().revision, 2)

  documentBridge.endRun('coalesce-run')
  detach()
  documentBridge.clear()
}

async function testSynchronousUserEditOutsideAgentMutation(): Promise<void> {
  documentBridge.clear()
  const tracker = createDeferredPdfUserEditTracker(documentBridge)
  const detach = tracker.attach()
  documentBridge.setPdfAdapter({ readDocument: () => 'Sync PDF' }, 'sync.pdf')
  assert.equal(documentBridge.isAgentMutating(), false)
  tracker.recordUserEdit()
  assert.equal(documentBridge.getState().revision, 1)
  assert.equal(tracker.hasPendingUserEdit(), false)
  detach()
  documentBridge.clear()
}

async function testDocumentSwitchClearsPendingUserEdit(): Promise<void> {
  documentBridge.clear()
  const tracker = createDeferredPdfUserEditTracker(documentBridge)
  const detach = tracker.attach()
  const entered = createDeferred<void>()
  const gate = createDeferred<DocumentEditResult>()

  documentBridge.setPdfAdapter({
    readDocument: () => 'Doc A content',
    replaceText: async () => { entered.resolve(); return gate.promise },
  }, 'doc-a.pdf')
  documentBridge.beginRun('switch-run', 'doc-a.pdf')

  const opPromise = documentBridge.execute({
    action: 'replaceText', search: 'Doc A', replace: 'Doc A Updated',
    runId: 'switch-run', operationId: 'switch-op-1', baseRevision: 0,
  })
  await entered.promise
  tracker.recordUserEdit()
  assert.equal(tracker.hasPendingUserEdit(), true)

  documentBridge.setPdfAdapter({ readDocument: () => 'Doc B content' }, 'doc-b.pdf')
  assert.equal(tracker.hasPendingUserEdit(), false)
  assert.equal(documentBridge.getState().revision, 0)

  gate.resolve({ success: true, changed: true })
  const staleResult = await opPromise as DocumentEditResult
  assert.equal(staleResult.success, false)
  await flushMicrotasks()
  assert.equal(documentBridge.getState().filePath, 'doc-b.pdf')
  assert.equal(documentBridge.getState().revision, 0)

  documentBridge.endRun('switch-run')
  detach()
  documentBridge.clear()
}

async function testExplicitResetCancelsScheduledMicrotaskFlush(): Promise<void> {
  let mutating = true
  let markCalls = 0
  let eventListener: ((event: { type: string }) => void) | null = null
  const tracker = createDeferredPdfUserEditTracker({
    isAgentMutating: () => mutating,
    markUserEdit: () => { markCalls += 1 },
    subscribeDocumentEvents: (listener: (event: { type: string }) => void) => { eventListener = listener; return () => { eventListener = null } },
    subscribeIdentityReset: () => () => {},
  })
  const detach = tracker.attach()
  tracker.recordUserEdit()
  eventListener!({ type: 'operation-applied' })
  mutating = false
  tracker.reset()
  await flushMicrotasks()
  assert.equal(markCalls, 0)
  detach()
}

function testPdfViewerWiringHasNoRawGuardedMarkUserEdit(): void {
  const source = readFileSync(resolve(process.cwd(), 'src/lightweight-office/editors/PdfViewer.tsx'), 'utf8')
  assert.equal(/if\s*\(\s*!documentBridge\.isAgentMutating\(\)\s*\)\s*\{\s*documentBridge\.markUserEdit\(\)/m.test(source), false)
  const recordCalls = source.match(/deferredUserEditTrackerRef\.current\?\.recordUserEdit\(\)/g) ?? []
  assert.equal(recordCalls.length, 5)
}

const TEST_FALLBACK_FACE: SystemFontFace = {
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

function makeTextAnnot(id: string, text: string): PdfTextAnnotationRecord {
  return {
    id,
    type: 'text',
    pageIndex: 0,
    rect: { x: 0.1, y: 0.1, width: 0.4, height: 0.1 },
    text,
    font: {
      fontId: TEST_FALLBACK_FACE.fontId,
      familyName: TEST_FALLBACK_FACE.familyName,
      faceIndex: TEST_FALLBACK_FACE.faceIndex,
      weight: TEST_FALLBACK_FACE.weight,
      style: TEST_FALLBACK_FACE.style,
    },
    fontSize: 12,
    underline: false,
    color: '#000000',
  }
}

async function testConcurrentUserEditDuringBatchEditsIsolatedAndPreserved(): Promise<void> {
  documentBridge.clear()
  const batchGate = createPdfBatchMutationGate()
  const tracker = createDeferredPdfUserEditTracker(documentBridge, {
    isBatchActive: () => batchGate.isBatchActive(),
  })
  const detach = tracker.attach()

  const pages: PdfPageInfo[] = [{ index: 0, width: 612, height: 792 }]
  let annotations: PdfTextAnnotationRecord[] = [
    makeTextAnnot('annot-1', 'Alpha original'),
    makeTextAnnot('annot-2', 'Beta original'),
  ]
  const undoStack: PdfTextAnnotationRecord[][] = []
  let batchOpen = false
  let batchSnapshot: PdfTextAnnotationRecord[] | null = null
  let batchMutated = false
  const executionLog: string[] = []
  let userMutationBatchOpen: boolean | null = null
  let step2Executed = false

  const step1Entered = createDeferred<void>()
  const step1Gate = createDeferred<void>()

  const makeResult = (extra?: Partial<PdfMutationResult>): PdfMutationResult => ({
    annotations: annotations.map((a) => ({ ...a })),
    canUndo: undoStack.length > 0 || (batchOpen && batchMutated),
    canRedo: false,
    dirty: undoStack.length > 0 || (batchOpen && batchMutated),
    ...extra,
  })

  const applyWorkerUpsert = (record: PdfTextAnnotationRecord): PdfMutationResult => {
    if (!batchOpen) {
      undoStack.push(annotations.map((a) => ({ ...a })))
    } else {
      batchMutated = true
    }
    const exists = annotations.some((a) => a.id === record.id)
    annotations = exists
      ? annotations.map((a) => (a.id === record.id ? record : a))
      : [...annotations, record]
    return makeResult()
  }

  const client = {
    extractText: async () => annotations.map((a) => a.text).join('\n'),
    loadTextLayer: async (pageIndex: number): Promise<PdfTextLayer> => ({
      pageIndex,
      lines: [],
      paragraphs: [],
      images: [],
    }),
    invalidateTextLayer: () => {},
    beginBatch: async () => {
      executionLog.push('beginBatch')
      batchOpen = true
      batchSnapshot = annotations.map((a) => ({ ...a }))
      batchMutated = false
      return { active: true }
    },
    endBatch: async () => {
      executionLog.push('endBatch')
      if (batchOpen && batchMutated && batchSnapshot) {
        undoStack.push(batchSnapshot)
      }
      batchOpen = false
      batchSnapshot = null
      batchMutated = false
      return makeResult()
    },
    undo: async (opts?: { discardRedo?: boolean; rollbackActiveBatch?: boolean }) => {
      executionLog.push(`undo(rollbackActiveBatch=${Boolean(opts?.rollbackActiveBatch)})`)
      if (opts?.rollbackActiveBatch && batchOpen && batchSnapshot) {
        annotations = batchSnapshot.map((a) => ({ ...a }))
        batchMutated = false
        return makeResult({ batchRolledBack: true })
      }
      const prev = undoStack.pop()
      if (prev) {
        annotations = prev
      }
      return makeResult()
    },
  } as unknown as MuPdfWorkerClient

  const annotationsRef = { current: annotations as UsePdfBridgeAdapterOptions['annotationsRef']['current'] }
  const mutationQueueRef = { current: Promise.resolve() }
  const queuedEditsRef = { current: 0 }
  const editEpochRef = { current: 1 }
  const clientRef = { current: client }

  const options: UsePdfBridgeAdapterOptions = {
    filePath: 'batch-concurrent.pdf',
    pages,
    canAnnotate: true,
    canEdit: true,
    clientRef,
    pagesRef: { current: pages },
    currentPageRef: { current: 1 },
    annotationsRef,
    editEpochRef,
    queuedEditsRef,
    mutationQueueRef,
    batchMutationGate: batchGate,
    bodyEditedPagesRef: { current: new Set<number>() },
    forcedRerenderRef: { current: new Set<number>() },
    textLayersRef: { current: new Map<number, PdfTextLayer>() },
    setTextLayerVersion: () => {},
    setRenderDispatchTick: () => {},
    applyMutationResult: (res) => {
      annotations = res.annotations.filter((a): a is PdfTextAnnotationRecord => a.type === 'text')
      annotationsRef.current = annotations
    },
    eligibleFontFaces: [TEST_FALLBACK_FACE],
    selectFontFace: () => TEST_FALLBACK_FACE,
    upsertText: async (_c, record) => {
      if (record.text.includes('AgentStep1')) {
        executionLog.push(`agentStep1(batchOpen=${batchOpen})`)
        step1Entered.resolve()
        await step1Gate.promise
      } else if (record.text.includes('AgentStep2')) {
        step2Executed = true
        executionLog.push(`agentStep2(batchOpen=${batchOpen})`)
      }
      return applyWorkerUpsert(record)
    },
    withWorkerTextFonts: async (_o, _r, apply) => apply(undefined, undefined),
  }

  const adapter = createPdfBridgeAdapter(() => options)
  documentBridge.setPdfAdapter(adapter, 'batch-concurrent.pdf')
  documentBridge.beginRun('batch-run', 'batch-concurrent.pdf')

  const batchPromise = documentBridge.execute({
    action: 'batchEdits',
    runId: 'batch-run',
    operationId: 'batch-op-1',
    baseRevision: 0,
    edits: [
      { tool: 'replace_text', args: { search: 'Alpha original', replace: 'AgentStep1' } },
      { tool: 'replace_text', args: { search: 'Beta original', replace: 'AgentStep2' } },
    ],
  }) as Promise<{
    success: boolean
    changed?: boolean
    rolledBack?: boolean
    appliedCount?: number
    failedIndex?: number
    error?: string
  }>

  await step1Entered.promise
  assert.equal(batchOpen, true)
  assert.equal(batchGate.isBatchActive(), true)
  assert.equal(documentBridge.isAgentMutating(), true)
  assert.equal(documentBridge.getState().revision, 0)

  // Simulate PdfViewer.queueMutation triggered by the user during batch step 1.
  queuedEditsRef.current += 1
  editEpochRef.current += 1
  tracker.recordUserEdit()

  // Revision must increment immediately before step 2 is dispatched.
  assert.equal(documentBridge.getState().revision, 1)
  assert.equal(tracker.hasPendingUserEdit(), false)

  const userMutationPromise = batchGate.enqueueUserMutation(mutationQueueRef, async () => {
    try {
      userMutationBatchOpen = batchOpen
      executionLog.push(`userEdit(batchOpen=${batchOpen})`)
      const res = applyWorkerUpsert(makeTextAnnot('user-annot', 'User preserved edit'))
      options.applyMutationResult(res)
      tracker.flush()
    } finally {
      queuedEditsRef.current -= 1
    }
  })

  // User mutation must not execute while the Agent batch transaction is open.
  await flushMicrotasks()
  assert.equal(userMutationBatchOpen, null)

  // Release step 1 so batchEdits checks revision before step 2, rolls back step 1, and closes batch.
  step1Gate.resolve()
  const batchResult = await batchPromise
  await userMutationPromise

  assert.equal(batchResult.success, false)
  assert.equal(batchResult.rolledBack, true)
  assert.equal(batchResult.changed, false)
  assert.equal(batchResult.appliedCount, 0)
  assert.equal(batchResult.failedIndex, 1)
  assert.match(String(batchResult.error ?? ''), /Document revision conflict: expected 0, current 1/)
  assert.equal(step2Executed, false)
  assert.equal(batchGate.isBatchActive(), false)
  assert.equal(batchOpen, false)
  assert.equal(userMutationBatchOpen, false)

  // Execution order must be strictly isolated: beginBatch -> agentStep1 -> undo -> endBatch -> userEdit.
  assert.deepEqual(executionLog, [
    'beginBatch',
    'agentStep1(batchOpen=true)',
    'undo(rollbackActiveBatch=true)',
    'endBatch',
    'userEdit(batchOpen=false)',
  ])

  // Agent step 1 was rolled back, while user edit is 100% preserved.
  const texts = annotations.map((a) => a.text)
  assert.deepEqual(texts, ['Alpha original', 'Beta original', 'User preserved edit'])

  // User undo stack is independent of Agent rollback: 1 undo reverts only the user edit.
  assert.equal(undoStack.length, 1)
  const userUndoRes = await client.undo()
  options.applyMutationResult(userUndoRes)
  assert.deepEqual(annotations.map((a) => a.text), ['Alpha original', 'Beta original'])

  documentBridge.endRun('batch-run')
  detach()
  documentBridge.clear()
}

async function testConcurrentMultipleUserEditsDuringBatchEditsPreserveFifoOrder(): Promise<void> {
  const batchGate = createPdfBatchMutationGate()
  const mutationQueueRef = { current: Promise.resolve() }
  const order: string[] = []

  const release = batchGate.enterBatch()
  const p1 = batchGate.enqueueUserMutation(mutationQueueRef, async () => {
    order.push('user-1')
  })
  const p2 = batchGate.enqueueUserMutation(mutationQueueRef, async () => {
    order.push('user-2')
  })

  await flushMicrotasks()
  assert.deepEqual(order, [])

  release()
  await Promise.all([p1, p2])
  assert.deepEqual(order, ['user-1', 'user-2'])
}

function testPdfViewerWiringIncludesBatchMutationGate(): void {
  const source = readFileSync(resolve(process.cwd(), 'src/lightweight-office/editors/PdfViewer.tsx'), 'utf8')
  assert.match(source, /createPdfBatchMutationGate\(\)/)
  assert.match(source, /batchMutationGateRef\.current!\.enqueueUserMutation\(/)
  assert.match(source, /batchMutationGate:\s*batchMutationGateRef\.current/)
}

async function main(): Promise<void> {
  await testCase07ConcurrentUserEditTriggersConflictOnSecondWrite()
  await testConcurrentUserEditFlushesAfterRejectedOperation()
  await testMultipleConcurrentUserEditsCoalesceToSingleBump()
  await testSynchronousUserEditOutsideAgentMutation()
  await testDocumentSwitchClearsPendingUserEdit()
  await testExplicitResetCancelsScheduledMicrotaskFlush()
  testPdfViewerWiringHasNoRawGuardedMarkUserEdit()
  await testConcurrentUserEditDuringBatchEditsIsolatedAndPreserved()
  await testConcurrentMultipleUserEditsDuringBatchEditsPreserveFifoOrder()
  testPdfViewerWiringIncludesBatchMutationGate()
  console.log('PASS PDF concurrent user-edit deferred reporting tests')
}

main().catch((error) => { console.error(error); process.exitCode = 1 })
