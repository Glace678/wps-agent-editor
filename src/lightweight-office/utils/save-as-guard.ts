import { isSamePath } from '@/lib/path'
import { t } from '@/lib/i18n/translate'
import { desktopApi } from '@/platform'
import { alertDialog } from '@/platform/dialogs'
import { releaseDocumentGrant } from '@/platform/grants'
import { hasUnreportedDraft, useEditorStore } from '@/stores/editor.store'
import { useFileSessionStore } from '@/stores/file-session.store'
import { getDocKind } from './file-io'

export type SaveAsGuardErrorKey = 'appShell.saveAsDirtyTabBlocked'

export interface OpenDocumentTabState {
  id: string
  path: string
  dirty: boolean
}

export interface SaveAsMergeTabItem extends OpenDocumentTabState {
  name: string
  kind: 'word' | 'excel' | 'slide' | 'pdf' | 'text' | 'code' | 'unknown'
}

export type SaveAsPathCheckResult =
  | { allowed: true }
  | {
      allowed: false
      reason: 'dirty-open-tab'
      errorKey: SaveAsGuardErrorKey
      tabId: string
      tabPath: string
    }

type OpenTabsProvider = () => readonly OpenDocumentTabState[]

const openTabsProviders = new Set<OpenTabsProvider>()

export function registerOpenTabsProvider(provider: OpenTabsProvider): () => void {
  openTabsProviders.add(provider)
  return () => {
    openTabsProviders.delete(provider)
  }
}

/**
 * Return whether `targetPath` is currently open in any tab of the current window
 * (including the active component path, editor store's active file, registered
 * tab providers, and the file session's open file list).
 */
export function isPathOpenInTabs(
  targetPath: string,
  activeComponentPath?: string | null,
): boolean {
  if (!targetPath) return false
  if (activeComponentPath && isSamePath(activeComponentPath, targetPath)) {
    return true
  }
  const currentFile = useEditorStore.getState().currentFile
  if (currentFile && isSamePath(currentFile, targetPath)) {
    return true
  }
  for (const provider of openTabsProviders) {
    if (provider().some((tab) => isSamePath(tab.path, targetPath))) {
      return true
    }
  }
  return useFileSessionStore.getState().openFiles.some((open) => isSamePath(open, targetPath))
}

/**
 * Release a temporary document grant for `targetPath` only if no open tab in
 * the current window is still referencing that path.
 */
export function releaseUnusedDocumentGrant(
  targetPath: string,
  activeComponentPath?: string | null,
): boolean {
  if (!targetPath || isPathOpenInTabs(targetPath, activeComponentPath)) {
    return false
  }
  releaseDocumentGrant(targetPath)
  return true
}

/**
 * Check whether a Save As operation may overwrite `targetPath` without
 * silently discarding unsaved edits in another open tab of the current window.
 */
export function canSaveAsToPath(
  targetPath: string,
  sourcePath?: string | null,
): SaveAsPathCheckResult {
  const effectiveSource = sourcePath === undefined
    ? useEditorStore.getState().currentFile
    : sourcePath

  if (effectiveSource && isSamePath(targetPath, effectiveSource)) {
    return { allowed: true }
  }

  if (openTabsProviders.size > 0) {
    for (const provider of openTabsProviders) {
      const existingTargetTab = provider().find(
        (tab) => isSamePath(tab.path, targetPath)
          && (!effectiveSource || !isSamePath(tab.path, effectiveSource)),
      )
      if (existingTargetTab && (existingTargetTab.dirty || hasUnreportedDraft(existingTargetTab.path))) {
        return {
          allowed: false,
          reason: 'dirty-open-tab',
          errorKey: 'appShell.saveAsDirtyTabBlocked',
          tabId: existingTargetTab.id,
          tabPath: existingTargetTab.path,
        }
      }
    }
    return { allowed: true }
  }

  const { currentFile, isDirty } = useEditorStore.getState()
  if (
    currentFile
    && isSamePath(currentFile, targetPath)
    && (!effectiveSource || !isSamePath(currentFile, effectiveSource))
    && (isDirty || hasUnreportedDraft(currentFile))
  ) {
    return {
      allowed: false,
      reason: 'dirty-open-tab',
      errorKey: 'appShell.saveAsDirtyTabBlocked',
      tabId: currentFile,
      tabPath: currentFile,
    }
  }

  return { allowed: true }
}

