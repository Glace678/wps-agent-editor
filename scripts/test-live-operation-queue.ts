/**
 * Regression suite for LiveOperationQueue failure-payload caching (CASE-02 / 2A):
 * 1. Resolved `{ success: false }` payloads (revision conflicts, STALE_DOCUMENT_TARGET,
 *    MATCH_NOT_FOUND) are NOT cached when `cacheRejections` is `false` (default), so
 *    callers can rebase or switch tabs back and retry the same `operationId`.
 * 2. Once a retried `operationId` resolves with `{ success: true }`, that result IS
 *    cached for idempotency.
 * 3. Primitive return values and objects without `success === false` remain cached.
 * 4. Explicit `cacheRejections: true` still caches resolved `{ success: false }` payloads.
 * 5. `clear()` resets settled cache entries while preserving `cancelledOperations` fences.
 */
import assert from 'node:assert/strict'
import { documentBridge } from '../src/lightweight-office/agent/document-bridge'
import { LiveOperationQueue } from '../src/lightweight-office/agent/live-operation-queue'

async function verifyRevisionConflictRetryOnQueue(): Promise<void> {
  const queue = new LiveOperationQueue()
  let attempts = 0

  const first = await queue.enqueue({ operationId: 'op-rev-conflict' }, () => {
    attempts += 1
    if (attempts === 1) {
      return {
        success: false,
        operationId: 'op-rev-conflict',
        revision: 2,
        error: 'Document revision conflict: expected 1, current 2',
      }
    }
    return {
      success: true,
      operationId: 'op-rev-conflict',
      revision: 3,
    }
  })

  assert.equal(first.success, false)
  assert.equal(attempts, 1)
  assert.equal(queue.getSettledStats().entries, 0)

  // Retry with the same operationId after rebasing must execute and succeed.
  const retry = await queue.enqueue({ operationId: 'op-rev-conflict' }, () => {
    attempts += 1
    return {
      success: true,
      operationId: 'op-rev-conflict',
      revision: 3,
    }
  })

  assert.equal(retry.success, true)
  assert.equal(retry.revision, 3)
  assert.equal(attempts, 2)
  assert.equal(queue.getSettledStats().entries, 1)

  // Subsequent duplicate call with the same operationId replays the cached success.
  const replay = await queue.enqueue({ operationId: 'op-rev-conflict' }, () => {
    attempts += 1
    return {
      success: true,
      operationId: 'op-rev-conflict',
      revision: 99,
    }
  })

  assert.deepEqual(replay, retry)
  assert.equal(attempts, 2)
}

async function verifyStaleDocumentTargetRetryOnQueue(): Promise<void> {
  const queue = new LiveOperationQueue()
  let attempts = 0

  const staleResult = await queue.enqueue({ operationId: 'op-stale-target' }, () => {
    attempts += 1
    return {
      success: false,
      stale: true,
      operationId: 'op-stale-target',
      error: 'STALE_DOCUMENT_TARGET',
    }
  })

  assert.equal(staleResult.success, false)
  assert.equal(staleResult.error, 'STALE_DOCUMENT_TARGET')
  assert.equal(attempts, 1)
  assert.equal(queue.getSettledStats().entries, 0)

  const retryResult = await queue.enqueue({ operationId: 'op-stale-target' }, () => {
    attempts += 1
    return {
      success: true,
      operationId: 'op-stale-target',
      revision: 1,
    }
  })

  assert.equal(retryResult.success, true)
  assert.equal(attempts, 2)
  assert.equal(queue.getSettledStats().entries, 1)

  const replayResult = await queue.enqueue({ operationId: 'op-stale-target' }, () => {
    attempts += 1
    return { success: true, operationId: 'op-stale-target', revision: 999 }
  })
  assert.deepEqual(replayResult, retryResult)
  assert.equal(attempts, 2)
}

async function verifyMatchNotFoundAndPrimitivesAndCacheRejectionsTrue(): Promise<void> {
  const queue = new LiveOperationQueue()
  let matchAttempts = 0

  const miss = await queue.enqueue({ operationId: 'op-match-miss' }, () => {
    matchAttempts += 1
    return { success: false, error: 'MATCH_NOT_FOUND' }
  })
  assert.equal(miss.success, false)
  assert.equal(matchAttempts, 1)
  assert.equal(queue.getSettledStats().entries, 0)

  const hit = await queue.enqueue({ operationId: 'op-match-miss' }, () => {
    matchAttempts += 1
    return { success: true, replaced: 1 }
  })
  assert.equal(hit.success, true)
  assert.equal(matchAttempts, 2)

  // Primitive return values (including false/null/undefined/0/'') and objects without success === false stay cached.
  const primitiveCases: Array<[string, unknown]> = [
    ['op-prim-false', false],
    ['op-prim-null', null],
    ['op-prim-undef', undefined],
    ['op-prim-zero', 0],
    ['op-prim-empty', ''],
    ['op-obj-ok-false', { ok: false }],
    ['op-obj-success-undef', { success: undefined }],
  ]
  for (const [opId, expected] of primitiveCases) {
    let calls = 0
    const first = await queue.enqueue({ operationId: opId }, () => {
      calls += 1
      return expected
    })
    const second = await queue.enqueue({ operationId: opId }, () => {
      calls += 1
      return 'should-not-run'
    })
    assert.deepEqual(first, expected)
    assert.deepEqual(second, expected)
    assert.equal(calls, 1)
  }

  // When cacheRejections: true is explicitly configured, resolved { success: false } is cached.
  const terminalQueue = new LiveOperationQueue({ cacheRejections: true })
  let terminalAttempts = 0
  const terminalFirst = await terminalQueue.enqueue({ operationId: 'op-terminal-fail' }, () => {
    terminalAttempts += 1
    return { success: false, error: 'TERMINAL_RESOLVED_FAILURE' }
  })
  const terminalSecond = await terminalQueue.enqueue({ operationId: 'op-terminal-fail' }, () => {
    terminalAttempts += 1
    return { success: true }
  })
  assert.deepEqual(terminalFirst, { success: false, error: 'TERMINAL_RESOLVED_FAILURE' })
  assert.deepEqual(terminalSecond, terminalFirst)
  assert.equal(terminalAttempts, 1)
  assert.equal(terminalQueue.getSettledStats().entries, 1)
}

