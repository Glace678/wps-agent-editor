import { memo, useCallback, useLayoutEffect, useMemo, useRef } from 'react'
import { ScrollArea } from '@/components/ui/scroll-area'
import { WaitingText } from '@/components/ui/animated-ellipsis'
import { useTranslation } from '@/lib/i18n/runtime'
import { documentBridge } from '@/lightweight-office/agent/document-bridge'
import { editApprovalGate } from '@/lightweight-office/agent/edit-approval-gate'
import { useAgentStore } from '@/stores/agent.store'
import type { ChatMessage } from '@/types/agent'
import type { DocumentLocateTarget } from '@/types/document'
import { AgentMessageList } from './AgentMessageList'
import { AgentWelcomeCard } from './AgentWelcomeCard'
import { DocumentEditCard } from './DocumentEditCard'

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
  const allEditCards = useAgentStore((state) => state.documentEditCards)
  const editCards = useMemo(() => {
    if (!agentId) return []
    return allEditCards.filter((card) => !card.agentId || card.agentId === agentId)
  }, [agentId, allEditCards])
  const areaRef = useRef<HTMLDivElement>(null)
  const contentRef = useRef<HTMLDivElement>(null)

  const handleLocate = useCallback((target?: DocumentLocateTarget) => {
    if (!target) return
    documentBridge.locate(target)
  }, [])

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
    <ScrollArea ref={areaRef} data-testid="agent-transcript" className="min-h-0 flex-1 px-3 py-2">
      <div ref={contentRef} className="space-y-4 py-2">
        {/* Empty State Welcome Card with Starter Prompts */}
        {messages.length === 0 && editCards.length === 0 && (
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
          hasStructuredEditCards={editCards.length > 0}
        />

        {/* Interactive Document Edit Confirmation & Diff Cards */}
        {editCards.length > 0 && (
          <div className="space-y-2" data-testid="agent-document-edit-cards">
            {editCards.map((card) => (
              <DocumentEditCard
                key={card.operationId || card.requestId}
                action={card.action}
                status={card.status}
                agentName={agentName}
                preview={card.preview}
                error={card.error}
                rejectedByUser={card.rejectedByUser}
                autoApplied={card.autoApplied}
                canAct={editApprovalGate.hasPending(card.requestId)}
                onApprove={() => editApprovalGate.approve(card.requestId)}
                onReject={() => editApprovalGate.reject(card.requestId)}
                onLocate={handleLocate}
              />
            ))}
          </div>
        )}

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
