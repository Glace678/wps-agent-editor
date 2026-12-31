import { desktopApi } from '@/platform'
import { AppError, errorMessage } from '@/platform/app-error'
import { subscribeDesktopEvent } from '@/lib/desktop-events'
import { registerCacheEvictionParticipant } from '@/lib/cache-lifecycle'
import {
  AGENT_BRIDGE_SETTLED_CACHE_BUDGETS,
  resolveCacheBudget,
} from '@/lib/memory-tier'
import { useEffect } from 'react'
import { useEditorStore } from '@/stores/editor.store'
import {
  registerDocumentProposalWaiter,
  useAgentStore,
  type DocumentProposalDecision,
} from '@/stores/agent.store'
import { isSamePath, pathKey } from '@/lib/path'
import type {
  AgentEditPolicy,
  DocumentEditProposal,
  DocumentProposalStatus,
} from '@/types/agent'
import type {
  DocumentEvent,
  DocumentOperationPreview,
  DocumentOperationResult,
  ExecutionLedger,
  FileExecutionEntry,
} from '@/types/document'
import { documentBridge } from './document-bridge'
import { estimatePayloadBytes, type SettledCacheStats } from './live-operation-queue'

export interface AgentCommandPayload {
  requestId: string
  command: Parameters<typeof documentBridge.execute>[0]
}

export interface AgentCommandHandlerDeps {
  execute: (command: Parameters<typeof documentBridge.execute>[0]) => Promise<unknown>
  sendDocumentResult: (requestId: string, result: unknown) => Promise<unknown>
  getEditPolicy?: () => AgentEditPolicy
  preview?: (command: Parameters<typeof documentBridge.execute>[0]) => Promise<DocumentOperationPreview>
  onProposalUpsert?: (proposal: DocumentEditProposal) => void
  onProposalStatusChange?: (
    operationId: string,
    status: DocumentProposalStatus,
    extra?: Partial<Pick<DocumentEditProposal, 'error' | 'updatedAt' | 'cancelRequested' | 'rollbackToken'>>,
  ) => void
  isProposalCancelRequested?: (operationId: string) => boolean
  rollbackOperation?: (rollbackToken: string) => DocumentOperationResult | Promise<DocumentOperationResult>
  waitForProposalDecision?: (proposalId: string) => Promise<DocumentProposalDecision>
  emitDocumentEvent?: (
    type: DocumentEvent['type'],
    command: Parameters<typeof documentBridge.execute>[0],
    extra?: Partial<DocumentEvent>,
  ) => void
  getDocumentRevision?: () => number
  getDocumentGeneration?: () => number
  isTargetSelected?: (filePath: string) => boolean
  getCurrentFilePath?: () => string | null
  isRunCancelled?: (runId?: string) => boolean
  isOperationCancelled?: (operationId?: string) => boolean
  maxCachedRequests?: number
  maxCachedBytes?: number
  maxEntryBytes?: number
}

export interface AgentCommandHandler {
  (payload: AgentCommandPayload): Promise<void>
  evictIdle: (maxAgeMs: number, now?: number) => number
  clear: () => void
  getSettledStats: () => SettledCacheStats
}

interface SettledCommandEntry {
  result: unknown
  estimatedBytes: number
  lastAccessedAt: number
}

type DocumentCommandReplyResult =
  | { ok: true }
  | { ok: false; expired: boolean; error: string }

interface PendingProposalSettlement {
  mode: 'upsert' | 'status'
  operationId: string
  runId?: string
  outcome: { status: DocumentProposalStatus; error?: string }
  rollbackToken?: string
  upsertBase?: Omit<DocumentEditProposal, 'status' | 'error' | 'rollbackToken' | 'updatedAt'>
}

interface PolicyExecutionOutcome {
  result: unknown
  settlement?: PendingProposalSettlement
}

