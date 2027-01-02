import { desktopApi } from '@/platform'
import { onProviderCatalogMutated } from '@/platform/desktop'
import { registerCacheEvictionParticipant } from '@/lib/cache-lifecycle'
import type { ProviderDefinition } from '@/types/provider'

const CATALOG_TTL_MS = 60_000

let cachedCatalog: ProviderDefinition[] | null = null
let cachedCatalogAt = 0
let cachedCatalogLastAccessedAt = 0
let cachedCatalogStartSeq = 0
let inFlightCatalog: Promise<ProviderDefinition[]> | null = null
let catalogGeneration = 0
let requestSequence = 0

interface ProviderEntry {
  provider: ProviderDefinition
  fetchedAt: number
  lastAccessedAt: number
  writtenAtSeq: number
}

const providerByIdCache = new Map<string, ProviderEntry>()
const inFlightProviderById = new Map<string, Promise<ProviderDefinition | null>>()
const providerRequestSeq = new Map<string, number>()
const providerLatestResolvedSeq = new Map<string, number>()

export type ProviderCatalogClearedReason = 'evict' | 'invalidate'
export type ProviderCatalogClearedListener = (reason: ProviderCatalogClearedReason) => void

const providerCatalogClearedListeners = new Set<ProviderCatalogClearedListener>()

export function subscribeProviderCatalogCleared(
  listener: ProviderCatalogClearedListener,
): () => void {
  providerCatalogClearedListeners.add(listener)
  return () => {
    providerCatalogClearedListeners.delete(listener)
  }
}

function notifyProviderCatalogCleared(reason: ProviderCatalogClearedReason): void {
  for (const listener of [...providerCatalogClearedListeners]) {
    try {
      listener(reason)
    } catch (error) {
      console.error('[provider-catalog-cache] cleared listener failed:', error)
    }
  }
}

function isFresh(timestamp: number, now: number = Date.now()): boolean {
  return now - timestamp < CATALOG_TTL_MS
}

export function getCachedProviderCatalog(): ProviderDefinition[] | null {
  const now = Date.now()
  if (cachedCatalog && isFresh(cachedCatalogAt, now)) {
    cachedCatalogLastAccessedAt = now
    return cachedCatalog
  }
  return null
}

export function getCachedProvider(providerId: string): ProviderDefinition | null {
  if (!providerId) return null
  const now = Date.now()
  const entry = providerByIdCache.get(providerId)
  if (entry && isFresh(entry.fetchedAt, now)) {
    entry.lastAccessedAt = now
    return entry.provider
  }
  if (cachedCatalog && isFresh(cachedCatalogAt, now)) {
    if ((providerLatestResolvedSeq.get(providerId) ?? 0) > cachedCatalogStartSeq) {
      return null
    }
    cachedCatalogLastAccessedAt = now
    const found = cachedCatalog.find((item) => item.id === providerId) ?? null
    if (found) {
      providerByIdCache.set(providerId, {
        provider: found,
        fetchedAt: cachedCatalogAt,
        lastAccessedAt: now,
        writtenAtSeq: cachedCatalogStartSeq,
      })
    }
    return found
  }
  return null
}

export function loadProviderCatalog(options?: { force?: boolean }): Promise<ProviderDefinition[]> {
  if (!options?.force) {
    const cached = getCachedProviderCatalog()
    if (cached) return Promise.resolve(cached)
    if (inFlightCatalog) return inFlightCatalog
  } else {
    catalogGeneration += 1
    cachedCatalog = null
    cachedCatalogAt = 0
    cachedCatalogLastAccessedAt = 0
    cachedCatalogStartSeq = 0
    providerByIdCache.clear()
    inFlightProviderById.clear()
    providerRequestSeq.clear()
    providerLatestResolvedSeq.clear()
  }

  const generation = catalogGeneration
  const catalogStartSeq = ++requestSequence
  const request = (options?.force ? desktopApi.providers.list(true) : desktopApi.providers.list())
    .then((list) => {
      if (generation === catalogGeneration) {
        const now = Date.now()
        if (list.length > 0) {
          cachedCatalog = list
          cachedCatalogAt = now
          cachedCatalogLastAccessedAt = now
          cachedCatalogStartSeq = catalogStartSeq
        } else {
          cachedCatalog = null
          cachedCatalogAt = 0
          cachedCatalogLastAccessedAt = 0
          cachedCatalogStartSeq = 0
        }
        for (const [providerId, entry] of [...providerByIdCache.entries()]) {
          if (entry.writtenAtSeq <= catalogStartSeq) {
            providerByIdCache.delete(providerId)
          }
        }
        for (const provider of list) {
          const existing = providerByIdCache.get(provider.id)
          if (existing && existing.writtenAtSeq > catalogStartSeq) continue
          if ((providerLatestResolvedSeq.get(provider.id) ?? 0) > catalogStartSeq) continue
          providerByIdCache.set(provider.id, {
            provider,
            fetchedAt: now,
            lastAccessedAt: now,
            writtenAtSeq: catalogStartSeq,
          })
        }
      }
      return list
    })
    .finally(() => {
      if (inFlightCatalog === request) {
        inFlightCatalog = null
      }
    })

  inFlightCatalog = request
  return request
}

