import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import {
  documentBridge,
  type DocumentEditResult,
  type PdfDocumentBridgeAdapter,
} from '../src/lightweight-office/agent/document-bridge'
import { createDeferredPdfUserEditTracker } from '../src/lightweight-office/editors/PdfViewer'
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

async function testConcurrentUserEditDuringPdfBatchImmediatelyBumpsRevisionAndAborts(): Promise<void> {
  documentBridge.clear()
  const tracker = createDeferredPdfUserEditTracker(documentBridge)
  const detach = tracker.attach()

  let insertCalls = 0
  let undoCalls = 0
  let beginBatchCalls = 0
  let endBatchCalls = 0
  const step0Entered = createDeferred<void>()
  const step0Gate = createDeferred<DocumentEditResult>()

  const adapter: PdfDocumentBridgeAdapter = {
    readDocument: () => 'Batch test PDF',
    beginBatch: async () => {
      beginBatchCalls += 1
    },
    endBatch: async () => {
      endBatchCalls += 1
    },
    insertText: async () => {
      insertCalls += 1
      if (insertCalls === 1) {
        step0Entered.resolve()
        return step0Gate.promise
      }
      return { success: true, changed: true }
    },
    undoSteps: async () => {
      undoCalls += 1
      return true
    },
  }

  documentBridge.setPdfAdapter(adapter, 'batch-conflict.pdf')
  documentBridge.beginRun('batch-conflict-run', 'batch-conflict.pdf')

  const batchPromise = documentBridge.execute({
    action: 'batchEdits',
    runId: 'batch-conflict-run',
    operationId: 'batch-conflict-op-1',
    edits: [
      { tool: 'insert_text', args: { text: 'AI step 0', position: 'end' } },
      { tool: 'insert_text', args: { text: 'AI step 1', position: 'end' } },
    ],
  })

  await step0Entered.promise
  assert.equal(documentBridge.isAgentMutating(), true)
  assert.equal(documentBridge.isBatchMutating(), true)
  assert.equal(documentBridge.getState().revision, 0)

  tracker.recordUserEdit()
  assert.equal(tracker.hasPendingUserEdit(), false)
  assert.equal(documentBridge.getState().revision, 1)

  step0Gate.resolve({ success: true, changed: true })
  const batchResult = await batchPromise as DocumentEditResult & {
    rolledBack?: boolean
    appliedCount?: number
    failedIndex?: number
  }

  assert.equal(batchResult.success, false)
  assert.equal(batchResult.rolledBack, true)
  assert.equal(batchResult.changed, false)
  assert.equal(batchResult.appliedCount, 0)
  assert.equal(batchResult.failedIndex, 1)
  assert.match(String(batchResult.error ?? ''), /Document revision conflict: expected 0, current 1/)
  assert.equal(insertCalls, 1)
  assert.equal(undoCalls, 1)
  assert.equal(beginBatchCalls, 1)
  assert.equal(endBatchCalls, 1)
  assert.equal(documentBridge.isBatchMutating(), false)
  assert.equal(documentBridge.isAgentMutating(), false)

  documentBridge.endRun('batch-conflict-run')
  detach()
  documentBridge.clear()
}

async function main(): Promise<void> {
  await testCase07ConcurrentUserEditTriggersConflictOnSecondWrite()
  await testConcurrentUserEditFlushesAfterRejectedOperation()
  await testMultipleConcurrentUserEditsCoalesceToSingleBump()
  await testSynchronousUserEditOutsideAgentMutation()
  await testDocumentSwitchClearsPendingUserEdit()
  await testExplicitResetCancelsScheduledMicrotaskFlush()
  await testConcurrentUserEditDuringPdfBatchImmediatelyBumpsRevisionAndAborts()
  testPdfViewerWiringHasNoRawGuardedMarkUserEdit()
  console.log('PASS PDF concurrent user-edit deferred reporting tests')
}

main().catch((error) => { console.error(error); process.exitCode = 1 })
