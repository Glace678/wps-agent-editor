import { isSamePath, parentDirectory } from '@/lib/path'
import { onFileMutation } from '@/lib/cache-lifecycle'
import { desktopApi } from '@/platform'
import { useEffect, useCallback, useRef, useState, type MouseEvent as ReactMouseEvent } from 'react'
import * as DropdownMenu from '@radix-ui/react-dropdown-menu'
import { Check, FolderOpen, Home, PanelLeftClose } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Separator } from '@/components/ui/separator'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { useFileStore } from '@/stores/file.store'
import { useTranslation } from '@/lib/i18n/runtime'
import { useEditorStore } from '@/stores/editor.store'
import { useFileSessionStore } from '@/stores/file-session.store'
import { FileTree } from './FileTree'
import { RecentFiles } from './RecentFiles'
import { FileSearch } from './FileSearch'
import { isImageFile } from '@/lightweight-office/utils/file-io'
import { preloadEditorForPath } from '@/lightweight-office/utils/editor-preload'

// 鼠标侧键中的「后退」键（X1）。X2（前进）为 4。
const MOUSE_BACK_BUTTON = 3

function sameDirectoryPath(left: string, right: string): boolean {
  return isSamePath(left, right)
}

const homeMenuContentClass =
  'z-[10000] min-w-[240px] max-w-[320px] rounded-xl border border-border bg-popover p-1.5 text-[13px] text-popover-foreground shadow-lg'

const homeMenuItemClass =
  'flex h-7 cursor-default select-none items-center gap-2 rounded-md px-2.5 text-xs outline-none data-[disabled]:pointer-events-none data-[disabled]:opacity-40 data-[highlighted]:bg-accent data-[highlighted]:text-accent-foreground'

interface FileManagerProps {
  /** 折叠左侧文件管理器侧栏 */
  onCollapse?: () => void
}

