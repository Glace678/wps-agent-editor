import type { GrantedPath } from '@/types/desktop-api'
import { pathKey } from '@/lib/path'

export type GrantUse = 'browse' | 'document'
type PathGrants = Partial<Record<GrantUse, string>>
const grantsByPath = new Map<string, PathGrants>()

export function registerFileGrant(grant: GrantedPath, use: GrantUse = 'browse'): void {
  if (!grant.path || !grant.grantId) return
  const key = pathKey(grant.path)
  // A recent/search refresh is not a new decision to open or save the document.
  // Keep the opaque grant the host already issued for that explicit action.
  const grants = grantsByPath.get(key) ?? {}
  // An external open may echo the same ticket; it is not a separate browse grant.
  if (use === 'browse' && grants.document === grant.grantId) return
  if (use === 'document' && grants.browse === grant.grantId) delete grants.browse
  grants[use] = grant.grantId
  grantsByPath.set(key, grants)
}

export function getFileGrantId(path: string): string | undefined {
  const grants = grantsByPath.get(pathKey(path))
  return grants?.document ?? grants?.browse
}

// Closing the last tab drops its document ticket without breaking a still-visible
// sidebar row. Deletion/rename, in contrast, invalidates the entire cache entry.
export function releaseDocumentGrant(path: string): void {
  const key = pathKey(path)
  const grants = grantsByPath.get(key)
  if (!grants) return
  if (grants.browse) delete grants.document
  else grantsByPath.delete(key)
}

export function forgetFileGrant(path: string): void {
  grantsByPath.delete(pathKey(path))
}
