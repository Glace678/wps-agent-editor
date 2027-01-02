type Target = { action: 'write'; path: string } | { action: 'cancelled' } | { action: 'stale' }
interface SaveTarget {
  path: string
  signed: boolean
  current: () => boolean
  warnSigned: () => void | Promise<void>
  chooseCopy: () => Promise<string | null>
}

/** A late dialog result belongs to its original PDF, never the newly focused one. */
export async function resolvePdfSaveTarget(options: SaveTarget): Promise<Target> {
  const { path, signed, current, warnSigned, chooseCopy } = options
  if (!current()) {
    return { action: 'stale' }
  }
  if (!signed) {
    return { action: 'write', path }
  }
  await warnSigned()
  if (!current()) {
    return { action: 'stale' }
  }
  const destination = await chooseCopy()
  if (!current()) {
    return { action: 'stale' }
  }
  return destination ? { action: 'write', path: destination } : { action: 'cancelled' }
}
