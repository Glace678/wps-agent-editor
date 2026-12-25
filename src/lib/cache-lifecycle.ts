import { getCacheIdleTtlMs } from './memory-tier'

export interface CacheEvictionParticipant {
  readonly id: string
  /** Evict entries not accessed within `maxAgeMs`. Returns count of evicted entries. */
  evictIdle: (maxAgeMs: number, now?: number) => number
  /** Clear all cached entries immediately (e.g. when the window becomes hidden). */
  clear: () => void
}

const participants = new Map<string, CacheEvictionParticipant>()

/**
 * Registers a cache module for idle TTL sweeps and `document.visibilitychange`
 * eviction without forcing the app shell to statically import heavy editor chunks.
 */
export function registerCacheEvictionParticipant(
  participant: CacheEvictionParticipant,
): () => void {
  participants.set(participant.id, participant)
  return () => {
    if (participants.get(participant.id) === participant) {
      participants.delete(participant.id)
    }
  }
}

export function getRegisteredCacheParticipantIds(): string[] {
  return [...participants.keys()]
}

export function evictIdleCaches(
  maxAgeMs: number = getCacheIdleTtlMs(),
  now: number = Date.now(),
): number {
  let evicted = 0
  for (const participant of participants.values()) {
    try {
      evicted += participant.evictIdle(maxAgeMs, now)
    } catch (error) {
      console.error(`[cache-lifecycle] idle eviction failed for ${participant.id}:`, error)
    }
  }
  return evicted
}

export function clearAllRegisteredCaches(): void {
  for (const participant of participants.values()) {
    try {
      participant.clear()
    } catch (error) {
      console.error(`[cache-lifecycle] clear failed for ${participant.id}:`, error)
    }
  }
}

export interface CacheVisibilityLifecycleOptions {
  /** Override the idle TTL in ms (defaults to tier-scaled `getCacheIdleTtlMs()`). */
  idleTtlMs?: number
  /** Interval between background idle sweeps in ms (default: 60s). */
  sweepIntervalMs?: number
  /**
   * Delay after `document.visibilityState === 'hidden'` before clearing caches.
   * Defaults to 0 (immediate eviction when minimized/hidden).
   */
  hiddenEvictDelayMs?: number
}

/**
 * Installs `document.visibilitychange` and periodic idle TTL eviction hooks.
 * Safe to call in SSR/Node environments where `document` may be undefined.
 */
export function installCacheVisibilityLifecycle(
  options: CacheVisibilityLifecycleOptions = {},
): () => void {
  const sweepIntervalMs = Math.max(1_000, options.sweepIntervalMs ?? 60_000)
  const hiddenEvictDelayMs = Math.max(0, options.hiddenEvictDelayMs ?? 0)
  let hiddenTimer: ReturnType<typeof setTimeout> | null = null

  const cancelHiddenTimer = () => {
    if (hiddenTimer !== null) {
      clearTimeout(hiddenTimer)
      hiddenTimer = null
    }
  }

  const onVisibilityChange = () => {
    if (typeof document === 'undefined') return
    if (document.visibilityState === 'hidden') {
      cancelHiddenTimer()
      if (hiddenEvictDelayMs === 0) {
        clearAllRegisteredCaches()
      } else {
        hiddenTimer = setTimeout(() => {
          hiddenTimer = null
          if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
            clearAllRegisteredCaches()
          }
        }, hiddenEvictDelayMs)
      }
    } else {
      cancelHiddenTimer()
    }
  }

  if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
    document.addEventListener('visibilitychange', onVisibilityChange)
  }

  const sweepTimer = setInterval(() => {
    const ttlMs = options.idleTtlMs ?? getCacheIdleTtlMs()
    evictIdleCaches(ttlMs, Date.now())
  }, sweepIntervalMs)
  if (typeof sweepTimer === 'object' && sweepTimer !== null && 'unref' in sweepTimer) {
    ;(sweepTimer as { unref?: () => void }).unref?.()
  }

  return () => {
    cancelHiddenTimer()
    clearInterval(sweepTimer)
    if (typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
      document.removeEventListener('visibilitychange', onVisibilityChange)
    }
  }
}
