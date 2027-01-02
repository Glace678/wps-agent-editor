import { isSamePath } from '@/lib/path'
import { t } from '@/lib/i18n/translate'
import type { TranslationParams } from '@/lib/i18n/types'
import { desktopApi } from '@/platform'
import { alertDialog } from '@/platform/dialogs'
import { hasUnreportedDraft, useEditorStore } from '@/stores/editor.store'
import type { SaveFileFilter, SelectSaveFileOptions } from '@/types/desktop-api'
import { getDocKind } from './file-io'

export type SaveAsGuardErrorKey =
  | 'appShell.saveAsDirtyTabBlocked'
  | 'appShell.saveAsUnsupportedExtension'

export interface OpenDocumentTabState {
  id: string
  path: string
  dirty: boolean
}

export interface SaveAsMergeTabItem extends OpenDocumentTabState {
  name: string
  kind: 'word' | 'excel' | 'slide' | 'pdf' | 'text' | 'code' | 'unknown'
}

export interface CanSaveAsToPathOptions {
  allowedExtensions?: readonly string[]
}

export type SaveAsPathCheckResult =
  | { allowed: true }
  | {
      allowed: false
      reason: 'unsupported-extension'
      errorKey: 'appShell.saveAsUnsupportedExtension'
      extension: string
      allowedExtensions: readonly string[]
    }
  | {
      allowed: false
      reason: 'dirty-open-tab'
      errorKey: 'appShell.saveAsDirtyTabBlocked'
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

function normalizeAllowedExtensions(allowedExtensions?: readonly string[]): string[] {
  if (!allowedExtensions || allowedExtensions.length === 0) return []
  const normalized: string[] = []
  for (const raw of allowedExtensions) {
    const cleaned = raw.trim().replace(/^\.+/, '').toLowerCase()
    if (cleaned && !normalized.includes(cleaned)) {
      normalized.push(cleaned)
    }
  }
  return normalized
}

function extractTargetExtension(targetPath: string): string {
  const fileName = targetPath.trim().split(/[/\\]/).pop() ?? ''
  const dotIndex = fileName.lastIndexOf('.')
  if (dotIndex <= 0 || dotIndex === fileName.length - 1) {
    return ''
  }
  return fileName.slice(dotIndex + 1).toLowerCase()
}

/**
 * Check whether a Save As operation may overwrite `targetPath` without
 * silently discarding unsaved edits in another open tab of the current window
 * or writing a serialized format to an unsupported file extension.
 */
export function canSaveAsToPath(
  targetPath: string,
  sourcePath?: string | null,
  options?: CanSaveAsToPathOptions,
): SaveAsPathCheckResult {
  const effectiveSource = sourcePath === undefined
    ? useEditorStore.getState().currentFile
    : sourcePath
  const isSameAsSource = Boolean(effectiveSource && isSamePath(targetPath, effectiveSource))

  if (!isSameAsSource) {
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
    } else {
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
    }
  }

  const normalizedAllowed = normalizeAllowedExtensions(options?.allowedExtensions)
  if (normalizedAllowed.length > 0) {
    const targetExtension = extractTargetExtension(targetPath)
    if (!targetExtension || !normalizedAllowed.includes(targetExtension)) {
      return {
        allowed: false,
        reason: 'unsupported-extension',
        errorKey: 'appShell.saveAsUnsupportedExtension',
        extension: targetExtension,
        allowedExtensions: normalizedAllowed,
      }
    }
  }

  return { allowed: true }
}

function defaultNotify(message: string): void {
  void alertDialog(message)
}

export interface SelectGuardedSaveAsPathOptions {
  allowedExtensions?: readonly string[]
  filters?: SaveFileFilter[]
  strictFilters?: boolean
  selectSaveFile?: (
    defaultName?: string,
    filters?: SaveFileFilter[],
    options?: SelectSaveFileOptions,
  ) => Promise<{ path: string } | null>
  wrapSelectPromise?: (promise: Promise<{ path: string } | null>) => Promise<{ path: string } | null>
  notify?: (message: string) => void
  translate?: (key: SaveAsGuardErrorKey, params?: TranslationParams) => string
}

/**
 * Prompt the user for a Save As target path and guard against overwriting
 * another open tab in the same window that has unsaved changes or saving
 * into an unsupported file extension.
 *
 * Returns `null` if the user cancelled or if the target is blocked (after
 * showing a localized error message), so callers skip any disk writes.
 */
export async function selectGuardedSaveAsPath(
  defaultName: string,
  sourcePath: string | null,
  options?: SelectGuardedSaveAsPathOptions,
): Promise<string | null> {
  const normalizedAllowed = normalizeAllowedExtensions(options?.allowedExtensions)
  const strictFilters = options?.strictFilters ?? normalizedAllowed.length > 0
  const selectOptions: SelectSaveFileOptions | undefined = strictFilters
    ? { strictFilters: true }
    : undefined
  const selectFile = options?.selectSaveFile
    ?? ((
      name?: string,
      filters?: SaveFileFilter[],
      saveOptions?: SelectSaveFileOptions,
    ) => (
      filters !== undefined || saveOptions !== undefined
        ? desktopApi.files.selectSaveFile(name, filters, saveOptions)
        : desktopApi.files.selectSaveFile(name)
    ))
  const selectPromise = options?.filters !== undefined || selectOptions !== undefined
    ? selectFile(defaultName, options?.filters, selectOptions)
    : selectFile(defaultName)
  const selected = await (options?.wrapSelectPromise ? options.wrapSelectPromise(selectPromise) : selectPromise)
  const targetPath = selected?.path ?? null
  if (!targetPath) return null

  const check = canSaveAsToPath(
    targetPath,
    sourcePath,
    normalizedAllowed.length > 0 ? { allowedExtensions: normalizedAllowed } : undefined,
  )
  if (!check.allowed) {
    const translate = options?.translate
      ?? ((key: SaveAsGuardErrorKey, params?: TranslationParams) => t(key, params))
    const notify = options?.notify ?? defaultNotify
    if (check.reason === 'unsupported-extension') {
      const formats = check.allowedExtensions.map((ext) => `.${ext}`).join(' / ')
      notify(translate(check.errorKey, { formats }))
    } else {
      notify(translate(check.errorKey))
    }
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