export function loadProviderById(
  providerId: string,
  options?: { force?: boolean },
): Promise<ProviderDefinition | null> {
  if (!providerId) return Promise.resolve(null)
  if (!options?.force) {
    const cached = getCachedProvider(providerId)
    if (cached) return Promise.resolve(cached)
    const inFlight = inFlightProviderById.get(providerId)
    if (inFlight) return inFlight
  }

  const generation = catalogGeneration
  const requestSeq = ++requestSequence
  providerRequestSeq.set(providerId, requestSeq)
  const request = desktopApi.providers.get(providerId)
    .then((provider) => {
      if (generation === catalogGeneration && providerRequestSeq.get(providerId) === requestSeq) {
        providerLatestResolvedSeq.set(providerId, requestSeq)
        if (provider) {
          const now = Date.now()
          providerByIdCache.set(providerId, {
            provider,
            fetchedAt: now,
            lastAccessedAt: now,
            writtenAtSeq: requestSeq,
          })
        } else {
          providerByIdCache.delete(providerId)
          if (
            cachedCatalog
            && cachedCatalogStartSeq < requestSeq
            && cachedCatalog.some((item) => item.id === providerId)
          ) {
            const nextCatalog = cachedCatalog.filter((item) => item.id !== providerId)
            if (nextCatalog.length > 0) {
              cachedCatalog = nextCatalog
            } else {
              cachedCatalog = null
              cachedCatalogAt = 0
              cachedCatalogLastAccessedAt = 0
              cachedCatalogStartSeq = 0
            }
          }
        }
      }
      return provider
    })
    .finally(() => {
      if (inFlightProviderById.get(providerId) === request) {
        inFlightProviderById.delete(providerId)
      }
    })

  inFlightProviderById.set(providerId, request)
  return request
}

export function evictIdleProviderCatalogCache(
  maxAgeMs: number,
  now: number = Date.now(),
): number {
  let evicted = 0
  let catalogEvicted = false
  if (cachedCatalog !== null && now - cachedCatalogLastAccessedAt >= maxAgeMs) {
    cachedCatalog = null
    cachedCatalogAt = 0
    cachedCatalogLastAccessedAt = 0
    cachedCatalogStartSeq = 0
    evicted += 1
    catalogEvicted = true
  }
  for (const [providerId, entry] of [...providerByIdCache.entries()]) {
    if (now - entry.lastAccessedAt >= maxAgeMs) {
      providerByIdCache.delete(providerId)
      providerLatestResolvedSeq.delete(providerId)
      if (!inFlightProviderById.has(providerId)) {
        providerRequestSeq.delete(providerId)
      }
      evicted += 1
    }
  }
  if (catalogEvicted) {
    notifyProviderCatalogCleared('evict')
  }
  return evicted
}

export function invalidateProviderCatalog(): void {
  catalogGeneration += 1
  cachedCatalog = null
  cachedCatalogAt = 0
  cachedCatalogLastAccessedAt = 0
  cachedCatalogStartSeq = 0
  inFlightCatalog = null
  providerByIdCache.clear()
  inFlightProviderById.clear()
  providerRequestSeq.clear()
  providerLatestResolvedSeq.clear()
  notifyProviderCatalogCleared('invalidate')
}

onProviderCatalogMutated(invalidateProviderCatalog)

registerCacheEvictionParticipant({
  id: 'providerCatalogCache',
  evictIdle: evictIdleProviderCatalogCache,
  clear: invalidateProviderCatalog,
})
