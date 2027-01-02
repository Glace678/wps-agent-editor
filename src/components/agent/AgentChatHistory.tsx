import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  Archive,
  Check,
  Clock,
  Download,
  Loader2,
  MessageSquare,
  Plus,
  Search,
  Trash2,
  X,
} from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { ScrollArea } from '@/components/ui/scroll-area'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { cn } from '@/lib/utils'
import { useTranslation } from '@/lib/i18n/runtime'
import { WaitingText } from '@/components/ui/animated-ellipsis'
import { LiveFeedback } from '@/components/ui/live-feedback'
import type { CodexImportResult, ConversationSummary } from '@/types/generated'
import { useModalDialog } from '@/lib/use-modal-dialog'

interface AgentChatHistoryProps {
  conversations: ConversationSummary[]
  activeConversationId?: string
  currentMessageCount: number
  isImportingCodex: boolean
  importResult: CodexImportResult | null
  isRunning?: boolean
  onClose: () => void
  onClear: () => Promise<void> | void
  onNew: () => void
  onImportCodex: () => Promise<void> | void
  onSelect: (conversationId: string) => Promise<void> | void
}

const OLD_CONVERSATION_MS = 300 * 24 * 60 * 60 * 1000
const MAX_DATE_MS = 8.64e15

interface DateFormatterPair {
  recent: Intl.DateTimeFormat
  withYear: Intl.DateTimeFormat
}

const dateFormattersByLocale = new Map<string, DateFormatterPair>()

export function getChatHistoryDateFormatters(locale: string): DateFormatterPair {
  let pair = dateFormattersByLocale.get(locale)
  if (!pair) {
    pair = {
      recent: new Intl.DateTimeFormat(locale, { month: 'short', day: 'numeric' }),
      withYear: new Intl.DateTimeFormat(locale, { month: 'short', day: 'numeric', year: 'numeric' }),
    }
    dateFormattersByLocale.set(locale, pair)
  }
  return pair
}

export function formatConversationDate(
  updatedAt: number,
  thresholdMs: number,
  formatters: DateFormatterPair,
): string {
  if (!Number.isFinite(updatedAt) || Math.abs(updatedAt) > MAX_DATE_MS) {
    return 'Invalid Date'
  }
  return (updatedAt < thresholdMs ? formatters.withYear : formatters.recent).format(updatedAt)
}

interface PreparedConversation {
  id: string
  title: string
  isCodex: boolean
  archived: boolean
  sourceLabel: string
  messageCountLabel: string
  formattedDate: string
  subtitle: string
  searchText: string
}

interface AgentChatHistoryRowProps {
  id: string
  title: string
  isCodex: boolean
  archived: boolean
  isActive: boolean
  isLoading: boolean
  isDisabled: boolean
  sourceLabel: string
  messageCountLabel: string
  formattedDate: string
  subtitle: string
  onSelect: (conversationId: string) => void
}

function renderHistoryRowIcon(isLoading: boolean, archived: boolean) {
  if (isLoading) {
    return <Loader2 className="h-3.5 w-3.5 animate-spin" />
  }
  if (archived) {
    return <Archive className="h-3.5 w-3.5" />
  }
  return <MessageSquare className="h-3.5 w-3.5" />
}

