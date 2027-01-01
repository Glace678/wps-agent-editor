import { desktopApi } from '@/platform'
import {
  Suspense,
  lazy,
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type DragEvent as ReactDragEvent,
  type MouseEvent as ReactMouseEvent,
} from 'react'
import { Check, Clock, MoreHorizontal } from 'lucide-react'
import { cn, formatDate } from '@/lib/utils'
import { useTranslation } from '@/lib/i18n/runtime'
import { useFileStore } from '@/stores/file.store'
import { FileIcon } from './FileIcon'
import { FILE_LIST_ROW_HOVER_BORDER } from './file-list-row-styles'
import { isOpenInEditor, resolveFileMutationErrorKey } from './file-mutation-guard'
import { RecentFileContextMenu, type RecentFileMenuAction } from './RecentFileContextMenu'
import type { FileStatInfo, RecentFile } from '@/types/file'
import { createAgentAttachment, writeAgentAttachmentDragData } from '@/lib/agent-attachments'
import { computeTabDisambiguations } from '@/lightweight-office/document-tabs'
import { cancelHoverEditorPreload, scheduleHoverEditorPreload } from '@/lightweight-office/utils/editor-preload'

type RecentFileDialogsModule = typeof import('./RecentFileDialogs')

let recentFileDialogsPromise: Promise<RecentFileDialogsModule> | null = null

function loadRecentFileDialogs(): Promise<RecentFileDialogsModule> {
  if (!recentFileDialogsPromise) {
    recentFileDialogsPromise = import('./RecentFileDialogs').catch((error: unknown) => {
      recentFileDialogsPromise = null
      throw error
    })
  }
  return recentFileDialogsPromise
}

const ConfirmDialog = lazy(() => loadRecentFileDialogs().then((mod) => ({ default: mod.ConfirmDialog })))
const FileInfoDialog = lazy(() => loadRecentFileDialogs().then((mod) => ({ default: mod.FileInfoDialog })))
const HistoryDialog = lazy(() => loadRecentFileDialogs().then((mod) => ({ default: mod.HistoryDialog })))
const MessageDialog = lazy(() => loadRecentFileDialogs().then((mod) => ({ default: mod.MessageDialog })))
const RenameDialog = lazy(() => loadRecentFileDialogs().then((mod) => ({ default: mod.RenameDialog })))
const ShareDialog = lazy(() => loadRecentFileDialogs().then((mod) => ({ default: mod.ShareDialog })))

const EMPTY_RECENT_FILES: RecentFile[] = []

function extractErrorCode(error: unknown): string {
  return typeof error === 'object' && error !== null && 'code' in error
    ? String((error as { code: unknown }).code)
    : ''
}

function isStaleGrantOrMissingError(code: string): boolean {
  return code === 'access-denied' || code === 'not-found'
}

type TranslationLanguage = ReturnType<typeof useTranslation>['language']

interface RecentFilesProps {
  files?: RecentFile[]
  onOpen: (path: string) => void
}

interface RecentFileRowProps {
  file: RecentFile
  disambiguation?: string
  index: number
  isSelected: boolean
  isActiveTabStop: boolean
  language: TranslationLanguage
  moreActionsLabel: string
  onOpen: (path: string) => void
  onToggleSelect: (path: string) => void
  onSelectSingle: (path: string) => void
  onFocusRow: (index: number) => void
  onNavigateRow: (index: number, key: 'ArrowUp' | 'ArrowDown' | 'Home' | 'End') => void
  onContextMenu: (event: ReactMouseEvent<HTMLDivElement>, file: RecentFile) => void
  onOpenContextMenuAtElement: (element: HTMLElement, file: RecentFile) => void
  onDragStart: (event: ReactDragEvent<HTMLDivElement>, file: RecentFile) => void
}

