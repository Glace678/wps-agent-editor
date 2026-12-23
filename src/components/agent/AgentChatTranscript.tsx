import { useLayoutEffect, useRef } from 'react'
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
  agentName: string
  agentRole?: string
  agentColor: string
  isRunning: boolean
  onSelectPrompt: (id: string) => void
}

export function AgentChatTranscript({ agentId, agentName, agentRole, agentColor, isRunning, onSelectPrompt }: TranscriptProps) {
  const { t } = useTranslation()
  const messages = useAgentStore((state) => agentId ? state.messages[agentId] ?? emptyMessages : emptyMessages)
  const areaRef = useRef<HTMLDivElement>(null)
  const viewportRef = useRef<HTMLElement | null>(null)
  const followRef = useRef(true)
  const scrollFrame = useRef<number | null>(null)

  useLayoutEffect(() => {
    const viewport = areaRef.current?.querySelector<HTMLElement>('[data-radix-scroll-area-viewport]')
    if (!viewport) return
    viewportRef.current = viewport
    followRef.current = true
    const onScroll = () => {
      followRef.current = viewport.scrollHeight - viewport.clientHeight - viewport.scrollTop <= bottomMarginPx
    }
    viewport.addEventListener('scroll', onScroll, { passive: true })
    return () => {
      viewport.removeEventListener('scroll', onScroll)
      if (scrollFrame.current !== null) cancelAnimationFrame(scrollFrame.current)
      scrollFrame.current = null
      viewportRef.current = null
    }
  }, [agentId])

  useLayoutEffect(() => {
    if (!followRef.current || scrollFrame.current !== null) return
    scrollFrame.current = requestAnimationFrame(() => {
      scrollFrame.current = null
      const viewport = viewportRef.current
      if (viewport && followRef.current) viewport.scrollTop = viewport.scrollHeight
    })
  }, [agentId, messages, isRunning])

  return (
    <ScrollArea ref={areaRef} data-testid="agent-transcript" className="min-h-0 flex-1 px-3 py-2">
      <div className="space-y-4 py-2">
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
}
