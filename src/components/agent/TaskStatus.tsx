import { AlertCircle, CheckCircle2, Loader2, RotateCcw, Square, Undo2 } from 'lucide-react'
import { useTranslation } from '@/lib/i18n/runtime'
import { resolveTaskStatusTone, type TaskStatusTone } from '@/lib/agent-turn-settlement'
import { WaitingText } from '@/components/ui/animated-ellipsis'

export interface TaskStatusProps {
  status: string
  isRunning: boolean
  tone?: TaskStatusTone
  retryable?: boolean
  onRetry?: () => void
  onRestoreDraft?: () => void
  disabled?: boolean
}

export function TaskStatus({
  status,
  isRunning,
  tone = 'idle',
  retryable = false,
  onRetry,
  onRestoreDraft,
  disabled = false,
}: TaskStatusProps) {
  const { t } = useTranslation()

  if (!status && !isRunning) return null

  const effectiveTone = resolveTaskStatusTone(isRunning, tone)
  const displayStatus = status || t('taskStatus.processing')
  const showRetryable = effectiveTone === 'error' && retryable
  const actionsDisabled = Boolean(disabled || isRunning)

  return (
    <div
      className="shrink-0 border-t border-border/40 bg-muted/20 px-3 py-1.5 transition-colors"
      data-status-tone={effectiveTone}
    >
      <div
        className={`flex items-center gap-1.5 text-[11px] ${
          effectiveTone === 'error' ? 'text-destructive' : 'text-muted-foreground'
        }`}
      >
        {effectiveTone === 'running' && (
          <Loader2 className="h-3 w-3 animate-spin text-primary shrink-0" />
        )}
        {effectiveTone === 'success' && (
          <CheckCircle2 className="h-3 w-3 text-emerald-500 shrink-0" />
        )}
        {effectiveTone === 'stopped' && (
          <Square className="h-3 w-3 text-muted-foreground shrink-0" />
        )}
        {effectiveTone === 'error' && (
          <AlertCircle className="h-3 w-3 text-destructive shrink-0" />
        )}
        <span className="min-w-0 flex-1 truncate font-medium" title={displayStatus}>
          {effectiveTone === 'running' ? (
            <WaitingText text={displayStatus} />
          ) : (
            displayStatus
          )}
        </span>
        {showRetryable && (
          <div className="flex shrink-0 items-center gap-1">
            {onRetry ? (
              <button
                type="button"
                onClick={onRetry}
                disabled={actionsDisabled}
                aria-label={t('taskStatus.retry')}
                data-testid="task-status-retryable"
                className="inline-flex shrink-0 items-center gap-1 rounded bg-destructive/10 px-1.5 py-0.5 text-[10px] font-medium text-destructive transition-colors hover:bg-destructive/20 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-destructive disabled:pointer-events-none disabled:opacity-50"
              >
                <RotateCcw className="h-2.5 w-2.5 shrink-0" aria-hidden="true" />
                <span>{t('taskStatus.retry')}</span>
              </button>
            ) : (
              <span
                className="shrink-0 rounded bg-destructive/10 px-1.5 py-0.5 text-[10px] font-medium text-destructive"
                data-testid="task-status-retryable"
              >
                {t('taskStatus.retryable')}
              </span>
            )}
            {onRestoreDraft && (
              <button
                type="button"
                onClick={onRestoreDraft}
                disabled={actionsDisabled}
                aria-label={t('taskStatus.restoreDraft')}
                data-testid="task-status-restore-draft"
                className="inline-flex shrink-0 items-center gap-1 rounded border border-border/60 bg-background/80 px-1.5 py-0.5 text-[10px] font-medium text-foreground transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50"
              >
                <Undo2 className="h-2.5 w-2.5 shrink-0" aria-hidden="true" />
                <span>{t('taskStatus.restoreDraft')}</span>
              </button>
            )}
          </div>
        )}
      </div>
    </div>
  )
}
