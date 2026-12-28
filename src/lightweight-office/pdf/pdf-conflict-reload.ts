export interface PendingConflictReload {
  readonly filePath: string
  readonly promise: Promise<void>
  readonly resolve: () => void
  readonly reject: (reason?: unknown) => void
}

export interface PendingConflictReloadSlot {
  current: PendingConflictReload | null
}

export function createPendingConflictReload(filePath: string): PendingConflictReload {
  let settled = false
  let resolvePromise!: () => void
  let rejectPromise!: (reason?: unknown) => void
  const promise = new Promise<void>((resolve, reject) => {
    resolvePromise = resolve
    rejectPromise = reject
  })
  promise.catch(() => undefined)
  return {
    filePath,
    promise,
    resolve: () => {
      if (settled) return
      settled = true
      resolvePromise()
    },
    reject: (reason?: unknown) => {
      if (settled) return
      settled = true
      rejectPromise(reason ?? new Error('Conflict reload failed'))
    },
  }
}

export function beginPendingConflictReload(
  slot: PendingConflictReloadSlot,
  filePath: string,
): PendingConflictReload {
  const previous = slot.current
  if (previous) {
    slot.current = null
    previous.reject(new Error('Conflict reload superseded'))
  }
  const next = createPendingConflictReload(filePath)
  slot.current = next
  return next
}

export function resolvePendingConflictReload(
  slot: PendingConflictReloadSlot,
  filePath: string,
  onBeforeResolve?: () => void,
): boolean {
  const pending = slot.current
  if (!pending || pending.filePath !== filePath) return false
  slot.current = null
  try {
    onBeforeResolve?.()
  } catch (error) {
    pending.reject(error)
    throw error
  }
  pending.resolve()
  return true
}

export function rejectPendingConflictReload(
  slot: PendingConflictReloadSlot,
  filePath: string,
  reason: unknown,
): boolean {
  const pending = slot.current
  if (!pending || pending.filePath !== filePath) return false
  slot.current = null
  pending.reject(reason)
  return true
}

export function cancelPendingConflictReload(
  slot: PendingConflictReloadSlot,
  options?: {
    preserveFilePath?: string
    reason?: string
  },
): boolean {
  const pending = slot.current
  if (!pending) return false
  if (options?.preserveFilePath !== undefined && pending.filePath === options.preserveFilePath) {
    return false
  }
  slot.current = null
  pending.reject(new Error(options?.reason ?? 'Conflict reload cancelled'))
  return true
}
