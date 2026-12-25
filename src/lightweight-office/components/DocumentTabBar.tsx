import {
  memo,
  useCallback,
  useEffect,
  useRef,
  useState,
  type DragEvent,
  type KeyboardEvent as ReactKeyboardEvent,
} from 'react'
import { FileText, Plus, X } from 'lucide-react'
import { useTranslation, type TranslationApi } from '@/lib/i18n/runtime'
import { CodeOfficialIcon } from '@/lib/code-official-icons'
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@/components/ui/tooltip'
import { cn } from '@/lib/utils'
import { getTabTransformXByIndex, reorderTabsById } from '../document-tabs'
import { createAgentAttachment, writeAgentAttachmentDragData } from '@/lib/agent-attachments'

export interface DocumentTabBarItem {
  id: string
  name: string
  path?: string
  dirty?: boolean
  kind?: 'word' | 'excel' | 'slide' | 'pdf' | 'text' | 'code' | 'unknown'
}

interface DocumentTabBarProps {
  tabs: DocumentTabBarItem[]
  activeTabId: string
  onSelect: (tabId: string) => void
  onClose: (tabId: string) => void
  onReorder: (orderedIds: string[]) => void
  onNew?: () => void
  /** Show recognizable file-type badges (LightweightDocumentEditor shell). */
  showKindIcons?: boolean
  testId?: string
}

interface DocumentTabItemProps {
  id: string
  name: string
  path?: string
  dirty?: boolean
  kind?: DocumentTabBarItem['kind']
  active: boolean
  isDragging: boolean
  isDropTarget: boolean
  offsetX: number
  isDragActive: boolean
  showKindIcons: boolean
  t: TranslationApi['t']
  registerElement: (tabId: string, el: HTMLDivElement | null) => void
  onSelect: (tabId: string) => void
  onClose: (tabId: string) => void
  onKeyDown: (event: ReactKeyboardEvent, tabId: string) => void
  onDragStart: (event: DragEvent, tabId: string) => void
  onDragEnd: () => void
  onDragOver: (event: DragEvent, tabId: string) => void
  onDragEnter: (event: DragEvent, tabId: string) => void
  onDrop: (event: DragEvent, tabId: string) => void
}

interface FileTypeBadgeProps {
  label: string
  title: string
  backgroundColor: string
  foregroundColor: string
  borderColor?: string
  accentColor?: string
  fileType: string
}

const DOCUMENT_TAB_ICON_SIZE = 16

function FileTypeBadge({
  label,
  title,
  backgroundColor,
  foregroundColor,
  borderColor = 'transparent',
  accentColor,
  fileType,
}: FileTypeBadgeProps) {
  return (
    <span
      className="flex shrink-0 items-center justify-center rounded-[3px] border font-bold leading-none select-none"
      style={{
        width: DOCUMENT_TAB_ICON_SIZE,
        height: DOCUMENT_TAB_ICON_SIZE,
        backgroundColor,
        color: foregroundColor,
        borderColor,
        boxShadow: accentColor ? `inset 0 -2px ${accentColor}` : undefined,
        fontSize: label.length >= 3 ? '7px' : '8px',
      }}
      role="img"
      aria-label={title}
      title={title}
      data-file-type={fileType}
    >
      {label}
    </span>
  )
}

function KindIcon({
  kind,
  name,
  path,
}: {
  kind?: DocumentTabBarItem['kind']
  name: string
  path?: string
}) {
  if (kind === 'word') {
    return <FileTypeBadge label="W" title="Word" backgroundColor="#2b579a" foregroundColor="#fff" fileType="word" />
  }
  if (kind === 'excel') {
    return <FileTypeBadge label="X" title="Excel" backgroundColor="#107c41" foregroundColor="#fff" fileType="excel" />
  }
  if (kind === 'slide') {
    return <FileTypeBadge label="P" title="PowerPoint" backgroundColor="#d24726" foregroundColor="#fff" fileType="powerpoint" />
  }
  if (kind === 'pdf') {
    return <FileTypeBadge label="PDF" title="PDF" backgroundColor="#b00a0f" foregroundColor="#fff" fileType="pdf" />
  }
  if (kind === 'text') {
    const markdown = /\.(?:md|markdown)$/i.test(path ?? name)
    return (
      <FileTypeBadge
        label={markdown ? 'MD' : 'TXT'}
        title={markdown ? 'Markdown' : 'Text'}
        backgroundColor={markdown ? '#755838' : '#64748b'}
        foregroundColor="#fff"
        fileType={markdown ? 'markdown' : 'text'}
      />
    )
  }
  if (kind === 'code') {
    return <CodeOfficialIcon filePath={path ?? name} size={DOCUMENT_TAB_ICON_SIZE} className="shrink-0" />
  }
  if (kind === 'unknown') {
    return <FileText size={DOCUMENT_TAB_ICON_SIZE} className="shrink-0 text-muted-foreground" />
  }
  return null
}

