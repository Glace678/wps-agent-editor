import { memo, type CSSProperties } from 'react'
import { AlertCircle, Bot, Brain, Database, Square, Wrench } from 'lucide-react'
import { cn } from '@/lib/utils'
import { useTranslation, type TranslationApi } from '@/lib/i18n/runtime'
import { FileIcon } from '@/components/file-manager/FileIcon'
import { shouldShowDocumentOperationBadge } from '@/lib/agent-turn-settlement'
import { useAgentStore } from '@/stores/agent.store'
import type { ChatMessage } from '@/types/agent'
import { AgentMarkdown } from './AgentMarkdown'
import { DocumentProposalCard } from './DocumentProposalCard'

type ListProps = { agentId?: string | null; messages: ChatMessage[]; agentName: string; agentColor: string }
type BubbleProps = { agentName: string; agentColor: string; msg: ChatMessage; t: TranslationApi['t'] }

export const AgentMessageList = memo(function AgentMessageList({ agentId, messages, agentName, agentColor }: ListProps) {
  const { t } = useTranslation()
  const documentProposals = useAgentStore((state) => state.documentProposals)
  const collaborationRunIds = useAgentStore((state) => state.collaborationRunIds)
  const visibleProposals = documentProposals.filter((proposal) => {
    if (proposal.runId && collaborationRunIds[proposal.runId]) return false
    return !agentId || !proposal.agentId || proposal.agentId === agentId
  })
  return (
    <>
      {messages.map((msg, index) => (
        <MessageBubble
          key={`${msg.role}:${msg.id ?? `idx:${index}`}`}
          msg={msg}
          agentName={agentName}
          agentColor={agentColor}
          t={t}
        />
      ))}
      {visibleProposals.map((proposal) => (
        <DocumentProposalCard key={proposal.operationId} proposal={proposal} />
      ))}
    </>
  )
})

const MESSAGE_BUBBLE_STYLE: CSSProperties = {
  contentVisibility: 'auto',
  containIntrinsicSize: 'auto 88px',
}

