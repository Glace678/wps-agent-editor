import { desktopApi } from '@/platform'
import { lazy, memo, Suspense, useCallback, useRef, useEffect, useState, type DragEvent, type ReactNode, type RefObject } from 'react'
import {
  AlertCircle,
  ArrowUp,
  Bot,
  Clock,
  Database,
  Loader2,
  Plus,
  Square,
  X,
} from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { cn } from '@/lib/utils'
import { isImeComposing } from '@/lib/ime'
import { useTranslation } from '@/lib/i18n/runtime'
import type { AgentAttachment, AgentReasoningSelection } from '@/types/agent'
import type { CodexImportResult, ConversationSummary } from '@/types/generated'
import { useAgentStore } from '@/stores/agent.store'
import { FileIcon } from '@/components/file-manager/FileIcon'
import {
  createAgentAttachment,
  hasAgentAttachmentDragData,
  readAgentAttachmentDragData,
} from '@/lib/agent-attachments'
import { selectAgentAttachmentPaths } from '@/lib/agent-attachment-picker'
import {
  parseSessionCacheSummary,
  SESSION_CACHE_TONE_CLASS,
  SESSION_CACHE_UNMEASURED_KEY,
  summarizeSessionCacheKey,
} from '@/lib/agent-session-cache'
import { AgentModelPicker } from './AgentModelPicker'
import { AgentReasoningPicker } from './AgentReasoningPicker'
import { AgentChatTranscript } from './AgentChatTranscript'
import { STARTER_PROMPTS } from './starter-prompts'

const AgentChatHistory = lazy(() =>
  import('./AgentChatHistory').then((mod) => ({ default: mod.AgentChatHistory })),
)

const SessionCachePill = memo(function SessionCachePill({
  agentId,
  providerId,
  model,
}: {
  agentId: string
  providerId?: string
  model?: string
}) {
  const { t } = useTranslation()
  // Return a primitive key so stream deltas with no cacheUsage update never re-render this pill.
  const summaryKey = useAgentStore((state) =>
    summarizeSessionCacheKey(state.messages[agentId], { providerId, model }),
  )
  if (!summaryKey) return null

  if (summaryKey === SESSION_CACHE_UNMEASURED_KEY) {
    const tooltip = t('agentUi.sessionCacheUnsupportedTooltip')
    return (
      <span
        className={cn(
          'inline-flex h-5 items-center gap-1 rounded-full border px-1.5 text-[10px] font-medium tabular-nums',
          SESSION_CACHE_TONE_CLASS.neutral,
        )}
        title={tooltip}
        aria-label={tooltip}
        data-testid="agent-session-cache-rate"
        data-cache-state="unmeasured"
      >
        <Database className="h-2.5 w-2.5 shrink-0" />
        <span>{t('agentUi.cacheUnsupportedBadge')}</span>
      </span>
    )
  }

  const metrics = parseSessionCacheSummary(summaryKey)
  if (!metrics) return null

  const { read, total, requests, rateText, tooltipRateText, isWarmedOnly, tone } = metrics
  const tooltip = t('agentUi.sessionCacheTooltip', {
    rate: tooltipRateText,
    read,
    total,
    requests,
  })
  const toneClass = SESSION_CACHE_TONE_CLASS[tone]

  return (
    <span
      className={cn(
        'inline-flex h-5 items-center gap-1 rounded-full border px-1.5 text-[10px] font-medium tabular-nums',
        toneClass,
      )}
      title={tooltip}
      aria-label={tooltip}
      data-testid="agent-session-cache-rate"
      data-cache-state="measured"
      data-cache-tone={tone}
    >
      <Database className="h-2.5 w-2.5 shrink-0" />
      <span>{isWarmedOnly ? t('agentUi.cacheWarmedBadge') : t('agentUi.cacheBadge', { rate: rateText })}</span>
    </span>
  )
})

const STARTER_PROMPTS_LOOKUP = new Map(STARTER_PROMPTS.map((item) => [item.id, item]))

const EMPTY_AGENT_ATTACHMENTS: AgentAttachment[] = []

