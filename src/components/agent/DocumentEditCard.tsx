import { memo } from 'react'
import {
  AlertTriangle,
  Check,
  CheckCircle2,
  Clock,
  Crosshair,
  FileDiff,
  ShieldCheck,
  X,
  XCircle,
  Zap,
} from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { cn } from '@/lib/utils'
import { useTranslation } from '@/lib/i18n/runtime'
import { useAgentStore } from '@/stores/agent.store'
import type { DocumentEditCardStatus } from '@/types/agent'
import type { DocumentEditPreview, DocumentLocateTarget } from '@/types/document'

function fileBaseName(path: string | null | undefined): string {
  if (!path) return ''
  const parts = path.split(/[\\/]/)
  return parts[parts.length - 1] || path
}

export interface DocumentEditCardProps {
  action: string
  status: DocumentEditCardStatus
  agentName?: string
  preview?: DocumentEditPreview
  error?: string
  rejectedByUser?: boolean
  autoApplied?: boolean
  canAct?: boolean
  onApprove?: () => void
  onReject?: () => void
  onLocate?: (target?: DocumentLocateTarget) => void
}

export const DocumentEditCard = memo(function DocumentEditCard({
  action,
  status,
  agentName,
  preview,
  error,
  rejectedByUser,
  autoApplied,
  canAct = true,
  onApprove,
  onReject,
  onLocate,
}: DocumentEditCardProps) {
  const { t } = useTranslation()

  const docName = fileBaseName(preview?.documentPath)
  const diffs = preview?.diffs ?? []
  const primaryLocate = preview?.locate ?? diffs[0]?.locate
  const isPending = status === 'pending'

  const statusMeta: Record<DocumentEditCardStatus, { label: string; className: string }> = {
    pending: {
      label: t('agentUi.editStatusPending'),
      className: 'border-amber-500/40 bg-amber-500/10 text-amber-700 dark:text-amber-300',
    },
    applied: {
      label: autoApplied ? t('agentUi.editStatusAutoApplied') : t('agentUi.editStatusApplied'),
      className: 'border-emerald-500/35 bg-emerald-500/10 text-emerald-700 dark:text-emerald-400',
    },
    rejected: {
      label: rejectedByUser ? t('agentUi.editStatusRejectedByUser') : t('agentUi.editStatusRejected'),
      className: 'border-rose-500/35 bg-rose-500/10 text-rose-700 dark:text-rose-400',
    },
    cancelled: {
      label: t('agentUi.editStatusCancelled'),
      className: 'border-border bg-muted text-muted-foreground',
    },
    stale: {
      label: t('agentUi.editStatusStale'),
      className: 'border-amber-500/40 bg-amber-500/10 text-amber-700 dark:text-amber-300',
    },
    error: {
      label: t('agentUi.editStatusFailed'),
      className: 'border-destructive/40 bg-destructive/10 text-destructive',
    },
  }

  const badge = statusMeta[status]

  return (
    <div
      className={cn(
        'w-full rounded-xl border bg-card/95 p-2.5 text-xs shadow-xs transition-colors',
        isPending ? 'border-amber-500/50 ring-1 ring-amber-500/15' : 'border-border/80',
      )}
      data-testid="document-edit-card"
      data-edit-status={status}
    >
      {/* Header row: action + status badge */}
      <div className="flex flex-wrap items-center justify-between gap-1.5">
        <div className="flex min-w-0 items-center gap-1.5">
          <FileDiff className="h-3.5 w-3.5 shrink-0 text-primary" />
          <span className="truncate font-semibold text-foreground">{action}</span>
          {agentName && (
            <span className="truncate text-[10px] text-muted-foreground">· {agentName}</span>
          )}
        </div>
        <span
          className={cn(
            'inline-flex shrink-0 items-center gap-1 rounded-full border px-2 py-0.5 text-[10px] font-medium',
            badge.className,
          )}
          data-testid="document-edit-status"
        >
          {status === 'pending' && <Clock className="h-2.5 w-2.5" />}
          {status === 'applied' && <CheckCircle2 className="h-2.5 w-2.5" />}
          {status === 'rejected' && <XCircle className="h-2.5 w-2.5" />}
          {(status === 'stale' || status === 'error') && <AlertTriangle className="h-2.5 w-2.5" />}
          <span>{badge.label}</span>
        </span>
      </div>

      {/* Document & target location */}
      {(docName || preview?.location) && (
        <div className="mt-1.5 flex flex-wrap items-center gap-1.5 text-[11px] text-muted-foreground">
          {docName && (
            <span className="max-w-[14rem] truncate rounded bg-muted/70 px-1.5 py-0.5 font-mono text-[10px] text-foreground/90">
              {docName}
            </span>
          )}
          {preview?.location && (
            <span className="truncate text-[10px] text-muted-foreground">
              {t('agentUi.editTargetLocation', { location: preview.location })}
            </span>
          )}
        </div>
      )}

      {/* Structured before / after diffs */}
      {diffs.length > 0 && (
        <div className="mt-2 max-h-48 space-y-1.5 overflow-y-auto pr-0.5">
          {diffs.map((diff, index) => (
            <div
              key={`${diff.action}-${diff.location}-${index}`}
              className="rounded-lg border border-border/60 bg-background/70 p-1.5 text-[11px]"
            >
              <div className="mb-1 flex items-center justify-between gap-1 text-[10px] text-muted-foreground">
                <span className="truncate font-medium">{diff.location}</span>
                {diffs.length > 1 && diff.locate && onLocate && (
                  <button
                    type="button"
                    className="inline-flex shrink-0 items-center gap-0.5 rounded px-1 py-0.5 text-[10px] text-primary hover:bg-accent"
                    onClick={() => onLocate(diff.locate)}
                  >
                    <Crosshair className="h-2.5 w-2.5" />
                    <span>{t('agentUi.editLocate')}</span>
                  </button>
                )}
              </div>
              {diff.before !== '' && (
                <div className="rounded bg-rose-500/10 px-1.5 py-1 font-mono text-[10px] leading-relaxed text-rose-700 dark:text-rose-300">
                  <span className="mr-1 select-none font-bold">-</span>
                  <span className="whitespace-pre-wrap break-all">{diff.before}</span>
                </div>
              )}
              {diff.after !== '' && (
                <div className={cn(
                  'rounded bg-emerald-500/10 px-1.5 py-1 font-mono text-[10px] leading-relaxed text-emerald-700 dark:text-emerald-300',
                  diff.before !== '' && 'mt-1',
                )}>
                  <span className="mr-1 select-none font-bold">+</span>
                  <span className="whitespace-pre-wrap break-all">{diff.after}</span>
                </div>
              )}
            </div>
          ))}
        </div>
      )}

      {/* Error / stale notice */}
      {error && status !== 'applied' && (
        <p className="mt-1.5 break-words rounded-md bg-muted/60 px-2 py-1 text-[10px] text-muted-foreground">
          {error}
        </p>
      )}

      {/* Interactive action bar */}
      <div className="mt-2 flex flex-wrap items-center justify-end gap-1.5">
        {onLocate && (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="h-6 gap-1 rounded-md px-2 text-[11px] text-muted-foreground hover:text-foreground"
            onClick={() => onLocate(primaryLocate)}
            disabled={!primaryLocate}
            data-testid="document-edit-locate"
          >
            <Crosshair className="h-3 w-3" />
            <span>{t('agentUi.editLocate')}</span>
          </Button>
        )}
        {isPending && canAct && onReject && (
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="h-6 gap-1 rounded-md border-rose-500/35 px-2 text-[11px] text-rose-600 hover:bg-rose-500/10 hover:text-rose-700 dark:text-rose-400"
            onClick={onReject}
            data-testid="document-edit-reject"
          >
            <X className="h-3 w-3" />
            <span>{t('agentUi.editReject')}</span>
          </Button>
        )}
        {isPending && canAct && onApprove && (
          <Button
            type="button"
            variant="default"
            size="sm"
            className="h-6 gap-1 rounded-md px-2.5 text-[11px]"
            onClick={onApprove}
            data-testid="document-edit-approve"
          >
            <Check className="h-3 w-3" />
            <span>{t('agentUi.editApprove')}</span>
          </Button>
        )}
      </div>
    </div>
  )
})

