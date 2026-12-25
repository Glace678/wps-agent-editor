import type { GrantedPath } from '@/types/desktop-api'
import { pathKey } from '@/lib/path'

export type GrantUse = 'browse' | 'document'
type PathGrants = Partial<Record<GrantUse, string>>

// Matches MAX_CHILD_GRANTS_PER_OWNER in src-tauri/src/files/access.rs.
export const MAX_CACHED_GRANTS = 2048

const grantsByPath = new Map<string, PathGrants>()

function touchGrant(key: string, grants: PathGrants): void {
  grantsByPath.delete(key)
  grantsByPath.set(key, grants)
}

function evictIfNeeded(): void {
  while (grantsByPath.size > MAX_CACHED_GRANTS) {
    let victimKey: string | undefined
    for (const [candidateKey, candidateGrants] of grantsByPath) {
      if (!candidateGrants.document) {
        victimKey = candidateKey
        break
      }
    }
    if (victimKey === undefined) {
      victimKey = grantsByPath.keys().next().value
    }
    if (victimKey === undefined) break
    grantsByPath.delete(victimKey)
  }
}

export function registerFileGrant(grant: GrantedPath, use: GrantUse = 'browse'): void {
  if (!grant.path || !grant.grantId) return
  const key = pathKey(grant.path)
  // A recent/search refresh is not a new decision to open or save the document.
  // Keep the opaque grant the host already issued for that explicit action.
  const grants = grantsByPath.get(key) ?? {}
  // An external open may echo the same ticket; it is not a separate browse grant.
  if (use === 'browse' && grants.document === grant.grantId) {
    touchGrant(key, grants)
    return
  }
  grants[use] = grant.grantId
  touchGrant(key, grants)
  evictIfNeeded()
}

export function getFileGrantId(path: string): string | undefined {
  const key = pathKey(path)
  const grants = grantsByPath.get(key)
  if (!grants) return undefined
  touchGrant(key, grants)
  return grants.document ?? grants.browse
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
  const key = pathKey(path)
  if (!key) return
  grantsByPath.delete(key)
  if (key === '/') {
    for (const candidateKey of grantsByPath.keys()) {
      if (candidateKey.startsWith('/') && !candidateKey.startsWith('//')) {
        grantsByPath.delete(candidateKey)
      }
    }
    return
  }
  const prefix = key.endsWith('/') ? key : `${key}/`
  for (const candidateKey of grantsByPath.keys()) {
    if (candidateKey.startsWith(prefix)) {
      grantsByPath.delete(candidateKey)
    }
  }
}

export function invalidateFileGrant(path: string, grantId?: string): void {
  const key = pathKey(path)
  const grants = grantsByPath.get(key)
  if (!grants) return
  if (grantId === undefined) {
    grantsByPath.delete(key)
    return
  }
  if (grants.document === grantId) delete grants.document
  if (grants.browse === grantId) delete grants.browse
  if (!grants.document && !grants.browse) {
    grantsByPath.delete(key)
  }
}