const RecentFileRow = memo(function RecentFileRow({
  file,
  disambiguation,
  index,
  isSelected,
  isActiveTabStop,
  language,
  moreActionsLabel,
  onOpen,
  onToggleSelect,
  onSelectSingle,
  onFocusRow,
  onNavigateRow,
  onContextMenu,
  onOpenContextMenuAtElement,
  onDragStart,
}: RecentFileRowProps) {
  return (
    <div
      data-recent-file-index={index}
      data-agent-attachment-path={file.path}
      title={file.path}
      draggable
      role="option"
      aria-selected={isSelected}
      tabIndex={isActiveTabStop ? 0 : -1}
      className={cn(
        'group flex w-full cursor-default items-center gap-1.5 rounded-lg px-1.5 py-1.5 text-left text-sm outline-none hover:bg-accent focus-visible:ring-1 focus-visible:ring-primary',
        FILE_LIST_ROW_HOVER_BORDER,
        isSelected && 'bg-accent',
      )}
      onClick={() => onOpen(file.path)}
      onFocus={(event) => {
        if (event.target === event.currentTarget) onFocusRow(index)
      }}
      onPointerEnter={() => scheduleHoverEditorPreload(file.path)}
      onPointerLeave={cancelHoverEditorPreload}
      onDragStart={(event) => onDragStart(event, file)}
      onKeyDown={(event) => {
        if (event.target !== event.currentTarget) return
        if (event.key === 'Enter') {
          event.preventDefault()
          onOpen(file.path)
        } else if (event.key === ' ') {
          event.preventDefault()
          onSelectSingle(file.path)
        } else if ((event.shiftKey && event.key === 'F10') || event.key === 'ContextMenu') {
          event.preventDefault()
          onOpenContextMenuAtElement(event.currentTarget, file)
        } else if (
          event.key === 'ArrowDown'
          || event.key === 'ArrowUp'
          || event.key === 'Home'
          || event.key === 'End'
        ) {
          event.preventDefault()
          onNavigateRow(index, event.key)
        }
      }}
      onContextMenu={(event) => onContextMenu(event, file)}
    >
      <button
        type="button"
        role="checkbox"
        aria-checked={isSelected}
        aria-label={file.name}
        data-recent-file-select
        draggable={false}
        className="flex h-5 w-5 shrink-0 items-center justify-center rounded-md outline-none focus-visible:ring-1 focus-visible:ring-primary"
        onPointerDown={(event) => event.stopPropagation()}
        onMouseDown={(event) => event.stopPropagation()}
        onClick={(event) => {
          event.stopPropagation()
          onToggleSelect(file.path)
        }}
        onDoubleClick={(event) => event.stopPropagation()}
      >
        <span
          aria-hidden="true"
          className={cn(
            'flex h-3.5 w-3.5 items-center justify-center rounded-[2px] border transition-colors',
            isSelected
              ? 'border-primary bg-primary text-primary-foreground'
              : 'border-border/90 bg-background text-transparent hover:border-foreground/80 dark:border-white/50 dark:bg-[#202020]',
          )}
        >
          {isSelected && <Check className="h-3 w-3" strokeWidth={3} />}
        </span>
      </button>
      <FileIcon filePath={file.path} />
      <div className="min-w-0 flex-1">
        <p className="truncate text-sm font-medium leading-snug transition-colors group-hover:text-primary">
          {file.name}
        </p>
        {disambiguation && (
          <p
            className="truncate font-mono text-[11px] leading-snug text-muted-foreground"
            title={file.path}
            data-testid="recent-file-disambiguation"
          >
            {disambiguation}
          </p>
        )}
        <p className="flex items-center gap-1.5 text-xs text-muted-foreground whitespace-nowrap">
          <Clock className="h-3.5 w-3.5 shrink-0" />
          <span className="truncate">{formatDate(file.openedAt, language)}</span>
        </p>
      </div>
      <button
        type="button"
        data-recent-file-actions
        draggable={false}
        aria-label={moreActionsLabel}
        aria-haspopup="menu"
        className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-muted-foreground/60 transition-colors hover:bg-muted hover:text-foreground group-hover:text-muted-foreground group-focus-within:text-foreground focus-visible:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-primary"
        onPointerDown={(event) => event.stopPropagation()}
        onMouseDown={(event) => event.stopPropagation()}
        onDoubleClick={(event) => event.stopPropagation()}
        onClick={(event) => {
          event.stopPropagation()
          const row = event.currentTarget.closest<HTMLElement>('[data-recent-file-index]') ?? event.currentTarget
          onOpenContextMenuAtElement(row, file)
        }}
      >
        <MoreHorizontal className="h-3.5 w-3.5" aria-hidden="true" />
      </button>
    </div>
  )
})
RecentFileRow.displayName = 'RecentFileRow'

type DialogState =
  | { kind: 'info'; file: RecentFile; stat: FileStatInfo }
  | { kind: 'rename'; file: RecentFile }
  | { kind: 'share'; files: RecentFile[]; warning?: string }
  | { kind: 'history'; file: RecentFile }
  | { kind: 'delete'; file: RecentFile }
  | { kind: 'message'; title: string; message: string }

