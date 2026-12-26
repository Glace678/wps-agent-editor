import { memo, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { ChevronRight } from 'lucide-react'
import { FileHoverCard } from './FileHoverCard'
import { FileIcon } from './FileIcon'
import { FILE_LIST_ROW_HOVER_BORDER } from './file-list-row-styles'
import { useTranslation } from '@/lib/i18n/runtime'
import { cn } from '@/lib/utils'
import { useFileStore } from '@/stores/file.store'
import type { FileEntry } from '@/types/file'
import { createAgentAttachment, writeAgentAttachmentDragData } from '@/lib/agent-attachments'
import { cancelHoverEditorPreload, scheduleHoverEditorPreload } from '@/lightweight-office/utils/editor-preload'

export const FILE_TREE_WINDOW_THRESHOLD = 80
export const FILE_TREE_OVERSCAN_ROWS = 8
/** Fixed row stride: 34px button height (20px text-sm + 12px py-1.5 + 2px border) + 2px space-y-0.5 gap. */
export const FILE_TREE_ROW_STRIDE_PX = 36
const INITIAL_ESTIMATED_VIEWPORT_HEIGHT = 600
const EMPTY_ENTRIES: FileEntry[] = []

export interface FileTreeWindow {
  startIndex: number
  endIndex: number
  topSpacerPx: number
  bottomSpacerPx: number
  isWindowed: boolean
}

export function computeFileTreeWindow(
  totalCount: number,
  scrollTop: number,
  viewportHeight: number,
): FileTreeWindow {
  if (totalCount <= FILE_TREE_WINDOW_THRESHOLD || viewportHeight <= 0) {
    return {
      startIndex: 0,
      endIndex: totalCount,
      topSpacerPx: 0,
      bottomSpacerPx: 0,
      isWindowed: false,
    }
  }

  const clampedScrollTop = Math.max(0, scrollTop)
  const visibleStart = Math.floor(clampedScrollTop / FILE_TREE_ROW_STRIDE_PX)
  const visibleCount = Math.ceil(viewportHeight / FILE_TREE_ROW_STRIDE_PX)
  const startIndex = Math.max(0, visibleStart - FILE_TREE_OVERSCAN_ROWS)
  const endIndex = Math.min(totalCount, visibleStart + visibleCount + FILE_TREE_OVERSCAN_ROWS)

  return {
    startIndex,
    endIndex,
    topSpacerPx: startIndex * FILE_TREE_ROW_STRIDE_PX,
    bottomSpacerPx: Math.max(0, (totalCount - endIndex) * FILE_TREE_ROW_STRIDE_PX),
    isWindowed: true,
  }
}

function findScrollHost(container: HTMLElement | null): HTMLElement | null {
  let current = container?.parentElement ?? null
  while (current) {
    if (typeof window !== 'undefined' && typeof window.getComputedStyle === 'function') {
      const overflowY = window.getComputedStyle(current).overflowY
      if (overflowY === 'auto' || overflowY === 'scroll' || overflowY === 'overlay') {
        return current
      }
    }
    current = current.parentElement
  }
  return container?.parentElement ?? null
}

interface FileTreeProps {
  entries?: FileEntry[]
  onOpenFile: (path: string) => void
  onOpenDir: (path: string) => void
}

/** 浏览列表悬停：只显示完整名称 */
function NameOnlyTip({ name }: { name: string }) {
  return (
    <div
      style={{
        fontWeight: 600,
        fontSize: 14.5,
        lineHeight: 1.4,
        color: 'hsl(var(--card-foreground))',
        wordBreak: 'break-all',
      }}
    >
      {name}
    </div>
  )
}

const DirectoryRow = memo(function DirectoryRow({
  entry,
  onOpenDir,
}: {
  entry: FileEntry
  onOpenDir: (path: string) => void
}) {
  return (
    <FileHoverCard
      openDelay={250}
      content={<NameOnlyTip name={entry.name} />}
    >
      <button
        type="button"
        className={cn(
          'flex w-full min-w-0 items-center gap-1.5 rounded-lg px-1.5 py-1.5 text-left text-sm transition-colors',
          FILE_LIST_ROW_HOVER_BORDER,
        )}
        onClick={() => onOpenDir(entry.path)}
      >
        <ChevronRight className="h-4 w-4 shrink-0 text-muted-foreground" />
        <FileIcon filePath={entry.path} isDirectory />
        <span className="min-w-0 flex-1 truncate font-medium">{entry.name}</span>
      </button>
    </FileHoverCard>
  )
})

const FileRow = memo(function FileRow({
  entry,
  onOpenFile,
}: {
  entry: FileEntry
  onOpenFile: (path: string) => void
}) {
  return (
    <FileHoverCard
      openDelay={250}
      content={<NameOnlyTip name={entry.name} />}
    >
      <button
        type="button"
        draggable
        data-agent-attachment-path={entry.path}
        className={cn(
          'flex w-full min-w-0 items-center gap-1.5 rounded-lg px-1.5 py-1.5 pl-5 text-left text-sm transition-colors',
          FILE_LIST_ROW_HOVER_BORDER,
        )}
        onClick={() => onOpenFile(entry.path)}
        onPointerEnter={() => scheduleHoverEditorPreload(entry.path)}
        onPointerLeave={cancelHoverEditorPreload}
        onDragStart={(event) => {
          writeAgentAttachmentDragData(
            event.dataTransfer,
            [createAgentAttachment(entry.path, 'browse')],
          )
        }}
      >
        <FileIcon filePath={entry.path} />
        <span className="min-w-0 flex-1 truncate">{entry.name}</span>
      </button>
    </FileHoverCard>
  )
})

export const FileTree = memo(function FileTree({
  entries: entriesProp,
  onOpenFile,
  onOpenDir,
}: FileTreeProps) {
  const { t } = useTranslation()
  const storeEntries = useFileStore((state) => (entriesProp === undefined ? state.entries : EMPTY_ENTRIES))
  const entries = entriesProp ?? storeEntries
  const containerRef = useRef<HTMLDivElement>(null)
  const orderedEntries = useMemo(() => {
    const nextDirs: FileEntry[] = []
    const nextFiles: FileEntry[] = []
    for (const entry of entries) {
      if (entry.isDirectory) nextDirs.push(entry)
      else nextFiles.push(entry)
    }
    return [...nextDirs, ...nextFiles]
  }, [entries])

  const shouldWindow = orderedEntries.length > FILE_TREE_WINDOW_THRESHOLD
  const [viewport, setViewport] = useState({
    scrollTop: 0,
    viewportHeight: 0,
    measured: false,
  })

  useLayoutEffect(() => {
    if (!shouldWindow) return
    const scrollHost = findScrollHost(containerRef.current)
    if (!scrollHost) return

    let rafId: number | null = null
    const syncViewport = (source: 'init' | 'scroll' | 'resize') => {
      const nextScrollTop = scrollHost.scrollTop
      const nextViewportHeight = scrollHost.clientHeight
      setViewport((prev) => {
        if (!prev.measured) {
          return {
            scrollTop: nextScrollTop,
            viewportHeight: nextViewportHeight,
            measured: true,
          }
        }
        if (prev.scrollTop === nextScrollTop && prev.viewportHeight === nextViewportHeight) {
          return prev
        }
        if (source === 'resize' && nextViewportHeight === 0 && prev.viewportHeight > 0) {
          return prev
        }
        if (prev.viewportHeight > 0 && nextViewportHeight > 0) {
          const prevWindow = computeFileTreeWindow(
            orderedEntries.length,
            prev.scrollTop,
            prev.viewportHeight,
          )
          const nextWindow = computeFileTreeWindow(
            orderedEntries.length,
            nextScrollTop,
            nextViewportHeight,
          )
          if (
            prevWindow.isWindowed
            && nextWindow.isWindowed
            && nextWindow.startIndex >= prevWindow.startIndex
            && nextWindow.endIndex <= prevWindow.endIndex
          ) {
            return prev
          }
        }
        return {
          scrollTop: nextScrollTop,
          viewportHeight: nextViewportHeight,
          measured: true,
        }
      })
    }

    syncViewport('init')

    const onScroll = () => {
      if (rafId !== null) return
      rafId = requestAnimationFrame(() => {
        rafId = null
        syncViewport('scroll')
      })
    }

    scrollHost.addEventListener('scroll', onScroll, { passive: true })

    let resizeObserver: ResizeObserver | null = null
    if (typeof ResizeObserver !== 'undefined') {
      resizeObserver = new ResizeObserver(() => {
        syncViewport('resize')
      })
      resizeObserver.observe(scrollHost)
    }

    return () => {
      scrollHost.removeEventListener('scroll', onScroll)
      resizeObserver?.disconnect()
      if (rafId !== null) {
        cancelAnimationFrame(rafId)
        rafId = null
      }
    }
  }, [shouldWindow, orderedEntries.length])

  const effectiveViewportHeight = viewport.measured
    ? viewport.viewportHeight
    : INITIAL_ESTIMATED_VIEWPORT_HEIGHT
  const windowSlice = computeFileTreeWindow(
    orderedEntries.length,
    viewport.scrollTop,
    effectiveViewportHeight,
  )
  const visibleEntries = windowSlice.isWindowed
    ? orderedEntries.slice(windowSlice.startIndex, windowSlice.endIndex)
    : orderedEntries

  return (
    <div ref={containerRef} className="px-1 py-1">
      {windowSlice.topSpacerPx > 0 && (
        <div aria-hidden="true" style={{ height: windowSlice.topSpacerPx }} />
      )}

      {visibleEntries.length > 0 && (
        <div className="space-y-0.5">
          {visibleEntries.map((entry) => (
            entry.isDirectory
              ? <DirectoryRow key={entry.path} entry={entry} onOpenDir={onOpenDir} />
              : <FileRow key={entry.path} entry={entry} onOpenFile={onOpenFile} />
          ))}
        </div>
      )}

      {windowSlice.bottomSpacerPx > 0 && (
        <div aria-hidden="true" style={{ height: windowSlice.bottomSpacerPx }} />
      )}

      {entries.length === 0 && (
        <p className="px-2 py-4 text-center text-sm text-muted-foreground">{t('appShell.emptyFolder')}</p>
      )}
    </div>
  )
})
FileTree.displayName = 'FileTree'
