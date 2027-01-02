import { memo, useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react'
import {
  AlertTriangle,
  ArrowRight,
  CheckCircle2,
  CircleAlert,
  Database,
  Layers,
  Loader2,
  Network,
  ShieldCheck,
  Square,
  Users,
  X,
  Zap,
} from 'lucide-react'
import { Button } from '@/components/ui/button'
import { ScrollArea } from '@/components/ui/scroll-area'
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@/components/ui/tooltip'
import { AnimatedEllipsis } from '@/components/ui/animated-ellipsis'
import { ProviderLogo } from './ProviderLogo'
import { DocumentProposalCard } from './DocumentProposalCard'
import { useAgentStore } from '@/stores/agent.store'
import { cn } from '@/lib/utils'
import { useTranslation } from '@/lib/i18n/runtime'
import { registerCacheEvictionParticipant } from '@/lib/cache-lifecycle'
import {
  createCollaborationTranscriptBuilder,
  isSystemLineKey,
  summarizeCollaborationCacheUsage,
  type CollaborationTranscriptBuilder,
  type SystemTranscriptItem,
  type TranscriptItem,
} from '@/lib/collaboration-transcript'
import { modelDisplayName, type AgentIdentity } from '@/lib/agent-model'
import { computeSessionCacheMetrics, SESSION_CACHE_TONE_CLASS } from '@/lib/agent-session-cache'
import type { AgentRunMode } from '@/lib/agent-turn-settlement'
import type {
  AgentCollaborationEvent,
  AgentConfig,
  CollaborationMode,
} from '@/types/agent'
import type { ProviderDefinition } from '@/types/provider'

export const BOTTOM_PIN_THRESHOLD_PX = 32
export const COLLABORATION_WINDOW_THRESHOLD = 24
export const COLLABORATION_OVERSCAN_ROWS = 6
export const COLLABORATION_ROW_GAP_PX = 12
const INITIAL_VIEWPORT_HEIGHT_PX = 480
const TRANSCRIPT_VERTICAL_PADDING_PX = 12

export interface TranscriptWindow {
  startIndex: number
  endIndex: number
  topSpacerPx: number
  bottomSpacerPx: number
  totalHeightPx: number
  isWindowed: boolean
}

export function estimateTranscriptItemHeight(item: TranscriptItem): number {
  switch (item.kind) {
    case 'system':
      return 28
    case 'typing':
      return item.clusterHead ? 56 : 40
    case 'task':
      return Math.min(240, 32 + Math.ceil(Math.max(1, item.text.length) / 36) * 18)
    case 'delegation':
      return Math.min(260, 56 + Math.ceil(Math.max(1, item.text.length) / 40) * 18)
    case 'speech':
      return Math.min(
        360,
        (item.clusterHead ? 48 : 32) + Math.ceil(Math.max(1, item.text.length) / 38) * 18,
      )
  }
}

const HEAD_FINGERPRINT_TEXT_LIMIT = 64

function describeTranscriptHeadItem(item: TranscriptItem): string {
  switch (item.kind) {
    case 'task':
      return `task:${item.text.length}:${item.text.slice(0, HEAD_FINGERPRINT_TEXT_LIMIT)}`
    case 'system': {
      const detail =
        item.params.count
        ?? item.params.agent
        ?? item.params.detail
        ?? item.params.error
        ?? ''
      return `system:${item.messageKey}:${detail}`
    }
    case 'delegation':
      return `delegation:${item.from.agentId}->${item.to.agentId}:${item.text.slice(0, HEAD_FINGERPRINT_TEXT_LIMIT)}`
    case 'typing':
      return `typing:${item.agent.agentId}`
    case 'speech':
      return `speech:${item.agent.agentId}:${item.text.slice(0, HEAD_FINGERPRINT_TEXT_LIMIT)}`
  }
}

/**
 * Computes a stable fingerprint for the head of the collaboration transcript.
 *
 * `createCollaborationTranscriptBuilder` resets its sequential key counter to
 * `item-0` on every full rebuild (such as event truncation or switching to a
 * new run), so tracking `items[0].key` alone never detects head shifts.
 * Normal tail appends leave this fingerprint unchanged so measured row heights
 * remain cached, while truncation or a new collaboration run changes it
 * immediately so stale measurements are evicted.
 */
export function computeTranscriptHeadFingerprint(
  items: readonly TranscriptItem[],
  events: readonly AgentCollaborationEvent[],
): string | undefined {
  if (items.length === 0) {
    return undefined
  }
  const firstItem = items[0]!
  const firstEvent = events[0]
  const secondEvent = events[1]
  const secondItem = items[1]

  let truncationMarker = ''
  if (firstEvent?.type === 'events-truncated') {
    truncationMarker = firstEvent.content ?? 'truncated'
  } else if (secondEvent?.type === 'events-truncated') {
    truncationMarker = secondEvent.content ?? 'truncated'
  } else if (secondItem?.kind === 'system' && secondItem.messageKey === 'eventsTruncated') {
    truncationMarker = secondItem.params.count ?? 'truncated'
  }

  return [
    firstItem.key,
    describeTranscriptHeadItem(firstItem),
    firstEvent?.runId ?? '',
    firstEvent?.type ?? '',
    firstEvent?.timestamp !== undefined ? String(firstEvent.timestamp) : '',
    firstEvent?.agentId ?? firstEvent?.fromAgentId ?? '',
    firstEvent?.operationId ?? '',
    truncationMarker,
  ].join('|')
}

/**
 * Resolves the active collaboration run ID for matching document proposals.
 *
 * Prefers the latest `runId` present in `events` (including after a run has
 * finished), and falls back to the store's `activeRunId` during the initial
 * frame of a collaboration run before the first event is flushed. Single-agent
 * runs are explicitly excluded from the fallback so they cannot leak into the
 * collaboration view.
 */
export function resolveActiveCollaborationRunId(
  events: readonly AgentCollaborationEvent[],
  storeActiveRunId: string | null,
  storeActiveRunMode: AgentRunMode | null,
  isRunning: boolean,
): string | undefined {
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const runId = events[i]?.runId
    if (runId) {
      return runId
    }
  }
  if (isRunning && storeActiveRunId && storeActiveRunMode === 'collaboration') {
    return storeActiveRunId
  }
  return undefined
}