const AgentChatHistoryRow = memo(function AgentChatHistoryRow({
  id,
  title,
  isCodex,
  archived,
  isActive,
  isLoading,
  isDisabled,
  sourceLabel,
  messageCountLabel,
  formattedDate,
  subtitle,
  onSelect,
}: AgentChatHistoryRowProps) {
  return (
    <button
      type="button"
      className={cn(
        'group flex w-full items-start gap-2 rounded-lg border border-transparent px-2 py-2 text-left transition-colors hover:border-border/60 hover:bg-muted/50 disabled:cursor-not-allowed disabled:opacity-50',
        isActive && 'border-primary/20 bg-primary/5',
      )}
      onClick={() => onSelect(id)}
      disabled={isDisabled}
      data-testid="agent-history-conversation"
    >
      <span className={cn(
        'mt-0.5 flex h-6 w-6 shrink-0 items-center justify-center rounded-md',
        isCodex
          ? 'bg-foreground/5 text-foreground'
          : 'bg-primary/10 text-primary',
      )}>
        {renderHistoryRowIcon(isLoading, archived)}
      </span>
      <span className="min-w-0 flex-1">
        <span className="flex items-center gap-1.5">
          <span className="truncate text-[11px] font-medium text-foreground">
            {title}
          </span>
          {isActive && <Check className="h-3 w-3 shrink-0 text-primary" />}
        </span>
        <span className="mt-0.5 flex min-w-0 items-center gap-1.5 text-[10px] text-muted-foreground">
          <span className="shrink-0">{sourceLabel}</span>
          <span aria-hidden="true">·</span>
          <span className="shrink-0">{messageCountLabel}</span>
          <span aria-hidden="true">·</span>
          <span className="shrink-0">{formattedDate}</span>
        </span>
        {subtitle && (
          <span className="mt-0.5 block truncate text-[10px] text-muted-foreground/70">
            {subtitle}
          </span>
        )}
      </span>
    </button>
  )
})

