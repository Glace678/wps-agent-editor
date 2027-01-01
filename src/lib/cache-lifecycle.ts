import {
  evictDesktopBackendIdleCaches,
  subscribeDesktopFileMutation,
} from '@/platform/desktop'
import { getCacheIdleTtlMs } from './memory-tier'
import { isWindowEffectivelyHidden, subscribeWindowOccluded, syncWindowHiddenAttribute } from './window-events'

export const DEFAULT_HIDDEN_EVICT_DELAY_MS = 120_000

export type FileMutationListener = (filePath: string) => void

const fileMutationListeners = new Set<FileMutationListener>()

/**
 * Registers a callback invoked when a file is mutated (renamed, deleted, or
 * restored from history) via the desktop platform layer, avoiding circular
 * imports between `src/platform/desktop.ts` and editor cache modules.
 */
export function onFileMutation(listener: FileMutationListener): () => void {
  fileMutationListeners.add(listener)
  return () => {
    fileMutationListeners.delete(listener)
  }
}

export function notifyFileMutated(filePath: string): void {
  if (!filePath) return
  for (const listener of [...fileMutationListeners]) {
    try {
      listener(filePath)
    } catch (error) {
      console.error('[cache-lifecycle] file mutation listener failed:', error)
    }
  }
}

export interface CacheEvictionParticipant {
  readonly id: string
  /** Evict entries not accessed within `maxAgeMs`. Returns count of evicted entries. */
  evictIdle: (maxAgeMs: number, now?: number) => number
  /** Clear all cached entries immediately (e.g. after the window stays hidden). */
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

export type BackendIdleCacheEvictor = () => Promise<unknown> | void

let backendIdleCacheEvictor: BackendIdleCacheEvictor | null = null

/**
 * Registers the desktop backend idle cache eviction callback.
 * By default this module registers `evictDesktopBackendIdleCaches` from
 * `src/platform/desktop.ts` unidirectionally at module load time.
 */
export function setBackendIdleCacheEvictor(
  evictor: BackendIdleCacheEvictor | null,
): () => void {
  backendIdleCacheEvictor = evictor
  return () => {
    if (backendIdleCacheEvictor === evictor) {
      backendIdleCacheEvictor = null
    }
  }
}

subscribeDesktopFileMutation((filePath) => {
  notifyFileMutated(filePath)
})

setBackendIdleCacheEvictor(evictDesktopBackendIdleCaches)

function evictBackendIdleCaches(): void {
  const evictor = backendIdleCacheEvictor
  if (!evictor) return
  try {
    const result = evictor()
    if (result && typeof (result as PromiseLike<unknown>).then === 'function') {
      void Promise.resolve(result).catch((error: unknown) => {
        console.error('[cache-lifecycle] backend idle cache eviction failed:', error)
      })
    }
  } catch (error: unknown) {
    console.error('[cache-lifecycle] backend idle cache eviction failed:', error)
  }
}

export interface CacheVisibilityLifecycleOptions {
  /** Override the idle TTL in ms (defaults to tier-scaled `getCacheIdleTtlMs()`). */
  idleTtlMs?: number
  /** Interval between background idle sweeps in ms (default: 60s). */
  sweepIntervalMs?: number
  /**
   * Delay after the window becomes hidden or occluded before clearing caches.
   * Defaults to 120_000 ms (2 minutes) so quick Alt-Tab switches preserve warm caches.
   */
  hiddenEvictDelayMs?: number
}

/**
 * Installs `document.visibilitychange`, native window occlusion, and periodic
 * idle TTL eviction hooks (pausing background sweeps while hidden/occluded).
 *
 * Foreground periodic sweeps only run frontend TTL-based idle eviction
 * (`evictIdleCaches`); desktop backend eviction (`documents_evict_idle_caches`)
 * is invoked only after the window stays hidden/occluded past
 * `hiddenEvictDelayMs`. While visible, Rust backend caches (`PrepareCache`,
 * `FontBytesCache`, `DocumentIndexStore`, `attachment_cache`, and
 * `reference_cache`) rely on their bounded LRU budgets, file-mutation
 * invalidation, and window-close cleanup.
 *
 * Safe to call in SSR/Node environments where `document` may be undefined.
 */
export function installCacheVisibilityLifecycle(
  options: CacheVisibilityLifecycleOptions = {},
): () => void {
  const sweepIntervalMs = Math.max(1_000, options.sweepIntervalMs ?? 60_000)
  const hiddenEvictDelayMs = Math.max(0, options.hiddenEvictDelayMs ?? DEFAULT_HIDDEN_EVICT_DELAY_MS)
  let hiddenTimer: ReturnType<typeof setTimeout> | null = null
  let sweepTimer: ReturnType<typeof setInterval> | null = null

  const cancelHiddenTimer = () => {
    if (hiddenTimer !== null) {
      clearTimeout(hiddenTimer)
      hiddenTimer = null
    }
  }

  const stopSweepTimer = () => {
    if (sweepTimer !== null) {
      clearInterval(sweepTimer)
      sweepTimer = null
    }
  }

  const startSweepTimer = () => {
    if (sweepTimer !== null) return
    sweepTimer = setInterval(() => {
      const ttlMs = options.idleTtlMs ?? getCacheIdleTtlMs()
      evictIdleCaches(ttlMs, Date.now())
    }, sweepIntervalMs)
    if (typeof sweepTimer === 'object' && sweepTimer !== null && 'unref' in sweepTimer) {
      ;(sweepTimer as { unref?: () => void }).unref?.()
    }
  }

  const onVisibilityOrOcclusionChange = () => {
    syncWindowHiddenAttribute()
    if (isWindowEffectivelyHidden()) {
      stopSweepTimer()
      if (hiddenTimer !== null) return
      if (hiddenEvictDelayMs === 0) {
        clearAllRegisteredCaches()
        evictBackendIdleCaches()
      } else {
        hiddenTimer = setTimeout(() => {
          hiddenTimer = null
          if (isWindowEffectivelyHidden()) {
            clearAllRegisteredCaches()
            evictBackendIdleCaches()
          }
        }, hiddenEvictDelayMs)
        if (typeof hiddenTimer === 'object' && hiddenTimer !== null && 'unref' in hiddenTimer) {
          ;(hiddenTimer as { unref?: () => void }).unref?.()
        }
      }
    } else {
      cancelHiddenTimer()
      startSweepTimer()
    }
  }

  if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
    document.addEventListener('visibilitychange', onVisibilityOrOcclusionChange)
  }
  const unsubscribeOccluded = subscribeWindowOccluded(() => {
    onVisibilityOrOcclusionChange()
  })

  syncWindowHiddenAttribute()
  if (!isWindowEffectivelyHidden()) {
    startSweepTimer()
  }

  return () => {
    cancelHiddenTimer()
    stopSweepTimer()
    unsubscribeOccluded()
    if (typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
      document.removeEventListener('visibilitychange', onVisibilityOrOcclusionChange)
    }
  }
}
