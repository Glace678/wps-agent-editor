import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { useAgentStore } from '../src/stores/agent.store'
import {
  createStreamFlushScheduler,
  STREAM_FLUSH_FALLBACK_MS,
} from '../src/lib/agent-session-lifecycle'
import {
  COLLABORATION_EVENT_LIMIT,
  COLLABORATION_PENDING_FLUSH_THRESHOLD,
} from '../src/lib/collaboration-events'
import type { AgentCollaborationEvent } from '../src/types/agent'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

function resetStore(): void {
  useAgentStore.setState({
    agents: [],
    activeAgentId: null,
    messages: {},
    conversationIds: {},
    conversationSummaries: [],
    codexImportResult: null,
    isImportingCodex: false,
    isRunning: false,
    activeRunId: null,
    isStopping: false,
    taskStatus: '',
    drafts: {},
    attachmentDrafts: {},
    collaborationEvents: [],
  })
}

function makeStreamChunks(count: number, runId = 'run-1'): AgentCollaborationEvent[] {
  const events: AgentCollaborationEvent[] = [
    {
      runId,
      windowLabel: 'main',
      type: 'run-start',
      timestamp: 1_000,
      content: 'Summarize Q4 report',
    },
    {
      runId,
      windowLabel: 'main',
      type: 'agent-start',
      timestamp: 1_001,
      agentId: 'agent-a',
      agentName: 'Agent A',
    },
    {
      runId,
      windowLabel: 'main',
      type: 'agent-start',
      timestamp: 1_002,
      agentId: 'agent-b',
      agentName: 'Agent B',
    },
  ]

  for (let i = 0; i < count; i++) {
    const isA = i % 2 === 0
    events.push({
      runId,
      windowLabel: 'main',
      type: 'agent-stream',
      timestamp: 1_010 + i,
      agentId: isA ? 'agent-a' : 'agent-b',
      agentName: isA ? 'Agent A' : 'Agent B',
      operationId: isA ? 'stream:agent-a:tok1:0' : 'stream:agent-b:tok2:0',
      content: `[${i}]`,
    })
  }
  return events
}

function testBatchedCollaborationNotificationsAndCoalescing(): void {
  resetStore()
  const state = useAgentStore.getState() as unknown as Record<string, unknown>
  assert.equal(
    typeof state.addCollaborationEventBatch,
    'function',
    'useAgentStore must expose addCollaborationEventBatch',
  )

  const addBatch = state.addCollaborationEventBatch as (
    events: ReadonlyArray<AgentCollaborationEvent>,
  ) => void

  const chunks = makeStreamChunks(300)

  // Baseline reference via single addCollaborationEvent calls
  for (const ev of chunks) {
    useAgentStore.getState().addCollaborationEvent(ev)
  }
  const singlePassEvents = useAgentStore.getState().collaborationEvents
  const expectedA = singlePassEvents.find((e) => e.operationId === 'stream:agent-a:tok1:0')?.content ?? ''
  const expectedB = singlePassEvents.find((e) => e.operationId === 'stream:agent-b:tok2:0')?.content ?? ''

  // Now replay the exact same 300 stream chunks (plus 3 setup events) in 15 frames
  resetStore()
  let notifications = 0
  const unsubscribe = useAgentStore.subscribe(() => {
    notifications += 1
  })

  const frameSize = Math.ceil(chunks.length / 15)
  for (let i = 0; i < chunks.length; i += frameSize) {
    addBatch(chunks.slice(i, i + frameSize))
  }
  // Empty batch must emit zero notifications
  addBatch([])
  unsubscribe()

  assert.ok(
    notifications <= 15,
    `Expected <= 15 Zustand notifications for 300 batched chunks, got ${notifications}`,
  )

  const batchedEvents = useAgentStore.getState().collaborationEvents
  assert.equal(batchedEvents.length, singlePassEvents.length, 'event count must match single-event path')
  assert.deepEqual(
    batchedEvents.map((e) => e.type),
    singlePassEvents.map((e) => e.type),
    'event ordering must match single-event path',
  )

  const actualA = batchedEvents.find((e) => e.operationId === 'stream:agent-a:tok1:0')?.content ?? ''
  const actualB = batchedEvents.find((e) => e.operationId === 'stream:agent-b:tok2:0')?.content ?? ''
  assert.equal(actualA, expectedA, 'agent-a coalesced stream text must match with zero dropped tokens')
  assert.equal(actualB, expectedB, 'agent-b coalesced stream text must match with zero dropped tokens')

  // Verify repeated identical consecutive tokens ("ha" + "ha") are preserved
  resetStore()
  addBatch([
    {
      runId: 'run-ha',
      windowLabel: 'main',
      type: 'agent-stream',
      timestamp: 2_000,
      agentId: 'agent-a',
      operationId: 'op-ha',
      content: 'ha',
    },
    {
      runId: 'run-ha',
      windowLabel: 'main',
      type: 'agent-stream',
      timestamp: 2_005,
      agentId: 'agent-a',
      operationId: 'op-ha',
      content: 'ha',
    },
  ])
  assert.equal(useAgentStore.getState().collaborationEvents[0]?.content, 'haha')
}

