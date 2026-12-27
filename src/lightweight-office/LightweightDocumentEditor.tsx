import { desktopApi, isTauriAvailable } from '@/platform'
import { releaseDocumentGrant } from '@/platform/grants'
import { Fragment, lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { FileText, Keyboard } from 'lucide-react'
import { commitDocumentNavigation, hasUnreportedDraft, registerDocumentNavigationGuard, useEditorStore } from '@/stores/editor.store'
import { useFileSessionStore } from '@/stores/file-session.store'
import { isEditable } from '@/lib/clipboard-paste'
import { useGlobalOfficeShortcutListener, useOfficeShortcuts, type ShortcutHandlerMap } from '@/lib/office-shortcuts'
import { useTranslation } from '@/lib/i18n/runtime'
import { isSamePath } from '@/lib/path'
import { WaitingText } from '@/components/ui/animated-ellipsis'
import { MODULE_ID, MODULE_VERSION } from './config'
import { getDocKind, invalidatePreparedFileCache, isImageFile } from './utils/file-io'
import { preloadEditorForPath } from './utils/editor-preload'
import { tabIndexByOffset } from './document-tabs'
import { DocumentTabBar } from './components/DocumentTabBar'
import { SaveConfirmDialog } from './components/SaveConfirmDialog'
import { registerCloseGuardHandler } from '@/lib/close-guard'
import { ShortcutFloatButton, ShortcutSettingsModal, useBinaryDocShortcuts } from './document-shortcuts'

// 关闭标签时轮询等待 save handler 注册的节奏（配合上方 5s 截止时间）。
const SAVE_HANDLER_POLL_INTERVAL_MS = 25

const MONACO_CLIPBOARD_ACTIONS = {
  cut: 'editor.action.clipboardCutAction',
  copy: 'editor.action.clipboardCopyAction',
  paste: 'editor.action.clipboardPasteAction',
} as const

export type CodeClipboardAction = keyof typeof MONACO_CLIPBOARD_ACTIONS

export interface MonacoClipboardEditorLike {
  hasTextFocus: () => boolean
  hasWidgetFocus: () => boolean
  focus: () => void
  getAction: (id: string) => { isSupported: () => boolean; run: () => Promise<void> | void } | null | undefined
  trigger: (source: string | null | undefined, handlerId: string, payload: unknown) => void
}

function isExternalEditableActive(): boolean {
  const active = typeof document !== 'undefined' && document.activeElement instanceof Element
    ? document.activeElement
    : null
  if (!active || !isEditable(active)) return false
  return !active.closest('[data-code-editor-root], .monaco-editor')
}

export function delegateCodeEditorClipboardAction(
  action: CodeClipboardAction,
  loadEditors?: () => Promise<readonly MonacoClipboardEditorLike[]>,
): boolean | Promise<void> {
  if (isExternalEditableActive()) return false
  if (!loadEditors && typeof document !== 'undefined' && !document.querySelector('[data-code-editor-root] .monaco-editor')) {
    return false
  }
  const actionId = MONACO_CLIPBOARD_ACTIONS[action]
  const resolveEditors = loadEditors
    ?? (async () => {
      const monaco = await import('monaco-editor')
      return monaco.editor.getEditors()
    })

  return resolveEditors()
    .then(async (editors) => {
      const editor = editors.find((item) => item.hasTextFocus() || item.hasWidgetFocus()) ?? editors[0] ?? null
      if (!editor) return
      editor.focus()
      const editorAction = editor.getAction(actionId)
      if (editorAction?.isSupported()) {
        await editorAction.run()
        return
      }
      editor.trigger('menu', actionId, null)
    })
    .catch((error: unknown) => {
      console.error('[CodeEditor] Clipboard action failed:', action, error)
    })
}

function clearMuPdfWarmPool(shouldClear?: () => boolean): void {
  void import('./pdf/mupdf-client')
    .then(({ MuPdfWorkerClient }) => {
      if (shouldClear && !shouldClear()) return
      MuPdfWorkerClient.clearWarmPool()
    })
    .catch(() => undefined)
}

const WordEditor = lazy(async () => {
  const module = await import('./editors/WordEditor')
  return { default: module.WordEditor }
})

const ExcelEditor = lazy(async () => {
  const module = await import('./editors/ExcelEditor')
  return { default: module.ExcelEditor }
})

const PdfViewer = lazy(async () => {
  await import('./pdf-print.css')
  const module = await import('./editors/PdfViewer')
  return { default: module.PdfViewer }
})

const TextEditor = lazy(async () => {
  const module = await import('./editors/TextEditor')
  return { default: module.TextEditor }
})

const CodeEditor = lazy(async () => {
  const module = await import('./editors/CodeEditor')
  return { default: module.CodeEditor }
})

const PresentationViewer = lazy(async () => {
  const module = await import('./editors/PresentationViewer')
  return { default: module.PresentationViewer }
})

interface TabItem {
  id: string
  path: string
  name: string
  kind: 'word' | 'excel' | 'slide' | 'pdf' | 'text' | 'code' | 'unknown'
  dirty: boolean
}

/** User's answer to the save prompt shown while closing the window/app. */
type GuardChoice = 'save' | 'discard' | 'cancel'

function createTabId(): string {
  return `doc-tab-${crypto.randomUUID()}`
}

function sameDocumentPath(left: string, right: string): boolean {
  return isSamePath(left, right)
}

function createTab(path: string): TabItem {
  return {
    id: createTabId(),
    path,
    name: path.split(/[/\\]/).pop() || path,
    kind: getDocKind(path),
    dirty: false,
  }
}

/**
 * 编辑器外壳：标签栏与工具栏保持固定尺寸，不参与文档缩放�?
 * 整个外壳绝不�?.document-zoom-target（否�?Ctrl+滚轮会连标签栏一起缩放）�?
 * Word �?DocumentZoom 缩放正文，Excel / 记事�?/ PDF 自管缩放
 * （data-manages-document-zoom）�?
 */
function DocumentLoadingSkeleton({
  kind,
  label,
}: {
  kind: 'word' | 'excel' | 'slide' | 'pdf' | 'text' | 'code'
  label: string
}) {
  return (
    <div className="flex h-full min-h-0 flex-1 flex-col bg-background text-sm text-muted-foreground">
      <div className="flex h-9 shrink-0 items-center gap-2 border-b bg-card/60 px-3">
        <div className="h-4 w-16 animate-pulse rounded bg-muted" />
        <div className="h-4 w-24 animate-pulse rounded bg-muted/70" />
        <div className="h-4 w-12 animate-pulse rounded bg-muted/60" />
        <div className="ml-auto flex items-center gap-1.5 text-xs text-muted-foreground">
          <WaitingText text={label} />
        </div>
      </div>

      {kind === 'excel' ? (
        <div className="flex min-h-0 flex-1 flex-col overflow-hidden p-2">
          <div className="mb-1.5 grid grid-cols-6 gap-1">
            {Array.from({ length: 6 }, (_, idx) => (
              <div key={idx} className="h-6 animate-pulse rounded-sm bg-muted/70" />
            ))}
          </div>
          <div className="grid flex-1 grid-cols-6 gap-1">
            {Array.from({ length: 30 }, (_, idx) => (
              <div key={idx} className="h-7 animate-pulse rounded-sm bg-muted/35" />
            ))}
          </div>
        </div>
      ) : kind === 'slide' ? (
        <div className="flex min-h-0 flex-1 gap-4 overflow-hidden p-4">
          <div className="hidden w-36 shrink-0 flex-col gap-2.5 sm:flex">
            <div className="aspect-video w-full animate-pulse rounded-md border border-border/60 bg-muted/60" />
            <div className="aspect-video w-full animate-pulse rounded-md bg-muted/40" />
            <div className="aspect-video w-full animate-pulse rounded-md bg-muted/30" />
          </div>
          <div className="flex min-w-0 flex-1 items-center justify-center">
            <div className="aspect-video w-full max-w-3xl animate-pulse rounded-lg border border-border/50 bg-card shadow-sm" />
          </div>
        </div>
      ) : kind === 'code' ? (
        <div className="flex min-h-0 flex-1 gap-3 overflow-hidden p-4 font-mono">
          <div className="flex w-8 shrink-0 flex-col gap-2.5">
            {Array.from({ length: 12 }, (_, idx) => (
              <div key={idx} className="h-3.5 w-6 animate-pulse rounded bg-muted/50" />
            ))}
          </div>
          <div className="flex min-w-0 flex-1 flex-col gap-2.5">
            {['w-2/5', 'w-3/5', 'w-1/2', 'w-4/5', 'w-2/3', 'w-1/3', 'w-3/4', 'w-2/5', 'w-3/5', 'w-1/2', 'w-2/3', 'w-1/4'].map((width, idx) => (
              <div key={idx} className={`h-3.5 ${width} animate-pulse rounded bg-muted/45`} />
            ))}
          </div>
        </div>
      ) : kind === 'text' ? (
        <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-hidden px-6 py-5">
          {['w-1/3', 'w-5/6', 'w-4/5', 'w-11/12', 'w-2/3', 'w-3/4', 'w-5/6', 'w-1/2'].map((width, idx) => (
            <div key={idx} className={`h-3.5 ${width} animate-pulse rounded bg-muted/50`} />
          ))}
        </div>
      ) : (
        <div className="flex min-h-0 flex-1 justify-center overflow-hidden bg-muted/20 p-6">
          <div className="flex h-full w-full max-w-[740px] flex-col gap-3.5 rounded-md border border-border/50 bg-card p-8 shadow-sm">
            <div className="h-6 w-2/5 animate-pulse rounded bg-muted/70" />
            <div className="mt-2 h-3.5 w-full animate-pulse rounded bg-muted/45" />
            <div className="h-3.5 w-11/12 animate-pulse rounded bg-muted/45" />
            <div className="h-3.5 w-5/6 animate-pulse rounded bg-muted/45" />
            <div className="mt-3 h-3.5 w-full animate-pulse rounded bg-muted/40" />
            <div className="h-3.5 w-3/4 animate-pulse rounded bg-muted/40" />
            <div className="h-3.5 w-4/5 animate-pulse rounded bg-muted/35" />
          </div>
        </div>
      )}
    </div>
  )
}

function EditorPanel({ children }: { children: ReactNode }) {
  return (
    <div className="flex h-full min-h-0 w-full flex-1 flex-col overflow-hidden">
      {children}
    </div>
  )
}

export function LightweightDocumentEditor() {
  const { t } = useTranslation()
  const currentFile = useEditorStore((s) => s.currentFile)
  const setEditorReady = useEditorStore((s) => s.setEditorReady)
  const setIsDirty = useEditorStore((s) => s.setIsDirty)
  const setCurrentFile = useEditorStore((s) => s.setCurrentFile)
  const sessionHydrated = useFileSessionStore((state) => state.hydrated)
  const workspaceDirectory = useFileSessionStore((state) => state.currentDirectory ?? state.mainDirectory)
  const setSessionDocuments = useFileSessionStore((state) => state.setDocuments)
  const saveRef = useRef<(() => Promise<void>) | null>(null)
  const savePathRef = useRef<string | null>(null)
  const printRef = useRef<(() => void) | null>(null)
  const printPathRef = useRef<string | null>(null)
  const undoRef = useRef<(() => boolean) | null>(null)
  const undoPathRef = useRef<string | null>(null)
  const redoRef = useRef<(() => boolean) | null>(null)
  const redoPathRef = useRef<string | null>(null)
  const selectAllRef = useRef<(() => boolean) | null>(null)
  const selectAllPathRef = useRef<string | null>(null)
  const copyRef = useRef<(() => boolean) | null>(null)
  const copyPathRef = useRef<string | null>(null)
  const wordShortcutsRef = useRef<ShortcutHandlerMap | null>(null)
  const wordShortcutsPathRef = useRef<string | null>(null)
  const draftRevisions = useRef(new Map<string, number>())
  const [shortcutSettingsOpen, setShortcutSettingsOpen] = useState(false)

  const [tabs, setTabs] = useState<TabItem[]>([])
  const [activeTabId, setActiveTabId] = useState<string>('')
  const activeTabIdRef = useRef('')
  const tabsRef = useRef<TabItem[]>([])
  const sessionRestoreAppliedRef = useRef(false)
  const [sessionReadyToPersist, setSessionReadyToPersist] = useState(false)
  const sessionReadyToPersistRef = useRef(false)
  sessionReadyToPersistRef.current = sessionReadyToPersist

  const activateTab = useCallback((tabId: string) => {
    activeTabIdRef.current = tabId
    setActiveTabId(tabId)
  }, [])

  const switchTab = useCallback(
    (tabId: string) => {
      const tab = tabsRef.current.find((t) => t.id === tabId)
      if (!tab) return
      setCurrentFile(tab.path, tab.name)
      const nextFile = useEditorStore.getState().currentFile
      if (nextFile && sameDocumentPath(nextFile, tab.path)) {
        activateTab(tab.id)
      }
    },
    [activateTab, setCurrentFile],
  )

  const switchTabByOffset = useCallback(
    (offset: 1 | -1) => {
      const list = tabsRef.current
      if (list.length === 0) return
      const currentIndex = list.findIndex((tab) => tab.id === activeTabIdRef.current)
      const nextIndex = tabIndexByOffset(list.length, currentIndex, offset)
      const next = list[nextIndex]
      if (next) switchTab(next.id)
    },
    [switchTab],
  )

  const reorderTabs = useCallback((orderedIds: string[]) => {
    const byId = new Map(tabsRef.current.map((tab) => [tab.id, tab]))
    const next = orderedIds
      .map((id) => byId.get(id))
      .filter((tab): tab is TabItem => Boolean(tab))
    // Append any missing (safety)
    for (const tab of tabsRef.current) {
      if (!orderedIds.includes(tab.id)) next.push(tab)
    }
    tabsRef.current = next
    setTabs(next)
  }, [])

  const [savePromptTab, setSavePromptTab] = useState<TabItem | null>(null)
  const [navigationPrompt, setNavigationPrompt] = useState<{ tab: TabItem; open: () => void } | null>(null)
  const navigationPromptRef = useRef(navigationPrompt)
  const clearNavigationPrompt = useCallback(() => {
    navigationPromptRef.current = null
    setNavigationPrompt(null)
  }, [])
  const [editorReset, setEditorReset] = useState(0)

  // Native close / quit / reload guard (wps_10 A1): a separate prompt state so
  // the tab-close flow is never disturbed.
  const [guardPromptTab, setGuardPromptTab] = useState<TabItem | null>(null)
  const guardResolveRef = useRef<((choice: GuardChoice) => void) | null>(null)
  const guardDiscardedRef = useRef(new Map<string, number>())

  const performCloseTab = useCallback(
    (tabId: string) => {
      const currentTabs = tabsRef.current
      const index = currentTabs.findIndex((t) => t.id === tabId)
      if (index < 0) return
      draftRevisions.current.delete(tabId)

      const remaining = currentTabs.filter((t) => t.id !== tabId)
      const closedPath = currentTabs[index].path
      tabsRef.current = remaining
      setTabs(remaining)

      const selected = useEditorStore.getState().currentFile
      const closingActive = activeTabIdRef.current === tabId
        && (!selected || sameDocumentPath(closedPath, selected))
      const nextTab = closingActive && remaining.length > 0
        ? remaining[Math.min(index, remaining.length - 1)]
        : null
      const nextActivePath = closingActive
        ? (nextTab?.path ?? null)
        : (remaining.find((tab) => tab.id === activeTabIdRef.current)?.path
          ?? (selected && remaining.some((tab) => sameDocumentPath(tab.path, selected)) ? selected : null))
      if (sessionReadyToPersistRef.current) {
        setSessionDocuments(remaining.map((tab) => tab.path), nextActivePath)
      }
      if (!remaining.some((tab) => sameDocumentPath(tab.path, closedPath))) {
        releaseDocumentGrant(closedPath)
        invalidatePreparedFileCache(closedPath)
      }

      if (!closingActive) return

      if (nextTab) {
        // Prefer neighbor (like browser tabs), not always the first tab.
        activateTab(nextTab.id)
        commitDocumentNavigation(nextTab.path, nextTab.name)
      } else {
        activateTab('')
        commitDocumentNavigation(null)
      }
    },
    [activateTab, setSessionDocuments],
  )

  const syncActiveDirty = useCallback(() => {
    const path = useEditorStore.getState().currentFile
    if (!path) return
    const active = tabsRef.current.find((tab) => sameDocumentPath(tab.path, path))
    if (!active || active.dirty || !hasUnreportedDraft(path)) return
    const next = tabsRef.current.map((tab) => tab.id === active.id ? { ...tab, dirty: true } : tab)
    tabsRef.current = next
    setTabs(next)
    setIsDirty(true)
  }, [setIsDirty])

  const closeTab = useCallback(
    (tabId: string, force = false) => {
      if (navigationPrompt || guardResolveRef.current) return
      syncActiveDirty()
      const target = tabsRef.current.find((t) => t.id === tabId)
      if (!target) return
      if (target.dirty && !force) {
        setSavePromptTab(target)
        return
      }
      performCloseTab(tabId)
    },
    [navigationPrompt, performCloseTab, syncActiveDirty],
  )

  const saveTab = useCallback(async (
    tab: TabItem,
    isCurrent: () => boolean = () => true,
    options?: { allowSwitchFromDiscarded?: boolean },
  ) => {
    if (tab.id !== activeTabIdRef.current) {
      const activeTab = tabsRef.current.find((item) => item.id === activeTabIdRef.current)
      const activeRevision = activeTab ? (draftRevisions.current.get(activeTab.id) ?? 0) : 0
      const activeDiscarded = Boolean(
        options?.allowSwitchFromDiscarded
        && activeTab
        && guardDiscardedRef.current.get(activeTab.id) === activeRevision,
      )
      if (activeTab?.dirty && !activeDiscarded) {
        throw new Error('Save the currently selected document before switching')
      }
      if (activeTab?.dirty && activeDiscarded) {
        const cleared = tabsRef.current.map((item) => item.id === activeTab.id ? { ...item, dirty: false } : item)
        tabsRef.current = cleared
        setTabs(cleared)
      }
      activateTab(tab.id)
      commitDocumentNavigation(tab.path, tab.name)
    }

    const deadline = Date.now() + 5_000
    while (isCurrent() && Date.now() < deadline) {
      const save = saveRef.current
      const activePath = useEditorStore.getState().currentFile
      if (
        save
        && savePathRef.current
        && sameDocumentPath(savePathRef.current, tab.path)
        && activePath
        && sameDocumentPath(activePath, tab.path)
        && activeTabIdRef.current === tab.id
      ) {
        await save()
        syncActiveDirty()
        // Only the editor can assert that the snapshot it wrote is still its
        // latest content. A fulfilled no-op (cancelled Save As, missing
        // instance, etc.) must not close a tab that remains dirty.
        const latest = tabsRef.current.find((item) => item.id === tab.id)
        if (latest?.dirty) throw new Error('The document did not report a completed save')
        return
      }
      await new Promise((resolve) => window.setTimeout(resolve, SAVE_HANDLER_POLL_INTERVAL_MS))
    }
    if (isCurrent()) throw new Error('Document save handler was not registered before the close timeout')
  }, [activateTab, syncActiveDirty])

  const handleDialogSave = useCallback(async () => {
    if (!savePromptTab) return
    await saveTab(savePromptTab)
    performCloseTab(savePromptTab.id)
    setSavePromptTab(null)
  }, [performCloseTab, savePromptTab, saveTab])

  const handleDialogDontSave = useCallback(() => {
    if (savePromptTab) {
      if (savePromptTab.id === activeTabIdRef.current) setEditorReset((reset) => reset + 1)
      performCloseTab(savePromptTab.id)
    }
    setSavePromptTab(null)
  }, [performCloseTab, savePromptTab])

  const handleDialogCancel = useCallback(() => {
    setSavePromptTab(null)
  }, [])

  // --- Native close / quit / reload dirty-document guard (wps_10 A1) ---

  const finishGuardPrompt = useCallback((choice: GuardChoice) => {
    guardResolveRef.current?.(choice)
  }, [])

  const promptDirtyTab = useCallback(
    (tab: TabItem, signal: AbortSignal) =>
      new Promise<GuardChoice>((resolve) => {
        if (signal.aborted) {
          resolve('cancel')
          return
        }
        const abort = () => finish('cancel')
        const finish = (choice: GuardChoice) => {
          signal.removeEventListener('abort', abort)
          if (guardResolveRef.current === finish) {
            guardResolveRef.current = null
            setGuardPromptTab(null)
          }
          resolve(choice)
        }
        guardResolveRef.current = finish
        setGuardPromptTab(tab)
        signal.addEventListener('abort', abort, { once: true })
      }),
    [],
  )

  const resolveDirtyDocuments = useCallback(
    async (signal: AbortSignal): Promise<boolean> => {
      // Do not clear an unsaved draft in a window that ultimately stays open
      // (this or another window may cancel a multi-window quit).
      if (savePromptTab || navigationPrompt) return false
      const discarded = new Map<string, number>()
      guardDiscardedRef.current = discarded
      try {
        while (!signal.aborted) {
          syncActiveDirty()
          const revisionOf = (tab: TabItem) => draftRevisions.current.get(tab.id) ?? 0
          const remaining = tabsRef.current.filter((tab) => tab.dirty && discarded.get(tab.id) !== revisionOf(tab))
          const dirtyTab = remaining.find((tab) => tab.id === activeTabIdRef.current) ?? remaining[0]
          if (!dirtyTab) return true
          const revision = revisionOf(dirtyTab)
          const choice = await promptDirtyTab(dirtyTab, signal)
          if (signal.aborted || choice === 'cancel') return false
          if (choice === 'discard') discarded.set(dirtyTab.id, revision)
        }
        return false
      } finally {
        if (guardDiscardedRef.current === discarded) guardDiscardedRef.current = new Map()
      }
    },
    [navigationPrompt, promptDirtyTab, savePromptTab, syncActiveDirty],
  )

  useEffect(
    () => registerCloseGuardHandler(resolveDirtyDocuments),
    [resolveDirtyDocuments],
  )

  const handleGuardSave = useCallback(async () => {
    const tab = guardPromptTab
    const prompt = guardResolveRef.current
    if (!tab || !prompt) return
    const isCurrent = () => guardResolveRef.current === prompt
    await saveTab(tab, isCurrent, { allowSwitchFromDiscarded: true })
    if (isCurrent()) prompt('save')
  }, [guardPromptTab, saveTab])

  const handleGuardDontSave = useCallback(() => {
    finishGuardPrompt('discard')
  }, [finishGuardPrompt])

  const handleGuardCancel = useCallback(() => {
    finishGuardPrompt('cancel')
  }, [finishGuardPrompt])

  const closeActiveTab = useCallback(() => {
    const id = activeTabIdRef.current || tabsRef.current[0]?.id
    if (id) closeTab(id)
  }, [closeTab])

  const newDocument = useCallback(() => {
    void (async () => {
      const selected = await desktopApi.files.selectFile('all')
      if (!selected) return
      const target = selected.path
      // 图片等文件交给系统默认应用打开
      if (isImageFile(target)) {
        await desktopApi.files.openExternal(target)
        return
      }
      preloadEditorForPath(target)
      await desktopApi.files.open(target)
      setCurrentFile(target)
    })().catch((error: unknown) => {
      console.error('Failed to open the selected document', error)
    })
  }, [setCurrentFile])

  const updateDirty = useCallback((dirty: boolean) => {
    if (!currentFile) return
    const target = tabsRef.current.find((tab) => sameDocumentPath(tab.path, currentFile))
    if (target) {
      if (dirty) draftRevisions.current.set(target.id, (draftRevisions.current.get(target.id) ?? 0) + 1)
      if (target.dirty !== dirty) {
        const nextTabs = tabsRef.current.map((tab) => tab.id === target.id ? { ...tab, dirty } : tab)
        tabsRef.current = nextTabs
        setTabs(nextTabs)
      }
    }
    const activePath = useEditorStore.getState().currentFile
    if (activePath && sameDocumentPath(activePath, currentFile)) setIsDirty(dirty)
  }, [currentFile, setIsDirty])

  const handleDirty = useCallback(() => updateDirty(true), [updateDirty])
  const handleSaveSuccess = useCallback((savedPath?: string) => {
    if (currentFile) invalidatePreparedFileCache(currentFile)
    if (savedPath && (!currentFile || !sameDocumentPath(savedPath, currentFile))) {
      invalidatePreparedFileCache(savedPath)
      const sourceTab = currentFile
        ? tabsRef.current.find((tab) => sameDocumentPath(tab.path, currentFile))
        : undefined
      const existingTargetTab = tabsRef.current.find((tab) => sameDocumentPath(tab.path, savedPath))

      if (existingTargetTab && existingTargetTab.id !== sourceTab?.id) {
        if (sourceTab) draftRevisions.current.delete(sourceTab.id)
        const nextTabs = tabsRef.current
          .filter((tab) => tab.id !== sourceTab?.id)
          .map((tab) => tab.id === existingTargetTab.id ? { ...tab, dirty: false } : tab)
        tabsRef.current = nextTabs
        setTabs(nextTabs)
        activateTab(existingTargetTab.id)
      } else if (sourceTab) {
        const nextName = savedPath.split(/[/\\]/).pop() || savedPath
        const nextKind = getDocKind(savedPath)
        const nextTabs = tabsRef.current.map((tab) => (
          tab.id === sourceTab.id
            ? { ...tab, path: savedPath, name: nextName, kind: nextKind, dirty: false }
            : tab
        ))
        tabsRef.current = nextTabs
        setTabs(nextTabs)
      }

      if (currentFile && !tabsRef.current.some((tab) => sameDocumentPath(tab.path, currentFile))) {
        releaseDocumentGrant(currentFile)
      }

      const activePath = useEditorStore.getState().currentFile
      if (
        activePath
        && ((currentFile && sameDocumentPath(activePath, currentFile)) || sameDocumentPath(activePath, savedPath))
      ) {
        setIsDirty(false)
      }
      return
    }
    updateDirty(false)
  }, [activateTab, currentFile, setIsDirty, updateDirty])

  useEffect(() => {
    let pendingRequest = 0
    let disposed = false
    const unregister = registerDocumentNavigationGuard((destination, open) => {
      const path = useEditorStore.getState().currentFile
      if (!path || (destination && sameDocumentPath(path, destination))) return false
      syncActiveDirty()
      const active = tabsRef.current.find((tab) => sameDocumentPath(tab.path, path))
      if (!active?.dirty) return false
      const token = ++pendingRequest
      // Several binary editors first request a Save As destination and then
      // report save success synchronously. Re-check before showing a prompt.
      queueMicrotask(() => {
        const latestPath = useEditorStore.getState().currentFile
        if (disposed || token !== pendingRequest || !latestPath || !sameDocumentPath(latestPath, path)) return
        const current = tabsRef.current.find((tab) => tab.id === active.id)
        if (!current?.dirty) open()
        else if (!savePromptTab && !guardResolveRef.current && !navigationPromptRef.current) {
          const prompt = { tab: current, open }
          navigationPromptRef.current = prompt
          setNavigationPrompt(prompt)
        }
      })
      return true
    })
    return () => {
      disposed = true
      unregister()
    }
  }, [savePromptTab, syncActiveDirty])

  const saveBeforeNavigate = useCallback(async () => {
    if (!navigationPrompt) return
    await saveTab(navigationPrompt.tab, () => navigationPromptRef.current === navigationPrompt)
    if (navigationPromptRef.current !== navigationPrompt) return
    clearNavigationPrompt()
    navigationPrompt.open()
  }, [clearNavigationPrompt, navigationPrompt, saveTab])

  const discardBeforeNavigate = useCallback(() => {
    if (!navigationPrompt) return
    updateDirty(false)
    setEditorReset((reset) => reset + 1)
    clearNavigationPrompt()
    navigationPrompt.open()
  }, [clearNavigationPrompt, navigationPrompt, updateDirty])

  useEffect(() => {
    if (!sessionHydrated || sessionRestoreAppliedRef.current) return
    sessionRestoreAppliedRef.current = true

    const { openFiles, activeFile } = useFileSessionStore.getState()
    const currentPath = useEditorStore.getState().currentFile
    const paths = [...openFiles]
    if (currentPath && !paths.some((path) => sameDocumentPath(path, currentPath))) {
      paths.push(currentPath)
    }
    const restoredTabs = paths.map(createTab)
    tabsRef.current = restoredTabs
    setTabs(restoredTabs)

    const targetPath = currentPath
      ?? restoredTabs.find((tab) => (
        activeFile && sameDocumentPath(tab.path, activeFile)
      ))?.path
      ?? restoredTabs.at(-1)?.path
      ?? null
    const targetTab = targetPath
      ? restoredTabs.find((tab) => sameDocumentPath(tab.path, targetPath))
      : undefined
    activateTab(targetTab?.id ?? '')
    if (targetTab) preloadEditorForPath(targetTab.path)
    if (targetTab && (!currentPath || !sameDocumentPath(currentPath, targetTab.path))) {
      setCurrentFile(targetTab.path, targetTab.name)
    }
    setSessionReadyToPersist(true)
  }, [
    activateTab,
    sessionHydrated,
    setCurrentFile,
  ])

  useEffect(() => {
    if (currentFile) {
      const existing = tabsRef.current.find((tab) => sameDocumentPath(tab.path, currentFile))
      if (!existing) {
        const newTab = createTab(currentFile)
        const nextTabs = [...tabsRef.current, newTab]
        tabsRef.current = nextTabs
        setTabs(nextTabs)
        activateTab(newTab.id)
      } else if (activeTabIdRef.current !== existing.id) {
        activateTab(existing.id)
      }
    }
  }, [activateTab, currentFile])

  useEffect(() => {
    if (!sessionReadyToPersist) return
    const activeFile = tabs.find((tab) => tab.id === activeTabId)?.path
      ?? (currentFile && tabs.some((tab) => sameDocumentPath(tab.path, currentFile))
        ? currentFile
        : null)
    setSessionDocuments(tabs.map((tab) => tab.path), activeFile)
  }, [
    activeTabId,
    currentFile,
    sessionReadyToPersist,
    setSessionDocuments,
    tabs,
  ])

  const handleRegisterSave = useCallback((fn: (() => Promise<void>) | null) => {
    const activePath = useEditorStore.getState().currentFile
    if (fn && currentFile && activePath && sameDocumentPath(activePath, currentFile)) {
      saveRef.current = fn
      savePathRef.current = currentFile
    } else if (!fn && currentFile && savePathRef.current && sameDocumentPath(savePathRef.current, currentFile)) {
      saveRef.current = null
      savePathRef.current = null
    }
  }, [currentFile])

  const handleRegisterPrint = useCallback((fn: (() => void) | null) => {
    const activePath = useEditorStore.getState().currentFile
    if (fn && currentFile && activePath && sameDocumentPath(activePath, currentFile)) {
      printRef.current = fn
      printPathRef.current = currentFile
    } else if (!fn && currentFile && printPathRef.current && sameDocumentPath(printPathRef.current, currentFile)) {
      printRef.current = null
      printPathRef.current = null
    }
  }, [currentFile])

  const handleRegisterUndo = useCallback((fn: (() => boolean) | null) => {
    const activePath = useEditorStore.getState().currentFile
    if (fn && currentFile && activePath && sameDocumentPath(activePath, currentFile)) {
      undoRef.current = fn
      undoPathRef.current = currentFile
    } else if (!fn && currentFile && undoPathRef.current && sameDocumentPath(undoPathRef.current, currentFile)) {
      undoRef.current = null
      undoPathRef.current = null
    }
  }, [currentFile])

  const handleRegisterRedo = useCallback((fn: (() => boolean) | null) => {
    const activePath = useEditorStore.getState().currentFile
    if (fn && currentFile && activePath && sameDocumentPath(activePath, currentFile)) {
      redoRef.current = fn
      redoPathRef.current = currentFile
    } else if (!fn && currentFile && redoPathRef.current && sameDocumentPath(redoPathRef.current, currentFile)) {
      redoRef.current = null
      redoPathRef.current = null
    }
  }, [currentFile])

  const handleRegisterSelectAll = useCallback((fn: (() => boolean) | null) => {
    const activePath = useEditorStore.getState().currentFile
    if (fn && currentFile && activePath && sameDocumentPath(activePath, currentFile)) {
      selectAllRef.current = fn
      selectAllPathRef.current = currentFile
    } else if (!fn && currentFile && selectAllPathRef.current && sameDocumentPath(selectAllPathRef.current, currentFile)) {
      selectAllRef.current = null
      selectAllPathRef.current = null
    }
  }, [currentFile])

  const handleRegisterCopy = useCallback((fn: (() => boolean) | null) => {
    const activePath = useEditorStore.getState().currentFile
    if (fn && currentFile && activePath && sameDocumentPath(activePath, currentFile)) {
      copyRef.current = fn
      copyPathRef.current = currentFile
    } else if (!fn && currentFile && copyPathRef.current && sameDocumentPath(copyPathRef.current, currentFile)) {
      copyRef.current = null
      copyPathRef.current = null
    }
  }, [currentFile])

  const handleRegisterWordShortcuts = useCallback((handlers: ShortcutHandlerMap | null) => {
    const activePath = useEditorStore.getState().currentFile
    if (handlers && currentFile && activePath && sameDocumentPath(activePath, currentFile)) {
      wordShortcutsRef.current = handlers
      wordShortcutsPathRef.current = currentFile
    } else if (!handlers && currentFile && wordShortcutsPathRef.current && sameDocumentPath(wordShortcutsPathRef.current, currentFile)) {
      wordShortcutsRef.current = null
      wordShortcutsPathRef.current = null
    }
  }, [currentFile])

  const handleReady = useCallback(() => {
    const activePath = useEditorStore.getState().currentFile
    if (currentFile && activePath && sameDocumentPath(activePath, currentFile)) setEditorReady(true)
  }, [currentFile, setEditorReady])

  useEffect(() => {
    // Child effects may already have registered this file's handler.
    const sameSavePath = currentFile && savePathRef.current
      ? sameDocumentPath(savePathRef.current, currentFile)
      : savePathRef.current === currentFile
    if (!sameSavePath) {
      saveRef.current = null
      savePathRef.current = null
      setEditorReady(false)
    }
    const samePrintPath = currentFile && printPathRef.current
      ? sameDocumentPath(printPathRef.current, currentFile)
      : printPathRef.current === currentFile
    if (!samePrintPath) {
      printRef.current = null
      printPathRef.current = null
    }
    const sameUndoPath = currentFile && undoPathRef.current
      ? sameDocumentPath(undoPathRef.current, currentFile)
      : undoPathRef.current === currentFile
    if (!sameUndoPath) {
      undoRef.current = null
      undoPathRef.current = null
    }
    const sameRedoPath = currentFile && redoPathRef.current
      ? sameDocumentPath(redoPathRef.current, currentFile)
      : redoPathRef.current === currentFile
    if (!sameRedoPath) {
      redoRef.current = null
      redoPathRef.current = null
    }
    const sameSelectAllPath = currentFile && selectAllPathRef.current
      ? sameDocumentPath(selectAllPathRef.current, currentFile)
      : selectAllPathRef.current === currentFile
    if (!sameSelectAllPath) {
      selectAllRef.current = null
      selectAllPathRef.current = null
    }
    const sameCopyPath = currentFile && copyPathRef.current
      ? sameDocumentPath(copyPathRef.current, currentFile)
      : copyPathRef.current === currentFile
    if (!sameCopyPath) {
      copyRef.current = null
      copyPathRef.current = null
    }
    const sameWordShortcutsPath = currentFile && wordShortcutsPathRef.current
      ? sameDocumentPath(wordShortcutsPathRef.current, currentFile)
      : wordShortcutsPathRef.current === currentFile
    if (!sameWordShortcutsPath) {
      wordShortcutsRef.current = null
      wordShortcutsPathRef.current = null
    }
    const tab = tabsRef.current.find((item) => currentFile && sameDocumentPath(item.path, currentFile))
    setIsDirty(tab?.dirty ?? false)
    if (isTauriAvailable()) {
      void desktopApi.documents.setCurrentFile(currentFile).catch((error: unknown) => {
        console.error('[document] Failed to sync the active file with the desktop host', error)
      })
    }
  }, [currentFile, setEditorReady, setIsDirty])

  // Shared Office shortcut dispatch for all document kinds
  useGlobalOfficeShortcutListener(!savePromptTab && !guardPromptTab && !navigationPrompt)

  const kind = currentFile ? getDocKind(currentFile) : null
  const hasPdfTabs = useMemo(() => tabs.some((tab) => tab.kind === 'pdf'), [tabs])
  const hasPdfTabsRef = useRef(hasPdfTabs)
  hasPdfTabsRef.current = hasPdfTabs
  const hadPdfTabsRef = useRef(false)
  const previousWorkspaceRef = useRef<string | null>(null)

  useEffect(() => {
    if (hasPdfTabs) {
      hadPdfTabsRef.current = true
      return
    }
    if (hadPdfTabsRef.current) {
      hadPdfTabsRef.current = false
      clearMuPdfWarmPool(() => !hasPdfTabsRef.current)
    }
  }, [hasPdfTabs])

  useEffect(() => {
    const previous = previousWorkspaceRef.current
    previousWorkspaceRef.current = workspaceDirectory
    if (previous !== null && workspaceDirectory !== previous && kind !== 'pdf' && hadPdfTabsRef.current) {
      clearMuPdfWarmPool(() => {
        const active = useEditorStore.getState().currentFile
        return !active || getDocKind(active) !== 'pdf'
      })
    }
  }, [kind, workspaceDirectory])

  useEffect(() => () => {
    if (hadPdfTabsRef.current) {
      hadPdfTabsRef.current = false
      clearMuPdfWarmPool()
    }
  }, [])

  // PDF 也要注册外壳快捷键（Ctrl+Tab/W/O/P），否则 PDF 标签激活时它们全部失效
  const binaryKind = kind === 'word' || kind === 'excel' || kind === 'slide' || kind === 'pdf'
    ? kind
    : null
  const tabNav = useMemo(
    () => ({
      nextTab: () => switchTabByOffset(1),
      previousTab: () => switchTabByOffset(-1),
      closeActiveTab,
    }),
    [switchTabByOffset, closeActiveTab],
  )
  useBinaryDocShortcuts(
    binaryKind,
    saveRef,
    tabNav,
    printRef,
    undoRef,
    redoRef,
    wordShortcutsRef,
    undefined,
    undefined,
    selectAllRef,
    copyRef,
  )

  const codeHandlers = useMemo<ShortcutHandlerMap>(() => ({
    save: () => {
      const pending = saveRef.current?.()
      if (pending) {
        void pending.catch((error) => {
          console.error('Document save failed', error)
        })
      }
    },
    nextTab: () => switchTabByOffset(1),
    previousTab: () => switchTabByOffset(-1),
    close: closeActiveTab,
    cut: () => delegateCodeEditorClipboardAction('cut'),
    copy: () => delegateCodeEditorClipboardAction('copy'),
    paste: () => delegateCodeEditorClipboardAction('paste'),
    selectAll: () => false,
    undo: () => false,
    redo: () => false,
  }), [closeActiveTab, switchTabByOffset])
  useOfficeShortcuts('text', codeHandlers, kind === 'code')

  // Empty-state still supports open / new window / shortcut settings
  const emptyHandlers = useMemo<ShortcutHandlerMap>(
    () => ({
      open: () => {
        void (async () => {
          const selected = await desktopApi.files.selectFile('all')
          if (!selected) return
          const target = selected.path
          // 图片等文件交给系统默认应用打开
          if (isImageFile(target)) {
            await desktopApi.files.openExternal(target)
            return
          }
          // 立即切换文件渲染编辑器，最近文件记录后台完�?
          preloadEditorForPath(target)
          await desktopApi.files.open(target)
          setCurrentFile(target)
        })().catch((error: unknown) => {
          console.error('Failed to open the selected document', error)
        })
      },
      newWindow: () => {
        void desktopApi.app.newWindow()
      },
    }),
    [setCurrentFile],
  )
  useOfficeShortcuts('text', emptyHandlers, !currentFile)

  const renderContent = () => {
    if (!currentFile) {
      return (
        <div className="relative flex flex-1 flex-col items-center justify-center gap-4 text-muted-foreground">
          <FileText className="h-16 w-16 opacity-20" />
          <div className="text-center">
            <p className="text-lg font-medium">{t('lightweightOffice.selectFileStart')}</p>
            <p className="mt-2 text-xs text-green-600">
              {t('lightweightOffice.lightweightModule')} {MODULE_ID} ·{' '}
              {t('lightweightOffice.version', { version: MODULE_VERSION })} ·{' '}
              {t('lightweightOffice.noDocumentServer')}
            </p>
            <button
              type="button"
              className="mt-4 inline-flex items-center gap-2 rounded-md border border-black/10 px-3 py-1.5 text-sm text-foreground hover:bg-black/[0.04] dark:border-white/10 dark:hover:bg-white/[0.06]"
              onClick={() => setShortcutSettingsOpen(true)}
              data-testid="open-shortcut-settings-empty"
            >
              <Keyboard className="h-4 w-4" />
              {t('appShell.shortcutSettings')}
            </button>
          </div>
        </div>
      )
    }

    if (kind === 'word') {
      return (
        <div className="relative flex h-full min-h-0 flex-1 flex-col">
          <Suspense
            fallback={<DocumentLoadingSkeleton kind="word" label={t('wordEditor.loading')} />}
          >
            <WordEditor
              filePath={currentFile}
              onReady={handleReady}
              onDirty={handleDirty}
              onSaveSuccess={handleSaveSuccess}
              onRegisterSave={handleRegisterSave}
              onRegisterPrint={handleRegisterPrint}
              onRegisterShortcuts={handleRegisterWordShortcuts}
            />
          </Suspense>
          <ShortcutFloatButton onClick={() => setShortcutSettingsOpen(true)} />
        </div>
      )
    }

    if (kind === 'excel') {
      return (
        <div className="relative flex h-full min-h-0 flex-1 flex-col">
          <Suspense
            fallback={<DocumentLoadingSkeleton kind="excel" label={t('excelEditor.loading')} />}
          >
            <ExcelEditor
              filePath={currentFile}
              onReady={handleReady}
              onDirty={handleDirty}
              onSaveSuccess={handleSaveSuccess}
              onRegisterSave={handleRegisterSave}
              onRegisterPrint={handleRegisterPrint}
            />
          </Suspense>
          <ShortcutFloatButton onClick={() => setShortcutSettingsOpen(true)} />
        </div>
      )
    }

    if (kind === 'pdf') {
      // PDF 自管缩放（data-manages-document-zoom）：只放大页面位图宽度，
      // 标签栏在外层保持固定尺寸
      return (
        <div className="min-h-0 flex-1 overflow-hidden">
          <Suspense
            fallback={<DocumentLoadingSkeleton kind="pdf" label={t('pdfViewer.loadingPdf')} />}
          >
            <PdfViewer
              filePath={currentFile}
              onReady={handleReady}
              onDirty={handleDirty}
              onSaveSuccess={handleSaveSuccess}
              onRegisterSave={handleRegisterSave}
              onRegisterPrint={handleRegisterPrint}
              onRegisterUndo={handleRegisterUndo}
              onRegisterRedo={handleRegisterRedo}
              onRegisterSelectAll={handleRegisterSelectAll}
              onRegisterCopy={handleRegisterCopy}
            />
          </Suspense>
        </div>
      )
    }

    if (kind === 'slide') {
      return (
        <Suspense
          fallback={<DocumentLoadingSkeleton kind="slide" label={t('presentationViewer.loading')} />}
        >
          <PresentationViewer
            filePath={currentFile}
            onReady={handleReady}
            onDirty={handleDirty}
            onSaveSuccess={handleSaveSuccess}
            onRegisterSave={handleRegisterSave}
            onRegisterPrint={handleRegisterPrint}
          />
        </Suspense>
      )
    }

    if (kind === 'code') {
      return (
        <Suspense
          fallback={<DocumentLoadingSkeleton kind="code" label={t('codeEditor.loading')} />}
        >
          <CodeEditor
            filePath={currentFile}
            onReady={handleReady}
            onDirty={handleDirty}
            onSaveSuccess={handleSaveSuccess}
            onRegisterSave={handleRegisterSave}
            onShellNextTab={() => switchTabByOffset(1)}
            onShellPreviousTab={() => switchTabByOffset(-1)}
            onShellCloseTab={closeActiveTab}
          />
        </Suspense>
      )
    }

    return (
      <Suspense
        fallback={<DocumentLoadingSkeleton kind="text" label={t('notepad.loadingTextFile')} />}
      >
        <TextEditor
          filePath={currentFile}
          onReady={handleReady}
          onDirty={handleDirty}
          onSaveSuccess={handleSaveSuccess}
          onRegisterSave={handleRegisterSave}
          showTabBar={false}
          onShellNextTab={() => switchTabByOffset(1)}
          onShellPreviousTab={() => switchTabByOffset(-1)}
          onShellCloseTab={closeActiveTab}
        />
      </Suspense>
    )
  }

  return (
    <EditorPanel>
      <div className="flex h-full min-h-0 flex-1 flex-col overflow-hidden">
        {tabs.length > 0 && (
          <DocumentTabBar
            tabs={tabs}
            activeTabId={activeTabId}
            onSelect={switchTab}
            onClose={closeTab}
            onReorder={reorderTabs}
            onNew={newDocument}
            showKindIcons
            testId="shell-document-tab-bar"
          />
        )}
        {/* Distinct editor engines own distinct DOM and observer lifetimes.
            Do not hide the previous engine inside a reused, suspended boundary. */}
        <Fragment key={(kind ?? 'empty') + ':' + editorReset}>{renderContent()}</Fragment>
      </div>
      {shortcutSettingsOpen && (
        <ShortcutSettingsModal onClose={() => setShortcutSettingsOpen(false)} />
      )}
      {savePromptTab && (
        <SaveConfirmDialog
          key={savePromptTab.id}
          isOpen={Boolean(savePromptTab)}
          fileName={savePromptTab.name}
          onSave={handleDialogSave}
          onDontSave={handleDialogDontSave}
          onCancel={handleDialogCancel}
        />
      )}
      {navigationPrompt && (
        <SaveConfirmDialog
          key={navigationPrompt.tab.id}
          isOpen
          fileName={navigationPrompt.tab.name}
          onSave={saveBeforeNavigate}
          onDontSave={discardBeforeNavigate}
          onCancel={clearNavigationPrompt}
        />
      )}
      {guardPromptTab && (
        <SaveConfirmDialog
          key={guardPromptTab.id}
          isOpen={Boolean(guardPromptTab)}
          fileName={guardPromptTab.name}
          onSave={handleGuardSave}
          onDontSave={handleGuardDontSave}
          onCancel={handleGuardCancel}
        />
      )}
    </EditorPanel>
  )
}
