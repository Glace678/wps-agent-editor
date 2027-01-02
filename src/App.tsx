import { parentDirectory } from '@/lib/path'
import { desktopApi, isTauriAvailable } from '@/platform'
import { subscribeDesktopEvent } from '@/lib/desktop-events'
import { useEffect, useRef, useState } from 'react'
import { Check, ChevronDown, ChevronUp, Copy, TriangleAlert, X } from 'lucide-react'
import { AppLayout } from '@/components/layout/AppLayout'
import { useFileStore } from '@/stores/file.store'
import { useEditorStore } from '@/stores/editor.store'
import { usePanelStore } from '@/stores/panel.store'
import { selectFileSession, useFileSessionStore } from '@/stores/file-session.store'
import type { FileSessionState } from '@/types/desktop-api'
import { useAgentBridge } from '@/lightweight-office'
import { useNativeCloseGuard } from '@/lib/use-native-close-guard'
import {
  installFileSessionPersistence,
  restoreStartupFileSession,
} from '@/lib/file-session-persistence'
import { installCacheVisibilityLifecycle } from '@/lib/cache-lifecycle'
import { installNativeWindowEvents } from '@/lib/window-events'
import { safeStorage } from '@/lib/safe-storage'
import { prewarmSystemFonts } from '@/lightweight-office/utils/system-fonts'
import { isImageFile } from '@/lightweight-office/utils/file-io'
import { preloadEditorForPath } from '@/lightweight-office/utils/editor-preload'
import { useTranslation } from '@/lib/i18n/runtime'
import {
  CHORD_OVERRIDES_EVENT,
  buildNativeMenuAccelerators,
  getChordOverrides,
  initChordOverridesFromStorage,
  invokeOfficeAction,
  loadChordOverrides,
  type OfficeActionId,
} from '@/lib/office-shortcuts'
import { invokeDocumentZoomCommand } from '@/components/layout/modules/DocumentZoom'
import { formatPlatformPasteHint, isEditable, performClipboardPaste } from '@/lib/clipboard-paste'
import { isDocumentImeComposing } from '@/lib/ime'
import { hasActiveModalDialog } from '@/lib/office-shortcuts/useGlobalOfficeShortcutListener'
import { hasActiveNonEditableDocumentOwner } from '@/lightweight-office/document-shortcuts'
import { AGENT_COLLABORATION_ENABLED } from '@/lib/agent-collaboration'
import {
  APP_MENU_NEW_AGENT_EVENT,
  APP_MENU_RUN_MULTI_AGENT_EVENT,
  isShortcutRecorderFocused,
  shouldIgnoreNativeMenuAction,
} from '@/lib/app-menu-events'
import type { RecoveryNotice } from '@/types/desktop-api'
import {
  mergeRecoveryNotices,
  RECOVERY_NOTICES_EVENT,
  recoveryNoticeKey,
} from '@/lib/recovery-notices'

type EditMenuAction = Extract<
  OfficeActionId,
  'undo' | 'redo' | 'cut' | 'copy' | 'paste' | 'selectAll'
>
type ZoomMenuAction = Extract<OfficeActionId, 'zoomIn' | 'zoomOut' | 'zoomReset'>

let lastFocusedEditable: WeakRef<HTMLElement> | HTMLElement | null = null

function setLastFocusedEditable(element: HTMLElement | null): void {
  if (!element) {
    lastFocusedEditable = null
    return
  }
  lastFocusedEditable = typeof WeakRef === 'function' ? new WeakRef(element) : element
}

function readLastFocusedEditable(): HTMLElement | null {
  if (!lastFocusedEditable) return null
  if (typeof WeakRef === 'function' && lastFocusedEditable instanceof WeakRef) {
    const element = lastFocusedEditable.deref() ?? null
    if (!element) {
      lastFocusedEditable = null
    }
    return element
  }
  return lastFocusedEditable as HTMLElement
}

function isMenuFocusTarget(target: EventTarget | null): boolean {
  return target instanceof Element
    && Boolean(target.closest('[role="menubar"], [role="menu"], [role="menuitem"]'))
}

export function rememberFocusedEditable(target: EventTarget | null): void {
  if (isMenuFocusTarget(target)) return
  if (target instanceof HTMLElement && isEditable(target)) {
    setLastFocusedEditable(target)
  } else {
    setLastFocusedEditable(null)
  }
}