export function FileManager({ onCollapse }: FileManagerProps) {
  const { t } = useTranslation()
  const { setCurrentDir, setEntries, setRecentFiles } = useFileStore.getState()
  const currentDir = useFileStore((state) => state.currentDir)
  const setCurrentFile = useEditorStore((state) => state.setCurrentFile)
  const sessionHydrated = useFileSessionStore((state) => state.hydrated)
  const mainDirectory = useFileSessionStore((state) => state.mainDirectory)
  const recentDirectories = useFileSessionStore((state) => state.recentDirectories)
  const setSessionMainDirectory = useFileSessionStore((state) => state.setMainDirectory)
  const visitSessionDirectory = useFileSessionStore((state) => state.visitDirectory)
  const loadRequestRef = useRef(0)
  const openFileRequestRef = useRef(0)
  const browseScrollRef = useRef<HTMLDivElement>(null)
  const initialBootstrapRef = useRef<Promise<{ homePath: string }> | null>(null)
  const [activeTab, setActiveTab] = useState<'browse' | 'recent'>('browse')
  const [systemHome, setSystemHome] = useState<string | null>(null)
  const [homeMenuOpen, setHomeMenuOpen] = useState(false)
  const [operationError, setOperationError] = useState<string | null>(null)

  useEffect(() => () => {
    // Outstanding IPC responses from a closed panel may not change global
    // selection or persisted directory after a remount.
    loadRequestRef.current += 1
    openFileRequestRef.current += 1
  }, [])

  // 将桌面 API 的 rejection 映射为用户可见的本地化错误。
  const describeFileError = useCallback((error: unknown): string => {
    const code = typeof error === 'object' && error !== null && 'code' in error
      ? String((error as { code: unknown }).code)
      : ''
    if (code === 'not-found') return t('recentFiles.errorNotFound')
    return t('recentFiles.errorOperationFailed')
  }, [t])

  // Fetch home directory and recent files once in parallel on mount so they
  // overlap with workspace session hydration instead of duplicating getHome().
  useEffect(() => {
    let cancelled = false
    const bootstrap = Promise.all([
      desktopApi.files.getHome(),
      desktopApi.files.getRecent(),
    ]).then(([home, recent]) => {
      if (!cancelled) {
        setSystemHome(home.path)
        setRecentFiles(recent)
      }
      return { homePath: home.path }
    })
    initialBootstrapRef.current = bootstrap
    void bootstrap.catch(() => {
      if (!cancelled) setOperationError(t('recentFiles.errorOperationFailed'))
    })
    return () => {
      cancelled = true
    }
  }, [setRecentFiles, t])

  const loadDir = useCallback(async (dir: string): Promise<boolean> => {
    const requestId = ++loadRequestRef.current
    try {
      const list = await desktopApi.files.list(dir)
      if (requestId !== loadRequestRef.current) {
        return false
      }
      const previousDir = useFileStore.getState().currentDir
      const isDifferentDirectory = !previousDir || !sameDirectoryPath(previousDir, dir)
      setEntries(list)
      setCurrentDir(dir)
      visitSessionDirectory(dir)
      if (isDifferentDirectory && browseScrollRef.current) {
        browseScrollRef.current.scrollTop = 0
      }
      setOperationError(null)
      return true
    } catch (error) {
      // 授权失效/目录不存在/传输错误：保留旧目录，仅提示，不推进状态。
      if (requestId !== loadRequestRef.current) {
        return false
      }
      setOperationError(describeFileError(error))
      return false
    }
  }, [setCurrentDir, setEntries, visitSessionDirectory, describeFileError])

  const openFile = useCallback(async (filePath: string) => {
    const requestId = ++openFileRequestRef.current
    try {
      // 图片等文件交给系统默认应用打开（如系统“照片”或“画图”），
      // 不在内置编辑器中渲染。
      if (isImageFile(filePath)) {
        await desktopApi.files.openExternal(filePath)
        if (requestId !== openFileRequestRef.current) return
        const recent = await desktopApi.files.getRecent()
        if (requestId !== openFileRequestRef.current) return
        setRecentFiles(recent)
        return
      }
      // 立即预加载编辑器分包并切换文件，直接复用 files.open 返回的最近文件列表
      preloadEditorForPath(filePath)
      const opened = await desktopApi.files.open(filePath)
      if (requestId !== openFileRequestRef.current) return
      setCurrentFile(filePath)
      setRecentFiles(opened.recent)
    } catch (error) {
      // 打开失败：不推进编辑器/最近文件状态，仅提示；旧响应不再覆盖新结果。
      if (requestId !== openFileRequestRef.current) return
      setOperationError(describeFileError(error))
    }
  }, [setCurrentFile, setRecentFiles, describeFileError])

  useEffect(() => {
    if (!sessionHydrated) return
    let cancelled = false
    const initialRequestId = loadRequestRef.current

    async function init() {
      try {
        const { homePath } = await (
          initialBootstrapRef.current
          ?? desktopApi.files.getHome().then((home) => ({ homePath: home.path }))
        )
        if (cancelled) return
        if (
          loadRequestRef.current !== initialRequestId
          || useFileStore.getState().currentDir
        ) return
        const session = useFileSessionStore.getState()
        const targetDir = [session.currentDirectory, session.mainDirectory, homePath]
          .find((directory): directory is string => (
            Boolean(directory && desktopApi.files.getGrantId(directory))
          )) ?? homePath
        await loadDir(targetDir)
      } catch (error) {
        if (!cancelled) setOperationError(describeFileError(error))
      }
    }
    void init()
    return () => {
      cancelled = true
    }
  }, [loadDir, sessionHydrated, setRecentFiles, describeFileError])

  const handleSearchError = useCallback((error: unknown | null) => {
    setOperationError(error === null ? null : describeFileError(error))
  }, [describeFileError])

  const goUp = useCallback(() => {
    const dir = useFileStore.getState().currentDir
    if (!dir) return
    const parent = parentDirectory(dir, desktopApi.app.platform === 'win32')
    if (parent && desktopApi.files.getGrantId(parent)) void loadDir(parent)
  }, [loadDir])

  useEffect(() => {
    if (activeTab !== 'browse') return
    return desktopApi.files.onNavigateBack(() => goUp())
  }, [activeTab, goUp])

  // mousedown 覆盖不派发 auxclick 的 WebView；auxclick 兜底其余平台/驱动。
  // 侧键在浏览区块任意位置按下都回到上一级目录。
  const lastSideBackRef = useRef(0)
  const handleBrowseSideBack = useCallback((event: ReactMouseEvent<HTMLElement>) => {
    if (event.button !== MOUSE_BACK_BUTTON) return
    event.preventDefault()
    const now = performance.now()
    if (now - lastSideBackRef.current < 300) return
    lastSideBackRef.current = now
    goUp()
  }, [goUp])

  useEffect(() => {
    if (!currentDir) {
      return
    }
    let refreshTimer: ReturnType<typeof setTimeout> | null = null
    const unsubscribe = onFileMutation((mutatedPath) => {
      const parent = parentDirectory(mutatedPath, desktopApi.app.platform === 'win32')
      if (!parent || !sameDirectoryPath(parent, currentDir)) {
        return
      }
      if (!desktopApi.files.getGrantId(mutatedPath)) {
        const currentEntries = useFileStore.getState().entries
        const filtered = currentEntries.filter((entry) => !sameDirectoryPath(entry.path, mutatedPath))
        if (filtered.length !== currentEntries.length) {
          setEntries(filtered)
        }
      }
      if (!desktopApi.files.getGrantId(currentDir)) {
        return
      }
      if (refreshTimer !== null) {
        return
      }
      refreshTimer = setTimeout(() => {
        refreshTimer = null
        const latestDir = useFileStore.getState().currentDir
        if (!latestDir || !sameDirectoryPath(latestDir, currentDir)) {
          return
        }
        if (!desktopApi.files.getGrantId(latestDir)) {
          return
        }
        void loadDir(latestDir)
      }, 0)
    })
    return () => {
      unsubscribe()
      if (refreshTimer !== null) {
        clearTimeout(refreshTimer)
        refreshTimer = null
      }
    }
  }, [currentDir, loadDir, setEntries])

  const effectiveMainDirectory = mainDirectory ?? systemHome

  const applyMainDirectory = useCallback(async (dir: string) => {
    setHomeMenuOpen(false)
    const ok = await loadDir(dir)
    if (ok) {
      setSessionMainDirectory(dir)
    }
  }, [loadDir, setSessionMainDirectory])

  const handleHomeClick = useCallback(() => {
    setHomeMenuOpen(false)
    if (effectiveMainDirectory) {
      void loadDir(effectiveMainDirectory)
    }
  }, [effectiveMainDirectory, loadDir])

  const handleHomeContextMenu = useCallback((event: ReactMouseEvent) => {
    event.preventDefault()
    setHomeMenuOpen(true)
  }, [])

  const chooseHomeFolder = useCallback(async () => {
    try {
      const folder = await desktopApi.files.selectFolder()
      if (folder) {
        await applyMainDirectory(folder.path)
      }
    } catch (error) {
      setOperationError(describeFileError(error))
    }
  }, [applyMainDirectory, describeFileError])

  return (
    <aside
      className="flex h-full min-h-0 w-full flex-col"
      onMouseDown={activeTab === 'browse' ? handleBrowseSideBack : undefined}
      onAuxClick={activeTab === 'browse' ? handleBrowseSideBack : undefined}
    >
        <div className="flex items-center justify-between gap-1 px-1.5 py-1.5">
          <div className="flex min-w-0 items-center gap-0.5">
            {onCollapse && (
              <Tooltip>
                <TooltipTrigger asChild>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon"
                    className="h-7 w-7 shrink-0 text-muted-foreground hover:text-foreground"
                    onClick={onCollapse}
                    aria-label={t('appShell.collapseFileManager')}
                  >
                    <PanelLeftClose className="h-4 w-4" />
                  </Button>
                </TooltipTrigger>
                <TooltipContent side="bottom" className="whitespace-nowrap rounded-xl border bg-popover px-3.5 py-1.5 text-center text-[12px] font-medium text-popover-foreground shadow-md">
                  {t('appShell.collapseFileManager')}
                </TooltipContent>
              </Tooltip>
            )}
            <span className="truncate text-xs font-semibold uppercase tracking-wider text-muted-foreground">
              {t('appShell.fileManager')}
            </span>
          </div>
          <div className="flex shrink-0 gap-1">
            <Tooltip open={homeMenuOpen ? false : undefined}>
              <DropdownMenu.Root open={homeMenuOpen} onOpenChange={setHomeMenuOpen} modal={false}>
                <DropdownMenu.Trigger
                  asChild
                  onPointerDown={(event) => {
                    if (event.button === 0) event.preventDefault()
                  }}
                >
                  <TooltipTrigger asChild>
                    <Button
                      variant="ghost"
                      size="icon"
                      className="h-7 w-7"
                      onClick={handleHomeClick}
                      onContextMenu={handleHomeContextMenu}
                      aria-label={t('appShell.homeDirectory')}
                      data-testid="file-manager-home-button"
                    >
                      <Home className="h-3.5 w-3.5" />
                    </Button>
                  </TooltipTrigger>
                </DropdownMenu.Trigger>
                <DropdownMenu.Portal>
                  <DropdownMenu.Content
                    sideOffset={2}
                    align="start"
                    className={homeMenuContentClass}
                    data-testid="home-directory-menu"
                    onCloseAutoFocus={(event) => event.preventDefault()}
                  >
                    <div className="flex items-center gap-2 px-2 py-1.5 text-xs text-muted-foreground">
                      <Home className="h-3.5 w-3.5" />
                      <span className="truncate">{t('appShell.homeMenuTitle')}</span>
                    </div>
                    <DropdownMenu.Item
                      className={homeMenuItemClass}
                      disabled={!systemHome}
                      onSelect={() => {
                        if (systemHome) {
                          void applyMainDirectory(systemHome)
                        }
                      }}
                      data-testid="home-menu-default"
                    >
                      <span className="flex w-4 shrink-0 items-center justify-center">
                        {Boolean(effectiveMainDirectory && systemHome && sameDirectoryPath(effectiveMainDirectory, systemHome))
                          && <Check className="h-4 w-4" />}
                      </span>
                      <span className="min-w-0 flex-1 truncate">{t('appShell.homeDefaultDirectory')}</span>
                    </DropdownMenu.Item>

                    <DropdownMenu.Separator className="my-1 h-px bg-border" />

                    <div className="px-2 py-1 text-xs text-muted-foreground">
                      {t('appShell.homeRecentDirectories')}
                    </div>
                    {recentDirectories.length === 0 ? (
                      <DropdownMenu.Item className={homeMenuItemClass} disabled data-testid="home-menu-no-recent">
                        {t('appShell.homeNoRecent')}
                      </DropdownMenu.Item>
                    ) : (
                      recentDirectories.slice(0, 8).map((dir, index) => (
                        <DropdownMenu.Item
                          key={dir}
                          className={homeMenuItemClass}
                          onSelect={() => {
                            void applyMainDirectory(dir)
                          }}
                          data-testid={`home-menu-recent-${index}`}
                        >
                          <span className="flex w-4 shrink-0 items-center justify-center">
                            {Boolean(effectiveMainDirectory && sameDirectoryPath(effectiveMainDirectory, dir))
                              && <Check className="h-4 w-4" />}
                          </span>
                          <span className="min-w-0 flex-1 truncate" title={dir}>{dir}</span>
                        </DropdownMenu.Item>
                      ))
                    )}

                    <DropdownMenu.Separator className="my-1 h-px bg-border" />

                    <DropdownMenu.Item
                      className={homeMenuItemClass}
                      onSelect={() => { void chooseHomeFolder() }}
                      data-testid="home-menu-choose-folder"
                    >
                      <span className="flex w-4 shrink-0 items-center justify-center">
                        <FolderOpen className="h-4 w-4" />
                      </span>
                      <span className="min-w-0 flex-1 truncate">{t('appShell.homeChooseFolder')}</span>
                    </DropdownMenu.Item>
                  </DropdownMenu.Content>
                </DropdownMenu.Portal>
              </DropdownMenu.Root>
              <TooltipContent side="bottom" className="whitespace-nowrap rounded-xl border bg-popover px-3.5 py-1.5 text-center text-[12px] font-medium text-popover-foreground shadow-md">
                {t('appShell.homeDirectory')}
              </TooltipContent>
            </Tooltip>
            <Tooltip>
              <TooltipTrigger asChild>
                <Button variant="ghost" size="icon" className="h-7 w-7" onClick={async () => {
                  try {
                    const folder = await desktopApi.files.selectFolder()
                    if (folder) await loadDir(folder.path)
                  } catch (error) {
                    setOperationError(describeFileError(error))
                  }
                }} aria-label={t('appShell.openFolder')}>
                  <FolderOpen className="h-3.5 w-3.5" />
                </Button>
              </TooltipTrigger>
              <TooltipContent side="bottom" className="whitespace-nowrap rounded-xl border bg-popover px-3.5 py-1.5 text-center text-[12px] font-medium text-popover-foreground shadow-md">
                {t('appShell.openFolder')}
              </TooltipContent>
            </Tooltip>
          </div>
        </div>

      <FileSearch
        onOpen={openFile}
        onSearchError={handleSearchError}
      />

      <Separator />

      <Tabs value={activeTab} onValueChange={(value) => setActiveTab(value as 'browse' | 'recent')} className="flex min-h-0 flex-1 flex-col overflow-hidden">
        <TabsList className="mx-1.5 mt-1.5 mb-1.5 grid h-9 w-auto shrink-0 grid-cols-2">
          <TabsTrigger value="browse" className="text-sm font-medium py-1">{t('appShell.browse')}</TabsTrigger>
          <TabsTrigger value="recent" className="text-sm font-medium py-1">{t('appShell.recent')}</TabsTrigger>
        </TabsList>

        {/*
          仅在 active 时使用 display:flex。
          若写死 flex，会覆盖 Radix 的 hidden，导致「浏览/最近」同时占位，
          「最近」上方出现一大块黑色空白。
        */}
        <TabsContent
          value="browse"
          className="m-0 mt-0 p-0 min-h-0 flex-1 flex-col overflow-hidden data-[state=active]:flex"
        >
          <div className="shrink-0 px-1.5 py-1">
            <Tooltip>
              <TooltipTrigger asChild>
                <button
                  type="button"
                  className="block max-w-full truncate text-left text-sm text-primary hover:underline font-medium"
                  onClick={goUp}
                >
                  {currentDir}
                </button>
              </TooltipTrigger>
              {/* 路径可能很长：不加 whitespace-nowrap，让基础样式 max-w-xs break-words 换行 */}
              <TooltipContent side="bottom" className="rounded-xl border-0 bg-[#555] px-3 py-2 text-left text-[14.5px] font-medium leading-normal text-white shadow-md">
                {currentDir}
              </TooltipContent>
            </Tooltip>
          </div>
          {operationError && (
            <div
              role="alert"
              data-testid="file-manager-error"
              className="mx-1.5 mb-1 flex items-start gap-2 rounded-md border border-red-500/40 bg-red-500/10 px-2 py-1 text-[11px] text-red-600 dark:text-red-400"
            >
              <span className="min-w-0 flex-1">{operationError}</span>
              <button
                type="button"
                className="shrink-0 opacity-60 hover:opacity-100"
                aria-label={t('recentFiles.cancel')}
                onClick={() => setOperationError(null)}
              >
                ×
              </button>
            </div>
          )}
          {/*
            浏览列表用原生滚动；悬停完整名称由 FileHoverCard portal 到 body，
            避免 ScrollArea overflow 裁切弹层。
          */}
          <div ref={browseScrollRef} className="min-h-0 flex-1 overflow-x-hidden overflow-y-auto">
            <FileTree
              directoryKey={currentDir}
              onOpenFile={openFile}
              onOpenDir={loadDir}
            />
          </div>
        </TabsContent>

        <TabsContent
          value="recent"
          className="m-0 mt-0 p-0 min-h-0 flex-1 flex-col overflow-hidden data-[state=active]:flex"
        >
          {/*
            最近列表用原生滚动，避免 Radix ScrollArea 的 overflow:hidden
            在列表边缘裁切悬停高亮/描边。弹层本身已 portal 到 body。
          */}
          <div className="min-h-0 flex-1 overflow-x-hidden overflow-y-auto">
            <RecentFiles onOpen={openFile} />
          </div>
        </TabsContent>
      </Tabs>
    </aside>
  )
}