export function computeTranscriptWindow(
  items: readonly TranscriptItem[],
  measuredHeights: ReadonlyMap<string, number>,
  scrollTop: number,
  viewportHeight: number,
  pinnedToBottom: boolean,
): TranscriptWindow {
  const count = items.length
  if (count === 0 || count <= COLLABORATION_WINDOW_THRESHOLD) {
    return {
      startIndex: 0,
      endIndex: count,
      topSpacerPx: 0,
      bottomSpacerPx: 0,
      totalHeightPx: 0,
      isWindowed: false,
    }
  }

  const effectiveViewportHeight = viewportHeight > 0 ? viewportHeight : INITIAL_VIEWPORT_HEIGHT_PX
  const offsets = new Array<number>(count + 1)
  offsets[0] = 0
  for (let i = 0; i < count; i++) {
    const item = items[i]
    const height = measuredHeights.get(item.key) ?? estimateTranscriptItemHeight(item)
    const gap = i < count - 1 ? COLLABORATION_ROW_GAP_PX : 0
    offsets[i + 1] = offsets[i] + height + gap
  }
  const totalHeightPx = offsets[count]

  const contentScrollTop = Math.max(0, scrollTop - TRANSCRIPT_VERTICAL_PADDING_PX)
  const effectiveScrollTop = pinnedToBottom
    ? Math.max(contentScrollTop, Math.max(0, totalHeightPx - effectiveViewportHeight))
    : contentScrollTop

  let lo = 0
  let hi = count - 1
  while (lo < hi) {
    const mid = (lo + hi) >>> 1
    if (offsets[mid + 1] <= effectiveScrollTop) lo = mid + 1
    else hi = mid
  }
  const visibleStart = lo

  const viewBottom = effectiveScrollTop + effectiveViewportHeight
  lo = visibleStart
  hi = count
  while (lo < hi) {
    const mid = (lo + hi) >>> 1
    if (offsets[mid] < viewBottom) lo = mid + 1
    else hi = mid
  }
  const visibleEnd = lo

  const startIndex = Math.max(0, visibleStart - COLLABORATION_OVERSCAN_ROWS)
  const endIndex = Math.min(count, visibleEnd + COLLABORATION_OVERSCAN_ROWS)
  const topSpacerPx = startIndex > 0 ? offsets[startIndex] : 0
  const bottomSpacerPx = endIndex < count
    ? Math.max(0, totalHeightPx - offsets[endIndex] + COLLABORATION_ROW_GAP_PX)
    : 0

  return { startIndex, endIndex, topSpacerPx, bottomSpacerPx, totalHeightPx, isWindowed: true }
}

function isPanelResizing(element: HTMLElement | null): boolean {
  return Boolean(element?.closest('[data-panel-resizing="true"]'))
}

interface CollaborationChatProps {
  events: AgentCollaborationEvent[]
  agents: AgentConfig[]
  providers: ProviderDefinition[]
  mode: CollaborationMode
  isRunning: boolean
  isStopping: boolean
  onStop: () => void
  onClose: () => void
}

function sameAgentIdentity(left: AgentIdentity, right: AgentIdentity): boolean {
  return left === right || (
    left.agentId === right.agentId
    && left.agentName === right.agentName
    && left.providerId === right.providerId
    && left.model === right.model
    && left.color === right.color
  )
}

const AgentAvatar = memo(function AgentAvatar({
  identity,
  providersById,
  size = 'h-8 w-8',
}: {
  identity: AgentIdentity
  providersById: ReadonlyMap<string, ProviderDefinition>
  size?: string
}) {
  // Custom providers carry `custom-<uuid>` ids: brand aliases (e.g. 豆包)
  // match against the provider's configured display name.
  const providerName = (identity.providerId ? providersById.get(identity.providerId)?.name : undefined)
    ?? identity.agentName
  return (
    <ProviderLogo
      providerId={identity.providerId ?? ''}
      providerName={providerName}
      className={cn(size)}
      decorative
    />
  )
}, (prev, next) => (
  prev.size === next.size
  && prev.providersById === next.providersById
  && sameAgentIdentity(prev.identity, next.identity)
))

