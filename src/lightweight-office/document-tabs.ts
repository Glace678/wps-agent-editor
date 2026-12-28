/**
 * Pure helpers for multi-document tab order and navigation.
 */

export interface DocumentTabBase {
  id: string
}

export interface DocumentTabDisambiguationItem extends DocumentTabBase {
  name: string
  path?: string
}

const DEFAULT_MAX_DISAMBIGUATION_LENGTH = 28

function normalizePathForTab(rawPath: string): string {
  const trimmed = rawPath.trim()
  if (!trimmed) return ''
  const isUnc = /^(?:\\\\|\/\/)[^\\/]/.test(trimmed)
  const collapsed = trimmed.replace(/\\/g, '/').replace(/\/{2,}/g, '/')
  const withPrefix = isUnc ? `/${collapsed}` : collapsed
  if (withPrefix === '/' || /^[a-z]:\/$/i.test(withPrefix)) {
    return withPrefix
  }
  return withPrefix.replace(/\/+$/, '')
}

function isWindowsLikePath(normalizedPath: string): boolean {
  return /^[a-z]:(?:\/|$)/i.test(normalizedPath) || normalizedPath.startsWith('//')
}

function canonicalPathKey(normalizedPath: string): string {
  return isWindowsLikePath(normalizedPath) ? normalizedPath.toLowerCase() : normalizedPath
}

function extractParentSegments(rawPath: string): string[] {
  const normalized = normalizePathForTab(rawPath)
  if (!normalized) return []
  const segments = normalized.split('/').filter(Boolean)
  if (segments.length <= 1) {
    return normalized.startsWith('/') && segments.length === 1 ? ['/'] : []
  }
  return segments.slice(0, -1)
}

function truncateDisambiguation(label: string, maxLength: number): string {
  if (maxLength <= 0 || label.length <= maxLength) return label
  if (maxLength === 1) return '…'
  return `${label.slice(0, maxLength - 1)}…`
}

/**
 * Extract the parent directory of a POSIX or Windows file path while preserving
 * the original separator style. Returns null when the path has no parent directory.
 */
export function getParentDirectoryPath(filePath?: string | null): string | null {
  if (!filePath) return null
  const trimmed = filePath.trim()
  if (!trimmed) return null
  const stripped = trimmed === '/' || /^[a-z]:[\\/]$/i.test(trimmed)
    ? trimmed
    : trimmed.replace(/[\\/]+$/, '')
  const lastSlash = stripped.lastIndexOf('/')
  const lastBackslash = stripped.lastIndexOf('\\')
  const lastSep = Math.max(lastSlash, lastBackslash)
  if (lastSep < 0) return null
  if (lastSep === 0) return stripped[0]
  if (lastSep === 2 && /^[a-z]:[\\/]/i.test(stripped)) {
    return stripped.slice(0, 3)
  }
  return stripped.slice(0, lastSep)
}

/**
 * Compute shortest distinguishing parent-directory suffixes for tabs that share
 * the same filename (case-insensitive) across distinct paths.
 * Returns an empty record when there are no same-name conflicts.
 */