interface AgentComposerInputProps {
  agentId: string
  disabled: boolean
  textareaRef: RefObject<HTMLTextAreaElement>
  onSubmit: () => void
}

const AgentComposerInput = memo(function AgentComposerInput({
  agentId,
  disabled,
  textareaRef,
  onSubmit,
}: AgentComposerInputProps) {
  const { t } = useTranslation()
  const input = useAgentStore((state) => state.drafts[agentId] ?? '')
  const setDraft = useAgentStore((state) => state.setDraft)

  useEffect(() => {
    const syncHeight = () => {
      const textarea = textareaRef.current
      if (!textarea) return
      textarea.style.height = '0px'
      textarea.style.height = `${Math.max(40, Math.min(textarea.scrollHeight, 160))}px`
    }

    if (typeof requestAnimationFrame !== 'function') {
      syncHeight()
      return
    }

    const frameId = requestAnimationFrame(syncHeight)
    return () => {
      if (typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(frameId)
      }
    }
  }, [agentId, input, textareaRef])

  return (
    <textarea
      ref={textareaRef}
      rows={2}
      placeholder={t('agentUi.sendMessage')}
      aria-label={t('agentUi.sendMessage')}
      value={input}
      onChange={(event) => setDraft(agentId, event.target.value)}
      onKeyDown={(event) => {
        if (isImeComposing(event)) return
        if (event.key === 'Enter' && !event.shiftKey) {
          event.preventDefault()
          onSubmit()
        }
      }}
      disabled={disabled}
      className="w-full resize-none bg-transparent px-3 py-2 text-xs leading-relaxed outline-none placeholder:text-muted-foreground"
      data-testid="agent-message-input"
    />
  )
})

interface AgentComposerSendButtonProps {
  agentId: string
  hasAttachments: boolean
  isRunning: boolean
  isStopping?: boolean
  onStop: () => void
  onSend: () => void
}

const AgentComposerSendButton = memo(function AgentComposerSendButton({
  agentId,
  hasAttachments,
  isRunning,
  isStopping = false,
  onStop,
  onSend,
}: AgentComposerSendButtonProps) {
  const { t } = useTranslation()
  const hasDraftText = useAgentStore((state) => Boolean((state.drafts[agentId] ?? '').trim()))
  const isDisabled = isRunning ? isStopping : (!hasDraftText && !hasAttachments)

  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button
          size="icon"
          variant={isRunning ? 'destructive' : 'default'}
          className={cn(
            'h-7 w-7 shrink-0 rounded-xl transition-transform active:scale-95 shadow-xs',
            isDisabled ? 'opacity-40' : 'opacity-100',
          )}
          onClick={isRunning ? onStop : onSend}
          disabled={isDisabled}
          aria-label={isRunning ? t('codeEditor.stopDebug') : t('agentUi.send')}
          data-testid={isRunning ? 'agent-stop' : 'agent-send'}
        >
          {isRunning ? (
            <Square className="h-3 w-3 fill-current" />
          ) : (
            <ArrowUp className="h-3.5 w-3.5 stroke-[2.5]" />
          )}
        </Button>
      </TooltipTrigger>
      <TooltipContent side="top" className="whitespace-nowrap rounded-xl border bg-popover px-3 py-1 text-center text-[11px] font-medium text-popover-foreground shadow-md">
        {isRunning ? t('codeEditor.stopDebug') : t('agentUi.send')}
      </TooltipContent>
    </Tooltip>
  )
})

interface AgentChatProps {
  agentId: string | null
  agentName: string
  providerId: string
  model: string
  reasoning: AgentReasoningSelection | undefined
  conversations: ConversationSummary[]
  activeConversationId?: string
  isImportingCodex: boolean
  codexImportResult: CodexImportResult | null
  isRunning: boolean
  isStopping?: boolean
  onStop: () => void
  onSend: (content: string, attachments: AgentAttachment[]) => void | boolean | Promise<void | boolean>
  onSelectModel: (providerId: string, model: string) => Promise<void>
  onSelectReasoning: (selection: AgentReasoningSelection) => Promise<void>
  onConfigureProviders: () => void
  onEditAgent: () => void
  onClearHistory: () => Promise<void> | void
  onNewConversation: () => void
  onImportCodex: () => Promise<void> | void
  onLoadConversation: (conversationId: string) => Promise<void> | void
  onOpenHistory?: () => void
  beforeComposer?: ReactNode
}

