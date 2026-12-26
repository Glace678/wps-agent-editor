import { desktopApi } from '@/platform'
import type { ProviderDefinition } from '@/types/provider'

const CATALOG_TTL_MS = 60_000

let cachedCatalog: ProviderDefinition[] | null = null
let cachedCatalogAt = 0
let inFlightCatalog: Promise<ProviderDefinition[]> | null = null
let catalogGeneration = 0

interface ProviderEntry {
  provider: ProviderDefinition | null
  fetchedAt: number
}

const providerByIdCache = new Map<string, ProviderEntry>()
const inFlightProviderById = new Map<string, Promise<ProviderDefinition | null>>()
const providerRequestSeq = new Map<string, number>()

function isFresh(timestamp: number): boolean {
  return Date.now() - timestamp < CATALOG_TTL_MS
}

export function getCachedProviderCatalog(): ProviderDefinition[] | null {
  if (cachedCatalog && isFresh(cachedCatalogAt)) return cachedCatalog
  return null
}

export function getCachedProvider(providerId: string): ProviderDefinition | null {
  if (!providerId) return null
  const entry = providerByIdCache.get(providerId)
  if (entry && isFresh(entry.fetchedAt)) return entry.provider
  if (cachedCatalog && isFresh(cachedCatalogAt)) {
    const found = cachedCatalog.find((item) => item.id === providerId) ?? null
    providerByIdCache.set(providerId, { provider: found, fetchedAt: cachedCatalogAt })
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
    inFlightProviderById.clear()
  }

  const generation = catalogGeneration
  const request = desktopApi.providers.list()
    .then((list) => {
      if (generation === catalogGeneration) {
        const now = Date.now()
        cachedCatalog = list
        cachedCatalogAt = now
        providerByIdCache.clear()
        for (const provider of list) {
          providerByIdCache.set(provider.id, { provider, fetchedAt: now })
        }
      }
      return list
    })
    .finally(() => {
      if (inFlightCatalog === request) inFlightCatalog = null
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
    const entry = providerByIdCache.get(providerId)
    if (entry && isFresh(entry.fetchedAt)) return Promise.resolve(entry.provider)
    const cached = getCachedProvider(providerId)
    if (cached) return Promise.resolve(cached)
    const inFlight = inFlightProviderById.get(providerId)
    if (inFlight) return inFlight
  }

  const generation = catalogGeneration
  const requestSeq = (providerRequestSeq.get(providerId) ?? 0) + 1
  providerRequestSeq.set(providerId, requestSeq)
  const request = desktopApi.providers.get(providerId)
    .then((provider) => {
      if (generation === catalogGeneration && providerRequestSeq.get(providerId) === requestSeq) {
        providerByIdCache.set(providerId, { provider, fetchedAt: Date.now() })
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

export function invalidateProviderCatalog(): void {
  catalogGeneration += 1
  cachedCatalog = null
  cachedCatalogAt = 0
  inFlightCatalog = null
  providerByIdCache.clear()
  inFlightProviderById.clear()
  providerRequestSeq.clear()
}