export const EditPolicyToggle = memo(function EditPolicyToggle() {
  const { t } = useTranslation()
  const editPolicy = useAgentStore((state) => state.editPolicy)
  const setEditPolicy = useAgentStore((state) => state.setEditPolicy)
  const isConfirm = editPolicy === 'confirm'

  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button
          type="button"
          variant="outline"
          size="sm"
          className={cn(
            'h-6 gap-1 rounded-md px-1.5 text-[10px] font-medium transition-colors',
            isConfirm
              ? 'border-amber-500/40 bg-amber-500/10 text-amber-700 hover:bg-amber-500/20 dark:text-amber-300'
              : 'border-emerald-500/40 bg-emerald-500/10 text-emerald-700 hover:bg-emerald-500/20 dark:text-emerald-400',
          )}
          onClick={() => setEditPolicy(isConfirm ? 'auto-apply' : 'confirm')}
          aria-label={isConfirm ? t('agentUi.editPolicyConfirmTooltip') : t('agentUi.editPolicyAutoTooltip')}
          data-testid="agent-edit-policy-toggle"
          data-edit-policy={editPolicy}
        >
          {isConfirm ? <ShieldCheck className="h-3 w-3 shrink-0" /> : <Zap className="h-3 w-3 shrink-0" />}
          <span className="truncate">
            {isConfirm ? t('agentUi.editPolicyConfirm') : t('agentUi.editPolicyAuto')}
          </span>
        </Button>
      </TooltipTrigger>
      <TooltipContent side="bottom" className="max-w-xs rounded-xl border bg-popover px-3 py-1.5 text-[11px] font-medium text-popover-foreground shadow-md">
        {isConfirm ? t('agentUi.editPolicyConfirmTooltip') : t('agentUi.editPolicyAutoTooltip')}
      </TooltipContent>
    </Tooltip>
  )
})
