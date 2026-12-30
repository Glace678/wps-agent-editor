import type { GrantedPath } from '@/types/desktop-api'
import { pathKey } from '@/lib/path'

export type GrantUse = 'browse' | 'document'
type PathGrants = Partial<Record<GrantUse, string>>

export const MAX_CACHED_GRANTS = 2048

const grantsByPath = new Map<string, PathGrants>()
let grantRegistryVersion = 0
const grantListeners = new Set<() => void>()

function notifyGrantListeners(): void {
  grantRegistryVersion += 1
  for (const listener of grantListeners) {
    listener()
  }
}

export function getFileGrantVersion(): number {
  return grantRegistryVersion
}

export function subscribeFileGrants(listener: () => void): () => void {
  grantListeners.add(listener)
  return () => {
    grantListeners.delete(listener)
  }
}

function touchGrant(key: string, grants: PathGrants): void {
  grantsByPath.delete(key)
  grantsByPath.set(key, grants)
}

function parentGrantKey(key: string): string | null {
  if (!key || key === '/' || /^[a-z]:\/$/i.test(key)) return null
  if (key.startsWith('//')) {
    const shareSlash = key.indexOf('/', 2)
    if (shareSlash < 0) return null
    const lastSlash = key.lastIndexOf('/')
    if (lastSlash <= shareSlash) return null
    return key.slice(0, lastSlash)
  }
  const lastSlash = key.lastIndexOf('/')
  if (lastSlash < 0) return null
  if (lastSlash === 0) return '/'
  const parent = key.slice(0, lastSlash)
  return /^[a-z]:$/i.test(parent) ? `${parent}/` : parent
}

function refreshExistingAncestors(key: string): void {
  let parent = parentGrantKey(key)
  while (parent !== null) {
    const parentGrants = grantsByPath.get(parent)
    if (parentGrants) {
      touchGrant(parent, parentGrants)
    }
    parent = parentGrantKey(parent)
  }
}

function isStrictDescendant(ancestorKey: string, candidateKey: string): boolean {
  if (candidateKey === ancestorKey) return false
  if (ancestorKey === '/') {
    return candidateKey.startsWith('/') && !candidateKey.startsWith('//')
  }
  const prefix = ancestorKey.endsWith('/') ? ancestorKey : `${ancestorKey}/`
  return candidateKey.startsWith(prefix)
}

function hasCachedDescendants(candidateKey: string): boolean {
  for (const existingKey of grantsByPath.keys()) {
    if (isStrictDescendant(candidateKey, existingKey)) return true
  }
  return false
}

function evictIfNeeded(): void {
  while (grantsByPath.size > MAX_CACHED_GRANTS) {
    let leafBrowseVictim: string | undefined
    let ancestorBrowseVictim: string | undefined
    for (const [candidateKey, candidateGrants] of grantsByPath) {
      if (candidateGrants.document) continue
      if (!hasCachedDescendants(candidateKey)) {
        leafBrowseVictim = candidateKey
        break
      }
      if (ancestorBrowseVictim === undefined) {
        ancestorBrowseVictim = candidateKey
      }
    }
    const victimKey =
      leafBrowseVictim ?? ancestorBrowseVictim ?? grantsByPath.keys().next().value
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
    refreshExistingAncestors(key)
    touchGrant(key, grants)
    return
  }
  const previousGrant = grants[use]
  if (use === 'document' && grants.browse === grant.grantId) delete grants.browse
  grants[use] = grant.grantId
  refreshExistingAncestors(key)
  touchGrant(key, grants)
  evictIfNeeded()
  if (previousGrant !== grant.grantId) {
    notifyGrantListeners()
  }
}

export function getFileGrantId(path: string): string | undefined {
  const key = pathKey(path)
  const grants = grantsByPath.get(key)
  if (!grants) return undefined
  refreshExistingAncestors(key)
  touchGrant(key, grants)
  return grants.document ?? grants.browse
}

// Closing the last tab drops its document ticket without breaking a still-visible
// sidebar row. Deletion/rename, in contrast, invalidates the entire cache entry.
export function releaseDocumentGrant(path: string): void {
  const key = pathKey(path)
  const grants = grantsByPath.get(key)
  if (!grants) return
  const hadDocument = grants.document !== undefined
  if (grants.browse) delete grants.document
  else grantsByPath.delete(key)
  if (hadDocument) {
    notifyGrantListeners()
  }
}

export function forgetFileGrant(path: string): void {
  const key = pathKey(path)
  if (!key) return
  let removed = grantsByPath.delete(key)
  for (const candidateKey of grantsByPath.keys()) {
    if (isStrictDescendant(key, candidateKey)) {
      grantsByPath.delete(candidateKey)
      removed = true
    }
  }
  if (removed) {
    notifyGrantListeners()
  }
}