async function verifyClearPreservesCancelledOperations(): Promise<void> {
  const queue = new LiveOperationQueue()

  await queue.enqueue({ operationId: 'op-cached-before-clear' }, () => ({ success: true, value: 1 }))
  assert.equal(queue.getSettledStats().entries, 1)

  queue.cancelOperation('op-cancel-fence')
  queue.cancelRun('run-cancel-fence')
  assert.equal(queue.isOperationCancelled('op-cancel-fence'), true)
  assert.equal(queue.isCancelled('run-cancel-fence'), true)

  queue.clear()
  assert.equal(queue.getSettledStats().entries, 0)
  assert.equal(queue.getSettledStats().bytes, 0)
  assert.equal(queue.isOperationCancelled('op-cancel-fence'), true)
  assert.equal(queue.isCancelled('run-cancel-fence'), true)

  let ran = false
  await assert.rejects(
    queue.enqueue({ operationId: 'op-cancel-fence' }, () => {
      ran = true
      return { success: true }
    }),
    /AGENT_OPERATION_CANCELLED/,
  )
  assert.equal(ran, false)
}

async function verifyDocumentBridgeRevisionAndStaleRetries(): Promise<void> {
  documentBridge.clear()
  try {
    // 1. Revision conflict retry with same operationId through documentBridge.execute
    documentBridge.setPlainText('Hello world', 'case02-rev.txt', 'system')
    documentBridge.beginRun('run-case02-rev', 'case02-rev.txt')
    documentBridge.markUserEdit()

    const conflictResult = await documentBridge.execute({
      action: 'insertText',
      text: '!',
      runId: 'run-case02-rev',
      operationId: 'bridge-rev-retry',
      baseRevision: 0,
    }) as { success: boolean; error?: string }
    assert.equal(conflictResult.success, false)
    assert.match(conflictResult.error ?? '', /revision conflict/i)

    // Rebase by starting a fresh run at the current revision and retrying the same operationId.
    const currentRevision = documentBridge.getState().revision
    documentBridge.endRun('run-case02-rev')
    documentBridge.beginRun('run-case02-rev-rebased', 'case02-rev.txt')

    const rebasedResult = await documentBridge.execute({
      action: 'insertText',
      text: '!',
      runId: 'run-case02-rev-rebased',
      operationId: 'bridge-rev-retry',
      baseRevision: currentRevision,
    }) as { success: boolean; revision?: number }
    assert.equal(rebasedResult.success, true)

    // Replaying the same operationId after success returns the cached result without mutating again.
    const replayResult = await documentBridge.execute({
      action: 'insertText',
      text: '!',
      runId: 'run-case02-rev-rebased',
      operationId: 'bridge-rev-retry',
      baseRevision: currentRevision,
    }) as { success: boolean; revision?: number }
    assert.deepEqual(replayResult, rebasedResult)
    assert.equal(documentBridge.getState().revision, rebasedResult.revision)
    documentBridge.endRun('run-case02-rev-rebased')

    // 2. STALE_DOCUMENT_TARGET retry with same operationId after tab switchback
    documentBridge.setPlainText('Target doc', 'case02-target.txt', 'system')
    documentBridge.beginRun('run-case02-stale', 'case02-target.txt')

    // Simulate switching active tab away while the run is bound to case02-target.txt.
    let activeTab = 'other-tab.txt'
    const isSelected = (filePath: string) => filePath === activeTab
    const staleResult = await documentBridge.execute({
      action: 'insertText',
      text: ' updated',
      runId: 'run-case02-stale',
      operationId: 'bridge-stale-retry',
    }, isSelected) as { success: boolean; stale?: boolean; error?: string }
    assert.equal(staleResult.success, false)
    assert.equal(staleResult.stale, true)
    assert.equal(staleResult.error, 'STALE_DOCUMENT_TARGET')

    // Switch back to the target tab and retry the same operationId.
    activeTab = 'case02-target.txt'
    const recoveredResult = await documentBridge.execute({
      action: 'insertText',
      text: ' updated',
      runId: 'run-case02-stale',
      operationId: 'bridge-stale-retry',
    }, isSelected) as { success: boolean }
    assert.equal(recoveredResult.success, true)
    documentBridge.endRun('run-case02-stale')
  } finally {
    documentBridge.clear()
  }
}

async function main(): Promise<void> {
  await verifyRevisionConflictRetryOnQueue()
  await verifyStaleDocumentTargetRetryOnQueue()
  await verifyMatchNotFoundAndPrimitivesAndCacheRejectionsTrue()
  await verifyClearPreservesCancelledOperations()
  await verifyDocumentBridgeRevisionAndStaleRetries()
  console.log('live operation queue regression checks passed')
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
