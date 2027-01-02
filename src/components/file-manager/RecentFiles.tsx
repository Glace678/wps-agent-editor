import { desktopApi } from '@/platform'
import {
  Suspense,
  lazy,
  memo,
  useCallback,
  useEffect,
  useRef,
  useState,
  type DragEvent as ReactDragEvent,
  type KeyboardEvent as ReactKeyboardEvent,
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

type TranslationLanguage = ReturnType<typeof useTranslation>['language']

interface RecentFilesProps {
  files?: RecentFile[]
  onOpen: (path: string) => void
}

const GRID_COL_COUNT = 3
type GridCol = 0 | 1 | 2
type GridNavKey = 'ArrowUp' | 'ArrowDown' | 'ArrowLeft' | 'ArrowRight' | 'Home' | 'End'
const DEFAULT_ACTIVE_CELL: { row: number; col: GridCol } = { row: 0, col: 1 }

interface RecentFileRowProps {
  file: RecentFile
  index: number
  isSelected: boolean
  language: TranslationLanguage
  moreActionsLabel: string
  onOpen: (path: string) => void
  onToggleSelect: (path: string) => void
  onSelectSingle: (path: string) => void
  onFocusCell: (row: number, col: GridCol) => void
  onNavigateCell: (row: number, col: GridCol, key: GridNavKey) => void
  onContextMenu: (event: ReactMouseEvent<HTMLDivElement>, file: RecentFile) => void
  onOpenContextMenuAtElement: (element: HTMLElement, file: RecentFile) => void
  onDragStart: (event: ReactDragEvent<HTMLDivElement>, file: RecentFile) => void
}

const RecentFileRow = memo(function RecentFileRow({
  file,
  index,
  isSelected,
  language,
  moreActionsLabel,
  onOpen,
  onToggleSelect,
  onSelectSingle,
  onFocusCell,
  onNavigateCell,
  onContextMenu,
  onOpenContextMenuAtElement,
  onDragStart,
}: RecentFileRowProps) {
  const handleCellKeyDown = (event: ReactKeyboardEvent<HTMLButtonElement>, col: GridCol) => {
    if (col === 1 && event.key === ' ') {
      event.preventDefault()
      onSelectSingle(file.path)
      return
    }
    if ((event.shiftKey && event.key === 'F10') || event.key === 'ContextMenu') {
      event.preventDefault()
      const row = event.currentTarget.closest<HTMLElement>('[data-recent-file-index]') ?? event.currentTarget
      onOpenContextMenuAtElement(row, file)
      return
    }
    if (
      event.key === 'ArrowDown'
      || event.key === 'ArrowUp'
      || event.key === 'ArrowLeft'
      || event.key === 'ArrowRight'
      || event.key === 'Home'
      || event.key === 'End'
    ) {
      event.preventDefault()
      onNavigateCell(index, col, event.key)
    }
  }

  return (
    <div
      data-recent-file-index={index}
      data-agent-attachment-path={file.path}
      draggable
      role="row"
      aria-selected={isSelected}
      aria-rowindex={index + 1}
      className={cn(
        'group flex w-full cursor-default items-center gap-1.5 rounded-lg px-1.5 py-1.5 text-left text-sm outline-none hover:bg-accent',
        FILE_LIST_ROW_HOVER_BORDER,
        isSelected && 'bg-accent',
      )}
      onPointerEnter={() => scheduleHoverEditorPreload(file.path)}
      onPointerLeave={cancelHoverEditorPreload}
      onDragStart={(event) => onDragStart(event, file)}
      onContextMenu={(event) => onContextMenu(event, file)}
    >
      <div role="gridcell" aria-colindex={1} className="flex shrink-0 items-center">
        <button
          type="button"
          role="checkbox"
          aria-checked={isSelected}
          aria-label={file.name}
          data-recent-file-select
          data-recent-file-col="0"
          tabIndex={-1}
          draggable={false}
          className="flex h-5 w-5 shrink-0 items-center justify-center rounded-md outline-none focus-visible:ring-1 focus-visible:ring-primary"
          onFocus={() => onFocusCell(index, 0)}
          onPointerDown={(event) => event.stopPropagation()}
          onMouseDown={(event) => event.stopPropagation()}
          onClick={(event) => {
            event.stopPropagation()
            onToggleSelect(file.path)
          }}
          onDoubleClick={(event) => event.stopPropagation()}
          onKeyDown={(event) => handleCellKeyDown(event, 0)}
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
      </div>
      <div role="gridcell" aria-colindex={2} className="min-w-0 flex-1">
        <button
          type="button"
          data-recent-file-open
          data-recent-file-col="1"
          tabIndex={-1}
          className="flex w-full min-w-0 cursor-default items-center gap-1.5 rounded-md text-left outline-none focus-visible:ring-1 focus-visible:ring-primary"
          onFocus={() => onFocusCell(index, 1)}
          onClick={() => onOpen(file.path)}
          onKeyDown={(event) => handleCellKeyDown(event, 1)}
        >
          <FileIcon filePath={file.path} />
          <span className="min-w-0 flex-1">
            <span className="block truncate text-sm font-medium leading-snug transition-colors group-hover:text-primary">
              {file.name}
            </span>
            <span className="flex items-center gap-1.5 text-xs text-muted-foreground whitespace-nowrap">
              <Clock className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
              <span className="truncate">{formatDate(file.openedAt, language)}</span>
            </span>
          </span>
        </button>
      </div>
      <div role="gridcell" aria-colindex={3} className="flex shrink-0 items-center">
        <button
          type="button"
          data-recent-file-actions
          data-recent-file-col="2"
          tabIndex={-1}
          draggable={false}
          aria-label={moreActionsLabel}
          aria-haspopup="menu"
          className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-muted-foreground/60 transition-colors hover:bg-muted hover:text-foreground group-hover:text-muted-foreground group-focus-within:text-foreground focus-visible:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-primary"
          onFocus={() => onFocusCell(index, 2)}
          onPointerDown={(event) => event.stopPropagation()}
          onMouseDown={(event) => event.stopPropagation()}
          onDoubleClick={(event) => event.stopPropagation()}
          onClick={(event) => {
            event.stopPropagation()
            const row = event.currentTarget.closest<HTMLElement>('[data-recent-file-index]') ?? event.currentTarget
            onOpenContextMenuAtElement(row, file)
          }}
          onKeyDown={(event) => handleCellKeyDown(event, 2)}
        >
          <MoreHorizontal className="h-3.5 w-3.5" aria-hidden="true" />
        </button>
      </div>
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
  const activeCellRef = useRef<{ row: number; col: GridCol }>({ ...DEFAULT_ACTIVE_CELL })
  const gridRef = useRef<HTMLDivElement>(null)
  const filesRef = useRef(files)
  filesRef.current = files
  const selectedPathsRef = useRef(selectedPaths)
  selectedPathsRef.current = selectedPaths

  const syncAllTabStops = useCallback((nextRow: number, nextCol: GridCol) => {
    activeCellRef.current = { row: nextRow, col: nextCol }
    const grid = gridRef.current
    if (!grid) {
      return
    }
    const currentStops = grid.querySelectorAll<HTMLButtonElement>('[data-recent-file-col][tabindex="0"]')
    for (const button of currentStops) {
      button.tabIndex = -1
    }
    const nextButton = grid.querySelector<HTMLButtonElement>(
      `[data-recent-file-index="${nextRow}"] [data-recent-file-col="${nextCol}"]`,
    )
    if (nextButton) {
      nextButton.tabIndex = 0
    }
  }, [])

  // Keep selection and active grid cell valid when the recent-file list changes after an operation.
  useEffect(() => {
    const paths = new Set(files.map((file) => file.path))
    setSelectedPaths((current) => {
      if (current.size === 0) {
        return current
      }
      const next = new Set([...current].filter((path) => paths.has(path)))
      return next.size === current.size ? current : next
    })
    if (files.length === 0) {
      activeCellRef.current = { ...DEFAULT_ACTIVE_CELL }
      return
    }
    const clampedRow = Math.min(activeCellRef.current.row, files.length - 1)
    syncAllTabStops(clampedRow, activeCellRef.current.col)
  }, [files, syncAllTabStops])

  const handleFocusCell = useCallback((row: number, col: GridCol) => {
    syncAllTabStops(row, col)
  }, [syncAllTabStops])

  const handleNavigateCell = useCallback((row: number, col: GridCol, key: GridNavKey) => {
    const total = filesRef.current.length
    if (total === 0) {
      return
    }
    let nextRow = row
    let nextCol: number = col
    if (key === 'ArrowDown') {
      nextRow = Math.min(total - 1, row + 1)
    } else if (key === 'ArrowUp') {
      nextRow = Math.max(0, row - 1)
    } else if (key === 'ArrowLeft') {
      nextCol = Math.max(0, col - 1)
    } else if (key === 'ArrowRight') {
      nextCol = Math.min(GRID_COL_COUNT - 1, col + 1)
    } else if (key === 'Home') {
      nextRow = 0
    } else if (key === 'End') {
      nextRow = total - 1
    }
    const targetCol = nextCol as GridCol
    syncAllTabStops(nextRow, targetCol)
    const target = gridRef.current?.querySelector<HTMLButtonElement>(
      `[data-recent-file-index="${nextRow}"] [data-recent-file-col="${targetCol}"]`,
    )
    target?.focus()
    target?.scrollIntoView({ block: 'nearest' })
  }, [syncAllTabStops])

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

  // 将桌面 API 的 rejection 映射为可见错误文案。
  const mapActionError = useCallback((error: unknown): string => {
    const code = typeof error === 'object' && error !== null && 'code' in error
      ? String((error as { code: unknown }).code)
      : ''
    if (code === 'file-open') return t('recentFiles.errorFileOpen')
    if (code === 'not-found') return t('recentFiles.errorNotFound')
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
      showError(mapActionError(error))
    }
  }, [files, onOpen, selectedPaths, setRecentFiles, showError, t, mapActionError])

  const submitRename = useCallback(async (file: RecentFile, newName: string) => {
    if (isOpenInEditor(file.path)) return t('recentFiles.errorFileOpen')
    const result = await desktopApi.files.rename(file.path, newName)
    if (!result.success) return renameErrorMessage(result.errorCode)
    if (result.recent) setRecentFiles(result.recent)
    setDialog(null)
    return null
  }, [renameErrorMessage, setRecentFiles, t])

  const confirmDelete = useCallback(async (file: RecentFile) => {
    if (isOpenInEditor(file.path)) {
      showError(t('recentFiles.errorFileOpen'))
      return
    }
    const result = await desktopApi.files.delete(file.path)
    if (!result.success) {
      setDialog({
        kind: 'message',
        title: t('recentFiles.deleteTitle'),
        message: t(resolveFileMutationErrorKey(result.errorCode)),
      })
      return
    }
    if (result.recent) setRecentFiles(result.recent)
    setDialog(null)
  }, [setRecentFiles, showError, t])

  if (files.length === 0) {
    return <p className="px-4 py-2 text-sm text-muted-foreground">{t('recentFiles.noRecentFiles')}</p>
  }

  return (
    <div
      ref={gridRef}
      role="grid"
      aria-multiselectable="true"
      aria-label={t('notepad.recentFiles')}
      aria-rowcount={files.length}
      aria-colcount={GRID_COL_COUNT}
      className="space-y-0.5 px-1 py-1.5 select-none"
    >
      {files.map((file, index) => (
        <RecentFileRow
          key={file.path}
          file={file}
          index={index}
          isSelected={selectedPaths.has(file.path)}
          language={language}
          moreActionsLabel={`${t('notepad.moreOptions')} - ${file.name}`}
          onOpen={onOpen}
          onToggleSelect={handleToggleSelect}
          onSelectSingle={handleSelectSingle}
          onFocusCell={handleFocusCell}
          onNavigateCell={handleNavigateCell}
          onContextMenu={handleContextMenu}
          onOpenContextMenuAtElement={handleOpenContextMenuAtElement}
          onDragStart={handleDragStart}
        />
      ))}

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
            <ShareDialog files={dialog.files} warning={dialog.warning} onClose={() => setDialog(null)} />
          )}
          {dialog.kind === 'history' && (
            <HistoryDialog key={dialog.file.path} file={dialog.file} onClose={() => setDialog(null)} />
          )}
          {dialog.kind === 'delete' && (
            <ConfirmDialog
              title={t('recentFiles.deleteTitle')}
              message={t('recentFiles.deleteMessage', { name: dialog.file.name })}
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
    </div>
  )
})
RecentFiles.displayName = 'RecentFiles'
