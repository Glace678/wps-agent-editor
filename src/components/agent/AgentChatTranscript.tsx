import { memo, useLayoutEffect, useRef } from 'react'
import { ScrollArea } from '@/components/ui/scroll-area'
import { WaitingText } from '@/components/ui/animated-ellipsis'
import { useTranslation } from '@/lib/i18n/runtime'
import { useAgentStore } from '@/stores/agent.store'
import type { ChatMessage } from '@/types/agent'
import { AgentMessageList } from './AgentMessageList'
import { AgentWelcomeCard } from './AgentWelcomeCard'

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
  const areaRef = useRef<HTMLDivElement>(null)
  const contentRef = useRef<HTMLDivElement>(null)

  useLayoutEffect(() => {
    const viewport = areaRef.current?.querySelector<HTMLElement>('[data-radix-scroll-area-viewport]')
    const content = contentRef.current
    if (!viewport || !content) return

    let previousEnd = viewport.scrollHeight - viewport.clientHeight
    viewport.scrollTop = previousEnd
    const observer = new ResizeObserver(() => {
      const end = viewport.scrollHeight - viewport.clientHeight
      if (end === previousEnd) return

      // Compare against the previous layout: the next token can arrive before a scroll event.
      const wasAtEnd = previousEnd - viewport.scrollTop <= bottomMarginPx
      previousEnd = end
      if (wasAtEnd) viewport.scrollTop = end
    })
    observer.observe(content)
    observer.observe(viewport)
    return () => observer.disconnect()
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
        <AgentMessageList
          agentId={agentId}
          messages={messages}
          agentName={agentName}
          agentColor={agentColor}
        />

        {/* Live Thinking Status */}
        {isRunning && (
          <div className="flex items-center gap-2 rounded-xl border border-border/50 bg-card/60 px-3 py-2 text-xs text-muted-foreground shadow-xs">
            <span className="relative flex h-2.5 w-2.5">
              <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-primary opacity-75" />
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
