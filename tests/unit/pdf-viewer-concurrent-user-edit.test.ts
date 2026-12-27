import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import {
  documentBridge,
  type DocumentEditResult,
  type PdfDocumentBridgeAdapter,
} from '../../src/lightweight-office/agent/document-bridge'
import { createDeferredPdfUserEditTracker } from '../../src/lightweight-office/editors/PdfViewer'
import type { DocumentEvent } from '../../src/types/document'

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

  // Simulate user editing the PDF while the async agent replaceText is in flight.
  tracker.recordUserEdit()
  liveText = `${liveText} [user edit]`
  assert.equal(tracker.hasPendingUserEdit(), true)
  assert.equal(documentBridge.getState().revision, 0)

  // Let the first agent write finish.
  firstWriteGate.resolve({ success: true, changed: true })
  const firstResult = await firstPromise as DocumentEditResult
  assert.equal(firstResult.success, true)
  assert.equal(firstResult.revision, 1)

  // Flush microtasks (if any remain) and verify deferred user edit bumped revision to 2.
  await flushMicrotasks()
  assert.equal(documentBridge.isAgentMutating(), false)
  assert.equal(tracker.hasPendingUserEdit(), false)
  assert.equal(documentBridge.getState().revision, 2)

  // A second write on the same runId must now fail with a revision conflict instead of overwriting user text.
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
    replaceText: async () => {
      entered.resolve()
      return gate.promise
    },
  }, 'coalesce.pdf')
  documentBridge.beginRun('coalesce-run', 'coalesce.pdf')

  const opPromise = documentBridge.execute({
    action: 'replaceText',
    search: 'Coalesce',
    replace: 'Merged',
    runId: 'coalesce-run',
    operationId: 'coalesce-op-1',
    baseRevision: 0,
  })

  await entered.promise
  assert.equal(documentBridge.isAgentMutating(), true)

  // Simulate multiple interactive edits during the same in-flight agent write.
  tracker.recordUserEdit()
  tracker.recordUserEdit()
  tracker.recordUserEdit()
  tracker.recordUserEdit()
  tracker.recordUserEdit()
  assert.equal(tracker.hasPendingUserEdit(), true)

  gate.resolve({ success: true, changed: true })
  const opResult = await opPromise as DocumentEditResult
  assert.equal(opResult.success, true)
  assert.equal(opResult.revision, 1)

  await flushMicrotasks()
  // Revision 1 from agent write + 1 coalesced bump from all 5 concurrent user edits = 2.
  assert.equal(documentBridge.getState().revision, 2)
  assert.equal(tracker.hasPendingUserEdit(), false)

  // Calling flush() again (e.g. from queueMutation after operation resolves) must not double-bump.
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

  documentBridge.setPdfAdapter({
    readDocument: () => 'Sync PDF',
  }, 'sync.pdf')

  assert.equal(documentBridge.isAgentMutating(), false)
  assert.equal(documentBridge.getState().revision, 0)

  tracker.recordUserEdit()
  // Must increment synchronously without waiting for microtasks.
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
    replaceText: async () => {
      entered.resolve()
      return gate.promise
    },
  }, 'doc-a.pdf')
  documentBridge.beginRun('switch-run', 'doc-a.pdf')

  const opPromise = documentBridge.execute({
    action: 'replaceText',
    search: 'Doc A',
    replace: 'Doc A Updated',
    runId: 'switch-run',
    operationId: 'switch-op-1',
    baseRevision: 0,
  })

  await entered.promise
  assert.equal(documentBridge.isAgentMutating(), true)
  tracker.recordUserEdit()
  assert.equal(tracker.hasPendingUserEdit(), true)

  // Switch to another PDF document while the first write is still in flight.
  documentBridge.setPdfAdapter({
    readDocument: () => 'Doc B content',
  }, 'doc-b.pdf')

  // Identity reset must clear the pending edit immediately.
  assert.equal(tracker.hasPendingUserEdit(), false)
  assert.equal(documentBridge.getState().revision, 0)

  // Settling the stale operation from Doc A must not bump Doc B's revision.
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
    markUserEdit: () => {
      markCalls += 1
    },
    subscribeDocumentEvents: (listener) => {
      eventListener = listener
      return () => {
        eventListener = null
      }
    },
    subscribeIdentityReset: () => () => {},
  })
  const detach = tracker.attach()

  tracker.recordUserEdit()
  assert.equal(tracker.hasPendingUserEdit(), true)

  // Emit operation-applied to schedule microtask flush, then simulate client/filePath reset before microtask runs.
  eventListener!({ type: 'operation-applied' })
  mutating = false
  tracker.reset()
  assert.equal(tracker.hasPendingUserEdit(), false)

  await flushMicrotasks()
  assert.equal(markCalls, 0)

  detach()
}

function testPdfViewerWiringHasNoRawGuardedMarkUserEdit(): void {
  const pdfViewerPath = resolve(process.cwd(), 'src/lightweight-office/editors/PdfViewer.tsx')
  const source = readFileSync(pdfViewerPath, 'utf8')
  assert.equal(
    /if\s*\(\s*!documentBridge\.isAgentMutating\(\)\s*\)\s*\{\s*documentBridge\.markUserEdit\(\)/m.test(source),
    false,
    'PdfViewer.tsx must not skip documentBridge.markUserEdit() with raw !documentBridge.isAgentMutating() guards',
  )
  const recordCalls = source.match(/deferredUserEditTrackerRef\.current\?\.recordUserEdit\(\)/g) ?? []
  assert.equal(recordCalls.length, 5, 'Expected all 5 PDF user edit sites to call deferredUserEditTrackerRef.current?.recordUserEdit()')
}

async function main(): Promise<void> {
  await testCase07ConcurrentUserEditTriggersConflictOnSecondWrite()
  await testConcurrentUserEditFlushesAfterRejectedOperation()
  await testMultipleConcurrentUserEditsCoalesceToSingleBump()
  await testSynchronousUserEditOutsideAgentMutation()
  await testDocumentSwitchClearsPendingUserEdit()
  await testExplicitResetCancelsScheduledMicrotaskFlush()
  testPdfViewerWiringHasNoRawGuardedMarkUserEdit()
  console.log('PASS PDF concurrent user-edit deferred reporting tests')
}

main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
