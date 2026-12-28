import type { FileStatInfo } from '@/types/file'

type Target = { action: 'write'; path: string } | { action: 'reload' } | { action: 'cancelled' } | { action: 'stale' }
interface SaveTarget {
  path: string
  signed: boolean
  baseline: Pick<FileStatInfo, 'size' | 'modifiedAt'> | null
  current: () => boolean
  stat: (path: string) => Promise<Pick<FileStatInfo, 'size' | 'modifiedAt'> & { exists?: boolean }>
  warnSigned: () => void | Promise<void>
  confirmReload: () => boolean | Promise<boolean>
  chooseCopy: () => Promise<string | null>
}

/** A late stat or dialog result belongs to its original PDF, never the newly focused one. */
export async function resolvePdfSaveTarget(options: SaveTarget): Promise<Target> {
  const { path, signed, baseline, current, stat, warnSigned, confirmReload, chooseCopy } = options
  if (!current()) return { action: 'stale' }
  let copy = signed
  if (signed) {
    await warnSigned()
    if (!current()) return { action: 'stale' }
  }
  else if (baseline) {
    const latest = await stat(path)
    if (!current()) return { action: 'stale' }
    if (latest.exists === false) {
      copy = true
    } else if (latest.size !== baseline.size || latest.modifiedAt !== baseline.modifiedAt) {
      if (await confirmReload()) return { action: 'reload' }
      copy = true
    }
  }
  if (!copy) return { action: 'write', path }
  const destination = await chooseCopy()
  if (!current()) return { action: 'stale' }
  return destination ? { action: 'write', path: destination } : { action: 'cancelled' }
}
