import { memo, useCallback, useEffect, useRef, useState } from 'react'
import {
  AlertTriangle,
  Ban,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Clock,
  Crosshair,
  FileText,
  ShieldAlert,
  X,
  XCircle,
} from 'lucide-react'
import { Button } from '@/components/ui/button'
import { cn } from '@/lib/utils'
import { useTranslation } from '@/lib/i18n/runtime'
import { documentBridge } from '@/lightweight-office/agent/document-bridge'
import { useAgentStore } from '@/stores/agent.store'
import type { DocumentEditProposal, DocumentProposalStatus } from '@/types/agent'
import type { DocumentLocateOutcome, DocumentLocateTarget } from '@/types/document'

export type ProposalLocateFeedback = 'STALE_VERSION' | 'NOT_FOUND' | 'FAILED'

export function classifyProposalLocateFeedback(
  outcome: DocumentLocateOutcome,
): ProposalLocateFeedback | null {
  if (outcome === true) {
    return null
  }
  if (outcome === 'STALE_VERSION') {
    return 'STALE_VERSION'
  }
  if (outcome === 'NOT_FOUND') {
    return 'NOT_FOUND'
  }
  return 'FAILED'
}

function basenameOf(filePath: string | null | undefined): string {
  if (!filePath) return ''
  const parts = filePath.split(/[/\\]/)
  return parts[parts.length - 1] || filePath
}

function statusBadgeStyle(status: DocumentProposalStatus): {
  tone: string
  Icon: typeof Clock
} {
  switch (status) {
    case 'pending':
    case 'applying':
      return {
        tone: 'border-amber-500/40 bg-amber-500/10 text-amber-700 dark:text-amber-300',
        Icon: Clock,
      }
    case 'applied':
      return {
        tone: 'border-emerald-500/35 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300',
        Icon: CheckCircle2,
      }
    case 'rejected':
      return {
        tone: 'border-rose-500/35 bg-rose-500/10 text-rose-700 dark:text-rose-300',
        Icon: XCircle,
      }
    case 'conflict':
      return {
        tone: 'border-orange-500/40 bg-orange-500/10 text-orange-700 dark:text-orange-300',
        Icon: ShieldAlert,
      }
    case 'stale':
      return {
        tone: 'border-muted-foreground/30 bg-muted text-muted-foreground',
        Icon: AlertTriangle,
      }
    case 'cancelled':
      return {
        tone: 'border-muted-foreground/30 bg-muted text-muted-foreground',
        Icon: Ban,
      }
    case 'failed':
      return {
        tone: 'border-destructive/40 bg-destructive/10 text-destructive',
        Icon: XCircle,
      }
  }
}

