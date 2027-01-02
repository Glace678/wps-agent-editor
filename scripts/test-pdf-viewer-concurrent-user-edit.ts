import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import {
  documentBridge,
  type DocumentEditResult,
  type PdfDocumentBridgeAdapter,
} from '../src/lightweight-office/agent/document-bridge'
import {
  createDeferredPdfUserEditTracker,
  schedulePdfUserMutation,
} from '../src/lightweight-office/editors/PdfViewer'
import {
  createPdfAgentBatchGate,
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

const TEST_FONT_FACE: SystemFontFace = {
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

function makeTestAnnotation(id: string, text: string): PdfTextAnnotationRecord {
  return {
    id,
    type: 'text',
    pageIndex: 0,
    rect: { x: 0.1, y: 0.1, width: 0.3, height: 0.05 },
    text,
    font: {
      fontId: TEST_FONT_FACE.fontId,
      familyName: TEST_FONT_FACE.familyName,
      faceIndex: TEST_FONT_FACE.faceIndex,
      weight: 400,
      style: 'normal',
    },
    fontSize: 12,
    underline: false,
    color: '#000000',
  }
}

async function testConcurrentUserEditDuringBatchEditsTriggersConflictAndPreservesUserEdit(): Promise<void> {
  documentBridge.clear()
  const batchGate = createPdfAgentBatchGate()
  const tracker = createDeferredPdfUserEditTracker(documentBridge, {
    isAgentBatchActive: () => batchGate.isActive(),
  })
  const detach = tracker.attach()

  let batchOpen = false
  let batchBaseline: PdfTextAnnotationRecord[] | null = null
  let annotations: PdfTextAnnotationRecord[] = []
  const undoStack: PdfTextAnnotationRecord[][] = []
  const executionLog: string[] = []
  let userRanWithBatchOpen: boolean | null = null
  let upsertCalls = 0
  const step1Entered = createDeferred<void>()
  const step1Gate = createDeferred<void>()

  const makeResult = (extra?: Partial<PdfMutationResult>): PdfMutationResult => ({
    annotations: [...annotations],
    canUndo: undoStack.length > 0,
    canRedo: false,
    dirty: undoStack.length > 0 || batchOpen,
    ...extra,
  })

  const client = {
    beginBatch: async () => {
      executionLog.push('beginBatch')
      batchOpen = true
      batchBaseline = [...annotations]
      return { active: true }
    },
    endBatch: async () => {
      executionLog.push('endBatch')
      batchOpen = false
      if (batchBaseline !== null) {
        undoStack.push(batchBaseline)
        batchBaseline = null
      }
      return makeResult()
    },
    extractText: async () => annotations.map((a) => a.text).join('\n'),
    loadTextLayer: async (pageIndex: number): Promise<PdfTextLayer> => ({
      pageIndex,
      lines: [],
      paragraphs: [],
      images: [],
    }),
    invalidateTextLayer: () => {},
    undo: async (opts?: { discardRedo?: boolean; rollbackActiveBatch?: boolean }) => {
      if (opts?.rollbackActiveBatch && batchOpen && batchBaseline !== null) {
        executionLog.push('rollbackActiveBatch')
        annotations = [...batchBaseline]
        batchBaseline = null
        return makeResult({ batchRolledBack: true })
      }
      executionLog.push('undo')
      const prev = undoStack.pop()
      if (prev) annotations = [...prev]
      return makeResult()
    },
  } as unknown as MuPdfWorkerClient

  const pages: PdfPageInfo[] = [{ index: 0, width: 612, height: 792 }]
  const annotationsRef = { current: annotations as UsePdfBridgeAdapterOptions['annotationsRef']['current'] }
  const mutationQueueRef = { current: Promise.resolve() }

  const options: UsePdfBridgeAdapterOptions = {
    filePath: 'batch-concurrent.pdf',
    pages,
    canAnnotate: true,
    canEdit: true,
    clientRef: { current: client },
    pagesRef: { current: pages },
    currentPageRef: { current: 1 },
    annotationsRef,
    editEpochRef: { current: 1 },
    queuedEditsRef: { current: 0 },
    mutationQueueRef,
    agentBatchGate: batchGate,
    onAgentBatchStart: () => tracker.flush(),
    bodyEditedPagesRef: { current: new Set<number>() },
    forcedRerenderRef: { current: new Set<number>() },
    textLayersRef: { current: new Map<number, PdfTextLayer>() },
    setTextLayerVersion: () => {},
    setRenderDispatchTick: () => {},
    applyMutationResult: (res) => {
      annotations = res.annotations.filter((a): a is PdfTextAnnotationRecord => a.type === 'text')
      annotationsRef.current = annotations
    },
    eligibleFontFaces: [TEST_FONT_FACE],
    selectFontFace: () => TEST_FONT_FACE,
    upsertText: async (_c, record) => {
      upsertCalls += 1
      executionLog.push(`agentStep${upsertCalls}:batchOpen=${batchOpen}`)
      if (upsertCalls === 1) {
        step1Entered.resolve()
        await step1Gate.promise
      }
      if (!batchOpen) undoStack.push([...annotations])
      annotations = [...annotations, record]
      return makeResult()
    },
    withWorkerTextFonts: async (_o, _r, apply) => apply(undefined, undefined),
  }

  const adapter = createPdfBridgeAdapter(() => options)
  documentBridge.setPdfAdapter(adapter, 'batch-concurrent.pdf')
  documentBridge.beginRun('batch-concurrent-run', 'batch-concurrent.pdf')

  const batchPromise = documentBridge.execute({
    action: 'batchEdits',
    runId: 'batch-concurrent-run',
    operationId: 'batch-op-1',
    edits: [
      { tool: 'insert_text', args: { text: 'AGENT_STEP_1', position: 'end' } },
      { tool: 'insert_text', args: { text: 'AGENT_STEP_2', position: 'end' } },
    ],
  })

  await step1Entered.promise
  assert.equal(documentBridge.isAgentMutating(), true)
  assert.equal(batchGate.isActive(), true)
  assert.equal(batchOpen, true)
  assert.equal(documentBridge.getState().revision, 0)

  // Simulate PdfViewer.queueMutation() during step 1 of batchEdits
  tracker.recordUserEdit()
  assert.equal(tracker.hasPendingUserEdit(), false)
  assert.equal(documentBridge.getState().revision, 1)

  const userMutationDone = schedulePdfUserMutation(batchGate, mutationQueueRef, async () => {
    userRanWithBatchOpen = batchOpen
    executionLog.push(`userEdit:batchOpen=${batchOpen}`)
    if (!batchOpen) undoStack.push([...annotations])
    annotations = [...annotations, makeTestAnnotation('user-annot-1', 'USER_CONCURRENT_EDIT')]
    annotationsRef.current = annotations
    tracker.flush()
  })

  // User mutation must not execute while the MuPDF batch is still open
  await flushMicrotasks()
  assert.equal(userRanWithBatchOpen, null)

  step1Gate.resolve()
  const batchResult = await batchPromise as {
    success: boolean
    changed?: boolean
    rolledBack?: boolean
    appliedCount?: number
    failedIndex?: number
    error?: string
  }

  await userMutationDone
  await flushMicrotasks()

  assert.equal(batchResult.success, false)
  assert.equal(batchResult.failedIndex, 1)
  assert.equal(batchResult.rolledBack, true)
  assert.equal(batchResult.changed, false)
  assert.equal(batchResult.appliedCount, 0)
  assert.match(String(batchResult.error ?? ''), /Document revision conflict: expected 0, current 1/)
  assert.equal(upsertCalls, 1)
  assert.equal(batchGate.isActive(), false)
  assert.equal(userRanWithBatchOpen, false)
  assert.deepEqual(annotations.map((a) => a.text), ['USER_CONCURRENT_EDIT'])
  assert.deepEqual(executionLog, [
    'beginBatch',
    'agentStep1:batchOpen=true',
    'rollbackActiveBatch',
    'endBatch',
    'userEdit:batchOpen=false',
  ])

  // User undo history is independent from Agent rollback
  assert.equal(undoStack.length, 1)
  const undoResult = await client.undo()
  assert.deepEqual(undoResult.annotations, [])

  documentBridge.endRun('batch-concurrent-run')
  detach()
  documentBridge.clear()
}

async function testPendingUserEditBeforeBeginBatchFlushesOnBatchStart(): Promise<void> {
  documentBridge.clear()
  const batchGate = createPdfAgentBatchGate()
  const tracker = createDeferredPdfUserEditTracker(documentBridge, {
    isAgentBatchActive: () => batchGate.isActive(),
  })
  const detach = tracker.attach()

  let loadTextLayerEntered = createDeferred<void>()
  let loadTextLayerGate = createDeferred<void>()
  let upsertCalls = 0
  let userRanWithBatchOpen: boolean | null = null
  let batchOpen = false

  const client = {
    beginBatch: async () => { batchOpen = true; return { active: true } },
    endBatch: async () => {
      batchOpen = false
      return { annotations: [], canUndo: false, canRedo: false, dirty: false }
    },
    extractText: async () => '',
    loadTextLayer: async (pageIndex: number): Promise<PdfTextLayer> => {
      loadTextLayerEntered.resolve()
      await loadTextLayerGate.promise
      return { pageIndex, lines: [], paragraphs: [], images: [] }
    },
    invalidateTextLayer: () => {},
    undo: async () => ({ annotations: [], canUndo: false, canRedo: false, dirty: false }),
  } as unknown as MuPdfWorkerClient

  const pages: PdfPageInfo[] = [{ index: 0, width: 612, height: 792 }]
  const mutationQueueRef = { current: Promise.resolve() }
  const options: UsePdfBridgeAdapterOptions = {
    filePath: 'pre-batch.pdf',
    pages,
    canAnnotate: true,
    canEdit: true,
    clientRef: { current: client },
    pagesRef: { current: pages },
    currentPageRef: { current: 1 },
    annotationsRef: { current: [] },
    editEpochRef: { current: 1 },
    queuedEditsRef: { current: 0 },
    mutationQueueRef,
    agentBatchGate: batchGate,
    onAgentBatchStart: () => tracker.flush(),
    bodyEditedPagesRef: { current: new Set<number>() },
    forcedRerenderRef: { current: new Set<number>() },
    textLayersRef: { current: new Map<number, PdfTextLayer>() },
    setTextLayerVersion: () => {},
    setRenderDispatchTick: () => {},
    applyMutationResult: () => {},
    eligibleFontFaces: [TEST_FONT_FACE],
    selectFontFace: () => TEST_FONT_FACE,
    upsertText: async () => {
      upsertCalls += 1
      return { annotations: [], canUndo: true, canRedo: false, dirty: true }
    },
    withWorkerTextFonts: async (_o, _r, apply) => apply(undefined, undefined),
  }

  const adapter = createPdfBridgeAdapter(() => options)
  documentBridge.setPdfAdapter(adapter, 'pre-batch.pdf')

  const batchPromise = documentBridge.execute({
    action: 'batchEdits',
    edits: [{ tool: 'insert_text', args: { text: 'SHOULD_NOT_RUN', position: 'end' } }],
  })

  await loadTextLayerEntered.promise
  // User edits while captureVirtualSnapshot is still running (before beginBatch)
  tracker.recordUserEdit()
  const userDone = schedulePdfUserMutation(batchGate, mutationQueueRef, async () => {
    userRanWithBatchOpen = batchOpen
  })
  loadTextLayerGate.resolve()

  const batchResult = await batchPromise as { success: boolean; failedIndex?: number; error?: string }
  await userDone

  assert.equal(batchResult.success, false)
  assert.equal(batchResult.failedIndex, 0)
  assert.match(String(batchResult.error ?? ''), /Document revision conflict/)
  assert.equal(upsertCalls, 0)
  assert.equal(userRanWithBatchOpen, false)
  assert.equal(batchGate.isActive(), false)

  detach()
  documentBridge.clear()
}

async function testBatchGateReleasesOnErrorPaths(): Promise<void> {
  // 1. beginBatch failure releases gate
  {
    const batchGate = createPdfAgentBatchGate()
    const mutationQueueRef = { current: Promise.resolve() }
    const failingClient = {
      beginBatch: async () => { throw new Error('worker crashed on beginBatch') },
      endBatch: async () => ({ annotations: [], canUndo: false, canRedo: false, dirty: false }),
    } as unknown as MuPdfWorkerClient
    const adapter = createPdfBridgeAdapter(() => ({
      filePath: 'err-begin.pdf',
      pages: [{ index: 0, width: 612, height: 792 }],
      canAnnotate: true,
      clientRef: { current: failingClient },
      pagesRef: { current: [{ index: 0, width: 612, height: 792 }] },
      currentPageRef: { current: 1 },
      annotationsRef: { current: [] },
      editEpochRef: { current: 1 },
      queuedEditsRef: { current: 0 },
      mutationQueueRef,
      agentBatchGate: batchGate,
      bodyEditedPagesRef: { current: new Set<number>() },
      forcedRerenderRef: { current: new Set<number>() },
      textLayersRef: { current: new Map<number, PdfTextLayer>() },
      setTextLayerVersion: () => {},
      setRenderDispatchTick: () => {},
      applyMutationResult: () => {},
      eligibleFontFaces: [TEST_FONT_FACE],
      selectFontFace: () => TEST_FONT_FACE,
      upsertText: async () => ({ annotations: [], canUndo: false, canRedo: false, dirty: false }),
      withWorkerTextFonts: async (_o, _r, apply) => apply(undefined, undefined),
    }))
    await assert.rejects(async () => { await adapter.beginBatch!() }, /worker crashed on beginBatch/)
    assert.equal(batchGate.isActive(), false)
  }

  // 2. endBatch failure or cleared client still releases gate and unblocks waiting user edit
  {
    const batchGate = createPdfAgentBatchGate()
    const mutationQueueRef = { current: Promise.resolve() }
    const clientRef: { current: MuPdfWorkerClient | null } = {
      current: {
        beginBatch: async () => ({ active: true }),
        endBatch: async () => { throw new Error('worker died on endBatch') },
      } as unknown as MuPdfWorkerClient,
    }
    const adapter = createPdfBridgeAdapter(() => ({
      filePath: 'err-end.pdf',
      pages: [{ index: 0, width: 612, height: 792 }],
      canAnnotate: true,
      clientRef,
      pagesRef: { current: [{ index: 0, width: 612, height: 792 }] },
      currentPageRef: { current: 1 },
      annotationsRef: { current: [] },
      editEpochRef: { current: 1 },
      queuedEditsRef: { current: 0 },
      mutationQueueRef,
      agentBatchGate: batchGate,
      bodyEditedPagesRef: { current: new Set<number>() },
      forcedRerenderRef: { current: new Set<number>() },
      textLayersRef: { current: new Map<number, PdfTextLayer>() },
      setTextLayerVersion: () => {},
      setRenderDispatchTick: () => {},
      applyMutationResult: () => {},
      eligibleFontFaces: [TEST_FONT_FACE],
      selectFontFace: () => TEST_FONT_FACE,
      upsertText: async () => ({ annotations: [], canUndo: false, canRedo: false, dirty: false }),
      withWorkerTextFonts: async (_o, _r, apply) => apply(undefined, undefined),
    }))

    await adapter.beginBatch!()
    assert.equal(batchGate.isActive(), true)
    let userEditRan = false
    const userDone = schedulePdfUserMutation(batchGate, mutationQueueRef, async () => {
      userEditRan = true
    })
    assert.equal(userEditRan, false)
    await assert.rejects(async () => { await adapter.endBatch!() }, /worker died on endBatch/)
    assert.equal(batchGate.isActive(), false)
    await userDone
    assert.equal(userEditRan, true)

    // Also verify cleared clientRef mid-batch still releases gate in endBatch
    await adapter.beginBatch!()
    assert.equal(batchGate.isActive(), true)
    clientRef.current = null
    await adapter.endBatch!()
    assert.equal(batchGate.isActive(), false)
  }
}

async function main(): Promise<void> {
  await testCase07ConcurrentUserEditTriggersConflictOnSecondWrite()
  await testConcurrentUserEditFlushesAfterRejectedOperation()
  await testMultipleConcurrentUserEditsCoalesceToSingleBump()
  await testSynchronousUserEditOutsideAgentMutation()
  await testDocumentSwitchClearsPendingUserEdit()
  await testExplicitResetCancelsScheduledMicrotaskFlush()
  await testConcurrentUserEditDuringBatchEditsTriggersConflictAndPreservesUserEdit()
  await testPendingUserEditBeforeBeginBatchFlushesOnBatchStart()
  await testBatchGateReleasesOnErrorPaths()
  testPdfViewerWiringHasNoRawGuardedMarkUserEdit()
  console.log('PASS PDF concurrent user-edit deferred reporting tests')
}

main().catch((error) => { console.error(error); process.exitCode = 1 })