export function restoreFocusedEditable(): HTMLElement | null {
  const active = document.activeElement
  if (active instanceof HTMLElement && !isMenuFocusTarget(active) && isEditable(active)) {
    setLastFocusedEditable(active)
    return active
  }
  const remembered = readLastFocusedEditable()
  if (remembered && remembered.isConnected && isEditable(remembered)) {
    try {
      remembered.focus({ preventScroll: true })
    } catch {
      remembered.focus()
    }
    return remembered
  }
  setLastFocusedEditable(null)
  return null
}

function resolveActiveModalEditable(): HTMLElement | null {
  const active = document.activeElement
  if (
    active instanceof HTMLElement
    && !isMenuFocusTarget(active)
    && isEditable(active)
    && Boolean(active.closest('[role="dialog"][aria-modal="true"]'))
  ) {
    setLastFocusedEditable(active)
    return active
  }
  const remembered = readLastFocusedEditable()
  if (
    remembered
    && remembered.isConnected
    && isEditable(remembered)
    && Boolean(remembered.closest('[role="dialog"][aria-modal="true"]'))
  ) {
    try {
      remembered.focus({ preventScroll: true })
    } catch {
      remembered.focus()
    }
    return remembered
  }
  return null
}

/**
 * Handles native Edit menu actions when an active modal dialog (e.g. Settings)
 * owns focus inside an editable control, without routing the action to any
 * background document editor.
 */
export function runModalEditableEditMenuAction(
  action: EditMenuAction,
  fallbackCommand: string,
  pasteHint?: string,
): boolean {
  if (!hasActiveModalDialog()) return false
  if (isShortcutRecorderFocused() || isDocumentImeComposing()) return false
  const modalTarget = resolveActiveModalEditable()
  if (!modalTarget) return false
  if (action === 'paste') {
    void performClipboardPaste(
      pasteHint ?? formatPlatformPasteHint('Press Ctrl+V to paste'),
      modalTarget,
    )
    return true
  }
  document.execCommand(fallbackCommand)
  return true
}

export function runEditMenuAction(
  action: EditMenuAction,
  fallbackCommand: string,
  pasteHint?: string,
): void {
  const restoredTarget = restoreFocusedEditable()
  if (!invokeOfficeAction(action, { source: 'menu', pasteHint })) {
    // Binary editors intentionally defer keyboard chords to the WebView. A menu
    // selection needs an explicit command because no keyboard default follows.
    if (action === 'paste') {
      // execCommand('paste') is rejected by Chromium: read the clipboard and
      // insert ourselves, or hint the user to press Ctrl+V.
      void performClipboardPaste(
        pasteHint ?? formatPlatformPasteHint('Press Ctrl+V to paste'),
        restoredTarget,
      )
      return
    }
    if (action === 'selectAll' && !restoredTarget && hasActiveNonEditableDocumentOwner()) {
      // Canvas-backed editors (Excel, PDF, Presentation) own the document surface;
      // falling back to document.execCommand('selectAll') would select app chrome text.
      return
    }
    document.execCommand(fallbackCommand)
  }
}

function runZoomMenuAction(action: ZoomMenuAction): void {
  if (invokeOfficeAction(action)) return
  // 显式命令调用：旧实现派发合成 KeyboardEvent，但目标带 data-manages-document-zoom，
  // DocumentZoom 的 guard 必然吞掉该事件，菜单缩放对所有编辑器都是死路径。
  invokeDocumentZoomCommand(action)
}