function testCapCollaborationEventsAppliedOncePerBatch(): void {
  resetStore()
  const addBatch = (
    useAgentStore.getState() as unknown as {
      addCollaborationEventBatch: (events: ReadonlyArray<AgentCollaborationEvent>) => void
    }
  ).addCollaborationEventBatch

  const overflowEvents: AgentCollaborationEvent[] = [
    {
      runId: 'run-cap',
      windowLabel: 'main',
      type: 'run-start',
      timestamp: 1,
      content: 'Long run',
    },
  ]
  for (let i = 0; i < COLLABORATION_EVENT_LIMIT + 50; i++) {
    overflowEvents.push({
      runId: 'run-cap',
      windowLabel: 'main',
      type: 'agent-tool',
      timestamp: 2 + i,
      agentId: 'agent-a',
      tool: `tool-${i}`,
    })
  }

  let notifications = 0
  const unsubscribe = useAgentStore.subscribe(() => {
    notifications += 1
  })
  addBatch(overflowEvents)
  unsubscribe()

  assert.equal(notifications, 1, 'large batch must emit exactly 1 notification')
  const stored = useAgentStore.getState().collaborationEvents
  assert.equal(stored[0]?.type, 'run-start', 'run-start boundary must remain protected')
  assert.equal(stored[1]?.type, 'events-truncated', 'truncation marker must follow run-start')
  assert.ok(stored.length <= COLLABORATION_EVENT_LIMIT + 1, 'events must be capped')
}

function testNoOpBranchesEmitZeroNotifications(): void {
  resetStore()
  useAgentStore.getState().ensureConversationId('agent-1')

  let notifications = 0
  const unsubscribe = useAgentStore.subscribe(() => {
    notifications += 1
  })

  // 1. appendAssistantStream with empty content
  useAgentStore.getState().appendAssistantStream('agent-1', 'k1', 'r1', '')
  assert.equal(notifications, 0, 'no-op appendAssistantStream must emit 0 notifications')

  // 2. appendAssistantStreamBatch with empty array and all-empty entries
  useAgentStore.getState().appendAssistantStreamBatch([])
  assert.equal(notifications, 0, 'empty appendAssistantStreamBatch must emit 0 notifications')
  useAgentStore.getState().appendAssistantStreamBatch([
    { agentId: 'agent-1', streamKey: 'k1', runId: 'r1', content: '' },
  ])
  assert.equal(notifications, 0, 'blank-content appendAssistantStreamBatch must emit 0 notifications')

  // 3. ensureConversationId when already present
  const existingId = useAgentStore.getState().ensureConversationId('agent-1')
  assert.ok(existingId.length > 0)
  assert.equal(notifications, 0, 'no-op ensureConversationId must emit 0 notifications')

  // 4. clearDraftAttachments when never set or already empty
  useAgentStore.getState().clearDraftAttachments('agent-1')
  assert.equal(notifications, 0, 'clearDraftAttachments on unset key must emit 0 notifications')

  unsubscribe()

  // 5. Stale collaboration events emit 0 notifications
  useAgentStore.getState().setActiveRunId('run-live')
  notifications = 0
  const unsubStale = useAgentStore.subscribe(() => {
    notifications += 1
  })
  useAgentStore.getState().addCollaborationEvent({
    runId: 'run-stale',
    windowLabel: 'main',
    type: 'run-cancelled',
    timestamp: 10,
  })
  useAgentStore.getState().addCollaborationEventBatch([
    { runId: 'run-stale', windowLabel: 'main', type: 'error', timestamp: 11, error: 'old' },
  ])
  assert.equal(notifications, 0, 'stale collaboration event(s) must emit 0 notifications')
  unsubStale()
  useAgentStore.getState().setActiveRunId(null)

  // Populate attachment, clear once (1 notification), clear again (0 notifications)
  useAgentStore.getState().addDraftAttachments('agent-1', [
    { path: '/tmp/a.txt', grantId: 'g1', name: 'a.txt', source: 'browse' },
  ])
  notifications = 0
  const unsub2 = useAgentStore.subscribe(() => {
    notifications += 1
  })
  useAgentStore.getState().clearDraftAttachments('agent-1')
  assert.equal(notifications, 1, 'clearing non-empty draft attachments emits 1 notification')
  useAgentStore.getState().clearDraftAttachments('agent-1')
  assert.equal(notifications, 1, 'second clearDraftAttachments on empty list emits 0 notifications')
  unsub2()
}

