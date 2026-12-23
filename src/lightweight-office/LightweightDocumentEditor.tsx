import { desktopApi } from '@/platform'
import {
  Fragment,
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type MutableRefObject,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from 'react'
import { FileText, Keyboard } from 'lucide-react'
import {
  commitDocumentNavigation,
  hasUnreportedDraft,
  registerDocumentNavigationGuard,
  useEditorStore,
} from '@/stores/editor.store'
import { useFileSessionStore } from '@/stores/file-session.store'
import {
  useGlobalOfficeShortcutListener,
  useOfficeShortcuts,
  type ShortcutHandlerMap,
} from '@/lib/office-shortcuts'
import { ShortcutSettingsPanel } from '@/components/shortcuts/ShortcutSettingsPanel'
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@/components/ui/tooltip'
import { useTranslation } from '@/lib/i18n/runtime'
import { WaitingText } from '@/components/ui/animated-ellipsis'
import { MODULE_ID, MODULE_VERSION } from './config'
import {
  getDocKind,
  isImageFile,
} from './utils/file-io'
import { tabIndexByOffset } from './document-tabs'
import { DocumentTabBar } from './components/DocumentTabBar'
import { SaveConfirmDialog } from './components/SaveConfirmDialog'
import { registerCloseGuardHandler } from '@/lib/close-guard'
import { useModalDialog } from '@/lib/use-modal-dialog'

// 关闭标签时轮询等待 save handler 注册的节奏（配合上方 5s 截止时间）。
const SAVE_HANDLER_POLL_INTERVAL_MS = 25

const WordEditor = lazy(async () => {
  const module = await import('./editors/WordEditor')
  return { default: module.WordEditor }
})

const ExcelEditor = lazy(async () => {
  const module = await import('./editors/ExcelEditor')
  return { default: module.ExcelEditor }
})

const PdfViewer = lazy(async () => {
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
  return desktopApi.app.platform === 'win32'
    ? left.toLowerCase() === right.toLowerCase()
    : left === right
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
function EditorPanel({ children }: { children: ReactNode }) {
  return (
    <div className="flex h-full min-h-0 w-full flex-1 flex-col overflow-hidden">
      {children}
    </div>
  )
}

function ShortcutSettingsModal({ onClose }: { onClose: () => void }) {
  const { t } = useTranslation()
  // #10: initial focus, Esc to close, Tab focus cycling inside the dialog.
  const sectionRef = useModalDialog<HTMLElement>({ onClose, initialFocus: 'first' })

  return (
    <div
      className="absolute inset-0 z-50 flex items-center justify-center bg-black/25 p-4 backdrop-blur-[1px]"
      role="presentation"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose()
      }}
    >
      <section
        ref={sectionRef}
        tabIndex={-1}
        className="flex max-h-[calc(100%-2rem)] w-full max-w-[720px] flex-col rounded-2xl border border-black/10 bg-[#f9f9f9] text-[#1f1f1f] shadow-2xl outline-none dark:border-white/10 dark:bg-[#2b2b2b] dark:text-[#f5f5f5]"
        role="dialog"
        aria-modal="true"
        aria-label={t('appShell.shortcutSettings')}
      >
        <header className="flex h-12 items-center justify-between px-5">
          <h2 className="flex items-center gap-2 text-[16px] font-semibold">
            <Keyboard className="h-4 w-4" />
            {t('appShell.shortcutSettings')}
          </h2>
          <button
            type="button"
            className="flex h-8 w-8 items-center justify-center rounded-lg hover:bg-black/[0.07] dark:hover:bg-white/[0.08]"
            aria-label={t('appShell.close')}
            onClick={onClose}
          >
            ×
          </button>
        </header>
        <div className="min-h-0 overflow-y-auto px-5 pb-5">
          <ShortcutSettingsPanel onClose={onClose} />
        </div>
      </section>
    </div>
  )
}

/**
 * Shared Office-style shortcuts for Word / Excel / PDF shells.
 * Text editor registers its own richer handler map.
 * PDF 借用 word 上下文注册（nav/file 类绑定的 contexts 都是 'all'）；
 * 缩放/适配/旋转等由 PdfViewer 自己的按键监听处理，这里不注册对�?handler�?
 * dispatch 会以 no-handler 放行，不拦截事件�?
 */
function useBinaryDocShortcuts(
  kind: 'word' | 'excel' | 'slide' | 'pdf' | null,
  saveRef: MutableRefObject<(() => Promise<void>) | null>,
  tabNav?: {
    nextTab: () => void
    previousTab: () => void
    /** Ctrl+W �?close the active shell document tab (not just clear currentFile). */
    closeActiveTab: () => void
  },
) {
  const setCurrentFile = useEditorStore((s) => s.setCurrentFile)

  const handlers = useMemo<ShortcutHandlerMap>(() => {
    if (!kind) return {}
    return {
      save: () => {
        const pending = saveRef.current?.()
        if (pending) {
          void pending.catch((error) => {
            console.error('Document save failed', error)
          })
        }
      },
      nextTab: () => tabNav?.nextTab(),
      previousTab: () => tabNav?.previousTab(),
      open: () => {
        void (async () => {
          const selected = await desktopApi.files.selectFile('all')
          if (!selected) return
          const target = selected.path
          // 图片等文件交给系统默认应用打开
          if (isImageFile(target)) {
            void desktopApi.files.openExternal(target)
            return
          }
          // 立即切换文件渲染编辑器，最近文件记录后台完�?
          void desktopApi.files.open(target)
          setCurrentFile(target)
        })()
      },
      print: () => {
        window.print()
      },
      // Must remove the tab from DocumentTabBar; setCurrentFile(null) alone leaves it.
      close: () => {
        tabNav?.closeActiveTab()
      },
      closeWindow: () => {
        void desktopApi.app.close()
      },
      // Zoom: Word stays with DocumentZoom; Excel delegates to Fortune Sheet.
      // Clipboard roles stay with the native webview when we return false.
      cut: () => false,
      copy: () => false,
      paste: () => false,
      selectAll: () => false,
      undo: () => false,
      redo: () => false,
    }
  }, [kind, saveRef, setCurrentFile, tabNav])

  useOfficeShortcuts(kind === 'excel' ? 'excel' : 'word', handlers, Boolean(kind))
}

const SHORTCUT_POSITION_KEY = 'officeagentic-shortcut-position'
const TOP_BOTTOM_BAR_GAP = 8
const SNAP_DISTANCE = 12

interface ShortcutPosition { x: number; y: number }

function readStoredPosition(): ShortcutPosition | null {
  try {
    const raw = localStorage.getItem(SHORTCUT_POSITION_KEY)
    if (!raw) return null
    const parsed = JSON.parse(raw) as ShortcutPosition
    return Number.isFinite(parsed.x) && Number.isFinite(parsed.y) ? parsed : null
  } catch {
    return null
  }
}

/** Floating shortcuts button, draggable within the area with edge snapping. */
function ShortcutFloatButton({ onClick }: { onClick: () => void }) {
  const { t } = useTranslation()
  const [position, setPosition] = useState<ShortcutPosition | null>(readStoredPosition)
  const buttonRef = useRef<HTMLButtonElement | null>(null)
  const dragRef = useRef<{ pointerId: number; offsetX: number; offsetY: number; moved: boolean } | null>(null)

  const clampAndSnap = useCallback((x: number, y: number): ShortcutPosition => {
    const button = buttonRef.current
    const parent = button?.parentElement
    if (!button || !parent) return { x, y }
    const w = button.offsetWidth
    const h = button.offsetHeight
    const maxX = parent.clientWidth - w
    const maxY = parent.clientHeight - h
    let nx = Math.min(Math.max(0, x), Math.max(0, maxX))
    let ny = Math.min(Math.max(TOP_BOTTOM_BAR_GAP, y), Math.max(TOP_BOTTOM_BAR_GAP, maxY - TOP_BOTTOM_BAR_GAP))
    // Snap to edges and to top/bottom bars
    if (nx <= SNAP_DISTANCE) nx = 0
    if (maxX - nx <= SNAP_DISTANCE) nx = maxX
    if (ny - TOP_BOTTOM_BAR_GAP <= SNAP_DISTANCE) ny = TOP_BOTTOM_BAR_GAP
    if (maxY - ny <= SNAP_DISTANCE) ny = maxY - TOP_BOTTOM_BAR_GAP
    return { x: Math.round(nx), y: Math.round(ny) }
  }, [])

  const handlePointerDown = (event: ReactPointerEvent<HTMLButtonElement>) => {
    if (event.button !== 0) return
    const button = event.currentTarget
    const rect = button.getBoundingClientRect()
    dragRef.current = {
      pointerId: event.pointerId,
      offsetX: event.clientX - rect.left,
      offsetY: event.clientY - rect.top,
      moved: false,
    }
    button.setPointerCapture(event.pointerId)
  }

  const handlePointerMove = (event: ReactPointerEvent<HTMLButtonElement>) => {
    const drag = dragRef.current
    if (!drag || drag.pointerId !== event.pointerId) return
    const parent = buttonRef.current?.parentElement
    if (!parent) return
    const parentRect = parent.getBoundingClientRect()
    const next = clampAndSnap(
      event.clientX - parentRect.left - drag.offsetX,
      event.clientY - parentRect.top - drag.offsetY,
    )
    drag.moved = true
    setPosition(next)
  }

  const endDrag = (event: ReactPointerEvent<HTMLButtonElement>) => {
    const drag = dragRef.current
    if (!drag || drag.pointerId !== event.pointerId) return
    if (buttonRef.current?.hasPointerCapture(event.pointerId)) {
      buttonRef.current.releasePointerCapture(event.pointerId)
    }
    dragRef.current = null
    if (drag.moved && position) {
      try { localStorage.setItem(SHORTCUT_POSITION_KEY, JSON.stringify(position)) } catch { /* ignore */ }
    }
  }

  return (
    <TooltipProvider delayDuration={300}>
      <Tooltip>
        <TooltipTrigger asChild>
          <button
            ref={buttonRef}
            type="button"
            className="absolute z-20 flex h-8 items-center gap-1.5 rounded-md border border-black/10 bg-white/95 px-2.5 text-[12px] shadow-sm hover:bg-white dark:border-white/10 dark:bg-[#2a2a2a]/95 dark:hover:bg-[#2a2a2a] touch-none"
            style={position
              ? { left: position.x, top: position.y, right: 'auto', bottom: 'auto' }
              : { right: 12, bottom: 48 }}
            onClick={(event) => {
              if (dragRef.current?.moved) { event.preventDefault(); return }
              onClick()
            }}
            onPointerDown={handlePointerDown}
            onPointerMove={handlePointerMove}
            onPointerUp={endDrag}
            onPointerCancel={endDrag}
            data-testid="open-shortcut-settings"
          >
            <Keyboard className="h-3.5 w-3.5" />
            {t('appShell.shortcuts')}
          </button>
        </TooltipTrigger>
        <TooltipContent side="top" className="max-w-[260px]">
          <p className="text-[13px] font-semibold leading-tight">{t('appShell.shortcutSettings')}</p>
          <p className="mt-1 text-[12px] leading-snug opacity-75">{t('appShell.shortcuts')}</p>
        </TooltipContent>
      </Tooltip>
    </TooltipProvider>
  )
}

export function LightweightDocumentEditor() {
  const { t } = useTranslation()
  const currentFile = useEditorStore((s) => s.currentFile)
  const setEditorReady = useEditorStore((s) => s.setEditorReady)
  const setIsDirty = useEditorStore((s) => s.setIsDirty)
  const setCurrentFile = useEditorStore((s) => s.setCurrentFile)
  const sessionHydrated = useFileSessionStore((state) => state.hydrated)
  const restoredOpenFiles = useFileSessionStore((state) => state.openFiles)
  const restoredActiveFile = useFileSessionStore((state) => state.activeFile)
  const setSessionDocuments = useFileSessionStore((state) => state.setDocuments)
  const saveRef = useRef<(() => Promise<void>) | null>(null)
  const savePathRef = useRef<string | null>(null)
  const draftRevisions = useRef(new Map<string, number>())
  const [shortcutSettingsOpen, setShortcutSettingsOpen] = useState(false)

  const [tabs, setTabs] = useState<TabItem[]>([])
  const [activeTabId, setActiveTabId] = useState<string>('')
  const activeTabIdRef = useRef('')
  const tabsRef = useRef<TabItem[]>([])
  const sessionRestoreAppliedRef = useRef(false)
  const [sessionReadyToPersist, setSessionReadyToPersist] = useState(false)

  const activateTab = useCallback((tabId: string) => {
    activeTabIdRef.current = tabId
    setActiveTabId(tabId)
  }, [])

  const switchTab = useCallback(
    (tabId: string) => {
      const tab = tabsRef.current.find((t) => t.id === tabId)
      if (tab) setCurrentFile(tab.path, tab.name)
    },
    [setCurrentFile],
  )

  const switchTabByOffset = useCallback(
    (offset: 1 | -1) => {
      const list = tabsRef.current
      if (list.length === 0) return
      const currentIndex = list.findIndex((tab) => tab.id === activeTabId)
      const nextIndex = tabIndexByOffset(list.length, currentIndex, offset)
      const next = list[nextIndex]
      if (next) switchTab(next.id)
    },
    [activeTabId, switchTab],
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

  const performCloseTab = useCallback(
    (tabId: string) => {
      const currentTabs = tabsRef.current
      const index = currentTabs.findIndex((t) => t.id === tabId)
      if (index < 0) return
      draftRevisions.current.delete(tabId)

      const remaining = currentTabs.filter((t) => t.id !== tabId)
      tabsRef.current = remaining
      setTabs(remaining)

      if (activeTabIdRef.current !== tabId) return
      const selected = useEditorStore.getState().currentFile
      if (selected && !sameDocumentPath(currentTabs[index].path, selected)) return

      if (remaining.length > 0) {
        // Prefer neighbor (like browser tabs), not always the first tab.
        const nextTab = remaining[Math.min(index, remaining.length - 1)]
        activateTab(nextTab.id)
        commitDocumentNavigation(nextTab.path, nextTab.name)
      } else {
        activateTab('')
        commitDocumentNavigation(null)
      }
    },
    [activateTab],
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

  const saveTab = useCallback(async (tab: TabItem, isCurrent: () => boolean = () => true) => {
    if (tab.id !== activeTabIdRef.current) {
      if (tabsRef.current.some((item) => item.id === activeTabIdRef.current && item.dirty)) {
        throw new Error('Save the currently selected document before switching')
      }
      activateTab(tab.id)
      commitDocumentNavigation(tab.path, tab.name)
    }

    const deadline = Date.now() + 5_000
    while (isCurrent() && Date.now() < deadline) {
      const save = saveRef.current
      if (
        save
        && savePathRef.current === tab.path
        && useEditorStore.getState().currentFile === tab.path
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
    await saveTab(tab, isCurrent)
    if (isCurrent()) prompt('save')
  }, [guardPromptTab, saveTab])

  const handleGuardDontSave = useCallback(() => {
    finishGuardPrompt('discard')
  }, [finishGuardPrompt])

  const handleGuardCancel = useCallback(() => {
    finishGuardPrompt('cancel')
  }, [finishGuardPrompt])

  const closeActiveTab = useCallback(() => {
    const id = activeTabId || tabsRef.current[0]?.id
    if (id) closeTab(id)
  }, [activeTabId, closeTab])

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
    if (useEditorStore.getState().currentFile === currentFile) setIsDirty(dirty)
  }, [currentFile, setIsDirty])

  const handleDirty = useCallback(() => updateDirty(true), [updateDirty])
  const handleSaveSuccess = useCallback(() => updateDirty(false), [updateDirty])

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
        if (disposed || token !== pendingRequest || useEditorStore.getState().currentFile !== path) return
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

    const currentPath = useEditorStore.getState().currentFile
    const paths = [...restoredOpenFiles]
    if (currentPath && !paths.some((path) => sameDocumentPath(path, currentPath))) {
      paths.push(currentPath)
    }
    const restoredTabs = paths.map(createTab)
    tabsRef.current = restoredTabs
    setTabs(restoredTabs)

    const targetPath = currentPath
      ?? restoredTabs.find((tab) => (
        restoredActiveFile && sameDocumentPath(tab.path, restoredActiveFile)
      ))?.path
      ?? restoredTabs.at(-1)?.path
      ?? null
    const targetTab = targetPath
      ? restoredTabs.find((tab) => sameDocumentPath(tab.path, targetPath))
      : undefined
    activateTab(targetTab?.id ?? '')
    if (targetTab && (!currentPath || !sameDocumentPath(currentPath, targetTab.path))) {
      setCurrentFile(targetTab.path, targetTab.name)
    }
    setSessionReadyToPersist(true)
  }, [
    activateTab,
    restoredActiveFile,
    restoredOpenFiles,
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
      } else if (activeTabId !== existing.id) {
        activateTab(existing.id)
      }
    }
  }, [activateTab, currentFile, activeTabId])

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
    if (fn && useEditorStore.getState().currentFile === currentFile) {
      saveRef.current = fn
      savePathRef.current = currentFile
    } else if (!fn && savePathRef.current === currentFile) {
      saveRef.current = null
      savePathRef.current = null
    }
  }, [currentFile])

  const handleReady = useCallback(() => {
    if (useEditorStore.getState().currentFile === currentFile) setEditorReady(true)
  }, [currentFile, setEditorReady])

  useEffect(() => {
    // Child effects may already have registered this file's handler.
    if (savePathRef.current !== currentFile) {
      saveRef.current = null
      savePathRef.current = null
      setEditorReady(false)
    }
    const tab = tabsRef.current.find((item) => currentFile && sameDocumentPath(item.path, currentFile))
    setIsDirty(tab?.dirty ?? false)
    void desktopApi.documents.setCurrentFile(currentFile)
  }, [currentFile, setEditorReady, setIsDirty])

  // Shared Office shortcut dispatch for all document kinds
  useGlobalOfficeShortcutListener(!savePromptTab && !guardPromptTab && !navigationPrompt)

  const kind = currentFile ? getDocKind(currentFile) : null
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
  useBinaryDocShortcuts(binaryKind, saveRef, tabNav)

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
    cut: () => false,
    copy: () => false,
    paste: () => false,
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
            void desktopApi.files.openExternal(target)
            return
          }
          // 立即切换文件渲染编辑器，最近文件记录后台完�?
          void desktopApi.files.open(target)
          setCurrentFile(target)
        })()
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
            fallback={(
              <div className="flex min-h-0 flex-1 items-center justify-center bg-background text-sm text-muted-foreground">
                <WaitingText text={t('wordEditor.loading')} />
              </div>
            )}
          >
            <WordEditor
              filePath={currentFile}
              onReady={handleReady}
              onDirty={handleDirty}
              onSaveSuccess={handleSaveSuccess}
              onRegisterSave={handleRegisterSave}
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
            fallback={(
              <div className="flex min-h-0 flex-1 items-center justify-center bg-background text-sm text-muted-foreground">
                <WaitingText text={t('excelEditor.loading')} />
              </div>
            )}
          >
            <ExcelEditor
              filePath={currentFile}
              onReady={handleReady}
              onDirty={handleDirty}
              onSaveSuccess={handleSaveSuccess}
              onRegisterSave={handleRegisterSave}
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
            fallback={(
              <div className="flex h-full min-h-0 flex-1 items-center justify-center bg-background text-sm text-muted-foreground">
                <WaitingText text={t('pdfViewer.loadingPdf')} />
              </div>
            )}
          >
            <PdfViewer
              filePath={currentFile}
              onReady={handleReady}
              onDirty={handleDirty}
              onSaveSuccess={handleSaveSuccess}
              onRegisterSave={handleRegisterSave}
            />
          </Suspense>
        </div>
      )
    }

    if (kind === 'slide') {
      return (
        <Suspense
          fallback={(
            <div className="flex min-h-0 flex-1 items-center justify-center bg-background text-sm text-muted-foreground">
              <WaitingText text={t('presentationViewer.loading')} />
            </div>
          )}
        >
          <PresentationViewer
            filePath={currentFile}
            onReady={handleReady}
            onDirty={handleDirty}
            onSaveSuccess={handleSaveSuccess}
            onRegisterSave={handleRegisterSave}
          />
        </Suspense>
      )
    }

    if (kind === 'code') {
      return (
        <Suspense
          fallback={(
            <div className="flex min-h-0 flex-1 items-center justify-center bg-background text-sm text-muted-foreground">
              <WaitingText text={t('codeEditor.loading')} />
            </div>
          )}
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
        fallback={(
          <div className="flex min-h-0 flex-1 items-center justify-center bg-background text-sm text-muted-foreground">
            <WaitingText text={t('notepad.loadingTextFile')} />
          </div>
        )}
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
        <Fragment key={editorReset}>{renderContent()}</Fragment>
      </div>
      {shortcutSettingsOpen && (
        <ShortcutSettingsModal onClose={() => setShortcutSettingsOpen(false)} />
      )}
      {savePromptTab && (
        <SaveConfirmDialog
          isOpen={Boolean(savePromptTab)}
          fileName={savePromptTab.name}
          onSave={handleDialogSave}
          onDontSave={handleDialogDontSave}
          onCancel={handleDialogCancel}
        />
      )}
      {navigationPrompt && (
        <SaveConfirmDialog
          isOpen
          fileName={navigationPrompt.tab.name}
          onSave={saveBeforeNavigate}
          onDontSave={discardBeforeNavigate}
          onCancel={clearNavigationPrompt}
        />
      )}
      {guardPromptTab && (
        <SaveConfirmDialog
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
