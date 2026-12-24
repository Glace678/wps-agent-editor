import type { GrantedPath } from '@/types/desktop-api'
import { pathKey } from '@/lib/path'

export type GrantUse = 'browse' | 'document'
const grantsByPath = new Map<string, { id: string; use: GrantUse }>()

export function registerFileGrant(grant: GrantedPath, use: GrantUse = 'browse'): void {
  if (!grant.path || !grant.grantId) return
  const key = pathKey(grant.path)
  // A recent/search refresh is not a new decision to open or save the document.
  // Keep the opaque grant the host already issued for that explicit action.
  if (use === 'browse' && grantsByPath.get(key)?.use === 'document') return
  grantsByPath.set(key, { id: grant.grantId, use })
}

export function getFileGrantId(path: string): string | undefined {
  return grantsByPath.get(pathKey(path))?.id
}

export function forgetFileGrant(path: string): void {
  grantsByPath.delete(pathKey(path))
}