function testSidebarAndChatBatchingContracts(): void {
  const sidebarSrc = fs.readFileSync(
    path.join(root, 'src/components/agent/AgentSidebar.tsx'),
    'utf8',
  )
  assert.match(
    sidebarSrc,
    /addCollaborationEventBatch/,
    'AgentSidebar must dispatch collaboration events via addCollaborationEventBatch',
  )
  assert.match(
    sidebarSrc,
    /flushPendingCollaborationEvents/,
    'AgentSidebar must define flushPendingCollaborationEvents',
  )
  assert.doesNotMatch(
    sidebarSrc,
    /if\s*\(collaborationModeRef\.current\s*!==\s*null\)\s*\{\s*addCollaborationEvent\(/,
    'AgentSidebar handleAgentEvent must not call unbatched addCollaborationEvent synchronously',
  )

  // Verify synchronous flush before run completion, finally, stop, and close
  const flushCallCount = (sidebarSrc.match(/flushPendingCollaborationEvents\(\)/g) ?? []).length
  assert.ok(
    flushCallCount >= 5,
    `Expected flushPendingCollaborationEvents() on rAF fallback, completion, finally, stop, close, and unmount (found ${flushCallCount})`,
  )

  // Verify collaboration flush path mirrors single-agent hidden-state fallback timer
  // and enforces COLLABORATION_PENDING_FLUSH_THRESHOLD to prevent unbounded background growth.
  assert.match(
    sidebarSrc,
    /collaborationFlushTimerRef/,
    'AgentSidebar must track collaborationFlushTimerRef for background fallback flushing',
  )
  const flushCollabStart = sidebarSrc.indexOf('const flushPendingCollaborationEvents = useCallback(')
  const flushCollabEnd = sidebarSrc.indexOf('useEffect(() => () => {', flushCollabStart)
  assert.ok(flushCollabStart >= 0 && flushCollabEnd > flushCollabStart, 'flushPendingCollaborationEvents block must be locatable')
  const flushCollabBody = sidebarSrc.slice(flushCollabStart, flushCollabEnd)
  assert.match(
    flushCollabBody,
    /clearTimeout\(collaborationFlushTimerRef\.current\)/,
    'flushPendingCollaborationEvents must clear collaborationFlushTimerRef to prevent dangling timers',
  )

  const handleCollabStart = sidebarSrc.indexOf('const handleCollaborationEvent = useCallback(')
  const handleCollabEnd = sidebarSrc.indexOf('const activeAgent =', handleCollabStart)
  assert.ok(handleCollabStart >= 0 && handleCollabEnd > handleCollabStart, 'handleCollaborationEvent block must be locatable')
  const handleCollabBody = sidebarSrc.slice(handleCollabStart, handleCollabEnd)
  assert.match(
    handleCollabBody,
    /COLLABORATION_PENDING_FLUSH_THRESHOLD/,
    'handleCollaborationEvent must enforce COLLABORATION_PENDING_FLUSH_THRESHOLD',
  )
  assert.match(
    handleCollabBody,
    /!isWindowEffectivelyHidden\(\)/,
    'handleCollaborationEvent must guard rAF scheduling with !isWindowEffectivelyHidden()',
  )
  assert.match(
    handleCollabBody,
    /setTimeout\(\s*flushPendingCollaborationEvents,\s*STREAM_FLUSH_FALLBACK_MS,?\s*\)/,
    'handleCollaborationEvent must schedule STREAM_FLUSH_FALLBACK_MS fallback timer',
  )

  // Verify handleMultiAgent synthesizes run-cancelled when stopped without backend event,
  // before finally calls setActiveRunId(null)
  assert.match(
    sidebarSrc,
    /type:\s*'run-cancelled'/,
    'AgentSidebar handleMultiAgent must synthesize run-cancelled when stopped without a backend cancel event',
  )
  const syntheticCancelIdx = sidebarSrc.indexOf("type: 'run-cancelled'")
  const multiAgentFinallyIdx = sidebarSrc.indexOf('setActiveRunId(null)', syntheticCancelIdx)
  assert.ok(
    syntheticCancelIdx > 0 && multiAgentFinallyIdx > syntheticCancelIdx,
    'synthetic run-cancelled must be emitted before setActiveRunId(null) in handleMultiAgent',
  )

  // Verify unmount cleanup latches stop intent, flushes streams, and closes activeRunId
  const unmountMatch = /useEffect\(\(\)\s*=>\s*\(\)\s*=>\s*\{[\s\S]*?cleanupAgentSidebarOnUnmount\([\s\S]*?\},\s*\[flushPendingCollaborationEvents,\s*flushPendingStreamDeltas\]\)/.exec(sidebarSrc)
  assert.ok(unmountMatch, 'AgentSidebar unmount cleanup must exist')
  assert.ok(
    unmountMatch[0].includes('stopLatchRef.current.latch(runId)'),
    'AgentSidebar unmount cleanup must latch stopLatchRef for active runId',
  )
  assert.ok(
    unmountMatch[0].includes('setActiveRunId'),
    'AgentSidebar unmount cleanup must close activeRunId via setActiveRunId',
  )
  const lifecycleSrc = fs.readFileSync(
    path.join(root, 'src/lib/agent-session-lifecycle.ts'),
    'utf8',
  )
  assert.ok(
    lifecycleSrc.includes('export function cleanupAgentSidebarOnUnmount(')
      && lifecycleSrc.includes('setActiveRunId(null)'),
    'cleanupAgentSidebarOnUnmount must clear activeRunId on unmount',
  )

  const chatSrc = fs.readFileSync(
    path.join(root, 'src/components/agent/CollaborationChat.tsx'),
    'utf8',
  )
  assert.match(chatSrc, /providersById/, 'CollaborationChat must index providers in a Map via useMemo')
  assert.doesNotMatch(chatSrc, /providers\.find\(/, 'CollaborationChat must not call providers.find per row')
  assert.match(chatSrc, /memo\(/, 'CollaborationChat must memoize avatars, headers, and transcript rows')
  assert.match(chatSrc, /requestAnimationFrame/, 'CollaborationChat must coalesce scrollIntoView inside requestAnimationFrame')

  for (const testId of [
    'collaboration-chat',
    'collaboration-cache-rate',
    'collaboration-stop',
    'collaboration-close',
    'collaboration-transcript',
    'collaboration-task',
    'collaboration-delegation',
    'collaboration-typing',
    'collaboration-speech',
  ]) {
    assert.ok(
      chatSrc.includes(`data-testid="${testId}"`),
      `CollaborationChat must preserve data-testid="${testId}"`,
    )
  }
}

function testBackgroundFallbackAndPendingFlushThreshold(): void {
  assert.equal(
    COLLABORATION_PENDING_FLUSH_THRESHOLD,
    200,
    'COLLABORATION_PENDING_FLUSH_THRESHOLD must default to 200',
  )

  resetStore()
  const addBatch = useAgentStore.getState().addCollaborationEventBatch

  let rafCalls = 0
  let scheduledTimerCb: (() => void) | null = null
  let scheduledDelayMs: number | null = null
  let activeTimerId = 0
  let clearedTimers = 0
  let pending: AgentCollaborationEvent[] = []
  let peakPending = 0
  let batchFlushes = 0

  const scheduler = createStreamFlushScheduler({
    fallbackDelayMs: STREAM_FLUSH_FALLBACK_MS,
    isHidden: () => true,
    requestFrame: () => {
      rafCalls += 1
      return rafCalls
    },
    cancelFrame: () => {},
    scheduleTimeout: (cb, ms) => {
      scheduledTimerCb = cb
      scheduledDelayMs = ms
      activeTimerId += 1
      return activeTimerId as unknown as ReturnType<typeof setTimeout>
    },
    clearScheduledTimeout: () => {
      clearedTimers += 1
      scheduledTimerCb = null
    },
    onFlush: () => {
      if (pending.length === 0) return
      const batch = pending
      pending = []
      batchFlushes += 1
      addBatch(batch)
    },
  })

  const enqueue = (event: AgentCollaborationEvent) => {
    pending.push(event)
    if (pending.length > peakPending) {
      peakPending = pending.length
    }
    if (pending.length >= COLLABORATION_PENDING_FLUSH_THRESHOLD) {
      scheduler.flushNow()
      return
    }
    scheduler.schedule()
  }

  // Feed run-start + 10,000 events while window is hidden (rAF paused, timer throttled)
  enqueue({
    runId: 'run-bg-10k',
    windowLabel: 'main',
    type: 'run-start',
    timestamp: 1,
    content: 'Background multi-agent run',
  })
  for (let i = 0; i < 10_000; i++) {
    enqueue({
      runId: 'run-bg-10k',
      windowLabel: 'main',
      type: 'agent-tool',
      timestamp: 2 + i,
      agentId: 'agent-a',
      tool: `tool-${i}`,
      content: `payload-${i}`,
    })
  }

  // 10,001 total events => 50 threshold flushes (10,000 events) + 1 trailing event waiting on fallback timer
  assert.equal(rafCalls, 0, 'hidden window must not schedule rAF')
  assert.ok(
    peakPending <= COLLABORATION_PENDING_FLUSH_THRESHOLD,
    `peak pending queue (${peakPending}) must never exceed ${COLLABORATION_PENDING_FLUSH_THRESHOLD}`,
  )
  assert.equal(batchFlushes, 50, '10,001 events must trigger 50 threshold batch flushes before trailing timer')
  assert.equal(pending.length, 1, 'trailing sub-threshold event must wait for fallback timer')
  assert.equal(scheduledDelayMs, STREAM_FLUSH_FALLBACK_MS, 'fallback timer must use STREAM_FLUSH_FALLBACK_MS')
  assert.ok(clearedTimers > 0, 'threshold flushes must cancel superseded fallback timers')
  assert.ok(scheduledTimerCb !== null, 'trailing event must have an active fallback timer')

  // Fire fallback timer to drain trailing event without rAF
  const fireTimer = scheduledTimerCb as () => void
  fireTimer()
  assert.equal(pending.length, 0, 'fallback timer must drain trailing buffered collaboration events')
  assert.equal(batchFlushes, 51, 'fallback timer must execute final batch flush')

  const stored = useAgentStore.getState().collaborationEvents
  assert.equal(
    stored.length,
    COLLABORATION_EVENT_LIMIT,
    `stored collaboration events must be strictly capped at ${COLLABORATION_EVENT_LIMIT}`,
  )
  assert.equal(stored[0]?.type, 'run-start', 'run-start boundary must remain protected after background flushes')
  assert.equal(stored[1]?.type, 'events-truncated', 'events-truncated marker must follow run-start')
  assert.equal(
    stored[1]?.content,
    String(10_001 - COLLABORATION_EVENT_LIMIT + 1),
    'events-truncated marker must report exact dropped event count',
  )
}

testBatchedCollaborationNotificationsAndCoalescing()
testCapCollaborationEventsAppliedOncePerBatch()
testNoOpBranchesEmitZeroNotifications()
testSidebarAndChatBatchingContracts()
testBackgroundFallbackAndPendingFlushThreshold()

console.log('PASS: collaboration stream batching, no-op store guards, and chat memoization verified')