const SpeakerHeader = memo(function SpeakerHeader({
  identity,
  providers,
}: {
  identity: AgentIdentity
  providers: ProviderDefinition[]
}) {
  const modelLabel = modelDisplayName(identity.providerId, identity.model, providers)
  return (
    <div className="mb-0.5 flex max-w-full items-baseline gap-1.5 px-0.5">
      <span className="shrink-0 text-[11px] font-medium text-foreground">
        {identity.agentName || identity.agentId}
      </span>
      {modelLabel && (
        <span
          className="truncate text-[10px] text-muted-foreground/80"
          title={`${identity.providerId ?? ''} / ${identity.model ?? ''}`}
        >
          {modelLabel}
        </span>
      )}
    </div>
  )
}, (prev, next) => (
  prev.providers === next.providers
  && sameAgentIdentity(prev.identity, next.identity)
))

const TaskTranscriptRow = memo(function TaskTranscriptRow({ text }: { text: string }) {
  return (
    <div className="flex justify-end" data-testid="collaboration-task">
      <div className="max-w-[88%] whitespace-pre-wrap break-words rounded-2xl rounded-tr-xs bg-primary px-3 py-2 text-xs leading-relaxed text-primary-foreground shadow-xs">
        {text}
      </div>
    </div>
  )
})

const SystemTranscriptRow = memo(function SystemTranscriptRow({
  tone,
  text,
}: {
  tone: SystemTranscriptItem['tone']
  text: string
}) {
  return (
    <div className="flex justify-center">
      <span
        className={cn(
          'inline-flex max-w-full items-center gap-1 rounded-full px-2 py-0.5 text-center text-[10px] leading-relaxed',
          tone === 'success' && 'bg-emerald-500/10 text-emerald-600 dark:text-emerald-400',
          tone === 'warning' && 'bg-amber-500/10 text-amber-600 dark:text-amber-400',
          tone === 'error' && 'bg-destructive/10 text-destructive',
          tone === 'info' && 'bg-muted text-muted-foreground',
        )}
      >
        {tone === 'success' && <CheckCircle2 className="h-2.5 w-2.5 shrink-0" />}
        {tone === 'warning' && <AlertTriangle className="h-2.5 w-2.5 shrink-0" />}
        {tone === 'error' && <CircleAlert className="h-2.5 w-2.5 shrink-0" />}
        <span className="break-words">{text}</span>
      </span>
    </div>
  )
})

const DelegationTranscriptRow = memo(function DelegationTranscriptRow({
  from,
  to,
  text,
  delegationTag,
  providersById,
}: {
  from: AgentIdentity
  to: AgentIdentity
  text: string
  delegationTag: string
  providersById: ReadonlyMap<string, ProviderDefinition>
}) {
  return (
    <div className="flex items-start gap-2" data-testid="collaboration-delegation">
      <span className="w-8 shrink-0" />
      <div className="min-w-0 flex-1 rounded-xl border border-blue-500/25 bg-blue-500/5 px-2.5 py-2">
        <div className="flex min-w-0 items-center gap-1.5 text-[10px]">
          <AgentAvatar identity={from} providersById={providersById} size="h-4 w-4 rounded" />
          <span className="max-w-[6rem] truncate font-medium text-foreground">
            {from.agentName || from.agentId}
          </span>
          <ArrowRight className="h-3 w-3 shrink-0 text-blue-500" />
          <AgentAvatar identity={to} providersById={providersById} size="h-4 w-4 rounded" />
          <span className="max-w-[6rem] truncate font-medium text-foreground">
            {to.agentName || to.agentId}
          </span>
          <span className="ml-auto shrink-0 rounded-full bg-blue-500/10 px-1.5 py-0.5 font-medium text-blue-600 dark:text-blue-400">
            {delegationTag}
          </span>
        </div>
        <p className="mt-1 whitespace-pre-wrap break-words text-[11px] leading-relaxed text-foreground/90">
          {text}
        </p>
      </div>
    </div>
  )
}, (prev, next) => (
  prev.text === next.text
  && prev.delegationTag === next.delegationTag
  && prev.providersById === next.providersById
  && sameAgentIdentity(prev.from, next.from)
  && sameAgentIdentity(prev.to, next.to)
))

const TypingTranscriptRow = memo(function TypingTranscriptRow({
  agent,
  clusterHead,
  providers,
  providersById,
}: {
  agent: AgentIdentity
  clusterHead: boolean
  providers: ProviderDefinition[]
  providersById: ReadonlyMap<string, ProviderDefinition>
}) {
  return (
    <div className="flex items-start gap-2" data-testid="collaboration-typing">
      {clusterHead
        ? <AgentAvatar identity={agent} providersById={providersById} />
        : <span className="w-8 shrink-0" />}
      <div className="min-w-0">
        {clusterHead && <SpeakerHeader identity={agent} providers={providers} />}
        <div className="inline-flex items-center rounded-2xl rounded-tl-xs border border-border/80 bg-card px-3 py-2 text-xs shadow-xs">
          <span className="inline-flex items-center text-muted-foreground">
            <AnimatedEllipsis />
          </span>
        </div>
      </div>
    </div>
  )
}, (prev, next) => (
  prev.clusterHead === next.clusterHead
  && prev.providers === next.providers
  && prev.providersById === next.providersById
  && sameAgentIdentity(prev.agent, next.agent)
))