function defaultNotify(message: string): void {
  void alertDialog(message)
}

export interface SelectGuardedSaveAsPathOptions {
  selectSaveFile?: (defaultName?: string) => Promise<{ path: string } | null>
  wrapSelectPromise?: (promise: Promise<{ path: string } | null>) => Promise<{ path: string } | null>
  notify?: (message: string) => void
  translate?: (key: SaveAsGuardErrorKey) => string
}

/**
 * Prompt the user for a Save As target path and guard against overwriting
 * another open tab in the same window that has unsaved changes.
 *
 * Returns `null` if the user cancelled or if the target is blocked (after
 * showing a localized error message), so callers skip any disk writes.
 */
export async function selectGuardedSaveAsPath(
  defaultName: string,
  sourcePath: string | null,
  options?: SelectGuardedSaveAsPathOptions,
): Promise<string | null> {
  const selectFile = options?.selectSaveFile ?? ((name?: string) => desktopApi.files.selectSaveFile(name))
  const selectPromise = selectFile(defaultName)
  const selected = await (options?.wrapSelectPromise ? options.wrapSelectPromise(selectPromise) : selectPromise)
  const targetPath = selected?.path ?? null
  if (!targetPath) return null

  const check = canSaveAsToPath(targetPath, sourcePath)
  if (!check.allowed) {
    const translate = options?.translate ?? ((key: SaveAsGuardErrorKey) => t(key))
    const notify = options?.notify ?? defaultNotify
    notify(translate(check.errorKey))
    return null
  }

  return targetPath
}

export interface ApplySaveAsTabTransitionArgs<T extends SaveAsMergeTabItem> {
  tabs: readonly T[]
  currentFile: string | null
  sourceTabId?: string | null
  savedPath: string
  draftRevisions: Map<string, number>
  guardDiscarded?: Map<string, number>
}

export interface ApplySaveAsTabTransitionResult<T extends SaveAsMergeTabItem> {
  tabs: T[]
  mergedTargetTabId: string | null
  shouldResetEditor: boolean
}

/**
 * Apply tab list and draft-revision updates after a Save As completes to a
 * different path. When merging into an existing clean target tab, both the
 * source and target draft revision entries are cleared and the shell is
 * signaled to reset/reload the editor view from disk.
 */
export function applySaveAsTabTransition<T extends SaveAsMergeTabItem>(
  args: ApplySaveAsTabTransitionArgs<T>,
): ApplySaveAsTabTransitionResult<T> {
  const { tabs, currentFile, sourceTabId, savedPath, draftRevisions, guardDiscarded } = args
  let sourceTab: T | undefined
  if (sourceTabId !== undefined) {
    if (sourceTabId) {
      sourceTab = tabs.find((tab) => tab.id === sourceTabId)
    }
  } else if (currentFile) {
    sourceTab = tabs.find((tab) => isSamePath(tab.path, currentFile))
  }
  const existingTargetTab = tabs.find((tab) => isSamePath(tab.path, savedPath))

  if (existingTargetTab && existingTargetTab.id !== sourceTab?.id) {
    if (sourceTab) {
      draftRevisions.delete(sourceTab.id)
      guardDiscarded?.delete(sourceTab.id)
    }
    draftRevisions.delete(existingTargetTab.id)
    guardDiscarded?.delete(existingTargetTab.id)
    const nextTabs = tabs
      .filter((tab) => tab.id !== sourceTab?.id)
      .map((tab) => (tab.id === existingTargetTab.id ? { ...tab, dirty: false } : tab))
    return {
      tabs: nextTabs,
      mergedTargetTabId: existingTargetTab.id,
      shouldResetEditor: true,
    }
  }

  if (sourceTab) {
    const nextName = savedPath.split(/[/\\]/).pop() || savedPath
    const nextKind = getDocKind(savedPath)
    const nextTabs = tabs.map((tab) => (
      tab.id === sourceTab.id
        ? { ...tab, path: savedPath, name: nextName, kind: nextKind, dirty: false }
        : tab
    ))
    return {
      tabs: nextTabs,
      mergedTargetTabId: null,
      shouldResetEditor: false,
    }
  }

  return {
    tabs: [...tabs],
    mergedTargetTabId: null,
    shouldResetEditor: false,
  }
}