export function computeTabDisambiguations<T extends DocumentTabDisambiguationItem>(
  tabs: readonly T[],
  maxLength = DEFAULT_MAX_DISAMBIGUATION_LENGTH,
): Record<string, string> {
  if (tabs.length < 2) return {}

  const groups = new Map<string, T[]>()
  for (const tab of tabs) {
    const key = tab.name.trim().toLowerCase()
    if (!key) continue
    let bucket = groups.get(key)
    if (!bucket) {
      bucket = []
      groups.set(key, bucket)
    }
    bucket.push(tab)
  }

  const result: Record<string, string> = {}

  for (const group of groups.values()) {
    if (group.length < 2) continue

    const entries = group.map((tab) => {
      const normalized = tab.path ? normalizePathForTab(tab.path) : ''
      const parentSegments = tab.path ? extractParentSegments(tab.path) : []
      const windowsLike = isWindowsLikePath(normalized)
      const canonicalPath = normalized ? canonicalPathKey(normalized) : ''
      const canonicalParent = parentSegments.length > 0
        ? (windowsLike ? parentSegments.join('/').toLowerCase() : parentSegments.join('/'))
        : ''
      return {
        tab,
        parentSegments,
        windowsLike,
        canonicalPath,
        canonicalParent,
      }
    })

    const distinctPaths = new Set(entries.map((entry) => entry.canonicalPath).filter(Boolean))
    if (distinctPaths.size < 2) continue

    const rawSlices = entries.map((entry) => {
      const segs = entry.parentSegments
      if (segs.length === 0) return null

      let chosenDepth = segs.length
      for (let depth = 1; depth <= segs.length; depth++) {
        const candidateRaw = segs.slice(-depth).join('/')
        const candidateKey = entry.windowsLike ? candidateRaw.toLowerCase() : candidateRaw
        let collides = false
        for (const other of entries) {
          if (other.canonicalParent === entry.canonicalParent) continue
          if (other.parentSegments.length === 0) continue
          const otherRaw = other.parentSegments.slice(-depth).join('/')
          const otherKey = other.windowsLike ? otherRaw.toLowerCase() : otherRaw
          if (otherKey === candidateKey) {
            collides = true
            break
          }
        }
        if (!collides) {
          chosenDepth = depth
          break
        }
      }
      return segs.slice(-chosenDepth)
    })

    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i]
      const slice = rawSlices[i]
      if (!slice || slice.length === 0) continue

      let label = slice.join('/')
      if (slice.length > 2) {
        const compacted = `${slice[0]}/…/${slice[slice.length - 1]}`
        const compactedKey = entry.windowsLike ? compacted.toLowerCase() : compacted
        let compactCollides = false
        for (let j = 0; j < entries.length; j++) {
          if (entries[j].canonicalParent === entry.canonicalParent) continue
          const otherSlice = rawSlices[j]
          if (!otherSlice || otherSlice.length === 0) continue
          const otherCandidate = otherSlice.length > 2
            ? `${otherSlice[0]}/…/${otherSlice[otherSlice.length - 1]}`
            : otherSlice.join('/')
          const otherKey = entries[j].windowsLike ? otherCandidate.toLowerCase() : otherCandidate
          if (otherKey === compactedKey) {
            compactCollides = true
            break
          }
        }
        if (!compactCollides) {
          label = compacted
        }
      }

      result[entry.tab.id] = truncateDisambiguation(label, maxLength)
    }
  }

  return result
}

/** Move the tab with fromId so it sits at the index of toId (before/after by target index). */
export function reorderTabsById<T extends DocumentTabBase>(
  items: readonly T[],
  fromId: string,
  toId: string,
): T[] {
  if (fromId === toId) return [...items]
  const from = items.findIndex((item) => item.id === fromId)
  const to = items.findIndex((item) => item.id === toId)
  if (from < 0 || to < 0) return [...items]
  const next = [...items]
  const [moved] = next.splice(from, 1)
  next.splice(to, 0, moved)
  return next
}

/** Circular next/previous index for tab switching (Ctrl+Tab family). */
export function tabIndexByOffset(
  length: number,
  currentIndex: number,
  offset: 1 | -1,
): number {
  if (length <= 0) return -1
  if (currentIndex < 0) return 0
  return (currentIndex + offset + length) % length
}

function findTabIndex<T extends DocumentTabBase>(tabs: readonly T[], id: string): number {
  for (let i = 0; i < tabs.length; i++) {
    if (tabs[i].id === id) return i
  }
  return -1
}

/**
 * Calculate horizontal translation for tab displacement animation during drag-and-drop reordering.
 * When dragging a tab across others, unaffected tabs remain at 0, while tabs between from and to
 * smoothly shift left or right to open a slot for the incoming tab.
 */
export function getTabTransformX<T extends DocumentTabBase>(
  tabId: string,
  tabIndex: number,
  draggingId: string | null,
  dropTargetId: string | null,
  tabs: readonly T[],
  tabWidths: Record<string, number>,
  gap = 4,
  precomputedFromIndex?: number,
  precomputedTargetIndex?: number,
): number {
  if (!draggingId || !dropTargetId || draggingId === dropTargetId) return 0
  // The dragged tab itself doesn't translate horizontally in the track because the user is holding it
  if (tabId === draggingId) return 0
  const fromIndex = precomputedFromIndex ?? findTabIndex(tabs, draggingId)
  const targetIndex = precomputedTargetIndex ?? findTabIndex(tabs, dropTargetId)
  if (fromIndex === -1 || targetIndex === -1) return 0

  if (fromIndex < targetIndex) {
    // Dragging forward (to the right): tabs between fromIndex and targetIndex shift left
    if (tabIndex > fromIndex && tabIndex <= targetIndex) {
      return -((tabWidths[draggingId] || 120) + gap)
    }
  } else if (fromIndex > targetIndex) {
    // Dragging backward (to the left): tabs between targetIndex and fromIndex shift right
    if (tabIndex >= targetIndex && tabIndex < fromIndex) {
      return (tabWidths[draggingId] || 120) + gap
    }
  }

  return 0
}