// Stream updates replace just their target message. Finished rows retain their object identity.
const MessageBubble = memo(function MessageBubble({ msg, agentName, agentColor, t }: BubbleProps) {
  const isUser = msg.role === 'user'
  const attachments = msg.attachments ?? msg.attachmentPreviews
  const content = msg.content ?? ''
  return (
    <div
      className={cn(
        'group flex flex-col',
        isUser ? 'items-end' : 'items-start',
      )}
      style={MESSAGE_BUBBLE_STYLE}
    >
      <div
        className={cn(
          'relative max-w-[90%] rounded-2xl px-3.5 py-2.5 text-xs leading-relaxed transition-colors shadow-xs',
          isUser
            ? 'rounded-tr-xs bg-primary text-primary-foreground font-normal'
            : 'rounded-tl-xs border border-border/80 bg-card text-card-foreground',
        )}
      >
        {!isUser && (
          <div className="mb-1 flex items-center gap-1.5 text-[10px] font-medium text-muted-foreground">
            <span
              className="flex h-3.5 w-3.5 items-center justify-center rounded-sm"
              style={{
                backgroundColor: `${agentColor}22`,
                color: agentColor,
              }}
            >
              <Bot className="h-2.5 w-2.5" />
            </span>
            <span>{agentName || t('agents.agent')}</span>
          </div>
        )}

        {content && (
          isUser ? (
            <p className="whitespace-pre-wrap break-words">{content}</p>
          ) : (
            <AgentMarkdown
              content={content}
              copyLabel={t('agentUi.copyCode')}
              copiedLabel={t('agentUi.copiedCode')}
            />
          )
        )}

        {/* Attachments within message */}
        {attachments && attachments.length > 0 && (
          <div className={cn('flex flex-wrap gap-1.5', content && 'mt-2')}>
            {attachments.map((attachment) => (
              <span
                key={attachment.path}
                className={cn(
                  'flex min-w-0 max-w-full items-center gap-1.5 rounded-lg px-2 py-0.5 text-[11px]',
                  isUser
                    ? 'bg-primary-foreground/15 text-primary-foreground'
                    : 'border border-border bg-muted/60 text-foreground',
                )}
                title={attachment.path}
              >
                <FileIcon filePath={attachment.path} className="h-3.5 w-3.5" />
                <span className="truncate">{attachment.name}</span>
              </span>
            ))}
          </div>
        )}

        {/* Document operation badge driven by structured toolCalls metadata. */}
        {shouldShowDocumentOperationBadge(msg) && (
          <div className="mt-2 flex items-center gap-1.5 rounded-lg border border-border/60 bg-muted/40 px-2 py-1 text-[11px] text-muted-foreground">
            <Wrench className="h-3 w-3 text-amber-500" />
            <span>{t('agentUi.documentOperationExecuted')}</span>
          </div>
        )}

        {!isUser && msg.incomplete && (
          <div
            className={cn(
              'mt-2 inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[10px] font-medium',
              msg.incomplete === 'error'
                ? 'border-destructive/30 bg-destructive/10 text-destructive'
                : 'border-amber-500/35 bg-amber-500/10 text-amber-700 dark:text-amber-400',
            )}
            data-testid="agent-message-incomplete"
            data-incomplete-reason={msg.incomplete}
          >
            {msg.incomplete === 'error' ? (
              <AlertCircle className="h-2.5 w-2.5 shrink-0" />
            ) : (
              <Square className="h-2.5 w-2.5 shrink-0 fill-current" />
            )}
            <span>
              {msg.incomplete === 'error'
                ? t('agentUi.messageIncompleteError')
                : t('agentUi.messageIncompleteCancelled')}
            </span>
          </div>
        )}

        {/* Token cache hit rate & reasoning token badges */}
        {!isUser && (msg.cacheUsage?.measured || (msg.cacheUsage?.reasoningTokens ?? 0) > 0) && (() => {
          const usage = msg.cacheUsage!
          const reasoningTokens = usage.reasoningTokens ?? 0

          let cacheBadge = null
          if (usage.measured) {
            const { hitRate, cacheReadTokens, cacheWriteTokens, cacheMissTokens } = usage
            const rateText = `${(hitRate * 100).toFixed(1)}%`
            const detailsLabel = t('agentUi.cacheDetails', {
              rate: rateText,
              read: cacheReadTokens,
              write: cacheWriteTokens,
              miss: cacheMissTokens,
            })
            let badgeTone = 'border-border/70 bg-muted/50 text-muted-foreground'
            if (hitRate >= 0.5) {
              badgeTone = 'border-emerald-500/35 bg-emerald-500/10 text-emerald-700 dark:text-emerald-400'
            } else if (hitRate > 0) {
              badgeTone = 'border-amber-500/35 bg-amber-500/10 text-amber-700 dark:text-amber-400'
            } else if (cacheWriteTokens > 0) {
              badgeTone = 'border-sky-500/35 bg-sky-500/10 text-sky-700 dark:text-sky-400'
            }
            const badgeText = hitRate === 0 && cacheWriteTokens > 0
              ? t('agentUi.cacheWarmedBadge')
              : t('agentUi.cacheBadge', { rate: rateText })

            cacheBadge = (
              <div
                className={cn(
                  'inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[10px] font-medium tabular-nums',
                  badgeTone,
                )}
                title={detailsLabel}
                aria-label={detailsLabel}
                data-testid="agent-cache-rate"
              >
                <Database className="h-2.5 w-2.5 shrink-0" />
                <span>{badgeText}</span>
              </div>
            )
          }

          return (
            <div className="mt-2 flex flex-wrap items-center gap-1.5">
              {cacheBadge}
              {reasoningTokens > 0 && (
                <div
                  className="inline-flex items-center gap-1 rounded-full border border-violet-500/30 bg-violet-500/10 px-2 py-0.5 text-[10px] font-medium tabular-nums text-violet-700 dark:text-violet-400"
                  title={t('agentUi.reasoningTokens', { count: reasoningTokens })}
                  aria-label={t('agentUi.reasoningTokens', { count: reasoningTokens })}
                  data-testid="agent-reasoning-tokens"
                >
                  <Brain className="h-2.5 w-2.5 shrink-0" />
                  <span>{reasoningTokens}</span>
                </div>
              )}
            </div>
          )
        })()}
      </div>
    </div>
  )
})
