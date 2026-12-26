import assert from 'node:assert/strict'
import {
  COLLABORATION_EVENT_LIMIT,
  capCollaborationEvents,
} from '../src/lib/collaboration-events'
import type { AgentCollaborationEvent, AgentCollaborationEventType } from '../src/types/agent'

function makeEvent(
  runId: string,
  type: AgentCollaborationEventType,
  timestamp: number,
  content?: string,
): AgentCollaborationEvent {
  return {
    runId,
    windowLabel: 'main',
    type,
    timestamp,
    ...(content !== undefined ? { content } : {}),
  }
}

// 1. Single-run sequential truncation storm (2050 events pushed one by one).
//    Total real events pushed = 2050. With 1 slot reserved for the merged
//    events-truncated marker, at most 1999 real events can survive, so 51 real
//    events are dropped (1999 surviving + 51 dropped === 2050).
{
  const totalPushed = COLLABORATION_EVENT_LIMIT + 50
  let events: AgentCollaborationEvent[] = []
  for (let i = 0; i < totalPushed; i++) {
    const next = makeEvent(
      'run-storm-1',
      i === 0 ? 'run-start' : 'agent-message',
      1_000 + i,
      i === 0 ? 'start' : `msg-${i}`,
    )
    events = capCollaborationEvents([...events, next])
    assert.ok(
      events.length <= COLLABORATION_EVENT_LIMIT,
      `Length ${events.length} exceeded limit ${COLLABORATION_EVENT_LIMIT} at step ${i}`,
    )
  }

  assert.equal(events.length, COLLABORATION_EVENT_LIMIT)
  const markers = events.filter((e) => e.type === 'events-truncated')
  assert.equal(markers.length, 1, 'Expected exactly one merged events-truncated marker')
  const survivingReal = events.filter((e) => e.type !== 'events-truncated').length
  assert.equal(survivingReal, COLLABORATION_EVENT_LIMIT - 1)
  assert.equal(markers[0]!.content, String(totalPushed - survivingReal))
  assert.equal(markers[0]!.content, '51')
  assert.equal(events[0]!.type, 'run-start')
  assert.equal(events[1]!.type, 'events-truncated')
}

// 2. Multi-run single-pass truncation where two runs lose events in one call.
{
  const batch: AgentCollaborationEvent[] = [
    makeEvent('run-a', 'run-start', 1, 'task A'),
    ...Array.from({ length: 10 }, (_, i) =>
      makeEvent('run-a', 'agent-message', 2 + i, `a-${i}`),
    ),
    makeEvent('run-b', 'run-start', 100, 'task B'),
    ...Array.from({ length: COLLABORATION_EVENT_LIMIT }, (_, i) =>
      makeEvent('run-b', 'agent-message', 101 + i, `b-${i}`),
    ),
  ]
  // Total = 1 + 10 + 1 + 2000 = 2012 events (12 over limit).
  // Dropping all 10 messages of run-a (leaving run-a's run-start -> needs 1 new marker)
  // plus 4 messages of run-b (leaving run-b's run-start + 1996 msgs -> needs 1 new marker):
  // 2012 - 14 + 2 = 2000.
  const capped = capCollaborationEvents(batch)
  assert.ok(capped.length <= COLLABORATION_EVENT_LIMIT)
  assert.equal(capped.length, COLLABORATION_EVENT_LIMIT)

  const markersA = capped.filter((e) => e.runId === 'run-a' && e.type === 'events-truncated')
  const markersB = capped.filter((e) => e.runId === 'run-b' && e.type === 'events-truncated')
  assert.equal(markersA.length, 1)
  assert.equal(markersB.length, 1)

  const survivingRealA = capped.filter((e) => e.runId === 'run-a' && e.type !== 'events-truncated').length
  const survivingRealB = capped.filter((e) => e.runId === 'run-b' && e.type !== 'events-truncated').length
  assert.equal(markersA[0]!.content, String(11 - survivingRealA))
  assert.equal(markersB[0]!.content, String(2001 - survivingRealB))
  assert.equal(markersA[0]!.content, '10')
  assert.equal(markersB[0]!.content, '4')
}

