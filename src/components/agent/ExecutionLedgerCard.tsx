import { memo, useState } from 'react'
import {
  AlertTriangle,
  Ban,
  CheckCircle2,
  Clock,
  FileText,
  RotateCcw,
  XCircle,
} from 'lucide-react'
import { Button } from '@/components/ui/button'
import { cn } from '@/lib/utils'
import { useTranslation } from '@/lib/i18n/runtime'
import { desktopApi } from '@/platform'
import { errorMessage } from '@/platform/app-error'
import { rollbackLedgerFile } from '@/lightweight-office/agent/useAgentBridge'
import { useAgentStore } from '@/stores/agent.store'
import type { ExecutionLedger, FileExecutionEntry, FileExecutionStatus } from '@/types/document'

function basenameOf(filePath: string): string {
  const parts = filePath.split(/[/\\]/)
  return parts[parts.length - 1] || filePath
}

function entryStatusStyle(status: FileExecutionStatus): {
  tone: string
  Icon: typeof Clock
} {
  switch (status) {
    case 'planned':
      return {
        tone: 'border-amber-500/40 bg-amber-500/10 text-amber-700 dark:text-amber-300',
        Icon: Clock,
      }
    case 'applied':
      return {
        tone: 'border-emerald-500/35 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300',
        Icon: CheckCircle2,
      }
    case 'failed':
      return {
        tone: 'border-destructive/40 bg-destructive/10 text-destructive',
        Icon: XCircle,
      }
    case 'skipped':
      return {
        tone: 'border-muted-foreground/30 bg-muted text-muted-foreground',
        Icon: Ban,
      }
    case 'rolled_back':
      return {
        tone: 'border-sky-500/35 bg-sky-500/10 text-sky-700 dark:text-sky-300',
        Icon: RotateCcw,
      }
  }
}

