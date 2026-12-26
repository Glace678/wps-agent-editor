import { isSamePath } from '@/lib/path'

export type ApprovalOutcome = 'approved' | 'rejected' | 'cancelled' | 'stale'

export interface ApprovalDecision {
  outcome: ApprovalOutcome
}

export interface PendingApprovalRegistration {
  requestId: string
  operationId: string
  runId?: string
  documentPath: string | null
}

interface PendingApprovalEntry extends PendingApprovalRegistration {
  resolve: (decision: ApprovalDecision) => void
}

export interface EditApprovalGate {
  waitForDecision: (entry: PendingApprovalRegistration) => Promise<ApprovalDecision>
  approve: (requestIdOrOperationId: string) => boolean
  reject: (requestIdOrOperationId: string) => boolean
  cancelRun: (runId: string) => string[]
  invalidateForDocumentChange: (currentFilePath: string | null) => string[]
  cancelAll: (outcome?: 'cancelled' | 'stale') => string[]
  hasPending: (requestIdOrOperationId?: string) => boolean
}

export function createEditApprovalGate(): EditApprovalGate {
  const pending = new Map<string, PendingApprovalEntry>()

  const findKey = (id: string): string | undefined => {
    if (pending.has(id)) return id
    for (const [key, entry] of pending.entries()) {
      if (entry.operationId === id) return key
    }
    return undefined
  }

  const settleKey = (key: string, outcome: ApprovalOutcome): boolean => {
    const entry = pending.get(key)
    if (!entry) return false
    pending.delete(key)
    entry.resolve({ outcome })
    return true
  }

  return {
    waitForDecision(registration) {
      return new Promise<ApprovalDecision>((resolve) => {
        const existing = pending.get(registration.requestId)
        if (existing) {
          pending.delete(registration.requestId)
          existing.resolve({ outcome: 'cancelled' })
        }
        pending.set(registration.requestId, { ...registration, resolve })
      })
    },

    approve(requestIdOrOperationId) {
      const key = findKey(requestIdOrOperationId)
      return key ? settleKey(key, 'approved') : false
    },

    reject(requestIdOrOperationId) {
      const key = findKey(requestIdOrOperationId)
      return key ? settleKey(key, 'rejected') : false
    },

    cancelRun(runId) {
      const cancelled: string[] = []
      for (const [key, entry] of [...pending.entries()]) {
        if (entry.runId === runId) {
          pending.delete(key)
          entry.resolve({ outcome: 'cancelled' })
          cancelled.push(key)
        }
      }
      return cancelled
    },

    invalidateForDocumentChange(currentFilePath) {
      const invalidated: string[] = []
      for (const [key, entry] of [...pending.entries()]) {
        const same = entry.documentPath !== null
          && currentFilePath !== null
          && isSamePath(entry.documentPath, currentFilePath)
        if (!same) {
          pending.delete(key)
          entry.resolve({ outcome: 'stale' })
          invalidated.push(key)
        }
      }
      return invalidated
    },

    cancelAll(outcome = 'cancelled') {
      const keys = [...pending.keys()]
      for (const key of keys) {
        settleKey(key, outcome)
      }
      return keys
    },

    hasPending(requestIdOrOperationId) {
      if (!requestIdOrOperationId) return pending.size > 0
      return findKey(requestIdOrOperationId) !== undefined
    },
  }
}

export const editApprovalGate = createEditApprovalGate()