// 3. Completely evicted run (no run-start, zero surviving events) must not leave an orphan marker.
{
  const batch: AgentCollaborationEvent[] = [
    makeEvent('run-ephemeral', 'agent-message', 1, 'only-1'),
    makeEvent('run-ephemeral', 'agent-message', 2, 'only-2'),
    makeEvent('run-keep', 'run-start', 10, 'keep'),
    ...Array.from({ length: COLLABORATION_EVENT_LIMIT }, (_, i) =>
      makeEvent('run-keep', 'agent-message', 11 + i, `k-${i}`),
    ),
  ]
  const capped = capCollaborationEvents(batch)
  assert.equal(capped.length, COLLABORATION_EVENT_LIMIT)
  assert.equal(
    capped.filter((e) => e.runId === 'run-ephemeral').length,
    0,
    'Evicted run with zero surviving events must not emit an orphan marker',
  )
  const keepMarkers = capped.filter((e) => e.runId === 'run-keep' && e.type === 'events-truncated')
  assert.equal(keepMarkers.length, 1)
  const survivingKeepReal = capped.filter((e) => e.runId === 'run-keep' && e.type !== 'events-truncated').length
  assert.equal(keepMarkers[0]!.content, String(COLLABORATION_EVENT_LIMIT + 1 - survivingKeepReal))
}

// 4. Run without run-start places new marker BEFORE its first surviving event.
{
  const batch: AgentCollaborationEvent[] = Array.from(
    { length: COLLABORATION_EVENT_LIMIT + 5 },
    (_, i) => makeEvent('run-no-start', 'agent-message', 100 + i, `m-${i}`),
  )
  const capped = capCollaborationEvents(batch)
  assert.equal(capped.length, COLLABORATION_EVENT_LIMIT)
  assert.equal(capped[0]!.type, 'events-truncated')
  assert.equal(capped[0]!.content, '6')
  assert.equal(capped[1]!.type, 'agent-message')
  assert.equal(capped[1]!.content, 'm-6')
}

// 5. Existing marker is merged in place without duplicating or mutating input.
{
  const existingMarker = makeEvent('run-merge', 'events-truncated', 1, '12')
  const batch: AgentCollaborationEvent[] = [
    makeEvent('run-merge', 'run-start', 0, 'start'),
    existingMarker,
    ...Array.from({ length: COLLABORATION_EVENT_LIMIT + 3 }, (_, i) =>
      makeEvent('run-merge', 'agent-message', 2 + i, `m-${i}`),
    ),
  ]
  const capped = capCollaborationEvents(batch)
  assert.equal(capped.length, COLLABORATION_EVENT_LIMIT)
  const markers = capped.filter((e) => e.type === 'events-truncated')
  assert.equal(markers.length, 1)
  assert.equal(markers[0]!.content, '17')
  assert.equal(existingMarker.content, '12', 'Input marker must not be mutated in place')
}

// 6. Fallback pass dropping an existing events-truncated marker carries over its prior count.
{
  const batch: AgentCollaborationEvent[] = [
    makeEvent('run-fallback', 'events-truncated', 1, '7'),
    ...Array.from({ length: COLLABORATION_EVENT_LIMIT + 1 }, (_, i) =>
      makeEvent('run-fallback', 'run-start', 2 + i, `rs-${i}`),
    ),
  ]
  // All 2002 events are protected. Pass 1 drops index 0 (marker carrying prior count 7),
  // which means run-fallback now needs a new marker (+1 slot), so pass 1 also drops
  // indices 1 and 2 (two run-starts): 2002 - 3 + 1 = 2000, cumulative count = 7 + 2 = 9.
  const capped = capCollaborationEvents(batch)
  assert.equal(capped.length, COLLABORATION_EVENT_LIMIT)
  const markers = capped.filter((e) => e.type === 'events-truncated')
  assert.equal(markers.length, 1)
  assert.equal(markers[0]!.content, '9')
}

console.log('Collaboration events cap: single-run storm, multi-run cap, orphan prevention, and fallback merge passed')