export function AgentChat({
  agentId,
  agentName,
  providerId,
  model,
  reasoning,
  conversations,
  activeConversationId,
  isImportingCodex,
  codexImportResult,
  isRunning,
  isStopping = false,
  onStop,
  onSend,
  onSelectModel,
  onSelectReasoning,
  onConfigureProviders,
  onEditAgent,
  onClearHistory,
  onNewConversation,
  onImportCodex,
  onLoadConversation,
  onOpenHistory,
  beforeComposer,
}: AgentChatProps) {
  const { language, t } = useTranslation()
  const agents = useAgentStore((state) => state.agents)
  const currentAgent = agents.find((a) => a.id === agentId)

  const attachments = useAgentStore(
    (state) => agentId ? state.attachmentDrafts[agentId] ?? EMPTY_AGENT_ATTACHMENTS : EMPTY_AGENT_ATTACHMENTS,
  )
  const setDraft = useAgentStore((state) => state.setDraft)
  const addDraftAttachments = useAgentStore((state) => state.addDraftAttachments)
  const removeDraftAttachment = useAgentStore((state) => state.removeDraftAttachment)

  const textareaRef = useRef<HTMLTextAreaElement>(null)
  const dragDepthRef = useRef(0)
  const [isDropActive, setIsDropActive] = useState(false)
  const [isPickingFiles, setIsPickingFiles] = useState(false)
  const [attachmentError, setAttachmentError] = useState<string | null>(null)
  const [showHistory, setShowHistory] = useState(false)


  // A stream delta changes the transcript, not the composer or history list.
  const historyCount = useAgentStore((state) =>
    showHistory && agentId ? state.messages[agentId]?.length ?? 0 : 0,
  )

  const handleSend = useCallback(() => {
    if (!agentId) {
      return
    }
    const store = useAgentStore.getState()
    if (isRunning || store.isRunning) {
      return
    }
    const currentInput = store.drafts[agentId] ?? ''
    const currentAttachments = store.attachmentDrafts[agentId] ?? EMPTY_AGENT_ATTACHMENTS
    const trimmed = currentInput.trim()
    if (!trimmed && currentAttachments.length === 0) {
      return
    }
    const accepted = onSend(trimmed, currentAttachments)
    if (accepted === false) {
      return
    }
    store.setDraft(agentId, '')
    store.clearDraftAttachments(agentId)
  }, [agentId, isRunning, onSend])

  const handleStarterPrompt = useCallback((id: string) => {
    if (!agentId || isRunning) return
    const item = STARTER_PROMPTS_LOOKUP.get(id)
    if (!item) return
    const text = (item.defaultText as Record<string, string>)[language] ?? item.defaultText.en
    setDraft(agentId, text)
    textareaRef.current?.focus()
  }, [agentId, isRunning, language, setDraft])

  const handlePickFiles = async () => {
    if (!agentId || isPickingFiles) return
    setIsPickingFiles(true)
    setAttachmentError(null)
    try {
      const selections = await selectAgentAttachmentPaths(desktopApi.files)
      addDraftAttachments(
        agentId,
        selections.map((selection) => createAgentAttachment(
          selection.path,
          'picker',
          selection.grantId,
        )),
      )
    } catch (error) {
      console.error('[AgentChat] Failed to open attachment picker:', error)
      setAttachmentError(t('agentUi.attachmentPickerFailed'))
    } finally {
      setIsPickingFiles(false)
    }
  }

  const handleDragEnter = (event: DragEvent<HTMLDivElement>) => {
    if (!hasAgentAttachmentDragData(event.dataTransfer)) return
    event.preventDefault()
    dragDepthRef.current += 1
    setIsDropActive(true)
  }

  const handleDragLeave = (event: DragEvent<HTMLDivElement>) => {
    if (!hasAgentAttachmentDragData(event.dataTransfer)) return
    event.preventDefault()
    dragDepthRef.current = Math.max(0, dragDepthRef.current - 1)
    if (dragDepthRef.current === 0) setIsDropActive(false)
  }

  const handleDrop = (event: DragEvent<HTMLDivElement>) => {
    if (!agentId || !hasAgentAttachmentDragData(event.dataTransfer)) return
    event.preventDefault()
    dragDepthRef.current = 0
    setIsDropActive(false)
    setAttachmentError(null)
    addDraftAttachments(agentId, readAgentAttachmentDragData(event.dataTransfer))
  }

  if (!agentId) {
    return (
      <div className="flex flex-1 flex-col items-center justify-center p-6 text-center text-xs text-muted-foreground">
        <div className="mb-3 flex h-12 w-12 items-center justify-center rounded-2xl border border-border/60 bg-muted/40 text-muted-foreground shadow-xs">
          <Bot className="h-6 w-6" />
        </div>
        <p className="font-medium text-foreground">{t('agentUi.selectAgent')}</p>
        {beforeComposer}
      </div>
    )
  }

  return (
    <div className="relative flex min-h-0 flex-1 flex-col overflow-hidden bg-background">
      {/* History Panel Overlay */}
      {showHistory && (
        <Suspense fallback={<div className="absolute inset-0 z-30 bg-background/80" />}>
          <AgentChatHistory
            conversations={conversations}
            activeConversationId={activeConversationId}
            currentMessageCount={historyCount}
            isImportingCodex={isImportingCodex}
            importResult={codexImportResult}
            isRunning={isRunning}
            onClose={() => setShowHistory(false)}
            onClear={onClearHistory}
            onNew={onNewConversation}
            onImportCodex={onImportCodex}
            onSelect={onLoadConversation}
          />
        </Suspense>
      )}

        {/* Main Chat Conversation Area */}
        <AgentChatTranscript agentId={agentId} conversationId={activeConversationId} agentName={agentName}
          agentColor={currentAgent?.color || '#3b82f6'} agentRole={currentAgent?.role}
          isRunning={isRunning} onSelectPrompt={handleStarterPrompt} />

        {/* Space for collaboration & task status */}
        {beforeComposer}

        {/* Composer / Input Area */}
        <div
          className={cn(
            'relative shrink-0 border-t border-border/40 bg-sidebar/40 p-2.5 transition-colors',
            isDropActive && 'bg-primary/5',
          )}
          data-testid="agent-composer"
          data-drop-active={isDropActive ? 'true' : 'false'}
          onDragEnter={handleDragEnter}
          onDragLeave={handleDragLeave}
          onDragOver={(event) => {
            if (!hasAgentAttachmentDragData(event.dataTransfer)) return
            event.preventDefault()
            event.dataTransfer.dropEffect = 'copy'
          }}
          onDrop={handleDrop}
        >
          <div
            className={cn(
              'rounded-2xl border border-border/80 bg-card transition-all shadow-xs focus-within:border-primary/60 focus-within:ring-2 focus-within:ring-primary/20',
              isDropActive && 'border-primary ring-2 ring-primary/40',
            )}
          >
            {/* Draft Attachments List */}
            {attachments.length > 0 && (
              <div
                className="flex max-h-24 flex-wrap gap-1.5 overflow-y-auto px-2.5 pt-2.5"
                data-testid="agent-attachment-list"
              >
                {attachments.map((attachment) => (
                  <span
                    key={attachment.path}
                    className="flex min-w-0 max-w-full items-center gap-1.5 rounded-lg border border-border/60 bg-muted/60 py-0.5 pl-2 pr-1 text-xs"
                    title={attachment.path}
                    data-agent-attachment-chip={attachment.path}
                  >
                    <FileIcon filePath={attachment.path} className="h-3.5 w-3.5 shrink-0" />
                    <span className="max-w-36 truncate text-[11px]">{attachment.name}</span>
                    <button
                      type="button"
                      className="flex h-4 w-4 shrink-0 items-center justify-center rounded text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                      aria-label={t('agentUi.removeAttachment', { name: attachment.name })}
                      title={t('agentUi.removeAttachment', { name: attachment.name })}
                      onClick={() => agentId && removeDraftAttachment(agentId, attachment.path)}
                    >
                      <X className="h-3 w-3" />
                    </button>
                  </span>
                ))}
              </div>
            )}

            {/* Input Textarea */}
            <AgentComposerInput
              agentId={agentId}
              disabled={isRunning}
              textareaRef={textareaRef}
              onSubmit={handleSend}
            />

            {/* Composer Bottom Toolbar - Row 1: Model + Reasoning */}
            <div className="flex min-w-0 items-center gap-1 border-t border-border/40 px-2 py-1">
              <AgentModelPicker
                providerId={providerId}
                model={model}
                disabled={isRunning}
                onSelect={onSelectModel}
                onConfigureProviders={onConfigureProviders}
                onEditAgent={onEditAgent}
              />

              <AgentReasoningPicker
                providerId={providerId}
                model={model}
                value={reasoning}
                disabled={isRunning}
                onSelect={onSelectReasoning}
              />
            </div>

            {/* Composer Bottom Toolbar - Row 2: Attach + History + Send */}
            <div className="flex min-w-0 items-center justify-between gap-1 border-t border-border/30 px-2 py-1">
              <div className="flex items-center gap-0.5">
                <Tooltip>
                  <TooltipTrigger asChild>
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon"
                      className="h-6 w-6 shrink-0 rounded-md text-muted-foreground hover:bg-accent hover:text-foreground"
                      onClick={() => void handlePickFiles()}
                      disabled={isPickingFiles}
                      aria-label={t('agentUi.addAttachment')}
                      data-testid="agent-add-attachment"
                    >
                      {isPickingFiles ? (
                        <Loader2 className="h-3.5 w-3.5 animate-spin" />
                      ) : (
                        <Plus className="h-3.5 w-3.5" />
                      )}
                    </Button>
                  </TooltipTrigger>
                  <TooltipContent side="top" className="whitespace-nowrap rounded-xl border bg-popover px-3 py-1 text-center text-[11px] font-medium text-popover-foreground shadow-md">
                    {t('agentUi.addAttachment')}
                  </TooltipContent>
                </Tooltip>

                <Tooltip>
                  <TooltipTrigger asChild>
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon"
                      className={cn(
                        'h-6 w-6 shrink-0 rounded-md text-muted-foreground hover:bg-accent hover:text-foreground',
                        showHistory && 'bg-accent text-foreground',
                      )}
                      onClick={() => {
                        setShowHistory((prev) => {
                          const next = !prev
                          if (next) onOpenHistory?.()
                          return next
                        })
                      }}
                      aria-label={t('agentUi.chatHistory')}
                      data-testid="agent-history-toggle"
                    >
                      <Clock className="h-3.5 w-3.5" />
                    </Button>
                  </TooltipTrigger>
                  <TooltipContent side="top" className="whitespace-nowrap rounded-xl border bg-popover px-3 py-1 text-center text-[11px] font-medium text-popover-foreground shadow-md">
                    {t('agentUi.chatHistory')}
                  </TooltipContent>
                </Tooltip>
              </div>

              {/* Action Button (Send / Stop) + Conversation Cache Pill */}
              <div className="flex shrink-0 items-center gap-1.5">
                <SessionCachePill
                  agentId={agentId}
                  providerId={currentAgent?.providerId}
                  model={currentAgent?.model}
                />
                <AgentComposerSendButton
                  agentId={agentId}
                  hasAttachments={attachments.length > 0}
                  isRunning={isRunning}
                  isStopping={isStopping}
                  onStop={onStop}
                  onSend={handleSend}
                />
              </div>
            </div>
          </div>

          {attachmentError && (
            <p className="mt-1.5 flex items-center gap-1 text-[11px] text-destructive" role="alert">
              <AlertCircle className="h-3 w-3 shrink-0" />
              <span className="truncate">{attachmentError}</span>
            </p>
          )}
        </div>
      </div>
  )
}