export const ExecutionLedgerCard = memo(function ExecutionLedgerCard({
  ledger,
}: {
  ledger: ExecutionLedger
}) {
  const { t } = useTranslation()
  const liveLedger = useAgentStore((state) => state.executionLedgers[ledger.runId]) ?? ledger
  const markLedgerEntryRolledBack = useAgentStore((state) => state.markLedgerEntryRolledBack)
  const [rollingBackKey, setRollingBackKey] = useState<string | null>(null)
  const [rollbackErrors, setRollbackErrors] = useState<Record<string, string>>({})

  const statusLabel = (status: FileExecutionStatus): string => {
    switch (status) {
      case 'planned':
        return t('agentUi.ledgerStatusPlanned')
      case 'applied':
        return t('agentUi.ledgerStatusApplied')
      case 'failed':
        return t('agentUi.ledgerStatusFailed')
      case 'skipped':
        return t('agentUi.ledgerStatusSkipped')
      case 'rolled_back':
        return t('agentUi.ledgerStatusRolledBack')
    }
  }

  const handleRollback = async (entry: FileExecutionEntry) => {
    if (!entry.rollbackToken || rollingBackKey !== null) {
      return
    }
    setRollingBackKey(entry.pathKey)
    setRollbackErrors((prev) => {
      if (!(entry.pathKey in prev)) {
        return prev
      }
      const next = { ...prev }
      delete next[entry.pathKey]
      return next
    })
    try {
      const workingLedger: ExecutionLedger = {
        runId: liveLedger.runId,
        partialSuccess: liveLedger.partialSuccess,
        entries: liveLedger.entries.map((item) => ({ ...item })),
      }
      const outcome = await rollbackLedgerFile(workingLedger, entry.path, {
        restoreInactiveFile: async (filePath, versionId) => {
          const response = await desktopApi.agents.rollbackLedgerFile({
            path: filePath,
            rollbackToken: versionId,
          })
          return {
            success: response.success && response.restored,
            error: response.historyWarning,
          }
        },
      })
      if (outcome.success) {
        markLedgerEntryRolledBack(liveLedger.runId, entry.pathKey)
      } else {
        setRollbackErrors((prev) => ({
          ...prev,
          [entry.pathKey]: outcome.error ?? 'ROLLBACK_FAILED',
        }))
      }
    } catch (error: unknown) {
      setRollbackErrors((prev) => ({
        ...prev,
        [entry.pathKey]: errorMessage(error),
      }))
    } finally {
      setRollingBackKey(null)
    }
  }

  return (
    <div
      className={cn(
        'w-full max-w-full min-w-0 overflow-hidden rounded-xl border bg-card text-card-foreground shadow-xs',
        liveLedger.partialSuccess ? 'border-amber-500/45' : 'border-border/80',
      )}
      data-testid="execution-ledger-card"
      data-ledger-run-id={liveLedger.runId}
      data-partial-success={String(liveLedger.partialSuccess)}
    >
      <div className="flex items-center gap-1.5 border-b border-border/50 px-2.5 py-2">
        <span className="min-w-0 flex-1 truncate text-[11px] font-semibold text-foreground">
          {t('agentUi.ledgerTitle')}
        </span>
        {liveLedger.partialSuccess && (
          <span
            className="inline-flex shrink-0 items-center gap-1 rounded-full border border-amber-500/40 bg-amber-500/10 px-1.5 py-0.5 text-[10px] font-medium text-amber-700 dark:text-amber-300"
            data-testid="ledger-partial-success-badge"
          >
            <AlertTriangle className="h-2.5 w-2.5 shrink-0" />
            <span>{t('agentUi.ledgerPartialSuccess')}</span>
          </span>
        )}
      </div>

      <div className="divide-y divide-border/40">
        {liveLedger.entries.map((entry, idx) => {
          const { tone, Icon } = entryStatusStyle(entry.status)
          const isRollingBack = rollingBackKey === entry.pathKey
          const canRollback = entry.role === 'write_target'
            && entry.status === 'applied'
            && Boolean(entry.rollbackToken)
          const showManualUndoHint = entry.role === 'write_target'
            && entry.status === 'applied'
            && !entry.rollbackToken
          const rollbackError = rollbackErrors[entry.pathKey]

          return (
            <div
              key={`${entry.pathKey}:${idx}`}
              className="space-y-1 px-2.5 py-2 text-[11px]"
              data-testid="ledger-entry-row"
              data-entry-status={entry.status}
              data-entry-role={entry.role}
            >
              <div className="flex items-center gap-1.5">
                <FileText className="h-3 w-3 shrink-0 text-muted-foreground" />
                <span className="min-w-0 flex-1 truncate font-medium text-foreground" title={entry.path}>
                  {basenameOf(entry.path)}
                </span>
                <span className="shrink-0 rounded bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground">
                  {entry.role === 'read_only_source'
                    ? t('agentUi.ledgerRoleReadOnly')
                    : t('agentUi.ledgerRoleWrite')}
                </span>
                <span
                  className={cn(
                    'inline-flex shrink-0 items-center gap-1 rounded-full border px-1.5 py-0.5 text-[10px] font-medium',
                    tone,
                  )}
                >
                  <Icon className="h-2.5 w-2.5 shrink-0" />
                  <span>{statusLabel(entry.status)}</span>
                </span>
              </div>

              {(entry.errorCode || entry.errorMessage) && (
                <div className="break-words rounded bg-destructive/10 px-2 py-1 text-[10px] text-destructive">
                  {entry.errorCode ? `[${entry.errorCode}] ` : ''}
                  {entry.errorMessage ?? ''}
                </div>
              )}

              {entry.postCommitWarnings && entry.postCommitWarnings.length > 0 && (
                <div className="space-y-0.5 rounded bg-amber-500/10 px-2 py-1 text-[10px] text-amber-700 dark:text-amber-300">
                  {entry.postCommitWarnings.map((warning, warningIdx) => (
                    <div key={warningIdx} className="break-words">{warning}</div>
                  ))}
                </div>
              )}

              {rollbackError && (
                <div className="break-words rounded bg-destructive/10 px-2 py-1 text-[10px] text-destructive">
                  {rollbackError}
                </div>
              )}

              {canRollback && (
                <div className="flex justify-end pt-0.5">
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    className="h-6 gap-1 px-2 text-[10px]"
                    disabled={rollingBackKey !== null}
                    onClick={() => void handleRollback(entry)}
                    data-testid="ledger-rollback-button"
                  >
                    <RotateCcw className="h-2.5 w-2.5" />
                    <span>
                      {isRollingBack
                        ? t('agentUi.ledgerRollingBack')
                        : t('agentUi.ledgerRollbackFile')}
                    </span>
                  </Button>
                </div>
              )}

              {showManualUndoHint && (
                <div className="text-[10px] text-muted-foreground">
                  {t('agentUi.ledgerManualUndoHint')}
                </div>
              )}
            </div>
          )
        })}
      </div>
    </div>
  )
})