function isDocumentRequestExpiredError(error: unknown): boolean {
  if (!error) return false
  if (error instanceof AppError) {
    return error.code === 'document-request-expired'
  }
  if (typeof error === 'object') {
    const record = error as Record<string, unknown>
    if (
      record.code === 'document-request-expired'
      || record.code === 'DOCUMENT_REQUEST_EXPIRED'
    ) {
      return true
    }
  }
  const parsed = AppError.from(error)
  if (parsed.code === 'document-request-expired') {
    return true
  }
  const rawMessage = error instanceof Error ? error.message : typeof error === 'string' ? error : ''
  return /DOCUMENT_REQUEST_EXPIRED|document-request-expired/i.test(rawMessage)
}

function extractRollbackToken(result: unknown): string | undefined {
  if (!result || typeof result !== 'object') return undefined
  const token = (result as { rollbackToken?: unknown }).rollbackToken
  return typeof token === 'string' && token.length > 0 ? token : undefined
}

function classifyExecutionOutcome(result: unknown): { status: DocumentProposalStatus; error?: string } {
  if (!result || typeof result !== 'object') {
    return { status: 'applied' }
  }
  const record = result as Record<string, unknown>
  if (record.stale === true) {
    return { status: 'stale', error: typeof record.error === 'string' ? record.error : 'STALE_DOCUMENT_TARGET' }
  }
  if (record.cancelled === true) {
    return { status: 'cancelled', error: typeof record.error === 'string' ? record.error : 'AGENT_RUN_CANCELLED' }
  }
  if (record.rejectedByUser === true) {
    return { status: 'rejected' }
  }
  if (record.success === false) {
    const errorCode = typeof record.errorCode === 'string' ? record.errorCode : undefined
    const err = typeof record.error === 'string' ? record.error : errorCode
    if (errorCode === 'REVISION_CONFLICT' || (err && /revision conflict/i.test(err))) {
      return { status: 'conflict', error: err }
    }
    return { status: 'failed', error: err }
  }
  return { status: 'applied' }
}

export function createExecutionLedger(runId: string): ExecutionLedger {
  return {
    runId,
    partialSuccess: false,
    entries: [],
  }
}

export function recomputeLedgerPartialSuccess(ledger: ExecutionLedger): ExecutionLedger {
  const hasApplied = ledger.entries.some(
    (entry) => entry.role === 'write_target' && entry.status === 'applied',
  )
  const hasFailedOrSkipped = ledger.entries.some(
    (entry) =>
      entry.role === 'write_target'
      && (entry.status === 'failed' || entry.status === 'skipped'),
  )
  ledger.partialSuccess = hasApplied && hasFailedOrSkipped
  return ledger
}

export function recordLedgerEntry(
  ledger: ExecutionLedger,
  entry: Omit<FileExecutionEntry, 'pathKey'> & { pathKey?: string },
): FileExecutionEntry {
  const normalized: FileExecutionEntry = {
    ...entry,
    pathKey: entry.pathKey ?? pathKey(entry.path),
  }
  ledger.entries.push(normalized)
  recomputeLedgerPartialSuccess(ledger)
  return normalized
}

export interface RollbackLedgerFileDeps {
  rollbackActiveTab?: (rollbackToken: string) => DocumentOperationResult | Promise<DocumentOperationResult>
  restoreInactiveFile?: (filePath: string, versionId: string) => Promise<{ success: boolean; error?: string }>
  getCurrentFilePath?: () => string | null
}

/**
 * Rolls back a single `applied` entry in an `ExecutionLedger` using either the
 * active-tab bridge rollback token or the inactive-file `HistoryStore` snapshot
 * restore callback, updating the entry status to `rolled_back` on success.
 */
