import { lazy, memo, Suspense, useLayoutEffect, useRef } from 'react'
import { ScrollArea } from '@/components/ui/scroll-area'
import { WaitingText } from '@/components/ui/animated-ellipsis'
import { useTranslation } from '@/lib/i18n/runtime'
import { useAgentStore } from '@/stores/agent.store'
import type { ChatMessage } from '@/types/agent'
import { AgentWelcomeCard } from './AgentWelcomeCard'

const LazyAgentMessageList = lazy(() =>
  import('./AgentMessageList').then((mod) => ({ default: mod.AgentMessageList })),
)

const emptyMessages: ChatMessage[] = []
const bottomMarginPx = 32

interface TranscriptProps {
  agentId: string | null
  conversationId?: string
  agentName: string
  agentRole?: string
  agentColor: string
  isRunning: boolean
  onSelectPrompt: (id: string) => void
}

export const AgentChatTranscript = memo(function AgentChatTranscript({ agentId, conversationId, agentName, agentRole, agentColor, isRunning, onSelectPrompt }: TranscriptProps) {
  const { t } = useTranslation()
  const messages = useAgentStore((state) => agentId ? state.messages[agentId] ?? emptyMessages : emptyMessages)
  const hasVisibleProposals = useAgentStore((state) =>
    state.documentProposals.some((proposal) => {
      if (proposal.runId && state.collaborationRunIds[proposal.runId]) {
        return false
      }
      return !agentId || !proposal.agentId || proposal.agentId === agentId
    }),
  )
  const areaRef = useRef<HTMLDivElement>(null)
  const contentRef = useRef<HTMLDivElement>(null)

  useLayoutEffect(() => {
    const viewport = areaRef.current?.querySelector<HTMLElement>('[data-radix-scroll-area-viewport]')
    const content = contentRef.current
    if (!viewport || !content) return

    const getScrollEnd = () => Math.max(0, viewport.scrollHeight - viewport.clientHeight)
    const getResizingHost = () => viewport.closest<HTMLElement>('[data-panel-resizing="true"]')

    let previousEnd = getScrollEnd()
    let isAutoScrollPinned = true
    let pendingResizeSync = false
    viewport.scrollTop = previousEnd
    let lastScrollTop = viewport.scrollTop

    let observedResizingHost: HTMLElement | null = null
    let mutationObserver: MutationObserver | null = null

    const stopObservingResizingHost = () => {
      mutationObserver?.disconnect()
      mutationObserver = null
      observedResizingHost = null
    }

    const reconcileScroll = () => {
      const end = getScrollEnd()
      previousEnd = end
      if (isAutoScrollPinned) {
        viewport.scrollTop = end
      }
      lastScrollTop = viewport.scrollTop
    }

    const observeResizingHost = (host: HTMLElement) => {
      if (observedResizingHost === host && mutationObserver) return
      stopObservingResizingHost()
      observedResizingHost = host
      mutationObserver = new MutationObserver(() => {
        if (host.getAttribute('data-panel-resizing') === 'true') return
        stopObservingResizingHost()
        if (!pendingResizeSync) return
        pendingResizeSync = false
        reconcileScroll()
      })
      mutationObserver.observe(host, {
        attributes: true,
        attributeFilter: ['data-panel-resizing'],
      })
    }

    const onWheel = (event: WheelEvent) => {
      if (event.deltaY < 0) {
        isAutoScrollPinned = false
        return
      }
      if (event.deltaY > 0 && !getResizingHost()) {
        if (getScrollEnd() - viewport.scrollTop <= bottomMarginPx) {
          isAutoScrollPinned = true
        }
      }
    }

    const onUserInteractionStart = () => {
      lastScrollTop = viewport.scrollTop
    }

    const onScroll = () => {
      const currentScrollTop = viewport.scrollTop
      if (getResizingHost()) {
        lastScrollTop = currentScrollTop
        return
      }

      const end = getScrollEnd()
      const isShrinkClamp = end < previousEnd && end - currentScrollTop <= 1

      if (currentScrollTop < lastScrollTop) {
        if (!isShrinkClamp) {
          isAutoScrollPinned = false
        }
      } else if (currentScrollTop > lastScrollTop) {
        if (end - currentScrollTop <= bottomMarginPx) {
          isAutoScrollPinned = true
        }
      }

      lastScrollTop = currentScrollTop
    }

    viewport.addEventListener('wheel', onWheel, { passive: true })
    viewport.addEventListener('touchstart', onUserInteractionStart, { passive: true })
    viewport.addEventListener('pointerdown', onUserInteractionStart, { passive: true })
    viewport.addEventListener('scroll', onScroll, { passive: true })

    const resizeObserver = new ResizeObserver(() => {
      const resizingHost = getResizingHost()
      if (resizingHost) {
        pendingResizeSync = true
        observeResizingHost(resizingHost)
        return
      }

      const end = getScrollEnd()
      if (end === previousEnd) return

      // Compare against the previous layout: the next token can arrive before a scroll event.
      const wasAtEnd = isAutoScrollPinned && previousEnd - viewport.scrollTop <= bottomMarginPx
      previousEnd = end
      if (wasAtEnd) {
        viewport.scrollTop = end
        lastScrollTop = viewport.scrollTop
      }
    })
    resizeObserver.observe(content)
    resizeObserver.observe(viewport)

    return () => {
      resizeObserver.disconnect()
      stopObservingResizingHost()
      viewport.removeEventListener('wheel', onWheel)
      viewport.removeEventListener('touchstart', onUserInteractionStart)
      viewport.removeEventListener('pointerdown', onUserInteractionStart)
      viewport.removeEventListener('scroll', onScroll)
    }
  }, [agentId, conversationId])

  return (
    <ScrollArea ref={areaRef} data-testid="agent-transcript" className="min-h-0 flex-1 px-3 py-2 [&_[data-radix-scroll-area-viewport]>div]:!block [&_[data-radix-scroll-area-viewport]>div]:!min-w-0">
      <div ref={contentRef} className="w-full min-w-0 space-y-4 py-2">
        {/* Empty State Welcome Card with Starter Prompts */}
        {messages.length === 0 && (
          <AgentWelcomeCard
            agentName={agentName}
            agentColor={agentColor}
            agentRole={agentRole}
            disabled={isRunning}
            onSelectPrompt={onSelectPrompt}
          />
        )}

        {/* Chat Message List */}
        {(messages.length > 0 || hasVisibleProposals) && (
          <Suspense fallback={null}>
            <LazyAgentMessageList
              agentId={agentId}
              messages={messages}
              agentName={agentName}
              agentColor={agentColor}
            />
          </Suspense>
        )}

        {/* Live Thinking Status */}
        {isRunning && (
          <div className="flex items-center gap-2 rounded-xl border border-border/50 bg-card/60 px-3 py-2 text-xs text-muted-foreground shadow-xs">
            <span className="relative flex h-2.5 w-2.5">
              <span className="absolute inline-flex h-full w-full animate-ping motion-reduce:animate-none pause-when-window-hidden rounded-full bg-primary opacity-75" />
              <span className="relative inline-flex h-2.5 w-2.5 rounded-full bg-primary" />
            </span>
            <span className="font-medium text-foreground">
              <WaitingText text={t('agentUi.thinking', { agent: agentName || t('agents.agent') })} />
            </span>
          </div>
        )}

      </div>
    </ScrollArea>
  )
})
