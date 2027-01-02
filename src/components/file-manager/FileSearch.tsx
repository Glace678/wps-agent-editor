import { memo, useEffect, useRef, type PointerEvent as ReactPointerEvent } from 'react'
import { useShallow } from 'zustand/react/shallow'
import { Search, X } from 'lucide-react'
import { Input } from '@/components/ui/input'
import { useTranslation } from '@/lib/i18n/runtime'
import { WaitingText } from '@/components/ui/animated-ellipsis'
import { cn } from '@/lib/utils'
import { desktopApi } from '@/platform'
import { useFileStore } from '@/stores/file.store'
import { FileIcon } from './FileIcon'
import { createAgentAttachment } from '@/lib/agent-attachments'
import { startAgentAttachmentPointerDrag } from '@/lib/pointer-drag'

interface FileSearchProps {
  onOpen: (path: string) => void
  onSearchError?: (error: unknown | null) => void
}

export const FileSearch = memo(function FileSearch({ onOpen, onSearchError }: FileSearchProps) {
  const { t } = useTranslation()
  const { setSearchQuery, setSearchResults, setIsSearching } = useFileStore.getState()
  const { searchQuery, searchResults, isSearching, currentDir } = useFileStore(
    useShallow((state) => ({
      searchQuery: state.searchQuery,
      searchResults: state.searchResults,
      isSearching: state.isSearching,
      currentDir: state.currentDir,
    })),
  )
  const searchRequestRef = useRef(0)

  useEffect(() => {
    // 每次进入 effect 都使上一次进行中的搜索失效（含空查询分支）。
    const requestId = ++searchRequestRef.current
    if (!searchQuery.trim()) {
      const state = useFileStore.getState()
      if (state.searchResults.length > 0) setSearchResults([])
      if (state.isSearching) setIsSearching(false)
      return
    }
    setIsSearching(true)
    const timer = setTimeout(async () => {
      try {
        const results = await desktopApi.files.search(currentDir, searchQuery)
        if (requestId !== searchRequestRef.current) return
        setSearchResults(results)
        onSearchError?.(null)
      } catch (error) {
        if (requestId !== searchRequestRef.current) return
        if (useFileStore.getState().searchResults.length > 0) setSearchResults([])
        onSearchError?.(error)
      } finally {
        if (requestId === searchRequestRef.current) setIsSearching(false)
      }
    }, 300)
    return () => {
      clearTimeout(timer)
      if (requestId === searchRequestRef.current) {
        searchRequestRef.current++
        if (useFileStore.getState().isSearching) setIsSearching(false)
      }
    }
  }, [searchQuery, currentDir, setSearchResults, setIsSearching, onSearchError])

  const searchLabel = t('appShell.searchFiles')
  const hasQuery = Boolean(searchQuery)

  return (
    <div className="flex min-w-0 flex-col">
      {/*
        Single horizontal row: [search icon | text | clear].
        Icons are laid out with the input in one h-9 flex row (not absolute to
        a taller padded box), so typed text and icons share the same baseline.
      */}
      <div className="min-w-0 w-full px-1.5 pb-2">
        <div
          className={cn(
            'flex h-9 min-w-0 w-full items-center gap-0 rounded-xl border border-input bg-transparent shadow-xs',
            'focus-within:ring-1 focus-within:ring-ring',
          )}
        >
          <span className="flex h-full w-8 shrink-0 items-center justify-center text-muted-foreground" aria-hidden>
            <Search className="h-4 w-4" />
          </span>
          <Input
            className={cn(
              // Drop default Input chrome — the outer flex row owns the border/height.
              'h-full min-w-0 flex-1 border-0 bg-transparent px-0 py-0 text-sm shadow-none',
              'focus-visible:ring-0 focus-visible:ring-offset-0',
              hasQuery ? 'pr-1' : 'pr-2.5',
            )}
            placeholder={searchLabel}
            title={searchLabel}
            aria-label={searchLabel}
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
          />
          {hasQuery && (
            <button
              type="button"
              className="flex h-full w-8 shrink-0 items-center justify-center text-muted-foreground hover:text-foreground"
              onClick={() => setSearchQuery('')}
              title={t('appShell.clearFileSearch')}
              aria-label={t('appShell.clearFileSearch')}
            >
              <X className="h-4 w-4" />
            </button>
          )}
        </div>
      </div>
      {searchQuery && (
        <div className="max-h-48 overflow-y-auto px-2">
          <div role="status" aria-live="polite">
            {isSearching && <p className="px-2 py-2 text-xs text-muted-foreground"><WaitingText text={t('appShell.searchingFiles')} /></p>}
            {!isSearching && searchResults.length === 0 && (
              <p className="px-2 py-2 text-xs text-muted-foreground">{t('appShell.noMatchingFiles')}</p>
            )}
          </div>
          {searchResults.map((file) => (
            <button
              key={file.path}
              data-agent-attachment-path={file.path}
              className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-sm hover:bg-accent"
              onClick={() => onOpen(file.path)}
              onPointerDown={(event: ReactPointerEvent<HTMLButtonElement>) => {
                startAgentAttachmentPointerDrag(event, {
                  getAttachments: () => {
                    try {
                      return [createAgentAttachment(file.path, 'browse')]
                    } catch (error) {
                      console.warn('[FileSearch] Skipping attachment drag without file grant:', error)
                      return []
                    }
                  },
                })
              }}
            >
              <FileIcon filePath={file.path} />
              <div className="min-w-0">
                <p className="truncate text-sm">{file.name}</p>
                <p className="truncate text-xs text-muted-foreground">{file.path}</p>
              </div>
            </button>
          ))}
        </div>
      )}
    </div>
  )
})
FileSearch.displayName = 'FileSearch'