export const DocumentTabItem = memo(function DocumentTabItem({
  id,
  name,
  path,
  dirty,
  kind,
  active,
  isDragging,
  isDropTarget,
  offsetX,
  isDragActive,
  showKindIcons,
  t,
  registerElement,
  onSelect,
  onClose,
  onKeyDown,
  onDragStart,
  onDragEnd,
  onDragOver,
  onDragEnter,
  onDrop,
}: DocumentTabItemProps) {
  const itemRef = useRef<HTMLDivElement | null>(null)

  useEffect(() => {
    registerElement(id, itemRef.current)
    return () => {
      registerElement(id, null)
    }
  }, [id, registerElement])

  return (
    <Tooltip open={isDragActive ? false : undefined}>
      <TooltipTrigger asChild>
        <div
          ref={itemRef}
          role="tab"
          aria-selected={active}
          tabIndex={active ? 0 : -1}
          draggable
          data-document-tab-id={id}
          data-agent-attachment-path={path}
          data-testid={`document-tab-${id}`}
          style={{
            transform: offsetX ? `translate3d(${offsetX}px, 0, 0)` : undefined,
            transition: isDragActive
              ? 'transform 180ms cubic-bezier(0.25, 1, 0.5, 1), opacity 150ms ease, background-color 150ms ease'
              : 'background-color 120ms ease, border-color 120ms ease, box-shadow 120ms ease',
          }}
          className={cn(
            'group relative flex h-[30px] flex-1 min-w-[34px] max-w-[200px] shrink cursor-grab items-center gap-1.5 rounded-lg border px-2.5 text-xs transition-all active:cursor-grabbing select-none',
            isDragActive && 'will-change-transform',
            active
              ? 'border-border bg-card text-card-foreground font-medium shadow-xs'
              : 'border-transparent bg-secondary/60 text-muted-foreground hover:bg-secondary hover:text-foreground hover:border-border/40',
            isDragging && 'opacity-30 border-dashed border-primary/50 bg-primary/5 scale-[0.98]',
            isDropTarget && 'ring-1 ring-inset ring-primary/80',
          )}
          onClick={() => onSelect(id)}
          onKeyDown={(event) => onKeyDown(event, id)}
          onDragStart={(event) => onDragStart(event, id)}
          onDragEnd={onDragEnd}
          onDragOver={(event) => onDragOver(event, id)}
          onDrop={(event) => onDrop(event, id)}
          onDragEnter={(event) => onDragEnter(event, id)}
        >
          <div className="flex shrink-0 items-center justify-center">
            {showKindIcons ? <KindIcon kind={kind} name={name} path={path} /> : null}
          </div>
          <span className="min-w-0 flex-1 truncate text-xs">
            {name}
          </span>
          <div className="relative flex h-full w-[18px] shrink-0 items-center justify-center -mr-0.5">
            <button
              type="button"
              className={cn(
                'group/btn relative flex h-[18px] w-[18px] shrink-0 items-center justify-center rounded-full',
                dirty
                  ? 'opacity-85 hover:opacity-100 hover:bg-red-500/20 text-foreground hover:text-red-600 dark:hover:text-red-400'
                  : active
                    ? 'opacity-70 hover:opacity-100 hover:bg-red-500/20 text-foreground hover:text-red-600 dark:hover:text-red-400'
                    : 'opacity-0 group-hover:opacity-60 hover:!opacity-100 hover:bg-red-500/20 text-muted-foreground hover:text-red-600 dark:hover:text-red-400',
              )}
              aria-label={t('notepad.closeFile', { name })}
              title={dirty ? `${t('notepad.unsaved')} - ${t('notepad.closeTabShortcut')}` : t('notepad.closeTabShortcut')}
              draggable={false}
              onClick={(event) => {
                event.stopPropagation()
                onClose(id)
              }}
              onMouseDown={(event) => event.stopPropagation()}
            >
              {dirty ? (
                <>
                  <span
                    className="h-2 w-2 shrink-0 rounded-full bg-foreground/75 group-hover/btn:hidden"
                    aria-hidden="true"
                  />
                  <X
                    className="hidden h-3.5 w-3.5 text-red-600 dark:text-red-400 group-hover/btn:block"
                    aria-hidden="true"
                  />
                </>
              ) : (
                <X className="h-3.5 w-3.5" />
              )}
            </button>
          </div>
        </div>
      </TooltipTrigger>
      <TooltipContent
        side="bottom"
        sideOffset={6}
        align="center"
        className="z-[9999] max-w-sm rounded-xl border border-border bg-popover px-3.5 py-2 text-popover-foreground shadow-lg"
      >
        <div className="flex flex-col gap-1">
          <div className="flex items-center gap-1.5 font-medium text-foreground text-[15px]">
            <span className="truncate">{name}</span>
            {dirty ? (
              <span className="text-[12.5px] text-amber-500 font-normal">
                ({t('notepad.unsaved')})
              </span>
            ) : null}
          </div>
          {path && path !== name ? (
            <div className="truncate text-[12.5px] text-muted-foreground font-mono" dir="rtl">
              <span dir="ltr">{path}</span>
            </div>
          ) : null}
        </div>
      </TooltipContent>
    </Tooltip>
  )
})
DocumentTabItem.displayName = 'DocumentTabItem'