const SpeechTranscriptRow = memo(function SpeechTranscriptRow({
  agent,
  text,
  streaming,
  clusterHead,
  providers,
  providersById,
}: {
  agent: AgentIdentity
  text: string
  streaming: boolean
  clusterHead: boolean
  providers: ProviderDefinition[]
  providersById: ReadonlyMap<string, ProviderDefinition>
}) {
  return (
    <div className="flex items-start gap-2" data-testid="collaboration-speech">
      {clusterHead
        ? <AgentAvatar identity={agent} providersById={providersById} />
        : <span className="w-8 shrink-0" />}
      <div className="min-w-0 max-w-[calc(100%-2.5rem)]">
        {clusterHead && <SpeakerHeader identity={agent} providers={providers} />}
        <div className="inline-block rounded-2xl rounded-tl-xs border border-border/80 bg-card px-3 py-2 text-xs leading-relaxed text-card-foreground shadow-xs">
          <p className="whitespace-pre-wrap break-words">{text}</p>
          {streaming && (
            <AnimatedEllipsis className="text-muted-foreground" />
          )}
        </div>
      </div>
    </div>
  )
}, (prev, next) => (
  prev.text === next.text
  && prev.streaming === next.streaming
  && prev.clusterHead === next.clusterHead
  && prev.providers === next.providers
  && prev.providersById === next.providersById
  && sameAgentIdentity(prev.agent, next.agent)
))

