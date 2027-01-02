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
 * eviction can safely release both React-side and SuperDoc/Editor-side strong
 * references to the cached original DOCX `File` once the document is ready,
 * clean, and has no in-flight save, conflict reload, or agent mutation.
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