/**
 * Block / Pill styled document tab bar with fluid displacement animation and auto-scaling.
 * Features:
 * - Single-row responsive layout without scrollbars (自动缩放与单行展示).
 * - Rich hover tooltip displaying full file name, path, and unsaved state when hovering a tab.
 * - Discrete block/pill cards with right-side hover close button.
 * - Dynamic push/pull displacement animation on drag reorder.
 */
export const DocumentTabBar = memo(function DocumentTabBar({
  tabs,
  activeTabId,
  onSelect,
  onClose,
  onReorder,
  onNew,
  showKindIcons = false,
  testId = 'document-tab-bar',
}: DocumentTabBarProps) {
  const { t } = useTranslation()
  const [draggingId, setDraggingId] = useState<string | null>(null)
  const [dropTargetId, setDropTargetId] = useState<string | null>(null)
  const [tabWidths, setTabWidths] = useState<Record<string, number>>({})
  const dragIdRef = useRef<string | null>(null)
  const tabElementsRef = useRef<Map<string, HTMLDivElement>>(new Map())

  const tabsRef = useRef(tabs)
  tabsRef.current = tabs
  const onSelectRef = useRef(onSelect)
  onSelectRef.current = onSelect
  const onCloseRef = useRef(onClose)
  onCloseRef.current = onClose
  const onReorderRef = useRef(onReorder)
  onReorderRef.current = onReorder

  const registerTabElement = useCallback((tabId: string, el: HTMLDivElement | null) => {
    if (el) tabElementsRef.current.set(tabId, el)
    else tabElementsRef.current.delete(tabId)
  }, [])

  const handleSelect = useCallback((tabId: string) => {
    onSelectRef.current(tabId)
  }, [])

  const handleClose = useCallback((tabId: string) => {
    onCloseRef.current(tabId)
  }, [])

  const commitReorder = useCallback((fromId: string, toId: string) => {
    if (fromId === toId) return
    const currentTabs = tabsRef.current
    const next = reorderTabsById(currentTabs, fromId, toId)
    if (next.every((tab, index) => tab.id === currentTabs[index]?.id)) return
    onReorderRef.current(next.map((tab) => tab.id))
  }, [])

  const onDragStart = useCallback((event: DragEvent, tabId: string) => {
    dragIdRef.current = tabId
    setDraggingId(tabId)
    setDropTargetId(tabId)

    // Snapshot measured widths of all tabs for fluid displacement calculations
    const widths: Record<string, number> = {}
    tabElementsRef.current.forEach((el, id) => {
      if (el) widths[id] = el.offsetWidth
    })
    setTabWidths(widths)

    event.dataTransfer.effectAllowed = 'copyMove'
    event.dataTransfer.setData('text/plain', tabId)
    event.dataTransfer.setData('application/x-document-tab-id', tabId)
    const tab = tabsRef.current.find((candidate) => candidate.id === tabId)
    if (tab?.path) {
      writeAgentAttachmentDragData(
        event.dataTransfer,
        [createAgentAttachment(tab.path, 'tab')],
      )
      event.dataTransfer.effectAllowed = 'copyMove'
    }
  }, [])

  const onDragEnd = useCallback(() => {
    dragIdRef.current = null
    setDraggingId(null)
    setDropTargetId(null)
    setTabWidths({})
  }, [])

  const onDragOver = useCallback((event: DragEvent, tabId: string) => {
    event.preventDefault()
    event.dataTransfer.dropEffect = 'move'
    setDropTargetId((prev) => (prev === tabId ? prev : tabId))
  }, [])

  const onDragEnter = useCallback((event: DragEvent, tabId: string) => {
    event.preventDefault()
    setDropTargetId((prev) => (prev === tabId ? prev : tabId))
  }, [])

  const onDrop = useCallback(
    (event: DragEvent, tabId: string) => {
      event.preventDefault()
      const fromId =
        dragIdRef.current
        || event.dataTransfer.getData('application/x-document-tab-id')
        || event.dataTransfer.getData('text/plain')
      if (fromId && fromId !== tabId) {
        commitReorder(fromId, tabId)
      }
      onDragEnd()
    },
    [commitReorder, onDragEnd],
  )

  const focusTabAt = useCallback((index: number) => {
    const currentTabs = tabsRef.current
    if (index < 0 || index >= currentTabs.length) return
    const tab = currentTabs[index]
    onSelectRef.current(tab.id)
    requestAnimationFrame(() => {
      const el = document.querySelector<HTMLElement>(
        `[data-document-tab-id="${CSS.escape(tab.id)}"]`,
      )
      el?.focus()
    })
  }, [])

  const onTabKeyDown = useCallback(
    (event: ReactKeyboardEvent, tabId: string) => {
      const currentTabs = tabsRef.current
      const index = currentTabs.findIndex((tab) => tab.id === tabId)
      if (index < 0) return

      if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault()
        onSelectRef.current(tabId)
        return
      }
      // Ctrl+Shift+Arrow: move tab in the strip (keyboard reorder). This must be
      // checked before the plain arrow-key branches, which would otherwise intercept
      // the same keys and switch tabs instead of reordering.
      if (event.ctrlKey && event.shiftKey && (event.key === 'ArrowLeft' || event.key === 'ArrowRight')) {
        event.preventDefault()
        const targetIndex = event.key === 'ArrowLeft' ? index - 1 : index + 1
        if (targetIndex < 0 || targetIndex >= currentTabs.length) return
        commitReorder(tabId, currentTabs[targetIndex].id)
        requestAnimationFrame(() => {
          document
            .querySelector<HTMLElement>(`[data-document-tab-id="${CSS.escape(tabId)}"]`)
            ?.focus()
        })
        return
      }
      if (event.key === 'ArrowRight' || event.key === 'ArrowDown') {
        event.preventDefault()
        focusTabAt((index + 1) % currentTabs.length)
        return
      }
      if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') {
        event.preventDefault()
        focusTabAt((index - 1 + currentTabs.length) % currentTabs.length)
        return
      }
      if (event.key === 'Home') {
        event.preventDefault()
        focusTabAt(0)
        return
      }
      if (event.key === 'End') {
        event.preventDefault()
        focusTabAt(currentTabs.length - 1)
        return
      }
    },
    [commitReorder, focusTabAt],
  )

  if (tabs.length === 0) return null

  const isDragActive = Boolean(draggingId)
  let dragFromIndex = -1
  let dragTargetIndex = -1
  let draggedWidth = 0
  if (draggingId && dropTargetId && draggingId !== dropTargetId) {
    dragFromIndex = tabs.findIndex((tab) => tab.id === draggingId)
    dragTargetIndex = tabs.findIndex((tab) => tab.id === dropTargetId)
    if (dragFromIndex >= 0 && dragTargetIndex >= 0) {
      draggedWidth = (tabWidths[draggingId] || 120) + 4
    }
  }

  return (
    <TooltipProvider delayDuration={200}>
      <div
        className="flex h-[38px] shrink-0 items-center gap-1.5 border-b border-border bg-muted/40 px-2 select-none overflow-hidden"
        role="tablist"
        aria-label={t('notepad.documentTabs')}
        data-testid={testId}
        dir="ltr"
      >
        <div className="flex min-w-0 flex-1 items-center gap-1 overflow-hidden py-1">
          {tabs.map((tab, index) => {
            const active = tab.id === activeTabId
            const isDragging = draggingId === tab.id
            const isDropTarget = dropTargetId === tab.id && draggingId !== null && draggingId !== tab.id
            const offsetX =
              draggedWidth > 0
                ? getTabTransformXByIndex(index, dragFromIndex, dragTargetIndex, draggedWidth)
                : 0

            return (
              <DocumentTabItem
                key={tab.id}
                id={tab.id}
                name={tab.name}
                path={tab.path}
                dirty={tab.dirty}
                kind={tab.kind}
                active={active}
                isDragging={isDragging}
                isDropTarget={isDropTarget}
                offsetX={offsetX}
                isDragActive={isDragActive}
                showKindIcons={showKindIcons}
                t={t}
                registerElement={registerTabElement}
                onSelect={handleSelect}
                onClose={handleClose}
                onKeyDown={onTabKeyDown}
                onDragStart={onDragStart}
                onDragEnd={onDragEnd}
                onDragOver={onDragOver}
                onDragEnter={onDragEnter}
                onDrop={onDrop}
              />
            )
          })}
        </div>
        {onNew ? (
          <button
            type="button"
            className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg text-muted-foreground hover:bg-secondary hover:text-foreground transition-colors"
            aria-label={t('notepad.newTab')}
            title={t('notepad.newTabShortcut')}
            onClick={onNew}
          >
            <Plus className="h-3.5 w-3.5" />
          </button>
        ) : null}
      </div>
    </TooltipProvider>
  )
})
DocumentTabBar.displayName = 'DocumentTabBar'
