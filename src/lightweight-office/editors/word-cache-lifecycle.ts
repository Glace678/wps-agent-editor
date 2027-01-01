import { registerCacheEvictionParticipant } from '../../lib/cache-lifecycle'
import { getWordDetachedPageCacheCapacity } from '../../lib/memory-tier'

export interface WordEditorCacheEvictionOptions {
  filePath: string
  isReady: () => boolean
  isDirty: () => boolean
  isSaving: () => boolean
  hasPendingConflictReload: () => boolean
  isAgentMutating: () => boolean
  hasCachedOriginalFile: () => boolean
  releaseOriginalFile: () => void
  clearDetachedPageCache?: () => number
  setMaxDetachedPageCacheSize?: (limit: number) => void
}

let nextWordEditorCacheParticipantSeq = 0

/**
 * Registers a WordEditor instance with `cache-lifecycle.ts` so idle sweeps and
 * hidden-window eviction release offscreen `DomPainter.detachedPageCache` DOM
 * trees and (when clean and idle) the cached original DOCX `File` reference.
 */
export function registerWordEditorCacheEviction(
  options: WordEditorCacheEvictionOptions,
): () => void {
  nextWordEditorCacheParticipantSeq += 1
  const participantId = `wordEditor:${nextWordEditorCacheParticipantSeq}:${options.filePath}`

  const syncDetachedPageCacheLimit = (): void => {
    options.setMaxDetachedPageCacheSize?.(getWordDetachedPageCacheCapacity())
  }

  const canClearDetachedPages = (): boolean => {
    if (!options.isReady()) {
      return false
    }
    if (options.isSaving()) {
      return false
    }
    if (options.isAgentMutating()) {
      return false
    }
    return true
  }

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

  syncDetachedPageCacheLimit()

  return registerCacheEvictionParticipant({
    id: participantId,
    evictIdle: () => {
      syncDetachedPageCacheLimit()
      if (!canClearDetachedPages()) {
        return 0
      }
      return options.clearDetachedPageCache?.() ?? 0
    },
    clear: () => {
      syncDetachedPageCacheLimit()
      if (canClearDetachedPages()) {
        options.clearDetachedPageCache?.()
      }
      if (canReleaseOriginalFile()) {
        options.releaseOriginalFile()
      }
    },
  })
}
