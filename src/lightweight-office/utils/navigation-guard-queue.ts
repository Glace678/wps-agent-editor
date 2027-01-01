import { isSamePath, pathKey } from '@/lib/path'

export interface PendingNavigationDestination {
  destination: string | null
  key: string | null
  open: () => void
}

export interface PendingNavigationQueue {
  enqueue: (destination: string | null, open: () => void) => void
  drain: () => PendingNavigationDestination[]
  clear: () => void
  size: () => number
  peek: () => readonly PendingNavigationDestination[]
}

/**
 * Maintain a FIFO queue of intercepted document navigation destinations while
 * the active tab is dirty. Duplicate paths are collapsed by normalized
 * {@link pathKey} in their first-seen position so Save As synchronous retries
 * and duplicate batch entries do not open redundant tabs or prompts.
 */
export function createPendingNavigationQueue(): PendingNavigationQueue {
  const entries: PendingNavigationDestination[] = []

  return {
    enqueue(destination, open) {
      const key = destination !== null ? pathKey(destination) : null
      const existing = entries.find((item) => item.key === key)
      if (existing) {
        existing.destination = destination
        existing.open = open
        return
      }
      entries.push({ destination, key, open })
    },
    drain() {
      if (entries.length === 0) {
        return []
      }
      const snapshot = entries.slice()
      entries.length = 0
      return snapshot
    },
    clear() {
      entries.length = 0
    },
    size() {
      return entries.length
    },
    peek() {
      return entries.slice()
    },
  }
}

export interface GuardedNavigationTab {
  id: string
  path: string
  dirty: boolean
}

export interface NavigationGuardControllerOptions<TTab extends GuardedNavigationTab> {
  queue: PendingNavigationQueue
  getCurrentFile: () => string | null
  syncActiveDirty: () => void
  findTabByPath: (path: string) => TTab | undefined
  findTabById: (id: string) => TTab | undefined
  isOtherPromptOpen: () => boolean
  hasNavigationPrompt: () => boolean
  openNavigationPrompt: (tab: TTab, openQueued: () => void) => void
  openQueuedDestinations: () => void
  isDisposed: () => boolean
}

/**
 * Build the navigation guard handler registered with `registerDocumentNavigationGuard`.
 * Preserves synchronous Save As debounce via microtask re-check while queuing
 * distinct destinations in FIFO order instead of overwriting earlier requests.
 */
export function createDocumentNavigationGuardHandler<TTab extends GuardedNavigationTab>(
  options: NavigationGuardControllerOptions<TTab>,
): (destination: string | null, open: () => void) => boolean {
  let pendingRequest = 0

  return (destination, open) => {
    const path = options.getCurrentFile()
    if (!path || (destination !== null && isSamePath(path, destination))) {
      return false
    }
    options.syncActiveDirty()
    const active = options.findTabByPath(path)
    if (!active?.dirty) {
      return false
    }

    options.queue.enqueue(destination, open)
    const token = ++pendingRequest

    // Several binary editors first request a Save As destination and then
    // report save success synchronously. Re-check before showing a prompt.
    queueMicrotask(() => {
      if (options.isDisposed() || token !== pendingRequest) {
        return
      }
      const latestPath = options.getCurrentFile()
      if (!latestPath || !isSamePath(latestPath, path)) {
        if (!options.hasNavigationPrompt()) {
          options.queue.clear()
        }
        return
      }
      const current = options.findTabById(active.id)
      if (!current?.dirty) {
        options.openQueuedDestinations()
      } else if (!options.isOtherPromptOpen() && !options.hasNavigationPrompt()) {
        options.openNavigationPrompt(current, options.openQueuedDestinations)
      } else if (!options.hasNavigationPrompt()) {
        options.queue.clear()
      }
    })
    return true
  }
}