export async function rollbackLedgerFile(
  ledger: ExecutionLedger,
  targetPath: string,
  deps: RollbackLedgerFileDeps = {},
): Promise<{ success: boolean; error?: string }> {
  const targetKey = pathKey(targetPath)
  const entry = ledger.entries.find(
    (item) => item.role === 'write_target' && item.status === 'applied' && item.pathKey === targetKey,
  )
  if (!entry || !entry.rollbackToken) {
    return { success: false, error: 'NO_ROLLBACK_TOKEN_FOR_TARGET' }
  }
  const currentFile = deps.getCurrentFilePath ? deps.getCurrentFilePath() : documentBridge.getState().filePath
  const isActiveTab = Boolean(currentFile && isSamePath(currentFile, entry.path))
  if (isActiveTab && entry.rollbackToken.startsWith('bridge-rb-')) {
    const rollbackFn = deps.rollbackActiveTab ?? ((token: string) => documentBridge.rollbackOperation(token))
    const result = await rollbackFn(entry.rollbackToken)
    if (!result.success) {
      return { success: false, error: result.error ?? 'ACTIVE_TAB_ROLLBACK_FAILED' }
    }
    entry.status = 'rolled_back'
    recomputeLedgerPartialSuccess(ledger)
    return { success: true }
  }
  if (!deps.restoreInactiveFile) {
    return { success: false, error: 'INACTIVE_FILE_RESTORE_UNAVAILABLE' }
  }
  const restored = await deps.restoreInactiveFile(entry.path, entry.rollbackToken)
  if (!restored.success) {
    return { success: false, error: restored.error ?? 'INACTIVE_FILE_RESTORE_FAILED' }
  }
  entry.status = 'rolled_back'
  recomputeLedgerPartialSuccess(ledger)
  return { success: true }
}

function buildFallbackPreview(
  command: Parameters<typeof documentBridge.execute>[0],
  filePath: string | null,
  baseRevision?: number,
): DocumentOperationPreview {
  return {
    action: command.action,
    engine: 'text',
    filePath,
    locationLabel: '',
    summary: command.action,
    hunks: [],
    baseRevision: baseRevision ?? 0,
    canApply: true,
  }
}

