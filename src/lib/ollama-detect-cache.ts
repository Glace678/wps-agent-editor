import { onProviderCatalogMutated } from '@/platform/desktop'
import { registerCacheEvictionParticipant } from '@/lib/cache-lifecycle'

export const OLLAMA_DETECT_CACHE_TTL_MS = 30_000
export const OLLAMA_DETECT_NEGATIVE_CACHE_TTL_MS = 2_000
export const OLLAMA_DETECT_CACHE_MAX_ENTRIES = 32

export interface OllamaDetectResult {
  available: boolean
  models: string[]
}

interface OllamaDetectCacheEntry {
  value: OllamaDetectResult
  expiresAt: number
  lastAccessedAt: number
}

const ollamaDetectCache = new Map<string, OllamaDetectCacheEntry>()
const ollamaDetectInFlight = new Map<string, Promise<OllamaDetectResult>>()
let ollamaDetectGeneration = 0

function getOllamaCacheKey(api: string | undefined): string {
  return api ?? ''
}

function setCachedOllamaDetection(key: string, value: OllamaDetectResult, now: number): void {
  const ttlMs = value.available
    ? OLLAMA_DETECT_CACHE_TTL_MS
    : OLLAMA_DETECT_NEGATIVE_CACHE_TTL_MS
  ollamaDetectCache.delete(key)
  ollamaDetectCache.set(key, {
    value,
    expiresAt: now + ttlMs,
    lastAccessedAt: now,
  })
  while (ollamaDetectCache.size > OLLAMA_DETECT_CACHE_MAX_ENTRIES) {
    const oldestKey = ollamaDetectCache.keys().next().value
    if (oldestKey === undefined) {
      break
    }
    ollamaDetectCache.delete(oldestKey)
  }
}

export function getOllamaDetectCacheSize(): number {
  return ollamaDetectCache.size
}

export function getCachedOllamaDetection(api: string | undefined): OllamaDetectResult | null {
  const key = getOllamaCacheKey(api)
  const entry = ollamaDetectCache.get(key)
  if (!entry) {
    return null
  }
  const now = Date.now()
  if (entry.expiresAt <= now) {
    ollamaDetectCache.delete(key)
    return null
  }
  entry.lastAccessedAt = now
  ollamaDetectCache.delete(key)
  ollamaDetectCache.set(key, entry)
  return entry.value
}

export function detectOllamaWithCache(
  api: string | undefined,
  probe: () => Promise<OllamaDetectResult>,
): Promise<OllamaDetectResult> {
  const cached = getCachedOllamaDetection(api)
  if (cached) {
    return Promise.resolve(cached)
  }

  const key = getOllamaCacheKey(api)
  const existing = ollamaDetectInFlight.get(key)
  if (existing) {
    return existing
  }

  const generation = ollamaDetectGeneration
  const promise = probe()
    .then((result) => {
      const normalized: OllamaDetectResult = {
        available: Boolean(result?.available),
        models: Array.isArray(result?.models) ? result.models : [],
      }
      if (generation === ollamaDetectGeneration) {
        setCachedOllamaDetection(key, normalized, Date.now())
      }
      return normalized
    })
    .finally(() => {
      if (ollamaDetectInFlight.get(key) === promise) {
        ollamaDetectInFlight.delete(key)
      }
    })

  ollamaDetectInFlight.set(key, promise)
  return promise
}

export function evictIdleOllamaDetectCache(
  maxAgeMs: number,
  now: number = Date.now(),
): number {
  let evicted = 0
  for (const [key, entry] of [...ollamaDetectCache.entries()]) {
    if (entry.expiresAt <= now || now - entry.lastAccessedAt >= maxAgeMs) {
      ollamaDetectCache.delete(key)
      evicted += 1
    }
  }
  return evicted
}

export function invalidateOllamaDetectCache(): void {
  ollamaDetectGeneration += 1
  ollamaDetectCache.clear()
  ollamaDetectInFlight.clear()
}

onProviderCatalogMutated(invalidateOllamaDetectCache)

registerCacheEvictionParticipant({
  id: 'ollamaDetectCache',
  evictIdle: evictIdleOllamaDetectCache,
  clear: invalidateOllamaDetectCache,
})