export function CollaborationChat({
  events,
  agents,
  providers,
  mode,
  isRunning,
  isStopping,
  onStop,
  onClose,
}: CollaborationChatProps) {
  const { t } = useTranslation()
  const scrollAreaRef = useRef<HTMLDivElement>(null)
  const viewportRef = useRef<HTMLElement | null>(null)
  const scrollRafRef = useRef<number | null>(null)
  const windowRafRef = useRef<number | null>(null)
  const pinnedToBottomRef = useRef(true)
  const lastScrollTopRef = useRef(0)
  const pendingScrollAfterResizeRef = useRef(false)
  const measuredHeightsRef = useRef<Map<string, number>>(new Map())
  const rowElementsRef = useRef<Map<string, HTMLDivElement>>(new Map())
  const rowResizeObserverRef = useRef<ResizeObserver | null>(null)
  const firstItemFingerprintRef = useRef<string | undefined>(undefined)
  const itemsLengthRef = useRef(0)

  const [scrollMetrics, setScrollMetrics] = useState({
    scrollTop: 0,
    viewportHeight: INITIAL_VIEWPORT_HEIGHT_PX,
    pinnedToBottom: true,
    heightVersion: 0,
  })

  const providersById = useMemo(
    () => new Map(providers.map((provider) => [provider.id, provider])),
    [providers],
  )

  const cacheParticipantId = `collaborationTranscript:${useId()}`
  const transcriptBuilderRef = useRef<CollaborationTranscriptBuilder | null>(null)
  if (!transcriptBuilderRef.current) {
    transcriptBuilderRef.current = createCollaborationTranscriptBuilder()
  }

  useEffect(() => {
    const unregisterCache = registerCacheEvictionParticipant({
      id: cacheParticipantId,
      evictIdle: (maxAgeMs, now) =>
        transcriptBuilderRef.current?.evictIdleCaches(maxAgeMs, now) ?? 0,
      clear: () => {
        transcriptBuilderRef.current?.clearCaches()
      },
    })
    return () => {
      unregisterCache()
      transcriptBuilderRef.current?.reset()
    }
  }, [cacheParticipantId])

  const items = useMemo(
    () => transcriptBuilderRef.current!.update(events, agents, mode),
    [events, agents, mode],
  )
  itemsLengthRef.current = items.length

  // Reset cached measurements and re-pin when the transcript head changes
  // (empty list, truncation rebuild, or fresh collaboration run).
  const firstItemFingerprint = computeTranscriptHeadFingerprint(items, events)
  const isAboveWindowThreshold = items.length > COLLABORATION_WINDOW_THRESHOLD
  if (items.length === 0 || firstItemFingerprint !== firstItemFingerprintRef.current) {
    firstItemFingerprintRef.current = firstItemFingerprint
    measuredHeightsRef.current.clear()
    pinnedToBottomRef.current = true
    lastScrollTopRef.current = 0
    pendingScrollAfterResizeRef.current = false
  }
  const editPolicy = useAgentStore((s) => s.editPolicy)
  const setEditPolicy = useAgentStore((s) => s.setEditPolicy)
  const documentProposals = useAgentStore((s) => s.documentProposals)
  const storeActiveRunId = useAgentStore((s) => s.activeRunId)
  const storeActiveRunMode = useAgentStore((s) => s.activeRunMode)
  const activeCollabRunId = useMemo(
    () => resolveActiveCollaborationRunId(events, storeActiveRunId, storeActiveRunMode, isRunning),
    [events, storeActiveRunId, storeActiveRunMode, isRunning],
  )
  const visibleProposals = useMemo(
    () => (activeCollabRunId
      ? documentProposals.filter((proposal) => proposal.runId === activeCollabRunId)
      : []),
    [activeCollabRunId, documentProposals],
  )

  // Prompt-cache readout for the whole run: the backend caches the system
  // prefix plus a rolling window over the conversation tail, so a healthy run
  // should sit well above 90% once more than one turn is issued.
  const cacheSummary = useMemo(
    () => summarizeCollaborationCacheUsage(events),
    [events],
  )
  const cacheMetrics = useMemo(
    () => computeSessionCacheMetrics(
      cacheSummary.cacheReadTokens,
      cacheSummary.cacheWriteTokens,
      cacheSummary.cacheMissTokens,
      cacheSummary.requests,
    ),
    [cacheSummary],
  )
  const cacheRateLabel = cacheMetrics.tooltipRateText
  const cacheTooltip = [
    t('agentUi.cacheRate', {
      rate: cacheRateLabel,
      read: cacheSummary.cacheReadTokens,
      total:
        cacheSummary.cacheReadTokens
        + cacheSummary.cacheMissTokens
        + cacheSummary.cacheWriteTokens,
    }),
    cacheSummary.reasoningTokens > 0
      ? t('agentUi.reasoningTokens', { count: cacheSummary.reasoningTokens })
      : '',
  ].filter(Boolean).join('\n')

  const syncScrollToBottom = useCallback(() => {
    const viewport = viewportRef.current
    if (!viewport || !pinnedToBottomRef.current) return
    if (isPanelResizing(viewport)) {
      pendingScrollAfterResizeRef.current = true
      return
    }
    const targetTop = Math.max(0, viewport.scrollHeight - viewport.clientHeight)
    if (Math.abs(viewport.scrollTop - targetTop) > 0.5) {
      viewport.scrollTop = targetTop
    }
    lastScrollTopRef.current = viewport.scrollTop
  }, [])

  const scheduleScrollToBottom = useCallback(() => {
    const viewport = viewportRef.current
    if (!viewport || !pinnedToBottomRef.current) return
    if (isPanelResizing(viewport)) {
      pendingScrollAfterResizeRef.current = true
      return
    }
    if (typeof requestAnimationFrame !== 'function') {
      syncScrollToBottom()
      return
    }
    if (scrollRafRef.current !== null) return
    scrollRafRef.current = requestAnimationFrame(() => {
      scrollRafRef.current = null
      syncScrollToBottom()
    })
  }, [syncScrollToBottom])

  const scheduleWindowSync = useCallback((bumpHeightVersion = false) => {
    const apply = () => {
      const viewport = viewportRef.current
      if (!viewport) return
      const nextScrollTop = viewport.scrollTop
      const nextViewportHeight = viewport.clientHeight || INITIAL_VIEWPORT_HEIGHT_PX
      const nextPinned = pinnedToBottomRef.current
      setScrollMetrics((prev) => {
        const nextVersion = bumpHeightVersion ? prev.heightVersion + 1 : prev.heightVersion
        if (
          Math.abs(prev.scrollTop - nextScrollTop) < 1
          && prev.viewportHeight === nextViewportHeight
          && prev.pinnedToBottom === nextPinned
          && prev.heightVersion === nextVersion
        ) {
          return prev
        }
        return {
          scrollTop: nextScrollTop,
          viewportHeight: nextViewportHeight,
          pinnedToBottom: nextPinned,
          heightVersion: nextVersion,
        }
      })
    }

    if (typeof requestAnimationFrame !== 'function') {
      apply()
      return
    }
    if (windowRafRef.current !== null) {
      if (!bumpHeightVersion) return
      cancelAnimationFrame(windowRafRef.current)
    }
    windowRafRef.current = requestAnimationFrame(() => {
      windowRafRef.current = null
      apply()
    })
  }, [])

  const bindRowRef = useCallback((key: string, node: HTMLDivElement | null) => {
    const observer = rowResizeObserverRef.current
    const prevNode = rowElementsRef.current.get(key)
    if (prevNode && prevNode !== node) {
      observer?.unobserve(prevNode)
      rowElementsRef.current.delete(key)
    }
    if (!node) return
    rowElementsRef.current.set(key, node)
    const measuredHeight = node.getBoundingClientRect().height
    if (measuredHeight > 0) {
      measuredHeightsRef.current.set(key, measuredHeight)
    }
    observer?.observe(node)
  }, [])

  useLayoutEffect(() => {
    const viewport = scrollAreaRef.current?.querySelector<HTMLElement>(
      '[data-radix-scroll-area-viewport]',
    ) ?? null
    viewportRef.current = viewport
    if (!viewport) return

    lastScrollTopRef.current = viewport.scrollTop
    scheduleWindowSync(false)

    const updatePinFromDistance = (): boolean => {
      const prevPinned = pinnedToBottomRef.current
      const distanceFromBottom = viewport.scrollHeight - viewport.clientHeight - viewport.scrollTop
      if (distanceFromBottom <= BOTTOM_PIN_THRESHOLD_PX) {
        pinnedToBottomRef.current = true
      } else if (viewport.scrollTop < lastScrollTopRef.current - 1) {
        pinnedToBottomRef.current = false
      }
      lastScrollTopRef.current = viewport.scrollTop
      return pinnedToBottomRef.current !== prevPinned
    }
    const onScroll = () => {
      const pinChanged = updatePinFromDistance()
      if (pinChanged || itemsLengthRef.current > COLLABORATION_WINDOW_THRESHOLD) {
        scheduleWindowSync(false)
      }
    }
    const onWheel = (event: WheelEvent) => {
      if (event.deltaY < 0 && viewport.scrollHeight > viewport.clientHeight + BOTTOM_PIN_THRESHOLD_PX) {
        const wasPinned = pinnedToBottomRef.current
        pinnedToBottomRef.current = false
        if (wasPinned || itemsLengthRef.current > COLLABORATION_WINDOW_THRESHOLD) {
          scheduleWindowSync(false)
        }
      }
    }
    const onUserPointerOrTouch = () => {
      const distanceFromBottom = viewport.scrollHeight - viewport.clientHeight - viewport.scrollTop
      if (distanceFromBottom > BOTTOM_PIN_THRESHOLD_PX && pinnedToBottomRef.current) {
        pinnedToBottomRef.current = false
        scheduleWindowSync(false)
      }
    }
    viewport.addEventListener('scroll', onScroll, { passive: true })
    viewport.addEventListener('wheel', onWheel, { passive: true })
    viewport.addEventListener('pointerdown', onUserPointerOrTouch, { passive: true })
    viewport.addEventListener('touchstart', onUserPointerOrTouch, { passive: true })
    const rowObserver = typeof ResizeObserver === 'function'
      ? new ResizeObserver((entries) => {
          let heightsChanged = false
          for (const entry of entries) {
            const target = entry.target as HTMLElement
            const rowKey = target.dataset.transcriptRowKey
            if (!rowKey) continue
            const nextHeight = entry.contentRect.height
            if (nextHeight <= 0) continue
            const prevHeight = measuredHeightsRef.current.get(rowKey)
            if (prevHeight === undefined || Math.abs(prevHeight - nextHeight) >= 1) {
              measuredHeightsRef.current.set(rowKey, nextHeight)
              heightsChanged = true
            }
          }
          if (!heightsChanged) return
          if (pinnedToBottomRef.current) scheduleScrollToBottom()
          if (itemsLengthRef.current > COLLABORATION_WINDOW_THRESHOLD && !isPanelResizing(viewport)) {
            scheduleWindowSync(true)
          }
        })
      : null
    rowResizeObserverRef.current = rowObserver
    if (rowObserver) {
      for (const node of rowElementsRef.current.values()) rowObserver.observe(node)
    }
    const viewportResizeObserver = typeof ResizeObserver === 'function'
      ? new ResizeObserver(() => {
          if (isPanelResizing(viewport)) {
            if (pinnedToBottomRef.current) pendingScrollAfterResizeRef.current = true
            return
          }
          if (itemsLengthRef.current > COLLABORATION_WINDOW_THRESHOLD) scheduleWindowSync(false)
          if (pinnedToBottomRef.current) scheduleScrollToBottom()
        })
      : null
    viewportResizeObserver?.observe(viewport)
    let resizeMutationObserver: MutationObserver | null = null
    if (typeof MutationObserver === 'function') {
      resizeMutationObserver = new MutationObserver(() => {
        if (isPanelResizing(viewport)) return
        if (pendingScrollAfterResizeRef.current || pinnedToBottomRef.current) {
          pendingScrollAfterResizeRef.current = false
          if (itemsLengthRef.current > COLLABORATION_WINDOW_THRESHOLD) scheduleWindowSync(false)
          if (pinnedToBottomRef.current) scheduleScrollToBottom()
        }
      })
      let ancestor: HTMLElement | null = viewport.parentElement
      while (ancestor) {
        resizeMutationObserver.observe(ancestor, { attributes: true, attributeFilter: ['data-panel-resizing'] })
        ancestor = ancestor.parentElement
      }
    }
    return () => {
      viewport.removeEventListener('scroll', onScroll)
      viewport.removeEventListener('wheel', onWheel)
      viewport.removeEventListener('pointerdown', onUserPointerOrTouch)
      viewport.removeEventListener('touchstart', onUserPointerOrTouch)
      rowObserver?.disconnect()
      rowResizeObserverRef.current = null
      viewportResizeObserver?.disconnect()
      resizeMutationObserver?.disconnect()
      if (scrollRafRef.current !== null && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(scrollRafRef.current)
        scrollRafRef.current = null
      }
      if (windowRafRef.current !== null && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(windowRafRef.current)
        windowRafRef.current = null
      }
    }
  }, [scheduleScrollToBottom, scheduleWindowSync])

  useLayoutEffect(() => {
    if (isAboveWindowThreshold) scheduleWindowSync(false)
  }, [isAboveWindowThreshold, scheduleWindowSync])

  useEffect(() => {
    setScrollMetrics((prev) => ({
      ...prev,
      scrollTop: 0,
      pinnedToBottom: true,
      heightVersion: prev.heightVersion + 1,
    }))
  }, [firstItemFingerprint])

  useEffect(() => {
    scheduleScrollToBottom()
  }, [items, isRunning, scheduleScrollToBottom])

  const windowState = useMemo(
    () => computeTranscriptWindow(
      items,
      measuredHeightsRef.current,
      scrollMetrics.scrollTop,
      scrollMetrics.viewportHeight,
      scrollMetrics.pinnedToBottom,
    ),
    [items, scrollMetrics.scrollTop, scrollMetrics.viewportHeight, scrollMetrics.pinnedToBottom, scrollMetrics.heightVersion],
  )
  const visibleItems = windowState.isWindowed
    ? items.slice(windowState.startIndex, windowState.endIndex)
    : items

  const systemText = (item: SystemTranscriptItem): string => {
    const p = item.params
    // Narrow at runtime instead of asserting: an unknown key renders nothing.
    if (!isSystemLineKey(item.messageKey)) return ''
    switch (item.messageKey) {
      case 'directorReady':
        return t('agentUi.lineDirectorReady', { agent: p.agent })
      case 'synthesizerReady':
        return t('agentUi.lineSynthesizerReady', { agent: p.agent })
      case 'taskAssigned':
        return t('agentUi.lineTaskAssigned', { agent: p.agent })
      case 'handoff':
        return t('agentUi.lineHandoff', { from: p.from, to: p.to })
      case 'toolInvoked':
        return t('agentUi.lineToolInvoked', { agent: p.agent, tool: p.tool })
      case 'documentApplied':
        return t('agentUi.lineDocumentApplied', { agent: p.agent, action: p.action })
      case 'documentRejected':
        return t('agentUi.lineDocumentRejected', { agent: p.agent, action: p.action })
      case 'approvalRequired':
        return t('agentUi.lineApprovalRequired', { agent: p.agent || t('agents.agent'), detail: p.detail })
      case 'runPaused':
        return t('agentUi.lineRunPaused', { agent: p.agent || t('agents.agent') })
      case 'runComplete':
        return t('agentUi.lineRunComplete')
      case 'runCancelled':
        return t('agentUi.lineRunCancelled')
      case 'conflict':
        return p.detail || t('agentUi.lineConflict')
      case 'eventsTruncated':
        return t('agentUi.lineEventsTruncated', { count: p.count })
      case 'error':
        return t('agentUi.lineError', { error: p.error })
      default:
        return ''
    }
  }

  return (
    <TooltipProvider delayDuration={350}>
      <section
        className="flex h-full min-h-0 flex-col bg-background/30"
        aria-label={t('agentUi.collaborationChat')}
        data-testid="collaboration-chat"
      >
        {/* Header */}
        <header className="flex h-9 shrink-0 items-center justify-between gap-1 border-b border-border/50 bg-background/50 px-2.5 backdrop-blur-xs">
          <div className="flex min-w-0 items-center gap-1.5">
            <span className="flex h-5 w-5 items-center justify-center rounded-md bg-primary/10 text-primary">
              <Users className="h-3 w-3" />
            </span>
            <span className="truncate text-xs font-semibold tracking-wide text-foreground">
              {t('agentUi.collaborationChat')}
            </span>
            <span className="flex shrink-0 items-center gap-1 rounded-full bg-muted px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground">
              {mode === 'directed' ? <Network className="h-2.5 w-2.5" /> : <Layers className="h-2.5 w-2.5" />}
              {mode === 'directed' ? t('agentUi.modeDirected') : t('agentUi.modeParallel')}
            </span>
            {isRunning && <Loader2 className="h-3 w-3 shrink-0 animate-spin text-primary" />}
            {cacheSummary.measured && (
              <span
                className={cn(
                  'flex shrink-0 items-center gap-1 rounded-full border px-1.5 py-0.5 text-[10px] font-medium tabular-nums',
                  SESSION_CACHE_TONE_CLASS[cacheMetrics.tone],
                )}
                title={cacheTooltip}
                aria-label={cacheTooltip}
                data-testid="collaboration-cache-rate"
                data-cache-tone={cacheMetrics.tone}
              >
                <Database className="h-2.5 w-2.5" />
                {cacheRateLabel}
              </span>
            )}
          </div>
          <div className="flex shrink-0 items-center gap-0.5">
            <Tooltip>
              <TooltipTrigger asChild>
                <Button
                  type="button"
                  variant={editPolicy === 'confirm' ? 'secondary' : 'ghost'}
                  size="sm"
                  className={
                    editPolicy === 'confirm'
                      ? 'h-6 gap-1 rounded-md border border-amber-500/40 bg-amber-500/10 px-1.5 text-[10px] font-medium text-amber-700 hover:bg-amber-500/20 dark:text-amber-300'
                      : 'h-6 gap-1 rounded-md px-1.5 text-[10px] font-medium text-muted-foreground hover:bg-accent hover:text-foreground'
                  }
                  onClick={() => setEditPolicy(editPolicy === 'confirm' ? 'auto-apply' : 'confirm')}
                  aria-pressed={editPolicy === 'confirm'}
                  data-testid="collaboration-edit-policy-toggle"
                  data-edit-policy={editPolicy}
                >
                  {editPolicy === 'confirm' ? (
                    <ShieldCheck className="h-3 w-3 shrink-0" />
                  ) : (
                    <Zap className="h-3 w-3 shrink-0" />
                  )}
                  <span>{editPolicy === 'confirm' ? t('agentUi.editPolicyConfirm') : t('agentUi.editPolicyAuto')}</span>
                </Button>
              </TooltipTrigger>
              <TooltipContent side="bottom" className="max-w-[220px] rounded-xl border bg-popover px-3 py-1.5 text-center text-[11px] font-medium text-popover-foreground shadow-md">
                {editPolicy === 'confirm' ? t('agentUi.editPolicyTooltipConfirm') : t('agentUi.editPolicyTooltipAuto')}
              </TooltipContent>
            </Tooltip>
            {isRunning && (
              <Tooltip>
                <TooltipTrigger asChild>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon"
                    className="h-6 w-6 rounded-md text-muted-foreground hover:bg-accent hover:text-destructive"
                    onClick={onStop}
                    disabled={isStopping}
                    aria-label={t('agentUi.stopCollaboration')}
                    data-testid="collaboration-stop"
                  >
                    <Square className="h-3 w-3 fill-current" />
                  </Button>
                </TooltipTrigger>
                <TooltipContent side="bottom" className="rounded-xl border bg-popover px-3 py-1 text-[11px] font-medium text-popover-foreground shadow-md">
                  {t('agentUi.stopCollaboration')}
                </TooltipContent>
              </Tooltip>
            )}
            <Tooltip>
              <TooltipTrigger asChild>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  className="h-6 w-6 rounded-md text-muted-foreground hover:bg-accent hover:text-foreground disabled:opacity-40"
                  onClick={onClose}
                  disabled={isRunning}
                  aria-label={t('agentUi.backToChat')}
                  data-testid="collaboration-close"
                >
                  <X className="h-3.5 w-3.5" />
                </Button>
              </TooltipTrigger>
              <TooltipContent side="bottom" className="rounded-xl border bg-popover px-3 py-1 text-[11px] font-medium text-popover-foreground shadow-md">
                {t('agentUi.backToChat')}
              </TooltipContent>
            </Tooltip>
          </div>
        </header>

        {/* WeChat-style transcript */}
        <ScrollArea ref={scrollAreaRef} className="min-h-0 flex-1" data-testid="collaboration-transcript">
          <div className="px-3 py-3">
            {windowState.isWindowed && windowState.topSpacerPx > 0 && (
              <div
                aria-hidden="true"
                data-testid="collaboration-window-top-spacer"
                style={{ height: windowState.topSpacerPx }}
              />
            )}
            <div className="space-y-3">
              {visibleItems.map((item) => {
                let row: React.ReactNode
                if (item.kind === 'task') {
                  row = <TaskTranscriptRow text={item.text} />
                } else if (item.kind === 'system') {
                  row = <SystemTranscriptRow tone={item.tone} text={systemText(item)} />
                } else if (item.kind === 'delegation') {
                  row = (
                    <DelegationTranscriptRow
                      from={item.from}
                      to={item.to}
                      text={item.text}
                      delegationTag={t('agentUi.delegationTag')}
                      providersById={providersById}
                    />
                  )
                } else if (item.kind === 'typing') {
                  row = (
                    <TypingTranscriptRow
                      agent={item.agent}
                      clusterHead={item.clusterHead}
                      providers={providers}
                      providersById={providersById}
                    />
                  )
                } else {
                  row = (
                    <SpeechTranscriptRow
                      agent={item.agent}
                      text={item.text}
                      streaming={item.streaming}
                      clusterHead={item.clusterHead}
                      providers={providers}
                      providersById={providersById}
                    />
                  )
                }
                return (
                  <div
                    key={item.key}
                    data-transcript-row-key={item.key}
                    ref={(node) => bindRowRef(item.key, node)}
                  >
                    {row}
                  </div>
                )
              })}
            </div>
            {windowState.isWindowed && windowState.bottomSpacerPx > 0 && (
              <div
                aria-hidden="true"
                data-testid="collaboration-window-bottom-spacer"
                style={{ height: windowState.bottomSpacerPx }}
              />
            )}
            {visibleProposals.map((proposal) => (
              <DocumentProposalCard key={proposal.operationId} proposal={proposal} />
            ))}
          </div>
        </ScrollArea>
      </section>
    </TooltipProvider>
  )
}
