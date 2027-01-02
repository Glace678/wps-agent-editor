import { registerCacheEvictionParticipant } from '../../lib/cache-lifecycle'

export interface WordEditorCacheEvictionOptions {
  filePath: string
  isReady: () => boolean
  isDirty: () => boolean
  isSaving: () => boolean
  hasPendingConflictReload: () => boolean
  isAgentMutating: () => boolean
  hasCachedOriginalFile: () => boolean
  releaseOriginalFile: () => void
}

let nextWordEditorCacheParticipantSeq = 0

/**
 * Registers a WordEditor instance with `cache-lifecycle.ts` so hidden-window
 * eviction can safely release the cached original DOCX `File` reference once
 * the document is ready, clean, and has no in-flight save, conflict reload, or
 * agent mutation.
 */
export function registerWordEditorCacheEviction(
  options: WordEditorCacheEvictionOptions,
): () => void {
  nextWordEditorCacheParticipantSeq += 1
  const participantId = `wordEditor:${nextWordEditorCacheParticipantSeq}:${options.filePath}`

  const canReleaseOriginalFile = (): boolean => {
    if (!options.isReady()) {
      return false
    }
    if (options.isDirty()) {
      return false
    }
    if (options.isSaving()) {
      return false
    }
    if (options.hasPendingConflictReload()) {
      return false
    }
    if (options.isAgentMutating()) {
      return false
    }
    return options.hasCachedOriginalFile()
  }

  return registerCacheEvictionParticipant({
    id: participantId,
    evictIdle: () => 0,
    clear: () => {
      if (canReleaseOriginalFile()) {
        options.releaseOriginalFile()
      }
    },
  })
}

let superdocMeasurementCacheClearer: (() => void) | null = null
let superdocMeasurementCacheParticipantCount = 0
let unregisterSuperdocMeasurementCache: (() => void) | null = null

/**
 * Registers the SuperDoc module-level measurement cache clearer with
 * `cache-lifecycle.ts` under the shared `superdoc-measurement-cache` id so
 * hidden-window eviction (after `DEFAULT_HIDDEN_EVICT_DELAY_MS`) reclaims
 * text/font/table measurement caches even while a Word tab remains open.
 * Reference-counted so unmounting one of several concurrent WordEditors never
 * unregisters the shared participant prematurely.
 */
export function registerSuperDocMeasurementCacheEviction(
  clearFn: () => void,
): () => void {
  superdocMeasurementCacheClearer = clearFn
  superdocMeasurementCacheParticipantCount += 1
  if (unregisterSuperdocMeasurementCache === null) {
    unregisterSuperdocMeasurementCache = registerCacheEvictionParticipant({
      id: 'superdoc-measurement-cache',
      evictIdle: () => 0,
      clear: () => {
        superdocMeasurementCacheClearer?.()
      },
    })
  }
  let released = false
  return () => {
    if (released) {
      return
    }
    released = true
    superdocMeasurementCacheParticipantCount = Math.max(
      0,
      superdocMeasurementCacheParticipantCount - 1,
    )
    if (
      superdocMeasurementCacheParticipantCount === 0
      && unregisterSuperdocMeasurementCache !== null
    ) {
      const unregister = unregisterSuperdocMeasurementCache
      unregisterSuperdocMeasurementCache = null
      unregister()
    }
  }
}