export default function App() {
  const setRecentFiles = useFileStore((state) => state.setRecentFiles)
  const saveWarning = useEditorStore((state) => state.saveWarning)
  const setSaveWarning = useEditorStore((state) => state.setSaveWarning)
  const { t, language } = useTranslation()
  const [recoveryNotices, setRecoveryNotices] = useState<RecoveryNotice[]>([])
  const [recoveryDetailsExpanded, setRecoveryDetailsExpanded] = useState(false)
  const [copiedRecoveryPath, setCopiedRecoveryPath] = useState<string | null>(null)
  const dismissedRecoveryKeysRef = useRef<Set<string>>(new Set())
  const copyFeedbackTimerRef = useRef<number | null>(null)
  const fileOpenSeqRef = useRef(0)
  const folderOpenSeqRef = useRef(0)
  useAgentBridge()
  useNativeCloseGuard()

  useEffect(() => {
    if (!isTauriAvailable()) return
    // A pending update is healthy only after the renderer mounted and completed
    // a native IPC round trip. Failure leaves the independent guardian armed.
    void desktopApi.app.markStartupHealthy().catch((error: unknown) => {
      console.error('[startup-health] Failed to confirm the updated application', error)
    })
  }, [])

  useEffect(() => {
    if (!isTauriAvailable()) return
    let disposed = false
    let unlisten: (() => void) | undefined
    let drainingNotices = false
    let pendingNoticesDrain = false

    const drainRecoveryNotices = async (): Promise<void> => {
      if (disposed) return
      if (drainingNotices) {
        pendingNoticesDrain = true
        return
      }
      drainingNotices = true
      try {
        do {
          pendingNoticesDrain = false
          const incoming = await desktopApi.app.takeRecoveryNotices()
          if (disposed) return
          if (incoming.length > 0) {
            setRecoveryNotices((current) =>
              mergeRecoveryNotices(current, incoming, dismissedRecoveryKeysRef.current),
            )
          }
        } while (pendingNoticesDrain && !disposed)
      } finally {
        drainingNotices = false
      }
    }

    void (async () => {
      // Subscribe before draining so late notices (file session, lazy stores,
      // background conversation reconcile) cannot be missed between mount drain
      // and listener registration.
      const registeredUnlisten = await desktopApi.app
        .listen(RECOVERY_NOTICES_EVENT, () => {
          if (disposed) return
          void drainRecoveryNotices().catch((error) => {
            console.error('[state-recovery] Failed to drain recovery notices', error)
          })
        })
        .catch((error) => {
          console.error('[state-recovery] Failed to listen for recovery notices', error)
          return undefined
        })
      unlisten = registeredUnlisten
      if (disposed) {
        unlisten?.()
        return
      }
      await drainRecoveryNotices().catch((error) => {
        console.error('[state-recovery] Failed to read recovery notices', error)
      })
    })()

    return () => {
      disposed = true
      unlisten?.()
    }
  }, [])

  // 应用启动后在空闲时机预热系统字体，不阻塞冷启动首帧，同时尽量在打开 Word/Excel 前就绪
  useEffect(() => () => {
    if (copyFeedbackTimerRef.current !== null) {
      window.clearTimeout(copyFeedbackTimerRef.current)
    }
  }, [])

  const handleDismissRecoveryNotices = (): void => {
    for (const notice of recoveryNotices) {
      dismissedRecoveryKeysRef.current.add(recoveryNoticeKey(notice))
    }
    setRecoveryNotices([])
    setRecoveryDetailsExpanded(false)
    setCopiedRecoveryPath(null)
  }

  const handleCopyRecoveryPath = (path: string): void => {
    if (typeof navigator === 'undefined' || !navigator.clipboard?.writeText) return
    void navigator.clipboard.writeText(path)
      .then(() => {
        setCopiedRecoveryPath(path)
        if (copyFeedbackTimerRef.current !== null) {
          window.clearTimeout(copyFeedbackTimerRef.current)
        }
        copyFeedbackTimerRef.current = window.setTimeout(() => {
          setCopiedRecoveryPath((current) => (current === path ? null : current))
          copyFeedbackTimerRef.current = null
        }, 2000)
      })
      .catch((error: unknown) => {
        console.error('[state-recovery] Failed to copy recovery path', error)
      })
  }

  useEffect(() => prewarmSystemFonts(language), [language])

  // Forward native Tauri ScaleFactorChanged and Occluded events into renderer hooks.
  useEffect(() => installNativeWindowEvents(), [])

  // Wire document.visibilitychange, native occlusion, and idle TTL cache eviction.
  useEffect(() => installCacheVisibilityLifecycle(), [])

  // Preserve the last focused editable element before top menu clicks steal focus.
  useEffect(() => {
    const handleFocusIn = (event: FocusEvent) => {
      rememberFocusedEditable(event.target)
    }
    document.addEventListener('focusin', handleFocusIn, true)
    return () => document.removeEventListener('focusin', handleFocusIn, true)
  }, [])

  useEffect(() => {
    if (!isTauriAvailable()) return
    return installFileSessionPersistence()
  }, [])

  useEffect(() => {
    if (!isTauriAvailable()) {
      // Browser preview can render the workspace, but it has no native files,
      // startup queue, or persisted desktop session to restore.
      const session = useFileSessionStore.getState()
      if (!session.hydrated) session.hydrate(selectFileSession(session))
      return
    }
    let disposed = false
    let unlistenOpenFile: (() => void) | undefined
    let unlistenFilesDropped: (() => void) | undefined
    let drainingStartupFiles = false
    let pendingStartupDrain = false

    const openGrantedFile = async (filePath: string) => {
      if (disposed) return
      const fileSeq = ++fileOpenSeqRef.current
      if (isImageFile(filePath)) {
        await desktopApi.files.openExternal(filePath)
        return
      }
      preloadEditorForPath(filePath)
      const opened = await desktopApi.files.open(filePath)
      if (disposed || fileOpenSeqRef.current !== fileSeq) return
      useEditorStore.getState().setCurrentFile(filePath)
      setRecentFiles(opened.recent)
    }

    const drainStartupFiles = async (): Promise<number> => {
      if (disposed) return 0
      if (drainingStartupFiles) {
        pendingStartupDrain = true
        return 0
      }
      drainingStartupFiles = true
      let totalOpened = 0
      try {
        do {
          pendingStartupDrain = false
          const startupFiles = await desktopApi.app.takeStartupFiles()
          if (disposed) return totalOpened
          totalOpened += startupFiles.length
          for (const startupFile of startupFiles) {
            if (disposed) return totalOpened
            // Isolate each file: one open()/openExternal() failure must not abort
            // the rest of the batch. The native one-shot queue is already drained
            // here, so a failed path is logged (and retried on the next explicit
            // open) rather than silently dropping the remaining files.
            try {
              await openGrantedFile(startupFile.path)
            } catch (error) {
              console.error('[startup-files] Failed to open startup file', startupFile.path, error)
            }
          }
        } while (pendingStartupDrain && !disposed)
      } finally {
        drainingStartupFiles = false
      }
      return totalOpened
    }

    let startupHydrated = false
    void (async () => {
      // Register listeners and load persisted workspace session in parallel.
      // Because `startupHydrated` stays false until `hydrate()` runs, any early
      // `app:open-file` or `app:files-dropped` notification is safely deferred
      // to `drainStartupFiles()`.
      const emptySession: FileSessionState = {
        mainDirectory: null,
        currentDirectory: null,
        recentDirectories: [],
        openFiles: [],
        activeFile: null,
      }
      const onIncomingFiles = () => {
        // #5: before hydrate, draining here races loadSession — the opened
        // file would be clobbered by the stale openFiles from disk. The
        // native one-shot queue retains the paths; the drain after hydrate
        // consumes them. Only drain immediately once hydration finished.
        if (!startupHydrated) return
        void drainStartupFiles().catch((error) => {
          console.error('[startup-files] Failed to consume additional files', error)
        })
      }
      const [registeredOpenUnlisten, registeredDroppedUnlisten, restoredSession] = await Promise.all([
        desktopApi.app.listen('app:open-file', onIncomingFiles).catch((error) => {
          console.error('[startup-files] Failed to listen for additional files', error)
          return undefined
        }),
        desktopApi.app.listen('app:files-dropped', onIncomingFiles).catch((error) => {
          console.error('[startup-files] Failed to listen for dropped files', error)
          return undefined
        }),
        desktopApi.files.loadSession().catch((error) => {
          console.error('[file-session] Failed to restore the workspace session', error)
          return emptySession
        }),
      ])
      unlistenOpenFile = registeredOpenUnlisten
      unlistenFilesDropped = registeredDroppedUnlisten
      if (disposed) {
        unlistenOpenFile?.()
        unlistenFilesDropped?.()
        return
      }

      const restoreDocuments = safeStorage.get('notepad-startup-behavior') !== 'new'
      await restoreStartupFileSession({
        restoredSession,
        restoreDocuments,
        drainStartupFiles,
        preloadEditor: preloadEditorForPath,
        onHydrated: () => {
          startupHydrated = true
        },
        isDisposed: () => disposed,
      })
    })().catch((error: unknown) => {
      console.error('[startup-files] Failed to consume startup files', error)
    })

    return () => {
      disposed = true
      unlistenOpenFile?.()
      unlistenFilesDropped?.()
    }
  }, [])

  useEffect(() => {
    if (!isTauriAvailable() || desktopApi.app.platform !== 'darwin') return
    initChordOverridesFromStorage()

    const syncAccelerators = (overrides: Record<string, string>) => {
      void desktopApi.app
        .syncNativeMenuAccelerators(buildNativeMenuAccelerators(overrides))
        .catch((error: unknown) => {
          console.warn('[native-menu] Failed to sync macOS menu accelerators', error)
        })
    }

    syncAccelerators(getChordOverrides())

    const onLocalOverridesChange = () => {
      syncAccelerators(getChordOverrides())
    }
    const onStorageOverridesChange = (event: StorageEvent) => {
      if (event.key === 'office-shortcut-overrides' || event.key === null) {
        syncAccelerators(loadChordOverrides())
      }
    }

    window.addEventListener(CHORD_OVERRIDES_EVENT, onLocalOverridesChange)
    window.addEventListener('storage', onStorageOverridesChange)
    return () => {
      window.removeEventListener(CHORD_OVERRIDES_EVENT, onLocalOverridesChange)
      window.removeEventListener('storage', onStorageOverridesChange)
    }
  }, [])

  useEffect(() => {
    let disposed = false

    const disposeOpenFile = subscribeDesktopEvent('menu:open-file', async () => {
      if (shouldIgnoreNativeMenuAction()) return
      const selectedFile = await desktopApi.files.selectFile()
      if (disposed || !selectedFile) return
      const fileSeq = ++fileOpenSeqRef.current
      const filePath = selectedFile.path
      // 图片等文件交给系统默认应用打开
      if (isImageFile(filePath)) {
        await desktopApi.files.openExternal(filePath)
        if (disposed || fileOpenSeqRef.current !== fileSeq) return
        const recent = await desktopApi.files.getRecent()
        if (disposed || fileOpenSeqRef.current !== fileSeq) return
        setRecentFiles(recent)
        return
      }
      // 立即预加载编辑器分包并切换文件，直接复用 files.open 返回的最近文件列表
      preloadEditorForPath(filePath)
      const opened = await desktopApi.files.open(filePath)
      if (disposed || fileOpenSeqRef.current !== fileSeq) return
      useEditorStore.getState().setCurrentFile(filePath)
      setRecentFiles(opened.recent)
      // 同步文件树到该文件所在目录，便于继续浏览
      const dir = parentDirectory(filePath, desktopApi.app.platform === 'win32')
      // A file-dialog grant authorizes the selected file, not its parent.
      // Keep the existing tree unless that directory already has its own grant.
      if (dir && desktopApi.files.getGrantId(dir)) {
        const folderSeq = ++folderOpenSeqRef.current
        const entries = await desktopApi.files.list(dir)
        if (disposed || fileOpenSeqRef.current !== fileSeq || folderOpenSeqRef.current !== folderSeq) return
        useFileStore.getState().setCurrentDir(dir)
        useFileStore.getState().setEntries(entries)
        useFileSessionStore.getState().visitDirectory(dir)
      }
    })

    const disposeOpenFolder = subscribeDesktopEvent('menu:open-folder', async () => {
      if (shouldIgnoreNativeMenuAction()) return
      const selectedFolder = await desktopApi.files.selectFolder()
      if (disposed || !selectedFolder) return
      const folderSeq = ++folderOpenSeqRef.current
      const folder = selectedFolder.path
      const entries = await desktopApi.files.list(folder)
      if (disposed || folderOpenSeqRef.current !== folderSeq) return
      useFileStore.getState().setCurrentDir(folder)
      useFileStore.getState().setEntries(entries)
      useFileSessionStore.getState().visitDirectory(folder)
    })

    // File menu Save / Save As / Print → same Office action handlers as Ctrl+S / Ctrl+Shift+S / Ctrl+P
    const disposeSave = subscribeDesktopEvent('menu:save', () => {
      if (shouldIgnoreNativeMenuAction()) return
      invokeOfficeAction('save')
    })

    const disposeSaveAs = subscribeDesktopEvent('menu:save-as', () => {
      if (shouldIgnoreNativeMenuAction()) return
      invokeOfficeAction('saveAs', { source: 'menu' })
    })

    const disposePrint = subscribeDesktopEvent('menu:print', () => {
      if (shouldIgnoreNativeMenuAction()) return
      if (!invokeOfficeAction('print')) {
        window.print()
      }
    })

    const resolveMenuPasteHint = (): string => (
      desktopApi.app.platform === 'darwin'
        ? t('errors.clipboard-unavailable')
        : formatPlatformPasteHint(t('menu.pasteHint'))
    )

    const disposeUndo = subscribeDesktopEvent('menu:undo', () => {
      if (runModalEditableEditMenuAction('undo', 'undo')) return
      if (shouldIgnoreNativeMenuAction()) return
      runEditMenuAction('undo', 'undo')
    })
    const disposeRedo = subscribeDesktopEvent('menu:redo', () => {
      if (runModalEditableEditMenuAction('redo', 'redo')) return
      if (shouldIgnoreNativeMenuAction()) return
      runEditMenuAction('redo', 'redo')
    })
    const disposeCut = subscribeDesktopEvent('menu:cut', () => {
      if (runModalEditableEditMenuAction('cut', 'cut')) return
      if (shouldIgnoreNativeMenuAction()) return
      runEditMenuAction('cut', 'cut')
    })
    const disposeCopy = subscribeDesktopEvent('menu:copy', () => {
      if (runModalEditableEditMenuAction('copy', 'copy')) return
      if (shouldIgnoreNativeMenuAction()) return
      runEditMenuAction('copy', 'copy')
    })
    const disposePaste = subscribeDesktopEvent('menu:paste', () => {
      const pasteHint = resolveMenuPasteHint()
      if (runModalEditableEditMenuAction('paste', 'paste', pasteHint)) return
      if (shouldIgnoreNativeMenuAction()) return
      runEditMenuAction('paste', 'paste', pasteHint)
    })
    const disposeSelectAll = subscribeDesktopEvent('menu:select-all', () => {
      if (runModalEditableEditMenuAction('selectAll', 'selectAll')) return
      if (shouldIgnoreNativeMenuAction()) return
      runEditMenuAction('selectAll', 'selectAll')
    })

    const disposeZoomReset = subscribeDesktopEvent('menu:reset-zoom', () => {
      if (shouldIgnoreNativeMenuAction()) return
      runZoomMenuAction('zoomReset')
    })
    const disposeZoomIn = subscribeDesktopEvent('menu:zoom-in', () => {
      if (shouldIgnoreNativeMenuAction()) return
      runZoomMenuAction('zoomIn')
    })
    const disposeZoomOut = subscribeDesktopEvent('menu:zoom-out', () => {
      if (shouldIgnoreNativeMenuAction()) return
      runZoomMenuAction('zoomOut')
    })

    const disposeOpenTerminal = subscribeDesktopEvent('menu:open-terminal', () => {
      if (shouldIgnoreNativeMenuAction()) return
      usePanelStore.getState().openTab('terminal')
    })

    const disposeNewAgent = subscribeDesktopEvent('menu:new-agent', () => {
      if (shouldIgnoreNativeMenuAction()) return
      window.dispatchEvent(new Event(APP_MENU_NEW_AGENT_EVENT))
    })

    const disposeRunMultiAgent = AGENT_COLLABORATION_ENABLED
      ? subscribeDesktopEvent('menu:run-multi-agent', () => {
          if (shouldIgnoreNativeMenuAction()) return
          window.dispatchEvent(new Event(APP_MENU_RUN_MULTI_AGENT_EVENT))
        })
      : () => {}

    return () => {
      disposed = true
      disposeOpenFile()
      disposeOpenFolder()
      disposeSave()
      disposeSaveAs()
      disposePrint()
      disposeUndo()
      disposeRedo()
      disposeCut()
      disposeCopy()
      disposePaste()
      disposeSelectAll()
      disposeZoomReset()
      disposeZoomIn()
      disposeZoomOut()
      disposeOpenTerminal()
      disposeNewAgent()
      disposeRunMultiAgent()
    }
  }, [setRecentFiles, t])

  return (
    <>
      <AppLayout />
      {(recoveryNotices.length > 0 || saveWarning) && (
        <div className="fixed right-4 top-12 z-[12000] flex max-w-md flex-col gap-2">
          {recoveryNotices.length > 0 && (
            <div
              className="flex flex-col gap-2 border border-amber-500/40 bg-popover px-3 py-2.5 text-sm text-popover-foreground shadow-lg"
              role="status"
              data-testid="recovery-notice"
            >
              <div className="flex items-start gap-3">
                <TriangleAlert className="mt-0.5 h-4 w-4 shrink-0 text-amber-500" />
                <div className="min-w-0 flex-1">
                  <span>{t('appShell.recoveryNotice', { count: recoveryNotices.length })}</span>
                  <div className="mt-1">
                    <button
                      type="button"
                      className="inline-flex items-center gap-1 text-xs font-medium text-amber-600 hover:underline dark:text-amber-400"
                      onClick={() => setRecoveryDetailsExpanded((expanded) => !expanded)}
                      aria-expanded={recoveryDetailsExpanded}
                      data-testid="recovery-notice-toggle"
                    >
                      {recoveryDetailsExpanded ? (
                        <>
                          <ChevronUp className="h-3.5 w-3.5" />
                          <span>{t('appShell.recoveryNoticeHideDetails')}</span>
                        </>
                      ) : (
                        <>
                          <ChevronDown className="h-3.5 w-3.5" />
                          <span>{t('appShell.recoveryNoticeShowDetails')}</span>
                        </>
                      )}
                    </button>
                  </div>
                </div>
                <button
                  type="button"
                  className="grid h-6 w-6 shrink-0 place-items-center hover:bg-accent"
                  onClick={handleDismissRecoveryNotices}
                  aria-label={t('appShell.close')}
                  data-testid="recovery-notice-close"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              </div>
              {recoveryDetailsExpanded && (
                <ul
                  className="max-h-64 space-y-2 overflow-y-auto border-t border-border/60 pt-2 text-xs"
                  data-testid="recovery-notice-details"
                >
                  {recoveryNotices.map((notice) => {
                    const key = recoveryNoticeKey(notice)
                    const isCopied = copiedRecoveryPath === notice.path
                    return (
                      <li
                        key={key}
                        className="space-y-1 rounded border border-border/50 bg-muted/40 p-2"
                        data-testid="recovery-notice-item"
                      >
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="font-medium text-foreground" data-testid="recovery-notice-resource">
                            {notice.resource}
                          </span>
                          <span
                            className="rounded bg-amber-500/15 px-1.5 py-0.5 font-mono text-[11px] text-amber-700 dark:text-amber-300"
                            data-testid="recovery-notice-action"
                          >
                            {notice.action}
                          </span>
                        </div>
                        <p className="break-words text-muted-foreground" data-testid="recovery-notice-message">
                          {notice.message}
                        </p>
                        <div className="flex items-start gap-1.5">
                          <code
                            className="min-w-0 flex-1 break-all rounded bg-background/80 px-1.5 py-0.5 font-mono text-[11px] text-foreground"
                            data-testid="recovery-notice-path"
                          >
                            {notice.path}
                          </code>
                          <button
                            type="button"
                            className="inline-flex h-6 shrink-0 items-center gap-1 rounded border border-border/60 px-1.5 text-[11px] text-muted-foreground hover:bg-accent hover:text-foreground"
                            onClick={() => handleCopyRecoveryPath(notice.path)}
                            aria-label={isCopied ? t('appShell.recoveryNoticeCopied') : t('appShell.recoveryNoticeCopyPath')}
                            title={isCopied ? t('appShell.recoveryNoticeCopied') : t('appShell.recoveryNoticeCopyPath')}
                            data-testid="recovery-notice-copy-path"
                          >
                            {isCopied ? (
                              <Check className="h-3 w-3 text-emerald-500" />
                            ) : (
                              <Copy className="h-3 w-3" />
                            )}
                            <span>{isCopied ? t('appShell.recoveryNoticeCopied') : t('appShell.recoveryNoticeCopyPath')}</span>
                          </button>
                        </div>
                      </li>
                    )
                  })}
                </ul>
              )}
            </div>
          )}
          {saveWarning && (
            <div
              className="flex items-start gap-3 border border-amber-500/40 bg-popover px-3 py-2.5 text-sm text-popover-foreground shadow-lg"
              role="status"
              data-testid="save-history-warning"
            >
              <TriangleAlert className="mt-0.5 h-4 w-4 shrink-0 text-amber-500" />
              <div className="min-w-0 flex-1">
                <p>{t('appShell.saveHistoryWarning')}</p>
                <p className="mt-0.5 break-words text-xs text-muted-foreground">{saveWarning}</p>
              </div>
              <button
                type="button"
                className="grid h-6 w-6 shrink-0 place-items-center hover:bg-accent"
                onClick={() => setSaveWarning(null)}
                aria-label={t('appShell.close')}
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
          )}
        </div>
      )}
    </>
  )
}
