import { AlertCircle, CheckCircle2, Loader2, Square } from 'lucide-react'
import { useTranslation } from '@/lib/i18n/runtime'
import { resolveTaskStatusTone, type TaskStatusTone } from '@/lib/agent-turn-settlement'
import { WaitingText } from '@/components/ui/animated-ellipsis'

export interface TaskStatusProps {
  status: string
  isRunning: boolean
  tone?: TaskStatusTone
  retryable?: boolean
}

export function TaskStatus({ status, isRunning, tone = 'idle', retryable = false }: TaskStatusProps) {
  const { t } = useTranslation()

  if (!status && !isRunning) return null

  const effectiveTone = resolveTaskStatusTone(isRunning, tone)
  const displayStatus = status || t('taskStatus.processing')
  const showRetryable = effectiveTone === 'error' && retryable

  return (
    <div
      className="border-t border-border/40 bg-muted/20 px-3 py-1.5 transition-colors"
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
        <span className="truncate font-medium" title={displayStatus}>
          {effectiveTone === 'running' ? (
            <WaitingText text={displayStatus} />
          ) : (
            displayStatus
          )}
        </span>
        {showRetryable && (
          <span
            className="shrink-0 rounded bg-destructive/10 px-1.5 py-0.5 text-[10px] font-medium text-destructive"
            data-testid="task-status-retryable"
          >
            {t('taskStatus.retryable')}
          </span>
        )}
      </div>
    </div>
  )
}