export function AgentChatHistory({
  conversations,
  activeConversationId,
  currentMessageCount,
  isImportingCodex,
  importResult,
  isRunning = false,
  onClose,
  onClear,
  onNew,
  onImportCodex,
  onSelect,
}: AgentChatHistoryProps) {
  const { language, t } = useTranslation()
  const [confirmClear, setConfirmClear] = useState(false)
  const [isDeleting, setIsDeleting] = useState(false)
  const [query, setQuery] = useState('')
  const [loadingId, setLoadingId] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  // #7: confirm-clear timer must be tracked and cleaned on unmount.
  const confirmClearTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const isDeletingRef = useRef(false)
  const loadingIdRef = useRef<string | null>(null)
  const isRunningRef = useRef(isRunning)
  isRunningRef.current = isRunning
  const activeConversationIdRef = useRef(activeConversationId)
  activeConversationIdRef.current = activeConversationId
  const onSelectRef = useRef(onSelect)
  onSelectRef.current = onSelect
  const onCloseRef = useRef(onClose)
  onCloseRef.current = onClose
  const tRef = useRef(t)
  tRef.current = t

  useEffect(() => () => {
    if (confirmClearTimerRef.current) clearTimeout(confirmClearTimerRef.current)
  }, [])

  useEffect(() => {
    if (!isRunning) return
    if (confirmClearTimerRef.current) {
      clearTimeout(confirmClearTimerRef.current)
      confirmClearTimerRef.current = null
    }
    setConfirmClear(false)
  }, [isRunning])

  // #10: modal semantics — initial focus, Esc to close, Tab cycling.
  const dialogRef = useModalDialog<HTMLDivElement>({ onClose })

  const preparedConversations = useMemo<PreparedConversation[]>(() => {
    const formatters = getChatHistoryDateFormatters(language)
    const thresholdMs = Date.now() - OLD_CONVERSATION_MS
    const appConversationLabel = t('agentUi.appConversation')
    return conversations.map((conversation) => {
      const isCodex = conversation.source === 'codex'
      const subtitle = conversation.projectPath && conversation.originalModel
        ? `${conversation.projectPath} · ${conversation.originalModel}`
        : (conversation.projectPath || conversation.originalModel || '')
      return {
        id: conversation.id,
        title: conversation.title,
        isCodex,
        archived: conversation.archived,
        sourceLabel: isCodex ? 'Codex' : appConversationLabel,
        messageCountLabel: t('agentUi.messageCount', { count: conversation.messageCount }),
        formattedDate: formatConversationDate(conversation.updatedAt, thresholdMs, formatters),
        subtitle,
        searchText: [
          conversation.title,
          conversation.projectPath ?? '',
          conversation.originalModel ?? '',
          conversation.originalProvider ?? '',
        ].join('\0').toLocaleLowerCase(language),
      }
    })
  }, [conversations, language, t])

  const filtered = useMemo(() => {
    const normalized = query.trim().toLocaleLowerCase(language)
    if (!normalized) return preparedConversations
    return preparedConversations.filter((item) => item.searchText.includes(normalized))
  }, [preparedConversations, query, language])

  const isMutatingDisabled = isRunning || isDeleting
  const isRowDisabled = Boolean(loadingId) || isMutatingDisabled

  const handleClear = async () => {
    if (isRunning || isDeletingRef.current) return
    if (!confirmClear) {
      setConfirmClear(true)
      if (confirmClearTimerRef.current) clearTimeout(confirmClearTimerRef.current)
      confirmClearTimerRef.current = setTimeout(() => {
        confirmClearTimerRef.current = null
        setConfirmClear(false)
      }, 3000)
      return
    }
    if (confirmClearTimerRef.current) {
      clearTimeout(confirmClearTimerRef.current)
      confirmClearTimerRef.current = null
    }
    isDeletingRef.current = true
    setIsDeleting(true)
    setError(null)
    try {
      await onClear()
      setConfirmClear(false)
    } catch (cause) {
      console.error('[AgentChatHistory] Failed to delete conversation:', cause)
      setError(t('agentUi.conversationDeleteFailed'))
    } finally {
      isDeletingRef.current = false
      setIsDeleting(false)
    }
  }

  const handleSelect = useCallback((conversationId: string) => {
    if (
      isRunningRef.current
      || isDeletingRef.current
      || loadingIdRef.current
      || conversationId === activeConversationIdRef.current
    ) return
    loadingIdRef.current = conversationId
    setLoadingId(conversationId)
    setError(null)
    void (async () => {
      try {
        await onSelectRef.current(conversationId)
        onCloseRef.current()
      } catch (cause) {
        console.error('[AgentChatHistory] Failed to load conversation:', cause)
        setError(tRef.current('agentUi.conversationLoadFailed'))
      } finally {
        loadingIdRef.current = null
        setLoadingId(null)
      }
    })()
  }, [])

  const handleImport = async () => {
    setError(null)
    try {
      await onImportCodex()
    } catch (cause) {
      console.error('[AgentChatHistory] Failed to import Codex conversations:', cause)
      setError(t('agentUi.codexImportFailed'))
    }
  }

  return (
    <div
      ref={dialogRef}
      role="dialog"
      aria-modal="true"
      aria-label={t('agentUi.conversationLibrary')}
      tabIndex={-1}
      className="absolute inset-0 z-40 flex flex-col bg-background/95 backdrop-blur-sm outline-none"
    >
      <div className="flex h-9 shrink-0 items-center justify-between border-b border-border/50 px-2.5">
        <div className="flex min-w-0 items-center gap-1.5">
          <Clock className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
          <span className="truncate text-xs font-semibold text-foreground">
            {t('agentUi.conversationLibrary')}
          </span>
          <span className="shrink-0 rounded-full bg-muted px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground">
            {conversations.length}
          </span>
        </div>
        <div className="flex shrink-0 items-center gap-0.5">
          <Tooltip>
            <TooltipTrigger asChild>
              <Button
                type="button"
                variant="ghost"
                size="icon"
                className="h-6 w-6 rounded-md text-muted-foreground hover:text-foreground"
                onClick={() => void handleImport()}
                disabled={isImportingCodex}
                aria-label={t('agentUi.importCodex')}
                data-testid="agent-history-import-codex"
              >
                {isImportingCodex
                  ? <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  : <Download className="h-3.5 w-3.5" />}
              </Button>
            </TooltipTrigger>
            <TooltipContent side="bottom" className="whitespace-nowrap rounded-xl border bg-popover px-3 py-1 text-center text-[11px] font-medium text-popover-foreground shadow-md">
              {t('agentUi.importCodex')}
            </TooltipContent>
          </Tooltip>
          <Tooltip>
            <TooltipTrigger asChild>
              <Button
                type="button"
                variant="ghost"
                size="icon"
                className="h-6 w-6 rounded-md text-muted-foreground hover:text-foreground"
                onClick={() => {
                  if (isRunning || isDeletingRef.current) return
                  onNew()
                  onClose()
                }}
                disabled={isMutatingDisabled}
                aria-label={t('agentUi.newConversation')}
                data-testid="agent-history-new"
              >
                <Plus className="h-3.5 w-3.5" />
              </Button>
            </TooltipTrigger>
            <TooltipContent side="bottom" className="whitespace-nowrap rounded-xl border bg-popover px-3 py-1 text-center text-[11px] font-medium text-popover-foreground shadow-md">
              {t('agentUi.newConversation')}
            </TooltipContent>
          </Tooltip>
          {currentMessageCount > 0 && activeConversationId && (
            <Tooltip>
              <TooltipTrigger asChild>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  className={cn(
                    'h-6 w-6 rounded-md text-muted-foreground hover:text-foreground',
                    confirmClear && 'bg-destructive/10 text-destructive hover:bg-destructive/20 hover:text-destructive',
                  )}
                  onClick={() => void handleClear()}
                  disabled={isMutatingDisabled}
                  aria-busy={isDeleting}
                  aria-label={t('agentUi.clearHistory')}
                  data-testid="agent-history-clear"
                >
                  {isDeleting
                    ? <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    : <Trash2 className="h-3.5 w-3.5" />}
                </Button>
              </TooltipTrigger>
              <TooltipContent side="bottom" className="whitespace-nowrap rounded-xl border bg-popover px-3 py-1 text-center text-[11px] font-medium text-popover-foreground shadow-md">
                {confirmClear ? t('agentUi.clearHistoryConfirm') : t('agentUi.clearHistory')}
              </TooltipContent>
            </Tooltip>
          )}
          <Button
            type="button"
            variant="ghost"
            size="icon"
            className="h-6 w-6 rounded-md text-muted-foreground hover:bg-accent hover:text-foreground"
            onClick={onClose}
            aria-label={t('providerSettings.close')}
            data-testid="agent-history-close"
          >
            <X className="h-3.5 w-3.5" />
          </Button>
        </div>
      </div>

      <div className="shrink-0 space-y-1.5 border-b border-border/40 p-2">
        <div className="relative">
          <Search className="pointer-events-none absolute left-2 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" />
          <Input
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder={t('agentUi.searchConversations')}
            aria-label={t('agentUi.searchConversations')}
            className="h-7 rounded-md pl-7 text-[11px]"
            data-testid="agent-history-search"
          />
        </div>
        {isImportingCodex && (
          <div className="flex items-center gap-1.5 rounded-md bg-primary/5 px-2 py-1.5 text-[10px] text-muted-foreground">
            <Loader2 className="h-3 w-3 animate-spin text-primary" />
            <WaitingText text={t('agentUi.importingCodex')} />
          </div>
        )}
        {!isImportingCodex && importResult && (
          <div className="rounded-md bg-muted/60 px-2 py-1.5 text-[10px] text-muted-foreground">
            {t('agentUi.codexImportSummary', {
              count: importResult.discovered - importResult.failed,
              failed: importResult.failed,
            })}
          </div>
        )}
        {error && (
          <LiveFeedback as="p" variant="error" className="text-[10px] text-destructive">
            {error}
          </LiveFeedback>
        )}
      </div>

      <ScrollArea className="min-h-0 flex-1">
        {filtered.length === 0 ? (
          <div className="flex h-36 flex-col items-center justify-center gap-2 px-4 text-center">
            <MessageSquare className="h-6 w-6 text-muted-foreground/40" />
            <p className="text-xs text-muted-foreground">
              {query ? t('agentUi.noConversationResults') : t('agentUi.noHistory')}
            </p>
          </div>
        ) : (
          <div className="space-y-1 p-1.5">
            {filtered.map((conversation) => (
              <AgentChatHistoryRow
                key={conversation.id}
                id={conversation.id}
                title={conversation.title}
                isCodex={conversation.isCodex}
                archived={conversation.archived}
                isActive={conversation.id === activeConversationId}
                isLoading={conversation.id === loadingId}
                isDisabled={isRowDisabled}
                sourceLabel={conversation.sourceLabel}
                messageCountLabel={conversation.messageCountLabel}
                formattedDate={conversation.formattedDate}
                subtitle={conversation.subtitle}
                onSelect={handleSelect}
              />
            ))}
          </div>
        )}
      </ScrollArea>
    </div>
  )
}
