import type { AgentCollaborationEvent } from '@/types/agent'

/**
 * Maximum number of collaboration trace events retained in memory per store.
 * Previously this was a blind 500, so long multi-agent runs silently lost
 * their early events — including task and system lines — from both the
 * transcript and the cache-usage totals (wps_06 D2).
 */
export const COLLABORATION_EVENT_LIMIT = 2000

/**
 * Maximum number of pending collaboration events buffered in `AgentSidebar`
 * before forcing an immediate batch flush into `addCollaborationEventBatch`.
 * Prevents unbounded queue growth if rAF is paused and timers are throttled
 * while the window is hidden or occluded.
 */
export const COLLABORATION_PENDING_FLUSH_THRESHOLD = 200

/**
 * Trim the trace to at most {@link COLLABORATION_EVENT_LIMIT} events.
 *
 * The oldest ordinary events are dropped, but each run's `run-start` boundary
 * and previously inserted truncation markers are protected, so no retained run
 * can lose its opening. For every run that loses events, an
 * `events-truncated` marker is inserted right after that run's `run-start`
 * (or before its first surviving event); the marker carries the number of
 * dropped events. Token-usage totals of dropped events are lost by design —
 * that is the unavoidable part of a fixed cap — but the UI can now show that
 * the trace was trimmed instead of silently presenting a partial history.
 */
function parseDroppedCount(content: string | undefined): number {
  const parsed = Number.parseInt(content ?? '0', 10)
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0
}

export function capCollaborationEvents(
  events: AgentCollaborationEvent[],
): AgentCollaborationEvent[] {
  if (events.length <= COLLABORATION_EVENT_LIMIT) return events

  const isProtected = (event: AgentCollaborationEvent): boolean =>
    event.type === 'run-start' || event.type === 'events-truncated'

  const survivingCountByRun = new Map<string, number>()
  const survivingMarkerCountByRun = new Map<string, number>()
  for (const event of events) {
    survivingCountByRun.set(event.runId, (survivingCountByRun.get(event.runId) ?? 0) + 1)
    if (event.type === 'events-truncated') {
      survivingMarkerCountByRun.set(
        event.runId,
        (survivingMarkerCountByRun.get(event.runId) ?? 0) + 1,
      )
    }
  }

  const droppedCountByRun = new Map<string, number>()
  const needsNewMarker = (runId: string): boolean =>
    (droppedCountByRun.get(runId) ?? 0) > 0
    && (survivingCountByRun.get(runId) ?? 0) > 0
    && (survivingMarkerCountByRun.get(runId) ?? 0) === 0

  // Greedily select the oldest drop-eligible events, reserving capacity for any
  // brand-new `events-truncated` markers that will be inserted so the returned
  // array never exceeds COLLABORATION_EVENT_LIMIT. Only when the trace is
  // pathologically full of protected events do we fall back to dropping the
  // oldest entries regardless.
  const dropIndexes = new Set<number>()
  let newMarkerCount = 0
  const exceedsLimit = (): boolean =>
    events.length - dropIndexes.size + newMarkerCount > COLLABORATION_EVENT_LIMIT

  for (let pass = 0; pass < 2 && exceedsLimit(); pass++) {
    for (let i = 0; i < events.length && exceedsLimit(); i++) {
      if (dropIndexes.has(i)) continue
      const event = events[i]!
      if (pass === 0 && isProtected(event)) continue

      const runId = event.runId
      const wasNeeding = needsNewMarker(runId)
      dropIndexes.add(i)
      survivingCountByRun.set(runId, (survivingCountByRun.get(runId) ?? 0) - 1)
      if (event.type === 'events-truncated') {
        survivingMarkerCountByRun.set(
          runId,
          (survivingMarkerCountByRun.get(runId) ?? 0) - 1,
        )
        const priorCount = parseDroppedCount(event.content)
        if (priorCount > 0) {
          droppedCountByRun.set(runId, (droppedCountByRun.get(runId) ?? 0) + priorCount)
        }
      } else {
        droppedCountByRun.set(runId, (droppedCountByRun.get(runId) ?? 0) + 1)
      }
      const nowNeeding = needsNewMarker(runId)
      if (!wasNeeding && nowNeeding) newMarkerCount++
      else if (wasNeeding && !nowNeeding) newMarkerCount--
    }
  }

  const runsNeedingNewMarker = new Set<string>()
  for (const runId of droppedCountByRun.keys()) {
    if (needsNewMarker(runId)) runsNeedingNewMarker.add(runId)
  }

  const markedRuns = new Set<string>()
  const output: AgentCollaborationEvent[] = []

  const markerFor = (
    runId: string,
    anchor: AgentCollaborationEvent,
  ): AgentCollaborationEvent => ({
    runId,
    windowLabel: anchor.windowLabel,
    type: 'events-truncated',
    timestamp: anchor.timestamp,
    content: String(droppedCountByRun.get(runId) ?? 0),
  })

  const insertMarkerIfNeeded = (runId: string, anchor: AgentCollaborationEvent) => {
    if (!runsNeedingNewMarker.has(runId) || markedRuns.has(runId)) return
    output.push(markerFor(runId, anchor))
    markedRuns.add(runId)
  }

  for (let i = 0; i < events.length; i++) {
    if (dropIndexes.has(i)) continue
    const event = events[i]!
    if (event.type === 'events-truncated') {
      const added = droppedCountByRun.get(event.runId) ?? 0
      if (added > 0 && !markedRuns.has(event.runId)) {
        output.push({
          ...event,
          content: String(parseDroppedCount(event.content) + added),
        })
        markedRuns.add(event.runId)
      } else {
        output.push(event)
      }
      continue
    }
    // Prefer the marker immediately after run-start; otherwise before this
    // run's first surviving event.
    if (event.type === 'run-start') {
      output.push(event)
      insertMarkerIfNeeded(event.runId, event)
    } else {
      insertMarkerIfNeeded(event.runId, event)
      output.push(event)
    }
  }
  return output
}