interface MenuState {
  x: number
  y: number
  file: RecentFile
}

export const RecentFiles = memo(function RecentFiles({
  files: filesProp,
  onOpen,
}: RecentFilesProps) {
  const { language, t } = useTranslation()
  const storeFiles = useFileStore((state) => (filesProp === undefined ? state.recentFiles : EMPTY_RECENT_FILES))
  const files = filesProp ?? storeFiles
  const setRecentFiles = useFileStore((s) => s.setRecentFiles)
  const [menu, setMenu] = useState<MenuState | null>(null)
  const [dialog, setDialog] = useState<DialogState | null>(null)
  const [selectedPaths, setSelectedPaths] = useState<Set<string>>(() => new Set())
  const [activeIndex, setActiveIndex] = useState(0)
  const listboxRef = useRef<HTMLDivElement>(null)
  const filesRef = useRef(files)
  filesRef.current = files
  const selectedPathsRef = useRef(selectedPaths)
  selectedPathsRef.current = selectedPaths

  // Keep selection valid when the recent-file list changes after an operation.
  useEffect(() => {
    const paths = new Set(files.map((file) => file.path))
    setSelectedPaths((current) => {
      if (current.size === 0) return current
      const next = new Set([...current].filter((path) => paths.has(path)))
      return next.size === current.size ? current : next
    })
    setActiveIndex((current) => {
      if (files.length === 0) return 0
      return Math.min(current, files.length - 1)
    })
  }, [files])

  const handleFocusRow = useCallback((index: number) => {
    setActiveIndex(index)
  }, [])

  const handleNavigateRow = useCallback((index: number, key: 'ArrowUp' | 'ArrowDown' | 'Home' | 'End') => {
    const total = filesRef.current.length
    if (total === 0) return
    let nextIndex = index
    if (key === 'ArrowDown') nextIndex = Math.min(total - 1, index + 1)
    else if (key === 'ArrowUp') nextIndex = Math.max(0, index - 1)
    else if (key === 'Home') nextIndex = 0
    else if (key === 'End') nextIndex = total - 1
    setActiveIndex(nextIndex)
    const target = listboxRef.current?.querySelector<HTMLElement>(`[data-recent-file-index="${nextIndex}"]`)
    target?.focus()
    target?.scrollIntoView({ block: 'nearest' })
  }, [])

  const handleToggleSelect = useCallback((path: string) => {
    setSelectedPaths((current) => {
      const next = new Set(current)
      if (next.has(path)) next.delete(path)
      else next.add(path)
      return next
    })
  }, [])

  const handleSelectSingle = useCallback((path: string) => {
    setSelectedPaths((current) => (
      current.size === 1 && current.has(path) ? current : new Set([path])
    ))
  }, [])

  const handleContextMenu = useCallback((event: ReactMouseEvent<HTMLDivElement>, file: RecentFile) => {
    event.preventDefault()
    // Right-clicking any row opens actions for that file. Preserve an
    // existing multi-selection when the clicked file is already part
    // of it; otherwise make the clicked file the active selection.
    if (!selectedPathsRef.current.has(file.path)) setSelectedPaths(new Set([file.path]))
    setMenu({ x: event.clientX, y: event.clientY, file })
  }, [])

  const handleOpenContextMenuAtElement = useCallback((element: HTMLElement, file: RecentFile) => {
    if (!selectedPathsRef.current.has(file.path)) setSelectedPaths(new Set([file.path]))
    const rect = element.getBoundingClientRect()
    setMenu({
      x: Math.round(rect.left + Math.min(rect.width / 2, 160)),
      y: Math.round(rect.bottom),
      file,
    })
  }, [])

  const handleDragStart = useCallback((event: ReactDragEvent<HTMLDivElement>, file: RecentFile) => {
    const currentSelected = selectedPathsRef.current
    const selected = currentSelected.has(file.path)
      ? filesRef.current.filter((candidate) => currentSelected.has(candidate.path))
      : [file]
    writeAgentAttachmentDragData(
      event.dataTransfer,
      selected.map((candidate) => createAgentAttachment(candidate.path, 'recent')),
    )
  }, [])

  const showError = useCallback((message: string) => {
    setDialog({ kind: 'message', title: t('recentFiles.noticeTitle'), message })
  }, [t])

  const renameErrorMessage = useCallback((errorCode?: string) => (
    t(resolveFileMutationErrorKey(errorCode))
  ), [t])

  const refreshRecentFiles = useCallback(async () => {
    try {
      const recent = await desktopApi.files.getRecent()
      setRecentFiles(recent)
    } catch {
      // 刷新失败时保留现有错误提示，避免二次 unhandled rejection。
    }
  }, [setRecentFiles])

  // 将桌面 API 的 rejection 映射为可见错误文案。
  const mapActionError = useCallback((error: unknown): string => {
    const code = extractErrorCode(error)
    if (code === 'file-open') return t('recentFiles.errorFileOpen')
    if (code === 'not-found') return t('recentFiles.errorNotFound')
    if (code === 'name-exists') return t('recentFiles.errorNameExists')
    if (code === 'invalid-name') return t('recentFiles.errorInvalidName')
    if (code === 'access-denied' || code === 'permission-denied') return t('recentFiles.errorOperationFailed')
    return t('recentFiles.errorOperationFailed')
  }, [t])

  const handleAction = useCallback(async (file: RecentFile, action: RecentFileMenuAction) => {
    setMenu(null)
    try {
      switch (action) {
        case 'open':
          onOpen(file.path)
          break
        case 'show-in-folder': {
          const result = await desktopApi.files.showInFolder(file.path)
          if (!result.success) showError(t('recentFiles.errorNotFound'))
          break
        }
        case 'remove-record':
          setRecentFiles(await desktopApi.files.removeRecent(file.path))
          break
        case 'info': {
          const stat = await desktopApi.files.stat(file.path)
          if (!stat.exists) {
            showError(t('recentFiles.errorNotFound'))
          } else {
            setDialog({ kind: 'info', file, stat })
          }
          break
        }
        case 'share': {
          const candidates = files.filter((candidate) => selectedPaths.has(candidate.path))
          const filesToShare = candidates.length > 0 ? candidates : [file]
          // 逐个 stat，单个失败不拖垮整批；部分失败单独提示。
          const settled = await Promise.allSettled(
            filesToShare.map(async (candidate) => ({
              file: candidate,
              stat: await desktopApi.files.stat(candidate.path),
            })),
          )
          const shareable: Array<{ file: RecentFile; stat: FileStatInfo }> = []
          let failedCount = 0
          for (const result of settled) {
            if (result.status === 'fulfilled' && result.value.stat.exists) {
              shareable.push(result.value)
            } else {
              failedCount += 1
            }
          }
          const existingFiles = shareable.map(({ file: candidate }) => candidate)

          if (existingFiles.length === 0) {
            showError(t('recentFiles.errorNotFound'))
          } else {
            setDialog({
              kind: 'share',
              files: existingFiles,
              warning: failedCount > 0 ? t('recentFiles.errorOperationFailed') : undefined,
            })
          }
          break
        }
        case 'rename': {
          // 正在编辑的文件重命名会让已打开的标签页指向失效路径（可能丢失未保存内容），按 Office 惯例阻止
          if (isOpenInEditor(file.path)) {
            showError(t('recentFiles.errorFileOpen'))
            break
          }
          const stat = await desktopApi.files.stat(file.path)
          if (!stat.exists) {
            showError(t('recentFiles.errorNotFound'))
          } else {
            setDialog({ kind: 'rename', file })

          }
          break
        }
        case 'history':
          setDialog({ kind: 'history', file })
          break
        case 'delete':
          if (isOpenInEditor(file.path)) {
            showError(t('recentFiles.errorFileOpen'))
            break
          }
          setDialog({ kind: 'delete', file })
          break
      }
    } catch (error) {
      if (isStaleGrantOrMissingError(extractErrorCode(error))) {
        void refreshRecentFiles()
      }
      showError(mapActionError(error))
    }
  }, [files, onOpen, selectedPaths, setRecentFiles, showError, t, mapActionError, refreshRecentFiles])

  const submitRename = useCallback(async (file: RecentFile, newName: string) => {
    if (isOpenInEditor(file.path)) return t('recentFiles.errorFileOpen')
    try {
      const result = await desktopApi.files.rename(file.path, newName)
      if (!result.success) {
        if (result.errorCode === 'not-found') {
          void refreshRecentFiles()
        }
        return renameErrorMessage(result.errorCode)
      }
      if (result.recent) setRecentFiles(result.recent)
      setDialog(null)
      return null
    } catch (error) {
      if (isStaleGrantOrMissingError(extractErrorCode(error))) {
        void refreshRecentFiles()
      }
      return mapActionError(error)
    }
  }, [mapActionError, refreshRecentFiles, renameErrorMessage, setRecentFiles, t])

  const confirmDelete = useCallback(async (file: RecentFile) => {
    if (isOpenInEditor(file.path)) {
      showError(t('recentFiles.errorFileOpen'))
      return
    }
    try {
      const result = await desktopApi.files.delete(file.path)
      if (!result.success) {
        if (result.errorCode === 'not-found') {
          void refreshRecentFiles()
        }
        setDialog({
          kind: 'message',
          title: t('recentFiles.deleteTitle'),
          message: t(resolveFileMutationErrorKey(result.errorCode)),
        })
        return
      }
      if (result.recent) setRecentFiles(result.recent)
      setDialog(null)
    } catch (error) {
      if (isStaleGrantOrMissingError(extractErrorCode(error))) {
        void refreshRecentFiles()
      }
      setDialog({
        kind: 'message',
        title: t('recentFiles.deleteTitle'),
        message: mapActionError(error),
      })
    }
  }, [mapActionError, refreshRecentFiles, setRecentFiles, showError, t])

  const disambiguations = useMemo(
    () => computeTabDisambiguations(
      files.map((file) => ({ id: file.path, name: file.name, path: file.path })),
    ),
    [files],
  )

  const clampedActiveIndex = Math.min(activeIndex, Math.max(0, files.length - 1))

  return (
    <>
      {files.length === 0 ? (
        <p className="px-4 py-2 text-sm text-muted-foreground">{t('recentFiles.noRecentFiles')}</p>
      ) : (
        <div
          ref={listboxRef}
          role="listbox"
          aria-multiselectable="true"
          aria-label={t('notepad.recentFiles')}
          className="space-y-0.5 px-1 py-1.5 select-none"
        >
          {files.map((file, index) => (
            <RecentFileRow
              key={file.path}
              file={file}
              disambiguation={disambiguations[file.path]}
              index={index}
              isSelected={selectedPaths.has(file.path)}
              isActiveTabStop={index === clampedActiveIndex}
              language={language}
              moreActionsLabel={`${t('notepad.moreOptions')} - ${file.name}`}
              onOpen={onOpen}
              onToggleSelect={handleToggleSelect}
              onSelectSingle={handleSelectSingle}
              onFocusRow={handleFocusRow}
              onNavigateRow={handleNavigateRow}
              onContextMenu={handleContextMenu}
              onOpenContextMenuAtElement={handleOpenContextMenuAtElement}
              onDragStart={handleDragStart}
            />
          ))}
        </div>
      )}

      {menu && (
        <RecentFileContextMenu
          x={menu.x}
          y={menu.y}
          onAction={(action) => void handleAction(menu.file, action)}
          onClose={() => setMenu(null)}
        />
      )}

      {dialog !== null && (
        <Suspense fallback={null}>
          {dialog.kind === 'info' && (
            <FileInfoDialog file={dialog.file} stat={dialog.stat} onClose={() => setDialog(null)} />
          )}
          {dialog.kind === 'rename' && (
            <RenameDialog
              file={dialog.file}
              onClose={() => setDialog(null)}
              onSubmit={(newName) => submitRename(dialog.file, newName)}
            />
          )}
          {dialog.kind === 'share' && (
            <ShareDialog
              files={dialog.files}
              warning={dialog.warning}
              onRefreshRecent={refreshRecentFiles}
              onClose={() => setDialog(null)}
            />
          )}
          {dialog.kind === 'history' && (
            <HistoryDialog key={dialog.file.path} file={dialog.file} onClose={() => setDialog(null)} />
          )}
          {dialog.kind === 'delete' && (
            <ConfirmDialog
              title={t('recentFiles.deleteTitle')}
              message={t('recentFiles.deleteMessage', { name: dialog.file.name })}
              filePath={dialog.file.path}
              confirmLabel={t('recentFiles.deleteConfirm')}
              danger
              onCancel={() => setDialog(null)}
              onConfirm={() => confirmDelete(dialog.file)}
            />
          )}
          {dialog.kind === 'message' && (
            <MessageDialog title={dialog.title} message={dialog.message} onClose={() => setDialog(null)} />
          )}
        </Suspense>
      )}
    </>
  )
})
RecentFiles.displayName = 'RecentFiles'
