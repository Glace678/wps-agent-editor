import { create } from 'zustand'
import { baseName, isSamePath, pathKey } from '@/lib/path'
import { subscribeSaveHistoryWarning } from '@/platform/desktop'

interface EditorState {
  currentFile: string | null
  fileName: string | null
  editorReady: boolean
  isDirty: boolean
  saveWarning: string | null

  setCurrentFile: (path: string | null, name?: string | null) => void
  setEditorReady: (v: boolean) => void
  setIsDirty: (v: boolean) => void
  setSaveWarning: (warning: string | null) => void
}

export type DocumentNavigationOutcome = 'committed' | 'cancelled'

type NavigationGuard = (
  path: string | null,
  open: () => void,
  cancel?: () => void,
) => boolean
let navigationGuard: NavigationGuard | null = null
const dirtyProbes = new Map<string, () => boolean>()

export interface SerialDocumentOpenQueueOptions {
  openDocument: (filePath: string) => Promise<DocumentNavigationOutcome>
  onError?: (filePath: string, error: unknown) => void
  isDisposed?: () => boolean
}

export interface SerialDocumentOpenQueue {
  enqueue: (paths: readonly string[]) => Promise<void>
  waitUntilIdle: () => Promise<void>
  clear: () => void
  getPendingPaths: () => string[]
}

/**
 * Coordinates ordered, single-flight document opening across drag-drop and
 * startup batches so an active unsaved-changes confirmation pauses subsequent
 * files instead of dropping them, while merging concurrent batches without
 * duplicates and clearing remaining items on explicit cancellation.
 */
export function createSerialDocumentOpenQueue({
  openDocument,
  onError,
  isDisposed = () => false,
}: SerialDocumentOpenQueueOptions): SerialDocumentOpenQueue {
  const queue: string[] = []
  let activePath: string | null = null
  let runningPromise: Promise<void> | null = null

  const isQueuedOrActive = (filePath: string): boolean => {
    if (activePath !== null && isSamePath(activePath, filePath)) {
      return true
    }
    return queue.some((queuedPath) => isSamePath(queuedPath, filePath))
  }

  const drain = async (): Promise<void> => {
    try {
      while (queue.length > 0 && !isDisposed()) {
        const nextPath = queue.shift()
        if (!nextPath) {
          continue
        }
        activePath = nextPath
        let outcome: DocumentNavigationOutcome = 'committed'
        try {
          outcome = await openDocument(nextPath)
        } catch (error) {
          onError?.(nextPath, error)
          continue
        } finally {
          if (activePath === nextPath) {
            activePath = null
          }
        }
        if (outcome === 'cancelled') {
          queue.length = 0
          break
        }
      }
    } finally {
      activePath = null
      runningPromise = null
    }
  }

  return {
    enqueue(paths: readonly string[]): Promise<void> {
      if (isDisposed()) {
        return Promise.resolve()
      }
      for (const filePath of paths) {
        if (!filePath || isQueuedOrActive(filePath)) {
          continue
        }
        queue.push(filePath)
      }
      if (!runningPromise && queue.length > 0) {
        runningPromise = drain()
      }
      return runningPromise ?? Promise.resolve()
    },
    waitUntilIdle(): Promise<void> {
      return runningPromise ?? Promise.resolve()
    },
    clear(): void {
      queue.length = 0
    },
    getPendingPaths(): string[] {
      return [...queue]
    },
  }
}

/** Detect work not yet reported by an editor's asynchronous dirty callback. */
export function registerDocumentDirtyProbe(path: string, probe: () => boolean): () => void {
  const key = pathKey(path)
  dirtyProbes.set(key, probe)
  return () => {
    if (dirtyProbes.get(key) === probe) dirtyProbes.delete(key)
  }
}

export function probeDocumentDirty(path: string): boolean | null {
  const probe = dirtyProbes.get(pathKey(path))
  if (!probe) return null
  try {
    return probe()
  } catch (error) {
    console.warn('[document-navigation] Could not verify whether the document is clean', error)
    return true
  }
}

export function hasUnreportedDraft(path: string): boolean {
  return probeDocumentDirty(path) ?? false
}

export function registerDocumentNavigationGuard(guard: NavigationGuard): () => void {
  navigationGuard = guard
  return () => {
    if (navigationGuard === guard) navigationGuard = null
  }
}

/** Commit navigation already approved by the editor's close/save dialog. */
export function commitDocumentNavigation(path: string | null, name?: string | null): void {
  const nextFileName = name ?? (path ? baseName(path) || null : null)
  const state = useEditorStore.getState()
  if (state.currentFile === path && state.fileName === nextFileName) return
  useEditorStore.setState({ currentFile: path, fileName: nextFileName })
}

/**
 * Request navigation to a document path and resolve with `'committed'` once the
 * navigation takes effect or `'cancelled'` if the active unsaved-changes guard
 * rejects/cancels the switch.
 */
export function requestDocumentNavigation(
  path: string | null,
  name?: string | null,
): Promise<DocumentNavigationOutcome> {
  return new Promise<DocumentNavigationOutcome>((resolve) => {
    let settled = false
    const finish = (outcome: DocumentNavigationOutcome) => {
      if (settled) {
        return
      }
      settled = true
      resolve(outcome)
    }
    const open = () => {
      commitDocumentNavigation(path, name)
      finish('committed')
    }
    const cancel = () => {
      finish('cancelled')
    }
    const current = useEditorStore.getState().currentFile
    const same = current === path || (current !== null && path !== null && isSamePath(current, path))
    if (!same && navigationGuard?.(path, open, cancel)) {
      return
    }
    open()
  })
}

export const useEditorStore = create<EditorState>((set) => ({
  currentFile: null,
  fileName: null,
  editorReady: false,
  isDirty: false,
  saveWarning: null,

  // wps_09 C-3: reuse the shared baseName (handles trailing separators and
  // mixed slash styles consistently with the rest of the frontend).
  setCurrentFile: (path, name) => {
    void requestDocumentNavigation(path, name)
  },
  setEditorReady: (v) => set((state) => (state.editorReady === v ? state : { editorReady: v })),
  setIsDirty: (v) => set((state) => (state.isDirty === v ? state : { isDirty: v })),
  setSaveWarning: (saveWarning) => set((state) => (state.saveWarning === saveWarning ? state : { saveWarning })),
}))

subscribeSaveHistoryWarning((warning) => {
  useEditorStore.getState().setSaveWarning(warning)
})
