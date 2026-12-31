import { registerCacheEvictionParticipant } from '../../lib/cache-lifecycle'

export const SUPERDOC_MEASUREMENT_CACHE_PARTICIPANT_ID = 'superdocMeasurementCaches'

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
let activeWordEditorSessionCount = 0
let superdocMeasurementCacheCleaner: (() => void) | null = null

function clearBoundSuperdocMeasurementCaches(): void {
  if (superdocMeasurementCacheCleaner !== null) {
    superdocMeasurementCacheCleaner()
  }
}

/**
 * Binds the lazily imported SuperDoc `clearSuperdocMeasurementCaches()` entry
 * without forcing `word-cache-lifecycle.ts` to statically pull `superdoc` into
 * the initial bundle graph.
 */
export function bindSuperdocMeasurementCacheCleaner(cleaner: (() => void) | null): void {
  superdocMeasurementCacheCleaner = cleaner
}

export function getActiveWordEditorSessionCount(): number {
  return activeWordEditorSessionCount
}

/**
 * Tracks a mounted `WordEditor` instance for SuperDoc module-level measurement
 * caches. Same-kind Word tab switches keep `<WordEditor>` mounted so caches
 * stay warm; cross-kind unmounts and closing all Word tabs drop the active
 * count to 0 and immediately reclaim SuperDoc measurement caches while keeping
 * the module-level `cache-lifecycle.ts` participant registered.
 */
export function retainWordEditorMeasurementSession(): () => void {
  activeWordEditorSessionCount += 1
  let released = false
  return () => {
    if (released) {
      return
    }
    released = true
    activeWordEditorSessionCount = Math.max(0, activeWordEditorSessionCount - 1)
    if (activeWordEditorSessionCount === 0) {
      clearBoundSuperdocMeasurementCaches()
    }
  }
}

registerCacheEvictionParticipant({
  id: SUPERDOC_MEASUREMENT_CACHE_PARTICIPANT_ID,
  evictIdle: () => {
    if (activeWordEditorSessionCount === 0) {
      clearBoundSuperdocMeasurementCaches()
    }
    return 0
  },
  clear: () => {
    clearBoundSuperdocMeasurementCaches()
  },
})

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
