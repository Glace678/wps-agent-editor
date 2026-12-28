import type { RecoveryNotice } from '@/types/desktop-api'

export const RECOVERY_NOTICES_EVENT = 'app:recovery-notices'

export function recoveryNoticeKey(notice: RecoveryNotice): string {
  return `${notice.resource}\0${notice.action}\0${notice.path}`
}

export function mergeRecoveryNotices(
  existing: readonly RecoveryNotice[],
  incoming: readonly RecoveryNotice[],
  dismissedKeys?: ReadonlySet<string>,
): RecoveryNotice[] {
  if (incoming.length === 0) return existing as RecoveryNotice[]
  const seen = new Set(existing.map(recoveryNoticeKey))
  let next: RecoveryNotice[] | null = null
  for (const notice of incoming) {
    const key = recoveryNoticeKey(notice)
    if (seen.has(key) || dismissedKeys?.has(key)) continue
    seen.add(key)
    if (!next) next = [...existing]
    next.push(notice)
  }
  return next ?? (existing as RecoveryNotice[])
}