export const DocumentProposalCard = memo(function DocumentProposalCard({
  proposal,
}: {
  proposal: DocumentEditProposal
}) {
  const { t } = useTranslation()
  const approveDocumentProposal = useAgentStore((s) => s.approveDocumentProposal)
  const rejectDocumentProposal = useAgentStore((s) => s.rejectDocumentProposal)
  const isPending = proposal.status === 'pending'
  const [expanded, setExpanded] = useState(isPending)
  const [locateFeedback, setLocateFeedback] = useState<ProposalLocateFeedback | null>(null)
  const locateSeqRef = useRef(0)
  const mountedRef = useRef(true)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  useEffect(() => {
    setLocateFeedback(null)
  }, [proposal.operationId, proposal.updatedAt])

  const { preview } = proposal
  const { tone, Icon } = statusBadgeStyle(proposal.status)
  const fileName = basenameOf(preview.filePath)
  const primaryLocation = preview.locationLabel || preview.hunks[0]?.label || ''
  const locateTarget = proposal.target ?? preview.target ?? preview.hunks[0]?.target
  const showDetails = isPending || expanded

  const statusLabel = (() => {
    switch (proposal.status) {
      case 'pending':
      case 'applying':
        return t('agentUi.proposalStatusPending')
      case 'applied':
        return t('agentUi.proposalStatusApplied')
      case 'rejected':
        return t('agentUi.proposalStatusRejected')
      case 'stale':
        return t('agentUi.proposalStatusStale')
      case 'conflict':
        return t('agentUi.proposalStatusConflict')
      case 'cancelled':
        return t('agentUi.proposalStatusCancelled')
      case 'failed':
        return t('agentUi.proposalStatusFailed')
    }
  })()

  const handleLocateTarget = useCallback(async (target: DocumentLocateTarget | undefined) => {
    if (!target) {
      return
    }
    const seq = locateSeqRef.current + 1
    locateSeqRef.current = seq
    let outcome: DocumentLocateOutcome = false
    try {
      outcome = await documentBridge.locate(target)
    } catch (error) {
      console.warn('[DocumentProposalCard] Locate failed:', error)
      outcome = false
    }
    if (!mountedRef.current || locateSeqRef.current !== seq) {
      return
    }
    setLocateFeedback(classifyProposalLocateFeedback(outcome))
  }, [])

  const handleLocate = () => {
    void handleLocateTarget(locateTarget)
  }

  let locateFeedbackLabel: string | null = null
  if (locateFeedback === 'STALE_VERSION') {
    locateFeedbackLabel = `${t('agentUi.proposalLocate')} · ${t('agentUi.proposalStatusStale')}`
  } else if (locateFeedback !== null) {
    locateFeedbackLabel = `${t('agentUi.proposalLocate')} · ${t('agentUi.proposalStatusFailed')}`
  }

  return (
    <div
      className={cn(
        'w-full max-w-full min-w-0 overflow-hidden rounded-xl border bg-card text-card-foreground shadow-xs transition-colors',
        isPending ? 'border-amber-500/45 ring-1 ring-amber-500/15' : 'border-border/80',
      )}
      data-testid="document-proposal-card"
      data-proposal-id={proposal.operationId}
      data-proposal-status={proposal.status}
    >
      {/* Header: action name + status badge + collapse toggle for settled cards */}
      <div className="flex items-center gap-1.5 border-b border-border/50 px-2.5 py-2">
        {!isPending && preview.hunks.length > 0 && (
          <button
            type="button"
            className="flex h-4 w-4 shrink-0 items-center justify-center rounded text-muted-foreground hover:bg-accent hover:text-foreground"
            onClick={() => setExpanded((prev) => !prev)}
            aria-label={expanded ? t('agentUi.proposalHideDiff') : t('agentUi.proposalShowDiff')}
            data-testid="proposal-toggle-diff"
          >
            {expanded ? <ChevronDown className="h-3 w-3" /> : <ChevronRight className="h-3 w-3" />}
          </button>
        )}
        <span className="min-w-0 flex-1 truncate text-[11px] font-semibold text-foreground" title={preview.summary}>
          {preview.summary}
        </span>
        <span
          className={cn(
            'inline-flex shrink-0 items-center gap-1 rounded-full border px-1.5 py-0.5 text-[10px] font-medium',
            tone,
          )}
          data-testid="proposal-status-badge"
        >
          <Icon className="h-2.5 w-2.5 shrink-0" />
          <span>{statusLabel}</span>
        </span>
      </div>

      {/* Target file & location metadata */}
      {(fileName || primaryLocation) && (
        <div className="flex flex-wrap items-center gap-1.5 px-2.5 pt-1.5 text-[10px] text-muted-foreground">
          {fileName && (
            <span className="inline-flex max-w-[14rem] items-center gap-1 truncate" title={preview.filePath ?? undefined}>
              <FileText className="h-2.5 w-2.5 shrink-0" />
              <span className="truncate">{fileName}</span>
            </span>
          )}
          {primaryLocation && (
            <span className="rounded bg-muted px-1.5 py-0.5 font-mono text-[10px] text-foreground/80">
              {primaryLocation}
            </span>
          )}
        </div>
      )}

      {/* Scrollable before/after diff preview */}
      {showDetails && preview.hunks.length > 0 && (
        <div
          className="mx-2.5 mt-2 max-h-48 space-y-1.5 overflow-y-auto rounded-lg border border-border/60 bg-muted/30 p-2 font-mono text-[11px]"
          data-testid="proposal-diff-body"
        >
          {preview.hunks.map((hunk, idx) => (
            <div key={`${proposal.operationId}:hunk:${idx}`} className="space-y-0.5">
              {preview.hunks.length > 1 && hunk.label && (
                <div className="flex items-center justify-between text-[10px] text-muted-foreground">
                  <span className="truncate font-sans font-medium">{hunk.label}</span>
                  {hunk.target && (
                    <button
                      type="button"
                      className="inline-flex items-center gap-0.5 rounded px-1 py-0.5 font-sans text-[10px] text-primary hover:bg-accent"
                      onClick={() => { void handleLocateTarget(hunk.target) }}
                    >
                      <Crosshair className="h-2.5 w-2.5" />
                      <span>{t('agentUi.proposalLocate')}</span>
                    </button>
                  )}
                </div>
              )}
              {hunk.before.length > 0 && (
                <div
                  className="whitespace-pre-wrap break-words rounded bg-rose-500/10 px-1.5 py-1 text-rose-700 dark:text-rose-300"
                  data-testid="proposal-diff-before"
                >
                  {`- ${hunk.before}`}
                </div>
              )}
              {hunk.after.length > 0 && (
                <div
                  className="whitespace-pre-wrap break-words rounded bg-emerald-500/10 px-1.5 py-1 text-emerald-700 dark:text-emerald-300"
                  data-testid="proposal-diff-after"
                >
                  {`+ ${hunk.after}`}
                </div>
              )}
            </div>
          ))}
        </div>
      )}

      {/* Non-blocking preview warnings (e.g. chained PDF batch dependencies) */}
      {showDetails && preview.warnings && preview.warnings.length > 0 && (
        <div
          className="mx-2.5 mt-1.5 space-y-1 rounded-md border border-amber-500/30 bg-amber-500/10 px-2 py-1 text-[10px] text-amber-700 dark:text-amber-300"
          data-testid="proposal-warnings"
        >
          {preview.warnings.map((warning, idx) => (
            <div key={`${proposal.operationId}:warn:${idx}`} className="flex items-start gap-1">
              <AlertTriangle className="mt-0.5 h-2.5 w-2.5 shrink-0" />
              <span className="break-words">{warning}</span>
            </div>
          ))}
        </div>
      )}

      {/* Error or warning banner */}
      {proposal.error && (
        <div className="mx-2.5 mt-1.5 rounded-md bg-destructive/10 px-2 py-1 text-[10px] text-destructive">
          {proposal.error}
        </div>
      )}

      {/* Locate failure/stale feedback banner */}
      {locateFeedback !== null && locateFeedbackLabel && (
        <div
          className={cn(
            'mx-2.5 mt-1.5 flex items-center gap-1 rounded-md border px-2 py-1 text-[10px]',
            locateFeedback === 'STALE_VERSION'
              ? 'border-amber-500/30 bg-amber-500/10 text-amber-700 dark:text-amber-300'
              : 'border-destructive/30 bg-destructive/10 text-destructive',
          )}
          data-testid="proposal-locate-feedback"
          data-locate-outcome={locateFeedback}
        >
          <AlertTriangle className="h-2.5 w-2.5 shrink-0" />
          <span className="break-words">{locateFeedbackLabel}</span>
        </div>
      )}

      {/* Footer actions: Locate / Approve / Reject */}
      <div className="flex flex-wrap items-center justify-end gap-1.5 px-2.5 py-2">
        {locateTarget && (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="mr-auto h-6 gap-1 rounded-md px-2 text-[11px] text-muted-foreground hover:text-foreground"
            onClick={handleLocate}
            data-testid="proposal-locate-btn"
          >
            <Crosshair className="h-3 w-3" />
            <span>{t('agentUi.proposalLocate')}</span>
          </Button>
        )}
        {isPending && (
          <>
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="h-6 gap-1 rounded-md px-2 text-[11px] text-rose-600 hover:bg-rose-500/10 hover:text-rose-700 dark:text-rose-400"
              onClick={() => rejectDocumentProposal(proposal.operationId)}
              data-testid="proposal-reject-btn"
            >
              <X className="h-3 w-3" />
              <span>{t('agentUi.proposalReject')}</span>
            </Button>
            <Button
              type="button"
              size="sm"
              className="h-6 gap-1 rounded-md bg-emerald-600 px-2.5 text-[11px] text-white hover:bg-emerald-700 disabled:cursor-not-allowed disabled:opacity-50"
              onClick={() => approveDocumentProposal(proposal.operationId)}
              disabled={preview.canApply === false}
              data-testid="proposal-approve-btn"
            >
              <Check className="h-3 w-3" />
              <span>{t('agentUi.proposalApprove')}</span>
            </Button>
          </>
        )}
      </div>
    </div>
  )
})