export function createAgentCommandHandler(deps: AgentCommandHandlerDeps): AgentCommandHandler {
  const maxCachedRequestsOverride = deps.maxCachedRequests !== undefined
    ? Math.max(0, deps.maxCachedRequests)
    : undefined
  const maxCachedBytesOverride = deps.maxCachedBytes !== undefined
    ? Math.max(0, deps.maxCachedBytes)
    : undefined
  const maxEntryBytesOverride = deps.maxEntryBytes !== undefined
    ? Math.max(0, deps.maxEntryBytes)
    : undefined

  const inFlight = new Map<string, Promise<unknown>>()
  const settled = new Map<string, SettledCommandEntry>()
  let settledBytes = 0
  let invalidationEpoch = 0

  const resolveBudget = (): { maxRequests: number; maxBytes: number; maxEntryBytes: number } => {
    const tierBudget = resolveCacheBudget(AGENT_BRIDGE_SETTLED_CACHE_BUDGETS)
    const maxRequests = maxCachedRequestsOverride ?? tierBudget.maxEntries
    const maxBytes = maxCachedBytesOverride ?? tierBudget.maxBytes
    const configuredMaxEntryBytes = maxEntryBytesOverride ?? tierBudget.maxEntryBytes ?? maxBytes
    const maxEntryBytes = Math.min(configuredMaxEntryBytes, maxBytes)
    return { maxRequests, maxBytes, maxEntryBytes }
  }

  const deleteSettledEntry = (requestKey: string): void => {
    const existing = settled.get(requestKey)
    if (!existing) return
    settled.delete(requestKey)
    settledBytes = Math.max(0, settledBytes - existing.estimatedBytes)
  }

  const answerDocumentCommand = async (
    requestId: string,
    result: unknown,
  ): Promise<DocumentCommandReplyResult> => {
    try {
      await deps.sendDocumentResult(requestId, result)
      return { ok: true }
    } catch (error) {
      const expired = isDocumentRequestExpiredError(error)
      const message = errorMessage(error)
      console.error('[AgentBridge] Failed to reply to document command:', error)
      return { ok: false, expired, error: message }
    }
  }

  const recordSettled = (requestKey: string, result: unknown): void => {
    const { maxRequests, maxBytes, maxEntryBytes } = resolveBudget()
    if (maxRequests <= 0 || maxBytes <= 0 || maxEntryBytes <= 0) {
      deleteSettledEntry(requestKey)
      return
    }

    const estimatedBytes = estimatePayloadBytes(result, maxEntryBytes + 1)
    if (estimatedBytes > maxEntryBytes) {
      deleteSettledEntry(requestKey)
      return
    }

    deleteSettledEntry(requestKey)
    settled.set(requestKey, {
      result,
      estimatedBytes,
      lastAccessedAt: Date.now(),
    })
    settledBytes += estimatedBytes

    while (settled.size > maxRequests || settledBytes > maxBytes) {
      const oldest = settled.keys().next().value
      if (oldest === undefined) break
      deleteSettledEntry(oldest)
    }
  }

  const getDocumentGeneration = deps.getDocumentGeneration ?? (() => documentBridge.getDocumentGeneration())
  const isRunCancelled = deps.isRunCancelled ?? ((runId?: string) => documentBridge.isRunCancelled(runId))
  const isOperationCancelled = deps.isOperationCancelled ?? ((operationId?: string) => documentBridge.isOperationCancelled(operationId))
  const rollbackOperation = deps.rollbackOperation ?? ((token: string) => documentBridge.rollbackOperation(token))

  const commitProposalSettlement = (
    settlement: PendingProposalSettlement,
    status: DocumentProposalStatus,
    extra: { error?: string; rollbackToken?: string } = {},
  ): void => {
    const updatedAt = Date.now()
    if (settlement.mode === 'upsert' && settlement.upsertBase && deps.onProposalUpsert) {
      deps.onProposalUpsert({
        ...settlement.upsertBase,
        status,
        updatedAt,
        ...(extra.error ? { error: extra.error } : {}),
        ...(extra.rollbackToken ? { rollbackToken: extra.rollbackToken } : {}),
      })
      return
    }
    deps.onProposalStatusChange?.(settlement.operationId, status, {
      updatedAt,
      ...(extra.error !== undefined ? { error: extra.error } : {}),
      ...('rollbackToken' in extra ? { rollbackToken: extra.rollbackToken } : {}),
    })
  }

  const reconcileProposalAfterReply = async (
    settlement: PendingProposalSettlement,
    reply: DocumentCommandReplyResult,
  ): Promise<void> => {
    if (reply.ok) {
      commitProposalSettlement(settlement, settlement.outcome.status, {
        ...(settlement.outcome.error ? { error: settlement.outcome.error } : {}),
        ...(settlement.rollbackToken ? { rollbackToken: settlement.rollbackToken } : {}),
      })
      return
    }

    if (settlement.outcome.status !== 'applied') {
      commitProposalSettlement(settlement, settlement.outcome.status, {
        ...(settlement.outcome.error ? { error: settlement.outcome.error } : {}),
      })
      return
    }

    const cancelSignalled = Boolean(
      isOperationCancelled(settlement.operationId)
      || isRunCancelled(settlement.runId)
      || deps.isProposalCancelRequested?.(settlement.operationId),
    )

    if (reply.expired && cancelSignalled && settlement.rollbackToken) {
      try {
        const rolledBack = await rollbackOperation(settlement.rollbackToken)
        if (rolledBack.success) {
          commitProposalSettlement(settlement, 'rolled_back', {
            error: reply.error,
            rollbackToken: undefined,
          })
          return
        }
      } catch (rollbackError) {
        console.warn('[AgentBridge] Safe rollback after expired reply failed:', rollbackError)
      }
    }

    commitProposalSettlement(settlement, 'expired_local_only', {
      error: reply.error,
      ...(settlement.rollbackToken ? { rollbackToken: settlement.rollbackToken } : {}),
    })
  }

  const executeWithPolicy = async (
    command: Parameters<typeof documentBridge.execute>[0],
  ): Promise<PolicyExecutionOutcome> => {
    if (command.action === 'readDocument' || command.action === 'locateDocument') {
      return { result: await deps.execute(command) }
    }

    const operationId = command.operationId ?? crypto.randomUUID()
    const normalizedCommand = { ...command, operationId }
    const policy = deps.getEditPolicy?.() ?? 'auto-apply'
    const initialFilePath = deps.getCurrentFilePath?.() ?? null
    const initialGeneration = getDocumentGeneration()

    let preview: DocumentOperationPreview | null = null
    if (deps.preview) {
      try {
        preview = await deps.preview(normalizedCommand)
      } catch (error) {
        if (isRunCancelled(normalizedCommand.runId)) {
          return {
            result: {
              success: false,
              changed: false,
              cancelled: true,
              operationId,
              error: 'AGENT_RUN_CANCELLED',
            },
          }
        }
        if (isOperationCancelled(operationId)) {
          return {
            result: {
              success: false,
              changed: false,
              cancelled: true,
              operationId,
              error: 'AGENT_OPERATION_CANCELLED',
            },
          }
        }
        console.warn('[AgentBridge] Preview generation failed:', error)
      }
    }

    if (policy !== 'confirm' || !deps.waitForProposalDecision) {
      const result = await deps.execute(normalizedCommand)
      if (preview && deps.onProposalUpsert) {
        const outcome = classifyExecutionOutcome(result)
        const now = Date.now()
        const rollbackToken = extractRollbackToken(result)
        const upsertBase = {
          operationId,
          runId: normalizedCommand.runId,
          agentId: normalizedCommand.agentId,
          agentName: normalizedCommand.agentName,
          action: normalizedCommand.action,
          policy: 'auto-apply' as const,
          preview,
          target: preview.target,
          createdAt: now,
        }
        if (outcome.status === 'applied') {
          return {
            result,
            settlement: {
              mode: 'upsert',
              operationId,
              runId: normalizedCommand.runId,
              outcome,
              rollbackToken,
              upsertBase,
            },
          }
        }
        deps.onProposalUpsert({
          ...upsertBase,
          status: outcome.status,
          updatedAt: now,
          ...(outcome.error ? { error: outcome.error } : {}),
        })
      }
      return { result }
    }

    if (isRunCancelled(normalizedCommand.runId)) {
      return {
        result: {
          success: false,
          changed: false,
          cancelled: true,
          operationId,
          error: 'AGENT_RUN_CANCELLED',
        },
      }
    }
    if (isOperationCancelled(operationId)) {
      return {
        result: {
          success: false,
          changed: false,
          cancelled: true,
          operationId,
          error: 'AGENT_OPERATION_CANCELLED',
        },
      }
    }

    const currentGeneration = getDocumentGeneration()
    const currentFilePath = deps.getCurrentFilePath?.() ?? null
    const pathChanged = (initialFilePath === null) !== (currentFilePath === null)
      || (initialFilePath !== null && currentFilePath !== null && !isSamePath(initialFilePath, currentFilePath))
    const targetFilePath = preview?.filePath ?? initialFilePath
    const targetUnselected = Boolean(
      targetFilePath
      && (
        (deps.isTargetSelected && !deps.isTargetSelected(targetFilePath))
        || (currentFilePath !== null && !isSamePath(targetFilePath, currentFilePath))
      ),
    )
    if (currentGeneration !== initialGeneration || pathChanged || targetUnselected) {
      return {
        result: {
          success: false,
          changed: false,
          stale: true,
          operationId,
          error: 'STALE_DOCUMENT_TARGET',
        },
      }
    }

    const effectivePreview = preview
      ?? buildFallbackPreview(
        normalizedCommand,
        currentFilePath,
        deps.getDocumentRevision?.(),
      )
    const baseRevision = effectivePreview.baseRevision ?? deps.getDocumentRevision?.()

    const decisionPromise = deps.waitForProposalDecision(operationId)
    const createdAt = Date.now()

    deps.onProposalUpsert?.({
      operationId,
      runId: normalizedCommand.runId,
      agentId: normalizedCommand.agentId,
      agentName: normalizedCommand.agentName,
      action: normalizedCommand.action,
      policy: 'confirm',
      status: 'pending',
      preview: effectivePreview,
      target: effectivePreview.target,
      ...(effectivePreview.canApply === false && effectivePreview.error
        ? { error: effectivePreview.error }
        : {}),
      createdAt,
      updatedAt: createdAt,
    })

    return await finishConfirmGate(normalizedCommand, operationId, effectivePreview, baseRevision, targetFilePath, decisionPromise)
  }

  const executeApprovedProposal = async (
    normalizedCommand: Parameters<typeof documentBridge.execute>[0],
    operationId: string,
    baseRevision: number | undefined,
  ): Promise<PolicyExecutionOutcome> => {
    if (baseRevision !== undefined && deps.getDocumentRevision) {
      const currentRevision = deps.getDocumentRevision()
      if (currentRevision !== baseRevision) {
        const message = `Document revision conflict: expected ${baseRevision}, current ${currentRevision}`
        deps.emitDocumentEvent?.('conflict', normalizedCommand, {
          baseRevision,
          revision: currentRevision,
          message,
        })
        deps.onProposalStatusChange?.(operationId, 'conflict', {
          updatedAt: Date.now(),
          error: message,
        })
        return {
          result: {
            success: false,
            changed: false,
            operationId,
            revision: currentRevision,
            error: message,
          },
        }
      }
    }

    deps.onProposalStatusChange?.(operationId, 'applying', { updatedAt: Date.now() })
    const result = await deps.execute({
      ...normalizedCommand,
      ...(baseRevision !== undefined ? { baseRevision } : {}),
    })
    const outcome = classifyExecutionOutcome(result)
    if (outcome.status === 'applied') {
      return {
        result,
        settlement: {
          mode: 'status',
          operationId,
          runId: normalizedCommand.runId,
          outcome,
          rollbackToken: extractRollbackToken(result),
        },
      }
    }
    deps.onProposalStatusChange?.(operationId, outcome.status, {
      updatedAt: Date.now(),
      ...(outcome.error ? { error: outcome.error } : {}),
    })
    return { result }
  }

  const finishConfirmGate = async (
    normalizedCommand: Parameters<typeof documentBridge.execute>[0],
    operationId: string,
    effectivePreview: DocumentOperationPreview,
    baseRevision: number | undefined,
    targetFilePath: string | null,
    decisionPromise: Promise<DocumentProposalDecision>,
  ): Promise<PolicyExecutionOutcome> => {
    deps.emitDocumentEvent?.('approval-required', normalizedCommand, {
      baseRevision,
      message: effectivePreview.summary,
    })
    deps.emitDocumentEvent?.('run-paused', normalizedCommand, {
      baseRevision,
      phase: 'paused',
      message: effectivePreview.summary,
    })

    const decision = await decisionPromise

    deps.emitDocumentEvent?.('run-paused', normalizedCommand, {
      baseRevision,
      phase: 'resumed',
      message: decision,
    })

    if (decision === 'rejected') {
      deps.onProposalStatusChange?.(operationId, 'rejected', { updatedAt: Date.now() })
      return {
        result: {
          success: false,
          changed: false,
          rejectedByUser: true,
          operationId,
        },
      }
    }

    if (decision === 'cancelled') {
      deps.onProposalStatusChange?.(operationId, 'cancelled', {
        updatedAt: Date.now(),
        error: 'AGENT_RUN_CANCELLED',
      })
      return {
        result: {
          success: false,
          changed: false,
          cancelled: true,
          operationId,
          error: 'AGENT_RUN_CANCELLED',
        },
      }
    }

    if (decision === 'stale') {
      deps.onProposalStatusChange?.(operationId, 'stale', {
        updatedAt: Date.now(),
        error: 'STALE_DOCUMENT_TARGET',
      })
      return {
        result: {
          success: false,
          changed: false,
          stale: true,
          operationId,
          error: 'STALE_DOCUMENT_TARGET',
        },
      }
    }

    return await applyApprovedProposal(normalizedCommand, operationId, targetFilePath, baseRevision)
  }

  const applyApprovedProposal = async (
    normalizedCommand: Parameters<typeof documentBridge.execute>[0],
    operationId: string,
    targetFilePath: string | null,
    baseRevision: number | undefined,
  ): Promise<PolicyExecutionOutcome> => {
    const currentFile = deps.getCurrentFilePath?.() ?? null
    if (
      targetFilePath
      && (
        (deps.isTargetSelected && !deps.isTargetSelected(targetFilePath))
        || (currentFile !== null && !isSamePath(targetFilePath, currentFile))
      )
    ) {
      deps.onProposalStatusChange?.(operationId, 'stale', {
        updatedAt: Date.now(),
        error: 'STALE_DOCUMENT_TARGET',
      })
      return {
        result: {
          success: false,
          changed: false,
          stale: true,
          operationId,
          error: 'STALE_DOCUMENT_TARGET',
        },
      }
    }
    return await executeApprovedProposal(normalizedCommand, operationId, baseRevision)
  }

  const handler = async (payload: AgentCommandPayload): Promise<void> => {
    const { requestId, command } = payload
    const requestKey = typeof requestId === 'string' ? requestId.trim() : ''

    if (requestKey) {
      const existingInFlight = inFlight.get(requestKey)
      if (existingInFlight) {
        // Duplicate delivery while the original command is still running: wait for
        // the same execution without mutating the document twice.
        await existingInFlight
        return
      }

      const cachedEntry = settled.get(requestKey)
      if (cachedEntry !== undefined) {
        // Refresh LRU recency and idle timestamp on hit and reply with the cached answer without re-executing.
        cachedEntry.lastAccessedAt = Date.now()
        settled.delete(requestKey)
        settled.set(requestKey, cachedEntry)
        await answerDocumentCommand(requestId, cachedEntry.result)
        return
      }
    }

    const epoch = invalidationEpoch
    const run = (async () => {
      let result: unknown
      let settlement: PendingProposalSettlement | undefined
      try {
        const outcome = await executeWithPolicy(command)
        result = outcome.result
        settlement = outcome.settlement
      } catch (error) {
        result = { success: false, error: errorMessage(error) }
      }
      // A request already received still needs its reply if this effect was
      // cleaned up mid-execution; otherwise the host blocks until timeout.
      const reply = await answerDocumentCommand(requestId, result)
      if (settlement) {
        await reconcileProposalAfterReply(settlement, reply)
      }
      if (reply.ok && requestKey && epoch === invalidationEpoch) {
        recordSettled(requestKey, result)
      }
      return result
    })()

    if (requestKey) {
      inFlight.set(requestKey, run)
      try {
        await run
      } finally {
        if (inFlight.get(requestKey) === run) {
          inFlight.delete(requestKey)
        }
      }
      return
    }

    await run
  }

  const evictIdle = (maxAgeMs: number, now: number = Date.now()): number => {
    let evicted = 0
    for (const [key, entry] of [...settled.entries()]) {
      if (now - entry.lastAccessedAt >= maxAgeMs) {
        deleteSettledEntry(key)
        evicted += 1
      }
    }
    return evicted
  }

  const clear = (): void => {
    invalidationEpoch += 1
    settled.clear()
    settledBytes = 0
  }

  const getSettledStats = (): SettledCacheStats => ({
    entries: settled.size,
    bytes: settledBytes,
  })

  return Object.assign(handler, {
    evictIdle,
    clear,
    getSettledStats,
  })
}

