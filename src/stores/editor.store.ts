import { create } from 'zustand'
import { baseName, isSamePath, pathKey } from '@/lib/path'
import {
  createUntitledDraftPath,
  getUntitledDraftFormat,
  isUntitledDraftPath,
  type TextDraftFormat,
} from '@/lib/untitled-draft'
import { subscribeSaveHistoryWarning } from '@/platform/desktop'

interface EditorState {
  currentFile: string | null
  fileName: string | null
  editorReady: boolean
  isDirty: boolean
  saveWarning: string | null

  setCurrentFile: (path: string | null, name?: string | null) => void
  openUntitledDraft: (format: TextDraftFormat, name?: string | null) => string
  setEditorReady: (v: boolean) => void
  setIsDirty: (v: boolean) => void
  setSaveWarning: (warning: string | null) => void
}

type NavigationGuard = (path: string | null, open: () => void) => boolean
let navigationGuard: NavigationGuard | null = null
const dirtyProbes = new Map<string, () => boolean>()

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
  let defaultDraftName: string | null = null
  if (isUntitledDraftPath(path)) {
    defaultDraftName = getUntitledDraftFormat(path) === 'markdown' ? 'Untitled.md' : 'Untitled'
  }
  const nextFileName = name ?? defaultDraftName ?? (path ? baseName(path) || null : null)
  const state = useEditorStore.getState()
  if (state.currentFile === path && state.fileName === nextFileName) {
    return
  }
  useEditorStore.setState({ currentFile: path, fileName: nextFileName })
}

export const useEditorStore = create<EditorState>((set, get) => ({
  currentFile: null,
  fileName: null,
  editorReady: false,
  isDirty: false,
  saveWarning: null,

  // wps_09 C-3: reuse the shared baseName (handles trailing separators and
  // mixed slash styles consistently with the rest of the frontend).
  setCurrentFile: (path, name) => {
    const open = () => commitDocumentNavigation(path, name)
    const current = useEditorStore.getState().currentFile
    const same = current === path || (current !== null && path !== null && isSamePath(current, path))
    if (!same && navigationGuard?.(path, open)) return
    open()
  },
  openUntitledDraft: (format, name) => {
    const draftPath = createUntitledDraftPath(format)
    get().setCurrentFile(draftPath, name)
    return draftPath
  },
  setEditorReady: (v) => set((state) => (state.editorReady === v ? state : { editorReady: v })),
  setIsDirty: (v) => set((state) => (state.isDirty === v ? state : { isDirty: v })),
  setSaveWarning: (saveWarning) => set((state) => (state.saveWarning === saveWarning ? state : { saveWarning })),
}))

subscribeSaveHistoryWarning((warning) => {
  useEditorStore.getState().setSaveWarning(warning)
})