export function useAgentBridge() {
  useEffect(() => {
    const isTargetSelected = (target: string) => {
      const selected = useEditorStore.getState().currentFile
      return Boolean(selected && isSamePath(selected, target))
    }

    const handleCommand = createAgentCommandHandler({
      execute: (command) => documentBridge.execute(command, isTargetSelected),
      sendDocumentResult: (requestId, result) =>
        desktopApi.agents.sendDocumentResult(requestId, result),
      getEditPolicy: () => useAgentStore.getState().editPolicy,
      preview: (command) => documentBridge.preview(command),
      onProposalUpsert: (proposal) => useAgentStore.getState().upsertDocumentProposal(proposal),
      onProposalStatusChange: (id, status, extra) =>
        useAgentStore.getState().updateDocumentProposalStatus(id, status, extra),
      isProposalCancelRequested: (operationId) =>
        Boolean(
          useAgentStore
            .getState()
            .documentProposals.find((proposal) => proposal.operationId === operationId)
            ?.cancelRequested,
        ),
      rollbackOperation: (rollbackToken) => documentBridge.rollbackOperation(rollbackToken),
      waitForProposalDecision: (proposalId) => registerDocumentProposalWaiter(proposalId),
      emitDocumentEvent: (type, command, extra) => documentBridge.emitEvent(type, command, extra),
      getDocumentRevision: () => documentBridge.getState().revision,
      getDocumentGeneration: () => documentBridge.getDocumentGeneration(),
      isTargetSelected,
      getCurrentFilePath: () => documentBridge.getState().filePath,
      isRunCancelled: (runId) => documentBridge.isRunCancelled(runId),
      isOperationCancelled: (operationId) => documentBridge.isOperationCancelled(operationId),
    })
    const unregisterCache = registerCacheEvictionParticipant({
      id: 'agentBridgeCommandHandler',
      evictIdle: (maxAgeMs, now) => handleCommand.evictIdle(maxAgeMs, now),
      clear: () => handleCommand.clear(),
    })
    const unsubscribeIdentityReset = documentBridge.subscribeIdentityReset(() => {
      handleCommand.clear()
      useAgentStore.getState().invalidatePendingDocumentProposals('stale')
    })
    const unsubscribeRunEnd = documentBridge.subscribeRunEnd((runId) => {
      useAgentStore.getState().cancelDocumentProposalsForRun(runId)
    })
    const unsubscribeEditorFile = useEditorStore.subscribe((state, prevState) => {
      if (state.currentFile === prevState.currentFile) return
      useAgentStore.getState().invalidatePendingDocumentProposals('stale', state.currentFile)
    })
    const unsubscribeCommand = subscribeDesktopEvent<AgentCommandPayload>('lw:agent-command', handleCommand)
    const unsubscribeCancel = subscribeDesktopEvent<{
      runId?: string
      operationId?: string
    }>('lw:agent-cancel', (payload) => {
      const { runId, operationId } = payload
      if (operationId) {
        useAgentStore.getState().cancelDocumentProposalByOperationId(operationId)
        documentBridge.cancelOperation(operationId)
        return
      }
      if (runId) {
        useAgentStore.getState().cancelDocumentProposalsForRun(runId)
        documentBridge.cancelRun(runId)
      }
    })
    const unsubscribeEvents = documentBridge.subscribeDocumentEvents((event) => {
      if (!event.runId) return
      void desktopApi.agents.sendDocumentEvent({ ...event, runId: event.runId }).catch((error: unknown) => {
        console.warn('[AgentBridge] Failed to forward document event:', error)
      })
    })
    return () => {
      unregisterCache()
      handleCommand.clear()
      useAgentStore.getState().invalidatePendingDocumentProposals('cancelled')
      unsubscribeIdentityReset()
      unsubscribeRunEnd()
      unsubscribeEditorFile()
      unsubscribeCommand?.()
      unsubscribeCancel?.()
      unsubscribeEvents()
    }
  }, [])
}
